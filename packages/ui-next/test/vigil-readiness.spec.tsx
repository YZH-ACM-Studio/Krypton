import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseVigilExamStudentControlsResponse } from '@/lib/exam-control-api';
import { ReadinessPanel, TeacherReadiness } from '@/components/exam/vigil-readiness';
import { TeacherDevices } from '@/components/exam/vigil-teacher-devices';

const scope = { type: 'exam' as const, tid: 'exam-a', domainId: 'school' };
const candidate = { uid: 7, sessionId: 's-7', bindingEpoch: 4, machineId: 'pc-7' };
const target = { ...candidate, tid: scope.tid, domainId: scope.domainId, bindingRev: 5, eventId: 'ev-1' };
const base = '/d/school/teach/exam/exam-a/readiness';
const state = {
  target, policyRev: 3, controlVersion: 2, intent: { roundNo: 2, roundId: 'r-2' },
  required: ['cameraFrame', 'recording'], action: 'switch',
  items: [{ item: 'cameraFrame', state: 'failed', sourceRev: 2, measuredAt: '2026-12-29T09:00:00.000Z',
    validUntil: '2026-12-29T09:07:00.000Z', reason: 'camera_no_frame' }],
  blocking: ['cameraFrame', 'recording'], excepted: [], warnings: ['microphone'],
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('online exception review', () => {
  it('reuses the exact current paper and machine in a confirmed partial approval then re-reads the remaining checks', async () => {
    const user = userEvent.setup();
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (init.method === 'POST') {
        expect(url).toBe(base);
        const body = JSON.parse(String(init.body));
        posts.push(body);
        return Response.json({ operationId: body.operationId, items: body.items, approvedAt: '2026-12-29T09:04:00.000Z' });
      }
      if (url === base) return Response.json({ items: [candidate], nextBefore: null });
      expect(url).toBe(`${base}/7?sessionId=s-7`);
      return Response.json(posts.length ? { ...state, blocking: ['recording'], excepted: ['cameraFrame'] } : state);
    });
    render(<TeacherReadiness {...scope} />);
    await user.click(screen.getByRole('button', { name: '批准例外开卷' }));
    await user.click(await screen.findByRole('button', { name: /UID 7.*pc-7/ }));
    await screen.findByText(/换机恢复/);
    expect(screen.queryByRole('checkbox', { name: /麦克风/ })).toBeNull();
    const review = screen.getByRole('button', { name: '核对例外开卷' });
    expect(review).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '允许摄像头取帧例外' }));
    await user.type(screen.getByRole('textbox', { name: '批准原因' }), ' 本机已安排监考 ');
    await user.click(review);
    expect(posts).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '确认批准所选项' }));
    await screen.findByText(/已批准例外/);
    expect(posts).toEqual([{
      target, intent: state.intent, items: ['cameraFrame'], policyRev: 3, controlVersion: 2,
      confirmed: true, reason: '本机已安排监考', operationId: expect.stringMatching(/^ec-/),
    }]);
    expect(screen.queryByRole('checkbox', { name: '允许摄像头取帧例外' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: '允许录像就绪例外' })).not.toBeChecked();
  });

  it('accepts the canonical OJ receipt when a teacher checks recording first', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      if (init.method !== 'POST') return Response.json(state);
      const { operationId } = JSON.parse(String(init.body));
      return Response.json({ operationId, items: state.required, approvedAt: '2026-12-29T09:04:00.000Z' });
    });
    render(<ReadinessPanel {...scope} candidate={candidate} />);
    await user.click(await screen.findByRole('checkbox', { name: '允许录像就绪例外' }));
    await user.click(screen.getByRole('checkbox', { name: '允许摄像头取帧例外' }));
    await user.type(screen.getByRole('textbox', { name: '批准原因' }), '已现场核实');
    await user.click(screen.getByRole('button', { name: '核对例外开卷' }));
    await user.click(screen.getByRole('button', { name: '确认批准所选项' }));
    await screen.findByText(/已批准 录像就绪、摄像头取帧，/);
  });

  it.each([{ target: { ...target, bindingEpoch: 5 } }, { target: { ...target, domainId: 'else' } },
    { blocking: ['microphone'] }, { excepted: ['cameraFrame'] }])('blocks changed or inconsistent results %j', async (change) => {
    vi.stubGlobal('fetch', async () => Response.json({ ...state, ...change }));
    render(<ReadinessPanel {...scope} candidate={candidate} />);
    await screen.findByText(/重新选择考生/);
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('targets the contest domain for device operations even from the system monitoring desk', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return url.endsWith('activities') ? Response.json({ events: [{ id: 'ev-1', title: '一号机房' }] })
        : Response.json({ reason: 'stale' }, { status: 409 });
    });
    render(<TeacherDevices tid={scope.tid} domainId="school" machineId="pc-7" />);
    await userEvent.click(screen.getByRole('button', { name: '本机配置与复测' }));
    await screen.findByText('一号机房');
    expect(urls).toEqual(['/d/school/api/admin/vigil/exams/exam-a/activities', '/d/school/api/admin/exam-events/ev-1/runtime']);
  });

  it('reads both capabilities independently from exam answer management', () => {
    const context = { examId: scope.tid, contestDomainId: 'school', contestType: 'exam', contestRule: 'exam',
      contestEndAt: null, entryMode: 'client_required', canManageExamAnswers: false, seatRosterStatus: 'none', byUid: {} };
    expect(parseVigilExamStudentControlsResponse({ ...context, canAdjustClientPerformance: false, canApproveOpenException: true }))
      .toMatchObject({ canAdjustClientPerformance: false, canApproveOpenException: true });
    expect(parseVigilExamStudentControlsResponse(context).canApproveOpenException).toBeFalsy();
  });
});
