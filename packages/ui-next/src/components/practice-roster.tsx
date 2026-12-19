import { isRecord } from '@hydrooj/common';
import { memo, useDeferredValue, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { cn } from '@/lib/cn';

export const PRACTICE_ROSTER_EXAM_STATES = ['not_started', 'in_progress', 'judging', 'finalized'] as const;
export type PracticeRosterExamState = (typeof PRACTICE_ROSTER_EXAM_STATES)[number];

export interface PracticeRosterExamFact {
  state: PracticeRosterExamState;
  attemptsUsed: number;
  score?: number;
  passed?: boolean;
}

export interface PracticeRosterExamMeta {
  title: string;
  passScore: number | null;
  attemptLimit: number;
}

export interface PracticeRosterMember {
  uid: number;
  uname: string;
  realName: string;
  studentId: string;
  groups: string[];
  groupIds: string[];
  done: number;
  total: number;
  completedPids: number[];
  exam?: PracticeRosterExamFact;
}

export interface PracticeRosterProblem {
  pid: number;
  title: string;
  pidLabel: string;
}

const UNGROUPED = '__ungrouped__';
const ROSTER_PAGE_SIZE = 100;

export function readPracticeRosterExamMeta(value: unknown): PracticeRosterExamMeta | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError('rosterExam must be an object');
  const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim() : '结业考试';
  if (value.passScore !== null && (typeof value.passScore !== 'number' || !Number.isInteger(value.passScore) || value.passScore < 1)) {
    throw new TypeError('rosterExam.passScore is invalid');
  }
  if (typeof value.attemptLimit !== 'number' || !Number.isInteger(value.attemptLimit) || value.attemptLimit < 1) {
    throw new TypeError('rosterExam.attemptLimit is invalid');
  }
  return {
    title,
    passScore: value.passScore === null ? null : value.passScore,
    attemptLimit: value.attemptLimit,
  };
}

export function readPracticeRosterExamFact(value: unknown, label = 'exam'): PracticeRosterExamFact {
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`);
  if (!PRACTICE_ROSTER_EXAM_STATES.includes(value.state as PracticeRosterExamState)) {
    throw new TypeError(`${label}.state is invalid`);
  }
  if (typeof value.attemptsUsed !== 'number' || !Number.isInteger(value.attemptsUsed) || value.attemptsUsed < 0) {
    throw new TypeError(`${label}.attemptsUsed is invalid`);
  }
  const fact: PracticeRosterExamFact = {
    state: value.state as PracticeRosterExamState,
    attemptsUsed: value.attemptsUsed,
  };
  if (value.score !== undefined) {
    if (typeof value.score !== 'number' || !Number.isFinite(value.score)) throw new TypeError(`${label}.score is invalid`);
    if (fact.state !== 'finalized' && fact.state !== 'judging') {
      throw new TypeError(`${label}.score cannot appear before the paper is submitted`);
    }
    fact.score = value.score;
  }
  if (value.passed !== undefined) {
    if (typeof value.passed !== 'boolean') throw new TypeError(`${label}.passed is invalid`);
    if (fact.state !== 'finalized') throw new TypeError(`${label}.passed cannot appear before judging settles`);
    fact.passed = value.passed;
  }
  return fact;
}

function neutralizeCsvCell(value: unknown): string {
  let text = String(value ?? '');
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadCsv(filename: string, lines: string[]) {
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
  const link = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(blob),
    download: filename,
  });
  link.click();
  URL.revokeObjectURL(link.href);
}

export interface PracticeRosterGroupColumn {
  id: string;
  name: string;
  memberCount: number;
  allDoneCount: number;
  averageDone: number;
}

export function rosterGroupColumns(members: readonly PracticeRosterMember[], visibleGroupIds?: readonly string[]): PracticeRosterGroupColumn[] {
  const allowed = visibleGroupIds?.length ? new Set(visibleGroupIds) : null;
  const columns = new Map<string, { name: string; uids: Set<number>; allDone: number; doneSum: number }>();
  let ungrouped = false;
  for (const member of members) {
    const ids = member.groupIds.filter((groupId) => !allowed || allowed.has(groupId));
    if (!ids.length) ungrouped = true;
    const names = member.groups;
    ids.forEach((groupId) => {
      const nameIndex = member.groupIds.indexOf(groupId);
      const current = columns.get(groupId) || { name: names[nameIndex] || groupId, uids: new Set<number>(), allDone: 0, doneSum: 0 };
      if (!current.uids.has(member.uid)) {
        current.uids.add(member.uid);
        current.doneSum += member.done;
        if (member.total > 0 && member.done >= member.total) current.allDone += 1;
      }
      columns.set(groupId, current);
    });
  }
  const result: PracticeRosterGroupColumn[] = [...columns.entries()].map(([id, column]) => ({
    id,
    name: column.name,
    memberCount: column.uids.size,
    allDoneCount: column.allDone,
    averageDone: column.uids.size ? column.doneSum / column.uids.size : 0,
  }));
  result.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  if (ungrouped) {
    const people = members.filter((member) => !member.groupIds.length);
    result.push({
      id: UNGROUPED,
      name: '未分组',
      memberCount: people.length,
      allDoneCount: people.filter((member) => member.total > 0 && member.done >= member.total).length,
      averageDone: people.length ? people.reduce((sum, member) => sum + member.done, 0) / people.length : 0,
    });
  }
  return result;
}

export interface PracticeRosterGroupMatrixCounts {
  total: number;
  completedByPid: Map<number, number>;
}

export function aggregatePracticeRosterGroupMatrix(
  members: readonly PracticeRosterMember[],
  groupId: string,
): PracticeRosterGroupMatrixCounts {
  let total = 0;
  const completedByPid = new Map<number, number>();
  for (const member of members) {
    const inGroup = groupId === UNGROUPED ? member.groupIds.length === 0 : member.groupIds.includes(groupId);
    if (!inGroup) continue;
    total += 1;
    if (member.completedPids.length === 0) continue;
    const seen = new Set<number>();
    for (const pid of member.completedPids) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      completedByPid.set(pid, (completedByPid.get(pid) ?? 0) + 1);
    }
  }
  return { total, completedByPid };
}

export function practiceRosterMatrixCell(
  members: readonly PracticeRosterMember[],
  groupId: string,
  pid: number,
): { completed: number; total: number } {
  let completed = 0;
  let total = 0;
  for (const member of members) {
    const inGroup = groupId === UNGROUPED ? member.groupIds.length === 0 : member.groupIds.includes(groupId);
    if (!inGroup) continue;
    total += 1;
    if (member.completedPids.includes(pid)) completed += 1;
  }
  return { completed, total };
}

export function practiceRosterExamLabel(exam: PracticeRosterExamFact | undefined): string {
  if (!exam) return '—';
  if (exam.state === 'not_started') return '未开考';
  if (exam.state === 'in_progress') return '答题中';
  if (exam.state === 'judging') return '评测中';
  if (exam.passed === true) return '已及格';
  if (exam.passed === false) return '未及格';
  return '已交卷';
}

export function practiceRosterExamScoreText(exam: PracticeRosterExamFact | undefined): string {
  if (!exam || (exam.state !== 'finalized' && exam.state !== 'judging') || typeof exam.score !== 'number') return '—';
  return String(exam.score);
}

export interface PracticeRosterExamGroupColumn extends PracticeRosterGroupColumn {
  finalizedCount: number;
  passedCount: number;
  averageScore: number | null;
}

export function rosterExamGroupColumns(
  members: readonly PracticeRosterMember[],
  visibleGroupIds?: readonly string[],
): PracticeRosterExamGroupColumn[] {
  const allowed = visibleGroupIds?.length ? new Set(visibleGroupIds) : null;
  const buckets = new Map<
    string,
    {
      name: string;
      uids: Set<number>;
      allDone: number;
      doneSum: number;
      finalizedCount: number;
      passedCount: number;
      scoreSum: number;
      scoreCount: number;
    }
  >();
  let ungrouped = false;
  let ungroupedCount = 0;
  let ungroupedAllDone = 0;
  let ungroupedDoneSum = 0;
  let ungroupedFinalized = 0;
  let ungroupedPassed = 0;
  let ungroupedScoreSum = 0;
  let ungroupedScoreCount = 0;

  for (const member of members) {
    const isFinalized = member.exam?.state === 'finalized';
    const isPassed = isFinalized && member.exam?.passed === true;
    const score = isFinalized && typeof member.exam?.score === 'number' ? member.exam.score : null;
    const isAllDone = member.total > 0 && member.done >= member.total;

    if (member.groupIds.length === 0) {
      ungrouped = true;
      ungroupedCount += 1;
      ungroupedDoneSum += member.done;
      if (isAllDone) ungroupedAllDone += 1;
      if (isFinalized) {
        ungroupedFinalized += 1;
        if (isPassed) ungroupedPassed += 1;
        if (score !== null) {
          ungroupedScoreSum += score;
          ungroupedScoreCount += 1;
        }
      }
      continue;
    }

    let matchedAny = false;
    for (let i = 0; i < member.groupIds.length; i += 1) {
      const groupId = member.groupIds[i];
      if (allowed && !allowed.has(groupId)) continue;
      matchedAny = true;
      let bucket = buckets.get(groupId);
      if (!bucket) {
        bucket = {
          name: member.groups[i] || groupId,
          uids: new Set<number>(),
          allDone: 0,
          doneSum: 0,
          finalizedCount: 0,
          passedCount: 0,
          scoreSum: 0,
          scoreCount: 0,
        };
        buckets.set(groupId, bucket);
      }
      if (!bucket.uids.has(member.uid)) {
        bucket.uids.add(member.uid);
        bucket.doneSum += member.done;
        if (isAllDone) bucket.allDone += 1;
        if (isFinalized) {
          bucket.finalizedCount += 1;
          if (isPassed) bucket.passedCount += 1;
          if (score !== null) {
            bucket.scoreSum += score;
            bucket.scoreCount += 1;
          }
        }
      }
    }
    if (!matchedAny) ungrouped = true;
  }

  const result: PracticeRosterExamGroupColumn[] = [...buckets.entries()].map(([id, bucket]) => ({
    id,
    name: bucket.name,
    memberCount: bucket.uids.size,
    allDoneCount: bucket.allDone,
    averageDone: bucket.uids.size ? bucket.doneSum / bucket.uids.size : 0,
    finalizedCount: bucket.finalizedCount,
    passedCount: bucket.passedCount,
    averageScore: bucket.scoreCount ? bucket.scoreSum / bucket.scoreCount : null,
  }));
  result.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
  if (ungrouped) {
    result.push({
      id: UNGROUPED,
      name: '未分组',
      memberCount: ungroupedCount,
      allDoneCount: ungroupedAllDone,
      averageDone: ungroupedCount ? ungroupedDoneSum / ungroupedCount : 0,
      finalizedCount: ungroupedFinalized,
      passedCount: ungroupedPassed,
      averageScore: ungroupedScoreCount ? ungroupedScoreSum / ungroupedScoreCount : null,
    });
  }
  return result;
}

function PracticeRosterMatrixSectionImpl({
  problems,
  matrixColumns,
  matrixCounts,
}: {
  problems: readonly PracticeRosterProblem[];
  matrixColumns: readonly PracticeRosterGroupColumn[];
  matrixCounts: PracticeRosterGroupMatrixCounts;
}) {
  const matrixMinWidthPx = 176 + matrixColumns.length * 96;
  return (
    <div className="border-t border-line">
      <p className="px-4 py-2 text-xs font-medium text-fg">每题完成人数</p>
      <ScrollArea className="max-h-80" orientation="both">
        {/* ds-allow DS005: 完成人数矩阵的首列必须粘在这份双向 ScrollArea 里，Table 自带的滚动层会拆掉它 */}
        <table className="w-full whitespace-nowrap text-sm" style={{ minWidth: matrixMinWidthPx }}>
          <thead className="sticky top-0 z-20 bg-surface-sunken">
            <tr className="border-b border-line text-left text-xs text-fg-subtle">
              <th className="sticky left-0 z-30 min-w-44 max-w-44 bg-surface-sunken px-4 py-2 font-medium">题目</th>
              {matrixColumns.map((column) => (
                <th key={column.id} className="min-w-24 bg-surface-sunken px-4 py-2 text-right font-medium">
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {problems.map((problem) => (
              <tr key={problem.pid} className="group border-b border-line-subtle last:border-b-0 hover:bg-surface-hover">
                <td className="sticky left-0 z-10 min-w-44 max-w-44 bg-surface px-4 py-2 group-hover:bg-surface-hover">
                  <span className="block truncate text-sm">{problem.title}</span>
                  <span className="font-mono text-2xs text-fg-subtle">{problem.pidLabel}</span>
                </td>
                {matrixColumns.map((column) => {
                  const completed = matrixCounts.completedByPid.get(problem.pid) ?? 0;
                  return (
                    <td key={column.id} className="px-4 py-2 text-right font-mono text-xs tabular">
                      {completed}/{matrixCounts.total}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollArea>
    </div>
  );
}

const PracticeRosterMatrixSection = memo(PracticeRosterMatrixSectionImpl);

export function PracticeRosterCard({
  members,
  problems,
  title,
  truncated,
  visibleGroupIds,
  exam,
  examWarning,
  className,
}: {
  members: PracticeRosterMember[];
  problems?: PracticeRosterProblem[];
  title: string;
  truncated?: boolean;
  visibleGroupIds?: string[];
  exam?: PracticeRosterExamMeta | null;
  examWarning?: string;
  className?: string;
}) {
  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [page, setPage] = useState(1);
  const deferredQuery = useDeferredValue(query);
  const showProblems = useMemo(() => Boolean(problems?.length) || members.some((member) => member.total > 0), [members, problems]);
  const showExam = useMemo(() => Boolean(exam) || members.some((member) => member.exam), [exam, members]);
  const columns = useMemo(() => rosterGroupColumns(members, visibleGroupIds), [members, visibleGroupIds]);
  const examColumnsById = useMemo(() => {
    if (!showExam) return new Map<string, PracticeRosterExamGroupColumn>();
    return new Map(rosterExamGroupColumns(members, visibleGroupIds).map((column) => [column.id, column]));
  }, [members, showExam, visibleGroupIds]);
  const keyword = deferredQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      members.filter((member) => {
        if (groupFilter === UNGROUPED && member.groupIds.length) return false;
        if (groupFilter && groupFilter !== UNGROUPED && !member.groupIds.includes(groupFilter)) return false;
        if (!keyword) return true;
        return [member.uname, member.realName, member.studentId, ...(member.groups || [])].some((field) =>
          String(field || '')
            .toLowerCase()
            .includes(keyword),
        );
      }),
    [groupFilter, keyword, members],
  );
  const totalPages = Math.max(1, Math.ceil(filtered.length / ROSTER_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const visibleMembers = useMemo(() => {
    if (filtered.length <= ROSTER_PAGE_SIZE) return filtered;
    const start = (safePage - 1) * ROSTER_PAGE_SIZE;
    return filtered.slice(start, start + ROSTER_PAGE_SIZE);
  }, [filtered, safePage]);
  const matrixColumns = useMemo(
    () => (groupFilter ? columns.filter((column) => column.id === groupFilter) : []),
    [columns, groupFilter],
  );
  const matrixCounts = useMemo<PracticeRosterGroupMatrixCounts | null>(
    () => (groupFilter ? aggregatePracticeRosterGroupMatrix(members, groupFilter) : null),
    [groupFilter, members],
  );
  const columnCount = 4 + (showProblems ? 1 : 0) + (showExam ? 2 : 0);

  const exportMembers = () => {
    downloadCsv(`${title || '花名册'}-参加名单.csv`, [
      [
        '用户名',
        '真实姓名',
        '学号',
        '班级组',
        ...(showProblems ? ['已完成题数', '总题数', '完成率'] : []),
        ...(showExam ? ['结业考试', '分数', '是否及格'] : []),
      ].map(neutralizeCsvCell).join(','),
      ...filtered.map((member) =>
        [
          member.uname,
          member.realName,
          member.studentId,
          (member.groups || []).join(' / '),
          ...(showProblems
            ? [member.done, member.total, member.total > 0 ? `${Math.round((member.done / member.total) * 100)}%` : '-']
            : []),
          ...(showExam
            ? [
                practiceRosterExamLabel(member.exam),
                practiceRosterExamScoreText(member.exam),
                member.exam?.passed === true ? '是' : member.exam?.passed === false ? '否' : '-',
              ]
            : []),
        ]
          .map(neutralizeCsvCell)
          .join(','),
      ),
    ]);
  };

  const exportMatrix = () => {
    if (!problems?.length || !matrixColumns.length || !matrixCounts) return;
    downloadCsv(`${title || '花名册'}-每题完成人数.csv`, [
      ['题目', '题号', ...matrixColumns.map((column) => `${column.name}（完成/人数）`)].map(neutralizeCsvCell).join(','),
      ...problems.map((problem) => {
        const completed = matrixCounts.completedByPid.get(problem.pid) ?? 0;
        return [
          problem.title,
          problem.pidLabel,
          ...matrixColumns.map(() => `${completed}/${matrixCounts.total}`),
        ]
          .map(neutralizeCsvCell)
          .join(',');
      }),
    ]);
  };

  return (
    <Panel
      className={cn('mt-4 min-w-0', className)}
      title="参加名单"
      description={<>共 {members.length} 人（仅教师可见）{truncated ? ' · 名单已截断' : ''}</>}
      flush
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line-subtle px-4 py-2.5">
        <SimpleSelect
          value={groupFilter}
          onValueChange={(next) => {
            setGroupFilter(next);
            setPage(1);
          }}
          size="sm"
          className="w-44 min-w-0 max-w-full"
          ariaLabel="按班级筛选"
          options={[{ value: '', label: '全部学生' }, ...columns.map((column) => ({ value: column.id, label: column.name }))]}
        />
        <SearchInput
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(1);
          }}
          placeholder="搜索用户名/姓名/学号/班级"
          size="sm"
          className="w-56 min-w-0 max-w-full"
        />
        <Button type="button" variant="secondary" size="sm" onClick={exportMembers} disabled={!filtered.length}>
          导出名单{keyword || groupFilter ? `（${filtered.length} 条）` : ''}
        </Button>
        {showProblems && problems?.length ? (
          <Button type="button" variant="secondary" size="sm" onClick={exportMatrix} disabled={!matrixColumns.length}>
            导出每题完成人数
          </Button>
        ) : null}
      </div>
      {examWarning ? (
        <p role="alert" className="border-b border-warning-line bg-warning-soft px-4 py-2 text-sm text-fg">
          {examWarning}
        </p>
      ) : null}
      {columns.length > 0 && columns.length <= 8 ? (
        <ul className="flex flex-wrap gap-2 border-b border-line-subtle px-4 py-2 text-2xs text-fg-subtle">
          {columns.map((column) => {
            const examColumn = examColumnsById.get(column.id);
            const examSummary = showExam
              ? ` / 已交卷 ${examColumn?.finalizedCount || 0} 人${
                  exam && exam.passScore !== null ? ` / 及格 ${examColumn?.passedCount || 0} 人` : ''
                } / 人均 ${examColumn?.averageScore == null ? '—' : examColumn.averageScore.toFixed(1)} 分`
              : '';
            const problemSummary = showProblems
              ? ` / 已全部完成 ${column.allDoneCount} 人 / 人均 ${column.averageDone.toFixed(1)} 题`
              : '';
            return (
              <li key={column.id} className="rounded-md border border-line px-2 py-1">
                {column.name}：{column.memberCount} 人{problemSummary}
                {examSummary}
              </li>
            );
          })}
        </ul>
      ) : null}
      {/* ds-allow DS004: 名单表必须限高 28rem 才能在卡片内双向滚动，间距阶梯没有这一档 */}
      <ScrollArea className="max-h-[28rem]" orientation="both">
        {/* ds-allow DS005: 双滚动 */}
        <table className="w-full min-w-[640px] text-sm">{/* ds-allow DS004: 无640px */}
          <thead className="sticky top-0 z-10 bg-surface-sunken text-xs text-fg-subtle">
            <tr className="border-b border-line text-left">
              <th className="bg-surface-sunken px-4 py-2 font-medium">用户名</th>
              <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 font-medium">真实姓名</th>
              <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 font-medium">学号</th>
              <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 font-medium">班级组</th>
              {showProblems ? <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 text-right font-medium">进度</th> : null}
              {showExam ? <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 font-medium">{exam?.title || '结业考试'}</th> : null}
              {showExam ? <th className="whitespace-nowrap bg-surface-sunken px-4 py-2 text-right font-medium">分数</th> : null}
            </tr>
          </thead>
          <tbody className="whitespace-nowrap">
            {visibleMembers.length === 0 ? (
              <tr>
                <td colSpan={columnCount} className="px-4 py-8 text-center text-xs text-fg-subtle">
                  {keyword || groupFilter ? '没有匹配的成员' : '还没有人在这份名单里'}
                </td>
              </tr>
            ) : (
              visibleMembers.map((member) => (
                <tr key={member.uid} className="border-b border-line-subtle last:border-b-0 hover:bg-surface-hover">
                  <td className="px-4 py-2">{member.uname}</td>
                  <td className="px-4 py-2">{member.realName || <span className="text-xs text-fg-subtle">未绑定</span>}</td>
                  <td className="px-4 py-2 font-mono text-xs">{member.studentId || '—'}</td>
                  <td className="px-4 py-2 text-xs">{(member.groups || []).join(' / ') || '—'}</td>
                  {showProblems ? (
                    <td className="px-4 py-2 text-right font-mono text-xs tabular">
                      {member.done}/{member.total}
                      <span className="ml-1 text-fg-subtle">
                        ({member.total > 0 ? Math.round((member.done / member.total) * 100) : 0}%)
                      </span>
                    </td>
                  ) : null}
                  {showExam ? <td className="px-4 py-2 text-xs">{practiceRosterExamLabel(member.exam)}</td> : null}
                  {showExam ? (
                    <td className="px-4 py-2 text-right font-mono text-xs tabular">{practiceRosterExamScoreText(member.exam)}</td>
                  ) : null}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </ScrollArea>
      {filtered.length > ROSTER_PAGE_SIZE ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle px-4 py-2 text-xs text-fg-subtle">
          <span className="tabular">
            显示第 {(safePage - 1) * ROSTER_PAGE_SIZE + 1}–{Math.min(safePage * ROSTER_PAGE_SIZE, filtered.length)} 条，共 {filtered.length} 条
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage <= 1}
              onClick={() => setPage((current) => Math.max(1, Math.min(current, totalPages) - 1))}
            >
              上一页
            </Button>
            <span className="tabular">
              第 {safePage} / {totalPages} 页
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={safePage >= totalPages}
              onClick={() => setPage((current) => Math.min(totalPages, Math.min(current, totalPages) + 1))}
            >
              下一页
            </Button>
          </div>
        </div>
      ) : null}
      {problems?.length && matrixColumns.length && matrixCounts ? (
        <PracticeRosterMatrixSection problems={problems} matrixColumns={matrixColumns} matrixCounts={matrixCounts} />
      ) : null}
    </Panel>
  );
}
