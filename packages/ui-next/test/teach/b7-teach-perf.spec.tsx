import { createDraftConfig, type ProblemKind, type TeachType } from '@hydrooj/common';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Component, Profiler, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import { buildGrades, parseScoreboard, type ScoreCell, type ScoreboardTable } from '../../src/pages/teach/grades-model';
import { legacyEditPath, parseContestSnapshot } from '../../src/pages/teach/legacy-forms';
import type { TeachPaper, TeachParticipant, TeachWorkbenchPayload } from '../../src/pages/teach/model';
import { paperFromPayload, type PaperState } from '../../src/pages/teach/paper';
import {
  PAPER_IMAGE_FETCH_CONCURRENCY,
  PAPER_IMAGE_FETCH_TIMEOUT_MS,
  paperDocxBlocks,
  type PaperExportImage,
  type TeachPaperExport,
} from '../../src/pages/teach/paper-export-model';
import { LegacySnapshotProvider, WorkbenchDirtyProvider } from '../../src/pages/teach/settings-kit';
import { AdvancedTab } from '../../src/pages/teach/tabs/advanced';
import { RecordsTab } from '../../src/pages/teach/tabs/records';

const paperSpies = vi.hoisted(() => ({
  paperFromPayload: vi.fn(),
  paperNumbering: vi.fn(),
  paperFullScore: vi.fn(),
}));

vi.mock('../../src/pages/teach/paper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pages/teach/paper')>();
  paperSpies.paperFromPayload.mockImplementation(actual.paperFromPayload);
  paperSpies.paperNumbering.mockImplementation(actual.paperNumbering);
  paperSpies.paperFullScore.mockImplementation(actual.paperFullScore);
  return {
    ...actual,
    paperFromPayload: (...args: Parameters<typeof actual.paperFromPayload>) =>
      paperSpies.paperFromPayload(...args) as ReturnType<typeof actual.paperFromPayload>,
    paperNumbering: (...args: Parameters<typeof actual.paperNumbering>) =>
      paperSpies.paperNumbering(...args) as ReturnType<typeof actual.paperNumbering>,
    paperFullScore: (...args: Parameters<typeof actual.paperFullScore>) =>
      paperSpies.paperFullScore(...args) as ReturnType<typeof actual.paperFullScore>,
  };
});

const EXAM_ID = '64b7c3a2e4b0f96d1a2c3d99';
const SCHOOL_ID = '64b7c3a2e4b0f96d1a2c3d50';
const GROUP_ID = '64b7c3a2e4b0f96d1a2c3d51';
const PNG_BYTES = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (char) => char.charCodeAt(0),
);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  return new URL(input.url);
}

function makeBootstrap(generatedAt = '2026-10-16T00:00:00.000Z'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt,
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
      priv: 0,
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

function examWorkbench(overrides?: Partial<TeachWorkbenchPayload>): TeachWorkbenchPayload {
  return {
    container: {
      type: 'exam',
      id: EXAM_ID,
      rule: 'exam',
      title: '期中考试',
      status: 'upcoming',
      beginAt: '2026-10-20T01:00:00.000Z',
      endAt: '2026-10-20T03:00:00.000Z',
      durationMinutes: 120,
      penaltySince: null,
      lockAt: null,
      audience: {
        mode: 'groups',
        groupNames: ['计科一班'],
        schoolNames: [],
        boundStudentCount: 30,
      },
      owner: { uid: 4, name: '王老师' },
      maintainers: [],
      createdAt: '2026-10-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: 'individual',
      vigilEnabled: true,
      entryMode: 'open',
      links: {
        studentView: `/contest/${EXAM_ID}`,
        scoreboard: `/contest/${EXAM_ID}/scoreboard`,
        manage: `/contest/${EXAM_ID}/management`,
        users: `/contest/${EXAM_ID}/user`,
        clarification: `/contest/${EXAM_ID}/clarification`,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${EXAM_ID}/management`,
        redemption: null,
      },
    },
    paper: {
      problems: [
        {
          docId: 1001,
          pid: 'P1001',
          title: '两数之和',
          kind: 'programming',
          score: 50,
          hidden: false,
          mine: true,
          difficulty: null,
        },
        {
          docId: 1002,
          pid: 'P1002',
          title: '链表反转',
          kind: 'programming',
          score: 50,
          hidden: false,
          mine: true,
          difficulty: null,
        },
      ],
      stages: null,
      examPaperQuotas: null,
    },
    stats: {
      participantCount: 2,
      startedCount: null,
      finalizedCount: null,
      submittedCount: 2,
      recordCount: 2,
      audienceCount: 30,
      problemStats: null,
    },
    capabilities: {
      canDelete: true,
      canShare: true,
      canGrade: false,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: false,
    },
    ...overrides,
  };
}

function examEditRaw(tdocPatch: Record<string, unknown> = {}, topPatch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    page_name: 'contest_edit',
    inviteCode: '',
    duration: 2,
    pids: [1001, 1002],
    beginAt: '2026-10-20T01:00:00.000Z',
    participationRevision: 1,
    teamModeClearConfirmation: '',
    scopeSchools: [{ _id: SCHOOL_ID, name: '实验中学' }],
    scopeGroups: [{ _id: GROUP_ID, name: '计科一班', schoolId: SCHOOL_ID }],
    canAutoHideProblems: false,
    activeTeamCount: 0,
    recordCount: 0,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
    ...topPatch,
    tdoc: {
      _id: EXAM_ID,
      title: '期中考试',
      content: '考试说明',
      rule: 'exam',
      beginAt: '2026-10-20T01:00:00.000Z',
      endAt: '2026-10-20T03:00:00.000Z',
      pids: [1001, 1002],
      participationMode: 'individual',
      participantScopeMode: 'groups',
      participantGroupIds: [GROUP_ID],
      vigilEnabled: true,
      lockdownMode: false,
      verifiers: [101, 202],
      ...tdocPatch,
    },
  };
}

function objectIdAt(ms: number): string {
  return `${Math.floor(ms / 1000).toString(16).padStart(8, '0')}aabbccddeeff0011`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localClockText(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function localDayText(ms: number): string {
  const date = new Date(ms);
  return `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

class ErrorBoundary extends Component<{ children: ReactNode }, { message: string | null }> {
  state: { message: string | null } = { message: null };

  static getDerivedStateFromError(error: unknown): { message: string } {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  render(): ReactNode {
    if (this.state.message !== null) return <div role="alert">{this.state.message}</div>;
    return this.props.children;
  }
}

beforeEach(() => {
  paperSpies.paperFromPayload.mockClear();
  paperSpies.paperNumbering.mockClear();
  paperSpies.paperFullScore.mockClear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('perf-071: AdvancedTab single /edit snapshot and lazy category mounting', () => {
  it('projects networkLockdownModePresent, verifiers, and seat data onto ContestSnapshot', () => {
    const missingLock = parseContestSnapshot(examEditRaw());
    expect(missingLock.networkLockdownModePresent).toBe(false);
    expect(missingLock.verifiers).toEqual([101, 202]);
    expect(missingLock.seat).not.toBeNull();
    expect(missingLock.seat?.contest._id).toBe(EXAM_ID);
    expect(missingLock.seat?.contest.beginAt).toBe('2026-10-20T01:00:00.000Z');
    expect(missingLock.seat?.contest.endAt).toBe('2026-10-20T03:00:00.000Z');
    expect(missingLock.seat?.scopeGroups).toEqual([{ _id: GROUP_ID, name: '计科一班', schoolId: SCHOOL_ID }]);
    expect(missingLock.catalogs.groups).toEqual([{
      id: GROUP_ID,
      name: '计科一班',
      schoolName: null,
      state: 'active',
      kind: 'unknown',
      attachable: true,
    }]);

    const explicitLock = parseContestSnapshot(examEditRaw({ networkLockdownMode: false, setConfig: createDraftConfig('contest') }, { inviteCode: 'secret' }));
    expect(explicitLock.networkLockdownModePresent).toBe(true);
    expect(explicitLock.seat?.contest.code).toBe('secret');
    expect(explicitLock.seat?.contest.setConfig).toBeDefined();

    expect(() => parseContestSnapshot(examEditRaw({ verifiers: ['bad'] }))).toThrow(TypeError);
    expect(() => parseContestSnapshot(examEditRaw({ verifiers: [0] }))).toThrow(TypeError);
  });

  it('issues only one GET /edit and zero hidden-tab requests on initial render, preserves edits across switches, and lazily mounts seat tab', async () => {
    const editPath = legacyEditPath('exam', EXAM_ID);
    const collaboratorsPath = `/teach/exam/${EXAM_ID}/collaborators`;
    const editRaw = examEditRaw();
    const calls: Array<{ method: string; pathname: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        calls.push({ method, pathname: url.pathname });
        if (method === 'GET' && url.pathname === editPath) return jsonResponse(editRaw);
        if (method === 'GET' && url.pathname === collaboratorsPath) {
          return jsonResponse({
            owner: { uid: 1, name: 'teacher' },
            canManage: true,
            grantableCapabilities: ['view_set', 'verify_set'],
            canGrantSyncProblemVerify: true,
            collaborators: [101, 202].map((uid) => ({
              uid,
              name: `UID ${uid}`,
              preset: 'verifier',
              capabilities: ['view_set', 'verify_set'],
              syncProblemVerify: true,
              source: 'direct',
              note: '',
              revision: 1,
              grantedBy: 1,
              grantedByName: 'teacher',
              grantedAt: '2026-10-20T01:00:00.000Z',
              canEdit: true,
              canRevoke: true,
              canSelfRevoke: false,
            })),
          });
        }
        if (method === 'GET' && url.pathname === '/api/admin/exam-events') {
          return jsonResponse({ events: [], schools: [{ schoolId: SCHOOL_ID, name: '实验中学' }] });
        }
        if (method === 'POST' && url.pathname === editPath) return jsonResponse({ ok: true });
        return jsonResponse({ error: { message: `unexpected ${method} ${url.pathname}` } }, 404);
      }),
    );

    const payload = examWorkbench();
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap()}>
        <WorkbenchDirtyProvider>
          <LegacySnapshotProvider type="exam" id={EXAM_ID}>
            <AdvancedTab payload={payload} onNavigateTab={() => undefined} />
          </LegacySnapshotProvider>
        </WorkbenchDirtyProvider>
      </BootstrapProvider>,
    );

    // Wait for active VigilEntrySection to render from shared LegacySnapshotProvider.
    const lockdownSwitch = await screen.findByRole('switch', { name: '启用客户端锁屏 / 热键拦截' });
    const networkLockSwitch = screen.getByRole('switch', { name: '启用网络锁' });
    expect(lockdownSwitch).not.toBeChecked();
    expect(networkLockSwitch).not.toBeChecked();

    // Only 1 GET /contest/:tid/edit and ZERO hidden-tab /api/admin/exam-events or /collaborators calls.
    expect(calls.filter((c) => c.method === 'GET' && c.pathname === editPath)).toHaveLength(1);
    expect(calls.filter((c) => c.pathname === '/api/admin/exam-events')).toHaveLength(0);
    expect(calls.filter((c) => c.pathname === collaboratorsPath)).toHaveLength(0);

    // Toggling lockdownMode while networkLockdownMode was absent links networkLockdownMode without extra /edit fetch.
    await user.click(lockdownSwitch);
    expect(lockdownSwitch).toBeChecked();
    expect(networkLockSwitch).toBeChecked();

    // Edit whitelist draft before switching away.
    const whitelist = screen.getByLabelText(/进程白名单/);
    fireEvent.change(whitelist, { target: { value: 'Code.exe' } });
    expect(whitelist).toHaveValue('Code.exe');

    // Switch to Verifier category: lazily fetches collaborators ONCE with ZERO additional /edit or seat calls.
    await user.click(screen.getByRole('tab', { name: '验证人' }));
    expect(await screen.findByText('UID 101')).toBeVisible();
    expect(screen.getByText('UID 202')).toBeVisible();
    expect(calls.filter((c) => c.method === 'GET' && c.pathname === editPath)).toHaveLength(1);
    expect(calls.filter((c) => c.pathname === collaboratorsPath)).toHaveLength(1);
    expect(calls.filter((c) => c.pathname === '/api/admin/exam-events')).toHaveLength(0);

    // Switch back to Vigil: previous unsaved edit is preserved.
    await user.click(screen.getByRole('tab', { name: '机房监考（Vigil）与入场方式' }));
    expect(screen.getByLabelText(/进程白名单/)).toHaveValue('Code.exe');

    // Switch to Seat category for the first time: mounts ContestExamSeatEntry and fetches exam-events ONCE, zero extra /edit.
    await user.click(screen.getByRole('tab', { name: '座位与机房' }));
    expect(await screen.findByRole('button', { name: '创建考试活动并安排座位' })).toBeVisible();
    expect(calls.filter((c) => c.method === 'GET' && c.pathname === editPath)).toHaveLength(1);
    expect(calls.filter((c) => c.pathname === '/api/admin/exam-events')).toHaveLength(1);

    // Switching away and returning to Seat keeps it mounted without re-fetching exam-events.
    await user.click(screen.getByRole('tab', { name: '其它设置' }));
    await user.click(screen.getByRole('tab', { name: '座位与机房' }));
    expect(calls.filter((c) => c.pathname === '/api/admin/exam-events')).toHaveLength(1);
  });
});

describe('perf-076: paperDocxBlocks bounded concurrency, deduplication, timeout degradation, and order parity', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function makeMultiImagePaper(urls: readonly string[]): TeachPaperExport {
    return {
      title: '图像并发测试卷',
      type: 'exam',
      answers: false,
      grouped: true,
      sections: [
        {
          kind: 'programming',
          heading: '一、编程题',
          drawNote: null,
          items: urls.map((url, idx) => ({
            label: `1-${idx + 1}`,
            pid: 100 + idx,
            title: `题 ${idx + 1}`,
            score: 10,
            kind: 'programming' as const,
            statement: `说明 ${idx + 1}\n\n![图${idx + 1}](${url})`,
            options: null,
            answer: null,
          })),
        },
      ],
    };
  }

  it('deduplicates image URLs, bounds concurrency, and preserves exact block ordering even under out-of-order responses', async () => {
    const cachedUrl = 'https://files.example/cached.png';
    const failUrl = 'https://files.example/fail.png';
    const uniqueFetchUrls = Array.from({ length: 8 }, (_, idx) => `https://files.example/img-${idx}.png`);
    // Include cached image, duplicates, a failing image, and 8 unique fetchable images.
    const itemUrls = [
      cachedUrl,
      uniqueFetchUrls[0]!,
      uniqueFetchUrls[1]!,
      failUrl,
      uniqueFetchUrls[0]!, // duplicate
      ...uniqueFetchUrls.slice(2),
      uniqueFetchUrls[5]!, // duplicate
    ];

    const gates = new Map<string, ReturnType<typeof deferred<Response>>>();
    const fetchCounts = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const href = requestUrl(input).href;
        fetchCounts.set(href, (fetchCounts.get(href) ?? 0) + 1);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const gate = deferred<Response>();
        gates.set(href, gate);
        return gate.promise.finally(() => {
          inFlight -= 1;
        });
      }),
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (blob: Blob) => {
        const size = blob.size;
        return { width: size, height: 2, close: () => undefined };
      }),
    );

    const cachedImage: PaperExportImage = {
      data: PNG_BYTES,
      contentType: 'image/png',
      widthPx: 99,
      heightPx: 88,
    };
    const pendingBlocks = paperDocxBlocks(makeMultiImagePaper(itemUrls), new Map([[cachedUrl, cachedImage]]));

    // Wait for initial bounded batch to start.
    await vi.waitFor(() => {
      expect(gates.size).toBe(PAPER_IMAGE_FETCH_CONCURRENCY);
    });
    expect(maxInFlight).toBe(PAPER_IMAGE_FETCH_CONCURRENCY);
    expect(fetchCounts.has(cachedUrl)).toBe(false);

    // Resolve started requests in reverse order, failing failUrl, and continue draining remaining queue.
    const resolvedSet = new Set<string>();
    const drainOrder = [...uniqueFetchUrls, failUrl].reverse();
    while (resolvedSet.size < drainOrder.length) {
      let progressed = false;
      for (const href of drainOrder) {
        if (resolvedSet.has(href)) continue;
        const gate = gates.get(href);
        if (!gate) continue;
        resolvedSet.add(href);
        progressed = true;
        if (href === failUrl) {
          gate.resolve(new Response('err', { status: 500, headers: { 'Content-Type': 'text/plain' } }));
        } else {
          const idx = uniqueFetchUrls.indexOf(href);
          const payload = new Uint8Array(PNG_BYTES.length + idx);
          payload.set(PNG_BYTES, 0);
          gate.resolve(new Response(payload, { status: 200, headers: { 'Content-Type': 'image/png' } }));
        }
      }
      if (!progressed) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      } else {
        await Promise.resolve();
        await Promise.resolve();
      }
    }

    const blocks = await pendingBlocks;
    expect(maxInFlight).toBe(PAPER_IMAGE_FETCH_CONCURRENCY);
    expect(fetchCounts.has(cachedUrl)).toBe(false);
    for (const href of [...uniqueFetchUrls, failUrl]) {
      expect(fetchCounts.get(href), href).toBe(1);
    }

    // Verify exact order of every item's image/fallback block matches original itemUrls order.
    const itemSummaries: string[] = [];
    for (const block of blocks) {
      if (block.kind === 'image') {
        itemSummaries.push(`img:${block.widthPx}x${block.heightPx}`);
      } else if (block.kind === 'paragraph') {
        const text = block.inlines.map((i) => i.text).join('');
        if (text.startsWith('[图片：')) itemSummaries.push(`fallback:${text}`);
      }
    }
    expect(itemSummaries).toEqual([
      'img:99x88',
      `img:${PNG_BYTES.length + 0}x2`,
      `img:${PNG_BYTES.length + 1}x2`,
      'fallback:[图片：图4]',
      `img:${PNG_BYTES.length + 0}x2`,
      `img:${PNG_BYTES.length + 2}x2`,
      `img:${PNG_BYTES.length + 3}x2`,
      `img:${PNG_BYTES.length + 4}x2`,
      `img:${PNG_BYTES.length + 5}x2`,
      `img:${PNG_BYTES.length + 6}x2`,
      `img:${PNG_BYTES.length + 7}x2`,
      `img:${PNG_BYTES.length + 5}x2`,
    ]);
  });

  it('aborts hung image fetches at timeout and degrades gracefully to fallback text without throwing', async () => {
    vi.useFakeTimers();
    const hungSignalAwareUrl = 'https://files.example/hung-signal.png';
    const hungSignalIgnoredUrl = 'https://files.example/hung-ignore.png';
    const fastUrl = 'https://files.example/fast.png';
    const signals = new Map<string, AbortSignal | undefined>();

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const href = requestUrl(input).href;
        signals.set(href, init?.signal ?? undefined);
        if (href === fastUrl) {
          return Promise.resolve(new Response(PNG_BYTES, { status: 200, headers: { 'Content-Type': 'image/png' } }));
        }
        if (href === hungSignalAwareUrl) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        // Intentionally ignores signal completely to ensure timeout race still terminates cleanly.
        return new Promise<Response>(() => {});
      }),
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 12, height: 34, close: () => undefined })),
    );

    const blocksPromise = paperDocxBlocks(makeMultiImagePaper([hungSignalAwareUrl, fastUrl, hungSignalIgnoredUrl]), new Map());

    await Promise.resolve();
    expect(signals.get(hungSignalAwareUrl)).toBeInstanceOf(AbortSignal);
    expect(signals.get(hungSignalAwareUrl)?.aborted).toBe(false);
    expect(signals.get(hungSignalIgnoredUrl)).toBeInstanceOf(AbortSignal);
    expect(signals.get(hungSignalIgnoredUrl)?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(PAPER_IMAGE_FETCH_TIMEOUT_MS);
    const blocks = await blocksPromise;

    expect(signals.get(hungSignalAwareUrl)?.aborted).toBe(true);
    expect(signals.get(hungSignalIgnoredUrl)?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const visualBlocks = blocks.filter((b) =>
      b.kind === 'image' || (b.kind === 'paragraph' && b.inlines.map((i) => i.text).join('').startsWith('[图片：')),
    );
    expect(visualBlocks).toEqual([
      { kind: 'paragraph', inlines: [{ text: '[图片：图1]' }] },
      { kind: 'image', data: PNG_BYTES, contentType: 'image/png', widthPx: 12, heightPx: 34 },
      { kind: 'paragraph', inlines: [{ text: '[图片：图3]' }] },
    ]);
  });
});

describe('perf-079: RecordsTab day-only clock updates, memoized parsing, and render-time throw', () => {
  function installRecordsFetch(recordBody: unknown, participantsBody?: unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url.pathname === `/teach/exam/${EXAM_ID}/participants`) {
          return jsonResponse(
            participantsBody ?? {
              participants: [
                {
                  uid: 11,
                  uname: 'chen',
                  studentId: '24010101',
                  realName: '陈思远',
                  groupIds: [GROUP_ID],
                  attended: true,
                  startAt: null,
                  finalizedAt: null,
                  lastSubmitAt: null,
                  late: false,
                },
              ],
              groups: [{ id: GROUP_ID, name: '计科一班' }],
            },
          );
        }
        if (url.pathname === '/record') {
          return jsonResponse(recordBody);
        }
        return jsonResponse({ error: { message: `unexpected ${url.pathname}` } }, 404);
      }),
    );
  }

  it('does not re-render at 1Hz and updates sameLocalDay only when crossing local midnight', async () => {
    vi.useFakeTimers();
    const tenSecondsBeforeMidnight = new Date(2026, 9, 6, 23, 59, 50, 0).getTime();
    const submissionAt = new Date(2026, 9, 6, 23, 59, 45, 0).getTime();
    vi.setSystemTime(tenSecondsBeforeMidnight);

    const recordId = objectIdAt(submissionAt);
    installRecordsFetch({
      rdocs: [
        {
          _id: recordId,
          uid: 11,
          pid: 1001,
          status: 1,
          score: 100,
          lang: 'cc.cc17',
          time: 12,
        },
      ],
      udict: { 11: { _id: 11, uname: 'chen' } },
      pdict: { 1001: { docId: 1001, pid: 'P1001', title: '两数之和' } },
      langs: { 'cc.cc17': { display: 'C++17' } },
    });

    const payload = examWorkbench();
    let renders = 0;
    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap(new Date(tenSecondsBeforeMidnight).toISOString())}>
        <Profiler id="records-tab" onRender={() => { renders += 1; }}>
          <RecordsTab payload={payload} onNavigateTab={() => undefined} />
        </Profiler>
      </BootstrapProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getAllByText(localClockText(submissionAt)).length).toBeGreaterThan(0);
    expect(screen.queryByText(localDayText(submissionAt))).toBeNull();

    // Reset counter after initial fetches settle.
    renders = 0;

    // Advance 9 seconds (9 ticks under the old 1Hz clock): must stay at 0 renders!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000);
    });
    expect(renders).toBe(0);
    expect(screen.getAllByText(localClockText(submissionAt)).length).toBeGreaterThan(0);

    // Advance 1 second across exact local midnight: rolls over from HH:MM:SS to MM-DD HH:MM.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(renders).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(localDayText(submissionAt)).length).toBeGreaterThan(0);
    expect(screen.queryByText(localClockText(submissionAt))).toBeNull();

    // Advancing another 30 seconds in the new day must produce 0 renders.
    const afterMidnightRenders = renders;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(renders).toBe(afterMidnightRenders);

    view.unmount();
  });

  it('memoizes paper, labels, record parsing, and participant indexing when typing in the search input', async () => {
    const submissionAt = Date.parse('2026-10-16T00:00:05.000Z');
    const recordId = objectIdAt(submissionAt);
    const rawRdocs = [
      {
        _id: recordId,
        uid: 11,
        pid: 1001,
        status: 1,
        score: 100,
        lang: 'cc.cc17',
        time: 12,
      },
    ];
    let rdocsReads = 0;
    const rawPayload = {
      get rdocs() {
        rdocsReads += 1;
        return rawRdocs;
      },
      udict: { 11: { _id: 11, uname: 'chen' } },
      pdict: { 1001: { docId: 1001, pid: 'P1001', title: '两数之和' } },
      langs: { 'cc.cc17': { display: 'C++17' } },
    };

    const originalJsonParse = JSON.parse;
    vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      if (text === '{"__records_sentinel__":true}') return rawPayload;
      return originalJsonParse(text, reviver);
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = requestUrl(input);
        if (url.pathname === `/teach/exam/${EXAM_ID}/participants`) {
          return jsonResponse({
            participants: [
              {
                uid: 11,
                uname: 'chen',
                studentId: '24010101',
                realName: '陈思远',
                groupIds: [GROUP_ID],
                attended: true,
                startAt: null,
                finalizedAt: null,
                lastSubmitAt: null,
                late: false,
              },
            ],
            groups: [{ id: GROUP_ID, name: '计科一班' }],
          });
        }
        if (url.pathname === '/record') {
          return new Response('{"__records_sentinel__":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return jsonResponse({ error: { message: `unexpected ${url.pathname}` } }, 404);
      }),
    );

    const payload = examWorkbench();
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap()}>
        <RecordsTab payload={payload} onNavigateTab={() => undefined} />
      </BootstrapProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('陈思远').length).toBeGreaterThan(0);
    });

    const fromPayloadBefore = paperSpies.paperFromPayload.mock.calls.length;
    const numberingBefore = paperSpies.paperNumbering.mock.calls.length;
    const rdocsReadsBefore = rdocsReads;
    expect(fromPayloadBefore).toBe(1);
    expect(numberingBefore).toBe(1);
    expect(rdocsReadsBefore).toBeGreaterThan(0);

    // Typing into the search filter must not re-parse paper, numbering, or record rows.
    const searchInput = screen.getByPlaceholderText('学号、姓名、用户名或 UID');
    await user.type(searchInput, 'chen123');
    expect(searchInput).toHaveValue('chen123');

    expect(paperSpies.paperFromPayload.mock.calls.length).toBe(fromPayloadBefore);
    expect(paperSpies.paperNumbering.mock.calls.length).toBe(numberingBefore);
    expect(rdocsReads).toBe(rdocsReadsBefore);
  });

  it('preserves render-time throw semantics when record payload is invalid', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    installRecordsFetch({
      rdocs: [
        {
          _id: objectIdAt(Date.parse('2026-10-16T00:00:05.000Z')),
          uid: 11,
          pid: 1001,
          status: 1,
          score: 100,
          lang: 'cc.cc17',
          time: 12,
        },
      ],
      udict: { 11: { _id: 11, uname: 'chen' } },
      // Missing pdict triggers parseRecordList throw during render inside useMemo.
    });

    const payload = examWorkbench();
    render(
      <BootstrapProvider bootstrap={makeBootstrap()}>
        <ErrorBoundary>
          <RecordsTab payload={payload} onNavigateTab={() => undefined} />
        </ErrorBoundary>
      </BootstrapProvider>,
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('record_list_invalid:record.pdict');
    expect(document.querySelector('[data-slot="data-table"]')).toBeNull();
    consoleError.mockRestore();
  });
});

describe('perf-075: buildGrades hoists matrixColumns/fullScore/paperItemsByDocId and single-pass sumKind', () => {
  function makeProblem(docId: number, kind: ProblemKind, score: number | null, title: string): TeachPaper['problems'][number] {
    return { docId, pid: `P${docId}`, title, kind, score, hidden: false, mine: true, difficulty: null };
  }

  function makePaper(type: TeachType, rule: string, problems: TeachPaper['problems'], quotas: TeachPaper['examPaperQuotas'] = null): PaperState {
    return paperFromPayload({ problems, stages: null, examPaperQuotas: quotas }, { type, rule });
  }

  function makeParticipant(uid: number): TeachParticipant & { problems: Record<string, { submits: number; late: boolean }> } {
    return {
      uid,
      uname: `u${uid}`,
      studentId: `2026${String(uid).padStart(4, '0')}`,
      realName: `学生${uid}`,
      groupIds: ['g1'],
      attended: true,
      startAt: '2026-10-16T00:00:00.000Z',
      finalizedAt: '2026-10-16T01:00:00.000Z',
      lastSubmitAt: '2026-10-16T00:50:00.000Z',
      late: uid % 5 === 0,
      problems: {
        101: { submits: 1, late: false },
        102: { submits: 2, late: uid % 5 === 0 },
        201: { submits: 3, late: false },
      },
    };
  }

  it('computes matrixColumns and paperFullScore once across 60 students and preserves exact matrix + practice grades', () => {
    const paper = makePaper('homework', 'homework', [
      makeProblem(101, 'true_false', 2, '判断一'),
      makeProblem(102, 'true_false', 2, '判断二'),
      makeProblem(201, 'programming', 20, '栈模拟'),
    ]);
    const participants = Array.from({ length: 60 }, (_, idx) => makeParticipant(idx + 1));
    const board = parseScoreboard({
      rows: [
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: '用户' },
          { type: 'total_score', value: '总分' },
          { type: 'problem', value: '1-1', raw: 101 },
          { type: 'problem', value: '1-2', raw: 102 },
          { type: 'problem', value: '7-1', raw: 201, practiceColumn: 'code' },
        ],
        ...participants.map((person, idx) => {
          const tf1 = idx % 2 === 0 ? 2 : 0;
          const tf2 = idx % 3 === 0 ? 2 : 0;
          const prog = idx % 4 === 0 ? 20 : 10;
          const total = tf1 + tf2 + prog;
          return [
            { type: 'rank', value: String(idx + 1) },
            { type: 'user', value: person.uname, raw: person.uid, formalSubmitted: true },
            { type: 'total_score', value: String(total), score: total },
            { type: 'record', value: String(tf1), score: tf1 },
            { type: 'record', value: String(tf2), score: tf2 },
            {
              type: 'record',
              value: String(prog),
              score: prog,
              practice: { formal: prog, best: 20, pending: false },
            },
          ];
        }),
      ],
    });

    paperSpies.paperNumbering.mockClear();
    paperSpies.paperFullScore.mockClear();

    const result = buildGrades({
      type: 'homework',
      rule: 'homework',
      paper,
      participants: { participants, groups: [{ id: 'g1', name: '一班' }] },
      board,
      roster: null,
      groupsById: new Map([['g1', '一班']]),
    });

    // Hoisted out of the 60-student loop: exactly 1 pass each!
    expect(paperSpies.paperNumbering).toHaveBeenCalledTimes(1);
    expect(paperSpies.paperFullScore).toHaveBeenCalledTimes(1);

    expect(result.rows).toHaveLength(60);
    // Student 1 (idx=0): tf1=2, tf2=2 (sum 4/4 -> success), prog=20/20 (success), total=24/24 (success).
    expect(result.rows[0]?.cells['kind:true_false']).toBe('4');
    expect(result.rows[0]?.tones['kind:true_false']).toBe('success');
    expect(result.rows[0]?.cells['problem:201']).toBe('20');
    expect(result.rows[0]?.tones['problem:201']).toBe('success');
    expect(result.rows[0]?.cells.total).toBe('24');
    expect(result.rows[0]?.tones.total).toBe('success');
    expect(result.rows[0]?.cells['practiceState:201']).toBe('已补');
    expect(result.rows[0]?.cells['practiceScore:201']).toBe('20');

    // Practice export column headers resolve problem title via hoisted Map.
    expect(result.columns.find((col) => col.key === 'practiceState:201')?.header).toBe('栈模拟 补题状态');
    expect(result.columns.find((col) => col.key === 'practiceScore:201')?.header).toBe('栈模拟 补题最高分');

    // Student 2 (idx=1): tf1=0, tf2=0 (sum 0 -> danger), prog=10 (null), total=10 (null).
    expect(result.rows[1]?.cells['kind:true_false']).toBe('0');
    expect(result.rows[1]?.tones['kind:true_false']).toBe('danger');
    expect(result.rows[1]?.cells['problem:201']).toBe('10');
    expect(result.rows[1]?.tones['problem:201']).toBeNull();
    expect(result.rows[1]?.cells.total).toBe('10');
  });

  it('calls paperFullScore once for non-matrix OI contests across 40 students', () => {
    const paper = makePaper('oi', 'oi', [
      makeProblem(301, 'programming', 100, '动态规划'),
      makeProblem(302, 'programming', 100, '图论'),
    ]);
    const participants = Array.from({ length: 40 }, (_, idx) => makeParticipant(idx + 1));
    const board = parseScoreboard({
      rows: [
        [
          { type: 'rank', value: '#' },
          { type: 'user', value: '用户' },
          { type: 'total_score', value: '总分' },
          { type: 'problem', value: 'A', raw: 301 },
          { type: 'problem', value: 'B', raw: 302 },
        ],
        ...participants.map((person, idx) => [
          { type: 'rank', value: String(idx + 1) },
          { type: 'user', value: person.uname, raw: person.uid },
          { type: 'total_score', value: idx === 0 ? '200' : '100', score: idx === 0 ? 200 : 100 },
          { type: 'record', value: '100', score: 100 },
          { type: 'record', value: idx === 0 ? '100' : '0', score: idx === 0 ? 100 : 0 },
        ]),
      ],
    });

    paperSpies.paperNumbering.mockClear();
    paperSpies.paperFullScore.mockClear();

    const result = buildGrades({
      type: 'oi',
      rule: 'oi',
      paper,
      participants: { participants, groups: [{ id: 'g1', name: '一班' }] },
      board,
      roster: null,
      groupsById: new Map([['g1', '一班']]),
    });

    expect(paperSpies.paperFullScore).toHaveBeenCalledTimes(1);
    expect(paperSpies.paperNumbering).toHaveBeenCalledTimes(1);
    expect(result.rows).toHaveLength(40);
    expect(result.rows[0]?.cells.total).toBe('200');
    expect(result.rows[0]?.tones.total).toBe('success');
    expect(result.rows[1]?.cells.total).toBe('100');
    expect(result.rows[1]?.tones.total).toBeNull();
  });

  it('evaluates scoreNumber only once per cell inside sumKind', () => {
    const paper = makePaper('homework', 'homework', [
      makeProblem(401, 'single', 5, '单选一'),
      makeProblem(402, 'single', 5, '单选二'),
      makeProblem(403, 'single', 5, '单选三'),
    ]);

    const readCounts = new Map<number, number>();
    function trackedCell(docId: number, value: string, score: number | null): ScoreCell {
      const cell: ScoreCell = { value: '', score };
      Object.defineProperty(cell, 'value', {
        enumerable: true,
        get() {
          readCounts.set(docId, (readCounts.get(docId) ?? 0) + 1);
          return value;
        },
      });
      return cell;
    }

    const board: ScoreboardTable = {
      columns: [
        { docId: 401, header: '1-1' },
        { docId: 402, header: '1-2' },
        { docId: 403, header: '1-3' },
      ],
      rows: [
        {
          uid: 1,
          formalSubmitted: true,
          uname: 'u1',
          teamName: null,
          teamMemberUids: [],
          rank: '1',
          cells: new Map<number, ScoreCell>([
            [401, trackedCell(401, '5', 5)],
            [402, trackedCell(402, '-', null)],
            [403, trackedCell(403, '5', 5)],
          ]),
          total: '10',
          totalScore: 10,
          totalMaximum: 15,
          solved: null,
          penalty: null,
        },
      ],
    };

    const result = buildGrades({
      type: 'homework',
      rule: 'homework',
      paper,
      participants: { participants: [makeParticipant(1)], groups: [{ id: 'g1', name: '一班' }] },
      board,
      roster: null,
      groupsById: new Map([['g1', '一班']]),
    });

    expect(result.rows[0]?.cells['kind:single']).toBe('10');
    expect(result.rows[0]?.tones['kind:single']).toBeNull();
    // Each cell's `.value` is read exactly ONCE by scoreNumber(cell) in sumKind (previously twice).
    expect(readCounts.get(401)).toBe(1);
    expect(readCounts.get(402)).toBe(1);
    expect(readCounts.get(403)).toBe(1);
  });
});
