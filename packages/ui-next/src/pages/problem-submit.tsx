import { parseSetConfig } from '@hydrooj/common';
/**
 * Independent submit page rendered at /p/:pid/submit.
 *
 * Two-pane layout: left = problem statement + samples (read-only,
 * collapsed when narrow). Right = KryptonIDE in `simple` mode with the
 * submit button + language picker we render ourselves.
 *
 * Replaces the old "提交" tab inside the detail page (Q5) — the user can
 * still bounce to /:pid for the full info bar, but the actual code
 * editor lives here with full-height real estate.
 */
import type { ClientStructuredCodeSegment } from '@hydrooj/common';
import { Play, Send } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KryptonIDE, PretestResultInline } from '@/components/krypton-ide';
import { StructuredRegionInputs } from '@/components/structured-region-inputs';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { FormField, FormRow } from '@/components/ui/form';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { useBootstrap } from '@/lib/bootstrap';
import { replaceRouteTokens } from '@/lib/format';
import { practiceDraftIdentity, practiceProblemEntryUrl, readPracticeEnforcement, readPracticeIntegrityPageContext } from '@/lib/practice-integrity';
import { normalizePretestInput, parseRecordResponse, preferredPretestResultTab, type PretestResult, type PretestResultTab } from '@/lib/pretest-results';
import { createEmptyStructuredRegionDraft, parseStructuredRegionDraft } from '@/lib/structured-region-draft';

interface StructuredSubmitConfig {
  type?: string;
  mode?: string;
  time?: string | number;
  memory?: string | number;
  template?: {
    surface?: ClientStructuredCodeSegment[];
    lang?: string;
  };
}

interface SubmitProblemDocument {
  pid?: string | number;
  docId?: string | number;
  title?: string;
  problemKind?: string;
  structureRevision?: number;
  config?: StructuredSubmitConfig;
}

interface SubmitContestDocument {
  setConfig?: unknown;
  docId?: string | number;
  pids?: unknown[];
  rule?: string;
  title?: string;
}

interface SubmitPageData {
  pdoc?: SubmitProblemDocument;
  tdoc?: SubmitContestDocument | null;
  langRange?: Record<string, string>;
  practiceIntegrity?: unknown;
  practiceEnforcement?: unknown;
  virtualContestActive?: boolean;
  examMode?: {
    enabled?: boolean;
    urls?: { overview?: string; problem?: string; record?: string };
  };
}

export function ProblemSubmitPage() {
  const bs = useBootstrap();
  const data = bs.page.data as SubmitPageData;
  const pdoc = data.pdoc || {};
  const tdoc = data.tdoc || null;
  const langRange: Record<string, string> = data.langRange || {};
  const config = pdoc.config || {};
  const pid = pdoc.pid || pdoc.docId || '';
  const baseTitle = pdoc.title || String(pid);
  const canonicalProblemUrl = replaceRouteTokens(bs.urls.problemDetail, { PID: String(pdoc.docId || pid) });
  const examProblemUrl = data.examMode?.enabled && data.examMode.urls?.problem
    ? replaceRouteTokens(data.examMode.urls.problem, { PID: String(pdoc.docId || pid) })
    : '';
  const problemUrl = canonicalProblemUrl;
  const tid = tdoc?.docId ? String(tdoc.docId) : null;
  const virtualContestActive = data.virtualContestActive === true;
  const contestQS = tid ? (virtualContestActive ? `?tid=${tid}&virtual=1` : `?tid=${tid}`) : '';
  const practiceIntegrity = readPracticeIntegrityPageContext(data.practiceIntegrity);
  const submitUrl = practiceIntegrity
    ? practiceProblemEntryUrl(`${problemUrl}/submit`, practiceIntegrity.entry, practiceIntegrity.mode === 'preview')
    : `${problemUrl}/submit${contestQS}`;
  const practiceControlled = practiceIntegrity?.controlled === true;
  const practicePolicy = practiceControlled ? practiceIntegrity.policy! : null;
  const practiceEnforcement = readPracticeEnforcement(data.practiceEnforcement);
  const setExperience = data.tdoc?.setConfig === undefined ? undefined : parseSetConfig(data.tdoc.setConfig).settings.experience;
  const blockExternalCode = practicePolicy?.prohibitExternalCodeInjection === true || practiceEnforcement.prohibitExternalCodeInjection || setExperience?.prohibitCodePaste === true;
  const practiceContextId = practiceControlled ? practiceIntegrity.contextId : undefined;
  const practiceDraftScope = practiceIntegrity ? practiceDraftIdentity(practiceIntegrity) : null;
  const problemDetailUrl = practiceIntegrity
    ? practiceProblemEntryUrl(problemUrl, practiceIntegrity.entry, practiceIntegrity.mode === 'preview')
    : examProblemUrl || `${problemUrl}${contestQS}`;
  const examOverviewUrl = data.examMode?.enabled ? data.examMode.urls?.overview || '' : '';
  const examRecordTemplate = data.examMode?.enabled ? data.examMode.urls?.record || '' : '';
  const submitFromExamShell = Boolean(examProblemUrl);
  const isStructuredAnswer =
    ['program_fill', 'function'].includes(String(config.type)) && ['program_fill', 'function'].includes(String(pdoc.problemKind));
  const textProgramFill = config.type === 'program_fill' && config.mode === 'text';
  const compiledStructuredAnswer = isStructuredAnswer && !textProgramFill;
  const surface: ClientStructuredCodeSegment[] = Array.isArray(config.template?.surface) ? config.template.surface : [];
  const regions = useMemo(() => surface.filter((segment) => segment.type === 'region'), [surface]);
  const regionIds = useMemo(() => regions.map((region) => region.id), [regions]);
  const singleLineRegion = pdoc.problemKind === 'program_fill';

  // Alphabetic letter when entering via contest
  const contestPids: unknown[] = Array.isArray(tdoc?.pids) ? tdoc.pids : [];
  const contestIdx = tdoc ? contestPids.findIndex((x) => String(x) === String(pdoc.docId)) : -1;
  const contestLetter = contestIdx >= 0 ? String.fromCharCode(65 + contestIdx) : null;
  const title = contestLetter ? `${contestLetter}. ${baseTitle}` : baseTitle;

  // Code state — KryptonIDE in simple mode is controlled via value/onValueChange.
  const structureKey = isStructuredAnswer ? `:${Number(pdoc.structureRevision) || 0}` : '';
  const baseCacheKey = `krypton:submit:${bs.user?.id || 0}/${bs.domain?.id || 'default'}/${pid}${tid ? `:${tid}` : ''}${structureKey}`;
  const langKey = `krypton:submit-lang:${pid}${tid ? `:${tid}` : ''}${practiceDraftScope ? `:practice:${practiceDraftScope}` : ''}`;
  const availableLangs = useMemo(() => Object.keys(langRange), [langRange]);
  const [lang, setLang] = useState<string>(() => {
    if (isStructuredAnswer) return textProgramFill ? '_' : config.template?.lang || availableLangs[0] || '';
    try {
      const saved = localStorage.getItem(langKey);
      if (saved && (availableLangs.length === 0 || availableLangs.includes(saved))) return saved;
    } catch {
      /* */
    }
    return availableLangs[0] || 'cc.cc17';
  });
  const cacheKey = practiceDraftScope ? `${baseCacheKey}:practice:${practiceDraftScope}:lang:${encodeURIComponent(lang)}` : baseCacheKey;
  const [code, setCode] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(cacheKey);
      if (saved !== null) {
        if (!isStructuredAnswer) return saved;
        const restored = parseStructuredRegionDraft(saved, regionIds, singleLineRegion);
        if (restored) return JSON.stringify(restored);
      }
    } catch {
      /* */
    }
    return isStructuredAnswer ? JSON.stringify(createEmptyStructuredRegionDraft(regionIds)) : '';
  });
  const previousCacheKey = useRef(cacheKey);
  const regionValues = useMemo(() => {
    if (!isStructuredAnswer) return {};
    return parseStructuredRegionDraft(code, regionIds, singleLineRegion) || createEmptyStructuredRegionDraft(regionIds);
  }, [code, isStructuredAnswer, regionIds, singleLineRegion]);
  const updateRegion = (id: string, value: string) => {
    if (!regionIds.includes(id)) throw new Error(`structured region ${id} is not part of the current problem`);
    setCode(JSON.stringify(Object.fromEntries(regionIds.map((currentId) => [currentId, currentId === id ? value : regionValues[currentId] || '']))));
  };

  // Persist code (debounced) + lang (immediate)
  const cacheTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const skipPersistForKey = useRef<string | null>(null);
  const latestDraft = useRef({ key: cacheKey, value: code });
  latestDraft.current = { key: cacheKey, value: code };
  useEffect(() => {
    if (previousCacheKey.current === cacheKey) return;
    const oldCacheKey = previousCacheKey.current;
    previousCacheKey.current = cacheKey;
    skipPersistForKey.current = cacheKey;
    try {
      localStorage.setItem(oldCacheKey, code);
      const saved = localStorage.getItem(cacheKey);
      if (saved === null) {
        setCode(isStructuredAnswer ? JSON.stringify(createEmptyStructuredRegionDraft(regionIds)) : '');
      } else if (!isStructuredAnswer) {
        setCode(saved);
      } else {
        const restored = parseStructuredRegionDraft(saved, regionIds, singleLineRegion);
        setCode(JSON.stringify(restored || createEmptyStructuredRegionDraft(regionIds)));
      }
    } catch {
      setCode(isStructuredAnswer ? JSON.stringify(createEmptyStructuredRegionDraft(regionIds)) : '');
    }
  }, [cacheKey, code, isStructuredAnswer, regionIds, singleLineRegion]);
  useEffect(() => {
    clearTimeout(cacheTimer.current);
    if (skipPersistForKey.current === cacheKey) {
      skipPersistForKey.current = null;
      return;
    }
    const save = () => {
      try {
        localStorage.setItem(cacheKey, code);
      } catch {
        /* */
      }
    };
    if (practiceControlled) save();
    else cacheTimer.current = setTimeout(save, 400);
    return () => clearTimeout(cacheTimer.current);
  }, [code, cacheKey, practiceControlled]);
  useEffect(() => {
    const flushDraft = () => {
      clearTimeout(cacheTimer.current);
      try {
        localStorage.setItem(latestDraft.current.key, latestDraft.current.value);
      } catch {
        /* */
      }
    };
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(langKey, lang);
    } catch {
      /* */
    }
  }, [lang, langKey]);

  const [submitting, setSubmitting] = useState(false);
  const [showSubmitLoading, setShowSubmitLoading] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [selfTestInput, setSelfTestInput] = useState('');
  const [selfTestExpected, setSelfTestExpected] = useState('');
  const [selfTestRunning, setSelfTestRunning] = useState(false);
  const [showSelfTestLoading, setShowSelfTestLoading] = useState(false);
  const [selfTestError, setSelfTestError] = useState('');
  const [selfTestResult, setSelfTestResult] = useState<PretestResult | null>(null);
  const [selfTestResultTab, setSelfTestResultTab] = useState<PretestResultTab>('output');
  const selfTestAbort = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      selfTestAbort.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (!submitting) {
      setShowSubmitLoading(false);
      return undefined;
    }
    const timer = setTimeout(() => setShowSubmitLoading(true), 300);
    return () => clearTimeout(timer);
  }, [submitting]);
  useEffect(() => {
    if (!selfTestRunning) {
      setShowSelfTestLoading(false);
      return undefined;
    }
    const timer = setTimeout(() => setShowSelfTestLoading(true), 300);
    return () => clearTimeout(timer);
  }, [selfTestRunning]);

  const handleSelfTest = useCallback(async () => {
    if (!compiledStructuredAnswer || selfTestRunning) return;
    selfTestAbort.current?.abort();
    const abort = new AbortController();
    selfTestAbort.current = abort;
    setSelfTestRunning(true);
    setSelfTestError('');
    setSelfTestResult(null);
    try {
      const response = await fetchHydroResponse(submitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          lang,
          code,
          pretest: true,
          input: [normalizePretestInput(selfTestInput)],
          ...(practiceContextId ? { practiceContextId } : {}),
        }),
        credentials: 'same-origin',
        signal: abort.signal,
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '自测提交失败'));
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('自测提交响应不是有效对象');
      const ridValue = (payload as { rid?: unknown }).rid;
      if (typeof ridValue !== 'string' || !ridValue.trim()) throw new Error('自测提交响应缺少记录编号');
      const recordUrl = `${replaceRouteTokens(bs.urls.recordDetail, { RID: ridValue.trim() })}${contestQS}`;

      for (let attempt = 0; attempt < 60; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (abort.signal.aborted) return;
        const recordResponse = await fetchHydroResponse(recordUrl, {
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
          signal: abort.signal,
        });
        if (!recordResponse.ok) throw new Error(await readHydroResponseError(recordResponse, '自测记录加载失败'));
        const result = parseRecordResponse(await recordResponse.json());
        setSelfTestResult(result);
        if (result.status > 0 && result.status < 20) {
          setSelfTestResultTab(preferredPretestResultTab(result));
          return;
        }
      }
      throw new Error('自测等待超时，请稍后重试');
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === 'AbortError') return;
      const message = (error as { message?: unknown } | null)?.message;
      const detail = typeof message === 'string' && message ? message : '自测失败';
      setSelfTestError(detail);
      console.error('Structured problem self-test failed', { pid, tid, error });
    } finally {
      if (selfTestAbort.current === abort) {
        selfTestAbort.current = null;
        setSelfTestRunning(false);
      }
    }
  }, [bs.urls.recordDetail, code, compiledStructuredAnswer, contestQS, lang, pid, practiceContextId, selfTestInput, selfTestRunning, submitUrl, tid]);

  const handleSubmit = useCallback(async () => {
    if (submitting) return;
    if (!code.trim()) {
      setSubmitError('作答内容不能为空');
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const form = new FormData();
      form.append('lang', lang);
      form.append('code', code);
      if (tid) form.append('tid', tid);
      if (practiceContextId) form.append('practiceContextId', practiceContextId);
      if (submitFromExamShell) form.append('examShell', '1');
      const res = await fetchHydroResponse(submitUrl, {
        method: 'POST',
        body: form,
        headers: { Accept: 'application/json' },
        redirect: 'manual',
      });
      // Hydro responds with a 302 to /record/:rid after submit. Browsers
      // expose the redirect Location on opaque responses, so we fall back
      // to letting the form-style flow take over if needed.
      if (res.status === 200) {
        const json = (await res.json().catch(() => ({}))) as { rid?: unknown; url?: string };
        if (json.rid || json.url) {
          const ridText = typeof json.rid === 'string' || typeof json.rid === 'number' ? String(json.rid) : '';
          const examRecord = examRecordTemplate && ridText ? replaceRouteTokens(examRecordTemplate, { RID: ridText }) : '';
          window.location.href = examRecord || json.url || (ridText ? replaceRouteTokens(bs.urls.recordDetail, { RID: ridText }) : '');
          return;
        }
      }
      // Fallback — let the browser handle the navigation natively.
      const native = document.createElement('form');
      native.method = 'POST';
      native.action = submitUrl;
      const fields: Record<string, string> = { lang, code };
      if (tid) fields.tid = tid;
      if (practiceContextId) fields.practiceContextId = practiceContextId;
      if (submitFromExamShell) fields.examShell = '1';
      for (const [k, v] of Object.entries(fields)) {
        const inp = document.createElement('input');
        inp.type = 'hidden';
        inp.name = k;
        inp.value = v;
        native.appendChild(inp);
      }
      document.body.appendChild(native);
      native.submit();
    } catch (error) {
      const message = (error as { message?: unknown } | null)?.message;
      setSubmitError(typeof message === 'string' && message ? message : '提交失败');
      setSubmitting(false);
    }
  }, [code, lang, tid, practiceContextId, submitUrl, submitting, submitFromExamShell, examRecordTemplate, bs.urls.recordDetail]);

  const breadcrumb = submitFromExamShell
    ? [
        ...(examOverviewUrl ? [{ label: tdoc?.title || '考试', href: examOverviewUrl }] : []),
        { label: title, href: problemDetailUrl },
        { label: '提交代码' },
      ]
    : [
        ...(tdoc && contestLetter
          ? [
              {
                label: tdoc.rule === 'homework' ? '作业' : '比赛',
                href: tdoc.rule === 'homework' ? bs.urls.homework : bs.urls.contests,
              },
              {
                label: tdoc.title || '比赛',
                href: replaceRouteTokens(tdoc.rule === 'homework' ? bs.urls.homeworkDetail : bs.urls.contestDetail, { TID: tid! }),
              },
            ]
          : [{ label: '题库', href: bs.urls.problems }]),
        { label: title, href: problemDetailUrl },
        { label: '提交代码' },
      ];
  // Simple mode reads krypton:ide-lang once and ignores later defaultLang changes.
  // Seed the key before this render's editor mounts, and remount via key={lang}.
  if (!isStructuredAnswer) {
    try {
      if (localStorage.getItem('krypton:ide-lang') !== lang) localStorage.setItem('krypton:ide-lang', lang);
    } catch {
      /* Highlighting falls back to defaultLang only when this key is unreadable. */
    }
  }

  return (
    <Page width="form">
      <PageHeader
        breadcrumb={<Breadcrumb items={breadcrumb} />}
        title={isStructuredAnswer ? '提交作答' : '提交代码'}
        description={<span className="break-words">{title}</span>}
        meta={
          config.time || config.memory ? (
            <>
              {config.time ? (
                <Badge variant="outline" size="sm">
                  {config.time}
                </Badge>
              ) : null}
              {config.memory ? (
                <Badge variant="outline" size="sm">
                  {config.memory}
                </Badge>
              ) : null}
            </>
          ) : undefined
        }
        actions={
          <Button asChild variant="secondary" size="sm">
            <a href={problemDetailUrl}>返回题面</a>
          </Button>
        }
      />

      <Panel
        footer={
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="min-w-0 text-xs text-fg-subtle">
              {submitError ? (
                <span className="text-danger-fg">{submitError}</span>
              ) : (
                <span>
                  <span className="tabular">{code.length}</span> 字符
                </span>
              )}
            </div>
            <Button type="button" onClick={handleSubmit} disabled={submitting} loading={showSubmitLoading} variant="primary" size="lg" className="shrink-0">
              <Send />
              提交
            </Button>
          </div>
        }
      >
        <div className="flex min-w-0 flex-col gap-5">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={isStructuredAnswer ? undefined : 'submit-lang'} className="text-xs text-fg-subtle">
              语言
            </label>
            {isStructuredAnswer ? (
              <Badge variant="outline">{textProgramFill ? '文本比对' : lang}</Badge>
            ) : (
              <SimpleSelect
                id="submit-lang"
                value={lang}
                onValueChange={setLang}
                size="sm"
                className="w-full sm:w-72"
                options={
                  availableLangs.length === 0 ? [{ value: lang, label: lang }] : availableLangs.map((id) => ({ value: id, label: langRange[id] || id }))
                }
              />
            )}
            <span className="ml-auto text-2xs text-fg-subtle">已自动缓存草稿</span>
          </div>

          {isStructuredAnswer ? (
            <div className="min-w-0 border-y border-line py-5">
              <StructuredRegionInputs
                surface={surface}
                values={regionValues}
                onChange={updateRegion}
                lang={config.template?.lang || lang}
                singleLine={singleLineRegion}
                prohibitExternalCodeInjection={blockExternalCode}
              />
            </div>
          ) : (
            <KryptonIDE
              key={lang}
              mode="simple"
              langs={availableLangs}
              defaultLang={lang}
              value={code}
              onValueChange={setCode}
              prohibitExternalCodeInjection={blockExternalCode}
              minHeight={480}
              className="rounded-none border-0 shadow-none"
            />
          )}

          {compiledStructuredAnswer && setExperience?.allowSelfTest !== false ? (
            <section className="flex flex-col gap-4 border-t border-line pt-4" aria-labelledby="structured-self-test-heading">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 id="structured-self-test-heading" className="text-sm font-semibold text-fg">
                    自定义输入自测
                  </h2>
                  <p className="mt-1 text-xs text-fg-subtle text-pretty">运行当前作答拼接出的完整程序；期望输出可留空，留空时只展示实际输出。</p>
                </div>
                <Button type="button" variant="secondary" disabled={selfTestRunning} loading={showSelfTestLoading} onClick={handleSelfTest}>
                  <Play />
                  运行自测
                </Button>
              </div>
              <FormRow columns={2}>
                <FormField label="标准输入" htmlFor="self-test-input">
                  <Textarea
                    id="self-test-input"
                    value={selfTestInput}
                    onChange={(event) => setSelfTestInput(event.target.value)}
                    className="min-h-32 font-mono"
                    spellCheck={false}
                  />
                </FormField>
                <FormField label="期望输出（可选）" htmlFor="self-test-expected">
                  <Textarea
                    id="self-test-expected"
                    value={selfTestExpected}
                    onChange={(event) => setSelfTestExpected(event.target.value)}
                    className="min-h-32 font-mono"
                    spellCheck={false}
                  />
                </FormField>
              </FormRow>
              {selfTestError ? <Alert tone="danger">{selfTestError}</Alert> : null}
              {selfTestResult ? (
                <div className="min-h-56 overflow-hidden rounded-md border border-line" aria-live="polite">
                  <PretestResultInline
                    result={selfTestResult}
                    expectedOutput={selfTestExpected}
                    activeResultTab={selfTestResultTab}
                    onResultTabChange={setSelfTestResultTab}
                  />
                </div>
              ) : null}
            </section>
          ) : textProgramFill ? (
            <Alert tone="neutral">文本比对模式不执行程序，请填写后直接提交。</Alert>
          ) : null}
        </div>
      </Panel>
    </Page>
  );
}
