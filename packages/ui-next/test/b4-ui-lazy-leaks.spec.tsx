// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Profiler, type PointerEvent as ReactPointerEvent } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Uppy from '@uppy/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogHost } from '../src/components/ui/dialog';
import { ToastProvider } from '../src/components/ui/toast';
import { AvatarUpload } from '../src/components/uploader';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import {
  fetchApprovals,
  getCachedVigilBaseUrl,
  invalidateVigilTokenCache,
  listContestRecordings,
  type VigilRecording,
  type VigilStudentCard,
  type VigilWatchState,
} from '../src/lib/vigil-api';
import { CollectListPage } from '../src/pages/collect';
import * as collectSigningBarrel from '../src/pages/collect/signing';
import { AddContentMenu } from '../src/pages/course/workbench/add-content';
import type { ChapterDraft, SectionDraft } from '../src/pages/course/types';
import { ExamSeatPlanPage } from '../src/pages/exam-seat-plan';
import { TaskCenterPage, TaskMyPage } from '../src/pages/tasks';
import { getJson } from '../src/pages/teach/api';
import { armRowDrag, type RowDragCleanupRef } from '../src/pages/teach/compose/arm-row-drag';
import { LivePlayerDialog } from '../src/pages/vigil/live-player-dialog';
import { RecordingPlaybackDialog } from '../src/pages/vigil/recording-playback-dialog';
import { AboutPage, WikiHelpPage } from '../src/pages/wiki';

const packageRoot = resolve(import.meta.dirname, '..');

function readUiSource(relPath: string): string {
  return readFileSync(resolve(packageRoot, relPath), 'utf8');
}

function makeBootstrap(templateName: string, data: unknown): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-18T00:00:00.000Z',
    user: {
      id: 2,
      name: 'root',
      mail: 'root@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 1,
      role: 'root',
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
      domains: '/domain',
      messages: '/home/messages',
      login: '/login',
      register: '/register',
      logout: '/logout',
      settings: '/home/settings',
      security: '/home/security',
      files: '/file',
      records: '/record',
      domainDashboard: '/domain/dashboard',
      domainPermission: '/domain/permission',
      manage: '/manage',
      status: '/manage/status',
      problemDetail: '/p/__PID__',
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      trainingDetail: '/training/__TID__',
      discussionDetail: '/discuss/__DID__',
      discussionNode: '/discuss/node/__NAME__',
      userDetail: '/user/__UID__',
      recordDetail: '/record/__RID__',
    },
    udict: {},
    page: { templateName, data },
  };
}

const liveLeaseState = vi.hoisted(() => ({
  state: null as VigilWatchState | null,
}));

vi.mock('@/pages/vigil/use-stream-lease', () => ({
  useStreamLease: () => ({
    state: liveLeaseState.state,
    networkError: null,
    retry: vi.fn(),
    setRecording: vi.fn(async () => {}),
    recordingBusy: false,
  }),
}));

vi.mock('mpegts.js', () => ({
  default: {
    Events: { ERROR: 'error' },
    getFeatureList: () => ({ mseLivePlayback: true }),
    createPlayer: () => ({
      on: vi.fn(),
      attachMediaElement: vi.fn(),
      detachMediaElement: vi.fn(),
      load: vi.fn(),
      unload: vi.fn(),
      pause: vi.fn(),
      destroy: vi.fn(),
    }),
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  invalidateVigilTokenCache();
  liveLeaseState.state = null;
  window.history.replaceState(null, '', '/');
});

describe('perf-255: ExamSeatPlanPage prelogin polling stability', () => {
  const EVENT_ID = '66b800000000000000000801';
  const BATCH_ID = '66b800000000000000000860';
  const objectIdFromIndex = (index: number) => index.toString(16).padStart(24, '0');

  function makeSeatPlanBatch(status: 'sent' | 'applied', stage: 'dispatch' | 'page_ready', revision = 2) {
    const ticketId = objectIdFromIndex(0x870);
    return {
      batchId: BATCH_ID,
      eventId: EVENT_ID,
      eventRevision: 3,
      assignment: { assignmentId: '66b800000000000000000807', revision: 1, fingerprint: 'd'.repeat(64) },
      publicationRevision: 3,
      requestId: '11111111-1111-4111-8111-111111111111',
      preparationFingerprint: 'e'.repeat(64),
      workflow: {
        fingerprint: 'f'.repeat(64),
        executionRevision: 7,
        policy: { id: '66b800000000000000000851', revision: 2, fingerprint: '1'.repeat(64) },
        target: { id: '66b800000000000000000852', revision: 4, fingerprint: '2'.repeat(64) },
        targetCount: 1,
        startAt: '2026-08-14T01:00:00.000Z',
        hardEndAt: '2026-08-14T03:00:00.000Z',
      },
      state: 'dispatched' as const,
      revision,
      ticketCount: 1,
      subjects: [
        {
          ticketId,
          uid: 21,
          studentRecordId: objectIdFromIndex(0x830),
          sourceSeatId: 'seat-01',
          bindingId: objectIdFromIndex(0x840),
          bindingRevision: 3,
          endpointId: 'endpoint-01',
          expiresAt: '2026-08-14T00:30:00.000Z',
          state: 'issued' as const,
          redeemedAt: null,
        },
      ],
      projection: {
        requestId: '11111111-1111-4111-8111-111111111111',
        batchId: BATCH_ID,
        dispatchStatus: 'complete' as const,
        projectionRevision: 1,
        summary: { [status]: 1 },
        items: [
          {
            ticketId,
            endpointId: 'endpoint-01',
            commandId: 'prelogin_command_0',
            status,
            stage,
            failureReason: null,
          },
        ],
      },
      retryableTicketIds: [],
      createdAt: '2026-08-13T01:00:00.000Z',
      updatedAt: '2026-08-13T01:00:01.000Z',
      fingerprint: '3'.repeat(64),
    };
  }

  it('skips redundant state updates on unchanged prelogin polls and stops polling when terminal', async () => {
    vi.useFakeTimers();
    let pollHits = 0;
    let currentBatch = makeSeatPlanBatch('sent', 'dispatch', 2);
    const jsonRes = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith(`/api/admin/exam-events/${EVENT_ID}/seat-plans`)) {
          return jsonRes({
            event: {
              eventId: EVENT_ID,
              revision: 3,
              type: 'krypton',
              contestAudienceState: 'fixed',
              lifecycle: 'scheduled',
              schoolId: '66b800000000000000000802',
              contestId: '66b800000000000000000803',
              startAt: '2026-08-14T01:00:00.000Z',
              endAt: '2026-08-14T03:00:00.000Z',
            },
            rosterRevisions: [
              {
                rosterId: '66b800000000000000000804',
                revision: 2,
                fingerprint: 'a'.repeat(64),
                source: { kind: 'contestAudience' },
                entries: [{ studentId: '20260001', realName: '张三', boundUserId: 21 }],
              },
            ],
            seatPlans: [
              {
                schemaVersion: 1,
                seatPlanId: '66b800000000000000000805',
                revision: 4,
                roster: { rosterId: '66b800000000000000000804', revision: 2, fingerprint: 'a'.repeat(64) },
                classroomId: '66b800000000000000000806',
                layoutRevision: 7,
                layoutFingerprint: 'b'.repeat(64),
                fingerprint: 'c'.repeat(64),
                candidateSeatIds: ['seat-01'],
                diagnostics: [],
              },
            ],
          });
        }
        if (url.endsWith(`/api/admin/exam-events/${EVENT_ID}/seat-assignments`)) {
          return jsonRes({
            assignments: [
              {
                schemaVersion: 1,
                assignmentId: '66b800000000000000000807',
                revision: 1,
                seatPlan: { seatPlanId: '66b800000000000000000805', revision: 4, fingerprint: 'c'.repeat(64) },
                roster: { rosterId: '66b800000000000000000804', revision: 2, fingerprint: 'a'.repeat(64) },
                classroomId: '66b800000000000000000806',
                layoutRevision: 7,
                layoutFingerprint: 'b'.repeat(64),
                candidateSeatIds: ['seat-01'],
                constraints: { mode: 'random', lockedAssignments: [], manualAssignments: [] },
                eligibleSeatIds: ['seat-01'],
                assignments: [{ boundUserId: 21, sourceSeatId: 'seat-01' }],
                diagnostics: [],
                fingerprint: 'd'.repeat(64),
                published: true,
              },
            ],
            publication: {
              publicationId: '66b800000000000000000808',
              revision: 3,
              assignmentId: '66b800000000000000000807',
              assignmentRevision: 1,
              assignmentFingerprint: 'd'.repeat(64),
              publishedAt: '2026-08-13T00:00:00.000Z',
            },
            source: {
              schemaVersion: 1,
              seatPlanRevision: 4,
              classroomId: '66b800000000000000000806',
              layoutRevision: 7,
              layoutFingerprint: 'b'.repeat(64),
              seats: [
                {
                  classroomId: '66b800000000000000000806',
                  sourceSeatId: 'seat-01',
                  label: 'A01',
                  x: 0,
                  y: 0,
                  rotation: 0,
                  status: 'active',
                  bindingId: objectIdFromIndex(0x840),
                  bindingRevision: 3,
                  endpointId: 'endpoint-01',
                },
              ],
            },
            endpointPreflight: { state: 'available', items: [{ endpointId: 'endpoint-01', online: true, ready: true, reason: 'ok' }] },
            publishedRosterDrift: null,
            publicationWarning: null,
            classroomWarning: null,
            latestSeatPlanState: 'current',
            rosterGroups: [],
            classrooms: [{ classroomId: '66b800000000000000000806', name: 'A101', layoutRevision: 7, seatCount: 1 }],
          });
        }
        if (url.endsWith(`/api/admin/exam-events/${EVENT_ID}/prelogin-latest`)) {
          return jsonRes({ batch: currentBatch });
        }
        if (url.endsWith(`/api/admin/exam-events/${EVENT_ID}/prelogin-batches/${BATCH_ID}`)) {
          pollHits += 1;
          return jsonRes({ batch: structuredClone(currentBatch) });
        }
        return jsonRes({});
      }),
    );

    const onRender = vi.fn();
    const bs = {
      ...makeBootstrap('admin_exam_seats.html', {
        eventId: EVENT_ID,
        canManage: true,
      }),
      user: {
        ...makeBootstrap('admin_exam_seats.html', {}).user,
        canManageExamInfrastructure: true,
      },
    };
    render(
      <BootstrapProvider bootstrap={bs}>
        <Profiler id="seat-plan" onRender={onRender}>
          <ExamSeatPlanPage />
        </Profiler>
      </BootstrapProvider>,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const rendersBeforePoll = onRender.mock.calls.length;

    // Two unchanged polls: must fetch, must NOT re-render the tree.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollHits).toBe(1);
    expect(onRender.mock.calls.length).toBe(rendersBeforePoll);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollHits).toBe(2);
    expect(onRender.mock.calls.length).toBe(rendersBeforePoll);

    // Transition to terminal state: triggers one update and stops polling.
    currentBatch = makeSeatPlanBatch('applied', 'page_ready', 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(pollHits).toBe(3);
    expect(onRender.mock.calls.length).toBeGreaterThan(rendersBeforePoll);

    const hitsAtTerminal = pollHits;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(pollHits).toBe(hitsAtTerminal);
  });
});

describe('perf-241: vigil-api AbortSignal forwarding and RecordingPlaybackDialog cancellation', () => {
  function tokenResponse() {
    return new Response(
      JSON.stringify({
        token: 'tk-abort',
        vigilBaseUrl: 'http://vigil.example',
        vigilWsUrl: 'ws://vigil.example/ws',
        expiresAt: Date.now() + 3_600_000,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  function makeRecordingRow(index: number): VigilRecording {
    return {
      recordingId: `rec-${index}`,
      machineId: 'm1',
      uid: 7,
      streamType: 'camera',
      filename: `rec-${index}.mp4`,
      url: `/rec-${index}.mp4`,
      size: 100,
      durationMs: 1000,
      startTs: '2026-10-11T10:00:00.000Z',
      endTs: '2026-10-11T10:00:01.000Z',
    };
  }

  it('forwards streamType & AbortSignal in listContestRecordings and preserves token cache on abort', async () => {
    const controller = new AbortController();
    let pageCalls = 0;
    const seenUrls: string[] = [];
    const seenSignals: Array<AbortSignal | null | undefined> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/admin/vigil/dashboard-token') return tokenResponse();
        seenUrls.push(url);
        seenSignals.push(init?.signal);
        pageCalls += 1;
        if (pageCalls === 1) {
          controller.abort();
          return new Response(JSON.stringify(Array.from({ length: 200 }, (_, i) => makeRecordingRow(i))), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error('should not fetch second page after abort');
      }),
    );

    await expect(
      listContestRecordings('c1', { signal: controller.signal, streamType: 'camera' }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(pageCalls).toBe(1);
    expect(new URL(seenUrls[0]).searchParams.get('streamType')).toBe('camera');
    expect(seenSignals[0]).toBe(controller.signal);
    expect(getCachedVigilBaseUrl()).toBe('http://vigil.example');
  });

  it('forwards AbortSignal in fetchApprovals and stops before resolved page when aborted', async () => {
    const controller = new AbortController();
    let calls = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/admin/vigil/dashboard-token') return tokenResponse();
        calls += 1;
        expect(init?.signal).toBe(controller.signal);
        controller.abort();
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    await expect(fetchApprovals('c1', true, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toBe(1);
    expect(getCachedVigilBaseUrl()).toBe('http://vigil.example');
  });

  it('aborts in-flight listContestRecordings when RecordingPlaybackDialog unmounts and ignores AbortError', async () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/admin/vigil/dashboard-token') return Promise.resolve(tokenResponse());
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );

    const student: VigilStudentCard = {
      machineId: 'm1',
      examSessionId: 's1',
      uid: 7,
      name: 'Alice',
      status: 'online',
      eventCount: 0,
    };

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_vigil_exam_detail.html', {})}>
        <RecordingPlaybackDialog open onOpenChange={vi.fn()} contestId="c1" student={student} />
      </BootstrapProvider>,
    );

    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);
    view.unmount();
    expect(signals[0].aborted).toBe(true);
  });
});

describe('perf-245, perf-270, perf-280: lazy bundle boundaries and signing split', () => {
  it('keeps collect/index.tsx free of static runtime imports of uploader and markdown-renderer', () => {
    const collectSrc = readUiSource('src/pages/collect/index.tsx');
    expect(collectSrc).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+['"]@\/components\/uploader['"]/m);
    expect(collectSrc).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+['"]@\/components\/markdown-renderer['"]/m);
    expect(collectSrc).toContain("import('@/components/uploader')");
    expect(collectSrc).toContain("import('@/components/markdown-renderer')");
    expect(collectSrc).toContain('export function CollectListPage');
    expect(collectSrc).toContain('export function CollectDetailPage');

    render(
      <BootstrapProvider bootstrap={makeBootstrap('collect_main.html', { requests: [] })}>
        <CollectListPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('当前没有文件收集')).toBeInTheDocument();
  });

  it('splits collect signing into student/admin/viewer modules and wires resolver directly', () => {
    const studentSrc = readUiSource('src/pages/collect/signing-student.tsx');
    const viewerSrc = readUiSource('src/pages/collect/signing-viewer.tsx');
    const adminSrc = readUiSource('src/pages/collect/signing-admin.tsx');
    const resolverSrc = readUiSource('src/pages/resolver.tsx');

    for (const heavy of ['ModuleWorkspace', 'DataTable', 'SimpleSelect', 'downloadZip']) {
      expect(studentSrc, `signing-student must not import ${heavy}`).not.toContain(heavy);
      expect(viewerSrc, `signing-viewer must not import ${heavy}`).not.toContain(heavy);
    }
    expect(adminSrc).toContain('ModuleWorkspace');
    expect(adminSrc).toContain('DataTable');
    expect(adminSrc).toContain('downloadZip');

    expect(resolverSrc).toContain("import('@/pages/collect/signing-student')");
    expect(resolverSrc).toContain("import('@/pages/collect/signing-admin')");
    expect(typeof collectSigningBarrel.CollectSigningPage).toBe('function');
    expect(typeof collectSigningBarrel.AdminCollectSigningPage).toBe('function');
    expect(typeof collectSigningBarrel.SigningPdfViewer).toBe('function');
    expect(typeof collectSigningBarrel.isUnsupportedSigningBrowser).toBe('function');
    expect(typeof collectSigningBarrel.isPdfWorkerCompatError).toBe('function');
  });

  it('lazy-loads TaskGraphRenderer in tasks/index.tsx so TaskCenterPage and TaskMyPage stay free of xyflow', () => {
    const tasksSrc = readUiSource('src/pages/tasks/index.tsx');
    expect(tasksSrc).not.toMatch(/^import\s+\{[^}]*TaskGraphRenderer[^}]*\}\s+from\s+['"]@\/components\/task-graph['"]/m);
    expect(tasksSrc).toContain("import('@/components/task-graph')");

    const center = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('tasks_center.html', {
          tasks: [],
          assignmentMap: {},
          q: '',
          tagOptions: [],
          tag: '',
          page: 1,
          pageCount: 1,
          count: 0,
          canManage: false,
          showInactive: false,
        })}
      >
        <TaskCenterPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('任务中心')).toBeInTheDocument();
    center.unmount();

    render(
      <BootstrapProvider bootstrap={makeBootstrap('tasks_my.html', { assignments: [], tasks: {} })}>
        <TaskMyPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('我的任务')).toBeInTheDocument();
  });

  it('lazy-loads MarkdownView in wiki.tsx so WikiHelpPage never pulls markdown-renderer', async () => {
    const wikiSrc = readUiSource('src/pages/wiki.tsx');
    expect(wikiSrc).not.toMatch(/^import\s+\{[^}]*MarkdownView[^}]*\}\s+from\s+['"]@\/components\/markdown-renderer['"]/m);
    expect(wikiSrc).toContain("import('@/components/markdown-renderer')");

    const help = render(
      <BootstrapProvider bootstrap={makeBootstrap('wiki_help.html', {})}>
        <WikiHelpPage />
      </BootstrapProvider>,
    );
    expect(screen.getByText('帮助中心')).toBeInTheDocument();
    help.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('about.html', {
          sections: [{ id: 'intro', title: '简介', content: '**延迟渲染** 正常' }],
        })}
      >
        <AboutPage />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('延迟渲染')).toBeInTheDocument();
  });
});

describe('mem-037: AvatarUpload cleans up one-shot Uppy instance with autoProceed false', () => {
  it('sets autoProceed: false and destroys Uppy in finally on upload error', async () => {
    let observedAutoProceed: boolean | undefined;
    const destroySpy = vi.spyOn(Uppy.prototype, 'destroy');
    vi.spyOn(Uppy.prototype, 'upload').mockImplementation(async function (this: Uppy) {
      observedAutoProceed = this.opts.autoProceed;
      throw new Error('simulated upload error');
    });

    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:avatar-preview'),
      revokeObjectURL: vi.fn(),
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillStyle: '',
      fillRect: vi.fn(),
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob(['png'], { type: 'image/png' }));
    });

    const { container } = render(<AvatarUpload uname="alice" />);
    const input = container.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('avatar file input missing');

    const imgFile = new File(['img'], 'a.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [imgFile] } });

    const previewImg = await screen.findByAltText('待裁剪');
    Object.defineProperty(previewImg, 'naturalWidth', { value: 128, configurable: true });
    Object.defineProperty(previewImg, 'naturalHeight', { value: 128, configurable: true });
    fireEvent.load(previewImg);

    const confirmBtn = await screen.findByRole('button', { name: '确认并上传' });
    await waitFor(() => expect(confirmBtn).toBeEnabled());
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(destroySpy).toHaveBeenCalledTimes(1));
    expect(observedAutoProceed).toBe(false);
  });
});

describe('mem-038: AddContentMenu ReferenceDialog aborts fetches and resets referenceOpen', () => {
  const section: SectionDraft = {
    _id: 1,
    title: '2.1 小节',
    content: '',
    pids: [],
    videos: [],
  };
  const chapter: ChapterDraft = {
    _id: 2,
    title: '第 2 章',
    content: '',
    pids: [],
    videos: [],
    sections: [section],
    tids: '',
    problemSetId: '',
    stageIds: '',
  };

  it('forwards AbortSignal through getJson and rethrows AbortError', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        seenSignal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }),
    );

    const pending = getJson('/teach?scope=mine&type=practice', '加载失败', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(seenSignal).toBe(controller.signal);
  });

  it('aborts in-flight list fetch when switching to a section and keeps ReferenceDialog closed when returning to chapter', async () => {
    const user = userEvent.setup();
    const signals: AbortSignal[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );

    const makeMenu = (activeSection: SectionDraft | null) => (
      <ToastProvider>
        <DialogHost />
        <AddContentMenu
          courseId="64b8000000000000000000c1"
          saved
          dirty={false}
          chapter={chapter}
          section={activeSection}
          canCreatePractice
          onChange={vi.fn()}
        />
      </ToastProvider>
    );

    const view = render(makeMenu(null));
    await user.click(screen.getByRole('button', { name: '添加内容' }));
    await user.click(screen.getByRole('menuitem', { name: /引用已有题目集/ }));
    expect(await screen.findByRole('dialog', { name: '引用已有题目集' })).toBeInTheDocument();
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);

    // Switching from chapter to section unmounts ReferenceDialog, aborts fetch, and resets referenceOpen.
    view.rerender(makeMenu(section));
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByRole('dialog', { name: '引用已有题目集' })).toBeNull();

    // Switching back to chapter must NOT pop ReferenceDialog open again.
    view.rerender(makeMenu(null));
    expect(screen.queryByRole('dialog', { name: '引用已有题目集' })).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('mem-040: armRowDrag listener lifecycle and cleanup', () => {
  function fakeReactPointerEvent(pointerId: number, x: number, y: number): ReactPointerEvent<HTMLElement> {
    return {
      pointerId,
      clientX: x,
      clientY: y,
      stopPropagation: vi.fn(),
    } as unknown as ReactPointerEvent<HTMLElement>;
  }

  function pointerMove(pointerId: number, x: number, y: number, buttons: number): Event {
    const ev = new Event('pointermove') as PointerEvent;
    Object.defineProperties(ev, {
      pointerId: { value: pointerId },
      clientX: { value: x },
      clientY: { value: y },
      buttons: { value: buttons },
    });
    return ev;
  }

  it('cleans up listeners on blur, missing primary button in pointermove, re-arm, and manual unmount dispose', () => {
    const active = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      let set = active.get(type);
      if (!set) {
        set = new Set();
        active.set(type, set);
      }
      set.add(listener);
      origAdd(type, listener, options);
    });
    vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
      active.get(type)?.delete(listener);
      origRemove(type, listener, options);
    });

    const totalListeners = () =>
      ['pointermove', 'pointerup', 'pointercancel', 'blur'].reduce((sum, key) => sum + (active.get(key)?.size ?? 0), 0);

    const cleanupRef: RowDragCleanupRef = { current: null };
    const startDrag = vi.fn();

    // 1. Blur cancels armed drag and removes all 4 listeners.
    armRowDrag(fakeReactPointerEvent(1, 10, 10), startDrag, cleanupRef);
    expect(totalListeners()).toBe(4);
    window.dispatchEvent(new Event('blur'));
    expect(totalListeners()).toBe(0);
    expect(cleanupRef.current).toBeNull();

    // 2. Pointermove with (buttons & 1) === 0 cancels without starting drag.
    armRowDrag(fakeReactPointerEvent(2, 10, 10), startDrag, cleanupRef);
    expect(totalListeners()).toBe(4);
    window.dispatchEvent(pointerMove(2, 40, 40, 0));
    expect(startDrag).not.toHaveBeenCalled();
    expect(totalListeners()).toBe(0);

    // 3. Re-arming clears prior listeners before attaching new ones.
    armRowDrag(fakeReactPointerEvent(3, 10, 10), startDrag, cleanupRef);
    expect(totalListeners()).toBe(4);
    const dispose = armRowDrag(fakeReactPointerEvent(4, 10, 10), startDrag, cleanupRef);
    expect(totalListeners()).toBe(4);
    dispose();
    expect(totalListeners()).toBe(0);

    // 4. Moving > 4px with buttons=1 activates drag and cleans up all 4 listeners.
    armRowDrag(fakeReactPointerEvent(5, 10, 10), startDrag, cleanupRef);
    window.dispatchEvent(pointerMove(5, 30, 10, 1));
    expect(startDrag).toHaveBeenCalledTimes(1);
    expect(totalListeners()).toBe(0);
  });
});

describe('mem-041: LivePlayerDialog PiP drag listener cleanup', () => {
  const student: VigilStudentCard = {
    machineId: 'm_pip',
    examSessionId: 'sess-pip',
    uid: 42,
    name: '张三',
    studentId: '20231001',
    status: 'online',
    eventCount: 0,
    examSeconds: 0,
    recentScreenshotUrl: null,
  };

  function stubVideo() {
    const proto = HTMLMediaElement.prototype;
    if (typeof proto.play !== 'function') proto.play = () => Promise.resolve();
    if (typeof proto.pause !== 'function') proto.pause = () => {};
    if (typeof proto.load !== 'function') proto.load = () => {};
    vi.spyOn(proto, 'play').mockResolvedValue(undefined);
    vi.spyOn(proto, 'pause').mockImplementation(() => {});
    vi.spyOn(proto, 'load').mockImplementation(() => {});
  }

  it('unbinds PiP drag listeners on window blur, overlapping mousedown, and component unmount', () => {
    stubVideo();
    liveLeaseState.state = {
      leaseId: 'lease_pip',
      status: 'live',
      reason: null,
      detail: '',
      mode: 'watch',
      recording: false,
      streams: { screen: '/s.flv', camera: '/c.flv' },
      renewAfterMs: 2000,
      leaseTtlMs: 45000,
    };

    const active = new Map<string, Set<EventListenerOrEventListenerObject>>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'mousemove' || type === 'mouseup' || type === 'blur') {
        let set = active.get(type);
        if (!set) {
          set = new Set();
          active.set(type, set);
        }
        set.add(listener);
      }
      origAdd(type, listener, options);
    });
    vi.spyOn(window, 'removeEventListener').mockImplementation((type, listener, options) => {
      active.get(type)?.delete(listener);
      origRemove(type, listener, options);
    });

    const dragListenerCount = () =>
      ['mousemove', 'mouseup', 'blur'].reduce((sum, key) => sum + (active.get(key)?.size ?? 0), 0);

    const view = render(
      <BootstrapProvider bootstrap={makeBootstrap('admin_vigil_exam_detail.html', {})}>
        <LivePlayerDialog open onOpenChange={vi.fn()} contestId="c1" student={student} recordEnabled={false} />
      </BootstrapProvider>,
    );

    const pip = screen.getByRole('group', { name: '摄像头画中画，方向键可移动' });

    // Start drag then blur window -> listeners removed and drag ends.
    fireEvent.mouseDown(pip, { button: 0, clientX: 100, clientY: 100 });
    expect(dragListenerCount()).toBe(3);
    fireEvent.mouseMove(window, { clientX: 120, clientY: 110 });
    expect(pip.style.transform).toBe('translate(20px, 10px)');
    window.dispatchEvent(new Event('blur'));
    expect(dragListenerCount()).toBe(0);
    fireEvent.mouseMove(window, { clientX: 200, clientY: 200 });
    expect(pip.style.transform).toBe('translate(20px, 10px)');

    // Overlapping mousedowns must never stack duplicate listeners.
    fireEvent.mouseDown(pip, { button: 0, clientX: 50, clientY: 50 });
    expect(dragListenerCount()).toBe(3);
    fireEvent.mouseDown(pip, { button: 0, clientX: 60, clientY: 60 });
    expect(dragListenerCount()).toBe(3);

    // Unmounting mid-drag removes all listeners cleanly.
    view.unmount();
    expect(dragListenerCount()).toBe(0);
  });
});
