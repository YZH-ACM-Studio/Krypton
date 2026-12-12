import { useEffect, useRef, useState, type JSX } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { ActionBar } from '@/components/admin/action-bar';
import { RevisionHistory } from '@/components/admin/revision-history';
import type { DomainUserOption } from '@/components/domain-user-search';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormField, FormRow } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Menu } from '@/components/ui/menu';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import {
  applyHydratedCollaborators,
  collaboratorsFromUids,
  formatDate,
  formatPorts,
  hydrateCollaborators,
  latestPolicyRevision,
  parseTemplate,
  policyExpansion,
  postJson,
  samePolicy,
  splitValues,
  type ConfirmPlan,
  type NetworkConfig,
  type NetworkPolicy,
  type PolicyRevision,
  type PolicyTemplate,
} from './model';
import { CollaboratorSelect, MutationNotice } from './shared';

function policyRules(policy: NetworkPolicy): JSX.Element {
  return (
    <div className="space-y-1">
      <p>{`域名：${policy.hosts.join('、') || '无'}`}</p>
      <p>{`IP：${policy.ips.join('、') || '无'}`}</p>
      <p>{`端口：${formatPorts(policy.ports)}`}</p>
    </div>
  );
}

export function PolicyStep({
  eventId,
  templates,
  suggestedPolicy,
  config,
  readOnly,
  displayName,
  reload,
  requestConfirm,
}: {
  eventId: string;
  templates: PolicyTemplate[];
  suggestedPolicy: NetworkPolicy | null;
  config: NetworkConfig | null;
  readOnly: boolean;
  displayName: (uid: number | null | undefined) => string;
  reload: () => Promise<void>;
  requestConfirm: (plan: ConfirmPlan) => void;
}): JSX.Element {
  const bs = useBootstrap();
  const [selectedId, setSelectedId] = useState('');
  const activeTemplates = templates.filter((template) => template.status === 'active');
  const selected = selectedId === '__new__'
    ? null
    : activeTemplates.find((template) => template.templateId === selectedId)
      || activeTemplates.find((template) => template.templateId === config?.policy?.id)
      || activeTemplates[0]
      || null;
  const [name, setName] = useState('');
  const [hosts, setHosts] = useState('');
  const [ips, setIps] = useState('');
  const [ports, setPorts] = useState('');
  const [collaborators, setCollaborators] = useState<DomainUserOption[]>([]);
  const [busyAction, setBusyAction] = useState<'save' | 'use' | 'publish' | 'archive' | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState<string | null>(null);
  const hydrateSeq = useRef(0);
  const resetFields = () => {
    const seq = ++hydrateSeq.current;
    if (!selected) {
      setName('');
      setHosts(suggestedPolicy?.hosts.join('\n') || '');
      setIps(suggestedPolicy?.ips.join('\n') || '');
      setPorts(suggestedPolicy?.ports.join(', ') || '');
      setCollaborators([]);
      return;
    }
    setSelectedId(selected.templateId);
    setName(selected.name);
    setHosts(selected.draft.policy.hosts.join('\n'));
    setIps(selected.draft.policy.ips.join('\n'));
    setPorts(selected.draft.policy.ports.join(', '));
    setCollaborators(collaboratorsFromUids(selected.collaboratorUids));
    void hydrateCollaborators(bs.domain.id, selected.collaboratorUids).then((next) => {
      if (seq === hydrateSeq.current) setCollaborators((current) => applyHydratedCollaborators(current, selected.collaboratorUids, next));
    });
  };
  useEffect(resetFields, [bs.domain.id, selected?.revision, selected?.templateId, suggestedPolicy]);
  const policy: NetworkPolicy = {
    hosts: splitValues(hosts),
    ips: splitValues(ips),
    ports: splitValues(ports).map(Number),
  };
  const collaboratorUids = collaborators.map((user) => user._id);
  const dirty = selected !== null && (
    name !== selected.name || !samePolicy(policy, selected.draft.policy)
    || collaboratorUids.length !== selected.collaboratorUids.length
    || collaboratorUids.some((uid) => !selected.collaboratorUids.includes(uid))
  );
  const latest = selected && latestPolicyRevision(selected);
  const assignedPolicy = templates.find((item) => item.templateId === config?.policy?.id)
    ?.revisions.find((item) => item.revision === config?.policy?.revision);
  const inUse = selected && !dirty && assignedPolicy && config?.policy?.id === selected.templateId && samePolicy(policy, assignedPolicy.policy);
  const templateUrl = (id?: string) => `/api/admin/exam-policy-templates${id ? `/${id}` : ''}?eventId=${encodeURIComponent(eventId)}`;
  const saveDraft = async () => {
    const payload = await postJson(templateUrl(selected?.templateId), {
      eventId, name, policy, collaboratorUids,
      ...(selected && { templateId: selected.templateId, action: 'saveDraft', expectedRevision: selected.revision }),
    }, '保存策略草稿失败');
    return parseTemplate(payload.template);
  };
  const save = async (intent: 'save' | 'use' | 'publish', history?: PolicyRevision) => {
    setBusyAction(intent);
    setError(null);
    let saved = selected;
    let progress = '';
    let failure = '';
    try {
      if (!saved || (dirty && !history)) {
        saved = await saveDraft();
        progress = '草稿已保存';
      }
      const { templateId } = saved;
      if (intent !== 'save') {
        let revision = history || latestPolicyRevision(saved);
        if (!history && (!revision || !samePolicy(saved.draft.policy, revision.policy))) {
          const result = await postJson(templateUrl(templateId), {
            eventId, templateId, action: 'publish', expectedRevision: saved.revision,
          }, '策略校验失败');
          revision = latestPolicyRevision(parseTemplate(result.template));
          if (!revision || !samePolicy(saved.draft.policy, revision.policy)) throw new Error('返回的策略与确认的规则不一致，请刷新核对。');
          progress = '策略已发布';
        }
        if (!revision) throw new Error('未找到可用策略');
        if (intent === 'use' && (config?.policy?.id !== templateId || config.policy.revision !== revision.revision)) {
          await postJson(`/api/admin/exam-events/${eventId}/network-config`, {
            eventId, action: 'assignPolicy', expectedRevision: config?.revision || 0, templateId, revision: revision.revision,
          }, '设置考试策略失败');
        }
        if (intent === 'use') progress = '本次考试的网络策略已设置';
      }
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      failure = progress ? `${progress}。设置未完成，请核对本次考试的策略。${reason}` : reason;
    }
    if (progress && saved) {
      try {
        await reload();
        setSelectedId(saved.templateId);
      } catch (cause) {
        failure = `${failure || progress}。刷新失败，请重新加载页面。${String(cause)}`;
      }
    }
    setBusyAction(null);
    if (failure) setError(failure);
    else toast.success(progress);
  };
  const confirmPolicy = (intent: 'use' | 'publish', history?: PolicyRevision) => {
    const rules = history?.policy || policy;
    const publishOnly = intent === 'publish';
    const previous = publishOnly ? latest : assignedPolicy || latest;
    const added = policyExpansion(rules, previous?.policy || null);
    const expands = Boolean(previous && added.length);
    const effect = publishOnly ? '仅供其他考试选用，本次考试设置保持不变。' : '保存后用于本次考试，正在运行的终端保持原设置。';
    requestConfirm({
      title: publishOnly ? '发布此策略供其他考试使用？' : '本次考试使用此策略？',
      description: expands ? `新增允许项会放宽终端可访问范围。${effect}` : effect,
      confirmLabel: publishOnly ? '仅发布策略' : '确认使用',
      tone: expands ? 'destructive' : 'default',
      facts: [
        { label: '策略', value: history ? `${name} · v${history.revision}` : name },
        { label: '允许域名', value: rules.hosts.join('、') || '无' },
        { label: '允许 IP', value: rules.ips.join('、') || '无' },
        { label: '允许端口', value: formatPorts(rules.ports) },
        ...(expands ? [{ label: '新增允许项', value: added.join('、') }] : []),
      ],
      run: () => save(intent, history),
    });
  };
  const archive = async () => {
    if (!selected) return;
    setBusyAction('archive');
    setError(null);
    try {
      await postJson(
        `/api/admin/exam-policy-templates/${selected.templateId}?eventId=${encodeURIComponent(eventId)}`,
        { eventId, templateId: selected.templateId, action: 'archive', expectedRevision: selected.revision },
        '归档策略失败',
      );
      await reload();
      toast.success('策略模板已归档');
    } finally {
      setBusyAction(null);
    }
  };
  const openArchive = () => {
    if (!selected) return;
    requestConfirm({
      title: '归档此策略模板？',
      description: '归档后该模板不再出现在活动策略选择器中。已发布的不可变版本会保留，不会删除历史修订。',
      confirmLabel: '确认归档',
      tone: 'destructive',
      facts: [
        { label: '模板', value: selected.name },
      ],
      run: archive,
    });
  };
  const actionStatus = inUse ? '本次考试已使用此策略' : dirty ? '有未保存修改' : selected ? '本次考试尚未使用这些规则' : '新建策略';
  const actionEnd = !readOnly && !inUse ? (
    <>
      {dirty ? (
        <Button type="button" variant="secondary" disabled={busy} onClick={resetFields}>放弃修改</Button>
      ) : null}
      {!selected || dirty ? (
        <Button type="button" variant="secondary" disabled={busy || !name.trim()} loading={busyAction === 'save'} onClick={() => void save('save')}>
          保存草稿
        </Button>
      ) : null}
      <Button type="button" variant="primary" disabled={busy || !name.trim()} loading={busyAction === 'use'} onClick={() => confirmPolicy('use')}>
        用于本次考试
      </Button>
    </>
  ) : null;
  const historySummary = selected === null
    ? ''
    : `${selected.revisions.length} 个已发布版本${selected.draft.updatedAt ? ` · 草稿最后由 ${displayName(selected.draft.updatedBy)} 修改于 ${formatDate(selected.draft.updatedAt)}` : ''}`;
  return (
    <Panel
      title="网络策略"
      description="选择已有策略或填写允许访问的地址。确认后保存规则，启动时再下发到终端。"
      actions={(
        <>
          <SimpleSelect
            id="policy-template"
            ariaLabel="策略模板"
            value={selected?.templateId || '__new__'}
            disabled={readOnly || busy}
            onValueChange={setSelectedId}
            size="sm"
            className="w-48"
            options={[
              { value: '__new__', label: '新建策略' },
              ...activeTemplates.map((template) => ({ value: template.templateId, label: template.name })),
            ]}
          />
          {selected && !readOnly ? (
            <Menu
              label="模板操作"
              trigger={(menuProps) => (
                <Button type="button" variant="ghost" size="sm" iconOnly aria-label="模板操作" {...menuProps}>
                  <MoreHorizontal />
                </Button>
              )}
              items={[
                ...(!dirty && (!latest || !samePolicy(policy, latest.policy))
                  ? [{ label: '仅发布策略…', disabled: busy, onSelect: () => confirmPolicy('publish') }]
                  : []),
                { label: '归档模板…', danger: true, disabled: busy, onSelect: openArchive },
              ]}
            />
          ) : null}
        </>
      )}
      footer={<ActionBar status={readOnly ? undefined : actionStatus} statusTone={inUse ? 'success' : dirty ? 'warning' : 'neutral'} end={actionEnd} />}
    >
      <div className="space-y-4">
        <MutationNotice error={error} />
        {readOnly ? <Alert tone="neutral">活动已归档，策略版本仅供查看。</Alert> : null}
        <FormRow columns={2}>
          <FormField label="策略名称" htmlFor="policy-name" required>
            <Input
              id="policy-name"
              value={name}
              disabled={readOnly || busy}
              onChange={(event) => setName(event.target.value)}
              maxLength={120}
              placeholder="例如：CSP 考试网络"
            />
          </FormField>
          <FormField label="协作者" hint="可选，可与其他老师共同维护此策略。">
            <CollaboratorSelect domainId={bs.domain.id} value={collaborators} onChange={setCollaborators} disabled={readOnly || busy} />
          </FormField>
        </FormRow>
        <FormRow columns={3}>
          <FormField label="允许域名" htmlFor="policy-hosts" hint="每行一个精确域名或 *.example.com">
            <Textarea id="policy-hosts" value={hosts} disabled={readOnly || busy} onChange={(event) => setHosts(event.target.value)} rows={5} />
          </FormField>
          <FormField label="允许 IP / CIDR" htmlFor="policy-ips" hint="请保留 Vigil 服务器地址，确保终端可以连接。">
            <Textarea id="policy-ips" value={ips} disabled={readOnly || busy} onChange={(event) => setIps(event.target.value)} rows={5} />
          </FormField>
          <FormField label="允许端口" htmlFor="policy-ports" hint="留空允许全部端口。指定端口时请保留 Vigil 端口和 1935。">
            <Textarea id="policy-ports" value={ports} disabled={readOnly || busy} onChange={(event) => setPorts(event.target.value)} rows={5} />
          </FormField>
        </FormRow>
        {selected && selected.revisions.length > 0 ? (
          <RevisionHistory
            title="版本历史"
            summary={historySummary}
            currentLabel="本活动使用中"
            rows={[...selected.revisions]
              .sort((left, right) => right.revision - left.revision)
              .map((revision) => {
                const current = config?.policy?.id === selected.templateId && config.policy?.revision === revision.revision;
                return {
                  key: String(revision.revision),
                  title: `v${revision.revision}`,
                  meta: `${formatDate(revision.publishedAt)} 发布`,
                  current,
                  action: current || readOnly ? undefined : (
                    <Button type="button" variant="secondary" size="sm" disabled={busy || dirty} onClick={() => confirmPolicy('use', revision)}>
                      改用此版本
                    </Button>
                  ),
                  detail: { summary: '查看规则', content: policyRules(revision.policy) },
                };
              })}
          />
        ) : null}
      </div>
    </Panel>
  );
}
