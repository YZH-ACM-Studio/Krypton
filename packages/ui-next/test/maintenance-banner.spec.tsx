import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MaintenanceBanner } from '../src/components/maintenance-banner';
import { fetchHydroResponse, presentHydroResponseError } from '../src/lib/error-presenter';
import { resetMaintenanceStateForTest } from '../src/lib/maintenance-state';

const maintenancePayload = {
  error: {
    name: 'ServiceRestartingError',
    errorCode: 'SERVICE_RESTARTING',
    code: 503,
    status: 503,
    params: [],
    message: 'OJ 正在升级重启，请稍等几秒后重试，当前页面草稿不会丢失。',
  },
};

afterEach(() => {
  resetMaintenanceStateForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('maintenance banner and 503 recovery flow', () => {
  it('stays hidden and schedules zero timers when requests succeed normally', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    render(<MaintenanceBanner />);
    expect(screen.queryByRole('status')).toBeNull();

    const res = await fetchHydroResponse('/api/example');
    expect(res.status).toBe(200);
    expect(screen.queryByRole('status')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('activates on 503 X-Krypton-Maintenance response, parses payload cleanly, and auto-recovers via /healthz without reloading', async () => {
    vi.useFakeTimers();
    const reloadSpy = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...window.location, reload: reloadSpy },
    });

    const maintResponse = () =>
      new Response(JSON.stringify(maintenancePayload), {
        status: 503,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-krypton-maintenance': '1',
        },
      });

    const fetchMock = vi
      .fn()
      // Initial app request hits Caddy 503 maintenance JSON
      .mockResolvedValueOnce(maintResponse())
      // First /healthz probe still sees maintenance 503
      .mockResolvedValueOnce(maintResponse())
      // Second /healthz probe sees healthy 200 without maintenance header
      .mockResolvedValueOnce(
        new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(<MaintenanceBanner />);

    const response = await fetchHydroResponse('/problem-sets/submit');
    const presented = await presentHydroResponseError(response, '提交失败', {
      createTraceId: () => 'unused-trace',
      report: () => {
        throw new Error('Maintenance payload should parse cleanly without diagnostics');
      },
    });
    expect(presented.message).toBe(maintenancePayload.error.message);

    const activeBanner = screen.getByRole('status');
    expect(activeBanner.getAttribute('data-krypton-maintenance-banner')).toBe('active');
    expect(activeBanner.textContent).toContain('OJ 正在升级重启');

    // First /healthz probe fires after ~3s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toMatch(/^\/healthz\?_t=/);
    expect(screen.getByRole('status').getAttribute('data-krypton-maintenance-banner')).toBe('active');

    // Second /healthz probe sees 200 -> transitions to recovered without reloading page
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const recoveredBanner = screen.getByRole('status');
    expect(recoveredBanner.getAttribute('data-krypton-maintenance-banner')).toBe('recovered');
    expect(recoveredBanner.textContent).toContain('OJ 已恢复正常');
    expect(reloadSpy).not.toHaveBeenCalled();

    // Auto-hides cleanly after recovery toast window
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling immediately when dismissed by the user', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(maintenancePayload), {
        status: 503,
        headers: { 'x-krypton-maintenance': '1' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    render(<MaintenanceBanner />);
    await fetchHydroResponse('/p/1/submit');

    const closeBtn = screen.getByRole('button', { name: '关闭维护提示' });
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('status')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
