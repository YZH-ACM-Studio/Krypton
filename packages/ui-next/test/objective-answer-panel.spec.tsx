// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectiveAnswerPanel, type ObjectiveClientQuestion } from '../src/components/objective-answer-panel';

const QUESTIONS: ObjectiveClientQuestion[] = [
  { key: '1', kind: 'single', choices: ['A', 'B'], score: 10 },
];

const STORAGE_KEY = 'krypton:objective-test-draft';

function mountPanel(overrides: Partial<Parameters<typeof ObjectiveAnswerPanel>[0]> = {}) {
  return render(
    <ObjectiveAnswerPanel
      questions={QUESTIONS}
      submitUrl="/p/100/submit"
      storageKey={STORAGE_KEY}
      signedIn
      {...overrides}
    />,
  );
}

async function selectAnswerAndSubmit() {
  fireEvent.click(screen.getByRole('radio', { name: /^A\./ }));
  fireEvent.click(screen.getByRole('button', { name: '提交答案' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '确认提交' }));
  });
}

describe('objectiveAnswerPanel submission confirmation (F08)', () => {
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    reloadMock = vi.fn();
    vi.stubGlobal('location', {
      href: 'http://localhost:3000/p/100',
      origin: 'http://localhost:3000',
      pathname: '/p/100',
      reload: reloadMock,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  it.each([
    ['opaqueredirect', () => ({ ok: false, status: 0, type: 'opaqueredirect', redirected: false, headers: new Headers() } as Response)],
    ['200 HTML', () => new Response('<html>login page</html>', { status: 200, headers: { 'Content-Type': 'text/html' } })],
    ['empty JSON object', () => Response.json({})],
    ['invalid rid', () => Response.json({ rid: '' })],
    ['offsite redirect URL', () => Response.json({ url: 'https://evil.example/record/1' })],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ] as const)('preserves localStorage draft and does not navigate on %s', async (_, makeResponse) => {
    const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(makeResponse()));
    vi.stubGlobal('fetch', fetchMock);
    mountPanel();

    await selectAnswerAndSubmit();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify({ 1: 'A' }));
    expect(window.location.href).toBe('http://localhost:3000/p/100');
    expect(screen.getByText(/提交结果未确认/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '提交答案' })).toBeEnabled();
  });

  it('clears draft and navigates only after a confirmed { rid, url } response', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ rid: 'rec1', url: '/record/rec1' }));
    vi.stubGlobal('fetch', fetchMock);
    mountPanel();

    await selectAnswerAndSubmit();

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.location.href).toBe('/record/rec1');
  });

  it('preserves /d/:domainId/ when navigating from a rid-only confirmation', async () => {
    vi.stubGlobal('location', {
      href: 'http://localhost:3000/d/schoolA/p/100',
      origin: 'http://localhost:3000',
      pathname: '/d/schoolA/p/100',
      reload: reloadMock,
    });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ rid: 'rec2' }));
    vi.stubGlobal('fetch', fetchMock);
    mountPanel({ submitUrl: '/d/schoolA/p/100/submit' });

    await selectAnswerAndSubmit();

    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.location.href).toBe('/d/schoolA/record/rec2');
  });

  it('reloads without deleting the draft on 409 when reloadOnConflict is enabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'conflict' } }), { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);
    mountPanel({ reloadOnConflict: true });

    await selectAnswerAndSubmit();

    expect(reloadMock).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe(JSON.stringify({ 1: 'A' }));
  });
});
