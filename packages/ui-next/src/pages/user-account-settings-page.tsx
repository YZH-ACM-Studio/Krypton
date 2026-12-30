import { isRecord } from '@hydrooj/common';
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { RefreshCw, Trophy } from 'lucide-react';
import { RedeemDialogButton } from '@/components/redeem-dialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { DescriptionList, Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { formatDateTime, toDate } from '@/lib/format';
import {
  settingFamilyDescription,
  settingFamilyLabel,
  settingHint,
  settingLabel,
  settingOptionLabel,
  shouldRenderAccountSetting,
} from './user-account-settings';
import { UserAccountShell } from './user-account-shell';

const LazyAvatarUpload = lazy(() =>
  import('@/components/uploader').then((mod) => ({ default: mod.AvatarUpload })),
);
const LazyMarkdownEditor = lazy(() =>
  import('@/components/markdown-renderer').then((mod) => ({ default: mod.MarkdownEditor })),
);

/** Subset of hydrooj `Setting` consumed by the settings form. */
interface SettingDescriptor {
  key: string;
  name?: string;
  desc?: string;
  family?: string;
  type?: string;
  flag: number;
  ui?: string;
  value?: unknown;
  range?: Array<string | [string, string]> | Record<string, string>;
}

/** Owner-only CF / Nowcoder snapshot. Rating is server-owned and not editable. */
interface ExternalRatingSiteOwnerView {
  handle?: string | null;
  rating?: number | null;
  fetchedAt?: unknown;
  lastError?: string | null;
  publicShow?: boolean;
}

interface ExternalRatingAccountPayload {
  bound?: boolean;
  codeforces?: ExternalRatingSiteOwnerView | null;
  nowcoder?: ExternalRatingSiteOwnerView | null;
}

interface StudentBindingView {
  bound?: boolean;
  realName?: string | null;
  studentId?: string | null;
  enrollmentYear?: number | null;
  schoolName?: string | null;
}

interface UserSettingsPageData {
  category?: string;
  current?: Record<string, unknown> & { avatarUrl?: string | null };
  externalRating?: ExternalRatingAccountPayload | null;
  /** Strict `true` from HomeSettings inject; missing hides the CF/Nowcoder section. */
  externalRatingBound?: boolean;
  settings?: SettingDescriptor[];
  studentBinding?: StudentBindingView | null;
}

const EXTERNAL_RATING_SAVE_ACTION = '/user/external-rating';
const EXTERNAL_RATING_REFRESH_ACTION = '/user/external-rating/refresh';
const EXTERNAL_RATING_REFRESH_FORM_ID = 'external-rating-refresh';

const EXTERNAL_RATING_SETTING_KEYS = {
  codeforcesHandle: 'codeforcesHandle',
  nowcoderName: 'nowcoderName',
  codeforcesRatingPublic: 'codeforcesRatingPublic',
  nowcoderRatingPublic: 'nowcoderRatingPublic',
} as const;

const EXTERNAL_RATING_SETTING_KEY_SET = new Set<string>(Object.values(EXTERNAL_RATING_SETTING_KEYS));

const EXTERNAL_RATING_ERROR_LABEL: Record<string, string> = {
  not_found: '未找到该用户',
  timeout: '抓取超时',
  http_error: '外站 HTTP 错误',
  api_error: '外站接口错误',
  parse_failed: '页面解析失败',
  network_error: '网络错误',
  network: '网络错误',
  rate_limited: '刷新过于频繁',
  invalid_handle: '账号不合法',
  malformed: '返回数据无法解析',
};

function isExternalRatingSetting(setting: SettingDescriptor): boolean {
  return setting.family === 'setting_external_rating' || EXTERNAL_RATING_SETTING_KEY_SET.has(setting.key);
}

function readSiteOwnerView(value: unknown): ExternalRatingSiteOwnerView {
  if (!isRecord(value)) return {};
  const view: ExternalRatingSiteOwnerView = {};
  if (typeof value.handle === 'string') view.handle = value.handle;
  else if (value.handle === null) view.handle = null;
  if (typeof value.rating === 'number' && Number.isFinite(value.rating)) view.rating = value.rating;
  else if (value.rating === null) view.rating = null;
  if (value.fetchedAt !== undefined) view.fetchedAt = value.fetchedAt;
  if (typeof value.lastError === 'string') view.lastError = value.lastError;
  else if (value.lastError === null) view.lastError = null;
  if (value.publicShow === true) view.publicShow = true;
  return view;
}

function readExternalRatingPayload(data: UserSettingsPageData): ExternalRatingAccountPayload | null {
  if (data.externalRating) return data.externalRating;
  const nested = data.current?.externalRating;
  if (!isRecord(nested)) return null;
  const payload: ExternalRatingAccountPayload = {};
  if (nested.bound === true) payload.bound = true;
  if (nested.codeforces !== undefined) payload.codeforces = readSiteOwnerView(nested.codeforces);
  if (nested.nowcoder !== undefined) payload.nowcoder = readSiteOwnerView(nested.nowcoder);
  return payload;
}

function unwrapDateValue(value: unknown): unknown {
  if (!isRecord(value) || !('$date' in value)) return value;
  return value.$date;
}

function readOptionalText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function formatExternalRatingValue(rating: number | null | undefined): string {
  if (typeof rating === 'number' && Number.isFinite(rating)) return String(Math.round(rating));
  return '—';
}

function formatExternalRatingError(lastError: string | null | undefined): string | null {
  if (!lastError) return null;
  return EXTERNAL_RATING_ERROR_LABEL[lastError] ?? lastError;
}

function settingByKey(settings: SettingDescriptor[], key: string): SettingDescriptor | undefined {
  return settings.find((setting) => setting.key === key);
}

function identityDetail(value: string | null | undefined, mono = false): ReactNode {
  const text = value?.trim() || '—';
  return mono ? <span className="font-mono">{text}</span> : text;
}

function StudentIdentityCard({ binding }: { binding?: StudentBindingView | null }) {
  const bound = binding?.bound === true;
  return (
    <Panel
      title="学生身份"
      description="学号、姓名和学校只来自花名册绑定，不能在账号设置里填写。"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="min-w-0 flex-1 text-xs text-fg-subtle">
            {bound ? '绑定后无法在此修改。如需变更，请联系管理员。' : '去绑定页填写学校、学号和姓名，与花名册核对。'}
          </p>
          <Button asChild variant="secondary" size="sm" className="shrink-0">
            <a href={domainPath('/userbind')}>{bound ? '查看绑定' : '去绑定'}</a>
          </Button>
        </div>
      }
    >
      {bound ? (
        <DescriptionList
          columns={2}
          items={[
            { term: '姓名', detail: identityDetail(binding?.realName) },
            { term: '学号', detail: identityDetail(binding?.studentId, true) },
            { term: '学校', detail: identityDetail(binding?.schoolName) },
            { term: '入学年', detail: identityDetail(binding?.enrollmentYear == null ? null : String(binding.enrollmentYear)) },
          ]}
        />
      ) : (
        <p className="text-sm text-fg-muted">还未绑定学生档案。绑定后，公开资料和考试页会显示花名册上的学号和姓名。</p>
      )}
    </Panel>
  );
}

function ExternalRatingSiteFields({
  siteLabel,
  handleSetting,
  handleKey,
  handleLabel,
  handlePlaceholder,
  handleMaxLength,
  publicSetting,
  publicKey,
  publicLabel,
  current,
  snapshot,
  locale,
}: {
  siteLabel: string;
  handleSetting: SettingDescriptor | undefined;
  handleKey: string;
  handleLabel: string;
  handlePlaceholder: string;
  handleMaxLength: number;
  publicSetting: SettingDescriptor | undefined;
  publicKey: string;
  publicLabel: string;
  current: Record<string, unknown>;
  snapshot: ExternalRatingSiteOwnerView;
  locale: string;
}) {
  const handleName = handleSetting?.key || handleKey;
  const publicName = publicSetting?.key || publicKey;
  const handleDisabled = !!((handleSetting?.flag ?? 0) & 2);
  const publicDisabled = !!((publicSetting?.flag ?? 0) & 2);
  const initialHandle = readOptionalText(current[handleName]) || readOptionalText(snapshot.handle);
  const [handleText, setHandleText] = useState(initialHandle);
  const [publicShow, setPublicShow] = useState(snapshot.publicShow === true);
  const hasHandle = handleText.trim().length > 0;
  const handleChanged = handleText.trim() !== initialHandle.trim();
  const fetchedAt = toDate(unwrapDateValue(snapshot.fetchedAt));
  const lastError = formatExternalRatingError(snapshot.lastError);
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface-sunken p-4">
      <p className="text-sm font-medium">{siteLabel}</p>
      <FormField label={handleLabel} hint="留空则清空该站账号">
        <Input
          name={handleChanged ? handleName : undefined}
          value={handleText}
          onChange={(e) => {
            const next = e.target.value;
            setHandleText(next);
            if (!next.trim()) setPublicShow(false);
          }}
          disabled={handleDisabled}
          placeholder={handlePlaceholder}
          maxLength={handleMaxLength}
          autoComplete="off"
          spellCheck={false}
        />
      </FormField>
      <FormField label={publicLabel} hint="默认关闭。打开后公开资料和排行榜可以展示该站分数。">
        <label className="inline-flex cursor-pointer items-center gap-2">
          <Switch
            name={publicName}
            value="on"
            checked={hasHandle && publicShow}
            onCheckedChange={(checked) => {
              if (hasHandle) setPublicShow(checked);
            }}
            disabled={publicDisabled || !hasHandle}
          />
          <span className="text-sm text-fg-muted">展示</span>
        </label>
      </FormField>
      <FormField label={`${siteLabel} 分数`} hint="由系统抓取，不可编辑">
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium tabular">{formatExternalRatingValue(snapshot.rating)}</p>
          <p className="text-xs text-fg-subtle">{fetchedAt ? `最近抓取 ${formatDateTime(fetchedAt, locale)}` : '尚未抓取'}</p>
          {lastError ? <p className="text-xs text-danger-fg">失败：{lastError}</p> : null}
        </div>
      </FormField>
    </div>
  );
}

function ExternalRatingSettingsFields({
  settings,
  current,
  payload,
  locale,
}: {
  settings: SettingDescriptor[];
  current: Record<string, unknown>;
  payload: ExternalRatingAccountPayload | null;
  locale: string;
}) {
  const codeforces = readSiteOwnerView(payload?.codeforces);
  const nowcoder = readSiteOwnerView(payload?.nowcoder);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="submit" variant="secondary" size="sm">
          保存
        </Button>
        <Button type="submit" form={EXTERNAL_RATING_REFRESH_FORM_ID} variant="secondary" size="sm">
          <RefreshCw />
          刷新分数
        </Button>
      </div>
      <ExternalRatingSiteFields
        siteLabel="Codeforces"
        handleSetting={settingByKey(settings, EXTERNAL_RATING_SETTING_KEYS.codeforcesHandle)}
        handleKey={EXTERNAL_RATING_SETTING_KEYS.codeforcesHandle}
        handleLabel="Codeforces 用户名"
        handlePlaceholder="tourist"
        handleMaxLength={24}
        publicSetting={settingByKey(settings, EXTERNAL_RATING_SETTING_KEYS.codeforcesRatingPublic)}
        publicKey={EXTERNAL_RATING_SETTING_KEYS.codeforcesRatingPublic}
        publicLabel="在公开资料和排行榜展示 Codeforces"
        current={current}
        snapshot={codeforces}
        locale={locale}
      />
      <ExternalRatingSiteFields
        siteLabel="牛客"
        handleSetting={settingByKey(settings, EXTERNAL_RATING_SETTING_KEYS.nowcoderName)}
        handleKey={EXTERNAL_RATING_SETTING_KEYS.nowcoderName}
        handleLabel="牛客用户名"
        handlePlaceholder="牛客用户名"
        handleMaxLength={64}
        publicSetting={settingByKey(settings, EXTERNAL_RATING_SETTING_KEYS.nowcoderRatingPublic)}
        publicKey={EXTERNAL_RATING_SETTING_KEYS.nowcoderRatingPublic}
        publicLabel="在公开资料和排行榜展示牛客"
        current={current}
        snapshot={nowcoder}
        locale={locale}
      />
    </div>
  );
}

function rangeOptions(range: SettingDescriptor['range']): { value: string; label: string }[] {
  if (!range) return [];
  if (Array.isArray(range)) {
    return range.map((opt) => {
      const val = Array.isArray(opt) ? String(opt[0]) : String(opt);
      const rawLabel = Array.isArray(opt) ? String(opt[1] || opt[0]) : String(opt);
      return { value: val, label: settingOptionLabel(val, rawLabel) };
    });
  }
  return Object.entries(range).map(([val, label]) => ({
    value: val,
    label: settingOptionLabel(val, String(label)),
  }));
}

function SettingField({ setting, value }: { setting: SettingDescriptor; value: unknown }) {
  const isDisabled = !!(setting.flag & 2); // FLAG_DISABLED
  const isSecret = !!(setting.flag & 4); // FLAG_SECRET
  const bs = useBootstrap();
  const label = settingLabel(setting.key, setting.name);
  const hint = settingHint(setting.key, setting.desc || undefined);
  const isAvatar = setting.key === 'avatar' || setting.type === 'avatar';
  const fieldId = setting.key;

  if (isAvatar) {
    const data = bs.page.data as { current?: { avatarUrl?: string | null } };
    const current: { avatarUrl?: string | null } = data.current || {};
    const avatarUrl = current.avatarUrl || null;
    return (
      <FormField label={label} hint={hint}>
        <Suspense fallback={<div className="size-24 rounded-full border border-line bg-surface-sunken" aria-busy="true" />}>
          <LazyAvatarUpload
            uname={bs.user.name}
            currentUrl={avatarUrl || (typeof value === 'string' && /^https?:|^\//.test(value) ? value : null)}
            size={96}
          />
        </Suspense>
        <input type="hidden" name={setting.key} value={(value ?? '') as string} readOnly />
      </FormField>
    );
  }

  let control: ReactNode;
  let labelFor: string | undefined = fieldId;
  if (setting.type === 'boolean' || setting.type === 'checkbox') {
    control = (
      <label className="inline-flex cursor-pointer items-center gap-2">
        <Switch id={fieldId} name={setting.key} value="on" defaultChecked={!!value} disabled={isDisabled} />
        <span className="text-sm text-fg-muted">{setting.ui || '启用'}</span>
        {!isDisabled ? <input type="hidden" name={`booleanKeys.${setting.key}`} value="on" /> : null}
      </label>
    );
  } else if (setting.type === 'select') {
    control = (
      <SimpleSelect id={fieldId} name={setting.key} defaultValue={String(value ?? setting.value ?? '')} disabled={isDisabled} options={rangeOptions(setting.range)} />
    );
  } else if (setting.type === 'markdown' && !isDisabled) {
    labelFor = undefined;
    control = (
      <Suspense fallback={<div className="min-h-48 rounded-md border border-line bg-surface-sunken" aria-busy="true" />}>
        <LazyMarkdownEditor name={setting.key} value={(value ?? setting.value ?? '') as string} minHeight={260} />
      </Suspense>
    );
  } else if (setting.type === 'textarea' || setting.type === 'markdown') {
    control = (
      <Textarea
        id={fieldId}
        name={setting.key}
        defaultValue={(value ?? setting.value ?? '') as string}
        disabled={isDisabled}
        rows={setting.type === 'markdown' ? 6 : 3}
        className="font-mono"
      />
    );
  } else if (setting.type === 'number' || setting.type === 'float') {
    control = (
      <Input
        id={fieldId}
        type="number"
        name={setting.key}
        defaultValue={(value ?? setting.value ?? '') as string | number}
        disabled={isDisabled}
        step={setting.type === 'float' ? 'any' : '1'}
      />
    );
  } else if (setting.type === 'password') {
    control = <Input id={fieldId} type="password" name={setting.key} defaultValue="" disabled={isDisabled} autoComplete="new-password" />;
  } else {
    control = (
      <Input
        id={fieldId}
        name={setting.key}
        defaultValue={isSecret ? '' : ((value ?? setting.value ?? '') as string)}
        disabled={isDisabled}
        type={isSecret ? 'password' : 'text'}
      />
    );
  }

  return (
    <FormField label={label} hint={hint} htmlFor={labelFor}>
      {control}
    </FormField>
  );
}

function SettingsPanel() {
  const bs = useBootstrap();
  const data = bs.page.data as UserSettingsPageData;
  const settings: SettingDescriptor[] = data.settings || [];
  const current: Record<string, unknown> = data.current || {};
  const showExternalRating = data.category === 'account' && data.externalRatingBound === true;
  const externalRating = readExternalRatingPayload(data);
  const isAccount = data.category === 'account';

  const families = new Map<string, SettingDescriptor[]>();
  for (const setting of settings) {
    if (!shouldRenderAccountSetting(setting) || isExternalRatingSetting(setting)) continue;
    const fam = setting.family || 'general';
    if (!families.has(fam)) families.set(fam, []);
    families.get(fam)!.push(setting);
  }

  return (
    <div className="flex flex-col gap-4">
      {isAccount ? <StudentIdentityCard binding={data.studentBinding} /> : null}
      {bs.user.signedIn ? (
        <Panel title="兑换码" description="用兑换码获取题集或课程访问权益。结果在弹窗里显示。">
          <div className="flex flex-wrap justify-end">
            <RedeemDialogButton variant="outline" />
          </div>
        </Panel>
      ) : null}
      {showExternalRating ? <form id={EXTERNAL_RATING_REFRESH_FORM_ID} method="post" action={domainPath(EXTERNAL_RATING_REFRESH_ACTION)} hidden /> : null}
      <form method="post" className="flex flex-col gap-4">
        {Array.from(families.entries()).map(([fam, items]) => (
          <Panel key={fam} title={settingFamilyLabel(fam)} description={settingFamilyDescription(fam)}>
            <div className="flex flex-col gap-5">
              {items.map((setting) => (
                <SettingField key={setting.key} setting={setting} value={current[setting.key]} />
              ))}
            </div>
          </Panel>
        ))}
        <div className="flex flex-wrap justify-end">
          <Button type="submit" variant="primary">保存设置</Button>
        </div>
      </form>
      {showExternalRating ? (
        <Panel
          title={
            <span className="inline-flex items-center gap-1.5">
              <Trophy className="size-4" />
              外站分数
            </span>
          }
          description="填写 Codeforces 用户名与牛客用户名后点保存即可抓取。公开开关默认关闭，只影响公开资料和排行榜。分数由系统抓取，不可编辑。"
        >
          <form method="post" action={domainPath(EXTERNAL_RATING_SAVE_ACTION)}>
            <ExternalRatingSettingsFields settings={settings} current={current} payload={externalRating} locale={bs.locale} />
          </form>
        </Panel>
      ) : null}
    </div>
  );
}

export function UserSettingsPage() {
  return (
    <UserAccountShell>
      <SettingsPanel />
    </UserAccountShell>
  );
}
