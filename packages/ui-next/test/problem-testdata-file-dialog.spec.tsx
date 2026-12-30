import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemTestdataFileDialog } from '../src/components/problem-testdata-file-dialog';
import { readUploadedFile } from './read-uploaded-file';

vi.mock('../src/components/krypton-ide', () => ({
  KryptonIDE: ({ value, onValueChange }: { value: string; onValueChange?: (text: string) => void }) => (
    <textarea data-testid="file-content" value={value} onChange={(event) => onValueChange?.(event.target.value)} />
  ),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('problem testdata file preview', () => {
  it('keeps a newer config draft when the upload confirms an earlier normalized hint', async () => {
    const upload = Promise.withResolvers<Response>();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ url: '/signed/config' }))
      .mockResolvedValueOnce(new Response('time: 1s'))
      .mockReturnValueOnce(upload.promise);
    vi.stubGlobal('fetch', fetchMock);
    render(<ProblemTestdataFileDialog file={{ name: 'config.yml' }} problemUrl="/p/P1000" onClose={() => undefined} />);
    const editor = await screen.findByTestId('file-content');
    fireEvent.change(editor, { target: { value: 'cases: [{hint: 1_000}]' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const draft = 'cases: [{hint: later}]';
    fireEvent.change(editor, { target: { value: draft } });
    upload.resolve(Response.json({ ok: true, operation: 'upload_file', type: 'testdata', filename: 'config.yml' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
    expect(editor).toHaveValue(draft);
    expect(screen.getByText('未保存')).toBeInTheDocument();
    expect(screen.queryByText('已保存')).toBeNull();
  });

  it.each(['CONFIG.YML', 'config.yaml', 'notes.yml'])('saves the exact uploaded text back into the file dialog for %s', async (name) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ url: '/signed/config' }))
      .mockResolvedValueOnce(new Response('time: 1s'))
      .mockResolvedValueOnce(Response.json({ ok: true, operation: 'upload_file', type: 'testdata', filename: name }));
    vi.stubGlobal('fetch', fetchMock);
    const onConfigSaved = vi.fn();
    render(<ProblemTestdataFileDialog file={{ name }} problemUrl="/p/P1000" onClose={() => undefined} onConfigSaved={onConfigSaved} />);
    const editor = await screen.findByTestId('file-content');
    const source = 'cases: [{hint: 2026-12-27}] # keep\n';
    const expected = name === 'notes.yml' ? source : source.replace('2026-12-27', '"2026-12-27"');
    fireEvent.change(editor, { target: { value: source } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('已保存')).toBeInTheDocument();
    expect(await readUploadedFile(fetchMock.mock.calls[2][1].body, name)).toBe(expected);
    if (name === 'notes.yml') expect(onConfigSaved).not.toHaveBeenCalled();
    else expect(onConfigSaved).toHaveBeenCalledWith(name);
    expect(editor).toHaveValue(expected);
    expect(screen.queryByText('未保存')).toBeNull();
  });

  it('loads the signed file as text after obtaining its URL through the JSON error boundary', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ url: '/signed/input.txt' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(new Response('1 2\n', { status: 200, headers: { 'Content-Type': 'text/plain' } }));
    vi.stubGlobal('fetch', fetchMock);

    render(<ProblemTestdataFileDialog file={{ name: 'input.txt', size: 4 }} problemUrl="/p/P1000" onClose={() => undefined} />);

    expect(await screen.findByTestId('file-content')).toHaveTextContent('1 2');
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/p/P1000/file/input.txt?type=testdata&noDisposition=1',
      expect.objectContaining({
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/signed/input.txt',
      expect.objectContaining({
        credentials: 'same-origin',
        headers: { Accept: 'text/plain' },
      }),
    );
  });

  it('keeps non-config file dirty and fails fast on redirected login HTML, 403, or { url: "/login" } JSON', async () => {
    const redirectedHtml = new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    Object.defineProperty(redirectedHtml, 'redirected', { value: true });

    const forbidden = new Response(JSON.stringify({ error: { message: '权限不足' } }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });

    const loginRedirectJson = new Response(JSON.stringify({ url: '/login?redirect=/p/P1000/files' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

    for (const badResponse of [redirectedHtml, forbidden, loginRedirectJson]) {
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json({ url: '/signed/1.in' }))
        .mockResolvedValueOnce(new Response('1 2\n'))
        .mockResolvedValueOnce(badResponse);
      vi.stubGlobal('fetch', fetchMock);

      const { unmount } = render(
        <ProblemTestdataFileDialog file={{ name: '1.in', size: 4 }} problemUrl="/p/P1000" onClose={() => undefined} />,
      );
      const editor = await screen.findByTestId('file-content');
      fireEvent.change(editor, { target: { value: '3 4\n' } });
      fireEvent.click(screen.getByRole('button', { name: '保存' }));

      await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
      expect(screen.queryByText('已保存')).toBeNull();
      expect(screen.getByText('未保存')).toBeInTheDocument();
      unmount();
    }
  });
});
