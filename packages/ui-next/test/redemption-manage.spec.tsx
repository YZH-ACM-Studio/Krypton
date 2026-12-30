// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap.tsx';
import { RedemptionCodeManagePage } from '../src/pages/redemption-manage.tsx';

function makeBootstrap(data: Record<string, unknown>): KryptonBootstrap {
  return {
    appName: 'Krypton',
    siteName: 'Krypton OJ',
    locale: 'zh_CN',
    theme: 'light',
    generatedAt: '2026-10-18T00:00:00.000Z',
    user: {
      id: 1,
      name: 'admin',
      mail: '',
      signedIn: true,
      theme: 'light',
      viewLang: 'zh_CN',
      unreadMessages: 0,
      rp: 0,
      bio: '',
      priv: 0,
      role: 'teacher',
      tfa: false,
      authn: false,
      pinnedDomains: [],
      canBrowseProblemBank: false,
      canManageRedemptionCodes: true,
    },
    domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
    urls: { home: '/' } as KryptonBootstrap['urls'],
    udict: {},
    page: { templateName: 'redemption_code_manage.html', data },
  };
}

describe('redemption manage page (#57:T07-D-08 & #101:T07B-11)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/manage/redemption-codes');
  });

  it('enforces create-form mutual exclusion across kind, maxUses, count, and manualCodes', async () => {
    const user = userEvent.setup();
    render(
      <BootstrapProvider bootstrap={makeBootstrap({ batches: [], canManageAll: true })}>
        <RedemptionCodeManagePage />
      </BootstrapProvider>,
    );

    const maxUsesInput = screen.getByLabelText('每码次数上限') as HTMLInputElement;
    const countInput = screen.getByLabelText('自动生成数量') as HTMLInputElement;
    const manualInput = screen.getByLabelText(/手工码/) as HTMLTextAreaElement;

    // Default kind === 'single' locks maxUses to 1 and keeps count editable.
    expect(maxUsesInput).toBeDisabled();
    expect(maxUsesInput.value).toBe('1');
    expect(countInput).toBeEnabled();

    // Switching kind to 'limited' unlocks maxUses and locks count to 1 while manualCodes is empty.
    await user.click(screen.getByRole('combobox', { name: '类型' }));
    await user.click(await screen.findByRole('option', { name: '限量通用码' }));
    expect(maxUsesInput).toBeEnabled();
    expect(countInput).toBeDisabled();
    expect(countInput.value).toBe('1');

    // Entering manualCodes unlocks/ignores auto-count restriction appropriately, or switches cleanly back.
    await user.type(manualInput, 'CODE-1');
    await user.click(screen.getByRole('combobox', { name: '类型' }));
    await user.click(await screen.findByRole('option', { name: '单次码' }));
    expect(maxUsesInput).toBeDisabled();
    expect(maxUsesInput.value).toBe('1');
  });

  it('renders BatchRow targetKind select, conditional stageId, and pre-populated allowedGroupIds for unfrozen batches', async () => {
    const user = userEvent.setup();
    render(
      <BootstrapProvider
        bootstrap={makeBootstrap({
          canManageAll: true,
          batches: [
            {
              _id: 'batch-1',
              note: '阶段批次',
              targetKind: 'problem_set_stage',
              targetId: '64b8000000000000000000b1',
              stageId: 2,
              allowedGroupIds: ['g1', 'g2'],
              firstRedeemedAt: null,
              hints: [],
            },
          ],
        })}
      >
        <RedemptionCodeManagePage />
      </BootstrapProvider>,
    );

    await user.click(screen.getByRole('button', { name: '编辑允许字段' }));
    const editForm = screen.getByLabelText('备注', { selector: '#redemption-batch-note-batch-1' }).closest('form');
    expect(editForm).toBeInstanceOf(HTMLFormElement);
    const scope = within(editForm as HTMLFormElement);

    const groupsInput = scope.getByLabelText('允许用户组') as HTMLInputElement;
    expect(groupsInput.defaultValue).toBe('g1,g2');

    const stageInput = scope.getByLabelText('阶段 ID') as HTMLInputElement;
    expect(stageInput.defaultValue).toBe('2');

    const kindSelect = scope.getByRole('combobox', { name: '目标类型' });
    await user.click(kindSelect);
    await user.click(await screen.findByRole('option', { name: '整集' }));
    expect(scope.queryByLabelText('阶段 ID')).toBeNull();
  });
});
