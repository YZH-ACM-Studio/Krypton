// @vitest-environment node
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildLegacyCssRescueScript,
  buildUnsupportedBrowserBannerHtml,
  classifyBrowserTier,
  legacyCssFilename as legacyCssFilenameTs,
  sanitizeLegacyDownloadUrl,
} from '../browser-compat';

vi.mock('hydrooj', () => ({
  PERM: {},
  PRIV: {},
  ProblemModel: { canBrowseProblemBank: () => false },
}));
vi.mock('@hydrooj/framework', () => ({
  serializer: () => undefined,
}));

const packageDir = path.resolve(import.meta.dirname, '..');
const packageRequire = createRequire(path.join(packageDir, 'package.json'));
const viteRequire = createRequire(packageRequire.resolve('vite/package.json'));

interface PostcssDecl {
  type: string;
  prop: string;
  value: string;
  important?: boolean;
}

interface PostcssRule {
  type: string;
  selector: string;
  nodes?: PostcssDecl[];
}

interface PostcssAtRule {
  type: string;
  name: string;
  params: string;
}

interface PostcssRoot {
  nodes: Array<PostcssRule | PostcssAtRule>;
  walkRules: (cb: (rule: PostcssRule) => void) => void;
  walkAtRules: (cb: (atRule: PostcssAtRule) => void) => void;
}

interface PostcssModule {
  parse: (css: string) => PostcssRoot;
}

const postcss = viteRequire('postcss') as PostcssModule;

interface ReleaseModule {
  prefix: string;
  releaseHeader: string;
  artifactHeader: string;
  clearCaches: () => void;
  precompressArtifact: (dir: string) => { brFiles: number; gzFiles: number };
  verifyArtifact: (dir: string, meta: { schema: number; commit: string; backendCommit: string; artifactSha256?: string }) => {
    entry: string;
    artifactSha256: string;
  };
  releaseDirectory: (root: string, commit: string) => string;
}

const release = packageRequire('./release.cjs') as ReleaseModule;

interface LegacyCssModule {
  legacyCssFilename: (file: string) => string;
  transformToLegacyCss: (css: string, filename?: string) => string;
}

let cachedLegacyCssModule: LegacyCssModule | null = null;

async function loadLegacyCssModule(): Promise<LegacyCssModule> {
  if (cachedLegacyCssModule) return cachedLegacyCssModule;
  const href = pathToFileURL(path.join(packageDir, 'legacy-css.mjs')).href;
  const loaded: unknown = await import(/* @vite-ignore */ href);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new TypeError('legacy-css.mjs did not load as an object');
  }
  const legacyCssFilename = Reflect.get(loaded, 'legacyCssFilename');
  const transformToLegacyCss = Reflect.get(loaded, 'transformToLegacyCss');
  if (typeof legacyCssFilename !== 'function' || typeof transformToLegacyCss !== 'function') {
    throw new TypeError('legacy-css.mjs missing required exports');
  }
  cachedLegacyCssModule = {
    legacyCssFilename: (file: string) => {
      const result: unknown = Reflect.apply(legacyCssFilename, undefined, [file]);
      if (typeof result !== 'string') throw new TypeError('legacyCssFilename did not return string');
      return result;
    },
    transformToLegacyCss: (css: string, filename?: string) => {
      const result: unknown = Reflect.apply(transformToLegacyCss, undefined, [css, filename]);
      if (typeof result !== 'string') throw new TypeError('transformToLegacyCss did not return string');
      return result;
    },
  };
  return cachedLegacyCssModule;
}

interface IndexRendererModule {
  clearManifestAssetCaches: () => void;
  apply: (ctx: {
    server: {
      addCaptureRoute: (prefix: string, handler: unknown) => void;
      registerRenderer: (
        name: string,
        renderer: {
          render: (name: string, args: Record<string, unknown>, context: Record<string, unknown>) => Promise<string>;
        },
      ) => void;
    };
  }) => Promise<unknown>;
}

async function loadIndexRendererModule(): Promise<IndexRendererModule> {
  const href = pathToFileURL(path.join(packageDir, 'index.ts')).href;
  const loaded: unknown = await import(/* @vite-ignore */ href);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new TypeError('index.ts did not load as an object');
  }
  const clearManifestAssetCaches = Reflect.get(loaded, 'clearManifestAssetCaches');
  const apply = Reflect.get(loaded, 'apply');
  if (typeof clearManifestAssetCaches !== 'function' || typeof apply !== 'function') {
    throw new TypeError('index.ts missing required exports');
  }
  return {
    clearManifestAssetCaches: () => {
      Reflect.apply(clearManifestAssetCaches, undefined, []);
    },
    apply: (ctx) => Promise.resolve(Reflect.apply(apply, undefined, [ctx])),
  };
}

function getSystemGlobal(): { Hydro?: { model?: { system?: { get?: (key: string) => string } } } } {
  return globalThis as unknown as { Hydro?: { model?: { system?: { get?: (key: string) => string } } } };
}

function createReleaseArtifact(
  root: string,
  commit: string,
  options: { includeLegacyCss: boolean; cssContent?: string; legacyCssContent?: string },
): string {
  const dir = release.releaseDirectory(root, commit);
  const cssText = options.cssContent ?? '.demo { color: oklch(60% 0.2 20); }';
  const files: Record<string, string> = {
    'assets/index.js': 'console.log("ok");',
    'assets/index.css': cssText,
    'cmaps/map.bcmap': 'cmap',
    'standard_fonts/font.pfb': 'font',
    'wasm/decoder.wasm': 'wasm',
    'index.html': `<script type="module" src="${release.prefix}${commit}/assets/index.js"></script>`,
    'manifest.json': JSON.stringify({
      'index.html': {
        file: 'assets/index.js',
        isEntry: true,
        css: ['assets/index.css'],
      },
    }),
  };
  if (options.includeLegacyCss) {
    files['assets/index.legacy.css'] = options.legacyCssContent ?? '.demo{color:#de394b}';
  }

  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents, 'utf8');
  }

  const meta = { schema: 1, commit, backendCommit: commit };
  const { artifactSha256 } = release.verifyArtifact(dir, meta);
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ ...meta, artifactSha256 }), 'utf8');
  return dir;
}

function writeActiveReleaseState(root: string, commit: string) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'active.json'),
    JSON.stringify({
      schema: 1,
      backendCommit: commit,
      current: commit,
      previous: null,
      switchedAt: '2026-12-15T00:00:00.000Z',
      verifiedAt: '2026-12-15T00:00:01.000Z',
    }),
    'utf8',
  );
}

describe('legacyCssFilename', () => {
  it('rewrites .css paths idempotently and preserves query/hash across both modules', async () => {
    const { legacyCssFilename } = await loadLegacyCssModule();
    for (const fn of [legacyCssFilename, legacyCssFilenameTs]) {
      expect(fn('assets/index-abc.css')).toBe('assets/index-abc.legacy.css');
      expect(fn('/next/releases/111/assets/index-abc.css')).toBe('/next/releases/111/assets/index-abc.legacy.css');
      expect(fn('/next/assets/index-abc.css?v=2#hash')).toBe('/next/assets/index-abc.legacy.css?v=2#hash');
      expect(fn('assets/index-abc.legacy.css')).toBe('assets/index-abc.legacy.css');
      expect(fn('assets/index-abc.js')).toBe('assets/index-abc.js');
      expect(fn('')).toBe('');
    }
  });
});

describe('transformToLegacyCss', () => {
  it('flattens @layer in CSS Cascade Level 5 order while preserving outer @media/@supports wrappers', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      @layer theme, base, components, utilities;
      .unlayered-early { color: purple; }
      @layer utilities {
        .p-4 { padding: 16px; }
      }
      @media (min-width: 768px) {
        @layer utilities {
          .md\\:flex { display: flex; }
        }
      }
      @layer base {
        @layer reset {
          p { margin: 0; }
        }
        p { padding: 0; }
      }
      @layer theme {
        :root { --accent: #123456; }
      }
      @layer {
        .anon { opacity: 0.5; }
      }
      @supports (display: grid) {
        @layer components {
          .card { display: grid; }
        }
      }
    `;

    const out = transformToLegacyCss(input, 'layers.css');
    expect(out).not.toMatch(/@layer\b/);

    const idxTheme = out.indexOf('--accent');
    const idxReset = out.indexOf('margin:0');
    const idxBase = out.indexOf('padding:0');
    const idxComponents = out.indexOf('@supports (display:grid)');
    const idxUtilities = out.indexOf('.p-4');
    const idxMediaUtilities = out.indexOf('@media (min-width:768px)');
    const idxAnon = out.indexOf('.anon');
    const idxUnlayered = out.indexOf('.unlayered-early');

    expect(idxTheme).toBeGreaterThanOrEqual(0);
    expect(idxReset).toBeGreaterThan(idxTheme);
    expect(idxBase).toBeGreaterThan(idxReset);
    expect(idxComponents).toBeGreaterThan(idxBase);
    expect(idxUtilities).toBeGreaterThan(idxComponents);
    expect(idxMediaUtilities).toBeGreaterThan(idxUtilities);
    expect(idxAnon).toBeGreaterThan(idxMediaUtilities);
    expect(idxUnlayered).toBeGreaterThan(idxAnon);
    expect(out).toContain('@media (min-width:768px){.md\\:flex{display:flex}}');
    expect(out).toContain('@supports (display:grid){.card{display:grid}}');
  });

  it('expands :where(), :is(), Tailwind descendant/sibling idioms, and multi-arg :not(a, b) safely', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      abbr:where([title]) { text-decoration: underline dotted; }
      input:where([type="button"], [type="reset"], [type="submit"]) { appearance: button; }
      :where(select:is([multiple], [size])) optgroup { font-weight: bolder; }
      .dark\\:bg-surface:is(.dark *) { background-color: #111; }
      .group-hover\\:visible:is(:where(.group):hover *) { visibility: visible; }
      .group-open\\:rotate-90:is(:where(.group):is([open], :popover-open, :open) *) { rotate: 90deg; }
      .peer-checked\\:bg-brand:is(:where(.peer):checked~*) { background-color: #2563eb; }
      .btn:not(.disabled, .loading, [aria-disabled="true"]) { cursor: pointer; }
      .chip:not(:is(.a, .b)) { opacity: 1; }
      a[data-label="a,b(1)"]:not([data-x="1,2"], .skip) { color: #000; }
      .a, .b { & .nested { color: red; } }
      @keyframes pulse { from, 50% { opacity: 1; } to { opacity: 0.4; } }
    `;

    const out = transformToLegacyCss(input, 'selectors.css');
    expect(out).not.toContain(':where(');
    expect(out).not.toContain(':is(');
    expect(out).toContain('abbr[title]');
    expect(out).toContain('input[type=button]');
    expect(out).toContain('input[type=reset]');
    expect(out).toContain('input[type=submit]');
    expect(out).toContain('select[multiple] optgroup');
    expect(out).toContain('select[size] optgroup');
    expect(out).toContain('.dark .dark\\:bg-surface');
    expect(out).toContain('.group:hover .group-hover\\:visible');
    expect(out).toContain('.peer:checked~.peer-checked\\:bg-brand');
    expect(out).toContain('.btn:not(.disabled):not(.loading):not([aria-disabled=true])');
    expect(out).toContain('.chip:not(.a):not(.b)');
    expect(out).toContain('a[data-label="a,b(1)"]:not([data-x="1,2"]):not(.skip)');
    expect(out).toContain('.a .nested');
    expect(out).toContain('.b .nested');
    expect(out).toContain('@keyframes pulse');

    // Forgiving :is([open], :popover-open, :open) must keep `[open]` isolated so Chrome 86 doesn't drop it.
    const parsed = postcss.parse(out);
    let openRuleIsolated = false;
    parsed.walkRules((rule) => {
      if (rule.selector === '.group[open] .group-open\\:rotate-90') {
        openRuleIsolated = true;
      }
      for (const match of rule.selector.matchAll(/:not\(([^)]*)\)/g)) {
        // Ignore commas inside quoted attribute values such as [data-x="1,2"]
        const withoutQuotes = match[1].replace(/"[^"]*"|'[^']*'/g, '');
        expect(withoutQuotes).not.toContain(',');
      }
    });
    expect(openRuleIsolated).toBe(true);
  });

  it('expands logical properties (inset, padding/margin/border inline & block) to LTR physical properties', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      .a { inset: 1rem 2rem; }
      .b { inset: var(--spacing); }
      .c { inset-inline: 4px 8px; inset-block: 2px; }
      .d { inset-inline-start: 10px; inset-inline-end: 20px; inset-block-start: 1px; inset-block-end: 2px; }
      .e { padding-inline: 1rem 2rem !important; padding-block: var(--gap); }
      .f { padding-inline-start: 12px; padding-block-end: 6px; }
      .g { margin-inline: auto; margin-block: 4px 12px; }
      .h { margin-inline-start: 2px; margin-inline-end: 4px; }
      .i { border-inline: 1px solid #111; border-block: 2px dashed #222; }
      .j { border-inline-start: 3px solid #333; border-inline-width: 1px 2px; border-block-style: solid; }
      .k { inline-size: 100%; block-size: 50px; }
    `;

    const out = transformToLegacyCss(input, 'logical.css');
    expect(out).not.toMatch(/(?:^|[;{]\s*)inset(?:-(?:inline|block)(?:-(?:start|end))?)?\s*:/);
    expect(out).not.toMatch(/\b(?:padding|margin|border)-(?:inline|block)/);
    expect(out).not.toMatch(/\b(?:inline|block)-size\s*:/);

    expect(out).toContain('.a{top:1rem;bottom:1rem;left:2rem;right:2rem}');
    expect(out).toContain('.b{top:var(--spacing);right:var(--spacing);bottom:var(--spacing);left:var(--spacing)}');
    expect(out).toContain('left:4px');
    expect(out).toContain('right:8px');
    expect(out).toContain('padding-left:1rem!important');
    expect(out).toContain('padding-right:2rem!important');
    expect(out).toContain('padding-top:var(--gap)');
    expect(out).toContain('padding-bottom:var(--gap)');
    expect(out).toContain('.g{margin:4px auto 12px}');
    expect(out).toContain('margin-left:2px');
    expect(out).toContain('margin-right:4px');
    expect(out).toContain('border-left:1px solid #111');
    expect(out).toContain('border-right:1px solid #111');
    expect(out).toContain('border:2px dashed #222');
    expect(out).toContain('border-left:1px solid #333');
    expect(out).toContain('border-right-width:2px');
    expect(out).toContain('width:100%');
    expect(out).toContain('height:50px');
  });

  it('adds preceding vh fallback before every dvh/svh/lvh declaration and eliminates IACVT in custom properties', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      .a { height: 100dvh; }
      .b { min-height: calc(100svh - 3rem); max-height: clamp(10rem, 80lvh, 50rem); }
      .c { padding: min(10svh, 5.75rem) 2rem min(12svh, 6.5rem); }
      .d { --inset-y: clamp(1.5rem, 4.6dvh, 3.5rem); }
    `;

    const out = transformToLegacyCss(input, 'viewport.css');
    const parsed = postcss.parse(out);

    let dvhDeclCount = 0;
    parsed.walkRules((rule) => {
      const decls = (rule.nodes ?? []).filter((n) => n.type === 'decl');
      for (let i = 0; i < decls.length; i += 1) {
        const decl = decls[i];
        if (!/\d(?:\.\d+)?[dsl]vh\b/i.test(decl.value)) continue;
        dvhDeclCount += 1;
        expect(decl.prop.startsWith('--')).toBe(false);
        const expectedVh = decl.value.replace(/(?<![a-z0-9_-])(\d+(?:\.\d+)?|\.\d+)[dsl]vh(?![a-z0-9_-])/gi, '$1vh');
        const hasFallbackBefore = decls.slice(0, i).some((prev) => prev.prop === decl.prop && prev.value === expectedVh);
        expect(hasFallbackBefore).toBe(true);
      }
    });
    expect(dvhDeclCount).toBe(4);
    expect(out).toContain('--inset-y:clamp(1.5rem, 4.6vh, 3.5rem)');
  });

  it('lowers standalone translate, rotate, and scale into transform and normalizes Tailwind scale percentages', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      .tw-translate {
        --tw-translate-x: -50%;
        translate: var(--tw-translate-x) var(--tw-translate-y);
      }
      .tw-scale {
        --tw-scale-x: 100%;
        --tw-scale-y: 0%;
        --tw-scale-z: 100%;
        scale: var(--tw-scale-x) var(--tw-scale-y);
      }
      .rot { rotate: 90deg; }
      .rot-x { rotate: x 45deg; }
      .pct-scale { scale: 50% 75%; }
      .combo {
        translate: 10px 20px;
        rotate: 15deg;
        scale: 1.1;
        transform: skewX(5deg);
      }
    `;

    const out = transformToLegacyCss(input, 'transforms.css');
    expect(out).not.toMatch(/(?:^|[;{]\s*)(?:translate|rotate|scale)\s*:/);
    expect(out).toContain('transform:translate(var(--tw-translate-x), var(--tw-translate-y))');
    expect(out).toContain('--tw-scale-x:1');
    expect(out).toContain('--tw-scale-y:0');
    expect(out).toContain('transform:scale(var(--tw-scale-x), var(--tw-scale-y))');
    expect(out).toContain('transform:rotate(90deg)');
    expect(out).toContain('transform:rotateX(45deg)');
    expect(out).toContain('transform:scale(.5,.75)');
    expect(out).toContain('transform:translate(10px,20px)rotate(15deg)scale(1.1)skew(5deg)');
  });

  it('lowers oklch()/oklab() colors and @media range syntax via lightningcss while keeping @property', async () => {
    const { transformToLegacyCss } = await loadLegacyCssModule();
    const input = `
      @property --tw-translate-x { syntax: "*"; inherits: false; initial-value: 0; }
      :root {
        --bg: oklch(98.2% 0.005 268);
        --fg: oklab(50% 0.1 -0.1);
      }
      .box {
        color: oklch(63.7% 0.237 25.331);
        background: oklab(60% -0.1 0.1 / 0.5);
      }
      @media (width >= 48rem) {
        .box { width: 48rem; }
      }
      @media (40rem <= width < 64rem) {
        .box { padding: 1rem; }
      }
    `;

    const out = transformToLegacyCss(input, 'colors-media.css');
    expect(out).not.toMatch(/oklch\(/i);
    expect(out).not.toMatch(/oklab\(/i);
    expect(out).not.toMatch(/@media[^{]*[<>]=?/);
    expect(out).toContain('@property --tw-translate-x');
    expect(out).toContain('@media (min-width:48rem)');
    expect(out).toMatch(/--bg:#[0-9a-f]{6}/i);
  });
});

describe('classifyBrowserTier', () => {
  it('classifies unsupported browsers (IE, Legacy Edge, Chromium < 86)', () => {
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 (compatible; MSIE 10.0; Windows NT 6.1; Trident/6.0)')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Edge/18.19041')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/85.0.4183.121 Safari/537.36')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.36 Chrome/69.0.3497.100 Safari/537.36 QIHU 360EE')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 AppleWebKit/537.36 Edg/84.0.522.52')).toBe('unsupported');
    expect(classifyBrowserTier('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/85.0.4183.109 Mobile/15E148 Safari/604.1')).toBe('unsupported');
  });

  it('classifies legacy browsers (Chrome/Edg/CriOS 86..110, Firefox < 113, Safari < 16.4)', () => {
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 Chrome/86.0.4240.198 Safari/537.36')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 Chrome/109.0.0.0 Safari/537.36')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/110.0.5481.177 Safari/537.36')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/109.0.0.0 Safari/537.36 Edg/109.0.1518.140')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/108.0.5359.112 Mobile/15E148 Safari/604.1')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; rv:112.0) Gecko/20100101 Firefox/112.0')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/16.3 Safari/605.1.15')).toBe('legacy');
    expect(classifyBrowserTier('Mozilla/5.0 (iPhone; CPU iPhone OS 16_2 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148')).toBe('legacy');
  });

  it('classifies modern browsers, QtWebEngine Chrome/118, bots, and empty/probe UAs as modern', () => {
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/111.0.5563.64 Safari/537.36')).toBe('modern');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 QtWebEngine/6.7.3 Chrome/118.0.5993.220 Safari/537.36')).toBe('modern');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0')).toBe('modern');
    expect(classifyBrowserTier('Mozilla/5.0 (Windows NT 10.0; rv:113.0) Gecko/20100101 Firefox/113.0')).toBe('modern');
    expect(classifyBrowserTier('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/16.4 Safari/605.1.15')).toBe('modern');
    expect(classifyBrowserTier('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toBe('modern');
    expect(classifyBrowserTier('node')).toBe('modern');
    expect(classifyBrowserTier('undici')).toBe('modern');
    expect(classifyBrowserTier('')).toBe('modern');
    expect(classifyBrowserTier(undefined)).toBe('modern');
    expect(classifyBrowserTier(null)).toBe('modern');
  });
});

describe('sanitizeLegacyDownloadUrl', () => {
  it('accepts safe relative single-slash paths and http/https URLs', () => {
    expect(sanitizeLegacyDownloadUrl('/krypton-download/chrome-win7.exe')).toBe('/krypton-download/chrome-win7.exe');
    expect(sanitizeLegacyDownloadUrl('  /dl/chrome_109.exe?v=1  ')).toBe('/dl/chrome_109.exe?v=1');
    expect(sanitizeLegacyDownloadUrl('http://10.10.0.5:8080/browsers/chrome-win7.exe')).toBe('http://10.10.0.5:8080/browsers/chrome-win7.exe');
    expect(sanitizeLegacyDownloadUrl('https://mirror.campus.edu.cn/chrome-win10.exe')).toBe('https://mirror.campus.edu.cn/chrome-win10.exe');
  });

  it('rejects XSS schemes, protocol-relative URLs, path traversal, double slashes, and invalid values', () => {
    expect(sanitizeLegacyDownloadUrl('javascript:alert(1)')).toBe('');
    expect(sanitizeLegacyDownloadUrl('JAVASCRIPT:void(0)')).toBe('');
    expect(sanitizeLegacyDownloadUrl('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(sanitizeLegacyDownloadUrl('vbscript:msgbox(1)')).toBe('');
    expect(sanitizeLegacyDownloadUrl('ftp://mirror.campus.edu/chrome.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('//evil.example/chrome.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('/krypton-download/../etc/passwd')).toBe('');
    expect(sanitizeLegacyDownloadUrl('/krypton-download//chrome.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('relative/chrome.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('https://user:pass@mirror.example/chrome.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('/dl/"onclick="alert(1)')).toBe('');
    expect(sanitizeLegacyDownloadUrl('/dl/chrome win7.exe')).toBe('');
    expect(sanitizeLegacyDownloadUrl('')).toBe('');
    expect(sanitizeLegacyDownloadUrl('   ')).toBe('');
    expect(sanitizeLegacyDownloadUrl(null)).toBe('');
    expect(sanitizeLegacyDownloadUrl(123)).toBe('');
  });
});

describe('banner HTML and legacy CSS rescue script behavior', () => {
  it('renders static unsupported banner with only configured sanitized download links (zero dead links)', () => {
    const withBoth = buildUnsupportedBrowserBannerHtml({
      tier: 'unsupported',
      win7DownloadUrl: '/krypton-download/chrome-win7.exe',
      win10DownloadUrl: 'https://mirror.campus.edu/chrome-win10.exe',
    });
    expect(withBoth).toContain('id="krypton-compat-banner"');
    expect(withBoth).toContain('忽略继续访问');
    expect(withBoth).toContain('href="/krypton-download/chrome-win7.exe"');
    expect(withBoth).toContain('href="https://mirror.campus.edu/chrome-win10.exe"');

    const withEmpty = buildUnsupportedBrowserBannerHtml({
      tier: 'unsupported',
      win7DownloadUrl: '',
      win10DownloadUrl: 'javascript:alert(1)',
    });
    expect(withEmpty).toContain('id="krypton-compat-banner"');
    expect(withEmpty).toContain('忽略继续访问');
    expect(withEmpty).not.toContain('<a ');
    expect(withEmpty).not.toContain('javascript:');

    // Dismiss button hides the banner cleanly in a real DOM.
    const dom = new JSDOM(`<!doctype html><html><body>${withEmpty}</body></html>`, {
      url: 'http://oj.local/',
      runScripts: 'dangerously',
    });
    const banner = dom.window.document.getElementById('krypton-compat-banner');
    const dismiss = dom.window.document.getElementById('krypton-compat-dismiss');
    expect(banner).not.toBeNull();
    expect(dismiss).not.toBeNull();
    dismiss?.click();
    expect(banner?.style.display).toBe('none');
  });

  it('only injects runtime fallback banner on modern/legacy tier when noModule or BigInt is missing', () => {
    const snippet = buildUnsupportedBrowserBannerHtml({
      tier: 'modern',
      win7DownloadUrl: '/dl/win7.exe',
      win10DownloadUrl: '',
    });
    expect(snippet).not.toContain('data-krypton-compat-banner="unsupported"');

    // Modern runtime (both `noModule` and `BigInt` supported): banner is not injected.
    const scriptCode = snippet.replace(/^<script>/, '').replace(/<\/script>$/, '');
    const modernDom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://oj.local/',
      runScripts: 'dangerously',
    });
    Object.defineProperty(modernDom.window.HTMLScriptElement.prototype, 'noModule', {
      value: false,
      configurable: true,
    });
    modernDom.window.eval(scriptCode);
    expect(modernDom.window.document.getElementById('krypton-compat-banner')).toBeNull();

    // Simulated ancient runtime missing `noModule`: banner IS injected.
    const noModuleDom = new JSDOM(`<!doctype html><html><body>${snippet}<div id="root"></div></body></html>`, {
      url: 'http://oj.local/',
      runScripts: 'dangerously',
    });
    expect(noModuleDom.window.document.getElementById('krypton-compat-banner')).not.toBeNull();

    // Simulated ancient runtime missing BigInt (even with noModule): banner IS injected with only configured link.
    const ancientDom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: 'http://oj.local/',
      runScripts: 'dangerously',
    });
    Object.defineProperty(ancientDom.window.HTMLScriptElement.prototype, 'noModule', {
      value: false,
      configurable: true,
    });
    Object.defineProperty(ancientDom.window, 'BigInt', { value: undefined, configurable: true });
    ancientDom.window.eval(scriptCode);
    const injected = ancientDom.window.document.getElementById('krypton-compat-banner');
    expect(injected).not.toBeNull();
    const links = injected?.querySelectorAll('a') ?? [];
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute('href')).toBe('/dl/win7.exe');
    ancientDom.window.document.getElementById('krypton-compat-dismiss')?.click();
    expect(injected?.style.display).toBe('none');
  });

  it('rescue script switches spoofed modern UA links and rewrites lazily injected Vite CSS links without looping', async () => {
    const rescueScript = buildLegacyCssRescueScript({
      forceLegacy: false,
      assetPrefix: '/next/assets/',
    });
    const scriptCode = rescueScript.replace(/^<script>/, '').replace(/<\/script>$/, '');

    // 1. Modern engine supporting oklch + CSSLayerBlockRule: no swap.
    const modernDom = new JSDOM(
      '<!doctype html><html><head><link rel="stylesheet" href="/next/assets/index.css" data-krypton-legacy-href="/next/assets/index.legacy.css"></head><body></body></html>',
      { url: 'http://oj.local/', runScripts: 'dangerously' },
    );
    Object.defineProperty(modernDom.window, 'CSS', {
      value: { supports: () => true },
      configurable: true,
    });
    Object.defineProperty(modernDom.window, 'CSSLayerBlockRule', {
      value: function CSSLayerBlockRule() {},
      configurable: true,
    });
    modernDom.window.eval(scriptCode);
    const modernLink = modernDom.window.document.querySelector('link');
    expect(modernLink?.getAttribute('href')).toBe('/next/assets/index.css');

    // 2. Spoofed modern UA on Blink 86 engine (lacks oklch/CSSLayerBlockRule): swaps initial + lazy links.
    const spoofedDom = new JSDOM(
      '<!doctype html><html><head><link rel="stylesheet" href="/next/assets/index.css" data-krypton-legacy-href="/next/assets/index.legacy.css"></head><body></body></html>',
      { url: 'http://oj.local/', runScripts: 'dangerously' },
    );
    Object.defineProperty(spoofedDom.window, 'CSS', {
      value: { supports: () => false },
      configurable: true,
    });
    Object.defineProperty(spoofedDom.window, 'CSSLayerBlockRule', {
      value: undefined,
      configurable: true,
    });
    spoofedDom.window.eval(scriptCode);

    const initialLink = spoofedDom.window.document.querySelector('link');
    expect(initialLink?.getAttribute('href')).toBe('/next/assets/index.legacy.css');

    // Dynamically injected Vite lazy CSS chunk is rewritten via MutationObserver.
    const lazyLink = spoofedDom.window.document.createElement('link');
    lazyLink.setAttribute('rel', 'stylesheet');
    lazyLink.setAttribute('href', '/next/assets/auth-shell-abc.css');
    spoofedDom.window.document.head.appendChild(lazyLink);

    // External origin CSS is untouched.
    const externalLink = spoofedDom.window.document.createElement('link');
    externalLink.setAttribute('rel', 'stylesheet');
    externalLink.setAttribute('href', 'https://cdn.example.com/other.css');
    spoofedDom.window.document.head.appendChild(externalLink);

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lazyLink.getAttribute('href')).toBe('/next/assets/auth-shell-abc.legacy.css');
    expect(externalLink.getAttribute('href')).toBe('https://cdn.example.com/other.css');

    // Single-shot onerror restores original href without looping.
    lazyLink.onerror?.(new spoofedDom.window.Event('error'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lazyLink.getAttribute('href')).toBe('/next/assets/auth-shell-abc.css');
    expect(lazyLink.getAttribute('data-krypton-legacy-fallback')).toBe('1');
  });
});

describe('index.ts three-tier rendering, rollback safety, and release.cjs precompression', () => {
  const prevHydro = getSystemGlobal().Hydro;

  afterEach(() => {
    vi.unstubAllEnvs();
    release.clearCaches();
    getSystemGlobal().Hydro = prevHydro;
  });

  it('measures only the client workspace when the same handler then renders an error page', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-workspace-render-'));
    const dev = process.env.DEV;
    try {
      const commit = 'c'.repeat(40);
      createReleaseArtifact(root, commit, { includeLegacyCss: true });
      writeActiveReleaseState(root, commit);
      vi.stubEnv('KRYPTON_UI_RELEASE_DIR', root);
      delete process.env.DEV;
      vi.stubEnv('HYDRO_CLI', '');
      const indexMod = await loadIndexRendererModule();
      indexMod.clearManifestAssetCaches();
      let render!: (name: string, args: Record<string, unknown>, context: Record<string, unknown>) => Promise<string>;
      await indexMod.apply({
        server: {
          addCaptureRoute: () => {},
          registerRenderer: (_name, renderer) => { render = renderer.render; },
        },
      });
      const measureRender = vi.fn((run: () => Promise<string>) => run());
      const context = {
        handler: {
          request: { headers: {} },
          response: { addHeader: vi.fn().mockImplementationOnce(() => { throw new Error('workspace failed'); }) },
          user: { _id: 0, hasPerm: () => false, hasPriv: () => false },
          examLoad: { trace: '0123456789abcdef', page: 1, measureRender },
        },
        UserContext: { _id: 0 },
        url: () => '/',
      };
      const args = { workspace: { mode: 'client' } };
      await expect(render('set_workspace.html', args, context)).rejects.toThrow('workspace failed');
      expect(measureRender).toHaveBeenCalledTimes(1);
      const errorHtml = await render('error.html', { error: { message: 'failure' } }, context);
      expect(measureRender).toHaveBeenCalledTimes(1);
      expect(errorHtml).not.toContain('data-exam-load');
      expect(await render('exam_paper.html', args, context)).toContain('data-exam-load');
      expect(measureRender).toHaveBeenCalledTimes(2);
    } finally {
      if (dev !== undefined) process.env.DEV = dev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves modern, legacy, and unsupported tracks with Vary: User-Agent, bootstrap.browserCompat, and safe rollback fallback', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-compat-render-'));
    const commitWithLegacy = 'a'.repeat(40);
    const commitWithoutLegacy = 'b'.repeat(40);

    try {
      const rootWithLegacy = path.join(tmp, 'with-legacy');
      const artifactDir = createReleaseArtifact(rootWithLegacy, commitWithLegacy, {
        includeLegacyCss: true,
        cssContent: '.demo{color:oklch(60% 0.2 20);}'.repeat(80),
        legacyCssContent: '.demo{color:#de394b;}'.repeat(80),
      });
      // Verify release.cjs precompresses `.legacy.css` into `.br` and `.gz` and passes verifyArtifact.
      const precompressStats = release.precompressArtifact(artifactDir);
      expect(precompressStats.brFiles).toBeGreaterThanOrEqual(2);
      expect(precompressStats.gzFiles).toBeGreaterThanOrEqual(2);
      expect(fs.existsSync(path.join(artifactDir, 'assets/index.legacy.css.br'))).toBe(true);
      expect(fs.existsSync(path.join(artifactDir, 'assets/index.legacy.css.gz'))).toBe(true);
      const refreshedMeta = { schema: 1, commit: commitWithLegacy, backendCommit: commitWithLegacy };
      const { artifactSha256 } = release.verifyArtifact(artifactDir, refreshedMeta);
      fs.writeFileSync(path.join(artifactDir, 'release.json'), JSON.stringify({ ...refreshedMeta, artifactSha256 }), 'utf8');
      writeActiveReleaseState(rootWithLegacy, commitWithLegacy);

      const settings = new Map<string, string>([
        ['ui.legacyBrowserDownloadUrlWin7', '/krypton-download/chrome-win7.exe'],
        ['ui.legacyBrowserDownloadUrlWin10', 'https://mirror.campus.edu/chrome-win10.exe'],
      ]);
      getSystemGlobal().Hydro = {
        model: {
          system: {
            get: (key: string) => settings.get(key) ?? '',
          },
        },
      };

      const prevDev = process.env.DEV;
      const prevHydroCli = process.env.HYDRO_CLI;
      const prevReleaseDir = process.env.KRYPTON_UI_RELEASE_DIR;
      process.env.KRYPTON_UI_RELEASE_DIR = rootWithLegacy;
      process.env.DEV = '';
      process.env.HYDRO_CLI = '';

      try {
        const indexMod = await loadIndexRendererModule();
        indexMod.clearManifestAssetCaches();

        let renderFn: ((name: string, args: Record<string, unknown>, context: Record<string, unknown>) => Promise<string>) | null = null;
        await indexMod.apply({
          server: {
            addCaptureRoute: () => {},
            registerRenderer: (_name, renderer) => {
              renderFn = renderer.render;
            },
          },
        });

        expect(renderFn).not.toBeNull();
        const render = renderFn!;

        const invoke = async (userAgent: string) => {
          const headers = new Map<string, string>();
          const html = await render('homepage.html', {}, {
            handler: {
              request: { headers: { 'user-agent': userAgent } },
              response: { addHeader: (k: string, v: string) => headers.set(k.toLowerCase(), v) },
              user: { _id: 0, hasPerm: () => false, hasPriv: () => false },
            },
            UserContext: { _id: 0 },
            url: () => '/',
          });
          return { html, headers };
        };

        // 1. Modern Chrome 118 (QtWebEngine)
        const modernRes = await invoke('Mozilla/5.0 AppleWebKit/537.36 QtWebEngine/6.7.3 Chrome/118.0.5993.220 Safari/537.36');
        expect(modernRes.headers.get('vary')).toContain('User-Agent');
        expect(modernRes.html).toContain(`href="${release.prefix}${commitWithLegacy}/assets/index.css"`);
        expect(modernRes.html).toContain(`data-krypton-legacy-href="${release.prefix}${commitWithLegacy}/assets/index.legacy.css"`);
        expect(modernRes.html).toContain('var forceLegacy=false;');
        expect(modernRes.html).not.toContain('data-krypton-compat-banner="unsupported"');
        expect(modernRes.html).toContain('"browserCompat":{"tier":"modern","win7DownloadUrl":"/krypton-download/chrome-win7.exe","win10DownloadUrl":"https://mirror.campus.edu/chrome-win10.exe"}');

        // 2. Legacy Chrome 86
        const legacyRes = await invoke('Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.36 Chrome/86.0.4240.198 Safari/537.36');
        expect(legacyRes.headers.get('vary')).toContain('User-Agent');
        expect(legacyRes.html).toContain(`href="${release.prefix}${commitWithLegacy}/assets/index.legacy.css"`);
        expect(legacyRes.html).not.toContain(`href="${release.prefix}${commitWithLegacy}/assets/index.css"`);
        expect(legacyRes.html).toContain('var forceLegacy=true;');
        expect(legacyRes.html).not.toContain('data-krypton-compat-banner="unsupported"');
        expect(legacyRes.html).toContain('"tier":"legacy"');

        // 3. Unsupported Chrome 70
        const unsupportedRes = await invoke('Mozilla/5.0 (Windows NT 6.1) AppleWebKit/537.36 Chrome/70.0.3538.77 Safari/537.36');
        expect(unsupportedRes.headers.get('vary')).toContain('User-Agent');
        expect(unsupportedRes.html).toContain(`href="${release.prefix}${commitWithLegacy}/assets/index.legacy.css"`);
        expect(unsupportedRes.html).toContain('data-krypton-compat-banner="unsupported"');
        expect(unsupportedRes.html).toContain('href="/krypton-download/chrome-win7.exe"');
        expect(unsupportedRes.html).toContain('href="https://mirror.campus.edu/chrome-win10.exe"');
        expect(unsupportedRes.html).toContain('"tier":"unsupported"');

        // 4. Rollback artifact missing `.legacy.css`: falls back to modern CSS without 404 or rescue rewrite.
        const rootRollback = path.join(tmp, 'rollback-no-legacy');
        createReleaseArtifact(rootRollback, commitWithoutLegacy, { includeLegacyCss: false });
        writeActiveReleaseState(rootRollback, commitWithoutLegacy);
        process.env.KRYPTON_UI_RELEASE_DIR = rootRollback;
        indexMod.clearManifestAssetCaches();

        let rollbackRenderFn: ((name: string, args: Record<string, unknown>, context: Record<string, unknown>) => Promise<string>) | null = null;
        await indexMod.apply({
          server: {
            addCaptureRoute: () => {},
            registerRenderer: (_name, renderer) => {
              rollbackRenderFn = renderer.render;
            },
          },
        });

        const rollbackLegacyHtml = await rollbackRenderFn!('homepage.html', {}, {
          handler: {
            request: { headers: { 'user-agent': 'Mozilla/5.0 Chrome/86.0.4240.198 Safari/537.36' } },
            response: { addHeader: () => {} },
            user: { _id: 0, hasPerm: () => false, hasPriv: () => false },
          },
          UserContext: { _id: 0 },
          url: () => '/',
        });
        expect(rollbackLegacyHtml).toContain(`href="${release.prefix}${commitWithoutLegacy}/assets/index.css"`);
        expect(rollbackLegacyHtml).not.toContain('.legacy.css');
        expect(rollbackLegacyHtml).not.toContain('__KRYPTON_LEGACY_CSS__');
      } finally {
        if (prevDev === undefined) delete process.env.DEV;
        else process.env.DEV = prevDev;
        if (prevHydroCli === undefined) delete process.env.HYDRO_CLI;
        else process.env.HYDRO_CLI = prevHydroCli;
        if (prevReleaseDir === undefined) delete process.env.KRYPTON_UI_RELEASE_DIR;
        else process.env.KRYPTON_UI_RELEASE_DIR = prevReleaseDir;
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
