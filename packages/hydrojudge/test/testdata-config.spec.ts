import { deepStrictEqual, rejects, strictEqual } from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { FormatError } from '../src/error';

it('judges the sole case-insensitive YAML config and rejects ambiguity', async (t) => {
    const previous = global.Hydro;
    (global as any).Hydro = {};
    t.after(() => { global.Hydro = previous; });
    const readCases = require('../src/cases').default as typeof import('../src/cases').default;
    const folder = await mkdtemp(join(tmpdir(), 'judge-config-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    await writeFile(join(folder, '1.in'), '1');
    await writeFile(join(folder, '1.out'), '1');
    await writeFile(join(folder, 'check.src'), 'int main() {}');
    await writeFile(join(folder, 'Config.YML'), 'time: 2s\nchecker: {file: check.src, lang: cc}\ncases: [{ input: 1.in, output: 1.out }]\n');
    const run = () => readCases(folder, {}, { key: '', next() {}, isSelfSubmission: false, trusted: true, lang: 'cpp' });
    const config = await run();
    strictEqual(config.subtasks[0].cases[0].time, 2000);
    deepStrictEqual(config.checker, { lang: 'cc', file: join(folder, 'check.src') });
    await writeFile(join(folder, 'config.yaml'), 'time: 1s\n');
    await rejects(run, FormatError);
});

it('prevents problem config.yaml detail from loosening stricter task or session detail suppression (#51:T04-A-02)', async (t) => {
    const previous = global.Hydro;
    (global as any).Hydro = {};
    t.after(() => { global.Hydro = previous; });
    const readCases = require('../src/cases').default as typeof import('../src/cases').default;
    const folder = await mkdtemp(join(tmpdir(), 'judge-detail-'));
    t.after(() => rm(folder, { recursive: true, force: true }));
    await writeFile(join(folder, '1.in'), '1');
    await writeFile(join(folder, '1.out'), '1');

    for (const yamlDetail of ['full', 'true']) {
        await writeFile(join(folder, 'config.yaml'), `time: 1s\ndetail: ${yamlDetail}\ncases: [{ input: 1.in, output: 1.out }]\n`);
        const caseOnly = await readCases(folder, { detail: false }, { key: '', next() {}, isSelfSubmission: false, trusted: true, lang: 'cpp' });
        strictEqual(caseOnly.detail, 'case', `detail=${yamlDetail} must not widen cfg.detail=false`);
        const noneOnly = await readCases(folder, { detail: 'none' }, { key: '', next() {}, isSelfSubmission: false, trusted: true, lang: 'cpp' });
        strictEqual(noneOnly.detail, 'none', `detail=${yamlDetail} must not widen cfg.detail='none'`);
    }

    await writeFile(join(folder, 'config.yaml'), 'time: 1s\ndetail: none\ncases: [{ input: 1.in, output: 1.out }]\n');
    const narrowed = await readCases(folder, { detail: 'full' }, { key: '', next() {}, isSelfSubmission: false, trusted: true, lang: 'cpp' });
    strictEqual(narrowed.detail, 'none', 'problem YAML detail: none may still tighten cfg.detail=full');
});
