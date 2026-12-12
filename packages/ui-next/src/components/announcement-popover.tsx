import { Megaphone, Pin } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import { StatusDot } from '@/components/ui/display';
import { Popover } from '@/components/ui/menu';
import { domainPath } from '@/lib/domain-path';
import { AnnouncementFailure, categoryTone, useAnnouncementFeed } from './announcement-feed';

export function AnnouncementPopover({ signedIn }: { signedIn: boolean }) {
  const { result, retry } = useAnnouncementFeed('unread', signedIn);
  if (!signedIn) return null;
  const count = result && 'count' in result ? result.count : 0;

  return (
    <Popover
      placement="bottom-end"
      // ds-allow DS004: 弹层首选 w-80，窄屏上限必须是视口减去 1rem，间距阶梯没有这一档
      className="w-80 max-w-[calc(100vw-1rem)]"
      trigger={(props) => (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="relative"
          title="公告"
          aria-label="公告"
          {...props}
        >
          <Megaphone />
          {count > 0 && (
            <Badge variant="solid" tone="danger" size="sm" className="absolute -top-0.5 -right-0.5">
              {count > 9 ? '9+' : count}
            </Badge>
          )}
        </Button>
      )}
    >
      <div className="sticky top-0 z-10 flex items-center justify-between border-b border-line-subtle bg-surface-raised px-4 py-2.5">
        <span className="text-sm font-medium text-fg">公告</span>
        {count > 0 && (
          <Badge tone="neutral" size="sm">
            {count}
            {' '}
            条未读
          </Badge>
        )}
      </div>
      {!result ? (
        <p className="px-4 py-8 text-center text-xs text-fg-subtle">加载中…</p>
      ) : 'error' in result ? (
        <AnnouncementFailure message={result.error} retry={retry} />
      ) : result.docs.length === 0 ? (
        <p className="px-4 py-8 text-center text-xs text-fg-subtle">没有未读公告</p>
      ) : (
        <ul className="divide-y divide-line-subtle">
          {result.docs.map((doc) => (
            <li key={doc._id}>
              <a href={domainPath(`/announce/${doc._id}`)} className="flex items-start gap-2 px-4 py-3 hover:bg-surface-hover">
                <StatusDot tone="brand" className="mt-1.5" />
                {doc.pin && <Pin className="mt-0.5 size-3.5 shrink-0 text-warning-fg" />}
                <Badge tone={categoryTone(doc.categoryColor)} size="sm" className="max-w-24 min-w-0 shrink-0 truncate">
                  {doc.categoryName}
                </Badge>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-fg">{doc.title}</span>
                  <span className="mt-0.5 block text-2xs text-fg-subtle">
                    <DateTime value={doc.publishAt} mode="relative" />
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      <div className="sticky bottom-0 border-t border-line-subtle bg-surface-raised px-4 py-2">
        <Button asChild variant="link" size="sm">
          <a href={domainPath('/announce')}>查看全部公告 →</a>
        </Button>
      </div>
    </Popover>
  );
}
