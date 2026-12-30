import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TeachType } from '@hydrooj/common';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { PRIV } from '@/lib/perms';
import {
  OtherContestSettingsSection,
  PlannedTeamBatchSection,
  VigilEntrySection,
} from '@/pages/teach/advanced/contest-sections';
import { parseContestSnapshot } from '@/pages/teach/legacy-forms';
import type { TeachWorkbenchPayload } from '@/pages/teach/model';
import { LegacySnapshotProvider } from '@/pages/teach/settings-kit';

const SECTION_FILE = resolve(import.meta.dirname, '../../src/pages/teach/advanced/contest-sections.tsx');
const CONTEST_ID = '64b7c3a2e4b0f96d1a2c3d4e';
const BEGIN_ISO = '2026-10-16T06:30:00.000Z';
const TITLE = '机考联调';
const PIDS = '8,9';
const EDIT_PATH = `/contest/${CONTEST_ID}/edit`;
const RESYNC_PATH = `/d/system/api/admin/vigilguard/resync/${CONTEST_ID}`;
const BATCH_ID = '64b7c3a2e4b0f96d1a2c3d42';
const LIVE_LABEL = '实时屏幕直播';
const CAMERA_LABEL = '摄像头直播（防替考）';
const RESYNC_LABEL = '重新同步到 Vigil';
const READINESS_LABEL = '运行检查';
const RATING_LABEL = '计入 Rating';
const VIGIL_FIELD_NAMES = [
  'vigilEnabled',
  'entryMode',
  'approvalMode',
  'lockdownMode',
  'networkLockdownMode',
  'networkLockdownFailurePolicy',
  'networkWhitelistHosts',
  'networkWhitelistIps',
  'networkWhitelistPorts',
  'pauseOnDisconnect',
  'screenshotIntervalMs',
  'clientLoginBlockBeforeMinutes',
  'clientLoginBlockAfterMinutes',
  'liveEnabled',
  'recordEnabled',
  'cameraEnabled',
  'screenshotJitterMs',
  'vigilProcessWhitelist',
  'reviewProcessStarts',
] as const;

type ContestSection =
  | typeof VigilEntrySection
  | typeof PlannedTeamBatchSection
  | typeof OtherContestSettingsSection;

interface RecordedCall {
  method: string;
  pathname: string;
  body: string;
}

interface RoutedCall {
  method: string;
  url: URL;
  body: string;
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
  throw new TypeError('unexpected fetch input');
}

async function readRequestBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const params = new URLSearchParams();
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') params.append(key, value);
    }
    return params.toString();
  }
  if (body instanceof Blob) return body.text();
  return '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetch(snapshot: Record<string, unknown>): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = requestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = await readRequestBody(init?.body);
    const call: RoutedCall = { method, url, body };
    calls.push({ method, pathname: url.pathname, body });
    return routeFetch(snapshot, call);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function routeFetch(snapshot: Record<string, unknown>, call: RoutedCall): Response {
  if (call.method === 'GET' && call.url.pathname === EDIT_PATH) return jsonResponse(snapshot);
  if (call.method === 'POST' && new URLSearchParams(call.body).get('operation') === 'check_team_readiness') {
    return jsonResponse({
      ok: true,
      readiness: {
        result: 'pass',
        teamCount: 2,
        memberCount: 5,
        canFinalize: false,
        canStart: true,
        items: [],
      },
    });
  }
  if (call.method === 'POST' && call.url.pathname === RESYNC_PATH) return jsonResponse({ ok: true, vigilEnabled: true });
  if (call.method === 'POST' && call.url.pathname === EDIT_PATH) return jsonResponse({ tid: CONTEST_ID });
  return jsonResponse({ error: `unexpected ${call.method} ${call.url.pathname}` }, 404);
}

function pageBootstrap(priv: number): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-10-16T00:00:00.000Z',
    user: {
      id: 4,
      name: 'wang',
      mail: 'wang@example.com',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {
      home: '/',
      problems: '/p',
      contests: '/contest',
      homework: '/homework',
      training: '/training',
      ranking: '/ranking',
      discussions: '/discuss',
      domains: '/domains',
      messages: '/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/settings',
      security: '/security',
      files: '/files',
      records: '/records',
      domainDashboard: '/domain',
      domainPermission: '/domain/perm',
      manage: '/manage',
      status: '/status',
      problemDetail: '/p/:pid',
      contestDetail: '/contest/:tid',
      homeworkDetail: '/homework/:tid',
      trainingDetail: '/training/:tid',
      discussionDetail: '/discuss/:did',
      discussionNode: '/discuss/node/:node',
      userDetail: '/user/:uid',
      recordDetail: '/record/:rid',
    },
    udict: {},
    page: { templateName: 'teach_workbench.html', data: {} },
  };
}

function contestEdit(tdocPatch: Record<string, unknown>, extras: Record<string, unknown> = {}): Record<string, unknown> {
  const tdoc: Record<string, unknown> = {
    _id: CONTEST_ID,
    title: TITLE,
    content: '说明',
    rule: 'acm',
    beginAt: BEGIN_ISO,
    endAt: '2026-10-16T09:30:00.000Z',
    pids: [8, 9],
    vigilEnabled: true,
    liveEnabled: true,
    cameraEnabled: true,
    recordEnabled: false,
    participationMode: 'individual',
    ...tdocPatch,
  };
  return {
    page_name: 'contest_edit',
    inviteCode: 'abc123',
    duration: 3,
    pids: PIDS,
    beginAt: BEGIN_ISO,
    participationRevision: 1,
    teamModeClearConfirmation: '',
    scopeSchools: [],
    scopeGroups: [],
    canAutoHideProblems: true,
    activeTeamCount: 0,
    recordCount: 0,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
    ...extras,
    tdoc,
  };
}

function workbench(options: {
  type: TeachType;
  rule: string;
  team: boolean;
  systemAdmin: boolean;
  manageBatches: boolean;
}): TeachWorkbenchPayload {
  return {
    container: {
      type: options.type,
      id: CONTEST_ID,
      rule: options.rule,
      title: TITLE,
      status: 'upcoming',
      beginAt: BEGIN_ISO,
      endAt: '2026-10-16T09:30:00.000Z',
      durationMinutes: 180,
      penaltySince: null,
      lockAt: null,
      audience: {
        mode: 'all',
        groupNames: [],
        schoolNames: [],
        boundStudentCount: null,
      },
      owner: { uid: 4, name: 'wang' },
      maintainers: [],
      createdAt: '2026-10-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: options.team ? 'team' : 'individual',
      vigilEnabled: true,
      entryMode: 'open',
      links: {
        studentView: `/contest/${CONTEST_ID}`,
        scoreboard: `/contest/${CONTEST_ID}/scoreboard`,
        manage: `/contest/${CONTEST_ID}/management`,
        users: `/contest/${CONTEST_ID}/user`,
        clarification: `/contest/${CONTEST_ID}/clarification`,
        grading: null,
        teams: options.team ? `/contest/${CONTEST_ID}/team` : null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${CONTEST_ID}/management`,
        redemption: null,
      },
    },
    paper: { problems: [], stages: null, examPaperQuotas: null },
    stats: {
      participantCount: 0,
      startedCount: null,
      finalizedCount: null,
      submittedCount: 0,
      recordCount: 0,
      audienceCount: null,
      problemStats: null,
    },
    capabilities: {
      canDelete: true,
      canShare: true,
      canGrade: false,
      canManageTeamBatches: options.manageBatches,
      isSystemAdmin: options.systemAdmin,
      canPin: false,
    },
  };
}

function checkedSnapshot(raw: Record<string, unknown>): Record<string, unknown> {
  parseContestSnapshot(raw);
  return raw;
}

function renderSection(Section: ContestSection, type: TeachType, payload: TeachWorkbenchPayload, priv: number) {
  return render(
    <BootstrapProvider bootstrap={pageBootstrap(priv)}>
      <LegacySnapshotProvider type={type} id={CONTEST_ID}>
        <Section payload={payload} />
      </LegacySnapshotProvider>
    </BootstrapProvider>,
  );
}

function updateBody(calls: RecordedCall[]): URLSearchParams | null {
  const posted = calls.find((call) => {
    if (call.method !== 'POST' || call.pathname !== EDIT_PATH) return false;
    return new URLSearchParams(call.body).get('operation') === 'update';
  });
  return posted ? new URLSearchParams(posted.body) : null;
}

describe('vigil entry section', () => {
  it('keeps every active vigil field name and removes exclusive', () => {
    expect(existsSync(SECTION_FILE), SECTION_FILE).toBe(true);
    const source = readFileSync(SECTION_FILE, 'utf8');
    expect(source).toContain('function VigilEntrySection');
    for (const name of VIGIL_FIELD_NAMES) expect(source, name).toContain(name);
    expect(source).not.toContain('exclusive');
    expect(source).not.toContain('锁定当前比赛工作台');
  });

  it('hides the resync control from a teacher who is not a system admin', async () => {
    const raw = checkedSnapshot(contestEdit({}));
    installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByText('启用 Vigil 反作弊')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RESYNC_LABEL })).toBeNull();
    expect(screen.queryByRole('heading', { name: RESYNC_LABEL })).toBeNull();
  });

  it('posts the existing vigil resync route when a system admin clicks it', async () => {
    const raw = checkedSnapshot(contestEdit({}));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: true,
      manageBatches: false,
    }), PRIV.PRIV_EDIT_SYSTEM);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: RESYNC_LABEL }));
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'POST' && call.pathname === RESYNC_PATH)).toBe(true);
    });
  });

  it('turns a client-required contest back to a normal page and keeps Vigil on', async () => {
    const raw = checkedSnapshot(contestEdit({ entryMode: 'client_required', vigilEnabled: true }));
    installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    await screen.findByText('启用 Vigil 反作弊');
    const vigil = document.querySelector('input[name="vigilEnabled"]');
    if (!(vigil instanceof HTMLInputElement)) throw new TypeError('missing vigil switch');
    expect(vigil).toBeChecked();
    await user.click(vigil);
    expect(vigil).toBeChecked();
    expect(screen.getAllByText('普通网页可进入（Vigil 可选）').length).toBeGreaterThan(0);
  });

  it('saves cleared live and camera switches as false and keeps the snapshot title and pids', async () => {
    const raw = checkedSnapshot(contestEdit({}));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    const live = await screen.findByRole('switch', { name: LIVE_LABEL });
    const camera = screen.getByRole('switch', { name: CAMERA_LABEL });
    expect(live).toBeChecked();
    expect(camera).toBeChecked();
    await user.click(live);
    await user.click(camera);
    await waitFor(() => expect(updateBody(calls)).not.toBeNull());
    const body = updateBody(calls);
    if (!body) throw new Error('missing contest update');
    expect(body.get('liveEnabled')).toBe('false');
    expect(body.get('cameraEnabled')).toBe('false');
    expect(body.has('exclusive')).toBe(false);
    expect(body.get('title')).toBe(TITLE);
    expect(body.get('pids')).toBe(PIDS);
  });

  it('omits the removed exclusive switch and never submits exclusive while preserving lockdownMode and networkLockdownMode', async () => {
    const raw = checkedSnapshot(contestEdit({
      exclusive: true,
      lockdownMode: true,
      networkLockdownMode: true,
      pauseOnDisconnect: false,
      vigilProcessWhitelist: ['Code.exe'],
    }));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    const lockdown = await screen.findByRole('switch', { name: '启用客户端锁屏 / 热键拦截' });
    const networkLockdown = screen.getByRole('switch', { name: '启用网络锁' });
    expect(screen.queryByRole('switch', { name: '断线时暂停' })).toBeNull();
    expect(screen.getByText(/15 秒.*只读.*继续计时/)).toBeInTheDocument();
    const review = screen.getByRole('switch', { name: '名单外启动待核' });
    expect(review).not.toBeChecked();
    await user.click(review);
    expect(lockdown).toBeChecked();
    expect(networkLockdown).toBeChecked();
    expect(screen.queryByRole('switch', { name: /锁定当前比赛工作台|锁定考试/ })).toBeNull();
    expect(document.querySelector('input[name="exclusive"]')).toBeNull();

    const cadence = screen.getByRole('spinbutton', { name: '截图间隔 (ms)' });
    await user.clear(cadence);
    await user.type(cadence, '10000');
    await waitFor(() => expect(updateBody(calls)).not.toBeNull(), { timeout: 2500 });
    const body = updateBody(calls);
    if (!body) throw new Error('missing contest update');
    expect(body.has('exclusive')).toBe(false);
    expect(body.get('lockdownMode')).toBe('true');
    expect(body.get('networkLockdownMode')).toBe('true');
    expect(body.get('pauseOnDisconnect')).toBe('false');
    expect(body.get('screenshotIntervalMs')).toBe('10000');
    expect(body.get('reviewProcessStarts')).toBe('true');
  });

  it('never submits exclusive when turning Vigil off', async () => {
    const raw = checkedSnapshot(contestEdit({
      vigilEnabled: true,
      entryMode: 'open',
      exclusive: true,
      lockdownMode: true,
      networkLockdownMode: true,
    }));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    await screen.findByText('启用 Vigil 反作弊');
    const vigil = document.querySelector('input[name="vigilEnabled"]');
    if (!(vigil instanceof HTMLInputElement)) throw new TypeError('missing vigil switch');
    expect(vigil).toBeChecked();
    await user.click(vigil);
    await waitFor(() => expect(updateBody(calls)).not.toBeNull(), { timeout: 2500 });
    const body = updateBody(calls);
    if (!body) throw new Error('missing contest update');
    expect(body.get('vigilEnabled')).toBe('false');
    expect(body.get('lockdownMode')).toBe('false');
    expect(body.get('networkLockdownMode')).toBe('false');
    expect(body.has('exclusive')).toBe(false);
  });

  it('shows unified 考后封锁与缓冲（分钟） only for client_required and preserves explicit 0 without duplicating web buffer (Q15)', async () => {
    const clientRaw = checkedSnapshot(contestEdit({ entryMode: 'client_required', vigilEnabled: true, clientLoginBlockAfterMinutes: 0 }));
    installFetch(clientRaw);
    const first = renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByLabelText('考后封锁与缓冲（分钟）')).toHaveValue(0);
    first.unmount();

    const openRaw = checkedSnapshot(contestEdit({ entryMode: 'open', vigilEnabled: true, clientLoginBlockAfterMinutes: 30 }));
    installFetch(openRaw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByText('启用 Vigil 反作弊')).toBeInTheDocument();
    expect(screen.queryByLabelText('考后封锁与缓冲（分钟）')).toBeNull();
    expect(screen.queryByLabelText('封锁结束（分钟）')).toBeNull();
  });

  it('rejects non-round screenshotIntervalMs and lockout buffer minutes > 525600 before autosave (#60 & #72)', async () => {
    const raw = checkedSnapshot(contestEdit({ entryMode: 'client_required', vigilEnabled: true }));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    const cadence = await screen.findByRole('spinbutton', { name: '截图间隔 (ms)' });
    await user.clear(cadence);
    await user.type(cadence, '5500');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/1000/), { timeout: 2500 });
    expect(updateBody(calls)).toBeNull();

    await user.clear(cadence);
    await user.type(cadence, '10000');
    const afterBox = screen.getByRole('spinbutton', { name: '考后封锁与缓冲（分钟）' });
    await user.clear(afterBox);
    await user.type(afterBox, '525601');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/525600/), { timeout: 2500 });
    expect(updateBody(calls)).toBeNull();
  });

  it('discloses global process whitelist and defers 800ms autosave when reviewProcessStarts is ON with empty effective whitelist (#40/#108)', async () => {
    const raw = checkedSnapshot(contestEdit(
      { vigilEnabled: true, reviewProcessStarts: false, vigilProcessWhitelist: [] },
      { vigilGlobalProcessWhitelist: [] },
    ));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    expect(await screen.findByText(/服务器全局默认白名单：未配置/)).toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: '名单外启动待核' }));
    await new Promise((done) => setTimeout(done, 950));
    expect(updateBody(calls)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/请至少填写一个允许的进程名/)).toBeInTheDocument();

    await user.type(screen.getByLabelText(/进程白名单/), 'Code.exe');
    await waitFor(() => expect(updateBody(calls)).not.toBeNull(), { timeout: 2500 });
    expect(updateBody(calls)?.get('reviewProcessStarts')).toBe('true');
    expect(updateBody(calls)?.get('vigilProcessWhitelist')).toBe('Code.exe');
  });

  it('shows inherited global whitelist entries and allows reviewProcessStarts without local entries (#40/#108)', async () => {
    const raw = checkedSnapshot(contestEdit(
      { vigilEnabled: true, reviewProcessStarts: false, vigilProcessWhitelist: [] },
      { vigilGlobalProcessWhitelist: ['python.exe', 'msedge.exe'] },
    ));
    const calls = installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    expect(await screen.findByText(/python\.exe/)).toBeInTheDocument();
    expect(screen.getByText(/msedge\.exe/)).toBeInTheDocument();
    await user.click(screen.getByRole('switch', { name: '名单外启动待核' }));
    await waitFor(() => expect(updateBody(calls)).not.toBeNull(), { timeout: 2500 });
    expect(updateBody(calls)?.get('reviewProcessStarts')).toBe('true');
  });

  it('disables liveEnabled when recordEnabled is ON and gates networkLockdownFailurePolicy by networkLockdownMode (#108)', async () => {
    const raw = checkedSnapshot(contestEdit({
      vigilEnabled: true,
      liveEnabled: true,
      recordEnabled: true,
      networkLockdownMode: false,
      networkLockdownFailurePolicy: 'off',
    }));
    installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    const live = await screen.findByRole('switch', { name: LIVE_LABEL });
    expect(live).toBeDisabled();
    expect(live).toBeChecked();
    expect(screen.getByText(/开启服务器录屏时必须保持实时屏幕直播/)).toBeInTheDocument();

    const policySelect = screen.getByRole('combobox', { name: '失败策略' });
    expect(policySelect).toBeDisabled();

    await user.click(screen.getByRole('switch', { name: '启用网络锁' }));
    expect(policySelect).toBeEnabled();
    await user.click(policySelect);
    expect(screen.queryByRole('option', { name: /off：不启用系统网络锁/ })).toBeNull();
    expect(screen.getByRole('option', { name: /strict：失败则不进入考试/ })).toBeInTheDocument();
  });

  it('does not enable networkLockdownMode when toggling lockdownMode and surfaces ExamEvent conflict warning (#67)', async () => {
    const raw = checkedSnapshot(contestEdit(
      { vigilEnabled: true, lockdownMode: false },
      { vigilLinkedExamEvents: [{ id: '66b800000000000000000101', title: '高数期末机考' }] },
    ));
    installFetch(raw);
    renderSection(VigilEntrySection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    const user = userEvent.setup();
    const lockdown = await screen.findByRole('switch', { name: '启用客户端锁屏 / 热键拦截' });
    const networkLockdown = screen.getByRole('switch', { name: '启用网络锁' });
    expect(networkLockdown).not.toBeChecked();
    await user.click(lockdown);
    expect(lockdown).toBeChecked();
    expect(networkLockdown).not.toBeChecked();

    await user.click(networkLockdown);
    expect(screen.getByText(/高数期末机考/)).toBeInTheDocument();
    expect(screen.getByText(/持久网络策略冲突/)).toBeInTheDocument();
  });
});

describe('planned team batch section', () => {
  it('disables the batch selector when updates are closed and posts the readiness check', async () => {
    const raw = checkedSnapshot(contestEdit(
      { rule: 'acm', participationMode: 'team' },
      {
        canManageTeamBatches: true,
        canUpdatePlannedTeamBatch: false,
        teamBatches: [{
          batchId: BATCH_ID,
          name: '第一批',
          status: 'open',
          teamCount: 2,
          memberCount: 5,
        }],
      },
    ));
    const calls = installFetch(raw);
    renderSection(PlannedTeamBatchSection, 'acm', workbench({
      type: 'acm',
      rule: 'acm',
      team: true,
      systemAdmin: false,
      manageBatches: true,
    }), 0);
    const user = userEvent.setup();
    expect(await screen.findByRole('combobox')).toBeDisabled();
    await user.click(screen.getByRole('button', { name: READINESS_LABEL }));
    await waitFor(() => {
      expect(calls.some((call) => (
        call.method === 'POST' && new URLSearchParams(call.body).get('operation') === 'check_team_readiness'
      ))).toBe(true);
    });
  });
});

describe('other contest settings section', () => {
  it('shows the rating switch for an oi contest and hides it for an exam', async () => {
    const oi = checkedSnapshot(contestEdit({ rule: 'oi' }));
    installFetch(oi);
    const first = renderSection(OtherContestSettingsSection, 'oi', workbench({
      type: 'oi',
      rule: 'oi',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByText(RATING_LABEL)).toBeInTheDocument();
    first.unmount();

    const exam = checkedSnapshot(contestEdit({ rule: 'exam' }));
    installFetch(exam);
    renderSection(OtherContestSettingsSection, 'exam', workbench({
      type: 'exam',
      rule: 'exam',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByText('所有更改已保存')).toBeInTheDocument();
    expect(screen.queryByText(RATING_LABEL)).toBeNull();
  });

  it('disables rated with an explicit note for setConfig contests (rule=contest) and submits rated=false', async () => {
    const setConfigContest = checkedSnapshot(contestEdit({ rule: 'contest', rated: true, autoHide: false }));
    const calls = installFetch(setConfigContest);
    const payload = workbench({
      type: 'exam',
      rule: 'contest',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    });
    payload.container.setPublication = 'published';
    renderSection(OtherContestSettingsSection, 'exam', payload, 0);

    const ratedSwitch = await screen.findByRole('switch', { name: RATING_LABEL });
    expect(ratedSwitch).toBeDisabled();
    expect(ratedSwitch).not.toBeChecked();
    expect(screen.getByText('新版题目集暂不支持开启 Rated 计分。')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('switch', { name: /比赛中自动隐藏题目/ }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true), { timeout: 2500 });
    const post = calls.find((call) => call.method === 'POST')!;
    const params = new URLSearchParams(post.body);
    expect(params.get('rated')).toBe('false');
    expect(params.get('autoHide')).toBe('true');
  });

  it('omits duplicate allowVirtual and allowPrint switches from OtherContestSettingsSection while preserving their snapshot values (Q39)', async () => {
    const oi = checkedSnapshot(contestEdit({ rule: 'oi', allowVirtual: false, allowPrint: true, autoHide: false }));
    const calls = installFetch(oi);
    renderSection(OtherContestSettingsSection, 'oi', workbench({
      type: 'oi',
      rule: 'oi',
      team: false,
      systemAdmin: false,
      manageBatches: false,
    }), 0);
    expect(await screen.findByText(RATING_LABEL)).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '允许赛后虚拟参赛' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '允许打印' })).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole('switch', { name: /比赛中自动隐藏题目/ }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true), { timeout: 2500 });
    const post = calls.find((call) => call.method === 'POST')!;
    const params = new URLSearchParams(post.body);
    expect(params.get('allowVirtual')).toBe('false');
    expect(params.get('allowPrint')).toBe('true');
    expect(params.get('autoHide')).toBe('true');
  });
});
