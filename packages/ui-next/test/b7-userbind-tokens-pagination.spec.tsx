// @vitest-environment node
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { AdminUserbindTokensPage } from '../src/pages/userbind/index.tsx';

function renderTokensPage(data: Record<string, unknown>): string {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-19T00:00:00.000Z',
    user: { id: 2, name: 'root', signedIn: true, priv: 1 } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'admin_userbind_tokens.html', data },
  };
  return renderToStaticMarkup(createElement(BootstrapProvider, { bootstrap }, createElement(AdminUserbindTokensPage)));
}

function renderedHrefs(markup: string): string[] {
  return [...markup.matchAll(/\bhref="([^"]*)"/g)].map((match) => (match[1] ?? '').replaceAll('&amp;', '&'));
}

describe('perf-185 AdminUserbindTokensPage pagination', () => {
  const sampleToken = {
    _id: 'tok-1',
    kind: 'student',
    createdAt: '2026-12-01T00:00:00.000Z',
    expiresAt: null,
    used: false,
    usedBy: null,
    targetLabel: '2024001 张三',
  };

  it('renders pagination controls preserving kind and unusedOnly when pageCount > 1', () => {
    const markup = renderTokensPage({
      tokens: [sampleToken],
      kind: 'student',
      unusedOnly: true,
      page: 1,
      pageCount: 3,
      total: 120,
    });
    const hrefs = renderedHrefs(markup);
    expect(markup).toContain('共 120 条');
    expect(hrefs).toContain('/admin/userbind/tokens?kind=student&unusedOnly=1&page=2');
    expect(hrefs).toContain('/admin/userbind/tokens?kind=student&unusedOnly=1&page=3');
    expect(hrefs).toContain('/admin/userbind/tokens?unusedOnly=1');
    expect(hrefs).toContain('/admin/userbind/tokens?kind=school&unusedOnly=1');
  });

  it('renders clean page query links when no filters are active', () => {
    const markup = renderTokensPage({
      tokens: [sampleToken],
      kind: undefined,
      unusedOnly: false,
      page: 2,
      pageCount: 2,
      total: 55,
    });
    const hrefs = renderedHrefs(markup);
    expect(hrefs).toContain('/admin/userbind/tokens?page=1');
    expect(hrefs).toContain('/admin/userbind/tokens?page=2');
  });

  it('omits pagination controls when pageCount === 1', () => {
    const markup = renderTokensPage({
      tokens: [sampleToken],
      kind: 'school',
      unusedOnly: false,
      page: 1,
      pageCount: 1,
      total: 1,
    });
    expect(markup).not.toContain('aria-label="pagination"');
    expect(markup).toContain('共 1 条');
  });
});
