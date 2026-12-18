import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FileUploaderProps } from '@/components/uploader';
import { CollectDetailPage } from '../src/pages/collect';

const { page } = vi.hoisted(() => ({ page: { data: {} } }));
vi.mock('@/lib/bootstrap', () => ({ useBootstrap: () => ({ page, user: {} }) }));
vi.mock('@/components/uploader', () => ({
  FileUploader: ({ meta, maxFileSize, maxFiles }: FileUploaderProps) => (
    <output aria-label={meta?.operation}>{maxFileSize}/{maxFiles}</output>
  ),
}));

const MiB = 1024 * 1024;
function show(overrides = {}) {
  page.data = {
    _id: 'activity',
    title: '实验报告',
    description: '',
    dueAt: new Date(Date.now() + 3600_000).toISOString(),
    status: 'published',
    member: true,
    submitted: false,
    examGate: { required: false, locked: false },
    maxFileBytes: MiB,
    maxTotalBytes: MiB,
    maxFiles: 2,
    slots: [{ id: 'slot', title: '报告', required: true, allowedExt: ['pdf'], maxFiles: 4, nextAssignedName: '报告.pdf' }],
    currentFiles: [{ slotId: 'slot', fileId: 'file', originalName: 'first.pdf', size: MiB / 4 }],
    ...overrides,
  };
  render(<CollectDetailPage />);
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('student file collection', () => {
  it('uses remaining capacity for a new upload and credits the replaced file', async () => {
    const user = userEvent.setup();
    show();
    expect(screen.getByText(/单文件上限 1\.00 MB/)).toBeVisible();
    expect(await screen.findByLabelText('upload_file')).toHaveTextContent(`${MiB * 3 / 4}/1`);
    await user.click(screen.getByRole('button', { name: '替换' }));
    expect(await screen.findByLabelText('replace_file')).toHaveTextContent(`${MiB}/1`);
  });

  it('only allows replacement at the file count limit', async () => {
    const user = userEvent.setup();
    show({ maxFiles: 1, maxTotalBytes: 2 * MiB });
    expect(screen.queryByLabelText('upload_file')).toBeNull();
    await user.click(screen.getByRole('button', { name: '替换' }));
    expect(await screen.findByLabelText('replace_file')).toHaveTextContent(`${MiB}/1`);
  });

  it('stops confirmation and deletion from overlapping', async () => {
    const user = userEvent.setup();
    const send = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal('fetch', send);
    show();
    const confirmations = screen.getAllByRole('button', { name: '确认提交' });
    await user.click(screen.getByRole('button', { name: '删除first.pdf' }));
    for (const confirm of confirmations) expect(confirm).toBeDisabled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the selected files in place while confirmation is pending', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
    show();
    const remove = screen.getByRole('button', { name: '删除first.pdf' });
    await user.click(screen.getAllByRole('button', { name: '确认提交' })[0]);
    expect(remove).toBeDisabled();
    expect(screen.getByRole('button', { name: '替换' })).toBeDisabled();
  });
});
