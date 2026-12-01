// @vitest-environment node
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
