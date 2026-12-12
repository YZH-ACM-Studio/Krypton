import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { AdminRankBoardListPage, AdminRankBoardPersonPage } from '../src/pages/rankboard/admin.tsx';

function renderPage(templateName: string, data: unknown, Page: typeof AdminRankBoardListPage) {
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton', siteName: 'Krypton OJ', locale: 'zh_CN', theme: 'light', generatedAt: '2026-12-12T00:00:00.000Z',
    user: { id: 42, name: 'teacher', signedIn: true, priv: 0 } as KryptonBootstrap['user'],
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName, data },
  };
  render(<BootstrapProvider bootstrap={bootstrap}><Page /></BootstrapProvider>);
}

function renderImports() {
  const batches = ['importing', 'rollingBack', 'rolledBack', 'completed', 'interrupted'].map((status, i) => ({
    _id: `batch-${i}`,
    status,
    rowCount: 3,
    okCount: status === 'completed' ? 2 : 0,
    createdStudents: 0,
    createdAt: '2026-12-12T00:00:00.000Z',
    schoolId: status === 'completed' ? 'a' : undefined,
  }));
  const data = {
    section: 'import', canImport: true, canManage: false, batches,
    schools: [{ _id: 'a', name: '甲校' }, { _id: 'b', name: '乙校' }],
    report: {
      ok: 0, notFound: [], unknownType: [], createdStudents: 0,
      errors: Array.from({ length: 6 }, (_, i) => ({ line: i + 2, reason: `学号 00${i} 对应多份档案` })),
    },
  };
  renderPage('admin_rankboard.html', data, AdminRankBoardListPage);
}

describe('荣誉榜批量导入', () => {
  it('列出每个冲突行，只给已完成和已中断的批次提供回滚', () => {
    renderImports();
    expect(screen.getByText(/第 7 行.*005/)).toBeInTheDocument();
    expect(screen.getByText('导入中')).toBeInTheDocument();
    expect(screen.getByText('回滚中')).toBeInTheDocument();
    expect(screen.getByText('已回滚')).toBeInTheDocument();
    expect(screen.getByText('导入中断').closest('tr')).toHaveTextContent('—/3');
    expect(screen.getByText('生效中').closest('tr')).toHaveTextContent('甲校');
    const batchIds = screen.getAllByRole('button', { name: '回滚' }).map((button) => new FormData(button.closest('form')!).get('batchId'));
    expect(batchIds).toEqual(['batch-3', 'batch-4']);
  });

  it('学校可独立选择，切换学校后需要重新勾选自动建档', async () => {
    const user = userEvent.setup();
    renderImports();
    await user.click(screen.getByRole('button', { name: '导入奖项' }));
    const form = screen.getByRole('button', { name: '导入' }).closest('form')!;
    const select = screen.getByRole('combobox', { name: '匹配学校' });
    expect(new FormData(form).has('schoolId')).toBe(false);
    expect(screen.getByRole('checkbox')).toBeDisabled();
    await user.click(select);
    await user.click(screen.getByRole('option', { name: '乙校' }));
    expect(new FormData(form).get('schoolId')).toBe('b');
    expect(new FormData(form).has('createMissing')).toBe(false);
    await user.click(screen.getByRole('checkbox'));
    expect(new FormData(form).get('createMissing')).toBe('true');
    await user.click(select);
    await user.click(screen.getByRole('option', { name: '甲校' }));
    expect(new FormData(form).get('schoolId')).toBe('a');
    expect(new FormData(form).has('createMissing')).toBe(false);
  });

  it('修改学院时随整份奖项列表提交打开档案时的版本', async () => {
    const user = userEvent.setup();
    renderPage('admin_rankboard_person.html', {
      canImport: true, canManage: false,
      expectedVersion: 'opened-version',
      person: { _id: 'person', studentDocId: 'student', awards: [{ type: 'gold', importBatchId: 'batch-a' }] },
      student: { studentId: '001', realName: '甲' },
      types: [{ key: 'gold', name: '金奖' }],
    }, AdminRankBoardPersonPage);
    const college = screen.getByRole('textbox', { name: '学院' });
    await user.type(college, '计算机学院');
    const submitted = new FormData(college.closest('form')!);
    expect(submitted.get('expectedVersion')).toBe('opened-version');
    expect(submitted.get('awards')).toContain('batch-a');
  });
});
