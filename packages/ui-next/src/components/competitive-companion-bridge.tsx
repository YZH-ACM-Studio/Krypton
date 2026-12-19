import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SimpleSelect } from '@/components/ui/select';
import { useBootstrap } from '@/lib/bootstrap';
import { fetchHydroResponse } from '@/lib/error-presenter';
import {
  buildCompanionTask,
  companionTaskFromProblemPage,
  fetchCompanionProblemPayload,
  importContestCompanionTasks,
  mapCompanionLanguage,
  readCompanionSourceFile,
  sendCompanionTask,
  sendCompanionTasks,
  submitCompanionSolution,
  type CompanionContestEligibility,
  type CompanionContestProblemRef,
  type CompanionTask,
  type CompanionTest,
} from '@/lib/competitive-companion';
import { COMMON_LANG_OPTIONS, resolveLangs } from '@/lib/multi-select-presets';

const COMPANION_TASK_CACHE_TTL_MS = 30_000;
const COMPANION_TASK_CACHE_MAX = 64;

interface CachedCompanionTask {
  task: CompanionTask;
  expiresAt: number;
}

interface InFlightCompanionEntry {
  controller: AbortController;
  promise: Promise<CompanionTask>;
  refCount: number;
}

const companionTaskCache = new Map<string, CachedCompanionTask>();
const inFlightCompanionTasks = new Map<string, InFlightCompanionEntry>();

export function clearCompanionProblemCache(): void {
  companionTaskCache.clear();
}

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError');
  }
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function setCachedCompanionTask(cacheKey: string, task: CompanionTask): void {
  if (companionTaskCache.size >= COMPANION_TASK_CACHE_MAX && !companionTaskCache.has(cacheKey)) {
    const oldest = companionTaskCache.keys().next().value;
    if (oldest !== undefined) companionTaskCache.delete(oldest);
  }
  companionTaskCache.set(cacheKey, {
    task,
    expiresAt: Date.now() + COMPANION_TASK_CACHE_TTL_MS,
  });
}

function readCachedCompanionTask(cacheKey: string): CompanionTask | null {
  const entry = companionTaskCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    companionTaskCache.delete(cacheKey);
    return null;
  }
  return entry.task;
}

function loadCompanionTaskForHref(href: string, pageUrl: string, signal: AbortSignal): Promise<CompanionTask> {
  if (signal.aborted) return Promise.reject(createAbortError());
  const cached = readCachedCompanionTask(pageUrl);
  if (cached) return Promise.resolve(cached);

  let entry = inFlightCompanionTasks.get(pageUrl);
  if (!entry || entry.controller.signal.aborted) {
    const upstream = new AbortController();
    const promise = fetchCompanionProblemPayload(href, (input, init) =>
      fetchHydroResponse(input, { ...init, signal: upstream.signal }, '题目加载失败'),
    )
      .then((payload) => {
        if (upstream.signal.aborted) throw createAbortError();
        const built = companionTaskFromProblemPage({ payload, url: pageUrl });
        if (!built.ok) throw new Error(built.reason);
        setCachedCompanionTask(pageUrl, built.task);
        return built.task;
      })
      .finally(() => {
        if (inFlightCompanionTasks.get(pageUrl)?.promise === promise) {
          inFlightCompanionTasks.delete(pageUrl);
        }
      });
    // Prevent unhandled rejection when all subscribers abort before settlement.
    promise.catch(() => {});
    entry = { controller: upstream, promise, refCount: 0 };
    inFlightCompanionTasks.set(pageUrl, entry);
  }

  const activeEntry = entry;
  activeEntry.refCount += 1;

  return new Promise<CompanionTask>((resolve, reject) => {
    let settled = false;
    const detach = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      activeEntry.refCount = Math.max(0, activeEntry.refCount - 1);
    };
    const onAbort = () => {
      detach();
      if (activeEntry.refCount === 0) {
        if (inFlightCompanionTasks.get(pageUrl) === activeEntry) {
          inFlightCompanionTasks.delete(pageUrl);
        }
        activeEntry.controller.abort();
      }
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    activeEntry.promise.then(
      (task) => {
        if (settled) return;
        detach();
        resolve(task);
      },
      (cause: unknown) => {
        if (settled) return;
        detach();
        reject(cause);
      },
    );
  });
}

export function HydroCompanionMarkup({
  name,
  timeLimitMs,
  memoryLimitMb,
  tests,
}: {
  name: string;
  timeLimitMs: number;
  memoryLimitMb: number;
  tests: CompanionTest[];
}) {
  return (
    <div hidden aria-hidden="true" data-krypton-companion="hydro">
      <div className="section__title">{name}</div>
      {tests.flatMap((test, index) => [
        <div key={`${index}-in`} className="sample">
          <pre>
            <code>{test.input}</code>
          </pre>
        </div>,
        <div key={`${index}-out`} className="sample">
          <pre>
            <code>{test.output}</code>
          </pre>
        </div>,
      ])}
      <span className="icon-stopwatch">{timeLimitMs}ms</span>
      <span className="icon-comparison">{memoryLimitMb}MiB</span>
    </div>
  );
}

function problemIdentity(pdoc: Record<string, unknown>): string {
  if (typeof pdoc.pid === 'string' && pdoc.pid) return pdoc.pid;
  if (typeof pdoc.docId === 'number' || typeof pdoc.docId === 'string') return String(pdoc.docId);
  return '';
}

function hrefTargetsProblem(href: string, identity: string): boolean {
  if (!identity) return false;
  let pathname = href;
  try {
    pathname = new URL(href, 'http://localhost').pathname;
  } catch {
    return false;
  }
  const segments = pathname.replace(/\/+$/, '').split('/');
  if (segments.length < 2 || segments[segments.length - 2] !== 'p') return false;
  const last = segments[segments.length - 1] || '';
  try {
    return decodeURIComponent(last) === identity;
  } catch {
    return false;
  }
}

export function SendProblemToCph({ href, compact = false }: { href: string; compact?: boolean }) {
  const bootstrap = useBootstrap();
  const [fetchedTask, setFetchedTask] = useState<CompanionTask | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [sendError, setSendError] = useState<string | null>(null);
  const clickAbortRef = useRef<AbortController | null>(null);

  const pageUrl = useMemo(() => {
    if (typeof window === 'undefined') return href;
    try {
      return new URL(href, window.location.origin).href;
    } catch {
      return href;
    }
  }, [href]);

  const localPdoc = useMemo(() => {
    const data = bootstrap.page.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const pdoc = (data as { pdoc?: unknown }).pdoc;
    if (!pdoc || typeof pdoc !== 'object' || Array.isArray(pdoc)) return null;
    const record = pdoc as Record<string, unknown>;
    return hrefTargetsProblem(href, problemIdentity(record)) ? record : null;
  }, [bootstrap.page.data, href]);

  const localTask = useMemo(() => {
    if (!localPdoc) return null;
    const built = companionTaskFromProblemPage({ payload: { pdoc: localPdoc }, url: pageUrl });
    // The editor already loaded this problem. A detail GET is not the
    // files-upload confirmation and must not run ahead of that write.
    return built.ok ? built.task : null;
  }, [localPdoc, pageUrl]);

  const onDemand = compact && !localTask;
  const activeTask = localTask ?? fetchedTask;

  useEffect(() => {
    clickAbortRef.current?.abort();
    clickAbortRef.current = null;
    setFetchedTask(null);
    setLoadError(null);
    setStatus('idle');
    setSendError(null);

    if (localTask || onDemand) {
      return () => {
        clickAbortRef.current?.abort();
        clickAbortRef.current = null;
      };
    }

    const controller = new AbortController();
    void loadCompanionTaskForHref(href, pageUrl, controller.signal)
      .then((loaded) => {
        if (!controller.signal.aborted) setFetchedTask(loaded);
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(cause instanceof Error && cause.message ? cause.message : '题目加载失败');
      });

    return () => {
      controller.abort();
      clickAbortRef.current?.abort();
      clickAbortRef.current = null;
    };
  }, [href, localTask, onDemand, pageUrl]);

  const handleClick = useCallback(() => {
    if (status === 'sending') return;
    clickAbortRef.current?.abort();
    const controller = new AbortController();
    clickAbortRef.current = controller;
    setStatus('sending');
    setSendError(null);
    setLoadError(null);

    void (async () => {
      try {
        const resolvedTask = activeTask ?? (await loadCompanionTaskForHref(href, pageUrl, controller.signal));
        if (controller.signal.aborted) return;
        await sendCompanionTask(resolvedTask);
        if (controller.signal.aborted) return;
        setStatus('sent');
      } catch (cause: unknown) {
        if (controller.signal.aborted) return;
        setStatus('failed');
        setSendError(cause instanceof Error && cause.message ? cause.message : '发送失败');
      }
    })();
  }, [activeTask, href, pageUrl, status]);

  return (
    <div className="flex flex-col items-stretch gap-1 sm:items-end">
      {!onDemand && activeTask ? (
        <HydroCompanionMarkup
          name={activeTask.name}
          timeLimitMs={activeTask.timeLimit}
          memoryLimitMb={activeTask.memoryLimit}
          tests={activeTask.tests}
        />
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={status === 'sending' || (!onDemand && !activeTask)}
        onClick={handleClick}
      >
        <Download className="size-3.5" />
        {status === 'sending' ? '正在发送…' : status === 'sent' ? '已发送到 CPH' : status === 'failed' ? '发送失败' : '发送到 CPH'}
      </Button>
      {compact && status !== 'failed' && !loadError ? null : (
        <p className="max-w-72 text-2xs text-fg-subtle sm:text-right">
          {status === 'failed'
            ? sendError || '本机没有收到题目。请先打开 VS Code 里的 CPH。'
            : loadError || 'Competitive Companion 请右键绿色加号，选择 Parse with → Hydro。也可点按钮直接发到本机 CPH。'}
        </p>
      )}
    </div>
  );
}

export function CompetitiveCompanionBridge({
  name,
  group,
  url,
  timeLimitMs,
  memoryLimitMb,
  tests,
  canSubmitBack = false,
  submitUrl,
  allowedLangs = [],
  tid,
  practiceContextId,
  recordDetailUrl,
  compact = false,
}: {
  name: string;
  group: string;
  url: string;
  timeLimitMs: number;
  memoryLimitMb: number;
  tests: CompanionTest[];
  canSubmitBack?: boolean;
  submitUrl?: string;
  allowedLangs?: string[];
  tid?: string;
  practiceContextId?: string;
  recordDetailUrl?: (rid: string) => string;
  compact?: boolean;
}) {
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [error, setError] = useState<string | null>(null);
  const task = buildCompanionTask({ name, group, url, timeLimitMs, memoryLimitMb, tests });
  const sendLabel = status === 'sending' ? '正在发送…' : status === 'sent' ? '已发送到 CPH' : status === 'failed' ? '发送失败' : '发送到 CPH';

  return (
    <div className={compact ? 'flex items-center' : 'flex items-center justify-end'}>
      <HydroCompanionMarkup name={task.name} timeLimitMs={task.timeLimit} memoryLimitMb={task.memoryLimit} tests={task.tests} />
      <div className="flex flex-wrap items-center justify-end gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={status === 'sending'}
          title={status === 'failed' ? error || '本机没有收到题目。请先打开 VS Code 里的 CPH。' : undefined}
          onClick={() => {
            setStatus('sending');
            setError(null);
            void sendCompanionTask(task).then(
              () => setStatus('sent'),
              (cause: unknown) => {
                setStatus('failed');
                setError(cause instanceof Error && cause.message ? cause.message : '发送失败');
              },
            );
          }}
        >
          <Download className="size-3.5" />
          {sendLabel}
        </Button>
        {canSubmitBack && submitUrl ? (
          <CompanionSubmitBack
            submitUrl={submitUrl}
            allowedLangs={allowedLangs}
            tid={tid}
            practiceContextId={practiceContextId}
            recordDetailUrl={recordDetailUrl}
          />
        ) : null}
      </div>
    </div>
  );
}

export function ContestCompanionBridge({
  eligibility,
  contestTitle,
  origin,
  problems,
}: {
  eligibility: CompanionContestEligibility;
  contestTitle: string;
  origin: string;
  problems: CompanionContestProblemRef[];
}) {
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [detail, setDetail] = useState<string | null>(null);
  if (!eligibility.allowed) return null;

  return (
    <div className="flex flex-col items-stretch gap-1 sm:items-end">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={status === 'sending'}
        onClick={() => {
          setStatus('sending');
          setDetail(null);
          void importContestCompanionTasks({ eligibility, contestTitle, origin, problems })
            .then(async ({ tasks, skipped }) => {
              await sendCompanionTasks(tasks);
              const skipNote = skipped.length ? `，跳过 ${skipped.length} 道非编程题` : '';
              setDetail(`已导入 ${tasks.length} 题${skipNote}`);
              setStatus('sent');
            })
            .catch((cause: unknown) => {
              setStatus('failed');
              setDetail(cause instanceof Error && cause.message ? cause.message : '整场导入失败');
            });
        }}
      >
        <Download className="size-3.5" />
        {status === 'sending' ? '正在导入…' : status === 'sent' ? '已整场导入' : status === 'failed' ? '导入失败' : '整场导入 CPH'}
      </Button>
      <p className="max-w-72 text-2xs text-fg-subtle sm:text-right">
        {detail || '仅个人 ACM / IOI 赛可以把整场题目一次发到本机 CPH。请先打开 CPH。'}
      </p>
    </div>
  );
}

export function CompanionSubmitBack({
  submitUrl,
  allowedLangs,
  tid,
  practiceContextId,
  recordDetailUrl,
}: {
  submitUrl: string;
  allowedLangs: string[];
  tid?: string;
  practiceContextId?: string;
  recordDetailUrl?: (rid: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState<string>('');
  const [code, setCode] = useState('');
  const [lang, setLang] = useState(allowedLangs.find((item) => item && item !== '_') || 'cc.cc17');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const restrictedLangs = allowedLangs.filter((item) => item && item !== '_');
  const langOptions = restrictedLangs.length ? resolveLangs(restrictedLangs) : COMMON_LANG_OPTIONS;

  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Upload className="size-3.5" />
        回传提交
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>从 CPH 回传提交</DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-5">
            <p className="text-sm text-fg-muted">
              CPH 自带的 Submit 只支持 Codeforces / CSES，不会把代码交到本站。请选择本题在 CPH
              里打开的源码文件，本站会用当前登录会话提交到原来的评测入口。
            </p>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">源码文件</span>
              <input
                type="file"
                className="block w-full text-xs file:mr-2 file:rounded-md file:border file:border-line file:bg-bg file:px-2 file:py-1"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  setError(null);
                  setCode('');
                  setFileName('');
                  if (!file) return;
                  void readCompanionSourceFile(file).then(
                    (text) => {
                      setCode(text);
                      setFileName(file.name);
                      const mapped = mapCompanionLanguage({ filename: file.name, allowedLangs });
                      if ('lang' in mapped) setLang(mapped.lang);
                      else setError(mapped.reason);
                    },
                    (cause: unknown) => {
                      setError(cause instanceof Error && cause.message ? cause.message : '读取源码失败');
                    },
                  );
                }}
              />
              {fileName ? <span className="text-xs text-fg-subtle">{fileName}</span> : null}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">语言</span>
              <SimpleSelect
                value={lang}
                onValueChange={setLang}
                options={langOptions.length ? langOptions : [{ value: lang, label: lang || '请选择语言' }]}
                placeholder="选择语言"
              />
            </label>
            {error ? <p className="text-sm text-danger-fg">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setOpen(false)} disabled={busy}>
                取消
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setError(null);
                  void submitCompanionSolution({
                    submitUrl,
                    lang,
                    code,
                    origin: window.location.origin,
                    tid,
                    practiceContextId,
                  }).then(
                    (result) => {
                      window.location.href = result.rid && recordDetailUrl ? recordDetailUrl(result.rid) : result.url;
                    },
                    (cause: unknown) => {
                      setBusy(false);
                      setError(cause instanceof Error && cause.message ? cause.message : '回传提交失败');
                    },
                  );
                }}
              >
                {busy ? '正在提交…' : '提交到本站'}
              </Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
