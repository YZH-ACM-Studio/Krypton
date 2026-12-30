// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveRedemptionManageCapability } from '../capabilities.ts';

const root = resolve(import.meta.dirname, '..');

describe('p3.7 redemption manage capability', () => {
  it('fails closed without permission methods and opens for create or system admin', () => {
    const errors: unknown[] = [];
    expect(
      resolveRedemptionManageCapability({
        user: {},
        editSystemPriv: 1,
        createRedemptionPerm: 2n,
        onError: (error) => errors.push(error),
      }),
    ).to.equal(false);
    expect(errors).to.have.length(1);
    expect(
      resolveRedemptionManageCapability({
        user: { hasPriv: () => false, hasPerm: (perm) => perm === 2n },
        editSystemPriv: 1,
        createRedemptionPerm: 2n,
        onError: () => undefined,
      }),
    ).to.equal(true);
  });

  it('registers manage and redeem pages behind server capability', () => {
    const resolver = readFileSync(resolve(root, 'src/pages/resolver.tsx'), 'utf8');
    const sidebar = readFileSync(resolve(root, 'src/components/layout/sidebar.tsx'), 'utf8');
    const manage = readFileSync(resolve(root, 'src/pages/redemption-manage.tsx'), 'utf8');
    const redeem = readFileSync(resolve(root, 'src/pages/redeem.tsx'), 'utf8');
    const dialog = readFileSync(resolve(root, 'src/components/redeem-dialog.tsx'), 'utf8');
    const router = readFileSync(resolve(root, 'src/router.tsx'), 'utf8');
    const settings = readFileSync(resolve(root, 'src/pages/user-account-settings-page.tsx'), 'utf8');
    const training = readFileSync(resolve(root, 'src/pages/training.tsx'), 'utf8');
    expect(resolver).to.include("'redemption_code_manage.html': RedemptionCodeManagePage");
    expect(resolver).to.include("'redeem.html': RedeemPage");
    expect(sidebar).to.include("href: domainPath('/manage/redemption-codes')");
    expect(sidebar).not.to.match(/label: '兑换',\s*href: (?:domainPath\()?'\/redeem'/);
    expect(dialog).to.include("fetchHydroResponse(domainPath('/redeem')");
    expect(router).to.include('RedeemDialogButton');
    expect(settings).to.include('RedeemDialogButton');
    expect(training).to.include('RedeemDialogButton');
    expect(manage).to.include('仅此一次');
    expect(manage).to.include('撤销该来源');
    expect(manage).to.include("method=\"get\" action={domainPath('/manage/redemption-codes')}");
    expect(manage).to.include('查找用户权益');
    expect(manage).to.include('setRevokeEntitlementId(row.entitlementId)');
    expect(manage).not.to.include('row.code');
    expect(redeem).to.include('name="code"');
    expect(redeem).to.include('(?:\\/d\\/[A-Za-z0-9_-]+)?');
  });
});
