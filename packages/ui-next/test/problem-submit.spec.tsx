import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { ProblemSubmitPage } from '../src/pages/problem-submit';

vi.mock('@/components/krypton-ide', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/components/krypton-ide')>(),
  KryptonIDE: ({ value, onValueChange }: { value: string; onValueChange: (value: string) => void }) => (
    <textarea aria-label="代码" value={value} onChange={(e) => onValueChange(e.target.value)} />
  ),
}));

function page(data: Record<string, unknown> = {}) {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton', siteName: 'Krypton', locale: 'zh_CN', theme: 'light', generatedAt: '',
    user: { id: 5, signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { problems: '/p', problemDetail: '/p/__PID__', recordDetail: '/record/__RID__' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'problem_submit.html', data: { pdoc: { docId: 42 }, langRange: { c: 'C' }, ...data } },
  };
  render(<BootstrapProvider bootstrap={bootstrap}><ProblemSubmitPage /></BootstrapProvider>);
}

const code = 'int main() {}';
async function submit() {
  fireEvent.change(screen.getByLabelText('代码'), { target: { value: code } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '提交' })));
}

beforeEach(() => {
  vi.stubGlobal('location', { href: window.location.href, origin: window.location.origin });
  vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('independent problem submit page', () => {
  it.each([400, 409, 500])('posts once and shows the original %d message', async (status) => {
    const message = '本次提交未通过校验';
    const error = { name: 'ValidationError', errorCode: 'ValidationError', code: status, status, params: [], message };
    const post = vi.fn().mockResolvedValue(Response.json({ error }, { status }));
    vi.stubGlobal('fetch', post);
    page();
    await submit();
    expect(post).toHaveBeenCalledOnce();
    expect(HTMLFormElement.prototype.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.getByLabelText('代码')).toHaveValue(code);
    expect(screen.getByRole('button', { name: '提交' })).toBeEnabled();
  });

  it.each([
    ['non-JSON', () => new Response('<html>unknown</html>')],
    ['missing result', () => Response.json({})],
    ['offsite URL', () => Response.json({ url: 'https://elsewhere.test/record/1' })],
    ['redirect', () => new Response(null, { status: 307 })],
    ['lost connection', () => Promise.reject(new TypeError('offline'))],
  ] as const)('keeps the draft and asks to check records on %s', async (_, reply) => {
    const post = vi.fn(reply);
    vi.stubGlobal('fetch', post);
    page();
    await submit();
    expect(post).toHaveBeenCalledOnce();
    expect(HTMLFormElement.prototype.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('提交记录');
    expect(screen.getByLabelText('代码')).toHaveValue(code);
  });

  it.each([
    [{ rid: 'r1' }, '/record/r1'],
    [{ url: '/contest/abc/problems' }, '/contest/abc/problems'],
    [{ rid: 'r1', url: '/record/r1?tid=xyz&practice=1' }, '/record/r1?tid=xyz&practice=1'],
  ] as const)('navigates once after a successful response %j', async (body, target) => {
    const post = vi.fn().mockResolvedValue(Response.json(body));
    vi.stubGlobal('fetch', post);
    page();
    await submit();
    expect(window.location.href).toBe(target);
    expect(post).toHaveBeenCalledExactlyOnceWith('/p/42/submit', expect.objectContaining({ method: 'POST', redirect: 'manual' }));
    expect(HTMLFormElement.prototype.submit).not.toHaveBeenCalled();
  });

  it('keeps the exam shell for a submission and its record', async () => {
    const post = vi.fn().mockResolvedValue(Response.json({ rid: 'r1', url: '/record/r1' }));
    vi.stubGlobal('fetch', post);
    page({ tdoc: { docId: 'exam' }, examMode: { enabled: true, urls: {
      problem: '/exam-mode/exam/problem/__PID__', record: '/exam-mode/exam/record/__RID__',
    } } });
    await submit();
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toBe('/p/42/submit?tid=exam');
    expect(Object.fromEntries(post.mock.calls[0][1].body)).toEqual({ tid: 'exam', examShell: '1', code, lang: 'c' });
    expect(window.location.href).toBe('/exam-mode/exam/record/r1');
  });

  it('preserves the practice context in the URL and POST', async () => {
    const post = vi.fn().mockResolvedValue(Response.json({ rid: 'r1' }));
    vi.stubGlobal('fetch', post);
    const entry = { containerKind: 'course', containerId: '507f1f77bcf86cd799439012', scopeKind: 'chapter', scopeId: 1 };
    const contextId = '507f1f77bcf86cd799439013';
    page({ practiceIntegrity: {
      controlled: true, bypassed: false, previewAvailable: false, mode: 'student', entry, contextId,
      expiresAt: '2027-01-01T00:00:00Z', revisions: [{ ...entry, revision: 1 }],
      policy: { prohibitExternalCodeInjection: true, removeIndependentSubmitForm: false, antiAiCopyInjection: false },
    } });
    await submit();
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toBe(`/p/42/submit?practiceContainerKind=course&practiceContainerId=${entry.containerId}&practiceScopeKind=chapter&practiceScopeId=1`);
    expect(post.mock.calls[0][1].body.get('practiceContextId')).toBe(contextId);
  });

  it('aborts in-flight self-test on edit, preserves finished output on code edit, and clears on stdin edit', async () => {
    vi.useFakeTimers();
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({ rid: 'old' }))
      .mockResolvedValueOnce(Response.json({ rid: 'mid' }))
      .mockResolvedValueOnce(Response.json({ rid: 'new' }))
      .mockResolvedValueOnce(Response.json({ status: 1, stdout: 'result-456' }));
    vi.stubGlobal('fetch', post);
    page({ pdoc: { docId: 42, problemKind: 'program_fill', config: {
      type: 'program_fill', template: { lang: 'c', surface: [{ type: 'region', id: 'a', title: '填空' }] },
    } } });
    const input = screen.getByLabelText('标准输入');
    const answer = screen.getByLabelText('填空');
    const run = screen.getByRole('button', { name: '运行自测' });
    fireEvent.change(input, { target: { value: '123' } });
    await act(async () => fireEvent.click(run));
    fireEvent.change(input, { target: { value: '456' } });
    expect(post.mock.calls[0][1].signal.aborted).toBe(true);

    // Editing code while self-test is running cancels the in-flight request.
    await act(async () => fireEvent.click(run));
    fireEvent.change(answer, { target: { value: 'a' } });
    expect(post.mock.calls[1][1].signal.aborted).toBe(true);

    // Editing code after a terminal result preserves the completed output.
    await act(async () => fireEvent.click(run));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.getByText('运行完成')).toBeInTheDocument();
    expect(screen.getByText('result-456')).toBeInTheDocument();
    fireEvent.change(answer, { target: { value: 'a + 1' } });
    expect(screen.getByText('运行完成')).toBeInTheDocument();
    expect(screen.getByText('result-456')).toBeInTheDocument();

    // Changing stdin clears the completed output.
    fireEvent.change(input, { target: { value: '789' } });
    expect(screen.queryByText('运行完成')).not.toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(4);
  });

  it.each([30, 31] as const)('stops polling on the first round for terminal status %d', async (terminalStatus) => {
    vi.useFakeTimers();
    const post = vi.fn()
      .mockResolvedValueOnce(Response.json({ rid: `r-${terminalStatus}` }))
      .mockResolvedValueOnce(Response.json({ status: terminalStatus, stdout: 'done' }));
    vi.stubGlobal('fetch', post);
    page({ pdoc: { docId: 42, problemKind: 'program_fill', config: {
      type: 'program_fill', template: { lang: 'c', surface: [{ type: 'region', id: 'a', title: '填空' }] },
    } } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '运行自测' })));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(post).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(post).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: '运行自测' })).toBeEnabled();
  });
});
