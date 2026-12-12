import { isRecord } from '@hydrooj/common';
import { useEffect, useState } from 'react';
import type { BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

interface Notice {
  _id: string;
  title: string;
  categoryName: string;
  categoryColor: string;
  pin: boolean;
  publishAt: string;
}

const tones: Record<string, BadgeTone> = {
  gray: 'neutral', amber: 'warning', blue: 'info', purple: 'violet', green: 'success', rose: 'danger', sky: 'info',
};

export function categoryTone(color: string): BadgeTone {
  return tones[color] ?? 'neutral';
}

function isNotice(value: unknown): value is Notice {
  return isRecord(value) && typeof value._id === 'string' && typeof value.title === 'string'
    && typeof value.categoryName === 'string' && typeof value.categoryColor === 'string'
    && typeof value.pin === 'boolean' && typeof value.publishAt === 'string';
}

type Feed = 'unread' | 'homepage';
type Result = { docs: Notice[]; count: number } | { error: string };

async function loadFeed(feed: Feed): Promise<Result> {
  const response = await fetchHydroResponse(domainPath(`/api/announce/${feed}`), { headers: { Accept: 'application/json' } });
  if (!response.ok) return { error: await readHydroResponseError(response, '公告加载失败') };
  const body: unknown = await response.json();
  if (!isRecord(body) || !Array.isArray(body.docs) || !body.docs.every(isNotice)) throw new TypeError('公告列表无效');
  const count = feed === 'unread' ? body.count : body.docs.length;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < body.docs.length || (count > 0 && !body.docs.length)) {
    throw new TypeError('公告数量与列表不符');
  }
  return { docs: body.docs, count };
}

export function useAnnouncementFeed(feed: Feed, enabled = true) {
  const [result, setResult] = useState<Result | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void loadFeed(feed).then((data) => {
      if (active) setResult(data);
    }, (cause: unknown) => {
      if (!active) return;
      console.error('Announcement feed failed', { feed, cause });
      setResult({ error: '公告加载失败' });
    });
    return () => { active = false; };
  }, [feed, enabled, attempt]);
  function retry() {
    setResult(null);
    setAttempt((n) => n + 1);
  }
  return { result, retry };
}

export function AnnouncementFailure({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div role="alert" className="flex items-center justify-between gap-2 px-4 py-2 text-sm text-danger-fg">
      {message}
      <Button type="button" variant="ghost" size="sm" onClick={retry}>重试</Button>
    </div>
  );
}
