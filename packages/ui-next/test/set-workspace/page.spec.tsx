import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap.tsx';
import { codeDraftScope } from '../../src/pages/set-workspace/end-save';
import { formatMoment } from '../../src/pages/problem-sets/model.ts';
import { PageResolver } from '../../src/pages/resolver.tsx';
import { SetWorkspacePage } from '../../src/pages/set-workspace/page.tsx';
import { sectionHref, type SetWorkspace, type WsGroup, type WsItem, type WsPaper, type WsUrls } from '../../src/pages/set-workspace/model.ts';

const transport = vi.hoisted(() => ({
  getJson: vi.fn<(path: string, fallback: string) => Promise<unknown>>(),
  postForm: vi.fn<(path: string, body: URLSearchParams, fallback: string) => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/pages/teach/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/pages/teach/api')>();
  return { ...actual, getJson: transport.getJson, postForm: transport.postForm };
});

const TID = '64b8000000000000000000a1';
const NOW_ISO = '2026-10-18T06:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const MINUTE_MS = 60_000;
const SINGLE_PID = 1001;
const PROGRAM_PID = 1002;
const PROGRAM_TITLE = '最短路计数';
const PROGRAM_BODY = '给定一张无向图，求最短路条数。';
const SINGLE_BODY = '下列结构中后进先出的是。';
const OVERVIEW_ONLY = '只在概览出现的说明。';
const KIND_SUMMARY = '1 题 · 每题 5 分';
const TITLE = '期中机考工作台';
const COLUMN_KEY = `ws-col:${TID}`;
const ATTEND_FALLBACK = '开始做作业失败。';
const HOMEWORK_DRAFT = `/homework/${TID}/draft`;
const HOMEWORK_UPSERT = `${HOMEWORK_DRAFT}/__PID__`;
const HOMEWORK_SUBMIT = `/homework/${TID}/submit-kind`;
const PAPER_DRAFT = `/paper/${TID}/draft`;
const PAPER_START = `/paper/${TID}/start`;
const HOMEWORK_ATTEND = `/homework/${TID}`;
const PAPER_FINALIZE = `/paper/${TID}/finalize`;
const PAPER_UPSERT = `/paper/${TID}/draft/__PID__`;
const STARTED_AT = '2026-10-18T05:00:00.000Z';
const UNSAVED_NOTE = '还有未保存的修改。请先保存本题型答案，或放弃这些修改后再交卷。交卷不会自动保存。';
const PROGRAM_CODE = 'int answer = 1;';
const CHOICE_KEY = '1';
const PRINT_URL = `/exam-mode/${TID}/print`;
const FAR_END_ISO = '2026-10-18T18:00:00+08:00';
const SHORT_END_ISO = new Date(NOW + 40 * MINUTE_MS + 20_000).toISOString();
const OPEN_AT = '2026-10-19T08:15:00+08:00';
const LATER_START = '2026-10-20T09:30:00+08:00';
const FAR_END_LABEL = formatMoment(FAR_END_ISO, NOW);
const SHORT_END_LABEL = formatMoment(SHORT_END_ISO, NOW);
const OPEN_LABEL = formatMoment(OPEN_AT, NOW);
const LATER_START_LABEL = formatMoment(LATER_START, NOW);
const START_DIALOG = `开始后计时 120 分钟，中途不能暂停；${FAR_END_LABEL} 统一截止。`;
const SHORT_DIALOG = `现在开始只剩 40 分钟，${SHORT_END_LABEL} 统一截止。`;
const FINALIZE_COPY = '交卷后不能再修改答案。已作答 3 / 8。';
const NEED_START_COPY = '点「开始作答」后才能看到题目';
const NEED_ATTEND_COPY = '点「开始做作业」后才能看到题目';
const CONTEST_LOCK_COPY = '报名后，比赛开始时这里出现题目';
const CLIENT_TITLE = '请在机房客户端进入';
const CLIENT_PROBLEM = '这场考试只能在机房电脑上的 Krypton 客户端里作答';
const CLIENT_OVERVIEW = '这场考试只能用机房电脑上的 Krypton 客户端参加。在浏览器里只能查看说明和公告。';
const NOT_STARTED_COPY = '开始后才能看到题目';
const NOT_OPEN_COPY = '开放后才能看到题目';
const VIEW_CLOSED_COPY = '比赛结束后不能查看题目。';

type WorkspacePage = () => ReactElement;
type WorkspaceKind = SetWorkspace['kind'];

interface WorkspaceOptions {
  kind?: WorkspaceKind;
  flavor?: SetWorkspace['flavor'];
  phase?: SetWorkspace['phase'];
  mode?: SetWorkspace['mode'];
  locked?: SetWorkspace['locked'];
  groups?: WsGroup[];
  answered?: number;
  problemCount?: number;
  durationMinutes?: number | null;
  beginAt?: string;
  endAt?: string;
  dueAt?: string | null;
  startAt?: string | null;
  draftList?: string | null;
  draftUpsert?: string | null;
  start?: string | null;
  attend?: string | null;
  finalize?: string | null;
  ranking?: string | null;
  clarify?: string | null;
  print?: string | null;
  canFinalize?: boolean;
  canSubmit?: boolean;
  paper?: WsPaper | null;
  codePolicy?: SetWorkspace['codePolicy'];
  officialRound?: SetWorkspace['officialRound'];
  practice?: SetWorkspace['practice'];
  rules?: SetWorkspace['rules'];
  urls?: Partial<WsUrls>;
}

interface PageExtra {
  langRange?: unknown;
  omitLang?: boolean;
  choiceKey?: string;
}

interface FormCall {
  path: string;
  body: URLSearchParams;
  fallback: string;
}

function overviewOf(kind: WorkspaceKind): string {
  if (kind === 'homework') return `/homework/${TID}`;
  if (kind === 'paper') return `/paper/${TID}`;
  return `/contest/${TID}`;
}

function singleItem(state: WsItem['state'] = 'empty'): WsItem {
  return {
    pid: SINGLE_PID,
    label: '2-1',
    title: '队列和栈',
    kind: 'single',
    score: 5,
    state,
    submits: 0,
    lastScore: null,
  };
}

function programItem(state: WsItem['state'] = 'empty'): WsItem {
  return {
    pid: PROGRAM_PID,
    label: '7-1',
    title: PROGRAM_TITLE,
    kind: 'programming',
    score: 25,
    state,
    submits: 0,
    lastScore: null,
  };
}

function singleGroup(state: WsItem['state'] = 'empty'): WsGroup {
  return {
    kind: 'single', no: 2, name: '单选题', scoreEach: 5, items: [singleItem(state)],
  };
}

function programGroup(state: WsItem['state'] = 'empty'): WsGroup {
  return {
    kind: 'programming', no: 7, name: '编程题', scoreEach: 25, items: [programItem(state)],
  };
}

function paperFacts(): WsPaper {
  return {
    score: null,
    passed: null,
    judging: false,
    passScore: 60,
    attemptLimit: null,
    attemptsUsed: 0,
    canRetake: false,
    submitByKind: false,
    lockedKinds: [],
  };
}

function objectivePayload(item: WsItem, choiceKey = 'main'): Record<string, unknown> {
  return {
    docId: `doc-${item.pid}`,
    pid: item.pid,
    title: item.title,
    content: SINGLE_BODY,
    config: {
      type: 'objective',
      questions: [{
        key: choiceKey, kind: 'single', score: item.score, prompt: '作答', choices: ['队列', '栈'],
      }],
    },
  };
}

function programmingPayload(item: WsItem): Record<string, unknown> {
  return {
    docId: `doc-${item.pid}`,
    pid: item.pid,
    title: item.title,
    content: PROGRAM_BODY,
    config: { type: 'programming' },
  };
}

function problemRecord(groups: readonly WsGroup[], choiceKey = 'main'): Record<string, unknown> {
  const problems: Record<string, unknown> = {};
  for (const group of groups) {
    for (const item of group.items) {
      const programming = item.kind === 'programming' || item.kind === 'program_fill' || item.kind === 'function';
      problems[String(item.pid)] = programming ? programmingPayload(item) : objectivePayload(item, choiceKey);
    }
  }
  return problems;
}

function workspace(options: WorkspaceOptions = {}): SetWorkspace {
  const kind = options.kind ?? 'homework';
  const flavor = options.flavor ?? (kind === 'contest' ? 'acm' : kind);
  const overview = overviewOf(kind);
  const groups = options.groups ?? [singleGroup(), programGroup()];
  return {
    kind,
    flavor,
    practice: options.practice,
    codePolicy: options.codePolicy,
    officialRound: options.officialRound,
    rules: options.rules,
    tid: TID,
    title: TITLE,
    description: OVERVIEW_ONLY,
    mode: options.mode ?? 'browser',
    phase: options.phase ?? 'answering',
    locked: options.locked === undefined ? null : options.locked,
    numbering: kind === 'contest' ? 'letter' : 'pta',
    window: {
      beginAt: options.beginAt ?? '2026-10-18T08:00:00+08:00',
      endAt: options.endAt ?? '2026-10-22T23:59:00+08:00',
      dueAt: options.dueAt === undefined ? (kind === 'homework' ? '2026-10-20T23:59:00+08:00' : null) : options.dueAt,
      durationMinutes: options.durationMinutes === undefined ? null : options.durationMinutes,
      startAt: options.startAt === undefined ? null : options.startAt,
      personalEndAt: null,
      lockAt: null,
    },
    groups,
    totals: {
      problemCount: options.problemCount ?? groups.reduce((sum, group) => sum + group.items.length, 0),
      maxScore: flavor === 'acm' ? null : 30,
      answered: options.answered ?? 0,
      score: 0,
      accepted: flavor === 'acm' ? 0 : null,
      showScore: true,
    },
    verdictVisible: true,
    objectiveVerdictVisible: true,
    team: null,
    paper: options.paper === undefined ? (kind === 'paper' ? paperFacts() : null) : options.paper,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '张三', studentId: '2024010203' },
    action: {
      canStart: options.start !== undefined && options.start !== null,
      canFinalize: options.canFinalize ?? false,
      canAttend: options.attend !== undefined && options.attend !== null,
      canUnrank: false,
      canSubmit: options.canSubmit ?? true,
      attended: options.locked?.reason !== 'need_attend',
      canRetake: false,
    },
    urls: {
      back: '/problem-sets',
      manage: null,
      overview,
      problem: null,
      submit: kind === 'paper' ? null : `/p/__PID__/submit?tid=${TID}`,
      submitCode: kind === 'paper' ? `/paper/${TID}/submit-code/__PID__` : null,
      recordDetail: `/record/__RID__?tid=${TID}`,
      records: `/record?tid=${TID}&uidOrName=7`,
      ranking: options.ranking === undefined ? null : options.ranking,
      clarify: options.clarify === undefined ? null : options.clarify,
      print: options.print === undefined ? null : options.print,
      start: options.start === undefined ? null : options.start,
      attend: options.attend === undefined ? null : options.attend,
      draftList: options.draftList === undefined ? null : options.draftList,
      draftUpsert: options.draftUpsert === undefined ? null : options.draftUpsert,
      submitKind: kind === 'homework' ? `/homework/${TID}/submit-kind` : null,
      lockKind: null,
      finalize: options.finalize === undefined ? null : options.finalize,
      virtual: null,
      practice: null,
      teamProblem: null,
      pretest: null,
      ...options.urls,
    },
  };
}

function pageData(ws: SetWorkspace, extra: PageExtra = {}): Record<string, unknown> {
  const data: Record<string, unknown> = {
    workspace: ws,
    workspaceProblems: problemRecord(ws.groups, extra.choiceKey ?? 'main'),
  };
  if (extra.omitLang !== true) data.langRange = extra.langRange === undefined ? { 'py.py3': 'Python 3' } : extra.langRange;
  return data;
}

function bootstrapFor(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: NOW_ISO,
    user: {
      id: 7,
      name: '张三',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'student',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'set_workspace.html', data },
  };
}

let restoreLocation = (): void => undefined;

function installNarrowScreen(): () => void {
  const previousWidth = window.innerWidth;
  const previousMedia = window.matchMedia.bind(window);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
  const matchMedia = (query: string): MediaQueryList => ({
    matches: query.includes('max-width') && !/min-width:\s*(?:1024px|64rem)/.test(query),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }) as MediaQueryList;
  window.matchMedia = matchMedia;
  return () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: previousWidth });
    window.matchMedia = previousMedia;
  };
}

function installLocation(search: string): () => void {
  const assign = vi.fn();
  const saved = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...saved, search, assign, reload: vi.fn(), replace: vi.fn() },
  });
  return () => {
    Object.defineProperty(window, 'location', { configurable: true, value: saved });
  };
}

function locationAssign(): ReturnType<typeof vi.fn> {
  const assign: unknown = Reflect.get(window.location, 'assign');
  if (typeof assign !== 'function' || !('mock' in assign)) throw new TypeError('location.assign is not a mock');
  return assign as ReturnType<typeof vi.fn>;
}

function show(Page: WorkspacePage, data: Record<string, unknown>, search: string, templateName = 'set_workspace.html'): void {
  restoreLocation();
  restoreLocation = installLocation(search);
  const bootstrap = bootstrapFor(data);
  bootstrap.page.templateName = templateName;
  window.__KRYPTON_BOOTSTRAP__ = bootstrap;
  render(
    <BootstrapProvider bootstrap={bootstrap}>
      <Page />
    </BootstrapProvider>,
  );
}

async function openAt(search: string, options: WorkspaceOptions = {}, extra: PageExtra = {}): Promise<SetWorkspace> {
  const ws = workspace(options);
  show(SetWorkspacePage, pageData(ws, extra), search);
  return ws;
}

async function findCopy(text: string): Promise<HTMLElement> {
  const matches = await screen.findAllByText(text, { exact: false });
  const leaf = matches.find((element) => (
    [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').includes(text))
  ));
  if (!leaf) throw new TypeError(`missing copy ${text}`);
  return leaf;
}

function absent(text: string): void {
  expect(screen.queryAllByText(text, { exact: false })).toHaveLength(0);
}

function formCall(): FormCall {
  const call = transport.postForm.mock.calls[0];
  if (!call) throw new TypeError('postForm was not called');
  const [path, body, fallback] = call;
  if (!(body instanceof URLSearchParams)) throw new TypeError('postForm body must be URLSearchParams');
  return { path, body, fallback };
}

function holdForm(): (value: Record<string, unknown>) => void {
  let finish: (value: Record<string, unknown>) => void = () => undefined;
  const promise = new Promise<Record<string, unknown>>((done) => {
    finish = done;
  });
  transport.postForm.mockImplementation(() => promise);
  return finish;
}

beforeEach(() => {
  localStorage.clear();
  transport.getJson.mockReset();
  transport.postForm.mockReset();
  transport.getJson.mockResolvedValue({ drafts: [], rdocs: [] });
  transport.postForm.mockResolvedValue({});
  restoreLocation();
  restoreLocation = installLocation('?section=overview');
});

function choiceInput(letter: string): HTMLInputElement {
  const node = document.querySelector(`input[type="radio"][value="${letter}"]`);
  if (!(node instanceof HTMLInputElement)) throw new TypeError(`missing choice ${letter}`);
  return node;
}

function replaceEditor(text: string): void {
  const content = document.querySelector('.cm-content');
  if (!(content instanceof HTMLElement)) throw new TypeError('editor is missing');
  const view = EditorView.findFromDOM(content);
  if (!view) throw new TypeError('editor view is missing');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
}

function useDebounceTimers(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
}

async function drain(): Promise<void> {
  await act(async () => {
    for (let step = 0; step < 8; step += 1) {
      await Promise.resolve();
    }
  });
}

function formPaths(): string[] {
  return transport.postForm.mock.calls.map((call) => call[0]);
}

afterEach(() => {
  restoreLocation();
  restoreLocation = (): void => undefined;
  localStorage.clear();
  delete window.__KRYPTON_BOOTSTRAP__;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('set workspace page', () => {
  it('renders the single group and the answer column', async () => {
    await openAt('?section=problems&kind=single', { kind: 'homework', phase: 'answering' });

    expect(await findCopy(TITLE)).toBeInTheDocument();
    expect(await findCopy(KIND_SUMMARY)).toBeInTheDocument();
    expect(await findCopy(SINGLE_BODY)).toBeInTheDocument();
    expect(document.getElementById('q-2-1')).toBeInstanceOf(HTMLElement);
    const column = screen.getByRole('complementary', { name: '题目总览' });
    expect(within(column).getByRole('link', { name: '2-1' })).toHaveAttribute('href', '#q-2-1');
    expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeDisabled();
    expect(screen.queryByRole('heading', { name: PROGRAM_TITLE })).toBeNull();
    absent(OVERVIEW_ONLY);
  });

  it('renders one programming problem per page', async () => {
    await openAt('?section=problems&q=1002', { kind: 'homework', phase: 'answering' });

    expect(await screen.findByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    expect(await findCopy(PROGRAM_BODY)).toBeInTheDocument();
    expect(screen.getAllByRole('button').find((button) => button.getAttribute('aria-haspopup') === 'true')).toHaveTextContent('Python (py3)');
    const column = screen.getByRole('complementary', { name: '题目总览' });
    expect(within(column).getByRole('link', { name: '7-1' }).getAttribute('href')).toContain('q=1002');
    expect(document.getElementById('q-2-1')).toBeNull();
    absent(KIND_SUMMARY);
    absent(OVERVIEW_ONLY);
  });

  it('opens the start dialog when the problem list is locked until start', async () => {
    const user = userEvent.setup();
    await openAt('?section=problems', {
      kind: 'paper',
      phase: 'ready',
      locked: { reason: 'need_start' },
      durationMinutes: 120,
      endAt: FAR_END_ISO,
      start: PAPER_START,
      canSubmit: false,
    });

    expect(await findCopy(NEED_START_COPY)).toBeInTheDocument();
    const start = screen.getByRole('button', { name: '开始作答' });
    expect(start).toHaveAttribute('data-variant', 'primary');
    absent(SINGLE_BODY);
    expect(screen.queryByRole('complementary', { name: '题目总览' })).toBeNull();

    await user.click(start);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '开始作答？' })).toBeInTheDocument();
    expect(within(dialog).getByText(START_DIALOG)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '取消' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '开始作答' })).toBeInTheDocument();
  });

  it.each(['overview', 'problems'])('resumes an interrupted retake from %s without restarting the clock or loading drafts', async (section) => {
    const user = userEvent.setup();
    const resume = `${PAPER_START}?examAttempt=${Date.parse(STARTED_AT)}.1`;
    await openAt(`?section=${section}`, {
      kind: 'paper', phase: 'answering', groups: [], locked: { reason: 'retry_retake' },
      durationMinutes: 120, startAt: STARTED_AT, draftList: PAPER_DRAFT, start: resume, canSubmit: false,
      paper: { ...paperFacts(), attemptsUsed: 1, attemptLimit: 3 },
    });
    expect(await findCopy('本轮已开始计时')).toBeInTheDocument();
    expect(transport.postForm).not.toHaveBeenCalled();
    expect(transport.getJson).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '继续准备本轮' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(formCall().path).toBe(resume);
    expect(formCall().body.get('startIntent')).toBe('resume');
    await waitFor(() => expect(locationAssign()).toHaveBeenCalledWith(`/paper/${TID}?section=problems`));
  });

  it('opens the short-window start dialog when the limit does not fit', async () => {
    const user = userEvent.setup();
    await openAt('?section=problems', {
      kind: 'paper',
      phase: 'ready',
      locked: { reason: 'need_start' },
      durationMinutes: 45,
      endAt: SHORT_END_ISO,
      start: PAPER_START,
      canSubmit: false,
    });

    await user.click(await screen.findByRole('button', { name: '开始作答' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '开始作答？' })).toBeInTheDocument();
    expect(within(dialog).getByText(SHORT_DIALOG)).toBeInTheDocument();
  });

  it('posts finalize after the hand-in dialog is confirmed', async () => {
    const user = userEvent.setup();
    const ws = await openAt('?section=overview', {
      kind: 'paper',
      phase: 'answering',
      answered: 3,
      problemCount: 8,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
    });
    const finish = holdForm();

    await user.click(await screen.findByRole('button', { name: '交卷' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: '交卷？' })).toBeInTheDocument();
    expect(within(dialog).getByText(FINALIZE_COPY)).toBeInTheDocument();
    expect(transport.postForm).not.toHaveBeenCalled();

    const confirm = within(dialog).getByRole('button', { name: '交卷' });
    expect(confirm).toHaveAttribute('data-variant', 'primary');
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(transport.postForm).toHaveBeenCalledTimes(1);
    });
    expect(formCall().path).toBe(PAPER_FINALIZE);
    expect(formCall().body).toBeInstanceOf(URLSearchParams);
    expect(locationAssign()).not.toHaveBeenCalled();
    finish({});
    await waitFor(() => {
      expect(locationAssign()).toHaveBeenCalledWith(sectionHref(ws, 'overview'));
    });
  });

  it('keeps a confirmed client hand-in on the current overview, ignoring selector and external redirects', async () => {
    const ws = workspace({
      kind: 'paper', mode: 'client', phase: 'answering', codePolicy: 'highest', canFinalize: true, finalize: PAPER_FINALIZE,
      officialRound: { id: 'round-multi', roundNo: 1, startedAt: STARTED_AT, closedAt: null },
    });
    restoreLocation();
    restoreLocation = () => undefined;
    const location = window.location;
    history.replaceState({}, '', `/exam-mode/${TID}`);
    const operationId = 'original.1';
    const preview = { operationId, revision: 'f'.repeat(64), action: 'handIn', tid: TID, roundId: 'round-multi', mode: 'regular' };
    const vigilPage = { sessionTag: 'e'.repeat(64), bindingEpoch: 3, trace: 'a'.repeat(16), page: 4, domainId: 'system',
      uid: 7, tid: TID, stage: 'roundOpened' };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/visible')) return Response.json({ confirmed: true, trace: vigilPage.trace, page: 4 });
      expect(String(input)).toBe('/api/exam-mode/finish');
      return String(init?.body).includes('"preview"') ? Response.json({ preview })
        : Response.json({ result: { operationId, state: 'accepted', next: 'overview' },
          unboundToSelector: true, redirect: 'https://external.invalid/not-current' });
    });
    try {
      show(SetWorkspacePage, { ...pageData(ws), vigilPage }, '?section=overview');
      fireEvent.click(await screen.findByRole('button', { name: '交卷' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(await within(dialog).findByRole('button', { name: '确认交卷' }));
      await waitFor(() => expect(locationAssign()).toHaveBeenCalledWith(sectionHref(ws, 'overview')));
      expect(transport.postForm).not.toHaveBeenCalled();
      expect(fetchSpy.mock.calls.filter(([path]) => String(path).endsWith('/finish'))).toHaveLength(2);
    } finally {
      fetchSpy.mockRestore();
      restoreLocation();
      restoreLocation = () => undefined;
      history.replaceState({}, '', location.origin);
    }
  });

  it('does not leave the page when finalize fails', async () => {
    const user = userEvent.setup();
    await openAt('?section=overview', {
      kind: 'paper',
      phase: 'answering',
      answered: 3,
      problemCount: 8,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
    });
    transport.postForm.mockRejectedValue(new Error('交卷失败。'));

    await user.click(await screen.findByRole('button', { name: '交卷' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '交卷' }));
    await waitFor(() => {
      expect(transport.postForm).toHaveBeenCalledTimes(1);
    });
    await new Promise((done) => {
      setTimeout(done, 0);
    });
    expect(locationAssign()).not.toHaveBeenCalled();
  });

  it('renders the overview for an unknown section', async () => {
    await openAt('?section=nope', { kind: 'paper', phase: 'answering' });

    expect(await findCopy(OVERVIEW_ONLY)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: '继续作答' })).toBeInTheDocument();
    expect(document.getElementById('q-2-1')).toBeNull();
    absent(KIND_SUMMARY);
    absent(PROGRAM_BODY);
  });

  it('opens the first unfinished objective group when the query is empty', async () => {
    await openAt('?section=problems', { kind: 'homework', phase: 'answering' });

    expect(await findCopy(KIND_SUMMARY)).toBeInTheDocument();
    expect(document.getElementById('q-2-1')).toBeInstanceOf(HTMLElement);
    expect(screen.queryByRole('heading', { name: PROGRAM_TITLE })).toBeNull();
  });

  it('opens the first unfinished programming problem when earlier groups are done', async () => {
    await openAt('?section=problems', {
      kind: 'homework',
      phase: 'answering',
      groups: [singleGroup('correct'), programGroup('empty')],
    });

    expect(await screen.findByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    expect(await findCopy(PROGRAM_BODY)).toBeInTheDocument();
    expect(document.getElementById('q-2-1')).toBeNull();
  });

  it('hides a collapsed answer column and keeps the answer chips', async () => {
    localStorage.setItem(COLUMN_KEY, '1');
    const restoreScreen = installNarrowScreen();
    try {
      await openAt('?section=problems&kind=single', { kind: 'homework', phase: 'answering' });
      expect(await findCopy(KIND_SUMMARY)).toBeInTheDocument();
      expect(screen.queryByRole('complementary', { name: '题目总览' })).toBeNull();
      expect(screen.getByRole('link', { name: '2-1' })).toHaveAttribute('href', '#q-2-1');
    } finally {
      restoreScreen();
    }
  });

  it('applies homework drafts from the draft list', async () => {
    transport.getJson.mockImplementation(async (path: string) => {
      if (path === HOMEWORK_DRAFT) {
        return {
          drafts: [{
            pid: SINGLE_PID,
            answers: { main: 'A' },
            submittedAnswers: null,
            updatedAt: NOW_ISO,
          }],
        };
      }
      return { drafts: [], rdocs: [] };
    });
    await openAt('?section=problems&kind=single', {
      kind: 'homework',
      phase: 'answering',
      draftList: HOMEWORK_DRAFT,
    });

    await waitFor(() => {
      const radio = document.querySelector('input[type="radio"][value="A"]');
      expect(radio).toBeInstanceOf(HTMLInputElement);
      if (!(radio instanceof HTMLInputElement)) throw new TypeError('missing saved choice');
      expect(radio.checked).toBe(true);
    });
    expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '提交单选题' })).toBeEnabled();
    expect(transport.postForm).not.toHaveBeenCalled();
    expect(transport.getJson.mock.calls.some((call) => call[0] === HOMEWORK_DRAFT)).toBe(true);
  });

  it('renders the exam route using only the workspace projection and numbers same-key questions by label', async () => {
    const group = singleGroup();
    group.items.push({ ...singleItem(), pid: 1003, label: '2-2' });
    const ws = workspace({ kind: 'paper', groups: [group], mode: 'preview', canSubmit: false });
    ws.student = { name: '名册姓名', studentId: 'bound-123' };
    show(PageResolver, pageData(ws), '?section=problems&kind=single', 'exam_paper.html');
    await waitFor(() => expect(document.getElementById('q-2-2')).toHaveTextContent('2-2'));
    expect(document.getElementById('q-2-1')).toHaveTextContent('2-1');
    expect(screen.getByText('名册姓名')).toBeInTheDocument();
    expect(screen.getByText('bound-123')).toBeInTheDocument();
    expect(screen.queryByText('第 main 题')).toBeNull();
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden', '你没有加载考试草稿的权限。'],
    ['offline', '加载草稿失败。'],
  ])('blocks submission until legacy paper drafts load and offers recovery on %s', async (cause, message) => {
    const api = await vi.importActual<typeof import('@/pages/teach/api')>('@/pages/teach/api');
    transport.getJson.mockImplementation(api.getJson);
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (cause === 'offline') throw new TypeError('Failed to fetch');
      const error = { name: 'PermissionError', errorCode: 'PermissionError', status: 403, code: 403, params: ['加载考试草稿'], message };
      return new Response(JSON.stringify({ error }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }));
    const ws = workspace({
      kind: 'paper', phase: 'answering', startAt: STARTED_AT, draftList: PAPER_DRAFT, canFinalize: true, finalize: PAPER_FINALIZE,
    });
    show(PageResolver, pageData(ws), '?section=problems&kind=single', 'exam_paper.html');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(message);
    expect(alert).not.toHaveTextContent('Failed to fetch');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByRole('button', { name: '交卷' })).toBeDisabled();
    fireEvent.click(within(alert).getByRole('button', { name: '刷新重试' }));
    expect(window.location.reload).toHaveBeenCalledOnce();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it.each(['loaded', 'failed'] as const)('blocks configured hand-in until round answers are restored (%s)', async (result) => {
    const roundId = 'round-1';
    const handIn = `/paper/${TID}/round/hand-in`;
    const request = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', request);
    let finish!: (value: unknown) => void;
    transport.getJson.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await openAt('?section=problems&kind=single', {
      kind: 'paper', startAt: STARTED_AT, paper: null, codePolicy: 'highest', canFinalize: true, finalize: handIn,
      officialRound: { id: roundId, roundNo: 1, startedAt: STARTED_AT, closedAt: null },
      draftList: `/paper/${TID}/round/answers`,
    });
    const submit = screen.getByRole('button', { name: '交卷' });
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => {
      finish({ roundId: result === 'loaded' ? roundId : 'old-round', drafts: [{ pid: SINGLE_PID, answers: { main: 'B' }, version: 1 }] });
    });
    if (result === 'failed') {
      expect(screen.getByRole('alert')).toHaveTextContent('作答轮次已变化');
      expect(submit).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: '刷新重试' }));
      expect(window.location.reload).toHaveBeenCalledOnce();
      expect(request).not.toHaveBeenCalled();
      return;
    }
    expect(choiceInput('B')).toBeChecked();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '交卷' }));
    await drain();
    expect(request).toHaveBeenCalledWith(handIn, expect.objectContaining({ method: 'POST', body: JSON.stringify({ roundId }) }));
    expect(request).toHaveBeenCalledOnce();
  });

  it('enables hand-in once the legacy paper has restored its saved answers', async () => {
    let finish!: (value: unknown) => void;
    transport.getJson.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      draftList: PAPER_DRAFT,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
    });

    const submit = screen.getByRole('button', { name: '交卷' });
    expect(submit).toBeDisabled();
    await act(async () => {
      finish({ drafts: [{ pid: SINGLE_PID, answers: { main: 'B' }, updatedAt: NOW_ISO }] });
    });
    await findCopy(KIND_SUMMARY);
    expect(choiceInput('B')).toBeChecked();
    expect(submit).toBeEnabled();
    expect(transport.postForm).not.toHaveBeenCalled();
    expect(transport.getJson.mock.calls.some((call) => call[0] === PAPER_DRAFT)).toBe(true);
  });

  it('skips the draft request when there is no draft list', async () => {
    await openAt('?section=problems&kind=single', { kind: 'homework', phase: 'answering', draftList: null });

    await findCopy(KIND_SUMMARY);
    expect(transport.getJson).not.toHaveBeenCalled();
  });

  it('shows the not-started lock with the start time', async () => {
    await openAt('?section=problems', {
      kind: 'paper',
      phase: 'upcoming',
      locked: { reason: 'not_started' },
      beginAt: LATER_START,
      canSubmit: false,
    });

    expect(await findCopy(NOT_STARTED_COPY)).toBeInTheDocument();
    expect(await findCopy(LATER_START_LABEL)).toBeInTheDocument();
    absent(SINGLE_BODY);
    absent(OVERVIEW_ONLY);
  });

  it('shows the not-open lock with the open time', async () => {
    await openAt('?section=problems', {
      kind: 'homework',
      phase: 'upcoming',
      locked: { reason: 'not_open' },
      beginAt: OPEN_AT,
      canSubmit: false,
    });

    expect(await findCopy(NOT_OPEN_COPY)).toBeInTheDocument();
    expect(await findCopy(OPEN_LABEL)).toBeInTheDocument();
    absent(SINGLE_BODY);
  });

  it('starts homework from the locked problem list', async () => {
    const ws = await openAt('?section=problems', {
      kind: 'homework',
      phase: 'ready',
      locked: { reason: 'need_attend' },
      attend: HOMEWORK_ATTEND,
      canSubmit: false,
    });
    const finish = holdForm();

    expect(await findCopy(NEED_ATTEND_COPY)).toBeInTheDocument();
    const start = screen.getByRole('button', { name: '开始做作业' });
    expect(start).toHaveAttribute('data-variant', 'primary');
    fireEvent.click(start);
    await waitFor(() => {
      expect(transport.postForm).toHaveBeenCalledTimes(1);
    });
    const sent = formCall();
    expect(sent.path).toBe(HOMEWORK_ATTEND);
    expect(sent.body.get('operation')).toBe('attend');
    expect(sent.fallback).toBe(ATTEND_FALLBACK);
    expect(locationAssign()).not.toHaveBeenCalled();
    finish({});
    await waitFor(() => {
      expect(locationAssign()).toHaveBeenCalledWith(sectionHref(ws, 'problems'));
    });
  });

  it('links a locked contest back to the overview', async () => {
    const ws = await openAt('?section=problems', {
      kind: 'contest',
      flavor: 'acm',
      phase: 'ready',
      locked: { reason: 'need_attend' },
      groups: [{
        kind: 'programming', no: null, name: '题目', scoreEach: null, items: [programItem()],
      }],
      canSubmit: false,
    });

    expect(await findCopy(CONTEST_LOCK_COPY)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: '去概览报名' });
    expect(link).toHaveAttribute('data-variant', 'secondary');
    expect(link).toHaveAttribute('href', sectionHref(ws, 'overview'));
    expect(screen.queryByRole('button', { name: '开始作答' })).toBeNull();
    absent(PROGRAM_BODY);
  });

  it('shows the client-only lock without an action button', async () => {
    await openAt('?section=problems', {
      kind: 'paper',
      phase: 'answering',
      mode: 'browser',
      locked: { reason: 'client_only' },
      canSubmit: false,
    });

    expect(await findCopy(CLIENT_TITLE)).toBeInTheDocument();
    expect(await findCopy(CLIENT_PROBLEM)).toBeInTheDocument();
    absent(CLIENT_OVERVIEW);
    expect(screen.queryByRole('button', { name: '开始作答' })).toBeNull();
    expect(screen.queryByRole('button', { name: '开始做作业' })).toBeNull();
    absent(SINGLE_BODY);
  });

  it('shows the closed-view lock', async () => {
    await openAt('?section=problems', {
      kind: 'contest',
      phase: 'ended',
      locked: { reason: 'view_closed' },
      groups: [{
        kind: 'programming', no: null, name: '题目', scoreEach: null, items: [programItem()],
      }],
      canSubmit: false,
    });

    expect(await findCopy(VIEW_CLOSED_COPY)).toBeInTheDocument();
    absent(PROGRAM_BODY);
    absent(OVERVIEW_ONLY);
  });

  it('renders the records section', async () => {
    const ws = await openAt('?section=records', { kind: 'homework', phase: 'answering' });

    expect(await findCopy('还没有提交')).toBeInTheDocument();
    expect(transport.getJson.mock.calls.some((call) => call[0] === ws.urls.records)).toBe(true);
    absent(OVERVIEW_ONLY);
  });

  it('renders the ranking empty state', async () => {
    await openAt('?section=ranking', { kind: 'paper', phase: 'answering', ranking: null });

    expect(await findCopy('成绩公布后才能看到排名')).toBeInTheDocument();
    expect(await findCopy('考试结束后公布')).toBeInTheDocument();
    absent(OVERVIEW_ONLY);
  });

  it('renders the notice section', async () => {
    await openAt('?section=notice', { kind: 'paper', phase: 'answering' });

    expect(await findCopy('还没有公告')).toBeInTheDocument();
    absent(OVERVIEW_ONLY);
  });

  it('renders the clarify section', async () => {
    await openAt('?section=clar', { kind: 'paper', phase: 'answering', clarify: null });

    expect(await findCopy('还没有提问')).toBeInTheDocument();
    absent(OVERVIEW_ONLY);
  });

  it('renders the print section', async () => {
    await openAt('?section=print', {
      kind: 'contest',
      mode: 'client',
      phase: 'answering',
      print: PRINT_URL,
      groups: [{
        kind: 'programming', no: null, name: '题目', scoreEach: null, items: [programItem()],
      }],
    });

    expect(await findCopy('打印件由监考老师送到座位。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '打开打印' })).toHaveAttribute('href', PRINT_URL);
    absent(OVERVIEW_ONLY);
  });

  it('rejects a lang range that is not a map of strings', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() => {
        show(SetWorkspacePage, pageData(workspace(), { langRange: { 'py.py3': 1 } }), '?section=overview');
      }).toThrow(TypeError);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('renders a programming problem when lang range is omitted', async () => {
    await openAt('?section=problems&q=1002', { kind: 'homework', phase: 'answering' }, { omitLang: true });

    expect(await screen.findByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    const language = screen.getAllByRole('button').find((button) => button.getAttribute('aria-haspopup') === 'true');
    expect(language?.textContent ?? '').not.toContain('Python 3');
  });

  it('keeps a single-choice draft when a code-only paper draft has no answers', async () => {
    transport.getJson.mockImplementation(async (path: string) => {
      if (path === PAPER_DRAFT) {
        return {
          drafts: [
            { pid: SINGLE_PID, answers: { [CHOICE_KEY]: 'B' }, updatedAt: NOW_ISO },
            { pid: PROGRAM_PID, code: 'int main(){}', lang: 'cc.cc17', updatedAt: NOW_ISO },
          ],
        };
      }
      return { drafts: [] };
    });
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      draftList: PAPER_DRAFT,
    }, { choiceKey: CHOICE_KEY });

    await findCopy(KIND_SUMMARY);
    await waitFor(() => {
      expect(transport.getJson.mock.calls.some((call) => call[0] === PAPER_DRAFT)).toBe(true);
    });
    const alert = screen.queryByRole('alert');
    expect(alert?.textContent ?? '').not.toContain('answers is missing');
    expect(alert).toBeNull();
    // The draft list resolves before the paper applies it; wait for the restored choice.
    await waitFor(() => {
      expect(choiceInput('B').checked).toBe(true);
    });
  });

  it('rejects the whole draft list when one answers value is a number', async () => {
    transport.getJson.mockImplementation(async (path: string) => {
      if (path === PAPER_DRAFT) {
        return {
          drafts: [
            { pid: SINGLE_PID, answers: { [CHOICE_KEY]: 'B' }, updatedAt: NOW_ISO },
            { pid: PROGRAM_PID, answers: 3, updatedAt: NOW_ISO },
          ],
        };
      }
      return { drafts: [] };
    });
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      draftList: PAPER_DRAFT,
    }, { choiceKey: CHOICE_KEY });

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('无法读取已保存答案')).toBeInTheDocument();
  });

  it('does not load drafts before a browser paper has started', async () => {
    await openAt('?section=problems', {
      kind: 'paper',
      phase: 'ready',
      mode: 'browser',
      locked: { reason: 'need_start' },
      startAt: null,
      draftList: PAPER_DRAFT,
      start: PAPER_START,
      canSubmit: false,
    });

    expect(await findCopy(NEED_START_COPY)).toBeInTheDocument();
    await drain();
    expect(formPaths()).not.toContain(PAPER_DRAFT);
    expect(transport.getJson.mock.calls.map((call) => call[0])).not.toContain(PAPER_DRAFT);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('previews a configured team contest without asking for an unissued round', async () => {
    const ws = workspace({
      kind: 'contest',
      flavor: 'acm',
      codePolicy: 'acm',
      mode: 'preview',
      phase: 'ready',
      groups: [programGroup()],
      officialRound: null,
      draftList: `/contest/${TID}/round/answers`,
      canSubmit: false,
    });
    transport.getJson.mockImplementation(async (path) => {
      if (path === ws.urls.draftList) throw new Error('你还没有加入队伍。');
      return { rdocs: [] };
    });
    show(PageResolver, pageData(ws), `?section=problems&q=${PROGRAM_PID}`, 'exam_paper.html');
    expect(await screen.findByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    expect(transport.getJson.mock.calls.map(([path]) => path)).not.toContain(ws.urls.draftList);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('loads drafts for a legacy preview paper that has not started', async () => {
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'ready',
      mode: 'preview',
      locked: null,
      startAt: null,
      draftList: PAPER_DRAFT,
      canSubmit: false,
    });

    await findCopy(KIND_SUMMARY);
    await waitFor(() => {
      expect(transport.getJson.mock.calls.some((call) => call[0] === PAPER_DRAFT)).toBe(true);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('loads homework drafts when startAt is null', async () => {
    await openAt('?section=problems&kind=single', {
      kind: 'homework',
      phase: 'answering',
      locked: null,
      startAt: null,
      draftList: HOMEWORK_DRAFT,
    });

    await findCopy(KIND_SUMMARY);
    await waitFor(() => {
      expect(transport.getJson.mock.calls.some((call) => call[0] === HOMEWORK_DRAFT)).toBe(true);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('saves changed legacy homework drafts and retries only failed answers before submitting', async () => {
    const group = singleGroup();
    const second = SINGLE_PID + 2;
    group.items.push({ ...singleItem(), pid: second, label: '2-2' });
    transport.postForm.mockResolvedValueOnce({ ok: true, updatedAt: NOW_ISO })
      .mockRejectedValueOnce(new Error('第二题保存失败'))
      .mockResolvedValueOnce({ ok: true, updatedAt: NOW_ISO })
      .mockResolvedValueOnce({ rids: ['a', 'b'], count: 2 });
    await openAt('?section=problems&kind=single', {
      groups: [group], draftList: HOMEWORK_DRAFT, draftUpsert: HOMEWORK_UPSERT,
    });
    await waitFor(() => expect(document.getElementById('q-2-2')).toBeInTheDocument());
    for (const input of screen.getAllByDisplayValue('B')) fireEvent.click(input);
    expect(transport.postForm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案（2 道）' }));
    await drain();
    expect(formPaths()).toEqual([`${HOMEWORK_DRAFT}/${SINGLE_PID}`, `${HOMEWORK_DRAFT}/${second}`]);
    expect(formCall().body.get('answers')).toBe(JSON.stringify({ main: 'B' }));
    expect(document.getElementById('q-2-2')).toHaveTextContent('第二题保存失败');
    expect(screen.getByRole('button', { name: '保存本题型答案（1 道）' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '提交单选题' }));
    await drain();
    expect(formPaths().slice(2)).toEqual([`${HOMEWORK_DRAFT}/${second}`, HOMEWORK_SUBMIT]);
    expect(transport.postForm.mock.calls[3]?.[1].get('kind')).toBe('single');
    expect(window.location.reload).toHaveBeenCalledOnce();
  });

  it('keeps edits made during a legacy homework save and stops submission until explicitly retried', async () => {
    const finish = holdForm();
    await openAt('?section=problems&kind=single', { draftUpsert: HOMEWORK_UPSERT });
    fireEvent.click(choiceInput('B'));
    fireEvent.click(screen.getByRole('button', { name: '提交单选题' }));
    fireEvent.click(choiceInput('A'));
    finish({ ok: true, updatedAt: NOW_ISO });
    await drain();
    expect(formPaths()).toEqual([`${HOMEWORK_DRAFT}/${SINGLE_PID}`]);
    expect(formCall().body.get('answers')).toBe(JSON.stringify({ main: 'B' }));
    expect(choiceInput('A')).toBeChecked();
    expect(screen.getByRole('button', { name: '保存本题型答案（1 道）' })).toBeEnabled();
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it('lets a legacy homework student submit a saved draft after a failed kind submission without writing it again', async () => {
    const group = singleGroup('correct');
    group.items[0].submits = 1;
    group.items[0].lastScore = 5;
    transport.getJson.mockResolvedValueOnce({ drafts: [{ pid: SINGLE_PID, answers: { main: 'B' }, submittedAnswers: { main: 'B' } }] });
    transport.postForm.mockResolvedValueOnce({ ok: true })
      .mockRejectedValueOnce(new Error('提交失败'))
      .mockResolvedValueOnce({ count: 1, rids: ['rid'] });
    await openAt('?section=problems&kind=single', { groups: [group], draftList: HOMEWORK_DRAFT, draftUpsert: HOMEWORK_UPSERT });
    expect(await screen.findByText('得分 5')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提交单选题' })).toBeDisabled();
    fireEvent.click(choiceInput('A'));
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案（1 道）' }));
    await drain();
    expect(formPaths()).toEqual([`${HOMEWORK_DRAFT}/${SINGLE_PID}`]);
    expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeDisabled();
    expect(screen.queryByText('得分 5')).toBeNull();
    expect(await findCopy('1 道题已保存未提交')).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: '提交单选题' });
    fireEvent.click(submit);
    await drain();
    expect(window.location.reload).not.toHaveBeenCalled();
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await drain();
    expect(formPaths()).toEqual([`${HOMEWORK_DRAFT}/${SINGLE_PID}`, HOMEWORK_SUBMIT, HOMEWORK_SUBMIT]);
    expect(window.location.reload).toHaveBeenCalledOnce();
  });

  it('saves a legacy paper draft before switching sections and keeps the page on an invalid response', async () => {
    transport.postForm.mockResolvedValueOnce({ url: '/login' })
      .mockResolvedValueOnce({ draft: { pid: SINGLE_PID, answers: { main: 'A' } }, fingerprintChanged: false });
    await openAt('?section=problems&kind=single', { kind: 'paper', startAt: STARTED_AT, draftUpsert: PAPER_UPSERT });
    fireEvent.click(choiceInput('A'));
    fireEvent.click(screen.getByRole('link', { name: /^编程题/ }));
    const save = screen.getByRole('button', { name: '保存并切换' });
    fireEvent.click(save);
    await drain();
    expect(locationAssign()).not.toHaveBeenCalled();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('保存返回的数据格式不对');
    fireEvent.click(save);
    await drain();
    expect(formPaths()).toEqual([`${PAPER_DRAFT}/${SINGLE_PID}`, `${PAPER_DRAFT}/${SINGLE_PID}`]);
    expect(locationAssign()).toHaveBeenCalledWith(expect.stringContaining(`q=${PROGRAM_PID}`));
  });

  it.each(['retry', 'discard'])('keeps an unconfirmed legacy save pending after restoring the old choice (%s)', async (action) => {
    const draft = `${PAPER_DRAFT}/${SINGLE_PID}`;
    transport.getJson.mockResolvedValueOnce({ drafts: [{ pid: SINGLE_PID, answers: { main: 'A' } }] });
    transport.postForm.mockRejectedValueOnce(new Error('保存回执丢失'));
    await openAt('?section=problems&kind=single', {
      kind: 'paper', startAt: STARTED_AT, draftList: PAPER_DRAFT, draftUpsert: PAPER_UPSERT,
      canFinalize: true, finalize: PAPER_FINALIZE,
    });
    expect(await screen.findByDisplayValue('A')).toBeChecked();
    fireEvent.click(choiceInput('B'));
    const save = screen.getByRole('button', { name: '保存本题型答案（1 道）' });
    fireEvent.click(save);
    await drain();
    expect(formCall().body.get('answers')).toBe(JSON.stringify({ main: 'B' }));
    fireEvent.click(choiceInput('A'));
    expect(screen.getByRole('button', { name: '保存本题型答案（1 道）' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: '交卷' }));
    await drain();
    expect(formPaths()).toEqual([draft]);
    if (action === 'discard') {
      fireEvent.click(dialog.getByRole('button', { name: '放弃并交卷' }));
      await drain();
      expect(formPaths()).toEqual([draft, PAPER_FINALIZE]);
      return;
    }
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));
    transport.postForm.mockResolvedValueOnce({ draft: { pid: SINGLE_PID, answers: { main: 'A' } } });
    fireEvent.click(save);
    await drain();
    expect(formPaths()).toEqual([draft, draft]);
    expect(transport.postForm.mock.calls[1]?.[1].get('answers')).toBe(JSON.stringify({ main: 'A' }));
    expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeDisabled();
  });

  it('saves a legacy paper answer before locking that kind', async () => {
    const lock = `/paper/${TID}/lock-kind`;
    transport.postForm.mockResolvedValueOnce({ draft: { pid: SINGLE_PID, answers: { main: 'B' } }, fingerprintChanged: false })
      .mockResolvedValueOnce({ kind: 'single', locked: true, judgeResults: {} });
    await openAt('?section=problems&kind=single', {
      kind: 'paper', startAt: STARTED_AT, draftUpsert: PAPER_UPSERT,
      paper: { ...paperFacts(), submitByKind: true }, urls: { lockKind: lock },
    });
    fireEvent.click(choiceInput('B'));
    fireEvent.click(screen.getByRole('button', { name: '提交单选题' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '提交' }));
    await drain();
    expect(formPaths()).toEqual([`${PAPER_DRAFT}/${SINGLE_PID}`, lock]);
    expect(transport.postForm.mock.calls[1]?.[1].get('kind')).toBe('single');
    expect(window.location.reload).toHaveBeenCalledOnce();
  });

  it('does not save the single-choice answer on hand-in while a debounce would have been pending', async () => {
    useDebounceTimers();
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
      draftUpsert: PAPER_UPSERT,
    });

    expect(screen.getByText(KIND_SUMMARY)).toBeInTheDocument();
    fireEvent.click(choiceInput('B'));
    expect(choiceInput('B').checked).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(transport.postForm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSAVED_NOTE);
    fireEvent.click(within(dialog).getByRole('button', { name: '交卷' }));
    await drain();

    expect(formPaths()).toEqual([]);
    expect(choiceInput('B').checked).toBe(true);
  });

  it('does not save the programming draft on hand-in while a debounce would have been pending', async () => {
    const ws = await openAt('?section=problems&q=1002', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
      draftUpsert: PAPER_UPSERT,
    });

    expect(await screen.findByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    useDebounceTimers();
    replaceEditor(PROGRAM_CODE);
    expect(localStorage.getItem(`ws-code:${codeDraftScope(ws, bootstrapFor({}))}:${PROGRAM_PID}`)).toBe(PROGRAM_CODE);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(transport.postForm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '交卷' }));
    await drain();

    expect(formPaths()).toEqual([PAPER_FINALIZE]);
    expect(formPaths().some((path) => path.includes('/draft/'))).toBe(false);
  });

  it('keeps the hand-in dialog open without posting an unsaved answer', async () => {
    useDebounceTimers();
    await openAt('?section=problems&kind=single', {
      kind: 'paper',
      phase: 'answering',
      startAt: STARTED_AT,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
      draftUpsert: PAPER_UPSERT,
    });

    fireEvent.click(choiceInput('B'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    fireEvent.click(screen.getByRole('button', { name: '交卷' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '交卷' }));
    await drain();

    expect(formPaths()).toEqual([]);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(UNSAVED_NOTE);
    const again = within(dialog).getByRole('button', { name: '交卷' });
    expect(again).toBeEnabled();
    fireEvent.click(again);
    await drain();
    expect(formPaths()).toEqual([]);
    expect(choiceInput('B').checked).toBe(true);
  });

  it('suppresses the autoSaveBeforeEnd banner in post-deadline practice mode', async () => {
    await openAt('?section=problems&q=1002', {
      kind: 'homework',
      phase: 'answering',
      rules: {
        showDifficulty: false,
        discussion: true,
        prohibitCodePaste: false,
        autoSaveBeforeEnd: true,
      },
    });
    expect(screen.getByText(/已启用结束前保存/)).toBeInTheDocument();

    cleanup();
    await openAt('?section=problems&q=1002', {
      kind: 'homework',
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [PROGRAM_PID] },
      rules: {
        showDifficulty: false,
        discussion: true,
        prohibitCodePaste: false,
        autoSaveBeforeEnd: true,
      },
      urls: {
        overview: `/homework/${TID}?practice=1`,
        submit: `/sets/${TID}/practice/__PID__`,
        submitCode: null,
        saveAnswers: null,
        finalize: null,
      },
    });
    expect(screen.getByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    expect(screen.queryByText(/已启用结束前保存/)).toBeNull();
  });

  it('preserves ?q= and ?kind= when section is omitted in practice URLs', async () => {
    await openAt(`?practice=1&q=${PROGRAM_PID}`, {
      kind: 'homework',
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [PROGRAM_PID] },
      urls: {
        overview: `/homework/${TID}?practice=1`,
        submit: `/sets/${TID}/practice/__PID__`,
        submitCode: null,
      },
    });
    expect(screen.getByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();

    cleanup();
    await openAt('?practice=1&kind=single', {
      kind: 'homework',
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [PROGRAM_PID] },
      urls: {
        overview: `/homework/${TID}?practice=1`,
        submit: `/sets/${TID}/practice/__PID__`,
        submitCode: null,
      },
    });
    expect(screen.getByText(SINGLE_BODY)).toBeInTheDocument();
  });

  it('links both the header and read-only coding banner to the exact problem in practice mode', async () => {
    const practiceUrl = `/sets/${TID}/practice`;
    await openAt(`?section=problems&q=${PROGRAM_PID}`, {
      kind: 'homework',
      phase: 'ended',
      canSubmit: false,
      urls: { practice: practiceUrl },
    });
    const practiceLinks = screen.getAllByRole('link', { name: '去补题' });
    expect(practiceLinks).toHaveLength(2);
    for (const link of practiceLinks) {
      expect(link).toHaveAttribute('href', `${practiceUrl}?section=problems&q=${PROGRAM_PID}`);
    }
    expect(practiceLinks.filter((link) => link.getAttribute('data-variant') === 'primary')).toHaveLength(1);
    expect(practiceLinks.filter((link) => link.getAttribute('data-variant') === 'secondary')).toHaveLength(1);

    cleanup();
    await openAt('?section=problems&kind=single', {
      kind: 'homework',
      phase: 'ended',
      canSubmit: false,
      urls: { practice: practiceUrl },
    });
    const objectivePracticeLinks = screen.getAllByRole('link', { name: '去补题' });
    expect(objectivePracticeLinks).toHaveLength(1);
    expect(objectivePracticeLinks[0]).toHaveAttribute('href', practiceUrl);
    expect(objectivePracticeLinks[0]).toHaveAttribute('data-variant', 'secondary');
  });

  it('skips loading formal round drafts for a browser student whose officialRound is null', async () => {
    const CONTEST_DRAFT = `/contest/${TID}/round/answers`;
    await openAt(`?section=problems&q=${PROGRAM_PID}`, {
      kind: 'contest',
      flavor: 'oi',
      phase: 'ended',
      mode: 'browser',
      locked: null,
      codePolicy: 'highest',
      officialRound: null,
      draftList: CONTEST_DRAFT,
      canSubmit: false,
    });

    expect(screen.getByRole('heading', { name: PROGRAM_TITLE })).toBeInTheDocument();
    await drain();
    expect(transport.getJson.mock.calls.map((call) => call[0])).not.toContain(CONTEST_DRAFT);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('triggers autoSaveBeforeEnd via a single target timeout at end - 30s without 1Hz page re-renders', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    const endIso = new Date(NOW + 45_000).toISOString();
    const ws = workspace({
      kind: 'homework',
      phase: 'answering',
      endAt: endIso,
      dueAt: endIso,
      officialRound: { id: 'round-end-save', roundNo: 1, startedAt: STARTED_AT, closedAt: null },
      codePolicy: 'highest',
      draftList: null,
      canSubmit: true,
      rules: {
        showDifficulty: false,
        discussion: false,
        prohibitCodePaste: false,
        autoSaveBeforeEnd: true,
      },
      urls: {
        submitCode: `/homework/${TID}/submit/__PID__`,
      },
    });
    restoreLocation();
    restoreLocation = installLocation(`?section=problems&q=${PROGRAM_PID}`);
    const bootstrap = bootstrapFor(pageData(ws, {}));
    window.__KRYPTON_BOOTSTRAP__ = bootstrap;
    let renders = 0;

    render(
      <BootstrapProvider bootstrap={bootstrap}>
        <Profiler id="set-workspace-page" onRender={() => { renders += 1; }}>
          <SetWorkspacePage />
        </Profiler>
      </BootstrapProvider>,
    );
    await drain();
    expect(screen.getByText(/已启用结束前保存/)).toBeInTheDocument();

    renders = 0;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(renders).toBe(0);
    expect(screen.getByText(/已启用结束前保存/)).toBeInTheDocument();

    // Advance remaining 10s to reach end - 30s (15s after start)
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('截止前答案已保存，之后的修改请手动保存。')).toBeInTheDocument();
  });

  it('navigates to overview on confirmed hand-in without throwing when an objective save failed earlier', async () => {
    const ws = workspace({
      kind: 'paper',
      mode: 'client',
      phase: 'answering',
      codePolicy: 'highest',
      startAt: STARTED_AT,
      draftList: PAPER_DRAFT,
      draftUpsert: PAPER_UPSERT,
      canFinalize: true,
      finalize: PAPER_FINALIZE,
      officialRound: { id: 'round-multi', roundNo: 1, startedAt: STARTED_AT, closedAt: null },
      urls: { saveAnswers: `/paper/${TID}/round/save-answers` },
    });
    const operationId = 'finish.unconfirmed.save';
    const preview = { operationId, revision: 'f'.repeat(64), action: 'handIn', tid: TID, roundId: 'round-multi', mode: 'regular' };
    const vigilPage = {
      sessionTag: 'e'.repeat(64),
      bindingEpoch: 3,
      trace: 'a'.repeat(16),
      page: 4,
      domainId: 'system',
      uid: 7,
      tid: TID,
      stage: 'roundOpened',
    };
    transport.getJson.mockResolvedValueOnce({
      roundId: 'round-multi',
      drafts: [{ pid: SINGLE_PID, answers: { main: 'A' }, version: 1 }],
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input).endsWith('/visible')) return Response.json({ confirmed: true, trace: vigilPage.trace, page: 4 });
      if (String(input).endsWith('/save-answers')) throw new Error('保存回执丢失');
      expect(String(input)).toBe('/api/exam-mode/finish');
      return String(init?.body).includes('"preview"')
        ? Response.json({ preview })
        : Response.json({ result: { operationId, state: 'accepted', next: 'overview' } });
    });
    restoreLocation();
    restoreLocation = () => undefined;
    history.replaceState({}, '', `/exam-mode/${TID}`);
    try {
      show(SetWorkspacePage, { ...pageData(ws), vigilPage }, '?section=problems&kind=single');
      expect(await screen.findByDisplayValue('A')).toBeChecked();
      fireEvent.click(choiceInput('B'));
      fireEvent.click(screen.getByRole('button', { name: '保存本题型答案（1 道）' }));
      await drain();

      act(() => {
        document.dispatchEvent(new Event('vigil:finish-request', { cancelable: true }));
      });
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(await within(dialog).findByRole('button', { name: '确认交卷' }));
      await waitFor(() => expect(locationAssign()).toHaveBeenCalledWith(sectionHref(ws, 'overview')));

      const unload = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(unload);
      expect(unload.defaultPrevented).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      restoreLocation();
      restoreLocation = () => undefined;
      history.replaceState({}, '', '/');
    }
  });
});
