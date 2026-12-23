import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import MarkdownIt from 'markdown-it';
import katexPlugin from '../backendlib/markdown-it-katex';
import { Media } from '../backendlib/markdown-it-media';
import { xss } from '../backendlib/markdown-it-xss';

(globalThis as any).Hydro = (globalThis as any).Hydro || { module: {} };

function createMarkdown(pdfToolbar = false) {
  const md = new MarkdownIt({ linkify: true, html: true });
  md.use(Media, { pdfToolbar });
  return md;
}

describe('PERF-001 markdown-it-media sticky bounded regex & ReDoS immunity', () => {
  it('handles pathological unclosed media prefixes in linear time without backtracking', () => {
    const md = createMarkdown();
    const payloads = [
      '@[a'.repeat(10_000),
      '@[youtube]('.repeat(10_000),
      `${'@[youtube]('.repeat(5_000)}\n)`,
      `${'@[a'.repeat(5_000)}](${'x'.repeat(5_000)}`,
      `@[${'a'.repeat(10_000)}](https://example.com)`,
    ];
    for (const payload of payloads) {
      const start = performance.now();
      const html = md.render(payload);
      const elapsedMs = performance.now() - start;
      assert.equal(typeof html, 'string');
      assert.ok(elapsedMs < 100, `Expected linear-time render (<100ms), took ${elapsedMs.toFixed(1)}ms`);
    }
  });

  it('preserves valid youtube, pdf, url, and video embeds and inline cursor advancement', () => {
    const md = createMarkdown();

    const yt = md.render('before @[youtube](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42) after');
    assert.ok(yt.includes('src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=42"'));
    assert.ok(yt.includes('before '));
    assert.ok(yt.includes(' after'));

    const localPdf = md.render('@[pdf](./slides.pdf)');
    assert.ok(localPdf.includes('type="application/pdf"'));
    assert.ok(localPdf.includes('./slides.pdf?noDisposition=1'));

    const externalPdf = md.render('@[pdf](https://example.com/slides.pdf)');
    assert.ok(externalPdf.includes('Embedding an external PDF is no longer supported.'));
    assert.ok(externalPdf.includes('href="https://example.com/slides.pdf"'));

    const mp4 = md.render('@[url](https://cdn.example.com/clip.mp4)');
    assert.ok(mp4.includes('<video width="100%" controls>'));
    assert.ok(mp4.includes('type="video/mp4"'));

    const ogg = md.render('@[video](https://cdn.example.com/clip.ogg)');
    assert.ok(ogg.includes('<video width="100%" controls>'));
    assert.ok(ogg.includes('type="video/ogg"'));
  });

  it('rejects overlong service names, newlines, and unclosed parens cleanly', () => {
    const md = createMarkdown();
    const overlong = `@[${'a'.repeat(66)}](https://example.com/a.mp4)`;
    assert.ok(!md.render(overlong).includes('<div data-'));

    const multiline = '@[video\n](https://example.com/a.mp4)';
    assert.ok(!md.render(multiline).includes('<video'));

    const unclosed = '@[video](https://example.com/a.mp4';
    assert.ok(!md.render(unclosed).includes('<video'));

    // Nested inline slice boundary (posMax < src.length) and silent-pass rewind must stay safe.
    const nested = '*@[youtube](dQw4w9WgXcQ)* tail';
    const rendered = md.render(nested);
    assert.ok(rendered.includes('<em>'));
    assert.ok(rendered.includes('https://www.youtube.com/embed/dQw4w9WgXcQ'));
    assert.ok(rendered.includes('tail'));

    const withRewind = '[label @[youtube](dQw4w9WgXcQ) end](https://example.com) @[youtube](unclosed';
    const rewound = md.render(withRewind);
    assert.ok(rewound.includes('https://www.youtube.com/embed/dQw4w9WgXcQ'));
    assert.ok(rewound.includes('href="https://example.com"'));
  });
});

describe('PERF-012 MarkdownHandler rate limit and payload bounds', () => {
  function loadMarkdownHandler() {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const indexPath = require.resolve('../index.ts');

    class ValidationError extends Error {
      field: string;

      constructor(field: string) {
        super(`ValidationError:${field}`);
        this.name = 'ValidationError';
        this.field = field;
      }
    }

    class FakeHandler {
      response: { body?: unknown; type?: string; status?: number } = {};
      rateLimitCalls: Array<[string, number, number]> = [];
      failRateLimit = false;

      async limitRate(op: string, periodSecs: number, maxOperations: number) {
        this.rateLimitCalls.push([op, periodSecs, maxOperations]);
        if (this.failRateLimit) throw new Error('rate_limit_exceeded');
      }
    }

    const hydroojStub = {
      ContestModel: {},
      Context: class {},
      Handler: FakeHandler,
      ObjectId: class {},
      param: () => () => undefined,
      PERM: {},
      PRIV: { PRIV_EDIT_SYSTEM: 1 },
      ProblemModel: {},
      Schema: {
        object: () => ({ description: () => ({ experimental: () => ({}) }) }),
        string: () => ({ default: () => ({}) }),
        array: () => ({ default: () => ({}) }),
      },
      SystemModel: { get: () => '' },
      Types: { Boolean: 'Boolean' },
      UserModel: {},
      ValidationError,
    };

    const routes: Record<string, new () => FakeHandler & { post: (args: { text: unknown; inline?: unknown }) => Promise<void> }> = {};

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
      if (parent?.filename === indexPath) {
        if (request === 'hydrooj') return hydroojStub;
        if (request === 'schemastery-jsonschema') return { __esModule: true, default: () => ({}) };
        if (request === './backendlib/template') return { TemplateService: {} };
        if (request === './backendlib/builder') return {};
      }
      return originalLoad.call(this, request, parent, isMain);
    };

    try {
      delete require.cache[indexPath];
      const mod = require(indexPath) as typeof import('../index');
      const prevCli = process.env.HYDRO_CLI;
      delete process.env.HYDRO_CLI;
      try {
        mod.apply(
          {
            inject: () => undefined,
            Route: (name: string, _path: string, Cls: any) => {
              routes[name] = Cls;
            },
            on: () => undefined,
            plugin: () => undefined,
            server: { renderers: { next: true } },
          } as any,
          { serviceWorker: { preload: '', assets: [], domains: [] } } as any,
        );
      } finally {
        if (prevCli !== undefined) process.env.HYDRO_CLI = prevCli;
      }
    } finally {
      Module._load = originalLoad;
      delete require.cache[indexPath];
    }

    assert.ok(routes.markdown, 'markdown route must be registered');
    return { MarkdownHandler: routes.markdown, ValidationError };
  }

  it('enforces markdown_render rate limit, 64KB cap, 400 dollar cap, and Boolean(inline)', async () => {
    const { MarkdownHandler, ValidationError } = loadMarkdownHandler();

    const okBlock = new MarkdownHandler();
    await okBlock.post({ text: 'hello **world**' });
    assert.deepEqual(okBlock.rateLimitCalls, [['markdown_render', 60, 60]]);
    assert.equal(okBlock.response.status, 200);
    assert.equal(okBlock.response.type, 'text/html');
    assert.equal(okBlock.response.body, '<p>hello <strong>world</strong></p>\n');

    const okInline = new MarkdownHandler();
    await okInline.post({ text: 'hello **world**', inline: 1 });
    assert.equal(okInline.response.body, 'hello <strong>world</strong>');

    const okFalsyInline = new MarkdownHandler();
    await okFalsyInline.post({ text: 'hello', inline: '' });
    assert.equal(okFalsyInline.response.body, '<p>hello</p>\n');

    const rateLimited = new MarkdownHandler();
    rateLimited.failRateLimit = true;
    await assert.rejects(() => rateLimited.post({ text: 'hello' }), /rate_limit_exceeded/);

    const nonString = new MarkdownHandler();
    await assert.rejects(() => nonString.post({ text: 123 }), (err: unknown) => err instanceof ValidationError && err.field === 'text');

    const atCap = new MarkdownHandler();
    await atCap.post({ text: 'a'.repeat(64 * 1024) });
    assert.equal(atCap.response.status, 200);

    const overCap = new MarkdownHandler();
    await assert.rejects(
      () => overCap.post({ text: 'a'.repeat(64 * 1024 + 1) }),
      (err: unknown) => err instanceof ValidationError && err.field === 'text',
    );

    const atDollarCap = new MarkdownHandler();
    await atDollarCap.post({ text: '$'.repeat(400) });
    assert.equal(atDollarCap.response.status, 200);

    const overDollarCap = new MarkdownHandler();
    await assert.rejects(
      () => overDollarCap.post({ text: '$'.repeat(401) }),
      (err: unknown) => err instanceof ValidationError && err.field === 'text',
    );
  });
});

describe('CVE-2026-126800 markdown-it-xss class filtering & media service sanitization', () => {
  it('strips quote/attribute-injection language classes while preserving valid language-* classes', () => {
    const cleaned = xss.process('<code class=\'language-js" onmouseover="alert(1)\'>ok</code>');
    assert.ok(!cleaned.includes('onmouseover'), `unexpected onmouseover in: ${cleaned}`);
    assert.ok(!cleaned.includes('alert(1)'), `unexpected alert in: ${cleaned}`);

    const valid = xss.process('<code class="language-cpp language-c++ language-python3 typo">code</code>');
    assert.ok(valid.includes('language-cpp'));
    assert.ok(valid.includes('language-c++'));
    assert.ok(valid.includes('language-python3'));
    assert.ok(valid.includes('typo'));
  });

  it('strips non-alphanumeric characters from richmedia service names', () => {
    const md = new MarkdownIt({ linkify: true, html: true });
    md.use(Media);
    const rendered = md.render('@[foo onclick=alert(1)](https://example.com/a.mp4)');
    assert.ok(rendered.includes('<div data-fooonclickalert1>'));
    assert.ok(!rendered.includes('='));
    assert.ok(!rendered.includes('('));
  });

  it('enforces pdfUrlKind schemes, preserves #fragment before noDisposition, and escapes HTML attributes', () => {
    const md = createMarkdown();

    const dataPdf = md.render('@[pdf](data:application/pdf;base64,JVBERi0=)');
    assert.ok(dataPdf.includes('type="application/pdf"'));
    assert.ok(dataPdf.includes('value="data:application/pdf;base64,JVBERi0="'));
    assert.ok(!dataPdf.includes('noDisposition=1'));

    const filePdf = md.render('@[pdf](file:///tmp/handout.pdf)');
    assert.ok(filePdf.includes('value="file:///tmp/handout.pdf?noDisposition=1"'));

    const rootPdf = md.render('@[pdf](/static/handout.pdf)');
    assert.ok(rootPdf.includes('value="/static/handout.pdf?noDisposition=1"'));

    const fragPdf = md.render('@[pdf](./slides.pdf#page=2)');
    assert.ok(fragPdf.includes('value="./slides.pdf?noDisposition=1#page=2"'));

    const queryFragPdf = md.render('@[pdf](./slides.pdf?a=1#page=2)');
    assert.ok(queryFragPdf.includes('value="./slides.pdf?a=1&amp;noDisposition=1#page=2"'));

    const externalPdf = md.render('@[pdf](https://evil.example/a.pdf"onclick="x)');
    assert.ok(externalPdf.includes('Embedding an external PDF is no longer supported.'));
    assert.ok(externalPdf.includes('href="https://evil.example/a.pdf&quot;onclick=&quot;x"'));
    assert.ok(!externalPdf.includes('"onclick="'));

    for (const invalidUrl of [
      'javascript:x',
      '//evil.example/a.pdf',
      'data:text/html,<script>x</script>',
      'vbscript:msg',
    ]) {
      const rendered = md.render(`@[pdf](${invalidUrl})`);
      assert.ok(rendered.includes('<p>Embedding this PDF URL is not supported.</p>'));
      assert.ok(!rendered.includes('<embed'));
      assert.ok(!rendered.includes('<object'));
    }

    const vid = md.render('@[video](https://cdn.example.com/a.mp4"onerror="x)');
    assert.ok(vid.includes('src="https://cdn.example.com/a.mp4&quot;onerror=&quot;x"'));
    assert.ok(!vid.includes('"onerror="'));

    const urlOgg = md.render('@[url](https://cdn.example.com/a"autofocus="1.ogg)');
    assert.ok(urlOgg.includes('type="video/ogg"'));
    assert.ok(urlOgg.includes('src="https://cdn.example.com/a&quot;autofocus=&quot;1.ogg"'));
    assert.ok(!urlOgg.includes('"autofocus="'));

    const prezi = md.render('@[prezi](https://prezi.com/abc"onload="x)');
    assert.ok(prezi.includes('src="https://prezi.com/embed/abc&quot;onload=&quot;x/?bgcolor=ffffff&amp;lock_to_path=0'));
    assert.ok(!prezi.includes('&amp;amp;'));
    assert.ok(!prezi.includes('"onload="'));
  });

  it('creates a fresh AnsiUp instance per ansiToHtml render so unclosed ANSI state does not leak', () => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const miscPath = require.resolve('../backendlib/misc.ts');
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
      if (parent?.filename === miscPath && request === 'hydrooj') {
        return { formatSeconds: () => '', size: () => '' };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    let ansiToHtml: (str: string, whiteToBlack?: boolean) => string;
    try {
      delete require.cache[miscPath];
      ({ ansiToHtml } = require(miscPath));
    } finally {
      Module._load = originalLoad;
      delete require.cache[miscPath];
    }

    const first = ansiToHtml('\u001B[31mred without reset');
    assert.ok(first.includes('<span'));
    const second = ansiToHtml('plain second call');
    assert.equal(second, 'plain second call');
  });
});

describe('Wave 0 markdown-it-media prototype guard, youtube t= guard, and katex lastIndexOf', () => {
  it('does not crash on prototype keys in richmedia or non-numeric youtube t parameter', () => {
    const prevRichmedia = (globalThis as any).Hydro.module.richmedia;
    (globalThis as any).Hydro.module.richmedia = {
      broken: { get: 'not-a-function' },
      custom: { get: (_s: string, src: string) => `<custom-embed>${src}</custom-embed>` },
    };
    try {
      const md = createMarkdown();
      assert.ok(md.render('@[constructor](foo)').includes('<div data-constructor>foo</div>'));
      assert.ok(md.render('@[toString](bar)').includes('<div data-tostring>bar</div>'));
      assert.ok(md.render('@[valueOf](baz)').includes('<div data-valueof>baz</div>'));
      assert.ok(md.render('@[broken](qux)').includes('<div data-broken>qux</div>'));
      assert.ok(md.render('@[custom](ok)').includes('<custom-embed>ok</custom-embed>'));

      const ytNonNumericTime = md.render('@[youtube](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=abc)');
      assert.ok(ytNonNumericTime.includes('src="https://www.youtube.com/embed/dQw4w9WgXcQ"'));
      assert.ok(!ytNonNumericTime.includes('start='));
    } finally {
      (globalThis as any).Hydro.module.richmedia = prevRichmedia;
    }
  });

  it('renders multi-line katex math blocks accurately without slicing entire prefix', () => {
    const md = new MarkdownIt({ linkify: true, html: true });
    md.use(katexPlugin);

    const rendered = md.render('intro\n\n$$\nx^2 + y^2 = z^2\n$$\n\noutro');
    assert.ok(rendered.includes('katex'));
    assert.ok(rendered.includes('intro'));
    assert.ok(rendered.includes('outro'));

    const trailingSpaces = md.render('$$\na + b   \n  c + d  $$   \n');
    assert.ok(trailingSpaces.includes('katex'));

    // Verify lastIndexOf boundary semantics match slice(0, max).lastIndexOf('$$') for max in [0, 1, 2, ...]
    for (const src of ['$$', '$$a', 'a$$b', '$$x$$']) {
      for (let max = 0; max <= src.length; max += 1) {
        const expected = src.slice(0, max).lastIndexOf('$$');
        const actual = max >= 2 ? src.lastIndexOf('$$', max - 2) : -1;
        assert.equal(actual, expected, `mismatch for src=${JSON.stringify(src)} max=${max}`);
      }
    }
  });
});
