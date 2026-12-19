/**
 * Shared overlay stack and ref-counted body scroll lock manager for
 * modal primitives (`<Dialog>`, `<Sheet>`).
 *
 * Guarantees:
 * - Body scroll lock saves `document.body.style.overflow` on 0 → 1 and
 *   restores the exact saved value on 1 → 0, even across interleaved opens
 *   and closes of `<Dialog>` and `<Sheet>`.
 * - A single document `keydown` listener dispatches `Escape` exclusively to
 *   the topmost registered overlay.
 */

interface OverlayEntry {
  id: symbol;
  onEscape: () => void;
}

const overlayStack: OverlayEntry[] = [];
let scrollLockCount = 0;
let savedBodyOverflow: string | null = null;

function handleEscapeKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  const topmost = overlayStack[overlayStack.length - 1];
  if (!topmost) return;
  event.preventDefault();
  topmost.onEscape();
}

export function acquireBodyScrollLock(): () => void {
  if (scrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  scrollLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    scrollLockCount = Math.max(0, scrollLockCount - 1);
    if (scrollLockCount === 0) {
      document.body.style.overflow = savedBodyOverflow ?? '';
      savedBodyOverflow = null;
    }
  };
}

export function registerOverlay(onEscape: () => void): { id: symbol; unregister: () => void } {
  const id = Symbol('krypton.overlay');
  if (overlayStack.length === 0) {
    document.addEventListener('keydown', handleEscapeKeyDown);
  }
  overlayStack.push({ id, onEscape });
  let unregistered = false;
  return {
    id,
    unregister: () => {
      if (unregistered) return;
      unregistered = true;
      const index = overlayStack.findIndex((entry) => entry.id === id);
      if (index !== -1) overlayStack.splice(index, 1);
      if (overlayStack.length === 0) {
        document.removeEventListener('keydown', handleEscapeKeyDown);
      }
    },
  };
}

export function isTopOverlay(id: symbol): boolean {
  return overlayStack.length > 0 && overlayStack[overlayStack.length - 1]?.id === id;
}
