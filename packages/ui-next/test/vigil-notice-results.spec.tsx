import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRecord, type VigilNotice } from '@hydrooj/common';
import { DiagnosticDialog, EvidenceSummary } from '@/pages/vigil/device-reports';
import { SendMessageDialog } from '@/pages/vigil/send-message-dialog';
import { NoticeHistory } from '@/pages/vigil/notice-results';
import { proctorNotice, readDiagnostic } from '@/lib/vigil-proctor-api';

const tid = 'exam-a';
const card = { name: '张三', uid: 2, status: 'online' as const, eventCount: 0, machineId: 'm1', examSessionId: 's1', bindingEpoch: 4 };
const props = {
  open: true, onOpenChange: vi.fn(), contestId: tid, sendCommand: vi.fn(),
  audienceCounts: { all: 12, online: 10, anomaly: 4 },
};
const notice: VigilNotice = {
  noticeId: 'notice-1', tid, message: '发纸', includeLater: false, kind: 'choice', audience: 'all',
  options: [{ id: 'a', label: '需要' }, { id: 'b', label: '不用' }],
};

function summary(data: unknown) {
  if (!isRecord(data) || !Array.isArray(data.options)) throw new Error('expected choice');
  const options = data.options.map((row: unknown) => {
    if (!isRecord(row) || typeof row.id !== 'string') throw new Error('invalid option');
    return row.id;
  });
  const student = { machineId: 'm1', sessionId: 's1', transport: 'sent', retryable: false, displayed: true, closed: false };
  return {
    notice: data,
    counts: { targets: 3, sent: 2, offline: 0, unknown: 1, failed: 0, unsupported: 0, queued: 0, displayed: 2,
      unread: 0, closed: 1, acknowledged: 0, answered: 1, expired: 0 },
    options: { [options[0]]: 1, [options[1]]: 0 },
    students: [
      { ...student, uid: 2, state: 'answered', optionId: options[0], name: '张三' },
      { ...student, uid: 3, state: 'closed', optionId: null, closed: true, machineId: 'm2', sessionId: 's2' },
      { ...student, uid: 4, state: 'unknown', optionId: null, displayed: false, transport: 'unknown', machineId: 'm3', sessionId: 's3' },
    ],
  };
}

function wire(respond: (request: Record<string, unknown>) => unknown) {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(url).toBe(`/api/admin/vigil/exams/${tid}/proctor`);
    const data: unknown = JSON.parse(String(init.body));
    if (!isRecord(data)) throw new Error('expected object');
    calls.push(data);
    return Response.json(respond(data));
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('proctor notices', () => {
  it('sends a single-choice notice to the whole contest and keeps display, dismissal and answer distinct', async () => {
    const calls = wire((request) => summary(request.notice));
    const user = userEvent.setup();
    render(<SendMessageDialog {...props} />);
    await user.click(screen.getByRole('radio', { name: '单选回复' }));
    fireEvent.change(screen.getByLabelText('选项 1'), { target: { value: '需要' } });
    fireEvent.change(screen.getByLabelText('选项 2'), { target: { value: '不用' } });
    fireEvent.change(screen.getByPlaceholderText('发送给学生的消息内容…'), { target: { value: ' 发纸 ' } });
    await user.click(screen.getByRole('checkbox', { name: '持续有效' }));
    fireEvent.change(screen.getByLabelText('有效至'), { target: { value: '2099-01-01T09:30' } });
    await user.click(screen.getByRole('checkbox', { name: '同时通知后续入场学生' }));
    await user.click(screen.getByRole('button', { name: '发送给全员 12 人' }));
    expect(await screen.findByText('已回复 1 人')).toBeVisible();
    expect(screen.getByText('已显示 2 人')).toBeVisible();
    expect(screen.getByText('已关闭，未回复')).toBeVisible();
    expect(screen.getByText('需要 · 1 票')).toBeVisible();
    expect(screen.getByText('张三')).toBeVisible();
    expect(screen.queryByRole('button', { name: /重试未送达/ })).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: 'send', notice: {
      message: '发纸', options: [{ label: '需要' }, { label: '不用' }], audience: 'all', kind: 'choice', includeLater: true, tid,
    } });
    expect(props.sendCommand).not.toHaveBeenCalled();
  });

  it('clears include-later outside the whole contest and permits it before anyone is present', async () => {
    const user = userEvent.setup();
    render(<SendMessageDialog {...props} audienceCounts={{ all: 0, online: 0, anomaly: 0 }} />);
    fireEvent.change(screen.getByPlaceholderText('发送给学生的消息内容…'), { target: { value: '开卷前请检查' } });
    expect(screen.getByRole('button', { name: '发送给全员 0 人' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '持续有效' }));
    fireEvent.change(screen.getByLabelText('有效至'), { target: { value: '2099-01-01T09:30' } });
    await user.click(screen.getByRole('checkbox', { name: '同时通知后续入场学生' }));
    expect(screen.getByRole('button', { name: '发送给全员 0 人' })).toBeEnabled();
    await user.click(screen.getByRole('radio', { name: '仅异常 0 人' }));
    expect(screen.queryByRole('checkbox', { name: '同时通知后续入场学生' })).toBeNull();
    expect(screen.getByRole('button', { name: '发送给异常 0 人' })).toBeDisabled();
  });

  it('binds single messages to the selected sitting and rechecks the original notice after losing the response', async () => {
    const calls = wire(() => { throw new TypeError('offline'); });
    const user = userEvent.setup();
    render(<SendMessageDialog {...props} student={card} />);
    await user.click(screen.getByRole('radio', { name: '点击确认' }));
    fireEvent.change(screen.getByPlaceholderText('发送给学生的消息内容…'), { target: { value: '请举手' } });
    await user.click(screen.getByRole('button', { name: '发送' }));
    await user.click(await screen.findByRole('button', { name: '核对发送结果' }));
    expect(calls).toMatchObject([
      { action: 'send', machineId: 'm1', expectedSessionId: 's1', bindingEpoch: 4, notice: { audience: 'one', kind: 'confirm', includeLater: false } },
      { action: 'summary' },
    ]);
    const sent = calls[0].notice;
    expect(isRecord(sent) && sent.noticeId).toBe(calls[1].noticeId);
    expect(calls[0]).not.toHaveProperty('actorUid');
    expect(calls[0]).not.toHaveProperty('domainId');
  });

  it.each([true, false])('only offers retry for a confirmed eligible original binding (%s)', async (retryable) => {
    const result = summary(notice);
    Object.assign(result.students[2], { transport: 'unsupported', state: 'unsupported', retryable });
    Object.assign(result.counts, { unsupported: 1, unknown: 0 });
    wire((req) => req.action === 'notices'
      ? { items: [{ notice, createdAt: '2026-11-19T04:30:00Z' }], nextBefore: null } : result);
    render(<NoticeHistory contestId={tid} onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /发纸/ }));
    await screen.findByText('已回复 1 人');
    expect(!!screen.queryByRole('button', { name: /重试未送达/ })).toBe(retryable);
  });

  it('loads historic receipts without resending and rejects a forged acknowledgement', async () => {
    const calls = wire((req) => req.action === 'notices'
      ? { items: [{ notice, createdAt: '2026-11-19T04:30:00Z' }], nextBefore: null } : summary(notice));
    render(<NoticeHistory contestId={tid} onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: /发纸/ }));
    await screen.findByText('已回复 1 人');
    expect(calls.map((r) => r.action)).toEqual(['notices', 'summary']);
    const malformed = summary(notice);
    malformed.counts.acknowledged = 1;
    wire(() => malformed);
    await expect(proctorNotice(tid, { action: 'summary', noticeId: notice.noticeId })).rejects.toThrow();
    await waitFor(() => expect(props.sendCommand).not.toHaveBeenCalled());
  });

  it('keeps the history cursor on return and clears the current receipts when permission is revoked', async () => {
    const older = { ...notice, noticeId: 'notice-0', message: '检查网络' };
    const user = userEvent.setup();
    const calls = wire((req) => {
      if (req.action === 'summary') return summary(older);
      const page = req.before ? older : notice;
      return { items: [{ notice: page, createdAt: '2026-11-19T04:30:00Z' }], nextBefore: req.before ? null : notice.noticeId };
    });
    render(<NoticeHistory contestId={tid} onClose={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: '下一页' }));
    await user.click(await screen.findByRole('button', { name: /检查网络/ }));
    await screen.findByText('张三');
    await user.click(screen.getByRole('button', { name: '返回通知列表' }));
    await screen.findByRole('button', { name: /检查网络/ });
    await user.click(screen.getByRole('button', { name: '上一页' }));
    await screen.findByRole('button', { name: /发纸/ });
    await user.click(screen.getByRole('button', { name: '下一页' }));
    await user.click(await screen.findByRole('button', { name: /检查网络/ }));
    await screen.findByText('张三');
    expect(calls).toEqual([
      { action: 'notices' }, { action: 'notices', before: notice.noticeId },
      { action: 'summary', noticeId: older.noticeId }, { action: 'notices', before: notice.noticeId },
      { action: 'notices' }, { action: 'notices', before: notice.noticeId }, { action: 'summary', noticeId: older.noticeId },
    ]);
    vi.stubGlobal('fetch', async () => Response.json({}, { status: 403 }));
    await user.click(screen.getByRole('button', { name: '刷新回执' }));
    await screen.findByText('当前账号已无本场监考操作权限。');
    expect(screen.queryByText('张三')).toBeNull();
    expect(screen.queryByText('已回复 1 人')).toBeNull();
  });

  it('retries only the original notice once and disables retries after eligibility changes', async () => {
    const pending = summary(notice);
    Object.assign(pending.students[2], { transport: 'offline', state: 'offline', retryable: true });
    Object.assign(pending.counts, { offline: 1, unknown: 0 });
    const calls = wire((req) => {
      if (req.action === 'notices') return { items: [{ notice, createdAt: '2026-11-19T04:30:00Z' }], nextBefore: null };
      return req.action === 'retry' ? summary(notice) : pending;
    });
    const user = userEvent.setup();
    render(<NoticeHistory contestId={tid} onClose={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /发纸/ }));
    await user.click(await screen.findByRole('button', { name: '仅重试未送达' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '仅重试未送达' })).toBeNull());
    expect(calls).toEqual([
      { action: 'notices' }, { action: 'summary', noticeId: notice.noticeId }, { action: 'retry', noticeId: notice.noticeId },
    ]);
    expect(screen.getByText('已回复 1 人')).toBeVisible();
  });

  it('rejects empty manual diagnostic success and an obsolete binding', async () => {
    const calls = wire(() => ({ state: 'received', summary: {}, faults: [] }));
    await expect(readDiagnostic(tid, card, true)).rejects.toThrow();
    expect(calls[0]).toMatchObject({ action: 'collect', machineId: 'm1', expectedSessionId: 's1', bindingEpoch: 4 });
    await expect(readDiagnostic(tid, { ...card, bindingEpoch: 0 }, false)).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

const observed = '2026-11-19T04:30:00.000Z';
const fault = {
  trigger: 'stream_failures', errorCode: 'encoder_failed', firstAt: observed, lastAt: observed, occurrences: 2,
  buildId: 'vigil-206', policyRev: 6, durationMs: 3400, stage: 'screen', queued: 4, queuedAt: observed, memoryMiB: 123,
};

describe('device reports', () => {
  it('shows only real reports and never treats command acceptance or empty results as collection', async () => {
    let state = 'idle';
    const calls = wire(({ action }) => {
      if (action === 'collect') state = 'accepted';
      return { state, faults: [fault], ...(state === 'received' && { summary: { ...fault, trigger: 'manual', errorCode: 'ok' } }) };
    });
    const view = render(<DiagnosticDialog contestId={tid} student={card} onClose={vi.fn()} />);
    await screen.findByText(/编码失败/);
    await userEvent.click(screen.getByRole('button', { name: '采集新报告' }));
    await screen.findByText('客户端已受理，等待报告');
    expect(screen.queryByText('已收到诊断报告')).toBeNull();
    expect(calls.at(-1)).toMatchObject({ action: 'collect', bindingEpoch: 4 });
    state = 'no_data';
    await userEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    await screen.findByText(/未采集到数据/);
    state = 'received';
    await userEvent.click(screen.getByRole('button', { name: '刷新状态' }));
    await screen.findByText('已收到诊断报告');
    expect(calls.filter((c) => c.action === 'collect')).toHaveLength(1);
    view.unmount();
  });

  it('shows a dated queue count and distinguishes a missing inventory from a known zero', async () => {
    wire(() => ({
      state: 'received',
      faults: [{ ...fault, queued: null, queuedAt: null }],
      summary: { ...fault, trigger: 'manual', errorCode: 'ok', queued: 0 },
    }));
    render(<DiagnosticDialog contestId={tid} student={card} onClose={vi.fn()} />);
    await screen.findByText('待传数量未知');
    screen.getByText(/待传 0 条 · 上报于/);
  });

  it('warns before a reboot and keeps the earlier review window visible after a disk reset', () => {
    const evidence = { pending: 9, oldestAt: observed, gapCount: 2, reportedAt: observed, lowSpace: true,
      reviewSince: observed, reviewUntil: '2026-11-19T05:31:00.000Z' };
    const view = render(<EvidenceSummary evidence={evidence} />);
    screen.getByText(/暂缓重启/);
    screen.getByText(/上次上报/);
    screen.getByText(/最早待传/);
    view.rerender(<EvidenceSummary evidence={{ ...evidence, pending: 0, oldestAt: null, lowSpace: false }} />);
    screen.getByText(/待核时段/);
    screen.getByText(/已知缺口 2/);
    expect(view.container.textContent).not.toMatch(/已补齐|已完成|暂缓重启/);
  });
});

describe('persistent notice expiry guard on retry (T12-D-05)', () => {
  it('stops retry with expiry message instead of unknown-retry loop once expiresAt elapses', async () => {
    let fakeNow = Date.parse('2026-11-19T08:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    const expiryDate = new Date(fakeNow + 60_000);
    const expiryLocal = `${expiryDate.getFullYear()}-${String(expiryDate.getMonth() + 1).padStart(2, '0')}-${String(expiryDate.getDate()).padStart(2, '0')}T${String(expiryDate.getHours()).padStart(2, '0')}:${String(expiryDate.getMinutes()).padStart(2, '0')}`;
    const calls = wire(() => {
      throw new TypeError('offline');
    });
    const user = userEvent.setup();
    try {
      render(<SendMessageDialog {...props} />);
      fireEvent.change(screen.getByPlaceholderText('发送给学生的消息内容…'), { target: { value: '持续提醒内容' } });
      await user.click(screen.getByRole('checkbox', { name: '持续有效' }));
      fireEvent.change(screen.getByLabelText('有效至'), { target: { value: expiryLocal } });
      await user.click(screen.getByRole('button', { name: '发送给全员 12 人' }));

      await screen.findByText('发送结果待核，请先核对本条通知。');
      expect(calls).toHaveLength(1);

      fakeNow += 120_000;
      await user.click(screen.getByRole('button', { name: '沿用原编号重试' }));

      expect(await screen.findByText('通知已过有效期。')).toBeVisible();
      expect(screen.queryByText('发送结果待核，请先核对本条通知。')).toBeNull();
      expect(screen.getByRole('button', { name: '沿用原编号重试' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '核对发送结果' })).toBeEnabled();
      expect(calls).toHaveLength(1);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
