import { useId, useState, type ReactNode } from 'react';
import { BookOpen, ChevronRight, Eye, ListChecks, Plus, UsersRound, UserRound } from 'lucide-react';
import {
  SET_DEFAULT_PERMISSIONS,
  SET_PROBLEM_PERMISSIONS,
  SET_RECORD_PERMISSIONS,
  type SetAuthorization,
  type SetPermissions,
  type SetSettings,
} from '@hydrooj/common';
import {
  GroupRefBadges,
  groupRefDisplayTitle,
  groupRefPlainLabel,
  type GroupRefOption,
} from '@/components/teach/group-ref-picker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form';
import { Panel } from '@/components/ui/panel';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';

const BOARD_LABELS: Record<SetSettings['scoreboard'], string> = {
  off: '关闭',
  live: '实时',
  during_only: '仅进行中',
  after_end: '结束后',
};

const problemChoices = {
  hidden: ['不可见', '学生看不到题目。'],
  view: ['可查看', '可以阅读题目，不能作答。'],
  answer: ['可作答', '可以阅读题目并提交答案。'],
} as const;
const recordChoices = {
  self: ['仅看自己', '只能查看自己的提交记录和详情。'],
  list: ['列出所有', '可看所有人的提交列表，只能打开自己的详情和代码。'],
  details: ['查看所有明细与代码', '可以打开其他学生的提交详情并阅读代码。'],
} as const;
const recordSummaries: Record<SetPermissions['records'], string> = {
  self: '仅看自己的提交',
  list: '可看他人提交列表',
  details: '可看他人详情与代码',
};

function PermissionChoices<T extends string>({
  label,
  values,
  choices,
  value,
  disabled,
  onChange,
}: {
  label: string;
  values: readonly T[];
  choices: Record<T, readonly [string, string]>;
  value: T;
  disabled?: boolean;
  onChange: (next: T) => void;
}) {
  const name = useId();
  return (
    <RadioGroup aria-label={label} className="gap-1">
      {values.map((item) => (
        <RadioGroupItem
          key={item}
          name={name}
          value={item}
          checked={item === value}
          disabled={disabled}
          label={choices[item][0]}
          description={choices[item][1]}
          onChange={() => onChange(item)}
          wrapperClassName="rounded-md px-3 py-2 hover:bg-surface-hover has-checked:bg-brand-soft"
        />
      ))}
    </RadioGroup>
  );
}

function PermissionSwitch({
  label,
  badge,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  badge?: ReactNode;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className="flex h-full cursor-pointer items-start justify-between gap-3 rounded-md border border-line-subtle bg-surface-sunken/30 p-3.5">
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-fg">
          <span>{label}</span>
          {badge}
        </span>
        <span className="mt-1 block text-xs text-fg-muted">{description}</span>
      </span>
      <Switch
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
        className="mt-0.5"
      />
    </label>
  );
}

export function SetGroupPermissions({
  policy,
  savedPolicy,
  catalog,
  allowedGroupIds,
  attachedIds,
  globalScoreboard,
  embedded = false,
  disabled = false,
  onChange,
}: {
  policy?: SetAuthorization;
  savedPolicy: boolean;
  catalog: readonly GroupRefOption[];
  allowedGroupIds?: readonly string[];
  attachedIds?: ReadonlySet<string>;
  globalScoreboard?: SetSettings['scoreboard'];
  embedded?: boolean;
  disabled?: boolean;
  onChange: (next: SetAuthorization) => void;
}) {
  const [editingId, setEditingId] = useState('');
  const [addingId, setAddingId] = useState('');
  const addSelectId = useId();
  const defaults = policy?.defaults ?? SET_DEFAULT_PERMISSIONS;
  const groups = policy?.groups ?? [];
  const byId = new Map(catalog.map((group) => [group.id, group]));
  const configured = new Map(groups.map((group) => [group.groupId, group]));
  const allowedSet = allowedGroupIds !== undefined ? new Set(allowedGroupIds) : null;

  function displayNameOf(groupId: string): string {
    const found = byId.get(groupId);
    if (!found) return '已删除的组';
    return groupRefDisplayTitle(found);
  }

  function plainLabelOf(groupId: string): string {
    const found = byId.get(groupId);
    if (!found) return '已删除的组';
    return groupRefPlainLabel(found, { attached: attachedIds?.has(groupId) ?? false });
  }

  const targets = [
    {
      value: '',
      label: '默认权限',
      hint: policy ? recordSummaries[defaults.records] : undefined,
      group: null as GroupRefOption | null,
      outOfScope: false,
    },
    ...groups.map(({ groupId, records }) => ({
      value: groupId,
      label: displayNameOf(groupId),
      hint: recordSummaries[records],
      group: byId.get(groupId) ?? null,
      outOfScope: allowedSet !== null && !allowedSet.has(groupId),
    })),
  ];

  const available = catalog.filter((group) => {
    if (configured.has(group.id)) return false;
    if (group.state === 'deleted') return false;
    if (allowedSet !== null) {
      if (!allowedSet.has(group.id)) return false;
      return group.attachable || (attachedIds?.has(group.id) ?? false);
    }
    return group.attachable;
  });

  const selected = configured.get(editingId);
  const activeId = selected?.groupId ?? '';
  const selectedGroupRef = selected ? byId.get(selected.groupId) ?? null : null;
  const title = selected ? displayNameOf(selected.groupId) : '默认权限';
  const value = selected ?? defaults;
  const adding = available.find((group) => group.id === addingId);

  function update(next: SetPermissions) {
    if (disabled) return;
    if (!selected) onChange({ defaults: next, groups });
    else onChange({ defaults, groups: groups.map((group) => (group.groupId === selected.groupId ? { ...group, ...next } : group)) });
  }

  const emptyHint = allowedSet !== null
    ? allowedSet.size === 0
      ? '请先在上方参与范围中选择用户组。'
      : '参与范围中的所有可用用户组均已添加。'
    : catalog.some((group) => group.attachable)
      ? '所有可用用户组均已添加。'
      : '当前没有可添加的用户组。';

  const scoreboardBadge = globalScoreboard === 'off'
    ? <Badge size="sm" variant="outline">全局已关闭</Badge>
    : undefined;
  const scoreboardDescription = globalScoreboard === 'off'
    ? '当前全局「排名开放时间」为关闭，开启后本项才会向学生展示排名。'
    : globalScoreboard !== undefined
      ? `配合全局「排名开放时间（${BOARD_LABELS[globalScoreboard]}）」生效。`
      : '按本题目集的排名开放时间展示。';

  const content = (
    <div className="flex min-w-0 flex-col lg:flex-row">
      <div className="flex min-w-0 flex-col border-b border-line-subtle bg-surface-sunken/30 lg:w-72 lg:shrink-0 lg:border-r lg:border-b-0 xl:w-80">
        <div className="border-b border-line-subtle px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-fg">授权对象</span>
            <Badge size="sm" variant="outline">{targets.length}</Badge>
          </div>
          <p className="mt-1 text-xs text-fg-subtle">
            {allowedSet !== null ? '可对参与范围内的用户组单独微调权限。' : '授权仅对当前参与范围内的学生生效。'}
          </p>
        </div>
        {groups.length > 0 ? (
          <div className="p-3 lg:hidden">
            <SimpleSelect
              ariaLabel="正在编辑的授权对象"
              value={activeId}
              disabled={disabled}
              options={targets.map((target) => ({
                value: target.value,
                label: target.value ? plainLabelOf(target.value) : target.label,
              }))}
              onValueChange={setEditingId}
            />
          </div>
        ) : null}
        <nav aria-label="授权对象" className="hidden max-h-96 flex-1 space-y-1 overflow-y-auto p-2 lg:block">
          {targets.map((target) => (
            <Button
              key={target.value}
              type="button"
              variant={activeId === target.value ? 'soft' : 'ghost'}
              aria-label={target.label}
              aria-description={target.hint}
              aria-pressed={activeId === target.value}
              disabled={disabled}
              onClick={() => setEditingId(target.value)}
              className="h-auto min-h-10 w-full justify-start whitespace-normal px-3 py-2 text-left"
            >
              {target.value ? <UsersRound aria-hidden="true" /> : <UserRound aria-hidden="true" />}
              <span className="min-w-0 flex-1 break-words">
                <span className="flex flex-wrap items-center gap-1">
                  <span>{target.label}</span>
                  {target.group ? (
                    <GroupRefBadges group={target.group} attached={attachedIds?.has(target.group.id) ?? false} />
                  ) : null}
                  {target.outOfScope ? (
                    <Badge size="sm" variant="outline" tone="warning">
                      不在范围
                    </Badge>
                  ) : null}
                </span>
                {target.hint ? <span className="mt-0.5 block text-xs font-normal text-fg-muted">{target.hint}</span> : null}
              </span>
              {activeId === target.value ? <ChevronRight aria-hidden="true" /> : null}
            </Button>
          ))}
        </nav>
        <div className="border-t border-line-subtle bg-surface-sunken/50 p-3">
          {available.length ? (
            <FormField label="添加用户组授权" htmlFor={addSelectId}>
              <div className="flex min-w-0 items-center gap-2">
                <SimpleSelect
                  id={addSelectId}
                  ariaLabel="选择用户组"
                  value={adding?.id ?? ''}
                  onValueChange={setAddingId}
                  disabled={disabled}
                  className="min-w-0 flex-1"
                  options={[
                    { value: '', label: '选择用户组', disabled: true },
                    ...available.map((group) => ({
                      value: group.id,
                      label: groupRefPlainLabel(group, { attached: attachedIds?.has(group.id) ?? false }),
                    })),
                  ]}
                />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={disabled || !adding}
                  onClick={() => {
                    if (!adding || disabled) return;
                    onChange({ defaults, groups: [...groups, { ...defaults, groupId: adding.id }] });
                    setEditingId(adding.id);
                    setAddingId('');
                  }}
                >
                  <Plus aria-hidden="true" />
                  添加授权
                </Button>
              </div>
            </FormField>
          ) : (
            <p className="text-xs text-fg-muted">{emptyHint}</p>
          )}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line-subtle px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h4 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-fg">
              <span className="min-w-0 break-words">{title}</span>
              {selectedGroupRef ? (
                <GroupRefBadges group={selectedGroupRef} attached={attachedIds?.has(selectedGroupRef.id) ?? false} />
              ) : null}
              {!selected ? (
                <Badge tone={savedPolicy ? 'success' : 'neutral'} variant="outline">
                  {savedPolicy ? '已启用分组授权' : policy ? '分组授权待保存' : '沿用题目集规则'}
                </Badge>
              ) : null}
            </h4>
            <p className="mt-1 text-xs text-fg-subtle">
              {selected
                ? '仅影响本组学生在这个题目集中的权限。'
                : policy
                  ? '未单独授权的学生使用这组权限。'
                  : '下方是启用后的默认值。修改任一权限或添加用户组也会启用分组授权。'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!policy ? (
              <Button type="button" size="sm" disabled={disabled} onClick={() => onChange({ defaults, groups })}>
                启用分组授权
              </Button>
            ) : null}
            {selected ? (
              <Button
                type="button"
                size="sm"
                variant="danger-soft"
                disabled={disabled}
                onClick={async () => {
                  if (
                    await confirmDialog('本组学生将使用其他匹配组的权限，未匹配时使用默认权限。', {
                      title: `移除「${title}」的授权？`,
                      destructive: true,
                      confirmLabel: '移除授权',
                    })
                  ) {
                    onChange({ defaults, groups: groups.filter((group) => group.groupId !== selected.groupId) });
                    setEditingId('');
                  }
                }}
              >
                移除授权
              </Button>
            ) : null}
          </div>
        </div>
        <div className="grid min-w-0 flex-1 divide-y divide-line-subtle md:grid-cols-2 md:divide-y-0 xl:grid-cols-3">
          <div className="min-w-0 space-y-3 p-5">
            <h5 className="flex items-center gap-2 text-sm font-semibold text-fg">
              <BookOpen aria-hidden="true" className="size-4 text-fg-muted" />
              题目权限
            </h5>
            <PermissionChoices
              label="题目权限"
              values={SET_PROBLEM_PERMISSIONS}
              choices={problemChoices}
              value={value.problems}
              disabled={disabled}
              onChange={(problems) => update({ ...value, problems })}
            />
          </div>
          <div className="min-w-0 space-y-3 p-5 md:border-l md:border-line-subtle">
            <h5 className="flex items-center gap-2 text-sm font-semibold text-fg">
              <ListChecks aria-hidden="true" className="size-4 text-fg-muted" />
              提交列表权限
            </h5>
            <PermissionChoices
              label="提交列表权限"
              values={SET_RECORD_PERMISSIONS}
              choices={recordChoices}
              value={value.records}
              disabled={disabled}
              onChange={(records) => update({ ...value, records })}
            />
          </div>
          <div className="min-w-0 space-y-3 border-t border-line-subtle p-5 md:col-span-2 xl:col-span-1 xl:border-t-0 xl:border-l">
            <h5 className="flex items-center gap-2 text-sm font-semibold text-fg">
              <Eye aria-hidden="true" className="size-4 text-fg-muted" />
              排名与考后查看
            </h5>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2 xl:grid-cols-1">
              <PermissionSwitch
                label="可查看排名"
                badge={scoreboardBadge}
                description={scoreboardDescription}
                checked={value.scoreboard}
                disabled={disabled}
                onChange={(scoreboard) => update({ ...value, scoreboard })}
              />
              <PermissionSwitch
                label="结束后保持查看权限"
                description="结束后仍可按以上权限查看题目、提交和排名。"
                checked={value.afterEnd}
                disabled={disabled}
                onChange={(afterEnd) => update({ ...value, afterEnd })}
              />
            </div>
          </div>
        </div>
        <div className="border-t border-line-subtle bg-surface-sunken/40 px-5 py-3">
          <p className="text-xs text-fg-muted">学生属于多个授权组时，各项分别取最高权限。反馈时间、全局排名开放时间与封榜规则仍然生效。</p>
        </div>
      </div>
    </div>
  );

  return embedded ? content : <Panel flush>{content}</Panel>;
}
