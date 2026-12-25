import { useState } from 'react';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS } from '@hydrooj/common';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AudienceField, type AudienceValue } from '@/components/teach/audience-field';
import { GroupRefPicker, type GroupRefOption } from '@/components/teach/group-ref-picker';
import { StatsGroupFields } from '@/components/stats-group-filter';
import { DialogHost } from '@/components/ui/dialog';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { ContestScoreboardPage } from '@/pages/contests';
import type { TeachWorkbenchPayload } from '@/pages/teach/model';
import { LegacySnapshotProvider, WorkbenchDirtyProvider } from '@/pages/teach/settings-kit';
import { StudentsTab } from '@/pages/teach/tabs/students';

const GROUP_A = '64b000000000000000000001';
const GROUP_B = '64b000000000000000000002';
const GROUP_OLD = '64b000000000000000000003';
const SET_ID = '64b7c3a2e4b0f96d1a2c3d99';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeBootstrap(data: unknown, templateName = 'contest_scoreboard.html'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-16T08:00:00.000Z',
    user: {
      id: 7,
      name: 'teacher',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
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
      contestDetail: '/contest/__TID__',
      homeworkDetail: '/homework/__TID__',
      records: '/record',
      userDetail: '/user/__UID__',
      problemDetail: '/p/__PID__',
    } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

function configuredPayload(legacyAssign: string[] = []): TeachWorkbenchPayload {
  return {
    container: {
      type: 'exam',
      id: SET_ID,
      rule: 'exam',
      title: '统一权限测验',
      status: 'upcoming',
      beginAt: '2099-10-16T06:00:00.000Z',
      endAt: '2099-10-16T11:00:00.000Z',
      durationMinutes: null,
      penaltySince: null,
      lockAt: null,
      audience: { mode: 'groups', groupNames: ['软工一班', '签到班'], schoolNames: [], boundStudentCount: 40 },
      owner: { uid: 7, name: '王老师' },
      maintainers: [],
      createdAt: '2026-10-01T00:00:00.000Z',
      schoolShared: null,
      copiedFrom: null,
      examPassScore: null,
      examAttemptLimit: null,
      participationMode: 'individual',
      vigilEnabled: false,
      entryMode: 'open',
      setPublication: 'published',
      setPurpose: 'exam',
      links: {
        studentView: `/contest/${SET_ID}`,
        scoreboard: `/contest/${SET_ID}/scoreboard`,
        manage: null,
        users: null,
        clarification: null,
        grading: null,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${SET_ID}/management`,
        redemption: null,
      },
    },
    paper: { problems: [], stages: null, examPaperQuotas: null },
    stats: {
      participantCount: 0,
      startedCount: null,
      finalizedCount: null,
      submittedCount: null,
      recordCount: null,
      audienceCount: 40,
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
    legacyAssign,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

describe('unified group picker and W2 flows', () => {
  it('renders schoolName · groupName with origin, ownership, archived, and removable badges in GroupRefPicker', async () => {
    const user = userEvent.setup();
    const options: GroupRefOption[] = [
      { id: GROUP_A, name: '软工一班', schoolName: '民航大学', state: 'active', kind: 'own', attachable: true, origin: 'local' },
      { id: GROUP_B, name: '签到同步班', schoolName: '民航大学', state: 'active', kind: 'school', attachable: true, origin: 'classsignin' },
      { id: GROUP_OLD, name: '旧同事班', schoolName: '民航大学', state: 'archived', kind: 'other-teacher', attachable: false },
    ];
    function Harness() {
      const [selected, setSelected] = useState<GroupRefOption[]>([options[2]]);
      return (
        <GroupRefPicker
          options={options}
          value={selected}
          onChange={setSelected}
          attachedIds={new Set([GROUP_OLD])}
        />
      );
    }

    render(<Harness />);
    expect(screen.getByText('民航大学 · 旧同事班')).toBeInTheDocument();
    expect(screen.getByText('已归档')).toBeInTheDocument();
    expect(screen.getByText('仅可移除')).toBeInTheDocument();

    await user.click(screen.getByRole('textbox'));
    expect(screen.getByRole('button', { name: '民航大学 · 软工一班我的' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '民航大学 · 签到同步班学校签到同步' })).toBeInTheDocument();
  });

  it('hides 所有人 for homework (allowAll=false) and shows redeem-only option for practice (allowRedeemOnly=true)', async () => {
    const user = userEvent.setup();
    const onHomeworkChange = vi.fn<(next: AudienceValue) => void>();
    const hw = render(
      <AudienceField
        name="hw"
        value={{ mode: 'groups', groupIds: [], schoolIds: [] }}
        onChange={onHomeworkChange}
        allowAll={false}
        allowSchools={false}
        groups={[{ id: GROUP_A, name: '软工一班', schoolName: '民航大学', state: 'active', kind: 'own', attachable: true }]}
        schools={[]}
        allDescription="登录即可看到"
      />,
    );
    expect(screen.queryByRole('radio', { name: /所有人/ })).toBeNull();
    expect(screen.getByRole('radio', { name: /指定用户组/ })).toBeChecked();
    hw.unmount();

    const onPracticeChange = vi.fn<(next: AudienceValue) => void>();
    render(
      <AudienceField
        name="practice"
        value={{ mode: 'all', groupIds: [], schoolIds: [] }}
        onChange={onPracticeChange}
        allowAll
        allowSchools={false}
        allowRedeemOnly
        groups={[]}
        schools={[]}
        allDescription="登录即可看到"
      />,
    );
    const redeem = screen.getByRole('radio', { name: /仅通过兑换码/ });
    expect(redeem).toBeInTheDocument();
    await user.click(redeem);
    expect(onPracticeChange).toHaveBeenLastCalledWith({ mode: 'redeem_only', groupIds: [], schoolIds: [] });
  });

  it('unifies audience and group permissions in ConfiguredStudentsTab with removal cleanup confirm and legacyAssign clear', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    const baseSettings = createDraftConfig('exam').settings;
    baseSettings.authorization = {
      defaults: SET_DEFAULT_PERMISSIONS,
      groups: [
        { ...SET_DEFAULT_PERMISSIONS, groupId: GROUP_A, records: 'list' },
        { ...SET_DEFAULT_PERMISSIONS, groupId: GROUP_B, records: 'details' },
      ],
    };
    let serverState = {
      basic: { title: '统一权限测验', content: '', beginAt: '2099-10-16T06:00:00.000Z', endAt: '2099-10-16T11:00:00.000Z', maintainer: [], hidden: false },
      settings: baseSettings,
      revision: 5,
      lockAt: null,
      langs: [],
      languageOptions: [],
      groups: [
        { _id: GROUP_A, name: '软工一班', schoolName: '民航大学', state: 'active', kind: 'own', attachable: true },
        { _id: GROUP_B, name: '签到同步班', schoolName: '民航大学', state: 'active', kind: 'school', attachable: true, origin: 'classsignin' },
      ],
      schools: [],
      audience: {
        participantScopeMode: 'groups',
        participantGroupIds: [GROUP_A, GROUP_B],
        participantSchoolIds: [],
        _code: '',
        participationMode: 'individual',
        participationRevision: 1,
        activeTeamCount: 0,
        teamModeClearConfirmation: '',
      },
      legacyAssign: ['legacy-2024-class'],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (path.endsWith('/clear-legacy-assign') && init?.method === 'POST') {
        postedBodies.push({ path, body: {} });
        serverState = { ...serverState, legacyAssign: [] };
        return jsonResponse({ ok: true, legacyAssign: [], cleared: ['legacy-2024-class'] });
      }
      if (path.endsWith('/set-settings')) {
        if (init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          postedBodies.push({ path, body: parsed });
          serverState = {
            ...serverState,
            settings: parsed.settings as typeof serverState.settings,
            audience: { ...serverState.audience, ...(parsed.audience as Record<string, unknown>) },
            revision: (parsed.expectedRevision as number) + 1,
          };
        }
        return jsonResponse(serverState);
      }
      return jsonResponse({}, 404);
    }));

    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={SET_ID}>
          <StudentsTab payload={configuredPayload(['legacy-2024-class'])} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    // 1. Legacy assign warning + one-click clear flow
    expect(await screen.findByText(/检测到历史旧分配（assign）：legacy-2024-class/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '一键清空旧分配' }));
    const clearDialog = await screen.findByRole('dialog', { name: '清空历史旧分配？' });
    await user.click(within(clearDialog).getByRole('button', { name: '确认清空' }));
    await waitFor(() => {
      expect(screen.queryByText(/检测到历史旧分配/)).toBeNull();
    });
    expect(postedBodies.some((entry) => entry.path.endsWith('/clear-legacy-assign'))).toBe(true);

    // 2. Remove GROUP_B from participant groups -> warns about stray group permission -> confirm cleans and posts atomically
    const chipB = screen
      .getAllByText('民航大学 · 签到同步班')
      .map((el) => el.closest('span[role="button"]'))
      .find((el): el is HTMLElement => el instanceof HTMLElement);
    const removeB = chipB?.querySelector('button[aria-label="移除"]');
    if (!(removeB instanceof HTMLButtonElement)) throw new Error('missing remove button for GROUP_B');
    await user.click(removeB);
    expect(await screen.findByText(/已从参与范围移除的用户组.*签到同步班.*保存时将同步清理/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '保存' }));
    const cleanupDialog = await screen.findByRole('dialog', { name: '同步清理分组权限？' });
    await user.click(within(cleanupDialog).getByRole('button', { name: '清理并保存' }));

    await waitFor(() => {
      expect(postedBodies.some((entry) => entry.path.endsWith('/set-settings'))).toBe(true);
    });
    const savedCall = postedBodies.find((entry) => entry.path.endsWith('/set-settings'))!;
    expect(savedCall.body.expectedRevision).toBe(5);
    expect(savedCall.body.audience).toMatchObject({
      participantScopeMode: 'groups',
      participantGroupIds: [GROUP_A],
    });
    const savedAuth = (savedCall.body.settings as { authorization?: { groups: Array<{ groupId: string }> } }).authorization;
    expect(savedAuth?.groups.map((g) => g.groupId)).toEqual([GROUP_A]);
  });

  it('merges student visibility & scoreboard lock with group permissions in ConfiguredStudentsTab and saves atomically', async () => {
    const user = userEvent.setup();
    const postedBodies: Array<Record<string, unknown>> = [];
    const baseSettings = createDraftConfig('exam').settings;
    baseSettings.scoreboard = 'off';
    baseSettings.experience = {
      ...SET_EXPERIENCE_DEFAULTS,
      announcement: '考前通知正文',
      discussion: false,
      allowSelfTest: false,
      prohibitCodePaste: true,
      autoSaveBeforeEnd: true,
    };
    let serverState: Record<string, unknown> = {
      basic: {
        title: '合并可见性测验',
        content: '',
        beginAt: '2099-10-01T00:00:00.000Z',
        endAt: '2099-10-20T00:00:00.000Z',
        maintainer: [],
        hidden: false,
      },
      settings: baseSettings,
      revision: 5,
      lockAt: null,
      langs: [],
      languageOptions: [],
      groups: [
        { _id: GROUP_A, name: '软工一班', schoolName: '民航大学', state: 'active', kind: 'own', attachable: true },
      ],
      schools: [],
      audience: {
        participantScopeMode: 'groups',
        participantGroupIds: [GROUP_A],
        participantSchoolIds: [],
        _code: '',
        participationMode: 'individual',
        participationRevision: 1,
        activeTeamCount: 0,
        teamModeClearConfirmation: '',
      },
      legacyAssign: [],
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (path.endsWith('/set-settings')) {
        if (init?.method === 'POST') {
          const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
          postedBodies.push(parsed);
          serverState = {
            ...serverState,
            settings: parsed.settings,
            lockAt: parsed.lockAt,
            audience: { ...(serverState.audience as Record<string, unknown>), ...(parsed.audience as Record<string, unknown>) },
            revision: (parsed.expectedRevision as number) + 1,
          };
        }
        return jsonResponse(serverState);
      }
      return jsonResponse({}, 404);
    }));

    const payload = configuredPayload();
    payload.container.beginAt = '2099-10-01T00:00:00.000Z';
    payload.container.endAt = '2099-10-20T00:00:00.000Z';

    render(
      <WorkbenchDirtyProvider>
        <LegacySnapshotProvider type="exam" id={SET_ID}>
          <StudentsTab payload={payload} onNavigateTab={() => undefined} />
        </LegacySnapshotProvider>
        <DialogHost />
      </WorkbenchDirtyProvider>,
    );

    expect(await screen.findByText('排行榜与封榜')).toBeVisible();
    expect(screen.getByText('题目与结果展示')).toBeVisible();
    expect(screen.getByText('全局已关闭')).toBeVisible();

    await user.click(screen.getByRole('combobox', { name: '排名开放时间' }));
    await user.click(screen.getByRole('option', { name: '实时' }));
    expect(screen.queryByText('全局已关闭')).toBeNull();
    expect(screen.getByText('配合全局「排名开放时间（实时）」生效。')).toBeVisible();

    await user.click(screen.getByRole('switch', { name: '排名显示学生姓名' }));
    await user.click(screen.getByRole('switch', { name: '显示题目难度' }));
    await user.click(screen.getByRole('switch', { name: '隐藏测试点详情' }));
    await user.click(screen.getByRole('switch', { name: '隐藏总分' }));

    const lockInput = screen.getByLabelText('封榜开始');
    fireEvent.change(lockInput, { target: { value: '2099-10-25T12:00' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('封榜时间必须在开放时间内。')).toBeVisible();
    expect(postedBodies).toHaveLength(0);

    fireEvent.change(lockInput, { target: { value: '2099-10-10T12:00' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));

    expect(postedBodies[0]).toMatchObject({
      expectedRevision: 5,
      lockAt: new Date('2099-10-10T12:00').toISOString(),
      settings: {
        scoreboard: 'live',
        experience: {
          announcement: '考前通知正文',
          discussion: false,
          allowSelfTest: false,
          prohibitCodePaste: true,
          autoSaveBeforeEnd: true,
          showDisplayName: true,
          showDifficulty: true,
          hideTestCases: true,
          hideTotalScore: true,
        },
      },
    });

    fireEvent.change(screen.getByLabelText('封榜开始'), { target: { value: '' } });
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(postedBodies).toHaveLength(2));
    expect(postedBodies[1]?.expectedRevision).toBe(6);
    expect(postedBodies[1]?.lockAt).toBeNull();
  });

  it('filters ContestScoreboardPage by userbind group for managers with URL sync and hides filter for ordinary students', async () => {
    const user = userEvent.setup();
    const baseData = {
      tdoc: { _id: SET_ID, docId: SET_ID, title: 'ACM 校赛', rule: 'acm', pids: [101], participationMode: 'individual' },
      rows: [
        [{ type: 'rank', value: '#' }, { type: 'user', value: '选手' }],
        [{ type: 'rank', value: 1 }, { type: 'user', value: 11, raw: 11 }],
        [{ type: 'rank', value: 2 }, { type: 'user', value: 12, raw: 12 }],
      ],
      udict: {
        11: { _id: 11, uname: 'alice' },
        12: { _id: 12, uname: 'bob' },
      },
      pdict: {},
      studentDict: {
        11: { studentId: '2026001', realName: '甲生', groupIds: [GROUP_A] },
        12: { studentId: '2026002', realName: '乙生', groupIds: [GROUP_B] },
      },
      scoreboardGroups: [
        { _id: GROUP_A, name: '软工一班', schoolName: '民航大学', state: 'active', kind: 'own', attachable: true },
        { _id: GROUP_B, name: '签到同步班', schoolName: '民航大学', state: 'active', kind: 'school', attachable: true, origin: 'classsignin' },
      ],
    };

    const managerView = render(
      <BootstrapProvider bootstrap={makeBootstrap(baseData)}>
        <ContestScoreboardPage />
      </BootstrapProvider>,
    );

    expect(screen.getByText('甲生')).toBeInTheDocument();
    expect(screen.getByText('乙生')).toBeInTheDocument();
    const filterTrigger = screen.getByRole('combobox', { name: '按用户组筛选' });
    await user.click(filterTrigger);
    await user.click(screen.getByRole('option', { name: /签到同步班/ }));

    expect(screen.queryByText('甲生')).toBeNull();
    expect(screen.getByText('乙生')).toBeInTheDocument();
    expect(new URLSearchParams(window.location.search).get('groupId')).toBe(GROUP_B);
    managerView.unmount();

    // Student view: empty scoreboardGroups & studentDict -> dropdown hidden completely
    window.history.replaceState(null, '', '/');
    render(
      <BootstrapProvider bootstrap={makeBootstrap({ ...baseData, studentDict: {}, scoreboardGroups: [], groups: [] })}>
        <ContestScoreboardPage />
      </BootstrapProvider>,
    );
    expect(screen.queryByRole('combobox', { name: '按用户组筛选' })).toBeNull();
  });

  it('renders school name and origin badge inside StatsGroupFields', async () => {
    const user = userEvent.setup();
    render(
      <StatsGroupFields
        groups={[
          { _id: GROUP_B, name: '签到同步班', schoolName: '民航大学', state: 'active', kind: 'school', attachable: true, origin: 'classsignin' },
        ]}
        selectedIds={[]}
        hint="按用户组统计"
      />,
    );
    await user.click(screen.getByPlaceholderText('搜索用户组'));
    expect(screen.getByRole('button', { name: '民航大学 · 签到同步班学校签到同步' })).toBeInTheDocument();
  });
});
