import { useEffect, useRef, useState } from 'react';
import type { ClientStructuredCodeSegment } from '@hydrooj/common';
import { WorkspaceStructuredBench } from '@/pages/set-workspace/structured-workbench';
import { getJson, postJson } from '@/pages/teach/api';
import { createRequestId } from '@/lib/request-id';
import { STATUS_DISPLAY } from '@/components/ui/verdict';
import { Button } from '@/components/ui/button';
import { MarkdownView, type ContentValue } from '@/components/markdown-renderer';
import { ProgrammingStatementView, type ProgrammingStatementViewData } from '@/components/programming-statement';
import { useBootstrap } from '@/lib/bootstrap';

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

interface PracticeResult { rid: string; status: number; score: number | null; done: boolean; cases?: { id: number; subtaskId?: number; status: number; score: number }[] }
type ResultLink = PracticeResult & { url: string };

function PracticeEditor({ statement, submission }: { statement: PracticeStatement; submission: NonNullable<PracticeStatement['submission']> }) {
  const [code, setCode] = useState('');
  const [regions, setRegions] = useState<Record<string, string>>({});
  const [lang, setLang] = useState(Object.keys(submission.languages)[0] ?? '');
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
        const response = await getJson<{ result: PracticeResult }>(result.url, '读取评测失败');
        if (active) setResult({ ...response.result, url: result.url });
      } catch (e) { if (active) setError(e instanceof Error ? e.message : String(e)); }
    }, 1000);
    return () => { active = false; window.clearTimeout(timer); };
  }, [result, pollRetry]);

  const template = statement.config.template;
  const structured = statement.kind === 'function' || statement.kind === 'program_fill';
  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    setError(''); setBusy(true);
    try {
      const answer = structured ? JSON.stringify(Object.fromEntries(template!.surface.flatMap((segment) =>
        segment.type === 'region' ? [[segment.id, regions[segment.id] ?? '']] : []))) : code;
      const language = structured ? template?.lang ?? '_' : lang;
      const body = JSON.stringify([answer, language]);
      if (operation.current?.body !== body) operation.current = { body, id: createRequestId() };
      const response = await postJson(submission.url, { code: answer, lang: language, operationId: operation.current.id, paperKey: submission.paperKey }, '补题提交失败');
      const next = response.result as ResultLink;
      if (!next || typeof next.rid !== 'string' || typeof next.url !== 'string') throw new Error('提交回执缺少记录地址');
      setResult(next); operation.current = null;
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { submitting.current = false; setBusy(false); }
  }

  const button = <Button type="button" disabled={busy} onClick={submit}>{busy ? '提交中…' : '提交补题'}</Button>;
  return <section className="space-y-3" aria-label="补题作答">
    {structured && template && (statement.kind === 'function' || statement.kind === 'program_fill') ?
      <WorkspaceStructuredBench surface={template.surface} kind={statement.kind} lang={template.lang ?? '_'} values={regions}
        onChange={(id, value) => setRegions((old) => ({ ...old, [id]: value }))} primaryAction={button} onSubmit={submit} recordsVisible={false} /> :
      <><label>语言 <select value={lang} onChange={(e) => setLang(e.target.value)}>
        {Object.entries(submission.languages).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label>
        <label className="block">代码<textarea className="block min-h-48 w-full rounded border p-3 font-mono" value={code} onChange={(e) => setCode(e.target.value)} /></label>
        {button}</>}
    {error && <p role="alert">{error} {result && !result.done && <button onClick={() => { setError(''); setPollRetry((n) => n + 1); }}>重试读取</button>}</p>}
    {result && <div aria-live="polite"><strong>{STATUS_DISPLAY[result.status]?.label ?? String(result.status)}</strong>
      {result.score !== null && <> · 补题得分 {result.score}</>}
      {result.cases?.map((item, index) => <p key={index}>{statement.kind === 'program_fill' && statement.config.mode === 'text' ? `第 ${item.subtaskId} 空` : `测试点 ${item.subtaskId ?? 0}.${item.id}`} · {STATUS_DISPLAY[item.status]?.label ?? item.status} · {item.score} 分</p>)}
    </div>}
  </section>;
}

export function SetPracticePage() {
  const { practice } = useBootstrap().page.data as { practice: PracticePage };
  const statement = practice.statement;
  return <main className="mx-auto max-w-4xl space-y-6 px-4 py-6">
    <nav className="flex gap-4 text-sm"><a href={practice.overview}>{practice.title}</a>
      {statement && <a href={practice.home}>补题列表</a>}</nav>
    <h1 className="text-2xl font-semibold">{statement ? statement.title : '截止后补题'}</h1>
    {statement ? <>
      {statement.programmingStatement
        ? <ProgrammingStatementView statement={statement.programmingStatement} limits={null} />
        : <MarkdownView content={statement.content} />}
      {statement.config.questions?.map((q) => <section key={q.key}>
        {q.prompt && <MarkdownView content={q.prompt} />}
        {q.choices && <ol className="list-[upper-alpha] pl-6">{q.choices.map((choice, i) =>
          <li key={i}><MarkdownView content={choice} /></li>)}</ol>}
      </section>)}
      {statement.submission ? <PracticeEditor key={statement.pid} statement={statement} submission={statement.submission} /> : <p>本题仅供查看。</p>}
      {statement.files.length > 0 && <ul>{statement.files.map((file) => <li key={file.name}><a href={file.href}>{file.name}</a></li>)}</ul>}
    </> : <ol className="list-decimal space-y-2 pl-6">{practice.problems.map((p) =>
      <li key={p.pid}><a href={p.href}>{p.title}</a></li>)}</ol>}
  </main>;
}
