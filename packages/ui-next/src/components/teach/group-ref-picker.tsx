import { useMemo } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { MultiSelect } from '@/components/ui/multi-select';

export type GroupRefState = 'active' | 'archived' | 'deleted';
export type GroupRefKind = 'own' | 'school' | 'other-teacher' | 'unknown';
export type GroupRefOrigin = 'local' | 'classsignin';

export interface GroupRefOption {
  id: string;
  name: string | null;
  schoolName: string | null;
  state: GroupRefState;
  kind: GroupRefKind;
  attachable: boolean;
  origin?: GroupRefOrigin;
}

export interface GroupRefLike {
  id?: string;
  _id?: string;
  name: string | null;
  schoolName?: string | null;
  state?: GroupRefState;
  archived?: boolean;
  archivedAt?: string | null;
  kind?: GroupRefKind;
  attachable?: boolean;
  origin?: GroupRefOrigin;
}

export interface GroupRefBadge {
  label: '我的' | '学校' | '签到同步' | '已归档' | '仅可移除';
  tone: BadgeTone;
}

const DELETED_GROUP_LABEL = '已删除的组';

function invalid(path: string): never {
  throw new TypeError(`group_ref_invalid:${path}`);
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(path);
  return value as Record<string, unknown>;
}

function readState(row: Record<string, unknown>, path: string): GroupRefState {
  if (Object.hasOwn(row, 'state') && row.state !== undefined) {
    if (row.state === 'active' || row.state === 'archived' || row.state === 'deleted') return row.state;
    invalid(`${path}.state`);
  }
  if (Object.hasOwn(row, 'archived') && row.archived !== undefined) {
    if (typeof row.archived !== 'boolean') invalid(`${path}.archived`);
    return row.archived ? 'archived' : 'active';
  }
  if (Object.hasOwn(row, 'archivedAt') && row.archivedAt != null && row.archivedAt !== '') {
    return 'archived';
  }
  return 'active';
}

function readKind(row: Record<string, unknown>, path: string): GroupRefKind {
  if (!Object.hasOwn(row, 'kind') || row.kind === undefined) return 'unknown';
  if (row.kind === 'own' || row.kind === 'school' || row.kind === 'other-teacher' || row.kind === 'unknown') {
    return row.kind;
  }
  invalid(`${path}.kind`);
}

function readOrigin(row: Record<string, unknown>, path: string): GroupRefOrigin | undefined {
  if (!Object.hasOwn(row, 'origin') || row.origin === undefined || row.origin === null) return undefined;
  if (row.origin === 'local' || row.origin === 'classsignin') return row.origin;
  invalid(`${path}.origin`);
}

export function parseGroupRefOption(raw: unknown, path = 'group'): GroupRefOption {
  const row = asRecord(raw, path);
  const rawId = Object.hasOwn(row, '_id') ? row._id : row.id;
  if (typeof rawId !== 'string' || rawId.trim() === '') invalid(`${path}._id`);
  const rawName = row.name;
  if (rawName !== null && typeof rawName !== 'string') invalid(`${path}.name`);
  let schoolName: string | null = null;
  if (Object.hasOwn(row, 'schoolName') && row.schoolName !== undefined && row.schoolName !== null) {
    if (typeof row.schoolName !== 'string') invalid(`${path}.schoolName`);
    schoolName = row.schoolName.trim() || null;
  }
  const state = readState(row, path);
  const kind = readKind(row, path);
  let attachable = true;
  if (Object.hasOwn(row, 'attachable') && row.attachable !== undefined) {
    if (typeof row.attachable !== 'boolean') invalid(`${path}.attachable`);
    attachable = row.attachable;
  }
  const origin = readOrigin(row, path);
  return {
    id: rawId,
    name: rawName,
    schoolName,
    state,
    kind,
    attachable,
    ...(origin !== undefined ? { origin } : {}),
  };
}

export function parseGroupRefOptions(value: unknown, path = 'groups'): GroupRefOption[] {
  if (!Array.isArray(value)) invalid(path);
  return value.map((item, index) => parseGroupRefOption(item, `${path}[${index}]`));
}

export function normalizeGroupRefOption(input: GroupRefLike): GroupRefOption {
  const id = input.id ?? input._id ?? '';
  const state: GroupRefState =
    input.state
    ?? (input.archived === true || (input.archivedAt != null && input.archivedAt !== '') ? 'archived' : 'active');
  const schoolName = typeof input.schoolName === 'string' && input.schoolName.trim() ? input.schoolName.trim() : null;
  return {
    id,
    name: input.name,
    schoolName,
    state,
    kind: input.kind ?? 'unknown',
    attachable: input.attachable ?? true,
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  };
}

export function groupRefDisplayTitle(group: GroupRefOption): string {
  if (group.state === 'deleted') return DELETED_GROUP_LABEL;
  const name = group.name ?? '';
  if (group.schoolName) return `${group.schoolName} · ${name}`;
  return name;
}

export function groupRefBadges(
  group: GroupRefOption,
  options?: { attached?: boolean },
): GroupRefBadge[] {
  if (group.state === 'deleted') return [];
  const badges: GroupRefBadge[] = [];
  if (group.kind === 'own') badges.push({ label: '我的', tone: 'brand' });
  else if (group.kind === 'school') badges.push({ label: '学校', tone: 'neutral' });
  if (group.origin === 'classsignin') badges.push({ label: '签到同步', tone: 'info' });
  if (group.state === 'archived') badges.push({ label: '已归档', tone: 'warning' });
  if (options?.attached && group.attachable === false) badges.push({ label: '仅可移除', tone: 'warning' });
  return badges;
}

export function groupRefPlainLabel(
  group: GroupRefOption,
  options?: { attached?: boolean },
): string {
  if (group.state === 'deleted') return DELETED_GROUP_LABEL;
  const title = groupRefDisplayTitle(group);
  const badges = groupRefBadges(group, options);
  if (badges.length === 0) return title;
  return `${title}${badges.map((badge) => `（${badge.label}）`).join('')}`;
}

export function GroupRefBadges({
  group,
  attached = false,
}: {
  group: GroupRefOption;
  attached?: boolean;
}) {
  const badges = groupRefBadges(group, { attached });
  if (badges.length === 0) return null;
  return (
    <>
      {badges.map((badge) => (
        <Badge key={badge.label} size="sm" variant="outline" tone={badge.tone}>
          {badge.label}
        </Badge>
      ))}
    </>
  );
}

export function GroupRefPicker({
  options,
  value,
  onChange,
  attachedIds,
  name,
  placeholder = '搜索用户组',
  emptyText = '没有匹配的用户组',
  disabled = false,
  minHeight,
  className,
}: {
  options: readonly GroupRefOption[];
  value: readonly GroupRefOption[];
  onChange: (next: GroupRefOption[]) => void;
  attachedIds?: ReadonlySet<string>;
  name?: string;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  minHeight?: number;
  className?: string;
}) {
  const optionList = useMemo(() => [...options], [options]);
  const selectedList = useMemo(() => [...value], [value]);

  return (
    <MultiSelect<GroupRefOption>
      options={optionList}
      value={selectedList}
      onChange={onChange}
      getKey={(group) => group.id}
      getLabel={(group) => groupRefPlainLabel(group, { attached: attachedIds?.has(group.id) })}
      renderOption={(group) => {
        const title = groupRefDisplayTitle(group);
        const attached = attachedIds?.has(group.id) ?? false;
        const badges = groupRefBadges(group, { attached });
        if (badges.length === 0) return <span className="block truncate">{title}</span>;
        return (
          <span className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate">{title}</span>
            <GroupRefBadges group={group} attached={attached} />
          </span>
        );
      }}
      renderChip={(group) => {
        const title = groupRefDisplayTitle(group);
        const attached = attachedIds?.has(group.id) ?? false;
        const badges = groupRefBadges(group, { attached });
        if (badges.length === 0) {
          return (
            <>
              <span className="sr-only">已选</span>
              {title}
            </>
          );
        }
        return (
          <span className="inline-flex min-w-0 items-center gap-1">
            <span className="sr-only">已选</span>
            <span>{title}</span>
            <GroupRefBadges group={group} attached={attached} />
          </span>
        );
      }}
      name={name}
      placeholder={placeholder}
      emptyText={emptyText}
      disabled={disabled}
      minHeight={minHeight}
      className={className}
    />
  );
}
