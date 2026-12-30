import { type ReactNode, useState } from 'react';
import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts';
import { Download, LineChart as LineChartIcon, Search } from 'lucide-react';
import { AdminPage } from '@/components/admin/admin-page';
import { StatsGroupFields } from '@/components/stats-group-filter';
import { Button } from '@/components/ui/button';
import { EChart } from '@/components/ui/echart';
import type { KryptonEChartsOption } from '@/components/ui/echart';
import { Stat } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBootstrap } from '@/lib/bootstrap';
import { cn } from '@/lib/cn';
import { domainPath } from '@/lib/domain-path';
import { PRIV } from '@/lib/perms';

interface SelectorDoc {
  docId: string;
  title: string;
  rule?: string;
}

interface ProblemSummary {
  docId: number;
  pid?: string;
  title: string;
}

interface ContestStats {
  total: number;
  accepted: number;
  participants: number;
  passRate?: number | null;
  submitsPerParticipant?: number;
  byProblem: Array<{ pid: number; total: number; accepted: number }>;
  byHour: Array<{ hour: string; count: number; accepted?: number }>;
  byLanguage: Array<{ language: string; count: number }>;
}

interface TrainingStats {
  enrollmentCount: number;
  problemCount: number;
  averageProgress?: number;
  medianProgress?: number;
  byProblem: Array<{ pid: number; completed: number }>;
  progressDistribution: Array<{ label: string; count: number }>;
  members: Array<{
    uid: number;
    uname: string;
    studentId?: string;
    realName?: string;
    done: number;
    total: number;
    progress: number;
  }>;
}

type StatsView = 'homework' | 'contest' | 'training' | 'user' | 'group' | 'dashboard' | 'problem';

interface UserStats {
  total: number;
  accepted: number;
  activeDays: number;
  byDay: Array<{ day: string; total: number; accepted: number }>;
  student: { studentId?: string; realName?: string } | null;
  contests: SelectorDoc[];
  trainings: SelectorDoc[];
}

interface GroupStatsRow {
  id: string;
  name: string;
  memberCount: number;
  activeMembers: number;
  averageSubmissions: number;
  averageAccepted: number;
}

interface DashboardStats {
  total: number;
  accepted: number;
  participants: number;
  byDay: Array<{ day: string; total: number; accepted: number; activeUsers: number }>;
}

interface ProblemStats {
  selectedTag: string;
  difficulty: Array<{
    pid: number;
    displayId: string;
    title: string;
    total: number;
    accepted: number;
    wrongAnswer: number;
    timeLimit: number;
    compileError: number;
    passRate: number | null;
  }>;
  errors: { wrongAnswer: number; timeLimit: number; compileError: number };
}

interface AdminStatsData {
  view: StatsView;
  contests: SelectorDoc[];
  homeworks?: SelectorDoc[];
  trainings: SelectorDoc[];
  selectedContest: (SelectorDoc & { pids: number[] }) | null;
  selectedTraining: (SelectorDoc & { dag: unknown[] }) | null;
  stats: ContestStats | TrainingStats | UserStats | GroupStatsRow[] | DashboardStats | ProblemStats | null;
  problems: ProblemSummary[];
  groups: Array<{ _id: string; name: string; archivedAt?: string }>;
  userSearchResults: Array<{ _id: number; uname: string }>;
  selectedUser: { uid: number; uname: string } | null;
  q: string;
  groupIds: string[];
  groupMemberCount: number | null;
  range: 0 | 7 | 30 | 90;
  from?: string;
  to?: string;
  tag: string;
  maxTimeMs: number;
}

function statsFilterHref(data: AdminStatsData, target: string) {
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin;
  const url = new URL(target, origin);
  url.searchParams.set('range', String(data.range));
  if (data.from) url.searchParams.set('from', data.from);
  if (data.to) url.searchParams.set('to', data.to);
  return domainPath(`${url.pathname}${url.search}`);
}

function StatsTimeHidden({ data }: { data: AdminStatsData }) {
  return <>
    <input type="hidden" name="range" value={data.range} />
    <input type="hidden" name="from" value={data.from || ''} />
    <input type="hidden" name="to" value={data.to || ''} />
  </>;
}

function StatsTimeFilter({ data }: { data: AdminStatsData }) {
  const [choice, setChoice] = useState(data.from || data.to ? 'custom' : String(data.range));
  const custom = choice === 'custom';
  return (
    <form method="get" action={domainPath('/admin/stats')} className="my-5 flex flex-wrap items-end gap-3">
      {Object.entries({ view: data.view, contestId: data.selectedContest?.docId, trainingId: data.selectedTraining?.docId, uid: data.selectedUser?.uid, q: data.q, groupIds: data.groupIds.join(','), tag: data.tag }).map(([name, value]) => value != null ? <input key={name} type="hidden" name={name} value={value} /> : null)}
      <input type="hidden" name="range" value={custom ? '0' : choice} />
      <FormField label="统计时间">
        <SimpleSelect
          ariaLabel="统计时间"
          value={choice}
          onValueChange={setChoice}
          options={[
          { value: '0', label: '全部时间' }, { value: '7', label: '近 7 天' }, { value: '30', label: '近 30 天' }, { value: '90', label: '近 90 天' }, { value: 'custom', label: '自定义时间' },
        ]} />
      </FormField>
      {custom ? <>
        <FormField label="开始日期（北京时间）" htmlFor="stats-from"><Input id="stats-from" type="date" name="from" required defaultValue={data.from || ''} /></FormField>
        <FormField label="结束日期（含当天）" htmlFor="stats-to"><Input id="stats-to" type="date" name="to" required defaultValue={data.to || ''} /></FormField>
      </> : null}
      <Button type="submit" variant="primary">应用时间筛选</Button>
    </form>
  );
}

type CsvCell = string | number | null | undefined;
type CartesianSeries = BarSeriesOption | LineSeriesOption;

const FOCUS_RING = 'outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring';

function csvCell(value: CsvCell) {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: CsvCell[][]) {
  const content = [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([`\uFEFF${content}`], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function CsvButton({
  filename,
  headers,
  rows,
  disabled = false,
}: {
  filename: string;
  headers: string[];
  rows: CsvCell[][];
  disabled?: boolean;
}) {
  return (
    <Button type="button" variant="secondary" disabled={disabled} onClick={() => downloadCsv(filename, headers, rows)}>
      <Download />
      导出 CSV
    </Button>
  );
}

function formatRatio(numerator: number, denominator: number): string {
  if (!denominator) return '—';
  return `${((numerator / denominator) * 100).toFixed(1)}%`;
}

function formatPercent(value: number | null | undefined, asRatio = false): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${(asRatio ? value * 100 : value).toFixed(1)}%`;
}

function formatFixed(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

function mean(values: number[]): number | null {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function truncateLabel(value: string): string {
  return value.length > 14 ? `${value.slice(0, 14)}…` : value;
}

function cartesianOption({
  labels,
  series,
  dualY = false,
  boundaryGap,
}: {
  labels: string[];
  series: CartesianSeries[];
  dualY?: boolean;
  boundaryGap?: boolean;
}): KryptonEChartsOption {
  return {
    animationDuration: 280,
    tooltip: { trigger: 'axis', confine: true },
    legend: { top: 0, icon: 'circle', itemWidth: 8, itemHeight: 8 },
    grid: { left: 8, right: 8, top: 40, bottom: 8, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: boundaryGap ?? !dualY,
      axisLabel: { hideOverlap: true, formatter: truncateLabel },
    },
    yAxis: dualY
      ? [
          { type: 'value', minInterval: 1, splitLine: { lineStyle: { type: 'dashed', opacity: 0.45 } } },
          { type: 'value', minInterval: 1, splitLine: { show: false } },
        ]
      : { type: 'value', minInterval: 1, splitLine: { lineStyle: { type: 'dashed', opacity: 0.45 } } },
    series,
  };
}

function pieOption(rows: Array<{ name: string; value: number }>): KryptonEChartsOption {
  return {
    animationDuration: 280,
    tooltip: { trigger: 'item', confine: true, formatter: '{b}: {c} ({d}%)' },
    legend: { bottom: 0, icon: 'circle', itemWidth: 8, itemHeight: 8 },
    series: [
      {
        type: 'pie',
        radius: ['46%', '70%'],
        center: ['50%', '46%'],
        avoidLabelOverlap: true,
        itemStyle: { borderRadius: 6, borderColor: 'transparent', borderWidth: 2 },
        label: { formatter: '{b}\n{d}%' },
        data: rows,
      },
    ],
  };
}

function lineSeries(name: string, data: number[], extra?: Pick<LineSeriesOption, 'areaStyle' | 'yAxisIndex'>): LineSeriesOption {
  return {
    name,
    type: 'line',
    smooth: true,
    showSymbol: false,
    data,
    ...extra,
  };
}

function barSeries(name: string, data: number[]): BarSeriesOption {
  return { name, type: 'bar', barMaxWidth: 22, data };
}

function StatsMetric({
  label,
  value,
  detail,
  className,
}: {
  label: string;
  value: number | string;
  detail?: string;
  className?: string;
}) {
  return (
    <div className={cn('h-full w-full min-w-0 shadow-none', className)}>
      <Stat label={label} value={value} hint={detail} />
    </div>
  );
}

function KpiGrid({ children }: { children: ReactNode }) {
  return (
    <Panel>
      <div className="grid w-full min-w-0 grid-cols-12 gap-4 lg:grid-cols-12">{children}</div>
    </Panel>
  );
}

function kpiSpan(count: number): string {
  return count % 4 === 0 ? 'col-span-12 sm:col-span-3' : 'col-span-12 sm:col-span-4';
}

function StatsChart({
  title,
  empty,
  emptyLabel,
  option,
  className,
}: {
  title: ReactNode;
  empty: boolean;
  emptyLabel: string;
  option: KryptonEChartsOption;
  className?: string;
}) {
  return (
    <Panel title={title} className={cn('w-full min-w-0', className)}>
      {empty ? (
        <p className="py-10 text-center text-sm text-fg-muted">{emptyLabel}</p>
      ) : (
        <EChart option={option} />
      )}
    </Panel>
  );
}

function problemLabel(problemById: Map<number, ProblemSummary>, pid: number): string {
  const problem = problemById.get(pid);
  return `${problem?.pid || `#${pid}`} ${problem?.title || ''}`.trim();
}

function Selector({ docs, selectedId, data }: { docs: SelectorDoc[]; selectedId?: string; data: AdminStatsData }) {
  return (
    <form method="get" action={domainPath('/admin/stats')} className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-end">
      <StatsTimeHidden data={data} />
      <input type="hidden" name="view" value="training" />
      <div className="min-w-0 flex-1 space-y-1.5">
        <label className="text-xs text-fg-subtle" htmlFor="stats-trainingId">
          选择题集
        </label>
        <SimpleSelect
          id="stats-trainingId"
          name="trainingId"
          defaultValue={selectedId || ''}
          options={docs.map((doc) => ({ value: String(doc.docId), label: doc.title }))}
          placeholder={docs.length ? '请选择' : '暂无可统计项目'}
          className="min-w-0 [&>span]:min-w-0"
        />
      </div>
      <Button type="submit" variant="primary" disabled={!docs.length}>
        查看
      </Button>
    </form>
  );
}

function ContestView({ data }: { data: AdminStatsData }) {
  const stats = data.stats as ContestStats | null;
  const isHomework = data.view === 'homework';
  const options = isHomework ? data.homeworks || [] : data.contests;
  const problemById = new Map(data.problems.map((problem) => [problem.docId, problem]));
  const csvRows: CsvCell[][] = stats
    ? stats.byProblem.map((row) => {
        const problem = problemById.get(row.pid);
        return [problem?.pid || `#${row.pid}`, problem?.title, row.total, row.accepted, formatRatio(row.accepted, row.total)];
      })
    : [];
  const passRate = stats && stats.total ? (stats.passRate ?? stats.accepted / stats.total) : null;
  const submitsPerParticipant = stats && stats.participants ? (stats.submitsPerParticipant ?? stats.total / stats.participants) : null;
  const hourAccepted = Boolean(stats?.byHour.some((row) => typeof row.accepted === 'number'));
  const kpiClass = kpiSpan(5);

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex w-full min-w-0 flex-col gap-2 lg:flex-row lg:items-end">
        <form method="get" action={domainPath('/admin/stats')} className="flex min-w-0 flex-1 flex-col gap-3">
          <StatsTimeHidden data={data} />
          <input type="hidden" name="view" value={data.view} />
          <div className="grid w-full min-w-0 gap-3 lg:grid-cols-2 lg:items-end">
            <div className="min-w-0 space-y-1.5">
              <label className="text-xs text-fg-subtle" htmlFor="stats-contestId">
                {isHomework ? '选择作业' : '选择比赛'}
              </label>
              <SimpleSelect
                id="stats-contestId"
                name="contestId"
                defaultValue={data.selectedContest?.docId || ''}
                options={options.map((doc) => ({ value: String(doc.docId), label: doc.title }))}
                placeholder={options.length ? '请选择' : '暂无可统计项目'}
                className="min-w-0 [&>span]:min-w-0"
              />
            </div>
            <StatsGroupFields
              groups={data.groups || []}
              selectedIds={data.groupIds || []}
              hint="不选则统计全部提交。选择后只统计这些用户组里已绑定学生的提交。"
            />
          </div>
          <div>
            <Button type="submit" variant="primary" disabled={!options.length}>
              查看
            </Button>
          </div>
        </form>
        <CsvButton filename={isHomework ? '作业统计.csv' : '比赛统计.csv'} headers={['题号', '题目', '提交', 'AC', '通过率']} rows={csvRows} disabled={!stats} />
      </div>
      {typeof data.groupMemberCount === 'number' ? (
        <p className="text-sm text-fg-muted">已按所选用户组过滤，共 {data.groupMemberCount} 名已绑定学生。</p>
      ) : null}
      {!stats || !data.selectedContest ? (
        <Panel className="w-full min-w-0">
          <EmptyState compact title="暂无比赛可统计" />
        </Panel>
      ) : (
        <>
          <KpiGrid>
            <StatsMetric className={kpiClass} label="总提交" value={stats.total} />
            <StatsMetric className={kpiClass} label="AC 提交" value={stats.accepted} detail={stats.total ? `通过率 ${formatRatio(stats.accepted, stats.total)}` : '通过率 —'} />
            <StatsMetric className={kpiClass} label="参赛人数" value={stats.participants} />
            <StatsMetric className={kpiClass} label="通过率" value={formatPercent(passRate, true)} />
            <StatsMetric className={kpiClass} label="人均提交" value={formatFixed(submitsPerParticipant)} />
          </KpiGrid>
          <div className="grid w-full min-w-0 grid-cols-12 gap-4 lg:grid-cols-12">
            <StatsChart
              className="col-span-12 lg:col-span-8"
              title="每题通过分布"
              empty={!stats.byProblem.length}
              emptyLabel="暂无"
              option={cartesianOption({
                labels: stats.byProblem.map((row) => problemLabel(problemById, row.pid)),
                series: [barSeries('提交', stats.byProblem.map((row) => row.total)), barSeries('AC', stats.byProblem.map((row) => row.accepted))],
              })}
            />
            <StatsChart
              className="col-span-12 lg:col-span-4"
              title="语言分布"
              empty={!stats.byLanguage.some((row) => row.count > 0)}
              emptyLabel="暂无"
              option={pieOption(stats.byLanguage.map((row) => ({ name: row.language, value: row.count })))}
            />
            <StatsChart
              className="col-span-12"
              title={
                <span className="inline-flex items-center gap-2">
                  <LineChartIcon className="size-4" />
                  按小时提交曲线
                </span>
              }
              empty={!stats.byHour.length}
              emptyLabel="暂无曲线数据"
              option={cartesianOption({
                labels: stats.byHour.map((row) => row.hour.replace('T', ' ')),
                dualY: false,
                boundaryGap: false,
                series: [
                  lineSeries('提交', stats.byHour.map((row) => row.count), { areaStyle: { opacity: 0.08 } }),
                  ...(hourAccepted
                    ? [lineSeries('AC 提交', stats.byHour.map((row) => row.accepted ?? 0))]
                    : []),
                ],
              })}
            />
          </div>
        </>
      )}
    </div>
  );
}

function TrainingView({ data }: { data: AdminStatsData }) {
  const stats = data.stats as TrainingStats | null;
  const problemById = new Map(data.problems.map((problem) => [problem.docId, problem]));
  const csvRows: CsvCell[][] = stats
    ? stats.members.map((member) => [member.uid, member.uname, member.realName, member.studentId, member.done, member.total, `${member.progress}%`])
    : [];
  const progressValues = stats?.members.map((member) => member.progress) ?? [];
  const averageProgress = progressValues.length ? (stats?.averageProgress ?? mean(progressValues)) : null;
  const medianProgress = progressValues.length ? (stats?.medianProgress ?? median(progressValues)) : null;
  const completedAll = stats ? stats.members.filter((member) => member.progress === 100).length : 0;
  const kpiClass = kpiSpan(5);

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex w-full min-w-0 flex-col gap-2 lg:flex-row lg:items-end">
        <div className="min-w-0 flex-1">
          <Selector data={data} docs={data.trainings} selectedId={data.selectedTraining?.docId} />
        </div>
        <CsvButton filename="题集成员进度.csv" headers={['UID', '用户名', '姓名', '学号', '完成', '总题数', '完成率']} rows={csvRows} disabled={!stats} />
      </div>
      {!stats || !data.selectedTraining ? (
        <Panel className="w-full min-w-0">
          <EmptyState compact title="暂无题集可统计" />
        </Panel>
      ) : (
        <>
          <KpiGrid>
            <StatsMetric className={kpiClass} label="报名人数" value={stats.enrollmentCount} />
            <StatsMetric className={kpiClass} label="题目数" value={stats.problemCount} />
            <StatsMetric
              className={kpiClass}
              label="全部完成"
              value={completedAll}
              detail={stats.enrollmentCount ? formatRatio(completedAll, stats.enrollmentCount) : '—'}
            />
            <StatsMetric className={kpiClass} label="平均完成率" value={formatPercent(averageProgress)} />
            <StatsMetric className={kpiClass} label="中位完成率" value={formatPercent(medianProgress)} />
          </KpiGrid>
          <div className="grid w-full min-w-0 grid-cols-12 gap-4 lg:grid-cols-12">
            <StatsChart
              className="col-span-12 lg:col-span-8"
              title="每题完成人数"
              empty={!stats.byProblem.length}
              emptyLabel="暂无"
              option={cartesianOption({
                labels: stats.byProblem.map((row) => problemLabel(problemById, row.pid)),
                series: [barSeries('完成人数', stats.byProblem.map((row) => row.completed))],
              })}
            />
            <StatsChart
              className="col-span-12 lg:col-span-4"
              title="完成率分布"
              empty={!stats.progressDistribution.some((row) => row.count > 0)}
              emptyLabel="暂无"
              option={cartesianOption({
                labels: stats.progressDistribution.map((row) => row.label),
                series: [barSeries('人数', stats.progressDistribution.map((row) => row.count))],
              })}
            />
          </div>
          <Panel title="成员进度榜" flush className="w-full min-w-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">成员</TableHead>
                    <TableHead>学号</TableHead>
                    <TableHead className="text-right">完成题数</TableHead>
                    <TableHead className="pr-5 text-right">完成率</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stats.members.map((member) => (
                    <TableRow key={member.uid}>
                      <TableCell className="min-w-0 pl-5">
                        <p className="truncate text-sm font-medium">{member.realName || member.uname}</p>
                        <p className="truncate text-2xs text-fg-subtle">
                          {member.uname} · UID {member.uid}
                        </p>
                      </TableCell>
                      <TableCell className="font-mono text-xs">{member.studentId || '—'}</TableCell>
                      <TableCell className="text-right font-mono text-sm tabular">
                        {member.done}/{member.total}
                      </TableCell>
                      <TableCell className="pr-5 text-right font-mono text-sm tabular">{member.progress}%</TableCell>
                    </TableRow>
                  ))}
                  {!stats.members.length ? (
                    <TableRow>
                      <TableCell colSpan={4} className="py-10 text-center text-sm text-fg-muted">
                        暂无报名成员
                      </TableCell>
                    </TableRow>
                  ) : null}
                </TableBody>
              </Table>
          </Panel>
        </>
      )}
    </div>
  );
}

function UserView({ data }: { data: AdminStatsData }) {
  const stats = data.stats as UserStats | null;
  const kpiClass = kpiSpan(6);

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex w-full min-w-0 flex-col gap-2 lg:flex-row lg:items-end">
        <form method="get" action={domainPath('/admin/stats')} className="flex min-w-0 flex-1 gap-2">
          <StatsTimeHidden data={data} />
          <input type="hidden" name="view" value="user" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <label className="text-xs text-fg-subtle" htmlFor="stats-user-query">
              搜索用户名或显示名
            </label>
            <Input id="stats-user-query" name="q" defaultValue={data.q} placeholder="输入前缀搜索" />
          </div>
          <Button type="submit" variant="primary" className="self-end">
            <Search />
            搜索
          </Button>
        </form>
        <CsvButton
          filename="用户提交统计.csv"
          headers={['日期', '提交', 'AC']}
          rows={stats?.byDay.map((row) => [row.day, row.total, row.accepted]) || []}
          disabled={!stats}
        />
      </div>

      {data.q && !data.selectedUser ? (
        <Panel title="搜索结果" className="w-full min-w-0">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {data.userSearchResults.map((user) => (
              <a
                key={user._id}
                href={statsFilterHref(data, `/admin/stats?view=user&uid=${user._id}&q=${encodeURIComponent(data.q)}`)}
                className={cn('min-w-0 rounded-lg border border-line px-3 py-2 text-sm hover:bg-surface-hover', FOCUS_RING)}
              >
                <p className="truncate font-medium">{user.uname}</p>
                <p className="text-xs text-fg-subtle">UID {user._id}</p>
              </a>
            ))}
            {!data.userSearchResults.length ? <p className="text-sm text-fg-muted">没有匹配用户</p> : null}
          </div>
        </Panel>
      ) : null}

      {stats && data.selectedUser ? (
        <>
          <Panel className="w-full min-w-0">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="truncate font-semibold">{stats.student?.realName || data.selectedUser.uname}</p>
                <p className="truncate text-xs text-fg-subtle">
                  {data.selectedUser.uname} · UID {data.selectedUser.uid}
                  {stats.student?.studentId ? ` · ${stats.student.studentId}` : ''}
                </p>
              </div>
              <a href={domainPath(`/user/${data.selectedUser.uid}`)} className={cn('shrink-0 rounded-sm text-sm text-brand-fg hover:underline', FOCUS_RING)}>
                查看用户主页
              </a>
            </div>
          </Panel>
          <KpiGrid>
            <StatsMetric className={kpiClass} label="总提交" value={stats.total} />
            <StatsMetric className={kpiClass} label="AC 提交" value={stats.accepted} />
            <StatsMetric className={kpiClass} label="通过率" value={formatRatio(stats.accepted, stats.total)} />
            <StatsMetric className={kpiClass} label="活跃天数" value={stats.activeDays} />
            <StatsMetric className={kpiClass} label="累计参加比赛" value={stats.contests.length} />
            <StatsMetric className={kpiClass} label="累计参加题集" value={stats.trainings.length} />
          </KpiGrid>
          <StatsChart
            title="所选时间内提交曲线"
            empty={!stats.byDay.length}
            emptyLabel="暂无曲线数据"
            option={cartesianOption({
              labels: stats.byDay.map((row) => row.day),
              boundaryGap: false,
              series: [
                lineSeries('提交', stats.byDay.map((row) => row.total), { areaStyle: { opacity: 0.08 } }),
                lineSeries('AC', stats.byDay.map((row) => row.accepted)),
              ],
            })}
          />
          <div className="grid w-full min-w-0 gap-4 lg:grid-cols-2">
            <Panel title="参加的比赛" className="w-full min-w-0">
              <div className="flex flex-col gap-2">
                {stats.contests.map((item) => (
                  <a key={item.docId} className={cn('block min-w-0 truncate rounded-sm text-sm text-brand-fg hover:underline', FOCUS_RING)} href={domainPath(`/contest/${item.docId}`)}>
                    {item.title}
                  </a>
                ))}
                {!stats.contests.length ? <p className="text-sm text-fg-muted">暂无</p> : null}
              </div>
            </Panel>
            <Panel title="参加的题集" className="w-full min-w-0">
              <div className="flex flex-col gap-2">
                {stats.trainings.map((item) => (
                  <a key={item.docId} className={cn('block min-w-0 truncate rounded-sm text-sm text-brand-fg hover:underline', FOCUS_RING)} href={domainPath(`/problem-sets/${item.docId}`)}>
                    {item.title}
                  </a>
                ))}
                {!stats.trainings.length ? <p className="text-sm text-fg-muted">暂无</p> : null}
              </div>
            </Panel>
          </div>
        </>
      ) : null}

      {!data.q && !data.selectedUser ? (
        <Panel className="w-full min-w-0">
          <EmptyState compact title="搜索并选择用户后查看统计" />
        </Panel>
      ) : null}
    </div>
  );
}

function GroupView({ data }: { data: AdminStatsData }) {
  const [selected, setSelected] = useState<string[]>(data.groupIds || []);
  const stats = data.stats as GroupStatsRow[] | null;

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex w-full min-w-0 flex-col gap-2 lg:flex-row lg:items-end">
        <form method="get" action={domainPath('/admin/stats')} className="min-w-0 flex-1 space-y-3">
          <StatsTimeHidden data={data} />
          <input type="hidden" name="view" value="group" />
          <input type="hidden" name="groupIds" value={selected.join(',')} />
          <div>
            <p className="text-xs text-fg-subtle">选择班级组（可多选）</p>
            <div className="mt-2 flex min-w-0 flex-wrap gap-2">
              {data.groups.map((group) => {
                const active = selected.includes(group._id);
                return (
                  <Button
                    key={group._id}
                    type="button"
                    size="sm"
                    variant={active ? 'soft' : 'secondary'}
                    aria-pressed={active}
                    className="max-w-full min-w-0 shrink"
                    title={`${group.name}${group.archivedAt ? '（已归档）' : ''}`}
                    onClick={() => setSelected((current) => (active ? current.filter((id) => id !== group._id) : [...current, group._id]))}
                  >
                    <span className="min-w-0 truncate">
                      {group.name}
                      {group.archivedAt ? '（已归档）' : ''}
                    </span>
                  </Button>
                );
              })}
              {!data.groups.length ? <p className="text-sm text-fg-muted">暂无班级组</p> : null}
            </div>
          </div>
          <Button type="submit" variant="primary" disabled={!selected.length}>
            比较所选班级
          </Button>
        </form>
        <CsvButton
          filename="班级组对比.csv"
          headers={['班级组', '绑定成员', '活跃成员', '人均提交', '人均AC']}
          rows={stats?.map((row) => [row.name, row.memberCount, row.activeMembers, row.averageSubmissions.toFixed(1), row.averageAccepted.toFixed(1)]) || []}
          disabled={!stats?.length}
        />
      </div>
      {stats ? (
        <div className="grid w-full min-w-0 grid-cols-12 gap-4 lg:grid-cols-12">
          <Panel flush className="col-span-12 min-w-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-5">班级组</TableHead>
                    <TableHead className="text-right">绑定成员</TableHead>
                    <TableHead className="text-right">活跃成员</TableHead>
                    <TableHead className="text-right">人均提交</TableHead>
                    <TableHead className="text-right">人均 AC</TableHead>
                    <TableHead className="pr-5 text-right">通过率</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {stats.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="min-w-0 pl-5 font-medium"><span className="block truncate">{row.name}</span></TableCell>
                      <TableCell className="text-right tabular">{row.memberCount}</TableCell>
                      <TableCell className="text-right tabular">{row.activeMembers}</TableCell>
                      <TableCell className="text-right tabular">{row.averageSubmissions.toFixed(1)}</TableCell>
                      <TableCell className="text-right tabular">{row.averageAccepted.toFixed(1)}</TableCell>
                      <TableCell className="pr-5 text-right tabular">{formatRatio(row.averageAccepted, row.averageSubmissions)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
          </Panel>
          <StatsChart
            className="col-span-12"
            title="班级组对比"
            empty={!stats.length}
            emptyLabel="暂无"
            option={cartesianOption({
              labels: stats.map((row) => row.name),
              series: [
                barSeries('人均提交', stats.map((row) => row.averageSubmissions)),
                barSeries('人均AC', stats.map((row) => row.averageAccepted)),
              ],
            })}
          />
        </div>
      ) : (
        <Panel className="w-full min-w-0">
          <EmptyState compact title="选择班级组后生成对比" />
        </Panel>
      )}
    </div>
  );
}

function DashboardView({ data }: { data: AdminStatsData }) {
  const stats = data.stats as DashboardStats;
  const kpiClass = kpiSpan(3);

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <CsvButton
          filename="全站提交统计.csv"
          headers={['日期', '提交', 'AC', '活跃用户']}
          rows={stats.byDay.map((row) => [row.day, row.total, row.accepted, row.activeUsers])}
        />
      </div>
      <KpiGrid>
        <StatsMetric className={kpiClass} label="全站总提交" value={stats.total} />
        <StatsMetric
          className={kpiClass}
          label="全站 AC 提交"
          value={stats.accepted}
          detail={stats.total ? `通过率 ${formatRatio(stats.accepted, stats.total)}` : '通过率 —'}
        />
        <StatsMetric className={kpiClass} label="有提交用户" value={stats.participants} />
      </KpiGrid>
      <StatsChart
        title="提交、AC 与日活跃用户"
        empty={!stats.byDay.length}
        emptyLabel="暂无曲线数据"
        option={cartesianOption({
          labels: stats.byDay.map((row) => row.day),
          dualY: true,
          boundaryGap: false,
          series: [
            lineSeries('提交', stats.byDay.map((row) => row.total), { areaStyle: { opacity: 0.08 } }),
            lineSeries('AC', stats.byDay.map((row) => row.accepted)),
            lineSeries('日活跃用户', stats.byDay.map((row) => row.activeUsers), { yAxisIndex: 1 }),
          ],
        })}
      />
    </div>
  );
}

function ProblemView({ data }: { data: AdminStatsData }) {
  const stats = data.stats as ProblemStats;
  const errorRows = [
    { name: 'WA', value: stats.errors.wrongAnswer },
    { name: 'TLE', value: stats.errors.timeLimit },
    { name: 'CE', value: stats.errors.compileError },
  ];

  return (
    <div className="w-full min-w-0 space-y-5">
      <div className="flex w-full min-w-0 flex-col gap-2 lg:flex-row lg:items-end">
        <form method="get" action={domainPath('/admin/stats')} className="flex min-w-0 flex-1 gap-2">
          <StatsTimeHidden data={data} />
          <input type="hidden" name="view" value="problem" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <label className="text-xs text-fg-subtle" htmlFor="stats-problem-tag">
              标签（留空为全站）
            </label>
            <Input id="stats-problem-tag" name="tag" defaultValue={data.tag} placeholder="例如：动态规划" />
          </div>
          <Button type="submit" variant="primary" className="self-end">
            筛选
          </Button>
        </form>
        <CsvButton
          filename="题目难度统计.csv"
          headers={['题号', '题目', '提交', 'AC', '通过率', 'WA', 'TLE', 'CE']}
          rows={stats.difficulty.map((row) => [
            row.displayId,
            row.title,
            row.total,
            row.accepted,
            row.passRate === null ? '—' : `${(row.passRate * 100).toFixed(1)}%`,
            row.wrongAnswer,
            row.timeLimit,
            row.compileError,
          ])}
        />
      </div>
      <div className="grid w-full min-w-0 grid-cols-12 gap-4 lg:grid-cols-12">
        <Panel title="难度排行（通过率升序）" flush className="col-span-12 min-w-0 lg:col-span-8">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-5">题目</TableHead>
                  <TableHead className="text-right">提交</TableHead>
                  <TableHead className="text-right">AC</TableHead>
                  <TableHead className="text-right">通过率</TableHead>
                  <TableHead className="text-right">WA</TableHead>
                  <TableHead className="text-right">TLE</TableHead>
                  <TableHead className="pr-5 text-right">CE</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {stats.difficulty.map((row) => (
                  <TableRow key={row.pid}>
                    <TableCell className="min-w-0 pl-5">
                      <a href={domainPath(`/p/${row.displayId.startsWith('#') ? row.pid : row.displayId}`)} className={cn('block min-w-0 truncate rounded-sm font-medium text-brand-fg hover:underline', FOCUS_RING)}>
                        {row.displayId} {row.title}
                      </a>
                    </TableCell>
                    <TableCell className="text-right tabular">{row.total}</TableCell>
                    <TableCell className="text-right tabular">{row.accepted}</TableCell>
                    <TableCell className="text-right tabular">{row.passRate === null ? '—' : `${(row.passRate * 100).toFixed(1)}%`}</TableCell>
                    <TableCell className="text-right tabular">{row.wrongAnswer}</TableCell>
                    <TableCell className="text-right tabular">{row.timeLimit}</TableCell>
                    <TableCell className="pr-5 text-right tabular">{row.compileError}</TableCell>
                  </TableRow>
                ))}
                {!stats.difficulty.length ? (
                  <TableRow>
                    <TableCell colSpan={7} className="py-10 text-center text-sm text-fg-muted">
                      没有匹配题目
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
        </Panel>
        <StatsChart
          className="col-span-12 min-w-0 lg:col-span-4"
          title="错误类型占比"
          empty={!errorRows.some((row) => row.value > 0)}
          emptyLabel="暂无"
          option={pieOption(errorRows)}
        />
      </div>
    </div>
  );
}

function StatsViewContent({ data }: { data: AdminStatsData }) {
  if (data.view === 'training') return <TrainingView data={data} />;
  if (data.view === 'user') return <UserView data={data} />;
  if (data.view === 'group') return <GroupView data={data} />;
  if (data.view === 'dashboard') return <DashboardView data={data} />;
  if (data.view === 'problem') return <ProblemView data={data} />;
  return <ContestView data={data} />;
}

export function AdminStatsPage() {
  const data = useBootstrap().page.data as AdminStatsData;
  return (
    <AdminPage
      requiredPriv={PRIV.PRIV_EDIT_SYSTEM}
      hideSidebar
      contentClassName="w-full min-w-0"
      title="统计中心"
      description={`实时聚合，单次查询最长 ${data.maxTimeMs / 1000} 秒。`}
    >
      <MiniTabs
        value={data.view}
        className="min-w-0"
        aria-label="统计维度"
        items={[
          { value: 'contest', label: '按比赛', href: statsFilterHref(data, '/admin/stats?view=contest') },
          { value: 'homework', label: '按作业', href: statsFilterHref(data, '/admin/stats?view=homework') },
          { value: 'training', label: '按题集', href: statsFilterHref(data, '/admin/stats?view=training') },
          { value: 'user', label: '按人', href: statsFilterHref(data, '/admin/stats?view=user') },
          { value: 'group', label: '班级组', href: statsFilterHref(data, '/admin/stats?view=group') },
          { value: 'dashboard', label: '大盘', href: statsFilterHref(data, '/admin/stats?view=dashboard') },
          { value: 'problem', label: '按题目', href: statsFilterHref(data, '/admin/stats?view=problem') },
        ]}
      />
      <StatsTimeFilter key={`${data.view}:${data.range}:${data.from}:${data.to}`} data={data} />
      <p className="mb-5 text-xs text-fg-muted">{data.view === 'training'
        ? '成员按当前报名名单展示；限定时间后，完成题数按该时段内通过的题目统计。'
        : '提交数量和图表使用同一时间范围；日期按北京时间，结束日期包含当天。'}</p>
      <StatsViewContent data={data} />
    </AdminPage>
  );
}
