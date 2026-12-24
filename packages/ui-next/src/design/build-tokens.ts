import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PARAMS, tokensToCss } from './tokens.ts';

const here = dirname(fileURLToPath(import.meta.url));

function resolveOutputPath(argv: readonly string[]): string {
  if (argv.length === 0) {
    return resolve(here, 'tokens.css');
  }
  const target = argv[1];
  if (argv.length === 2 && argv[0] === '--output' && typeof target === 'string' && target.trim().length > 0) {
    return resolve(target);
  }
  throw new Error('build-tokens: usage: node src/design/build-tokens.ts [--output <path>]');
}

writeFileSync(resolveOutputPath(process.argv.slice(2)), `${tokensToCss(DEFAULT_PARAMS)}\n`);
