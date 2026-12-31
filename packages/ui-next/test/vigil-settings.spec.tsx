import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VigilOperation, VigilRuntimeView } from '@hydrooj/common';
import { VigilSettings } from '@/components/exam/vigil-settings';
import { apiObject, postJson } from '@/lib/exam-infra-api';

vi.mock('@/lib/exam-infra-api', () => ({ apiObject: vi.fn(), postJson: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const view: VigilRuntimeView = {
  legacyMs: 1000, live: true, record: true, version: 'v1', rights: { adjust: true, prepare: true, system: false, infrastructure: false },
  policy: { revision: 1, required: [] }, layers: [], seats: [
    { machineId: 'pc1', roomId: 'r', label: 'A 区 · 01', occupied: true },
    { machineId: 'pc2', roomId: 'r', label: 'A 区 · 02', occupied: false },
  ],
};
const single: VigilOperation = {
  operationId: 'test', state: 'preflight', revision: 1, machines: [],
  seats: [{ machineId: 'pc1', state: 'finished', items: { cameraFrame: { state: 'failed', reason: 'camera_no_frame' } } }],
};
const pilot: VigilOperation = {
  operationId: 'video', state: 'preview', revision: 1, seats: [], layer: { scope: 'event', values: { 'screen.fps': 10 } },
  machines: [{ machineId: 'pc1', batch: 0, state: 'pending', restart: ['screen'], actual: { 'screen.fps': 15 },
    requested: { 'screen.fps': 10 }, source: { 'screen.fps': 'event' }, lastVerified: ['screen'], denied: [] }],
};
const setup = (data = view) => {
  vi.mocked(apiObject).mockResolvedValue({ ...data });
  vi.mocked(postJson).mockImplementation(async (_url, body) => {
    if (body.action === 'preview') return { ...pilot };
    if (body.action === 'confirm') return { ...pilot, state: 'confirmed', revision: 2 };
    if (body.action === 'pause') return { ...pilot, state: 'paused', revision: 3 };
    if (body.action === 'resume') return { ...pilot, state: 'running', revision: 4 };
    if (body.action === 'policy') return { ...single, state: 'saved' };
    if (body.action === 'cancel') return { ...pilot, state: 'cancelled', revision: 2 };
    return { ...single };
  });
  return userEvent.setup();
};
const bodies = () => vi.mocked(postJson).mock.calls.map((call) => call[1]);

describe('考前设备与性能', () => {
  it('keeps failed self-checks at the seat and sends only explicitly required checks', async () => {
    const user = setup();
    render(<VigilSettings eventId="exam" />);
    await user.click(await screen.findByRole('button', { name: '全场自检' }));
    expect(await screen.findByText(/摄像头未取得有效画面/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '摄像头取帧' })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: '复测 A 区 · 01' }));
    expect(bodies()).toContainEqual(expect.objectContaining({ action: 'check', machineId: 'pc1', version: 'v1' }));
    await user.click(screen.getByRole('checkbox', { name: '摄像头取帧' }));
    await user.click(screen.getByRole('button', { name: '保存必过项' }));
    await waitFor(() => expect(bodies()).toContainEqual(expect.objectContaining({ action: 'policy', required: ['cameraFrame'] })));
    expect(apiObject).toHaveBeenCalledWith('/api/admin/exam-events/exam/runtime', expect.anything(), expect.anything());
  });

  it('prevents an impossible recording gate and never grants tuning rights through event management', async () => {
    setup({ ...view, record: false, rights: { ...view.rights, adjust: false } });
    render(<VigilSettings eventId="exam" />);
    expect(await screen.findByRole('checkbox', { name: '录像就绪' })).toBeDisabled();
    expect(screen.getByText(/先开启实时监看和候考录像/)).toBeInTheDocument();
    expect(screen.queryByText('节省带宽')).not.toBeInTheDocument();
  });

  it('surfaces old values, requests a scoped preview, separately confirms stream restart and exposes pause/resume', async () => {
    const user = setup({ ...view, rights: { ...view.rights, prepare: false } });
    render(<VigilSettings eventId="exam" />);
    expect(await screen.findByText(/1000 毫秒.*5 至 600 秒/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '全场自检' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '节省带宽' }));
    await user.click(screen.getByRole('button', { name: '预览调整' }));
    expect(bodies()).toContainEqual(expect.objectContaining({ action: 'preview', layer: { scope: 'event',
      values: expect.objectContaining({ 'screen.fps': 10, screenshotSec: 90 }) } }));
    expect(await screen.findByText(/将重启 1 路视频/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认应用' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '确认允许重启所列视频流' }));
    await user.click(screen.getByRole('button', { name: '确认应用' }));
    expect(bodies()).toContainEqual(expect.objectContaining({ action: 'confirm', confirmRestart: true, operationId: 'video', revision: 1 }));
    await user.click(await screen.findByRole('button', { name: '暂停后续批次' }));
    await user.click(await screen.findByRole('button', { name: '继续分批' }));
    expect(bodies()).toContainEqual(expect.objectContaining({ action: 'resume', revision: 3 }));
  });

  it('resets confirmation after cancelling, never promotes a rejected preview', async () => {
    const user = setup();
    render(<VigilSettings eventId="exam" machineId="pc1" />);
    await user.click(await screen.findByRole('button', { name: '标准' }));
    await user.click(screen.getByRole('button', { name: '预览调整' }));
    expect(bodies()).toContainEqual(expect.objectContaining({ layer: expect.objectContaining({ scope: 'eventMachine', key: 'pc1' }) }));
    await user.click(await screen.findByRole('button', { name: '取消预览' }));
    expect(bodies().some((body) => body.action === 'confirm')).toBe(false);
    vi.mocked(postJson).mockResolvedValueOnce({ ...pilot, machines: [{ ...pilot.machines[0], denied: ['screen.fps:empty_range'] }] });
    await user.click(await screen.findByRole('button', { name: '预览调整' }));
    expect(await screen.findByText(/屏幕帧率.*没有可用范围/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认应用' })).toBeDisabled();
  });

  it('requires a second preview and a fresh restart approval for just the eligible seats', async () => {
    const user = setup();
    render(<VigilSettings eventId="exam" />);
    vi.mocked(postJson).mockResolvedValueOnce({ ...pilot, machines: [
      ...pilot.machines, { ...pilot.machines[0], machineId: 'pc2', denied: ['stream:unsupported_capability'] },
    ] });
    await user.click(await screen.findByRole('button', { name: '预览调整' }));
    await user.click(await screen.findByRole('checkbox', { name: '确认允许重启所列视频流' }));
    vi.mocked(postJson).mockResolvedValueOnce({ ...pilot, operationId: 'second', sourceOperationId: 'video', limited: true });
    await user.click(screen.getByRole('button', { name: '仅重新预览可用的 1 台' }));
    expect(bodies().at(-1)).toMatchObject({ action: 'previewEligible', operationId: 'video' });
    await screen.findByText(/仅应用于本次预览/);
    expect(screen.getByRole('button', { name: '确认应用' })).toBeDisabled();
  });

  it('takes a manual pause during a slow status refresh and ignores its late response', async () => {
    const user = setup();
    const polling = vi.spyOn(window, 'setInterval');
    render(<VigilSettings eventId="exam" />);
    await user.click(await screen.findByRole('button', { name: '预览调整' }));
    await user.click(await screen.findByRole('checkbox', { name: '确认允许重启所列视频流' }));
    await user.click(screen.getByRole('button', { name: '确认应用' }));
    const pause = await screen.findByRole('button', { name: '暂停后续批次' });
    await waitFor(() => expect(pause).toBeEnabled());
    let finish!: () => void;
    vi.mocked(postJson).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ ...pilot, state: 'confirmed', revision: 2 });
    }));
    const tick = polling.mock.calls.filter(([, delay]) => delay === 5000).at(-1)?.[0];
    polling.mockRestore();
    if (typeof tick !== 'function') throw new Error('missing refresh');
    tick();
    await user.click(pause);
    finish();
    expect(bodies()).toContainEqual(expect.objectContaining({ action: 'pause', revision: 2 }));
    expect(await screen.findByRole('button', { name: '继续分批' })).toBeEnabled();
  });

  it('keeps the current check response when a faster rollout refresh completes first', async () => {
    const polling = vi.spyOn(window, 'setInterval');
    const user = setup({ ...view, settingsId: 'video', preflightId: 'test' });
    let finish!: () => void;
    let count = 0;
    vi.mocked(postJson).mockImplementation(async (_url, body) => {
      if (body.action === 'status') return { ...pilot, state: 'running', revision: 3 };
      if (body.action === 'cancel') {
        return { ...single, state: 'cancelled', seats: [{
          machineId: 'pc1', state: 'cancelled', items: { cameraFrame: { state: 'passed' } },
        }] };
      }
      count += 1;
      if (count === 1) return { ...single };
      return new Promise((resolve) => {
        finish = () => resolve({ ...single, seats: [{
          machineId: 'pc1', state: 'finished', items: { cameraFrame: { state: 'passed' } },
        }] });
      });
    });
    render(<VigilSettings eventId="exam" />);
    await screen.findByRole('button', { name: '暂停后续批次' });
    const tick = polling.mock.calls.filter(([, delay]) => delay === 5000).at(-1)?.[0];
    polling.mockRestore();
    if (typeof tick !== 'function') throw new Error('missing refresh');
    tick();
    await waitFor(() => expect(finish).toBeDefined());
    finish();
    await screen.findByText('设备检查通过');
    await user.click(screen.getByRole('button', { name: '取消最近自检' }));
    await waitFor(() => expect(screen.queryByText('设备检查通过')).toBeNull());
    expect(screen.getByText('已取消')).toBeInTheDocument();
  });

  it('rejects malformed role responses and displays a retry', async () => {
    setup();
    vi.mocked(apiObject).mockResolvedValueOnce({ ...view, rights: { ...view.rights, system: 'false' } });
    const user = userEvent.setup();
    render(<VigilSettings eventId="exam" />);
    expect(await screen.findByText(/配置响应格式不正确/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('button', { name: '全场自检' })).toBeInTheDocument();
  });
});

it('requests effective values for the selected sitting and rejects a different machine result', async () => {
  setup();
  vi.mocked(postJson).mockResolvedValue({ ...pilot, state: 'effective' });
  const mounted = render(<VigilSettings eventId="exam" machineId="pc1" expectedSessionId="s1" bindingEpoch={1} />);
  await screen.findByText('本机当前配置');
  expect(bodies()).toContainEqual({ action: 'effective', machineId: 'pc1', expectedSessionId: 's1', bindingEpoch: 1 });
  mounted.rerender(<VigilSettings eventId="exam" machineId="pc2" expectedSessionId="s2" bindingEpoch={2} />);
  await screen.findByText(/无法确认当前机位/);
  expect(screen.queryByText('本机当前配置')).toBeNull();
});

it('keeps resume enabled when paused rollout has no blocking states (even with 0 pending), while failed/unknown/verifying still block', async () => {
  const pausedWithFailure = {
    operationId: 'video',
    state: 'paused',
    revision: 3,
    seats: [],
    layer: { scope: 'event', values: { jpegQuality: 60 } },
    machines: [
      { ...pilot.machines[0], machineId: 'pc1', state: 'failed', restart: [] },
      { ...pilot.machines[0], machineId: 'pc2', state: 'pending', restart: [] },
    ],
  } satisfies VigilOperation;
  setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(pausedWithFailure);
  const first = render(<VigilSettings eventId="exam" />);
  const resumeBtn = await screen.findByRole('button', { name: '继续分批' });
  expect(resumeBtn).toBeDisabled();
  expect(screen.getByText(/存在失败、待核或仍在核实中的机器，不可继续分批/)).toBeInTheDocument();
  first.unmount();

  const pausedAllStaged = {
    ...pausedWithFailure,
    machines: [
      { ...pilot.machines[0], machineId: 'pc1', state: 'staged', restart: [] },
      { ...pilot.machines[0], machineId: 'pc2', state: 'verified', restart: [] },
    ],
  } satisfies VigilOperation;
  const user2 = setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(pausedAllStaged);
  const second = render(<VigilSettings eventId="exam" />);
  const resumeBtn2 = await screen.findByRole('button', { name: '恢复并完成' });
  expect(resumeBtn2).toBeEnabled();
  expect(screen.queryByText(/没有待下发|无需继续分批/)).toBeNull();
  await user2.click(resumeBtn2);
  expect(bodies()).toContainEqual(expect.objectContaining({ action: 'resume', operationId: 'video', revision: 3 }));
  second.unmount();

  const pausedResumable = {
    ...pausedWithFailure,
    machines: [
      { ...pilot.machines[0], machineId: 'pc1', state: 'staged', restart: [] },
      { ...pilot.machines[0], machineId: 'pc2', state: 'pending', restart: [] },
    ],
  } satisfies VigilOperation;
  setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(pausedResumable);
  render(<VigilSettings eventId="exam" />);
  expect(await screen.findByRole('button', { name: '继续分批' })).toBeEnabled();
});

it('allows resuming all-verified paused rollouts and blocks verifying/unknown states (#CR-O3-01)', async () => {
  const basePaused = {
    operationId: 'video',
    state: 'paused',
    revision: 5,
    seats: [],
    layer: { scope: 'event', values: { 'camera.fps': 12 } },
    machines: [
      { ...pilot.machines[0], machineId: 'pc1', state: 'verified', restart: [] },
      { ...pilot.machines[0], machineId: 'pc2', state: 'verified', restart: [] },
    ],
  } satisfies VigilOperation;
  const user = setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(basePaused);
  const first = render(<VigilSettings eventId="exam" />);
  const resumeBtn = await screen.findByRole('button', { name: '恢复并完成' });
  expect(resumeBtn).toBeEnabled();
  expect(screen.queryByText(/没有待下发|无需继续分批/)).toBeNull();
  await user.click(resumeBtn);
  expect(bodies()).toContainEqual(expect.objectContaining({ action: 'resume', operationId: 'video', revision: 5 }));
  first.unmount();

  for (const blockingState of ['verifying', 'unknown'] as const) {
    setup({ ...view, settingsId: 'video' });
    vi.mocked(postJson).mockResolvedValueOnce({
      ...basePaused,
      machines: [
        { ...pilot.machines[0], machineId: 'pc1', state: 'verified', restart: [] },
        { ...pilot.machines[0], machineId: 'pc2', state: blockingState, restart: [] },
      ],
    });
    const blockedRender = render(<VigilSettings eventId="exam" />);
    const blockedBtn = await screen.findByRole('button', { name: '恢复并完成' });
    expect(blockedBtn).toBeDisabled();
    expect(screen.getByText(/存在失败、待核或仍在核实中的机器/)).toBeInTheDocument();
    blockedRender.unmount();
  }
});

it('caps camera.maxKbps at 1000 for permanent scopes even when view.record is false (#31)', async () => {
  const user = setup({
    ...view,
    record: false,
    rights: { ...view.rights, infrastructure: true, system: true },
  });
  render(<VigilSettings eventId="exam" />);
  await user.click(await screen.findByRole('combobox', { name: '调整范围' }));
  await user.click(screen.getByRole('option', { name: '平台默认' }));
  expect(screen.getByLabelText('摄像头码率（kbps）')).toHaveAttribute('max', '1000');
});

it('renders localized status and top-level reason for unsupported preflight seats without leaking raw codes (#80)', async () => {
  const unsupportedOp = {
    operationId: 'test',
    state: 'preflight',
    revision: 1,
    machines: [],
    seats: [{ machineId: 'pc1', state: 'unsupported', reason: 'unsupported_capability:vigil.prepare', items: {} }],
  };
  setup({ ...view, preflightId: 'test' });
  vi.mocked(postJson).mockResolvedValueOnce(unsupportedOp);
  render(<VigilSettings eventId="exam" />);
  await screen.findByText('设备不支持此项');
  expect(screen.getByText(/不支持所需能力/)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('unsupported');
  expect(document.body.textContent).not.toContain('vigil.prepare');
});

it('translates rollout failure reasons and stages without exposing snake_case in primary text (#90)', async () => {
  const rolloutOp = {
    operationId: 'video',
    state: 'paused',
    revision: 3,
    reason: 'dvr_stalled',
    seats: [],
    layer: { scope: 'event', values: { jpegQuality: 60 } },
    machines: [
      {
        ...pilot.machines[0],
        machineId: 'pc1',
        state: 'failed',
        reason: 'media_failed:camera',
        restart: [],
        stages: { capture: 'rejected', transfer: 'rejected' },
        recovery: { capture: 'expired' },
      },
      {
        ...pilot.machines[0],
        machineId: 'pc2',
        state: 'pending',
        reason: 'capture_rejected',
        restart: [],
        stages: { transfer: 'transfer_rejected' },
        recovery: { camera: 'machine_update_in_progress' },
      },
    ],
  };
  setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(rolloutOp);
  render(<VigilSettings eventId="exam" />);
  expect(await screen.findByText(/录像写入停滞/)).toBeInTheDocument();
  expect(screen.getByText(/摄像头推流或采样失败/)).toBeInTheDocument();
  expect(screen.getByText(/截图 · 已拒绝/)).toBeInTheDocument();
  expect(screen.getByText(/补传 · 已拒绝/)).toBeInTheDocument();
  expect(screen.getByText(/截图 · 已过期/)).toBeInTheDocument();
  for (const leaked of [
    'dvr_stalled',
    'media_failed:camera',
    'capture_rejected',
    'transfer_rejected',
    'machine_update_in_progress',
    'rejected',
    'expired',
  ]) {
    expect(document.body.textContent).not.toContain(leaked);
  }
});

it('translates comma-separated media_failed track lists cleanly (#608)', async () => {
  const rolloutOp = {
    operationId: 'video',
    state: 'paused',
    revision: 4,
    reason: 'dvr_stalled',
    seats: [],
    layer: { scope: 'event', values: { jpegQuality: 60 } },
    machines: [
      {
        ...pilot.machines[0],
        machineId: 'pc1',
        state: 'failed',
        reason: 'media_failed:screen,camera',
        restart: [],
        stages: {},
        recovery: {},
      },
      {
        ...pilot.machines[0],
        machineId: 'pc2',
        state: 'failed',
        reason: 'media_failed:camera,screen',
        restart: [],
        stages: {},
        recovery: {},
      },
      {
        ...pilot.machines[0],
        machineId: 'pc3',
        state: 'failed',
        reason: 'media_failed: , ',
        restart: [],
        stages: {},
        recovery: {},
      },
    ],
  };
  const user = setup({ ...view, settingsId: 'video' });
  vi.mocked(postJson).mockResolvedValueOnce(rolloutOp);
  render(<VigilSettings eventId="exam" />);
  expect(await screen.findByText(/屏幕、摄像头推流或采样失败/)).toBeInTheDocument();
  for (const leaked of ['screen,camera', 'media_failed:screen,camera']) {
    expect(document.body.textContent).not.toContain(leaked);
  }
  const machineFilter = screen.getByRole('textbox', { name: '查找预览机器' });
  await user.type(machineFilter, 'pc2');
  expect(await screen.findByText(/摄像头、屏幕推流或采样失败/)).toBeInTheDocument();
  for (const leaked of ['camera,screen', 'media_failed:camera,screen']) {
    expect(document.body.textContent).not.toContain(leaked);
  }
  await user.clear(machineFilter);
  await user.type(machineFilter, 'pc3');
  expect(await screen.findByText(/媒体推流或采样失败/)).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('media_failed:');
});
