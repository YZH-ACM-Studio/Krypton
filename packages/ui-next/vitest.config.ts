import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const resolveFromRoot = (relativePath: string) => path.resolve(rootDir, relativePath);

function buildLucideIconMap(): ReadonlyMap<string, string> {
  const entryPath = resolveFromRoot('./node_modules/lucide-react/dist/esm/lucide-react.js');
  const map = new Map<string, string>();
  if (!fs.existsSync(entryPath)) return map;
  const content = fs.readFileSync(entryPath, 'utf8');
  const exportPattern = /^export\s*\{([^}]+)\}\s*from\s*'(\.[^']+)';/gm;
  for (const match of content.matchAll(exportPattern)) {
    const specifiers = match[1];
    const relPath = match[2];
    if (!specifiers || !relPath) continue;
    const target = `lucide-react/dist/esm/${relPath.replace(/^\.\//, '')}`;
    for (const part of specifiers.split(',')) {
      const asMatch = /default\s+as\s+([A-Za-z_$][\w$]*)/.exec(part.trim());
      if (asMatch?.[1]) {
        map.set(asMatch[1], target);
      }
    }
  }
  return map;
}

/**
 * Rewrites named icon imports from `lucide-react` to their direct ESM icon modules during Vitest
 * transforms so SSR/jsdom tests do not evaluate all ~1,600 re-exports from `lucide-react.js`.
 */
function lucideDirectImports(): Plugin {
  const iconMap = buildLucideIconMap();
  const importPattern = /import\s*\{([^}]+)\}\s*from\s*(['"])lucide-react\2\s*;?/g;
  return {
    name: 'vitest-lucide-direct-imports',
    transform(code, id) {
      if (iconMap.size === 0 || id.includes('node_modules') || (!code.includes("'lucide-react'") && !code.includes('"lucide-react"'))) {
        return null;
      }
      let changed = false;
      const rewritten = code.replace(importPattern, (full, specifierBody: string, quote: string) => {
        const directLines: string[] = [];
        const remaining: string[] = [];
        for (const rawItem of specifierBody.split(',')) {
          const item = rawItem.trim();
          if (!item) continue;
          if (/^type\s+/.test(item)) {
            remaining.push(item);
            continue;
          }
          const parts = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(item);
          if (!parts) {
            remaining.push(item);
            continue;
          }
          const exported = parts[1];
          const local = parts[2] ?? exported;
          const target = iconMap.get(exported);
          if (target) {
            directLines.push(`import ${local} from ${quote}${target}${quote};`);
          } else {
            remaining.push(item);
          }
        }
        if (directLines.length === 0) return full;
        changed = true;
        if (remaining.length > 0) {
          directLines.push(`import { ${remaining.join(', ')} } from ${quote}lucide-react${quote};`);
        }
        return directLines.join('\n');
      });
      return changed ? { code: rewritten, map: null } : null;
    },
  };
}

/**
 * Vitest is configured standalone rather than merged into `vite.config.ts` so the
 * production bundle never pays for test-only plugins, and so `vitest` can be run
 * from the repository root without loading the Tailwind pipeline.
 *
 * `environment` defaults to `jsdom` because the majority of the suite touches React
 * or browser globals. Pure-logic suites opt out per file with:
 *   // @vitest-environment node
 */
export default defineConfig({
  plugins: [lucideDirectImports()],
  resolve: {
    alias: [
      { find: '@', replacement: resolveFromRoot('./src') },
      { find: '@hydrooj/common/activity-ranking', replacement: resolveFromRoot('../common/activity-ranking.ts') },
      { find: /^@hydrooj\/common$/, replacement: resolveFromRoot('../common/index.ts') },
      { find: '@hydrooj/utils/lib/common', replacement: resolveFromRoot('../../framework/utils/lib/common.ts') },
      { find: /^@hydrooj\/utils$/, replacement: resolveFromRoot('../../framework/utils/lib/utils.ts') },
    ],
  },
  test: {
    // Explicit `import { describe, it, expect } from 'vitest'` is preferred over
    // globals: it keeps the type surface honest and matches upstream guidance.
    globals: false,
    environment: 'jsdom',
    setupFiles: [resolveFromRoot('./test/setup.ts')],
    include: ['test/**/*.{test,spec}.{ts,tsx,mts,mjs,js}'],
    exclude: ['**/node_modules/**', '**/public/**', '**/dist/**'],
    clearMocks: true,
    restoreMocks: true,
    unstubEnvs: true,
    unstubGlobals: true,
    testTimeout: 10_000,
    hookTimeout: 10_000,
    reporters: process.env.CI ? ['default', 'junit'] : ['default'],
    outputFile: {
      junit: resolveFromRoot('./test-results/junit.xml'),
    },
    coverage: {
      provider: 'v8',
      reportsDirectory: resolveFromRoot('./coverage'),
      reporter: ['text', 'html', 'lcov', 'json-summary'],
      include: ['src/**/*.{ts,tsx}', '*.ts'],
      exclude: [
        'src/**/*.d.ts',
        'src/main.tsx',
        'src/routes/**',
        'vite.config.ts',
        'vitest.config.ts',
        '**/node_modules/**',
        'public/**',
      ],
      // Ratcheted floor, calibrated to measured coverage (2026-12-24: lines
      // 82.57 / statements 77.4 / functions 77.64 / branches 68.53 across
      // 5586 tests in 468 files, including src/components/ui/**). Raise these
      // as coverage grows; they must always stay just below reality so
      // `test:coverage` is green and regressions fail.
      thresholds: {
        lines: 80,
        functions: 75,
        branches: 66,
        statements: 75,
      },
    },
  },
});
