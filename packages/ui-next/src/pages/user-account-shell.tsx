import { type ReactNode } from 'react';
import {
  FolderOpen,
  Globe,
  Mail,
  Settings,
  Shield,
  User as UserIcon,
  type LucideIcon,
} from 'lucide-react';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { Page, PageHeader } from '@/components/ui/page';
import { useBootstrap } from '@/lib/bootstrap';

interface AccountShellPageData {
  category?: string;
}

interface AccountTab {
  id: string;
  label: string;
  icon: LucideIcon;
  href: string;
  templates: string[];
}

function useAccountTabs() {
  const bs = useBootstrap();
  const tabs: AccountTab[] = [
    { id: 'preference', label: '偏好', icon: Settings, href: `${bs.urls.settings}/preference`, templates: [] },
    { id: 'account', label: '账号', icon: UserIcon, href: `${bs.urls.settings}/account`, templates: [] },
    { id: 'domain', label: '域设置', icon: Globe, href: `${bs.urls.settings}/domain`, templates: [] },
    { id: 'security', label: '安全', icon: Shield, href: bs.urls.security, templates: ['home_security.html'] },
    { id: 'messages', label: '消息', icon: Mail, href: bs.urls.messages, templates: ['home_messages.html'] },
    { id: 'files', label: '文件', icon: FolderOpen, href: bs.urls.files, templates: ['home_files.html'] },
  ];
  // Determine active from templateName + data.category
  const tpl = bs.page.templateName;
  const category = (bs.page.data as AccountShellPageData | undefined)?.category;
  let activeId: string;

  if (tpl === 'home_settings.html') {
    activeId = category || 'preference';
  } else {
    activeId = tabs.find((t) => t.templates.includes(tpl))?.id || 'preference';
  }

  return { tabs, activeId };
}

export function UserAccountShell({
  isMessages = false,
  children,
}: {
  isMessages?: boolean;
  children: ReactNode;
}) {
  const bs = useBootstrap();
  const { tabs, activeId } = useAccountTabs();

  const body = (
    <>
      <PageHeader
        title={isMessages ? '消息' : '账号设置'}
        description={isMessages ? undefined : '偏好、公开资料和登录安全都在这里。学号、姓名和学校只来自学生绑定。'}
      />
      <div className="min-w-0 max-w-full shrink-0 overflow-x-auto overflow-y-hidden scrollbar-none">
        <MiniTabs
          size="md"
          value={activeId}
          aria-label="账号设置分类"
          items={tabs.map((tab) => ({
            value: tab.id,
            label: tab.label,
            icon: tab.icon,
            href: tab.href,
            count: tab.id === 'messages' && bs.user.unreadMessages > 0 ? bs.user.unreadMessages : undefined,
          }))}
        />
      </div>
      {children}
    </>
  );

  if (isMessages) {
    return (
      <Page width="wide" className="flex h-full max-h-full min-h-0 flex-col overflow-hidden pb-0 [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col [&>div]:overflow-hidden">
        {body}
      </Page>
    );
  }
  return <Page width="form">{body}</Page>;
}
