import { afterEach, describe, expect, it, vi } from 'vitest';
import { getBootstrapFromWindow } from '../src/lib/bootstrap.tsx';

vi.mock('hydrooj', () => ({
  PERM: {},
  PRIV: {},
  ProblemModel: { canBrowseProblemBank: () => false },
}));

vi.mock('@hydrooj/framework', () => ({
  serializer: (_show, handler) => (_key, value) => (
    value && typeof value === 'object' && typeof value.serialize === 'function'
      ? value.serialize(handler)
      : value
  ),
}));

describe('ssr bootstrap udict deduplication', () => {
  afterEach(() => {
    delete window.__KRYPTON_BOOTSTRAP__;
  });

  it('serializes udict only once on the wire and round-trips via getBootstrapFromWindow', async () => {
    const { buildBootstrap, escapeForScript } = await import('../index.ts');
    let serializeCount = 0;
    const userDoc = {
      _id: 42,
      uname: 'student42',
      serialize() {
        serializeCount += 1;
        return { _id: 42, uname: 'student42' };
      },
    };
    const args = {
      tid: 'exam-1',
      udict: { 42: userDoc },
    };
    const context = {
      UserContext: { _id: 2, uname: 'root', viewLang: 'zh_CN', theme: 'light' },
      handler: {
        domain: { _id: 'system', name: '主域' },
        user: { _id: 2, hasPriv: () => false, hasPerm: () => false },
      },
      url: () => '/',
    };

    const bootstrap = buildBootstrap('contest_scoreboard.html', args, context, {
      tier: 'modern',
      win7DownloadUrl: '',
      win10DownloadUrl: '',
    });

    // Caller args must not be mutated.
    expect(Object.getOwnPropertyDescriptor(args, 'udict')).not.to.equal(undefined);
    expect(args.udict).to.deep.equal({ 42: userDoc });

    // Server bootstrap keeps top-level udict and omits duplicate page.data.udict.
    expect(bootstrap.udict).to.equal(args.udict);
    expect(Object.getOwnPropertyDescriptor(bootstrap.page.data, 'udict')).to.equal(undefined);

    const scriptJson = escapeForScript(bootstrap, context.handler);
    expect(serializeCount).to.equal(1);
    expect(scriptJson.match(/"student42"/g)).to.have.lengthOf(1);

    const hydrated = JSON.parse(scriptJson);
    expect(Object.getOwnPropertyDescriptor(hydrated.page.data, 'udict')).to.equal(undefined);
    expect(hydrated.udict['42']?.uname).to.equal('student42');

    window.__KRYPTON_BOOTSTRAP__ = hydrated;
    const clientBootstrap = getBootstrapFromWindow();
    expect(clientBootstrap.page.data.tid).to.equal('exam-1');
    expect(clientBootstrap.page.data.udict).to.equal(clientBootstrap.udict);
    expect(clientBootstrap.page.data.udict?.['42']?.uname).to.equal('student42');
  });

  it('keeps args untouched when args has no udict property', async () => {
    const { buildBootstrap } = await import('../index.ts');
    const args = { tid: 'contest-only' };
    const context = {
      UserContext: { _id: 2, uname: 'root', viewLang: 'zh_CN', theme: 'light' },
      handler: {
        domain: { _id: 'system', name: '主域' },
        user: { _id: 2, hasPriv: () => false, hasPerm: () => false },
      },
      url: () => '/',
    };

    const bootstrap = buildBootstrap('contest_detail.html', args, context, {
      tier: 'modern',
      win7DownloadUrl: '',
      win10DownloadUrl: '',
    });

    expect(bootstrap.udict).to.deep.equal({});
    expect(bootstrap.page.data).to.equal(args);
  });
});
