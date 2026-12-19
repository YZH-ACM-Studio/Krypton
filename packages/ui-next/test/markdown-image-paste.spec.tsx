import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownEditor, type MarkdownEditorProps } from '../src/components/markdown-renderer';
import { prepareProblemDataWrite, useProblemDataWriteGuard } from '../src/components/problem-data-write-guard';
import { emptyProgrammingStatement } from '../src/components/programming-statement';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import type { AntiAiMarkerDraft } from '../src/lib/anti-ai-marker';
import { AdminAnnounceEditorPage } from '../src/pages/announcement/admin-editor';
import { ProblemEditPage } from '../src/pages/problem-edit';

function imageClipboard(file: File) {
  return {
    items: [
      {
        type: file.type,
        getAsFile: () => file,
      },
    ],
  };
}

function GuardedProblemStatementPaste() {
  const [value, setValue] = useState('题面');
  const guard = useProblemDataWriteGuard(undefined, 'attachment', (operation) => prepareProblemDataWrite('/p/P1000/files', operation));
  const pasteUpload: NonNullable<MarkdownEditorProps['pasteUpload']> = {
    endpoint: '/p/P1000/files',
    meta: { type: 'additional_file' },
    makeUrl: (filename: string) => `file://${filename}`,
    authorize: async (): Promise<Record<string, string> | false> => {
      const confirmation = await guard.confirm('上传题面图片', 'files-upload');
      if (!confirmation) return false;
      return typeof confirmation === 'string' ? { activeContainerConfirmation: confirmation } : {};
    },
  };

  return (
    <>
      <MarkdownEditor value={value} onChange={setValue} pasteUpload={pasteUpload} />
      <output>{value}</output>
      {guard.notice}
      {guard.dialog}
    </>
  );
}

function MarkerProblemStatementPaste() {
  const [value, setValue] = useState('尾部');
  const [markers, setMarkers] = useState<AntiAiMarkerDraft[]>([
    {
      id: 'marker_0001',
      anchor: { path: 'content', offset: 2, affinity: 'after' },
      injectionText: '隐藏提示',
      revision: 1,
    },
  ]);
  return (
    <>
      <MarkdownEditor
        value={value}
        onChange={setValue}
        antiAiPath="content"
        antiAiMarkers={markers}
        onAntiAiMarkersChange={setMarkers}
        pasteUpload={{ endpoint: '/p/P1000/files', makeUrl: (filename) => `file://${filename}` }}
      />
      <output aria-label="marker-paste-source">{value}</output>
      <output aria-label="marker-paste-state">{JSON.stringify(markers)}</output>
    </>
  );
}

function announcementBootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-08-03T00:00:00.000Z',
    user: {
      id: 1,
      name: 'root',
      mail: 'root@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'root',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {} as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'admin_announce_edit.html',
      data: {
        doc: null,
        categories: [{ _id: 'category-1', key: 'announcement', name: '公告', color: 'blue', order: 0, hidden: false, builtin: true }],
        canEditGlobal: true,
      },
    },
  };
}

function problemEditBootstrap(statementFormat: 'legacy' | 'structured-v1'): KryptonBootstrap {
  const programmingStatement = emptyProgrammingStatement();
  programmingStatement.description = { state: 'present', content: '题面' };
  return {
    ...announcementBootstrap(),
    urls: {
      problemDetail: '/p/__PID__',
      problems: '/p',
    } as KryptonBootstrap['urls'],
    page: {
      templateName: 'problem_edit.html',
      data: {
        pdoc: {
          docId: 1000,
          pid: 'P1000',
          title: '图片粘贴联调题',
          ...(statementFormat === 'structured-v1' ? { problemKind: 'programming', structureRevision: 7 } : {}),
          content: '题面',
          hidden: true,
          statementFormat: statementFormat === 'structured-v1' ? 'structured-v1' : undefined,
          programmingStatement: statementFormat === 'structured-v1' ? programmingStatement : undefined,
        },
        problemAuthoringCapabilities: { canEditContent: true },
      },
    },
  };
}

function activeContestFetch() {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const form = init?.body as FormData;
    if (form.get('operation') === 'prepare_data_write') {
      return new Response(
        JSON.stringify({
          ok: true,
          active: [{ id: 'contest-1', title: '进行中的比赛', rule: 'acm' }],
          canOverride: true,
          confirmationRequestId: 'paste-confirmation',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (form.get('activeContainerConfirmation') !== 'paste-confirmation') {
      return new Response(JSON.stringify({ error: { message: '此题正在进行中的比赛中使用，必须确认后才能上传文件。' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({
      ok: true, operation: 'upload_file', type: 'additional_file', filename: form.get('filename'), structureRevision: 8,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

function saveConflict() {
  return Response.json({
    error: {
      name: 'ProblemStructureConflictError',
      errorCode: 'ProblemStructureConflictError',
      code: 409,
      status: 409,
      message: 'Other changes',
      params: ['P1000'],
    },
  }, { status: 409 });
}

async function selectKnowledgePoint(previewRevision: number, editTitle = true) {
  const bootstrap = problemEditBootstrap('structured-v1');
  Object.assign(bootstrap.page.data as object, {
    problemAuthoringCapabilities: { canEditContent: true, canEditDraftMetadata: true, canEditTags: true },
    programmingTagState: { mode: 'converted', knowledgeMapId: 'map', sourceTags: [], selectedNodeIds: [] },
    knowledgeMaps: [{ id: 'map', title: '课程', visibility: 'public' }],
    programmingMindmapOptions: [{ id: 'n', mapId: 'map', mapTitle: '课程', label: '算法 / 递推', tags: ['递推'] }],
  });
  const calls: { step: string; body: URLSearchParams }[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init: RequestInit) => {
    const step = String(url).endsWith('/tags/preview') ? 'preview' : String(url).endsWith('/tags/apply') ? 'apply' : 'save';
    calls.push({ step, body: init.body as URLSearchParams });
    if (step === 'preview') {
 return Response.json({
      ok: true,
      structureRevision: previewRevision,
      preview: {
        knowledgeMapId: 'map', knowledgeMapTitle: '课程', selectedNodeIds: ['n'], sourceTags: [],
        nextTags: ['递推'], addedTags: ['递推'], retainedTags: [], removedTags: ['旧标签'], fingerprint: 'reviewed',
      },
    });
}
    if (step === 'apply') return Response.json({ ok: true, programmingTagState: { mode: 'converted' }, structureRevision: 7 });
    return saveConflict();
  });
  render(<BootstrapProvider bootstrap={bootstrap}><ProblemEditPage /></BootstrapProvider>);
  if (editTitle) fireEvent.change(screen.getByLabelText('标题'), { target: { value: '修订标题' } });
  fireEvent.focus(screen.getByPlaceholderText('按完整导图路径搜索，可多选'));
  fireEvent.click(await screen.findByRole('button', { name: /算法 \/ 递推/ }));
  fireEvent.click(screen.getAllByRole('button', { name: '保存修改' })[0]);
  return calls;
}

describe('markdown image paste uploads', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uploads on HTTP origins where crypto.randomUUID exists but is not callable', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('crypto', {
      randomUUID: undefined,
      getRandomValues: (bytes: Uint8Array) => {
        bytes.set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
        return bytes;
      },
    });

    render(<MarkerProblemStatementPaste />);
    fireEvent.paste(screen.getByPlaceholderText(/在此输入 Markdown 内容/), {
      clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })),
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const form = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(form.get('filename')).toBe('000102030405460788090a0b0c0d0e0f.png');
  });

  it('gets a fresh active-contest confirmation before uploading a problem statement image', async () => {
    const fetchMock = activeContestFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(<GuardedProblemStatementPaste />);
    const editor = await screen.findByPlaceholderText(/在此输入 Markdown 内容/);
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })) });

    expect(await screen.findByRole('heading', { name: '确认修改赛中题面附件' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '我已确认，继续' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/!\[image\]\(file:\/\/.+\.png\)/));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const uploadForm = fetchMock.mock.calls[1]?.[1]?.body as FormData;
    expect(uploadForm.get('operation')).toBe('upload_file');
    expect(uploadForm.get('type')).toBe('additional_file');
    expect(uploadForm.get('activeContainerConfirmation')).toBe('paste-confirmation');
  });

  it('does not insert a placeholder or upload when active-contest confirmation is cancelled', async () => {
    const fetchMock = activeContestFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(<GuardedProblemStatementPaste />);
    fireEvent.paste(screen.getByPlaceholderText(/在此输入 Markdown 内容/), {
      clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })),
    });

    expect(await screen.findByRole('heading', { name: '确认修改赛中题面附件' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    await waitFor(() => expect(screen.queryByRole('heading', { name: '确认修改赛中题面附件' })).not.toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent(/^题面$/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('restores the selected text and displays the upload failure outside the statement', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, active: [], canOverride: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              name: 'StorageError',
              errorCode: 'StorageError',
              code: 500,
              status: 500,
              params: [],
              message: '存储服务拒绝了图片',
            },
          }),
          {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    render(<GuardedProblemStatementPaste />);
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    editor.setSelectionRange(0, 2);
    fireEvent.paste(editor, {
      clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })),
    });

    expect(await screen.findByRole('alert')).toHaveTextContent('存储服务拒绝了图片');
    expect(screen.getByRole('status')).toHaveTextContent(/^题面$/);
    expect(screen.getByRole('status')).not.toHaveTextContent('uploading-');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['success', new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })],
    [
      'failure',
      new Response(
        JSON.stringify({
          error: {
            name: 'StorageError',
            errorCode: 'StorageError',
            code: 500,
            status: 500,
            params: [],
            message: '存储服务拒绝了图片',
          },
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      ),
    ],
  ])('remaps a later marker from the latest placeholder state after an async upload %s', async (_result, response) => {
    let resolveUpload: (value: Response) => void = () => undefined;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (resolveUpload = resolve)));
    vi.stubGlobal('fetch', fetchMock);
    render(<MarkerProblemStatementPaste />);
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    editor.setSelectionRange(0, 0);

    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })) });
    await waitFor(() => expect(screen.getByLabelText('marker-paste-source')).toHaveTextContent('uploading-'));
    resolveUpload(response);

    await waitFor(() => expect(screen.getByLabelText('marker-paste-source')).not.toHaveTextContent('uploading-'));
    const source = screen.getByLabelText('marker-paste-source').textContent || '';
    const markerState = JSON.parse(screen.getByLabelText('marker-paste-state').textContent || '[]') as AntiAiMarkerDraft[];
    expect(markerState[0].anchor.offset).toBe(source.indexOf('尾部') + '尾部'.length);
    expect(screen.getByTestId('anti-ai-marker-boundaries')).toHaveTextContent(`位置 ${markerState[0].anchor.offset}`);
  });

  it.each([
    ['legacy', 'legacy'],
    ['structured', 'structured-v1'],
  ] as const)('wires %s problem statements through the production files-upload confirmation', async (_label, statementFormat) => {
    const fetchMock = activeContestFetch();
    vi.stubGlobal('fetch', fetchMock);

    render(
      <BootstrapProvider bootstrap={problemEditBootstrap(statementFormat)}>
        <ProblemEditPage />
      </BootstrapProvider>,
    );
    const editor = screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0];
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })) });

    expect(await screen.findByRole('heading', { name: '确认修改赛中题面附件' })).toBeInTheDocument();
    const prepareForm = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(prepareForm.get('operation')).toBe('prepare_data_write');
    expect(prepareForm.get('writeOperation')).toBe('files-upload');

    fireEvent.click(screen.getByRole('button', { name: '我已确认，继续' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const uploadForm = fetchMock.mock.calls[1]?.[1]?.body as FormData;
    expect(uploadForm.get('operation')).toBe('upload_file');
    expect(uploadForm.get('activeContainerConfirmation')).toBe('paste-confirmation');
  });

  it.each([8, 9])('saves with only the next confirmed image revision (server returned %i)', async (structureRevision) => {
    let finishUpload: () => void = () => undefined;
    let filename = '';
    const saves: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
      if (init.body instanceof FormData) {
        if (init.body.get('operation') === 'prepare_data_write') return Response.json({ ok: true, active: [], canOverride: false });
        filename = String(init.body.get('filename'));
        return new Promise<Response>((resolve) => {
          finishUpload = () => resolve(Response.json({ ok: true, operation: 'upload_file', type: 'additional_file', filename, structureRevision }));
        });
      }
      saves.push(init.body as URLSearchParams);
      return saveConflict();
    });
    render(<BootstrapProvider bootstrap={problemEditBootstrap('structured-v1')}><ProblemEditPage /></BootstrapProvider>);
    const editor = screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0];
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })) });
    const save = screen.getAllByRole('button', { name: '保存修改' })[0];
    await waitFor(() => expect(save).toBeDisabled());
    expect(filename).toMatch(/\.png$/);
    finishUpload();
    await waitFor(() => expect((editor as HTMLTextAreaElement).value).toContain(`file://${filename}`));
    if (structureRevision === 8) {
      expect(save).toBeEnabled();
      fireEvent.click(save);
      await waitFor(() => expect(saves).toHaveLength(1));
      expect(saves[0].get('expectedStructureRevision')).toBe('8');
      expect(saves[0].get('programmingStatement')).toContain(`file://${filename}`);
    } else {
      expect(save).toBeDisabled();
      expect(saves).toHaveLength(0);
    }
    expect(await screen.findByRole('link', { name: '在新标签页核对题目' })).toHaveAttribute('target', '_blank');
    expect((editor as HTMLTextAreaElement).value).toContain(`file://${filename}`);
  });

  it('confirms knowledge changes once before saving the edited problem and reports a partial save', async () => {
    const calls = await selectKnowledgePoint(7);
    expect(await screen.findByText('旧标签')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(calls.map(({ step }) => step)).toEqual(['preview']);
    fireEvent.click(screen.getAllByRole('button', { name: '保存修改' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: '确认并保存全部修改' }));
    expect(await screen.findByText(/知识标签已保存。题目已更新/)).toBeInTheDocument();
    expect(calls.map(({ step }) => step)).toEqual(['preview', 'preview', 'apply', 'save']);
    expect(calls[2].body.get('previewFingerprint')).toBe('reviewed');
    expect(calls[3].body.get('title')).toBe('修订标题');
    expect(calls[3].body.get('expectedStructureRevision')).toBe('7');
    expect(screen.getByLabelText('标题')).toHaveValue('修订标题');
  });

  it('saves just the tags when the problem content is unchanged', async () => {
    const calls = await selectKnowledgePoint(7, false);
    fireEvent.click(await screen.findByRole('button', { name: '确认并保存标签' }));
    expect(await screen.findByText('知识标签已保存')).toBeInTheDocument();
    expect(calls.map(({ step }) => step)).toEqual(['preview', 'apply']);
  });

  it('stops before applying tags if another edit preceded the preview', async () => {
    const calls = await selectKnowledgePoint(8);
    expect(await screen.findByRole('link', { name: '在新标签页核对题目' })).toHaveAttribute('target', '_blank');
    expect(screen.queryByRole('button', { name: '确认并保存全部修改' })).not.toBeInTheDocument();
    expect(calls.map(({ step }) => step)).toEqual(['preview']);
    expect(screen.getByLabelText('标题')).toHaveValue('修订标题');
  });

  it.each(['legacy', 'structured-v1', 'conversion'] as const)('prepares each %s statement correction on the edit route, including retries', async (format) => {
    const endpoint = '/d/system/p/P1000/edit';
    const original = window.location.href;
    window.history.replaceState(null, '', endpoint);
    const bootstrap = problemEditBootstrap(format === 'conversion' ? 'legacy' : format);
    if (format === 'conversion') {
      const statement = emptyProgrammingStatement();
      statement.description = { state: 'present', content: '原题面' };
      const data = bootstrap.page.data as { pdoc: Record<string, unknown> };
      Object.assign(data.pdoc, { problemKind: 'programming', structureRevision: 7, content: '原题面' });
      Object.assign(data, { legacyStatementPreview: { fingerprint: 'preview', statement, unclassified: '' } });
    }
    const checks: string[] = [];
    const saves: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (url: RequestInfo | URL, init: RequestInit) => {
      if (init.body instanceof FormData) {
        checks.push(new URL(String(url), window.location.href).pathname);
        expect(Object.fromEntries(init.body)).toEqual({ operation: 'prepare_data_write', writeOperation: 'statement-edit' });
        return Response.json({
          ok: true,
          active: [{ id: 'contest-1', title: '正在考试' }],
          canOverride: true,
          confirmationRequestId: `confirmation-${checks.length}`,
        });
      }
      saves.push(init.body as URLSearchParams);
      return saveConflict();
    });
    try {
      render(<BootstrapProvider bootstrap={bootstrap}><ProblemEditPage /></BootstrapProvider>);
      if (format === 'conversion') {
        fireEvent.click(screen.getByRole('button', { name: '转为结构化题面' }));
      } else {
        fireEvent.change(screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0], { target: { value: '修正后的题面' } });
      }
      const save = screen.getAllByRole('button', { name: '保存修改' })[0];
      expect(checks).toEqual([]);
      fireEvent.click(save);
      const dialog = await screen.findByRole('dialog', { name: '确认修改赛中题面' });
      expect(dialog).toHaveTextContent('正在考试');
      fireEvent.click(screen.getByRole('button', { name: '取消' }));
      await waitFor(() => expect(save).toBeEnabled());
      expect(saves).toHaveLength(0);
      expect(screen.queryByText(/当前角色不能修改题面/)).not.toBeInTheDocument();
      for (const n of [2, 3]) {
        fireEvent.click(save);
        fireEvent.click(await screen.findByRole('button', { name: '我已确认，继续' }));
        await screen.findByRole('link', { name: '在新标签页核对题目' });
        const fields = saves[n - 2];
        expect(fields.get('activeContainerConfirmation')).toBe(`confirmation-${n}`);
        expect(fields.get(format === 'legacy' ? 'content' : 'programmingStatement')).toContain(format === 'conversion' ? '原题面' : '修正后的题面');
        if (format !== 'legacy') expect(fields.get('expectedStructureRevision')).toBe('7');
        if (format === 'conversion') expect(fields.get('conversionFingerprint')).toBe('preview');
      }
      expect(checks).toEqual([endpoint, endpoint, endpoint]);
    } finally {
      window.history.replaceState(null, '', original);
    }
  });

  it('lets the same teacher retry an unsaved correction after the exam ends', async () => {
    const bootstrap = problemEditBootstrap('legacy');
    const active = [{ id: 'contest-1', title: '现场考试' }];
    Object.assign(bootstrap.page.data as object, { statementWriteGuard: { active, canOverride: false } });
    let ongoing = true;
    const saves: URLSearchParams[] = [];
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
      if (init.body instanceof FormData) return Response.json({ ok: true, active: ongoing ? active : [], canOverride: false });
      saves.push(init.body as URLSearchParams);
      return saveConflict();
    });
    render(<BootstrapProvider bootstrap={bootstrap}><ProblemEditPage /></BootstrapProvider>);
    fireEvent.change(screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0], { target: { value: '赛后勘误' } });
    const save = screen.getAllByRole('button', { name: '保存修改' })[0];
    fireEvent.click(save);
    expect(await screen.findByText(/当前角色不能修改题面/)).toBeInTheDocument();
    expect(saves).toHaveLength(0);
    ongoing = false;
    fireEvent.click(save);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0].get('content')).toContain('赛后勘误');
    expect(saves[0].has('activeContainerConfirmation')).toBe(false);
    expect(screen.queryByText('现场考试')).not.toBeInTheDocument();
  });

  it('does not send marker state or a structure revision when a legacy marker problem only changes metadata', async () => {
    const bootstrap = problemEditBootstrap('legacy');
    const data = bootstrap.page.data as {
      pdoc: Record<string, unknown>;
      statementWriteGuard?: {
        active: { id: string; title: string }[];
        canOverride: boolean;
      };
    };
    data.pdoc.structureRevision = 7;
    data.pdoc.antiAiMarkers = {
      schemaVersion: 1,
      markers: [
        {
          id: 'marker_0001',
          anchor: { path: 'content', offset: 1, affinity: 'after', before: '题', after: '面' },
          injectionText: '隐藏提示',
          revision: 1,
        },
      ],
    };
    data.statementWriteGuard = {
      active: [{ id: 'contest-1', title: '进行中的比赛' }],
      canOverride: true,
    };
    let requestBody: URLSearchParams | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
        requestBody = init?.body as URLSearchParams;
        return new Promise<Response>(() => undefined);
      }),
    );

    render(
      <BootstrapProvider bootstrap={bootstrap}>
        <ProblemEditPage />
      </BootstrapProvider>,
    );
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '只修改标题' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存修改' })[0]);

    await waitFor(() => expect(requestBody).toBeInstanceOf(URLSearchParams));
    expect(requestBody?.get('title')).toBe('只修改标题');
    expect(requestBody?.has('antiAiMarkers')).toBe(false);
    expect(requestBody?.has('expectedStructureRevision')).toBe(false);
    expect(screen.queryByRole('heading', { name: '确认修改赛中题面' })).not.toBeInTheDocument();
  });

  it('uses an inline-display URL for images pasted into announcements', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <BootstrapProvider bootstrap={announcementBootstrap()}>
        <AdminAnnounceEditorPage />
      </BootstrapProvider>,
    );

    const editor = await screen.findByPlaceholderText(/在此输入 Markdown 内容/);
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'clipboard.png', { type: 'image/png' })) });

    await waitFor(() => {
      const content = document.querySelector<HTMLInputElement>('input[name="content"]')?.value || '';
      expect(content).toMatch(/!\[image\]\(\/file\/1\/.+\.png\?noDisposition=1\)/);
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const uploadForm = fetchMock.mock.calls[0]?.[1]?.body as FormData;
    expect(uploadForm.get('operation')).toBe('upload_file');
    expect(uploadForm.get('filename')).toMatch(/\.png$/);
    expect(uploadForm.get('file')).toBeInstanceOf(File);
  });

  it('serializes back-to-back image pastes on the same problem and advances revisions sequentially (S5.1)', async () => {
    const uploadResolvers: Array<(response: Response) => void> = [];
    const uploadedFilenames: string[] = [];
    let activeUploads = 0;
    let maxConcurrentUploads = 0;
    const saves: URLSearchParams[] = [];

    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
      if (init.body instanceof FormData) {
        if (init.body.get('operation') === 'prepare_data_write') {
          return Response.json({ ok: true, active: [], canOverride: false });
        }
        const filename = String(init.body.get('filename'));
        uploadedFilenames.push(filename);
        activeUploads += 1;
        maxConcurrentUploads = Math.max(maxConcurrentUploads, activeUploads);
        const nextRevision = 7 + uploadedFilenames.length;
        return new Promise<Response>((resolve) => {
          uploadResolvers.push((res) => {
            activeUploads -= 1;
            resolve(res);
          });
          // Store expected response on resolver call below
          void nextRevision;
        });
      }
      saves.push(init.body as URLSearchParams);
      return saveConflict();
    });

    render(<BootstrapProvider bootstrap={problemEditBootstrap('structured-v1')}><ProblemEditPage /></BootstrapProvider>);
    const editor = screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0] as HTMLTextAreaElement;
    editor.setSelectionRange(editor.value.length, editor.value.length);

    // Rapidly paste two images back-to-back into the same editor
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png-1'], 'first.png', { type: 'image/png' })) });
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png-2'], 'second.png', { type: 'image/png' })) });

    // Only the first upload should start until it settles
    await waitFor(() => expect(uploadResolvers).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(uploadResolvers).toHaveLength(1);
    expect(maxConcurrentUploads).toBe(1);

    // Complete first upload (revision 7 -> 8)
    uploadResolvers[0](
      Response.json({
        ok: true,
        operation: 'upload_file',
        type: 'additional_file',
        filename: uploadedFilenames[0],
        structureRevision: 8,
      }),
    );

    // Second upload now starts strictly after the first finished
    await waitFor(() => expect(uploadResolvers).toHaveLength(2));
    expect(maxConcurrentUploads).toBe(1);

    // Complete second upload (revision 8 -> 9)
    uploadResolvers[1](
      Response.json({
        ok: true,
        operation: 'upload_file',
        type: 'additional_file',
        filename: uploadedFilenames[1],
        structureRevision: 9,
      }),
    );

    await waitFor(() => {
      expect(editor.value).toContain(`file://${uploadedFilenames[0]}`);
      expect(editor.value).toContain(`file://${uploadedFilenames[1]}`);
    });
    expect(screen.queryByText(/粘贴位置已变化/)).toBeNull();
    const save = screen.getAllByRole('button', { name: '保存修改' })[0];
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves[0].get('expectedStructureRevision')).toBe('9');
  });

  it('clears imageState.error when the error alert is dismissed or a retry upload succeeds with +1 revision (S5.1)', async () => {
    let replyRevision = 9;
    vi.stubGlobal('fetch', async (_url: RequestInfo | URL, init: RequestInit) => {
      if (init.body instanceof FormData) {
        if (init.body.get('operation') === 'prepare_data_write') {
          return Response.json({ ok: true, active: [], canOverride: false });
        }
        return Response.json({
          ok: true,
          operation: 'upload_file',
          type: 'additional_file',
          filename: String(init.body.get('filename')),
          structureRevision: replyRevision,
        });
      }
      return saveConflict();
    });

    render(<BootstrapProvider bootstrap={problemEditBootstrap('structured-v1')}><ProblemEditPage /></BootstrapProvider>);
    const editor = screen.getAllByPlaceholderText(/在此输入 Markdown 内容/)[0];
    const save = screen.getAllByRole('button', { name: '保存修改' })[0];

    // First upload returns a revision gap (9 instead of 8) -> sets uploadConflict and disables save
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'gap.png', { type: 'image/png' })) });
    expect(await screen.findByRole('link', { name: '在新标签页核对题目' })).toBeInTheDocument();
    expect(save).toBeDisabled();

    // Retrying with the exact next +1 revision (8) clears imageState.error and re-enables save
    replyRevision = 8;
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'retry.png', { type: 'image/png' })) });
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.queryByRole('link', { name: '在新标签页核对题目' })).toBeNull();

    // Another gap error can also be manually dismissed via the alert close button
    replyRevision = 12;
    fireEvent.paste(editor, { clipboardData: imageClipboard(new File(['png'], 'gap2.png', { type: 'image/png' })) });
    expect(await screen.findByRole('link', { name: '在新标签页核对题目' })).toBeInTheDocument();
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(save).toBeEnabled());
  });
});
