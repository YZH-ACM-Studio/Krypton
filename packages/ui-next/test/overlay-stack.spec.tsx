// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle } from '../src/components/ui/dialog';
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from '../src/components/ui/sheet';

function NestedSheetAndDialog({
  initialSheetOpen = true,
  initialDialogOpen = true,
  onSheetChange,
  onDialogChange,
}: {
  initialSheetOpen?: boolean;
  initialDialogOpen?: boolean;
  onSheetChange?: (open: boolean) => void;
  onDialogChange?: (open: boolean) => void;
}) {
  const [sheetOpen, setSheetOpen] = useState(initialSheetOpen);
  const [dialogOpen, setDialogOpen] = useState(initialDialogOpen);

  return (
    <>
      <button type="button" onClick={() => setSheetOpen(false)}>
        关闭外层抽屉
      </button>
      <Sheet
        open={sheetOpen}
        onOpenChange={(next) => {
          onSheetChange?.(next);
          setSheetOpen(next);
        }}
      >
        <SheetContent side="right">
          <SheetHeader>
            <SheetTitle>考生详情抽屉</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <button type="button" onClick={() => setDialogOpen(true)}>
              打开确认弹窗
            </button>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <Dialog
        open={dialogOpen}
        onOpenChange={(next) => {
          onDialogChange?.(next);
          setDialogOpen(next);
        }}
      >
        <DialogContent>
          <DialogTitle>发送消息弹窗</DialogTitle>
          <button type="button">发送</button>
        </DialogContent>
      </Dialog>
    </>
  );
}

beforeEach(() => {
  document.body.style.overflow = '';
});

describe('shared overlay stack (Sheet + Dialog)', () => {
  it('closes only the topmost Dialog on Escape inside a nested Sheet -> Dialog stack, then closes the Sheet on the next Escape', async () => {
    document.body.style.overflow = 'clip';
    const onSheetChange = vi.fn();
    const onDialogChange = vi.fn();

    render(
      <NestedSheetAndDialog
        initialSheetOpen
        initialDialogOpen
        onSheetChange={onSheetChange}
        onDialogChange={onDialogChange}
      />,
    );

    expect(screen.getByRole('dialog', { name: '发送消息弹窗' })).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    // First Escape closes ONLY the top Dialog, leaving Sheet open and body scroll locked.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialogChange).toHaveBeenCalledTimes(1);
    expect(onDialogChange).toHaveBeenCalledWith(false);
    expect(onSheetChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: '发送消息弹窗' })).toBeNull();
    expect(screen.getByRole('dialog', { name: '考生详情抽屉' })).toBeInTheDocument();
    expect(document.body.style.overflow).toBe('hidden');

    // Second Escape closes the Sheet and restores the exact saved body overflow once exit completes.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onSheetChange).toHaveBeenCalledTimes(1);
    expect(onSheetChange).toHaveBeenCalledWith(false);
    await waitFor(() => {
      expect(document.body.style.overflow).toBe('clip');
    });
  });

  it('preserves body scroll lock and restores original overflow when Sheet closes before Dialog (interleaved close)', async () => {
    document.body.style.overflow = 'scroll';
    const onSheetChange = vi.fn();
    const onDialogChange = vi.fn();

    function InterleavedHarness({ sheetOpen, dialogOpen }: { sheetOpen: boolean; dialogOpen: boolean }) {
      return (
        <>
          <Sheet open={sheetOpen} onOpenChange={onSheetChange}>
            <SheetContent side="right">
              <SheetHeader>
                <SheetTitle>外层抽屉</SheetTitle>
              </SheetHeader>
              <SheetBody>抽屉正文</SheetBody>
            </SheetContent>
          </Sheet>
          <Dialog open={dialogOpen} onOpenChange={onDialogChange}>
            <DialogContent>
              <DialogTitle>顶层弹窗</DialogTitle>
              <button type="button">确定</button>
            </DialogContent>
          </Dialog>
        </>
      );
    }

    const view = render(<InterleavedHarness sheetOpen dialogOpen={false} />);
    expect(document.body.style.overflow).toBe('hidden');

    // Open Dialog over Sheet (lock count 1 -> 2).
    view.rerender(<InterleavedHarness sheetOpen dialogOpen />);
    expect(document.body.style.overflow).toBe('hidden');

    // Close Sheet first while Dialog stays open (wait for Sheet exit animation too).
    view.rerender(<InterleavedHarness sheetOpen={false} dialogOpen />);
    await waitFor(() => {
      expect(document.querySelector('[data-krypton-sheet]')).toBeNull();
    });
    expect(document.body.style.overflow).toBe('hidden');

    // Escape still closes the remaining Dialog.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialogChange).toHaveBeenCalledTimes(1);
    expect(onDialogChange).toHaveBeenCalledWith(false);
    expect(onSheetChange).not.toHaveBeenCalled();

    // Closing Dialog brings ref count 1 -> 0 and restores exact saved overflow.
    view.rerender(<InterleavedHarness sheetOpen={false} dialogOpen={false} />);
    expect(document.body.style.overflow).toBe('scroll');
  });

  it('keeps Dialog on top of Sheet even when Sheet receives a new onOpenChange handler', () => {
    const onSheetFirst = vi.fn();
    const onSheetSecond = vi.fn();
    const onDialog = vi.fn();

    function CallbackHarness({ sheetHandler }: { sheetHandler: (open: boolean) => void }) {
      return (
        <>
          <Sheet open onOpenChange={sheetHandler}>
            <SheetContent side="right">
              <SheetHeader>
                <SheetTitle>底层抽屉</SheetTitle>
              </SheetHeader>
              <SheetBody>正文</SheetBody>
            </SheetContent>
          </Sheet>
          <Dialog open onOpenChange={onDialog}>
            <DialogContent>
              <DialogTitle>上层弹窗</DialogTitle>
              <button type="button">操作</button>
            </DialogContent>
          </Dialog>
        </>
      );
    }

    const view = render(<CallbackHarness sheetHandler={onSheetFirst} />);
    view.rerender(<CallbackHarness sheetHandler={onSheetSecond} />);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDialog).toHaveBeenCalledTimes(1);
    expect(onDialog).toHaveBeenCalledWith(false);
    expect(onSheetFirst).not.toHaveBeenCalled();
    expect(onSheetSecond).not.toHaveBeenCalled();
  });
});
