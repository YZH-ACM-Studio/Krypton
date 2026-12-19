/**
 * Centralized metadata for Hydro & Krypton built-in admin sidebar sections.
 *
 * Directly imported by AdminSidebar (so public/student bundles never pull
 * admin nav metadata) and registered into admin-nav-registry for registry
 * consumers and tests.
 */
import {
  Building,
  Database,
  FileBox,
  Inbox,
  KeyRound,
  LayoutDashboard,
  Server,
  Settings,
  UserPlus,
  Users,
  Wrench,
} from 'lucide-react';
import { registerAdminNavSection, type AdminNavSection } from '@/lib/admin-nav-registry';
import { PRIV } from '@/lib/perms';

export const BUILTIN_ADMIN_NAV_SECTIONS: readonly AdminNavSection[] = [
  {
    key: 'overview',
    label: '总览',
    order: 10,
    requiredAccess: 'domainAdmin',
    items: [
      {
        key: 'manage_dashboard',
        label: '系统总览',
        href: '/manage',
        icon: LayoutDashboard,
        templateNames: ['manage_dashboard.html'],
        requiredAccess: 'systemAdmin',
      },
      {
        key: 'domain_dashboard',
        label: '域总览',
        href: '/domain/dashboard',
        icon: Building,
        templateNames: ['domain_dashboard.html'],
        requiredAccess: 'domainAdmin',
      },
      {
        key: 'status',
        label: '评测机状态',
        href: '/status',
        icon: Server,
        templateNames: ['status.html'],
        requiredAccess: 'systemAdmin',
      },
    ],
  },
  {
    key: 'domain',
    label: '域管理',
    order: 20,
    requiredAccess: 'domainAdmin',
    items: [
      {
        key: 'domain_edit',
        label: '基本设置',
        href: '/domain/edit',
        icon: Settings,
        templateNames: ['domain_edit.html'],
        requiredAccess: 'domainAdmin',
      },
      {
        key: 'domain_user',
        label: '域用户',
        href: '/domain/user',
        icon: Users,
        templateNames: ['domain_user.html', 'domain_user_raw.html'],
        requiredAccess: 'domainAdmin',
      },
      {
        key: 'domain_join_applications',
        label: '入域申请',
        href: '/domain/join_applications',
        icon: UserPlus,
        templateNames: ['domain_join_applications.html'],
        requiredAccess: 'domainAdmin',
      },
    ],
  },
  {
    key: 'content',
    label: '内容管理',
    order: 25,
    requiredAccess: 'domainAdmin',
    items: [
      {
        key: 'problem_import',
        label: '题目导入',
        href: '/problem/import/hydro',
        icon: FileBox,
        templateNames: ['problem_import.html'],
        requiredAccess: 'domainAdmin',
      },
    ],
  },
  {
    key: 'authtoken',
    label: '访问令牌',
    order: 31,
    requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
    items: [
      {
        key: 'tokens',
        label: '令牌管理',
        href: '/admin/authtoken',
        icon: KeyRound,
        templateNames: ['admin_authtoken.html'],
        requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
      },
    ],
  },
  {
    key: 'dropbox',
    label: '临时文件柜',
    order: 32,
    requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
    items: [
      {
        key: 'files',
        label: '临时文件柜',
        href: '/admin/dropbox',
        icon: Inbox,
        templateNames: ['admin_dropbox.html'],
        requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
      },
    ],
  },
  {
    key: 'system',
    label: '系统设置',
    order: 50,
    requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
    items: [
      {
        key: 'manage_setting',
        label: '配置项',
        href: '/manage/setting',
        icon: Settings,
        templateNames: ['manage_setting.html'],
        requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
      },
      {
        key: 'manage_config',
        label: '高级配置',
        href: '/manage/config',
        icon: Database,
        templateNames: ['manage_config.html'],
        requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
      },
      {
        key: 'manage_script',
        label: '脚本管理',
        href: '/manage/script',
        icon: Wrench,
        templateNames: ['manage_script.html'],
        requiredPriv: PRIV.PRIV_EDIT_SYSTEM,
      },
    ],
  },
];

for (const section of BUILTIN_ADMIN_NAV_SECTIONS) {
  registerAdminNavSection(section);
}
