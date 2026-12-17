import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Compartment } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CollectHomeBlock } from '../src/components/collect-home-block';
import { CollectPendingBadge } from '../src/components/collect-pending-badge';
import { getLangEntry as reexportedGetLangEntry, KryptonIDE, kryptonEditorTheme } from '../src/components/krypton-ide';
import { MarkdownView } from '../src/components/markdown-renderer';
import { ProgrammingStatementView } from '../src/components/programming-statement';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { HIGHLIGHT_LANGUAGES } from '../src/lib/hljs-languages';
import { getLangEntry } from '../src/lib/ide-langs';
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

  it('keeps KryptonIDE CodeMirror extensions stable across inline onValueChange closure updates', async () => {
    const reconfigureSpy = vi.spyOn(Compartment.prototype, 'reconfigure');
    const view = render(
      <KryptonIDE
        langs={['cc.cc17']}
        defaultLang="cc.cc17"
        defaultCode="int main() {}"
        onValueChange={() => {}}
      />,
    );
    await waitFor(() => expect(reconfigureSpy).toHaveBeenCalled());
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

  it('splits lightweight IDE language metadata from CodeMirror and lazy-loads grammars and IDE consumers', async () => {
    const pkgRoot = resolve(import.meta.dirname, '..');
    const readSrc = (rel: string) => readFileSync(resolve(pkgRoot, rel), 'utf8');

    const ideLangsSrc = readSrc('src/lib/ide-langs.ts');
    expect(ideLangsSrc).not.toContain('@codemirror/');
    expect(reexportedGetLangEntry).toBe(getLangEntry);
    expect(typeof kryptonEditorTheme).toBe('function');
    expect(getLangEntry('cc.cc14o2')).toEqual({ label: 'C++14 (O2)', grammar: 'cpp' });
    expect(getLangEntry('py3')).toEqual({ label: 'Python 3', grammar: 'python' });
    expect(getLangEntry('unknown.lang')).toEqual({ label: 'unknown.lang', grammar: 'plain' });

    const ideSrc = readSrc('src/components/krypton-ide.tsx');
    expect(ideSrc).not.toMatch(/^import [^\n]+ from ['"]@codemirror\/lang-/m);
    expect(ideSrc).toContain("import('@codemirror/lang-cpp')");
    expect(ideSrc).toContain("import('@codemirror/lang-python')");

    for (const consumer of [
      'src/pages/problem-detail.tsx',
      'src/pages/records.tsx',
      'src/components/problem-testdata-file-dialog.tsx',
    ]) {
      const src = readSrc(consumer);
      expect(src, consumer).not.toMatch(/^import [^\n]+ from ['"]@\/components\/krypton-ide['"]/m);
      expect(src, consumer).toContain("import('@/components/krypton-ide')");
    }

    const reconfigureSpy = vi.spyOn(Compartment.prototype, 'reconfigure');
    render(
      <KryptonIDE
        langs={['cc.cc17', 'py3', 'pas']}
        defaultLang="cc.cc17"
        defaultCode="print(1)"
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^C\+\+17$/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Python 3.*py3/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Python 3$/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Pascal.*pas/ }));
    });
    await waitFor(() => expect(reconfigureSpy).toHaveBeenCalled());
    expect(screen.getAllByText('Pascal').length).toBeGreaterThan(0);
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

  it('caches KryptonIDE typography EditorView.theme modules across remounts and repeated font-size toggles', () => {
    // Warm the default theme cache once before asserting zero additional StyleModule allocations.
    const warm = render(
      <KryptonIDE
        mode="readonly"
        teamReadOnlyView
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        minHeight={120}
      />,
    );
    warm.unmount();

    const themeSpy = vi.spyOn(EditorView, 'theme');
    const styleCountAfterWarm = document.head.querySelectorAll('style').length;

    // Repeated mount/unmount with the same normalized typography reuses cached themes.
    for (let i = 0; i < 4; i++) {
      const view = render(
        <KryptonIDE
          mode="readonly"
          teamReadOnlyView
          langs={['cc.cc17']}
          defaultCode={`int main() { return ${i}; }`}
          minHeight={120}
        />,
      );
      view.unmount();
    }
    expect(themeSpy).not.toHaveBeenCalled();
    expect(document.head.querySelectorAll('style').length).toBe(styleCountAfterWarm);

    // Toggling font size up and back down allocates at most once per unseen size, never repeatedly.
    const toggleView = render(
      <KryptonIDE
        mode="readonly"
        teamReadOnlyView
        langs={['cc.cc17']}
        defaultCode="int main() { return 0; }"
        minHeight={120}
      />,
    );
    const zoomIn = screen.getByRole('button', { name: '放大只读代码字号' });
    const zoomOut = screen.getByRole('button', { name: '缩小只读代码字号' });

    fireEvent.click(zoomIn); // 14 -> 15 (allocates at most once)
    const callsAfterFirstZoomIn = themeSpy.mock.calls.length;
    const styleCountAfterFirstZoomIn = document.head.querySelectorAll('style').length;
    expect(callsAfterFirstZoomIn).toBeLessThanOrEqual(1);

    fireEvent.click(zoomOut); // 15 -> 14 (cached)
    fireEvent.click(zoomIn); // 14 -> 15 (cached)
    fireEvent.click(zoomOut); // 15 -> 14 (cached)
    fireEvent.click(zoomIn); // 14 -> 15 (cached)
    fireEvent.click(zoomOut); // 15 -> 14 (cached)

    expect(themeSpy).toHaveBeenCalledTimes(callsAfterFirstZoomIn);
    expect(document.head.querySelectorAll('style').length).toBe(styleCountAfterFirstZoomIn);
    toggleView.unmount();
  });
});
