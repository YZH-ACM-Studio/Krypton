import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const releaseCommit = process.env.KRYPTON_UI_BUILD_COMMIT;
const releaseOutput = process.env.KRYPTON_UI_BUILD_OUTPUT;
if (releaseCommit !== undefined || releaseOutput !== undefined) {
  if (!releaseCommit || !/^[0-9a-f]{40}$/.test(releaseCommit) || !releaseOutput || !path.isAbsolute(releaseOutput)) {
    throw new Error('UINext release build requires a full commit SHA and an absolute output directory');
  }
}
const outDir = releaseOutput ?? path.resolve(rootDir, './public/next');

export default defineConfig({
  root: rootDir,
  base: releaseCommit ? `/next/releases/${releaseCommit}/` : '/next/',
  publicDir: false,
  plugins: [
    tailwindcss(),
    {
      name: 'pdf-reader-assets',
      apply: 'build',
      closeBundle() {
        for (const directory of ['cmaps', 'standard_fonts', 'wasm']) {
          fs.cpSync(path.join(rootDir, 'node_modules/pdfjs-dist', directory), path.join(outDir, directory), { recursive: true });
        }
      },
    },
    {
      name: 'legacy-css-emit',
      apply: 'build',
      async closeBundle() {
        const assetsDir = path.join(outDir, 'assets');
        if (!fs.existsSync(assetsDir)) return;
        const legacyCssUrl = pathToFileURL(path.join(rootDir, 'legacy-css.mjs')).href;
        const loaded: unknown = await import(/* @vite-ignore */ legacyCssUrl);
        if (typeof loaded !== 'object' || loaded === null) {
          throw new TypeError('legacy-css.mjs did not export a module object');
        }
        const legacyCssFilenameFn = Reflect.get(loaded, 'legacyCssFilename');
        const transformToLegacyCssFn = Reflect.get(loaded, 'transformToLegacyCss');
        if (typeof legacyCssFilenameFn !== 'function' || typeof transformToLegacyCssFn !== 'function') {
          throw new TypeError('legacy-css.mjs must export legacyCssFilename and transformToLegacyCss');
        }
        const walk = (dir: string) => {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walk(fullPath);
              continue;
            }
            if (!entry.isFile() || !entry.name.endsWith('.css') || entry.name.endsWith('.legacy.css')) {
              continue;
            }
            const source = fs.readFileSync(fullPath, 'utf8');
            const transformed: unknown = Reflect.apply(transformToLegacyCssFn, undefined, [source, entry.name]);
            const targetPath: unknown = Reflect.apply(legacyCssFilenameFn, undefined, [fullPath]);
            if (typeof transformed !== 'string' || typeof targetPath !== 'string' || targetPath === fullPath) {
              throw new TypeError(`Invalid legacy CSS transform output for ${fullPath}`);
            }
            fs.writeFileSync(targetPath, transformed, 'utf8');
          }
        };
        walk(assetsDir);
      },
    },
  ],
  resolve: {
    alias: [
      { find: '@', replacement: path.resolve(rootDir, './src') },
      { find: '@hydrooj/common/activity-ranking', replacement: path.resolve(rootDir, '../common/activity-ranking.ts') },
      { find: /^@hydrooj\/common$/, replacement: path.resolve(rootDir, '../common/index.ts') },
      { find: '@hydrooj/utils/lib/common', replacement: path.resolve(rootDir, '../../framework/utils/lib/common.ts') },
      { find: /^@hydrooj\/utils$/, replacement: path.resolve(rootDir, '../../framework/utils/lib/utils.ts') },
    ],
  },
  build: {
    target: 'chrome86',
    cssTarget: ['chrome111', 'edge111', 'firefox114', 'safari16.4', 'ios16.4'],
    manifest: 'manifest.json',
    outDir,
    emptyOutDir: !releaseCommit,
  },
});
