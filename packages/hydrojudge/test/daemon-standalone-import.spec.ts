import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { expect } from 'chai';
import {
    getStructuredCodeErrorTextParts,
    templateSourceHash,
    validateStructuredCodeTemplate,
} from '@hydrooj/common';

const execFileAsync = promisify(execFile);
const repoRoot = resolve(__dirname, '../../..');

describe('ARCH-005 hydrojudge standalone daemon import decoupling', () => {
    it('imports judge/index.ts and daemon.ts cleanly in a fresh process without global.app, global.Hydro, or hydrooj', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hydrojudge-standalone-'));
        const configFile = join(dir, 'judge.yaml');
        await writeFile(configFile, 'hosts: {}\n');
        const script = `
            if ('app' in global || 'Hydro' in global) {
                throw new Error('Unexpected global.app or global.Hydro before import');
            }
            const judges = require('./packages/hydrojudge/src/judge/index.ts');
            if (typeof judges.program_fill?.judge !== 'function' || typeof judges.function?.judge !== 'function') {
                throw new Error('Missing structured-code judge adapters');
            }
            const daemon = require('./packages/hydrojudge/src/daemon.ts');
            if (typeof daemon !== 'function') {
                throw new Error('daemon export is not a function');
            }
            const loadedHydrooj = Object.keys(require.cache).filter((key) =>
                key.includes('/packages/hydrooj/') || key.includes('\\\\packages\\\\hydrooj\\\\')
            );
            if (loadedHydrooj.length > 0) {
                throw new Error('hydrooj should not be loaded by standalone daemon: ' + loadedHydrooj.join(', '));
            }
            process.stdout.write(JSON.stringify({ ok: true, judgeKeys: Object.keys(judges).sort() }));
        `;
        try {
            const { stdout } = await execFileAsync(process.execPath, ['-r', '@hydrooj/register', '-e', script], {
                cwd: repoRoot,
                env: { ...process.env, CONFIG_FILE: configFile },
            });
            const parsed = JSON.parse(stdout);
            expect(parsed.ok).to.equal(true);
            expect(parsed.judgeKeys).to.include('program_fill');
            expect(parsed.judgeKeys).to.include('function');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('templateSourceHash in @hydrooj/common matches node:crypto sha256 across UTF-8 and block boundaries', () => {
        const samples = [
            '',
            'a',
            'int main() {\n    return 0;\n}',
            'a'.repeat(55),
            'a'.repeat(56),
            'a'.repeat(63),
            'a'.repeat(64),
            'a'.repeat(65),
            '中文注释：累加与函数实现 🚀✨',
            'lone surrogate \uD800 and \uDC00 end',
            'line\n'.repeat(1000),
        ];
        for (const sample of samples) {
            const expected = createHash('sha256').update(sample).digest('hex');
            expect(templateSourceHash(sample)).to.equal(expected);
        }
    });

    it('records structured-code error template parts for native Error and TypeError instances', () => {
        let hashError: unknown;
        try {
            validateStructuredCodeTemplate(
                { lang: 'cpp', source: '', sourceHash: 'bad', publicRanges: [], regions: [] },
                'function',
                { allowEmpty: true },
            );
        } catch (err) {
            hashError = err;
        }
        expect(hashError).to.be.instanceOf(Error);
        expect((hashError as Error).constructor).to.equal(Error);
        expect(getStructuredCodeErrorTextParts(hashError)).to.deep.equal({
            strings: ['', ': template source hash mismatch'],
            params: ['function'],
        });

        let typeError: unknown;
        try {
            const source = 'int a = 1;';
            validateStructuredCodeTemplate(
                {
                    lang: 'cpp',
                    source,
                    sourceHash: templateSourceHash(source),
                    publicRanges: [{ startLine: 0.5, endLine: 1 }],
                    regions: [{ id: 'r_abcdefghijkl', startLine: 0, endLine: 1 }],
                },
                'function',
            );
        } catch (err) {
            typeError = err;
        }
        expect(typeError).to.be.instanceOf(TypeError);
        expect((typeError as Error).constructor).to.equal(TypeError);
        expect(getStructuredCodeErrorTextParts(typeError)).to.deep.equal({
            strings: ['', ': ', ' has invalid line bounds'],
            params: ['function', 'public range 1'],
        });
    });

    it('keeps standalone sandbox_host URL unmangled and prioritizes env/CLI overrides over judge.yaml (#58:T04-B3)', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hydrojudge-config-order-'));
        const configFile = join(dir, 'judge.yaml');
        await writeFile(configFile, 'sandbox_host: http://yaml-host:5050\ntmp_dir: /yaml/tmp\ncache_dir: /yaml/cache\n');
        const script = `
            const { getConfig } = require('./packages/hydrojudge/src/config.ts');
            process.stdout.write(JSON.stringify({
                sandbox_host: getConfig('sandbox_host'),
                tmp_dir: getConfig('tmp_dir'),
                cache_dir: getConfig('cache_dir'),
            }));
        `;
        try {
            const { stdout } = await execFileAsync(process.execPath, ['-r', '@hydrooj/register', '-e', script], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    CONFIG_FILE: configFile,
                    EXECUTION_HOST: 'http://127.0.0.1:6060',
                    TEMP_DIR: './env-tmp',
                    CACHE_DIR: './env-cache',
                },
            });
            const parsed = JSON.parse(stdout);
            expect(parsed.sandbox_host).to.equal('http://127.0.0.1:6060');
            expect(parsed.tmp_dir).to.equal(resolve(repoRoot, './env-tmp'));
            expect(parsed.cache_dir).to.equal(resolve(repoRoot, './env-cache'));

            await writeFile(configFile, 'hosts: {}\n');
            const { stdout: withoutYamlHost } = await execFileAsync(process.execPath, ['-r', '@hydrooj/register', '-e', script], {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    CONFIG_FILE: configFile,
                    EXECUTION_HOST: 'http://127.0.0.1:5050',
                },
            });
            expect(JSON.parse(withoutYamlHost).sandbox_host).to.equal('http://127.0.0.1:5050');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
