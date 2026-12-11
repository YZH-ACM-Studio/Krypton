import { Compartment } from '@codemirror/state';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectHomeBlock } from '../src/components/collect-home-block';
import { CollectPendingBadge } from '../src/components/collect-pending-badge';
import { KryptonIDE } from '../src/components/krypton-ide';
import { MarkdownView } from '../src/components/markdown-renderer';
import { ProgrammingStatementView } from '../src/components/programming-statement';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { HIGHLIGHT_LANGUAGES } from '../src/lib/hljs-languages';
import { PageResolver, preloadTemplate } from '../src/pages/resolver';

function makeBootstrap(templateName: string, data: unknown = {}): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh-CN',
    theme: 'light',
    generatedAt: '2026-12-11T02:00:00.000Z',
    user: {
      id: 4,
      name: 'tester',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'default',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/', ranking: '/ranking' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
}

describe('frontend performance guards', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps KryptonIDE CodeMirror extensions stable across inline onValueChange closure updates', () => {
    const reconfigureSpy = vi.spyOn(Compartment.prototype, 'reconfigure');
    const view = render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultLang="cc.cc17"
        defaultCode="int main() {}"
        onValueChange={() => {}}
      />,
    );
    reconfigureSpy.mockClear();

    view.rerender(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultLang="cc.cc17"
        defaultCode="int main() {}"
        onValueChange={() => {}}
      />,
    );
    expect(reconfigureSpy).not.toHaveBeenCalled();
  });

  it('memoizes heavy Markdown/statement views and uses curated OJ highlight languages', () => {
    expect(Reflect.get(MarkdownView, '$$typeof')).toBe(Symbol.for('react.memo'));
    expect(Reflect.get(ProgrammingStatementView, '$$typeof')).toBe(Symbol.for('react.memo'));
    expect(HIGHLIGHT_LANGUAGES).toHaveProperty('cpp');
    expect(HIGHLIGHT_LANGUAGES).toHaveProperty('python');
    expect(HIGHLIGHT_LANGUAGES).not.toHaveProperty('vbnet');

    const md = ['```cpp', 'int main() { return 0; }', '```'].join('\n');
    const { container } = render(<MarkdownView content={md} />);
    expect(container.querySelector('code.hljs.language-cpp')).not.toBeNull();
  });

  it('coalesces simultaneous /api/collect/pending requests without caching across settled mounts', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      count: 1,
      docs: [{ _id: 'c1', title: '实验报告', dueAt: '2026-12-20T12:00:00.000Z' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const first = render(
      <>
        <CollectPendingBadge />
        <CollectHomeBlock />
      </>,
    );
    expect(await screen.findByText('实验报告')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    first.unmount();
    render(<CollectPendingBadge />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('preloads and renders lazy routes via PageResolver', async () => {
    preloadTemplate('error.html');
    render(
      <BootstrapProvider bootstrap={makeBootstrap('error.html', { code: 404 })}>
        <PageResolver />
      </BootstrapProvider>,
    );
    expect(await screen.findByText('404')).toBeInTheDocument();
  });
});
