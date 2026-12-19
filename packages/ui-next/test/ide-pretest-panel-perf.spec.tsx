import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IdePretestPanel,
  MAX_DIFF_ROWS,
  PretestResultInline,
  useIdePretest,
  type IdePretestOptions,
} from '../src/components/ide-pretest-panel';

function makeLines(prefix: string, count: number): string {
  const lines: string[] = [];
  for (let i = 1; i <= count; i++) lines.push(`${prefix}-${i}`);
  return lines.join('\n');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('perf-015 IdePretestPanel diff capping and rAF drag-only resizing', () => {
  it('caps large diff output to MAX_DIFF_ROWS with incremental/full expansion and resets when outputs change', () => {
    const actualA = makeLines('actualA', 1500);
    const expectedA = makeLines('expectedA', 1500);
    // Every line differs: 1500 del + 1500 add = 3000 total diff rows.
    const { container, rerender } = render(
      <PretestResultInline
        result={{ status: 1, stdout: actualA, time: 12, memory: 256 }}
        expectedOutput={expectedA}
        hasExpected
        activeResultTab="diff"
        onResultTabChange={() => undefined}
      />,
    );

    const diffRows = () => container.querySelectorAll('.bg-danger-soft.text-danger-fg, .bg-success-soft.text-success-fg');
    expect(diffRows().length).toBe(MAX_DIFF_ROWS);
    expect(screen.getByText(`已省略 2500 行差异（当前显示前 ${MAX_DIFF_ROWS} / 3000 行）`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: `再显示 ${MAX_DIFF_ROWS} 行` }));
    expect(diffRows().length).toBe(MAX_DIFF_ROWS * 2);
    expect(screen.getByText(`已省略 2000 行差异（当前显示前 ${MAX_DIFF_ROWS * 2} / 3000 行）`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '显示全部 3000 行' }));
    expect(diffRows().length).toBe(3000);
    expect(screen.queryByText(/已省略/)).toBeNull();

    // Changing expectedOutput resets the visible cap back to MAX_DIFF_ROWS immediately.
    const expectedB = makeLines('expectedB', 1500);
    rerender(
      <PretestResultInline
        result={{ status: 1, stdout: actualA, time: 12, memory: 256 }}
        expectedOutput={expectedB}
        hasExpected
        activeResultTab="diff"
        onResultTabChange={() => undefined}
      />,
    );
    expect(diffRows().length).toBe(MAX_DIFF_ROWS);
    expect(screen.getByText(`已省略 2500 行差异（当前显示前 ${MAX_DIFF_ROWS} / 3000 行）`)).toBeInTheDocument();
  });

  it('attaches mousemove listeners only during active drags, throttles resize updates with rAF, and cleans up on end/unmount', () => {
    const addDocSpy = vi.spyOn(document, 'addEventListener');
    const removeDocSpy = vi.spyOn(document, 'removeEventListener');
    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingRafs.delete(id);
    });

    const opts: IdePretestOptions = {
      getCode: () => 'int main(){}',
      getLang: () => 'cc.cc17',
      canPretest: true,
      pretestUrl: '/p/1/submit',
      resolveRecordUrl: (rid) => `/record/${rid}`,
      samples: [{ id: 1, input: '1\n', output: '2\n' }],
    };

    function Harness() {
      const pretest = useIdePretest(opts);
      return (
        <div style={{ height: 600 }}>
          <button type="button" onClick={() => pretest.openSampleTab(1)}>
            打开自测
          </button>
          <IdePretestPanel pretest={pretest} />
        </div>
      );
    }

    const { container, unmount } = render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: '打开自测' }));

    // Idle mount must NOT attach any document mousemove listener.
    expect(addDocSpy.mock.calls.filter(([type]) => type === 'mousemove')).toHaveLength(0);

    const topHandle = container.querySelector('[data-resize-handle="top"]') as HTMLElement | null;
    expect(topHandle).not.toBeNull();
    const panel = topHandle!.parentElement as HTMLElement;
    const parent = panel.parentElement as HTMLElement;
    vi.spyOn(parent, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.mouseDown(topHandle!);
    expect(addDocSpy.mock.calls.filter(([type]) => type === 'mousemove')).toHaveLength(1);
    expect(document.body.style.cursor).toBe('row-resize');

    // Five mousemove events within one frame schedule only ONE requestAnimationFrame.
    fireEvent.mouseMove(document, { clientY: 420 });
    fireEvent.mouseMove(document, { clientY: 380 });
    fireEvent.mouseMove(document, { clientY: 340 });
    fireEvent.mouseMove(document, { clientY: 310 });
    fireEvent.mouseMove(document, { clientY: 280 });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(panel.style.height).toBe('200px');

    // Flushing rAF applies only the latest pointer position (600 - 280 = 320px).
    act(() => {
      const callbacks = Array.from(pendingRafs.values());
      pendingRafs.clear();
      for (const cb of callbacks) cb(16);
    });
    expect(panel.style.height).toBe('320px');

    // Ending drag via mouseup detaches mousemove and restores body styles.
    fireEvent.mouseUp(document);
    expect(removeDocSpy.mock.calls.filter(([type]) => type === 'mousemove')).toHaveLength(1);
    expect(document.body.style.cursor).toBe('');
    expect(document.body.style.userSelect).toBe('');

    // Unmounting mid-drag with a queued rAF cancels the rAF and detaches listeners.
    fireEvent.mouseDown(topHandle!);
    fireEvent.mouseMove(document, { clientY: 260 });
    expect(pendingRafs.size).toBe(1);
    const queuedId = Array.from(pendingRafs.keys())[0]!;
    unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(queuedId);
    expect(removeDocSpy.mock.calls.filter(([type]) => type === 'mousemove')).toHaveLength(2);
    expect(document.body.style.cursor).toBe('');
  });
});
