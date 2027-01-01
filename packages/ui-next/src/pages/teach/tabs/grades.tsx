import { teachApi } from '@/pages/teach/api';
import { RapidPassControls, RapidPassMark, useRapidPassReview } from '@/pages/teach/rapid-pass';
import { ManualGradingPanel } from '@/pages/manual-grading';
import { MiniTabs } from '@/components/ui/mini-tabs';
import type { RapidPassEvidence, TeachTab } from '@hydrooj/common';
import { Download, FileSpreadsheet, Trophy } from 'lucide-react';
import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DataTable } from '@/components/ui/data-table';
import type { Column, SortState } from '@/components/ui/data-table';
import { Progress } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/input';
import { Toolbar } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { participantRecordsUrl } from '@/lib/record-navigation';
import { useBootstrap } from '@/lib/bootstrap';
import { downloadBlob } from '@/lib/download-zip';
import { buildXlsx } from '@/lib/xlsx';
import { gradesSheet, loadGrades } from '@/pages/teach/grades-load';
import type { ReadyGrades } from '@/pages/teach/grades-load';
import { gradesCsv, practicePassCounts, selectGradeGroups } from '@/pages/teach/grades-model';
import type { GradeColumn, GradePracticeCell, GradeRow, PracticePassProblem, PracticeRosterMember } from '@/pages/teach/grades-model';
import { effectiveTeachCapabilities, type TeachWorkbenchPayload } from '@/pages/teach/model';
import type { GradeFilter } from '@/pages/teach/export-center-model';

const LOAD_FAILED = '读取成绩失败';
const EXPORT_FAILED = '导出 Excel 失败。';
const DASH = '\u2014';
const DOT = '\u00B7';
const GRADES_PAGE_SIZE = 100;
const PINNED_STUDENT_HEADER_CLASS = 'sticky left-0 z-30 bg-surface-sunken';
const PINNED_STUDENT_CELL_CLASS = 'sticky left-0 z-10 bg-surface group-hover:bg-surface-hover';
const EMPTY_GRADES = <EmptyState compact title="没有符合条件的成绩" />;

const gradeRowKey = (row: GradeRow): string => row.key;

type GradesPhase =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | ({ kind: 'ready' } & ReadyGrades);

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return LOAD_FAILED;
}

function exportFailure(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return EXPORT_FAILED;
}

function numericCell(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

const FULL_SCORE_EPS = 1e-6;

function matrixStat(rows: readonly GradeRow[], key: string, full: number | null): string | null {
  if (full === null || full <= 0) return null;
  let sum = 0;
  let got = 0;
  let total = 0;
  for (const row of rows) {
    const text = row.cells[key];
    if (typeof text !== 'string') throw new TypeError(`成绩单元格缺失：${key}`);
    if (row.practiceSummary?.practiceOnly && row.inRoster !== true) continue;
    if (row.practice?.[key]?.excludedFromPaper === true) continue;
    total += 1;
    const value = numericCell(text);
    sum += value ?? 0;
    if (value !== null && Math.abs(value - full) <= FULL_SCORE_EPS) got += 1;
  }
  const average = total === 0 ? '0.0' : (sum / total).toFixed(1);
  return `满分 ${got}/${total} 人 ${DOT} 均 ${average}`;
}

function downloadCsv(filename: string, csv: string) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

function ActionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Button variant="secondary" asChild>
      <a href={domainPath(href)}>{children}</a>
    </Button>
  );
}

function renderProblemHeader(column: GradeColumn, statText: string | null): ReactNode {
  const matrix = column.matrix;
  return (
    <span className="inline-flex min-w-24 flex-col items-center gap-0.5 whitespace-normal font-normal">
      <span className="font-semibold text-fg">{matrix?.title ?? column.header}</span>
      {matrix?.subtitle ? <span className="max-w-36 truncate text-fg-subtle">{matrix.subtitle}</span> : null}
      {column.counts && <span className="tabular text-fg-subtle" title="按题累计，每名选手或队伍每题只计一次通过">全场通过 {column.counts.nAccept} · 提交 {column.counts.nSubmit} 次</span>}
      {statText !== null && <span className="text-fg-subtle">{statText}</span>}
    </span>
  );
}

function renderHeader(column: GradeColumn, statText: string | null): ReactNode {
  if (column.key === 'student') return '学生';
  if (column.matrix || column.counts) return renderProblemHeader(column, statText);
  return column.header;
}

function formatGradeNumber(value: number): string {
  const scaled = Math.round(value * 1000) / 1000;
  return String(Object.is(scaled, -0) ? 0 : scaled);
}

function scoreClass(value: number, full: number | null): string {
  if (full !== null && full > 0 && Math.abs(value - full) <= FULL_SCORE_EPS) return 'text-success-fg';
  if (value === 0) return 'text-danger-fg';
  return 'text-fg';
}

function renderPracticePair(practice: GradePracticeCell, full: number | null): ReactNode {
  if (!practice.onPaper) return <span className="text-fg-subtle" title="非本卷题目">{DASH}</span>;
  const formalText = practice.formal === null ? DASH : formatGradeNumber(practice.formal);
  const formalClass = practice.formal === null ? 'text-fg-subtle' : scoreClass(practice.formal, full);
  const practiceText = practice.best !== null
    ? `${formatGradeNumber(practice.best)}${practice.pending ? '（待评测）' : ''}`
    : practice.pending
      ? '待评测'
      : DASH;
  const practiceClass = practice.best !== null
    ? scoreClass(practice.best, full)
    : practice.pending
      ? 'text-warning-fg'
      : 'text-fg-subtle';
  return (
    <span className="tabular" title="赛时成绩 / 补题成绩">
      <span className={formalClass}>{formalText}</span>
      <span className="text-fg-subtle">/</span>
      <span className={practiceClass}>{practiceText}</span>
    </span>
  );
}

function renderMatrixScore(column: GradeColumn, row: GradeRow, text: string): ReactNode {
  const practice = row.practice?.[column.key];
  if (practice) {
    if (!practice.onPaper) return <span className="text-fg-subtle" title="非本卷题目">{DASH}</span>;
    const attempt = row.attempts[column.key];
    return (
      <span className="inline-flex flex-col items-center leading-tight">
        {renderPracticePair(practice, column.matrix?.full ?? null)}
        {attempt ? (
          <span className="text-xs text-fg-subtle">
            {`${attempt.submits} 次`}
            {attempt.late ? (
              <>
                {` ${DOT} `}
                <span className="text-warning-fg">迟</span>
              </>
            ) : null}
          </span>
        ) : null}
      </span>
    );
  }
  if (text === DASH) return <span className="text-fg-subtle">{DASH}</span>;
  const attempt = row.attempts[column.key];
  if (!attempt) throw new TypeError(`成绩提交次数缺失：${column.key}`);
  const tone = row.tones[column.key] ?? null;
  const toneClass = tone === 'success' ? 'text-success-fg' : tone === 'danger' ? 'text-danger-fg' : 'text-fg';
  return (
    <span className="inline-flex flex-col items-center leading-tight">
      <span className={cn('tabular', toneClass)}>{text}</span>
      <span className="text-xs text-fg-subtle">
        {`${attempt.submits} 次`}
        {attempt.late ? (
          <>
            {` ${DOT} `}
            <span className="text-warning-fg">迟</span>
          </>
        ) : null}
      </span>
    </span>
  );
}

function renderTotalWithPractice(row: GradeRow, text: string): ReactNode {
  const summary = row.practiceSummary;
  if (!summary) return null;
  const tone = row.tones.total ?? null;
  const toneClass = tone === 'success' ? 'text-success-fg' : tone === 'danger' ? 'text-danger-fg' : 'text-fg';
  const formalNode = summary.formalSubmitted && text !== '' && text !== DASH
    ? <span className={cn('tabular', toneClass)}>{text}</span>
    : <span className="text-fg-subtle">未交</span>;
  const practiceLabel = summary.bestTotal !== null
    ? `补题 ${formatGradeNumber(summary.bestTotal)}${summary.pending ? '（待评测）' : ''}`
    : summary.pending
      ? '补题 待评测'
      : null;
  if (!practiceLabel) return formalNode;
  return (
    <span className="inline-flex flex-col items-center leading-tight" title="赛时总分与补题得分合计，补题不计入正式成绩">
      {formalNode}
      <span className="text-xs tabular text-fg-subtle">{practiceLabel}</span>
    </span>
  );
}

function renderStudent(row: GradeRow, evidence?: RapidPassEvidence): ReactNode {
  return (
    <>
      <span className="flex items-center gap-1.5 font-medium text-fg">
        <span>{row.name}</span>
        {row.practiceSummary?.practiceOnly ? <Badge variant="outline" size="sm">仅补题</Badge> : null}
      </span>
      {evidence ? <RapidPassMark evidence={evidence} /> : null}
      {row.studentId !== '' ? <span className="block font-mono text-xs text-fg-muted">{row.studentId}</span> : null}
    </>
  );
}

function renderGradeCell(column: GradeColumn, row: GradeRow, evidence?: RapidPassEvidence): ReactNode {
  const text = row.cells[column.key];
  if (typeof text !== 'string') throw new TypeError(`成绩单元格缺失：${column.key}`);
  if (column.key === 'student') return renderStudent(row, evidence);
  if (column.key === 'name' && evidence) return <>{text}<RapidPassMark evidence={evidence} /></>;
  if (column.matrix) return renderMatrixScore(column, row, text);
  if ((column.key === 'total' || column.key === 'penalty') && row.practiceSummary) return renderTotalWithPractice(row, text);
  const practice = row.practice?.[column.key];
  if (practice) return renderPracticePair(practice, null);
  if (text === DASH) return <span className="text-fg-subtle">{DASH}</span>;
  const tone = row.tones[column.key] ?? null;
  const toneClass = tone === 'success' ? 'text-success-fg' : tone === 'danger' ? 'text-danger-fg' : undefined;
  if (column.key === 'studentId') return <span className="font-mono text-xs">{text}</span>;
  if (column.key === 'group') return <span className="text-fg-muted">{text}</span>;
  if (column.key === 'progress') {
    const value = Number(text);
    if (!Number.isFinite(value)) throw new TypeError('进度不是数字');
    return <Progress value={value} size="sm" tone={value >= 100 ? 'success' : 'brand'} />;
  }
  if (column.align === 'center' || toneClass) {
    return <span className={cn(column.align === 'center' && 'tabular', toneClass)}>{text}</span>;
  }
  return text;
}

function practiceRowUid(key: string): number {
  if (!key.startsWith('user:')) throw new TypeError(`练习成绩行键无效：${key}`);
  const uid = Number(key.slice('user:'.length));
  if (!Number.isSafeInteger(uid)) throw new TypeError(`练习成绩行键无效：${key}`);
  return uid;
}

function practicePassPercent(count: number, people: number): number {
  if (people <= 0) return 0;
  return Math.round((count * 100) / people);
}

function practiceCompletedCount(membersByUid: Map<number, PracticeRosterMember>, key: string): number {
  const member = membersByUid.get(practiceRowUid(key));
  if (!member) throw new TypeError(`练习成绩缺少成员 ${key}`);
  return member.done;
}

function practiceSortDelta(left: GradeRow, right: GradeRow, key: string, membersByUid: Map<number, PracticeRosterMember>): number {
  if (key === 'done') return practiceCompletedCount(membersByUid, left.key) - practiceCompletedCount(membersByUid, right.key);
  if (key === 'studentId') return left.studentId.localeCompare(right.studentId, 'zh-CN', { numeric: true });
  throw new TypeError(`练习成绩不能按 ${key} 排序`);
}

function PracticePassPanel({
  members,
  problems,
}: {
  members: readonly PracticeRosterMember[];
  problems: readonly PracticePassProblem[];
}) {
  const counts = useMemo(() => practicePassCounts(members, problems), [members, problems]);
  const people = members.length;
  return (
    <Panel title="每题通过人数" description={`共 ${people} 人`}>
      <div className="flex flex-col gap-3">
        {counts.map((row, index) => {
          const percent = practicePassPercent(row.count, people);
          const name = row.title === '' ? row.label : `${row.label} ${DOT} ${row.title}`;
          return (
            <div key={`${row.pid}:${index}`} className="flex min-w-0 items-center gap-3">
              <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
              <div className="w-36 shrink-0">
                <Progress value={percent} size="sm" tone={people > 0 && row.count === people ? 'success' : 'brand'} />
              </div>
              <span className="w-12 shrink-0 text-right text-sm tabular">{row.count}</span>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

function GradesDataTableImpl({
  columns,
  rows,
  sort,
  onSort,
}: {
  columns: Column<GradeRow>[];
  rows: readonly GradeRow[];
  sort: SortState | undefined;
  onSort: ((sort: SortState) => void) | undefined;
}) {
  return (
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={gradeRowKey}
      sort={sort}
      onSort={onSort}
      mobile="scroll"
      stickyHeader
      empty={EMPTY_GRADES}
    />
  );
}

const GradesDataTable = memo(GradesDataTableImpl);

interface GradesProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
  exportFilter?: { current: GradeFilter | null };
}

function GradesTable({
  payload,
  grades,
  exportFilter,
}: {
  payload: TeachWorkbenchPayload;
  grades: ReadyGrades;
  exportFilter?: GradesProps['exportFilter'];
}) {
  const recordsBase = useBootstrap().urls.records;
  const { container } = payload;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const purpose = container.setPurpose ?? container.rule;
  const reviewUrl = caps.canViewRoster && (purpose === 'homework' || purpose === 'exam') && container.participationMode !== 'team'
    ? teachApi.rapidPasses(container.type, container.id) : null;
  const rapid = useRapidPassReview(reviewUrl);
  const [groupId, setGroupId] = useState('all');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [practiceSort, setPracticeSort] = useState<SortState | null>(null);
  const [page, setPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportingRef = useRef(false);
  const practiceSortable = payload.container.type === 'practice';
  const searchableRows = useMemo(
    () => grades.rows.map((row) => ({
      row,
      haystack: `${row.studentId}\n${row.name}\n${row.searchText}`.toLowerCase(),
    })),
    [grades.rows],
  );
  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase();
    const names = groupId === 'all' ? null
      : new Map(grades.groups.filter(({ id }) => id === groupId).map((group) => [group.id, group.name]));
    const matched: GradeRow[] = [];
    for (const entry of searchableRows) {
      if (needle !== '' && !entry.haystack.includes(needle)) continue;
      const row = names ? selectGradeGroups(entry.row, names) : entry.row;
      if (row) matched.push(row);
    }
    return matched;
  }, [searchableRows, grades.groups, groupId, deferredQuery]);
  const shown = useMemo(() => {
    if (!practiceSortable || grades.practice === null || practiceSort === null) return filtered;
    if (practiceSort.key !== 'done' && practiceSort.key !== 'studentId') return filtered;
    const membersByUid = grades.practice.membersByUid;
    const dir = practiceSort.dir;
    const key = practiceSort.key;
    return filtered
      .map((row, index) => ({ row, index }))
      .sort((left, right) => {
        const delta = practiceSortDelta(left.row, right.row, key, membersByUid);
        if (delta !== 0) return dir === 'asc' ? delta : -delta;
        return left.index - right.index;
      })
      .map(({ row }) => row);
  }, [filtered, grades.practice, practiceSort, practiceSortable]);
  useLayoutEffect(() => {
    if (!exportFilter) return;
    exportFilter.current = groupId === 'all' && !deferredQuery.trim() ? null : {
      groupId: groupId === 'all' ? null : groupId,
      keys: new Set(shown.map((row) => row.key)),
    };
    return () => { exportFilter.current = null; };
  }, [exportFilter, groupId, deferredQuery, shown]);
  const totalPages = Math.max(1, Math.ceil(shown.length / GRADES_PAGE_SIZE));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pagedRows = useMemo(
    () => (shown.length <= GRADES_PAGE_SIZE
      ? shown
      : shown.slice((safePage - 1) * GRADES_PAGE_SIZE, safePage * GRADES_PAGE_SIZE)),
    [shown, safePage],
  );
  const practice = grades.practice;
  const practiceMembers = useMemo(() => {
    if (practice === null) return null;
    return filtered.map((row) => {
      const member = practice.membersByUid.get(practiceRowUid(row.key));
      if (!member) throw new TypeError(`练习成绩缺少成员 ${row.key}`);
      return member;
    });
  }, [filtered, practice]);
  const hasExportOnlyPractice = useMemo(
    () => grades.columns.some((column) => column.exportOnly),
    [grades.columns],
  );
  const visibleColumns = useMemo(
    () => grades.columns.filter((column) => !column.exportOnly),
    [grades.columns],
  );
  const matrixStats = useMemo(() => {
    const stats = new Map<string, string>();
    for (const column of visibleColumns) {
      if (column.matrix) {
        const stat = matrixStat(shown, column.key, column.matrix.full);
        if (stat !== null) stats.set(column.key, stat);
      }
    }
    return stats;
  }, [visibleColumns, shown]);
  const rapidSignals = rapid.review?.signals;
  const containerType = payload.container.type;
  const containerId = payload.container.id;
  const columns = useMemo<Column<GradeRow>[]>(
    () => visibleColumns.map((column) => ({
      key: column.key,
      header: renderHeader(column, matrixStats.get(column.key) ?? null),
      align: column.align,
      headerClassName: column.key === 'student' ? PINNED_STUDENT_HEADER_CLASS : undefined,
      cellClassName: column.key === 'student' ? PINNED_STUDENT_CELL_CLASS : undefined,
      sortable: practiceSortable && (column.key === 'done' || column.key === 'studentId'),
      cell: (row) => {
        const content = renderGradeCell(column, row, rapidSignals?.get(row.key));
        if (containerType === 'practice' || !row.key.startsWith('user:')) return content;
        if (column.key !== 'student' && column.key !== 'total' && !column.key.startsWith('problem:')) return content;
        let href = participantRecordsUrl(recordsBase, containerId, row.key.slice(5), containerType);
        if (column.key.startsWith('problem:')) href += `&pid=${encodeURIComponent(column.key.slice(8))}`;
        return <a href={domainPath(href)} className="block hover:text-brand-fg hover:underline">{content}</a>;
      },
    })),
    [visibleColumns, matrixStats, practiceSortable, containerType, containerId, recordsBase, rapidSignals],
  );
  const groupOptions = useMemo(
    () => [
      { value: 'all', label: '全部用户组' },
      ...grades.groups.map((group) => ({ value: group.id, label: group.name })),
    ],
    [grades.groups],
  );
  const handleGroupChange = useCallback((nextGroupId: string) => {
    setGroupId(nextGroupId);
    setPage(1);
  }, []);
  const handlePracticeSort = useCallback((nextSort: SortState) => {
    setPracticeSort(nextSort);
    setPage(1);
  }, []);
  const manageHref = payload.container.links.manage?.trim() ? payload.container.links.manage : null;
  const boardHref = payload.container.links.scoreboard?.trim() ? payload.container.links.scoreboard : null;
  const showRescore = container.type === 'exam'
    && container.setCodePolicy == null
    && caps.canEditContent
    && Boolean(manageHref);
  const showBoard = container.type !== 'practice' && Boolean(boardHref);
  const showExcel = payload.container.type === 'homework' || payload.container.type === 'exam';

  async function exportTable(format: 'csv' | 'xlsx'): Promise<void> {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setExportError(null);
    try {
      const current = await loadGrades(payload, { forExport: true });
      if (current.truncated) throw new Error('名单已截断，无法导出完整成绩。');
      const byKey = new Map(current.rows.map((row) => [row.key, row]));
      const names = groupId === 'all' ? null
        : new Map(current.groups.filter(({ id }) => id === groupId).map((group) => [group.id, group.name]));
      const rows = shown.map(({ key }) => {
        const row = byKey.get(key);
        const selected = row && names ? selectGradeGroups(row, names) : row;
        if (!selected) throw new Error('成绩名单已变化，请重新核对。');
        return selected;
      });
      if (format === 'csv') {
        downloadCsv(`${payload.container.title}-成绩.csv`, gradesCsv(current.columns, rows));
        return;
      }
      const sheet = gradesSheet(payload.container.title, current.columns, rows);
      const blob = await buildXlsx([sheet]);
      downloadBlob(`${payload.container.title}-成绩.xlsx`, blob);
    } catch (error: unknown) {
      console.error('teach grades export failed', { type: payload.container.type, id: payload.container.id, format, error });
      setExportError(exportFailure(error));
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {reviewUrl ? <RapidPassControls state={rapid} canEdit={caps.canEditContent} /> : null}
      {grades.truncated ? <Alert tone="warning">名单已截断，下面不是全部学生。</Alert> : null}
      {exportError !== null ? <Alert tone="danger">{exportError}</Alert> : null}
      <Toolbar
        end={(
          <>
            {showRescore && manageHref ? <ActionLink href={manageHref}>批量改分</ActionLink> : null}
            {showBoard && boardHref ? (
              <ActionLink href={boardHref}>
                <Trophy />
                查看排行榜
              </ActionLink>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              disabled={exporting}
              onClick={() => { void exportTable('csv'); }}
            >
              <Download />
              导出 CSV
            </Button>
            {showExcel ? (
              <Button
                type="button"
                variant="secondary"
                loading={exporting}
                title="导出成绩页当前列。逐题明细请使用顶部的「导出」。"
                onClick={() => {
                  void exportTable('xlsx');
                }}
              >
                <FileSpreadsheet />
                导出 Excel
              </Button>
            ) : null}
          </>
        )}
      >
        <SimpleSelect
          ariaLabel="用户组"
          className="w-48"
          value={groupId}
          onValueChange={handleGroupChange}
          options={groupOptions}
        />
        <SearchInput
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(1);
          }}
          placeholder="学号或姓名"
          aria-label="学号或姓名"
          className="w-64"
        />
      </Toolbar>
      <Panel
        flush
        footer={totalPages > 1 ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-fg-subtle">
              {hasExportOnlyPractice
                ? `${filtered.length} 人 ${DOT} 编程题显示赛时成绩/补题成绩（导出含补题明细）`
                : `${filtered.length} 人`}
            </p>
            <div className="flex items-center gap-2 text-sm text-fg-subtle">
              <span className="tabular">{`第 ${safePage} / ${totalPages} 页`}</span>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={safePage <= 1}
                onClick={() => setPage((current) => Math.max(1, current - 1))}
              >
                上一页
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={safePage >= totalPages}
                onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              >
                下一页
              </Button>
            </div>
          </div>
        ) : (
          <p className="text-sm text-fg-subtle">
            {hasExportOnlyPractice
              ? `${filtered.length} 人 ${DOT} 编程题显示赛时成绩/补题成绩（导出含补题明细）`
              : `${filtered.length} 人`}
          </p>
        )}
      >
        <GradesDataTable
          columns={columns}
          rows={pagedRows}
          sort={practiceSort ?? undefined}
          onSort={practiceSortable ? handlePracticeSort : undefined}
        />
      </Panel>
      {practice !== null && practiceMembers !== null ? (
        <PracticePassPanel members={practiceMembers} problems={practice.problems} />
      ) : null}
    </div>
  );
}

function GradeResults({ payload, exportFilter }: GradesProps) {
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<GradesPhase>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setPhase({ kind: 'loading' });
    loadGrades(payload).then((grades) => {
      if (!cancelled) setPhase({ kind: 'ready', ...grades });
    }).catch((error: unknown) => {
      console.error('teach grades load failed', { type: payload.container.type, id: payload.container.id, error });
      if (!cancelled) setPhase({ kind: 'error', message: messageOf(error) });
    });
    return () => {
      cancelled = true;
    };
  }, [attempt, payload]);

  if (phase.kind === 'error') {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert tone="danger">{phase.message}</Alert>
        <Button type="button" variant="secondary" onClick={() => setAttempt((current) => current + 1)}>重试</Button>
      </div>
    );
  }
  if (phase.kind !== 'ready') return <p className="text-sm text-fg-muted">正在读取成绩…</p>;
  return <GradesTable payload={payload} grades={phase} exportFilter={exportFilter} />;
}

export function GradesTab(props: GradesProps) {
  const caps = effectiveTeachCapabilities(props.payload.capabilities);
  const canViewResults = caps.canViewGrades || (props.payload.container.type === 'practice' && caps.canViewRoster);
  const grading = caps.canGrade && props.payload.container.links.grading
    ? domainPath(props.payload.container.links.grading)
    : null;
  const [view, setView] = useState<'results' | 'grading'>(() => (!canViewResults && grading ? 'grading' : 'results'));
  const activeView = !canViewResults && grading ? 'grading' : view;
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {canViewResults && grading ? (
        <MiniTabs
          aria-label="成绩与批改"
          value={activeView}
          onValueChange={setView}
          items={[{ value: 'results', label: '成绩' }, { value: 'grading', label: '批改' }]}
        />
      ) : null}
      {activeView === 'grading' && grading
        ? <ManualGradingPanel endpoint={grading} />
        : canViewResults
          ? <GradeResults {...props} />
          : null}
    </div>
  );
}
