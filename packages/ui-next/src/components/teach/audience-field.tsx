import { useMemo } from 'react';
import type { LegacyCatalogs } from '@/pages/teach/legacy-forms';
import { FormField } from '@/components/ui/form';
import { MultiSelect } from '@/components/ui/multi-select';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  GroupRefPicker,
  normalizeGroupRefOption,
  type GroupRefLike,
  type GroupRefOption,
} from './group-ref-picker';

export type AudienceMode = 'all' | 'groups' | 'schools' | 'redeem_only';

export interface AudienceValue {
  mode: AudienceMode | null;
  groupIds: string[];
  schoolIds: string[];
}

export interface AudienceErrorOptions {
  allowAll?: boolean;
  allowRedeemOnly?: boolean;
  allowSchools?: boolean;
}

type AudienceSchool = LegacyCatalogs['schools'][number];

const GROUP_DESCRIPTION = '只有组里已绑定的学生能看到';
const SCHOOL_DESCRIPTION = '按学生记录所在学校限定';
const REDEEM_ONLY_DESCRIPTION = '不在学生列表中公开，仅通过兑换码或课程章节进入';
const GROUP_HINT = '只能选你自己的组，或学校开放给老师的组。';
const CHOOSE_ERROR = '请选择给谁做';
const GROUP_ERROR = '请至少选择一个用户组';
const SCHOOL_ERROR = '请至少选择一所学校';

export function audienceErrors(value: AudienceValue, options?: AudienceErrorOptions): string | null {
  if (value.mode === null) return CHOOSE_ERROR;
  if (value.mode === 'all') return options?.allowAll === false ? GROUP_ERROR : null;
  if (value.mode === 'redeem_only') return options?.allowRedeemOnly === false ? CHOOSE_ERROR : null;
  if (value.mode === 'groups') return value.groupIds.length === 0 ? GROUP_ERROR : null;
  if (value.mode === 'schools') {
    if (options?.allowSchools === false) return CHOOSE_ERROR;
    return value.schoolIds.length === 0 ? SCHOOL_ERROR : null;
  }
  const unexpected: never = value.mode;
  throw new TypeError(`audience_mode_invalid:${String(unexpected)}`);
}

function schoolKey(school: AudienceSchool): string {
  return school.id;
}

function schoolLabel(school: AudienceSchool): string {
  return school.name;
}

// MultiSelect chips are dnd-kit buttons named by the label, same as the open
// list row. The extra word keeps the closed chip from impersonating that row.
function selectedChip(label: string) {
  return (
    <>
      {label}
      <span className="sr-only">已选</span>
    </>
  );
}

function selectedFromCatalog<T extends { id: string }>(
  ids: readonly string[],
  catalog: readonly T[],
  missing: (id: string) => T,
): T[] {
  const byId = new Map<string, T>();
  for (const item of catalog) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const selected: T[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    selected.push(byId.get(id) ?? missing(id));
  }
  return selected;
}

export function AudienceField({
  name,
  value,
  onChange,
  allowAll = true,
  allowRedeemOnly = false,
  allowSchools,
  groups,
  schools,
  attachedGroupIds,
  allDescription = '登录即可看到',
  redeemOnlyDescription = REDEEM_ONLY_DESCRIPTION,
  error,
  lockedReason,
}: {
  name: string;
  value: AudienceValue;
  onChange: (next: AudienceValue) => void;
  allowAll?: boolean;
  allowRedeemOnly?: boolean;
  allowSchools: boolean;
  groups: readonly GroupRefLike[];
  schools: LegacyCatalogs['schools'];
  attachedGroupIds?: readonly string[];
  allDescription?: string;
  redeemOnlyDescription?: string;
  error?: string | null;
  lockedReason?: string | null;
}) {
  const lockedText = lockedReason || null;
  const normalizedGroups = useMemo<GroupRefOption[]>(
    () => groups.map((group) => normalizeGroupRefOption(group)),
    [groups],
  );
  const selectedGroupIdSet = useMemo(() => new Set(value.groupIds), [value.groupIds]);
  const attachedSet = useMemo(
    () => (attachedGroupIds ? new Set(attachedGroupIds) : undefined),
    [attachedGroupIds],
  );
  const selectableGroups = useMemo(
    () => normalizedGroups.filter((group) => group.state !== 'deleted' || selectedGroupIdSet.has(group.id)),
    [normalizedGroups, selectedGroupIdSet],
  );
  const selectedGroups = useMemo(
    () =>
      selectedFromCatalog<GroupRefOption>(value.groupIds, normalizedGroups, (id) => ({
        id,
        name: id,
        schoolName: null,
        state: 'active',
        kind: 'unknown',
        attachable: true,
      })),
    [value.groupIds, normalizedGroups],
  );
  const selectedSchools = selectedFromCatalog(value.schoolIds, schools, (id) => ({ id, name: id }));

  function selectMode(mode: AudienceMode) {
    if (lockedText) return;
    onChange({ mode, groupIds: value.groupIds, schoolIds: value.schoolIds });
  }

  return (
    <FormField label="给谁做" required error={error || undefined}>
      <RadioGroup orientation="vertical">
        {allowAll ? (
          <RadioGroupItem
            name={name}
            value="all"
            checked={value.mode === 'all'}
            disabled={lockedText !== null}
            label="所有人"
            description={allDescription}
            onChange={() => selectMode('all')}
          />
        ) : null}
        <RadioGroupItem
          name={name}
          value="groups"
          checked={value.mode === 'groups'}
          disabled={lockedText !== null}
          label="指定用户组"
          description={GROUP_DESCRIPTION}
          onChange={() => selectMode('groups')}
        />
        {allowRedeemOnly ? (
          <RadioGroupItem
            name={name}
            value="redeem_only"
            checked={value.mode === 'redeem_only'}
            disabled={lockedText !== null}
            label="仅通过兑换码 / 课程进入"
            description={redeemOnlyDescription}
            onChange={() => selectMode('redeem_only')}
          />
        ) : null}
        {allowSchools ? (
          <RadioGroupItem
            name={name}
            value="schools"
            checked={value.mode === 'schools'}
            disabled={lockedText !== null}
            label="指定学校"
            description={SCHOOL_DESCRIPTION}
            onChange={() => selectMode('schools')}
          />
        ) : null}
      </RadioGroup>
      {value.mode === 'groups' ? (
        <>
          <GroupRefPicker
            options={selectableGroups}
            value={selectedGroups}
            attachedIds={attachedSet}
            onChange={(next) => {
              onChange({
                mode: value.mode,
                groupIds: next.map((group) => group.id),
                schoolIds: value.schoolIds,
              });
            }}
            placeholder="搜索用户组"
            disabled={lockedText !== null}
          />
          <p className="text-xs text-fg-subtle">{GROUP_HINT}</p>
        </>
      ) : null}
      {value.mode === 'schools' && allowSchools ? (
        <MultiSelect
          options={schools}
          value={selectedSchools}
          onChange={(next) => {
            onChange({
              mode: value.mode,
              groupIds: value.groupIds,
              schoolIds: next.map((school) => school.id),
            });
          }}
          getKey={schoolKey}
          getLabel={schoolLabel}
          renderChip={(school) => selectedChip(schoolLabel(school))}
          placeholder="搜索学校"
          disabled={lockedText !== null}
        />
      ) : null}
      {lockedText ? <p className="text-xs text-fg-muted">{lockedText}</p> : null}
    </FormField>
  );
}
