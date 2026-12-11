import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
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
    manifest: 'manifest.json',
    outDir,
    emptyOutDir: !releaseCommit,
  },
});
