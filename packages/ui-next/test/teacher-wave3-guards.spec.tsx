import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileUploaderProps } from '@/components/uploader';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import { AdminCollectEditPage, AdminCollectListPage, AdminCollectStatsPage } from '@/pages/admin-collect';
import { ContestEditPage } from '@/pages/contest-manage';
import { CourseVideoEditor } from '@/pages/course/video-editor';

const capturedUploader = vi.hoisted(() => ({ endpoint: '' }));

vi.mock('@/components/uploader', () => ({
  FileUploader: (props: FileUploaderProps) => {
    capturedUploader.endpoint = props.endpoint;
    return <div data-testid="mock-video-uploader" data-endpoint={props.endpoint} />;
  },
}));

vi.mock('@/components/markdown-renderer', () => ({
  MarkdownEditor: ({ name, value }: { name?: string; value?: string }) => (
    <textarea aria-label="说明" name={name} defaultValue={typeof value === 'string' ? value : ''} />
  ),
  MarkdownView: ({ content }: { content: string }) => <div>{content}</div>,
}));

vi.mock('@/lib/download-zip', () => ({
  downloadZip: vi.fn().mockResolvedValue(undefined),
}));

function makeBootstrap(templateName: string, data: Record<string, unknown>, domainId = 'schoolA'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-14T00:00:00.000Z',
    user: {
      id: 7,
      name: 'teacher_a',
      mail: 'teacher@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: -1,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
      canManageCollect: true,
    },
    domain: { id: domainId, name: '学校 A', bulletin: '', avatar: '' },
    urls: {
      home: `/d/${domainId}/`,
      contestDetail: `/d/${domainId}/contest/__TID__`,
      problems: `/d/${domainId}/p`,
    } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  capturedUploader.endpoint = '';
  window.history.replaceState(null, '', '/');
});

describe('f13: ContestEditPage disables rated for setConfig contests', () => {
  it('disables rated switch, posts rated=false, and explains why for rule=contest / setConfig while preserving legacy acm', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ events: [], total: 0 }))));
    const baseData = {
      page_name: 'contest_edit',
      rules: { acm: 'ACM', oi: 'OI', contest: '新版比赛' },
      duration: 2,
      beginAt: '2026-12-20T09:00:00.000Z',
      pids: '',
      canAutoHideProblems: true,
      scopeSchools: [],
      scopeGroups: [],
      teamBatches: [],
    };

    const user = userEvent.setup();
    const first = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('contest_edit.html', {
          ...baseData,
          tdoc: {
            docId: '66b700000000000000000101',
            title: '新版题目集比赛',
            rule: 'contest',
            rated: true,
            setConfig: { schemaVersion: 1 },
          },
        })}
      >
        <ContestEditPage />
      </BootstrapProvider>,
    );

    await user.click(screen.getByRole('button', { name: '比赛设置' }));
    const ratedSwitch = screen.getByRole('switch', { name: /计入 Rating/ });
    expect(ratedSwitch).toBeDisabled();
    expect(ratedSwitch).not.toBeChecked();
    expect(screen.getByText('新版题目集暂不支持开启 Rated 计分。')).toBeInTheDocument();
    const hiddenRated = first.container.querySelector<HTMLInputElement>('input[type="hidden"][name="rated"]');
    expect(hiddenRated?.value).toBe('false');
    first.unmount();

    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('contest_edit.html', {
          ...baseData,
          tdoc: {
            docId: '66b700000000000000000102',
            title: '传统 ACM 比赛',
            rule: 'acm',
            rated: true,
          },
        })}
      >
        <ContestEditPage />
      </BootstrapProvider>,
    );

    await user.click(screen.getByRole('button', { name: '比赛设置' }));
    const legacySwitch = screen.getByRole('switch', { name: /计入 Rating/ });
    expect(legacySwitch).toBeEnabled();
    expect(legacySwitch).toBeChecked();
    expect(screen.queryByText('新版题目集暂不支持开启 Rated 计分。')).toBeNull();
  });
});

describe('s5.3 & s6: AdminCollectEditPage hidden-tab validation and /d/:domainId/ prefixes', () => {
  it('uses noValidate, switches back to basic tab on missing required fields, and prefixes all edit links/actions with /d/schoolA/', async () => {
    window.history.replaceState(null, '', '/d/schoolA/admin/collect/create');
    const submitted = vi.fn();
    const listener = (event: Event) => {
      if (!event.defaultPrevented) {
        event.preventDefault();
        submitted();
      }
    };
    document.addEventListener('submit', listener);

    const user = userEvent.setup();
    const { container } = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_collect_edit.html', {
          request: null,
          hasSubmissions: false,
          hasFiles: false,
          canEdit: true,
          schools: [{ _id: 'school-1', name: '一中' }],
          groups: [{ _id: 'group-1', schoolId: 'school-1', name: '一班' }],
          courses: [],
          collaborators: [],
        })}
      >
        <AdminCollectEditPage />
      </BootstrapProvider>,
    );

    try {
      const form = container.querySelector<HTMLFormElement>('form[method="post"]')!;
      expect(form.noValidate).toBe(true);
      expect(form.getAttribute('action')).toBe('/d/schoolA/admin/collect/create');
      expect(screen.getByRole('link', { name: /返回列表/ })).toHaveAttribute('href', '/d/schoolA/admin/collect');
      expect(screen.getByRole('link', { name: '取消' })).toHaveAttribute('href', '/d/schoolA/admin/collect');

      // Switch away to audience tab while title and dueAt on basic tab are empty
      await user.click(screen.getByRole('tab', { name: '受众' }));
      expect(screen.getByRole('tab', { name: '受众' })).toHaveAttribute('aria-selected', 'true');

      fireEvent.submit(form);
      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByRole('tab', { name: '基本' })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('alert')).toHaveTextContent('请先在「基本」页签填写：标题、截止时间。');

      // Filling both required fields allows submit to proceed
      fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '第 1 周实验报告' } });
      fireEvent.change(screen.getByLabelText(/截止时间/), { target: { value: '2026-12-30T23:59' } });
      fireEvent.submit(form);
      expect(submitted).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('submit', listener);
    }
  });

  it('prefixes list links/actions and stats pack download with /d/schoolA/', async () => {
    window.history.replaceState(null, '', '/d/schoolA/admin/collect');
    const listView = render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_collect.html', {
          canCreate: true,
          canCreateSigning: true,
          schools: [{ _id: 'school-1', name: '一中' }],
          requests: [
            {
              _id: 'req-1',
              title: '实验一',
              schoolId: 'school-1',
              schoolName: '一中',
              dueAt: '2026-12-30T15:59:00.000Z',
              status: 'draft',
              submitted: 0,
              total: 10,
              hasSubmissions: false,
              hasFiles: false,
              canEdit: true,
            },
          ],
        })}
      >
        <AdminCollectListPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: '新建文档签署' })).toHaveAttribute('href', '/d/schoolA/admin/collect/sign/new');
    expect(screen.getByRole('link', { name: '新建' })).toHaveAttribute('href', '/d/schoolA/admin/collect/create');
    expect(screen.getByRole('link', { name: '编辑' })).toHaveAttribute('href', '/d/schoolA/admin/collect/req-1/edit');
    expect(screen.getByRole('link', { name: '进度' })).toHaveAttribute('href', '/d/schoolA/admin/collect/req-1');
    listView.unmount();

    window.history.replaceState(null, '', '/d/schoolA/admin/collect/req-1');
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        entries: [],
        csv: '',
        submittedCsv: '',
        manifest: '',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap('admin_collect_stats.html', {
          request: {
            _id: 'req-1',
            title: '实验一',
            status: 'published',
            dueAt: '2026-12-30T15:59:00.000Z',
            slots: [{ id: 's1', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 1 }],
            canEdit: true,
          },
          dueCount: 1,
          submittedCount: 0,
          missingCount: 1,
          rows: [],
          hasFiles: false,
          canNudge: true,
          canPack: true,
        })}
      >
        <AdminCollectStatsPage />
      </BootstrapProvider>,
    );

    expect(screen.getByRole('link', { name: /返回列表/ })).toHaveAttribute('href', '/d/schoolA/admin/collect');
    expect(screen.getByRole('link', { name: '编辑' })).toHaveAttribute('href', '/d/schoolA/admin/collect/req-1/edit');
    await user.click(screen.getByRole('button', { name: /打包下载/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/d/schoolA/admin/collect/req-1/pack');
  });
});

describe('s6: CourseVideoEditor preserves /d/:domainId/ prefix', () => {
  it('uses /d/schoolA/ prefix for upload endpoint and preview video src', async () => {
    window.history.replaceState(null, '', '/d/schoolA/course/c-100/edit');
    const user = userEvent.setup();
    const { container } = render(
      <CourseVideoEditor
        courseId="c-100"
        chapterId={1}
        sectionId={null}
        videos={[
          {
            id: 'vid-1',
            title: '第一节讲解',
            filename: 'lesson1.mp4',
            ext: 'mp4',
            size: 1024,
            durationMs: 60000,
            confirmed: true,
            contentRevision: 1,
          },
        ]}
        onChange={() => {}}
      />,
    );

    expect(capturedUploader.endpoint).toBe('/d/schoolA/course/c-100/video');
    await user.click(screen.getByRole('button', { name: '预览' }));
    const video = container.querySelector('video');
    expect(video?.getAttribute('src')).toBe('/d/schoolA/course/c-100/video/vid-1/play');
  });
});
