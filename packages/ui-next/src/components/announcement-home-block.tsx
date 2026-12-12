import { ArrowRight, Pin } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import { Panel } from '@/components/ui/panel';
import { domainPath } from '@/lib/domain-path';
import { AnnouncementFailure, categoryTone, useAnnouncementFeed } from './announcement-feed';
import { cn } from '@/lib/cn';

export function AnnouncementHomeBlock() {
  const { result, retry } = useAnnouncementFeed('homepage');
  if (!result) return null;
  if ('error' in result) return <AnnouncementFailure message={result.error} retry={retry} />;
  const { docs } = result;
  if (!docs.length) return null;

  return (
    <Panel
      title="最新公告"
      flush
      actions={(
        <Button asChild variant="ghost" size="sm">
          <a href={domainPath('/announce')}>
            查看全部
            <ArrowRight />
          </a>
        </Button>
      )}
    >
      <ul className="divide-y divide-line-subtle">
        {docs.map((doc) => (
          <li key={doc._id}>
            <a
              href={domainPath(`/announce/${doc._id}`)}
              className={cn('flex min-h-11 min-w-0 items-center gap-3 px-4 py-2.5 hover:bg-surface-hover', doc.pin && 'bg-brand-soft')}
            >
              {doc.pin ? <Pin className="size-3.5 shrink-0 text-warning-fg" /> : <span className="size-3.5 shrink-0" />}
              <Badge tone={categoryTone(doc.categoryColor)} size="sm" className="max-w-24 min-w-0 shrink-0 truncate">
                {doc.categoryName}
              </Badge>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{doc.title}</span>
              <span className="shrink-0 text-xs text-fg-subtle">
                <DateTime value={doc.publishAt} mode="date" />
              </span>
            </a>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
