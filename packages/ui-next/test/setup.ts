import type {} from '@testing-library/jest-dom/vitest';
import * as jestDomMatchers from '@testing-library/jest-dom/matchers';
import { afterEach, beforeAll, expect, vi } from 'vitest';

// The `/vitest` entry supplies only types (skipping duplicate vitest instance resolution);
// extend unconditionally so `@vitest-environment node` suites that spin up manual JSDOM
// instances still get all `jest-dom` matchers while skipping `@testing-library/react`.
expect.extend(jestDomMatchers);

/**
 * Global test setup for `@hydrooj/ui-next`.
 *
 * Loaded via `test.setupFiles` in `vitest.config.ts` for every test file,
 * including the `// @vitest-environment node` ones — so every browser-only
 * access here must be guarded.
 */

const hasDom = typeof window !== 'undefined';

if (hasDom) {
  let runCleanup: (() => void) | undefined;
  let rtlReady: Promise<void> | undefined;
  beforeAll(() => {
    rtlReady ??= import('@testing-library/react').then(({ cleanup }) => {
      runCleanup = cleanup;
    });
    return rtlReady;
  });
  afterEach(() => {
    runCleanup?.();
  });

  // jsdom implements neither of these, and Radix / shadcn primitives call them
  // during mount. Without the stubs, any component test that renders a Dialog,
  // Select or ScrollArea throws before its first assertion.
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })) as unknown as typeof window.matchMedia;
  }

  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof window.ResizeObserver;
  }

  if (!window.IntersectionObserver) {
    window.IntersectionObserver = class {
      readonly root = null;
      readonly rootMargin = '';
      readonly thresholds: readonly number[] = [];
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    } as unknown as typeof window.IntersectionObserver;
  }

  // Radix uses these for focus management and pointer capture; jsdom omits them.
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = function hasPointerCapture() {
      return false;
    };
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = function setPointerCapture() {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = function releasePointerCapture() {};
  }

  // CodeMirror measures Range geometry after animation frames. jsdom exposes
  // Range but omits the layout methods, so editor tests need an empty geometry.
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = function getClientRects() {
      return {
        length: 0,
        item: () => null,
        [Symbol.iterator]: () => [][Symbol.iterator](),
      } as DOMRectList;
    };
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return new DOMRect();
    };
  }
}
