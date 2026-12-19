import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Annotation, Compartment, EditorState, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { structuredCodeLanguageExtension } from '@/lib/structured-code-language';
import { mapStructuredLineRanges, type StructuredLineRange } from '@/lib/structured-code-ranges';

export type AuthorLineRange = StructuredLineRange;

export interface AuthorLineSelection {
  startLine: number;
  endLine: number;
  expanded: boolean;
}

const setAuthorRanges = StateEffect.define<AuthorLineRange[]>();
const externalSyncAnnotation = Annotation.define<boolean>();

function cloneAuthorRanges(ranges: readonly AuthorLineRange[]): AuthorLineRange[] {
  return ranges.map((range) => ({ ...range }));
}

function sameAuthorRanges(left: readonly AuthorLineRange[], right: readonly AuthorLineRange[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (
      a.key !== b.key ||
      a.startLine !== b.startLine ||
      a.endLine !== b.endLine ||
      a.state !== b.state ||
      Boolean(a.invalid) !== Boolean(b.invalid)
    ) {
      return false;
    }
  }
  return true;
}

function rangeForLine(ranges: readonly AuthorLineRange[], line: number): AuthorLineRange | undefined {
  return ranges.find((range) => range.startLine <= line && line < range.endLine);
}

const authorRangesField = StateField.define<AuthorLineRange[]>({
  create: () => [],
  update(value, tr) {
    let next = value;
    let explicit = false;
    for (const effect of tr.effects) {
      if (effect.is(setAuthorRanges)) {
        next = effect.value;
        explicit = true;
      }
    }
    if (!explicit && tr.docChanged) {
      next = mapStructuredLineRanges(tr.startState.doc, tr.newDoc, tr.changes, next);
    }
    return next;
  },
});

function readOnlyExtensions(readOnly: boolean): Extension[] {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({ 'aria-label': '私有完整模板源码', 'aria-readonly': String(readOnly) }),
  ];
}

function supportsSrgbColorMix(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('color', 'color-mix(in srgb, white, black)');
}

function selectedWholeLines(state: EditorState): AuthorLineSelection | null {
  const range = state.selection.main;
  if (range.empty) return null;
  const start = state.doc.lineAt(range.from);
  const lastSelectedPosition = Math.max(range.from, range.to - 1);
  const end = state.doc.lineAt(lastSelectedPosition);
  return {
    startLine: start.number - 1,
    endLine: end.number,
    expanded: range.from !== start.from || range.to !== end.to,
  };
}

export function StructuredRegionAuthorEditor({
  lang,
  source,
  ranges,
  onSourceChange,
  onSelectionChange,
  readOnly = false,
}: {
  lang: string;
  source: string;
  ranges: AuthorLineRange[];
  onSourceChange: (source: string, ranges: AuthorLineRange[]) => void;
  onSelectionChange: (selection: AuthorLineSelection | null) => void;
  readOnly?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const sourceRef = useRef(source);
  const rangesRef = useRef(ranges);
  const langRef = useRef(lang);
  const readOnlyRef = useRef(readOnly);
  const sourceChangeRef = useRef(onSourceChange);
  const selectionChangeRef = useRef(onSelectionChange);
  const gutterAnchorRef = useRef<number | null>(null);
  const languageCompartmentRef = useRef(new Compartment());
  const readOnlyCompartmentRef = useRef(new Compartment());
  const lineNumbersCompartmentRef = useRef(new Compartment());
  const appliedLangRef = useRef<string | null>(null);
  const appliedReadOnlyRef = useRef<boolean | null>(null);

  sourceRef.current = source;
  rangesRef.current = ranges;
  langRef.current = lang;
  readOnlyRef.current = readOnly;
  sourceChangeRef.current = onSourceChange;
  selectionChangeRef.current = onSelectionChange;

  const createLineNumbers = useRef<() => Extension>(() => {
    const selectGutterLines = (view: EditorView, lineFrom: number) => {
      if (gutterAnchorRef.current === null) gutterAnchorRef.current = lineFrom;
      const anchor = gutterAnchorRef.current;
      const from = Math.min(anchor, lineFrom);
      const toLine = view.state.doc.lineAt(Math.max(anchor, lineFrom));
      view.dispatch({ selection: { anchor: from, head: toLine.to }, scrollIntoView: true });
    };
    return lineNumbers({
      formatNumber: (lineNo, currentState) => {
        const range = rangeForLine(currentState.field(authorRangesField), lineNo - 1);
        const marker = range?.invalid ? '!' : range?.state === 'public' ? '公' : range?.state === 'answer' ? '答' : '私';
        return `${marker} ${lineNo}`;
      },
      domEventHandlers: {
        mousedown(view, line, event) {
          if ((event as MouseEvent).button !== 0) return false;
          gutterAnchorRef.current = line.from;
          selectGutterLines(view, line.from);
          event.preventDefault();
          return true;
        },
        mousemove(view, line, event) {
          if (gutterAnchorRef.current === null || !((event as MouseEvent).buttons & 1)) return false;
          selectGutterLines(view, line.from);
          event.preventDefault();
          return true;
        },
        mouseup() {
          gutterAnchorRef.current = null;
          return false;
        },
      },
    });
  });

  useEffect(() => {
    if (!hostRef.current) return;
    const initialLang = langRef.current;
    const initialReadOnly = readOnlyRef.current;
    appliedLangRef.current = initialLang;
    appliedReadOnlyRef.current = initialReadOnly;

    const state = EditorState.create({
      doc: sourceRef.current,
      extensions: [
        authorRangesField.init(() => cloneAuthorRanges(rangesRef.current)),
        lineNumbersCompartmentRef.current.of(createLineNumbers.current()),
        history(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        keymap.of([indentWithTab, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap]),
        languageCompartmentRef.current.of(structuredCodeLanguageExtension(initialLang)),
        readOnlyCompartmentRef.current.of(readOnlyExtensions(initialReadOnly)),
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          const isExternalSync = update.transactions.some((tr) => tr.annotation(externalSyncAnnotation));
          if (update.docChanged && !isExternalSync) {
            sourceChangeRef.current(
              update.state.doc.toString(),
              cloneAuthorRanges(update.state.field(authorRangesField)),
            );
          }
          if (update.docChanged || update.selectionSet) selectionChangeRef.current(selectedWholeLines(update.state));
        }),
        EditorView.decorations.compute(['doc', authorRangesField], (current) => {
          const currentRanges = current.field(authorRangesField);
          const decorations: Array<{ from: number; value: Decoration }> = [];
          for (const range of currentRanges) {
            if (range.startLine < 0 || range.endLine <= range.startLine || range.endLine > current.doc.lines) continue;
            for (let line = range.startLine; line < range.endLine; line++) {
              const className = range.invalid
                ? 'krypton-structured-line-invalid'
                : range.state === 'public'
                  ? 'krypton-structured-line-public'
                  : 'krypton-structured-line-answer';
              decorations.push({ from: current.doc.line(line + 1).from, value: Decoration.line({ class: className }) });
            }
          }
          return Decoration.set(
            decorations.sort((a, b) => a.from - b.from).map(({ from, value }) => value.range(from)),
            true,
          );
        }),
        EditorView.theme({
          '&': {
            height: '100%',
            fontSize: '13px',
            color: 'var(--fg)',
            ...(supportsSrgbColorMix()
              ? { backgroundColor: 'color-mix(in srgb, var(--muted) 32%, var(--background))' }
              : { backgroundColor: 'var(--surface)' }),
          },
          '.cm-scroller': {
            height: '100%',
            overflow: 'auto',
            backgroundColor: 'inherit',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
          },
          '.cm-gutters': {
            minHeight: '100%',
            color: 'var(--fg-muted)',
            ...(supportsSrgbColorMix()
              ? { backgroundColor: 'color-mix(in srgb, var(--muted) 68%, var(--background))' }
              : { backgroundColor: 'var(--surface-sunken)' }),
            borderRight: '1px solid var(--line)',
          },
          '.cm-gutter': { minHeight: '100%' },
          '.cm-content': { minHeight: '100%', padding: '12px 0', backgroundColor: 'transparent' },
          '.cm-activeLineGutter': supportsSrgbColorMix()
            ? { backgroundColor: 'color-mix(in srgb, var(--brand-solid) 10%, transparent)' }
            // ds-allow DS003: Chrome < 111 不支持 color-mix，降级半透明当前行号高亮
            : { backgroundColor: 'rgba(85, 119, 229, 0.12)' },
          '.cm-lineNumbers .cm-gutterElement': { minWidth: '4.5rem', cursor: 'pointer' },
          '.krypton-structured-line-public': supportsSrgbColorMix()
            ? { backgroundColor: 'color-mix(in srgb, var(--success-solid) 12%, transparent)' }
            // ds-allow DS003: Chrome < 111 不支持 color-mix，降级公开区行高亮
            : { backgroundColor: 'rgba(0, 145, 72, 0.14)' },
          '.krypton-structured-line-answer': supportsSrgbColorMix()
            ? { backgroundColor: 'color-mix(in srgb, var(--brand-solid) 14%, transparent)' }
            // ds-allow DS003: Chrome < 111 不支持 color-mix，降级作答区行高亮
            : { backgroundColor: 'rgba(85, 119, 229, 0.16)' },
          '.krypton-structured-line-invalid': supportsSrgbColorMix()
            ? { backgroundColor: 'color-mix(in srgb, var(--danger-solid) 20%, transparent)' }
            // ds-allow DS003: Chrome < 111 不支持 color-mix，降级无效区行高亮
            : { backgroundColor: 'rgba(205, 43, 49, 0.22)' },
        }),
      ],
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    selectionChangeRef.current(selectedWholeLines(state));
    const clearGutterAnchor = () => {
      gutterAnchorRef.current = null;
    };
    window.addEventListener('mouseup', clearGutterAnchor);
    return () => {
      window.removeEventListener('mouseup', clearGutterAnchor);
      view.destroy();
      viewRef.current = null;
      appliedLangRef.current = null;
      appliedReadOnlyRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || appliedLangRef.current === lang) return;
    appliedLangRef.current = lang;
    view.dispatch({
      effects: languageCompartmentRef.current.reconfigure(structuredCodeLanguageExtension(lang)),
    });
  }, [lang]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || appliedReadOnlyRef.current === readOnly) return;
    appliedReadOnlyRef.current = readOnly;
    view.dispatch({
      effects: readOnlyCompartmentRef.current.reconfigure(readOnlyExtensions(readOnly)),
    });
  }, [readOnly]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === source) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: source },
      effects: [
        setAuthorRanges.of(cloneAuthorRanges(rangesRef.current)),
        lineNumbersCompartmentRef.current.reconfigure(createLineNumbers.current()),
      ],
      annotations: externalSyncAnnotation.of(true),
    });
  }, [source]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (sameAuthorRanges(view.state.field(authorRangesField), ranges)) return;
    view.dispatch({
      effects: [
        setAuthorRanges.of(cloneAuthorRanges(ranges)),
        lineNumbersCompartmentRef.current.reconfigure(createLineNumbers.current()),
      ],
    });
  }, [ranges]);

  return (
    <div
      ref={hostRef}
      className="min-h-0 min-h-80 w-full flex-1 overflow-hidden rounded-lg border border-line bg-surface-sunken"
      aria-label="私有完整模板编辑器；行号前公、答、私分别表示公开、作答和私有"
    />
  );
}
