import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { SendCommandInput, SendCommandOutcome } from '../src/hooks/use-proctor-commands.ts';
import type { VigilStudentCard, VigilStudentEvent, VigilStudentStatus } from '../src/lib/vigil-api.ts';
import { ConfirmActionDialog } from '../src/pages/vigil/confirm-action-dialog.tsx';
import { EventDetailDialog, ScreenshotLightbox } from '../src/pages/vigil/event-detail-dialog.tsx';
import { ScreenPromptDialog } from '../src/pages/vigil/send-message-dialog.tsx';
import { StatusPill, statusLabel, StudentCard } from '../src/pages/vigil/student-card.tsx';
import { normalizeVigilTimestamp, parseVigilTimestamp, VigilDateTime } from '../src/pages/vigil/timestamp.tsx';

/* ─── Fixtures ─────────────────────────────────────────────────────────── */

function makeStudent(overrides: Partial<VigilStudentCard> = {}): VigilStudentCard {
  return {
    machineId: 'a1b2c3d4e5f6',
    examSessionId: 'sess-1', bindingEpoch: 3,
    uid: 42,
    name: '张三',
    studentId: '20231001',
    status: 'online',
    eventCount: 0,
    examSeconds: 47 * 60,
    recentScreenshotUrl: null,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<VigilStudentEvent> = {}): VigilStudentEvent {
  return {
    eventId: 'ev-1',
    machineId: 'a1b2c3d4e5f6',
    type: 'usb_storage_changed',
    severity: 'warning',
    summary: '检测到 USB 存储设备插入',
    payload: { device: 'Kingston DataTraveler' },
    count: 1,
    firstTs: '2026-07-01 03:00:00',
    lastTs: '2026-07-01 03:05:00',
    ts: '2026-07-01 03:05:00',
    screenshotId: null,
    ...overrides,
  };
}

type SendCommandFn = (input: SendCommandInput) => Promise<SendCommandOutcome>;

function makeSendCommand(outcome: SendCommandOutcome = { pushed: 1, result: null }) {
  return vi.fn<SendCommandFn>().mockResolvedValue(outcome);
}

/* ─── timestamp.tsx ────────────────────────────────────────────────────── */

describe('normalizeVigilTimestamp', () => {
  it('marks naive datetime strings as utc', () => {
    expect(normalizeVigilTimestamp('2026-07-01 03:00:00')).to.equal('2026-07-01T03:00:00Z');
    expect(normalizeVigilTimestamp('2026-07-01T03:00:00')).to.equal('2026-07-01T03:00:00Z');
    expect(normalizeVigilTimestamp('  2026-07-01 03:00:00  ')).to.equal('2026-07-01T03:00:00Z');
  });

  it('leaves already-zoned strings untouched', () => {
    expect(normalizeVigilTimestamp('2026-07-01T03:00:00Z')).to.equal('2026-07-01T03:00:00Z');
    expect(normalizeVigilTimestamp('2026-07-01T03:00:00z')).to.equal('2026-07-01T03:00:00z');
    expect(normalizeVigilTimestamp('2026-07-01T03:00:00+08:00')).to.equal('2026-07-01T03:00:00+08:00');
    expect(normalizeVigilTimestamp('2026-07-01 03:00:00-0500')).to.equal('2026-07-01 03:00:00-0500');
  });

  it('passes through non-strings, blanks and date-only values', () => {
    const d = new Date(1_234_567_890);
    expect(normalizeVigilTimestamp(d)).to.equal(d);
    expect(normalizeVigilTimestamp(1_234_567_890)).to.equal(1_234_567_890);
    expect(normalizeVigilTimestamp(null)).to.equal(null);
    expect(normalizeVigilTimestamp('')).to.equal('');
    expect(normalizeVigilTimestamp('   ')).to.equal('   ');
    expect(normalizeVigilTimestamp('2026-07-01')).to.equal('2026-07-01');
  });
});

describe('parseVigilTimestamp', () => {
  it('parses naive vigil strings as utc instants', () => {
    const d = parseVigilTimestamp('2026-07-01 03:00:00');
    expect(d).to.be.instanceOf(Date);
    expect(d!.getTime()).to.equal(Date.UTC(2026, 6, 1, 3, 0, 0));
  });

  it('passes date instances through unchanged', () => {
    const d = new Date(123_000);
    expect(parseVigilTimestamp(d)).to.equal(d);
  });

  it('returns null for unparseable input', () => {
    expect(parseVigilTimestamp('not-a-date')).to.equal(null);
    expect(parseVigilTimestamp(undefined)).to.equal(null);
    expect(parseVigilTimestamp(new Date(Number.NaN))).to.equal(null);
  });

  it('coerces null to the epoch (documents current behavior)', () => {
    // `new Date(null)` coerces to 0 rather than NaN, so the guard never
    // fires. Arguably a bug — callers passing null get 1970-01-01 instead of
    // null — kept as-is and pinned here so a fix is a deliberate change.
    expect(parseVigilTimestamp(null)!.getTime()).to.equal(0);
  });
});

describe('the VigilDateTime wrapper', () => {
  it('renders a naive vigil timestamp as a utc instant shifted to cst', () => {
    const { container } = render(<VigilDateTime value="2026-07-01 03:00:00" mode="datetime-sec" />);
    const time = container.querySelector('time')!;
    expect(time.getAttribute('datetime')).to.equal('2026-07-01T03:00:00.000Z');
    // Display is locked to UTC+8 → naive-UTC 03:00 renders as 11:00.
    expect(time.textContent).to.equal('2026-07-01 11:00:00');
  });

  it('does not double-shift an explicitly zoned timestamp', () => {
    const { container } = render(<VigilDateTime value="2026-07-01T03:00:00+08:00" mode="datetime-sec" />);
    const time = container.querySelector('time')!;
    expect(time.getAttribute('datetime')).to.equal('2026-06-30T19:00:00.000Z');
    expect(time.textContent).to.equal('2026-07-01 03:00:00');
  });

  it('falls back for unparseable values', () => {
    const { container } = render(<VigilDateTime value="garbage" fallback="无数据" />);
    expect(container.querySelector('time')!.textContent).to.equal('无数据');
  });
});

/* ─── student-card.tsx ─────────────────────────────────────────────────── */

describe('statusLabel', () => {
  it('maps every status token to its chinese label', () => {
    const expected: Record<VigilStudentStatus, string> = {
      online: '在线',
      anomaly: '异常',
      offline: '离线',
      disconnected: '未连接',
      locked: '已锁屏',
      ended: '已结束',
    };
    for (const [status, label] of Object.entries(expected)) {
      expect(statusLabel(status as VigilStudentStatus)).to.equal(label);
    }
  });
});

describe('the StatusPill badge', () => {
  it('renders the translated status text', () => {
    render(<StatusPill status="locked" />);
    expect(screen.getByText('已锁屏')).to.not.equal(null);
  });
});

describe('the StudentCard tile', () => {
  it('distinguishes upload backlog and gaps from anomaly counts', () => {
    const observed = '2026-11-19T04:30:00.000Z';
    const student = makeStudent({ eventCount: 0, evidence: {
      pending: 7, oldestAt: observed, reportedAt: observed, gapCount: 1, lowSpace: true, reviewSince: null, reviewUntil: null,
    } });
    render(<StudentCard student={student} onClick={vi.fn()} onDoubleClick={vi.fn()} />);
    screen.getByText(/待传 7/);
    screen.getByText(/缺口 1/);
    screen.getByText(/空间不足/);
    expect(screen.queryByText(/异常/)).toBeNull();
  });

  it('renders identity, machine short hash, exam time and anomaly count', () => {
    render(
      <StudentCard
        student={makeStudent({ status: 'anomaly', eventCount: 2 })}
        onClick={vi.fn()}
        onDoubleClick={vi.fn()}
      />,
    );
    expect(screen.getByText('张三')).to.not.equal(null);
    expect(screen.getByText('20231001 · #A1B2C3')).to.not.equal(null);
    expect(screen.getByText('47min')).to.not.equal(null);
    expect(screen.getByText('2 异常')).to.not.equal(null);
    expect(screen.getByText('异常')).to.not.equal(null); // status pill
  });

  it('formats exam durations over an hour as h/m', () => {
    render(<StudentCard student={makeStudent({ examSeconds: 3720 })} onClick={vi.fn()} onDoubleClick={vi.fn()} />);
    expect(screen.getByText('1h2m')).to.not.equal(null);
  });

  it('shows an em dash for a missing student id and hides the anomaly badge at zero events', () => {
    render(
      <StudentCard
        student={makeStudent({ studentId: undefined, eventCount: 0 })}
        onClick={vi.fn()}
        onDoubleClick={vi.fn()}
      />,
    );
    expect(screen.getByText('— · #A1B2C3')).to.not.equal(null);
    expect(screen.queryByText(/异常$/)).to.equal(null);
  });

  it('renders a placeholder instead of an img when no screenshot exists', () => {
    const { container } = render(<StudentCard student={makeStudent()} onClick={vi.fn()} onDoubleClick={vi.fn()} />);
    expect(container.querySelector('img')).to.equal(null);
  });

  it('keeps relative and absolute thumbnail urls verbatim when no vigil base url is cached', () => {
    render(
      <StudentCard
        student={makeStudent({ recentScreenshotUrl: '/api/screenshots/s1/thumbnail' })}
        onClick={vi.fn()}
        onDoubleClick={vi.fn()}
      />,
    );
    expect(screen.getByAltText('张三 截屏').getAttribute('src')).to.equal('/api/screenshots/s1/thumbnail');

    render(
      <StudentCard
        student={makeStudent({ name: '李四', recentScreenshotUrl: 'https://cdn.example/x.png' })}
        onClick={vi.fn()}
        onDoubleClick={vi.fn()}
      />,
    );
    expect(screen.getByAltText('李四 截屏').getAttribute('src')).to.equal('https://cdn.example/x.png');
  });

  it('fires onClick for a single click and onDoubleClick for a double click', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    const onDoubleClick = vi.fn();
    render(<StudentCard student={makeStudent()} onClick={onClick} onDoubleClick={onDoubleClick} />);
    const card = screen.getByRole('button');

    await user.click(card);
    expect(onClick.mock.calls.length).to.equal(1);
    expect(onDoubleClick.mock.calls.length).to.equal(0);

    await user.dblClick(card);
    expect(onDoubleClick.mock.calls.length).to.equal(1);
  });
});

/* ─── confirm-action-dialog.tsx ────────────────────────────────────────── */

describe('the ConfirmActionDialog', () => {
  const baseProps = {
    open: true,
    title: '锁定屏幕？',
    description: '锁定后学生无法继续答题',
    confirmLabel: '确认锁屏',
  };

  it('renders title, description and the optional reason field', () => {
    render(<ConfirmActionDialog {...baseProps} onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByText('锁定屏幕？')).to.not.equal(null);
    expect(screen.getByText('锁定后学生无法继续答题')).to.not.equal(null);
    expect(screen.getByText('原因（可选）')).to.not.equal(null);
    expect(screen.getByPlaceholderText('（可选）写入审计日志')).to.not.equal(null);
  });

  it('renders nothing while closed', () => {
    render(<ConfirmActionDialog {...baseProps} open={false} onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.queryByText('锁定屏幕？')).to.equal(null);
  });

  it('omits the reason textarea when requireReason is false', () => {
    render(<ConfirmActionDialog {...baseProps} requireReason={false} onOpenChange={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.queryByPlaceholderText('（可选）写入审计日志')).to.equal(null);
    expect(screen.queryByText('原因（可选）')).to.equal(null);
  });

  it('confirms with the trimmed reason and closes the dialog', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn<(reason: string) => void>();
    const onOpenChange = vi.fn();
    render(<ConfirmActionDialog {...baseProps} onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    await user.type(screen.getByPlaceholderText('（可选）写入审计日志'), '  怀疑切屏作弊  ');
    await user.click(screen.getByRole('button', { name: '确认锁屏' }));

    await waitFor(() => {
      expect(onConfirm.mock.calls).to.deep.equal([['怀疑切屏作弊']]);
      expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
    });
  });

  it('confirms with an empty reason when nothing is typed', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn<(reason: string) => void>();
    render(<ConfirmActionDialog {...baseProps} onOpenChange={vi.fn()} onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: '确认锁屏' }));
    await waitFor(() => {
      expect(onConfirm.mock.calls).to.deep.equal([['']]);
    });
  });

  it('cancels without invoking onConfirm', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(<ConfirmActionDialog {...baseProps} onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(onConfirm.mock.calls.length).to.equal(0);
    expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
  });

  it('closes on escape while idle', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(<ConfirmActionDialog {...baseProps} onOpenChange={onOpenChange} onConfirm={vi.fn()} />);

    await user.keyboard('{Escape}');
    expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
  });

  it('blocks dismissal while the confirm action is in flight', async () => {
    const user = userEvent.setup();
    let resolveConfirm!: () => void;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const onOpenChange = vi.fn();
    render(
      <ConfirmActionDialog
        {...baseProps}
        title="强制交卷？"
        confirmLabel="强制交卷"
        confirmVariant="destructive"
        onOpenChange={onOpenChange}
        onConfirm={onConfirm}
      />,
    );

    await user.click(screen.getByRole('button', { name: '强制交卷' }));
    expect(screen.getByRole('button', { name: '强制交卷' })).to.have.property('disabled', true);
    expect(screen.getByRole('button', { name: '取消' })).to.have.property('disabled', true);

    await user.keyboard('{Escape}');
    expect(onOpenChange.mock.calls.length).to.equal(0);

    resolveConfirm();
    await waitFor(() => {
      expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
    });
  });

  it('stays open and re-enables the buttons when onConfirm rejects', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn().mockRejectedValue(new Error('vigil offline'));
    const onOpenChange = vi.fn();
    render(<ConfirmActionDialog {...baseProps} onOpenChange={onOpenChange} onConfirm={onConfirm} />);

    await user.click(screen.getByRole('button', { name: '确认锁屏' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认锁屏' })).to.have.property('disabled', false);
    });
    expect(onOpenChange.mock.calls.length).to.equal(0);
    expect(screen.getByText('锁定屏幕？')).to.not.equal(null);
  });
});

/* ─── event-detail-dialog.tsx ──────────────────────────────────────────── */

describe('the EventDetailDialog', () => {
  it('renders nothing when no event is selected', () => {
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={null} />);
    expect(screen.queryByText('行为详情')).to.equal(null);
  });

  it('renders translated type, severity, summary, payload and utc-normalized time', () => {
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent()} />);
    // Type label appears in the title and the metadata grid.
    expect(screen.getAllByText('USB 存储设备插拔').length).to.equal(2);
    expect(screen.getByText('警告')).to.not.equal(null);
    expect(screen.getByText('检测到 USB 存储设备插入')).to.not.equal(null);
    expect(document.body.textContent).to.include('Kingston DataTraveler');
    // Naive vigil ts must be interpreted as UTC, not local time.
    expect(document.body.querySelector('time[datetime="2026-07-01T03:05:00.000Z"]')).to.not.equal(null);
    // Single occurrence → no aggregation window row.
    expect(screen.queryByText(/聚合时间窗/)).to.equal(null);
  });

  it('humanises unknown event types instead of throwing', () => {
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent({ type: 'foo.bar_baz' })} />);
    expect(screen.getAllByText('foo bar baz').length).to.equal(2);
    expect(screen.getByText('foo.bar_baz')).to.not.equal(null); // raw token kept for grepping
  });

  it('shows the aggregation count and time window for grouped events', () => {
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent({ count: 3 })} />);
    expect(screen.getByText('3（聚合）')).to.not.equal(null);
    expect(screen.getByText(/聚合时间窗/)).to.not.equal(null);
  });

  it('shows an empty state when the event has no screenshot', () => {
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent()} />);
    expect(screen.getByText('此事件未关联截屏')).to.not.equal(null);
    expect(document.body.querySelector('img')).to.equal(null);
  });

  it('opens a fullscreen lightbox when the screenshot thumbnail is clicked', async () => {
    const user = userEvent.setup();
    render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent({ screenshotId: 'shot-1' })} />);

    const thumb = screen.getByAltText('截屏 shot-1');
    expect(thumb.getAttribute('src')).to.equal('/api/screenshots/shot-1/thumbnail');

    await user.click(screen.getByRole('button', { name: '截屏 shot-1' }));
    const srcs = screen.getAllByAltText('截屏 shot-1').map((el) => el.getAttribute('src'));
    expect(srcs).to.include('/api/screenshots/shot-1/image');
  });

  it('maps both legacy warning/error and canonical medium/high/critical severities with consistent tones', () => {
    const cases: Array<{ severity: VigilStudentEvent['severity']; label: string; toneClass: string }> = [
      { severity: 'info', label: '提示', toneClass: 'bg-surface-active' },
      { severity: 'warning', label: '警告', toneClass: 'bg-warning-soft' },
      { severity: 'medium', label: '中', toneClass: 'bg-warning-soft' },
      { severity: 'error', label: '错误', toneClass: 'bg-orange-soft' },
      { severity: 'high', label: '高', toneClass: 'bg-orange-soft' },
      { severity: 'critical', label: '严重', toneClass: 'bg-danger-soft' },
    ];
    for (const { severity, label, toneClass } of cases) {
      const { unmount } = render(<EventDetailDialog open onOpenChange={vi.fn()} event={makeEvent({ severity })} />);
      const badge = screen.getByText(label);
      expect(badge.className).to.include(toneClass);
      unmount();
    }
  });
});

describe('the ScreenshotLightbox', () => {
  it('closes on backdrop click but not when clicking the image area', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ScreenshotLightbox screenshotId="shot-9" onClose={onClose} />);

    // The content pane stops propagation so the image itself is not a dismiss target.
    await user.click(screen.getByAltText('截屏 shot-9'));
    expect(onClose.mock.calls.length).to.equal(0);

    // The header bubbles up to the backdrop handler.
    await user.click(screen.getByText('shot-9'));
    expect(onClose.mock.calls.length).to.equal(1);
  });
});

/* ─── send-message-dialog.tsx ──────────────────────────────────────────── */

describe('the ScreenPromptDialog', () => {
  const bodyBox = () => screen.getByPlaceholderText('发送给学生的消息内容…') as HTMLTextAreaElement;

  it('fixes the audience to the student and hides audience radios in single mode', () => {
    render(<ScreenPromptDialog open onOpenChange={vi.fn()} student={makeStudent()} sendCommand={makeSendCommand()} />);
    expect(screen.getByText('向 张三 发送消息')).to.not.equal(null);
    expect(screen.getByText('张三 20231001')).to.not.equal(null);
    expect(screen.queryByRole('radio', { name: /全员/ })).to.equal(null);
    // Empty body → submit disabled.
    expect(screen.getByRole('button', { name: '发送' })).to.have.property('disabled', true);
  });

  it('sends a single-target show_message with defaults and closes', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand();
    const onOpenChange = vi.fn();
    render(<ScreenPromptDialog open onOpenChange={onOpenChange} student={makeStudent()} sendCommand={sendCommand} />);

    await user.type(bodyBox(), '请注意屏幕');
    expect(screen.getByText('5/500')).to.not.equal(null);
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(sendCommand.mock.calls.length).to.equal(1);
    });
    expect(sendCommand.mock.calls[0][0]).to.deep.equal({
      targetMachineId: 'a1b2c3d4e5f6',
      expectedSessionId: 'sess-1', bindingEpoch: 3,
      command: 'show_message',
      payload: { severity: 'info', title: '', body: '请注意屏幕' },
      reason: undefined,
    });
    await waitFor(() => {
      expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
    });
  });

  it('carries severity, trimmed title and audit reason into the payload', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand();
    render(<ScreenPromptDialog open onOpenChange={vi.fn()} student={makeStudent()} sendCommand={sendCommand} />);

    await user.click(screen.getByRole('radio', { name: /通知/ }));
    await user.type(screen.getByPlaceholderText('例如：监考通知'), '  监考通知  ');
    await user.type(bodyBox(), '距离结束还有 10 分钟');
    await user.type(screen.getByPlaceholderText('例如：例行提醒考试纪律'), '例行提醒');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(sendCommand.mock.calls.length).to.equal(1);
    });
    expect(sendCommand.mock.calls[0][0]).to.deep.equal({
      targetMachineId: 'a1b2c3d4e5f6',
      expectedSessionId: 'sess-1', bindingEpoch: 3,
      command: 'show_message',
      payload: { severity: 'warning', title: '监考通知', body: '距离结束还有 10 分钟' },
      reason: '例行提醒',
    });
  });

  it('single-target critical messages need no extra confirmation checkbox', async () => {
    const user = userEvent.setup();
    render(<ScreenPromptDialog open onOpenChange={vi.fn()} student={makeStudent()} sendCommand={makeSendCommand()} />);

    await user.click(screen.getByRole('radio', { name: /强制/ }));
    await user.type(bodyBox(), '立即停止操作');
    expect(screen.queryByRole('checkbox')).to.equal(null);
    expect(screen.getByRole('button', { name: '发送' })).to.have.property('disabled', false);
  });

  it('labels group audiences with counters and sends an audience filter', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 2, result: null });
    const onOpenChange = vi.fn();
    render(
      <ScreenPromptDialog
        open
        onOpenChange={onOpenChange}
        audienceCounts={{ all: 30, online: 25, anomaly: 2 }}
        sendCommand={sendCommand}
      />,
    );

    expect(screen.getByText('群发消息')).to.not.equal(null);
    expect((screen.getByRole('radio', { name: '全员 30 人' }) as HTMLInputElement).checked).to.equal(true);
    expect(screen.getByRole('radio', { name: '仅在线 25 人' })).to.not.equal(null);

    await user.click(screen.getByRole('radio', { name: '仅异常 2 人' }));
    await user.type(bodyBox(), '回到考试界面');
    // Button label strips the 仅 prefix.
    await user.click(screen.getByRole('button', { name: '发送给异常 2 人' }));

    await waitFor(() => {
      expect(sendCommand.mock.calls.length).to.equal(1);
    });
    expect(sendCommand.mock.calls[0][0]).to.deep.equal({
      audienceFilter: 'anomaly',
      command: 'show_message',
      payload: { severity: 'info', title: '', body: '回到考试界面' },
      reason: undefined,
    });
    await waitFor(() => {
      expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
    });
  });

  it('retries only missed dispatches with the original message and closes when all are reached', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 1, result: null });
    sendCommand.mockResolvedValueOnce({ pushed: 2, result: null, retryCommandIds: ['unreached'] });
    const onOpenChange = vi.fn();
    render(<ScreenPromptDialog open onOpenChange={onOpenChange} audienceCounts={{ all: 3, online: 2, anomaly: 1 }} sendCommand={sendCommand} />);
    await user.type(bodyBox(), '还有十分钟');
    await user.click(screen.getByRole('button', { name: '发送给全员 3 人' }));
    const retry = await screen.findByRole('button', { name: '仅重试未推送的 1 人' });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(bodyBox()).toBeDisabled();
    await user.click(retry);
    expect(sendCommand).toHaveBeenNthCalledWith(2, {
      retryCommandIds: ['unreached'],
      command: 'show_message',
      payload: { severity: 'info', title: '', body: '还有十分钟' },
      reason: undefined,
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('preserves the text and blocks a second click after a lost response', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 0, result: null, unconfirmed: true });
    render(<ScreenPromptDialog open onOpenChange={vi.fn()} audienceCounts={{ all: 3, online: 2, anomaly: 1 }} sendCommand={sendCommand} />);
    await user.type(bodyBox(), '还有十分钟');
    await user.click(screen.getByRole('button', { name: '发送给全员 3 人' }));
    expect(await screen.findByText(/推送结果未知/)).toBeInTheDocument();
    expect(bodyBox()).toHaveValue('还有十分钟');
    const submit = screen.getByRole('button', { name: '发送给全员 3 人' });
    expect(submit).toBeDisabled();
    await user.click(submit);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it('requires the explicit acknowledgement before a critical group send', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 30, result: null });
    render(<ScreenPromptDialog open onOpenChange={vi.fn()} audienceCounts={{ all: 30, online: 25, anomaly: 2 }} sendCommand={sendCommand} />);

    await user.click(screen.getByRole('radio', { name: /强制/ }));
    await user.type(bodyBox(), '全体注意：立即停止作答');

    // Body filled but acknowledgement missing → still disabled.
    expect(screen.getByRole('button', { name: '发送给全员 30 人' })).to.have.property('disabled', true);

    await user.click(screen.getByRole('checkbox'));
    const submit = screen.getByRole('button', { name: '发送给全员 30 人' });
    expect(submit).to.have.property('disabled', false);
    await user.click(submit);

    await waitFor(() => {
      expect(sendCommand.mock.calls.length).to.equal(1);
    });
    expect(sendCommand.mock.calls[0][0]).to.deep.equal({
      audienceFilter: 'all',
      command: 'show_message',
      payload: { severity: 'critical', title: '', body: '全体注意：立即停止作答' },
      reason: undefined,
    });
  });

  it('cancels without sending', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand();
    const onOpenChange = vi.fn();
    render(<ScreenPromptDialog open onOpenChange={onOpenChange} student={makeStudent()} sendCommand={sendCommand} />);

    await user.type(bodyBox(), '不发了');
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(sendCommand.mock.calls.length).to.equal(0);
    expect(onOpenChange.mock.calls).to.deep.equal([[false]]);
  });

  it('stays open when sendCommand rejects', async () => {
    const user = userEvent.setup();
    const sendCommand = vi.fn<SendCommandFn>().mockRejectedValue(new Error('vigil offline'));
    const onOpenChange = vi.fn();
    render(<ScreenPromptDialog open onOpenChange={onOpenChange} student={makeStudent()} sendCommand={sendCommand} />);

    await user.type(bodyBox(), '请注意屏幕');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(sendCommand.mock.calls.length).to.equal(1);
    });
    expect(onOpenChange.mock.calls.length).to.equal(0);
    expect(screen.getByText('向 张三 发送消息')).to.not.equal(null);
  });

  it('preserves the message when no clients were reached and disables an empty audience', async () => {
    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 0, result: null });
    render(
      <ScreenPromptDialog
        open
        onOpenChange={onOpenChange}
        sendCommand={sendCommand}
        audienceCounts={{ all: 3, online: 0, anomaly: 0 }}
      />,
    );
    await user.type(bodyBox(), '注意时间');
    await user.click(screen.getByRole('radio', { name: '仅在线 0 人' }));
    expect(screen.getByRole('button', { name: '发送给在线 0 人' })).toBeDisabled();
    await user.click(screen.getByRole('radio', { name: '全员 3 人' }));
    await user.click(screen.getByRole('button', { name: '发送给全员 3 人' }));
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(bodyBox()).toHaveValue('注意时间');
  });

  it('resets the form each time the dialog reopens', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand();
    function MessageForm() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>重新打开</button>
          <ScreenPromptDialog open={open} onOpenChange={setOpen} student={makeStudent()} sendCommand={sendCommand} />
        </>
      );
    }
    render(<MessageForm />);

    await user.click(screen.getByRole('radio', { name: /强制/ }));
    await user.type(bodyBox(), '第一条消息');

    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(await screen.findByRole('button', { name: '重新打开' }));

    expect(bodyBox().value).to.equal('');
    expect((screen.getByRole('radio', { name: /提醒/ }) as HTMLInputElement).checked).to.equal(true);
    expect(screen.getByRole('button', { name: '发送' })).to.have.property('disabled', true);
  });

  it('disables critical severity for a locked student with explanation and falls back if locked live', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand();
    const { rerender } = render(
      <ScreenPromptDialog open onOpenChange={vi.fn()} student={makeStudent({ status: 'locked', lockedAt: '2026-07-01T03:00:00Z' })} sendCommand={sendCommand} />,
    );

    expect(screen.getByText(/该生当前已锁屏.*已禁用「强制 \(全屏\)」/)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /强制/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /通知/ })).toBeEnabled();

    await user.click(screen.getByRole('radio', { name: /通知/ }));
    await user.type(bodyBox(), '请举手示意监考员');
    await user.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(sendCommand).toHaveBeenCalledTimes(1));
    expect(sendCommand.mock.calls[0][0].payload).toEqual({ severity: 'warning', title: '', body: '请举手示意监考员' });

    // Unlocked student selects critical, then gets locked while dialog stays open → auto-falls back to warning.
    const online = makeStudent({ status: 'online' });
    rerender(<ScreenPromptDialog open onOpenChange={vi.fn()} student={online} sendCommand={sendCommand} />);
    await user.click(screen.getByRole('radio', { name: /强制/ }));
    expect((screen.getByRole('radio', { name: /强制/ }) as HTMLInputElement).checked).toBe(true);

    rerender(
      <ScreenPromptDialog open onOpenChange={vi.fn()} student={makeStudent({ status: 'locked', lockedAt: '2026-07-01T03:01:00Z' })} sendCommand={sendCommand} />,
    );
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: /强制/ })).toBeDisabled();
      expect((screen.getByRole('radio', { name: /通知/ }) as HTMLInputElement).checked).toBe(true);
    });
  });

  it('shows pending-confirmation copy distinct from unconfirmed timeout when modal message awaits student click', async () => {
    const user = userEvent.setup();
    const sendCommand = makeSendCommand({ pushed: 1, pendingAck: true, result: null });
    const onOpenChange = vi.fn();
    render(<ScreenPromptDialog open onOpenChange={onOpenChange} student={makeStudent()} sendCommand={sendCommand} />);

    await user.click(screen.getByRole('radio', { name: /通知/ }));
    await user.type(bodyBox(), '请立即关闭无关窗口');
    await user.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText(/已送达终端，等待考生点击确认/)).toBeInTheDocument();
    expect(screen.queryByText(/推送结果未知/)).toBeNull();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '知道了' })).toBeEnabled();
  });
});

describe('studentCard control badges and StudentDetailSheet shared exam control (ROOM.3)', () => {
  it('renders pause, seat, personal extension, and sync warning badges on StudentCard without claiming clientConfirmed', () => {
    render(
      <StudentCard
        student={makeStudent({
          seatLabel: 'A12',
          answerPaused: true,
          baseEndAt: '2026-12-25T03:00:00.000Z',
          personalEndAt: '2026-12-25T03:20:00.000Z',
          deadlineSyncStatus: 'failed',
          clientConfirmed: false,
        })}
        onClick={vi.fn()}
        onDoubleClick={vi.fn()}
      />,
    );
    expect(screen.getByText('已暂停')).toBeInTheDocument();
    expect(screen.getByText(/A12/)).toBeInTheDocument();
    expect(screen.getByText('已延时')).toBeInTheDocument();
    expect(screen.getByText('同步失败')).toBeInTheDocument();
  });

  it('mounts shared StudentAnswerControlPanel in StudentDetailSheet with locked expectedSessionId and blocks on same-machine session swap (A41)', async () => {
    const { BootstrapProvider } = await import('@/lib/bootstrap');
    const { StudentDetailSheet } = await import('../src/pages/vigil/student-detail-sheet.tsx');
    const postedBodies: Array<Record<string, unknown>> = [];
    const snapshot = {
      domainId: 'system',
      tid: '64b7c3a2e4b0f96d1a2c3d88',
      uid: 42,
      firstEnteredAt: '2026-12-25T02:00:00.000Z',
      paused: false,
      pausedAt: null,
      pausedBy: null,
      controlVersion: 1,
      networkWait: { waiting: false, reason: 'none', obscurePaper: false, oldEndpointReleasePending: false },
      vigilSync: {
        syncStatus: 'synced',
        stage: 'synced',
        expectedControlVersion: 1,
        sessionId: 'sess-1',
        machineId: 'a1b2c3d4e5f6',
        clientConfirmed: false,
        deliveryState: 'session_updated',
        conflictDetail: null,
        errorReason: null,
        httpStatus: 200,
        updatedAt: '2026-12-25T02:05:00.000Z',
      },
      entryStage: 'answering',
      roundNo: 1,
      roundState: 'open',
      closeReason: null,
      timeSnapshot: {
        serverNow: '2026-12-25T02:10:00.000Z',
        contestEndAt: '2026-12-25T03:00:00.000Z',
        postExamBufferMs: 1_800_000,
        contestBufferEndAt: '2026-12-25T03:30:00.000Z',
        baseDeadline: '2026-12-25T03:00:00.000Z',
        effectiveDeadline: '2026-12-25T03:00:00.000Z',
        browserUnlockAt: '2026-12-25T03:30:00.000Z',
        remainingMs: 3_000_000,
      },
      allowedActions: ['pause', 'extend_deadline'],
      feedbackFacts: {
        afterDeadlineFeedbackOpened: false,
        freePracticeOpened: false,
        answersOpened: false,
        objectiveNewFeedbackOpened: false,
        codeNewFeedbackOpened: false,
      },
      recentOps: [],
    };
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/api/admin/vigil/dashboard-token')) {
        return new Response(JSON.stringify({
          token: 'tk',
          vigilBaseUrl: 'http://vigil.example',
          vigilWsUrl: 'ws://vigil.example/ws',
          expiresAt: Date.now() + 3_600_000,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/events')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postedBodies.push(body);
        return new Response(JSON.stringify({
          ok: true,
          result: {
            ok: true,
            action: 'pause',
            operationId: body.operationId,
            appliedAt: '2026-12-25T02:11:00.000Z',
            controlVersion: 2,
            entryStage: 'answering',
            paused: true,
            roundNo: 1,
            closeReason: null,
            timeSnapshot: snapshot.timeSnapshot,
            allowedActions: ['resume', 'extend_deadline'],
          },
          vigilSync: snapshot.vigilSync,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const bootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh_CN',
      theme: 'light' as const,
      generatedAt: '2026-12-25T02:10:00.000Z',
      user: {
        id: 2, name: 'admin', mail: 'a@example.com', signedIn: true, theme: 'light' as const,
        viewLang: 'zh', unreadMessages: 0, rp: 0, bio: '', priv: -1, role: 'root',
        tfa: false, authn: false, pinnedDomains: [], canBrowseProblemBank: true,
      },
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: {} as never,
      udict: {},
      page: { templateName: 'admin_vigil_exam_detail.html', data: {} },
    };

    const user = userEvent.setup();
    const view = render(
      <BootstrapProvider bootstrap={bootstrap}>
        <StudentDetailSheet
          open
          onOpenChange={vi.fn()}
          contestId="64b7c3a2e4b0f96d1a2c3d88"
          student={makeStudent({ examSessionId: 'sess-1', uid: 42, bindingEpoch: 1 })}
          recordEnabled={false}
          examControlContext={{
            contestType: 'exam',
            contestDomainId: 'system',
            contestTitle: '期末机考',
            canApproveOpenException: true,
            canAdjustClientPerformance: true,
            canManageExamAnswers: true,
          }}
        />
      </BootstrapProvider>,
    );

    await user.click(await screen.findByRole('button', { name: '暂停作答' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0]?.expectedSessionId).toBe('sess-1');
    screen.getByRole('button', { name: '开卷检查与例外审批' });
    screen.getByRole('button', { name: '本机配置与复测' });

    // Same machine switches to another student/session -> blocks actions and warns proctor (A41)
    view.rerender(
      <BootstrapProvider bootstrap={bootstrap}>
        <StudentDetailSheet
          open
          onOpenChange={vi.fn()}
          contestId="64b7c3a2e4b0f96d1a2c3d88"
          student={makeStudent({ examSessionId: 'sess-2', uid: 99, bindingEpoch: 2, name: '换机后考生' })}
          recordEnabled={false}
          examControlContext={{
            contestType: 'exam',
            contestDomainId: 'system',
            contestTitle: '期末机考',
            canApproveOpenException: true,
            canAdjustClientPerformance: true,
            canManageExamAnswers: true,
          }}
        />
      </BootstrapProvider>,
    );

    expect(await screen.findByText(/目标考生或机位会话已变更/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '开卷检查与例外审批' })).toBeNull();
    expect(screen.queryByRole('button', { name: '本机配置与复测' })).toBeNull();
    vi.unstubAllGlobals();
  });

  it('preserves newer OJ /student-controls projection when a slower Vigil listContestStudents response resolves in AdminVigilExamDetailPage (P0 #113)', async () => {
    const { BootstrapProvider } = await import('@/lib/bootstrap');
    const { AdminVigilExamDetailPage } = await import('../src/pages/vigil/index.tsx');
    const { invalidateVigilTokenCache } = await import('../src/lib/vigil-api.ts');
    invalidateVigilTokenCache();

    let studentsFetchCount = 0;
    let resolveSecondStudentsList!: (res: Response) => void;
    let controlsCalls = 0;

    // Stub WebSocket so useVigilSocket connects cleanly without network errors
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }

      send() {}

      close() {}
    }
    vi.stubGlobal('WebSocket', FakeWebSocket);

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/admin/vigil/dashboard-token')) {
        return new Response(JSON.stringify({
          token: 'tk',
          vigilBaseUrl: 'http://vigil.example',
          vigilWsUrl: 'ws://vigil.example/ws',
          expiresAt: Date.now() + 3_600_000,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/approvals')) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/admin/vigil/media-node/status')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/admin/vigil/exams/exam-p0/student-controls')) {
        controlsCalls += 1;
        return new Response(JSON.stringify({
          examId: 'exam-p0',
          contestDomainId: 'system',
          contestType: 'exam',
          contestRule: 'exam',
          contestEndAt: '2026-12-25T03:00:00.000Z',
          entryMode: 'client_required',
          clientLoginBlockAfterMinutes: 30,
          canManageExamAnswers: true,
          seatRosterStatus: 'published',
          byUid: {
            42: {
              contestId: 'exam-p0',
              domainId: 'system',
              uid: 42,
              effectiveDeadlineAt: '2026-12-25T03:30:00.000Z',
              baseDeadlineAt: '2026-12-25T03:00:00.000Z',
              contestEndAt: '2026-12-25T03:00:00.000Z',
              browserUnlockAt: '2026-12-25T04:00:00.000Z',
              paused: true,
              controlVersion: 3,
              roundNo: 1,
              roundState: 'open',
              closeReason: null,
              entryStage: 'answering',
              clientFinished: false,
              seatLabel: 'A05',
              classroomName: '东楼 301',
              sourceSeatId: 's5',
              canEnterAfterContestEnd: true,
              vigilSync: {
                syncStatus: 'failed',
                stage: 'vigil_sync_failed',
                expectedControlVersion: 3,
                sessionId: 'sess-1',
                machineId: 'm1',
                clientConfirmed: false,
                deliveryState: null,
                conflictDetail: null,
                errorReason: 'vigil_offline',
                httpStatus: 503,
                updatedAt: '2026-12-25T02:10:00.000Z',
              },
            },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/proctor/contests/exam-p0/students')) {
        studentsFetchCount += 1;
        const stalePage = {
          page: 1,
          pageSize: 30,
          total: 1,
          counters: { online: 1, anomaly: 0, offline: 0, disconnected: 0, locked: 0, ended: 0, total: 1 },
          audienceCounts: { all: 1, online: 1, anomaly: 0 },
          items: [
            {
              machineId: 'm1',
              examSessionId: 'sess-1', bindingEpoch: 3,
              uid: 42,
              name: '张三',
              studentId: '2026001',
              status: 'online',
              eventCount: 0,
              examSeconds: 300,
              controlVersion: 2,
              answerPaused: false,
              personalEndAt: '2026-12-25T03:00:00.000Z',
              baseEndAt: '2026-12-25T03:00:00.000Z',
            },
          ],
        };
        if (studentsFetchCount === 1) {
          return new Response(JSON.stringify(stalePage), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Promise<Response>((resolve) => {
          resolveSecondStudentsList = resolve;
        });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const bootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh_CN',
      theme: 'light' as const,
      generatedAt: '2026-12-25T02:10:00.000Z',
      user: {
        id: 2, name: 'admin', mail: 'a@example.com', signedIn: true, theme: 'light' as const,
        viewLang: 'zh', unreadMessages: 0, rp: 0, bio: '', priv: -1, role: 'root',
        tfa: false, authn: false, pinnedDomains: [], canBrowseProblemBank: true,
      },
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: {
        home: '/', problems: '/p', contests: '/contest', homework: '/homework', training: '/training',
        ranking: '/ranking', discussions: '/discuss', domains: '/domains', messages: '/messages',
        login: '/login', register: '/register', logout: '/logout', settings: '/settings',
        security: '/security', files: '/files', records: '/records', domainDashboard: '/domain',
        domainPermission: '/domain/perm', manage: '/manage', status: '/status',
        problemDetail: '/p/:pid', contestDetail: '/contest/:tid', homeworkDetail: '/homework/:tid',
        trainingDetail: '/training/:tid', discussionDetail: '/discuss/:did',
        discussionNode: '/discuss/node/:node', userDetail: '/user/:uid', recordDetail: '/record/:rid',
      },
      udict: {},
      page: { templateName: 'admin_vigil_exam_detail.html', data: { examId: 'exam-p0', examTitle: '期末机考' } },
    };

    try {
      window.history.replaceState(null, '', '/admin/vigil/exams/exam-p0');
      render(
        <BootstrapProvider bootstrap={bootstrap}>
          <AdminVigilExamDetailPage />
        </BootstrapProvider>,
      );

      // Initial load merges OJ v3 projection onto Vigil card
      expect(await screen.findByText('已暂停')).toBeInTheDocument();
      expect(screen.getByText('已延时')).toBeInTheDocument();
      expect(screen.getByText('同步失败')).toBeInTheDocument();
      expect(controlsCalls).toBeGreaterThanOrEqual(1);

      // Trigger a reload (e.g. changing sort key triggers listContestStudents while OJ v3 is already cached)
      const user = userEvent.setup();
      await user.click(screen.getByRole('checkbox', { name: '在线' }));
      await waitFor(() => expect(studentsFetchCount).toBeGreaterThanOrEqual(2));

      // Resolve slower Vigil response with stale v2 (answerPaused: false, no vigilSync)
      resolveSecondStudentsList(new Response(JSON.stringify({
        page: 1,
        pageSize: 30,
        total: 1,
        counters: { online: 1, anomaly: 0, offline: 0, disconnected: 0, locked: 0, ended: 0, total: 1 },
        audienceCounts: { all: 1, online: 1, anomaly: 0 },
        items: [
          {
            machineId: 'm1',
            examSessionId: 'sess-1', bindingEpoch: 3,
            uid: 42,
            name: '张三',
            studentId: '2026001',
            status: 'online',
            eventCount: 0,
            examSeconds: 360,
            controlVersion: 2,
            answerPaused: false,
            personalEndAt: '2026-12-25T03:00:00.000Z',
            baseEndAt: '2026-12-25T03:00:00.000Z',
          },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

      // Wait for fresh examSeconds (6min vs 5min) to land on DOM, proving 2nd response was processed
      expect(await screen.findByText('6min')).toBeInTheDocument();
      // Newer OJ v3 control badges MUST NOT be wiped or rolled back to v2!
      expect(screen.getByText('已暂停')).toBeInTheDocument();
      expect(screen.getByText('已延时')).toBeInTheDocument();
      expect(screen.getByText('同步失败')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      invalidateVigilTokenCache();
    }
  });

  it('renders Chinese single-machine network lock badges on StudentCard with zero raw snake_case (LINK.3)', () => {
    const cases: Array<{ card: VigilStudentCard; expectedText: string; forbiddenRaw: string }> = [
      {
        card: makeStudent({
          networkWindowStatus: 'sent',
          networkClientConfirmed: false,
          networkWindowRevision: 1,
        }),
        expectedText: '等锁中',
        forbiddenRaw: 'not_sent',
      },
      {
        card: makeStudent({
          networkWindowStatus: 'failed',
          networkClientConfirmed: false,
          networkFailureReason: 'endpoint_offline',
        }),
        expectedText: '网络锁执行失败',
        forbiddenRaw: 'endpoint_offline',
      },
      {
        card: makeStudent({
          networkWindowStatus: 'applied',
          networkClientConfirmed: true,
          networkConfirmedLockUntil: '2026-12-28T02:20:00.000Z',
          oldEndpointReleasePending: true,
          oldEndpointPendingMachines: ['ep-12'],
        }),
        expectedText: '旧机等待解除',
        forbiddenRaw: 'awaiting_release',
      },
      {
        card: makeStudent({
          networkWindowStatus: 'capability_not_supported',
          networkClientConfirmed: false,
          networkFailureReason: 'capability_not_supported',
        }),
        expectedText: '旧客户端不支持',
        forbiddenRaw: 'capability_not_supported',
      },
    ];

    for (const item of cases) {
      const { container, unmount } = render(
        <StudentCard student={item.card} onClick={() => undefined} onDoubleClick={() => undefined} />,
      );
      expect(container.textContent).toContain(item.expectedText);
      expect(container.textContent).not.toContain(item.forbiddenRaw);
      unmount();
    }

    // Q11: Distinguish awaiting_release whose local hard cutoff already passed (still unconfirmed!)
    // from confirmed released state — never claim clientConfirmed when cutoff passed offline.
    const { container: cutoffContainer, unmount: unmountCutoff } = render(
      <StudentCard
        student={makeStudent({
          status: 'ended',
          endedReason: '已换机',
          networkWindowStatus: 'awaiting_release',
          networkClientConfirmed: false,
          networkConfirmedLockUntil: '2020-01-01T00:00:00.000Z',
        })}
        onClick={() => undefined}
        onDoubleClick={() => undefined}
      />,
    );
    expect(cutoffContainer.textContent).toContain('本机硬截止已到，未确认');
    expect(cutoffContainer.textContent).not.toContain('网络锁已解除');
    unmountCutoff();
  });

  it('translates LINK.3 approval endpoint errors to clean Chinese copy without raw JSON or snake_case (P2 #5)', async () => {
    const i18nMod = await import('../src/pages/vigil/i18n');
    const vigilApiMod = await import('../src/lib/vigil-api');
    const translate = (i18nMod as unknown as { translateApprovalActionError?: (err: unknown) => string }).translateApprovalActionError;
    expect(typeof translate).toBe('function');

    const samples: Array<{ err: unknown; expectContains: string; forbid: string }> = [
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a1/approve', 403, '{"detail":"endpoint_school_mismatch"}'),
        expectContains: '学校',
        forbid: 'endpoint_school_mismatch',
      },
      {
        err: new vigilApiMod.VigilHttpError(
          'POST',
          '/api/approvals/a2/approve',
          403,
          JSON.stringify({ detail: { reason: 'endpoint_seat_binding_required', message: '该备用机未绑定有效座位，不能作为本场考试的换机终端。' } }),
        ),
        expectContains: '未绑定有效座位',
        forbid: '{"detail"',
      },
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a3/approve', 403, '{"detail":"endpoint_not_registered"}'),
        expectContains: '登记',
        forbid: 'endpoint_not_registered',
      },
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a4/approve', 503, '{"detail":"endpoint_eligibility_unavailable"}'),
        expectContains: '核验',
        forbid: 'endpoint_eligibility_unavailable',
      },
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a5/approve', 403, '{"detail":"exam_network_execution_ambiguous"}'),
        expectContains: '冲突',
        forbid: 'exam_network_execution_ambiguous',
      },
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a6/approve', 409, '{"detail":"contest_ended"}'),
        expectContains: '已过',
        forbid: 'contest_ended',
      },
      {
        err: new vigilApiMod.VigilHttpError('POST', '/api/approvals/a7/approve', 409, '{"detail":"takeover_target_changed"}'),
        expectContains: '会话',
        forbid: 'takeover_target_changed',
      },
    ];

    for (const sample of samples) {
      const text = translate!(sample.err);
      expect(text).toContain(sample.expectContains);
      expect(text).not.toContain(sample.forbid);
      expect(text).not.toContain('{');
    }
  });

  it('shows unsupported activity message in AdminVigilExamDetailPage -> StudentDetailSheet when examControlSupported is false (T05-D-06)', async () => {
    const { BootstrapProvider } = await import('@/lib/bootstrap');
    const { AdminVigilExamDetailPage } = await import('../src/pages/vigil/index.tsx');
    const { invalidateVigilTokenCache } = await import('../src/lib/vigil-api.ts');
    invalidateVigilTokenCache();

    const bootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh_CN',
      theme: 'light' as const,
      generatedAt: '2026-12-25T02:10:00.000Z',
      user: {
        id: 2, name: 'admin', mail: 'a@example.com', signedIn: true, theme: 'light' as const,
        viewLang: 'zh', unreadMessages: 0, rp: 0, bio: '', priv: -1, role: 'root',
        tfa: false, authn: false, pinnedDomains: [], canBrowseProblemBank: true,
      },
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: {
        home: '/', problems: '/p', contests: '/contest', homework: '/homework', training: '/training',
        ranking: '/ranking', discussions: '/discuss', domains: '/domains', messages: '/messages',
        login: '/login', register: '/register', logout: '/logout', settings: '/settings',
        security: '/security', files: '/files', records: '/records', domainDashboard: '/domain',
        domainPermission: '/domain/perm', manage: '/manage', status: '/status',
        problemDetail: '/p/:pid', contestDetail: '/contest/:tid', homeworkDetail: '/homework/:tid',
        trainingDetail: '/training/:tid', discussionDetail: '/discuss/:did',
        discussionNode: '/discuss/node/:node', userDetail: '/user/:uid', recordDetail: '/record/:rid',
      },
      udict: {},
      page: { templateName: 'admin_vigil_exam_detail.html', data: { examId: 'exam-team-acm', examTitle: '团队 ACM 比赛' } },
    };

    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }

      send() {}

      close() {}
    }
    let controlsLoaded = false;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/admin/vigil/dashboard-token')) {
        return new Response(JSON.stringify({
          token: 'tk',
          vigilBaseUrl: 'http://vigil.example',
          vigilWsUrl: 'ws://vigil.example/ws',
          expiresAt: Date.now() + 3_600_000,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/admin/vigil/exams/exam-team-acm/student-controls')) {
        controlsLoaded = true;
        return new Response(JSON.stringify({
          examId: 'exam-team-acm',
          contestDomainId: 'system',
          contestType: 'acm',
          contestRule: 'acm',
          contestEndAt: '2026-12-25T03:00:00.000Z',
          entryMode: 'client_required',
          clientLoginBlockAfterMinutes: 30,
          canManageExamAnswers: false,
          examControlSupported: false,
          seatRosterStatus: 'none',
          byUid: {},
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/proctor/contests/exam-team-acm/students')) {
        return new Response(JSON.stringify({
          page: 1,
          pageSize: 30,
          total: 1,
          counters: { online: 1, anomaly: 0, offline: 0, disconnected: 0, locked: 0, ended: 0, total: 1 },
          audienceCounts: { all: 1, online: 1, anomaly: 0 },
          items: [
            {
              machineId: 'm1',
              examSessionId: 'sess-team-1',
              bindingEpoch: 1,
              uid: 42,
              name: '李四',
              studentId: '2026002',
              status: 'online',
              eventCount: 0,
              examSeconds: 300,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    try {
      window.history.replaceState(null, '', '/admin/vigil/exams/exam-team-acm');
      render(
        <BootstrapProvider bootstrap={bootstrap}>
          <AdminVigilExamDetailPage />
        </BootstrapProvider>,
      );
      const cardBtn = await screen.findByRole('button', { name: /李四/ });
      await waitFor(() => expect(controlsLoaded).toBe(true));
      fireEvent.click(cardBtn);
      await waitFor(() => {
        expect(screen.getByText(/当前活动不支持单人作答控制/)).toBeInTheDocument();
        expect(screen.queryByText(/未获授本场「管理考生作答」权限/)).toBeNull();
      });
    } finally {
      vi.unstubAllGlobals();
      invalidateVigilTokenCache();
    }
  });

  it('shows unsupported activity message instead of missing-permission copy when examControlSupported is false in StudentDetailSheet (T05-D-06)', async () => {
    const { BootstrapProvider } = await import('@/lib/bootstrap');
    const { StudentDetailSheet } = await import('../src/pages/vigil/student-detail-sheet.tsx');
    const { invalidateVigilTokenCache } = await import('../src/lib/vigil-api.ts');
    invalidateVigilTokenCache();

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/api/admin/vigil/dashboard-token')) {
        return new Response(JSON.stringify({
          token: 'tk',
          vigilBaseUrl: 'http://vigil.example',
          vigilWsUrl: 'ws://vigil.example/ws',
          expiresAt: Date.now() + 3_600_000,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));

    const bootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh_CN',
      theme: 'light' as const,
      generatedAt: '2026-12-25T02:10:00.000Z',
      user: {
        id: 2, name: 'admin', mail: 'a@example.com', signedIn: true, theme: 'light' as const,
        viewLang: 'zh', unreadMessages: 0, rp: 0, bio: '', priv: -1, role: 'root',
        tfa: false, authn: false, pinnedDomains: [], canBrowseProblemBank: true,
      },
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: { home: '/', problems: '/p', contests: '/contest', homework: '/homework', training: '/training', ranking: '/ranking', discussions: '/discuss', domains: '/domains', messages: '/messages', login: '/login', register: '/register', logout: '/logout', settings: '/settings', security: '/security', files: '/files', records: '/records', domainDashboard: '/domain', domainPermission: '/domain/perm', manage: '/manage', status: '/status', problemDetail: '/p/:pid', contestDetail: '/contest/:tid', homeworkDetail: '/homework/:tid', trainingDetail: '/training/:tid', discussionDetail: '/discuss/:did', discussionNode: '/discuss/node/:node', userDetail: '/user/:uid', recordDetail: '/record/:rid' },
      udict: {},
      page: { templateName: 'admin_vigil_exam_detail.html', data: {} },
    };

    try {
      render(
        <BootstrapProvider bootstrap={bootstrap}>
          <StudentDetailSheet
            open
            onOpenChange={vi.fn()}
            contestId="64b7c3a2e4b0f96d1a2c3d88"
            student={makeStudent({ examSessionId: 'sess-team-1', uid: 42, bindingEpoch: 1 })}
            recordEnabled={false}
            examControlContext={{
              contestType: 'acm',
              contestDomainId: 'system',
              contestTitle: '团队 ACM 比赛',
              canManageExamAnswers: false,
              examControlSupported: false,
            }}
          />
        </BootstrapProvider>,
      );
      expect(screen.getByText(/当前活动不支持单人作答控制/)).toBeInTheDocument();
      expect(screen.queryByText(/未获授本场「管理考生作答」权限/)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      invalidateVigilTokenCache();
    }
  });
});
