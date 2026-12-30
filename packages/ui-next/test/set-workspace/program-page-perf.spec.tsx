import { EditorView } from '@codemirror/view';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import { codeDraftScope, flushEndCodeDrafts } from '../../src/pages/set-workspace/end-save';
import type { SetWorkspace, WorkspaceProblem, WsItem } from '../../src/pages/set-workspace/model';
import { ProgramProblemPage } from '../../src/pages/set-workspace/program-page';

const perfCounters = vi.hoisted(() => ({
  statementRenders: 0,
  extractSamplesCalls: 0,
}));

const transport = vi.hoisted(() => ({
  getJson: vi.fn<(path: string, fallback: string) => Promise<unknown>>(),
  postForm: vi.fn<(path: string, body: URLSearchParams, fallback: string) => Promise<Record<string, unknown>>>(),
  postJson: vi.fn<(path: string, body: Record<string, unknown>, fallback: string) => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return {
    ...actual,
    getJson: transport.getJson,
    postForm: transport.postForm,
    postJson: transport.postJson,
  };
});

vi.mock('@/lib/samples', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/samples')>();
  return {
    ...actual,
    extractSamples: (content: string) => {
      perfCounters.extractSamplesCalls += 1;
      return actual.extractSamples(content);
    },
  };
});

vi.mock('../../src/pages/set-workspace/problem-layout', async (importOriginal) => {
  const React = await import('react');
  const actual = await importOriginal<typeof import('../../src/pages/set-workspace/problem-layout')>();
  function TrackedStatementImpl(props: Parameters<typeof actual.WorkspaceStatement>[0]) {
    perfCounters.statementRenders += 1;
    return React.createElement(actual.WorkspaceStatement, props);
  }
  const TrackedStatement = React.memo(TrackedStatementImpl);
  return {
    ...actual,
    WorkspaceStatement: TrackedStatement,
  };
});

const TID = '64b8000000000000000000b1';
const LANGS: Record<string, string> = { 'cc.cc17': 'C++17', 'py.py3': 'Python 3' };

function bootstrap(): KryptonBootstrap {
  return {
    ui: 'next',
    version: 'test',
    locale: 'zh_CN',
    domain: { id: 'system', name: '系统域' },
    user: { id: 7, name: 'student', displayName: '学生', loggedIn: true, priv: 0, roles: [] },
    nav: [],
    urls: {},
    page: { template: 'set_workspace.html', data: {} },
  } as unknown as KryptonBootstrap;
}

function makeWorkspace(item: WsItem): SetWorkspace {
  return {
    kind: 'paper',
    flavor: 'paper',
    tid: TID,
    title: '性能测试试卷',
    description: '',
    mode: 'browser',
    phase: 'answering',
    locked: null,
    numbering: 'pta',
    rules: { autoSaveBeforeEnd: true, prohibitCodePaste: false, showDifficulty: false, discussion: false },
    officialRound: { id: 'round-perf-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
    window: {
      beginAt: '2026-10-18T06:00:00Z',
      endAt: '2099-10-18T08:00:00Z',
      personalEndAt: null,
      startAt: '2026-10-18T06:00:00Z',
      durationMinutes: 120,
      dueAt: null,
      lockAt: null,
    },
    groups: [
      {
        kind: item.kind,
        no: 1,
        name: '编程题',
        scoreEach: 100,
        items: [item],
      },
    ],
    totals: { problemCount: 1, maxScore: 100, answered: 0, score: null, accepted: null, showScore: false },
    verdictVisible: true,
    objectiveVerdictVisible: true,
    team: null,
    paper: null,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '学生', studentId: '20260001' },
    action: { canStart: false, canFinalize: true, canAttend: false, canUnrank: false, canSubmit: true, attended: true, canRetake: false },
    urls: {
      back: null,
      manage: null,
      overview: `/paper/${TID}`,
      problem: null,
      submit: null,
      pretest: `/paper/${TID}/pretest/__PID__`,
      submitCode: `/paper/${TID}/submit-code/__PID__`,
      recordDetail: '/record/__RID__',
      records: '/record',
      ranking: null,
      clarify: null,
      print: null,
      start: null,
      attend: null,
      draftList: null,
      draftUpsert: null,
      submitKind: null,
      lockKind: null,
      finalize: null,
      virtual: null,
      practice: null,
      teamProblem: null,
    },
  };
}

function replaceCodeMirror(text: string): void {
  const editorDom = document.querySelector('.cm-editor');
  if (!editorDom) throw new Error('CodeMirror editor missing');
  const view = EditorView.findFromDOM(editorDom as HTMLElement);
  if (!view) throw new Error('CodeMirror view missing');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
}

beforeEach(() => {
  perfCounters.statementRenders = 0;
  perfCounters.extractSamplesCalls = 0;
  localStorage.clear();
  sessionStorage.clear();
  transport.getJson.mockResolvedValue({ rdocs: [] });
  transport.postJson.mockResolvedValue({ rid: 'r-perf-1' });
  transport.postForm.mockResolvedValue({ ok: true });
});

afterEach(() => {
  flushEndCodeDrafts();
  vi.useRealTimers();
});

describe('perf-066 ProgramProblemPage keystroke performance', () => {
  it('keeps WorkspaceStatement and extractSamples memoized and batches storage writes across rapid keystrokes', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const item: WsItem = {
      pid: 1001,
      label: '7-1',
      title: 'A+B',
      kind: 'programming',
      score: 100,
      state: 'empty',
      submits: 0,
      lastScore: null,
    };
    const ws = makeWorkspace(item);
    const problem: WorkspaceProblem = {
      title: 'A+B',
      content: '输入两个数。\n\n```input1\n1 2\n```\n\n```output1\n3\n```',
      questions: null,
      programKind: 'programming',
      attachments: [],
      raw: { config: { type: 'default', langs: ['cc.cc17', 'py.py3'] } },
    };
    const problems = new Map([[1001, problem]]);
    const bs = bootstrap();
    const localKey = `ws-code:${codeDraftScope(ws, bs)}:1001`;
    const sessionKey = `set-end-save:${codeDraftScope(ws, bs)}`;

    const view = render(
      <BootstrapProvider bootstrap={bs}>
        <ProgramProblemPage ws={ws} item={item} problems={problems} langRange={LANGS} />
      </BootstrapProvider>,
    );

    const initialStatementRenders = perfCounters.statementRenders;
    const initialExtractCalls = perfCounters.extractSamplesCalls;
    expect(initialStatementRenders).toBe(1);
    expect(initialExtractCalls).toBe(1);

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    for (let i = 1; i <= 6; i++) {
      act(() => replaceCodeMirror(`int x = ${i};`));
    }

    // Statement and sample extraction must NOT re-run on keystrokes.
    expect(perfCounters.statementRenders).toBe(initialStatementRenders);
    expect(perfCounters.extractSamplesCalls).toBe(initialExtractCalls);

    // Rapid keystrokes coalesce: leading write (1) for localStorage, 0 synchronous writes for end-save.
    const localWritesBeforeTimer = setItemSpy.mock.calls.filter(([k]) => k === localKey);
    const sessionWritesBeforeTimer = setItemSpy.mock.calls.filter(([k]) => k === sessionKey);
    expect(localWritesBeforeTimer.length).toBe(1);
    expect(sessionWritesBeforeTimer.length).toBe(0);

    // Unmounting flushes the latest keystroke synchronously to both localStorage and end-save sessionStorage.
    view.unmount();
    expect(localStorage.getItem(localKey)).toBe('int x = 6;');
    expect(JSON.parse(sessionStorage.getItem(sessionKey) ?? '[]')).toMatchObject([
      { pid: 1001, code: 'int x = 6;', lang: 'cc.cc17' },
    ]);
  });

  it('keeps FunctionRegionEditor CodeMirror mounted and stable across keystrokes in structured workbench', () => {
    const item: WsItem = {
      pid: 2001,
      label: '6-1',
      title: '函数题',
      kind: 'function',
      score: 100,
      state: 'empty',
      submits: 0,
      lastScore: null,
    };
    const ws = makeWorkspace(item);
    const problem: WorkspaceProblem = {
      title: '函数题',
      content: '完成函数 add。',
      questions: null,
      programKind: 'function',
      attachments: [],
      raw: {
        config: {
          type: 'function',
          template: {
            lang: 'cc.cc17',
            surface: [
              { type: 'code', code: 'int add(int a, int b) {' },
              { type: 'region', id: 'body', title: '函数体' },
              { type: 'code', code: '}' },
            ],
          },
        },
      },
    };
    const problems = new Map([[2001, problem]]);
    const { container } = render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <ProgramProblemPage ws={ws} item={item} problems={problems} langRange={LANGS} />
      </BootstrapProvider>,
    );

    const editorBefore = container.querySelector('.cm-editor');
    expect(editorBefore).not.toBeNull();
    const initialStatementRenders = perfCounters.statementRenders;

    act(() => replaceCodeMirror('return a + b;'));
    act(() => replaceCodeMirror('return a + b + 0;'));

    expect(container.querySelector('.cm-editor')).toBe(editorBefore);
    expect(perfCounters.statementRenders).toBe(initialStatementRenders);
  });

  it('flushes buffered localStorage edits before re-reading when item.submits updates within the 300ms debounce window', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const initialItem: WsItem = {
      pid: 1001,
      label: '7-1',
      title: 'A+B',
      kind: 'programming',
      score: 100,
      state: 'empty',
      submits: 0,
      lastScore: null,
    };
    const ws = makeWorkspace(initialItem);
    const problem: WorkspaceProblem = {
      title: 'A+B',
      content: '输入两个数。',
      questions: null,
      programKind: 'programming',
      attachments: [],
      raw: { config: { type: 'default', langs: ['cc.cc17', 'py.py3'] } },
    };
    const problems = new Map([[1001, problem]]);
    const bs = bootstrap();
    const localKey = `ws-code:${codeDraftScope(ws, bs)}:1001`;

    const view = render(
      <BootstrapProvider bootstrap={bs}>
        <ProgramProblemPage ws={ws} item={initialItem} problems={problems} langRange={LANGS} />
      </BootstrapProvider>,
    );

    // First edit writes on leading edge; second edit is buffered inside the 300ms debounce window.
    act(() => replaceCodeMirror('int v = 1;'));
    act(() => replaceCodeMirror('int v = 2;'));
    expect(localStorage.getItem(localKey)).toBe('int v = 1;');

    // Simulate item.submits changing (same draftKey) BEFORE the 300ms timer fires.
    const nextItem: WsItem = { ...initialItem, submits: 1 };
    const nextWs = makeWorkspace(nextItem);
    view.rerender(
      <BootstrapProvider bootstrap={bs}>
        <ProgramProblemPage ws={nextWs} item={nextItem} problems={problems} langRange={LANGS} />
      </BootstrapProvider>,
    );

    // The layout effect MUST flush the pending draft first instead of reverting to stale localStorage.
    expect(localStorage.getItem(localKey)).toBe('int v = 2;');
    const editorDom = document.querySelector('.cm-editor') as HTMLElement | null;
    expect(editorDom).not.toBeNull();
    const cmView = EditorView.findFromDOM(editorDom!);
    expect(cmView?.state.doc.toString()).toBe('int v = 2;');
  });

  it('registers formal text-mode program_fill objective answers once without re-running on keystrokes (T06-C-04 / t09-3-01)', () => {
    const item: WsItem = {
      pid: 3001,
      label: '5-1',
      title: '文本填空',
      kind: 'program_fill',
      score: 20,
      state: 'empty',
      submits: 0,
      lastScore: null,
    };
    const ws = makeWorkspace(item);
    const problem: WorkspaceProblem = {
      title: '文本填空',
      content: '补全代码。',
      questions: null,
      programKind: 'program_fill',
      attachments: [],
      raw: {
        config: {
          type: 'program_fill',
          mode: 'text',
          langs: ['cc.cc17'],
          template: {
            lang: 'cc.cc17',
            surface: [
              { type: 'code', code: 'int x = ' },
              { type: 'region', id: 'r1', title: '第 1 空', prompt: '初值' },
              { type: 'code', code: ';\n' },
            ],
          },
        },
      },
    };
    const problems = new Map([[3001, problem]]);
    const registerObjectiveAnswers = vi.fn(() => () => undefined);

    render(
      <BootstrapProvider bootstrap={bootstrap()}>
        <ProgramProblemPage
          ws={ws}
          item={item}
          problems={problems}
          langRange={LANGS}
          registerObjectiveAnswers={registerObjectiveAnswers}
        />
      </BootstrapProvider>,
    );

    const input = screen.getByLabelText('第 1 空');
    for (const val of ['(', '(a', '(a+', '(a+b', '(a+b)']) {
      fireEvent.change(input, { target: { value: val } });
    }
    expect(registerObjectiveAnswers).toHaveBeenCalledTimes(1);
  });
});
