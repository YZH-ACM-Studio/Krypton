import { Plus } from 'lucide-react';
import { domainPath } from '@/lib/domain-path';
import { Button } from './ui/button';

export function ProblemMineCreateAction({ allowed }: { allowed: boolean }) {
  if (!allowed) return null;
  return (
    <Button asChild className="h-auto min-h-11 w-full gap-1 sm:ml-auto sm:w-auto">
      <a href={domainPath('/problem/create')}>
        <Plus className="size-3.5" />
        新建题目
      </a>
    </Button>
  );
}
