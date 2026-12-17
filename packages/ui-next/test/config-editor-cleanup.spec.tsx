import { act, render } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('schemastery-react/lib/schemastery-react.css', () => ({}));
vi.mock('allotment', () => {
  const Pane = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Allotment = Object.assign(({ children }: { children?: ReactNode }) => <div>{children}</div>, { Pane });
  return { Allotment };
});
vi.mock('schemastery-react', () => ({
  createSchemasteryReact: () =>
    function MockSchemaForm() {
      return <div data-testid="mock-schema-form" />;
    },
}));

// Load via Vite glob so ui-next's strict composite tsconfig does not pull legacy packages/components into its rootDir.
const configEditorModules = import.meta.glob('../../components/frontend/ConfigEditor.tsx');

interface ConfigEditorProps {
  schema: (value: unknown) => unknown;
  config: string;
  monaco: unknown;
  Markdown?: unknown;
  onSave: (value: string) => void;
  registerAction: (editor: unknown, model: unknown, element: HTMLElement) => void;
  sidebar?: ReactNode;
  dynamic?: boolean;
}

async function loadConfigEditor(): Promise<ComponentType<ConfigEditorProps>> {
  const entry = Object.entries(configEditorModules).find(([key]) => key.endsWith('ConfigEditor.tsx'));
  if (!entry) throw new Error('ConfigEditor.tsx not found');
  const mod = (await entry[1]()) as { default?: ComponentType<ConfigEditorProps> };
  if (!mod.default) throw new Error('ConfigEditor default export missing');
  return mod.default;
}

function createMockMonaco(initialText: string) {
  let content = initialText;
  let changeListener: (() => void) | null = null;
  const events: string[] = [];

  const decoration = {
    set: vi.fn(),
    clear: vi.fn(() => {
      events.push('decoration.clear');
    }),
  };

  const contentDisposable = {
    dispose: vi.fn(() => {
      events.push('disposable.dispose');
      changeListener = null;
    }),
  };

  const makeRange = () => ({
    setStartPosition() {
      return makeRange();
    },
    setEndPosition() {
      return makeRange();
    },
  });

  const model = {
    findMatches: vi.fn(() => [{ range: makeRange() }]),
    getFullModelRange: vi.fn(() => makeRange()),
    pushEditOperations: vi.fn((_before: unknown, ops: Array<{ text: string }>) => {
      // Keep mock content aligned when parent syncs config back down.
      if (ops.length > 0) {
        content = ops.map((op) => op.text).join('') || content;
      }
    }),
    dispose: vi.fn(() => {
      events.push('model.dispose');
    }),
  };

  const editor = {
    layout: vi.fn(),
    createDecorationsCollection: vi.fn(() => decoration),
    onDidChangeModelContent: vi.fn((cb: () => void) => {
      changeListener = cb;
      return contentDisposable;
    }),
    getValue: vi.fn(() => content),
    dispose: vi.fn(() => {
      events.push('editor.dispose');
    }),
  };

  const monaco = {
    Uri: {
      parse: vi.fn((uri: string) => uri),
    },
    editor: {
      ShowLightbulbIconMode: { On: 'on' },
      remeasureFonts: vi.fn(),
      createModel: vi.fn((value: string) => {
        content = value;
        return model;
      }),
      create: vi.fn(() => editor),
    },
  };

  return {
    monaco,
    editor,
    model,
    decoration,
    contentDisposable,
    events,
    simulateEdit(next: string) {
      content = next;
      changeListener?.();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('configEditor Monaco and timer cleanup (MEM-009)', () => {
  it('creates Monaco decorations once across repeated edits and clears/disposes all resources on unmount', async () => {
    vi.useFakeTimers();
    const ConfigEditor = await loadConfigEditor();
    const mock = createMockMonaco('host: localhost\n');
    const schema = vi.fn((v: unknown) => v);
    const onSave = vi.fn();
    const registerAction = vi.fn();
    const Markdown = () => null;

    const view = render(
      <ConfigEditor
        schema={schema}
        config="host: localhost\n"
        monaco={mock.monaco}
        Markdown={Markdown}
        onSave={onSave}
        registerAction={registerAction}
      />,
    );

    expect(mock.editor.createDecorationsCollection).toHaveBeenCalledTimes(1);
    expect(mock.editor.onDidChangeModelContent).toHaveBeenCalledTimes(1);

    // Repeated edits update stringConfig (changing setValue closure identity) but must NOT recreate decorations or re-subscribe.
    act(() => {
      mock.simulateEdit('host: example.com\n');
    });
    act(() => {
      mock.simulateEdit('host: updated.example.com\n');
    });
    act(() => {
      mock.simulateEdit('host: final.example.com\n');
    });

    expect(mock.editor.createDecorationsCollection).toHaveBeenCalledTimes(1);
    expect(mock.editor.onDidChangeModelContent).toHaveBeenCalledTimes(1);
    expect(schema).toHaveBeenCalledTimes(3);

    // Latest schema/error handling still works through refs.
    const nextSchema = vi.fn(() => {
      throw new Error('invalid config schema');
    });
    view.rerender(
      <ConfigEditor
        schema={nextSchema}
        config="host: localhost\n"
        monaco={mock.monaco}
        Markdown={Markdown}
        onSave={onSave}
        registerAction={registerAction}
      />,
    );
    expect(mock.editor.createDecorationsCollection).toHaveBeenCalledTimes(1);
    act(() => {
      mock.simulateEdit('host: bad\n');
    });
    expect(nextSchema).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.help-text')?.textContent).toBe('invalid config schema');

    // Unmount clears decorations, disposes listener, then disposes editor before model.
    view.unmount();
    expect(mock.decoration.clear).toHaveBeenCalledTimes(1);
    expect(mock.contentDisposable.dispose).toHaveBeenCalledTimes(1);
    expect(mock.editor.dispose).toHaveBeenCalledTimes(1);
    expect(mock.model.dispose).toHaveBeenCalledTimes(1);
    expect(mock.events).toEqual([
      'decoration.clear',
      'disposable.dispose',
      'editor.dispose',
      'model.dispose',
    ]);
    expect(mock.events.indexOf('decoration.clear')).toBeLessThan(mock.events.indexOf('editor.dispose'));
    expect(mock.events.indexOf('disposable.dispose')).toBeLessThan(mock.events.indexOf('editor.dispose'));
    expect(mock.events.indexOf('editor.dispose')).toBeLessThan(mock.events.indexOf('model.dispose'));
  });

  it('clears nested startup timers when unmounted before outer or inner timeout fires', async () => {
    vi.useFakeTimers();
    const ConfigEditor = await loadConfigEditor();
    const Markdown = () => null;

    // Case 1: unmount before outer 300ms timeout fires.
    const firstMock = createMockMonaco('{}');
    const firstView = render(
      <ConfigEditor
        schema={(v) => v}
        config="{}"
        monaco={firstMock.monaco}
        Markdown={Markdown}
        onSave={vi.fn()}
        registerAction={vi.fn()}
      />,
    );
    firstView.unmount();
    firstMock.model.pushEditOperations.mockClear();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(firstMock.model.pushEditOperations).not.toHaveBeenCalled();

    // Case 2: outer 300ms fires and schedules inner 300ms timer, then unmount before inner fires.
    const secondMock = createMockMonaco('a: 1');
    const secondView = render(
      <ConfigEditor
        schema={(v) => v}
        config="a: 1"
        monaco={secondMock.monaco}
        Markdown={Markdown}
        onSave={vi.fn()}
        registerAction={vi.fn()}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(300);
    });
    secondView.unmount();
    secondMock.model.pushEditOperations.mockClear();
    const consoleErrorSpy = vi.spyOn(console, 'error');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(secondMock.model.pushEditOperations).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
