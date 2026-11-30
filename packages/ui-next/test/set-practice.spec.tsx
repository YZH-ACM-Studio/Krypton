import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetPracticePage } from '../src/pages/set-practice';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), data: {} as Record<string, unknown> }));
vi.mock('@/lib/bootstrap', async (original) => ({
  ...await original<typeof import('@/lib/bootstrap')>(),
  useBootstrap: () => ({ page: { data: mocks.data }, domain: { id: 'system' }, user: { id: 7, name: '学生', viewLang: 'zh-CN' } }),
}));
vi.mock('@/pages/teach/api', () => ({ postJson: mocks.post, getJson: mocks.get }));
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.resetAllMocks();
});

const home = '/sets/1/practice';
const problems = [{ pid: 1, title: '整数翻倍', href: `${home}/1` }, { pid: 2, title: '选择题', href: `${home}/2` }];
function open(view: 'list' | 'program' | 'choice' | 'function' | 'program_fill', recent: Record<string, unknown> | null = null, paperKey = 'fixed') {
  const editable = view !== 'choice' && view !== 'list';
  const template = { lang: 'cc', surface: [{ type: 'region', id: 'body', title: '补全代码' }] };
  const problem = problems[editable ? 0 : 1];
  mocks.data = { practice: { title: '练习一', overview: '/homework/1', home, problems,
    statement: view === 'list' ? null : {
      ...problem, kind: view === 'program' ? 'programming' : view, content: '题面', files: [],
      config: view === 'function' || view === 'program_fill' ? { template } : {},
      submission: editable ? { url: problem.href, paperKey, languages: { cc: 'C++' }, recent } : null,
    },
  } };
  return render(<SetPracticePage />);
}

describe('截止后补题工作台', () => {
  it('opens only the assigned paper from the standalone workspace', () => {
    open('list');
    const links = within(screen.getByRole('navigation', { name: '补题题目' })).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(problems.map((problem) => problem.href));
    expect(screen.getByRole('link', { name: '返回题目集' })).toHaveAttribute('href', '/homework/1');
    expect(screen.queryByRole('button', { name: '交卷' })).toBeNull();
  });

  it('opens an unanswered choice in read-only mode and keeps navigation on the practice paper', () => {
    open('choice');
    expect(screen.getByText('本题仅供查看。')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '上一题' })).toHaveAttribute('href', `${home}/1`);
    expect(screen.queryByRole('button', { name: /提交补题|交卷/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('keeps code in this tab when the student goes to the next problem and returns', () => {
    const first = open('program');
    const content = first.container.querySelector<HTMLElement>('.cm-content');
    const editor = content && EditorView.findFromDOM(content);
    if (!editor) throw new Error('未挂载考试代码编辑器');
    act(() => editor.dispatch({ changes: { from: 0, insert: 'int answer = 42;' } }));
    first.unmount();
    open('choice').unmount();
    const otherPaper = open('program', null, 'another-draw');
    expect(screen.getByRole('textbox')).not.toHaveTextContent('int answer');
    otherPaper.unmount();
    open('program');
    expect(screen.getByRole('textbox')).toHaveTextContent('int answer = 42;');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it.each(['function', 'program_fill'] as const)('keeps %s regions in the tab and submits only to practice', async (kind) => {
    const view = open(kind);
    const input = screen.getByRole('textbox', { name: kind === 'function' ? '补全代码代码编辑器' : '补全代码' });
    if (kind === 'function') {
      const editor = EditorView.findFromDOM(input);
      if (!editor) throw new Error('未挂载函数编辑器');
      act(() => editor.dispatch({ changes: { from: 0, insert: 'return 2;' } }));
    } else fireEvent.change(input, { target: { value: 'return 2;' } });
    view.unmount();
    open('choice').unmount();
    open(kind);
    expect(mocks.post).not.toHaveBeenCalled();
    mocks.post.mockResolvedValue({ result: { rid: 'abc', url: `${home}/1/record/abc`, status: 1, score: 100, done: true } });
    fireEvent.click(screen.getByRole('button', { name: /提交补题/ }));
    expect(await screen.findByText('补题得分 100')).toBeInTheDocument();
    expect(mocks.post).toHaveBeenCalledWith(problems[0].href, {
      code: JSON.stringify({ body: 'return 2;' }), lang: 'cc', paperKey: 'fixed', operationId: expect.any(String),
    }, '补题提交失败');
  });

  it('reads older judge replies with optional case IDs and scores', async () => {
    const pending = { rid: 'old', url: `${home}/1/record/old`, status: 0, score: null, done: false };
    mocks.get.mockResolvedValue({ result: { ...pending, status: 1, score: 100, done: true, cases: [{ status: 1 }, { id: 'B', status: 1 }] } });
    open('program', pending);
    expect(await screen.findByText('补题得分 100', {}, { timeout: 3500 })).toBeInTheDocument();
    fireEvent.click(screen.getByText('评测明细（2）'));
    expect(screen.getByText('测试点 1')).toBeVisible();
    expect(screen.getByText('测试点 B')).toBeVisible();
  });

  it('submits from the exam CodeMirror editor, reuses the operation on retry, and polls the practice result', async () => {
    const accepted = { rid: 'abc', url: `${home}/1/record/abc`, status: 0, score: null, done: false };
    mocks.post.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ result: accepted });
    mocks.get.mockResolvedValue({ result: { ...accepted, status: 1, score: 100, done: true } });
    const { container } = open('program');
    expect(screen.getByRole('separator', { name: '调整题面和编辑器的宽度' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '下一题' })).toHaveAttribute('href', `${home}/2`);
    const content = container.querySelector<HTMLElement>('.cm-content');
    const editor = content && EditorView.findFromDOM(content);
    if (!editor) throw new Error('未挂载考试代码编辑器');
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'int main(){}' } }));
    const submit = screen.getByRole('button', { name: /提交补题/ });
    fireEvent.click(submit);
    await screen.findByRole('alert');
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[0]).toEqual(mocks.post.mock.calls[1]);
    expect(mocks.post).toHaveBeenCalledWith(`${home}/1`, {
      code: 'int main(){}', lang: 'cc', paperKey: 'fixed', operationId: expect.any(String),
    }, '补题提交失败');
    expect(await screen.findByText('补题得分 100', {}, { timeout: 3500 })).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith(accepted.url, '读取评测失败');
    expect(screen.queryByText(/评测明细/)).toBeNull();
  });
});
