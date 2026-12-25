import { useMemo, useState } from 'react';
import {
  GroupRefPicker,
  normalizeGroupRefOption,
  type GroupRefKind,
  type GroupRefOption,
  type GroupRefOrigin,
  type GroupRefState,
} from '@/components/teach/group-ref-picker';
import { Button } from '@/components/ui/button';

export interface StatsGroupChoice {
  _id: string;
  name: string;
  schoolName?: string | null;
  archivedAt?: string | null;
  state?: GroupRefState;
  kind?: GroupRefKind;
  attachable?: boolean;
  origin?: GroupRefOrigin;
}

export function StatsGroupFields({
  groups,
  selectedIds,
  hint,
}: {
  groups: StatsGroupChoice[];
  selectedIds: string[];
  hint: string;
}) {
  const options = useMemo<GroupRefOption[]>(
    () =>
      [...groups]
        .sort((left, right) => {
          const leftSchool = left.schoolName ?? '';
          const rightSchool = right.schoolName ?? '';
          if (leftSchool !== rightSchool) return leftSchool.localeCompare(rightSchool, 'zh-CN');
          return left.name.localeCompare(right.name, 'zh-CN') || left._id.localeCompare(right._id);
        })
        .map((group) => normalizeGroupRefOption(group)),
    [groups],
  );
  const [selected, setSelected] = useState<GroupRefOption[]>(() => {
    const byId = new Map(options.map((group) => [group.id, group]));
    return selectedIds.flatMap((id) => {
      const group = byId.get(id);
      return group ? [group] : [];
    });
  });

  return (
    <div className="min-w-0 flex-1 space-y-1.5" role="group" aria-label="用户组">
      <p className="text-xs text-fg-subtle">用户组</p>
      {options.length ? (
        <GroupRefPicker
          options={options}
          value={selected}
          onChange={setSelected}
          name="groupIds"
          placeholder="搜索用户组"
          emptyText="没有匹配的用户组"
          minHeight={40}
        />
      ) : (
        <p className="text-sm text-fg-muted">暂无用户组</p>
      )}
      <p className="text-xs text-fg-subtle">{hint}</p>
    </div>
  );
}

export function StatsGroupFilterForm({
  action,
  hidden = {},
  groups,
  selectedIds,
  hint,
}: {
  action: string;
  hidden?: Record<string, string>;
  groups: StatsGroupChoice[];
  selectedIds: string[];
  hint: string;
}) {
  return (
    <form method="get" action={action} className="flex w-full min-w-0 flex-col gap-3 sm:flex-row sm:items-end">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <StatsGroupFields groups={groups} selectedIds={selectedIds} hint={hint} />
      <Button type="submit" variant="secondary" className="shrink-0">
        查看
      </Button>
    </form>
  );
}
