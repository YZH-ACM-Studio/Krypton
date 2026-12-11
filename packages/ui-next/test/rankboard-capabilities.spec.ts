// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveRankboardCapabilities } from '../rankboard-capabilities.ts';

const PRIV_EDIT_SYSTEM = 1;
const PERM_RANKBOARD_IMPORT = 2n;
const PERM_RANKBOARD_MANAGE = 4n;

function resolve(user: any, domainId: string, onError: (error: unknown) => void) {
  return resolveRankboardCapabilities({
    user,
    domainId,
    editSystemPriv: PRIV_EDIT_SYSTEM,
    importPerm: PERM_RANKBOARD_IMPORT,
    managePerm: PERM_RANKBOARD_MANAGE,
    onError,
  });
}

function failOnUnexpectedError(error: unknown): never {
  throw error;
}

describe('rankboard bootstrap capabilities', () => {
  it('grants both capabilities to a system administrator in any domain', () => {
    const user = { hasPriv: (priv: number) => priv === PRIV_EDIT_SYSTEM, hasPerm: () => false };
    expect(resolve(user, 'course-domain', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: true,
      canManageRankboard: true,
    });
  });

  it('grants only import to a system-domain IMPORT user', () => {
    const user = {
      hasPriv: () => false,
      hasPerm: (perm: bigint) => perm === PERM_RANKBOARD_IMPORT,
    };
    expect(resolve(user, 'system', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: true,
      canManageRankboard: false,
    });
  });

  it('treats system-domain MANAGE as implying IMPORT', () => {
    const user = {
      hasPriv: () => false,
      hasPerm: (perm: bigint) => perm === PERM_RANKBOARD_MANAGE,
    };
    expect(resolve(user, 'system', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: true,
      canManageRankboard: true,
    });
  });

  it('does not let a non-system domain owner or PERM_ALL identity cross the scope boundary', () => {
    const user = { hasPriv: () => false, hasPerm: () => true };
    expect(resolve(user, 'owned-course', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: false,
      canManageRankboard: false,
    });
  });

  it('fails closed when the handler user or permission methods are unavailable or throw', () => {
    expect(resolve(undefined, 'system', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: false,
      canManageRankboard: false,
    });
    expect(resolve({ hasPriv: () => false }, 'system', failOnUnexpectedError)).to.deep.equal({
      canImportRankboard: false,
      canManageRankboard: false,
    });
    const observed: unknown[] = [];
    const failure = new Error('boom');
    expect(
      resolve(
        {
          hasPriv: () => {
            throw failure;
          },
          hasPerm: () => true,
        },
        'system',
        (error) => observed.push(error),
      ),
    ).to.deep.equal({
      canImportRankboard: false,
      canManageRankboard: false,
    });
    expect(observed).to.deep.equal([failure]);
  });
});

describe('rankboard public branding', () => {
  const source = readFileSync(resolvePath(import.meta.dirname, '../src/pages/rankboard/index.tsx'), 'utf8');
  const gallerySource = readFileSync(resolvePath(import.meta.dirname, '../src/pages/rankboard/gallery.tsx'), 'utf8');
  const adminSource = readFileSync(resolvePath(import.meta.dirname, '../src/pages/rankboard/admin.tsx'), 'utf8');

  it('uses the university title and does not render school names', () => {
    expect(source).to.include('中国民航大学荣誉榜');
    expect(source).not.to.match(/\{(?:row|data\.row)\.student\.schoolName\}/);
    expect(gallerySource).not.to.include('schoolName');
  });

  it('shows an editable college field and filters by displayed college', () => {
    expect(source).to.include('rankboardCollege');
    expect(source).to.include("const [collegeFilter, setCollegeFilter] = useState<string>('all')");
    expect(source).to.include('rankboardCollege(r.person, r.student) !== collegeFilter');
    expect(source).to.include("label: '全部学院'");
    expect(adminSource).to.include('name="college"');
  });

  it('uses a custom award filter and splits ICPC-EC from regular medals', () => {
    expect(source).to.include('buildAwardFilterGroups');
    expect(source).to.include('IcpcMedalCell');
    expect(source).to.include('展开明细列');
    expect(source).not.to.include('<details');
  });

  it('puts filtered top-3 rows into the table and adds a totals row', () => {
    expect(source).to.include('isRankboardStatsMode');
    expect(source).to.include('rankboardTableRows');
    expect(source).to.include('合计');
  });

  it('lets honor-board admins edit 天梯赛个人 scores', () => {
    expect(adminSource).to.include('awardHasEditableExamScore');
    expect(adminSource).to.include('天梯赛得分');
  });
});
