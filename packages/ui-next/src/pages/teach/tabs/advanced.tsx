import type { TeachTab, TeachType } from '@hydrooj/common';
import type { LucideIcon } from 'lucide-react';
import {
  Armchair,
  BadgeCheck,
  ExternalLink,
  Folder,
  KeyRound,
  MessageSquare,
  Settings2,
  Shield,
  Users,
} from 'lucide-react';
import { useState, type ReactElement, type ReactNode } from 'react';
import { PracticeIntegrityPolicyPanel } from '@/components/practice-integrity-policy-panel';
import { Alert } from '@/components/ui/alert';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Panel } from '@/components/ui/panel';
import { domainPath } from '@/lib/domain-path';
import { ContestExamSeatEntry } from '@/pages/contest-manage';
import {
  OtherContestSettingsSection,
  PlannedTeamBatchSection,
  VerifierSection,
  VigilEntrySection,
} from '../advanced/contest-sections';
import { effectiveTeachCapabilities, usesAcmScoring, type TeachLinks, type TeachWorkbenchPayload } from '../model';
import { useLegacySnapshot } from '../settings-kit';

interface TeachTabProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
}

interface AdvancedSection {
  title: string;
  description: string;
  icon: LucideIcon;
  body: ReactNode;
}

interface RelatedRow {
  title: string;
  description: string;
  href: string;
  icon: LucideIcon;
}

const RELATED_TITLE = '相关页面';
const RELATED_DESCRIPTION = '打开附件、打印和现场管理工具。';
const SEAT_LOAD_FAILED = '机房座位没有加载出来。';
const SEAT_READING = '正在读取机房座位。';
const TEAM_BATCH_NEEDS_TEAM = '先在「学生」里打开组队参赛，才能预绑定批次。';

const LINK_CLASS = 'flex min-w-0 items-center gap-3 px-4 py-3 outline-none hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&_svg]:size-4';
const ICON_BOX_CLASS = 'grid size-8 shrink-0 place-items-center rounded-md bg-surface-active text-fg-subtle';

function ExamSeatSection({ contestId }: { contestId: string }): ReactElement {
  const legacy = useLegacySnapshot();
  if (legacy.status === 'loading') return <p className="text-sm text-fg-muted">{SEAT_READING}</p>;
  if (legacy.status === 'error' || !legacy.snapshot) {
    return <Alert tone="danger">{legacy.error ?? SEAT_LOAD_FAILED}</Alert>;
  }
  if (legacy.snapshot.kind !== 'contest' || legacy.snapshot.value.tid !== contestId || !legacy.snapshot.value.seat) {
    return <Alert tone="danger">{SEAT_LOAD_FAILED}</Alert>;
  }
  const { contest, scopeGroups } = legacy.snapshot.value.seat;
  return <ContestExamSeatEntry tdoc={contest} contestId={contestId} scopeGroups={scopeGroups} />;
}

function TeamBatchSection({ payload }: { payload: TeachWorkbenchPayload }): ReactElement {
  const legacy = useLegacySnapshot();
  const contest = legacy.status === 'ready' && legacy.snapshot?.kind === 'contest' ? legacy.snapshot.value : null;
  if (contest && contest.state.participationMode !== 'team') {
    return <p className="text-sm text-fg-muted">{TEAM_BATCH_NEEDS_TEAM}</p>;
  }
  return <PlannedTeamBatchSection payload={payload} />;
}

function otherDescription(type: TeachType): string {
  if (type === 'acm' || type === 'oi') return '计入 Rating、虚拟参赛、打印和允许的语言。';
  return '允许的语言。';
}

function sectionsFor(payload: TeachWorkbenchPayload): AdvancedSection[] {
  const { type } = payload.container;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  if (type === 'homework') return [];
  if (type === 'practice') {
    if (!caps.canEditContent) return [];
    return [
      {
        title: '真实性训练策略',
        description: '禁外部代码注入、移除独立提交表单、防 AI 复制注入。发布后不可改。',
        icon: Shield,
        body: <PracticeIntegrityPolicyPanel containerKind="problemSet" containerId={payload.container.id} />,
      },
    ];
  }
  const sections: AdvancedSection[] = [];
  if (caps.canEditContent) {
    sections.push({
      title: '机房监考（Vigil）与入场方式',
      description: '普通网页可进入 / 必须通过客户端进入；审批方式；网络锁。',
      icon: Shield,
      body: <VigilEntrySection payload={payload} />,
    });
  }
  if (caps.canEditContent && usesAcmScoring(payload.container) && payload.capabilities.canManageTeamBatches) {
    sections.push({
      title: '队伍批次预绑定',
      description: '赛前把一个组队批次预绑定到这场比赛。',
      icon: Users,
      body: <TeamBatchSection payload={payload} />,
    });
  }
  if (caps.canEditContent || caps.canManageCollaborators) {
    sections.push({
      title: '验证人',
      description: '统一管理协作者与验题人，按需同步赛内题目验题权。',
      icon: BadgeCheck,
      body: <VerifierSection payload={payload} />,
    });
  }
  if (caps.canEditContent) {
    sections.push({
      title: '其它设置',
      description: payload.container.setPublication ? '管理计分与比赛期间的题目可见性。' : otherDescription(type),
      icon: Settings2,
      body: <OtherContestSettingsSection payload={payload} />,
    });
  }
  if (caps.canEditContent && type === 'exam') {
    sections.push({
      title: '座位与机房',
      description: '排座位、预登录、考场网络。',
      icon: Armchair,
      body: <ExamSeatSection contestId={payload.container.id} />,
    });
  }
  return sections;
}

function linkRow(title: string, description: string, href: string | null, icon: LucideIcon): RelatedRow | null {
  if (!href) return null;
  return { title, description, href: domainPath(href), icon };
}

function listed(items: Array<RelatedRow | null>): RelatedRow[] {
  return items.filter((item): item is RelatedRow => item !== null);
}

function relatedRows(type: 'practice' | 'homework', links: TeachLinks): RelatedRow[] {
  if (type === 'practice') {
    return listed([
      linkRow('兑换码', '让名单外的人通过兑换码进入整个练习或某个阶段。', links.redemption, KeyRound),
      linkRow('附件文件', '给学生下载的资料。', links.files, Folder),
    ]);
  }
  return listed([
    linkRow('参赛选手', '查看报名名单、手动加人、处理打星。', links.users, Users),
    linkRow('答疑与公告', '回复学生提问，向全体广播通知。', links.clarification, MessageSquare),
    linkRow('附件文件', '公开文件给学生下载，私有材料只有管理者能看。', links.files, Folder),
  ]);
}

function RelatedLink({ item }: { item: RelatedRow }): ReactElement {
  const Icon = item.icon;
  return (
    <a href={domainPath(item.href)} target="_blank" rel="noopener" className={LINK_CLASS}>
      <span className={ICON_BOX_CLASS}>
        <Icon />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{item.title}</span>
        <span className="block truncate text-xs text-fg-subtle">{item.description}</span>
      </span>
      <ExternalLink className="shrink-0 text-fg-subtle" />
    </a>
  );
}

export function AdvancedTab({ payload }: TeachTabProps): ReactElement {
  const sections = sectionsFor(payload);
  const links = payload.container.type === 'practice' || payload.container.type === 'homework'
    ? relatedRows(payload.container.type, payload.container.links) : [];
  const initialCategory = sections[0]?.title ?? 'tools';
  const containerKey = `${payload.container.type}:${payload.container.id}`;
  const [tabState, setTabState] = useState<{
    containerKey: string;
    category: string;
    visitedCategories: ReadonlySet<string>;
  }>(() => ({
    containerKey,
    category: initialCategory,
    visitedCategories: new Set([initialCategory]),
  }));
  const sameContainer = tabState.containerKey === containerKey;
  const requestedCategory = sameContainer ? tabState.category : initialCategory;
  const activeCategory = sections.some((section) => section.title === requestedCategory)
    || (requestedCategory === 'tools' && links.length > 0)
    ? requestedCategory
    : initialCategory;
  const visitedCategories = sameContainer ? tabState.visitedCategories : new Set([initialCategory]);
  const handleCategoryChange = (next: string) => {
    setTabState((current) => {
      const baseVisited = current.containerKey === containerKey
        ? current.visitedCategories
        : new Set([initialCategory]);
      if (current.containerKey === containerKey && current.category === next && baseVisited.has(next)) {
        return current;
      }
      const nextVisited = new Set(baseVisited);
      nextVisited.add(next);
      return { containerKey, category: next, visitedCategories: nextVisited };
    });
  };
  return <div className="flex min-w-0 flex-col gap-5">
    <MiniTabs
aria-label="高级设置分类"
size="md"
value={activeCategory}
onValueChange={handleCategoryChange}
      items={[...sections.map((section) => ({ value: section.title, label: section.title, icon: section.icon })), ...(links.length ? [{ value: 'tools', label: '管理工具' }] : [])]} />
    {sections.map((section) => (activeCategory === section.title || visitedCategories.has(section.title) ? (
      <div key={section.title} hidden={activeCategory !== section.title} className={activeCategory === section.title ? 'min-w-0' : 'hidden'}>
        <Panel title={section.title} description={section.description}>{section.body}</Panel>
      </div>
    ) : null))}
    {activeCategory === 'tools' && links.length > 0 ? <Panel flush title={RELATED_TITLE} description={RELATED_DESCRIPTION}>
      <div className="grid min-w-0 gap-3 md:grid-cols-2 xl:grid-cols-3">{links.map((item) => <RelatedLink key={item.title} item={item} />)}</div>
    </Panel> : null}
  </div>;
}
