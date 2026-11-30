import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SetPracticePage } from '../src/pages/set-practice';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), data: {} as Record<string, unknown> }));
vi.mock('@/lib/bootstrap', () => ({ useBootstrap: () => ({ page: { data: mocks.data } }) }));
vi.mock('@/pages/teach/api', () => ({ postJson: mocks.post, getJson: mocks.get }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
function open(editable: boolean) {
  mocks.data = { practice: { title: '练习一', overview: '/homework/1', home: '/sets/1/practice', problems: [],
    statement: { pid: 1, title: '测试题', kind: editable ? 'programming' : 'single', content: '题面', config: {}, files: [],
      submission: editable ? { url: '/sets/1/practice/1', paperKey: 'fixed', languages: { cpp: 'C++' }, recent: null } : null } } };
  render(<SetPracticePage />);
}
describe('截止后补题页面', () => {
  it('keeps an unanswered choice read-only', () => {
    open(false);
    expect(screen.getByText('本题仅供查看。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '提交补题' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  it('retries the same submission operation and displays the completed grade', async () => {
    const accepted = { rid: 'abc', url: '/result/abc', status: 0, score: null, done: false };
    mocks.post.mockRejectedValueOnce(new Error('连接中断')).mockResolvedValueOnce({ result: accepted });
    mocks.get.mockResolvedValue({ result: { ...accepted, status: 1, score: 100, done: true } });
    open(true);
    fireEvent.change(screen.getByRole('textbox', { name: '代码' }), { target: { value: 'int main(){}' } });
    fireEvent.click(screen.getByRole('button', { name: '提交补题' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: '提交补题' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[0][1]).toEqual(mocks.post.mock.calls[1][1]);
    expect(await screen.findByText(/补题得分 100/, {}, { timeout: 3500 })).toBeInTheDocument();
  });
});
