import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import type { PDFDocumentProxy, PDFPageProxy, PageViewport } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { FileDown } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { KryptonBrowserCompat } from '@/lib/bootstrap';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { readSigningPdfText, signingPdfOutputScale } from './signing-pdf-reader';

export type SigningFieldKind = 'studentId' | 'realName' | 'signedAt' | 'signature';

export interface SigningField {
  kind: SigningFieldKind;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
}

export const SIGNING_FIELD_LABELS: Record<SigningFieldKind, string> = {
  studentId: '学号',
  realName: '姓名',
  signedAt: '签署时间',
  signature: '手写签名',
};

export const SIGNING_FIELD_KINDS = Object.keys(SIGNING_FIELD_LABELS) as SigningFieldKind[];

export function signingErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatSigningTime(value: string | null | undefined): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
}

const MIN_SIGNING_CHROME_MAJOR = 94;

export function isUnsupportedSigningBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!ua) return false;
  if (/\b(?:MSIE|Trident)\b/i.test(ua)) return true;
  const match = /\b(?:Chrome|Chromium|Edg|EdgA|EdgiOS|Edge|CriOS)\/(\d+)\b/i.exec(ua);
  if (!match?.[1]) return false;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) && major < MIN_SIGNING_CHROME_MAJOR;
}

export function isPdfWorkerCompatError(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const text = signingErrorMessage(err).toLowerCase();
  return (
    text.includes('pdf.worker') ||
    text.includes('fake worker') ||
    text.includes('worker') ||
    text.includes('unexpected token') ||
    text.includes('syntaxerror')
  );
}

function safeCompatDownloadUrl(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.includes('..')) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

export async function postSigning(url: string, body: Record<string, unknown> | FormData): Promise<Response> {
  const response = await fetchHydroResponse(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: body instanceof FormData ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body instanceof FormData ? body : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, '操作失败，请重试'));
  return response;
}

function PdfPage({
  document,
  number,
  width,
  fields,
  onMark,
  kind,
  onReady,
}: {
  document: PDFDocumentProxy;
  number: number;
  width: number;
  fields: SigningField[];
  onMark?: (field: SigningField) => void;
  kind?: SigningFieldKind;
  onReady?: (number: number, ready: boolean, failed: boolean) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const [viewport, setViewport] = useState<PageViewport | null>(null);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [textReady, setTextReady] = useState(false);
  const [rendered, setRendered] = useState(false);
  const [displayScale, setDisplayScale] = useState(() => ({ ratio: window.devicePixelRatio || 1, pinch: window.visualViewport?.scale || 1 }));
  const start = useRef<{ x: number; y: number } | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const unmountedRef = useRef(false);
  const needsCleanupRef = useRef(false);
  const [drag, setDrag] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);
  useEffect(() => {
    let active = true;
    document
      .getPage(number)
      .then((next) => {
        if (active) setPage(next);
        else if (typeof next.cleanup === 'function') next.cleanup();
      })
      .catch((err: unknown) => {
        if (active) setError(signingErrorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [document, number]);
  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '600px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!page) return;
    const natural = page.getViewport({ scale: 1 });
    setViewport(page.getViewport({ scale: width / natural.width }));
  }, [page, width]);
  useEffect(() => {
    const update = () => setDisplayScale({ ratio: window.devicePixelRatio || 1, pinch: window.visualViewport?.scale || 1 });
    window.addEventListener('resize', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      window.removeEventListener('resize', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, []);
  useEffect(() => {
    onReady?.(number, rendered && textReady, !!error);
  }, [number, rendered, textReady, error, onReady]);
  useEffect(() => {
    if (!page || !visible || textReady) return;
    const controller = new AbortController();
    let active = true;
    readSigningPdfText(page.streamTextContent(), controller.signal)
      .then((content) => {
        if (active && !controller.signal.aborted) {
          setText(content);
          setTextReady(true);
        }
      })
      .catch((err: unknown) => {
        if (active && !controller.signal.aborted) {
          console.error('[collect-signing] pdf-text-failed', { page: number, error: signingErrorMessage(err) });
          setError(signingErrorMessage(err));
        }
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [page, visible, textReady, number]);
  useEffect(() => {
    if (!page || !viewport || !canvas.current || !visible) return;
    const element = canvas.current;
    const ratio = signingPdfOutputScale(viewport.width, viewport.height, displayScale.ratio, displayScale.pinch);
    // 已成功展示过的页面不会因离屏取消重绘而重新阻止签署；真实渲染错误仍单独禁签。
    element.width = Math.ceil(viewport.width * ratio);
    element.height = Math.ceil(viewport.height * ratio);
    needsCleanupRef.current = true;
    const task = page.render({ canvas: element, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
    let active = true;
    task.promise
      .then(() => {
        if (active) setRendered(true);
      })
      .catch((err: unknown) => {
        if (active) {
          console.error('[collect-signing] pdf-render-failed', { page: number, error: signingErrorMessage(err) });
          setError(signingErrorMessage(err));
        }
      });
    return () => {
      active = false;
      task.cancel();
      element.width = 1;
      element.height = 1;
      if (!visibleRef.current || unmountedRef.current) {
        needsCleanupRef.current = false;
        if (typeof page.cleanup === 'function') {
          page.cleanup();
        }
      }
    };
  }, [page, viewport, visible, displayScale, number]);
  useEffect(() => {
    if (!page) return;
    needsCleanupRef.current = true;
    return () => {
      if (needsCleanupRef.current && typeof page.cleanup === 'function') {
        needsCleanupRef.current = false;
        page.cleanup();
      }
    };
  }, [page]);
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)), y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)) };
  };
  return (
    <div className="mb-5">
      <p className="mb-2 text-center text-xs text-fg-muted">第 {number} 页</p>
      {error && (
        <p role="alert" className="text-danger-fg">
          文档显示失败：{error}
        </p>
      )}
      <div
        ref={container}
        className="relative bg-white shadow-sm"
        style={{ width, height: viewport?.height || width * 1.414, touchAction: onMark ? 'none' : 'auto' }}
        onPointerDown={
          onMark
            ? (event) => {
                if (!event.isPrimary) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                start.current = point(event);
                setDrag(null);
              }
            : undefined
        }
        onPointerMove={
          onMark
            ? (event) => {
                if (!start.current) return;
                const end = point(event);
                setDrag({
                  x: Math.min(start.current.x, end.x),
                  y: Math.min(start.current.y, end.y),
                  width: Math.abs(end.x - start.current.x),
                  height: Math.abs(end.y - start.current.y),
                });
              }
            : undefined
        }
        onPointerCancel={() => {
          start.current = null;
          setDrag(null);
        }}
        onPointerUp={
          onMark
            ? (event) => {
                if (!start.current || !viewport || !kind) return;
                const end = point(event);
                const begin = start.current;
                start.current = null;
                setDrag(null);
                if (Math.abs(begin.x - end.x) < 8 || Math.abs(begin.y - end.y) < 8) return;
                const a = viewport.convertToPdfPoint(begin.x, begin.y);
                const b = viewport.convertToPdfPoint(end.x, end.y);
                onMark({
                  kind,
                  page: number,
                  x: Math.min(a[0], b[0]),
                  y: Math.min(a[1], b[1]),
                  width: Math.abs(a[0] - b[0]),
                  height: Math.abs(a[1] - b[1]),
                  fontSize: 12,
                });
              }
            : undefined
        }
      >
        <canvas ref={canvas} className="block h-full w-full" aria-label={`知情书第 ${number} 页`} />
        <span className="sr-only">{text}</span>
        {viewport &&
          fields
            .filter((field) => field.page === number)
            .map((field, index) => {
              const rect = viewport.convertToViewportRectangle([field.x, field.y, field.x + field.width, field.y + field.height]);
              return (
                <div
                  key={index}
                  className="pointer-events-none absolute border-2 border-brand bg-brand-soft text-xs text-brand-fg"
                  style={{
                    left: Math.min(rect[0], rect[2]),
                    top: Math.min(rect[1], rect[3]),
                    width: Math.abs(rect[2] - rect[0]),
                    height: Math.abs(rect[3] - rect[1]),
                  }}
                >
                  {SIGNING_FIELD_LABELS[field.kind]}
                </div>
              );
            })}
        {drag && (
          <div
            className="pointer-events-none absolute border-2 border-brand bg-brand-soft"
            style={{ left: drag.x, top: drag.y, width: drag.width, height: drag.height }}
          />
        )}
      </div>
    </div>
  );
}

export function SigningPdfViewer({
  url,
  fields = [],
  onMark,
  kind,
  onReady,
  browserCompat,
}: {
  url: string;
  fields?: SigningField[];
  onMark?: (field: SigningField) => void;
  kind?: SigningFieldKind;
  onReady?: (ready: boolean) => void;
  browserCompat?: KryptonBrowserCompat;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [zoom, setZoom] = useState(1);
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [error, setError] = useState('');
  const browserTooOld = isUnsupportedSigningBrowser();
  const [workerCompatFailed, setWorkerCompatFailed] = useState(false);
  const compatUnsupported = browserTooOld || workerCompatFailed;
  const pageReadiness = useRef(new Map<number, { ready: boolean; failed: boolean }>());
  const pageReady = useCallback(
    (number: number, ready: boolean, failed: boolean) => {
      pageReadiness.current.set(number, { ready, failed });
      onReady?.(pageReadiness.current.get(1)?.ready === true && ![...pageReadiness.current.values()].some((page) => page.failed));
    },
    [onReady],
  );
  useEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(240, entry.contentRect.width - 16)));
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let active = true;
    let destroy: (() => Promise<void>) | undefined;
    setDocument(null);
    pageReadiness.current.clear();
    setError('');
    setWorkerCompatFailed(false);
    onReady?.(false);
    if (browserTooOld) {
      return;
    }
    import('pdfjs-dist/legacy/build/pdf.mjs')
      .then(async (pdfjs) => {
        if (!active) return;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const assetBase = import.meta.env.DEV ? '/next/node_modules/pdfjs-dist/' : import.meta.env.BASE_URL;
        const task = pdfjs.getDocument({
          url,
          withCredentials: true,
          isEvalSupported: false,
          enableXfa: false,
          maxImageSize: 16000000,
          cMapUrl: `${assetBase}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${assetBase}standard_fonts/`,
          wasmUrl: `${assetBase}wasm/`,
        });
        destroy = () => task.destroy();
        const loaded = await task.promise;
        if (active) {
          setDocument(loaded);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        if (isPdfWorkerCompatError(err)) {
          setWorkerCompatFailed(true);
        } else {
          setError(signingErrorMessage(err));
        }
      });
    return () => {
      active = false;
      void destroy?.();
    };
  }, [url, onReady, browserTooOld]);
  if (compatUnsupported) {
    const win7Url = safeCompatDownloadUrl(browserCompat?.win7DownloadUrl);
    const win10Url = safeCompatDownloadUrl(browserCompat?.win10DownloadUrl);
    return (
      <Alert
        tone="warning"
        title="当前浏览器内核版本过低"
        action={
          <>
            {url ? (
              <Button asChild variant="secondary" size="sm">
                <a href={url} target="_blank" rel="noopener noreferrer">
                  <FileDown />
                  下载原始 PDF
                </a>
              </Button>
            ) : null}
            {win10Url ? (
              <Button asChild variant="secondary" size="sm">
                <a href={win10Url} target="_blank" rel="noopener noreferrer">
                  <FileDown />
                  下载校园离线浏览器（Win10/Win11）
                </a>
              </Button>
            ) : null}
            {win7Url ? (
              <Button asChild variant="secondary" size="sm">
                <a href={win7Url} target="_blank" rel="noopener noreferrer">
                  <FileDown />
                  下载校园离线浏览器（Win7）
                </a>
              </Button>
            ) : null}
          </>
        }
      >
        当前浏览器内核版本过低（在线电子签名需 Chrome 94+），请使用现代浏览器或下载校园离线浏览器后打开。
      </Alert>
    );
  }
  return (
    <div ref={host} className="min-w-0">
      <div className="mb-3 flex items-center justify-between gap-2 text-sm">
        <span>{document ? `共 ${document.numPages} 页` : '正在读取文档…'}</span>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => setZoom(Math.max(1, zoom - 0.5))} disabled={zoom <= 1} aria-label="缩小文档">
            −
          </Button>
          <span className="tabular">{Math.round(zoom * 100)}%</span>
          <Button size="sm" variant="secondary" onClick={() => setZoom(Math.min(4, zoom + 0.5))} disabled={zoom >= 4} aria-label="放大文档">
            ＋
          </Button>
        </div>
      </div>
      <p className="mb-3 text-xs text-fg-subtle">文字较小时可点 ＋ 放大，放大后左右滑动查看。</p>
      {error ? (
        <p role="alert" className="rounded-lg border border-danger-line p-4 text-danger-fg">
          文档加载失败：{error}。请刷新重试。
        </p>
      ) : (
        <div className="max-w-full overflow-x-auto bg-surface-sunken p-2">
          {document &&
            Array.from({ length: document.numPages }, (_, i) => (
              <PdfPage
                key={`${url}:${i}`}
                document={document}
                number={i + 1}
                width={width * zoom}
                fields={fields}
                onMark={onMark}
                kind={kind}
                onReady={pageReady}
              />
            ))}
        </div>
      )}
    </div>
  );
}
