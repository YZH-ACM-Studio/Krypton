/**
 * RecordingPlaybackDialog — DVR mp4 playback for a single student.
 *
 * Shows only when `contest.recordEnabled = true`. Pulls the full recording
 * index for the contest from vigil-server, lets the proctor:
 *   - flip between screen / camera streams
 *   - seek across finalized recording sessions
 *   - scrub via the standard `<video>` controls
 *
 * Recordings are served as static mp4 through Caddy's /vigil-hls/recordings/*
 * route (no HLS — these are single-file dvr segments, mp4 muxing is done by
 * SRS at segment close).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Download, Film, Pause, Play, Trash2, X } from 'lucide-react';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { MiniTabs } from '@/components/ui/mini-tabs';
import {
  isAbortError,
  recordingPlaybackUrl,
  listContestRecordings,
  prepareBrowserDownload,
  recordingBelongsToStudent,
  requestRecordingDownload,
  startBrowserDownload,
  type VigilRecording,
  type VigilStudentCard,
  VigilOfflineError,
} from '@/lib/vigil-api';
import { useBootstrap } from '@/lib/bootstrap';
import { RecordingDeleteDialog } from '@/pages/vigil/recording-delete-dialog';
import { hasRecordingTiming, probeRecordingDuration } from '@/pages/vigil/recording-timeline';

interface RecordingPlaybackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  contestId: string;
  student: VigilStudentCard;
}

type StreamType = 'screen' | 'camera';

export function RecordingPlaybackDialog({ open, onOpenChange, contestId, student }: RecordingPlaybackDialogProps) {
  const bs = useBootstrap();
  const [streamType, setStreamType] = useState<StreamType>('screen');
  const [items, setItems] = useState<VigilRecording[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [deleteRecording, setDeleteRecording] = useState<VigilRecording | null>(null);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const controller = new AbortController();
    let cancelled = false;
    setLoading(true);
    setItems(null);
    setErr(null);
    setDownloadError(null);
    setDeleteRecording(null);
    listContestRecordings(contestId, { signal: controller.signal })
      .then((rows) => {
        if (cancelled || controller.signal.aborted) return;
        setItems(rows);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled || controller.signal.aborted || isAbortError(e)) return;
        if (e instanceof VigilOfflineError) {
          setErr('反作弊服务不可用，无法加载录屏。');
        } else {
          setErr(e instanceof Error && e.message ? e.message : '加载录屏列表失败');
        }
        setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, contestId, student.uid, student.examSessionId, student.machineId, reloadVersion]);

  // Filter by student identity + selected stream type, sorted by startTs asc so
  // the dropdown reads naturally as "earliest → latest".
  const studentUid = student.uid;
  const studentExamSessionId = student.examSessionId;
  const candidates = useMemo(
    () =>
      (items || [])
        .filter(
          (recording) =>
            recordingBelongsToStudent(recording, {
              uid: studentUid,
              examSessionId: studentExamSessionId,
              machineId: '',
              name: '',
              status: 'online',
              eventCount: 0,
            }) && recording.streamType === streamType,
        )
        .sort((a, b) => new Date(a.startTs).getTime() - new Date(b.startTs).getTime()),
    [items, studentUid, studentExamSessionId, streamType],
  );

  const totalBytes = useMemo(() => candidates.reduce((s, c) => s + (c.size || 0), 0), [candidates]);

  const downloadRecording = useCallback(
    async (recording: VigilRecording) => {
      let downloadTarget: Window;
      try {
        downloadTarget = prepareBrowserDownload();
      } catch (reason) {
        setDownloadError(reason instanceof Error ? reason.message : '无法打开下载窗口');
        return;
      }
      setDownloadingId(recording.recordingId);
      setDownloadError(null);
      try {
        const url = await requestRecordingDownload(contestId, { recordingId: recording.recordingId }, { uid: bs.user.id, displayName: bs.user.name });
        startBrowserDownload(url, downloadTarget);
      } catch (reason) {
        downloadTarget.close();
        setDownloadError(reason instanceof Error ? reason.message : '申请录像下载失败');
      } finally {
        setDownloadingId(null);
      }
    },
    [bs.user.id, bs.user.name, contestId],
  );

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent size="full" className="max-sm:h-[85dvh]" showCloseButton={false}>
          <DialogHeader className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate pr-0">
                录屏回放 · {student.name}
                {student.studentId && <span className="ml-2 font-mono text-xs font-normal text-fg-subtle">{student.studentId}</span>}
              </DialogTitle>
            </div>
            <Button type="button" size="sm" variant="ghost" iconOnly aria-label="关闭" title="关闭" onClick={() => onOpenChange(false)}>
              <X />
            </Button>
          </DialogHeader>

          <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
            <div className="flex flex-wrap items-center gap-3 border-b border-line bg-surface-sunken px-4 py-2">
              <MiniTabs
                size="sm"
                aria-label="录屏画面"
                value={streamType}
                onValueChange={setStreamType}
                items={[
                  { value: 'screen', label: '屏幕' },
                  { value: 'camera', label: '摄像头' },
                ]}
              />

              <Button type="button" variant="ghost" size="sm" disabled={loading} onClick={() => setReloadVersion((value) => value + 1)}>
                刷新录像
              </Button>

              {candidates.length > 0 && (
                <p className="ml-auto text-2xs text-fg-subtle tabular">
                  {candidates.length} 段 · 累计播放时长 · {formatBytes(totalBytes)}
                </p>
              )}
              {downloadError ? <p className="w-full text-xs text-danger-fg">{downloadError}</p> : null}
            </div>

            <div className="relative min-h-0 flex-1 bg-black">
              {loading ? (
                <div className="flex h-full items-center justify-center text-xs text-white">加载录屏列表…</div>
              ) : err ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-white">
                  <AlertCircle className="size-6 text-warning-fg" />
                  <p>{err}</p>
                </div>
              ) : !candidates.length ? (
                <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-white">
                  <Film className="size-8" />
                  <p>此学生在当前比赛暂无 {streamType === 'screen' ? '屏幕' : '摄像头'} 录屏。</p>
                </div>
              ) : (
                <UnifiedTimelinePlayer
                  key={JSON.stringify([contestId, student.uid, student.examSessionId, student.machineId, streamType])}
                  chunks={candidates}
                  downloadingId={downloadingId}
                  onDelete={setDeleteRecording}
                  onDownload={(recording) => void downloadRecording(recording)}
                />
              )}
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
      {deleteRecording ? (
        <RecordingDeleteDialog
          open
          onOpenChange={(next) => {
            if (!next) setDeleteRecording(null);
          }}
          scope={{ cid: contestId, recordingId: deleteRecording.recordingId }}
          onDeleted={() => setReloadVersion((value) => value + 1)}
        />
      ) : null}
    </>
  );
}

/**
 * Concatenate a stream's recordings into one media-time seek bar.
 * Scrubbing maps the global position → (chunk, in-chunk offset), swaps the
 * <video> src when the chunk changes, and auto-advances on chunk end.
 * New durations come from the API; legacy zero-duration rows require a read-only
 * media probe. This is elapsed playback time, not a wall-clock evidence timeline.
 */
function UnifiedTimelinePlayer({
  chunks,
  downloadingId,
  onDelete,
  onDownload,
}: {
  chunks: VigilRecording[];
  downloadingId: string | null;
  onDelete: (chunk: VigilRecording) => void;
  onDownload: (chunk: VigilRecording) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [activeIdx, setActiveIdx] = useState(0);
  const [globalTime, setGlobalTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [durationError, setDurationError] = useState<string | null>(null);
  const [durationLoading, setDurationLoading] = useState(true);
  const [probeVersion, setProbeVersion] = useState(0);

  const chunksRef = useRef(chunks);
  chunksRef.current = chunks;
  const chunksSignature = useMemo(
    () => JSON.stringify(chunks.map((c) => [c.recordingId, c.url, c.filename, c.durationMs, c.startTs, c.endTs, c.streamType])),
    [chunks],
  );

  // Probe chunk durations (metadata only; cheap). Prefer the API value.
  useEffect(() => {
    const snapshot = chunksRef.current;
    let cancelled = false;
    setDurationLoading(true);
    setDurationError(null);
    (async () => {
      try {
        const next: Record<string, number> = {};
        for (const c of snapshot) {
          if (cancelled) return;
          next[c.recordingId] = hasRecordingTiming(c) ? c.durationMs / 1000 : await probeRecordingDuration(recordingPlaybackUrl(c));
        }
        if (!cancelled) setDurations(next);
      } catch (reason) {
        if (!cancelled) setDurationError(reason instanceof Error ? reason.message : '无法读取录像时长，请重试。');
      } finally {
        if (!cancelled) setDurationLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chunksSignature, probeVersion]);

  const layout = useMemo(() => {
    let acc = 0;
    const segs = chunks.map((c) => {
      const dur = durations[c.recordingId] ?? 0;
      const seg = { chunk: c, start: acc, dur };
      acc += dur;
      return seg;
    });
    return { segs, total: acc };
  }, [chunks, durations]);

  // Reset to the start when the chunk set (stream type) changes.
  useEffect(() => {
    setActiveIdx(0);
    setGlobalTime(0);
    setPlaying(false);
  }, [chunksSignature]);

  const seekToGlobal = useCallback(
    (t: number) => {
      if (durationLoading || durationError) return;
      const total = layout.total || 0;
      const clamped = Math.max(0, Math.min(t, total));
      let idx = layout.segs.findIndex((s) => clamped < s.start + s.dur);
      if (idx < 0) idx = Math.max(0, layout.segs.length - 1);
      const offset = clamped - (layout.segs[idx]?.start ?? 0);
      setGlobalTime(clamped);
      if (idx !== activeIdx) {
        pendingSeekRef.current = offset;
        setActiveIdx(idx);
      } else if (videoRef.current) {
        try {
          videoRef.current.currentTime = offset;
        } catch {
          /* not ready */
        }
      }
    },
    [layout, activeIdx, durationLoading, durationError],
  );

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
      setPlaying(true);
    } else {
      v.pause();
      setPlaying(false);
    }
  }, []);

  const activeChunk = chunks[activeIdx];
  const activeStart = layout.segs[activeIdx]?.start ?? 0;
  if (!chunks.length) return null;

  return (
    <div className="flex h-full flex-col">
      {chunks.some((chunk) => !hasRecordingTiming(chunk)) ? (
        <p className="bg-surface-sunken px-4 py-2 text-xs text-warning-fg">历史录像缺少起止时间元数据。进度条按视频时长拼接，不代表考试钟点或断流间隔。</p>
      ) : null}
      {durationLoading ? <p className="bg-surface-sunken px-4 py-2 text-xs text-fg">正在读取录像时长…</p> : null}
      {durationError ? (
        <div role="alert" className="flex items-center gap-2 bg-surface-sunken px-4 py-2 text-xs text-danger-fg">
          {durationError}<Button size="sm" variant="secondary" onClick={() => setProbeVersion((value) => value + 1)}>重试</Button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        <video
          ref={videoRef}
          key={activeChunk?.recordingId}
          src={activeChunk ? recordingPlaybackUrl(activeChunk) : undefined}
          playsInline
          className="h-full w-full object-contain"
          onLoadedMetadata={() => {
            const v = videoRef.current;
            if (!v) return;
            if (pendingSeekRef.current != null) {
              try {
                v.currentTime = pendingSeekRef.current;
              } catch {
                /* ignore */
              }
              pendingSeekRef.current = null;
            }
            if (playing) v.play().catch(() => {});
          }}
          onTimeUpdate={() => {
            const v = videoRef.current;
            if (v) setGlobalTime(activeStart + v.currentTime);
          }}
          onEnded={() => {
            if (activeIdx < chunks.length - 1) {
              pendingSeekRef.current = 0;
              setActiveIdx(activeIdx + 1);
            } else {
              setPlaying(false);
            }
          }}
          onClick={togglePlay}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-line bg-surface-sunken px-4 py-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          aria-label={playing ? '暂停' : '播放'}
          title={playing ? '暂停' : '播放'}
          onClick={togglePlay}
        >
          {playing ? <Pause /> : <Play />}
        </Button>
        <span className="w-16 shrink-0 text-right font-mono text-2xs text-fg tabular">{formatClock(globalTime)}</span>
        <div
          role="slider"
          tabIndex={0}
          aria-label="点击跳转（累计播放时长）"
          aria-disabled={durationLoading || !!durationError}
          aria-valuemin={0}
          aria-valuemax={Math.round(layout.total || 0)}
          aria-valuenow={Math.round(globalTime)}
          className="relative h-1.5 min-w-16 flex-1 cursor-pointer rounded-full bg-line outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = rect.width === 0 ? 0 : (e.clientX - rect.left) / rect.width;
            seekToGlobal(ratio * (layout.total || 0));
          }}
          onKeyDown={(event) => {
            const step = Math.max(layout.total * 0.05, 1);
            if (event.key === 'ArrowRight') {
              event.preventDefault();
              seekToGlobal(globalTime + step);
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault();
              seekToGlobal(globalTime - step);
            } else if (event.key === 'Home') {
              event.preventDefault();
              seekToGlobal(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              seekToGlobal(layout.total || 0);
            }
          }}
          title="点击跳转（累计播放时长）"
        >
          {layout.segs.slice(1).map((s) => (
            <span
              key={s.chunk.recordingId}
              className="absolute top-1/2 h-2 w-px -translate-y-1/2 bg-fg-subtle"
              style={{ left: `${layout.total ? (s.start / layout.total) * 100 : 0}%` }}
            />
          ))}
          <span
            className="absolute top-0 left-0 h-full rounded-full bg-brand"
            style={{ width: `${layout.total ? Math.min(100, (globalTime / layout.total) * 100) : 0}%` }}
          />
        </div>
        <span className="w-16 shrink-0 font-mono text-2xs text-fg tabular">{formatClock(layout.total)}</span>
        <Button
          type="button"
          variant="danger-soft"
          size="sm"
          iconOnly
          aria-label="删除当前录像分段"
          title="删除当前录像分段"
          onClick={() => onDelete(activeChunk)}
        >
          <Trash2 />
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line bg-surface-sunken px-4 py-2">
        <span className="shrink-0 text-2xs text-fg-subtle">分段下载</span>
        {chunks.map((chunk, index) => (
          <Button
            key={chunk.recordingId}
            type="button"
            variant="secondary"
            size="sm"
            disabled={downloadingId === chunk.recordingId}
            onClick={() => onDownload(chunk)}
            className="shrink-0"
            title={`下载第 ${index + 1} 段录像`}
          >
            <Download />第 {index + 1} 段
          </Button>
        ))}
      </div>
    </div>
  );
}

/* ─── Formatting helpers ───────────────────────────────────────────────── */

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(ss)}` : `${pad2(m)}:${pad2(ss)}`;
}

function formatBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)} MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
