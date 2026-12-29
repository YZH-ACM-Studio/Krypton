import { Profiler } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExamDetailShell, ExamHomeShell } from '@/components/layout/exam-shell';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import {
  examServerClock,
  useClockDayNow,
  useClockMinuteNow,
  useClockNow,
  useExamClock,
} from '@/lib/exam-server-clock';

const SERVER = Date.parse('2026-10-06T12:00:00.000Z');

function bootstrap(generatedAt: string, endOffsetMs = 30 * 60_000, examMode: Record<string, unknown> = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt,
    user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'exam_contest.html',
      data: {
        tdoc: {
          title: '考试',
          beginAt: new Date(SERVER - 60_000).toISOString(),
          endAt: new Date(SERVER + endOffsetMs).toISOString(),
        },
        examMode,
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
});

describe('exam server clock', () => {
  it('anchors once to the page server time and then advances locally', () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER + 10 * 60_000);
    const clock = examServerClock(new Date(SERVER).toISOString());
    expect(clock.now()).toBe(SERVER);
    vi.setSystemTime(SERVER + 10 * 60_000 + 5_000);
    expect(clock.now()).toBe(SERVER + 5_000);
  });

  it('rejects a page that did not bring a server timestamp', () => {
    expect(() => examServerClock('not-a-time')).toThrow(/server timestamp/);
  });

  it('shows the server remaining time when the classroom clock is fast', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER + 10 * 60_000);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString())}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    expect(screen.getByTitle(/剩余时间/)).toHaveTextContent('00:30:00');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTitle(/剩余时间/)).toHaveTextContent('00:29:55');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('turns the countdown into 已结束 instead of staying at zero', () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), -1_000)}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    const clock = screen.getByTitle('比赛已结束');
    expect(clock).toHaveTextContent('已结束');
    expect(clock).not.toHaveTextContent('00:00:00');
  });

  it('warns at five minutes and one minute, and enlarges the last minute', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    const five = render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 4 * 60_000)}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 5 分钟' })).toBeInTheDocument();
    five.unmount();

    vi.setSystemTime(SERVER);
    render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 45_000)}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 1 分钟' })).toBeInTheDocument();
    expect(screen.getByTitle(/剩余时间/).querySelector('.exam-countdown-blink')).not.toBeNull();
  });

  it('shows each countdown warning once across remounts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    const fiveMinutesLeft = bootstrap(new Date(SERVER).toISOString(), 4 * 60_000);
    const first = render(
      <BootstrapProvider bootstrap={fiveMinutesLeft}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 5 分钟' })).toBeInTheDocument();
    first.unmount();

    const again = render(
      <BootstrapProvider bootstrap={fiveMinutesLeft}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByRole('dialog', { name: '还剩 5 分钟' })).toBeNull();
    again.unmount();

    const oneMinuteLeft = bootstrap(new Date(SERVER + 3.5 * 60_000).toISOString(), 4 * 60_000);
    const third = render(
      <BootstrapProvider bootstrap={oneMinuteLeft}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 1 分钟' })).toBeInTheDocument();
    third.unmount();

    render(
      <BootstrapProvider bootstrap={oneMinuteLeft}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('warns again for another contest that ends at the same time', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    const firstContest = bootstrap(new Date(SERVER).toISOString(), 4 * 60_000, { tid: 'exam-a' });
    const first = render(
      <BootstrapProvider bootstrap={firstContest}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 5 分钟' })).toBeInTheDocument();
    first.unmount();

    render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 4 * 60_000, { tid: 'exam-b' })}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole('dialog', { name: '还剩 5 分钟' })).toBeInTheDocument();
  });

  it('always shows the contest switcher in ExamDetailShell even when legacy exclusive flag is present, and omits it in ExamHomeShell', () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    const open = render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 30 * 60_000, {
        exclusive: false,
        switchContests: [{ id: 'abc', title: '另一场比赛' }],
      })}
      >
        <ExamDetailShell section="overview" onSectionChange={() => {}}>考试</ExamDetailShell>
      </BootstrapProvider>,
    );
    expect(screen.getByRole('button', { name: '切换比赛' })).toBeInTheDocument();
    open.unmount();

    const legacy = render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 30 * 60_000, { exclusive: true })}>
        <ExamDetailShell section="overview" onSectionChange={() => {}}>考试</ExamDetailShell>
      </BootstrapProvider>,
    );
    expect(screen.getByRole('button', { name: '切换比赛' })).toBeInTheDocument();
    legacy.unmount();

    render(
      <BootstrapProvider bootstrap={bootstrap(new Date(SERVER).toISOString(), 30 * 60_000, { exclusive: false })}>
        <ExamHomeShell>考试</ExamHomeShell>
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('button', { name: '切换比赛' })).toBeNull();
  });

  it('shares a single interval across multiple useClockNow subscribers and cleans it up on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const clock = examServerClock(new Date(SERVER).toISOString());

    function Reader({ label }: { label: string }) {
      const now = useClockNow(clock);
      return <span data-testid={label}>{now - SERVER}</span>;
    }

    const view = render(
      <>
        <Reader label="a" />
        <Reader label="b" />
        <Reader label="c" />
      </>,
    );
    const created = setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000);
    expect(created).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(screen.getByTestId('a')).toHaveTextContent('3000');
    expect(screen.getByTestId('b')).toHaveTextContent('3000');
    expect(screen.getByTestId('c')).toHaveTextContent('3000');
    view.unmount();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps useExamClock at zero re-renders over 5 seconds while reading live server time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(SERVER + 60_000);
    let renders = 0;
    const clockBox: { current: ReturnType<typeof useExamClock> | null } = { current: null };
    const generatedAt = new Date(SERVER).toISOString();

    function Reader() {
      clockBox.current = useExamClock(generatedAt);
      return <span>anchored</span>;
    }

    render(
      <Profiler id="clock-reader" onRender={() => { renders += 1; }}>
        <Reader />
      </Profiler>,
    );
    renders = 0;
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(renders).toBe(0);
    expect(clockBox.current?.now()).toBe(SERVER + 5_000);
  });

  it('aligns useClockMinuteNow to exact minute boundaries', () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-10-06T12:00:15.000Z');
    vi.setSystemTime(start);
    const clock = examServerClock(new Date(start).toISOString());
    let renders = 0;

    function MinuteReader() {
      const now = useClockMinuteNow(clock);
      return <span data-testid="minute">{new Date(now).toISOString()}</span>;
    }

    render(
      <Profiler id="minute-reader" onRender={() => { renders += 1; }}>
        <MinuteReader />
      </Profiler>,
    );
    expect(screen.getByTestId('minute')).toHaveTextContent('2026-10-06T12:00:15.000Z');
    renders = 0;
    act(() => {
      vi.advanceTimersByTime(44_999);
    });
    expect(renders).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(renders).toBe(1);
    expect(screen.getByTestId('minute')).toHaveTextContent('2026-10-06T12:01:00.000Z');
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(renders).toBe(2);
    expect(screen.getByTestId('minute')).toHaveTextContent('2026-10-06T12:02:00.000Z');
  });

  it('aligns useClockDayNow to Asia/Shanghai midnight', () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-10-06T15:59:50.000Z'); // 23:59:50 +08:00
    vi.setSystemTime(start);
    const clock = examServerClock(new Date(start).toISOString());
    let renders = 0;

    function DayReader() {
      const now = useClockDayNow(clock);
      return <span data-testid="day">{new Date(now).toISOString()}</span>;
    }

    render(
      <Profiler id="day-reader" onRender={() => { renders += 1; }}>
        <DayReader />
      </Profiler>,
    );
    renders = 0;
    act(() => {
      vi.advanceTimersByTime(9_999);
    });
    expect(renders).toBe(0);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(renders).toBe(1);
    expect(screen.getByTestId('day')).toHaveTextContent('2026-10-06T16:00:00.000Z');
  });
});
