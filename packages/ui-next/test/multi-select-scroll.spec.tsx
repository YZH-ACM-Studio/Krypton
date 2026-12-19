import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiSelect } from '../src/components/ui/multi-select.tsx';

interface Option {
  id: string;
  label: string;
}

const OPTIONS: Option[] = Array.from({ length: 20 }, (_, i) => ({
  id: `opt-${i + 1}`,
  label: `选项 ${i + 1}`,
}));

function rect(top: number): DOMRect {
  return {
    top,
    left: 24,
    right: 264,
    bottom: top + 40,
    width: 240,
    height: 40,
    x: 24,
    y: top,
    toJSON() {
      return {};
    },
  };
}

describe('multiSelect scroll and resize deduplication', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not re-render on internal popover scrolling or identical-rect scroll/resize callbacks, and still repositions when trigger moves', async () => {
    const user = userEvent.setup();
    const resizeCallbacks: ResizeObserverCallback[] = [];

    class MockResizeObserver implements ResizeObserver {
      private readonly cb: ResizeObserverCallback;

      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        resizeCallbacks.push(cb);
      }

      observe(): void {}

      unobserve(): void {}

      disconnect(): void {}
    }

    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    let currentRect = rect(100);
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => currentRect);
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1280);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);

    let optionRenderCalls = 0;

    function Harness() {
      const [value, setValue] = useState<Option[]>([]);
      return (
        <div data-testid="external-scroller">
          <MultiSelect<Option>
            options={OPTIONS}
            value={value}
            onChange={setValue}
            getKey={(item) => item.id}
            getLabel={(item) => item.label}
            renderOption={(item) => {
              optionRenderCalls += 1;
              return <span>{item.label}</span>;
            }}
            placeholder="搜索选项"
          />
        </div>
      );
    }

    render(<Harness />);
    await user.click(screen.getByPlaceholderText('搜索选项'));

    const optionButton = screen.getByRole('button', { name: '选项 1' });
    const popover = optionButton.closest('[data-state="open"]');
    if (!(popover instanceof HTMLElement)) throw new Error('expected open popover element');
    const viewport = popover.querySelector('[data-radix-scroll-area-viewport]');
    if (!(viewport instanceof HTMLElement)) throw new Error('expected scroll viewport inside popover');

    expect(popover.style.top).toBe('144px');

    const baselineOptionRenders = optionRenderCalls;
    const baselineRectCalls = rectSpy.mock.calls.length;

    // 1. Internal scrolling inside the popover (both viewport and option descendant) must be ignored completely.
    for (let i = 0; i < 10; i += 1) {
      fireEvent.scroll(viewport);
      fireEvent.scroll(popover);
    }
    expect(optionRenderCalls).toBe(baselineOptionRenders);
    expect(rectSpy.mock.calls.length).toBe(baselineRectCalls);

    // 2. External scrolls and ResizeObserver ticks with unchanged trigger rect must not trigger React re-renders.
    const externalScroller = screen.getByTestId('external-scroller');
    for (let i = 0; i < 10; i += 1) {
      fireEvent.scroll(externalScroller);
    }
    act(() => {
      for (const cb of resizeCallbacks) {
        cb([], {} as ResizeObserver);
        cb([], {} as ResizeObserver);
      }
    });
    expect(optionRenderCalls).toBe(baselineOptionRenders);

    // 3. When the trigger actually moves during external scroll, the popover box updates.
    currentRect = rect(180);
    fireEvent.scroll(externalScroller);
    expect(popover.style.top).toBe('224px');
    expect(optionRenderCalls).toBeGreaterThan(baselineOptionRenders);
  });
});
