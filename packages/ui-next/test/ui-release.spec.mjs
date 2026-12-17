// @vitest-environment node
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { expect, it, vi } from 'vitest';
import release from '../release.cjs';

vi.mock('hydrooj', () => ({ PERM: {}, PRIV: {}, ProblemModel: { canBrowseProblemBank: () => false } }));
vi.mock('@hydrooj/framework', () => ({ serializer: () => undefined }));

const require = createRequire(new URL('../../../framework/framework/package.json', import.meta.url));
const Koa = require('koa');
const cli = fileURLToPath(new URL('../../../ops/krypton-ops.mjs', import.meta.url));
const run = promisify(execFile);
const first = '1'.repeat(40);
const second = '2'.repeat(40);
const tid = 'a'.repeat(24);

function fixture(directory, commit) {
  const files = {
    'assets/index.js': 'import("./chunk.js");',
    'assets/chunk.js': `export default "${commit}";`,
    'cmaps/map.bcmap': 'cmap',
    'standard_fonts/font.pfb': 'font',
    'wasm/decoder.wasm': 'wasm',
    'index.html': `<script type="module" src="${release.prefix}${commit}/assets/index.js"></script>`,
    'manifest.json': JSON.stringify({
      'index.html': { file: 'assets/index.js', isEntry: true, dynamicImports: ['chunk'] },
      chunk: { file: 'assets/chunk.js', isDynamicEntry: true },
    }),
  };
  for (const [file, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    fs.writeFileSync(path.join(directory, file), contents);
  }
  const meta = { schema: 1, commit, backendCommit: first };
  const { artifactSha256 } = release.verifyArtifact(directory, meta);
  fs.writeFileSync(path.join(directory, 'release.json'), JSON.stringify({ ...meta, artifactSha256 }));
  return directory;
}

it('switches and rolls back one running renderer while preserving both answering sessions and old files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-release-test-'));
  const root = path.join(tmp, 'runtime');
  const command = async (name, ...args) => {
    const { stdout } = await run(process.execPath, [cli, name, '--root', root, ...args]);
    return JSON.parse(stdout);
  };
  let server;
  try {
    for (const commit of [first, second]) {
      await command('stage', '--artifact', fixture(path.join(tmp, commit), commit));
    }
    await command('init', '--release', first);
    vi.stubEnv('KRYPTON_UI_RELEASE_DIR', root);
    vi.stubEnv('DEV', '');
    vi.stubEnv('HYDRO_CLI', '');
    const { apply } = await import('../index');
    let handleAssets;
    let render;
    await apply({ server: {
      addCaptureRoute: (_prefix, handler) => { handleAssets = handler; },
      registerRenderer: (_name, renderer) => { render = renderer.render; },
    } });
    const app = new Koa({ keys: ['local-release-test'] });
    let failSecond = false;
    let checkingSessionRelease;
    let origin;
    const beginAt = new Date(Date.now() - 60_000).toISOString();
    const endAt = new Date(Date.now() + 60_000).toISOString();
    app.use(async (context) => {
      if (context.path.startsWith(release.prefix)) {
        await handleAssets(context);
        return;
      }
      if (context.path === '/' && failSecond && release.readState(root).current === second) {
        const reply = await fetch(`${origin}/exam-mode/${tid}`, { headers: { 'X-Test-Session': 'checking-session' } });
        checkingSessionRelease = reply.headers.get(release.releaseHeader);
        await reply.text();
        context.status = 503;
        return;
      }
      const set = context.path !== '/';
      const template = !set ? 'homepage.html' : context.path.startsWith('/paper/') ? 'exam_paper.html' : 'set_workspace.html';
      const args = set ? { tdoc: { docId: tid, domainId: 'system', beginAt, endAt } } : {};
      const session = context.get('X-Test-Session');
      const user = { _id: session ? 2 : 0, hasPerm: () => false, hasPriv: () => false };
      const handler = { context, user, session: { _id: session }, response: { addHeader: context.set.bind(context) } };
      context.body = await render(template, args, { handler, UserContext: user, url: () => '/' });
    });
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = `http://127.0.0.1:${server.address().port}`;
    const onSite = (name, ...args) => command(name, '--origin', origin, ...args);
    const answering = async (route, session, cookie = '') => {
      const res = await fetch(`${origin}${route}/${tid}`, { headers: { 'X-Test-Session': session, Cookie: cookie } });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('assets/index.js');
      return {
        commit: res.headers.get(release.releaseHeader),
        cookie: res.headers.getSetCookie().map((item) => item.split(';', 1)[0]).join('; '),
      };
    };
    await onSite('verify');
    const old = await answering('/exam-mode', 'old-session');
    expect(old.commit).toBe(first);
    expect(old.cookie).toContain('krypton-ui-');

    failSecond = true;
    await expect(onSite('publish', '--release', second)).rejects.toThrow('Restored the selector');
    expect(checkingSessionRelease).toBe(first);
    expect(await onSite('status')).toMatchObject({ served: first, lastFailure: { commit: second } });
    failSecond = false;
    const receipt = await onSite('publish', '--release', second);
    expect(receipt).toMatchObject({ served: second, previous: first });
    expect(await onSite('status')).toMatchObject({ current: second, verifiedAt: receipt.verifiedAt, artifactSha256: receipt.artifactSha256 });
    expect((await answering('/paper', 'old-session', old.cookie)).commit).toBe(first);
    const fresh = await answering('/exam-mode', 'new-session', old.cookie);
    expect(fresh.commit).toBe(second);

    const lazy = await fetch(`${origin}${release.prefix}${first}/assets/chunk.js`);
    expect(await lazy.text()).toContain(first);
    expect(lazy.headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${origin}${release.prefix}${first}/manifest.json`)).status).toBe(404);
    const decoder = await fetch(`${origin}${release.prefix}${second}/wasm/decoder.wasm`, { method: 'HEAD' });
    expect(decoder.headers.get('content-type')).toBe('application/wasm');

    await onSite('rollback');
    expect(await onSite('status')).toMatchObject({ served: first, previous: second });
    expect((await answering('/paper', 'new-session', fresh.cookie)).commit).toBe(second);
    expect((await answering('/exam-mode', 'fresh-session')).commit).toBe(first);
  } finally {
    vi.unstubAllEnvs();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 30000);

function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

it('precompresses release assets, rejects orphan/tampered sidecars, and negotiates br/gzip/etag', async () => {
  release.clearCaches();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-precompress-test-'));
  const bigJs = Array.from({ length: 120 }, (_, i) => `export const value_${i} = "repeating compressible payload ${i}";`).join('\n');
  const root = path.join(tmp, 'runtime');
  const dir = release.releaseDirectory(root, first);
  let server;
  try {
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'cmaps'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'standard_fonts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'wasm'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets/index.js'), bigJs);
    fs.writeFileSync(path.join(dir, 'assets/tiny.js'), 'export default 1;');
    fs.writeFileSync(path.join(dir, 'assets/font.woff2'), 'wOF2'.padEnd(2048, 'A'));
    fs.writeFileSync(path.join(dir, 'cmaps/map.bcmap'), 'cmap '.repeat(400));
    fs.writeFileSync(path.join(dir, 'standard_fonts/font.pfb'), 'font '.repeat(400));
    fs.writeFileSync(path.join(dir, 'wasm/decoder.wasm'), 'wasm '.repeat(400));
    fs.writeFileSync(path.join(dir, 'index.html'), `<script type="module" src="${release.prefix}${first}/assets/index.js"></script>`);
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({
        'index.html': { file: 'assets/index.js', isEntry: true, dynamicImports: ['tiny'] },
        tiny: { file: 'assets/tiny.js', isDynamicEntry: true },
      }),
    );

    const summary = release.precompressArtifact(dir);
    expect(summary.brFiles).toBeGreaterThanOrEqual(4);
    expect(summary.gzFiles).toBeGreaterThanOrEqual(4);
    expect(fs.existsSync(path.join(dir, 'assets/index.js.br'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'assets/index.js.gz'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'assets/tiny.js.br'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'assets/font.woff2.br'))).toBe(false);

    const meta = { schema: 1, commit: first, backendCommit: first };
    const { artifactSha256 } = release.verifyArtifact(dir, meta);
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ ...meta, artifactSha256 }));

    // Tampered .br sidecar fails checksum verification
    const brPath = path.join(dir, 'assets/index.js.br');
    const savedBr = fs.readFileSync(brPath);
    fs.writeFileSync(brPath, Buffer.concat([savedBr, Buffer.from('tamper')]));
    expect(() => release.verifyArtifact(dir, { ...meta, artifactSha256 })).toThrow('checksum mismatch');
    fs.writeFileSync(brPath, savedBr);

    // Orphan compressed sidecar is rejected
    const orphanGz = path.join(dir, 'assets/orphan.js.gz');
    fs.writeFileSync(orphanGz, zlib.gzipSync('orphan'));
    expect(() => release.verifyArtifact(dir, meta)).toThrow('Orphan compressed UINext asset');
    fs.unlinkSync(orphanGz);

    // Serve with encoding negotiation + ETag 304
    const app = new Koa();
    app.use(release.serveRelease(root));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = `${origin}${release.prefix}${first}/assets/index.js`;

    const brRes = await rawGet(url, { 'Accept-Encoding': 'gzip, br' });
    expect(brRes.status).toBe(200);
    expect(brRes.headers['content-encoding']).toBe('br');
    expect(brRes.headers['content-type']).toMatch(/javascript/);
    expect(brRes.headers.vary).toBe('Accept-Encoding');
    expect(brRes.headers[release.releaseHeader.toLowerCase()]).toBe(first);
    expect(zlib.brotliDecompressSync(brRes.body).toString('utf8')).toBe(bigJs);

    const etag = brRes.headers.etag;
    expect(etag).toBeTruthy();
    const notModified = await rawGet(url, { 'Accept-Encoding': 'gzip, br', 'If-None-Match': etag });
    expect(notModified.status).toBe(304);

    const gzRes = await rawGet(url, { 'Accept-Encoding': 'gzip' });
    expect(gzRes.status).toBe(200);
    expect(gzRes.headers['content-encoding']).toBe('gzip');
    expect(zlib.gunzipSync(gzRes.body).toString('utf8')).toBe(bigJs);

    const idRes = await rawGet(url, { 'Accept-Encoding': 'br;q=0, gzip;q=0' });
    expect(idRes.status).toBe(200);
    expect(idRes.headers['content-encoding']).toBeUndefined();
    expect(idRes.body.toString('utf8')).toBe(bigJs);

    expect((await fetch(url, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${origin}${release.prefix}${first}/manifest.json`)).status).toBe(404);
  } finally {
    release.clearCaches();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('invalidates cached state immediately on rewrite, atomic rename, or deletion, and escapes scripts identically', async () => {
  release.clearCaches();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-state-cache-'));
  try {
    const active = path.join(tmp, 'active.json');
    const makeState = (current, verifiedAt) => ({
      schema: 1,
      backendCommit: first,
      current,
      previous: null,
      switchedAt: '2026-12-11T00:00:00.000Z',
      verifiedAt,
    });
    fs.writeFileSync(active, JSON.stringify(makeState(first, null)));
    expect(release.readState(tmp).current).toBe(first);
    expect(release.readState(tmp).verifiedAt).toBeNull();

    // Atomic replacement (temp + rename, different inode)
    const staging = path.join(tmp, 'active.next.json');
    fs.writeFileSync(staging, JSON.stringify(makeState(second, '2026-12-11T00:01:00.000Z')));
    fs.renameSync(staging, active);
    expect(release.readState(tmp).current).toBe(second);
    expect(release.readState(tmp).verifiedAt).toBe('2026-12-11T00:01:00.000Z');

    // In-place overwrite with different size/mtime
    fs.writeFileSync(active, JSON.stringify(makeState(first, null), null, 2));
    expect(release.readState(tmp).current).toBe(first);

    // Deletion fails closed instead of returning stale cache
    fs.unlinkSync(active);
    expect(() => release.readState(tmp)).toThrow();

    const { escapeForScript } = await import('../index');
    const sample = { html: '</script><tag attr="a&b">', line: 'x\u2028y\u2029z' };
    const legacy = JSON.stringify(sample)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
    expect(escapeForScript(sample)).toBe(legacy);
  } finally {
    release.clearCaches();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('toggles manual maintenance mode cleanly and reports flag and 503.html presence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-maintenance-cli-'));
  const maintCmd = async (...args) => {
    const { stdout } = await run(process.execPath, [cli, 'maintenance', ...args, '--maintenance-dir', tmp]);
    return JSON.parse(stdout);
  };
  try {
    const initial = await maintCmd('status');
    expect(initial.enabled).toBe(false);
    expect(initial.htmlPresent).toBe(false);
    expect(initial.enabledAt).toBeNull();

    fs.writeFileSync(path.join(tmp, '503.html'), '<html>maintenance</html>');
    const enabled = await maintCmd('on', '--reason', '重启测试');
    expect(enabled.enabled).toBe(true);
    expect(enabled.htmlPresent).toBe(true);
    expect(enabled.reason).toBe('重启测试');
    expect(typeof enabled.enabledAt).toBe('string');
    expect(fs.existsSync(path.join(tmp, 'enabled'))).toBe(true);

    const statusOn = await maintCmd('status');
    expect(statusOn.enabled).toBe(true);
    expect(statusOn.reason).toBe('重启测试');

    const disabled = await maintCmd('off');
    expect(disabled.enabled).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'enabled'))).toBe(false);

    // Idempotent second off
    const disabledAgain = await maintCmd('off');
    expect(disabledAgain.enabled).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
