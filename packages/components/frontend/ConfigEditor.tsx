import 'schemastery-react/lib/schemastery-react.css';

import { Allotment } from 'allotment';
import { diffLines } from 'diff';
import yaml from 'js-yaml';
import React from 'react';
import { createSchemasteryReact } from 'schemastery-react';
import { ComponentsContext } from './provider';

const locales = {
  zh: 'zh-CN',
  en: 'en-US',
};

function MonacoContainer({ config, setValue, setError, monaco, schema, editorCallback, size, dark }) {
  const [editor, setEditor] = React.useState<any>(null);
  const [model, setModel] = React.useState<any>(null);
  const [initialized, setInitialized] = React.useState(false);
  const { codeFontFamily } = React.useContext(ComponentsContext);
  const setValueRef = React.useRef(setValue);
  const setErrorRef = React.useRef(setError);
  const schemaRef = React.useRef(schema);
  const editorRef = React.useRef<{ dispose?: () => void } | null>(null);
  const modelRef = React.useRef<{ dispose?: () => void } | null>(null);
  setValueRef.current = setValue;
  setErrorRef.current = setError;
  schemaRef.current = schema;

  React.useEffect(() => {
    if (!monaco) return;
    const interval = setInterval(() => {
      monaco.editor.remeasureFonts();
    }, 1000);
    return () => clearInterval(interval);
  }, [monaco]);

  React.useEffect(() => {
    const listener = () => {
      if (!editor) return;
      editor.layout();
    };
    window.addEventListener('resize', listener);
    return () => window.removeEventListener('resize', listener);
  }, [editor]);
  React.useEffect(() => {
    if (!editor) return;
    editor.layout();
  }, [size]);
  React.useEffect(() => {
    if (!editor || !model) return;
    const decoration = editor.createDecorationsCollection();
    const updateDecoration = () => {
      const found = model.findMatches("'[hidden]'", true, false, true, '', true).map((i) => i.range);
      decoration.set(found.map((range) => ({ range, options: { inlineClassName: 'decoration-hide' } })));
    };
    updateDecoration();
    const disposable = editor.onDidChangeModelContent(() => {
      const val = editor.getValue({ lineEnding: '\n', preserveBOM: false });
      updateDecoration();
      try {
        const loaded = yaml.load(val);
        schemaRef.current(loaded);
        setValueRef.current(val);
        setErrorRef.current('');
      } catch (err) {
        setErrorRef.current(err.message);
      }
    });
    return () => {
      decoration.clear();
      disposable.dispose();
    };
  }, [editor, model]);
  const initializeEditor = React.useCallback(
    (element) => {
      if (!element || initialized) return;
      setInitialized(true);
      const createdModel = monaco.editor.createModel(config, 'yaml', monaco.Uri.parse('hydro://system/setting.yaml'));
      modelRef.current = createdModel;
      setModel(createdModel);
      const e = monaco.editor.create(element, {
        theme: dark ? 'vs-dark' : 'vs-light',
        lineNumbers: 'off',
        glyphMargin: true,
        lightbulb: { enabled: monaco.editor.ShowLightbulbIconMode.On },
        model: createdModel,
        minimap: { enabled: false },
        hideCursorInOverviewRuler: true,
        overviewRulerLanes: 0,
        overviewRulerBorder: false,
        fontFamily: codeFontFamily,
        fontLigatures: '',
        unicodeHighlight: {
          ambiguousCharacters: true,
        },
      });
      editorRef.current = e;
      editorCallback(e, createdModel, element);
      setEditor(e);
    },
    [config, monaco, editorCallback, codeFontFamily, initialized],
  );
  React.useEffect(() => {
    if (!editor || !model) return;
    const current = editor.getValue({ lineEnding: '\n', preserveBOM: false });
    const diff = diffLines(current, config);
    const ops: { range: any; text: string }[] = [];
    let cursor = 1;
    for (const line of diff) {
      if (line.added) {
        let range = model.getFullModelRange();
        range = range.setStartPosition(cursor, 0);
        range = range.setEndPosition(cursor, 0);
        ops.push({ range, text: line.value });
      } else if (line.removed) {
        let range = model.getFullModelRange();
        range = range.setStartPosition(cursor, 0);
        cursor += line.count;
        range = range.setEndPosition(cursor, 0);
        ops.push({ range, text: '' });
      } else cursor += line.count;
    }
    model.pushEditOperations([], ops, undefined);
  }, [editor, config]);
  React.useEffect(
    () => () => {
      const activeEditor = editorRef.current;
      const activeModel = modelRef.current;
      editorRef.current = null;
      modelRef.current = null;
      activeEditor?.dispose?.();
      activeModel?.dispose?.();
    },
    [],
  );
  return <div ref={initializeEditor} style={{ width: '100%', height: '80vh' }} />;
}

export default function ConfigEditor({ schema, config, monaco, Markdown, onSave, registerAction, sidebar, dynamic }) {
  const getValue = () => {
    try {
      return yaml.load(config);
    } catch (e) {
      return {};
    }
  };
  const [value, setValue] = React.useState(getValue);
  const [info, setInfo] = React.useState('');
  const [stringConfig, setStringConfig] = React.useState(config);
  const initial = React.useMemo(getValue, []);
  const { i18n } = React.useContext(ComponentsContext);

  const Form = React.useMemo(
    () =>
      createSchemasteryReact({
        locale: locales[i18n('__id')] || 'en-US',
        Markdown,
      }),
    [],
  );

  const updateFromForm = React.useCallback(
    (v) => {
      const newDump = yaml.dump(v);
      if (newDump === stringConfig) return;
      setStringConfig(newDump);
      setValue(v);
    },
    [stringConfig],
  );
  const updateFromMonaco = React.useCallback(
    (v) => {
      if (v === stringConfig) return;
      setStringConfig(v);
      setValue(yaml.load(v));
    },
    [stringConfig],
  );

  // FIXME: Otherwise first form change will be ignored
  React.useEffect(() => {
    let unmounted = false;
    let innerTimer: ReturnType<typeof setTimeout> | undefined;
    const outerTimer = setTimeout(() => {
      if (unmounted) return;
      updateFromMonaco(stringConfig === '{}' ? 'dummy: 1' : `${stringConfig}\n\ndummy: 1`);
      innerTimer = setTimeout(() => {
        if (unmounted) return;
        setStringConfig(stringConfig || '\n');
        setValue(yaml.load(stringConfig));
      }, 300);
    }, 300);
    return () => {
      unmounted = true;
      clearTimeout(outerTimer);
      if (innerTimer !== undefined) clearTimeout(innerTimer);
    };
  }, []);

  const [size, setSize] = React.useState([50, 50]);

  return (
    <div className="fullscreen-content" style={{ zIndex: 10 }}>
      <Allotment onChange={setSize}>
        <Allotment.Pane>
          <MonacoContainer
            editorCallback={registerAction}
            schema={schema}
            monaco={monaco}
            config={stringConfig}
            setValue={updateFromMonaco}
            setError={setInfo}
            size={size[0]}
            dark={document.documentElement.className.includes('theme--dark')}
          />
          <pre className="help-text">{info}</pre>
          <button onClick={() => onSave(stringConfig)} className="rounded primary button">
            {i18n('Save All Changes')}
          </button>
        </Allotment.Pane>
        <Allotment.Pane>
          <div
            style={{
              overflowY: 'scroll',
              top: 0,
              bottom: 0,
              left: 0,
              right: 0,
              position: 'absolute',
              marginLeft: 10,
            }}
          >
            <Form schema={schema} initial={initial} value={value} onChange={updateFromForm} dynamic={dynamic} />
          </div>
        </Allotment.Pane>
        {sidebar && <Allotment.Pane maxSize={220}>{sidebar}</Allotment.Pane>}
      </Allotment>
    </div>
  );
}
