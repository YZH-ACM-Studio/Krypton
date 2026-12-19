import type { ModuleWorkspaceNavItem } from '@/components/management/module-workspace';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { domainPath } from '@/lib/domain-path';

export interface Category {
  _id: string;
  key: string;
  name: string;
  color: string;
  order: number;
  hidden: boolean;
  builtin: boolean;
}

export interface AnnouncementDoc {
  _id: string;
  scope: 'global' | 'domain';
  domainId: string;
  owner: number;
  title: string;
  content: string;
  category: string;
  hidden: boolean;
  pin: boolean;
  sortOrder: number;
  publishAt: string;
  unpublishAt: string | null;
  views: number;
  createdAt: string;
  updatedAt: string;
}

const CATEGORY_TONE: Record<string, BadgeTone> = {
  gray: 'neutral',
  amber: 'warning',
  blue: 'info',
  purple: 'violet',
  green: 'success',
  rose: 'danger',
  sky: 'info',
};

export function categoryTone(color: string): BadgeTone {
  return CATEGORY_TONE[color] ?? 'neutral';
}

const ANNOUNCEMENT_WORKSPACE_NAV: Array<ModuleWorkspaceNavItem & { systemOnly: boolean }> = [
  {
    key: 'announcements',
    label: '公告',
    href: '/admin/announce',
    templateNames: ['admin_announce_list.html', 'admin_announce_edit.html'],
    systemOnly: false,
  },
  {
    key: 'categories',
    label: '分类',
    href: '/admin/announce/categories',
    templateNames: ['admin_announce_categories.html'],
    systemOnly: true,
  },
];

export function announcementWorkspaceNav(canManageCategories: boolean): ModuleWorkspaceNavItem[] {
  return ANNOUNCEMENT_WORKSPACE_NAV.filter((item) => canManageCategories || !item.systemOnly).map(({ systemOnly: _systemOnly, ...item }) => ({ ...item, href: domainPath(item.href) }));
}

export function CategoryChip({ category, size = 'sm' }: { category: { name: string; color: string } | undefined; size?: 'sm' | 'md' }) {
  if (!category) return null;
  return (
    <Badge tone={categoryTone(category.color)} variant="outline" size={size === 'sm' ? 'sm' : 'md'} className="max-w-24 min-w-0">
      <span className="min-w-0 truncate">{category.name}</span>
    </Badge>
  );
}
