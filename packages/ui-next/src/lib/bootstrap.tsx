import { createContext, type PropsWithChildren, useContext } from 'react';
import { DialogHost } from '@/components/ui/dialog';

export interface KryptonUrls {
  home: string;
  problems: string;
  contests: string;
  homework: string;
  training: string;
  ranking: string;
  discussions: string;
  domains: string;
  messages: string;
  login: string;
  register: string;
  logout: string;
  settings: string;
  security: string;
  files: string;
  records: string;
  domainDashboard: string;
  domainPermission: string;
  manage: string;
  status: string;
  problemDetail: string;
  contestDetail: string;
  homeworkDetail: string;
  trainingDetail: string;
  discussionDetail: string;
  discussionNode: string;
  userDetail: string;
  recordDetail: string;
}

export interface KryptonUser {
  id: number;
  name: string;
  mail: string;
  signedIn: boolean;
  theme: string;
  viewLang: string;
  unreadMessages: number;
  rp: number;
  bio: string;
  priv: number;
  role: string;
  tfa: boolean;
  authn: boolean;
  pinnedDomains: string[];
  /** Hydro avatar spec, e.g. 'url:/file/12/.avatar.png?t=1234' or 'gravatar:…'. */
  avatar?: string;
  /** Fully-resolved image URL (always populated for signed-in users). */
  avatarUrl?: string;
  /** 服务端统一算出的题库枚举能力；缺失/异常时服务端固定下发 false。 */
  canBrowseProblemBank: boolean;
  /** system 域荣誉数据维护能力；仅控制前端入口，服务端仍会鉴权。 */
  canImportRankboard?: boolean;
  /** system 域荣誉结构维护能力；MANAGE 蕴含 IMPORT。 */
  canManageRankboard?: boolean;
  /** 当前域公告维护能力；服务端按 PRIV_EDIT_SYSTEM / PERM_EDIT_DOMAIN 计算。 */
  canManageAnnouncements?: boolean;
  /** 当前域任务创建/管理能力；仅控制前端入口，路由仍按服务端权限鉴权。 */
  canManageTasks?: boolean;
  /** 当前域文件收集创建/管理能力；仅控制前端入口，路由仍按服务端权限鉴权。 */
  canManageCollect?: boolean;
  /** 教学侧栏入口：系统编辑，或比赛、作业、题集创建权限任一。仅控制前端显示，路由仍由服务端鉴权。 */
  canTeach?: boolean;
  /** 服务端判定：系统管理员，或有查看 / 编辑 / 创建讨论任一权限（与 handler/discussion.ts 放行规则一致）。只控制入口显示。 */
  canViewDiscussion?: boolean;
  /** 当前域角色与权限管理能力；只由服务端 PERM_EDIT_DOMAIN 判定。 */
  canManageDomainPermissions?: boolean;
  /** 当前域考试基础设施入口能力；具体学校与活动权限仍由服务端逐次校验。 */
  canManageExamInfrastructure?: boolean;
  /** 兑换码管理工作台入口；服务端仍逐请求校验创建权限与目标归属。 */
  canManageRedemptionCodes?: boolean;
  /** 管理员代理身份；只来自服务端 session，普通账号不可自行声明。 */
  impersonation?: {
    actorUid: number;
    actorName: string;
    targetUid: number;
    targetName: string;
    startedAt: string | null;
  } | null;
  /** 服务端判定：强制绑定开启且当前用户是未绑定的 default 角色学生。前端不得自行用学号或角色名推断。 */
  bindRequired?: boolean;
}

export interface KryptonDomain {
  id: string;
  name: string;
  bulletin: string;
  avatar: string;
}

export interface GenericUserDoc {
  _id: number;
  uname?: string;
  rp?: number;
  bio?: string;
  avatar?: string;
  [key: string]: unknown;
}

export interface KryptonPage {
  templateName: string;
  data: unknown;
}

export interface KryptonFooter {
  /** HTML lines from `system.ui-default.footer_extra_html`, newline-split. */
  systemHtml?: string;
  /** HTML lines from `domain.ui.footer_extra_html`, newline-split. */
  domainHtml?: string;
}

export type BrowserCompatTier = 'modern' | 'legacy' | 'unsupported';

export interface KryptonBrowserCompat {
  tier?: BrowserCompatTier;
  win7DownloadUrl?: string;
  win10DownloadUrl?: string;
}

export interface KryptonBootstrap {
  appName: string;
  siteName: string;
  locale: string;
  theme: 'light' | 'dark';
  generatedAt: string;
  user: KryptonUser;
  domain: KryptonDomain;
  urls: KryptonUrls;
  udict: Record<string, GenericUserDoc>;
  footer?: KryptonFooter;
  browserCompat?: KryptonBrowserCompat;
  examClientSession?: boolean;
  page: KryptonPage;
}

type WindowKryptonBootstrap = Omit<KryptonBootstrap, 'page'> & {
  page?: KryptonPage;
};

declare global {
  interface Window {
    __KRYPTON_BOOTSTRAP__?: WindowKryptonBootstrap;
  }
}

const BootstrapContext = createContext<KryptonBootstrap | null>(null);

export function BootstrapProvider({ bootstrap, children }: PropsWithChildren<{ bootstrap: KryptonBootstrap }>) {
  return (
    <BootstrapContext.Provider value={bootstrap}>
      {children}
      <DialogHost />
    </BootstrapContext.Provider>
  );
}

export function useBootstrap() {
  const value = useContext(BootstrapContext);
  if (!value) throw new Error('Krypton bootstrap data is missing.');
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function attachSharedUdict(bs: WindowKryptonBootstrap): void {
  if (!bs.page || !isPlainObject(bs.page.data)) return;
  if (Object.getOwnPropertyDescriptor(bs.page.data, 'udict') !== undefined) return;
  if (!Object.isExtensible(bs.page.data)) return;
  if (!isPlainObject(bs.udict)) return;
  if (Object.keys(bs.udict).length > 0) {
    bs.page.data.udict = bs.udict;
  } else {
    Object.defineProperty(bs.page.data, 'udict', {
      value: bs.udict,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
}

export function getBootstrapFromWindow(): KryptonBootstrap {
  if (!window.__KRYPTON_BOOTSTRAP__) {
    throw new Error('window.__KRYPTON_BOOTSTRAP__ is not available.');
  }
  const bs = window.__KRYPTON_BOOTSTRAP__;
  // Ensure page always exists (guards against stale/incomplete bootstrap data)
  if (!bs.page) {
    bs.page = { templateName: 'main.html', data: {} };
  }
  attachSharedUdict(bs);
  return bs as KryptonBootstrap;
}
