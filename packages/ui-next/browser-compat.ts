export type BrowserTier = 'modern' | 'legacy' | 'unsupported';

export interface BrowserCompatConfig {
  tier: BrowserTier;
  win7DownloadUrl: string;
  win10DownloadUrl: string;
}

export interface LegacyCssRescueOptions {
  forceLegacy: boolean;
  assetPrefix: string;
}

const BOT_UA_PATTERN =
  /\b(?:googlebot|bingbot|baiduspider|yandexbot|duckduckbot|slurp|applebot|facebookexternalhit|twitterbot|linkedinbot|discordbot|telegrambot|whatsapp|uptime|prometheus|gatus)\b/i;
const IE_UA_PATTERN = /\b(?:MSIE\s+\d+|Trident\/)/i;
const LEGACY_EDGE_PATTERN = /\bEdge\/(\d+)/i;
const CHROMIUM_PRIMARY_PATTERN = /\b(?:HeadlessChrome|Chromium|Chrome)\/(\d+)/i;
const CHROMIUM_DERIVED_PATTERN = /\b(?:EdgA?|EdgiOS|CriOS)\/(\d+)/i;
const FIREFOX_PATTERN = /\b(?:Firefox|FxiOS)\/(\d+)/i;
const SAFARI_VERSION_PATTERN = /\bVersion\/(\d+)(?:\.(\d+))?/i;
const IOS_OS_VERSION_PATTERN = /\bCPU\s+(?:iPhone\s+)?OS\s+(\d+)[_.](\d+)/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_URL_CHARS_PATTERN = /[\u0000-\u001F\u007F\s\\"'`<>]/;

const SCRIPT_ESCAPE_MAP: Record<string, string> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (ch) => SCRIPT_ESCAPE_MAP[ch] ?? ch);
}

/**
 * Derive the sibling `.legacy.css` path for a stylesheet path/URL.
 * Preserves query strings and hash fragments and is idempotent.
 */
export function legacyCssFilename(file: string): string {
  if (!file) return file;
  const suffixIndex = file.search(/[?#]/);
  const pathname = suffixIndex === -1 ? file : file.slice(0, suffixIndex);
  const suffix = suffixIndex === -1 ? '' : file.slice(suffixIndex);
  if (!pathname.endsWith('.css') || pathname.endsWith('.legacy.css')) return file;
  return `${pathname.slice(0, -4)}.legacy.css${suffix}`;
}

/**
 * Classify an HTTP User-Agent string into one of three compatibility tracks:
 * - `unsupported`: IE / Trident, Legacy EdgeHTML (12..18), Chromium/Chrome/Edg/CriOS < 86
 * - `legacy`: Chromium/Chrome/Edg/CriOS 86..110, Firefox < 113, Safari < 16.4
 * - `modern`: Chrome/Edg >= 111 (including QtWebEngine Chrome/118), Firefox >= 113,
 *   Safari >= 16.4, bots, health probes, or absent UA
 */
export function classifyBrowserTier(userAgent: unknown): BrowserTier {
  if (typeof userAgent !== 'string') return 'modern';
  const ua = userAgent.trim();
  if (!ua || BOT_UA_PATTERN.test(ua)) return 'modern';

  if (IE_UA_PATTERN.test(ua)) return 'unsupported';

  const legacyEdgeMatch = LEGACY_EDGE_PATTERN.exec(ua);
  if (legacyEdgeMatch) {
    const edgeMajor = Number.parseInt(legacyEdgeMatch[1], 10);
    if (Number.isFinite(edgeMajor) && edgeMajor >= 12 && edgeMajor <= 18) {
      return 'unsupported';
    }
  }

  const chromiumMatch = CHROMIUM_PRIMARY_PATTERN.exec(ua) ?? CHROMIUM_DERIVED_PATTERN.exec(ua);
  if (chromiumMatch) {
    const major = Number.parseInt(chromiumMatch[1], 10);
    if (!Number.isFinite(major)) return 'modern';
    if (major < 86) return 'unsupported';
    if (major <= 110) return 'legacy';
    return 'modern';
  }

  const firefoxMatch = FIREFOX_PATTERN.exec(ua);
  if (firefoxMatch) {
    const major = Number.parseInt(firefoxMatch[1], 10);
    if (!Number.isFinite(major)) return 'modern';
    return major < 113 ? 'legacy' : 'modern';
  }

  if (/\bSafari\//i.test(ua)) {
    const safariMatch = SAFARI_VERSION_PATTERN.exec(ua);
    if (safariMatch) {
      const major = Number.parseInt(safariMatch[1], 10);
      const minor = Number.parseInt(safariMatch[2] ?? '0', 10);
      if (Number.isFinite(major) && Number.isFinite(minor)) {
        return major < 16 || (major === 16 && minor < 4) ? 'legacy' : 'modern';
      }
    }
  }

  if (/\bAppleWebKit\//i.test(ua)) {
    const iosMatch = IOS_OS_VERSION_PATTERN.exec(ua);
    if (iosMatch) {
      const major = Number.parseInt(iosMatch[1], 10);
      const minor = Number.parseInt(iosMatch[2] ?? '0', 10);
      if (Number.isFinite(major) && Number.isFinite(minor)) {
        return major < 16 || (major === 16 && minor < 4) ? 'legacy' : 'modern';
      }
    }
  }

  return 'modern';
}

/**
 * Validate and normalize an administrator-configured legacy browser download URL.
 * Only allows:
 * - single-slash site-relative paths without `..` or `//` (e.g. `/krypton-download/chrome-win7.exe`)
 * - explicit `http://` or `https://` URLs with a valid hostname and no embedded credentials
 * Rejects all other schemes (`javascript:`, `data:`, `vbscript:`, protocol-relative `//`, etc.).
 */
export function sanitizeLegacyDownloadUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || FORBIDDEN_URL_CHARS_PATTERN.test(trimmed)) return '';

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('//') || trimmed.includes('..')) {
      return '';
    }
    return trimmed;
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        return '';
      }
      if (parsed.username || parsed.password) {
        return '';
      }
      return trimmed;
    } catch {
      return '';
    }
  }

  return '';
}

/**
 * Pure ES5 `<head>` rescue script that:
 * 1. Before first paint, detects engines lacking `oklch()` or `@layer` (`CSSLayerBlockRule`)
 *    even when a domestic browser shell spoofs a modern Chrome User-Agent.
 * 2. Immediately switches existing `<link rel="stylesheet" data-krypton-legacy-href="...">`
 *    stylesheets to their sibling `.legacy.css`.
 * 3. Installs a loop-safe `MutationObserver` on `<head>` to rewrite lazily injected
 *    Vite `.css` chunks under `assetPrefix` to `.legacy.css`, with a single-shot
 *    `onerror` fallback back to the original href.
 */
export function buildLegacyCssRescueScript(options: LegacyCssRescueOptions): string {
  const forceLegacy = options.forceLegacy ? 'true' : 'false';
  const prefixJson = escapeJsonForInlineScript(options.assetPrefix);

  const scriptBody = [
    '(function(){',
    'try{',
    `var forceLegacy=${forceLegacy};`,
    `var assetPrefix=${prefixJson};`,
    'var supportsModern=typeof window.CSS==="object"&&window.CSS!==null&&typeof window.CSS.supports==="function"&&window.CSS.supports("color","oklch(0 0 0)")&&typeof window.CSSLayerBlockRule!=="undefined";',
    'if(!forceLegacy&&supportsModern){return;}',
    'window.__KRYPTON_LEGACY_CSS__=true;',
    'function toLegacyHref(href){',
    'if(typeof href!=="string"||!href){return null;}',
    'var origin="";',
    'try{origin=window.location&&window.location.origin?window.location.origin:"";}catch(e){origin="";}',
    'var normalized=href;',
    'if(origin&&normalized.indexOf(origin)===0){normalized=normalized.slice(origin.length);}',
    'if(assetPrefix&&normalized.indexOf(assetPrefix)!==0){return null;}',
    'var qIdx=href.indexOf("?");',
    'var hIdx=href.indexOf("#");',
    'var cut=-1;',
    'if(qIdx!==-1&&hIdx!==-1){cut=qIdx<hIdx?qIdx:hIdx;}else if(qIdx!==-1){cut=qIdx;}else if(hIdx!==-1){cut=hIdx;}',
    'var pathPart=cut===-1?href:href.slice(0,cut);',
    'var tail=cut===-1?"":href.slice(cut);',
    'if(pathPart.length<4||pathPart.slice(-4)!==".css"){return null;}',
    'if(pathPart.length>=11&&pathPart.slice(-11)===".legacy.css"){return null;}',
    'return pathPart.slice(0,-4)+".legacy.css"+tail;',
    '}',
    'function attachFallback(link,origHref){',
    'var prevOnError=link.onerror;',
    'link.onerror=function(ev){',
    'if(link.getAttribute("data-krypton-legacy-fallback")==="1"){return;}',
    'link.setAttribute("data-krypton-legacy-fallback","1");',
    'link.onerror=prevOnError||null;',
    'if(origHref&&link.getAttribute("href")!==origHref){link.setAttribute("href",origHref);}',
    'if(typeof prevOnError==="function"){try{prevOnError.call(link,ev);}catch(e){}}',
    '};',
    '}',
    'function rewriteLink(node){',
    'if(!node||node.nodeType!==1||!node.tagName||node.tagName.toUpperCase()!=="LINK"){return;}',
    'var rel=node.getAttribute("rel");',
    'if(!rel||rel.toLowerCase()!=="stylesheet"){return;}',
    'if(node.getAttribute("data-krypton-legacy-applied")==="1"||node.getAttribute("data-krypton-legacy-fallback")==="1"){return;}',
    'var currentHref=node.getAttribute("href")||"";',
    'var targetHref=node.getAttribute("data-krypton-legacy-href")||toLegacyHref(currentHref);',
    'if(!targetHref||targetHref===currentHref){return;}',
    'node.setAttribute("data-krypton-legacy-applied","1");',
    'node.setAttribute("data-krypton-orig-href",currentHref);',
    'attachFallback(node,currentHref);',
    'node.setAttribute("href",targetHref);',
    '}',
    'var links=document.getElementsByTagName("link");',
    'for(var i=0;i<links.length;i++){rewriteLink(links[i]);}',
    'if(typeof MutationObserver==="function"){',
    'var target=document.head||document.documentElement;',
    'if(target){',
    'var observer=new MutationObserver(function(mutations){',
    'for(var m=0;m<mutations.length;m++){',
    'var rec=mutations[m];',
    'if(rec.type==="attributes"){rewriteLink(rec.target);continue;}',
    'var added=rec.addedNodes;',
    'if(!added){continue;}',
    'for(var j=0;j<added.length;j++){rewriteLink(added[j]);}',
    '}',
    '});',
    'observer.observe(target,{childList:true,subtree:true,attributes:true,attributeFilter:["href","rel"]});',
    '}',
    '}',
    '}catch(e){}',
    '})();',
  ].join('');

  return `<script>${scriptBody}</script>`;
}

const BANNER_CONTAINER_STYLE =
  'position:relative;z-index:2147483647;background:#fff7ed;color:#7c2d12;border-bottom:2px solid #f97316;padding:12px 16px;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;';
const BANNER_INNER_STYLE =
  'max-width:1120px;margin:0 auto;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;';
const BANNER_ACTIONS_STYLE = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;';
const BANNER_LINK_STYLE =
  'display:inline-block;padding:6px 12px;border-radius:6px;background:#c2410c;color:#ffffff;text-decoration:none;font-size:13px;font-weight:600;white-space:nowrap;';
const BANNER_SECONDARY_LINK_STYLE =
  'display:inline-block;padding:6px 12px;border-radius:6px;background:#ffffff;color:#9a3412;border:1px solid #fdba74;text-decoration:none;font-size:13px;font-weight:600;white-space:nowrap;';
const BANNER_DISMISS_STYLE =
  'display:inline-block;padding:6px 12px;border-radius:6px;background:transparent;color:#7c2d12;border:1px solid #fdba74;font-size:13px;cursor:pointer;white-space:nowrap;';

const BANNER_TITLE = '当前浏览器内核版本过旧';
const BANNER_MESSAGE =
  '为保证页面样式、作答与在线提交功能正常使用，建议升级或更换为 Chrome 86+ / Edge 86+ / Firefox 113+ / Safari 16.4+ 浏览器。';
const BANNER_WIN7_LABEL = '下载 Win7 兼容浏览器';
const BANNER_WIN10_LABEL = '下载 Win10/11 现代浏览器';
const BANNER_DISMISS_LABEL = '忽略继续访问';

/**
 * Build zero-dependency inline-styled compatibility notice for `<!--KRYPTON_BODY_TOP-->`:
 * - When `tier === 'unsupported'`, renders the banner statically so even JS-disabled or
 *   broken ancient browsers display the notice immediately.
 * - Otherwise, emits a tiny ES5 feature-detection script (`noModule` + `BigInt`) that only
 *   injects the banner on ancient engines spoofing a modern UA.
 * - Download links are rendered strictly when their sanitized URLs are non-empty (zero dead links).
 */
export function buildUnsupportedBrowserBannerHtml(config: BrowserCompatConfig): string {
  const win7Url = sanitizeLegacyDownloadUrl(config.win7DownloadUrl);
  const win10Url = sanitizeLegacyDownloadUrl(config.win10DownloadUrl);

  if (config.tier === 'unsupported') {
    const actionLinks: string[] = [];
    if (win7Url) {
      actionLinks.push(
        `<a href="${escapeHtmlAttr(win7Url)}" target="_blank" rel="noopener noreferrer" style="${BANNER_LINK_STYLE}">${BANNER_WIN7_LABEL}</a>`,
      );
    }
    if (win10Url) {
      actionLinks.push(
        `<a href="${escapeHtmlAttr(win10Url)}" target="_blank" rel="noopener noreferrer" style="${win7Url ? BANNER_SECONDARY_LINK_STYLE : BANNER_LINK_STYLE}">${BANNER_WIN10_LABEL}</a>`,
      );
    }

    const dismissScript =
      '<script>(function(){try{var b=document.getElementById("krypton-compat-banner");var btn=document.getElementById("krypton-compat-dismiss");if(btn&&b){btn.onclick=function(){b.style.display="none";try{sessionStorage.setItem("krypton:compat-banner-dismissed","1");}catch(e){}};}}catch(e){}})();</script>';

    return [
      `<div id="krypton-compat-banner" data-krypton-compat-banner="unsupported" role="alert" style="${BANNER_CONTAINER_STYLE}">`,
      `<div style="${BANNER_INNER_STYLE}">`,
      `<div style="flex:1 1 320px;"><strong style="font-weight:700;margin-right:6px;">${BANNER_TITLE}</strong><span>${BANNER_MESSAGE}</span></div>`,
      `<div style="${BANNER_ACTIONS_STYLE}">${actionLinks.join('')}<button type="button" id="krypton-compat-dismiss" style="${BANNER_DISMISS_STYLE}">${BANNER_DISMISS_LABEL}</button></div>`,
      '</div></div>',
      dismissScript,
    ].join('');
  }

  const runtimeScript = [
    '(function(){',
    'try{',
    'var testScript=document.createElement("script");',
    'if(("noModule" in testScript)&&typeof BigInt!=="undefined"){return;}',
    'if(document.getElementById("krypton-compat-banner")){return;}',
    `var win7Url=${escapeJsonForInlineScript(win7Url)};`,
    `var win10Url=${escapeJsonForInlineScript(win10Url)};`,
    'var banner=document.createElement("div");',
    'banner.id="krypton-compat-banner";',
    'banner.setAttribute("data-krypton-compat-banner","runtime-fallback");',
    'banner.setAttribute("role","alert");',
    `banner.setAttribute("style",${escapeJsonForInlineScript(BANNER_CONTAINER_STYLE)});`,
    'var inner=document.createElement("div");',
    `inner.setAttribute("style",${escapeJsonForInlineScript(BANNER_INNER_STYLE)});`,
    'var textWrap=document.createElement("div");',
    'textWrap.setAttribute("style","flex:1 1 320px;");',
    'var strong=document.createElement("strong");',
    'strong.setAttribute("style","font-weight:700;margin-right:6px;");',
    `strong.appendChild(document.createTextNode(${escapeJsonForInlineScript(BANNER_TITLE)}));`,
    'var msg=document.createElement("span");',
    `msg.appendChild(document.createTextNode(${escapeJsonForInlineScript(BANNER_MESSAGE)}));`,
    'textWrap.appendChild(strong);',
    'textWrap.appendChild(msg);',
    'var actions=document.createElement("div");',
    `actions.setAttribute("style",${escapeJsonForInlineScript(BANNER_ACTIONS_STYLE)});`,
    'function addLink(url,label,style){',
    'if(!url){return;}',
    'var a=document.createElement("a");',
    'a.setAttribute("href",url);',
    'a.setAttribute("target","_blank");',
    'a.setAttribute("rel","noopener noreferrer");',
    'a.setAttribute("style",style);',
    'a.appendChild(document.createTextNode(label));',
    'actions.appendChild(a);',
    '}',
    `addLink(win7Url,${escapeJsonForInlineScript(BANNER_WIN7_LABEL)},${escapeJsonForInlineScript(BANNER_LINK_STYLE)});`,
    `addLink(win10Url,${escapeJsonForInlineScript(BANNER_WIN10_LABEL)},win7Url?${escapeJsonForInlineScript(BANNER_SECONDARY_LINK_STYLE)}:${escapeJsonForInlineScript(BANNER_LINK_STYLE)});`,
    'var dismiss=document.createElement("button");',
    'dismiss.setAttribute("type","button");',
    'dismiss.id="krypton-compat-dismiss";',
    `dismiss.setAttribute("style",${escapeJsonForInlineScript(BANNER_DISMISS_STYLE)});`,
    `dismiss.appendChild(document.createTextNode(${escapeJsonForInlineScript(BANNER_DISMISS_LABEL)}));`,
    'dismiss.onclick=function(){banner.style.display="none";try{sessionStorage.setItem("krypton:compat-banner-dismissed","1");}catch(e){}};',
    'actions.appendChild(dismiss);',
    'inner.appendChild(textWrap);',
    'inner.appendChild(actions);',
    'banner.appendChild(inner);',
    'var body=document.body;',
    'if(body){body.insertBefore(banner,body.firstChild);}',
    '}catch(e){}',
    '})();',
  ].join('');

  return `<script>${runtimeScript}</script>`;
}
