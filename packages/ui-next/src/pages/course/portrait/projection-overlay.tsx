import { Minimize2, Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Panel } from '@/components/ui/panel';
import { PortraitScatterChart } from './scatter-chart';
import {
  ARCHETYPE_BADGE_TONES,
  type FeatureVector7,
  type SerializedCoursePortraitSummary,
  type StudentPortraitScatterPoint,
} from './types';

export interface ProjectionOverlayProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  courseTitle: string;
  sourceCount: number;
  result: SerializedCoursePortraitSummary;
  anonymousPoints: readonly StudentPortraitScatterPoint[];
}

const SIGNATURE_DIM_LABELS: Readonly<Record<keyof FeatureVector7, { high: string; low: string }>> = {
  responsiveness: { high: '早动手响应', low: '后程发力' },
  deadlineRush: { high: '偏爱压哨冲刺', low: '从容不压线' },
  nightOwl: { high: '夜间高频活跃', low: '日间规律作答' },
  completionScore: { high: '高稳健完成度', low: '完成度待提升' },
  grit: { high: '强死磕调通率', low: '轻量尝试节奏' },
  extension: { high: '爱啃拔高补题', low: '聚焦核心必做' },
  growthTrend: { high: '后程明显上扬', low: '前程起步更稳' },
};

function formatTimeHHMM(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '刚刚';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function ProjectionOverlay({
  open,
  onOpenChange,
  courseTitle,
  sourceCount,
  result,
  anonymousPoints,
}: ProjectionOverlayProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="screen"
        showCloseButton={false}
        closeLabel="退出课堂投屏"
        className="bg-surface"
      >
        <DialogHeader className="border-b border-line bg-surface px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <Badge tone="brand" variant="soft" className="gap-1">
                <Sparkles className="size-3.5" />
                AI 学情画像课堂看板
              </Badge>
              <DialogTitle className="pr-0 text-xl font-semibold text-fg">
                {courseTitle}
              </DialogTitle>
              <span className="text-sm text-fg-muted tabular">
                共 {result.totalStudents} 名同学 · 已纳入 {sourceCount} 份题目集 · 统计截至 {formatTimeHHMM(result.computedAt)}
              </span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              <Minimize2 className="size-4" />
              退出投屏 (Esc)
            </Button>
          </div>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-6 bg-surface-sunken px-6 py-6">
          {result.mode !== 'clustered' || result.clusters.length === 0 ? (
            <Panel>
              <EmptyState
                compact
                title={result.mode === 'individual_only' ? '当前活跃样本少于 8 人，暂未开启全班分群星图' : '暂无可投屏的群体聚类数据'}
                description="待更多同学完成作业提交并达到分群规模后，此处将展示全班匿名人格图鉴与二维 PCA 聚类星图。"
              />
            </Panel>
          ) : (
            <div className="grid gap-6 lg:grid-cols-12">
              <div className="flex flex-col gap-3 lg:col-span-5">
                <div className="flex items-center justify-between px-1">
                  <h3 className="text-md font-semibold text-fg">全班学习风格图鉴</h3>
                  <span className="text-xs text-fg-subtle">匿名群体汇总 · 不含个人身份</span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1">
                  {result.clusters.map((cluster) => {
                    const pct = Math.round(cluster.ratio * 100);
                    return (
                      <div
                        key={cluster.clusterId}
                        className="flex flex-col gap-2 rounded-xl border border-line bg-surface p-4 shadow-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <Badge tone={ARCHETYPE_BADGE_TONES[cluster.archetypeId]} variant="soft">
                            {cluster.name}
                          </Badge>
                          <div className="flex items-baseline gap-1.5 tabular">
                            <span className="text-xl font-semibold text-fg">{cluster.count}</span>
                            <span className="text-xs text-fg-muted">人（{pct}%）</span>
                          </div>
                        </div>
                        <p className="text-sm text-fg-muted">{cluster.tagline}</p>
                        {!cluster.isLowActivity && cluster.signatureDimensions.length > 0 ? (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {cluster.signatureDimensions.slice(0, 2).map((sig) => {
                              const meta = SIGNATURE_DIM_LABELS[sig.key];
                              const text = sig.zScore >= 0 ? meta.high : meta.low;
                              return (
                                <Badge key={sig.key} tone="neutral" variant="outline" size="sm">
                                  {text}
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
                  title="全班行为特征二维投影星图（PCA）"
                  description="每个圆点代表一位匿名同学的多维答题节奏投影，菱形代表各群体质心"
                >
                  <PortraitScatterChart
                    variant="projection"
                    clusters={result.clusters}
                    points={anonymousPoints}
                    pcaExplainedVariance={result.pcaExplainedVariance}
                    heightClassName="h-96"
                  />
                </Panel>
              </div>
            </div>
          )}

          <Panel title="AI 学情画像三步生成原理" description="纯统计学习与无监督模式发现，仅作课堂趣味科普与学情观察，不计入任何课程成绩">
            <ol className="grid gap-4 sm:grid-cols-3">
              <li className="rounded-lg border border-line-subtle bg-surface-sunken p-3.5">
                <p className="text-sm font-semibold text-fg">① 提取 7 维答题行为</p>
                <p className="mt-1 text-xs text-fg-muted">
                  从平时作业提交记录中量化动手响应度、稳健完成度、攻坚韧性、压哨倾向、作答时段、主动拓展度与成长斜率，并进行 Z-Score 标准化。
                </p>
              </li>
              <li className="rounded-lg border border-line-subtle bg-surface-sunken p-3.5">
                <p className="text-sm font-semibold text-fg">② 无监督 K-Means++ 自动分群</p>
                <p className="mt-1 text-xs text-fg-muted">
                  不预设标准答案，算法在 7 维特征空间自动寻找行为相近的同学聚落，结合轮廓系数自动择优匹配善意学习风格原型。
                </p>
              </li>
              <li className="rounded-lg border border-line-subtle bg-surface-sunken p-3.5">
                <p className="text-sm font-semibold text-fg">③ PCA 主成分降维可视化</p>
                <p className="mt-1 text-xs text-fg-muted">
                  通过主成分分析将 7 维高维特征浓缩至解释力最强的两个正交主轴（PC1 / PC2），把全班多元学习节奏直观绘制在二维平面上。
                </p>
              </li>
            </ol>
          </Panel>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
