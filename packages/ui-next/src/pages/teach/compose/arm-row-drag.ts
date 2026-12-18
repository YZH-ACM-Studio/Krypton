import type { PointerEvent as ReactPointerEvent } from 'react';

const DRAG_ARM_PX = 4;

export interface RowDragCleanupRef {
  current: (() => void) | null;
}

/**
 * A click must not activate a drag: dnd-kit then swallows the next click for 50ms.
 *
 * Clears any prior armed drag before registering window listeners, listens to
 * pointerup/pointercancel/blur, cancels automatically when primary button is no
 * longer pressed during pointermove, and returns an idempotent cleanup disposer.
 */
export function armRowDrag(
  event: ReactPointerEvent<HTMLElement>,
  startDrag: ((event: ReactPointerEvent<HTMLElement>) => void) | null,
  cleanupRef?: RowDragCleanupRef,
): () => void {
  event.stopPropagation();
  if (cleanupRef?.current) {
    cleanupRef.current();
  }
  if (!startDrag) return () => {};

  const pointerId = event.pointerId;
  const originX = event.clientX;
  const originY = event.clientY;
  let active = true;

  const cleanup = () => {
    if (!active) return;
    active = false;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onDone);
    window.removeEventListener('pointercancel', onDone);
    window.removeEventListener('blur', onBlur);
    if (cleanupRef && cleanupRef.current === cleanup) {
      cleanupRef.current = null;
    }
  };

  const onMove = (move: PointerEvent) => {
    if (!active || move.pointerId !== pointerId) return;
    if ((move.buttons & 1) === 0) {
      cleanup();
      return;
    }
    if (Math.hypot(move.clientX - originX, move.clientY - originY) <= DRAG_ARM_PX) return;
    cleanup();
    startDrag(event);
  };

  const onDone = (done: PointerEvent) => {
    if (done.pointerId !== pointerId) return;
    cleanup();
  };

  const onBlur = () => {
    cleanup();
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onDone);
  window.addEventListener('pointercancel', onDone);
  window.addEventListener('blur', onBlur);

  if (cleanupRef) {
    cleanupRef.current = cleanup;
  }

  return cleanup;
}
