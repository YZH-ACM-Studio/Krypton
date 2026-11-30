import { MarkdownView, type ContentValue } from '@/components/markdown-renderer';
import { ProgrammingStatementView, type ProgrammingStatementViewData } from '@/components/programming-statement';
import { useBootstrap } from '@/lib/bootstrap';

interface PracticeStatement {
  pid: number;
  title: string;
  kind: string;
  content: ContentValue;
  programmingStatement?: ProgrammingStatementViewData;
  config: { questions?: { key: string; prompt?: string; choices?: string[] }[] };
  files: { name: string; href: string }[];
}
interface PracticePage {
  title: string;
  problems: { pid: number; title: string; href: string }[];
  home: string;
  overview: string;
  statement: PracticeStatement | null;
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
      {statement.files.length > 0 && <ul>{statement.files.map((file) => <li key={file.name}><a href={file.href}>{file.name}</a></li>)}</ul>}
    </> : <ol className="list-decimal space-y-2 pl-6">{practice.problems.map((p) =>
      <li key={p.pid}><a href={p.href}>{p.title}</a></li>)}</ol>}
  </main>;
}
