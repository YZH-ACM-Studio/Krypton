import { Monitor, Moon, Sun, Swords } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Menu } from '@/components/ui/menu';
import { useBootstrap } from '@/lib/bootstrap';
import { useThemePreference } from '@/lib/theme';
import './auth-shell.css';

const themes = [
  { value: 'light', label: '亮色', Icon: Sun },
  { value: 'dark', label: '暗色', Icon: Moon },
  { value: 'system', label: '跟随系统', Icon: Monitor },
] as const;

export default function AuthShell({ children }: { children: ReactNode }) {
  const { domain, locale, theme, urls } = useBootstrap();
  const { preference, resolved, setPreference } = useThemePreference(theme);

  useEffect(() => {
    document.documentElement.lang = locale || 'zh-CN';
    document.title = `${domain.name} — Krypton`;
  }, [domain.name, locale]);

  return (
    <div className="h-full overflow-y-auto bg-surface">
      <main className="auth-shell">
        <div className="auth-landscape">
          <div className="auth-sky" aria-hidden="true" />
          <div className="auth-island" aria-hidden="true" />
          <div className="auth-brand">
            <a href={urls.home} aria-label="Krypton 首页" className="auth-wordmark">
              <Swords aria-hidden="true" />
              Krypton
            </a>
          </div>
        </div>
        <div className="auth-theme">
          <Menu
            label="主题"
            trigger={(props) => (
              <Button {...props} type="button" variant="ghost" iconOnly aria-label="切换主题">
                {resolved === 'dark' ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
              </Button>
            )}
            items={themes.map(({ value, label, Icon }) => ({
              icon: <Icon aria-hidden="true" />,
              label,
              shortcut: preference === value ? '当前' : undefined,
              onSelect: () => setPreference(value),
            }))}
          />
        </div>
        <div className="auth-content">
          <div className="auth-body">{children}</div>
        </div>
      </main>
    </div>
  );
}
