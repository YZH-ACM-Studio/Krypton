import { RecoveryContext, RecoverySync } from '@/pages/set-workspace/recovery-drafts';
import type { ProblemKind } from '@hydrooj/common';
import { EditorView } from '@codemirror/view';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { examServerClock } from '@/lib/exam-server-clock';
import { codeDraftScope, readEndCodeDrafts, rememberEndCode, saveEndCodeDrafts } from '@/pages/set-workspace/end-save';
import { parseSetWorkspace, sectionHref } from '@/pages/set-workspace/model';
import { ProgramProblemPage } from '@/pages/set-workspace/program-page';
import type {
  DraftMap,
  SetWorkspace,
  WorkspaceProblem,
  WsAction,
  WsGroup,
  WsItem,
  WsPaper,
  WsTotals,
  WsUrls,
  WsWindow,
} from '@/pages/set-workspace/model';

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

const TID = '64b8000000000000000000a1';
const CODE = 'int main(){return 0;}';
const RID = 'r-program-1';
const STATEMENT = '给定一张无向图，求最短路条数。';
const HOMEWORK_STATEMENT = '括号匹配的题面正文';
const EMPTY_MARK = '\u2014';
const DEFERRED = '已提交，结束后公布成绩';
const COLUMN_LABEL = '收起或展开题目总览';
const LANG_LABEL = '编程语言';
const BOTH_LANGS: Record<string, string> = { 'cc.cc17': 'C++17', 'py.py3': 'Python 3' };

type User = ReturnType<typeof userEvent.setup>;

interface WorkspaceOverrides extends Omit<Partial<SetWorkspace>, 'action' | 'urls' | 'totals' | 'window'> {
  action?: Partial<WsAction>;
  urls?: Partial<WsUrls>;
  totals?: Partial<WsTotals>;
  window?: Partial<WsWindow>;
}

interface JsonCall {
  path: string;
  body: Record<string, unknown>;
  fallback: string;
}

interface FormCall {
  path: string;
  body: URLSearchParams;
  fallback: string;
}

function bootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-18T06:00:00.000Z',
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
    urls: { home: '/', recordDetail: '/record/__RID__' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'set_workspace.html', data: {} },
  };
}

function baseUrls(overview: string): WsUrls {
  return {
    back: '/problem-sets',
    manage: null,
    overview,
    problem: null,
    submit: `/p/__PID__/submit?tid=${TID}`,
    submitCode: null,
    recordDetail: `/record/__RID__?tid=${TID}`,
    records: `/record?tid=${TID}&uidOrName=7`,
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
    pretest: `/p/__PID__/submit?tid=${TID}`,
  };
}

function workspace(overrides: WorkspaceOverrides = {}): SetWorkspace {
  const kind = overrides.kind ?? 'homework';
  const overview = kind === 'paper' ? `/paper/${TID}` : kind === 'contest' ? `/contest/${TID}` : `/homework/${TID}`;
  const baseWindow: WsWindow = {
    beginAt: '2026-10-18T08:00:00+08:00',
    endAt: '2026-10-20T23:59:00+08:00',
    dueAt: kind === 'homework' ? '2026-10-20T23:59:00+08:00' : null,
    durationMinutes: null,
    startAt: null,
    personalEndAt: null,
    lockAt: null,
  };
  const baseTotals: WsTotals = {
    problemCount: 2,
    maxScore: 100,
    answered: 0,
    score: 0,
    accepted: 0,
    showScore: true,
  };
  const baseAction: WsAction = {
    canStart: false,
    canFinalize: false,
    canAttend: false,
    canUnrank: false,
    canSubmit: true,
    attended: true,
    canRetake: false,
  };
  return {
    kind,
    practice: overrides.practice,
    rules: overrides.rules,
    codePolicy: overrides.codePolicy ?? (overrides.officialRound === undefined ? undefined : 'highest'),
    officialRound: overrides.officialRound,
    flavor: overrides.flavor ?? (kind === 'contest' ? 'acm' : kind),
    tid: TID,
    title: '工作台',
    description: '',
    mode: overrides.mode ?? 'browser',
    phase: overrides.phase ?? 'answering',
    locked: overrides.locked === undefined ? null : overrides.locked,
    numbering: overrides.numbering ?? (kind === 'contest' ? 'letter' : 'pta'),
    window: { ...baseWindow, ...overrides.window },
    groups: overrides.groups ?? [],
    totals: { ...baseTotals, ...overrides.totals },
    verdictVisible: overrides.verdictVisible ?? true,
    objectiveVerdictVisible: overrides.objectiveVerdictVisible ?? true,
    team: null,
    paper: overrides.paper === undefined ? null : overrides.paper,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '张三', studentId: '2024010203' },
    action: { ...baseAction, ...overrides.action },
    urls: { ...baseUrls(overview), ...overrides.urls },
  };
}

function item(pid: number, overrides: Partial<WsItem> = {}): WsItem {
  return {
    pid,
    label: `7-${pid}`,
    title: `题目 ${pid}`,
    kind: 'programming',
    score: 25,
    state: 'empty',
    submits: 0,
    lastScore: null,
    ...overrides,
  };
}

function groupOf(kind: ProblemKind, name: string, items: WsItem[], no: number | null): WsGroup {
  return { kind, no, name, scoreEach: items[0]?.score ?? null, items };
}

function problemOf(pid: number, content: string, config: Record<string, unknown> = { type: 'programming' }, extra: Record<string, unknown> = {}): WorkspaceProblem {
  return {
    title: `题目 ${pid}`,
    content,
    questions: null,
    programKind: 'programming',
    raw: {
      docId: pid,
      pid,
      title: `题目 ${pid}`,
      content,
      config,
      ...extra,
    },
  };
}

function statementView(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    locale: 'zh-CN',
    description: { state: 'present', content: '删除链表的描述' },
    input: { state: 'absent', content: '' },
    output: { state: 'absent', content: '' },
    limits: { complete: true },
    ...extra,
  };
}

function paperFacts(): WsPaper {
  return {
    score: null,
    passed: null,
    judging: false,
    passScore: null,
    attemptLimit: null,
    attemptsUsed: 0,
    canRetake: false,
    submitByKind: false,
    lockedKinds: [],
  };
}

function recordBody(status: number, score: number): Record<string, unknown> {
  return { rdoc: { status, score, time: status === 1 ? 15 : 1 } };
}

function seedCode(ws: SetWorkspace, pid: number): void {
  localStorage.setItem(`ws-code:${codeDraftScope(ws, bootstrap())}:${pid}`, CODE);
}

function langKey(pid: number): string {
  return `ws-lang:${codeDraftScope(workspace(), bootstrap())}:${pid}`;
}

function mount(
  ws: SetWorkspace,
  current: WsItem,
  problems: Map<number, WorkspaceProblem>,
  langRange: Record<string, string> = BOTH_LANGS,
) {
  const data = bootstrap();
  window.__KRYPTON_BOOTSTRAP__ = data;
  return render(
    <BootstrapProvider bootstrap={data}>
      <ProgramProblemPage ws={ws} item={current} problems={problems} langRange={langRange} />
    </BootstrapProvider>,
  );
}

function replaceEditor(text: string): void {
  const content = document.querySelector('.cm-content');
  if (!(content instanceof HTMLElement)) throw new TypeError('editor is missing');
  const view = EditorView.findFromDOM(content);
  if (!view) throw new TypeError('editor view is missing');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
}

function paperProgram(current: WsItem): SetWorkspace {
  return workspace({
    kind: 'paper',
    flavor: 'paper',
    groups: [groupOf('programming', '编程题', [current], 7)],
    paper: paperFacts(),
    urls: {
      overview: `/paper/${TID}`,
      submit: null,
      draftUpsert: `/paper/${TID}/draft/__PID__`,
    },
  });
}

function deadlinePaper(current: WsItem) {
  return workspace({
    kind: 'paper',
    rules: { autoSaveBeforeEnd: true, showDifficulty: false, discussion: false, prohibitCodePaste: false },
    officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
    groups: [groupOf('programming', '编程题', [current], 7)],
    urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
  });
}

async function submitWhileDeadlinePending(ws: SetWorkspace, current: WsItem) {
  mount(ws, current, new Map([[current.pid, problemOf(current.pid, STATEMENT)]]));
  act(() => replaceEditor(CODE));
  const receipt = Promise.withResolvers<{ rid: string }>();
  const pending = saveEndCodeDrafts(ws, bootstrap(), () => receipt.promise);
  act(() => replaceEditor('int main(){return 1;}'));
  await act(async () => clickSubmit());
  return (rid: string) => act(async () => {
    receipt.resolve({ rid });
    await pending;
  });
}

function jsonCalls(): JsonCall[] {
  return transport.postJson.mock.calls.map((call) => {
    const [path, body, fallback] = call;
    expect(fallback.length, path).toBeGreaterThan(0);
    return { path, body, fallback };
  });
}

function formCalls(): FormCall[] {
  return transport.postForm.mock.calls.map((call) => {
    const [path, body, fallback] = call;
    expect(fallback.length, path).toBeGreaterThan(0);
    if (!(body instanceof URLSearchParams)) throw new TypeError(`postForm body for ${path}`);
    return { path, body, fallback };
  });
}

function clickSubmit(): void {
  fireEvent.click(screen.getByRole('button', { name: /^提交(?:验题)?(?:\s*F10)?$/ }));
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function settle(seen: () => boolean): Promise<void> {
  await advance(0);
  for (let step = 0; step < 6 && !seen(); step += 1) {
    await advance(2000);
  }
}

function problemHead(): HTMLElement {
  const collapse = screen.getByRole('button', { name: COLUMN_LABEL });
  const next = screen.queryByRole('link', { name: '下一题' }) ?? screen.getByRole('button', { name: '下一题' });
  let node: HTMLElement | null = collapse;
  while (node && !node.contains(next)) node = node.parentElement;
  if (!node) throw new TypeError('problem header is missing');
  return node;
}

function languageTrigger(): HTMLElement {
  const trigger = screen.getAllByRole('button').find((button) => button.getAttribute('aria-haspopup') === 'true');
  if (!trigger) throw new TypeError('language menu is missing');
  return trigger;
}

async function openLanguages(user: User): Promise<void> {
  await user.click(languageTrigger());
  expect(await screen.findByLabelText(LANG_LABEL)).toBeInTheDocument();
}

function optionNames(): string[] {
  const list = screen.getByLabelText(LANG_LABEL);
  return [...list.querySelectorAll('button')].map((button) => (button.querySelector('span')?.textContent ?? '').replace(/\s+/g, ' ').trim());
}

function shows(text: string): boolean {
  return (document.body.textContent ?? '').includes(text);
}

function fetchTarget(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (typeof Request !== 'undefined' && input instanceof Request) return input.url;
  return '';
}

describe('program problem page', () => {
  it('loads a selected private program copy into the editor and consumes only the accepted code', async () => {
    const current = item(1001);
    const ws = deadlinePaper(current);
    ws.mode = 'client';
    const target = { bindingEpoch: 1, roundId: 'round-2', mode: 'regular' as const };
    const read = vi.fn(async () => ({
      ...target, sessionId: 's', paperRev: 'p', controlVersion: 0,
      items: [{ pid: 1001, answerRev: 'none', problemRev: 'q', revision: 1, status: 'saved', kind: 'program',
        updatedAt: '2026-10-18T06:01:00Z', language: 'cc.cc17', body: CODE }],
    }));
    const sync = new RecoverySync({ ...target, tag: 'a'.repeat(64), url: '/unused' }, { read, write: vi.fn() });
    await sync.configure(true);
    const edit = vi.spyOn(sync, 'edit');
    const accepted = vi.spyOn(sync, 'official');
    const data = bootstrap();
    window.__KRYPTON_BOOTSTRAP__ = data;
    render(<BootstrapProvider bootstrap={data}><RecoveryContext.Provider value={sync}>
      <ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problemOf(1001, STATEMENT)]])} langRange={BOTH_LANGS} />
    </RecoveryContext.Provider></BootstrapProvider>);
    const choice = await sync.inspect(1001);
    expect(choice.local).toMatchObject({ kind: 'program' });
    await act(async () => sync.decide(choice, 'restore'));
    expect(document.querySelector('.cm-content')?.textContent).toContain('main');
    expect(transport.postJson).not.toHaveBeenCalled();
    const next = 'int main(){return 77;}';
    act(() => replaceEditor(next));
    expect(edit).toHaveBeenCalledWith(1001, { kind: 'program', language: 'cc.cc17', body: next });
    transport.postJson.mockResolvedValue({ rid: RID });
    await act(async () => clickSubmit());
    expect(accepted).toHaveBeenCalledWith(1001, { kind: 'program', language: 'cc.cc17', body: next }, `code.${RID}`);
    sync.dispose();
  });

  it.each(['browser', 'client'] as const)('restores only the latest formal record in this round on %s without resubmitting', async (mode) => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const recordDetail = mode === 'client' ? `/exam-mode/${TID}/record/__RID__` : `/record/__RID__?tid=${TID}`;
    const records = mode === 'client' ? `/exam-mode/${TID}/record` : `/record?tid=${TID}&uidOrName=7`;
    const ws = workspace({
      kind: 'paper', mode, action: { canSubmit: false },
      officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: '2026-10-18T08:00:00Z' },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { recordDetail, records },
    });
    const record = { contest: TID, pid: 1001, status: 2, setRoundId: 'round-2' };
    const rdocs = [
      { ...record, _id: '656f10000000000000000007', status: 9 },
      { ...record, _id: '656f10000000000000000006', pid: 1002 },
      { ...record, _id: '656f10000000000000000005', setRoundId: 'round-1' },
      { ...record, _id: '656f10000000000000000004', virtualAttemptId: 'virtual' },
      { ...record, _id: '656f10000000000000000003', contest: 'another' },
      { ...record, _id: '656f10000000000000000002', setAcceptedAt: '2026-10-18T06:05:00Z' },
      { ...record, _id: '656f10000000000000000001', setAcceptedAt: '2026-10-18T06:06:00Z' },
    ];
    const detail = recordDetail.replace('__RID__', '656f10000000000000000001');
    transport.getJson.mockImplementation(async (url) => {
      const data = url === detail ? { rdoc: { status: 2 }, testHints: { '1-1': { hint: '检查末尾换行。' } } } : { rdocs };
      return mode === 'client' ? { page: { data } } : data;
    });
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    expect(await screen.findByText('检查末尾换行。')).toBeVisible();
    expect(transport.getJson.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining('pid=1001'), detail]);
    expect(transport.postJson).not.toHaveBeenCalled();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('keeps records from the previous legacy exam attempt out of the result panel', async () => {
    const current = item(1001);
    const ws = { ...paperProgram(current), examJournalAfter: '656f10000000000000000002' };
    transport.getJson.mockResolvedValue({ rdocs: [{ contest: TID, _id: '656f10000000000000000001', pid: 1001, status: 2 }] });
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    await screen.findByRole('link', { name: '详情' });
    expect(transport.getJson).toHaveBeenCalledTimes(1);
  });

  it.each(['browser', 'client'] as const)('finds the current round past a full page of unrelated %s records', async (mode) => {
    const current = item(1001, { submits: 1, feedback: { score: true, verdict: true, details: true } });
    const recordDetail = mode === 'client' ? `/exam-mode/${TID}/record/__RID__` : `/record/__RID__?tid=${TID}`;
    const records = mode === 'client' ? `/exam-mode/${TID}/record` : `/record?tid=${TID}&uidOrName=7`;
    const ws = workspace({
      mode, officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { records, recordDetail },
    });
    const record = { contest: TID, pid: 1001, status: 2, setRoundId: 'round-2' };
    const first = [
      { ...record, _id: '656f10000000000000000003', status: 9 },
      { ...record, _id: '656f10000000000000000002', setRoundId: 'round-1' },
    ];
    const target = '656f10000000000000000001';
    const detail = recordDetail.replace('__RID__', target);
    transport.getJson.mockImplementation(async (url) => {
      const page = Number(new URL(url, window.location.origin).searchParams.get('page') ?? '1');
      const data = url === detail ? { rdoc: { status: 2 }, testHints: { '1-1': { hint: '本轮分页提示' } } }
        : { page, pageSize: 2, rdocs: page === 1 ? first : [{ ...record, _id: target }] };
      return mode === 'client' ? { page: { data } } : data;
    });
    await act(async () => { mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]])); });
    expect(transport.getJson.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining('pid=1001'), expect.stringMatching(/pid=1001&page=2/), detail,
    ]);
    expect(screen.getByText('本轮分页提示')).toBeVisible();
  });

  it.each([true, false])('follows the deadline code receipt after a manual submission with visible feedback = %s', async (visible) => {
    const current = item(1001, { feedback: { score: visible, verdict: visible, details: visible } });
    const ws = deadlinePaper(current);
    const first = '656f10000000000000000001';
    const last = '656f10000000000000000002';
    const lastDetail = ws.urls.recordDetail.replace('__RID__', last);
    transport.postJson.mockResolvedValue({ rid: first });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?') ? { rdocs: [] } : {
      rdoc: { status: 2 }, testHints: { '1-1': { hint: url === lastDetail ? '截止前提交的提示' : '手动提交的提示' } },
    });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    await act(async () => clickSubmit());
    if (visible) expect(screen.getByText('手动提交的提示')).toBeVisible();
    act(() => replaceEditor('int main(){return 1;}'));
    const post = vi.fn(async () => ({ rid: last }));
    await act(async () => { await saveEndCodeDrafts(ws, bootstrap(), post); });
    expect(post).toHaveBeenCalledTimes(1);
    if (visible) {
      expect(transport.getJson.mock.calls.map(([url]) => url)).toContain(lastDetail);
      expect(screen.getByText('截止前提交的提示')).toBeVisible();
      expect(screen.queryByText('手动提交的提示')).toBeNull();
    } else {
      expect(transport.getJson).not.toHaveBeenCalled();
      expect(screen.getByText(DEFERRED)).toBeVisible();
    }
  });

  it('keeps the later accepted manual result when the previous deadline receipt is delayed across pages', async () => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const ws = deadlinePaper(current);
    const first = '656f10000000000000000002';
    const last = '656f10000000000000000001';
    const at = Number.parseInt(first.slice(0, 8), 16) * 1000;
    const record = { contest: TID, pid: 1001, status: 2, setRoundId: 'round-2' };
    const rows = [
      { ...record, _id: first, setAcceptedAt: new Date(at + 50).toISOString() },
      { ...record, _id: last, setAcceptedAt: new Date(at + 90).toISOString() },
    ];
    transport.postJson.mockResolvedValue({ rid: last });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        const page = Number(new URL(url, window.location.origin).searchParams.get('page') ?? '1');
        return { page, pageSize: 1, rdocs: transport.postJson.mock.calls.length ? rows.slice(page - 1, page) : [] };
      }
      return { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(last) ? '后接受的提交' : '先接受的提交' } } };
    });
    const completeDeadline = await submitWhileDeadlinePending(ws, current);
    expect(screen.getByText('后接受的提交')).toBeVisible();
    await completeDeadline(first);
    expect(shows('后接受的提交')).toBe(true);
    expect(transport.getJson.mock.calls.map(([url]) => url)).not.toContain(ws.urls.recordDetail.replace('__RID__', first));
    expect(transport.getJson.mock.calls.filter(([url]) => url.includes(last))).toHaveLength(1);
  });

  it.each([
    { score: false, verdict: true, details: false },
    { score: true, verdict: true, details: false },
    { score: true, verdict: false, details: false },
    { score: true, verdict: true, details: true },
  ])('keeps the confirmed manual feedback when an older deadline receipt arrives with $score/$verdict/$details', async (feedback) => {
    const current = item(1001, { feedback, rawMax: 100 });
    const ws = deadlinePaper(current);
    const automatic = '656f10000000000000000002';
    const manual = '656f10000000000000000001';
    const detail = ws.urls.recordDetail.replace('__RID__', manual);
    const fetched: string[] = [];
    transport.postJson.mockResolvedValue({ rid: manual });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) return { rdocs: [] };
      fetched.push(url);
      const latest = url === detail;
      return {
        rdoc: {
          ...(feedback.verdict ? { status: latest ? 1 : 2 } : { judging: false }),
          ...(feedback.score && { score: latest ? 80 : 40 }),
        },
        ...(feedback.details && { testHints: { '1-1': { hint: latest ? '手动提交的提示' : '旧提交的提示' } } }),
      };
    });
    const completeDeadline = await submitWhileDeadlinePending(ws, current);
    const expected = feedback.details ? '手动提交的提示' : feedback.score ? '得分 20 / 25' : 'Accepted';
    expect(shows(expected)).toBe(true);
    await completeDeadline(automatic);
    expect(fetched).toEqual([detail]);
    expect(shows(expected)).toBe(true);
  });

  it('uses a later server acceptance even if that request started before the manual submission', async () => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const ws = deadlinePaper(current);
    const automatic = '656f10000000000000000001';
    const manual = '656f10000000000000000002';
    const record = { contest: TID, setRoundId: 'round-2', pid: 1001, status: 2 };
    const records = [{ ...record, _id: manual, setAcceptedAt: '2026-10-18T06:01:00.100Z' }];
    transport.postJson.mockResolvedValue({ rid: manual });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?')
      ? { rdocs: transport.postJson.mock.calls.length ? [...records] : [] }
      : { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(manual) ? '先受理的手动作答' : '后受理的截止作答' } } });
    const completeDeadline = await submitWhileDeadlinePending(ws, current);
    expect(shows('先受理的手动作答')).toBe(true);
    records.push({ ...record, _id: automatic, setAcceptedAt: '2026-10-18T06:01:00.200Z' });
    await completeDeadline(automatic);
    expect(shows('后受理的截止作答')).toBe(true);
  });

  it.each(['2026-10-18T06:01:00.100Z', undefined])('breaks an acceptance tie at %s by request order despite a larger delayed deadline ID', async (setAcceptedAt) => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const ws = deadlinePaper(current);
    const automatic = '656f10000000000000000002';
    const manual = '656f10000000000000000001';
    const record = { contest: TID, setRoundId: 'round-2', pid: current.pid, status: 2, setAcceptedAt };
    const records = [{ ...record, _id: manual }];
    transport.postJson.mockResolvedValue({ rid: manual });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?')
      ? { rdocs: transport.postJson.mock.calls.length ? [...records] : [] }
      : { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(manual) ? '手动作答' : '自动作答' } } });
    const completeDeadline = await submitWhileDeadlinePending(ws, current);
    expect(shows('手动作答')).toBe(true);
    records.unshift({ ...record, _id: automatic });
    await completeDeadline(automatic);
    expect(shows('手动作答')).toBe(true);
    expect(transport.getJson.mock.calls.some(([url]) => url.includes(automatic))).toBe(false);
    expect(screen.getAllByRole('link', { name: '详情' })[0]).toHaveAttribute('href', ws.urls.recordDetail.replace('__RID__', manual));
  });

  it('restores the later accepted score-only compiled fill after a delayed deadline receipt and on reopening', async () => {
    const current = item(1001, { kind: 'program_fill', rawMax: 100, feedback: { score: true, verdict: false, details: false } });
    const ws = { ...deadlinePaper(current), groups: [groupOf('program_fill', '程序填空题', [current], 5)] };
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'compile', template: {
      lang: 'py.py3', surface: [{ type: 'region', id: 'expr', title: '表达式' }],
    } });
    const automatic = '656f10000000000000000001';
    const manual = '656f10000000000000000002';
    const record = { contest: TID, setRoundId: 'round-2', pid: current.pid, judging: false };
    const records = [{ ...record, _id: manual, setAcceptedAt: '2026-10-18T06:01:00.100Z' }];
    const canceled = { ...record, _id: '656f10000000000000000003', setAcceptedAt: '2026-10-18T06:01:00.300Z', workspaceExcluded: true };
    transport.postJson.mockResolvedValue({ rid: manual });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?')
      ? { rdocs: transport.postJson.mock.calls.length ? [canceled, ...records] : [] }
      : { rdoc: { judging: false, score: url.includes(automatic) ? 80 : 40 } });
    const problems = new Map([[1001, problem]]);
    const view = mount(ws, current, problems);
    const input = screen.getByRole('textbox', { name: '表达式' });
    fireEvent.change(input, { target: { value: '1' } });
    const receipt = Promise.withResolvers<{ rid: string }>();
    const pending = saveEndCodeDrafts(ws, bootstrap(), () => receipt.promise);
    fireEvent.change(input, { target: { value: '2' } });
    await act(async () => clickSubmit());
    expect(shows('得分 10 / 25')).toBe(true);
    records.unshift({ ...record, _id: automatic, setAcceptedAt: '2026-10-18T06:01:00.200Z' });
    await act(async () => {
      receipt.resolve({ rid: automatic });
      await pending;
    });
    expect(shows('得分 20 / 25')).toBe(true);
    view.unmount();
    await act(async () => { mount(ws, { ...current, state: 'submitted', submits: 2 }, problems); });
    expect(shows('得分 20 / 25')).toBe(true);
    expect(shows('待评测')).toBe(false);
    expect(shows('Accepted')).toBe(false);
    expect(screen.queryByRole('link', { name: '详情' })).toBeNull();
    expect(transport.getJson.mock.calls.some(([url]) => url.includes(canceled._id))).toBe(false);
    expect(transport.postJson).toHaveBeenCalledTimes(1);
  });

  it('refreshes score-only history when the server opens verdicts without changing the round', async () => {
    const scoreOnly = { score: true, verdict: false, details: false };
    const current = item(1001, { submits: 1, state: 'submitted', rawMax: 100, feedback: scoreOnly, feedbackOnRelease: true });
    const ws = deadlinePaper(current);
    ws.urls.draftList = `/paper/${TID}/round/answers`;
    const record = { _id: '656f10000000000000000001', contest: TID, setRoundId: 'round-2', pid: current.pid, score: 80 };
    let visible = false;
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('feedbackPid=')) {
        return {
          pid: current.pid, roundId: record.setRoundId, feedback: visible ? { ...scoreOnly, verdict: true } : scoreOnly,
        };
      }
      const rdoc = { ...record, ...(visible ? { status: 1 } : { judging: false }) };
      return url.includes('/record?') ? { rdocs: [rdoc] } : { rdoc };
    });
    await act(async () => { mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]])); });
    expect(shows('得分 20 / 25')).toBe(true);
    expect(screen.queryByRole('link', { name: '详情' })).toBeNull();
    visible = true;
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const historyRow = screen.getByRole('link', { name: '详情' }).closest('tr');
    expect(historyRow?.querySelector('[data-status="1"]')).toBeInTheDocument();
  });

  it('requests legacy homework by acceptance time when the last accepted ID falls on the next ID page', async () => {
    const current = item(1001, { submits: 3 });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const record = { contest: TID, pid: current.pid, status: 2 };
    const latest = '656f10000000000000000001';
    const byId = [
      { ...record, _id: '656f10020000000000000003', setAcceptedAt: '2023-12-05T11:56:50.100Z' },
      { ...record, _id: '656f10010000000000000002', setAcceptedAt: '2023-12-05T11:56:49.200Z' },
      { ...record, _id: latest, setAcceptedAt: '2023-12-05T11:56:51.300Z' },
    ];
    transport.getJson.mockImplementation(async (url) => {
      if (!url.includes('/record?')) {
        return { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(latest) ? '最后受理' : '较早受理' } } };
      }
      const params = new URL(url, window.location.origin).searchParams;
      const page = Number(params.get('page') ?? '1');
      const rows = params.get('workspaceHistory') === '1'
        ? [...byId].sort((a, b) => Date.parse(b.setAcceptedAt) - Date.parse(a.setAcceptedAt)) : byId;
      return { page, pageSize: 2, rdocs: rows.slice((page - 1) * 2, page * 2) };
    });
    await act(async () => { mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]])); });
    expect(shows('最后受理')).toBe(true);
    expect(transport.getJson.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining('pid=1001'), ws.urls.recordDetail.replace('__RID__', latest),
    ]);
  });

  it('restores a newer accepted record when the last local receipt is already past the first complete page', async () => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const ws = workspace({
      kind: 'paper',
      officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    const local = '656f10000000000000000001';
    const latest = '656f10020000000000000003';
    const record = { contest: TID, setRoundId: 'round-2', pid: 1001, status: 2 };
    const rows = [latest, '656f10010000000000000002', local].map((_id) => ({
      ...record, _id, setAcceptedAt: new Date(Number.parseInt(_id.slice(0, 8), 16) * 1000 + 10).toISOString(),
    }));
    transport.postJson.mockResolvedValue({ rid: local });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        const page = Number(new URL(url, window.location.origin).searchParams.get('page') ?? '1');
        return { page, pageSize: 2, rdocs: transport.postJson.mock.calls.length ? rows.slice((page - 1) * 2, page * 2) : [] };
      }
      return { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(latest) ? '本轮最后一次提交' : '旧提交' } } };
    });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    await act(async () => clickSubmit());
    expect(shows('本轮最后一次提交')).toBe(true);
    expect(shows('旧提交')).toBe(false);
  });

  it('keeps a new receipt when an earlier history window ends above its ID and the refresh fails', async () => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const ws = deadlinePaper(current);
    const manual = '656f10000000000000000001';
    const record = { contest: TID, setRoundId: 'round-2', pid: 1001, status: 2 };
    const rdocs = [
      { ...record, _id: '656f10000000000000000003', setAcceptedAt: '2026-10-18T06:01:00.100Z' },
      { ...record, _id: '656f10000000000000000002', setAcceptedAt: '2026-10-18T06:01:00.050Z' },
    ];
    transport.postJson.mockResolvedValue({ rid: manual });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        if (transport.postJson.mock.calls.length) throw new Error('暂时无法读取历史。');
        return { page: 1, pageSize: 2, rdocs };
      }
      return { rdoc: { status: 2 }, testHints: { '1-1': { hint: url.includes(manual) ? '新提交' : '先前的结果' } } };
    });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    expect(await screen.findByText('先前的结果')).toBeVisible();
    await act(async () => clickSubmit());
    expect(shows('暂时无法读取历史。')).toBe(true);
    expect(shows('新提交')).toBe(true);
    expect(shows('先前的结果')).toBe(false);
  });

  it.each(['browser', 'client'] as const)('rechecks the legacy compiled fill at the personal homework deadline on %s', async (mode) => {
    vi.useFakeTimers();
    const clock = examServerClock(new Date(Date.now() + 90_000).toISOString());
    const deadline = new Date(clock.now() + 10_000).toISOString();
    const current = item(1001, { kind: 'program_fill', submits: mode === 'client' ? 1 : 0, feedbackRefreshAt: deadline });
    const rid = '656f10000000000000000001';
    const ws = parseSetWorkspace(workspace({
      mode, window: { personalEndAt: deadline, endAt: new Date(clock.now() + 60_000).toISOString() },
      groups: [groupOf('program_fill', '程序填空题', [current], 5)],
      urls: mode === 'client' ? { recordDetail: `/exam-mode/${TID}/record/__RID__`, records: `/exam-mode/${TID}/record` } : {},
    }));
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'compile', template: { lang: 'py.py3', surface: [
      { type: 'code', code: 'print(' }, { type: 'region', id: 'expr', title: '表达式' }, { type: 'code', code: ')' },
    ] } });
    const detail = ws.urls.recordDetail.replace('__RID__', rid);
    const first = Promise.withResolvers<unknown>();
    const readDetail = vi.fn(async () => {
      if (clock.now() < Date.parse(deadline)) return mode === 'client' ? first.promise : { rdoc: { status: 2 } };
      const data = { rdoc: { status: 2 }, testHints: { '1-1': { hint: '个人截止后的提示' } } };
      return mode === 'client' ? { page: { data } } : data;
    });
    transport.postJson.mockResolvedValue({ rid });
    transport.getJson.mockImplementation(async (url) => {
      if (url === detail) return readDetail();
      const submitted = mode === 'client' || transport.postJson.mock.calls.length > 0;
      return { rdocs: submitted ? [{ _id: rid, contest: TID, pid: current.pid, status: 2 }] : [] };
    });
    render(<BootstrapProvider bootstrap={bootstrap()}>
      <ProgramProblemPage ws={ws} item={ws.groups[0]!.items[0]!} clock={clock} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} />
    </BootstrapProvider>);
    if (mode === 'browser') {
      fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: '2' } });
      await act(async () => clickSubmit());
    }
    await advance(9999);
    expect(readDetail).toHaveBeenCalledTimes(1);
    expect(shows('个人截止后的提示')).toBe(false);
    await advance(1);
    expect(readDetail).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve({ page: { data: { rdoc: { status: 2 } } } }));
    expect(shows('个人截止后的提示')).toBe(true);
    await advance(60_000);
    expect(readDetail).toHaveBeenCalledTimes(2);
    expect(transport.postJson).toHaveBeenCalledTimes(mode === 'browser' ? 1 : 0);
  });

  it('rechecks feedback at the deadline even when the earlier focus response arrives last', async () => {
    vi.useFakeTimers();
    const hidden = { roundId: 'round-1', pid: 1001, feedback: { score: false, verdict: false, details: false } };
    const current = item(1001, {
      submits: 1, feedback: hidden.feedback, feedbackOnRelease: true,
      feedbackRefreshAt: new Date(Date.now() + 10_000).toISOString(),
    });
    const ws = workspace({
      officialRound: { id: hidden.roundId, roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { draftList: `/homework/${TID}/round/answers` },
    });
    const focus = Promise.withResolvers<unknown>();
    let reads = 0;
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('feedbackPid=')) {
        reads++;
        if (reads === 1) return hidden;
        if (reads === 2) return focus.promise;
        return { ...hidden, feedback: { score: true, verdict: true, details: true } };
      }
      if (url.includes('/record?')) {
        return { rdocs: [{ _id: '656f10000000000000000001', contest: TID, setRoundId: hidden.roundId, pid: 1001, status: 2 }] };
      }
      return { rdoc: { status: 2 }, testHints: { '1-1': { hint: '截止后可见' } } };
    });
    render(<BootstrapProvider bootstrap={bootstrap()}>
      <ProgramProblemPage
        ws={ws}
        item={current}
        clock={{ now: Date.now }}
        problems={new Map([[1001, problemOf(1001, STATEMENT)]])}
        langRange={BOTH_LANGS}
      />
    </BootstrapProvider>);
    await advance(9999);
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(reads).toBe(2);
    expect(transport.getJson).toHaveBeenCalledTimes(2);
    await advance(1);
    await advance(0);
    expect(reads).toBe(3);
    expect(screen.getByText('截止后可见')).toBeVisible();
    await act(async () => { focus.resolve(hidden); });
    expect(screen.getByText('截止后可见')).toBeVisible();
  });

  it('checks visibility at the server deadline before requesting any records or hints', async () => {
    vi.useFakeTimers();
    const current = item(1001, {
      submits: 1, feedback: { score: false, verdict: false, details: false },
      feedbackRefreshAt: new Date(Date.now() + 10_000).toISOString(),
    });
    const ws = workspace({
      officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { draftList: `/homework/${TID}/round/answers` },
    });
    const rid = '656f10000000000000000001';
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('feedbackPid=')) return { roundId: 'round-1', pid: 1001, feedback: { score: true, verdict: true, details: true } };
      if (url.includes('/record?')) return { rdocs: [{ _id: rid, contest: TID, setRoundId: 'round-1', pid: 1001, status: 2 }] };
      return { rdoc: { status: 2 }, testHints: { '1-1': { hint: '查看数据范围。' } } };
    });
    render(<BootstrapProvider bootstrap={bootstrap()}>
      <ProgramProblemPage
        ws={ws}
        item={current}
        clock={{ now: Date.now }}
        problems={new Map([[1001, problemOf(1001, STATEMENT)]])}
        langRange={BOTH_LANGS}
      />
    </BootstrapProvider>);
    await advance(9999);
    expect(transport.getJson).not.toHaveBeenCalled();
    await advance(1);
    await advance(0);
    expect(screen.getByText('查看数据范围。')).toBeVisible();
    await advance(60_000);
    expect(transport.getJson.mock.calls.map(([url]) => url)).toEqual([
      `${ws.urls.draftList}?feedbackPid=1001`, expect.stringContaining('pid=1001'), `/record/${rid}?tid=${TID}`,
    ]);
  });

  it.each(['browser', 'client'] as const)('shows case hints from the %s detail route after judging', async (mode) => {
    const current = item(1001, { feedback: { score: true, verdict: true, details: true } });
    const recordDetail = mode === 'client' ? `/exam-mode/${TID}/record/__RID__` : `/record/__RID__?tid=${TID}`;
    const ws = workspace({
      kind: 'paper', mode,
      officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { recordDetail, submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    const payload = {
      rdoc: { status: 2, score: 80 },
      testHints: { '9-3': { hint: '检查数组边界。' }, '9-1.5': { videoUrl: 'https://example.org/video' } },
    };
    transport.getJson.mockImplementation(async (url) => {
      if (url !== recordDetail.replace('__RID__', RID)) return { rdocs: [] };
      return mode === 'client' ? { page: { data: payload } } : payload;
    });
    transport.postJson.mockResolvedValue({ rid: RID });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('检查数组边界。')).toBeVisible();
    expect(screen.getByText('测试点 9-3')).toBeVisible();
    expect(screen.queryByText('测试点 9-1.5')).toBeNull();
  });

  it('hides case hints on the workspace when only the verdict is open', async () => {
    const current = item(1001, { feedback: { score: false, verdict: true, details: false } });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    transport.getJson.mockResolvedValue({ rdoc: { status: 1 }, testHints: { '1-1': { hint: '隐藏内容' } } });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('Accepted')).toBeVisible();
    expect(screen.queryByText('隐藏内容')).toBeNull();
  });

  it('shows score-only feedback without requiring or displaying a verdict', async () => {
      const current = item(1001, { rawMax: 100, feedback: { score: true, verdict: false, details: false } });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?') ? { rdocs: [] } : { rdoc: { score: 80, judging: false } });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 20 / 25')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Accepted')).toBeNull();
  });

  it('shows allowed score-only compiled-fill feedback in an ACM set without inventing an error verdict', async () => {
      const current = item(1001, { kind: 'program_fill', label: '5-1', rawMax: 100, feedback: { score: true, verdict: false, details: false } });
    const ws = workspace({
      kind: 'contest', flavor: 'acm', officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('program_fill', '程序填空题', [current], 5)], urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'compile', template: { lang: 'py.py3', surface: [{ type: 'code', code: 'print(' }, { type: 'region', id: 'expr', title: '表达式' }, { type: 'code', code: ')' }] } });
    transport.getJson.mockImplementation(async (url) => url.includes('/record?') ? { rdocs: [] } : { rdoc: { score: 80, judging: false } });
    mount(ws, current, new Map([[1001, problem]]));
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: '2' } });
    clickSubmit();
    expect(await screen.findByText('得分 20 / 25')).toBeInTheDocument();
    expect(screen.queryByText(/错误 \d+ 次/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('submits configured paper code directly with the current round and never posts a legacy draft', async () => {
      const current = item(1001);
    const ws = workspace({ kind: 'paper', officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null }, groups: [groupOf('programming', '编程题', [current], 7)], urls: { submitCode: `/paper/${TID}/submit-code/__PID__`, draftUpsert: null } });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    clickSubmit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    expect(transport.postJson.mock.calls[0]?.slice(0, 2)).toEqual([`/paper/${TID}/submit-code/1001`, { code: CODE, lang: 'cc.cc17', roundId: 'round-2', operationId: expect.any(String) }]);
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('reuses manual code requests after a lost receipt and creates a new operation only after acknowledgement', async () => {
      const current = item(1001);
    const ws = workspace({
      kind: 'paper',
      officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    const open = () => mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    seedCode(ws, 1001);
    transport.postJson.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ url: '/login' });
    const view = open();
    clickSubmit();
    await screen.findByText('连接中断');
    const first = jsonCalls()[0].body;
    expect(first.operationId).toEqual(expect.any(String));
    expect(first).not.toHaveProperty('autoSaveId');
    await saveEndCodeDrafts(ws, bootstrap(), transport.postJson);
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    view.unmount();
    open();
    clickSubmit();
    await screen.findByText('提交响应缺少记录编号');
    expect(jsonCalls()[1].body).toEqual(first);
    await act(async () => clickSubmit());
    expect(jsonCalls()[2].body).toEqual(first);
    await act(async () => clickSubmit());
    expect(jsonCalls()[3].body.operationId).not.toBe(first.operationId);
  });

  it('submits and retries in this tab even if the browser cannot store or clear its operation ID', async () => {
      const current = item(1001);
    const ws = workspace({
      kind: 'paper',
      officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    seedCode(ws, 1001);
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    const fail = () => { throw new DOMException('full', 'QuotaExceededError'); };
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(fail);
    const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(fail);
    try {
      transport.postJson.mockRejectedValueOnce(new Error('连接中断'));
      clickSubmit();
      await screen.findByText('连接中断');
      expect(screen.getByText(/本机无法保存提交编号/)).toBeInTheDocument();
      const first = jsonCalls()[0].body;
      expect(first.operationId).toEqual(expect.any(String));
      await act(async () => clickSubmit());
      expect(jsonCalls()[1].body).toEqual(first);
      expect(screen.getByText(/代码已提交，本机未能清除提交缓存/)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      await act(async () => clickSubmit());
      expect(jsonCalls()[2].body.operationId).not.toBe(first.operationId);
      expect(screen.queryByText(/提交缓存/)).toBeNull();
    } finally {
      write.mockRestore();
      remove.mockRestore();
    }
  });

  it('shares the operation ID with a concurrent deadline save while preserving manual submission semantics', async () => {
      const current = item(1001);
    const ws = workspace({
      kind: 'paper',
      rules: { autoSaveBeforeEnd: true, showDifficulty: false, discussion: false, prohibitCodePaste: false },
      officialRound: { id: 'round-2', roundNo: 2, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submitCode: `/paper/${TID}/submit-code/__PID__` },
    });
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    act(() => replaceEditor(CODE));
    const delayed = Promise.withResolvers<{ rid: string }>();
    const post = vi.fn(() => delayed.promise);
    const automatic = saveEndCodeDrafts(ws, bootstrap(), post);
    await act(async () => clickSubmit());
    const manual = jsonCalls()[0].body;
    expect(manual.operationId).toEqual(expect.any(String));
    expect(post).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ autoSaveId: manual.operationId }), expect.any(String));
    transport.postJson.mockRejectedValueOnce(new Error('连接中断'));
    clickSubmit();
    await screen.findByText('连接中断');
    const next = jsonCalls()[1].body;
    expect(next.operationId).not.toBe(manual.operationId);
    delayed.resolve({ rid: RID });
    await automatic;
    await act(async () => clickSubmit());
    expect(jsonCalls()[2].body).toEqual(next);
  });

  it.each(['pending', 'confirmed'] as const)('skips a queued deadline snapshot after a newer manual submission is %s', async (state) => {
    const current = item(1002);
    const ws = deadlinePaper(current);
    ws.groups[0].items.unshift(item(1001));
    const owner = bootstrap();
    rememberEndCode(ws, owner, 1001, 'first problem', 'cc.cc17');
    mount(ws, current, new Map([[1002, problemOf(1002, STATEMENT)]]));
    act(() => replaceEditor('old snapshot'));
    const first = Promise.withResolvers<{ rid: string }>();
    const post = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ rid: 'stale' });
    const saving = saveEndCodeDrafts(ws, owner, post);
    expect(post).toHaveBeenCalledWith(`/paper/${TID}/submit-code/1001`, expect.objectContaining({ code: 'first problem' }), expect.any(String));

    const manual = Promise.withResolvers<{ rid: string }>();
    transport.postJson.mockReturnValueOnce(manual.promise);
    act(() => replaceEditor(CODE));
    await act(async () => clickSubmit());
    expect(jsonCalls().map(({ path, body }) => [path, body.code])).toEqual([[`/paper/${TID}/submit-code/1002`, CODE]]);
    if (state === 'confirmed') {
      await act(async () => manual.resolve({ rid: RID }));
      act(() => replaceEditor('unsaved after confirmation'));
    }
    await act(async () => {
      first.resolve({ rid: 'first' });
      await saving;
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(readEndCodeDrafts(ws, owner)).toEqual([expect.objectContaining({
      pid: 1002,
      code: state === 'confirmed' ? 'unsaved after confirmation' : CODE,
    })]);
    if (state === 'pending') await act(async () => manual.resolve({ rid: RID }));
  });

  it('isolates local code and language across legacy paper attempts that draw the same problem', async () => {
    const user = userEvent.setup();
    const current = item(1001);
    const problems = new Map([[1001, problemOf(1001, STATEMENT)]]);
    const first = paperProgram(current);
    first.window.startAt = '2026-10-18T06:00:00.000Z';
    first.examJournalAfter = '656f10000000000000000001';
    const second = {
      ...first,
      window: { ...first.window, startAt: '2026-10-18T08:00:00.000Z' },
      paper: { ...paperFacts(), attemptsUsed: 1 },
      examJournalAfter: '656f10000000000000000002',
    };
    const original = mount(first, current, problems);
    await openLanguages(user);
    await user.click(screen.getByRole('button', { name: /Python \(py3\)/ }));
    act(() => replaceEditor('print(123)'));
    original.unmount();

    const retake = mount(second, current, problems);
    expect(document.querySelector('.cm-content')).not.toHaveTextContent('print(123)');
    expect(languageTrigger()).toHaveTextContent('C++17');
    act(() => replaceEditor(CODE));
    retake.unmount();

    const restored = mount(first, current, problems);
    expect(document.querySelector('.cm-content')).toHaveTextContent('print(123)');
    expect(languageTrigger()).toHaveTextContent('Python');
    restored.unmount();
    mount(second, current, problems);
    expect(document.querySelector('.cm-content')).toHaveTextContent(CODE);
    expect(languageTrigger()).toHaveTextContent('C++17');
    expect(transport.postForm).not.toHaveBeenCalled();
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('restores code only in its own domain, account, set, round and problem', async () => {
      const user = userEvent.setup();
    const editor = () => document.querySelector('.cm-content');
    const viewFor = (uid = 7, domain = 'system', tid = TID, round = 1, pid = 1001) => {
      const bs = bootstrap();
      bs.user.id = uid;
      bs.domain.id = domain;
      const current = item(pid);
      const ws = workspace({
        kind: 'paper',
        officialRound: { id: `round-${round}`, roundNo: round, startedAt: '2026-10-18T06:00:00Z', closedAt: null },
        groups: [groupOf('programming', '编程题', [current], 7)],
        urls: { submitCode: `/paper/${tid}/submit-code/__PID__` },
        rules: { autoSaveBeforeEnd: true, showDifficulty: false, discussion: false, prohibitCodePaste: false },
      });
      ws.tid = tid;
      const page = (
        <BootstrapProvider bootstrap={bs}>
          <ProgramProblemPage ws={ws} item={current} problems={new Map([[pid, problemOf(pid, STATEMENT)]])} langRange={BOTH_LANGS} />
        </BootstrapProvider>
      );
      return { ws, bs, page };
    };
    localStorage.setItem(`ws-code:${TID}:1001`, 'unowned');
    const view = render(viewFor().page);
    expect(editor()).not.toHaveTextContent('unowned');
    act(() => replaceEditor(CODE));
    view.unmount();
    const same = render(viewFor().page);
    expect(editor()).toHaveTextContent(CODE);
    const second = viewFor(7, 'system', TID, 2);
    for (const other of [
      viewFor(8), viewFor(7, 'class-a'), viewFor(7, 'system', 'other-set'),
      viewFor(7, 'system', TID, 1, 1002), second,
    ]) {
      same.rerender(other.page);
      expect(editor()).not.toHaveTextContent(CODE);
    }
    await openLanguages(user);
    await user.click(screen.getByRole('button', { name: /Python \(py3\)/ }));
    expect(editor()).not.toHaveTextContent(CODE);
    const post = vi.fn().mockResolvedValue({ rid: RID });
    await saveEndCodeDrafts(second.ws, second.bs, post);
    expect(post).not.toHaveBeenCalled();
    expect(localStorage.getItem(`ws-code:${TID}:1001`)).toBe('unowned');
    same.rerender(viewFor().page);
    expect(editor()).toHaveTextContent(CODE);
    expect(languageTrigger()).toHaveTextContent('C++17');
    expect(transport.postJson).not.toHaveBeenCalled();
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it.each(['compile', 'text'])('round trips %s fill regions through recovery without submitting', async (mode) => {
    const current = item(1001, { kind: 'program_fill', label: '5-1' });
    const ws = { ...deadlinePaper(current), groups: [groupOf('program_fill', '程序填空题', [current], 5)] };
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode, template: {
      lang: 'py.py3', surface: [{ type: 'code', code: 'print(' }, { type: 'region', id: 'expr', title: '表达式' }, { type: 'code', code: ')' }],
    } });
    const target = { bindingEpoch: 1, roundId: 'round-2', mode: 'regular' as const };
    const value = (expr: string) => mode === 'text' ? { kind: 'answer', body: { expr } }
      : { kind: 'program', language: 'py.py3', body: JSON.stringify({ expr }) };
    const read = async () => ({
      ...target, sessionId: 's', paperRev: 'p', controlVersion: 0,
      items: [{ pid: 1001, answerRev: 'none', problemRev: 'q', revision: 1, status: 'saved',
        updatedAt: '2026-10-18T06:01:00Z', ...value('2') }],
    });
    const sync = new RecoverySync({ ...target, tag: 'a'.repeat(64), url: '/unused' }, { read, write: vi.fn() });
    await sync.configure(true);
    const edit = vi.spyOn(sync, 'edit');
    render(<BootstrapProvider bootstrap={bootstrap()}><RecoveryContext.Provider value={sync}>
      <ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} />
    </RecoveryContext.Provider></BootstrapProvider>);
    const choice = await sync.inspect(1001);
    await act(async () => sync.decide(choice, 'restore'));
    const input = screen.getByRole('textbox', { name: '表达式' });
    expect(input).toHaveValue('2');
    fireEvent.change(input, { target: { value: '17' } });
    expect(edit).toHaveBeenLastCalledWith(1001, value('17'));
    expect(transport.postJson).not.toHaveBeenCalled();
    sync.dispose();
  });

  it('restores and explicitly saves text program-fill answers with their version', async () => {
      const current = item(1001, { kind: 'program_fill', label: '5-1' });
    const ws = workspace({ kind: 'homework', officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null }, groups: [groupOf('program_fill', '程序填空题', [current], 5)], urls: { saveAnswers: `/homework/${TID}/round/save` } });
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'text', template: { surface: [{ type: 'code', code: 'print(' }, { type: 'region', id: 'expr', title: '表达式' }, { type: 'code', code: ')' }] } });
    const onDraftsChange = vi.fn<(drafts: DraftMap) => void>();
    const draft = { answers: { expr: '1' }, submittedAnswers: { expr: '1' }, version: 4 };
    transport.postJson.mockResolvedValue({ changed: [1001], unchanged: [], versions: { 1001: 5 }, drafts: [{ pid: 1001, answers: { expr: '2' }, submittedAnswers: { expr: '2' }, version: 5 }] });
    render(<BootstrapProvider bootstrap={bootstrap()}><ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} drafts={new Map([[1001, draft]])} onDraftsChange={onDraftsChange} /></BootstrapProvider>);
    expect(screen.getByRole('textbox', { name: '表达式' })).toHaveValue('1');
    expect(screen.queryByRole('button', { name: '自测' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^提交记录/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: '2' } });
    expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
    expect(transport.postJson).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    await waitFor(() => expect(onDraftsChange).toHaveBeenCalled());
    expect(transport.postJson.mock.calls[0]?.[1]).toMatchObject({ roundId: 'round-1', kind: 'program_fill', items: [{ pid: 1001, body: { expr: '2' }, baseVersion: 4 }] });
    expect(transport.postForm).not.toHaveBeenCalled();
  });

  it('keeps text-fill input made during saving dirty until the next explicit save over HTTP', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
      const current = item(1001, { kind: 'program_fill', label: '5-1' });
    const ws = workspace({ kind: 'homework', officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null }, groups: [groupOf('program_fill', '程序填空题', [current], 5)], urls: { saveAnswers: `/homework/${TID}/round/save` } });
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'text', template: { surface: [{ type: 'region', id: 'expr', title: '表达式' }] } });
    const onDraftsChange = vi.fn<(drafts: DraftMap) => void>();
    const pending = Promise.withResolvers<Record<string, unknown>>();
    transport.postJson.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ versions: { 1001: 2 } });
    render(<BootstrapProvider bootstrap={bootstrap()}><ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} drafts={new Map()} onDraftsChange={onDraftsChange} /></BootstrapProvider>);
    const input = screen.getByRole('textbox', { name: '表达式' });
    fireEvent.change(input, { target: { value: 'A' } });
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    expect(input).toBeEnabled();
    expect(input).not.toHaveAttribute('readonly');
    fireEvent.change(input, { target: { value: 'B' } });
    await act(async () => { pending.resolve({ versions: { 1001: 1 }, drafts: [{ pid: 1001, answers: { expr: 'A' }, submittedAnswers: { expr: 'A' }, version: 1, score: 5 }] }); });
    expect(input).toHaveValue('B');
    expect(onDraftsChange.mock.calls[0]?.[0].get(1001)?.answers).toEqual({ expr: 'A' });
    expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
    expect(screen.queryByText('得分 5')).toBeNull();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0]?.[1].items).toEqual([{ pid: 1001, body: { expr: 'A' }, baseVersion: 0 }]);

    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    await waitFor(() => expect(onDraftsChange).toHaveBeenCalledTimes(2));
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(transport.postJson.mock.calls[1]?.[1].items).toEqual([{ pid: 1001, body: { expr: 'B' }, baseVersion: 1 }]);
    expect(screen.getByText('本题答案已保存')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeDisabled();
  });

  it('retries an unknown text-fill save without submitting newer input in the same click', async () => {
      const current = item(1001, { kind: 'program_fill', label: '5-1' });
    const ws = workspace({ kind: 'homework', officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null }, groups: [groupOf('program_fill', '程序填空题', [current], 5)], urls: { saveAnswers: `/homework/${TID}/round/save` } });
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'text', template: { surface: [{ type: 'region', id: 'expr', title: '表达式' }] } });
    const pending = Promise.withResolvers<Record<string, unknown>>();
    transport.postJson.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ versions: { 1001: 1 } })
      .mockResolvedValueOnce({ versions: { 1001: 2 } });
    render(<BootstrapProvider bootstrap={bootstrap()}><ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} drafts={new Map()} onDraftsChange={vi.fn()} /></BootstrapProvider>);
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: 'A' } });
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: 'B' } });
    await act(async () => { pending.reject(new Error('响应丢失')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('响应丢失');
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存本题型答案' })).toBeEnabled());
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(transport.postJson.mock.calls[1]?.[1]).toEqual(transport.postJson.mock.calls[0]?.[1]);
    expect(screen.getByRole('textbox', { name: '表达式' })).toHaveValue('B');
    expect(screen.getByText('还有 1 道题的修改未保存')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    await waitFor(() => expect(screen.getByText('本题答案已保存')).toBeInTheDocument());
    expect(transport.postJson.mock.calls[2]?.[1].operationId).not.toBe(transport.postJson.mock.calls[0]?.[1].operationId);
    expect(transport.postJson.mock.calls[2]?.[1].items).toEqual([{ pid: 1001, body: { expr: 'B' }, baseVersion: 1 }]);
  });

  it('can correct a confirmed rejected text-fill save with a new operation', async () => {
      const current = item(1001, { kind: 'program_fill', label: '5-1' });
    const ws = workspace({ kind: 'homework', officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T06:00:00Z', closedAt: null }, groups: [groupOf('program_fill', '程序填空题', [current], 5)], urls: { saveAnswers: `/homework/${TID}/round/save` } });
    const problem = problemOf(1001, '填空', { type: 'program_fill', mode: 'text', template: { surface: [{ type: 'region', id: 'expr', title: '表达式' }] } });
    transport.postJson.mockResolvedValueOnce({ accepted: false, error: { message: '答案内容无效。' } }).mockResolvedValueOnce({ versions: { 1001: 1 } });
    render(<BootstrapProvider bootstrap={bootstrap()}><ProgramProblemPage ws={ws} item={current} problems={new Map([[1001, problem]])} langRange={BOTH_LANGS} drafts={new Map()} onDraftsChange={vi.fn()} /></BootstrapProvider>);
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: 'bad' } });
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('答案内容无效。');
    expect(screen.getByRole('textbox', { name: '表达式' })).toHaveValue('bad');
    fireEvent.change(screen.getByRole('textbox', { name: '表达式' }), { target: { value: 'good' } });
    fireEvent.click(screen.getByRole('button', { name: '保存本题型答案' }));
    await waitFor(() => expect(transport.postJson).toHaveBeenCalledTimes(2));
    expect(transport.postJson.mock.calls[1]?.[1].operationId).not.toBe(transport.postJson.mock.calls[0]?.[1].operationId);
    expect(transport.postJson.mock.calls[1]?.[1].items).toEqual([{ pid: 1001, body: { expr: 'good' }, baseVersion: 0 }]);
  });

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    transport.getJson.mockReset();
    transport.postForm.mockReset();
    transport.postJson.mockReset();
    transport.getJson.mockImplementation((path: string) => {
      if (/\/record\?/.test(path)) return Promise.resolve({ rdocs: [] });
      return Promise.resolve(recordBody(1, 0));
    });
    transport.postForm.mockResolvedValue({ ok: true });
    transport.postJson.mockResolvedValue({ rid: RID });
  });

  it.each([
    ['program_fill', 'browser'], ['function', 'browser'], ['program_fill', 'client'], ['function', 'client'],
    ['program_fill', 'practice'], ['function', 'practice'],
  ] as const)('connects %s workbench pretests, samples and records in %s mode', async (kind, mode) => {
      const current = item(1001, { kind });
    const practice = mode === 'practice';
    const practiceUrl = `/sets/${TID}/practice/__PID__`;
    const ws = workspace({ mode: practice ? 'browser' : mode, groups: [groupOf(kind, '代码题', [current], 5)],
      ...(practice && { practice: { paperKey: 'fixed', submitPids: [1001] }, phase: 'ended', urls: {
        pretest: `${practiceUrl}/pretest?paperKey=fixed`, submit: practiceUrl, recordDetail: '/record/__RID__',
      } }) });
    const problem = problemOf(1001, '题面', { type: kind, mode: 'compile', template: { lang: 'c', surface: [
      { type: 'code', code: 'int solve() {' }, { type: 'region', id: 'body', title: '函数体' }, { type: 'code', code: '}' },
    ] } }, { programmingStatementView: statementView({ examples: { items: [
      { input: '1', inputEmpty: false, output: '2', outputEmpty: false, note: '' },
      { input: '3', inputEmpty: false, output: '4', outputEmpty: false, note: '' },
    ] } }) });
    transport.getJson.mockImplementation((url) => Promise.resolve(url.includes('/record?')
      ? { rdocs: [{ _id: '656f10000000000000000001', pid: 1001, status: 1, lang: 'c', score: 100 }] }
      : recordBody(1, 100)));
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => new Response(JSON.stringify(
      init?.method === 'POST' ? { rid: 'selftest' } : { rdoc: { status: 1, testCases: [{ id: 1, status: 1, time: 2, memory: 128, message: '4' }] } },
    ), { headers: { 'Content-Type': 'application/json' } }));
    const view = mount(ws, current, new Map([[1001, problem]]), { c: 'C', ...BOTH_LANGS });
    if (kind === 'function') act(() => replaceEditor('return 2;'));
    else fireEvent.change(screen.getByRole('textbox', { name: '函数体' }), { target: { value: 'return 2;' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /^提交记录/ })).toHaveTextContent('1'));
    expect(screen.getByRole('link', { name: '详情' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '收起提交记录' }));
    expect(screen.queryByRole('separator', { name: '调整题面和提交记录的高度' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^提交记录/ })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: /^提交记录/ }));
    expect(screen.getByRole('separator', { name: '调整题面和提交记录的高度' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '在自测中打开' })[1]);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByLabelText('结构化代码工作台'), { key: 'F9' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 2500 });
    expect(fetchTarget(fetchMock.mock.calls[0][0])).toBe(practice ? `/sets/${TID}/practice/1001/pretest?paperKey=fixed` : `/p/1001/submit?tid=${TID}`);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ lang: 'c', code: '{"body":"return 2;"}', pretest: true, input: ['3\n'] });
    expect(fetchTarget(fetchMock.mock.calls[1][0])).toBe(practice ? '/record/selftest' : `/record/selftest?tid=${TID}`);
    expect(await screen.findByText('输出匹配')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '收起提交记录' }));
    if (practice) fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    else clickSubmit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    expect(transport.postJson.mock.calls[0][0]).toBe(practice ? `/sets/${TID}/practice/1001` : `/p/1001/submit?tid=${TID}`);
    expect(transport.postJson.mock.calls[0][1]).toEqual({ code: '{"body":"return 2;"}', lang: 'c',
      ...(practice ? { paperKey: 'fixed', operationId: expect.any(String) } : { tid: TID, examShell: mode === 'client' }) });
    expect(screen.getByRole('separator', { name: '调整题面和提交记录的高度' })).toBeInTheDocument();
    view.unmount();
  });

  it('keeps practice drafts scoped to the paper and retries the scored submission with its original operation', async () => {
      const current = item(1001);
    const ws = workspace({ phase: 'ended', practice: { paperKey: 'first', submitPids: [1001] },
      groups: [groupOf('programming', '编程题', [current], 7)], urls: { submit: '/practice/__PID__' } });
    const problems = new Map([[1001, problemOf(1001, '整数翻倍', { type: 'default', langs: ['disabled', 'cc'] })]]);
    const open = (state: SetWorkspace) => mount(state, current, problems, { cc: 'C++' });
    const first = open(ws);
    act(() => replaceEditor('int main() {}'));
    transport.postJson.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ rid: RID });
    const submit = () => fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    submit();
    await screen.findByText('连接中断');
    submit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalledTimes(2));
    const [firstCall, retry] = transport.postJson.mock.calls;
    expect(retry).toEqual(firstCall);
    expect(firstCall[1]).toEqual({ lang: 'cc', code: 'int main() {}', operationId: expect.any(String), paperKey: 'first' });
    first.unmount();
    const next = open({ ...ws, practice: { paperKey: 'second', submitPids: [1001] } });
    expect(document.querySelector('.cm-content')?.textContent).not.toContain('int main()');
    next.unmount();
    open(ws);
    expect(document.querySelector('.cm-content')?.textContent).toContain('int main()');
  });

  it('keeps record reopening available on a read-only programming workspace', async () => {
      const current = item(1001);
    const ws = workspace({ action: { canSubmit: false }, groups: [groupOf('programming', '编程题', [current], 7)] });
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    const split = screen.getByRole('separator', { name: '调整题面和编辑器的宽度' }).parentElement;
    expect(split?.firstElementChild).toHaveStyle({ width: '44%' });
    fireEvent.click(screen.getByRole('button', { name: '收起提交记录' }));
    fireEvent.click(screen.getByRole('button', { name: /^提交记录/ }));
    expect(screen.getByRole('separator', { name: '调整题面和提交记录的高度' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^提交(?:\s*F10)?$/ })).not.toBeInTheDocument();
  });

  afterEach(() => {
    delete window.__KRYPTON_BOOTSTRAP__;
    vi.useRealTimers();
  });

  it('disables previous on the first problem and next on the last problem', async () => {
      const only = item(2001, { kind: 'function', label: '6-1', title: '删除结点' });
    const first = item(1001, { label: '7-1', title: '括号匹配' });
    const last = item(1002, { label: '7-2', title: '链表反转' });
    const ws = workspace({
      groups: [
        groupOf('function', '函数题', [only], 6),
        groupOf('programming', '编程题', [first, last], 7),
      ],
    });
    const problems = new Map<number, WorkspaceProblem>([
      [2001, problemOf(2001, '函数题面')],
      [1001, problemOf(1001, HOMEWORK_STATEMENT)],
      [1002, problemOf(1002, '链表反转的题面正文')],
    ]);

    const firstView = mount(ws, first, problems);
    expect(screen.getByText(HOMEWORK_STATEMENT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一题' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '上一题' })).toHaveAttribute('data-variant', 'secondary');
    const next = screen.getByRole('link', { name: '下一题' });
    expect(next).toHaveAttribute('href', sectionHref(ws, 'problems', { q: 1002 }));
    expect(next).toHaveAttribute('data-variant', 'secondary');
    expect(next).toHaveAttribute('data-size', 'sm');
    expect(transport.getJson.mock.calls.every((call) => /\/record\?/.test(call[0]))).toBe(true);
    firstView.unmount();

    const lastView = mount(ws, last, problems);
    expect(screen.getByRole('button', { name: '下一题' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '上一题' })).toHaveAttribute('href', sectionHref(ws, 'problems', { q: 1001 }));
    lastView.unmount();

    mount(ws, only, problems);
    expect(screen.getByRole('button', { name: '上一题' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一题' })).toBeDisabled();
  });

  it('renders a client contest statement from the problem map and submits with examShell', async () => {
      const current = item(1001, { label: 'A', title: '最短路计数', score: 100 });
    const ws = workspace({
      kind: 'contest',
      flavor: 'acm',
      codePolicy: 'acm',
      mode: 'client',
      numbering: 'letter',
      groups: [groupOf('programming', '题目', [current], null)],
      urls: {
        back: null,
        overview: `/exam-mode/${TID}`,
        problem: null,
        submit: `/p/__PID__/submit?tid=${TID}`,
        records: `/exam-mode/${TID}/record`,
        recordDetail: `/exam-mode/${TID}/record/__RID__`,
      },
    });
    seedCode(ws, 1001);

    transport.getJson.mockImplementation((path: string) => {
      if (path.includes(`/exam-mode/${TID}/record`)) {
        return Promise.resolve({
          rdocs: [{ _id: '656f10000000000000000001', pid: 1001, status: 1, lang: 'c', score: 100 }],
        });
      }
      if (/\/record\?/.test(path)) return Promise.resolve({ rdocs: [] });
      return Promise.resolve(recordBody(1, 0));
    });
    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    expect(screen.getByText(STATEMENT)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('link', { name: '详情' })).toHaveAttribute('href', `/exam-mode/${TID}/record/656f10000000000000000001`));
    expect(transport.getJson.mock.calls.some((call) => call[0].includes(`/exam-mode/${TID}/record`))).toBe(true);
    expect(transport.postJson).not.toHaveBeenCalled();

    clickSubmit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    const posted = jsonCalls()[0];
    if (!posted) throw new TypeError('missing submit');
    expect(posted.path).toBe(`/p/1001/submit?tid=${TID}`);
    expect(posted.path).not.toContain('__PID__');
    expect(posted.body.examShell).toBe(true);
    expect(posted.body.tid).toBe(TID);
    expect(posted.body.code).toBe(CODE);
    const problemReads = transport.getJson.mock.calls.filter((call) => !call[0].includes('/record'));
    expect(problemReads).toEqual([]);
  });

  it('stops a legacy submit on draft failure and retries once without replacing fetch', async () => {
      const current = item(1001);
    const ws = paperProgram(current);
    ws.urls.submitCode = `/paper/${TID}/submit-code/__PID__`;
    const fetchBefore = window.fetch;
    const saved = Promise.withResolvers<Record<string, unknown>>();
    transport.postForm.mockRejectedValueOnce(new Error('保存草稿失败。')).mockReturnValueOnce(saved.promise).mockResolvedValueOnce({ rid: RID });
    mount(ws, current, new Map([[current.pid, problemOf(current.pid, STATEMENT)]]));
    act(() => replaceEditor(CODE));
    clickSubmit();
    expect(await screen.findByRole('alert')).toHaveTextContent('保存草稿失败。');
    const draft = `/paper/${TID}/draft/1001`;
    expect(formCalls().map((call) => call.path)).toEqual([draft]);
    expect(window.fetch).toBe(fetchBefore);
    clickSubmit();
    clickSubmit();
    expect(formCalls().map((call) => call.path)).toEqual([draft, draft]);
    expect(formCalls()[1]?.body.get('code')).toBe(CODE);
    await act(async () => saved.resolve({ ok: true }));
    expect(formCalls().map((call) => call.path)).toEqual([draft, draft, `/paper/${TID}/submit-code/1001`]);
    expect(window.fetch).toBe(fetchBefore);
  });

  it('saves the paper draft before submit-code', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配', state: 'draft' });
    const ws = workspace({
      kind: 'paper',
      flavor: 'paper',
      verdictVisible: false,
      groups: [groupOf('programming', '编程题', [current], 7)],
      paper: paperFacts(),
      urls: {
        overview: `/paper/${TID}`,
        submit: null,
        submitCode: `/paper/${TID}/submit-code/__PID__`,
        draftList: `/paper/${TID}/draft`,
        draftUpsert: `/paper/${TID}/draft/__PID__`,
        finalize: `/paper/${TID}/finalize`,
      },
    });
    seedCode(ws, 1001);
    transport.postForm.mockImplementation(async (path) => {
      if (path.includes('/submit-code/')) return { rid: RID };
      return { ok: true, updatedAt: '2026-10-18T06:00:00.000Z' };
    });
    transport.getJson.mockImplementation((path: string) => {
      if (/\/record\?/.test(path)) {
        return Promise.resolve({
          rdocs: [{ _id: '656f00000000000000000001', pid: 1001, status: 1, score: 100 }],
        });
      }
      return Promise.resolve(recordBody(1, 0));
    });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    expect(screen.getByText(HOMEWORK_STATEMENT)).toBeInTheDocument();
    const before = transport.postForm.mock.calls.length;
    clickSubmit();
    await waitFor(() => {
      const posted = formCalls().slice(before);
      expect(posted.some((call) => call.path === `/paper/${TID}/submit-code/1001`)).toBe(true);
    });
    const posted = formCalls().slice(before);
    const codeAt = posted.findIndex((call) => call.path === `/paper/${TID}/submit-code/1001`);
    expect(codeAt).toBeGreaterThan(0);
    const draft = posted[codeAt - 1];
    if (!draft) throw new TypeError('missing draft upsert');
    expect(draft.path).toBe(`/paper/${TID}/draft/1001`);
    expect(draft.path).not.toContain('__PID__');
    expect(draft.body.get('code')).toBe(CODE);
    expect(typeof draft.body.get('lang')).toBe('string');
    expect(draft.body.get('lang')?.length).toBeGreaterThan(0);
    expect(transport.postJson).not.toHaveBeenCalled();
    expect(await screen.findByText('Accepted')).toBeInTheDocument();
    expect(screen.queryByText(DEFERRED)).not.toBeInTheDocument();
    expect(screen.queryByText('还没提交')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^提交记录/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '详情' })).toHaveAttribute('href', `/record/656f00000000000000000001?tid=${TID}`);
    expect(document.body.textContent ?? '').not.toContain('提交后马上评测');
    expect(screen.getByRole('button', { name: '自测' })).toBeInTheDocument();
  });

  it('polls the record and shows the verdict', async () => {
      vi.useFakeTimers();
    const current = item(1001, { label: '7-1', title: '括号匹配', score: 100 });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    seedCode(ws, 1001);
    let polls = 0;
    transport.postJson.mockResolvedValue({ rid: RID });
    transport.getJson.mockImplementation(() => {
      polls += 1;
      if (polls === 1) return Promise.resolve(recordBody(20, 0));
      return Promise.resolve(recordBody(1, 100));
    });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    await settle(() => shows('Accepted'));

    expect(screen.getByText('Accepted')).toBeInTheDocument();
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(transport.getJson.mock.calls.some((call) => call[0] === `/record/${RID}?tid=${TID}`)).toBe(true);
    expect(transport.getJson.mock.calls.every((call) => !call[0].includes('__RID__'))).toBe(true);
    const fallback = transport.getJson.mock.calls[0]?.[1];
    expect(typeof fallback).toBe('string');
    expect(fallback?.length).toBeGreaterThan(0);
  });

  it('hides the submit button in preview when verify submit is empty', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    for (const verifySubmit of [null, ''] as const) {
      const ws = workspace({
        mode: 'preview',
        action: { canSubmit: false },
        groups: [groupOf('programming', '编程题', [current], 7)],
        urls: { verifySubmit },
      });
      const view = mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
      expect(screen.getByText(HOMEWORK_STATEMENT)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^提交验题/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '提交' })).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: '提交' })).not.toBeInTheDocument();
      expect(document.querySelector('.cm-content')).toHaveAttribute('contenteditable', 'false');
      expect(transport.postJson).not.toHaveBeenCalled();
      expect(transport.postForm).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('shows the verify submit button in preview when verify submit is set', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({
      mode: 'preview',
      action: { canSubmit: false },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { verifySubmit: `/teach/homework/${TID}/verify/submit` },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    expect(screen.getByText(HOMEWORK_STATEMENT)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^提交验题/ })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^提交(?:\s*F10)?$/ })).not.toBeInTheDocument();
    expect(document.querySelector('.cm-content')).toHaveAttribute('contenteditable', 'true');
  });

  it('renders a statement background that has no state', async () => {
      const current = item(1001, { label: '7-1', title: '删除链表结点' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const view = statementView({
      background: { content: '背景' },
      hints: { content: '这是提示' },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, '普通 markdown 题面', { type: 'programming' }, { programmingStatementView: view })]]));
    expect(screen.getByRole('heading', { name: '题目背景' })).toBeInTheDocument();
    expect(screen.getByText('背景', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('这是提示')).toBeInTheDocument();
    expect(screen.getByText('删除链表的描述')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/invalid/i);
  });

  it('drags the statement width and the submission history height', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    const widthHandle = screen.getByRole('separator', { name: '调整题面和编辑器的宽度' });
    const heightHandle = screen.getByRole('separator', { name: '调整题面和提交记录的高度' });
    const split = widthHandle.parentElement;
    const column = heightHandle.parentElement;
    if (!split || !column) throw new TypeError('split handle is missing its pane');
    const box = (width: number, height: number): DOMRect => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width,
      height,
      right: width,
      bottom: height,
      toJSON: () => ({}),
    });
    vi.spyOn(split, 'getBoundingClientRect').mockReturnValue(box(1000, 800));
    fireEvent.mouseDown(widthHandle);
    fireEvent.mouseMove(document, { clientX: 300, clientY: 10 });
    fireEvent.mouseMove(document, { clientX: 350, clientY: 10 });
    fireEvent.mouseUp(document);
    expect(split.querySelector('.krypton-split-pane')).toHaveStyle({ width: '35%' });

    vi.spyOn(column, 'getBoundingClientRect').mockReturnValue(box(300, 800));
    fireEvent.mouseDown(heightHandle);
    fireEvent.mouseMove(document, { clientX: 10, clientY: 200 });
    fireEvent.mouseUp(document);
    expect(column.firstElementChild).toHaveStyle({ height: '25%' });
  });

  it('offers only config.langs and submits that language', async () => {
      const user = userEvent.setup();
    const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    seedCode(ws, 1001);

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming', langs: ['py.py3'] })]]));
    expect(languageTrigger()).toHaveTextContent('Python (py3)');
    expect(languageTrigger()).not.toHaveTextContent('C++17');
    await openLanguages(user);
    expect(optionNames()).toEqual(['Python (py3)']);
    await user.keyboard('{Escape}');
    clickSubmit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    const posted = jsonCalls()[0];
    if (!posted) throw new TypeError('missing submit');
    expect(posted.body.lang).toBe('py.py3');
    expect(posted.body.code).toBe(CODE);
  });

  it('offers every langRange language when config.langs is absent', async () => {
      const user = userEvent.setup();
    const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming' })]]));
    await openLanguages(user);
    expect(optionNames()).toEqual(['C++17', 'Python (py3)']);
  });

  it('restores a saved language and ignores a language outside the options', async () => {
      const user = userEvent.setup();
    const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const problems = new Map<number, WorkspaceProblem>([[1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming' })]]);

    const first = mount(ws, current, problems);
    expect(languageTrigger()).toHaveTextContent('C++17');
    await openLanguages(user);
    await user.click(screen.getByRole('button', { name: /Python \(py3\)/ }));
    expect(localStorage.getItem(langKey(1001))).toBe('py.py3');
    expect(languageTrigger()).toHaveTextContent('Python (py3)');
    first.unmount();

    const restored = mount(ws, current, problems);
    expect(languageTrigger()).toHaveTextContent('Python (py3)');
    expect(languageTrigger()).not.toHaveTextContent('C++17');
    restored.unmount();

    localStorage.setItem(langKey(1001), 'cc.cc17');
    const restricted = new Map<number, WorkspaceProblem>([
      [1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming', langs: ['py.py3'] })],
    ]);
    mount(ws, current, restricted);
    expect(languageTrigger()).toHaveTextContent('Python (py3)');
    expect(languageTrigger()).not.toHaveTextContent('C++17');
  });

  it('shows the deferred result when the submit response has no rid', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配', score: 100 });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    seedCode(ws, 1001);
    transport.postJson.mockResolvedValue({ tid: TID, url: `/homework/${TID}` });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    expect(document.body).toHaveTextContent(DEFERRED);
    expect(transport.getJson.mock.calls.every((call) => /\/record\?/.test(call[0]))).toBe(true);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows statement time and memory in the header when config has neither', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const view = statementView({
      description: { state: 'present', content: '有时空限制的题面' },
      limits: { complete: true, time: '1s', memory: '256m' },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, '题面正文', { type: 'programming' }, { programmingStatementView: view })]]));
    const head = problemHead();
    expect(head.textContent).toContain('1s');
    expect(head.textContent).toContain('256m');
    const limitsHeading = screen.getByRole('heading', { name: '时空限制' });
    const limitsSection = limitsHeading.closest('section');
    expect(limitsSection).not.toBeNull();
    expect(limitsSection?.textContent).toContain('1s');
    expect(limitsSection?.textContent).toContain('256m');
    expect(limitsSection?.textContent ?? '').not.toContain(EMPTY_MARK);
  });

  it('omits the empty-limit dash when neither source has limits', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const view = statementView({
      description: { state: 'present', content: '没有时空限制的题面' },
      limits: { complete: true },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, '没有限制的题面', { type: 'programming' }, { programmingStatementView: view })]]));
    expect(screen.getByText('没有时空限制的题面')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toContain(EMPTY_MARK);
  });

  it('scales a perfect record onto a 25-point problem', async () => {
      vi.useFakeTimers();
    const current = item(1001, { label: '7-1', title: '括号匹配', score: 25, rawMax: 100 });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    seedCode(ws, 1001);
    transport.getJson.mockResolvedValue(recordBody(1, 100));

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    await settle(() => shows('得分 25 / 25'));
    expect(document.body).toHaveTextContent('得分 25 / 25');
    expect(document.body).not.toHaveTextContent('得分 100 / 25');
  });

  it('scales an 80-point record onto a 100-point problem', async () => {
      vi.useFakeTimers();
    const current = item(1001, { label: '7-1', title: '括号匹配', score: 100, rawMax: 100 });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    seedCode(ws, 1001);
    transport.getJson.mockResolvedValue(recordBody(1, 80));

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    await settle(() => shows('得分 80 / 100'));
    expect(document.body).toHaveTextContent('得分 80 / 100');
  });

  it('dispatches ws-storage when the overview column toggles', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });
    const details: unknown[] = [];
    const onStorage: EventListener = (event) => {
      if (!(event instanceof CustomEvent)) {
        details.push(event.type);
        return;
      }
      details.push(Reflect.get(event, 'detail') as unknown);
    };
    window.addEventListener('ws-storage', onStorage);

    try {
      mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
      const toggle = screen.getByRole('button', { name: COLUMN_LABEL });
      fireEvent.click(toggle);
      expect(details).toEqual([{ key: `ws-col:${TID}`, value: '1' }]);
      expect(localStorage.getItem(`ws-col:${TID}`)).toBe('1');
      fireEvent.click(toggle);
      expect(details).toEqual([
        { key: `ws-col:${TID}`, value: '1' },
        { key: `ws-col:${TID}`, value: null },
      ]);
      expect(localStorage.getItem(`ws-col:${TID}`)).toBeNull();
    } finally {
      window.removeEventListener('ws-storage', onStorage);
    }
  });

  it('counts consecutive wrong answers from zero on this page', async () => {
      vi.useFakeTimers();
    const current = item(1001, { label: 'A', title: '最短路计数', score: 0, submits: 0 });
    const ws = workspace({
      kind: 'contest',
      flavor: 'acm',
      codePolicy: 'acm',
      mode: 'browser',
      numbering: 'letter',
      groups: [groupOf('programming', '题目', [current], null)],
      urls: { overview: `/contest/${TID}`, problem: null },
    });
    seedCode(ws, 1001);
    let submits = 0;
    transport.postJson.mockImplementation(async () => {
      submits += 1;
      return { rid: `r-wa-${submits}` };
    });
    transport.getJson.mockResolvedValue(recordBody(2, 0));

    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    expect(screen.getByText(STATEMENT)).toBeInTheDocument();
    clickSubmit();
    await settle(() => shows('错误 1 次'));
    expect(document.body).toHaveTextContent('错误 1 次');
    expect(document.body).not.toHaveTextContent('错误 2 次');

    clickSubmit();
    await settle(() => shows('错误 2 次'));
    expect(document.body).toHaveTextContent('错误 2 次');
    expect(submits).toBe(2);
  });

  it('shows the failure alert when the problem is missing', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({ groups: [groupOf('programming', '编程题', [current], 7)] });

    mount(ws, current, new Map());
    expect(screen.getByRole('alert')).toHaveTextContent('题面加载失败，请刷新页面。');
    expect(transport.getJson).not.toHaveBeenCalled();
  });

  it.each(['paper', 'homework'] as const)('keeps %s edits local while idle and on unmount', async (kind) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const current = item(1001);
    const ws = kind === 'paper' ? paperProgram(current) : workspace({
      kind,
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { draftUpsert: `/homework/${TID}/draft/__PID__` },
    });
    const view = mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    act(() => replaceEditor('int answer = 1;'));
    await advance(800);
    view.unmount();
    await advance(800);
    expect(transport.postForm).not.toHaveBeenCalled();
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('does not continue a legacy submit after leaving during the draft save', async () => {
      const current = item(1001);
    const ws = paperProgram(current);
    ws.urls.submitCode = `/paper/${TID}/submit-code/__PID__`;
    const saved = Promise.withResolvers<Record<string, unknown>>();
    transport.postForm.mockReturnValueOnce(saved.promise);
    const view = mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    act(() => replaceEditor(CODE));
    clickSubmit();
    view.unmount();
    await act(async () => saved.resolve({ ok: true }));
    expect(formCalls().map((call) => call.path)).toEqual([`/paper/${TID}/draft/1001`]);
    expect(transport.postJson).not.toHaveBeenCalled();
  });

  it('does not post a paper code draft on pagehide or unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    try {
          const current = item(1001, { label: '7-1', title: '括号匹配' });
      const view = mount(
        paperProgram(current),
        current,
        new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]),
      );
      replaceEditor('int answer = 5;');
      expect(localStorage.getItem(`ws-code:${codeDraftScope(paperProgram(current), bootstrap())}:1001`)).toBe('int answer = 5;');

      await act(async () => {
        window.dispatchEvent(new Event('pagehide'));
        await Promise.resolve();
      });
      const draftFetches = () => fetchSpy.mock.calls
        .map((call) => fetchTarget(call[0]))
        .filter((url) => url.includes('/draft'));
      expect(transport.postForm).not.toHaveBeenCalled();
      expect(transport.postJson).not.toHaveBeenCalled();
      expect(draftFetches()).toEqual([]);

      view.unmount();
      await act(async () => {
        await Promise.resolve();
      });
      expect(transport.postForm).not.toHaveBeenCalled();
      expect(transport.postJson).not.toHaveBeenCalled();
      expect(draftFetches()).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('allows paste when rules.prohibitCodePaste is set under practice mode', async () => {
      const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      rules: { showDifficulty: false, discussion: true, prohibitCodePaste: true, autoSaveBeforeEnd: false },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submit: `/sets/${TID}/practice/__PID__` },
    });

    const formalView = mount(
      workspace({
        phase: 'answering',
        rules: { showDifficulty: false, discussion: true, prohibitCodePaste: true, autoSaveBeforeEnd: false },
        groups: [groupOf('programming', '编程题', [current], 7)],
      }),
      current,
      new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]),
    );
    const blockedEditor = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('.cm-content');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    const blockedPaste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(blockedPaste, 'clipboardData', {
      value: { types: ['text/plain'], getData: (mime: string) => (mime === 'text/plain' ? 'int blocked = 1;' : '') },
    });
    act(() => {
      blockedEditor.dispatchEvent(blockedPaste);
    });
    expect(blockedEditor.textContent).not.toContain('int blocked = 1;');
    formalView.unmount();

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    const editor = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('.cm-content');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { types: ['text/plain'], getData: (mime: string) => (mime === 'text/plain' ? 'int x = 1;' : '') },
    });
    act(() => {
      editor.dispatchEvent(paste);
    });
    expect(editor.textContent).toContain('int x = 1;');
    expect(screen.queryByText(/禁止粘贴|已拦截/)).toBeNull();
  });

  it('ignores stored formal language picks in practice mode', async () => {
      localStorage.setItem(langKey(1001), 'py.py3');
    const current = item(1001, { label: '7-1', title: '括号匹配' });
    const ws = workspace({
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submit: `/sets/${TID}/practice/__PID__` },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming' })]]));
    expect(languageTrigger()).toHaveTextContent('C++17');
    expect(languageTrigger()).not.toHaveTextContent('Python (py3)');
  });

  it('renders inline per-blank verdicts and text-match history labels for text program_fill in practice mode', async () => {
      const current = item(1001, { kind: 'program_fill', label: '5-1', title: '字符串填空', score: 20 });
    const ws = workspace({
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      groups: [groupOf('program_fill', '程序填空题', [current], 5)],
      urls: {
        submit: `/sets/${TID}/practice/__PID__`,
        records: `/sets/${TID}/practice/records?paperKey=fixed`,
      },
    });
    const problem = problemOf(1001, '补全程序', {
      type: 'program_fill',
      mode: 'text',
      template: {
        surface: [
          { type: 'region', id: 'b1', title: '第一空' },
          { type: 'region', id: 'b2', title: '第二空' },
        ],
      },
    });

    transport.getJson.mockResolvedValue({
      rdocs: [{
        _id: '507f1f77bcf86cd799439011',
        pid: 1001,
        status: 1,
        score: 50,
        lang: '_',
        time: 12,
        memory: 2048,
      }],
    });
    transport.postJson.mockResolvedValue({
      rid: '507f1f77bcf86cd799439011',
      result: {
        done: true,
        status: 2,
        score: 50,
        cases: [
          { id: 1, subtaskId: 1, status: 1, score: 50 },
          { id: 2, subtaskId: 2, status: 2, score: 0 },
        ],
      },
    });

    mount(ws, current, new Map([[1001, problem]]));
    fireEvent.change(screen.getByRole('textbox', { name: '第一空' }), { target: { value: 'ans1' } });
    fireEvent.change(screen.getByRole('textbox', { name: '第二空' }), { target: { value: 'ans2' } });
    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));

    const heading = await screen.findByText('逐空对错');
    const feedback = heading.parentElement;
    if (!feedback) throw new TypeError('missing inline fill feedback container');
    expect(feedback).toHaveTextContent('第 1 空');
    expect(feedback).toHaveTextContent('第 2 空');
    const historyCell = await screen.findByText('12 ms');
    const historyRow = historyCell.closest('tr');
    expect(historyRow).not.toBeNull();
    expect(historyRow).toHaveTextContent('文本比对');
    expect(historyRow).toHaveTextContent('2 MB');
  });

  it('suppresses ACM header and attempt formatting when codePolicy is acm in practice mode', async () => {
      vi.useFakeTimers();
    const current = item(1001, { label: 'A', title: '最短路计数', score: 100, rawMax: 100, submits: 2 });
    const ws = workspace({
      kind: 'contest',
      flavor: 'acm',
      codePolicy: 'acm',
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      numbering: 'letter',
      groups: [groupOf('programming', '题目', [current], null)],
      urls: { overview: `/contest/${TID}?practice=1`, problem: null, submit: `/sets/${TID}/practice/__PID__` },
    });
    transport.getJson.mockResolvedValue(recordBody(2, 0));

    mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]));
    act(() => replaceEditor(CODE));
    expect(screen.getByText('分数 100')).toBeInTheDocument();
    expect(screen.queryByText(/我的结果/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    await settle(() => shows('补题得分 0 / 100'));
    expect(document.body).not.toHaveTextContent('错误 1 次');
  });

  it('disables practice submission when config.langs is empty instead of falling back to langRange', async () => {
      const current = item(1001, { label: '7-1', title: '语言交集为空' });
    const ws = workspace({
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: { submit: `/sets/${TID}/practice/__PID__` },
    });

    mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming', langs: [] })]]), BOTH_LANGS);
    expect(screen.getByText('本题没有可用的评测语言。')).toBeInTheDocument();
    expect(screen.getByText('只读')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /提交补题/ })).toBeNull();
  });

  it('isolates sibling langRange entries and allows compiled structured problems with problem-explicit hidden langs', async () => {
      const user = userEvent.setup();
    const p1 = item(1001, { label: '7-1', title: '普通编程' });
    const p2 = item(1002, { kind: 'function', label: '6-1', title: '隐藏语言函数题' });
    const p3 = item(1003, { kind: 'function', label: '6-2', title: '无可用语言函数题' });
    const ws = workspace({
      phase: 'ended',
      practice: { paperKey: 'fixed', submitPids: [1001, 1002, 1003] },
      groups: [
        groupOf('programming', '编程题', [p1], 7),
        groupOf('function', '函数题', [p2, p3], 6),
      ],
      urls: { submit: `/sets/${TID}/practice/__PID__` },
    });
    const combinedLangs = { ...BOTH_LANGS, vj: 'VJ', secret: 'Secret' };
    const problems = new Map<number, WorkspaceProblem>([
      [1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming', langs: ['cc.cc17', 'py.py3'] })],
      [1002, problemOf(1002, '补全函数', {
        type: 'function',
        langs: ['secret'],
        template: { lang: 'secret', surface: [{ type: 'region', id: 'f1', title: '函数实现' }] },
      })],
      [1003, problemOf(1003, '受限函数', {
        type: 'function',
        langs: [],
        template: { lang: 'secret', surface: [{ type: 'region', id: 'f2', title: '函数实现' }] },
      })],
    ]);

    const first = mount(ws, p1, problems, combinedLangs);
    await openLanguages(user);
    expect(optionNames()).toEqual(['C++17', 'Python (py3)']);
    expect(optionNames()).not.toContain('VJ');
    expect(optionNames()).not.toContain('Secret');
    first.unmount();

    transport.postJson.mockResolvedValue({ rid: '507f1f77bcf86cd799439012' });
    const second = mount(ws, p2, problems, combinedLangs);
    expect(screen.queryByText('本题没有可用的评测语言。')).toBeNull();
    act(() => replaceEditor('int f(){return 1;}'));
    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    await waitFor(() => expect(transport.postJson).toHaveBeenCalled());
    expect(jsonCalls()[0]?.body.lang).toBe('secret');
    second.unmount();

    mount(ws, p3, problems, combinedLangs);
    expect(screen.getByText('本题没有可用的评测语言。')).toBeInTheDocument();
    expect(screen.getByText('只读')).toBeInTheDocument();
  });

  it('shows a read-only practice notice with a direct problem link on ended coding views', async () => {
      const prog = item(1001, { label: '7-1', title: '二维数组' });
    const fn = item(1002, { kind: 'function', label: '6-1', title: '矩阵求和' });
    const excluded = item(1003, { label: '7-2', title: '已剔除题', excluded: true });
    const problems = new Map<number, WorkspaceProblem>([
      [1001, problemOf(1001, HOMEWORK_STATEMENT, { type: 'programming', langs: ['cc.cc17'] })],
      [1002, problemOf(1002, '补全函数', {
        type: 'function',
        langs: ['cc.cc17'],
        template: { lang: 'cc.cc17', surface: [{ type: 'region', id: 'f1', title: '函数实现' }] },
      })],
      [1003, problemOf(1003, HOMEWORK_STATEMENT, { type: 'programming', langs: ['cc.cc17'] })],
    ]);
    const base = {
      kind: 'homework' as const,
      phase: 'ended' as const,
      action: { canSubmit: false },
      groups: [
        groupOf('programming', '编程题', [prog, excluded], 7),
        groupOf('function', '函数题', [fn], 6),
      ],
      urls: { practice: `/sets/${TID}/practice` },
    };

    const progView = mount(workspace(base), prog, problems);
    expect(screen.getByText('当前为正式答卷只读视图，本题集已开放自由补题（不计入正式成绩）。')).toBeInTheDocument();
    const progLink = screen.getByRole('link', { name: '去补题' });
    expect(progLink).toHaveAttribute('href', `/sets/${TID}/practice?section=problems&q=1001`);
    expect(progLink).toHaveAttribute('data-variant', 'primary');
    progView.unmount();

    const fnView = mount(workspace(base), fn, problems);
    expect(screen.getByText('当前为正式答卷只读视图，本题集已开放自由补题（不计入正式成绩）。')).toBeInTheDocument();
    const fnLink = screen.getByRole('link', { name: '去补题' });
    expect(fnLink).toHaveAttribute('href', `/sets/${TID}/practice?section=problems&q=1002`);
    expect(fnLink).toHaveAttribute('data-variant', 'primary');
    fnView.unmount();

    const excludedView = mount(workspace(base), excluded, problems);
    expect(screen.queryByRole('link', { name: '去补题' })).toBeNull();
    excludedView.unmount();

    const closedView = mount(workspace({ ...base, urls: { practice: null } }), prog, problems);
    expect(screen.queryByRole('link', { name: '去补题' })).toBeNull();
    closedView.unmount();

    const contestView = mount(workspace({ ...base, kind: 'contest', flavor: 'acm' }), prog, problems);
    expect(screen.queryByRole('link', { name: '去补题' })).toBeNull();
    expect(screen.getByText('比赛已结束：这里是赛后补题，提交不计入比赛成绩。')).toBeInTheDocument();
    contestView.unmount();

    const inPracticeView = mount(workspace({
      ...base,
      practice: { paperKey: 'fixed', submitPids: [1001] },
      action: { canSubmit: true },
      urls: { submit: `/sets/${TID}/practice/__PID__`, practice: `/sets/${TID}/practice` },
    }), prog, problems);
    expect(screen.queryByText('当前为正式答卷只读视图，本题集已开放自由补题（不计入正式成绩）。')).toBeNull();
    expect(screen.queryByRole('link', { name: '去补题' })).toBeNull();
    inPracticeView.unmount();
  });

  it('submits configured ended contest practice via problem_submit and uses practice=1 for records and pretest', async () => {
      const current = item(1001, { label: '7-1', title: '画地为牢', score: 20, rawMax: 100 });
    const ws = workspace({
      kind: 'contest',
      flavor: 'oi',
      phase: 'ended',
      numbering: 'pta',
      officialRound: { id: 'round-1', roundNo: 1, startedAt: '2026-10-18T08:00:00+08:00', closedAt: '2026-10-18T11:00:00+08:00' },
      action: { canSubmit: true },
      rules: { showDifficulty: false, discussion: true, prohibitCodePaste: true, autoSaveBeforeEnd: false },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: {
        practice: `/contest/${TID}?section=problems`,
        submit: `/p/__PID__/submit?tid=${TID}`,
        submitCode: `/paper/${TID}/submit-code/__PID__`,
        pretest: `/p/__PID__/submit?tid=${TID}`,
        recordDetail: `/record/__RID__?tid=${TID}`,
        records: `/record?tid=${TID}&uidOrName=7`,
      },
    });
    seedCode(ws, 1001);
    transport.postJson.mockResolvedValue({ rid: RID });
    transport.getJson.mockImplementation((url) => Promise.resolve(
      url.includes('/record?')
        ? { rdocs: [{ _id: '656f10000000000000000099', pid: 1001, status: 1, lang: 'cc.cc17', score: 100 }] }
        : recordBody(1, 100),
    ));

    const view = mount(ws, current, new Map([[1001, problemOf(1001, STATEMENT)]]), BOTH_LANGS);
    expect(screen.getByText('比赛已结束：这里是赛后补题，提交不计入比赛成绩。')).toBeInTheDocument();

    // History queries use practice=1 so hidden contest problems stay accessible.
    await waitFor(() => expect(transport.getJson.mock.calls.some(([url]) =>
      url.startsWith('/record?') && url.includes(`tid=${TID}`) && url.includes('practice=1') && url.includes('pid=1001'),
    )).toBe(true));
    const detailLink = await screen.findByRole('link', { name: '详情' });
    expect(detailLink).toHaveAttribute('href', `/record/656f10000000000000000099?tid=${TID}&practice=1`);

    // Paste is allowed during post-contest practice even when prohibitCodePaste was enabled for the live contest.
    const editor = await waitFor(() => {
      const node = document.querySelector<HTMLElement>('.cm-content');
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    const paste = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: { types: ['text/plain'], getData: (mime: string) => (mime === 'text/plain' ? '/* ok */' : '') },
    });
    act(() => {
      editor.dispatchEvent(paste);
    });
    expect(editor.textContent).toContain('/* ok */');

    // Submit routes through /p/:pid/submit?tid=... (never /paper/:tid/submit-code/:pid) and polls with practice=1.
    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    await waitFor(() => expect(transport.postJson).toHaveBeenCalledTimes(1));
    expect(jsonCalls()[0]?.path).toBe(`/p/1001/submit?tid=${TID}`);
    expect(jsonCalls()[0]?.body).toEqual({
      code: expect.stringContaining(CODE),
      lang: 'cc.cc17',
      tid: TID,
      examShell: false,
    });
    await waitFor(() => expect(transport.getJson.mock.calls.some(([url]) =>
      url === `/record/${RID}?tid=${TID}&practice=1`,
    )).toBe(true));
    expect(await screen.findByText('补题得分 20 / 20')).toBeInTheDocument();
    view.unmount();
  });

  it('uses record.judgeMaxScore to prevent double scaling, falls back to item.rawMax for legacy records, and aligns mixed-denominator history', async () => {
    const current = item(1001, { label: '7-1', title: '括号匹配', score: 20, rawMax: 100 });
    const ws = workspace({
      groups: [groupOf('programming', '编程题', [current], 7)],
      codePolicy: 'highest',
    });
    const newRid = '656f100000000000000000a1';
    const oldRid = '656f100000000000000000a0';
    const mixedHistory = [
      { _id: newRid, contest: TID, pid: 1001, status: 1, lang: 'cc.cc17', score: 20, judgeMaxScore: 20, time: 10, memory: 1024 },
      { _id: oldRid, contest: TID, pid: 1001, status: 2, lang: 'cc.cc17', score: 80, time: 12, memory: 1024 },
    ];
    seedCode(ws, 1001);
    transport.postJson.mockResolvedValue({ rid: newRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) return { rdocs: mixedHistory };
      return { rdoc: { status: 1, score: 20, judgeMaxScore: 20, time: 10 } };
    });

    const view = mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    // New submission with judgeMaxScore: 20 must show 20 / 20 (never double-scaled 4 / 20)
    expect(await screen.findByText('得分 20 / 20')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('得分 4 / 20');

    // Mixed-denominator history shows scaled paper scores (20 / 20 and 16 / 20) with raw tooltips
    const historyLinks = await screen.findAllByRole('link', { name: '详情' });
    const rows = historyLinks[0]?.closest('tbody')?.querySelectorAll('tr');
    const newRow = rows?.[0];
    const oldRow = rows?.[1];
    expect(newRow).toHaveTextContent('20 / 20');
    expect(newRow?.querySelector('[title="评测原始分 20/20"]')).toBeInTheDocument();
    expect(oldRow).toHaveTextContent('16 / 20');
    expect(oldRow?.querySelector('[title="评测原始分 80/100"]')).toBeInTheDocument();
    view.unmount();

    // Legacy record without judgeMaxScore falls back to item.rawMax = 100 -> 50/100 * 20 = 10 / 20
    const legacyRid = '656f100000000000000000a2';
    transport.postJson.mockResolvedValue({ rid: legacyRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) return { rdocs: [] };
      return { rdoc: { status: 1, score: 50, time: 15 } };
    });
    const legacyView = mount(ws, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 10 / 20')).toBeInTheDocument();
    legacyView.unmount();

    // Set-practice mode (/sets/:tid/practice): history endpoint returns pre-scaled paper scores without judgeMaxScore
    // and must NOT double-scale 20 -> 4 or attach a misleading raw-score tooltip.
    const practiceRid = '656f100000000000000000a3';
    const practiceWs = workspace({
      phase: 'ended',
      codePolicy: 'highest',
      practice: { paperKey: 'fixed', submitPids: [1001] },
      groups: [groupOf('programming', '编程题', [current], 7)],
      urls: {
        submit: `/sets/${TID}/practice/__PID__`,
        records: `/sets/${TID}/practice-records?paperKey=fixed`,
      },
    });
    transport.postJson.mockResolvedValue({ rid: practiceRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/practice-records')) {
        return {
          rdocs: [{ _id: practiceRid, pid: 1001, status: 1, lang: 'cc.cc17', score: 20, time: 11, memory: 1024 }],
        };
      }
      return { rdoc: { status: 1, score: 20, judgeMaxScore: 20, time: 11 } };
    });
    const practiceView = mount(practiceWs, current, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    act(() => replaceEditor(CODE));
    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    expect(await screen.findByText('补题得分 20 / 20')).toBeInTheDocument();
    const practiceLink = await screen.findByRole('link', { name: '详情' });
    const practiceRow = practiceLink.closest('tr');
    expect(practiceRow).toHaveTextContent('20 / 20');
    expect(practiceRow).not.toHaveTextContent('4 / 20');
    expect(practiceRow?.querySelector('[title^="评测原始分"]')).toBeNull();
    practiceView.unmount();
  });

  it('never forges /item.score when denominator is unknown and scales accurately with rawMax or judgeMaxScore (P1-2)', async () => {
    // Counterexample A (#870): legacy weighted problem missing both item.rawMax and record.judgeMaxScore.
    // A 20-point WA on a 25-point item must display raw "得分 20" and NEVER forge "得分 20 / 25" or divide by 100.
    const unknownDenomItem = item(1001, { label: '7-1', title: '无分母旧加权题', score: 25 });
    const unknownDenomWs = workspace({
      kind: 'homework',
      flavor: 'homework',
      groups: [groupOf('programming', '编程题', [unknownDenomItem], 7)],
    });
    const unknownRid = '656f100000000000000000b1';
    seedCode(unknownDenomWs, 1001);
    transport.postJson.mockResolvedValue({ rid: unknownRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        return {
          rdocs: [{ _id: unknownRid, contest: TID, pid: 1001, status: 2, lang: 'cc.cc17', score: 20, time: 10, memory: 1024 }],
        };
      }
      return { rdoc: { status: 2, score: 20, time: 10 } };
    });

    const unknownView = mount(unknownDenomWs, unknownDenomItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 20')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('得分 20 / 25');
    expect(document.body).not.toHaveTextContent('得分 5 / 25');
    const unknownRow = (await screen.findByRole('link', { name: '详情' })).closest('tr');
    expect(unknownRow).toHaveTextContent('20');
    expect(unknownRow).not.toHaveTextContent('20 / 25');
    expect(unknownRow).not.toHaveTextContent('5 / 25');
    expect(unknownRow?.querySelector('[title^="评测原始分"]')).toBeNull();
    unknownView.unmount();

    // Backend-provided rawMax: 20 on a 20-point legacy PAT problem renders 20 / 20 (never 4 / 20)
    const patItem = item(1001, { label: '7-1', title: '旧 PAT 编程题', score: 20, rawMax: 20 });
    const patWs = workspace({
      kind: 'homework',
      flavor: 'homework',
      groups: [groupOf('programming', '编程题', [patItem], 7)],
    });
    const patRid = '656f100000000000000000b2';
    seedCode(patWs, 1001);
    transport.postJson.mockResolvedValue({ rid: patRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        return {
          rdocs: [{ _id: patRid, contest: TID, pid: 1001, status: 1, lang: 'cc.cc17', score: 20, time: 10, memory: 1024 }],
        };
      }
      return { rdoc: { status: 1, score: 20, time: 10 } };
    });
    const patView = mount(patWs, patItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 20 / 20')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('得分 4 / 20');
    const patRow = (await screen.findByRole('link', { name: '详情' })).closest('tr');
    expect(patRow).toHaveTextContent('20 / 20');
    expect(patRow?.querySelector('[title="评测原始分 20/20"]')).toBeInTheDocument();
    patView.unmount();

    // Counterexample B (#870): backend-provided rawMax: 100 on a 25-point legacy weighted problem
    // scales both historical WA (20 -> 5 / 25) and AC (100 -> 25 / 25) accurately without judgeMaxScore
    const weightedRawItem = item(1001, { label: '7-1', title: '旧 100 分加权题', score: 25, rawMax: 100 });
    const weightedRawWs = workspace({
      kind: 'contest',
      flavor: 'ioi',
      groups: [groupOf('programming', '编程题', [weightedRawItem], 7)],
    });
    const waRid = '656f100000000000000000b3';
    const acRid = '656f100000000000000000b4';
    seedCode(weightedRawWs, 1001);
    transport.postJson.mockResolvedValue({ rid: waRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        return {
          rdocs: [
            { _id: acRid, contest: TID, pid: 1001, status: 1, lang: 'cc.cc17', score: 100, time: 10, memory: 1024 },
            { _id: waRid, contest: TID, pid: 1001, status: 2, lang: 'cc.cc17', score: 20, time: 10, memory: 1024 },
          ],
        };
      }
      return { rdoc: { status: 2, score: 20, time: 10 } };
    });
    const waView = mount(weightedRawWs, weightedRawItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 5 / 25')).toBeInTheDocument();
    const weightedLinks = await screen.findAllByRole('link', { name: '详情' });
    const acHistoryRow = weightedLinks.find((link) => link.getAttribute('href')?.includes(acRid))?.closest('tr');
    const waHistoryRow = weightedLinks.find((link) => link.getAttribute('href')?.includes(waRid))?.closest('tr');
    expect(acHistoryRow).toHaveTextContent('25 / 25');
    expect(acHistoryRow?.querySelector('[title="评测原始分 100/100"]')).toBeInTheDocument();
    expect(waHistoryRow).toHaveTextContent('5 / 25');
    expect(waHistoryRow?.querySelector('[title="评测原始分 20/100"]')).toBeInTheDocument();
    waView.unmount();

    transport.postJson.mockResolvedValue({ rid: acRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) return { rdocs: [] };
      return { rdoc: { status: 1, score: 100, time: 10 } };
    });
    const acView = mount(weightedRawWs, weightedRawItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 25 / 25')).toBeInTheDocument();
    acView.unmount();

    // Missing item.rawMax with a NEW record carrying judgeMaxScore: 100 scales properly
    const weightedJudgeItem = item(1001, { label: '7-1', title: '旧加权新提交', score: 25 });
    const weightedJudgeWs = workspace({
      kind: 'contest',
      flavor: 'ioi',
      groups: [groupOf('programming', '编程题', [weightedJudgeItem], 7)],
    });
    const newRid = '656f100000000000000000b5';
    seedCode(weightedJudgeWs, 1001);
    transport.postJson.mockResolvedValue({ rid: newRid });
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        return {
          rdocs: [{ _id: newRid, contest: TID, pid: 1001, status: 1, lang: 'cc.cc17', score: 80, judgeMaxScore: 100, time: 10, memory: 1024 }],
        };
      }
      return { rdoc: { status: 1, score: 80, judgeMaxScore: 100, time: 10 } };
    });
    const weightedJudgeView = mount(weightedJudgeWs, weightedJudgeItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    clickSubmit();
    expect(await screen.findByText('得分 20 / 25')).toBeInTheDocument();
    const weightedJudgeRow = (await screen.findByRole('link', { name: '详情' })).closest('tr');
    expect(weightedJudgeRow).toHaveTextContent('20 / 25');
    expect(weightedJudgeRow?.querySelector('[title="评测原始分 80/100"]')).toBeInTheDocument();
    weightedJudgeView.unmount();
  });

  it('omits status-bar score for excluded problems and avoids NaN crash when rawMax is 0 (P1-3)', async () => {
    const excludedItem = item(1001, {
      label: '7-1',
      title: '已剔除编程题',
      score: 0,
      rawMax: 0,
      excluded: true,
      submits: 1,
      state: 'correct',
    });
    const ws = workspace({
      codePolicy: 'highest',
      groups: [groupOf('programming', '编程题', [excludedItem], 7)],
    });
    const rid = '656f100000000000000000c1';
    transport.getJson.mockImplementation(async (url) => {
      if (url.includes('/record?')) {
        return {
          rdocs: [{ _id: rid, contest: TID, pid: 1001, status: 1, lang: 'cc.cc17', score: 100, time: 10, memory: 1024 }],
        };
      }
      return { rdoc: { status: 1, score: 100, time: 10 } };
    });

    const view = mount(ws, excludedItem, new Map([[1001, problemOf(1001, HOMEWORK_STATEMENT)]]));
    expect(screen.getByText('已剔除')).toBeInTheDocument();
    const detailLink = await screen.findByRole('link', { name: '详情' });
    expect(document.body).not.toHaveTextContent('得分 0 / 0');
    expect(detailLink.closest('tr')).toHaveTextContent('100');
    view.unmount();
  });
});
