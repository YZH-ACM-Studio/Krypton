import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileUploaderProps } from '../src/components/uploader';
import { FunctionProblemEditorPage } from '../src/pages/structured-code-editors';

const fixture = vi.hoisted(() => ({ locked: false, draft: false }));
vi.mock('../src/lib/bootstrap', () => ({
  useBootstrap: () => ({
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
              { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: false },
            ],
          },
        },
        testdata: ['1.in', '1.out', '2.in', '2.out'].map((name) => ({ name })),
        langRange: { c: 'C' },
      },
    },
  }),
}));
vi.mock('../src/components/markdown-renderer', () => ({ MarkdownEditor: () => null }));
vi.mock('../src/components/structured-region-author-editor', () => ({ StructuredRegionAuthorEditor: () => null }));
vi.mock('../src/components/structured-region-inputs', () => ({ StructuredRegionInputs: () => null }));
vi.mock('../src/components/structured-problem-metadata-panel', () => ({ StructuredProblemMetadataPanel: () => null }));
vi.mock('../src/components/uploader', () => ({
  FileUploader: ({ onUploading, onUploaded }: FileUploaderProps) => (
    <>
      <button type="button" onClick={() => onUploading?.(true)}>开始上传</button>
      <button
type="button"
onClick={() => {
        const testdata = ['1.in', '1.out', '2.in', '2.out'].map((name) => ({ name }));
        for (const [index, name] of ['3.in', '3.out'].entries()) {
          testdata.push({ name });
          onUploaded?.(name, { structureRevision: 4 + index, testdata });
        }
        onUploading?.(false);
      }}>完成上传</button>
    </>
  ),
}));
vi.mock('../src/components/unsaved-changes-guard', () => ({
  useFormDirtyState: () => ({ dirty: false, recompute: vi.fn(), reset: vi.fn(), snapshot: () => 'draft' }),
  useUnsavedChangesGuard: () => ({ allowNavigation: vi.fn() }),
}));
vi.mock('../src/components/problem-data-write-guard', () => ({
  useProblemDataWriteGuard: () => ({ notice: null, confirm: async () => true, appendToFormData: vi.fn() }),
}));

function submittedCases(container: HTMLElement) {
  const input = container.querySelector<HTMLInputElement>('input[name="structuredConfig"]');
  if (!input) throw new Error('Missing canonical structuredConfig form field');
  return JSON.parse(input.value).main.cases;
}

beforeEach(() => {
  fixture.locked = false;
  fixture.draft = false;
});

afterEach(() => { vi.unstubAllGlobals(); });

describe('structured code case hints', () => {
  it('saves a draft from the current step with both uploads and their last revision', async () => {
    fixture.draft = true;
    const post = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>(() => undefined));
    vi.stubGlobal('fetch', post);
    render(<FunctionProblemEditorPage />);
    screen.getByTestId('structured-author-stage-panel').scrollTo = vi.fn();
    const save = screen.getByRole('button', { name: '保存草稿' });
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    fireEvent.click(screen.getByRole('button', { name: '开始上传' }));
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '完成上传' }));
    fireEvent.click(save);
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    const fields = post.mock.calls[0][1]?.body as URLSearchParams;
    expect(fields.get('expectedStructureRevision')).toBe('5');
    expect(fields.has('completeCodeEvaluationDraft')).toBe(false);
    expect(JSON.parse(fields.get('structuredConfig') || '{}').main.cases).toContainEqual({ input: '3.in', output: '3.out' });
  });

  it('loads hints and visibility and includes edited values in the canonical save payload', () => {
    const { container } = render(<FunctionProblemEditorPage />);
    expect(submittedCases(container)).toEqual([
      { input: '1.in', output: '1.out', hint: '检查零值。', hintPublic: true },
      { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: false },
    ]);
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    fireEvent.change(screen.getByLabelText('测试点 1 提示'), { target: { value: '注意人数为零时的返回值。' } });
    fireEvent.click(screen.getByRole('switch', { name: '测试点 2 提示对学生可见' }));
    expect(submittedCases(container)).toEqual([
      { input: '1.in', output: '1.out', hint: '注意人数为零时的返回值。', hintPublic: true },
      { input: '2.in', output: '2.out', hint: '检查上限。', hintPublic: true },
    ]);
  });

  it('keeps hint controls disabled with the existing structure lock', () => {
    fixture.locked = true;
    render(<FunctionProblemEditorPage />);
    fireEvent.click(screen.getByRole('button', { name: /测试数据/ }));
    expect(screen.getByLabelText('测试点 1 提示')).toBeDisabled();
    expect(screen.getByRole('switch', { name: '测试点 1 提示对学生可见' })).toBeDisabled();
  });
});
