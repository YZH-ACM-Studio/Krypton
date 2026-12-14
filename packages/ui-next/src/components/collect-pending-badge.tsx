/**
 * Topbar FolderInput icon + pending file-collect count.
 * Fetches GET /api/collect/pending and links to /collect.
 */
import { isRecord } from '@hydrooj/common';
import { useEffect, useState } from 'react';
import { FolderInput } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { coalesceCollectPending } from '@/lib/collect-pending';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse } from '@/lib/error-presenter';

function parsePendingCount(body: unknown): number {
  if (!isRecord(body)) return 0;
  if (typeof body.count !== 'number' || !Number.isFinite(body.count)) return 0;
  return Math.max(0, Math.floor(body.count));
}

export function CollectPendingBadge() {
  const [count, setCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    coalesceCollectPending(() => fetchHydroResponse(domainPath('/api/collect/pending'), { headers: { Accept: 'application/json' } }))
      .then((body: unknown) => {
        if (cancelled) return;
        setCount(parsePendingCount(body));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <Button asChild variant="ghost" size="icon" className="relative">
      <a href={domainPath('/collect')} title="文件收集" aria-label="文件收集">
        <FolderInput />
        {count > 0 && (
          <Badge variant="solid" tone="danger" size="sm" className="absolute -top-0.5 -right-0.5">
            {count > 9 ? '9+' : count}
          </Badge>
        )}
      </a>
    </Button>
  );
}
