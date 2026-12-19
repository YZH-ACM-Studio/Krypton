import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, render } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  StructuredRegionAuthorEditor,
  type AuthorLineRange,
  type AuthorLineSelection,
} from '../src/components/structured-region-author-editor';
import { markOverlappingStructuredLineRangesInvalid } from '../src/lib/structured-code-ranges';

describe('perf-019 StructuredRegionAuthorEditor incremental CodeMirror updates', () => {
  it('shifts ranges on Enter without recreating EditorView and preserves history() undo', () => {
    const observedRanges: AuthorLineRange[][] = [];
    const observedSelections: Array<AuthorLineSelection | null> = [];

    function Harness({
      initialRanges,
      lang = 'cc.cc17',
      readOnly = false,
      externalRanges,
    }: {
      initialRanges: AuthorLineRange[];
      lang?: string;
      readOnly?: boolean;
      externalRanges?: AuthorLineRange[];
    }) {
      const [source, setSource] = useState('int a = 1;\nint b = 2;\nint c = 3;');
      const [ranges, setRanges] = useState<AuthorLineRange[]>(initialRanges);
      const effectiveRanges = externalRanges ?? ranges;
      return (
        <StructuredRegionAuthorEditor
          lang={lang}
          source={source}
          ranges={effectiveRanges}
          readOnly={readOnly}
          onSourceChange={(nextSource, mapped) => {
            setSource(nextSource);
            const next = markOverlappingStructuredLineRangesInvalid(mapped, mapped);
            observedRanges.push(next);
            setRanges(next);
          }}
          onSelectionChange={(sel) => observedSelections.push(sel)}
        />
      );
    }

    const initialRanges: AuthorLineRange[] = [{ key: 'ans-1', startLine: 1, endLine: 2, state: 'answer' }];
    const { container, rerender } = render(<Harness initialRanges={initialRanges} />);

    const initialEditorDom = container.querySelector('.cm-editor') as HTMLElement | null;
    expect(initialEditorDom).not.toBeNull();
    const view = EditorView.findFromDOM(initialEditorDom!);
    expect(view).not.toBeNull();

    // Verify initial gutter marker and line decoration.
    expect(container.querySelectorAll('.krypton-structured-line-answer')).toHaveLength(1);
    expect(initialEditorDom!.textContent).toContain('答 2');

    // Insert a newline at the start of line 1 (simulating pressing Enter before the answer range).
    act(() => {
      view!.dispatch({ changes: { from: 0, insert: '\n' }, selection: { anchor: 1 } });
    });

    // Exact same .cm-editor DOM node and EditorView instance survive!
    expect(container.querySelector('.cm-editor')).toBe(initialEditorDom);
    expect(EditorView.findFromDOM(container.querySelector('.cm-editor') as HTMLElement)).toBe(view);
    expect(view!.state.selection.main.head).toBe(1);
    expect(observedRanges[observedRanges.length - 1]).toEqual([
      { key: 'ans-1', startLine: 2, endLine: 3, state: 'answer', invalid: false },
    ]);
    expect(container.querySelectorAll('.krypton-structured-line-answer')).toHaveLength(1);
    expect(initialEditorDom!.textContent).toContain('答 3');

    // Two rapid consecutive edits before React commits shift the range accurately without drift.
    act(() => {
      view!.dispatch({ changes: { from: 0, insert: '// header\n' } });
      view!.dispatch({ changes: { from: 0, insert: '// top\n' } });
    });
    expect(container.querySelector('.cm-editor')).toBe(initialEditorDom);
    expect(observedRanges[observedRanges.length - 1]).toEqual([
      { key: 'ans-1', startLine: 4, endLine: 5, state: 'answer', invalid: false },
    ]);

    // history() undo stack is preserved and reverses the edits cleanly.
    act(() => {
      expect(undo(view!)).toBe(true);
    });
    expect(container.querySelector('.cm-editor')).toBe(initialEditorDom);
    expect(view!.state.doc.toString()).not.toContain('// top');

    // Updating ranges prop directly (without changing source) refreshes decorations & gutter in place.
    rerender(
      <Harness
        initialRanges={initialRanges}
        externalRanges={[{ key: 'pub-1', startLine: 0, endLine: 1, state: 'public' }]}
        lang="py.py3"
        readOnly
      />,
    );
    expect(container.querySelector('.cm-editor')).toBe(initialEditorDom);
    expect(container.querySelectorAll('.krypton-structured-line-public')).toHaveLength(1);
    expect(initialEditorDom!.textContent).toContain('公 1');
    expect(container.querySelector('.cm-content')).toHaveAttribute('aria-readonly', 'true');
  });
});
