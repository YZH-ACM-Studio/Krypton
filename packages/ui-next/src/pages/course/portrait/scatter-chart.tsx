import { useMemo } from 'react';
import type { ScatterSeriesOption } from 'echarts/charts';
import { EChart, type KryptonEChartsOption } from '@/components/ui/echart';
import { readEchartTheme } from '@/components/ui/echart-theme';
import { useColorMode } from '@/lib/use-color-mode';
import type { FeatureVector7, StudentPortraitClusterView, StudentPortraitScatterPoint } from './types';

export interface PortraitAnonymousPoint {
  x: number;
  y: number;
  clusterId: string;
  features?: FeatureVector7;
}

export interface PortraitScatterChartProps {
  variant: 'teacher' | 'projection' | 'student';
  clusters: ReadonlyArray<Pick<StudentPortraitClusterView, 'clusterId' | 'name' | 'isLowActivity' | 'centroid2d'>>;
  points: readonly PortraitAnonymousPoint[] | readonly StudentPortraitScatterPoint[];
  pcaExplainedVariance?: [number, number] | null;
  myPointIndex?: number | null;
  selectedClusterId?: string | null;
  onSelectClusterId?: (clusterId: string) => void;
  heightClassName?: string;
  className?: string;
}

interface PointTooltipMeta {
  clusterName: string;
  isCentroid?: boolean;
  isSelf?: boolean;
  features?: FeatureVector7;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function pctText(value: number): string {
  return `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
}

export function PortraitScatterChart({
  variant,
  clusters,
  points,
  pcaExplainedVariance,
  myPointIndex = null,
  selectedClusterId = null,
  onSelectClusterId,
  heightClassName,
  className,
}: PortraitScatterChartProps) {
  const colorMode = useColorMode();
  const activeClusters = useMemo(
    () => clusters.filter((item) => !item.isLowActivity),
    [clusters],
  );

  const clusterByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of activeClusters) {
      map.set(c.name, c.clusterId);
      map.set(`${c.name}（质心）`, c.clusterId);
    }
    return map;
  }, [activeClusters]);

  const option = useMemo((): KryptonEChartsOption => {
    void colorMode;
    const theme = readEchartTheme();
    const palette = theme.palette;
    const isProjection = variant === 'projection';
    const isStudent = variant === 'student';

    const clusterColorMap = new Map<string, string>();
    const clusterNameMap = new Map<string, string>();
    activeClusters.forEach((c, idx) => {
      clusterColorMap.set(c.clusterId, palette[idx % palette.length] ?? theme.brand);
      clusterNameMap.set(c.clusterId, c.name);
    });

    const series: ScatterSeriesOption[] = [];
    const metaBySeries: PointTooltipMeta[][] = [];

    if (activeClusters.length > 0) {
      activeClusters.forEach((cluster) => {
        const color = clusterColorMap.get(cluster.clusterId) ?? theme.brand;
        const dimmed = selectedClusterId !== null && selectedClusterId !== cluster.clusterId;
        const memberMeta: PointTooltipMeta[] = [];
        const memberData: Array<[number, number]> = [];

        points.forEach((pt, idx) => {
          if (pt.clusterId !== cluster.clusterId) return;
          if (isStudent && myPointIndex === idx) return;
          const anon = pt as PortraitAnonymousPoint;
          memberData.push([pt.x, pt.y]);
          memberMeta.push({
            clusterName: cluster.name,
            features: anon.features,
          });
        });

        series.push({
          type: 'scatter',
          name: cluster.name,
          data: memberData,
          symbol: 'circle',
          symbolSize: isProjection ? 15 : 10,
          itemStyle: {
            color,
            opacity: dimmed ? 0.24 : 0.86,
          },
        });
        metaBySeries.push(memberMeta);

        if (cluster.centroid2d && !isStudent) {
          series.push({
            type: 'scatter',
            name: `${cluster.name}（质心）`,
            data: [[cluster.centroid2d[0], cluster.centroid2d[1]]],
            symbol: 'diamond',
            symbolSize: isProjection ? 24 : 18,
            itemStyle: {
              color,
              borderColor: theme.foreground,
              borderWidth: 2,
              opacity: dimmed ? 0.35 : 1,
            },
            z: 5,
          });
          metaBySeries.push([{ clusterName: cluster.name, isCentroid: true }]);
        }
      });
    } else {
      const fallbackMeta: PointTooltipMeta[] = [];
      const fallbackData: Array<[number, number]> = [];
      points.forEach((pt, idx) => {
        if (isStudent && myPointIndex === idx) return;
        const anon = pt as PortraitAnonymousPoint;
        fallbackData.push([pt.x, pt.y]);
        fallbackMeta.push({
          clusterName: '班级同学',
          features: anon.features,
        });
      });

      series.push({
        type: 'scatter',
        name: '班级分布',
        data: fallbackData,
        symbol: 'circle',
        symbolSize: isProjection ? 15 : 11,
        itemStyle: {
          color: theme.brand,
          opacity: 0.82,
        },
      });
      metaBySeries.push(fallbackMeta);
    }

    if (isStudent && myPointIndex !== null && points[myPointIndex]) {
      const mePt = points[myPointIndex];
      const meClusterName = clusterNameMap.get(mePt.clusterId) ?? '我的位置';
      series.push({
        type: 'scatter',
        name: '我在这里',
        data: [[mePt.x, mePt.y]],
        symbol: 'pin',
        symbolSize: 28,
        itemStyle: {
          color: theme.brand,
          borderColor: theme.foreground,
          borderWidth: 2,
        },
        z: 10,
      });
      metaBySeries.push([{ clusterName: meClusterName, isSelf: true }]);
    }

    const pc1Label = pcaExplainedVariance
      ? `主成分 PC1（解释 ${Math.round(pcaExplainedVariance[0] * 100)}% 差异）`
      : '行为主成分 PC1';
    const pc2Label = pcaExplainedVariance
      ? `主成分 PC2（解释 ${Math.round(pcaExplainedVariance[1] * 100)}% 差异）`
      : '行为主成分 PC2';

    return {
      grid: {
        top: 38,
        right: 24,
        bottom: 42,
        left: 48,
      },
      legend: {
        top: 4,
        type: 'scroll',
        data: [
          ...activeClusters.map((c) => c.name),
          ...(isStudent && myPointIndex !== null ? ['我在这里'] : []),
        ],
      },
      xAxis: {
        type: 'value',
        name: pc1Label,
        nameLocation: 'middle',
        nameGap: 26,
        min: -1.15,
        max: 1.15,
        splitNumber: 4,
      },
      yAxis: {
        type: 'value',
        name: pc2Label,
        nameLocation: 'middle',
        nameGap: 34,
        min: -1.15,
        max: 1.15,
        splitNumber: 4,
      },
      tooltip: {
        trigger: 'item',
        formatter: (rawParams: unknown) => {
          if (typeof rawParams !== 'object' || rawParams === null) return '';
          const sIdx = Reflect.get(rawParams, 'seriesIndex');
          const dIdx = Reflect.get(rawParams, 'dataIndex');
          if (typeof sIdx !== 'number' || typeof dIdx !== 'number') return '';
          const meta = metaBySeries[sIdx]?.[dIdx];
          if (!meta) return '';

          if (meta.isSelf) {
            return `<strong>我在这里</strong><br/>所属类型：${escapeHtml(meta.clusterName)}`;
          }
          if (meta.isCentroid) {
            return `<strong>${escapeHtml(meta.clusterName)}</strong> · 群体中心`;
          }
          if (isStudent || isProjection || !meta.features) {
            return `所属类型：<strong>${escapeHtml(meta.clusterName)}</strong>`;
          }
          return [
            `<strong>${escapeHtml(meta.clusterName)}</strong>（匿名点）`,
            `动手响应度：${pctText(meta.features.responsiveness)}`,
            `稳健完成度：${pctText(meta.features.completionScore)}`,
            `攻坚韧性：${pctText(meta.features.grit)}`,
            `DDL 压哨指数：${pctText(meta.features.deadlineRush)}`,
            `夜猫子指数：${pctText(meta.features.nightOwl)}`,
          ].join('<br/>');
        },
      },
      series,
    };
  }, [activeClusters, colorMode, myPointIndex, pcaExplainedVariance, points, selectedClusterId, variant]);

  return (
    <EChart
      option={option}
      className={className}
      heightClassName={heightClassName ?? (variant === 'projection' ? 'h-96' : 'h-80')}
      onSeriesClick={(seriesName) => {
        if (!onSelectClusterId) return;
        const targetId = clusterByName.get(seriesName);
        if (targetId) onSelectClusterId(targetId);
      }}
    />
  );
}
