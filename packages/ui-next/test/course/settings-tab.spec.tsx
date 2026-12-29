import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap';
import type { CourseEditorPageData } from '@/pages/course/workbench/model';
import { CourseSettingsTab } from '@/pages/course/workbench/settings-tab';

const COURSE_ID = '64b7c3a2e4b0f96d1a2c3d4e';
const COURSE_TITLE = '线性代数';
const COURSE_TERM = '2026 春';
const COURSE_CONTENT = '向量空间与线性变换。';
const DUE_AT = '2026-11-02T04:30:00.000Z';
const TERM_PLACEHOLDER = '2026 秋';
const FILE_NAME = '讲义.pdf';
const FORM_ID = 'course-editor-form';
const COPY_NOTE = '复制出一门新课程：章节、讲义、题目和视频文件都会带过来，学生的观看和成绩不复制。';
const DELETE_MESSAGE = '课件、视频和观看记录会一并删除，不能恢复。';
const COPIED_COURSE_ID = '64b7c3a2e4b0f96d1a2c3d99';
const SAVE_FIRST = '请先保存课程修改';
const PANEL_TITLES = ['基本信息', '协作者', '真实性训练策略', '课件', '复制课程', '危险操作'] as const;

interface RecordedCall {
  method: string;
  pathname: string;
  body: string;
}

let restoreLocation: (() => void) | undefined;

function dueAtInputValue(raw: string): string {
  const date = new Date(raw);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function requestUrl(input: RequestInfo | URL): URL {
  if (typeof input === 'string') return new URL(input, 'http://krypton.local');
  if (input instanceof URL) return input;
  if (typeof Request !== 'undefined' && input instanceof Request) return new URL(input.url);
  throw new TypeError('unexpected fetch input');
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.method.toUpperCase();
  return 'GET';
}

async function readRequestBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return '';
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const params = new URLSearchParams();
    for (const [key, value] of body.entries()) {
      if (typeof value === 'string') params.append(key, value);
    }
    return params.toString();
  }
  if (body instanceof Blob) return body.text();
  return '';
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetch(): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(async (input, init) => {
    const url = requestUrl(input);
    const entry: RecordedCall = { method: requestMethod(input, init), pathname: url.pathname, body: '' };
    calls.push(entry);
    entry.body = await readRequestBody(init?.body);
    if (url.pathname.startsWith('/practice-integrity/')) return jsonResponse({ published: null, draft: null });
    if (entry.method === 'POST') return jsonResponse({ ok: true, tid: COPIED_COURSE_ID });
    if (url.pathname.endsWith('/file')) return jsonResponse({ files: [{ name: FILE_NAME }] });
    return jsonResponse({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function installLocation(): () => void {
  const assign = vi.fn();
  const saved = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...saved, assign, reload: vi.fn() },
  });
  return () => {
    Object.defineProperty(window, 'location', { configurable: true, value: saved });
  };
}

function pageBootstrap(data: CourseEditorPageData): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-18T00:00:00.000Z',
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
      canBrowseProblemBank: false,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'course_edit.html', data },
  };
}

function savedCourse(): CourseEditorPageData {
  const data: CourseEditorPageData & { canCreatePractice: boolean } = {
    page_name: 'course_edit',
    tdoc: {
      _id: COURSE_ID,
      docId: COURSE_ID,
      owner: 7,
      title: COURSE_TITLE,
      term: COURSE_TERM,
      content: COURSE_CONTENT,
      courseVideoDueAt: DUE_AT,
    },
    groupOptions: [],
    attachedGroups: [],
    canManageOwnGroups: false,
    canManageFiles: true,
    canCreate: true,
    canCreateQuiz: false,
    canCreatePractice: true,
    canAssign: true,
    expectedOwner: 7,
    ownerUser: { _id: 7, uname: 'teacher', displayName: '张老师' },
    maintainerUsers: [],
    files: [{ name: FILE_NAME, size: 128 }],
  };
  return data;
}

function unsavedCourse(): CourseEditorPageData {
  return {
    ...savedCourse(),
    page_name: 'course_create',
    tdoc: { title: '未保存课程' },
    canManageFiles: false,
    canCreate: false,
    canAssign: false,
    expectedOwner: undefined,
    ownerUser: undefined,
    maintainerUsers: [],
    files: [],
  };
}

function courseId(data: CourseEditorPageData): string {
  return String(data.tdoc?.docId || data.tdoc?._id || '');
}

function mainForm(): HTMLFormElement {
  const form = document.getElementById(FORM_ID);
  if (!(form instanceof HTMLFormElement)) throw new TypeError('missing course editor form');
  return form;
}

function formsWithOperation(operation: string): HTMLFormElement[] {
  return [...document.querySelectorAll('form')].filter((form) => new FormData(form).get('operation') === operation);
}

function copyPosts(calls: RecordedCall[]): RecordedCall[] {
  return calls.filter((call) => call.method === 'POST' && new URLSearchParams(call.body).get('operation') === 'copy');
}

function locationAssign(): ReturnType<typeof vi.fn> {
  const assign: unknown = Reflect.get(window.location, 'assign');
  if (typeof assign !== 'function' || !('mock' in assign)) throw new TypeError('location.assign is not a mock');
  return assign as ReturnType<typeof vi.fn>;
}

function showsSaveFirst(): boolean {
  if (document.body.textContent?.includes(SAVE_FIRST)) return true;
  return [...document.querySelectorAll('[title]')].some((node) => (node.getAttribute('title') ?? '').includes(SAVE_FIRST));
}

function isDisabled(element: HTMLElement): boolean {
  return element.hasAttribute('disabled') || (element instanceof HTMLButtonElement && element.disabled);
}

function renderSettings(data: CourseEditorPageData, options?: { dirty?: boolean; active?: boolean }) {
  const calls = installFetch();
  const user = userEvent.setup();
  const view = render(
    <BootstrapProvider bootstrap={pageBootstrap(data)}>
      <form
        id={FORM_ID}
        method="post"
        action={courseId(data) ? `/course/${courseId(data)}/edit` : '/course/create'}
        onSubmit={(event) => event.preventDefault()}
      >
        <CourseSettingsTab data={data} dirty={options?.dirty} onDirty={() => undefined} active={options?.active ?? true} />
      </form>
    </BootstrapProvider>,
  );
  return { user, calls, view };
}

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((finish) => {
      setTimeout(finish, 0);
    });
  });
}

beforeEach(() => {
  restoreLocation = installLocation();
});

afterEach(() => {
  restoreLocation?.();
  restoreLocation = undefined;
  vi.unstubAllGlobals();
});

describe('course settings tab', () => {
  it('puts title, term, courseVideoDueAt and content in the main form', () => {
    renderSettings(savedCourse());
    const form = mainForm();
    const body = new FormData(form);
    const dueInput = form.querySelector('input[name="courseVideoDueAt"]');
    const termInput = form.querySelector('input[name="term"]');

    expect(body.get('title')).toBe(COURSE_TITLE);
    expect(body.get('term')).toBe(COURSE_TERM);
    expect(body.get('content')).toBe(COURSE_CONTENT);
    expect(body.get('courseVideoDueAt')).toBe(dueAtInputValue(DUE_AT));
    if (!(dueInput instanceof HTMLInputElement)) throw new TypeError('missing courseVideoDueAt');
    if (!(termInput instanceof HTMLInputElement)) throw new TypeError('missing term');
    expect(dueInput.type).toBe('datetime-local');
    expect(termInput.placeholder).toBe(TERM_PLACEHOLDER);
    expect(body.get('operation')).toBeNull();

    for (const title of PANEL_TITLES) {
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    }
    expect(screen.getByText('标题')).toBeInTheDocument();
    expect(screen.getByText('学期')).toBeInTheDocument();
    expect(screen.getByText('视频截止')).toBeInTheDocument();
    expect(screen.getByText('课程简介')).toBeInTheDocument();
    expect(screen.getByText('课程负责人')).toBeInTheDocument();
    expect(screen.getByText(FILE_NAME)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `删除${FILE_NAME}` })).toBeInTheDocument();
    expect(screen.getByText('拖拽文件到此处，或点击选择')).toBeInTheDocument();
  });

  it('posts operation=copy when 复制为新课程 is clicked', async () => {
    const { user, calls } = renderSettings(savedCourse());

    expect(screen.getByText(COPY_NOTE)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '复制为新课程' }));
    await waitFor(() => {
      expect(copyPosts(calls)).toHaveLength(1);
    });

    const post = copyPosts(calls)[0];
    if (!post) throw new TypeError('missing copy request');
    expect(post.pathname).toBe(`/course/${COURSE_ID}/edit`);
    expect(new URLSearchParams(post.body).get('operation')).toBe('copy');
    await waitFor(() => {
      expect(locationAssign()).toHaveBeenCalledWith(`/course/${COPIED_COURSE_ID}/edit`);
    });
  });

  it('does not copy after the title changes and shows 请先保存课程修改', async () => {
    const { user, calls } = renderSettings(savedCourse());
    const titleInput = mainForm().querySelector('input[name="title"]');
    if (!(titleInput instanceof HTMLInputElement)) throw new TypeError('missing title');

    await user.click(titleInput);
    await user.clear(titleInput);
    await user.type(titleInput, '新标题');
    expect(titleInput.value).toBe('新标题');
    await waitFor(() => {
      expect(showsSaveFirst()).toBe(true);
    });

    const copyButton = screen.getByRole('button', { name: '复制为新课程' });
    if (!isDisabled(copyButton)) await user.click(copyButton);
    await flushEffects();
    expect(copyPosts(calls)).toHaveLength(0);
  });

  it('keeps deletion outside the main form and submits it after confirmation', async () => {
    const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => undefined);
    const { user } = renderSettings(savedCourse());
    const form = mainForm();
    const deleteForms = formsWithOperation('delete');
    const deleteForm = deleteForms[0];

    expect(deleteForms).toHaveLength(1);
    if (!deleteForm) throw new TypeError('missing delete form');
    expect(form.contains(deleteForm)).toBe(false);
    expect(deleteForm).not.toBe(form);
    expect(new FormData(form).get('operation')).toBeNull();
    expect(new FormData(deleteForm).get('operation')).toBe('delete');
    expect(deleteForm.getAttribute('method')?.toLowerCase()).toBe('post');
    expect(deleteForm.getAttribute('action')).toBe(`/course/${COURSE_ID}/edit`);

    await user.click(screen.getByRole('button', { name: '删除课程' }));
    expect(await screen.findByRole('heading', { name: `删除课程「${COURSE_TITLE}」？` })).toBeInTheDocument();
    expect(screen.getByText(DELETE_MESSAGE)).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();

    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(1);
    });
    const submitted = submit.mock.instances[0];
    if (!(submitted instanceof HTMLFormElement)) throw new TypeError('delete submit target is not a form');
    expect(form.contains(submitted)).toBe(false);
    expect(submitted.getAttribute('method')?.toLowerCase()).toBe('post');
    expect(submitted.getAttribute('action')).toBe(`/course/${COURSE_ID}/edit`);
    expect(new FormData(submitted).get('operation')).toBe('delete');
  });

  it('shows the integrity policy only for a saved course', async () => {
    const saved = renderSettings(savedCourse());
    expect(screen.getByRole('heading', { name: '真实性训练策略' })).toBeInTheDocument();
    await waitFor(() => {
      expect(saved.calls.some((call) => call.method === 'GET' && call.pathname === `/practice-integrity/course/${COURSE_ID}`)).toBe(true);
    });

    cleanup();
    const unsaved = renderSettings(unsavedCourse());
    await flushEffects();
    expect(screen.queryByRole('heading', { name: '真实性训练策略' })).toBeNull();
    expect(screen.queryByText('禁止粘贴或拖入外部代码')).toBeNull();
    expect(unsaved.calls.some((call) => call.pathname.startsWith('/practice-integrity/'))).toBe(false);
  });

  it('uses parent-provided dirty state without FormData scans and memoizes the tab', async () => {
    expect(Reflect.get(CourseSettingsTab, '$$typeof')).toBe(Symbol.for('react.memo'));

    const FormDataSpy = vi.spyOn(globalThis, 'FormData');
    const { user, calls } = renderSettings(savedCourse(), { dirty: true, active: true });
    expect(FormDataSpy).not.toHaveBeenCalled();
    expect(showsSaveFirst()).toBe(true);

    await user.click(screen.getByRole('button', { name: '复制为新课程' }));
    await flushEffects();
    expect(copyPosts(calls)).toHaveLength(0);
    expect(FormDataSpy).not.toHaveBeenCalled();
  });

  it('opens CourseCopyDialog with mindmapCopyMode choices when copying a course bound to own teacher mindmap', async () => {
    const courseWithTeacherMap: CourseEditorPageData = {
      ...savedCourse(),
      mindmapWorkspace: {
        bindingState: 'teacher_owned',
        boundMindmapId: '64b7c3a2e4b0f96d1a2c3d11',
        mindmap: {
          _id: '64b7c3a2e4b0f96d1a2c3d11',
          kind: 'teacher',
          domainId: 'system',
          ownerUid: 7,
          title: '我的线性代数导图',
          rootNodeId: '64b7c3a2e4b0f96d1a2c3d12',
          layoutDirection: 'RIGHT',
          order: 0,
          sourcePublicMapId: null,
          sourcePublicMapSyncedAt: null,
          createdAt: '2026-12-29T00:00:00.000Z',
          updatedAt: '2026-12-29T00:00:00.000Z',
        },
        nodes: [],
        canEditStructure: true,
        canForkPublic: false,
        canCloneToOwn: true,
        canGenerateChapters: true,
        boundCourses: [],
        upstreamPublicMap: null,
        availablePublicMaps: [],
        availableTeacherMaps: [],
      },
    };
    const { user, calls } = renderSettings(courseWithTeacherMap);
    await user.click(screen.getByRole('button', { name: '复制为新课程' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('radio', { name: /共用我的当前教师导图/ })).toBeChecked();
    await user.click(within(dialog).getByRole('radio', { name: /克隆一份新的教师导图/ }));
    await user.click(within(dialog).getByRole('button', { name: /确认复制/ }));

    await waitFor(() => {
      expect(copyPosts(calls)).toHaveLength(1);
    });
    const body = new URLSearchParams(copyPosts(calls)[0]!.body);
    expect(body.get('operation')).toBe('copy');
    expect(body.get('mindmapCopyMode')).toBe('clone_own');
  });

  it('prefixes edit, copy, delete, assign, and file endpoints with /d/:domainId/', async () => {
    const savedLocation = window.location;
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...savedLocation, pathname: `/d/cs101/course/${COURSE_ID}/edit`, assign, reload: vi.fn() },
    });
    const fetchCalls: RecordedCall[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrl(input);
        const entry: RecordedCall = { method: requestMethod(input, init), pathname: url.pathname, body: '' };
        fetchCalls.push(entry);
        entry.body = await readRequestBody(init?.body);
        if (url.pathname.includes('/practice-integrity/')) return jsonResponse({ published: null, draft: null });
        if (entry.method === 'POST' && new URLSearchParams(entry.body).get('operation') === 'assign') {
          return jsonResponse({
            ok: true,
            expectedOwner: 7,
            owner: { _id: 7, uname: 'teacher', displayName: '张老师' },
            maintainers: [],
          });
        }
        if (entry.method === 'POST') return jsonResponse({ ok: true, tid: COPIED_COURSE_ID });
        return jsonResponse({ files: [{ name: FILE_NAME }] });
      }),
    );

    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={pageBootstrap(savedCourse())}>
        <form id={FORM_ID} method="post" action={`/d/cs101/course/${COURSE_ID}/edit`} onSubmit={(event) => event.preventDefault()}>
          <CourseSettingsTab data={savedCourse()} dirty={false} onDirty={() => undefined} active />
        </form>
      </BootstrapProvider>,
    );

    const deleteForm = formsWithOperation('delete')[0];
    expect(deleteForm?.getAttribute('action')).toBe(`/d/cs101/course/${COURSE_ID}/edit`);

    expect(screen.getByRole('link', { name: `下载${FILE_NAME}` })).toHaveAttribute(
      'href',
      `/d/cs101/course/${COURSE_ID}/file/${encodeURIComponent(FILE_NAME)}`,
    );

    await user.click(screen.getByRole('button', { name: '保存分配' }));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'POST' && c.pathname === `/d/cs101/course/${COURSE_ID}/edit` && c.body.includes('operation=assign'))).toBe(true);
    });

    await user.click(screen.getByRole('button', { name: `删除${FILE_NAME}` }));
    const deleteFileDialog = await screen.findByRole('dialog');
    await user.click(within(deleteFileDialog).getByRole('button', { name: '删除' }));
    await waitFor(() => {
      expect(fetchCalls.some((c) => c.method === 'POST' && c.pathname === `/d/cs101/course/${COURSE_ID}/file` && c.body.includes('operation=delete_files'))).toBe(true);
    });

    await user.click(screen.getByRole('button', { name: '复制为新课程' }));
    await waitFor(() => {
      expect(copyPosts(fetchCalls)).toHaveLength(1);
    });
    expect(copyPosts(fetchCalls)[0]?.pathname).toBe(`/d/cs101/course/${COURSE_ID}/edit`);
    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith(`/d/cs101/course/${COPIED_COURSE_ID}/edit`);
    });
  });
});
