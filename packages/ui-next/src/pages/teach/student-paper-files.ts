import type { TeachExportProblem, TeachExportStudent, TeachStudentExport } from '@hydrooj/common';
import { buildDocx, type DocxBlock } from '@/lib/docx';
import type { ZipDownloadTarget } from '@/lib/download-zip';
import { paperStatementDocxBlocks, type PaperBody } from './paper-export-model';

const UNGROUPED = '未分组';
const STATUS = {
  answered: '已作答',
  unanswered: '未作答',
  judging: '待评测',
  grading: '待批改',
} satisfies Record<TeachExportProblem['status'], string>;
const exportTime = new Intl.DateTimeFormat('zh-CN', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Shanghai',
});

// Limit by Unicode code points, leaving room for the UID, extension and collision suffix.
function filePart(value: string): string {
  const clean = value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, '_');
  const name = Array.from(clean).slice(0, 48).join('').replace(/^[\s.]+|[\s.]+$/g, '') || '_';
  return /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i.test(name) ? `_${name}` : name;
}

function groupDirectories(groups: TeachStudentExport['groups'], selectedGroupIds?: readonly string[]) {
  const selected = selectedGroupIds && new Set(selectedGroupIds);
  const directories = new Map<string, string>();
  const taken = new Set([UNGROUPED]);
  for (const group of groups) {
    if (selected && !selected.has(group.id)) continue;
    if (directories.has(group.id)) throw new Error(`答卷导出存在重复用户组 ID ${group.id}。`);
    const base = filePart(group.name);
    let dir = base;
    for (let n = 2; taken.has(dir.toUpperCase()); n += 1) dir = `${base}（${n}）`;
    taken.add(dir.toUpperCase());
    directories.set(group.id, dir);
  }
  return directories;
}

function paragraph(text: string, bold = false): DocxBlock {
  return { kind: 'paragraph', inlines: [{ text, bold }] };
}

function points(score: number | null, max: number | null): string {
  const show = (n: number) => String(Math.round(n * 1000) / 1000);
  if (score === null) return max === null ? '待出分' : `待出分（满分 ${show(max)} 分）`;
  return max === null ? show(score) : `${show(score)}/${show(max)}`;
}

function paperDetails(problem: TeachExportProblem) {
  if (!problem.paper) throw new Error(`题目 ${problem.pid} 缺少答卷详情。`);
  return problem.paper;
}

function bodyKey({ statement, options }: PaperBody): string {
  return JSON.stringify([statement, options]);
}

function problemBlocks(
  problem: TeachExportProblem, index: number, latest: boolean, statements: ReadonlyMap<string, DocxBlock[]>,
): DocxBlock[] {
  const details = paperDetails(problem);
  const { answer, submissions } = details;
  const body = statements.get(bodyKey(details));
  if (!body) throw new Error(`题目 ${problem.pid} 缺少题面。`);
  const blocks: DocxBlock[] = [
    { kind: 'blankLines', count: 1 },
    { kind: 'heading', text: `${problem.label ?? index + 1}. ${problem.title}` },
    paragraph(`${problem.withdrawn ? '已剔除，不计分' : `本题得分 ${points(problem.score, problem.maxScore)}`}\u3000${STATUS[problem.status]}`, true),
    ...body,
  ];
  // Student text is literal, including Markdown syntax and URLs.
  if (answer !== null) blocks.push(paragraph('学生作答', true), paragraph(answer));
  const seen = new Set<string>();
  for (const submission of submissions) {
    if (seen.has(submission.rid)) throw new Error(`题目 ${problem.pid} 有重复的提交记录。`);
    seen.add(submission.rid);
    const label = latest ? '末次提交代码' : problem.withdrawn ? '提交代码' : '计分代码';
    blocks.push(paragraph(`${label}\u3000${submission.lang}`, true));
    if (submission.subtasks.length) blocks.push(paragraph(`计分子任务 ${submission.subtasks.join('、')}`));
    const score = submission.score === null ? '待评测' : points(submission.score, problem.maxScore);
    if (!problem.withdrawn) blocks.push(paragraph(`本次提交得分 ${score}`));
    blocks.push({ kind: 'code', text: submission.code });
  }
  return blocks;
}

function studentBlocks(
  data: TeachStudentExport, student: TeachExportStudent, statements: ReadonlyMap<string, DocxBlock[]>,
): DocxBlock[] {
  const latest = data.round === 'latest';
  const open = student.state === 'open';
  const identity = [
    student.realName && `姓名 ${student.realName}`,
    student.studentId && `学号 ${student.studentId}`,
    `账号 ${student.uname}`,
  ].filter(Boolean).join('\u3000');
  const round = student.roundNo === null ? '' : `第 ${student.roundNo} 轮\u3000`;
  const blocks: DocxBlock[] = [
    { kind: 'title', text: `${data.title} · 学生答卷` },
    paragraph(identity),
    paragraph(`${latest ? '最后一次作答' : '计分轮'}\u3000${round}${open ? '作答中' : '已结束'}`),
    paragraph(`导出时间 ${exportTime.format(new Date(student.exportedAt ?? data.exportedAt))}（北京时间）`),
    { kind: 'heading', text: `${open ? '暂计成绩' : '总分'} ${points(student.total, student.maxScore)}` },
  ];
  if (student.problems.some((problem) => paperDetails(problem).statementSource !== 'issued')) {
    blocks.push(paragraph('本卷未保存发卷时的题面版本。以下题面和选项取自当前题库，可能与作答时不同。', true));
  }
  student.problems.forEach((problem, index) => {
    blocks.push(...problemBlocks(problem, index, latest, statements));
  });
  return blocks;
}

/** The caller selects the roster. Only matching groups within the export scope get a copy. */
export async function buildStudentPaperFiles(
  data: TeachStudentExport, selectedGroupIds?: readonly string[],
): Promise<ZipDownloadTarget[]> {
  if (data.kind !== 'papers') throw new Error('生成学生答卷需要答卷详情。');
  const directories = groupDirectories(data.groups, selectedGroupIds);
  const known = new Set(data.groups.map(({ id }) => id));
  const students = data.students.filter(({ state }) => state !== 'unstarted');
  const texts = new Map<string, PaperBody>();
  const seen = new Set<number>();
  for (const student of students) {
    if (seen.has(student.uid)) throw new Error(`答卷名单中 UID ${student.uid} 重复。`);
    seen.add(student.uid);
    if (student.groupIds.some((id) => !known.has(id))) throw new Error(`UID ${student.uid} 的用户组信息不完整。`);
    for (const problem of student.problems) {
      const { statement, options } = paperDetails(problem);
      texts.set(bodyKey({ statement, options }), { statement, options });
    }
  }

  // Resolve shared statements and images once for the class, then build one document at a time.
  const bodies = await paperStatementDocxBlocks([...texts.values()]);
  const statements = new Map([...texts.keys()].map((key, i) => [key, bodies[i]]));
  const files: ZipDownloadTarget[] = [];
  for (const student of students) {
    const base = [student.studentId, student.realName || student.uname].filter(Boolean).join('-');
    const filename = `${filePart(base)}-${student.uid}.docx`;
    const folders = new Set<string>();
    for (const id of student.groupIds) {
      const dir = directories.get(id);
      if (dir) folders.add(dir);
    }
    if (!folders.size) folders.add(UNGROUPED);
    try {
      const content = await buildDocx(studentBlocks(data, student, statements));
      for (const dir of folders) files.push({ name: `${dir}/${filename}`, content });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`UID ${student.uid} 的答卷生成失败。${reason}`, { cause: error });
    }
  }
  return files;
}
