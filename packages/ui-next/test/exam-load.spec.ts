import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { examLoadProbe } from '../exam-load';

const marker = { trace: '0182aabbccdd0099', page: 1_805_000_000_000 };
const tid = '640000000000000000000abc';

function browser(pathname = `/d/course/paper/${tid}`, search = '') {
  const requests: { url: string; options: RequestInit; report: unknown }[] = [];
  const frames: Array<() => void> = [];
  let at = 50;
  let deadline: (() => void) | undefined;
  const win = new EventTarget();
  async function fetch(url: string, options: RequestInit) {
    requests.push({ url, options, report: JSON.parse(String(options.body)) as unknown });
    return { ok: true };
  }
  const entries: Record<string, object[]> = {
    navigation: [{ type: 'reload', name: 'unreported-URL', responseStart: 32, responseEnd: 61, loadEventEnd: 72 }],
    resource: [
      { initiatorType: 'script', name: 'unreported-script', responseEnd: 100, duration: 43 },
      { initiatorType: 'link', name: 'unreported-styles', responseEnd: 95, duration: 49 },
      { initiatorType: 'fetch', name: 'unreported-data', responseEnd: 105, duration: 100 },
    ],
    paint: [{ name: 'first-contentful-paint', startTime: 112 }],
  };
  const html = examLoadProbe(marker, 'a'.repeat(40));
  runInNewContext(html.slice('<script>'.length, -'</script>'.length), {
    window: Object.assign(win, { fetch }),
    location: { pathname, search },
    performance: { now: () => at, getEntriesByType: (kind: string) => entries[kind] },
    setTimeout: (run: () => void, ms: number) => { expect(ms).toBe(10000); deadline = run; },
    clearTimeout: () => { deadline = undefined; },
    requestAnimationFrame: (run: () => void) => frames.push(run),
    fetch,
  });
  return {
    requests,
    frame: () => frames.shift()?.(),
    timeout: () => deadline?.(),
    fire: (event: string, time: number) => { at = time; win.dispatchEvent(new Event(event)); },
  };
}

describe('client workspace load probe', () => {
  it('requires a server marker and a landing path, omitting ordinary page navigations', () => {
    expect(examLoadProbe(undefined)).toBe('');
    expect(examLoadProbe({ ...marker, trace: '</script>' })).toBe('');
    expect(examLoadProbe(marker, '</script>')).toBe('');
    for (const tab of [browser('/'), browser(`/paper/${tid}`, '?section=problems'), browser(`/exam-mode/${tid}/record`)]) {
      tab.timeout();
      tab.fire('pagehide', 22);
      expect(tab.requests).toHaveLength(0);
    }
  });

  it('reports one sample only after the workspace commits and a paint opportunity passes', () => {
    const tab = browser();
    tab.fire('krypton:entry', 100);
    tab.fire('krypton:workspace', 149);
    tab.fire('krypton:workspace', 155);
    tab.frame();
    expect(tab.requests).toHaveLength(0);
    tab.frame();
    tab.timeout();
    tab.fire('pagehide', 550);
    expect(tab.requests).toHaveLength(1);
    expect(tab.requests[0].url).toBe(`/d/course/exam-mode/${tid}`);
    expect(tab.requests[0].options).toMatchObject({ method: 'POST', keepalive: true, mode: 'same-origin', referrerPolicy: 'origin' });
    expect(tab.requests[0].report).toEqual({
      ...marker, phase: 'visible', navigation: 'reload', release: 'a'.repeat(40),
      redirect: null, request: null, response: 32, received: 61, probe: 50, entry: 100, load: 72,
      assetMax: 49, assetEnd: 100, assetErrors: 0, contentPaint: 112, workspace: 149, elapsed: 155,
    });
    expect(tab.requests[0].options.body).not.toContain('unreported');
  });

  it('distinguishes an unfinished load from leaving before a module runs', () => {
    const tab = browser(`/exam-mode/${tid}`);
    tab.timeout();
    tab.fire('pagehide', 20_000);
    tab.fire('krypton:workspace', 24_000);
    tab.frame();
    tab.frame();
    expect(tab.requests).toHaveLength(2);
    expect(tab.requests[0].url).toBe(`/exam-mode/${tid}`);
    expect(tab.requests[0].report).toMatchObject({ phase: 'waiting', entry: null, workspace: null });
    expect(tab.requests[1].report).toMatchObject({ phase: 'left', elapsed: 20_000, entry: null, workspace: null });
  });
});
