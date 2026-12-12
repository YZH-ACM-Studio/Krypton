import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { type ComponentType } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectExplicitButtonVariants, expectGateClean } from '../design/helpers.ts';
import { toast } from '@/components/ui/toast';
import { BootstrapProvider, type KryptonBootstrap } from '@/lib/bootstrap.tsx';
import {
  formatDate,
  parseConfig,
  parseTemplate,
  type ConfirmPlan,
  type NetworkConfig,
  type NetworkPolicy,
  type PolicyTemplate,
} from '../../src/pages/exam-event/model.ts';

// A static import fails collection while policy-step.tsx is absent.
const policyStepLoaders = import.meta.glob('../../src/pages/exam-event/policy-step.tsx');

const packageRoot = resolve(import.meta.dirname, '../..');
const POLICY_STEP_SOURCE = 'src/pages/exam-event/policy-step.tsx';
const EVENT_ID = '66b800000000000000000601';
const TEMPLATE_ID = '66b800000000000000000611';
const OTHER_TEMPLATE_ID = '66b800000000000000000699';
const USE_LABEL = '用于本次考试';
const ARCHIVE_LABEL = '归档模板…';

interface PolicyStepProps {
  eventId: string;
  templates: PolicyTemplate[];
  suggestedPolicy: NetworkPolicy | null;
  config: NetworkConfig | null;
  readOnly: boolean;
  displayName: (uid: number | null | undefined) => string;
  reload: () => Promise<void>;
  requestConfirm: (plan: ConfirmPlan) => void;
}

interface Posted {
  url: string;
  body: Record<string, unknown>;
}

function readField(record: object, key: string): unknown {
  if (!(key in record)) return undefined;
  return Reflect.get(record, key) as unknown;
}

function postedBody(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('POST body must be an object');
  }
  const body: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) body[key] = item;
  return body;
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function policyTemplateFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    templateId: TEMPLATE_ID,
    name: '考试策略',
    status: 'active',
    revision: 2,
    collaboratorUids: [],
    draft: { version: 2, policy: { hosts: [], ips: [], ports: [] }, fingerprint: 'c'.repeat(64) },
    revisions: [
      {
        revision: 1,
        policy: { hosts: [], ips: [], ports: [443] },
        fingerprint: 'a'.repeat(64),
        publishedAt: '2026-08-11T02:00:00.000Z',
      },
    ],
    latestPublishedRevision: 1,
    ...overrides,
  };
}

function publishedPolicy(): Record<string, unknown> {
  return { hosts: [], ips: [], ports: [443] };
}

function alignedTemplate(): PolicyTemplate {
  return parseTemplate(policyTemplateFixture({
    draft: {
      version: 2,
      policy: publishedPolicy(),
      fingerprint: 'c'.repeat(64),
    },
  }));
}

function configRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    revision: 2,
    policy: { id: TEMPLATE_ID, revision: 2, fingerprint: 'a'.repeat(64) },
    target: { id: '66b800000000000000000612', revision: 1, fingerprint: 'b'.repeat(64) },
    ...overrides,
  };
}

function mustConfig(value: Record<string, unknown>): NetworkConfig {
  const config = parseConfig(value);
  if (!config) throw new TypeError('network config fixture must parse');
  return config;
}

function displayName(uid: number | null | undefined): string {
  if (uid == null) return '—';
  const names: Record<number, string> = { 2: '王老师', 3: '协助教师' };
  return names[uid] ?? `UID ${uid}`;
}

function bootstrap(): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-08-11T00:00:00.000Z',
    user: {
      id: 2,
      name: 'teacher',
      signedIn: true,
      priv: 0,
      canManageExamInfrastructure: true,
    } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'admin_exam_event.html', data: { eventId: EVENT_ID } },
  };
}

function policyStepLoader(): (() => Promise<unknown>) | undefined {
  for (const [key, load] of Object.entries(policyStepLoaders)) {
    if (key.endsWith(POLICY_STEP_SOURCE)) return load;
  }
  return undefined;
}

async function loadPolicyStep(): Promise<ComponentType<PolicyStepProps>> {
  const load = policyStepLoader();
  expect(typeof load, `${POLICY_STEP_SOURCE} 尚不存在`).toBe('function');
  if (typeof load !== 'function') throw new TypeError(`${POLICY_STEP_SOURCE} must exist`);
  const imported: unknown = await load();
  if (typeof imported !== 'object' || imported === null) throw new TypeError('policy step module must be an object');
  const value = readField(imported, 'PolicyStep');
  expect(typeof value, 'PolicyStep').toBe('function');
  if (typeof value !== 'function') throw new TypeError('PolicyStep must be a function');
  return value as ComponentType<PolicyStepProps>;
}

function installFetch(): Posted[] {
  const posted: Posted[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (typeof init.body !== 'string') throw new TypeError('POST body must be a JSON string');
      posted.push({ url: String(input), body: postedBody(JSON.parse(init.body) as unknown) });
    }
    if (posted.at(-1)?.body.action === 'publish') {
      return json({ template: policyTemplateFixture({
        latestPublishedRevision: 7,
        revisions: [{ revision: 7, policy: { hosts: [], ips: [], ports: [] }, fingerprint: 'c'.repeat(64), publishedAt: '2026-08-11T02:00:00.000Z' }],
      }) });
    }
    return json({ template: policyTemplateFixture() });
  }));
  return posted;
}

function brandButtons(): HTMLElement[] {
  return screen.queryAllByRole('button').filter((button) => button.className.includes('bg-brand'));
}

function actionBar(): HTMLElement {
  const bar = document.querySelector('[data-slot="action-bar"]');
  if (!(bar instanceof HTMLElement)) throw new TypeError('action bar missing');
  return bar;
}

function actionStatus(): HTMLElement {
  const status = actionBar().querySelector('[data-slot="action-bar-status"]');
  if (!(status instanceof HTMLElement)) throw new TypeError('action bar status missing');
  return status;
}

async function renderPolicy(overrides: Partial<PolicyStepProps> = {}): Promise<{ posted: Posted[]; props: PolicyStepProps }> {
  const posted = installFetch();
  const PolicyStep = await loadPolicyStep();
  const props: PolicyStepProps = {
    eventId: EVENT_ID,
    templates: [parseTemplate(policyTemplateFixture())],
    suggestedPolicy: null,
    config: mustConfig(configRecord()),
    readOnly: false,
    displayName,
    reload: vi.fn<() => Promise<void>>(async () => {}),
    requestConfirm: vi.fn<(plan: ConfirmPlan) => void>(),
    ...overrides,
  };
  render(
    <BootstrapProvider bootstrap={bootstrap()}>
      <PolicyStep {...props} />
    </BootstrapProvider>,
  );
  const active = props.templates.find((template) => template.status === 'active');
  if (active) await screen.findByDisplayValue(active.name);
  return { posted, props };
}

function capturePlan(requestConfirm: PolicyStepProps['requestConfirm']): ConfirmPlan {
  const recorded = vi.mocked(requestConfirm).mock.calls[0]?.[0];
  if (!recorded) throw new TypeError('requestConfirm was not called');
  return recorded;
}

function expectDesignGateClean(): void {
  expectGateClean([POLICY_STEP_SOURCE]);
}

function expectExplicitVariants(): void {
  expectExplicitButtonVariants([POLICY_STEP_SOURCE]);
}

function watchSuccess(reload: PolicyStepProps['reload']): { sequence: string[] } {
  const sequence: string[] = [];
  vi.mocked(reload).mockImplementation(async () => {
    sequence.push('reload');
  });
  vi.spyOn(toast, 'success').mockImplementation(() => {
    sequence.push('toast');
    return 'toast-id';
  });
  return { sequence };
}

async function chooseNewTemplate(user: UserEvent): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: '策略模板' }));
  await user.click(await screen.findByRole('option', { name: '新建策略' }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('exam event policy step', () => {
  it('草稿放宽当前考试的访问范围时，使用前明确显示风险', async () => {
    const { props } = await renderPolicy({ config: mustConfig(configRecord({
      policy: { id: TEMPLATE_ID, revision: 1, fingerprint: 'a'.repeat(64) },
    })) });
    const user = userEvent.setup();
    const publish = screen.getByRole('button', { name: USE_LABEL });

    expect(actionStatus()).toHaveTextContent('本次考试尚未使用这些规则');
    expect(brandButtons()).toHaveLength(1);
    expect(brandButtons()[0]).toBe(publish);
    expect(publish.className).toContain('bg-brand');
    await user.click(publish);
    const plan = capturePlan(props.requestConfirm);

    expect(plan.title).toBe('本次考试使用此策略？');
    expect(plan.tone).toBe('destructive');
  });

  it('草稿与已发布版本相同但活动未使用时，分配确认会写入策略版本', async () => {
    const config = mustConfig(configRecord({
      revision: 4,
      policy: { id: OTHER_TEMPLATE_ID, revision: 1, fingerprint: 'd'.repeat(64) },
    }));
    const reload = vi.fn<() => Promise<void>>(async () => {});
    const requestConfirm = vi.fn<(plan: ConfirmPlan) => void>();
    const { sequence } = watchSuccess(reload);
    const { posted } = await renderPolicy({
      templates: [alignedTemplate()],
      config,
      reload,
      requestConfirm,
    });
    const user = userEvent.setup();

    expect(actionStatus()).toHaveTextContent('本次考试尚未使用这些规则');
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    const plan = capturePlan(requestConfirm);
    expect(plan.title).toBe('本次考试使用此策略？');
    await plan.run();

    expect(posted).toEqual([
      {
        url: `/api/admin/exam-events/${EVENT_ID}/network-config`,
        body: {
          eventId: EVENT_ID,
          action: 'assignPolicy',
          expectedRevision: config.revision,
          templateId: TEMPLATE_ID,
          revision: 1,
        },
      },
    ]);
    expect(toast.success).toHaveBeenCalledWith('本次考试的网络策略已设置');
    expect(sequence).toEqual(['reload', 'toast']);
  });

  it('活动正在使用与草稿相同的版本时，操作栏没有按钮', async () => {
    await renderPolicy({
      templates: [alignedTemplate()],
      config: mustConfig(configRecord({
        policy: { id: TEMPLATE_ID, revision: 1, fingerprint: 'a'.repeat(64) },
      })),
    });

    expect(actionStatus()).toHaveTextContent('本次考试已使用此策略');
    expect(within(actionBar()).queryAllByRole('button')).toHaveLength(0);
  });

  it('修改允许域名后可以放弃，并恢复原文', async () => {
    await renderPolicy();
    const user = userEvent.setup();
    const hosts = screen.getByLabelText('允许域名');
    await user.type(hosts, 'judge.example.edu');

    expect(actionStatus()).toHaveTextContent('有未保存修改');
    expect(screen.getByRole('button', { name: '放弃修改' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '放弃修改' }));

    expect(hosts).toHaveValue('');
    expect(screen.queryByText('有未保存修改')).not.toBeInTheDocument();
    expect(actionStatus()).toHaveTextContent('本次考试尚未使用这些规则');
  });

  it('保存草稿提交新域名，并在刷新后提示', async () => {
    const reload = vi.fn<() => Promise<void>>(async () => {});
    const { sequence } = watchSuccess(reload);
    const { posted } = await renderPolicy({ reload });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('允许域名'), 'judge.example.edu');
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(posted.some((item) => item.body.action === 'saveDraft')).toBe(true));
    const save = posted.find((item) => item.body.action === 'saveDraft');
    expect(save?.body).toMatchObject({
      action: 'saveDraft',
      expectedRevision: 2,
      policy: { hosts: ['judge.example.edu'] },
    });
    expect(toast.success).toHaveBeenCalledWith('草稿已保存');
    expect(sequence).toEqual(['reload', 'toast']);
  });

  it('新建策略在名称为空时不可创建，填写后发到模板接口', async () => {
    const reload = vi.fn<() => Promise<void>>(async () => {});
    const { sequence } = watchSuccess(reload);
    const { posted } = await renderPolicy({ reload });
    const user = userEvent.setup();
    await chooseNewTemplate(user);

    expect(actionStatus()).toHaveTextContent('新建策略');
    const name = screen.getByLabelText(/^策略名称/);
    expect(name).toHaveValue('');
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeDisabled();
    await user.type(name, '晚间策略');
    expect(screen.getByRole('button', { name: '保存草稿' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({
      url: `/api/admin/exam-policy-templates?eventId=${encodeURIComponent(EVENT_ID)}`,
      body: { eventId: EVENT_ID, name: '晚间策略' },
    });
    expect(toast.success).toHaveBeenCalledWith('草稿已保存');
    expect(sequence).toEqual(['reload', 'toast']);
  });

  it('模板操作菜单里的归档项打开归档确认', async () => {
    const { props } = await renderPolicy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '模板操作' }));
    await user.click(await screen.findByRole('menuitem', { name: ARCHIVE_LABEL }));

    expect(capturePlan(props.requestConfirm).title).toBe('归档此策略模板？');
  });

  it('只读归档不提供主按钮和模板操作', async () => {
    await renderPolicy({ readOnly: true });

    expect(screen.getByText('活动已归档，策略版本仅供查看。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '模板操作' })).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="action-bar-status"]')).toBeNull();
    expect(brandButtons()).toHaveLength(0);
  });

  it('版本历史汇总已发布版本，并可查看未使用版本的规则', async () => {
    await renderPolicy();
    const user = userEvent.setup();
    const summaryText = screen.getByText(/1 个已发布版本/);
    const summary = summaryText.closest('summary');
    if (!(summary instanceof HTMLElement)) throw new TypeError('version history summary missing');

    expect(summary.textContent).toContain('版本历史');
    await user.click(summary);
    expect(screen.getByRole('button', { name: '改用此版本' })).toBeInTheDocument();
    const rules = screen.getByText('查看规则');
    await user.click(rules);
    const ruleDetails = rules.closest('details');
    if (!(ruleDetails instanceof HTMLDetailsElement)) throw new TypeError('rule details missing');
    expect(ruleDetails.open).toBe(true);
    expect(ruleDetails.textContent).toContain('端口：443');
  });

  it('版本历史把较新的已发布版本排在前面', async () => {
    const template = parseTemplate(policyTemplateFixture({
      revisions: [
        {
          revision: 1,
          policy: { hosts: [], ips: [], ports: [80] },
          fingerprint: 'a'.repeat(64),
          publishedAt: '2026-08-11T02:00:00.000Z',
        },
        {
          revision: 2,
          policy: { hosts: [], ips: [], ports: [443] },
          fingerprint: 'b'.repeat(64),
          publishedAt: '2026-08-12T02:00:00.000Z',
        },
      ],
      latestPublishedRevision: 2,
    }));
    await renderPolicy({ templates: [template] });
    const user = userEvent.setup();
    const summaryText = screen.getByText(/2 个已发布版本/);
    const summary = summaryText.closest('summary');
    if (!(summary instanceof HTMLElement)) throw new TypeError('version history summary missing');
    await user.click(summary);
    const history = document.querySelector('[data-slot="revision-history"]');
    if (!(history instanceof HTMLElement)) throw new TypeError('revision history missing');
    const list = history.querySelector('ol');
    if (!(list instanceof HTMLOListElement)) throw new TypeError('revision list missing');
    const titles = [...list.children].map((row) => row.textContent?.trim().slice(0, 2));
    expect(titles).toEqual(['v2', 'v1']);
  });

  it('只读时未使用的历史版本不提供改用此版本', async () => {
    await renderPolicy({ readOnly: true });
    const user = userEvent.setup();
    const summaryText = screen.getByText(/1 个已发布版本/);
    const summary = summaryText.closest('summary');
    if (!(summary instanceof HTMLElement)) throw new TypeError('version history summary missing');
    await user.click(summary);

    expect(screen.queryByRole('button', { name: '改用此版本' })).not.toBeInTheDocument();
  });

  it('保存草稿在刷新完成之后才提示成功', async () => {
    let finishReload = (): void => {};
    const reload = vi.fn<() => Promise<void>>(() => new Promise((done) => {
      finishReload = () => done();
    }));
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
    await renderPolicy({ reload });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('允许域名'), 'judge.example.edu');
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(success).not.toHaveBeenCalled();
    finishReload();
    await waitFor(() => expect(success).toHaveBeenCalledWith('草稿已保存'));
  });

  it('确认一次即发布并选择服务端返回的策略版本', async () => {
    const reload = vi.fn<() => Promise<void>>(async () => {});
    const requestConfirm = vi.fn<(plan: ConfirmPlan) => void>();
    const { posted } = await renderPolicy({ reload, requestConfirm });
    const user = userEvent.setup();
    vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    await capturePlan(requestConfirm).run();

    expect(posted[0]?.body).toMatchObject({ action: 'publish', expectedRevision: 2 });
    expect(posted[1]?.body).toEqual({ eventId: EVENT_ID, action: 'assignPolicy', templateId: TEMPLATE_ID, revision: 7, expectedRevision: 2 });
    expect(toast.success).toHaveBeenCalledWith('本次考试的网络策略已设置');
  });

  it('新策略从创建到使用只确认一次，沿用保存结果和活动各自的修订号', async () => {
    const { posted, props } = await renderPolicy({ templates: [], config: null });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^策略名称/), '晚间策略');
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    expect(posted).toEqual([]);
    await capturePlan(props.requestConfirm).run();
    expect(posted.map((item) => item.body)).toEqual([
      expect.objectContaining({ name: '晚间策略' }),
      { eventId: EVENT_ID, templateId: TEMPLATE_ID, action: 'publish', expectedRevision: 2 },
      { eventId: EVENT_ID, templateId: TEMPLATE_ID, action: 'assignPolicy', revision: 7, expectedRevision: 0 },
    ]);
    expect(props.reload).toHaveBeenCalledTimes(1);
  });

  it('修改后沿用保存结果，活动冲突时重读并说明策略已发布', async () => {
    const { props } = await renderPolicy();
    const saved = policyTemplateFixture({ name: '更新的名称', revision: 6 });
    const published = { ...saved, latestPublishedRevision: 3, revisions: [
      { revision: 3, policy: { hosts: [], ips: [], ports: [] }, fingerprint: 'c'.repeat(64), publishedAt: '2026-08-11T02:00:00Z' },
    ] };
    const send = vi.fn().mockResolvedValueOnce(json({ template: saved })).mockResolvedValueOnce(json({ template: published }))
      .mockResolvedValueOnce(new Response('冲突', { status: 409 }));
    vi.stubGlobal('fetch', send);
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    await user.clear(screen.getByLabelText(/^策略名称/));
    await user.type(screen.getByLabelText(/^策略名称/), '更新的名称');
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    await capturePlan(props.requestConfirm).run();
    expect(send.mock.calls.map(([, init]) => JSON.parse(init.body))).toMatchObject([
      { action: 'saveDraft', expectedRevision: 2, name: '更新的名称' },
      { action: 'publish', expectedRevision: 6 },
      { action: 'assignPolicy', expectedRevision: 2, revision: 3 },
    ]);
    expect(props.reload).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('alert')).toHaveTextContent('策略已发布。设置未完成');
    expect(success).not.toHaveBeenCalled();
  });

  it('仅发布模板时不修改考试选择', async () => {
    const { props, posted } = await renderPolicy();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '模板操作' }));
    await user.click(await screen.findByRole('menuitem', { name: '仅发布策略…' }));
    await capturePlan(props.requestConfirm).run();
    expect(posted.map(({ body }) => body.action)).toEqual(['publish']);
  });

  it('草稿有最后修改时间时，版本历史摘要写出修改人和时间', async () => {
    const updatedAt = '2026-08-11T03:30:00.000Z';
    const template = parseTemplate(policyTemplateFixture({
      draft: {
        version: 2,
        policy: { hosts: [], ips: [], ports: [] },
        fingerprint: 'c'.repeat(64),
        updatedAt,
        updatedBy: 2,
      },
    }));
    await renderPolicy({ templates: [template] });
    const summaryText = screen.getByText(/1 个已发布版本/);

    expect(summaryText.textContent).toContain(`草稿最后由 王老师 修改于 ${formatDate(updatedAt)}`);
  });

  it('草稿没有新增允许项时，发布确认不是破坏性操作', async () => {
    const template = parseTemplate(policyTemplateFixture({
      draft: {
        version: 2,
        policy: { hosts: [], ips: [], ports: [443] },
        fingerprint: 'c'.repeat(64),
      },
      revisions: [
        {
          revision: 1,
          policy: { hosts: [], ips: [], ports: [443, 1935] },
          fingerprint: 'a'.repeat(64),
          publishedAt: '2026-08-11T02:00:00.000Z',
        },
      ],
    }));
    const { props } = await renderPolicy({ templates: [template] });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    const plan = capturePlan(props.requestConfirm);

    expect(plan.tone).toBe('default');
    expect(plan.description).toBe('保存后用于本次考试，正在运行的终端保持原设置。');
  });

  it('本活动正在使用的历史版本不提供改用此版本', async () => {
    const template = parseTemplate(policyTemplateFixture({
      draft: {
        version: 3,
        policy: publishedPolicy(),
        fingerprint: 'c'.repeat(64),
      },
      revisions: [
        {
          revision: 1,
          policy: { hosts: [], ips: [], ports: [80] },
          fingerprint: 'a'.repeat(64),
          publishedAt: '2026-08-11T02:00:00.000Z',
        },
        {
          revision: 2,
          policy: publishedPolicy(),
          fingerprint: 'b'.repeat(64),
          publishedAt: '2026-08-12T02:00:00.000Z',
        },
      ],
      latestPublishedRevision: 2,
    }));
    await renderPolicy({
      templates: [template],
      config: mustConfig(configRecord({
        policy: { id: TEMPLATE_ID, revision: 2, fingerprint: 'b'.repeat(64) },
      })),
    });
    const user = userEvent.setup();
    const summaryText = screen.getByText(/2 个已发布版本/);
    const summary = summaryText.closest('summary');
    if (!(summary instanceof HTMLElement)) throw new TypeError('version history summary missing');
    await user.click(summary);
    const history = document.querySelector('[data-slot="revision-history"]');
    if (!(history instanceof HTMLElement)) throw new TypeError('revision history missing');
    const list = history.querySelector('ol');
    if (!(list instanceof HTMLOListElement)) throw new TypeError('revision list missing');
    const rows = [...list.children].filter((row): row is HTMLElement => row instanceof HTMLElement);
    const current = rows.find((row) => within(row).queryByText('本活动使用中'));
    const older = rows.find((row) => row !== current);
    if (!current || !older) throw new TypeError('current and older revision rows missing');

    expect(within(current).queryByRole('button', { name: '改用此版本' })).not.toBeInTheDocument();
    expect(within(older).getByRole('button', { name: '改用此版本' })).toBeInTheDocument();
  });

  it('创建策略会提交表单里的策略规则', async () => {
    const { posted } = await renderPolicy();
    const user = userEvent.setup();
    await chooseNewTemplate(user);
    await user.type(screen.getByLabelText(/^策略名称/), '晚间策略');
    await user.type(screen.getByLabelText('允许域名'), 'judge.example.edu');
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]?.body).toMatchObject({
      eventId: EVENT_ID,
      name: '晚间策略',
      policy: { hosts: ['judge.example.edu'], ips: [], ports: [] },
      collaboratorUids: [],
    });
  });

  it('归档确认执行后提交归档，并在刷新完成后提示', async () => {
    let finishReload = (): void => {};
    const reload = vi.fn<() => Promise<void>>(() => new Promise((done) => {
      finishReload = () => done();
    }));
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
    const requestConfirm = vi.fn<(plan: ConfirmPlan) => void>();
    const { posted } = await renderPolicy({ reload, requestConfirm });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '模板操作' }));
    await user.click(await screen.findByRole('menuitem', { name: ARCHIVE_LABEL }));
    const running = capturePlan(requestConfirm).run();

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(success).not.toHaveBeenCalled();
    expect(posted[0]).toMatchObject({
      url: `/api/admin/exam-policy-templates/${TEMPLATE_ID}?eventId=${encodeURIComponent(EVENT_ID)}`,
      body: {
        eventId: EVENT_ID,
        templateId: TEMPLATE_ID,
        action: 'archive',
        expectedRevision: 2,
      },
    });
    finishReload();
    await running;
    await waitFor(() => expect(success).toHaveBeenCalledWith('策略模板已归档'));
  });

  it('只含空白的策略名称不能创建', async () => {
    await renderPolicy();
    const user = userEvent.setup();
    await chooseNewTemplate(user);
    await user.type(screen.getByLabelText(/^策略名称/), '   ');

    expect(screen.getByRole('button', { name: '保存草稿' })).toBeDisabled();
  });

  it('分配在刷新完成之后才提示成功', async () => {
    let finishReload = (): void => {};
    const reload = vi.fn<() => Promise<void>>(() => new Promise((done) => {
      finishReload = () => done();
    }));
    const success = vi.spyOn(toast, 'success').mockImplementation(() => 'toast-id');
    const requestConfirm = vi.fn<(plan: ConfirmPlan) => void>();
    await renderPolicy({ reload, requestConfirm });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: USE_LABEL }));
    const running = capturePlan(requestConfirm).run();

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(success).not.toHaveBeenCalled();
    finishReload();
    await running;
    await waitFor(() => expect(success).toHaveBeenCalledWith('本次考试的网络策略已设置'));
  });

  it('同一屏最多一个主按钮', async () => {
    await renderPolicy();
    const user = userEvent.setup();

    expect(brandButtons().length).toBeLessThanOrEqual(1);
    await user.type(screen.getByLabelText('允许域名'), 'a.example.edu');
    expect(screen.getByRole('button', { name: USE_LABEL }).className).toContain('bg-brand');
    expect(screen.getByRole('button', { name: '放弃修改' }).className).not.toContain('bg-brand');
    expect(brandButtons().length).toBeLessThanOrEqual(1);
  });

  it('门禁零违规，按钮显式 variant', () => {
    expect(existsSync(resolve(packageRoot, POLICY_STEP_SOURCE)), POLICY_STEP_SOURCE).toBe(true);
    expectDesignGateClean();
    expectExplicitVariants();
  });
});
