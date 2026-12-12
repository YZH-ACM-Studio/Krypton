import { ArrowRight, Eye, EyeOff, LockKeyhole, Mail, MailCheck, UserRound } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';

interface AuthPageData {
  mail?: string;
  oauth?: Array<{ type: string; name: string }>;
  uname?: string;
  signingReturn?: string;
  signingAuthLinks?: { login: string; register: string; lostpass: string; oauth: Record<string, string> };
}

function useAuth() {
  const { page, urls, domain } = useBootstrap();
  const data = page.data as AuthPageData;
  return {
    data,
    domain,
    templateName: page.templateName,
    login: data.signingAuthLinks?.login || urls.login,
    register: data.signingAuthLinks?.register || urls.register,
    lostpass: data.signingAuthLinks?.lostpass || '/lostpass',
  };
}

function PasswordField({ confirm, autoFocus, lostpass }: { confirm?: boolean; autoFocus?: boolean; lostpass?: string }) {
  const [visible, setVisible] = useState(false);
  const current = !!lostpass;
  const name = confirm ? 'verifyPassword' : 'password';
  const label = confirm ? '确认密码' : current ? '密码' : '新密码';
  const VisibilityIcon = visible ? EyeOff : Eye;

  return (
    <div className="relative">
      <FormField label={label} htmlFor={name}>
        <Input
          id={name}
          name={name}
          type={visible ? 'text' : 'password'}
          autoFocus={autoFocus}
          autoComplete={current ? 'current-password' : 'new-password'}
          placeholder={confirm ? '再次输入密码' : current ? '输入密码' : '设置新密码'}
          required
          size="lg"
          leading={<LockKeyhole aria-hidden="true" />}
          trailing={(
            <Button
              type="button"
              variant="ghost"
              iconOnly
              className="-mr-2"
              aria-label={`${visible ? '隐藏' : '显示'}${label}`}
              aria-pressed={visible}
              onClick={() => setVisible(!visible)}
            >
              <VisibilityIcon aria-hidden="true" />
            </Button>
          )}
        />
      </FormField>
      {lostpass ? <a href={lostpass} className="absolute top-0 right-0 text-sm text-brand-fg">忘记密码？</a> : null}
    </div>
  );
}

function AccountField({ create = false }: { create?: boolean }) {
  return (
    <FormField label={create ? '用户名' : '账号'} htmlFor="uname">
      <Input
        id="uname"
        name="uname"
        autoComplete="username"
        autoFocus
        required
        size="lg"
        leading={<UserRound aria-hidden="true" />}
        placeholder={create ? '设置你的用户名' : '用户名或邮箱'}
      />
    </FormField>
  );
}

function EmailField() {
  return (
    <FormField label="邮箱" htmlFor="mail">
      <Input
        id="mail"
        name="mail"
        type="email"
        autoComplete="email"
        autoFocus
        required
        size="lg"
        leading={<Mail aria-hidden="true" />}
        placeholder="输入邮箱地址"
      />
    </FormField>
  );
}

interface AuthFormProps {
  title: string;
  description: ReactNode;
  submit: string;
  children: ReactNode;
  footer: ReactNode;
  providers?: ReactNode;
}

function AuthForm({ title, description, submit, children, footer, providers }: AuthFormProps) {
  const { data } = useAuth();
  const [phase, setPhase] = useState<'idle' | 'pending' | 'loading'>('idle');
  const pending = phase !== 'idle';

  // Native POST navigation can restore the same form from the back-forward cache.
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPhase('loading'), 300);
    const reset = () => setPhase('idle');
    window.addEventListener('pageshow', reset);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pageshow', reset);
    };
  }, [pending]);

  function submitForm(event: FormEvent<HTMLFormElement>) {
    const { elements } = event.currentTarget;
    const password = elements.namedItem('password');
    const verify = elements.namedItem('verifyPassword');
    if (verify instanceof HTMLInputElement && password instanceof HTMLInputElement && password.value !== verify.value) {
      event.preventDefault();
      verify.setCustomValidity('两次输入的密码不一致。');
      verify.reportValidity();
      return;
    }
    setPhase('pending');
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={title} description={description} />
      {data.signingReturn ? <Alert tone="info">登录并绑定身份后，将返回知情书签署页。</Alert> : null}
      <form
        method="post"
        className="flex flex-col gap-5 lg:mt-2"
        onSubmit={submitForm}
        onInput={(event) => {
          if (pending) setPhase('idle');
          const verify = event.currentTarget.elements.namedItem('verifyPassword');
          if (verify instanceof HTMLInputElement) verify.setCustomValidity('');
        }}
      >
        {data.signingReturn ? <input type="hidden" name="collectSign" value={data.signingReturn} /> : null}
        {children}
        <Button type="submit" variant="primary" size="lg" className="mt-1 w-full disabled:opacity-100" disabled={pending} loading={phase === 'loading'}>
          {submit}
          <ArrowRight aria-hidden="true" className="auth-arrow" />
        </Button>
      </form>
      {providers}
      <p className="text-center text-fg-muted">{footer}</p>
    </div>
  );
}

export function LoginPage() {
  const { data, domain, register, lostpass } = useAuth();
  return (
    <AuthForm
      title="欢迎回来"
      description={domain.id === 'system' ? '登录你的 Krypton 账号' : <>登录到 <span className="break-all">{domain.name}</span></>}
      submit="登录"
      footer={<>还没有账号？ <a href={register} className="font-medium text-brand-fg">立即注册</a></>}
      providers={data.oauth?.length ? (
        <div className="flex flex-col gap-3">
          <p className="text-center text-xs text-fg-subtle">其他登录方式</p>
          {data.oauth.map((item) => (
            <Button key={item.type} asChild variant="secondary" size="lg">
              <a href={data.signingAuthLinks ? data.signingAuthLinks.oauth[item.type] : `/oauth/${item.type}/login`}>{item.name || item.type}</a>
            </Button>
          ))}
        </div>
      ) : null}
    >
      <AccountField />
      <PasswordField lostpass={lostpass} />
    </AuthForm>
  );
}

export function RegisterPage() {
  const { data, login, domain, templateName } = useAuth();
  const footer = <>已有账号？ <a href={login} className="font-medium text-brand-fg">去登录</a></>;

  if (templateName === 'user_register_with_code.html') {
    return (
      <AuthForm
        title="完成注册"
        description={data.mail ? <span className="break-all">{data.mail}</span> : '设置你的用户名和密码。'}
        submit="完成注册"
        footer={footer}
      >
        <AccountField create />
        <PasswordField />
        <PasswordField confirm />
      </AuthForm>
    );
  }
  return (
    <AuthForm
      title="创建账号"
      description={domain.id === 'system' ? '我们会向这个邮箱发送验证链接。' : <>使用邮箱注册 <span className="break-all">{domain.name}</span> 账号。</>}
      submit="发送验证邮件"
      footer={footer}
    >
      <EmailField />
    </AuthForm>
  );
}

export function LostPasswordPage() {
  const { login } = useAuth();
  return (
    <AuthForm
      title="找回密码"
      description="输入注册时使用的邮箱。"
      submit="发送重置邮件"
      footer={<a href={login} className="text-brand-fg">返回登录</a>}
    >
      <EmailField />
    </AuthForm>
  );
}

function MailSent({ registration }: { registration: boolean }) {
  const { data, login, register, lostpass } = useAuth();
  return (
    <div className="flex flex-col gap-6">
      <div className="flex size-12 items-center justify-center rounded-lg bg-brand-soft text-brand-fg">
        <MailCheck className="auth-receipt size-6" aria-hidden="true" />
      </div>
      <PageHeader
        title={registration ? '验证邮件已发送' : '重置邮件已发送'}
        description={(
          <>
            {data.mail ? <>邮件已发送至 <strong className="break-all">{data.mail}</strong>。</> : null}
            请打开邮件中的链接{registration ? '完成注册' : '重置密码'}。
          </>
        )}
      />
      <div className="flex items-center justify-center gap-5">
        <a href={registration ? register : lostpass} className="text-brand-fg">更换邮箱</a>
        <a href={login} className="text-brand-fg">返回登录</a>
      </div>
    </div>
  );
}

export function RegisterMailSentPage() {
  return <MailSent registration />;
}

export function LostPasswordMailSentPage() {
  return <MailSent registration={false} />;
}

export function LostPasswordWithCodePage() {
  const { data, login } = useAuth();
  return (
    <AuthForm
      title="重置密码"
      description={data.uname ? <>为 <span className="break-all">{data.uname}</span> 设置新密码。</> : '为你的账号设置新密码。'}
      submit="重置密码"
      footer={<a href={login} className="text-brand-fg">返回登录</a>}
    >
      <PasswordField autoFocus />
      <PasswordField confirm />
    </AuthForm>
  );
}

export function LogoutPage() {
  const bs = useBootstrap();

  return (
    <Page width="form">
      <PageHeader title="确认退出" description="你确定要退出登录吗？" />
      <Panel>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button asChild variant="secondary" className="w-full sm:w-auto">
            <a href={bs.urls.home}>取消</a>
          </Button>
          <form method="post">
            <Button type="submit" variant="danger" className="w-full sm:w-auto">
              退出
            </Button>
          </form>
        </div>
      </Panel>
    </Page>
  );
}

export function UserDeletePendingPage() {
  return (
    <Page width="form">
      <PageHeader title="账号删除已提交" />
      <Panel>
        <Alert tone="warning">你的账号将在 7 天后被永久删除。在此期间，你可以取消删除操作。</Alert>
      </Panel>
    </Page>
  );
}

export function ChangeMailSentPage() {
  return (
    <Page width="form">
      <PageHeader title="验证邮件已发送" />
      <Panel>
        <Alert tone="success">请查看新邮箱的收件箱，点击链接完成邮箱更换。</Alert>
      </Panel>
    </Page>
  );
}
