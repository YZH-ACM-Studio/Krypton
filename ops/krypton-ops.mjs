#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import release from '../packages/ui-next/release.cjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const {
    artifactHeader, precompressArtifact, prefix, requireCommit, releaseDirectory, readRelease, verifyArtifact, readState, releaseHeader,
} = release;
const usage = `Usage: node ops/krypton-ops.mjs <command> [options]
  build --base <backend-commit> --out <artifact-dir>
  stage --root <release-dir> --artifact <artifact-dir>
  init --root <release-dir> --release <commit>
  verify --root <release-dir> --origin <site-origin>
  publish --root <release-dir> --origin <site-origin> --release <commit>
  rollback --root <release-dir> --origin <site-origin>
  status --root <release-dir> --origin <site-origin>
  maintenance <on|off|status> [--maintenance-dir <dir>] [--reason <text>]
KRYPTON_UI_RELEASE_DIR, KRYPTON_UI_ORIGIN, and KRYPTON_MAINTENANCE_DIR can supply defaults. Results are printed as JSON.`;

const DEFAULT_MAINTENANCE_DIR = '/data/krypton-maintenance';

function git(...args) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

function required(value, name) {
    if (!value) throw new Error(`Missing ${name}`);
    return value;
}

function writeJson(file, data) {
    fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' });
}

function temporary(parent, name, run) {
    fs.mkdirSync(parent, { recursive: true });
    const dir = fs.mkdtempSync(path.join(parent, `.${name}-`));
    try {
        return run(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

function build(values) {
    const base = requireCommit(values.base);
    const commit = requireCommit(git('rev-parse', 'HEAD').trim());
    if (git('status', '--porcelain', '-z')) throw new Error('Build requires a clean Git checkout');
    const changed = git('diff', '--name-only', '-z', '--no-renames', base, commit).split('\0').filter(Boolean);
    const disallowed = changed.find((file) => !['packages/ui-next/src/', 'packages/ui-next/test/', 'packages/ui-next/public/next/']
        .some((dir) => file.startsWith(dir)));
    if (disallowed) throw new Error(`Requires a backend release before publishing UINext: ${disallowed}`);
    const out = path.resolve(required(values.out, '--out'));
    if (fs.existsSync(out)) throw new Error(`Artifact output already exists: ${out}`);
    return temporary(path.dirname(out), 'build', (dir) => {
        execFileSync('bun', ['run', 'build'], {
            cwd: path.join(repo, 'packages', 'ui-next'),
            env: { ...process.env, KRYPTON_UI_BUILD_COMMIT: commit, KRYPTON_UI_BUILD_OUTPUT: dir },
            stdio: ['ignore', 2, 2],
        });
        precompressArtifact(dir);
        const meta = { schema: 1, commit, backendCommit: base };
        const { artifactSha256 } = verifyArtifact(dir, meta);
        const artifact = { ...meta, artifactSha256 };
        writeJson(path.join(dir, 'release.json'), artifact);
        fs.chmodSync(dir, 0o755);
        fs.renameSync(dir, out);
        return { artifact: out, ...artifact };
    });
}

async function withWriter(root, run) {
    fs.mkdirSync(root, { recursive: true });
    const lock = path.join(root, '.writer');
    fs.mkdirSync(lock);
    try {
        return await run();
    } finally {
        fs.rmdirSync(lock);
    }
}

function writeState(root, state) {
    temporary(root, 'state', (dir) => {
        const next = path.join(dir, 'active.json');
        writeJson(next, state);
        fs.renameSync(next, path.join(root, 'active.json'));
    });
}

function stage(root, source) {
    const meta = readRelease(source);
    const target = releaseDirectory(root, meta.commit);
    if (fs.existsSync(target)) {
        const existing = readRelease(target);
        if (existing.commit !== meta.commit || existing.artifactSha256 !== meta.artifactSha256
            || existing.backendCommit !== meta.backendCommit) throw new Error('Staged release cannot be overwritten');
        verifyArtifact(target, existing);
        return existing;
    }
    verifyArtifact(source, meta);
    return temporary(path.dirname(target), 'stage', (dir) => {
        const copy = path.join(dir, 'artifact');
        fs.cpSync(source, copy, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
        verifyArtifact(copy, meta);
        assertStagedMetadata(copy, meta);
        fs.chmodSync(copy, 0o755);
        fs.renameSync(copy, target);
        return meta;
    });
}

function assertStagedMetadata(dir, meta) {
    const copy = readRelease(dir);
    if (copy.commit !== meta.commit || copy.backendCommit !== meta.backendCommit
        || copy.artifactSha256 !== meta.artifactSha256) throw new Error('Artifact metadata changed during staging');
}

function candidate(root, commit, backendCommit, checkFiles = true) {
    const directory = releaseDirectory(root, commit);
    const meta = readRelease(directory);
    if (meta.commit !== commit || (backendCommit && meta.backendCommit !== backendCommit)) {
        throw new Error('Artifact does not match the running backend baseline');
    }
    // Status checks the served page and entry without hashing every asset again.
    const entry = checkFiles ? verifyArtifact(directory, meta).entry
        : release.manifestEntry(JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')));
    return { ...meta, entry: `${prefix}${commit}/${entry}` };
}

function siteOrigin(value) {
    const url = new URL(required(value ?? process.env.KRYPTON_UI_ORIGIN, '--origin'));
    if (!['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
        throw new Error('--origin must be an HTTP(S) origin without a path or credentials');
    }
    return url.origin;
}

async function request(origin, route, method) {
    const response = await fetch(`${origin}${route}`, { method, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error(`${method} ${route} returned HTTP ${response.status}`);
    }
    return response;
}

async function checkAsset(origin, expected) {
    const res = await request(origin, expected.entry, 'HEAD');
    if (res.headers.get(releaseHeader) !== expected.commit || !/javascript/i.test(res.headers.get('content-type') || '')) {
        throw new Error(`Wrong static entry served for ${expected.commit}`);
    }
}

async function checkSite(origin, expected) {
    const res = await request(origin, '/', 'GET');
    const html = await res.text();
    const served = res.headers.get(releaseHeader);
    if (served !== expected.commit || res.headers.get(artifactHeader) !== expected.artifactSha256
        || !html.includes(`src="${expected.entry}"`)) {
        throw new Error(`Wrong release on site. Expected ${expected.commit}, served ${served ?? 'no release header'}`);
    }
    await checkAsset(origin, expected);
    return served;
}

async function activate(root, origin, state, expected) {
    await checkAsset(origin, expected);
    const pending = {
        schema: 1,
        backendCommit: state.backendCommit,
        current: expected.commit,
        previous: state.verifiedAt ? state.current : null,
        switchedAt: new Date().toISOString(),
        verifiedAt: null,
    };
    writeState(root, pending);
    try {
        const served = await checkSite(origin, expected);
        const active = { ...pending, verifiedAt: new Date().toISOString() };
        writeState(root, active);
        return { ...active, ...expected, served };
    } catch (error) {
        writeState(root, { ...state, lastFailure: { commit: expected.commit, at: new Date().toISOString(), reason: error.message } });
        throw new Error(`Release verification failed. Restored the selector to ${state.current}. ${error.message}`, { cause: error });
    }
}

function resolveMaintenanceDir(value) {
    return path.resolve(value ?? process.env.KRYPTON_MAINTENANCE_DIR ?? DEFAULT_MAINTENANCE_DIR);
}

function readMaintenanceStatus(dir) {
    const flagFile = path.join(dir, 'enabled');
    const htmlFile = path.join(dir, '503.html');
    const enabled = fs.existsSync(flagFile);
    const htmlPresent = fs.existsSync(htmlFile);
    let enabledAt = null;
    let reason = null;
    if (enabled) {
        try {
            const parsed = JSON.parse(fs.readFileSync(flagFile, 'utf8'));
            if (parsed && typeof parsed.enabledAt === 'string') enabledAt = parsed.enabledAt;
            if (parsed && typeof parsed.reason === 'string' && parsed.reason) reason = parsed.reason;
        } catch {
            // Plain sentinel file without JSON metadata still enables maintenance mode.
        }
    }
    return { schema: 1, enabled, flagFile, htmlFile, htmlPresent, enabledAt, reason };
}

function runMaintenance(action, values) {
    if (!['on', 'off', 'status'].includes(action)) {
        throw new Error('Usage: krypton-ops maintenance <on|off|status> [--maintenance-dir <dir>] [--reason <text>]');
    }
    const dir = resolveMaintenanceDir(values['maintenance-dir']);
    if (action === 'status') return readMaintenanceStatus(dir);
    if (action === 'on') {
        fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
        const payload = {
            schema: 1,
            enabled: true,
            enabledAt: new Date().toISOString(),
            ...(values.reason ? { reason: String(values.reason) } : {}),
        };
        temporary(dir, 'maint', (tmpDir) => {
            const tmpFlag = path.join(tmpDir, 'enabled');
            writeJson(tmpFlag, payload);
            fs.chmodSync(tmpFlag, 0o644);
            fs.renameSync(tmpFlag, path.join(dir, 'enabled'));
        });
        return readMaintenanceStatus(dir);
    }
    fs.rmSync(path.join(dir, 'enabled'), { force: true });
    return readMaintenanceStatus(dir);
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: Object.fromEntries(
            ['base', 'out', 'root', 'artifact', 'origin', 'release', 'maintenance-dir', 'reason'].map((key) => [key, { type: 'string' }]),
        ),
    });
    if (!positionals.length || positionals[0] === 'help') {
        console.log(usage);
        return;
    }
    const [command, subcommand] = positionals;
    if (command === 'maintenance') {
        if (positionals.length !== 2) {
            throw new Error('Usage: krypton-ops maintenance <on|off|status> [--maintenance-dir <dir>] [--reason <text>]');
        }
        console.log(JSON.stringify(runMaintenance(subcommand, values), null, 2));
        return;
    }
    if (positionals.length !== 1 || !['build', 'stage', 'init', 'verify', 'publish', 'rollback', 'status'].includes(command)) {
        throw new Error(usage);
    }
    let result;
    if (command === 'build') result = build(values);
    else {
        const root = path.resolve(required(values.root ?? process.env.KRYPTON_UI_RELEASE_DIR, '--root'));
        if (command === 'status') {
            const state = readState(root);
            const expected = candidate(root, state.current, state.backendCommit, false);
            try {
                result = { ...state, ...expected, served: await checkSite(siteOrigin(values.origin), expected) };
                if (!state.verifiedAt) process.exitCode = 1;
            } catch (error) {
                result = { ...state, ...expected, error: error.message };
                process.exitCode = 1;
            }
        } else {
            result = await withWriter(root, async () => {
                if (command === 'stage') return stage(root, path.resolve(required(values.artifact, '--artifact')));
                if (command === 'init') {
                    if (fs.existsSync(path.join(root, 'active.json'))) throw new Error('UINext release store is already initialized');
                    const initial = candidate(root, values.release, values.release);
                    const state = { schema: 1, current: initial.commit, previous: null, backendCommit: initial.backendCommit,
                        switchedAt: new Date().toISOString(), verifiedAt: null };
                    writeState(root, state);
                    return state;
                }
                const origin = siteOrigin(values.origin);
                const state = readState(root);
                if (command === 'verify') {
                    const expected = candidate(root, state.current, state.backendCommit);
                    const served = await checkSite(origin, expected);
                    const active = { ...state, verifiedAt: new Date().toISOString() };
                    writeState(root, active);
                    return { ...active, ...expected, served };
                }
                if (command === 'publish') {
                    if (!state.verifiedAt) throw new Error('Verify or roll back the current release first');
                    await checkSite(origin, candidate(root, state.current, state.backendCommit, false));
                    const expected = candidate(root, values.release, state.backendCommit);
                    if (expected.commit === state.current) return { ...state, ...expected, served: state.current };
                    return activate(root, origin, state, expected);
                }
                if (!state.previous) throw new Error('No previous release is available');
                return activate(root, origin, state, candidate(root, state.previous, state.backendCommit));
            });
        }
    }
    console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
    console.error(`krypton-ops: ${error.message}`);
    process.exitCode = 1;
});
