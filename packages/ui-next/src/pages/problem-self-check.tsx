/**
 * Problem reference solution & author self-check page (`/p/:pid/self-check`).
 */

import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Code2,
  ExternalLink,
  FileCode2,
  FlaskConical,
  FolderInput,
  Loader2,
  Play,
  RefreshCw,
  Save,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ProblemEditorWorkspace } from '@/components/problem-editor-workspace';
import {
  ProblemSelfCheckBadge,
  ProblemSelfCheckStaleAlert,
  samplesStateLabel,
  testdataStateLabel,
} from '@/components/problem-self-check-badge';
import { Alert } from '@/components/ui/alert';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { Verdict } from '@/components/ui/verdict';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { formatDateTime, replaceRouteTokens } from '@/lib/format';
import {
  SELF_CHECK_POLL_INTERVAL_MS,
  fetchSelfCheckStatus,
  isAbortError,
  isSelfCheckRunning,
  loadReferenceSolutionFromTestdata,
  parseSelfCheckPageData,
  runSelfCheck,
  saveReferenceSolution,
  type ProblemSelfCheckDetailView,
  type ProblemSelfCheckReferenceSolution,
  type ProblemSelfCheckSampleItem,
  type ProblemSelfCheckSummaryView,
  type SelfCheckCheckerMode,
  type SelfCheckSamplesState,
  type SelfCheckScope,
  type SelfCheckTestdataState,
} from '@/lib/problem-self-check';
import type { SampleCase } from '@/lib/samples';

function formatMemoryKb(kb: number | undefined): string {
  if (kb == null || !Number.isFinite(kb)) return '-';
  if (kb >= 1024) return `${(kb / 1024).toFixed(1)} MB`;
  return `${Math.round(kb)} KB`;
}

function formatTimeMs(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '-';
  return `${Math.round(ms)} ms`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function formatLineRange(startLine: number, endLine: number): string {
  const first = startLine + 1;
  if (endLine <= first) return `第 ${Math.max(1, first)} 行`;
  return `第 ${first}–${endLine} 行`;
}

function checkerModeLabel(mode: SelfCheckCheckerMode, checkerType: string): string {
  if (mode === 'strict') return '严格比对';
  if (mode === 'custom') return checkerType ? `自定义判题器 (${checkerType})` : '自定义判题器';
  return '默认比对';
}

function testdataStateTone(state: SelfCheckTestdataState): BadgeTone {
  switch (state) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'danger';
    case 'running':
      return 'info';
    case 'missing':
      return 'warning';
    default:
      return 'neutral';
  }
}

function samplesStateTone(state: SelfCheckSamplesState): BadgeTone {
  switch (state) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'danger';
    case 'running':
      return 'info';
    case 'manual_review':
      return 'warning';
    default:
      return 'neutral';
  }
}

function SampleItemVerdictBadge({ item }: { item: ProblemSelfCheckSampleItem }) {
  if (item.manualReview) {
    return (
      <Badge tone="warning" size="sm">
        <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
        请人工核对
      </Badge>
    );
  }
  if (item.passed === true) {
    return (
      <Badge tone="success" size="sm">
        <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />
        通过
      </Badge>
    );
  }
  if (item.passed === false) {
    return (
      <Badge tone="danger" size="sm">
        <XCircle className="size-3 shrink-0" aria-hidden="true" />
        未通过
      </Badge>
    );
  }
  return (
    <Badge tone="neutral" size="sm">
      未运行
    </Badge>
  );
}

export function ProblemSelfCheckPage() {
  const bs = useBootstrap();
  const initial = useMemo(() => parseSelfCheckPageData(bs.page.data), [bs.page.data]);
  const { pdoc, capabilities, selfCheck } = initial;

  const pid = String(pdoc.pid || pdoc.docId || '');
  const problemUrl = replaceRouteTokens(bs.urls.problemDetail, { PID: pid });
  const selfCheckUrl = `${problemUrl}/self-check`;

  const managedDraft = pdoc.authoringMode === 'managed' && pdoc.managedAuthoring?.metadataStatus === 'draft';
  const displayTitle = (managedDraft && pdoc.managedAuthoring?.workingTitle) || pdoc.title || pid;

  const defaultLang = selfCheck.referenceSolution?.lang || selfCheck.langOptions[0]?.id || '';

  const [referenceSolution, setReferenceSolution] = useState<ProblemSelfCheckReferenceSolution | null>(selfCheck.referenceSolution);
  const [lang, setLang] = useState<string>(defaultLang);
  const [code, setCode] = useState<string>(selfCheck.referenceSolution?.code ?? '');
  const [selectedTestdataFile, setSelectedTestdataFile] = useState<string>(selfCheck.testdataCodeFiles[0]?.name ?? '');

  const [summary, setSummary] = useState<ProblemSelfCheckSummaryView>(selfCheck.summary);
  const [detail, setDetail] = useState<ProblemSelfCheckDetailView>(selfCheck.detail);
  const [hasTestdata, setHasTestdata] = useState<boolean>(selfCheck.hasTestdata);
  const [testdataCount, setTestdataCount] = useState<number>(selfCheck.testdataCount);
  const [currentSamples, setCurrentSamples] = useState<SampleCase[]>(selfCheck.currentSamples);
  const [checkerMode, setCheckerMode] = useState<SelfCheckCheckerMode>(selfCheck.checkerMode);
  const [checkerType, setCheckerType] = useState<string>(selfCheck.checkerType);

  const [saving, setSaving] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [runningScope, setRunningScope] = useState<SelfCheckScope | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const previousUrlRef = useRef(selfCheckUrl);
  useEffect(() => {
    if (previousUrlRef.current === selfCheckUrl) return;
    previousUrlRef.current = selfCheckUrl;
    setReferenceSolution(selfCheck.referenceSolution);
    setLang(selfCheck.referenceSolution?.lang || selfCheck.langOptions[0]?.id || '');
    setCode(selfCheck.referenceSolution?.code ?? '');
    setSelectedTestdataFile(selfCheck.testdataCodeFiles[0]?.name ?? '');
    setSummary(selfCheck.summary);
    setDetail(selfCheck.detail);
    setHasTestdata(selfCheck.hasTestdata);
    setTestdataCount(selfCheck.testdataCount);
    setCurrentSamples(selfCheck.currentSamples);
    setCheckerMode(selfCheck.checkerMode);
    setCheckerType(selfCheck.checkerType);
    setError(null);
    setNotice(null);
  }, [selfCheck, selfCheckUrl]);

  const running = isSelfCheckRunning(summary);
  const busy = saving || loadingFile || runningScope !== null;

  const langSelectOptions = useMemo(() => {
    const items = selfCheck.langOptions.map((option) => ({ value: option.id, label: option.display }));
    if (lang && !items.some((item) => item.value === lang)) {
      items.unshift({ value: lang, label: lang });
    }
    return items.length > 0 ? items : [{ value: '', label: '暂无可用语言' }];
  }, [lang, selfCheck.langOptions]);

  const testdataFileOptions = useMemo(
    () =>
      selfCheck.testdataCodeFiles.map((file) => ({
        value: file.name,
        label: file.name,
        hint: formatBytes(file.size),
      })),
    [selfCheck.testdataCodeFiles],
  );

  const hasUnsavedReferenceChanges =
    selfCheck.solutionSource === 'reference_solution' &&
    capabilities.canEditReferenceSolution &&
    (code !== (referenceSolution?.code ?? '') || (code.trim().length > 0 && lang !== (referenceSolution?.lang ?? '')));

  // Poll `/p/:pid/self-check/status` every 1500ms while summary.status === 'running',
  // aborting in-flight requests and clearing timers on unmount or problem switch.
  useEffect(() => {
    if (!selfCheck.supported || !running) return;
    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let activeController: AbortController | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(() => {
        void pollOnce();
      }, SELF_CHECK_POLL_INTERVAL_MS);
    };

    const pollOnce = async () => {
      if (cancelled) return;
      activeController = new AbortController();
      try {
        const next = await fetchSelfCheckStatus(selfCheckUrl, activeController.signal);
        if (cancelled) return;
        setSummary(next.summary);
        setDetail(next.detail);
        setHasTestdata(next.hasTestdata);
        setTestdataCount(next.testdataCount);
        setCurrentSamples(next.currentSamples);
        setCheckerMode(next.checkerMode);
        setCheckerType(next.checkerType);
        if (isSelfCheckRunning(next.summary)) {
          scheduleNext();
        }
      } catch (caught) {
        if (cancelled || isAbortError(caught)) return;
        setError(caught instanceof Error ? caught.message : '自测记录加载失败');
      }
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timerId !== undefined) clearTimeout(timerId);
      activeController?.abort();
    };
  }, [running, selfCheck.supported, selfCheckUrl]);

  const handleManualRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      const next = await fetchSelfCheckStatus(selfCheckUrl);
      setSummary(next.summary);
      setDetail(next.detail);
      setHasTestdata(next.hasTestdata);
      setTestdataCount(next.testdataCount);
      setCurrentSamples(next.currentSamples);
      setCheckerMode(next.checkerMode);
      setCheckerType(next.checkerType);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '自测记录加载失败');
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, selfCheckUrl]);

  const handleSaveReferenceSolution = useCallback(
    async (nextCode: string, clearMode = false) => {
      if (!capabilities.canEditReferenceSolution || busy) return;
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const result = await saveReferenceSolution(selfCheckUrl, { lang, code: nextCode });
        setReferenceSolution(result.referenceSolution);
        if (result.referenceSolution) {
          setLang(result.referenceSolution.lang);
          setCode(result.referenceSolution.code);
        } else {
          setCode('');
        }
        if (result.summary) setSummary(result.summary);
        if (result.detail) setDetail(result.detail);
        setNotice(clearMode ? '已清空标准程序。' : '标准程序已保存。');
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '保存失败');
      } finally {
        setSaving(false);
      }
    },
    [busy, capabilities.canEditReferenceSolution, lang, selfCheckUrl],
  );

  const handleClearReferenceSolution = useCallback(() => {
    if (!capabilities.canEditReferenceSolution || busy) return;
    if (referenceSolution === null) {
      setCode('');
      setNotice(null);
      setError(null);
      return;
    }
    void handleSaveReferenceSolution('', true);
  }, [busy, capabilities.canEditReferenceSolution, handleSaveReferenceSolution, referenceSolution]);

  const handleLoadFromTestdata = useCallback(async () => {
    if (!capabilities.canEditReferenceSolution || !selectedTestdataFile || busy) return;
    setLoadingFile(true);
    setError(null);
    setNotice(null);
    try {
      const loaded = await loadReferenceSolutionFromTestdata(selfCheckUrl, selectedTestdataFile);
      setCode(loaded.code);
      if (loaded.suggestedLang) {
        if (
          selfCheck.langOptions.length === 0 ||
          selfCheck.langOptions.some((option) => option.id === loaded.suggestedLang)
        ) {
          setLang(loaded.suggestedLang);
        }
      }
      setNotice(`已从测试数据文件「${loaded.filename}」载入代码，点击「保存标程」或「运行全部自检」后生效。`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '测试数据文件加载失败');
    } finally {
      setLoadingFile(false);
    }
  }, [busy, capabilities.canEditReferenceSolution, selectedTestdataFile, selfCheck.langOptions, selfCheckUrl]);

  const handleRunSelfCheck = useCallback(
    async (scope: SelfCheckScope) => {
      if (!capabilities.canRunSelfCheck || busy || running) return;
      setRunningScope(scope);
      setError(null);
      setNotice(null);
      try {
        const shouldSendCode =
          selfCheck.solutionSource === 'reference_solution' && capabilities.canEditReferenceSolution;
        const result = await runSelfCheck(selfCheckUrl, {
          scope,
          ...(shouldSendCode ? { lang, code } : {}),
        });
        setSummary(result.summary);
        setDetail(result.detail);
        if (result.referenceSolution !== undefined) {
          setReferenceSolution(result.referenceSolution);
        } else if (shouldSendCode && code.trim().length > 0) {
          setReferenceSolution((prev) => ({ ...(prev ?? {}), lang, code }));
        }
        if (result.hasTestdata !== undefined) setHasTestdata(result.hasTestdata);
        if (result.testdataCount !== undefined) setTestdataCount(result.testdataCount);
        if (result.currentSamples !== undefined) setCurrentSamples(result.currentSamples);
        if (result.checkerMode !== undefined) setCheckerMode(result.checkerMode);
        if (result.checkerType !== undefined) setCheckerType(result.checkerType);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '自测提交失败');
      } finally {
        setRunningScope(null);
      }
    },
    [busy, capabilities.canEditReferenceSolution, capabilities.canRunSelfCheck, code, lang, running, selfCheck.solutionSource, selfCheckUrl],
  );

  const sampleItems = useMemo<ProblemSelfCheckSampleItem[]>(() => {
    if (detail.samples.items.length > 0) return detail.samples.items;
    return currentSamples.map((sample) => ({
      id: sample.id,
      input: sample.input,
      expectedOutput: sample.output,
    }));
  }, [currentSamples, detail.samples.items]);

  const collaborationEnabled =
    capabilities.canManageCollaborators || capabilities.canManageContributions || capabilities.canPublish;

  const noRunnableTarget = !hasTestdata && currentSamples.length === 0;
  const missingSavedSolutionForReadonlyRun =
    selfCheck.solutionSource === 'reference_solution' &&
    !capabilities.canEditReferenceSolution &&
    !summary.hasReferenceSolution;
  const runAllDisabled = busy || running || noRunnableTarget || missingSavedSolutionForReadonlyRun;
  const runTestdataDisabled = busy || running || !hasTestdata || missingSavedSolutionForReadonlyRun;
  const runSamplesDisabled = busy || running || currentSamples.length === 0 || missingSavedSolutionForReadonlyRun;

  const showManualReviewNotice =
    detail.samples.state === 'manual_review' || summary.samplesState === 'manual_review' || checkerMode === 'custom';

  return (
    <Page width="wide">
      <PageHeader title={displayTitle} description="维护标准程序并一键校验测试数据与题面样例；自检状态仅作质量参考，不阻断发布或审核。" />
      <ProblemEditorWorkspace
        page="self-check"
        problemUrl={problemUrl}
        title={displayTitle}
        pid={pid}
        editEnabled={capabilities.canEditContent || capabilities.canEditTags || capabilities.canEditMetadataTags || capabilities.canEditDraftMetadata}
        dataEnabled={capabilities.canEditData || capabilities.canViewData}
        configEnabled={(capabilities.canEditData || capabilities.canViewData) && selfCheck.problemKind === 'programming' && selfCheck.solutionSource !== 'structured_template'}
        dataReadOnly={!capabilities.canEditData && capabilities.canViewData}
        additionalFilesEnabled={capabilities.canEditData || capabilities.canViewData || capabilities.canEditContent}
        selfCheckEnabled={capabilities.canViewSelfCheck}
        selfCheckSummary={selfCheck.supported ? summary : null}
        collaborationEnabled={collaborationEnabled}
        canSubmit={capabilities.canSubmitProblem}
        actions={
          <Button asChild variant="secondary" size="sm">
            <a href={problemUrl}>
              <ArrowLeft />
              查看题目
            </a>
          </Button>
        }
      >
        <div className="space-y-6">
          {!selfCheck.supported ? (
            <Panel
              title={
                <span className="inline-flex items-center gap-1.5">
                  <FlaskConical className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                  标程与自检
                </span>
              }
            >
              <Alert tone="info" title="当前题型不支持标程与自检">
                <p>{selfCheck.unsupportedReason || '当前题型不支持标程维护与一键自检。'}</p>
              </Alert>
            </Panel>
          ) : (
            <>
              {/* Top status summary bar */}
              <Panel
                title={
                  <span className="inline-flex flex-wrap items-center gap-2">
                    <FlaskConical className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                    <span>自检概览</span>
                    <ProblemSelfCheckBadge summary={summary} />
                  </span>
                }
                actions={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={refreshing}
                    onClick={() => void handleManualRefresh()}
                  >
                    <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin motion-reduce:animate-none')} />
                    刷新状态
                  </Button>
                }
              >
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs text-fg-muted">
                  <span>
                    最近自检：
                    <strong className="font-medium text-fg">
                      {summary.lastRunAt ? formatDateTime(summary.lastRunAt, bs.locale) : '尚未运行'}
                    </strong>
                  </span>
                  {summary.lastRunByName || summary.lastRunBy != null ? (
                    <span>
                      执行人：
                      <strong className="font-medium text-fg">
                        {summary.lastRunByName || `UID ${summary.lastRunBy}`}
                      </strong>
                    </span>
                  ) : null}
                  <span>
                    测试数据：
                    <strong className="font-medium text-fg tabular">
                      {hasTestdata ? `${testdataCount} 组` : '未配置'}
                    </strong>
                  </span>
                  <span>
                    题面样例：
                    <strong className="font-medium text-fg tabular">
                      {currentSamples.length > 0 ? `${currentSamples.length} 组` : '未配置'}
                    </strong>
                  </span>
                  <span>
                    样例比对：
                    <Badge variant="outline" size="sm" tone={checkerMode === 'custom' ? 'warning' : 'neutral'} className="ml-1">
                      {checkerModeLabel(checkerMode, checkerType)}
                    </Badge>
                  </span>
                </div>
              </Panel>

              <ProblemSelfCheckStaleAlert summary={summary} />

              {error ? (
                <Alert tone="danger" onDismiss={() => setError(null)}>
                  {error}
                </Alert>
              ) : null}

              {notice ? (
                <Alert tone="success" onDismiss={() => setNotice(null)}>
                  {notice}
                </Alert>
              ) : null}

              {/* Solution source panel */}
              {selfCheck.solutionSource === 'reference_solution' ? (
                <Panel
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <Code2 className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                      <span>标准程序（标程）</span>
                      {!capabilities.canEditReferenceSolution ? (
                        <Badge tone="neutral" variant="outline" size="sm">
                          只读
                        </Badge>
                      ) : null}
                      {hasUnsavedReferenceChanges ? (
                        <Badge tone="warning" size="sm">
                          有未保存修改
                        </Badge>
                      ) : null}
                    </span>
                  }
                  description={
                    referenceSolution?.updatedAt
                      ? `上次更新：${formatDateTime(referenceSolution.updatedAt, bs.locale)}${
                          referenceSolution.updatedByName ? ` · ${referenceSolution.updatedByName}` : ''
                        }`
                      : '仅协作者可见，不向学生端、比赛视图或公开接口下发。'
                  }
                >
                  <div className="space-y-4">
                    <div className="grid gap-4 md:grid-cols-2">
                      <div className="space-y-1.5">
                        <label htmlFor="self-check-lang" className="text-xs font-medium text-fg">
                          评测语言
                        </label>
                        <SimpleSelect
                          id="self-check-lang"
                          ariaLabel="评测语言"
                          value={lang}
                          onValueChange={setLang}
                          disabled={!capabilities.canEditReferenceSolution || busy}
                          options={langSelectOptions}
                          placeholder="选择语言"
                        />
                      </div>

                      {capabilities.canEditReferenceSolution && testdataFileOptions.length > 0 ? (
                        <div className="space-y-1.5">
                          <label htmlFor="self-check-testdata-source" className="text-xs font-medium text-fg">
                            从测试数据文件载入代码
                          </label>
                          <div className="flex min-w-0 items-center gap-2">
                            <div className="min-w-0 flex-1">
                              <SimpleSelect
                                id="self-check-testdata-source"
                                ariaLabel="选择测试数据代码文件"
                                value={selectedTestdataFile}
                                onValueChange={setSelectedTestdataFile}
                                disabled={busy}
                                options={testdataFileOptions}
                                placeholder="选择代码文件"
                              />
                            </div>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={!selectedTestdataFile || busy}
                              onClick={() => void handleLoadFromTestdata()}
                            >
                              {loadingFile ? (
                                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                              ) : (
                                <FolderInput className="size-3.5" />
                              )}
                              {loadingFile ? '载入中…' : '载入代码'}
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="self-check-code" className="text-xs font-medium text-fg">
                        标程代码
                      </label>
                      {!capabilities.canEditReferenceSolution && !referenceSolution ? (
                        <EmptyState
                          compact
                          icon={<FileCode2 />}
                          title="尚未保存标准程序"
                          description="当前角色为只读权限，需由具备测试数据权限的协作者先保存标程。"
                        />
                      ) : (
                        <Textarea
                          id="self-check-code"
                          aria-label="标程代码"
                          value={code}
                          onChange={(event) => setCode(event.target.value)}
                          readOnly={!capabilities.canEditReferenceSolution}
                          disabled={saving || loadingFile}
                          spellCheck={false}
                          rows={16}
                          placeholder="在此输入标准程序代码…"
                          className="min-h-72 font-mono text-xs leading-5"
                        />
                      )}
                    </div>

                    {capabilities.canEditReferenceSolution ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={busy || !lang}
                          onClick={() => void handleSaveReferenceSolution(code, false)}
                        >
                          {saving ? (
                            <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                          ) : (
                            <Save className="size-3.5" />
                          )}
                          {saving ? '保存中…' : '保存标程'}
                        </Button>
                        {code.length > 0 || referenceSolution !== null ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            onClick={handleClearReferenceSolution}
                          >
                            <Trash2 className="size-3.5" />
                            清空
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </Panel>
              ) : (
                <Panel
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <FileCode2 className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                      <span>模板标程切片（只读）</span>
                      {selfCheck.structuredTemplate?.lang ? (
                        <Badge tone="neutral" variant="outline" size="sm">
                          {selfCheck.structuredTemplate.lang}
                        </Badge>
                      ) : null}
                    </span>
                  }
                  description="直接从评测模板源码按作答区提取，避免双份源码漂移；如需修改请在题目编辑页调整。"
                  actions={
                    capabilities.canEditContent || capabilities.canEditData ? (
                      <Button asChild variant="secondary" size="sm">
                        <a href={`${problemUrl}/edit`}>
                          <ExternalLink className="size-3.5" />
                          前往题目编辑修改
                        </a>
                      </Button>
                    ) : null
                  }
                >
                  {selfCheck.structuredTemplate && selfCheck.structuredTemplate.regions.length > 0 ? (
                    <div className="space-y-4">
                      {selfCheck.structuredTemplate.regions.map((region, index) => (
                        <div key={region.id} className="space-y-2 rounded-lg border border-line bg-surface-sunken p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-sm font-medium text-fg">
                              {region.title || `作答区 ${index + 1}`}
                              <span className="ml-2 font-mono text-xs text-fg-subtle">{region.id}</span>
                            </span>
                            <Badge variant="outline" size="sm" tone="neutral">
                              {formatLineRange(region.startLine, region.endLine)}
                            </Badge>
                          </div>
                          {region.prompt || region.description ? (
                            <p className="text-xs text-fg-muted">{region.prompt || region.description}</p>
                          ) : null}
                          <pre className="overflow-x-auto rounded-md border border-line bg-surface p-3 font-mono text-xs leading-5 text-fg">
                            <code>{region.code}</code>
                          </pre>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <EmptyState
                      compact
                      icon={<FileCode2 />}
                      title="暂无可提取的模板作答区"
                      description="请前往题目编辑页完善完整源码与作答区范围。"
                    />
                  )}
                </Panel>
              )}

              {/* One-click run action bar */}
              <Panel
                title="一键自检"
                description={
                  selfCheck.solutionSource === 'reference_solution' && capabilities.canEditReferenceSolution
                    ? '运行自检会自动保存当前编辑框中的标程，并提交至内部评测队列（不计入用户提交统计）。'
                    : '使用当前已保存的标准程序或模板源码提交至内部评测队列（不计入用户提交统计）。'
                }
              >
                {capabilities.canRunSelfCheck ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={runAllDisabled}
                        title={
                          noRunnableTarget
                            ? '请先配置测试数据或题面样例'
                            : missingSavedSolutionForReadonlyRun
                              ? '尚未保存标准程序'
                              : undefined
                        }
                        onClick={() => void handleRunSelfCheck('all')}
                      >
                        {runningScope === 'all' || running ? (
                          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Play className="size-3.5" />
                        )}
                        {runningScope === 'all' ? '提交中…' : running ? '自检运行中…' : '运行全部自检'}
                      </Button>

                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={runTestdataDisabled}
                        title={!hasTestdata ? '未配置测试数据' : undefined}
                        onClick={() => void handleRunSelfCheck('testdata')}
                      >
                        {runningScope === 'testdata' ? (
                          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Play className="size-3.5" />
                        )}
                        仅跑测试点
                      </Button>

                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={runSamplesDisabled}
                        title={currentSamples.length === 0 ? '未配置样例' : undefined}
                        onClick={() => void handleRunSelfCheck('samples')}
                      >
                        {runningScope === 'samples' ? (
                          <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
                        ) : (
                          <Play className="size-3.5" />
                        )}
                        仅跑样例点
                      </Button>
                    </div>

                    {noRunnableTarget ? (
                      <p className="text-xs text-fg-subtle">请先上传测试数据或在题面中配置样例后再运行自检。</p>
                    ) : (
                      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-subtle">
                        {!hasTestdata ? <span>提示：当前未配置测试数据，「仅跑测试点」已禁用。</span> : null}
                        {currentSamples.length === 0 ? <span>提示：当前未配置样例，「仅跑样例点」已禁用。</span> : null}
                        {missingSavedSolutionForReadonlyRun ? <span>提示：尚未保存标准程序，暂时无法运行自检。</span> : null}
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-sm text-fg-muted">当前角色仅可查看自检状态，无权触发自检。</p>
                )}
              </Panel>

              {/* Dual-channel results */}
              <div className="space-y-6">
                {/* Channel 1: Testdata */}
                <Panel
                  flush
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>测试数据自检</span>
                      <Badge tone={testdataStateTone(detail.testdata.state)} size="sm">
                        {testdataStateLabel(detail.testdata.state)}
                      </Badge>
                      {detail.testdata.status !== undefined ? (
                        <Verdict status={detail.testdata.status} score={detail.testdata.score} />
                      ) : null}
                    </span>
                  }
                  description={
                    detail.testdata.totalCount !== undefined && detail.testdata.passedCount !== undefined
                      ? `通过测试点 ${detail.testdata.passedCount} / ${detail.testdata.totalCount}${
                          detail.testdata.score !== undefined ? ` · 得分 ${detail.testdata.score}` : ''
                        }`
                      : hasTestdata
                        ? `当前共配置 ${testdataCount} 组测试点`
                        : '当前题目尚未配置测试数据'
                  }
                >
                  <div className="space-y-4 p-4">
                    {!hasTestdata || detail.testdata.state === 'missing' ? (
                      <Alert
                        tone="warning"
                        title="未配置测试数据"
                        action={
                          capabilities.canEditData ? (
                            <Button asChild variant="secondary" size="sm">
                              <a href={`${problemUrl}/files?section=testdata`}>前往上传测试数据</a>
                            </Button>
                          ) : undefined
                        }
                      >
                        <p>上传测试点文件并配置评测规则后，即可在此验证标程是否通过全部测试点。</p>
                      </Alert>
                    ) : null}

                    {detail.testdata.state === 'running' ? (
                      <div className="flex items-center gap-2 text-sm text-info-fg">
                        <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        <span>正在评测测试数据，页面将自动轮询更新结果…</span>
                      </div>
                    ) : null}

                    {detail.testdata.state === 'skipped' && hasTestdata ? (
                      <p className="text-sm text-fg-muted">尚未运行测试数据自检。</p>
                    ) : null}

                    {detail.testdata.message ? (
                      <Alert tone={detail.testdata.state === 'failed' ? 'danger' : 'info'}>
                        <p className="whitespace-pre-wrap break-words">{detail.testdata.message}</p>
                      </Alert>
                    ) : null}

                    {detail.testdata.compilerTexts && detail.testdata.compilerTexts.length > 0 ? (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-fg">编译信息</p>
                        <pre className="max-h-60 overflow-auto rounded-md border border-line bg-surface-sunken p-3 font-mono text-xs leading-5 text-fg">
                          {detail.testdata.compilerTexts.join('\n')}
                        </pre>
                      </div>
                    ) : null}
                  </div>

                  {detail.testdata.cases && detail.testdata.cases.length > 0 ? (
                    <Table density="compact">
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-24">测试点</TableHead>
                          <TableHead className="w-40">结果</TableHead>
                          <TableHead className="w-20 text-right">得分</TableHead>
                          <TableHead className="w-24 text-right">耗时</TableHead>
                          <TableHead className="w-24 text-right">内存</TableHead>
                          <TableHead>详情</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.testdata.cases.map((item, index) => (
                          <TableRow key={`${item.subtaskId ?? 's'}-${item.id ?? index}`}>
                            <TableCell className="font-mono text-xs tabular">
                              {item.subtaskId != null ? `S${item.subtaskId} · ` : ''}#{item.id ?? index + 1}
                            </TableCell>
                            <TableCell>
                              <Verdict status={item.status} compact />
                            </TableCell>
                            <TableCell className="text-right text-xs tabular">
                              {item.score ?? '-'}
                            </TableCell>
                            <TableCell className="text-right text-xs text-fg-muted tabular">
                              {formatTimeMs(item.timeMs)}
                            </TableCell>
                            <TableCell className="text-right text-xs text-fg-muted tabular">
                              {formatMemoryKb(item.memoryKb)}
                            </TableCell>
                            <TableCell className="max-w-xs truncate font-mono text-xs text-fg-muted" title={item.message}>
                              {item.message || '-'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  ) : null}
                </Panel>

                {/* Channel 2: Samples */}
                <Panel
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>样例点自检</span>
                      <Badge tone={samplesStateTone(detail.samples.state)} size="sm">
                        {samplesStateLabel(detail.samples.state)}
                      </Badge>
                    </span>
                  }
                  description={
                    currentSamples.length > 0
                      ? `从题面解析到 ${currentSamples.length} 组样例 · ${checkerModeLabel(checkerMode, checkerType)}`
                      : '题面中暂未解析到样例输入/输出'
                  }
                >
                  <div className="space-y-4">
                    {showManualReviewNotice ? (
                      <Alert tone="warning" title="自定义判题器 · 请人工核对输出">
                        <p>
                          当前题目配置了自定义判题器（{checkerType || 'custom'}）。自检已验证编译与运行状态，但不会按文本严格比对将样例判为失败，请人工核对下方各组样例的实际输出。
                        </p>
                      </Alert>
                    ) : null}

                    {currentSamples.length === 0 || detail.samples.state === 'no_samples' ? (
                      <Alert tone="neutral" title="未配置样例">
                        <p>题面中未检测到配对的样例输入输出块；补充样例后可在此逐组校验实际输出。</p>
                      </Alert>
                    ) : null}

                    {detail.samples.state === 'running' ? (
                      <div className="flex items-center gap-2 text-sm text-info-fg">
                        <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                        <span>正在运行样例自检，页面将自动轮询更新结果…</span>
                      </div>
                    ) : null}

                    {detail.samples.message ? (
                      <Alert tone={detail.samples.state === 'failed' ? 'danger' : 'info'}>
                        <p className="whitespace-pre-wrap break-words">{detail.samples.message}</p>
                      </Alert>
                    ) : null}

                    {detail.samples.compilerTexts && detail.samples.compilerTexts.length > 0 ? (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-fg">样例编译信息</p>
                        <pre className="max-h-60 overflow-auto rounded-md border border-line bg-surface-sunken p-3 font-mono text-xs leading-5 text-fg">
                          {detail.samples.compilerTexts.join('\n')}
                        </pre>
                      </div>
                    ) : null}

                    {sampleItems.length > 0 ? (
                      <div className="space-y-4">
                        {sampleItems.map((item) => (
                          <div
                            key={item.id}
                            className={cn(
                              'space-y-3 rounded-lg border border-line bg-surface-sunken p-3.5',
                              item.passed === false && !item.manualReview && 'border-danger-line bg-danger-soft/30',
                              item.manualReview && 'border-warning-line bg-warning-soft/30',
                            )}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-medium text-fg">样例 #{item.id}</span>
                                <SampleItemVerdictBadge item={item} />
                                {item.status !== undefined ? <Verdict status={item.status} compact /> : null}
                              </div>
                              <div className="flex items-center gap-3 text-xs text-fg-subtle tabular">
                                <span>耗时：{formatTimeMs(item.timeMs)}</span>
                                <span>内存：{formatMemoryKb(item.memoryKb)}</span>
                              </div>
                            </div>

                            <div className="grid gap-3 lg:grid-cols-3">
                              <div className="min-w-0 space-y-1">
                                <p className="text-xs font-medium text-fg-subtle">输入</p>
                                <pre className="max-h-48 overflow-auto rounded-md border border-line bg-surface p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-fg">
                                  {item.input || '（空）'}
                                </pre>
                              </div>
                              <div className="min-w-0 space-y-1">
                                <p className="text-xs font-medium text-fg-subtle">期望输出</p>
                                <pre className="max-h-48 overflow-auto rounded-md border border-line bg-surface p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-fg">
                                  {item.expectedOutput || '（空）'}
                                </pre>
                              </div>
                              <div className="min-w-0 space-y-1">
                                <p className="text-xs font-medium text-fg-subtle">实际输出</p>
                                <pre
                                  className={cn(
                                    'max-h-48 overflow-auto rounded-md border border-line bg-surface p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-fg',
                                    item.passed === false && !item.manualReview && 'border-danger-line',
                                  )}
                                >
                                  {item.actualOutput !== undefined ? item.actualOutput || '（空输出）' : '（暂无运行结果）'}
                                </pre>
                              </div>
                            </div>

                            {item.stderr ? (
                              <div className="space-y-1">
                                <p className="text-xs font-medium text-danger-fg">标准错误输出</p>
                                <pre className="max-h-36 overflow-auto rounded-md border border-danger-line bg-surface p-2.5 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-danger-fg">
                                  {item.stderr}
                                </pre>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </Panel>
              </div>
            </>
          )}
        </div>
      </ProblemEditorWorkspace>
    </Page>
  );
}
