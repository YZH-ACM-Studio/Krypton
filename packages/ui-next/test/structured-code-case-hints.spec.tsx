import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileUploaderProps } from '../src/components/uploader';
import { FunctionProblemEditorPage } from '../src/pages/structured-code-editors';

const fixture = vi.hoisted(() => ({ locked: false, draft: false, lastUploaderProps: null as FileUploaderProps | null }));
vi.mock('../src/lib/bootstrap', () => ({
  useBootstrap: () => ({
    domain: { id: 'schoolA' },
    urls: { problems: '/p' },
    page: {
      data: {
        page_name: 'problem_edit_function',
        pdoc: {
          docId: 7,
          title: '旅客人数',
          content: '返回旅客人数。',
          structureRevision: 3,
          structureLockedAt: fixture.locked ? '2026-10-15' : undefined,
          codeEvaluationStatus: fixture.draft ? 'draft' : 'ready',
        },
        structuredConfig: {
          main: {
            mode: 'function',
            lang: 'c',
            source: 'int solve() {\n  return 1;\n}',
            publicRanges: [],
            regions: [{ id: 'r_abcdefghijkl', startLine: 0, endLine: 3 }],
            cases: [
              { input: '1.in', output: '1.out', hint: '检查零值。', hintPublic: true },
              { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: false, hintTeacher: true },
            ],
          },
        },
        testdata: ['1.in', '1.out', '2.in', '2.out'].map((name) => ({ name })),
        langRange: { c: 'C', cc: 'C++' },
      },
    },
  }),
}));
vi.mock('../src/components/structured-region-author-editor', () => ({ StructuredRegionAuthorEditor: () => null }));
vi.mock('../src/components/structured-region-inputs', () => ({ StructuredRegionInputs: () => null }));
vi.mock('../src/components/structured-problem-metadata-panel', () => ({ StructuredProblemMetadataPanel: () => null }));
vi.mock('../src/components/uploader', () => ({
  FileUploader: (props: FileUploaderProps) => {
    fixture.lastUploaderProps = props;
    return (
      <>
        <button type="button" onClick={() => props.onUploading?.(true)}>开始上传</button>
        <button
          type="button"
          onClick={() => {
            const testdata = ['1.in', '1.out', '2.in', '2.out'].map((name) => ({ name }));
            for (const [index, name] of ['3.in', '3.out'].entries()) {
              testdata.push({ name });
              props.onUploaded?.(name, { structureRevision: 4 + index, testdata });
            }
            props.onUploading?.(false);
            props.onBatchComplete?.();
          }}
        >
          完成上传
        </button>
      </>
    );
  },
}));
vi.mock('../src/components/unsaved-changes-guard', () => ({
  useFormDirtyState: () => ({ dirty: false, recompute: vi.fn(), reset: vi.fn(), snapshot: () => 'draft' }),
  useUnsavedChangesGuard: () => ({ allowNavigation: vi.fn() }),
}));

function submittedCases(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>('input[name="structuredConfig"]');
  if (!input) throw new Error('Missing canonical structuredConfig form field');
  return JSON.parse(input.value).main.cases;
}

beforeEach(() => {
  fixture.locked = false;
  fixture.draft = false;
  fixture.lastUploaderProps = null;
  window.history.replaceState(null, '', '/p/7/edit');
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('structured code case hints', () => {
  it('saves a draft from the current step with both uploads and their last revision', async () => {
    fixture.draft = true;
    const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof FormData && init.body.get('operation') === 'prepare_data_write') {
        return Response.json({ ok: true, active: [], canOverride: true });
      }
      return new Promise<Response>(() => undefined);
    });
    vi.stubGlobal('fetch', post);
    render(<FunctionProblemEditorPage />);
    screen.getByTestId('structured-author-stage-panel').scrollTo = vi.fn();
    const save = screen.getByRole('button', { name: '保存草稿' });
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    fireEvent.click(screen.getByRole('button', { name: '上传测试数据' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始上传' }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '完成上传' }));
    fireEvent.click(save);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const fields = post.mock.calls[1][1]?.body as URLSearchParams;
    expect(fields.get('expectedStructureRevision')).toBe('5');
    expect(fields.has('completeCodeEvaluationDraft')).toBe(false);
    expect(JSON.parse(fields.get('structuredConfig') || '{}').main.cases).toContainEqual({ input: '3.in', output: '3.out' });
  });

  it('renders a secondary save button on non-last steps for ready problems in edit mode (F31.3)', () => {
    render(<FunctionProblemEditorPage />);
    screen.getByTestId('structured-author-stage-panel').scrollTo = vi.fn();
    // On first step (metadata), both 保存 (secondary) and 下一步 (primary) are shown
    const saveBtn = screen.getByRole('button', { name: '保存' });
    expect(saveBtn).toHaveAttribute('data-variant', 'secondary');
    expect(screen.getByRole('button', { name: '下一步' })).toBeInTheDocument();
    // On last step (review), only the primary 保存 button is shown
    fireEvent.click(screen.getByRole('button', { name: /检查与完成/ }));
    const finalSaveButtons = screen.getAllByRole('button', { name: '保存' });
    expect(finalSaveButtons).toHaveLength(1);
    expect(finalSaveButtons[0]).toHaveAttribute('data-variant', 'primary');
  });

  it('gates testdata FileUploader behind active-contest confirmation and preserves /d/:domainId/ prefix (S5.2 & S6)', async () => {
    window.history.replaceState(null, '', '/d/schoolA/p/7/edit');
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body instanceof FormData && init.body.get('operation') === 'prepare_data_write') {
        return Response.json({
          ok: true,
          active: [{ id: 'contest-1', title: '期中机考', rule: 'exam' }],
          canOverride: true,
          confirmationRequestId: 'confirm-testdata-1',
        });
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<FunctionProblemEditorPage />);
    screen.getByTestId('structured-author-stage-panel').scrollTo = vi.fn();

    expect(screen.getByRole('link', { name: '返回' })).toHaveAttribute('href', '/d/schoolA/p/7');
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    expect(screen.getByRole('link', { name: '打开完整文件管理' })).toHaveAttribute('href', '/d/schoolA/p/7/files?section=testdata');
    expect(screen.queryByRole('button', { name: '开始上传' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '上传测试数据' }));
    expect(await screen.findByRole('heading', { name: '确认修改赛中评测数据' })).toBeInTheDocument();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/d/schoolA/p/7/files');

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: '确认修改赛中评测数据' })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: '开始上传' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '上传测试数据' }));
    expect(await screen.findByRole('heading', { name: '确认修改赛中评测数据' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '我已确认，继续' }));

    await screen.findByRole('button', { name: '开始上传' });
    expect(fixture.lastUploaderProps?.endpoint).toBe('/d/schoolA/p/7/files');
    expect(fixture.lastUploaderProps?.meta).toEqual({
      type: 'testdata',
      activeContainerConfirmation: 'confirm-testdata-1',
    });
  });

  it('loads hints and visibility and includes edited values in the canonical save payload', async () => {
    const user = userEvent.setup();
    const { container } = render(<FunctionProblemEditorPage />);
    screen.getByTestId('structured-author-stage-panel').scrollTo = vi.fn();
    expect(submittedCases(container)).toEqual([
      { input: '1.in', output: '1.out', hint: '检查零值。', hintPublic: true },
      { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: false, hintTeacher: true },
    ]);
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    fireEvent.change(screen.getByLabelText('测试点 1 提示'), { target: { value: '注意人数为零时的返回值。' } });
    const first = screen.getByRole('combobox', { name: '测试点 1 文字提示可见范围' });
    const second = screen.getByRole('combobox', { name: '测试点 2 文字提示可见范围' });
    expect(first).toHaveTextContent('公开');
    expect(second).toHaveTextContent('允许组卷教师开放');
    await user.click(first);
    await user.click(await screen.findByRole('option', { name: '允许组卷教师开放' }));
    await user.click(second);
    await user.click(await screen.findByRole('option', { name: '公开' }));
    expect(submittedCases(container)).toEqual([
      { input: '1.in', output: '1.out', hint: '注意人数为零时的返回值。', hintPublic: false, hintTeacher: true },
      { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: true, hintTeacher: false },
    ]);
    await user.click(first);
    await user.click(await screen.findByRole('option', { name: '私有' }));
    expect(submittedCases(container)[0]).toMatchObject({ hintPublic: false, hintTeacher: false });
  });

  it('keeps hint controls disabled with the existing structure lock', () => {
    fixture.locked = true;
    render(<FunctionProblemEditorPage />);
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    expect(screen.getByLabelText('测试点 1 提示')).toBeDisabled();
    expect(screen.getByRole('combobox', { name: '测试点 1 文字提示可见范围' })).toBeDisabled();
  });
});
