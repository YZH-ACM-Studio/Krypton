import { ChevronRight, Paperclip, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ClientStructuredCodeSegment, TestCase } from '@hydrooj/common';
import { KryptonIDE } from '@/components/krypton-ide';
import { MarkdownView, type ContentValue } from '@/components/markdown-renderer';
import type { ProgrammingStatementViewData } from '@/components/programming-statement';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/display';
import { Verdict } from '@/components/ui/verdict';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { createRequestId } from '@/lib/request-id';
import { getJson, postJson } from './teach/api';
import { cellClass } from './set-workspace/model';
import { resolvedLimits, WorkspaceProblemLayout, WorkspaceStatement } from './set-workspace/problem-layout';
import { WorkspaceFrame } from './set-workspace/shell';
import { WorkspaceStructuredBench } from './set-workspace/structured-workbench';

interface PracticeStatement {
  pid: number;
  title: string;
  kind: string;
  content: ContentValue;
  programmingStatement?: ProgrammingStatementViewData;
  submission: { url: string; paperKey: string; languages: Record<string, string>; recent: ResultLink | null } | null;
  config: { mode?: string; template?: { lang?: string; surface: ClientStructuredCodeSegment[] }; questions?: { key: string; prompt?: string; choices?: string[] }[] };
  files: { name: string; href: string }[];
}
interface PracticePage {
  title: string;
  problems: { pid: number; title: string; href: string }[];
  home: string;
  overview: string;
  statement: PracticeStatement | null;
}
interface PracticeResult {
  rid: string;
  status: number;
  score: number | null;
  done: boolean;
  cases?: Pick<TestCase, 'id' | 'subtaskId' | 'status' | 'score'>[];
}
type ResultLink = PracticeResult & { url: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isPracticeResult(value: unknown): value is PracticeResult {
  return isRecord(value) && typeof value.rid === 'string' && typeof value.done === 'boolean' && typeof value.status === 'number'
    && (value.score === null || typeof value.score === 'number')
    && (value.cases === undefined || (Array.isArray(value.cases) && value.cases.every((item: unknown) => isRecord(item)
      && (item.id === undefined || typeof item.id === 'number' || typeof item.id === 'string')
      && (item.subtaskId === undefined || typeof item.subtaskId === 'number') && typeof item.status === 'number'
      && (item.score === undefined || typeof item.score === 'number'))));
}

function PracticeEditor({ statement, submission }: { statement: PracticeStatement; submission: NonNullable<PracticeStatement['submission']> }) {
  const { domain, user } = useBootstrap();
  const draftKey = `set-practice:${JSON.stringify([domain.id, user.id, submission.url, submission.paperKey])}`;
  const template = statement.config.template;
  const [regions, setRegions] = useState<Record<string, string>>(() => Object.fromEntries(
    (template?.surface ?? []).flatMap((part) => part.type === 'region'
      ? [[part.id, sessionStorage.getItem(`${draftKey}/${part.id}`) ?? '']] : []),
  ));
  const [result, setResult] = useState<ResultLink | null>(submission.recent);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [pollRetry, setPollRetry] = useState(0);
  const submitting = useRef(false);
  const operation = useRef<{ body: string; id: string } | null>(null);

  useEffect(() => {
    if (!result || result.done) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      try {
        const response = await getJson<{ result: unknown }>(result.url, '读取评测失败');
        if (!isPracticeResult(response.result) || response.result.rid !== result.rid) throw new Error('补题评测回执无效');
        if (active) setResult({ ...response.result, url: result.url });
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause));
      }
    }, 1000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [result, pollRetry]);

  async function submit(lang: string, code: string) {
    if (submitting.current) return;
    submitting.current = true;
    setError('');
    setBusy(true);
    try {
      const body = JSON.stringify([lang, code]);
      if (operation.current?.body !== body) operation.current = { body, id: createRequestId() };
      const response = await postJson(submission.url, {
        code, lang, operationId: operation.current.id, paperKey: submission.paperKey,
      }, '补题提交失败');
      const next = response.result;
      if (!isPracticeResult(next) || !('url' in next) || typeof next.url !== 'string') throw new Error('提交回执缺少记录地址');
      setResult({ ...next, url: next.url });
      operation.current = null;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
      submitting.current = false;
    }
  }

  const score = result?.score != null ? <span className="tabular">补题得分 {result.score}</span> : null;
  const structured = statement.kind === 'function' || statement.kind === 'program_fill';
  if (structured && !template) throw new Error('补题缺少结构化作答区');
  function editRegion(id: string, value: string) {
    setRegions((old) => ({ ...old, [id]: value }));
    try {
      sessionStorage.setItem(`${draftKey}/${id}`, value);
    } catch (cause) {
      setError(`无法在当前标签页保留草稿：${String(cause)}`);
    }
  }
  function submitRegions() {
    if (!template) throw new Error('补题缺少结构化作答区');
    return submit(template.lang ?? '_', JSON.stringify(regions));
  }
  const langs = Object.keys(submission.languages);
  return (
    <section aria-label="补题作答" className="flex h-full min-h-0 min-w-0 flex-col bg-surface">
      {structured && template ? (
        <WorkspaceStructuredBench
          surface={template.surface}
          kind={statement.kind === 'function' ? 'function' : 'program_fill'}
          lang={template.lang ?? '_'}
          values={regions}
          onChange={editRegion}
          primaryAction={<Button type="button" size="sm" variant="primary" loading={busy} disabled={busy} onClick={submitRegions}>
            <Send />提交补题<Kbd>F10</Kbd>
          </Button>}
          onSubmit={submitRegions}
          statusExtra={score}
          result={result ? { status: result.status } : undefined}
          recordsVisible={false}
        />
      ) : langs.length ? (
        <KryptonIDE
          className="h-full min-h-0 flex-1 rounded-none border-x-0 border-t-0"
          minHeight={0}
          langs={langs}
          defaultLang={langs.includes('cc') ? 'cc' : langs[0]}
          canPretest={false}
          cacheKey={draftKey}
          draftStorage={sessionStorage}
          isolateDraftByLanguage
          onSubmit={submit}
          submitLabel="提交补题"
          statusExtra={<span aria-live="polite" className="inline-flex items-center gap-2">{result && <Verdict status={result.status} />}{score}</span>}
        />
      ) : <Alert tone="danger">本题没有可用的提交语言。</Alert>}
      {error && <div className="shrink-0 px-3 py-2"><Alert tone="danger">
        {error} {result && !result.done && <Button type="button" variant="ghost" size="sm" onClick={() => { setError(''); setPollRetry((n) => n + 1); }}>重试读取</Button>}
      </Alert></div>}
      {!!result?.cases?.length && (
        <details className="max-h-40 shrink-0 overflow-auto border-t border-line px-3 py-2 text-xs text-fg-muted">
          <summary className="cursor-pointer font-medium text-fg">评测明细（{result.cases.length}）</summary>
          <ul className="mt-2 divide-y divide-line-subtle">
            {result.cases.map((item, index) => (
              <li key={index} className="flex items-center gap-3 py-1.5">
                <span>{statement.kind === 'program_fill' && statement.config.mode === 'text'
                  ? `第 ${item.subtaskId ?? index + 1} 空`
                  : `测试点 ${item.subtaskId == null ? '' : `${item.subtaskId}.`}${item.id ?? index + 1}`}</span>
                <Verdict status={item.status} />
                {item.score != null && <span className="ml-auto tabular">{item.score} 分</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function ProblemLinks({ problems, current }: { problems: PracticePage['problems']; current?: number }) {
  return (
    <nav aria-label="补题题目" className="min-h-0 overflow-y-auto">
      {problems.map((problem, index) => (
        <a
          key={problem.pid}
          href={problem.href}
          aria-current={problem.pid === current ? 'page' : undefined}
          className={cn('flex min-h-10 items-center gap-2 border-b border-line-subtle px-4 py-2 text-sm hover:bg-surface-hover',
            problem.pid === current && 'bg-brand-soft font-semibold text-brand-fg')}>
          <span className="font-mono text-xs tabular text-fg-muted">{index + 1}</span>
          <span className="min-w-0 flex-1 break-words">{problem.title}</span><ChevronRight aria-hidden className="size-3.5 shrink-0 text-fg-subtle" />
        </a>
      ))}
    </nav>
  );
}

export function SetPracticePage() {
  const bs = useBootstrap();
  const { practice } = bs.page.data as { practice: PracticePage };
  const { problems, statement } = practice;
  const [collapsed, setCollapsed] = useState(false);
  const index = statement ? problems.findIndex((problem) => problem.pid === statement.pid) : -1;
  if (statement && index < 0) throw new Error('补题不属于当前试卷');
  const items = [
    { section: 'overview' as const, label: '概览', icon: 'Gauge', href: practice.overview },
    { section: 'problems' as const, label: '题目列表', icon: 'PenLine', href: practice.home },
  ];
  const column = statement && !collapsed ? (
    <aside aria-label="题目总览" className="flex h-full min-h-0 w-full flex-col border-r border-line bg-surface">
      <h2 className="px-4 py-3 text-xs font-semibold text-fg-muted">题目总览</h2>
      <ProblemLinks problems={problems} current={statement.pid} />
    </aside>
  ) : null;
  return (
    <WorkspaceFrame
      title={practice.title}
      student={{ name: bs.user.name, studentId: null }}
      backHref={practice.overview}
      modeMark={<Badge tone="info" variant="outline" size="sm">自由补题</Badge>}
      actions={<span className="hidden text-xs text-fg-muted sm:inline">不计入正式成绩</span>}
      items={items}
      section="problems"
      column={column}>
      {statement ? <>
        {!collapsed && <nav aria-label="切换补题题目" className="flex shrink-0 gap-2 overflow-x-auto border-b border-line bg-surface px-3 py-2 lg:hidden">
          {problems.map((problem, i) => <a
            key={problem.pid}
            href={problem.href}
            aria-label={problem.title}
            aria-current={problem.pid === statement.pid ? 'page' : undefined}
            className={cn('inline-flex size-8 shrink-0 items-center justify-center rounded-sm font-mono text-xs', cellClass('empty', false, i === index))}>{i + 1}</a>)}
        </nav>}
        <WorkspaceProblemLayout
          label={String(index + 1)}
          title={statement.title}
          previous={problems[index - 1]?.href ?? null}
          next={problems[index + 1]?.href ?? null}
          columnCollapsed={collapsed}
          toggleColumn={() => setCollapsed((value) => !value)}
          meta={!statement.submission && <Badge variant="outline" size="sm">只读</Badge>}
          statement={<article className="h-full min-h-0 space-y-4 overflow-y-auto p-4">
            <WorkspaceStatement
              content={statement.content}
              statement={statement.programmingStatement}
              preferred={bs.user.viewLang}
              limits={resolvedLimits(statement.config, statement.programmingStatement)} />
            {statement.config.questions?.map((q) => <section key={q.key} className="space-y-2">
              {q.prompt && <MarkdownView content={q.prompt} />}
              {q.choices && <ol className="list-[upper-alpha] space-y-1 pl-6">{q.choices.map((choice, i) => <li key={i}><MarkdownView content={choice} /></li>)}</ol>}
            </section>)}
            {!!statement.files.length && <ul className="space-y-1">{statement.files.map((file) => <li key={file.name}>
              <a className="inline-flex items-center gap-1 text-sm text-brand-fg hover:underline" href={file.href}><Paperclip aria-hidden className="size-3.5" />{file.name}</a>
            </li>)}</ul>}
            {!statement.submission && <p className="text-sm text-fg-muted">本题仅供查看。</p>}
          </article>}
          editor={statement.submission && <PracticeEditor key={statement.submission.url + statement.submission.paperKey} statement={statement} submission={statement.submission} />}
        />
      </> : <main className="min-h-0 overflow-y-auto p-4 sm:p-6">
        <section className="mx-auto max-w-4xl overflow-hidden rounded-lg border border-line bg-surface">
          <h1 className="border-b border-line px-4 py-3 text-md font-semibold">补题题目</h1>
          <ProblemLinks problems={problems} />
        </section>
      </main>}
    </WorkspaceFrame>
  );
}
