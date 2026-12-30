import { useState } from 'react';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS, type SetAuthorization } from '@hydrooj/common';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  it('merges deadline and post-end settings with formal late validation, mutual exclusion, and no duplicate switches (Q39 / A78-A80)', async () => {
    const user = await open('作答与时间');
    expect(screen.getByRole('heading', { name: '截止与赛后' })).toBeVisible();
    expect(screen.queryByRole('switch', { name: '结束后允许查看题目' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '结束后允许补题' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '结束后允许提交' })).toBeNull();
    expect(screen.queryByRole('switch', { name: '允许虚拟参赛' })).toBeNull();

    const lateSwitch = screen.getByRole('switch', { name: '允许正式迟交' });
    const hiddenRadio = screen.getByRole('radio', { name: '禁止查看' });
    const viewOnlyRadio = screen.getByRole('radio', { name: '仅查看' });
    const practiceRadio = screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' });
    expect(lateSwitch).not.toBeChecked();
    expect(viewOnlyRadio).toBeChecked();
    expect(hiddenRadio.getAttribute('name')).toBeTruthy();
    expect(practiceRadio.getAttribute('name')).toBe(hiddenRadio.getAttribute('name'));

    // Switching to formal late disables free practice and requires explicit commit.
    await user.click(lateSwitch);
    expect(practiceRadio).toBeDisabled();
    const cutoffInput = screen.getByLabelText('按时提交截止');
    expect(cutoffInput).toHaveValue('');

    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '放弃未保存更改' }));
    expect(lateSwitch).not.toBeChecked();
    expect(practiceRadio).toBeEnabled();
    expect(transport.postJson).not.toHaveBeenCalled();

    // Selecting free practice autosaves and disables formal late with a clear explanation.
    await user.click(practiceRadio);
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1].settings.late).toEqual({ enabled: false, practice: true });
    expect(transport.postJson.mock.calls[0][1].allowPostContestView).toBe(true);
    expect(transport.postJson.mock.calls[0][1].allowPostContestSubmit).toBe(true);
    expect(lateSwitch).toBeDisabled();

    // Switching back to view_only re-enables formal late.
    await user.click(viewOnlyRadio);
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(transport.postJson.mock.calls[1][1].settings.late).toEqual({ enabled: false });
    expect(transport.postJson.mock.calls[1][1].allowPostContestView).toBe(true);
    expect(lateSwitch).toBeEnabled();

    await user.click(lateSwitch);
    const cutoffAgain = screen.getByLabelText('按时提交截止');
    expect(cutoffAgain).toHaveValue('');

    await user.click(screen.getByRole('button', { name: '保存正式迟交设置' }));
    expect(await screen.findByText('请填写有效的按时提交截止时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(2);

    fireEvent.change(cutoffAgain, { target: { value: '2099-11-01T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存正式迟交设置' }));
    expect(await screen.findByText('按时提交截止须晚于开放时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(2);

    fireEvent.change(cutoffAgain, { target: { value: '2099-11-23T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存正式迟交设置' }));
    expect(await screen.findByText('按时提交截止须早于统一结束时间。')).toBeVisible();
    expect(transport.postJson).toHaveBeenCalledTimes(2);

    fireEvent.change(cutoffAgain, { target: { value: '2099-11-10T12:00' } });
    await user.click(screen.getByRole('button', { name: '保存正式迟交设置' }));
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(3);
    expect(transport.postJson.mock.calls[2][1].settings.late).toMatchObject({ enabled: true, rules: { 0: 0.8 } });
    expect(transport.postJson.mock.calls[2][1].settings.late).not.toHaveProperty('practice');
    expect(transport.postJson.mock.calls[2][1]).not.toHaveProperty('allowPostContestView');
    expect(transport.postJson.mock.calls[2][1]).not.toHaveProperty('allowPostContestPractice');
    expect(transport.postJson.mock.calls[2][1]).not.toHaveProperty('allowPostContestSubmit');

    // Old duplicate panel under 高级规则 is removed.
    await user.click(screen.getByRole('tab', { name: '高级规则' }));
    expect(screen.queryByRole('heading', { name: '竞赛与赛后' })).toBeNull();
  });

  it('shows a single post-exam buffer field per entryMode and preserves explicit 0 on client exams (Q14-Q16)', async () => {
    // 1. Web exam shows ONLY 考后缓冲（分钟）
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      purpose: 'exam',
      rule: 'exam',
      entryMode: 'open',
      postExamBufferMinutes: 0,
      clientLoginBlockAfterMinutes: 30,
    });
    const first = render(<SetAdvancedSettings type="exam" id="web-1" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    const webBuffer = screen.getByLabelText('考后缓冲（分钟）');
    expect(webBuffer).toHaveValue(0);
    expect(screen.queryByLabelText('考后封锁与缓冲（分钟）')).toBeNull();

    fireEvent.change(webBuffer, { target: { value: '-2' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/非负整数/);
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    fireEvent.change(webBuffer, { target: { value: '12' } });
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({ postExamBufferMinutes: 12 });
    expect(transport.postJson.mock.calls[0][1]).not.toHaveProperty('clientLoginBlockAfterMinutes');
    first.unmount();

    // 2. Client-required exam shows ONLY 考后封锁与缓冲（分钟） and preserves explicit 0.
    transport.postJson.mockClear();
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      purpose: 'exam',
      rule: 'exam',
      entryMode: 'client_required',
      postExamBufferMinutes: 0,
      clientLoginBlockAfterMinutes: 0,
    });
    render(<SetAdvancedSettings type="exam" id="client-1" />);
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    const clientBuffer = screen.getByLabelText('考后封锁与缓冲（分钟）');
    expect(clientBuffer).toHaveValue(0);
    expect(screen.queryByLabelText('考后缓冲（分钟）')).toBeNull();

    fireEvent.change(clientBuffer, { target: { value: '15' } });
    await saved();
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({ clientLoginBlockAfterMinutes: 15 });
    expect(transport.postJson.mock.calls[0][1]).not.toHaveProperty('postExamBufferMinutes');

    fireEvent.change(clientBuffer, { target: { value: '0' } });
    await saved();
    expect(transport.postJson.mock.calls[1][1]).toMatchObject({ clientLoginBlockAfterMinutes: 0 });
    expect(clientBuffer).toHaveValue(0);
  });

  it('omits untouched post-end tri-state flags on unrelated saves across all 27 flag combinations and only shows virtual/practice where supported (X05 / A78)', async () => {
    const tri = [undefined, true, false] as const;
    for (const view of tri) {
      for (const practice of tri) {
        for (const submit of tri) {
          const raw: Record<string, unknown> = {
            ...response(),
            purpose: 'contest',
            rule: 'acm',
          };
          if (view !== undefined) raw.allowPostContestView = view;
          if (practice !== undefined) raw.allowPostContestPractice = practice;
          if (submit !== undefined) raw.allowPostContestSubmit = submit;
          const initial = parseResponse(raw);
          const draft = draftOf(initial);
          const req = settingsRequest({ ...draft, basic: { ...initial.basic!, title: '仅改标题' } }, initial, {
            purpose: 'contest',
            rule: 'acm',
            participationMode: 'individual',
          });
          expect(Object.hasOwn(req, 'allowPostContestView')).toBe(false);
          expect(Object.hasOwn(req, 'allowPostContestPractice')).toBe(false);
          expect(Object.hasOwn(req, 'allowPostContestSubmit')).toBe(false);
        }
      }
    }

    // Individual ACM contest shows virtual switch + 3-state access, and selecting 仅查看 writes all 3 cleanly (A78).
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      purpose: 'contest',
      rule: 'acm',
      allowVirtual: true,
      allowPostContestView: true,
      allowPostContestPractice: true,
      allowPostContestSubmit: true,
      audience: {
        participantScopeMode: 'none',
        participantGroupIds: [],
        participantSchoolIds: [],
        _code: '',
        participationMode: 'individual',
        participationRevision: 0,
        activeTeamCount: 0,
        teamModeClearConfirmation: '',
      },
    });
    const acmView = render(<SetAdvancedSettings type="acm" id="acm-1" />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    expect(screen.getByRole('switch', { name: '允许虚拟参赛' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: '仅查看' }));
    await saved();
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({
      allowPostContestView: true,
      allowPostContestPractice: false,
      allowPostContestSubmit: false,
    });
    acmView.unmount();

    // New configured contest (rule='contest') shows virtual switch (individual) but does NOT expand unsupported free practice.
    transport.postJson.mockClear();
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      purpose: 'contest',
      rule: 'contest',
      audience: {
        participantScopeMode: 'none',
        participantGroupIds: [],
        participantSchoolIds: [],
        _code: '',
        participationMode: 'individual',
        participationRevision: 0,
        activeTeamCount: 0,
        teamModeClearConfirmation: '',
      },
    });
    render(<SetAdvancedSettings type="exam" id="contest-new" />);
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    expect(screen.getByRole('switch', { name: '允许虚拟参赛' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '禁止查看' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '仅查看' })).toBeChecked();
    expect(screen.queryByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeNull();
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
  it('merges buffer, 3-state post-end access, and formal late validation and invokes onSaved after commit', async () => {
    const legacyPayload = {
      late: { enabled: false },
      revision: 2,
      beginAt: '2099-11-01T00:00:00.000Z',
      endAt: '2099-11-21T23:59:00.000Z',
      entryMode: 'client_required',
      postExamBufferMinutes: 0,
      clientLoginBlockAfterMinutes: 0,
      allowPostContestView: true,
      allowPostContestSubmit: true,
    };
    transport.getJson.mockResolvedValueOnce(legacyPayload);
    transport.postJson.mockResolvedValueOnce({
      ...legacyPayload,
      late: { enabled: false, practice: true },
      revision: 3,
      clientLoginBlockAfterMinutes: 10,
    });
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    const onSaved = vi.fn<() => void>();

    render(<LegacyExamDeadline id="exam-9" onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: '截止与赛后' })).toBeVisible();
    const bufferInput = screen.getByLabelText('考后封锁与缓冲（分钟）');
    expect(bufferInput).toHaveValue(0);
    expect(screen.queryByLabelText('考后缓冲（分钟）')).toBeNull();
    const lateSwitch = screen.getByRole('switch', { name: '允许正式迟交' });
    expect(screen.getByRole('radio', { name: '仅查看' })).toBeChecked();
    expect(screen.getByRole('button', { name: '保存截止与赛后设置' })).toBeDisabled();

    await user.click(lateSwitch);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存截止与赛后设置' })).toBeEnabled();

    const cutoffInput = screen.getByLabelText('按时提交截止');
    expect(cutoffInput).toHaveValue('');
    fireEvent.change(cutoffInput, { target: { value: '2099-11-01T00:00' } });
    await user.click(screen.getByRole('button', { name: '保存截止与赛后设置' }));
    expect(await screen.findByText('按时提交截止须晚于开放时间。')).toBeVisible();
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(lateSwitch);
    fireEvent.change(bufferInput, { target: { value: '10' } });
    await user.click(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' }));
    await user.click(screen.getByRole('button', { name: '保存截止与赛后设置' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(transport.postJson).toHaveBeenCalledWith(
      '/teach/exam/exam-9/set-settings',
      {
        expectedRevision: 2,
        late: { enabled: false, practice: true },
        allowPostContestView: true,
        allowPostContestSubmit: true,
        clientLoginBlockAfterMinutes: 10,
      },
      '保存失败',
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('preserves existing free practice after view_only -> formal late on/off -> practice roundtrip in both SetAdvancedSettings and LegacyExamDeadline', async () => {
    // 1. LegacyExamDeadline
    const legacyPracticePayload = {
      late: { enabled: false, practice: true },
      revision: 2,
      beginAt: '2099-11-01T00:00:00.000Z',
      endAt: '2099-11-21T23:59:00.000Z',
      entryMode: 'client_required',
      postExamBufferMinutes: 0,
      clientLoginBlockAfterMinutes: 5,
      allowPostContestView: true,
      allowPostContestSubmit: true,
    };
    transport.getJson.mockResolvedValueOnce(legacyPracticePayload);
    transport.postJson.mockResolvedValueOnce({
      ...legacyPracticePayload,
      revision: 3,
      clientLoginBlockAfterMinutes: 15,
    });
    const onDirtyChange = vi.fn<(dirty: boolean) => void>();
    const first = render(<LegacyExamDeadline id="exam-practice" onDirtyChange={onDirtyChange} />);
    const user = userEvent.setup();
    expect(await screen.findByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeChecked();
    const saveLegacyBtn = screen.getByRole('button', { name: '保存截止与赛后设置' });
    expect(saveLegacyBtn).toBeDisabled();

    await user.click(screen.getByRole('radio', { name: '仅查看' }));
    const legacyLate = screen.getByRole('switch', { name: '允许正式迟交' });
    await user.click(legacyLate);
    await user.click(legacyLate);
    await user.click(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' }));

    expect(saveLegacyBtn).toBeDisabled();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);

    fireEvent.change(screen.getByLabelText('考后封锁与缓冲（分钟）'), { target: { value: '15' } });
    expect(saveLegacyBtn).toBeEnabled();
    await user.click(saveLegacyBtn);
    await waitFor(() => expect(transport.postJson).toHaveBeenCalledTimes(1));
    expect(transport.postJson).toHaveBeenCalledWith(
      '/teach/exam/exam-practice/set-settings',
      {
        expectedRevision: 2,
        late: { enabled: false, practice: true },
        clientLoginBlockAfterMinutes: 15,
      },
      '保存失败',
    );
    first.unmount();

    // 2. Configured SetAdvancedSettings
    transport.postJson.mockClear();
    const configuredPractice = {
      ...response(),
      purpose: 'homework',
      rule: 'homework',
      entryMode: 'open',
      postExamBufferMinutes: 0,
      clientLoginBlockAfterMinutes: 30,
      allowPostContestView: true,
      allowPostContestSubmit: true,
      settings: {
        ...createDraftConfig('homework').settings,
        late: { enabled: false as const, practice: true as const },
      },
    };
    transport.getJson.mockResolvedValueOnce(configuredPractice);
    render(<SetAdvancedSettings type="homework" id="hw-practice" />);
    await user.click(await screen.findByRole('tab', { name: '作答与时间' }));
    expect(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' })).toBeChecked();
    const saveLateBtn = screen.getByRole('button', { name: '保存正式迟交设置' });
    expect(saveLateBtn).toBeDisabled();

    await user.click(screen.getByRole('radio', { name: '仅查看' }));
    const cfgLate = screen.getByRole('switch', { name: '允许正式迟交' });
    await user.click(cfgLate);
    await user.click(cfgLate);
    await user.click(screen.getByRole('radio', { name: '允许自由补题（不计入正式成绩）' }));

    expect(saveLateBtn).toBeDisabled();
    expect(screen.getByText('所有更改已保存')).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('考后缓冲（分钟）'), { target: { value: '6' } });
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1].settings.late).toEqual({ enabled: false, practice: true });
    expect(transport.postJson.mock.calls[0][1].postExamBufferMinutes).toBe(6);
  });

  it('rejects buffer minutes exceeding 525600 in set-settings-model (#72)', () => {
    expect(() => parseResponse({ ...response(), postExamBufferMinutes: 525_601 })).toThrow(/525600/);
    expect(() => parseResponse({ ...response(), clientLoginBlockAfterMinutes: 525_601 })).toThrow(/525600/);
    const initial = parseResponse({
      ...response(),
      entryMode: 'client_required',
      clientLoginBlockAfterMinutes: 30,
    });
    const draft = { ...draftOf(initial), clientLoginBlockAfterMinutes: 525_601 };
    expect(() => settingsRequest(draft, initial)).toThrow(/525600/);
  });

  it('pauses autosave and exposes inline one-click lockAt clear when rescheduling moves basic window past stored lockAt (X1-B3)', async () => {
    transport.getJson.mockResolvedValue({
      ...response(),
      beginAt: '2099-11-01T00:00:00.000Z',
      endAt: '2099-11-01T02:00:00.000Z',
      lockAt: '2099-11-01T01:30:00.000Z',
      basic: {
        title: '期中赛',
        content: '',
        beginAt: '2099-11-01T00:00:00.000Z',
        endAt: '2099-11-01T02:00:00.000Z',
        hidden: false,
        maintainer: [],
      },
    });
    const user = await open('作答与时间');
    fireEvent.change(screen.getByLabelText('开放时间'), { target: { value: '2099-11-02T00:00' } });
    fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '2099-11-02T02:00' } });

    expect(screen.getByRole('alert')).toHaveTextContent(/封榜时间/);
    const clearBtn = screen.getByRole('button', { name: '清除封榜时间并保存' });
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(clearBtn);
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({
      lockAt: null,
      basic: {
        beginAt: new Date('2099-11-02T00:00').toISOString(),
        endAt: new Date('2099-11-02T02:00').toISOString(),
      },
    });
  });

  it('disables onlyAfterFail when passScore is null and guards extra > 0 with legacy onlyAfterFail (X1-B4)', async () => {
    const user = await open('高级规则');
    const onlyAfterFailSwitch = screen.getByRole('switch', { name: '只有不及格才能重做' });
    expect(onlyAfterFailSwitch).toBeDisabled();

    // Migrated legacy exam doc may start with { extra: 0, onlyAfterFail: true, passScore: null }
    cleanup();
    const migrated = response();
    migrated.settings.retake = { extra: 0, onlyAfterFail: true, requireFullWindow: false, passScore: null, pick: 'last_round' };
    transport.getJson.mockResolvedValueOnce(migrated);
    transport.postJson.mockClear();
    render(<SetAdvancedSettings type="homework" id="abc" />);
    await user.click(await screen.findByRole('tab', { name: '高级规则' }));

    fireEvent.change(screen.getByLabelText('允许重新作答次数'), { target: { value: '2' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/及格线/);
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '关闭「只有不及格才能重做」并保存' }));
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1].settings.retake).toMatchObject({
      extra: 2,
      onlyAfterFail: false,
      passScore: null,
    });
  });

  it('preserves valid sub-minute lockAt precision when editing unrelated fields (W3-O-F2 / X1-B3)', async () => {
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      lockAt: '2099-11-01T00:00:30.000Z',
      basic: {
        title: '期中赛',
        content: '',
        beginAt: '2099-11-01T00:00:12.345Z',
        endAt: '2099-11-01T02:00:00.000Z',
        hidden: false,
        maintainer: [],
      },
    });
    const user = await open();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '期中赛（更新）' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1]).toMatchObject({
      lockAt: '2099-11-01T00:00:30.000Z',
      basic: {
        title: '期中赛（更新）',
        beginAt: '2099-11-01T00:00:12.345Z',
        endAt: '2099-11-01T02:00:00.000Z',
      },
    });

    await user.click(screen.getByRole('tab', { name: '成绩与反馈' }));
    fireEvent.change(screen.getByLabelText('及格线（分，留空不设）'), { target: { value: '60' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(2);
    expect(transport.postJson.mock.calls[1][1].lockAt).toBe('2099-11-01T00:00:30.000Z');
  });

  it('catches invalid sub-minute lockAt at or after endAt inside the same minute as area lockAt (W3-O-F2 / X1-B3)', async () => {
    transport.getJson.mockResolvedValueOnce({
      ...response(),
      lockAt: '2099-11-01T01:59:45.000Z',
      basic: {
        title: '期末赛',
        content: '',
        beginAt: '2099-11-01T00:00:00.000Z',
        endAt: '2099-11-01T01:59:30.000Z',
        hidden: false,
        maintainer: [],
      },
    });
    const user = await open();
    fireEvent.change(screen.getByLabelText('题目集名称'), { target: { value: '期末赛（更新）' } });
    expect(screen.getByRole('alert')).toHaveTextContent(/封榜时间/);
    await new Promise((resolve) => setTimeout(resolve, 950));
    expect(transport.postJson).not.toHaveBeenCalled();

    await user.click(screen.getByRole('tab', { name: '作答与时间' }));
    await user.click(screen.getByRole('button', { name: '清除封榜时间并保存' }));
    await saved();
    expect(transport.postJson).toHaveBeenCalledTimes(1);
    expect(transport.postJson.mock.calls[0][1].lockAt).toBeNull();
  });
});
