import { createElement } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ObjectiveAnswerPanel, type ObjectiveClientQuestion } from '@/components/objective-answer-panel';
import { MultiChoiceRenderer, SingleChoiceRenderer } from '@/components/objective-inputs';
import { markdownBlocks } from '@/lib/markdown-blocks';
import { expectExplicitButtonVariants, expectGateClean, readSource } from '../helpers.ts';

const PANEL = 'src/components/objective-answer-panel.tsx';
const LANE_FILES = ['src/components/objective-inputs.tsx', PANEL];

describe('e03 shared objective inputs and answer panel', () => {
  it('门禁零违规，按钮显式写 variant', () => {
    expectGateClean(LANE_FILES);
    expectExplicitButtonVariants(LANE_FILES);
  });

  it('单选保留独立的组名并突出当前答案', () => {
    const onChange = vi.fn();
    const view = render(createElement(SingleChoiceRenderer, { options: ['第一项', '第二项'], name: 'q-1', value: 'A', onChange }));
    const selected = view.getByRole('radio', { checked: true });
    expect(selected).toHaveAttribute('name', 'q-1');
    expect(selected.closest('label')).toHaveClass('bg-brand-soft', 'border-brand');
    fireEvent.click(view.getByRole('radio', { checked: false }));
    expect(onChange).toHaveBeenCalledWith('B');
  });

  it('多选突出已选项并按选项顺序提交，禁用时不能改选', () => {
    const onChange = vi.fn();
    const props = { options: ['第一项', '第二项'], value: ['B'], onChange };
    const view = render(createElement(MultiChoiceRenderer, props));
    expect(view.getByRole('checkbox', { checked: true }).closest('label')).toHaveClass('bg-brand-soft', 'border-brand');
    fireEvent.click(view.getByRole('checkbox', { checked: false }));
    expect(onChange).toHaveBeenCalledWith(['A', 'B']);
    view.rerender(createElement(MultiChoiceRenderer, { ...props, disabled: true }));
    const disabled = view.getByRole('checkbox', { checked: true });
    expect(disabled).toBeDisabled();
    expect(disabled.closest('label')).toHaveClass('opacity-45');
  });

  it.each(['single', 'multi'])('选项图片与 Word 使用相同的附件地址，点击图片可作答 (%s)', (kind) => {
    const onChange = vi.fn();
    const src = `/d/class/p/7/file/a%281%29.png?tid=final&issued=1&paperVersion=${'b'.repeat(64)}`;
    const options = [
      String.raw`![原图](${src} "图 \"A\"")`,
      `右图 <img src='${src}#b' alt='对比图'>`,
      'x < y && i++',
    ];
    const view = render(kind === 'single'
      ? createElement(SingleChoiceRenderer, { options, name: 'q-image', value: null, onChange })
      : createElement(MultiChoiceRenderer, { options, value: ['A'], onChange }));
    const images = view.getAllByRole('img');
    expect(images.map((image) => [image.getAttribute('src'), image.getAttribute('alt')])).toEqual([
      [src, '原图'], [`${src}#b`, '对比图'],
    ]);
    expect(options.flatMap(markdownBlocks).filter((block) => block.kind === 'image').map((image) => image.url))
      .toEqual([src, `${src}#b`]);
    expect(view.getByText('x < y && i++')).toBeTruthy();
    fireEvent.click(view.getByAltText('对比图'));
    expect(onChange).toHaveBeenCalledWith(kind === 'single' ? 'B' : ['A', 'B']);
  });

  it('客观题面板保留 name、提交和本机自动保存', () => {
    const src = readSource(PANEL);
    expect(src).toMatch(/name=\{`objective-\$\{q\.key \|\| idx\}`\}/);
    expect(src).toContain("lang: '_'");
    expect(src).toContain('window.localStorage.getItem(storageKey)');
    expect(src).toContain('window.localStorage.setItem(storageKey, JSON.stringify(next))');
  });

  it('只读预览不能清空，也不能编辑填空', () => {
    const question: ObjectiveClientQuestion = { key: '1', kind: 'blank', score: 5 };
    const view = render(createElement(ObjectiveAnswerPanel, {
      questions: [question],
      submitUrl: '/p/1/submit',
      storageKey: 'e03-preview-blank',
      signedIn: true,
      previewOnly: true,
    }));
    const clear = view.getByRole('button', { name: '清空' });
    const blank = view.getByPlaceholderText('在此输入你的答案');
    expect(clear).toBeDisabled();
    expect(blank).toBeDisabled();
  });

  it('只读客观题画出选项，不提供提交', () => {
    const view = render(createElement(ObjectiveAnswerPanel, {
      questions: [{ key: 'main', kind: 'single', score: 100, choices: ['花括号', '圆括号', '方括号', '尖括号'] }],
      submitUrl: '/p/1/submit',
      storageKey: 'e03-readonly-choice',
      signedIn: true,
      previewOnly: false,
      readOnly: true,
    }));
    expect(view.getByText('花括号')).toBeTruthy();
    expect(view.getByText('只能查看，不能提交。')).toBeTruthy();
    expect(view.queryByRole('button', { name: '提交答案' })).toBeNull();
    expect(view.queryByRole('button', { name: '清空' })).toBeNull();
    expect(view.queryByText('第 main 题')).toBeNull();
  });
});
