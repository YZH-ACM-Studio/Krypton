import { useState } from 'react';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS, type SetAuthorization } from '@hydrooj/common';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmDialog } from '@/components/ui/dialog';
import { LegacyExamDeadline, SetAdvancedSettings } from '../../src/pages/teach/tabs/set-advanced-settings';
import { SetGroupPermissions } from '../../src/pages/teach/tabs/set-group-permissions';
import { settingsRequest, draftOf, parseResponse } from '../../src/pages/teach/tabs/set-settings-model';

const transport = vi.hoisted(() => ({ getJson: vi.fn(), postJson: vi.fn() }));
vi.mock('@/components/ui/dialog', async (original) => ({
  ...(await original<typeof import('@/components/ui/dialog')>()),
  confirmDialog: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/pages/teach/api', () => transport);
vi.mock('@/lib/bootstrap', () => ({ useBootstrap: () => ({ locale: 'zh-CN', user: { viewLang: 'zh-CN' } }) }));
vi.mock('@/components/markdown-renderer', () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="说明编辑器" value={value} onChange={(event) => onChange(event.currentTarget.value)} />
  ),
}));

function response() {
  return {
    settings: createDraftConfig('homework').settings,
    revision: 3,
    lockAt: null,
    basic: { title: '函数实验', content: '', beginAt: '2099-11-01T00:00:12.345Z', endAt: '2099-11-21T23:59:23.456Z', hidden: false, maintainer: [] },
    langs: [],
    languageOptions: [{ value: 'cc', label: 'C++' }],
    groups: [{ _id: '64b000000000000000000001', name: '一班', attachable: true }],
  };
}
beforeEach(() => {
  transport.getJson.mockReset().mockResolvedValue(response());
  transport.postJson.mockReset().mockImplementation(async (_url, body) => ({ ...body, revision: body.expectedRevision + 1 }));
});
async function open(tab = '基本信息') {
  render(<SetAdvancedSettings type="homework" id="abc" />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: tab }));
  return user;
}
const saved = () => waitFor(() => expect(screen.getByText('所有更改已保存')).toBeVisible(), { timeout: 2500 });

describe('problem set settings autosave', () => {
  it('does not write on load and saves a title with the current revision without losing time precision', async () => {
    await open();
    expect(transport.postJson).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '函数实验二' } });
    await saved();
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({
      expectedRevision: 3,
      basic: { title: '函数实验二', beginAt: '2099-11-01T00:00:12.345Z', endAt: '2099-11-21T23:59:23.456Z' },
    });
    expect(screen.queryByRole('button', { name: /保存高级设置|保存这一段/ })).toBeNull();
  });
  it('serializes saves and retains edits made while an earlier request is in flight', async () => {
    let resolve!: (value: unknown) => void;
    transport.postJson.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await open();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '第一版' } });
    await waitFor(() => expect(transport.postJson).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '第二版' } });
    await act(async () => resolve({ ...transport.postJson.mock.calls[0][1], revision: 4 }));
    expect(screen.getByLabelText('题目集名称')).toHaveValue('第二版');
    await saved();
    expect(transport.postJson.mock.calls[1][1]).toMatchObject({ expectedRevision: 4, basic: { title: '第二版' } });
  });
  it('keeps the draft if the response skips the revision following the submitted snapshot', async () => {
    const onSaved = vi.fn();
    transport.postJson.mockResolvedValueOnce({ ...response(), revision: 5 });
    render(<SetAdvancedSettings type="homework" id="abc" onSaved={onSaved} />);
    const title = await screen.findByLabelText('题目集名称');
    fireEvent.change(title, { target: { value: '保留这次输入' } });
    expect(await screen.findByRole('alert', {}, { timeout: 2500 })).toHaveTextContent(/版本.*重新读取/);
    expect(title).toHaveValue('保留这次输入');
    expect(onSaved).not.toHaveBeenCalled();
  });
  it('keeps failed edits, exposes retry, and never announces a failed save as success', async () => {
    transport.postJson.mockRejectedValueOnce(new Error('网络中断'));
    const user = await open();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '保留这次输入' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('网络中断');
    expect(screen.getByLabelText('题目集名称')).toHaveValue('保留这次输入');
    expect(screen.getByRole('status')).toHaveTextContent('保存未完成');
    await user.click(screen.getByRole('button', { name: '重试保存' }));
    await saved();
  });
  it('discards failed edits before a slow reload so they cannot be autosaved again', async () => {
    transport.postJson.mockRejectedValueOnce(new Error('网络中断'));
    const user = await open();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '放弃这次输入' } });
    await screen.findByRole('alert');
    let finishRead!: (value: unknown) => void;
    transport.getJson.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await user.click(screen.getByRole('button', { name: '重新读取' }));
    expect(await screen.findByText('正在读取设置…')).toBeVisible();
    vi.useFakeTimers();
    try {
      await act(() => vi.advanceTimersByTimeAsync(1200));
      expect(transport.postJson).toHaveBeenCalledTimes(1);
      await act(async () => finishRead(response()));
      expect(screen.getByLabelText('题目集名称')).toHaveValue('函数实验');
      expect(screen.getByText('所有更改已保存')).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
  it('requires explicit commit for deadline mode changes and validates onTimeAt strictly without placeholder beginAt', async () => {
    const user = await open('作答与时间');
    expect(screen.getByRole('switch', { name: '开启截止后作答' })).not.toBeChecked();
    await user.click(screen.getByRole('switch', { name: '开启截止后作答' }));

    const practiceRadio = screen.getByRole('radio', { name: '自由补题（不计入正式成绩）' });
    const lateRadio = screen.getByRole('radio', { name: '迟交（计入正式成绩）' });
    expect(practiceRadio).toBeChecked();
    expect(practiceRadio.getAttribute('name')).toBeTruthy();
    expect(lateRadio.getAttribute('name')).toBe(practiceRadio.getAttribute('name'));

    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '放弃未保存更改' }));
    expect(screen.getByRole('switch', { name: '开启截止后作答' })).not.toBeChecked();
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('switch', { name: '开启截止后作答' }));
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1].settings.late).toEqual({ enabled: false, practice: true });

    await user.click(screen.getByRole('radio', { name: '迟交（计入正式成绩）' }));
    const cutoffInput = screen.getByLabelText('按时提交截止');
    expect(cutoffInput).toHaveValue('');
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    expect(await screen.findByText('请填写有效的按时提交截止时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(1);

    fireEvent.change(cutoffInput, { target: { value: '2099-11-01T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    expect(await screen.findByText('按时提交截止须晚于开放时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(1);

    fireEvent.change(cutoffInput, { target: { value: '2099-11-23T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    expect(await screen.findByText('按时提交截止须早于统一结束时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(1);

    fireEvent.change(cutoffInput, { target: { value: '2099-11-10T12:00' } });
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(transport.postJson.mock.calls[1][1].settings.late).toMatchObject({ enabled: true, rules: { 0: 0.8 } });
    expect(transport.postJson.mock.calls[1][1].settings.late).not.toHaveProperty('practice');
  });
  it('groups feedback and only publishes grades through the explicit action', async () => {
    const value = response();
    value.settings.feedback.objective.when = 'after_release';
    transport.getJson.mockResolvedValue(value);
    const user = await open('成绩与反馈');
    fireEvent.change(screen.getByLabelText('及格线（分，留空不设）'), { target: { value: '60' } });
    await saved();
    expect(transport.postJson.mock.calls[0][1].settings.feedback.gradesReleased).toBe(false);
    await user.click(screen.getByRole('button', { name: '发布成绩' }));
    await saved();
    expect(transport.postJson.mock.calls[1][1]).toMatchObject({ expectedRevision: 4, settings: { feedback: { gradesReleased: true } } });
  });
  it('retains grade publication when another setting is edited while publishing', async () => {
    const value = response();
    value.settings.feedback.objective.when = 'after_release';
    transport.getJson.mockResolvedValue(value);
    let finishPublish!: (value: unknown) => void;
    transport.postJson.mockImplementationOnce(() => new Promise((resolve) => { finishPublish = resolve; }));
    const user = await open('成绩与反馈');
    await user.click(screen.getByRole('button', { name: '发布成绩' }));
    fireEvent.change(screen.getByLabelText('及格线（分，留空不设）'), { target: { value: '60' } });
    await act(async () => finishPublish({ ...transport.postJson.mock.calls[0][1], revision: 4 }));
    await saved();
    expect(transport.postJson.mock.calls[1][1]).toMatchObject({
      expectedRevision: 4,
      settings: { feedback: { gradesReleased: true }, retake: { passScore: 60 } },
    });
  });
  it('keeps automatic student saving off by default and places it under advanced rules', async () => {
    const user = await open();
    expect(screen.queryByRole('switch', { name: '结束前自动保存答案' })).toBeNull();
    await user.click(screen.getByRole('tab', { name: '高级规则' }));
    expect(screen.getByRole('switch', { name: '结束前自动保存答案' })).not.toBeChecked();
    await user.click(screen.getByRole('switch', { name: '结束前自动保存答案' }));
    await saved();
    expect(transport.postJson.mock.calls[0][1].settings.experience).toEqual({ ...SET_EXPERIENCE_DEFAULTS, autoSaveBeforeEnd: true });
  });
  it('omits the moved group permissions sub-tab from advanced settings', async () => {
    await open();
    expect(screen.queryByRole('tab', { name: '用户组权限' })).toBeNull();
  });

  it('adds, activates, edits, and removes group permissions via SetGroupPermissions', async () => {
    const onChange = vi.fn<(next: SetAuthorization | undefined) => void>();
    function Harness({ initial }: { initial?: SetAuthorization }) {
      const [auth, setAuth] = useState<SetAuthorization | undefined>(initial);
      return (
        <SetGroupPermissions
          policy={auth}
          savedPolicy={Boolean(initial)}
          globalScoreboard={initial ? 'live' : 'off'}
          catalog={[{ id: '64b000000000000000000001', name: '一班', schoolName: null, state: 'active', kind: 'own', attachable: true }]}
          onChange={(next) => {
            onChange(next);
            setAuth(next);
          }}
        />
      );
    }

    const user = userEvent.setup();
    const first = render(<Harness />);
    expect(screen.getByText('沿用题目集规则')).toBeVisible();
    expect(screen.getByText('全局已关闭')).toBeVisible();
    await user.click(screen.getByRole('button', { name: '启用分组授权' }));
    expect(onChange).toHaveBeenLastCalledWith({ defaults: SET_DEFAULT_PERMISSIONS, groups: [] });
    await user.click(screen.getByRole('combobox', { name: '选择用户组' }));
    await user.click(screen.getByRole('option', { name: /一班/ }));
    await user.click(screen.getByRole('button', { name: '添加授权' }));
    expect(screen.getByRole('heading', { name: /一班/ })).toBeVisible();
    expect(onChange).toHaveBeenLastCalledWith({
      defaults: SET_DEFAULT_PERMISSIONS,
      groups: [{ groupId: '64b000000000000000000001', problems: 'answer', records: 'self', scoreboard: true, afterEnd: true }],
    });
    first.unmount();

    const group = { ...SET_DEFAULT_PERMISSIONS, groupId: '64b000000000000000000001', records: 'list' as const };
    render(<Harness initial={{ defaults: SET_DEFAULT_PERMISSIONS, groups: [group] }} />);
    expect(screen.getByText('配合全局「排名开放时间（实时）」生效。')).toBeVisible();
    expect(screen.getByRole('button', { name: /一班/ })).toHaveAccessibleDescription('可看他人提交列表');
    await user.click(screen.getByRole('button', { name: /一班/ }));
    expect(screen.getByRole('radio', { name: /列出所有/ })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: /查看所有明细与代码/ }));
    await user.click(screen.getByRole('button', { name: '默认权限' }));
    expect(screen.getByRole('button', { name: /一班/ })).toHaveAccessibleDescription('可看他人详情与代码');
    expect(screen.getByRole('radio', { name: /仅看自己/ })).toBeChecked();
    await user.click(screen.getByRole('button', { name: /一班/ }));
    vi.mocked(confirmDialog).mockResolvedValueOnce(false);
    await user.click(screen.getByRole('button', { name: '移除授权' }));
    expect(screen.getByRole('heading', { name: /一班/ })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '移除授权' }));
    expect(onChange).toHaveBeenLastCalledWith({ defaults: SET_DEFAULT_PERMISSIONS, groups: [] });
  });
  it('rejects incomplete time ranges, duplicate late tiers and empty draw quotas before writing', () => {
    const initial = parseResponse(response());
    const draft = draftOf(initial);
    expect(() => settingsRequest({ ...draft, basic: { ...initial.basic!, endAt: null } }, initial)).toThrow('完整');
    expect(() =>
      settingsRequest(
        {
          ...draft,
          settings: { ...draft.settings, late: { enabled: true, onTimeAt: new Date(), rules: {} } },
          tiers: [
            { hours: '0', coefficient: '0.8' },
            { hours: '0', coefficient: '0.6' },
          ],
        },
        initial,
      ),
    ).toThrow('重复');
    expect(() =>
      settingsRequest(
        { ...draft, settings: { ...draft.settings, draw: { enabled: true, quotas: {}, redrawEachRound: true, allowRepeatAcrossRounds: true } } },
        initial,
      ),
    ).toThrow();
  });
  it('preserves existing lockAt untouched in feedback settings and links visibility edits to students tab', async () => {
    transport.getJson.mockResolvedValue({ ...response(), lockAt: '2099-11-20T10:00:12.345Z' });
    const onNavigateTab = vi.fn();
    render(<SetAdvancedSettings type="homework" id="abc" onNavigateTab={onNavigateTab} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '成绩与反馈' }));
    expect(screen.queryByLabelText('封榜开始')).toBeNull();
    expect(screen.queryByRole('switch', { name: '隐藏测试点详情' })).toBeNull();
    expect(screen.getByText(/学生可见内容.*已与分组权限合并/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '前往学生与权限' }));
    expect(onNavigateTab).toHaveBeenCalledWith('students');
    fireEvent.change(screen.getByLabelText('及格线（分，留空不设）'), { target: { value: '60' } });
    await saved();
    expect(transport.postJson.mock.calls[0][1].lockAt).toBe('2099-11-20T10:00:12.345Z');
  });
  it('defers autosave with a gentle hint while title or time window is incomplete and keeps dirty=true', async () => {
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    render(<SetAdvancedSettings type="homework" id="abc" onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();

    // 1. Cleared title: does not fire destructive autosave, keeps dirty=true, saves once refilled.
    await user.click(await screen.findByRole('tab', { name: '基本信息' }));
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '   ' } });
    expect(screen.getByRole('status')).toHaveTextContent('待补全后自动保存');
    expect(screen.getByText(/请填写 1 到 64 个字符的题目集名称/)).toBeVisible();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '补全后的名称' } });
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);

    // 2. Half time window (cleared endAt): defers autosave and keeps dirty=true until restored.
    await user.click(screen.getByRole('tab', { name: '作答与时间' }));
    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '' } });
    expect(screen.getByText('待补全后自动保存')).toBeVisible();
    expect(screen.getByText(/请填写完整的开放和结束时间/)).toBeVisible();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '2099-11-22T23:59' } });
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('tab', { name: '高级规则' }));
    expect(screen.queryByRole('switch', { name: '启用随机抽题' })).toBeNull();
    expect(screen.queryByLabelText('编程题抽取数量')).toBeNull();
    expect(screen.getByText(/请在「编辑题目」中设置随机池和抽题数量/)).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(2);
  });
  it('preserves the composed pool on retake setting changes and links back to problems', async () => {
    const initial = response();
    const pools = [{ id: 's1', kind: 'single', name: '数组', count: 1, pids: [11, 12] }];
    const draw = { enabled: true, pools, quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: true };
    transport.getJson.mockResolvedValue({ ...initial, settings: { ...initial.settings, draw } });
    const navigate = vi.fn();
    render(<SetAdvancedSettings type="homework" id="abc" onNavigateTab={navigate} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));
    expect(screen.getByText(/已设置 1 个随机池/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: '前往题目' }));
    expect(navigate).toHaveBeenCalledWith('problems');
    await user.click(screen.getByRole('switch', { name: '不同轮次允许重复题目' }));
    await saved();
    expect(transport.postJson.mock.calls[0][1].settings.draw).toEqual({ ...draw, allowRepeatAcrossRounds: false });
  });
  it.each(['pools', 'quotas'])('requires closing %s in composition before switching to ACM', async (mode) => {
    const initial = response();
    initial.settings.draw = mode === 'pools'
      ? { ...initial.settings.draw, enabled: true, pools: [{ id: 's1', kind: 'single', name: '数组', count: 1, pids: [11] }] }
      : { ...initial.settings.draw, enabled: true, quotas: { single: 1 } };
    transport.getJson.mockResolvedValue(initial);
    const user = await open('成绩与反馈');
    expect(screen.getByText(/切换到 ACM 计分前/)).toBeVisible();
    await user.click(screen.getByRole('combobox', { name: '代码题计分' }));
    expect(await screen.findByRole('option', { name: 'ACM' })).toHaveAttribute('aria-disabled', 'true');
    expect(transport.postJson).not.toHaveBeenCalled();
  });
  it('repairs a conflicting ACM draft only after confirmation and posts the original revision', async () => {
    const initial = response();
    const repaired = { ...initial.settings, codePolicy: 'acm' };
    initial.settings = {
      ...initial.settings, codePolicy: 'acm',
      draw: { ...initial.settings.draw, enabled: true, pools: [{ id: 'p', name: '数组', kind: 'programming', count: 1, pids: [11] }] },
    };
    transport.getJson.mockResolvedValue(initial);
    transport.postJson.mockResolvedValue({ ...initial, settings: repaired, revision: 4 });
    vi.mocked(confirmDialog).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(<SetAdvancedSettings type="homework" id="abc" onSaved={onSaved} />);
    const repair = await screen.findByRole('button', { name: '关闭随机抽题' });
    await user.click(repair);
    expect(transport.postJson).not.toHaveBeenCalled();
    await user.click(repair);
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1]).toEqual({ expectedRevision: 3, settings: repaired });
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 3, revision: 4, settings: repaired }));
    expect(screen.queryByRole('button', { name: '关闭随机抽题' })).toBeNull();
  });
});

describe('legacy exam deadline panel', () => {
  it('tracks dirty state, rejects invalid onTimeAt cutoffs, and invokes onSaved after commit', async () => {
    const legacyPayload = {
      late: { enabled: false },
      revision: 2,
      beginAt: '2099-11-01T00:00:00.000Z',
      endAt: '2099-11-21T23:59:00.000Z',
    };
    transport.getJson.mockResolvedValueOnce(legacyPayload);
    transport.postJson.mockResolvedValueOnce({
      late: { enabled: false, practice: true },
      revision: 3,
      beginAt: legacyPayload.beginAt,
      endAt: legacyPayload.endAt,
    });
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    const onSaved = vi.fn<() => void>();

    render(<LegacyExamDeadline id="exam-9" onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    const user = userEvent.setup();
    const toggle = await screen.findByRole('switch', { name: '开启截止后作答' });
    expect(screen.getByRole('button', { name: '保存截止后设置' })).toBeDisabled();

    await user.click(toggle);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('button', { name: '保存截止后设置' })).toBeEnabled();

    await user.click(screen.getByRole('radio', { name: '迟交（计入正式成绩）' }));
    const cutoffInput = screen.getByLabelText('按时提交截止');
    expect(cutoffInput).toHaveValue('');
    fireEvent.change(cutoffInput, { target: { value: '2099-11-01T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    expect(await screen.findByText('按时提交截止须晚于开放时间。')).toBeVisible();
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('radio', { name: '自由补题（不计入正式成绩）' }));
    await user.click(screen.getByRole('button', { name: '保存截止后设置' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(transport.postJson).toHaveBeenCalledWith(
      '/teach/exam/exam-9/set-settings',
      { expectedRevision: 2, late: { enabled: false, practice: true } },
      '保存失败',
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});
