import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownEditor, type ContentValue } from '../src/components/markdown-renderer';
import { emptyProgrammingStatement, ProgrammingStatementEditor } from '../src/components/programming-statement';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import { AdminAnnounceEditorPage } from '../src/pages/announcement/admin-editor';

function ControlledEditorHarness({ initial }: { initial: ContentValue }) {
  const [value, setValue] = useState<ContentValue>(initial);
  return (
    <div>
      <MarkdownEditor value={value} onChange={setValue} antiAiPath="content" />
      <button type="button" onClick={() => setValue('外部替换后的正文')}>
        外部替换
      </button>
      <output aria-label="parent-value">{typeof value === 'string' ? value : JSON.stringify(value)}</output>
    </div>
  );
}

function StatementHarness() {
  const [statement, setStatement] = useState(() => {
    const initial = emptyProgrammingStatement();
    initial.description = { state: 'present', content: '初始题面描述' };
    return initial;
  });
  return (
    <ProgrammingStatementEditor
      value={statement}
      onChange={setStatement}
      problemUrl="/p/P1000"
    />
  );
}

function announceBootstrap(content = '初始公告内容'): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-12-17T00:00:00.000Z',
    user: {
      id: 7,
      name: 'admin',
      mail: 'admin@example.test',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'root',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: {} as KryptonBootstrap['urls'],
    udict: {},
    page: {
      templateName: 'admin_announce_edit.html',
      data: {
        doc: {
          _id: 'ann-1',
          scope: 'domain',
          domainId: 'system',
          owner: 7,
          title: '原公告标题',
          content,
          category: 'announcement',
          hidden: false,
          pin: false,
          sortOrder: 0,
          publishAt: '2026-12-17T08:00:00.000Z',
          unpublishAt: null,
          views: 0,
          createdAt: '2026-12-17T08:00:00.000Z',
          updatedAt: '2026-12-17T08:00:00.000Z',
        },
        categories: [{ _id: 'cat-1', key: 'announcement', name: '公告', color: 'blue', order: 0, hidden: false, builtin: true }],
        canEditGlobal: true,
      },
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('markdownEditor debounce and preview stabilization (PERF-017)', () => {
  it('preserves the 150ms preview debounce in a controlled parent and still syncs external replacements immediately', () => {
    vi.useFakeTimers();
    const { container } = render(<ControlledEditorHarness initial="初始正文" />);
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    const prose = () => container.querySelector('.krypton-prose')?.textContent ?? '';

    expect(prose()).toContain('初始正文');

    fireEvent.change(editor, { target: { value: '第一下按键' } });
    act(() => {
      vi.advanceTimersByTime(60);
    });
    fireEvent.change(editor, { target: { value: '第二下按键' } });
    act(() => {
      vi.advanceTimersByTime(60);
    });
    fireEvent.change(editor, { target: { value: '最终防抖正文' } });

    // Parent controlled value updates immediately, while preview remains debounced.
    expect(screen.getByLabelText('parent-value')).toHaveTextContent('最终防抖正文');
    expect(prose()).toContain('初始正文');
    expect(prose()).not.toContain('最终防抖正文');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(prose()).toContain('最终防抖正文');

    // Genuine external replacement from parent still syncs immediately.
    fireEvent.click(screen.getByRole('button', { name: '外部替换' }));
    expect(editor.value).toBe('外部替换后的正文');
    expect(prose()).toContain('外部替换后的正文');
  });

  it('keeps localized JSON controlled values debounced during typing', () => {
    vi.useFakeTimers();
    const { container } = render(
      <ControlledEditorHarness initial={JSON.stringify({ zh: '中文初始', en: 'English initial' })} />,
    );
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    const prose = () => container.querySelector('.krypton-prose')?.textContent ?? '';

    expect(prose()).toContain('中文初始');

    fireEvent.change(editor, { target: { value: '中文编辑中' } });
    expect(screen.getByLabelText('parent-value')).toHaveTextContent('{"zh":"中文编辑中","en":"English initial"}');
    expect(prose()).toContain('中文初始');
    expect(prose()).not.toContain('中文编辑中');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(prose()).toContain('中文编辑中');
  });

  it('binds anti-AI student visible preview to debounced preview text', () => {
    vi.useFakeTimers();
    render(<ControlledEditorHarness initial="可见初始" />);
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;

    fireEvent.click(screen.getByRole('button', { name: '学生可见效果' }));
    const studentPreview = screen.getByLabelText('学生可见效果');
    expect(within(studentPreview).getByText('可见初始')).toBeInTheDocument();

    fireEvent.change(editor, { target: { value: '未防抖新文案' } });
    expect(within(studentPreview).getByText('可见初始')).toBeInTheDocument();
    expect(within(studentPreview).queryByText('未防抖新文案')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(within(studentPreview).getByText('未防抖新文案')).toBeInTheDocument();
  });

  it('keeps ProgrammingStatementEditor preview debounced across description edits', () => {
    vi.useFakeTimers();
    const { container } = render(<StatementHarness />);
    const editor = screen.getByPlaceholderText(/在此输入 Markdown 内容/) as HTMLTextAreaElement;
    const prose = () => container.querySelector('.krypton-prose')?.textContent ?? '';

    expect(prose()).toContain('初始题面描述');

    fireEvent.change(editor, { target: { value: '高频输入中的题面' } });
    expect(prose()).toContain('初始题面描述');
    expect(prose()).not.toContain('高频输入中的题面');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(prose()).toContain('高频输入中的题面');
  });

  it('syncs AdminAnnounceEditorPage hidden content input via ref and preserves edits across sibling state updates', async () => {
    const { container } = render(
      <BootstrapProvider bootstrap={announceBootstrap('原始公告正文')}>
        <AdminAnnounceEditorPage />
      </BootstrapProvider>,
    );

    const hiddenContent = container.querySelector<HTMLInputElement>('input[name="content"]');
    expect(hiddenContent).not.toBeNull();
    expect(hiddenContent?.value).toBe('原始公告正文');

    const editor = (await screen.findByPlaceholderText(/在此输入 Markdown 内容/)) as HTMLTextAreaElement;
    vi.useFakeTimers();
    fireEvent.change(editor, { target: { value: '编辑后的公告正文' } });
    expect(hiddenContent?.value).toBe('编辑后的公告正文');
    expect(container.querySelector('.krypton-prose')?.textContent).toContain('原始公告正文');

    // Re-rendering AdminAnnounceEditorPage via sibling field edit must keep edited content intact.
    fireEvent.change(screen.getByLabelText(/标题/), { target: { value: '更新后的标题' } });
    expect(editor.value).toBe('编辑后的公告正文');
    expect(hiddenContent?.value).toBe('编辑后的公告正文');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(container.querySelector('.krypton-prose')?.textContent).toContain('编辑后的公告正文');
  });
});
