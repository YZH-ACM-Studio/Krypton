import { PORTRAIT_MAX_SOURCES, suggestedPortraitSources } from '@hydrooj/common';
import { useEffect, useMemo, useState } from 'react';
import {
  Award,
  Download,
  Eye,
  Maximize2,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Input, SearchInput } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { domainPath } from '@/lib/domain-path';
import { getJson, postJson } from '@/pages/teach/api';
import { ProjectionOverlay } from './projection-overlay';
import { PortraitScatterChart, type PortraitAnonymousPoint } from './scatter-chart';
import { PortraitPersonalCard, PortraitRhythmBars } from './student-portrait-view';
import {
  ARCHETYPE_BADGE_TONES,
  parseTeacherPortraitResponse,
  type FeatureVector7,
  type PortraitArchetypeId,
  type PortraitArchetypeOverride,
  type PortraitCandidateSource,
  type PortraitClusterView,
  type PortraitKPreference,
  type PortraitSourceItem,
  type StudentPortraitScatterPoint,
  type TeacherPortraitResponse,
  type TeacherPortraitStudentRow,
} from './types';

interface ConfigPatch {
  sources?: PortraitSourceItem[];
  requestedK?: PortraitKPreference;
  published?: boolean;
  showSpeedBurstAward?: boolean;
  archetypeOverrides?: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>>;
}

const PURPOSE_LABELS: Readonly<Record<PortraitCandidateSource['purpose'], string>> = {
  homework: '作业',
  exam: '考试',
  contest: '比赛',
};

const SIGNATURE_DIM_SHORT: Readonly<Record<keyof FeatureVector7, { high: string; low: string }>> = {
  responsiveness: { high: '早动手', low: '后程启动' },
  deadlineRush: { high: '压哨冲刺', low: '从容不压线' },
  nightOwl: { high: '深夜活跃', low: '日间作答' },
  completionScore: { high: '高完成度', low: '完成度偏低' },
  grit: { high: '死磕调通', low: '轻量尝试' },
  extension: { high: '拔高自驱', low: '专注必做' },
  growthTrend: { high: '后程上扬', low: '前程更稳' },
};

function formatHHMM(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '刚刚';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function parseKOption(raw: string): PortraitKPreference {
  if (raw === '4') return 4;
  if (raw === '5') return 5;
  if (raw === '6') return 6;
  return 'auto';
}

export function CoursePortraitTab({
  courseId,
  active,
}: {
  courseId: string;
  active: boolean;
}) {
  const [data, setData] = useState<TeacherPortraitResponse | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Interactive filters & dialogs
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null);
  const [awardFilter, setAwardFilter] = useState<string>('all');
  const [studentQuery, setStudentQuery] = useState('');

  const [projectionOpen, setProjectionOpen] = useState(false);
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const [sourceSearch, setSourceSearch] = useState('');
  const [draftSources, setDraftSources] = useState<Map<string, boolean>>(new Map());

  const [editingCluster, setEditingCluster] = useState<PortraitClusterView | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [taglineDraft, setTaglineDraft] = useState('');

  const [previewStudent, setPreviewStudent] = useState<TeacherPortraitStudentRow | null>(null);

  useEffect(() => {
    if (!active || loadedOnce) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    getJson(`/course/${encodeURIComponent(courseId)}/portrait`, '学情画像读取失败')
      .then((raw) => {
        if (cancelled) return;
        setData(parseTeacherPortraitResponse(raw));
        setLoadedOnce(true);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error && err.message ? err.message : '学情画像读取失败');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [active, courseId, loadedOnce]);

  const candidateByTid = useMemo(() => {
    const map = new Map<string, PortraitCandidateSource>();
    for (const c of data?.candidateSources ?? []) {
      map.set(c.tid, c);
    }
    return map;
  }, [data?.candidateSources]);

  const clusterById = useMemo(() => {
    const map = new Map<string, PortraitClusterView>();
    for (const c of data?.result.clusters ?? []) {
      map.set(c.clusterId, c);
    }
    return map;
  }, [data?.result.clusters]);

  const teacherScatterPoints = useMemo((): PortraitAnonymousPoint[] => {
    if (!data) return [];
    const out: PortraitAnonymousPoint[] = [];
    for (const st of data.students) {
      if (!st.point2d || st.lowActivity) continue;
      out.push({
        x: st.point2d[0],
        y: st.point2d[1],
        clusterId: st.clusterId,
        features: st.features,
      });
    }
    return out;
  }, [data]);

  const projectionAnonymousPoints = useMemo((): StudentPortraitScatterPoint[] => {
    return teacherScatterPoints.map((pt) => ({
      x: pt.x,
      y: pt.y,
      clusterId: pt.clusterId,
    }));
  }, [teacherScatterPoints]);

  const filteredStudents = useMemo((): TeacherPortraitStudentRow[] => {
    if (!data) return [];
    const needle = studentQuery.trim().toLowerCase();
    return data.students.filter((st) => {
      if (selectedClusterId && st.clusterId !== selectedClusterId) return false;
      if (awardFilter === 'speed_burst_any') {
        if (!st.speedBurst && !st.awards.some((a) => a.id === 'speed_burst')) return false;
      } else if (awardFilter !== 'all') {
        if (!st.awards.some((a) => a.id === awardFilter)) return false;
      }
      if (!needle) return true;
      const hay = `${st.studentId} ${st.realName} ${st.uname}`.toLowerCase();
      return hay.includes(needle);
    });
  }, [awardFilter, data, selectedClusterId, studentQuery]);

  const filteredCandidates = useMemo((): PortraitCandidateSource[] => {
    const list = data?.candidateSources ?? [];
    const needle = sourceSearch.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((c) => `${c.title} ${PURPOSE_LABELS[c.purpose]}`.toLowerCase().includes(needle));
  }, [data?.candidateSources, sourceSearch]);

  const pickerSources = useMemo(() => {
    if (!data) return [];
    return data.persisted ? data.config.sources : suggestedPortraitSources(data.candidateSources);
  }, [data]);
  const needsSelection = pickerSources.length > PORTRAIT_MAX_SOURCES;
  const excessSources = draftSources.size - PORTRAIT_MAX_SOURCES;

  const invalidSourceSet = useMemo(
    () => new Set(data?.result.invalidSourceTids ?? []),
    [data?.result.invalidSourceTids],
  );

  const missingSelectedSourceTids = useMemo((): string[] => {
    const out: string[] = [];
    for (const src of data?.config.sources ?? []) {
      if (!candidateByTid.has(src.tid)) out.push(src.tid);
    }
    return out;
  }, [candidateByTid, data?.config.sources]);

  const applyPortraitResponse = (next: TeacherPortraitResponse) => {
    setData(next);
    setSelectedClusterId((cur) => (cur && next.result.clusters.some((c) => c.clusterId === cur) ? cur : null));
  };

  const saveConfig = async (patch: ConfigPatch) => {
    if (!data || busy) return;
    setBusy(true);
    setError('');
    try {
      const payload = {
        expectedRevision: data.config.revision,
        sources: patch.sources ?? data.config.sources,
        requestedK: patch.requestedK ?? data.config.requestedK,
        published: patch.published ?? data.config.published,
        showSpeedBurstAward: patch.showSpeedBurstAward ?? data.config.showSpeedBurstAward,
        archetypeOverrides: patch.archetypeOverrides ?? data.config.archetypeOverrides,
      };
      const raw = await postJson(
        `/course/${encodeURIComponent(courseId)}/portrait/config`,
        payload,
        '保存学情画像配置失败',
      );
      const parsed = parseTeacherPortraitResponse(raw);
      const isDisplayOnlyUpdate = patch.sources === undefined && patch.requestedK === undefined;
      if (isDisplayOnlyUpdate && data.candidateSources.length > 0) {
        const nextByTid = new Map(parsed.candidateSources.map((src) => [src.tid, src]));
        const mergedCandidates = [
          ...parsed.candidateSources,
          ...data.candidateSources.filter((src) => !nextByTid.has(src.tid)),
        ];
        applyPortraitResponse({ ...parsed, candidateSources: mergedCandidates });
      } else {
        applyPortraitResponse(parsed);
      }
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : '保存学情画像配置失败');
    } finally {
      setBusy(false);
    }
  };

  const refreshPortrait = async () => {
    if (!data || busy) return;
    if (!data.persisted) {
      await saveConfig({});
      return;
    }
    setBusy(true);
    setError('');
    try {
      const raw = await postJson(
        `/course/${encodeURIComponent(courseId)}/portrait/refresh`,
        {},
        '刷新学情画像失败',
      );
      applyPortraitResponse(parseTeacherPortraitResponse(raw));
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : '刷新学情画像失败');
    } finally {
      setBusy(false);
    }
  };

  const openSourcePicker = () => {
    setDraftSources(new Map(pickerSources.map((s) => [s.tid, s.optional])));
    setSourceSearch('');
    setSourceDialogOpen(true);
  };

  const confirmSourcePicker = async () => {
    if (!data || excessSources > 0) return;
    const nextSources: PortraitSourceItem[] = [];
    for (const [tid, optional] of draftSources.entries()) {
      nextSources.push({ tid, optional });
    }
    setSourceDialogOpen(false);
    await saveConfig({ sources: nextSources });
  };

  const toggleSourceOptional = (tid: string) => {
    if (!data) return;
    const nextSources = data.config.sources.map((s) =>
      s.tid === tid ? { ...s, optional: !s.optional } : s,
    );
    void saveConfig({ sources: nextSources });
  };

  const removeSource = (tid: string) => {
    if (!data) return;
    const nextSources = data.config.sources.filter((s) => s.tid !== tid);
    void saveConfig({ sources: nextSources });
  };

  const openRenameDialog = (cluster: PortraitClusterView) => {
    setEditingCluster(cluster);
    setRenameDraft(cluster.name);
    setTaglineDraft(cluster.tagline);
  };

  const submitClusterRename = async () => {
    if (!data || !editingCluster) return;
    const nextName = renameDraft.trim();
    const nextTagline = taglineDraft.trim();
    if (!nextName || nextName.length > 24 || !nextTagline || nextTagline.length > 80) {
      setError('类型名称需为 1–24 字，一句话简介需为 1–80 字');
      return;
    }
    const nextOverrides: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> = {
      ...data.config.archetypeOverrides,
      [editingCluster.archetypeId]: {
        name: nextName,
        tagline: nextTagline,
      },
    };
    setEditingCluster(null);
    await saveConfig({ archetypeOverrides: nextOverrides });
  };

  const resetClusterRename = async () => {
    if (!data || !editingCluster) return;
    const nextOverrides: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> = {
      ...data.config.archetypeOverrides,
    };
    delete nextOverrides[editingCluster.archetypeId];
    setEditingCluster(null);
    await saveConfig({ archetypeOverrides: nextOverrides });
  };

  if (!active && !loadedOnce) {
    return <div hidden data-portrait-tab="idle" />;
  }

  return (
    <div hidden={!active} className="flex flex-col gap-5">
      {error ? (
        <Alert tone="danger" onDismiss={() => setError('')}>
          {error}
        </Alert>
      ) : null}

      {loading || !data ? (
        <Panel>
          <p className="text-sm text-fg-muted">正在加载课程学情画像…</p>
        </Panel>
      ) : needsSelection ? (
        <Panel>
          <EmptyState
            title="请选择纳入画像的题目集"
            description={`当前有 ${pickerSources.length} 份题目集，画像最多统计 ${PORTRAIT_MAX_SOURCES} 份。请取消勾选不需要的题目集。`}
            action={<Button type="button" disabled={busy} onClick={openSourcePicker}>选择题目集</Button>}
          />
        </Panel>
      ) : (
        <>
          {/* 1. Top Control Panel */}
          <Panel>
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Badge tone="brand" variant="soft" className="gap-1">
                    <Sparkles className="size-3.5" />
                    AI 学习人格分析
                  </Badge>
                  <span className="text-sm text-fg tabular">
                    已选 {data.config.sources.length} 份作业 · {data.result.totalStudents} 名学员（活跃 {data.result.activeStudents} 人） · 统计截至 {formatHHMM(data.result.computedAt)}
                  </span>
                  {!data.persisted && data.config.sources.length > 0 ? (
                    <Badge tone="info" variant="outline" size="sm">
                      已自动预选本课作业
                    </Badge>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={() => void refreshPortrait()}
                  >
                    <RefreshCw className="size-4" />
                    刷新数据
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setProjectionOpen(true)}
                  >
                    <Maximize2 className="size-4" />
                    课堂投屏
                  </Button>
                  <Button asChild variant="secondary" size="sm">
                    <a href={domainPath(`/course/${encodeURIComponent(courseId)}/portrait.csv`)}>
                      <Download className="size-4" />
                      导出 CSV
                    </a>
                  </Button>
                  <label className="inline-flex items-center gap-2 rounded-md border border-line bg-surface-sunken px-3 py-1.5 text-sm text-fg">
                    <Switch
                      size="sm"
                      checked={data.config.published}
                      disabled={busy}
                      aria-label="向学生开放我的画像"
                      onCheckedChange={(checked) => void saveConfig({ published: checked })}
                    />
                    <span className="font-medium">向学生开放我的画像</span>
                    <Badge tone={data.config.published ? 'success' : 'neutral'} size="sm">
                      {data.config.published ? '已开放' : '未开放'}
                    </Badge>
                  </label>
                </div>
              </div>

              {data.result.invalidSourceTids.length > 0 ? (
                <Alert tone="warning">
                  有 {data.result.invalidSourceTids.length} 份曾选题目集已删除或无访问权限，统计时已自动跳过。
                </Alert>
              ) : null}

              {/* Configuration Strip */}
              <div className="flex flex-col gap-3 rounded-lg border border-line-subtle bg-surface-sunken p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-fg-subtle">纳入统计的题目集</span>
                    <span className="text-2xs text-fg-subtle">（点击标签上的模式按钮可切换「必做 / 选做拔高」）</span>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busy}
                    onClick={openSourcePicker}
                  >
                    <Plus className="size-4" />
                    添加作业
                  </Button>
                </div>

                {data.config.sources.length === 0 ? (
                  <p className="text-xs text-fg-muted">尚未勾选任何题目集，请点击右上角「添加作业」选择要分析的作业、考试或比赛。</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {data.config.sources.map((src) => {
                      const meta = candidateByTid.get(src.tid);
                      const isInvalid = invalidSourceSet.has(src.tid);
                      const title = meta?.title ?? `题目集 ${src.tid.slice(-6)}`;
                      return (
                        <div
                          key={src.tid}
                          className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 py-1 text-xs text-fg shadow-xs"
                        >
                          <span className="max-w-xs truncate font-medium">{title}</span>
                          {isInvalid ? (
                            <Badge tone="warning" size="sm">
                              已失效
                            </Badge>
                          ) : meta ? (
                            <Badge tone={meta.closed ? 'neutral' : 'info'} size="sm">
                              {meta.closed ? '已截止' : '进行中'}
                            </Badge>
                          ) : null}
                          <Button
                            type="button"
                            variant={src.optional ? 'soft' : 'secondary'}
                            size="sm"
                            disabled={busy}
                            onClick={() => toggleSourceOptional(src.tid)}
                          >
                            {src.optional ? '选做拔高' : '必做'}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            iconOnly
                            disabled={busy}
                            aria-label={`移除 ${title}`}
                            onClick={() => removeSource(src.tid)}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line-subtle pt-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="text-xs font-medium text-fg-subtle">分群数</span>
                    <SimpleSelect
                      size="sm"
                      ariaLabel="分群数"
                      className="w-44"
                      disabled={busy}
                      value={String(data.config.requestedK)}
                      options={[
                        { value: 'auto', label: '自动择优（推荐）' },
                        { value: '4', label: '固定 4 类' },
                        { value: '5', label: '固定 5 类' },
                        { value: '6', label: '固定 6 类' },
                      ]}
                      onValueChange={(val) => void saveConfig({ requestedK: parseKOption(val) })}
                    />
                    {data.result.mode === 'clustered' && data.result.silhouette !== null ? (
                      <span className="text-xs text-fg-subtle tabular">
                        当前 {data.result.selectedK} 群 · 轮廓系数 {data.result.silhouette.toFixed(2)}
                      </span>
                    ) : null}
                  </div>

                  <label className="inline-flex items-center gap-2 text-xs text-fg">
                    <Switch
                      size="sm"
                      checked={data.config.showSpeedBurstAward}
                      disabled={busy}
                      aria-label="向学生展示光速通关奖"
                      onCheckedChange={(checked) => void saveConfig({ showSpeedBurstAward: checked })}
                    />
                    <span>向学生展示光速通关奖</span>
                  </label>
                </div>
              </div>
            </div>
          </Panel>

          {/* 2. Empty / Small-Sample / Clustered Content */}
          {data.result.mode === 'empty' ? (
            <Panel>
              <EmptyState
                title={
                  data.result.emptyReason === 'no_sources'
                    ? '尚未选择纳入画像的题目集'
                    : data.result.emptyReason === 'no_students'
                      ? '暂无可统计的班级学员'
                      : '所选题目集暂无有效作答记录'
                }
                description={
                  data.result.emptyReason === 'no_sources'
                    ? '点击「添加作业」从本课已发布的作业、考试或比赛中勾选，系统将即时生成全班多维学习人格画像。'
                    : data.result.emptyReason === 'no_students'
                      ? '请先在「学生与可见性」页签绑定上课班级，或选择已有学生提交的题目集。'
                      : '待学生开始提交代码或客观题答案后，点击「刷新数据」即可生成分析结果。'
                }
                action={
                  data.result.emptyReason === 'no_sources' ? (
                    <Button type="button" variant="primary" onClick={openSourcePicker}>
                      <Plus className="size-4" />
                      添加作业
                    </Button>
                  ) : undefined
                }
              />
            </Panel>
          ) : (
            <>
              {data.result.mode === 'individual_only' ? (
                <Alert tone="info" title="当前活跃作答人数少于 8 人，已启用个人特征模式">
                  为避免小样本强行聚类产生偏差，暂不划分群体簇质心；下方直接展示每位同学的 7 维行为指标、显著特点与趣味特别奖（活跃满 8 人后自动解锁多维聚类星图）。
                </Alert>
              ) : null}

              {data.result.clusters.length > 0 ? (
                <div className="grid gap-5 lg:grid-cols-12">
                  <div className="flex flex-col gap-3 lg:col-span-5">
                    <div className="flex items-center justify-between px-1">
                      <h3 className="text-sm font-semibold text-fg">全班人格图鉴</h3>
                      {selectedClusterId ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setSelectedClusterId(null)}
                        >
                          清除筛选
                        </Button>
                      ) : (
                        <span className="text-xs text-fg-subtle">点击筛选将联动下方名单</span>
                      )}
                    </div>

                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-1">
                      {data.result.clusters.map((cluster) => {
                        const selected = selectedClusterId === cluster.clusterId;
                        return (
                          <div
                            key={cluster.clusterId}
                            className={
                              selected
                                ? 'flex flex-col gap-2 rounded-lg border border-brand-line bg-brand-soft p-3.5 shadow-xs'
                                : 'flex flex-col gap-2 rounded-lg border border-line bg-surface p-3.5 shadow-xs'
                            }
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge tone={ARCHETYPE_BADGE_TONES[cluster.archetypeId]} variant="soft">
                                  {cluster.name}
                                </Badge>
                                <span className="text-xs font-semibold text-fg tabular">
                                  {cluster.count} 人（{Math.round(cluster.ratio * 100)}%）
                                </span>
                              </div>
                              <div className="flex items-center gap-1">
                                <Button
                                  type="button"
                                  variant={selected ? 'soft' : 'ghost'}
                                  size="sm"
                                  onClick={() =>
                                    setSelectedClusterId((cur) =>
                                      cur === cluster.clusterId ? null : cluster.clusterId,
                                    )
                                  }
                                >
                                  {selected ? '已筛选' : '筛选'}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  iconOnly
                                  aria-label={`编辑${cluster.name}名称`}
                                  onClick={() => openRenameDialog(cluster)}
                                >
                                  <Pencil className="size-3.5" />
                                </Button>
                              </div>
                            </div>
                            <p className="text-xs text-fg-muted">{cluster.tagline}</p>
                            {!cluster.isLowActivity && cluster.signatureDimensions.length > 0 ? (
                              <div className="flex flex-wrap gap-1.5">
                                {cluster.signatureDimensions.slice(0, 2).map((sig) => {
                                  const meta = SIGNATURE_DIM_SHORT[sig.key];
                                  return (
                                    <Badge key={sig.key} tone="neutral" variant="outline" size="sm">
                                      {sig.zScore >= 0 ? meta.high : meta.low}
                                    </Badge>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="lg:col-span-7">
                    <Panel
                      title="二维 PCA 行为聚类散点图"
                      description="AI 通过 7 维答题行为标准化 → K-Means++ 聚类 → PCA 二维投影自动发现群体模式"
                    >
                      {teacherScatterPoints.length > 0 ? (
                        <PortraitScatterChart
                          variant="teacher"
                          clusters={data.result.clusters}
                          points={teacherScatterPoints}
                          pcaExplainedVariance={data.result.pcaExplainedVariance}
                          selectedClusterId={selectedClusterId}
                          onSelectClusterId={(cid) =>
                            setSelectedClusterId((cur) => (cur === cid ? null : cid))
                          }
                        />
                      ) : (
                        <EmptyState
                          compact
                          title="暂无活跃聚类坐标点"
                          description="当班级活跃作答人数达到 8 人及以上时，此处自动绘制全班二维 PCA 聚类星图。"
                        />
                      )}
                    </Panel>
                  </div>
                </div>
              ) : null}

              {/* 3. Student Detail Table */}
              <Panel
                flush
                title={`学员画像明细（${filteredStudents.length}/${data.students.length}）`}
                description="支持按学习人格、趣味特别奖与姓名学号检索，点击「预览个人卡片」可查看学生端展示效果"
              >
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <SimpleSelect
                      size="sm"
                      ariaLabel="筛选学习人格"
                      className="w-44"
                      value={selectedClusterId ?? ''}
                      options={[
                        { value: '', label: '全部学习人格' },
                        ...data.result.clusters.map((c) => ({
                          value: c.clusterId,
                          label: `${c.name}（${c.count}）`,
                        })),
                      ]}
                      onValueChange={(val) => setSelectedClusterId(val === '' ? null : val)}
                    />
                    <SimpleSelect
                      size="sm"
                      ariaLabel="筛选趣味特别奖"
                      className="w-44"
                      value={awardFilter}
                      options={[
                        { value: 'all', label: '全部奖项状态' },
                        { value: 'speed_burst_any', label: '光速通关特别奖' },
                        { value: 'challenger', label: '拔高先锋奖' },
                        { value: 'unyielding', label: '百折不挠奖' },
                        { value: 'first_try_ace', label: '一发入魂奖' },
                        { value: 'night_watcher', label: '午夜守望奖' },
                        { value: 'practice_keeper', label: '课后自驱奖' },
                      ]}
                      onValueChange={setAwardFilter}
                    />
                  </div>
                  <SearchInput
                    size="sm"
                    value={studentQuery}
                    onChange={(e) => setStudentQuery(e.target.value)}
                    placeholder="搜索学号、姓名或账号"
                    aria-label="搜索学号或姓名"
                    className="w-full sm:w-64"
                  />
                </div>

                {filteredStudents.length === 0 ? (
                  <EmptyState compact title="没有符合筛选条件的学员" />
                ) : (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>学号</TableHead>
                        <TableHead>姓名</TableHead>
                        <TableHead>学习人格</TableHead>
                        <TableHead>趣味特别奖</TableHead>
                        <TableHead>最显著特点</TableHead>
                        <TableHead>操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredStudents.map((st) => {
                        const cluster = clusterById.get(st.clusterId);
                        const personaName = cluster?.name ?? (st.lowActivity ? '蓄力待发型' : '均衡探索者');
                        return (
                          <TableRow key={st.uid}>
                            <TableCell className="font-mono text-xs tabular text-fg-muted">
                              {st.studentId || '—'}
                            </TableCell>
                            <TableCell className="font-medium text-fg">
                              {st.realName || st.uname}
                            </TableCell>
                            <TableCell>
                              <Badge tone={ARCHETYPE_BADGE_TONES[st.archetypeId]} variant="soft" size="sm">
                                {personaName}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col gap-1 py-1">
                                {st.awards.length > 0 ? (
                                  <div className="flex flex-wrap gap-1">
                                    {st.awards.map((aw) => (
                                      <Badge
                                        key={aw.id}
                                        tone={aw.id === 'speed_burst' ? 'warning' : 'brand'}
                                        variant="soft"
                                        size="sm"
                                      >
                                        <Award className="size-3" />
                                        {aw.title}
                                      </Badge>
                                    ))}
                                  </div>
                                ) : !st.speedBurst ? (
                                  <span className="text-xs text-fg-subtle">—</span>
                                ) : null}
                                {st.speedBurst ? (
                                  <span className="text-2xs text-fg-muted tabular">
                                    命中 {st.speedBurst.hitSetCount} 次作业 · 最快 {st.speedBurst.fastestSpanSec}s 连过 {st.speedBurst.maxOneShotInWindow} 题
                                  </span>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="max-w-md text-xs text-fg-muted">
                              {st.highlights[0] ?? '—'}
                            </TableCell>
                            <TableCell>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => setPreviewStudent(st)}
                              >
                                <Eye className="size-3.5" />
                                预览个人卡片
                              </Button>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                )}
              </Panel>
            </>
          )}

          {/* 4. Classroom Projection Mode Overlay (Zero PII props) */}
          <ProjectionOverlay
            open={projectionOpen}
            onOpenChange={setProjectionOpen}
            courseTitle={data.courseTitle}
            sourceCount={data.config.sources.length}
            result={data.result}
            anonymousPoints={projectionAnonymousPoints}
          />
        </>
      )}

      {data ? (
        <>
          {/* 5. Add / Manage Candidate Sources Dialog */}
          <Dialog open={sourceDialogOpen} onOpenChange={setSourceDialogOpen}>
            <DialogContent size="lg">
              <DialogHeader>
                <DialogTitle>选择纳入画像的题目集</DialogTitle>
                <DialogDescription>
                  最多选择 {PORTRAIT_MAX_SOURCES} 份已发布的作业、考试或比赛，勾选后可标记为「选做拔高」。
                </DialogDescription>
                {excessSources > 0 ? <Alert tone="warning">请至少取消 {excessSources} 份题目集后再确认。</Alert> : null}
              </DialogHeader>
              <DialogBody className="flex flex-col gap-3">
                <SearchInput
                  size="sm"
                  value={sourceSearch}
                  onChange={(e) => setSourceSearch(e.target.value)}
                  placeholder="按标题搜索题目集"
                  aria-label="搜索候选题目集"
                />
                {filteredCandidates.length === 0 && missingSelectedSourceTids.length === 0 ? (
                  <EmptyState compact title="没有匹配的已发布题目集" />
                ) : (
                  <ul className="divide-y divide-line-subtle rounded-lg border border-line">
                    {missingSelectedSourceTids.map((tid) => (
                      <li key={tid} className="flex flex-wrap items-center justify-between gap-3 bg-warning-soft/40 px-3.5 py-2.5">
                        <div className="min-w-0 flex-1">
                          <Checkbox
                            checked={draftSources.has(tid)}
                            disabled={!draftSources.has(tid) && excessSources >= 0}
                            onCheckedChange={(nextChecked) => {
                              setDraftSources((prev) => {
                                const copy = new Map(prev);
                                if (nextChecked) copy.set(tid, prev.get(tid) ?? false);
                                else copy.delete(tid);
                                return copy;
                              });
                            }}
                            label={`题目集 ${tid.slice(-6)}`}
                            description={invalidSourceSet.has(tid) ? '已删除、转草稿或无访问权限（取消勾选即可清理）' : '已纳入但不在近期候选列表内'}
                          />
                        </div>
                        <Badge tone="warning" size="sm">
                          {invalidSourceSet.has(tid) ? '已失效' : '历史已选'}
                        </Badge>
                      </li>
                    ))}
                    {filteredCandidates.map((cand) => {
                      const checked = draftSources.has(cand.tid);
                      const optional = draftSources.get(cand.tid) ?? false;
                      return (
                        <li key={cand.tid} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                          <div className="min-w-0 flex-1">
                            <Checkbox
                              checked={checked}
                              disabled={!checked && excessSources >= 0}
                              onCheckedChange={(nextChecked) => {
                                setDraftSources((prev) => {
                                  const copy = new Map(prev);
                                  if (nextChecked) copy.set(cand.tid, prev.get(cand.tid) ?? false);
                                  else copy.delete(cand.tid);
                                  return copy;
                                });
                              }}
                              label={cand.title}
                              description={`${PURPOSE_LABELS[cand.purpose]} · ${cand.problemCount} 题 · ${cand.closed ? '已截止' : '进行中'}${cand.inCourseDag ? ' · 本课章节已关联' : ''}`}
                            />
                          </div>
                          {checked ? (
                            <Button
                              type="button"
                              variant={optional ? 'soft' : 'secondary'}
                              size="sm"
                              onClick={() => {
                                setDraftSources((prev) => {
                                  const copy = new Map(prev);
                                  copy.set(cand.tid, !(prev.get(cand.tid) ?? false));
                                  return copy;
                                });
                              }}
                            >
                              {optional ? '选做拔高' : '必做'}
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </DialogBody>
              <DialogFooter>
                {needsSelection ? (
                  <Button type="button" variant="ghost" onClick={() => setDraftSources(new Map())}>
                    清空选择
                  </Button>
                ) : null}
                <Button type="button" variant="secondary" onClick={() => setSourceDialogOpen(false)}>
                  取消
                </Button>
                <Button type="button" variant="primary" disabled={busy || excessSources > 0} onClick={() => void confirmSourcePicker()}>
                  确认并重算（已选 {draftSources.size} 份）
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* 6. Archetype Rename Dialog */}
          <Dialog open={editingCluster !== null} onOpenChange={(open) => !open && setEditingCluster(null)}>
            <DialogContent size="md">
              <DialogHeader>
                <DialogTitle>编辑学习人格名称与简介</DialogTitle>
                <DialogDescription>
                  自定义文案按人格原型自动持久保活，后续增删作业热更新重算时不会丢失。
                </DialogDescription>
              </DialogHeader>
              <DialogBody className="flex flex-col gap-3">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="portrait-cluster-name" className="text-xs font-medium text-fg">
                    类型名称（1–24 字）
                  </label>
                  <Input
                    id="portrait-cluster-name"
                    value={renameDraft}
                    maxLength={24}
                    onChange={(e) => setRenameDraft(e.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="portrait-cluster-tagline" className="text-xs font-medium text-fg">
                    一句话简介（1–80 字）
                  </label>
                  <Textarea
                    id="portrait-cluster-tagline"
                    value={taglineDraft}
                    maxLength={80}
                    onChange={(e) => setTaglineDraft(e.target.value)}
                  />
                </div>
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => void resetClusterRename()}>
                  恢复默认文案
                </Button>
                <Button type="button" variant="secondary" onClick={() => setEditingCluster(null)}>
                  取消
                </Button>
                <Button type="button" variant="primary" disabled={busy} onClick={() => void submitClusterRename()}>
                  保存名称
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>

          {/* 7. Student Personal Card Preview Dialog */}
          <Dialog open={previewStudent !== null} onOpenChange={(open) => !open && setPreviewStudent(null)}>
            <DialogContent size="lg">
              <DialogHeader>
                <DialogTitle>
                  学生个人卡片预览：{previewStudent ? (previewStudent.realName || previewStudent.uname) : ''}
                </DialogTitle>
                <DialogDescription>
                  以下为该同学在「我的画像」中看到的卡片效果（已按当前「向学生展示光速通关奖」开关过滤）。
                </DialogDescription>
              </DialogHeader>
              <DialogBody className="flex flex-col gap-4">
                {previewStudent ? (
                  <>
                    <PortraitPersonalCard
                      me={{
                        archetypeId: previewStudent.archetypeId,
                        lowActivity: previewStudent.lowActivity,
                        highlights: previewStudent.highlights,
                        awards: data.config.showSpeedBurstAward
                          ? previewStudent.awards
                          : previewStudent.awards.filter((a) => a.id !== 'speed_burst'),
                      }}
                      cluster={clusterById.get(previewStudent.clusterId) ?? null}
                      mode={data.result.mode}
                    />
                    <PortraitRhythmBars
                      features={previewStudent.features}
                      classMeans={data.result.classMeans}
                    />
                  </>
                ) : null}
              </DialogBody>
              <DialogFooter>
                <Button type="button" variant="primary" onClick={() => setPreviewStudent(null)}>
                  关闭预览
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </div>
  );
}
