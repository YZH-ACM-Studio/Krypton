import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import type { ExamEventDoc } from '../src/model/exam-event';
import { InMemoryStudentDirectory } from '../src/lib/testing/in-memory-student-directory';
import { registerStudentDirectory } from '../src/service/student-directory';

const hydro = ((global as unknown as { Hydro?: { model?: Record<string, unknown> } }).Hydro ||= { model: {} });
hydro.model ||= {};
const { PERM, PRIV } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');
const { ContestNotFoundError } = require('../src/error.ts') as typeof import('../src/error');

const schoolA = new ObjectId('66b800000000000000000301');
const schoolB = new ObjectId('66b800000000000000000302');
const schoolC = new ObjectId('66b800000000000000000303');

function actor(uid: number, permissions: bigint[] = [], privileges: number[] = [], schools: ObjectId[] = []) {
    return {
        _id: uid,
        parentSchoolId: schools,
        hasPerm: (permission: bigint) => permissions.includes(permission),
        hasPriv: (privilege: number) => privileges.includes(privilege),
    };
}

const owner = actor(2, [PERM.PERM_CREATE_EXAM_EVENT, PERM.PERM_EDIT_CONTEST_SELF], [], [schoolA]);
const collaborator = actor(3, [PERM.PERM_CREATE_EXAM_EVENT, PERM.PERM_EDIT_CONTEST_SELF], [], [schoolA]);
const otherSchool = actor(4, [PERM.PERM_CREATE_EXAM_EVENT], [], [schoolB]);
const administrator = actor(5, [PERM.PERM_MANAGE_EXAM_INFRASTRUCTURE]);
const root = actor(1, [], [PRIV.PRIV_EDIT_SYSTEM]);

const users = new Map([
    [2, owner],
    [3, collaborator],
    [4, otherSchool],
    [5, administrator],
    [1, root],
]);

registerStudentDirectory(
    new InMemoryStudentDirectory({
        schools: [
            { _id: schoolA, domainId: 'system', name: 'A' },
            { _id: schoolB, domainId: 'system', name: 'B' },
            { _id: schoolC, domainId: 'system', name: 'C', staffUids: [7] },
        ],
    }),
);
hydro.model.user = { getById: async (_domainId: string, uid: number) => users.get(uid) || null };
hydro.model.contest = {
    get: async (domainId: string, contestId: ObjectId) => {
        if (domainId !== 'system' || contestId.toHexString().endsWith('999')) throw new ContestNotFoundError(domainId, contestId);
        if (contestId.toHexString().endsWith('502')) return { owner: 2, maintainer: [] };
        if (contestId.toHexString().endsWith('503')) throw new Error('contest read failed');
        return { owner: 2, maintainer: [3] };
    },
};

const access = require('../src/model/exam-event-access.ts') as typeof import('../src/model/exam-event-access');

function event(patch: Partial<ExamEventDoc> = {}): ExamEventDoc {
    const now = new Date('2026-08-10T10:00:00.000Z');
    return {
        _id: new ObjectId('66b800000000000000000401'),
        domainId: 'system',
        schoolId: schoolA,
        title: 'Event',
        type: 'external',
        lifecycle: 'draft',
        startAt: new Date('2026-08-10T12:00:00.000Z'),
        endAt: new Date('2026-08-10T14:00:00.000Z'),
        ownerUid: 2,
        collaboratorUids: [3],
        revision: 1,
        auditRef: 'exam-event:fixture:1',
        createdAt: now,
        createdBy: 2,
        updatedAt: now,
        updatedBy: 2,
        ...patch,
    };
}

async function rejects(run: () => Promise<unknown>) {
    try {
        await run();
        return null;
    } catch (error) {
        return error as Error;
    }
}

describe('ExamEvent school and role authorization', () => {
    it('hides missing and foreign events as the same eventId validation', () => {
        expect(() => access.hideUnavailableExamEvent('system', null, owner)).to.throw().with.property('name', 'ValidationError');
        expect(() => access.hideUnavailableExamEvent('system', event(), otherSchool)).to.throw().with.property('name', 'ValidationError');
        expect(() => access.hideUnavailableExamEvent('other', event(), owner)).to.throw().with.property('name', 'ValidationError');
        expect(() => access.hideUnavailableExamEvent('system', event(), owner)).not.to.throw();
        expect(() => access.hideUnavailableExamEvent('system', event(), collaborator)).not.to.throw();
        expect(() => access.hideUnavailableExamEvent('system', event({ ownerUid: 42, collaboratorUids: [] }), administrator)).not.to.throw();
    });

    it('allows only owner/collaborator inside the canonical userbind school', async () => {
        await access.assertCanManageExamEvent('system', event(), owner);
        await access.assertCanManageExamEvent('system', event(), collaborator);
        expect(await rejects(() => access.assertCanManageExamEvent('system', event(), otherSchool))).to.have.property('name', 'PermissionError');
        expect(await rejects(() => access.assertCanManageExamEvent('other', event(), owner))).to.have.property('name', 'PermissionError');
    });

    it('allows the explicit infrastructure administrator across activities but not across domains', async () => {
        await access.assertCanManageExamEvent('system', event({ ownerUid: 42, collaboratorUids: [], schoolId: schoolB }), administrator);
        await access.assertCanManageExamEvent('system', event({ ownerUid: 1, collaboratorUids: [], schoolId: schoolB }), root);
        expect(await rejects(() => access.assertCanManageExamEvent('other', event(), administrator))).to.have.property('name', 'PermissionError');
        expect(access.isExamInfrastructureAdmin(actor(6, [], [PRIV.PRIV_EDIT_SYSTEM]))).to.equal(true);
    });

    it('rejects collaborators without the same canonical school role', async () => {
        await access.assertExamEventCollaborators('system', schoolA, 2, [3]);
        expect(await rejects(() => access.assertExamEventCollaborators('system', schoolA, 2, [4]))).to.have.property('name', 'ValidationError');
        await access.assertExamEventCollaborators('system', schoolA, 2, [5]);
        expect(await rejects(() => access.assertExamEventCollaborators('system', schoolB, 2, [4]))).to.have.property('name', 'ValidationError');
    });

    it('rechecks Contest existence and ownership instead of trusting the submitted id', async () => {
        const contestId = new ObjectId('66b800000000000000000501');
        await access.assertExamEventContestAccess('system', contestId, owner);
        await access.assertExamEventContestAccess('system', contestId, collaborator);
        expect(await rejects(() => access.assertExamEventContestAccess('system', contestId, otherSchool))).to.have.property(
            'name',
            'PermissionError',
        );
        expect(await rejects(() => access.assertExamEventContestAccess('system', new ObjectId('66b800000000000000000999'), owner))).to.have.property(
            'name',
            'ContestNotFoundError',
        );
    });

    it('rechecks linked Contest ownership on manage, but a missing linked Contest does not hide the event', async () => {
        const contestId = new ObjectId('66b800000000000000000501');
        const linked = event({ type: 'krypton', contestId });
        await access.assertCanManageExamEvent('system', linked, owner);
        expect(
            await rejects(() => access.assertCanManageExamEvent('system', linked, actor(2, [PERM.PERM_CREATE_EXAM_EVENT], [], [schoolA]))),
        ).to.have.property('name', 'PermissionError');
        const dangling = event({ type: 'krypton', contestId: new ObjectId('66b800000000000000000999') });
        await access.assertCanManageExamEvent('system', dangling, administrator);
        await access.assertCanManageExamEvent('system', dangling, owner);
    });

    it('lists only manageable activities when one linked contest is inaccessible to the collaborator', async () => {
        const linked = (suffix: string) => event({ type: 'krypton', contestId: new ObjectId(`66b800000000000000000${suffix}`) });
        const allowed = linked('501');
        const denied = linked('502');
        const dangling = linked('999');
        const external = event();
        const candidates = [allowed, denied, dangling, external];
        const schools = await access.resolveExamEventSchoolScope('system', collaborator);
        expect(await access.filterManageableExamEvents('system', candidates, collaborator, schools)).to.deep.equal([allowed, dangling, external]);
        expect(await access.filterManageableExamEvents('system', candidates, collaborator, [])).to.deep.equal([]);
        expect(await access.filterManageableExamEvents('system', candidates, administrator)).to.deep.equal(candidates);
        expect(await rejects(() => access.assertCanManageExamEvent('system', denied, collaborator))).to.have.property('name', 'PermissionError');
        expect(await rejects(() => access.filterManageableExamEvents('system', [allowed, linked('503')], collaborator, schools)))
            .to.have.property('message', 'contest read failed');
    });

    it('admits a teacher listed only in staffUids and rejects a teacher who is not listed', async () => {
        const listed = actor(7, [PERM.PERM_CREATE_EXAM_EVENT], [], []);
        const unlisted = actor(8, [PERM.PERM_CREATE_EXAM_EVENT], [], []);
        expect((await access.resolveExamEventSchoolScope('system', listed)).map((id) => id.toHexString())).to.deep.equal([schoolC.toHexString()]);
        expect(await rejects(() => access.assertExamEventSchoolAccess('system', schoolC, listed))).to.equal(null);
        expect((await access.resolveExamEventSchoolScope('system', unlisted)).map((id) => id.toHexString())).to.deep.equal([]);
        expect(await rejects(() => access.assertExamEventSchoolAccess('system', schoolC, unlisted))).to.have.property('name', 'PermissionError');
    });
});
