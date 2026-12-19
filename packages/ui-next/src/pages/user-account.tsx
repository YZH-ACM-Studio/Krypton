/**
 * User account security route (`home_security.html`).
 *
 * Kept lightweight with zero imports of settings, messages, files, uploader,
 * or markdown-renderer so `home_security.html` loads as an isolated chunk.
 */

import {
  Fingerprint,
  Link as LinkIcon,
  LogOut,
  Lock,
  Mail,
  User as UserIcon,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { confirmFormSubmit } from '@/components/ui/dialog';
import { FormField, FormRow } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { formatDateTime } from '@/lib/format';
import { UserAccountShell } from './user-account-shell';

/** JSON-serialized MongoDB `Binary` (WebAuthn credential id). */
interface BinaryIdLike {
  $binary?: { base64?: unknown };
  buffer?: string | { data?: unknown };
  data?: unknown;
}

interface SessionDoc {
  _id: string;
  isCurrent?: boolean;
  updateIp?: string;
  createIp?: string;
  updateUaInfo?: { browser?: { name?: string }; os?: { name?: string } };
}

interface AuthenticatorDoc {
  credentialID?: string | BinaryIdLike;
  name?: string;
  credentialDeviceType?: string;
  fmt?: string;
  regat?: number;
}

interface OauthRelation {
  platform?: string;
  id?: string;
  name?: string;
}

interface LoginMethod {
  id?: string;
  type?: string;
  name?: string;
  text?: string;
}

interface UserSecurityPageData {
  authenticators?: AuthenticatorDoc[];
  loginMethods?: LoginMethod[];
  relations?: OauthRelation[];
  sessions?: SessionDoc[];
}

function binaryIdToBase64(value: string | BinaryIdLike | null | undefined) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value.$binary?.base64) return String(value.$binary.base64);
  if (typeof value.buffer === 'string') return value.buffer;
  const data = value.buffer?.data || value.data;
  if (Array.isArray(data)) {
    const bytes = new Uint8Array(data);
    let binary = '';
    bytes.forEach((byte) => {
      binary += String.fromCharCode(byte);
    });
    return window.btoa(binary);
  }
  return String(value.buffer || value);
}

function SecurityPanel() {
  const bs = useBootstrap();
  const data = bs.page.data as UserSecurityPageData;
  const sessions: SessionDoc[] = data.sessions || [];
  const authenticators: AuthenticatorDoc[] = data.authenticators || [];
  const relations: OauthRelation[] = data.relations || [];
  const loginMethods: LoginMethod[] = data.loginMethods || [];
  const linkedPlatforms = new Set(relations.map((relation) => relation.platform));
  const methodsToLink = loginMethods.filter((method) => !linkedPlatforms.has(method.id || method.type));

  return (
    <div className="flex w-full flex-col gap-4">
      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <UserIcon className="size-4" />
            修改用户名
          </span>
        }
      >
        <form method="post" className="flex flex-col gap-4">
          <input type="hidden" name="operation" value="change_username" />
          <input type="hidden" name="expectedUsername" value={bs.user.name} />
          <FormRow columns={2}>
            <FormField label="新用户名">
              <Input name="username" defaultValue={bs.user.name} autoComplete="username" />
            </FormField>
            <FormField label="当前密码">
              <Input name="current" type="password" autoComplete="current-password" />
            </FormField>
          </FormRow>
          <p className="text-xs text-fg-subtle">保存后使用新用户名登录；现有登录会话保持不变。</p>
          <Button type="submit" variant="secondary" size="sm">
            更新用户名
          </Button>
        </form>
      </Panel>

      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Lock className="size-4" />
            修改密码
          </span>
        }
      >
        <form method="post" className="flex flex-col gap-4">
          <input type="hidden" name="operation" value="change_password" />
          <FormRow columns={1} className="lg:grid-cols-3">
            <FormField label="当前密码">
              <Input name="current" type="password" autoComplete="current-password" />
            </FormField>
            <FormField label="新密码">
              <Input name="password" type="password" autoComplete="new-password" />
            </FormField>
            <FormField label="确认新密码">
              <Input name="verifyPassword" type="password" autoComplete="new-password" />
            </FormField>
          </FormRow>
          <Button type="submit" variant="secondary" size="sm">
            更新密码
          </Button>
        </form>
      </Panel>

      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Mail className="size-4" />
            修改邮箱
          </span>
        }
      >
        <form method="post" className="flex flex-col gap-4">
          <input type="hidden" name="operation" value="change_mail" />
          <FormRow columns={2}>
            <FormField label="当前密码">
              <Input name="password" type="password" />
            </FormField>
            <FormField label="新邮箱">
              <Input name="mail" type="email" />
            </FormField>
          </FormRow>
          <Button type="submit" variant="secondary" size="sm">
            更换邮箱
          </Button>
        </form>
      </Panel>

      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <LinkIcon className="size-4" />
            关联账号
          </span>
        }
      >
        <div className="flex flex-col gap-3">
          {bs.user.mail ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm">
              <span className="text-fg-subtle">邮箱</span>
              <span className="font-medium">{bs.user.mail}</span>
            </div>
          ) : null}
          {relations
            .filter((relation) => relation.platform !== 'mail')
            .map((relation) => (
              <div
                key={`${relation.platform}-${relation.id}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm"
              >
                <div className="min-w-0">
                  <p className="font-medium">{relation.name || relation.platform}</p>
                  <p className="truncate text-xs text-fg-subtle">{relation.id}</p>
                </div>
                <form method="post">
                  <input type="hidden" name="operation" value="unlink_account" />
                  <Button type="submit" name="platform" value={relation.platform} size="sm" variant="secondary">
                    解绑
                  </Button>
                </form>
              </div>
            ))}
          {methodsToLink.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {methodsToLink.map((method) => (
                <form key={method.id || method.type} method="post">
                  <input type="hidden" name="operation" value="link_account" />
                  <Button type="submit" name="platform" value={method.id || method.type} size="sm" variant="secondary">
                    关联 {method.name || method.text || method.id || method.type}
                  </Button>
                </form>
              ))}
            </div>
          )}
        </div>
      </Panel>

      <Panel
        title={
          <span className="inline-flex items-center gap-2">
            <Fingerprint className="size-4" />
            认证器
          </span>
        }
      >
        <div className="flex flex-col gap-3">
          {bs.user.tfa && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm">
              <div>
                <p className="font-medium">两步验证</p>
                <p className="text-xs text-fg-subtle">TOTP 动态验证码</p>
              </div>
              <form method="post">
                <input type="hidden" name="operation" value="disable_tfa" />
                <Button type="submit" size="sm" variant="secondary">
                  移除
                </Button>
              </form>
            </div>
          )}
          {authenticators.map((authenticator) => {
            const id = binaryIdToBase64(authenticator.credentialID);
            return (
              <div key={id || authenticator.name} className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-surface-sunken px-3 py-2 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{authenticator.name || '未命名认证器'}</p>
                  <p className="truncate text-xs text-fg-subtle">
                    {[authenticator.credentialDeviceType, authenticator.fmt].filter(Boolean).join(' · ') || 'WebAuthn'}
                    {authenticator.regat ? ` · ${formatDateTime(authenticator.regat, bs.locale)}` : ''}
                  </p>
                </div>
                <form method="post">
                  <input type="hidden" name="operation" value="disable_authn" />
                  <input type="hidden" name="id" value={id} />
                  <Button type="submit" size="sm" variant="secondary">
                    移除
                  </Button>
                </form>
              </div>
            );
          })}
          {!bs.user.tfa && authenticators.length === 0 && <p className="text-sm text-fg-muted">暂无认证器</p>}
        </div>
      </Panel>

      <Panel
        title="活跃会话"
        flush
        footer={
          <div className="flex flex-wrap justify-end">
            <form
              method="post"
              onSubmit={(event) => {
                void confirmFormSubmit(event, '确定要注销所有会话吗？当前会话也会退出。', { destructive: true });
              }}
            >
              <input type="hidden" name="operation" value="delete_all_tokens" />
              <Button type="submit" size="sm" variant="secondary">
                <LogOut />
                注销所有会话
              </Button>
            </form>
          </div>
        }
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">设备</TableHead>
              <TableHead>IP</TableHead>
              <TableHead className="pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sessions.length === 0 ? (
              <TableRow>
                <TableCell colSpan={3} className="py-6 text-center text-sm text-fg-muted">
                  无活跃会话
                </TableCell>
              </TableRow>
            ) : (
              sessions.map((s) => {
                const ua: NonNullable<SessionDoc['updateUaInfo']> = s.updateUaInfo || {};
                const browser = ua.browser?.name || '未知';
                const os = ua.os?.name || '';
                return (
                  <TableRow key={s._id}>
                    <TableCell className="pl-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm">
                          {browser} {os ? `(${os})` : ''}
                        </span>
                        {s.isCurrent && (
                          <Badge variant="soft" tone="neutral" size="sm">
                            当前
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="font-mono text-xs text-fg-subtle">{s.updateIp || s.createIp || '—'}</TableCell>
                    <TableCell className="pr-4 text-right">
                      {!s.isCurrent && (
                        <form method="post" className="inline">
                          <input type="hidden" name="operation" value="delete_token" />
                          <input type="hidden" name="tokenDigest" value={s._id} />
                          <Button type="submit" variant="danger-soft" size="sm">
                            撤销
                          </Button>
                        </form>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </Panel>

      <Panel title={<span className="text-danger-fg">危险区域</span>} className="border-danger-line">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs text-fg-subtle">删除账号后所有数据将无法恢复</p>
          <Button asChild variant="danger-soft" size="sm" className="shrink-0">
            <a href={domainPath('/user/delete')}>删除账号</a>
          </Button>
        </div>
      </Panel>
    </div>
  );
}

export function UserSecurityPage() {
  return (
    <UserAccountShell>
      <SecurityPanel />
    </UserAccountShell>
  );
}
