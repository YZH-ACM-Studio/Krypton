import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import { UserBindPage } from '../src/pages/userbind';
import { createSigningAttemptId } from '../src/pages/collect/signing-attempt-id';
import { SigningPdfViewer } from '../src/pages/collect/signing';

const mockGetDocument = vi.fn();

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '/mock-pdf.worker.mjs' }));
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mockGetDocument(...args),
}));

vi.mock('../src/lib/bootstrap', () => ({
  useBootstrap: () => ({ page: { data: {
    schools: [{ _id: '0123456789abcdef01234567', name: '示例学校' }],
    alreadyBound: false, hasPending: false, currentStudentId: null, currentRealName: null,
    signing: { title: '安全知情书', schoolId: '0123456789abcdef01234567', returnTo: '/collect/0123456789abcdef01234567/sign' },
  } } }),
}));

afterEach(() => {
  mockGetDocument.mockReset();
  vi.unstubAllGlobals();
});

function makeTextChunk(str: string): TextContent {
  return {
    items: [{ str, dir: 'ltr', transform: [1, 0, 0, 1, 0, 0], width: 20, height: 10, fontName: 'test', hasEOL: false }],
    styles: {},
    lang: 'zh',
  };
}

function stubPdfObservers() {
  let intersectionCb: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
  class MockIntersectionObserver {
    constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
      intersectionCb = cb;
    }

    observe() {}

    disconnect() {}
  }
  class MockResizeObserver {
    observe() {}

    disconnect() {}
  }
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  return {
    setVisible(visible: boolean) {
      act(() => {
        intersectionCb?.([{ isIntersecting: visible }]);
      });
    },
  };
}

describe('signing entry contracts', () => {
  it('submits one fixed school from the actual student binding form', () => {
    const { container } = render(<UserBindPage />);
    const form = container.querySelector('form');
    if (!form) throw new Error('Binding form missing');
    const body = new FormData(form);
    expect(body.getAll('schoolId')).toEqual(['0123456789abcdef01234567']);
    expect(body.get('collectSign')).toBe('/collect/0123456789abcdef01234567/sign');
  });

  it('creates an attempt on HTTP where randomUUID is unavailable', () => {
    vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(0xab) });
    expect(createSigningAttemptId()).toBe('abababab-abab-4bab-abab-abababababab');
  });

  it('calls renderTask.cancel before page.cleanup on offscreen/unmount and extracts text only once after textReady', async () => {
    const observers = stubPdfObservers();
    const events: string[] = [];
    let streamCount = 0;

    const mockPage = {
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
        convertToViewportRectangle: (rect: number[]) => rect,
        convertToPdfPoint: (x: number, y: number) => [x, y],
      }),
      streamTextContent: () => {
        streamCount += 1;
        return new ReadableStream<TextContent>({
          start(controller) {
            controller.enqueue(makeTextChunk('安全须知正文'));
            controller.close();
          },
        });
      },
      render: () => ({
        promise: Promise.resolve(),
        cancel: () => {
          events.push('render.cancel');
        },
      }),
      cleanup: () => {
        events.push('page.cleanup');
        return true;
      },
    };

    const destroyDoc = vi.fn(async () => undefined);
    mockGetDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: vi.fn(async () => mockPage),
      }),
      destroy: destroyDoc,
    });

    const onReady = vi.fn();
    const view = render(<SigningPdfViewer url="/test.pdf" onReady={onReady} />);

    await waitFor(() => expect(mockGetDocument).toHaveBeenCalledOnce());
    observers.setVisible(true);
    await waitFor(() => expect(onReady).toHaveBeenLastCalledWith(true));
    expect(streamCount).toBe(1);

    // Scrolling offscreen cancels renderTask first, then calls page.cleanup().
    events.length = 0;
    observers.setVisible(false);
    expect(events).toEqual(['render.cancel', 'page.cleanup']);

    // Scrolling back onscreen re-renders without re-extracting already-ready text.
    observers.setVisible(true);
    await waitFor(() => expect(streamCount).toBe(1));

    // Unmounting while visible cancels renderTask first and cleans up the page.
    events.length = 0;
    view.unmount();
    expect(events).toEqual(['render.cancel', 'page.cleanup']);
    expect(destroyDoc).toHaveBeenCalledOnce();
  });

  it('aborts and cancels an in-flight PDF text stream when the page leaves viewport before finishing', async () => {
    const observers = stubPdfObservers();
    let streamCancelled = false;

    const mockPage = {
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
        convertToViewportRectangle: (rect: number[]) => rect,
        convertToPdfPoint: (x: number, y: number) => [x, y],
      }),
      streamTextContent: () =>
        new ReadableStream<TextContent>({
          pull() {
            // Keep pending until cancelled via AbortSignal.
          },
          cancel() {
            streamCancelled = true;
          },
        }),
      render: () => ({
        promise: new Promise<void>(() => undefined),
        cancel: () => undefined,
      }),
      // Intentionally omit cleanup() to verify null/type guard safety.
    };

    mockGetDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 1,
        getPage: vi.fn(async () => mockPage),
      }),
      destroy: vi.fn(async () => undefined),
    });

    const view = render(<SigningPdfViewer url="/slow.pdf" />);
    await waitFor(() => expect(mockGetDocument).toHaveBeenCalledOnce());
    observers.setVisible(true);

    // Wait a tick for streamTextContent() reader to start, then leave viewport.
    await act(async () => {
      await Promise.resolve();
    });
    observers.setVisible(false);

    await waitFor(() => expect(streamCancelled).toBe(true));
    view.unmount();
  });
});
