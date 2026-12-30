import { useEffect, useRef, useState } from 'react';
import { Camera, ChevronLeft, ChevronRight, Expand, LayoutGrid, Minimize2, Monitor, RefreshCw } from 'lucide-react';
import { VIGIL_WALL_LIMIT, type VigilWallItem, type VigilWallPick } from '@hydrooj/common';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/cn';
import { getVigilDashboardCredentials, listContestStudents, type VigilStudentCard } from '@/lib/vigil-api';
import { LiveVideo } from './live-player-dialog';
import { useViewingPage } from './use-stream-lease';
import { batchPicks, canWatch, trackKey, WallPage, wallRequest, type WallModel } from './wall-subscriptions';

interface VideoWallProps {
  open: boolean;
  contestId: string;
  cameraEnabled: boolean;
  onOpenChange: (value: boolean) => void;
}

const kinds = { screen: '屏幕', camera: '摄像头' };
const failure: Record<string, string> = {
  offline: '终端离线',
  publish_timeout: '等待推流超时',
  origin_unavailable: '录像节点不可用',
  unsupported_capability: '客户端不支持',
  stream_failed: '推流失败',
  publish_failed: '启动失败',
  no_camera_device: '未检测到摄像头',
  camera_format_unavailable: '摄像头格式不可用',
  invalid_ffmpeg_args: '推流参数无效',
  media_device_in_use: '音视频设备正被占用',
  media_lease_unavailable: '媒体通道暂不可用',
  encoder_failed: '视频编码失败',
  ffmpeg_start_failed: '推流进程启动失败',
  generation_conflict: '画面状态已变更，请重试',
};

function Track({ item, student, base, large, onZoom }: {
  item: VigilWallItem;
  student: VigilStudentCard;
  base: string;
  large: boolean;
  onZoom: () => void;
}) {
  const source = kinds[item.kind];
  const caption = `${student.name || student.studentId || student.machineId} · ${student.seatLabel || student.machineId}`;
  const message = item.state === 'starting' ? '正在连接…' : failure[item.reason ?? ''] ?? '暂时不可用';
  return (
    <article
      className={cn('relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md bg-black text-white', large && 'order-first col-span-full row-span-3')}
    >
      <header className="flex min-w-0 items-center gap-1 bg-white/10 pl-1.5 text-xs">
        {item.kind === 'screen' ? <Monitor className="size-3 shrink-0" /> : <Camera className="size-3 shrink-0" />}
        <span className="min-w-0 flex-1 truncate" title={caption}>{caption}</span>
        <span className="text-2xs text-white/80">{source}</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          iconOnly
          aria-label={`${large ? '缩小' : '放大'}${caption}的${source}`}
          className="text-white hover:bg-white/15 hover:text-white"
          onClick={onZoom}
        >
          {large ? <Minimize2 /> : <Expand />}
        </Button>
      </header>
      {item.play && item.state === 'live' ? (
        <LiveVideo
          key={`${item.play.path}/${item.play.streamGeneration}`}
          className="min-h-0 flex-1"
          kind={item.kind}
          src={`${base}${item.play.path}`}
          wallGrant={item.play.grant}
        />
      ) : (
        <p role="status" className="m-auto px-2 text-center text-xs text-white/80">{source} · {message}</p>
      )}
    </article>
  );
}

function WallGrid({ items, students, base }: { items: VigilWallItem[]; students: VigilStudentCard[]; base: string }) {
  const grid = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState<string | null>(null);
  const columns = Math.ceil(Math.sqrt(items.length));
  return (
    <div
      ref={grid}
      className="grid h-full min-h-0 auto-rows-[minmax(7.5rem,1fr)] gap-1.5 overflow-auto"
      style={{ gridTemplateColumns: `repeat(${columns}, minmax(9rem, 1fr))` }}
    >
      {items.map((item) => {
        const owner = students.find((s) => s.machineId === item.machineId && s.examSessionId === item.expectedSessionId && s.bindingEpoch === item.bindingEpoch);
        const key = trackKey(item);
        if (!owner) return <p className="text-sm text-fg-muted" key={key}>该座位已换人，请刷新名单</p>;
        return (
          <Track
            key={key}
            item={item}
            student={owner}
            base={base}
            large={zoom === key}
            onZoom={() => {
              if (zoom !== key && grid.current) grid.current.scrollTop = 0;
              setZoom(zoom === key ? null : key);
            }}
          />
        );
      })}
    </div>
  );
}

function SourceRows({ students, selected, cameraEnabled, toggle }: {
  students: VigilStudentCard[];
  selected: Set<string>;
  cameraEnabled: boolean;
  toggle: (student: VigilStudentCard, kind: VigilWallPick['kind']) => void;
}) {
  return (
    <div className="min-h-0 flex-1 divide-y divide-line overflow-y-auto" aria-label="按学生选画面">
      {students.map((student) => {
        const name = student.name || student.studentId || student.machineId;
        const enabled = canWatch(student);
        return (
          <div key={student.machineId} className="flex items-center gap-1.5 py-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{name}</p>
              <p className="truncate text-2xs text-fg-muted">
                {enabled ? student.seatLabel || student.machineId : student.status === 'ended' ? '已结束' : '等待会话确认'}
              </p>
            </div>
            {(['screen', 'camera'] as const).map((kind) => {
              const active = enabled && selected.has(trackKey({
                machineId: student.machineId, expectedSessionId: student.examSessionId, bindingEpoch: student.bindingEpoch, kind,
              }));
              return (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={active ? 'soft' : 'ghost'}
                  aria-pressed={active}
                  aria-label={`${name}的${kinds[kind]}`}
                  onClick={() => toggle(student, kind)}
                  disabled={!enabled || (kind === 'camera' && !cameraEnabled)}
                >
                  {kind === 'screen' ? <Monitor /> : <Camera />}
                  {kinds[kind]}
                </Button>
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

interface Roster {
  students: VigilStudentCard[];
  generation: number;
  total: number;
  base: string;
}

function WallWorkspace({ contestId, cameraEnabled, page, move }: Pick<VideoWallProps, 'contestId' | 'cameraEnabled'> & {
  page: number;
  move: (page: number) => void;
}) {
  const [loaded, setRoster] = useState<Roster | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [selection, setSelection] = useState<VigilWallPick[]>([]);
  const [limitWarning, setLimitWarning] = useState(false);
  const [model, setModel] = useState<WallModel>({ busy: true, view: null, problem: null, preview: null });
  const [expanded, setExpanded] = useState(false);
  const lease = useRef<WallPage | null>(null);
  const visible = useViewingPage(() => lease.current?.dispose());
  useEffect(() => {
    if (visible === null) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const wall = new WallPage((request) => wallRequest(contestId, request), setModel);
    lease.current = wall;
    void wall.load();
    setLoadError(false);
    setRoster(null);
    setSelection([]);
    setLimitWarning(false);
    setExpanded(false);
    void Promise.all([
      listContestStudents(contestId, { page, pageSize: VIGIL_WALL_LIMIT, sort: 'student_id' }, { signal }),
      getVigilDashboardCredentials(signal),
    ]).then(([list, server]) => {
      if (signal.aborted) return;
      setRoster({ generation: visible, students: list.items, total: list.total, base: server.vigilBaseUrl.replace(/\/+$/, '') });
    }).catch((error: unknown) => {
      if (signal.aborted) return;
      console.warn('[vigil.wall] roster unavailable', { contestId, page, error: error instanceof Error ? error.name : 'unknown' });
      setLoadError(true);
    });
    return () => {
      controller.abort();
      wall.dispose();
      lease.current = null;
    };
  }, [contestId, page, visible]);

  if (visible === null) return null;
  const roster = loaded?.generation === visible ? loaded : null;
  const { view, preview, busy, problem } = model;
  const pages = Math.max(1, Math.ceil((roster?.total ?? 0) / VIGIL_WALL_LIMIT));
  const selected = new Set(selection.map(trackKey));
  const change = (items: VigilWallPick[]) => {
    setLimitWarning(items.length > VIGIL_WALL_LIMIT);
    if (items.length > VIGIL_WALL_LIMIT) return;
    lease.current?.discardPreview();
    setSelection(items);
  };
  const toggle = (student: VigilStudentCard, kind: VigilWallPick['kind']) => {
    const [pick] = batchPicks([student], kind);
    if (!pick) return;
    const key = trackKey(pick);
    change(selected.has(key) ? selection.filter((item) => trackKey(item) !== key) : [...selection, pick]);
  };

  return (
    <>
      <DialogHeader className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line pr-14">
        <DialogTitle className="flex items-center gap-2 pr-0"><LayoutGrid className="size-5" />视频墙</DialogTitle>
        <div className="flex items-center gap-3 text-sm tabular-nums text-fg-muted" role="status">
          <span>本页 {view?.local ?? '—'} 路</span>
          <span>全场 {view?.used ?? '—'} / {VIGIL_WALL_LIMIT} 路</span>
          <span>剩余 {view?.remaining ?? '—'} 路</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          {view?.local ? (
            <>
              <Button size="sm" variant="secondary" onClick={() => setExpanded(!expanded)}>{expanded ? '显示名单' : '收起名单'}</Button>
              <Button size="sm" variant="danger-soft" onClick={() => move(page)}>结束监看</Button>
            </>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => move(page)} aria-label="重新加载本页"><RefreshCw />刷新名单</Button>
        </div>
      </DialogHeader>
      <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
        {problem && <p role="alert" className="border-b border-line bg-danger-soft px-4 py-2 text-sm text-danger-fg">{problem}</p>}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row">
          {(!expanded || !view?.local) && (
            <aside className="flex min-h-0 w-full flex-1 flex-col border-r border-line bg-surface px-3 py-3 sm:w-80 sm:flex-none">
              <div className="flex items-center justify-between gap-2 pb-2 text-sm">
                <strong>选择画面</strong>
                <div className="flex items-center gap-1 text-xs tabular-nums">
                  <Button size="sm" variant="ghost" iconOnly aria-label="上一页" disabled={page <= 1} onClick={() => move(page - 1)}><ChevronLeft /></Button>
                  {page} / {pages}
                  <Button size="sm" variant="ghost" iconOnly aria-label="下一页" disabled={page >= pages} onClick={() => move(page + 1)}><ChevronRight /></Button>
                </div>
              </div>
              <fieldset disabled={!roster || busy} className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex gap-1 pb-2">
                  <Button size="sm" variant="secondary" onClick={() => change(batchPicks(roster?.students ?? [], 'screen'))}>全选屏幕</Button>
                  <Button size="sm" variant="secondary" disabled={!cameraEnabled} onClick={() => change(batchPicks(roster?.students ?? [], 'camera'))}>全选摄像头</Button>
                  <Button size="sm" variant="secondary" disabled={!cameraEnabled} onClick={() => change(batchPicks(roster?.students ?? [], 'both'))}>双画面</Button>
                </div>
                <p className="pb-2 text-xs text-fg-muted">
                  {cameraEnabled ? '可混选。双画面选中本页前 25 位可监看的学生。' : '本场未开启摄像头。'}
                  翻页或刷新会结束本页监看。
                </p>
                {roster?.students.length ? (
                  <SourceRows students={roster.students} selected={selected} cameraEnabled={cameraEnabled} toggle={toggle} />
                ) : (
                  <p role="status" className="py-8 text-center text-sm text-fg-muted">
                    {loadError ? '名单加载失败，请刷新' : roster ? '本页暂无学生' : '正在读取考生名单…'}
                  </p>
                )}
                <div className="mt-auto shrink-0 space-y-2 border-t border-line pt-2">
                  <div className="flex items-center justify-between text-sm">
                    <span>已选 <strong className="tabular-nums">{selection.length}</strong> 路</span>
                    <Button variant="ghost" size="sm" onClick={() => change([])}>清空选择</Button>
                  </div>
                  {limitWarning && <p role="alert" className="text-sm text-danger-fg">最多选择 50 路，请先取消一个画面。</p>}
                  {preview ? (
                    <>
                      <p className="text-xs text-fg-muted">应用后全场共 {preview.projected} 路，替换本页当前画面。</p>
                      <Button className="w-full" onClick={() => void lease.current?.confirm(selection)}>确认监看</Button>
                    </>
                  ) : (
                    <Button className="w-full" disabled={!selection.length} onClick={() => void lease.current?.preview(selection)}>预览选择</Button>
                  )}
                </div>
              </fieldset>
            </aside>
          )}
          <section className="min-h-0 min-w-0 flex-1 bg-surface-sunken p-2" aria-label="实时画面">
            {roster && view?.items.length ? <WallGrid items={view.items} students={roster.students} base={roster.base} /> : (
              <div className="flex h-full flex-col items-center justify-center gap-3 text-center text-fg-muted">
                <LayoutGrid className="size-8 text-fg-subtle" />
                <p className="text-sm">{preview ? '确认后开始播放所选画面' : '选择学生的画面，再预览本场剩余名额'}</p>
              </div>
            )}
          </section>
        </div>
      </DialogBody>
    </>
  );
}

export function VideoWall({ open, contestId, cameraEnabled, onOpenChange }: VideoWallProps) {
  const [position, setPosition] = useState({ page: 1, generation: 0 });
  if (!open) return null;
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="screen" closeLabel="关闭视频墙">
        <WallWorkspace
          key={`${contestId}/${cameraEnabled}/${position.generation}`}
          contestId={contestId}
          cameraEnabled={cameraEnabled}
          page={position.page}
          move={(page) => setPosition((prev) => ({ page, generation: prev.generation + 1 }))}
        />
      </DialogContent>
    </Dialog>
  );
}
