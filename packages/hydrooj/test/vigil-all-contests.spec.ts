import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('P4.5 Vigil all-contests contracts', () => {
    it('exposes a site-admin-only paginated OJ contest endpoint', () => {
        const handler = read('packages/hydrooj/src/handler/vigil-integration.ts');
        const section = handler.slice(handler.indexOf('class VigilAdminContestsHandler'), handler.indexOf('class VigilAdminExamDetailHandler'));

        expect(section).to.include('this.checkPriv(PRIV.PRIV_EDIT_SYSTEM)');
        expect(section).to.include('docType: document.TYPE_CONTEST');
        expect(section).to.include('new RegExp(escapeRegExp(query)');
        expect(section).to.include('.skip((page - 1) * VIGIL_CONTESTS_PAGE_SIZE)');
        expect(section).to.include('.limit(VIGIL_CONTESTS_PAGE_SIZE)');
        expect(section).to.include('document.coll.countDocuments(filter)');
        expect(section).to.include('.sort({ beginAt: -1, docId: -1 })');
        expect(handler).to.include(
            "ctx.Route('admin_vigil_contests', '/api/admin/vigil/contests', VigilAdminContestsHandler, PRIV.PRIV_EDIT_SYSTEM)",
        );
    });

    it('routes all-contest rows to the encoded exam detail URL', () => {
        const page = read('packages/ui-next/src/pages/vigil/index.tsx');
        expect(page).to.include("{ value: 'all', label: '全部比赛', href: '/admin/vigil?view=all' }");
        expect(page).to.include('...examRowProps(contest.examId)');
        expect(page).to.match(/window\.location\.href = `\/admin\/vigil\/exams\/\$\{encodeURIComponent\(examId\)\}`/);
    });
});
