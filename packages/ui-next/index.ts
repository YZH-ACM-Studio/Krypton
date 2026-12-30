import fs from 'fs';
import path from 'path';
import c2k from 'koa2-connect';
import { Context, PERM, PRIV, ProblemModel } from 'hydrooj';
import { serializer } from '@hydrooj/framework';
import type { ViteDevServer } from 'vite';
import {
  resolveAnnouncementManagementCapability,
  resolveCollectManagementCapability,
  resolveDiscussionCapability,
  resolveDomainPermissionManagementCapability,
  resolveExamInfrastructureCapability,
  resolveRankboardCapabilities,
  resolveRedemptionManageCapability,
  resolveTaskManagementCapability,
  resolveTeachCapability,
} from './capabilities';
import release from './release.cjs';
import { examLoadProbe } from './exam-load';
import {
  type BrowserCompatConfig,
  type BrowserTier,
  buildLegacyCssRescueScript,
  buildUnsupportedBrowserBannerHtml,
  classifyBrowserTier,
  legacyCssFilename,
  sanitizeLegacyDownloadUrl,
} from './browser-compat';
import { resolveUiLocale } from './ui-locale';

interface ManifestChunk {
  file: string;
  css?: string[];
  imports?: string[];
  isEntry?: boolean;
}

const templatePath = path.join(__dirname, 'index.html');
const manifestPath = path.join(__dirname, 'public', 'next', 'manifest.json');
const templateEntryTag = '<script type="module" src="/src/main.tsx"></script>';
const devEntryTag = '<script type="module" src="/src/main.tsx"></script>';
const bootstrapPlaceholder = '__KRYPTON_BOOTSTRAP_DATA__';

interface MailTemplateConfig {
  title: string;
  intro: string;
  button: string;
  pathArg: 'path' | 'url';
  nameArg?: 'uname';
}

const mailTemplates: Record<string, MailTemplateConfig> = {
  'user_register_mail.html': {
    title: 'Sign Up',
    intro: 'Hello! You can click following link to sign up your {0} account:',
    button: 'Sign Up',
    pathArg: 'path',
  },
  'user_lostpass_mail.html': {
    title: 'Lost Password',
    intro: 'Hello, {0}! You can click following link to reset the password of your {1} account:',
    button: 'Reset Password',
    pathArg: 'url',
    nameArg: 'uname',
  },
  'user_changemail_mail.html': {
    title: 'Change Email',
    intro: 'Hello, {0}! You can click following link to active your new email of your {1} account:',
    button: 'Change Email',
    pathArg: 'path',
    nameArg: 'uname',
  },
};

const scriptEscapeMap: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

export function escapeForScript(data: unknown, handler?: any) {
  return JSON.stringify(data, serializer(false, handler)).replace(
    /[<>&\u2028\u2029]/g,
    (ch) => scriptEscapeMap[ch],
  );
}

interface StatFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface RenderedManifestAssets {
  script: string;
  styles: string[];
  preloads: string[];
  head: string;
  entry: string;
}

const MAX_RELEASE_ASSET_CACHE_ENTRIES = 64;

let cachedTemplate: { stat: StatFingerprint; html: string } | null = null;
let cachedLegacyManifest: { stat: StatFingerprint; byTier: Partial<Record<BrowserTier, RenderedManifestAssets | null>> } | null = null;
const releaseAssetsCache = new Map<string, RenderedManifestAssets>();

export function clearManifestAssetCaches() {
  cachedLegacyManifest = null;
  releaseAssetsCache.clear();
}

function sameStatFingerprint(a: StatFingerprint, b: StatFingerprint): boolean {
  return (
    a.dev === b.dev
    && a.ino === b.ino
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
  );
}

function applyReplacements(
  template: string,
  payload: {
    bootstrap: string;
    head: string;
    bodyTop: string;
    entry: string;
  },
) {
  return template
    .split(bootstrapPlaceholder)
    .join(payload.bootstrap)
    .split('<!--KRYPTON_HEAD-->')
    .join(payload.head)
    .split('<!--KRYPTON_BODY_TOP-->')
    .join(payload.bodyTop)
    .split(templateEntryTag)
    .join(payload.entry);
}

function readTemplate() {
  try {
    const stat = fs.statSync(templatePath, { bigint: true });
    if (cachedTemplate && sameStatFingerprint(cachedTemplate.stat, stat)) {
      return cachedTemplate.html;
    }
    const html = fs.readFileSync(templatePath, 'utf-8');
    cachedTemplate = { stat, html };
    return html;
  } catch (error) {
    cachedTemplate = null;
    throw error;
  }
}

function toUiTheme(theme: unknown) {
  if (typeof theme === 'string' && theme.includes('dark')) return 'dark';
  return 'light';
}

function safeUrl(context: Record<string, any>, name: string, params?: Record<string, any>) {
  try {
    return params ? context.url(name, params) : context.url(name);
  } catch {
    return '#';
  }
}

function safeSystemGet(key: string): string {
  try {
    return (global as any).Hydro?.model?.system?.get?.(key) || '';
  } catch {
    return '';
  }
}

export function resolveProblemBankCapability(user: unknown, onError: (error: unknown) => void): boolean {
  try {
    if (!user) throw new Error('handler user is unavailable');
    return ProblemModel.canBrowseProblemBank(user as any);
  } catch (error) {
    onError(error);
    return false;
  }
}

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function translate(context: Record<string, any>, message: string) {
  try {
    return context._?.(message) || message;
  } catch {
    return message;
  }
}

function formatMessage(message: string, values: unknown[]) {
  return message.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)] ?? ''));
}

function renderUiNextMail(templateName: string, args: Record<string, any>, context: Record<string, any>) {
  const config = mailTemplates[templateName];
  if (!config) return null;

  const handler = context.handler || {};
  const domain = args.domain || handler.domain || {};
  const siteName = domain?.ui?.name || domain?.name || safeSystemGet('server.name') || 'Krypton';
  const urlPrefix = String(args.url_prefix || safeSystemGet('server.url') || '').replace(/\/$/, '');
  const pathOrUrl = String(args[config.pathArg] || '');
  const link = `${urlPrefix}${pathOrUrl}`;
  const title = translate(context, config.title);
  const name = config.nameArg ? String(args[config.nameArg] || '') : '';
  const introValues = config.nameArg ? [name, siteName] : [siteName];
  const intro = formatMessage(translate(context, config.intro), introValues);
  const button = translate(context, config.button);
  const senderLink = `<a href="${escapeHtml(`${urlPrefix || '#'}/`)}" target="_blank" style="color:#0ea5e9;text-decoration:none;">${escapeHtml(siteName)}</a>`;
  const footerText = formatMessage(escapeHtml(translate(context, 'This email was sent by {0} automatically, and please do not reply directly.')), [
    senderLink,
  ]);
  const requestIp = handler.request?.ip || '';
  const requestText = requestIp ? escapeHtml(formatMessage(translate(context, 'This email was requested from {0}'), [requestIp])) : '';

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f7fb;color:#0f172a;font-family:Arial,'Segoe UI','Microsoft YaHei',sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#f3f7fb;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;border-collapse:collapse;background:#ffffff;border:1px solid #dbe7f3;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="padding:22px 28px;background:#07111f;color:#ffffff;">
              <div style="font-size:13px;line-height:1.5;color:#94a3b8;">${escapeHtml(siteName)}</div>
              <div style="margin-top:4px;font-size:22px;line-height:1.3;font-weight:700;">${escapeHtml(title)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:30px 28px 8px;">
              <p style="margin:0;color:#334155;font-size:15px;line-height:1.8;">${escapeHtml(intro)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 28px 10px;">
              <a href="${escapeHtml(link)}" target="_blank" style="display:inline-block;background:#0ea5e9;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;line-height:1;padding:13px 20px;border-radius:8px;">${escapeHtml(button)}</a>
            </td>
          </tr>
          <tr>
            <td style="padding:10px 28px 30px;">
              <p style="margin:0 0 8px;color:#64748b;font-size:13px;line-height:1.7;">${escapeHtml(translate(context, 'If the button does not work, copy and open this link in your browser:'))}</p>
              <p style="margin:0;word-break:break-all;color:#0f172a;font-size:13px;line-height:1.7;"><a href="${escapeHtml(link)}" target="_blank" style="color:#0284c7;text-decoration:none;">${escapeHtml(link)}</a></p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.7;">
              <p style="margin:0;">${footerText}</p>
              ${requestText ? `<p style="margin:6px 0 0;">${requestText}</p>` : ''}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function readUserAgent(context: Record<string, any>): string {
  const raw =
    context.handler?.request?.headers?.['user-agent']
    ?? context.handler?.context?.headers?.['user-agent']
    ?? context.handler?.context?.get?.('user-agent')
    ?? '';
  if (Array.isArray(raw)) return String(raw[0] ?? '');
  return typeof raw === 'string' ? raw : '';
}

function resolveBrowserCompat(context: Record<string, any>): BrowserCompatConfig {
  return {
    tier: classifyBrowserTier(readUserAgent(context)),
    win7DownloadUrl: sanitizeLegacyDownloadUrl(safeSystemGet('ui.legacyBrowserDownloadUrlWin7')),
    win10DownloadUrl: sanitizeLegacyDownloadUrl(safeSystemGet('ui.legacyBrowserDownloadUrlWin10')),
  };
}

function omitPageDataUdict(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  if (Object.getOwnPropertyDescriptor(args, 'udict') === undefined) return args;
  const pageData: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  delete pageData.udict;
  return pageData;
}

export function buildBootstrap(
  templateName: string,
  args: Record<string, any>,
  context: Record<string, any>,
  browserCompat: BrowserCompatConfig = resolveBrowserCompat(context),
) {
  const currentUser = context.UserContext || {};
  const uiLocale = resolveUiLocale(currentUser.viewLang);
  const domain = args.domain || context.handler?.domain || {};
  const siteName = domain?.ui?.name || domain?.name || 'Hydro';
  // Footer extras: system-wide and per-domain HTML lines. Pre-sanitised
  // by hydrooj when configured via system settings.
  const systemFooterHtml = safeSystemGet('ui-default.footer_extra_html');
  const domainFooterHtml = domain?.ui?.footer_extra_html || '';
  const capabilityErrorContext = {
    domainId: String(domain?._id || ''),
    uid: Number(context.handler?.user?._id || 0),
    templateName,
  };
  const onCapabilityError = (label: string) => (error: unknown) => {
    console.error(label, capabilityErrorContext, error);
  };
  const rankboardCapabilities = resolveRankboardCapabilities({
    user: context.handler?.user,
    // Missing domain context is not assumed to be system: capabilities
    // stay closed until the real request scope is available.
    domainId: String(domain?._id || ''),
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    importPerm: PERM.PERM_RANKBOARD_IMPORT,
    managePerm: PERM.PERM_RANKBOARD_MANAGE,
    onError(error) {
      console.error('[ui-next] rankboard capability resolution failed:', error);
    },
  });
  const canManageAnnouncements = resolveAnnouncementManagementCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    editDomainPerm: PERM.PERM_EDIT_DOMAIN,
    onError: onCapabilityError('[ui-next] announcement management capability resolution failed:'),
  });
  const canManageTasks = resolveTaskManagementCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    createTaskPerm: PERM.PERM_CREATE_TASK,
    manageTasksPerm: PERM.PERM_MANAGE_TASKS,
    onError: onCapabilityError('[ui-next] task management capability resolution failed:'),
  });
  const canManageCollect = resolveCollectManagementCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    createCollectPerm: PERM.PERM_CREATE_COLLECT,
    manageCollectPerm: PERM.PERM_MANAGE_COLLECT,
    onError: onCapabilityError('[ui-next] collect management capability resolution failed:'),
  });
  const canTeach = resolveTeachCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    createContestPerm: PERM.PERM_CREATE_CONTEST,
    createHomeworkPerm: PERM.PERM_CREATE_HOMEWORK,
    createTrainingPerm: PERM.PERM_CREATE_TRAINING,
    hasTeachCollaboration: Boolean(context.handler?.user?._hasTeachCollaboration),
    onError: onCapabilityError('[ui-next] teach capability resolution failed:'),
  });
  const canViewDiscussion = resolveDiscussionCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    viewPerm: PERM.PERM_VIEW_DISCUSSION,
    editPerm: PERM.PERM_EDIT_DISCUSSION,
    createPerm: PERM.PERM_CREATE_DISCUSSION,
    onError: onCapabilityError('[ui-next] discussion capability resolution failed:'),
  });
  const canManageDomainPermissions = resolveDomainPermissionManagementCapability({
    user: context.handler?.user,
    editDomainPerm: PERM.PERM_EDIT_DOMAIN,
    onError: onCapabilityError('[ui-next] domain permission capability resolution failed:'),
  });
  const canManageExamInfrastructure = resolveExamInfrastructureCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    createExamEventPerm: PERM.PERM_CREATE_EXAM_EVENT,
    manageExamInfrastructurePerm: PERM.PERM_MANAGE_EXAM_INFRASTRUCTURE,
    onError: onCapabilityError('[ui-next] exam infrastructure capability resolution failed:'),
  });
  const canManageRedemptionCodes = resolveRedemptionManageCapability({
    user: context.handler?.user,
    editSystemPriv: PRIV.PRIV_EDIT_SYSTEM,
    createRedemptionPerm: PERM.PERM_CREATE_REDEMPTION_CODE,
    onError: onCapabilityError('[ui-next] redemption management capability resolution failed:'),
  });
  const problemBankCapability = resolveProblemBankCapability(
    context.handler?.user,
    onCapabilityError('[ui-next] problem bank capability resolution failed; denying navigation:'),
  );
  const proxyActorUid = Number(context.handler?.session?.sudoUid || 0);
  const impersonation =
    proxyActorUid > 0
      ? {
          actorUid: proxyActorUid,
          actorName: String(context.handler?.session?.sudoUname || `UID ${proxyActorUid}`),
          targetUid: Number(currentUser._id || 0),
          targetName: String(currentUser.uname || `UID ${currentUser._id || 0}`),
          startedAt: context.handler?.session?.sudoStartedAt || null,
        }
      : null;

  return {
    appName: 'Krypton',
    siteName,
    locale: uiLocale,
    theme: toUiTheme(currentUser.theme),
    generatedAt: new Date().toISOString(),
    user: {
      id: Number(currentUser._id || 0),
      name: currentUser.uname || 'Guest',
      mail: currentUser.mail || '',
      signedIn: Number(currentUser._id || 0) > 0,
      theme: currentUser.theme || 'light',
      viewLang: uiLocale,
      unreadMessages: currentUser.unreadMsg || 0,
      rp: currentUser.rp || 0,
      bio: currentUser.bio || '',
      priv: currentUser.priv || 0,
      role: currentUser.role || 'default',
      tfa: !!currentUser.tfa,
      authn: !!currentUser.authn,
      pinnedDomains: currentUser.pinnedDomains || [],
      avatar: currentUser.avatar || '',
      avatarUrl: currentUser.avatarUrl || '',
      // 仅用于前端 affordance；服务端枚举与写入仍独立强制。同一能力
      // 解析失败时必须 fail closed，并由上面的结构化日志留下现场。
      canBrowseProblemBank: problemBankCapability,
      canImportRankboard: rankboardCapabilities.canImportRankboard,
      canManageRankboard: rankboardCapabilities.canManageRankboard,
      canManageAnnouncements,
      canManageTasks,
      canManageCollect,
      canTeach,
      canViewDiscussion,
      canManageDomainPermissions,
      canManageExamInfrastructure,
      canManageRedemptionCodes,
      impersonation,
      bindRequired: context.handler?.forceBindRequired === true,
    },
    domain: {
      id: String(domain._id || 'system'),
      name: domain?.ui?.name || domain?.name || siteName,
      bulletin: domain?.bulletin || '',
      avatar: domain?.avatar || '',
    },
    urls: {
      home: safeUrl(context, 'homepage'),
      problems: safeUrl(context, 'problem_main'),
      contests: safeUrl(context, 'contest_main'),
      homework: safeUrl(context, 'homework_main'),
      training: safeUrl(context, 'training_main'),
      ranking: safeUrl(context, 'ranking'),
      discussions: safeUrl(context, 'discussion_main'),
      domains: safeUrl(context, 'home_domain'),
      messages: safeUrl(context, 'home_messages'),
      login: safeUrl(context, 'user_login'),
      register: safeUrl(context, 'user_register'),
      logout: safeUrl(context, 'user_logout'),
      settings: safeUrl(context, 'home_settings', { category: 'preference' }).replace(/\/preference$/, ''),
      security: safeUrl(context, 'home_security'),
      files: safeUrl(context, 'home_files'),
      records: safeUrl(context, 'record_main'),
      domainDashboard: safeUrl(context, 'domain_dashboard'),
      domainPermission: safeUrl(context, 'domain_permission'),
      manage: safeUrl(context, 'manage_dashboard'),
      status: safeUrl(context, 'status'),
      problemDetail: safeUrl(context, 'problem_detail', { pid: '__PID__' }),
      contestDetail: safeUrl(context, 'contest_detail', { tid: '__TID__' }),
      homeworkDetail: safeUrl(context, 'homework_detail', { tid: '__TID__' }),
      trainingDetail: safeUrl(context, 'training_detail', { tid: '__TID__' }),
      discussionDetail: safeUrl(context, 'discussion_detail', { did: '__DID__' }),
      discussionNode: safeUrl(context, 'discussion_node', { type: '__TYPE__', name: '__NAME__' }),
      userDetail: safeUrl(context, 'user_detail', { uid: '__UID__' }),
      recordDetail: safeUrl(context, 'record_detail', { rid: '__RID__' }),
    },
    udict: args?.udict || {},
    footer: {
      systemHtml: systemFooterHtml,
      domainHtml: domainFooterHtml,
    },
    browserCompat,
    examClientSession: Boolean(context.handler?.session?.examSessionId),
    page: {
      templateName,
      data: omitPageDataUdict(args),
    },
  };
}

function hasSiblingLegacyCss(assetRootDir: string | undefined, file: string): string | null {
  if (!assetRootDir) return null;
  const legacyFile = legacyCssFilename(file);
  if (legacyFile === file) return null;
  return fs.existsSync(path.join(assetRootDir, legacyFile)) ? legacyFile : null;
}

function buildManifestAssets(
  base: string,
  manifest: Record<string, ManifestChunk>,
  tier: BrowserTier = 'modern',
  assetRootDir?: string,
): RenderedManifestAssets | null {
  const assetPath = (file: string) => `${base}${file}`;
  const entryKey = manifest['index.html'] ? 'index.html' : Object.keys(manifest).find((key) => manifest[key].isEntry);
  if (!entryKey) return null;

  const entryCssFiles = new Set<string>();
  const preloads = new Set<string>();
  const visited = new Set<string>();

  const visit = (key: string) => {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    if (!chunk) return;
    for (const stylesheet of chunk.css || []) entryCssFiles.add(stylesheet);
    for (const imported of chunk.imports || []) {
      const importedChunk = manifest[imported];
      if (importedChunk?.file) preloads.add(assetPath(importedChunk.file));
      visit(imported);
    }
  };

  visit(entryKey);
  const script = assetPath(manifest[entryKey].file);
  const preloadList = Array.from(preloads);
  const styles: string[] = [];
  const styleTags: string[] = [];
  let hasAnyLegacyCss = false;

  for (const cssFile of entryCssFiles) {
    const modernHref = assetPath(cssFile);
    const siblingLegacyFile = hasSiblingLegacyCss(assetRootDir, cssFile);
    const legacyHref = siblingLegacyFile ? assetPath(siblingLegacyFile) : null;
    if (legacyHref) hasAnyLegacyCss = true;

    if (tier !== 'modern' && legacyHref) {
      styles.push(legacyHref);
      styleTags.push(`<link rel="stylesheet" href="${legacyHref}" crossorigin>`);
    } else if (tier === 'modern' && legacyHref) {
      styles.push(modernHref);
      styleTags.push(`<link rel="stylesheet" href="${modernHref}" data-krypton-legacy-href="${legacyHref}" crossorigin>`);
    } else {
      styles.push(modernHref);
      styleTags.push(`<link rel="stylesheet" href="${modernHref}" crossorigin>`);
    }
  }

  if (!hasAnyLegacyCss && assetRootDir) {
    for (const chunk of Object.values(manifest)) {
      for (const cssFile of chunk?.css || []) {
        if (hasSiblingLegacyCss(assetRootDir, cssFile)) {
          hasAnyLegacyCss = true;
          break;
        }
      }
      if (hasAnyLegacyCss) break;
    }
  }

  const headParts = [
    ...preloadList.map((href) => `<link rel="modulepreload" href="${href}" crossorigin>`),
    ...styleTags,
  ];
  if (hasAnyLegacyCss) {
    headParts.push(buildLegacyCssRescueScript({ forceLegacy: tier !== 'modern', assetPrefix: `${base}assets/` }));
  }
  const head = headParts.join('\n');
  const entry = `<script type="module" crossorigin src="${script}"></script>`;
  return {
    script,
    styles,
    preloads: preloadList,
    head,
    entry,
  };
}

export function resolveManifestAssets(
  version?: { base: string; commit: string; artifactSha256: string; manifest: Record<string, ManifestChunk>; directory?: string },
  tier: BrowserTier = 'modern',
): RenderedManifestAssets | null {
  if (version) {
    const cacheKey = `${version.commit}:${version.artifactSha256}:${tier}`;
    const cached = releaseAssetsCache.get(cacheKey);
    if (cached) return cached;
    const assets = buildManifestAssets(version.base, version.manifest, tier, version.directory);
    if (!assets) return null;
    if (releaseAssetsCache.size >= MAX_RELEASE_ASSET_CACHE_ENTRIES) {
      const oldest = releaseAssetsCache.keys().next().value;
      if (oldest !== undefined) releaseAssetsCache.delete(oldest);
    }
    releaseAssetsCache.set(cacheKey, assets);
    return assets;
  }

  let stat: StatFingerprint;
  try {
    stat = fs.statSync(manifestPath, { bigint: true });
  } catch (error: any) {
    cachedLegacyManifest = null;
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  if (cachedLegacyManifest && sameStatFingerprint(cachedLegacyManifest.stat, stat)) {
    if (Object.hasOwn(cachedLegacyManifest.byTier, tier)) {
      return cachedLegacyManifest.byTier[tier] ?? null;
    }
  } else {
    cachedLegacyManifest = { stat, byTier: {} };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, ManifestChunk>;
    const assets = buildManifestAssets('/next/', manifest, tier, path.dirname(manifestPath));
    cachedLegacyManifest.byTier[tier] = assets;
    return assets;
  } catch (error) {
    cachedLegacyManifest = null;
    throw error;
  }
}

function renderMissingBuild(bootstrap: ReturnType<typeof buildBootstrap>) {
  const baseStyle = `
      <style>
        :root { color-scheme: ${bootstrap.theme}; }
        body {
          margin: 0;
          min-height: 100vh;
          display: grid;
          place-items: center;
          padding: 24px;
          background: #020617;
          color: #e2e8f0;
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        }
        main {
          width: min(720px, 100%);
          border: 1px solid rgba(148, 163, 184, 0.18);
          border-radius: 24px;
          padding: 28px;
          background: rgba(15, 23, 42, 0.84);
          box-shadow: 0 24px 80px rgba(2, 6, 23, 0.45);
        }
        code {
          padding: 0.15rem 0.4rem;
          border-radius: 999px;
          background: rgba(148, 163, 184, 0.18);
        }
      </style>
    `;
  return `<!doctype html><html lang="${bootstrap.locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${baseStyle}</head><body><main><h1>Krypton UI build output not found</h1><p>Run <code>bun run build:ui:next</code> or <code>bun run build:ui</code>, then restart Hydro to load the React homepage.</p></main></body></html>`;
}

interface ExamRenderTiming {
  trace: string;
  page: number;
  measureRender?: (run: () => Promise<string>) => Promise<string>;
}

async function renderApp(
  templateName: string, args: Record<string, any>, context: Record<string, any>, vite: ViteDevServer | null, releaseRoot?: string,
  examLoad?: ExamRenderTiming,
) {
  const mail = renderUiNextMail(templateName, args, context);
  if (mail) return mail;

  context.handler?.response?.addHeader?.('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  context.handler?.response?.addHeader?.('Pragma', 'no-cache');
  context.handler?.response?.addHeader?.('Expires', '0');
  const existingVary = String(context.handler?.context?.response?.get?.('Vary') || '').trim();
  if (!existingVary) {
    context.handler?.response?.addHeader?.('Vary', 'User-Agent');
  } else if (!existingVary.split(',').some((item) => item.trim().toLowerCase() === 'user-agent')) {
    context.handler?.response?.addHeader?.('Vary', `${existingVary}, User-Agent`);
  }

  const browserCompat = resolveBrowserCompat(context);
  const bootstrap = buildBootstrap(templateName, args, context, browserCompat);
  const serializedBootstrap = escapeForScript(bootstrap, context.handler);
  const bodyTop = buildUnsupportedBrowserBannerHtml(browserCompat);

  if (vite) {
    const template = applyReplacements(readTemplate(), {
      bootstrap: serializedBootstrap,
      head: examLoadProbe(examLoad),
      bodyTop,
      entry: devEntryTag,
    });
    return await vite.transformIndexHtml('/', template);
  }

  const selected = releaseRoot ? release.selectRelease(releaseRoot, templateName, args, context.handler) : undefined;
  const version = selected && releaseRoot
    ? { ...selected, directory: release.releaseDirectory(releaseRoot, selected.commit) }
    : undefined;
  const assets = resolveManifestAssets(version, browserCompat.tier);
  if (!assets) return renderMissingBuild(bootstrap);
  if (version) {
    context.handler?.response?.addHeader?.(release.releaseHeader, version.commit);
    context.handler?.response?.addHeader?.(release.artifactHeader, version.artifactSha256);
  }

  return applyReplacements(readTemplate(), {
    bootstrap: serializedBootstrap,
    head: examLoadProbe(examLoad, version?.commit) + assets.head,
    bodyTop,
    entry: assets.entry,
  });
}

export async function apply(ctx: Context) {
  if (process.env.HYDRO_CLI) return;
  let vite: ViteDevServer | null = null;
  const releaseRoot = process.env.DEV ? undefined : process.env.KRYPTON_UI_RELEASE_DIR;
  if (releaseRoot) {
    if (!path.isAbsolute(releaseRoot)) throw new Error('KRYPTON_UI_RELEASE_DIR must be an absolute path');
    release.selectRelease(releaseRoot, '', {}, undefined);
    ctx.server.addCaptureRoute(release.prefix, release.serveRelease(releaseRoot));
  }

  if (process.env.DEV) {
    const { createServer } = await import('vite');
    vite = await createServer({
      root: __dirname,
      configFile: path.join(__dirname, 'vite.config.ts'),
      base: '/',
      appType: 'custom',
      server: {
        middlewareMode: true,
        hmr: {
          port: 3010,
        },
      },
    });

    const middleware = c2k(vite.middlewares);
    for (const route of ['/src/', '/@vite/', '/@react-refresh', '/node_modules/', '/@fs/', '/@id/', '/ui-locale.ts']) {
      ctx.server.addCaptureRoute(route, middleware);
    }
  }

  ctx.server.registerRenderer('next', {
    name: 'next',
    output: 'html',
    accept: [],
    asFallback: true,
    priority: 100,
    render: (name, args, context) => {
      // The framework reuses the same handler when it renders an error page.
      const timing: ExamRenderTiming | undefined = args.workspace?.mode === 'client' ? context.handler?.examLoad : undefined;
      const render = () => renderApp(name, args, context, vite, releaseRoot, timing);
      return timing?.measureRender ? timing.measureRender(render) : render();
    },
  });

  return async () => {
    await vite?.close().catch((e) => console.error(e));
  };
}
