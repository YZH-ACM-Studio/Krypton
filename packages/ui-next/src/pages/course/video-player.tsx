import { isRecord } from '@hydrooj/common';
import { useEffect, useRef, useState } from 'react';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Panel } from '@/components/ui/panel';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import {
  clampPlaybackRate,
  COURSE_VIDEO_HEARTBEAT_MS,
  COURSE_VIDEO_RATES,
  coveragePercent,
  heartbeatCovered,
  shouldBlockForwardSeek,
} from '@/lib/course-video-watch';
import type { CourseStudentVideo } from './types';

export type CourseVideoProgress = Pick<CourseStudentVideo, 'id' | 'contentRevision' | 'lastPosition' | 'coverageRatio' | 'completed'>;

interface PlaybackProps {
  courseId: string;
  onProgress: (saved: CourseVideoProgress) => void;
}

async function saveProgress(url: string, body: URLSearchParams) {
  const response = await fetchHydroResponse(url, {
    method: 'POST',
    body,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  }, '观看进度保存失败');
  if (!response.ok) throw new Error(await readHydroResponseError(response, '观看进度保存失败'));
  const result: unknown = await response.json();
  if (!isRecord(result)
    || typeof result.lastPosition !== 'number' || !Number.isFinite(result.lastPosition) || result.lastPosition < 0
    || typeof result.coverageRatio !== 'number' || result.coverageRatio < 0 || result.coverageRatio > 1
    || typeof result.completed !== 'boolean') {
    throw new TypeError('观看进度响应无效');
  }
  return { lastPosition: result.lastPosition, coverageRatio: result.coverageRatio, completed: result.completed };
}

export function CourseVideoPlayer({
  courseId,
  video,
  onProgress,
}: PlaybackProps & { video: CourseStudentVideo }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  // The playlist mounts a new player for each video revision. Later acknowledgments must not seek the playing video.
  const resumePosition = useRef(video.lastPosition);
  const [rate, setRate] = useState(1);
  const [error, setError] = useState('');

  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    const url = domainPath(`/course/${courseId}/video/${video.id}/progress`);
    let lastLegal = resumePosition.current;
    let visiblePosition = lastLegal;
    let from = lastLegal;
    let target = lastLegal;
    let attempts = 0;
    let saving = false;
    let disposed = false;
    node.currentTime = lastLegal;

    // Coalesce timer ticks and the final frame while one request is pending.
    const flush = async () => {
      if (saving) return;
      saving = true;
      try {
        while (!disposed && document.visibilityState === 'visible') {
          const sampled = target;
          const covered = heartbeatCovered(from, sampled);
          if (!covered && !attempts) return;
          const body = new URLSearchParams({
            contentRevision: String(video.contentRevision),
            position: String(covered ? covered[1] : lastLegal),
            playbackRate: String(clampPlaybackRate(node.playbackRate)),
            visible: 'true',
            seekForwardAttempts: String(attempts),
            ...(covered ? { covered: JSON.stringify(covered) } : {}),
          });
          attempts = 0;
          try {
            const saved = await saveProgress(url, body);
            onProgress({ id: video.id, contentRevision: video.contentRevision, ...saved });
            if (disposed) return;
            if (!covered) continue;
            if (saved.lastPosition < covered[1]) {
              lastLegal = saved.lastPosition;
              visiblePosition = lastLegal;
              from = lastLegal;
              target = lastLegal;
              node.pause();
              node.currentTime = lastLegal;
              setError(`观看进度未确认，请从第 ${Math.floor(lastLegal)} 秒继续播放。`);
              return;
            }
            // A rewind during the request starts its own interval.
            if (from === covered[0]) from = covered[1];
            setError('');
          } catch (cause) {
            if (disposed) return;
            console.error('[course-video] Saving progress failed', { courseId, videoId: video.id, covered, cause });
            const message = cause instanceof Error && !(cause instanceof SyntaxError) ? cause.message : '观看进度保存失败';
            setError(`${message}。请从第 ${Math.floor(from)} 秒继续播放。`);
            if (target === sampled && !attempts) return;
          }
        }
      } finally {
        saving = false;
      }
    };
    const recordFrame = () => {
      visiblePosition = Math.min(node.currentTime, video.durationMs / 1000);
      lastLegal = Math.max(lastLegal, visiblePosition);
    };
    const sample = () => {
      if (node.seeking || document.visibilityState !== 'visible') return;
      recordFrame();
      target = visiblePosition;
      void flush();
    };
    const blockSeek = () => {
      if (document.visibilityState !== 'visible') return;
      if (shouldBlockForwardSeek(node.currentTime, lastLegal)) {
        node.currentTime = lastLegal;
        attempts += 1;
        void flush();
      } else if (node.currentTime < from) {
        from = node.currentTime;
        target = from;
      }
      visiblePosition = node.currentTime;
    };
    const onTime = () => {
      if (!node.paused && !node.seeking && document.visibilityState === 'visible') recordFrame();
    };
    const onRate = () => {
      const next = clampPlaybackRate(node.playbackRate);
      if (next !== node.playbackRate) node.playbackRate = next;
      setRate(next);
    };
    const pauseIfHidden = () => {
      if (document.visibilityState !== 'visible') node.pause();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return node.pause();
      // Media keys can resume a hidden player, including during a replay.
      if (node.currentTime !== visiblePosition) node.currentTime = visiblePosition;
      void flush();
    };
    node.addEventListener('play', pauseIfHidden);
    node.addEventListener('seeking', blockSeek);
    node.addEventListener('timeupdate', onTime);
    node.addEventListener('ended', sample);
    node.addEventListener('ratechange', onRate);
    document.addEventListener('visibilitychange', onVisibilityChange);
    const timer = window.setInterval(() => {
      if (!node.paused) sample();
    }, COURSE_VIDEO_HEARTBEAT_MS);
    return () => {
      disposed = true;
      node.removeEventListener('play', pauseIfHidden);
      node.removeEventListener('seeking', blockSeek);
      node.removeEventListener('timeupdate', onTime);
      node.removeEventListener('ended', sample);
      node.removeEventListener('ratechange', onRate);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(timer);
    };
  }, [courseId, video.id, video.contentRevision, video.durationMs, onProgress]);

  return (
    <Panel>
      <div className="flex flex-col gap-3">
        <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
          <div className="min-w-0 flex-1">
            <h3 className="min-w-0 truncate text-sm font-semibold text-fg">{video.title}</h3>
            <p className="mt-0.5 text-xs text-fg-subtle">
              {video.completed ? '已看完' : `已覆盖 ${coveragePercent(video.coverageRatio)}%`}
              <span className="ml-2">按播放规则看完，不是监考证明。</span>
            </p>
          </div>
          <MiniTabs
            aria-label="播放速度"
            size="sm"
            value={String(rate)}
            onValueChange={(next) => {
              const item = Number(next);
              const node = ref.current;
              if (!node || !Number.isFinite(item)) return;
              node.playbackRate = item;
              setRate(item);
            }}
            items={COURSE_VIDEO_RATES.map((item) => ({ value: String(item), label: `${item}×` }))}
          />
        </div>
        <video
          ref={ref}
          className="block aspect-video w-full min-w-0 rounded-lg bg-surface-sunken object-contain"
          src={domainPath(video.playUrl)}
          controls
          controlsList="nodownload noplaybackrate"
          disablePictureInPicture
          playsInline
          preload="metadata"
          onContextMenu={(event) => event.preventDefault()}
        />
        {error ? (
          <p role="alert" className="text-xs text-danger-fg">
            {error}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}

export function CourseVideoPlaylist({ courseId, videos, onProgress }: PlaybackProps & { videos: CourseStudentVideo[] }) {
  if (!videos.length) return null;
  return (
    <div className="flex flex-col gap-3">
      {videos.map((video) => (
        <CourseVideoPlayer key={`${video.id}:${video.contentRevision}`} courseId={courseId} video={video} onProgress={onProgress} />
      ))}
    </div>
  );
}
