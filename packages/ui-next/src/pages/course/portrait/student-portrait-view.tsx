import { useEffect, useState } from 'react';
import { Award, Compass, Sparkles } from 'lucide-react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { getJson } from '@/pages/teach/api';
import { PortraitScatterChart } from './scatter-chart';
import {
  ARCHETYPE_BADGE_TONES,
  parseStudentPortraitResponse,
  type FeatureVector7,
  type PortraitArchetypeId,
  type PortraitAwardView,
  type StudentPortraitClusterView,
  type StudentPortraitResponse,
  type StudentPortraitSelfView,
} from './types';

interface FeatureDisplayMeta {
  key: keyof FeatureVector7;
  label: string;
  hint: string;
  signed?: boolean;
}

export const PORTRAIT_FEATURE_DISPLAY: readonly FeatureDisplayMeta[] = [
  { key: 'responsiveness', label: '动手响应度', hint: '发布后越早开始尝试越高' },
  { key: 'completionScore', label: '稳健完成度', hint: '已截止必做参与率与得分综合' },
  { key: 'grit', label: '攻坚韧性', hint: '遇到报错后持续修改直至通过' },
  { key: 'extension', label: '主动拓展度', hint: '挑战选做拔高与课后主动补题' },
  { key: 'deadlineRush', label: 'DDL 压哨指数', hint: '临近截止窗口内集中提交占比' },
  { key: 'nightOwl', label: '夜猫子指数', hint: '23:00–05:00 深夜时段提交占比' },
  { key: 'growthTrend', label: '成长走势', hint: '跨作业时间序列得分变化趋势', signed: true },
];

const DEFAULT_ARCHETYPE_COPY: Readonly<Record<PortraitArchetypeId, { name: string; tagline: string }>> = {
  steady_pioneer: { name: '早鸟稳健派', tagline: '题目刚发就动手，节奏稳得像老司机' },
  deadline_sprinter: { name: 'DDL 踩点大师', tagline: '截止前才是灵感爆发的黄金时刻' },
  midnight_debugger: { name: '深夜 Debug 侠', tagline: '万籁俱寂之时，正是代码最听话之时' },
  grit_climber: { name: '死磕攻坚手', tagline: '报错不可怕，不把题调通绝不收工' },
  one_shot_ace: { name: '一发入魂手', tagline: '思路清晰下手稳，提交经常一遍绿' },
  challenge_hunter: { name: '拔高题猎手', tagline: '必做题不够吃，专挑拔高和补题加餐' },
  rising_star: { name: '稳步逆袭派', tagline: '越往后写越顺手，进步肉眼可见' },
  steady_explorer: { name: '均衡探索者', tagline: '节奏从容不冒进，各项表现比较均衡' },
  warming_up: { name: '蓄力待发型', tagline: '热身蓄力中，期待后续题目大展身手' },
};

function barPercent(value: number, signed = false): number {
  if (signed) {
    return Math.round(Math.max(0, Math.min(100, (value + 1) * 50)));
  }
  return Math.round(Math.max(0, Math.min(100, value * 100)));
}

function formatFeatureValue(value: number, signed = false): string {
  if (signed) {
    const pts = Math.round(value * 100);
    if (pts > 0) return `+${pts}%`;
    if (pts < 0) return `${pts}%`;
    return '平稳 0%';
  }
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

export function PortraitPersonalCard({
  me,
  cluster,
  mode,
}: {
  me: Pick<StudentPortraitSelfView, 'archetypeId' | 'lowActivity' | 'highlights' | 'awards'>;
  cluster: Pick<StudentPortraitClusterView, 'name' | 'tagline' | 'count' | 'ratio'> | null;
  mode: 'clustered' | 'individual_only' | 'empty';
}) {
  const fallback = DEFAULT_ARCHETYPE_COPY[me.archetypeId];
  const displayName = cluster?.name ?? fallback.name;
  const displayTagline = cluster?.tagline ?? fallback.tagline;

  return (
    <Panel>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={ARCHETYPE_BADGE_TONES[me.archetypeId]} variant="soft" className="gap-1">
                <Sparkles className="size-3.5" />
                我的学习风格
              </Badge>
              {mode === 'clustered' && cluster ? (
                <span className="text-xs text-fg-subtle tabular">
                  同风格共 {cluster.count} 人（占全班 {Math.round(cluster.ratio * 100)}%）
                </span>
              ) : null}
            </div>
            <h2 className="text-xl font-semibold tracking-tight text-fg">{displayName}</h2>
            <p className="text-sm text-fg-muted">{displayTagline}</p>
          </div>
        </div>

        {me.lowActivity ? (
          <Alert tone="neutral" title="正在热身蓄力中">
            目前参与的已截止题目集还不多，暂未纳入多维聚类星图。随着后续课程作业推进，你的专属行为画像会自动更新。
          </Alert>
        ) : null}

        {me.awards.length > 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium text-fg-subtle">趣味特别奖</p>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {me.awards.map((award: PortraitAwardView) => (
                <div
                  key={award.id}
                  className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface-sunken p-3"
                >
                  <div className="flex items-center gap-2">
                    <Badge tone={award.id === 'speed_burst' ? 'warning' : 'brand'} variant="soft">
                      <Award className="size-3" />
                      {award.title}
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed text-fg-muted">{award.detail}</p>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {me.highlights.length > 0 ? (
          <div className="flex flex-col gap-2">
            <p className="text-xs font-medium text-fg-subtle">个人答题节奏亮点</p>
            <ul className="grid gap-2">
              {me.highlights.map((line, idx) => (
                <li
                  key={idx}
                  className="flex items-start gap-2.5 rounded-md border border-line-subtle bg-surface-sunken px-3 py-2 text-sm text-fg"
                >
                  <span className="grid size-5 shrink-0 place-items-center rounded-full bg-brand-soft text-2xs font-semibold text-brand-fg tabular">
                    {idx + 1}
                  </span>
                  <span className="min-w-0 flex-1">{line}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

export function PortraitRhythmBars({
  features,
  classMeans,
}: {
  features: FeatureVector7;
  classMeans: FeatureVector7;
}) {
  return (
    <Panel
      title="7 维行为节奏对比"
      description="对比本人在各维度上的作答习惯与班级整体均值（仅供参考与课堂趣味体验，不计入课程成绩）"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {PORTRAIT_FEATURE_DISPLAY.map((meta) => {
          const myVal = features[meta.key];
          const clsVal = classMeans[meta.key];
          const myPct = barPercent(myVal, meta.signed);
          const clsPct = barPercent(clsVal, meta.signed);
          return (
            <div key={meta.key} className="flex flex-col gap-1.5 rounded-lg border border-line-subtle p-3">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-medium text-fg">{meta.label}</span>
                <span className="text-xs text-fg-muted tabular">
                  我 {formatFeatureValue(myVal, meta.signed)} · 班均 {formatFeatureValue(clsVal, meta.signed)}
                </span>
              </div>
              <p className="text-2xs text-fg-subtle">{meta.hint}</p>
              <div className="mt-1 flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="w-8 shrink-0 text-2xs text-fg-muted">本人</span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-active">
                    <div className="h-full rounded-full bg-brand" style={{ width: `${myPct}%` }} />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="w-8 shrink-0 text-2xs text-fg-subtle">班均</span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-active">
                    <div className="h-full rounded-full bg-fg-subtle" style={{ width: `${clsPct}%` }} />
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

export function StudentPortraitView({ courseId }: { courseId: string }) {
  const [data, setData] = useState<StudentPortraitResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    getJson(`/course/${encodeURIComponent(courseId)}/portrait?perspective=student`, '学情画像加载失败')
      .then((raw) => {
        if (cancelled) return;
        setData(parseStudentPortraitResponse(raw));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error && err.message ? err.message : '学情画像加载失败');
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [courseId]);

  if (loading) {
    return (
      <Panel>
        <p className="text-sm text-fg-muted">正在加载我的学情画像…</p>
      </Panel>
    );
  }

  if (error || !data) {
    return (
      <Alert tone="danger" title="无法加载学情画像">
        {error || '该课程尚未开放学情画像'}
      </Alert>
    );
  }

  const myCluster = data.me
    ? data.clusters.find((item) => item.clusterId === data.me?.clusterId) ?? null
    : null;

  return (
    <div className="flex flex-col gap-6">
      {data.me ? (
        <>
          <PortraitPersonalCard me={data.me} cluster={myCluster} mode={data.mode} />
          <PortraitRhythmBars features={data.me.features} classMeans={data.classMeans} />
        </>
      ) : data.mode === 'empty' && data.sourceCount === 0 ? (
        <Alert tone="info" title="暂未纳入统计题目集">
          老师尚未勾选用于生成画像的题目集，请稍后再来查看。
        </Alert>
      ) : (
        <Alert tone="info" title="你不在本课程统计名单内">
          你不在本课程统计名单内，以下展示全班匿名分布。
        </Alert>
      )}

      <Panel
        title="全班学习风格分布与我的位置"
        description={`基于已纳入的 ${data.sourceCount} 份题目集生成 · 图中其他圆点均为匿名同学，不展示任何个人身份`}
      >
        <div className="flex flex-col gap-5">
          {data.clusters.length > 0 ? (
            <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {data.clusters.map((cluster) => {
                const isMine = data.me?.clusterId === cluster.clusterId;
                return (
                  <div
                    key={cluster.clusterId}
                    className={isMine
                      ? 'flex flex-col gap-1 rounded-lg border border-brand-line bg-brand-soft p-3'
                      : 'flex flex-col gap-1 rounded-lg border border-line-subtle bg-surface-sunken p-3'}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Badge tone={ARCHETYPE_BADGE_TONES[cluster.archetypeId]} variant="soft" size="sm">
                        {cluster.name}
                      </Badge>
                      <span className="text-xs font-medium text-fg tabular">
                        {cluster.count} 人（{Math.round(cluster.ratio * 100)}%）
                      </span>
                    </div>
                    <p className="text-xs text-fg-muted">{cluster.tagline}</p>
                  </div>
                );
              })}
            </div>
          ) : null}

          {data.scatter.length > 0 ? (
            <PortraitScatterChart
              variant="student"
              clusters={data.clusters}
              points={data.scatter}
              pcaExplainedVariance={data.pcaExplainedVariance}
              myPointIndex={data.myPointIndex}
            />
          ) : (
            <EmptyState
              compact
              icon={<Compass />}
              title={data.mode === 'individual_only' ? '当前班级活跃作答人数少于 8 人' : '暂无全班二维分布星图'}
              description="当前按个人多维特征独立展示，待班级活跃人数达到分群规模后将自动开启全班匿名散点星图。"
            />
          )}
        </div>
      </Panel>
    </div>
  );
}
