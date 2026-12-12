import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig } from '@hydrooj/common';
import { copiedDraftUpdate } from '../src/lib/set-publication';
import { usesAcmScoring } from '../src/model/contest-participation';

const Module = require('module');
(global as any).Hydro = { model: {} };

class TestValidationError extends Error {}
class TestConflictError extends Error {
    status = 409;
}
class TestPermissionError extends Error {}
class TestUserNotFoundError extends Error {}

const PERM = {
    PERM_CREATE_CONTEST: 1n,
    PERM_EDIT_CONTEST: 2n,
    PERM_EDIT_CONTEST_SELF: 4n,
    PERM_VIEW_CONTEST: 8n,
    PERM_ATTEND_CONTEST: 16n,
};
const PRIV = { PRIV_EDIT_SYSTEM: 1 };
const batches: any[] = [];
const batchTeams: any[] = [];
const batchInvites: any[] = [];
const contestTeams: any[] = [];
const contestDocs: any[] = [];
const records: any[] = [];
const audits: any[] = [];
const lockoutInvalidations: string[] = [];
const users = new Map<number, any>();
let rejectedRosterUid: number | null = null;
let failInsertManyAfter: number | null = null;
let contestReads = 0;
let mutateScopeOnSecondContestRead = false;
let failInviteUpdateManyOnce = false;
let failBatchInsertOnce = false;

function same(left: any, right: any): boolean {
    if (left instanceof ObjectId && right instanceof ObjectId) return left.equals(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function matches(doc: any, filter: any): boolean {
    return Object.entries(filter).every(([key, value]: any) => {
        if (key === '$or') return value.some((branch: any) => matches(doc, branch));
        if (key === '$and') return value.every((branch: any) => matches(doc, branch));
        const actual = key.split('.').reduce((item, part) => item?.[part], doc);
        if (value && typeof value === 'object' && !(value instanceof ObjectId) && !(value instanceof Date) && !Array.isArray(value)) {
            if ('$in' in value) {
                return Array.isArray(actual)
                    ? actual.some((entry) => value.$in.some((item: any) => same(entry, item)))
                    : value.$in.some((item: any) => same(actual, item));
            }
            if ('$ne' in value) return !same(actual, value.$ne);
            if ('$exists' in value) return value.$exists ? actual !== undefined : actual === undefined;
            if ('$regex' in value) return value.$regex.test(String(actual || ''));
        }
        if (Array.isArray(actual) && !Array.isArray(value)) return actual.some((entry) => same(entry, value));
        return same(actual, value);
    });
}

function applyUpdate(doc: any, update: any) {
    Object.assign(doc, update.$set || {});
    for (const key of Object.keys(update.$unset || {})) delete doc[key];
    for (const [key, value] of Object.entries(update.$inc || {})) doc[key] = Number(doc[key] || 0) + Number(value);
}

function duplicateBatch(candidate: any, ignore?: any) {
    if (candidate.status !== 'open') return;
    if (batches.some((doc) => doc !== ignore && doc.domainId === candidate.domainId && doc.status === 'open' && doc.nameKey === candidate.nameKey)) {
        throw Object.assign(new Error('duplicate batch name'), { code: 11000, keyPattern: { domainId: 1, nameKey: 1 } });
    }
}

function duplicateBatchTeam(candidate: any, ignore?: any) {
    if (!candidate.active) return;
    const active = batchTeams.filter(
        (doc) => doc !== ignore && doc.active && doc.domainId === candidate.domainId && same(doc.batchId, candidate.batchId),
    );
    if (active.some((doc) => doc.nameKey === candidate.nameKey)) {
        throw Object.assign(new Error('duplicate team name'), { code: 11000, keyPattern: { domainId: 1, batchId: 1, nameKey: 1 } });
    }
    if (active.some((doc) => doc.memberUids.some((uid: number) => candidate.memberUids.includes(uid)))) {
        throw Object.assign(new Error('duplicate batch member'), {
            code: 11000,
            keyPattern: { domainId: 1, batchId: 1, memberUids: 1 },
        });
    }
}

function duplicateContestTeam(candidate: any, ignore?: any) {
    if (!candidate.active) return;
    const active = contestTeams.filter(
        (doc) => doc !== ignore && doc.active && doc.domainId === candidate.domainId && same(doc.contestId, candidate.contestId),
    );
    if (active.some((doc) => doc.nameKey === candidate.nameKey)) {
        throw Object.assign(new Error('duplicate contest team name'), { code: 11000, keyPattern: { nameKey: 1 } });
    }
    if (active.some((doc) => doc.memberUids.some((uid: number) => candidate.memberUids.includes(uid)))) {
        throw Object.assign(new Error('duplicate contest member'), { code: 11000, keyPattern: { memberUids: 1 } });
    }
}

function cursor(source: any[], filter: any) {
    let result = source.filter((doc) => matches(doc, filter));
    const api = {
        sort(spec: any) {
            const keys = Object.entries(spec);
            result = [...result].sort((left, right) => {
                for (const [key, direction] of keys) {
                    const a = left[key];
                    const b = right[key];
                    if (same(a, b)) continue;
                    return (a < b ? -1 : 1) * Number(direction);
                }
                return 0;
            });
            return api;
        },
        project() {
            return api;
        },
        async toArray() {
            return result;
        },
    };
    return api;
}

function collection(source: any[], duplicate?: (candidate: any, ignore?: any) => void) {
    return {
        async insertOne(doc: any) {
            duplicate?.(doc);
            source.push(doc);
            return { insertedId: doc._id };
        },
        async insertMany(docs: any[]) {
            for (const [index, doc] of docs.entries()) {
                if (failInsertManyAfter !== null && index === failInsertManyAfter) throw new Error('injected partial insert failure');
                duplicate?.(doc);
                source.push(doc);
            }
            return { insertedCount: docs.length };
        },
        async findOne(filter: any) {
            return source.find((doc) => matches(doc, filter)) || null;
        },
        async findOneAndUpdate(filter: any, update: any) {
            const doc = source.find((candidate) => matches(candidate, filter));
            if (!doc) return null;
            const next = { ...doc };
            applyUpdate(next, update);
            duplicate?.(next, doc);
            applyUpdate(doc, update);
            return doc;
        },
        async updateOne(filter: any, update: any) {
            const doc = source.find((candidate) => matches(candidate, filter));
            if (!doc) return { matchedCount: 0, modifiedCount: 0 };
            const next = { ...doc };
            applyUpdate(next, update);
            duplicate?.(next, doc);
            applyUpdate(doc, update);
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async updateMany(filter: any, update: any) {
            const found = source.filter((doc) => matches(doc, filter));
            for (const doc of found) {
                const next = { ...doc };
                applyUpdate(next, update);
                duplicate?.(next, doc);
                applyUpdate(doc, update);
            }
            return { matchedCount: found.length, modifiedCount: found.length };
        },
        async deleteMany(filter: any) {
            const found = source.filter((doc) => matches(doc, filter));
            for (const doc of found) source.splice(source.indexOf(doc), 1);
            return { deletedCount: found.length };
        },
        async countDocuments(filter: any) {
            return source.filter((doc) => matches(doc, filter)).length;
        },
        find(filter: any) {
            return cursor(source, filter);
        },
    };
}

const batchCollectionBase = collection(batches, duplicateBatch);
const batchCollection = {
    ...batchCollectionBase,
    async insertOne(doc: any) {
        if (failBatchInsertOnce) {
            failBatchInsertOnce = false;
            throw new Error('injected batch publish failure');
        }
        return await batchCollectionBase.insertOne(doc);
    },
};
const batchTeamCollection = collection(batchTeams, duplicateBatchTeam);
const inviteCollectionBase = collection(batchInvites);
const inviteCollection = {
    ...inviteCollectionBase,
    async updateMany(filter: any, update: any) {
        if (failInviteUpdateManyOnce) {
            failInviteUpdateManyOnce = false;
            throw new Error('injected invitation sync failure');
        }
        return await inviteCollectionBase.updateMany(filter, update);
    },
};
const contestTeamCollection = collection(contestTeams, duplicateContestTeam);
const contestDocumentCollection = collection(contestDocs);
const recordCollection = collection(records);
const auditCollection = collection(audits);

function normalizeName(value: unknown) {
    const name = String(value || '')
        .trim()
        .replace(/\s+/g, ' ');
    if (!name || name.length > 80) throw new TestValidationError('name');
    return { name, nameKey: name.toLowerCase() };
}

function normalizeMemberUids(value: number[]) {
    return [...new Set(value)].sort((a, b) => a - b);
}

function validateTeamShape(value: number[], captainUid: number) {
    const memberUids = normalizeMemberUids(value);
    if (!memberUids.length || memberUids.length > 3 || !memberUids.includes(captainUid)) throw new TestValidationError('memberUids');
    return memberUids;
}

const contestTeamStub = {
    coll: contestTeamCollection,
    requireVigilLockoutCacheInvalidator: () => (domainId: string) => lockoutInvalidations.push(domainId),
    normalizeTeamName: normalizeName,
    normalizeTeamDescription: (value: unknown) => String(value || '').trim(),
    validateTeamShape,
    async assertContestTeamRosterEligibility(_domainId: string, _tdoc: any, uid: number) {
        if (uid === rejectedRosterUid) throw new TestPermissionError('rejected roster member');
    },
    async listTeams(domainId: string, contestId: ObjectId) {
        return contestTeams.filter((team) => team.domainId === domainId && same(team.contestId, contestId) && team.active);
    },
};

const contestStub = {
    usesAcmScoring,
    async get(domainId: string, contestId: ObjectId) {
        const doc = contestDocs.find((item) => item.domainId === domainId && same(item.docId, contestId));
        if (!doc) return null;
        contestReads += 1;
        if (mutateScopeOnSecondContestRead && contestReads === 2) doc.assign = ['late-scope'];
        return {
            ...doc,
            assign: doc.assign ? [...doc.assign] : undefined,
            participantSchoolIds: doc.participantSchoolIds ? [...doc.participantSchoolIds] : undefined,
            participantGroupIds: doc.participantGroupIds ? [...doc.participantGroupIds] : undefined,
        };
    },
    getParticipationMode(tdoc: any) {
        return tdoc?.participationMode === 'team' ? 'team' : 'individual';
    },
};

const userModelStub = {
    async getById(_domainId: string, uid: number) {
        return users.get(uid) || null;
    },
};

const dbStub = {
    collection(name: string) {
        if (name === 'contest.teamBatches') return batchCollection;
        if (name === 'contest.teamBatchTeams') return batchTeamCollection;
        if (name === 'contest.teamBatchInvites') return inviteCollection;
        if (name === 'record') return recordCollection;
        throw new Error(`unexpected collection ${name}`);
    },
};

const modulePath = require.resolve('../src/model/contest-team-batch.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === modulePath) {
        if (request === '../error') {
            return {
                ContestTeamConflictError: TestConflictError,
                PermissionError: TestPermissionError,
                UserNotFoundError: TestUserNotFoundError,
                ValidationError: TestValidationError,
            };
        }
        if (request === '../service/db') return { __esModule: true, default: dbStub };
        if (request === './builtin') return { PERM, PRIV };
        if (request === './contest') return contestStub;
        if (request === './contest-team') return contestTeamStub;
        if (request === './document') return { TYPE_CONTEST: 30, coll: contestDocumentCollection };
        if (request === './oplog') {
            return {
                coll: auditCollection,
                add: async (entry: any) => {
                    audits.push(entry);
                },
            };
        }
        if (request === './user') return { __esModule: true, default: userModelStub };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let batchModel: typeof import('../src/model/contest-team-batch');
try {
    delete require.cache[modulePath];
    batchModel = require(modulePath);
} finally {
    Module._load = originalLoad;
}

function actor(uid: number, manager = false) {
    return {
        _id: uid,
        hasPerm: (permission: bigint) => manager || permission === PERM.PERM_VIEW_CONTEST || permission === PERM.PERM_ATTEND_CONTEST,
        hasPriv: (privilege: number) => manager && privilege === PRIV.PRIV_EDIT_SYSTEM,
    } as any;
}

async function rejects(work: Promise<unknown>, errorType: new (...args: any[]) => Error) {
    try {
        await work;
    } catch (error) {
        expect(error).to.be.instanceOf(errorType);
        return error as Error;
    }
    expect.fail('expected promise to reject');
}

async function createClosedBatch(name = 'Summer Teams') {
    const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name });
    await batchModel.createTeam(
        'system',
        batch.batchId,
        { user: actor(99, true) },
        {
            name: 'Alpha',
            captainUid: 10,
            memberUids: [10, 11],
            managementMode: 'admin',
        },
    );
    await batchModel.createTeam(
        'system',
        batch.batchId,
        { user: actor(99, true) },
        {
            name: 'Beta',
            captainUid: 12,
            memberUids: [12],
            managementMode: 'admin',
        },
    );
    const latest = await batchModel.getBatch('system', batch.batchId);
    await batchModel.closeBatch('system', batch.batchId, latest.revision, { user: actor(99, true) });
    return await batchModel.getBatch('system', batch.batchId);
}

async function createPlannedClosedBatch(name = 'Summer Teams') {
    const batch = await createClosedBatch(name);
    contestDocs[0].plannedTeamBatchId = batch.batchId;
    return batch;
}

beforeEach(() => {
    batches.length = 0;
    batchTeams.length = 0;
    batchInvites.length = 0;
    contestTeams.length = 0;
    contestDocs.length = 0;
    records.length = 0;
    audits.length = 0;
    lockoutInvalidations.length = 0;
    users.clear();
    rejectedRosterUid = null;
    failInsertManyAfter = null;
    contestReads = 0;
    mutateScopeOnSecondContestRead = false;
    failInviteUpdateManyOnce = false;
    failBatchInsertOnce = false;
    (global as any).Hydro.model.vigilguard = {
        invalidateLockoutCache: (domainId: string) => lockoutInvalidations.push(domainId),
    };
    for (const uid of [10, 11, 12, 13, 14, 15, 16, 99]) {
        users.set(uid, {
            _id: uid,
            hasPerm: (permission: bigint) => permission === PERM.PERM_VIEW_CONTEST || permission === PERM.PERM_ATTEND_CONTEST,
        });
    }
    contestDocs.push({
        _id: new ObjectId('64a000000000000000000001'),
        domainId: 'system',
        docType: 30,
        docId: new ObjectId('64a000000000000000000001'),
        rule: 'acm',
        participationMode: 'team',
        beginAt: new Date('2099-01-01T00:00:00Z'),
    });
});

describe('P1.17 pre-contest team batches', () => {
    it('supports self assembly, invitation acceptance and freezes every write after close', async () => {
        await rejects(batchModel.createBatch('system', { user: actor(10) }, { name: 'Denied' }), TestPermissionError);
        const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Open Batch' });
        const team = await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(10) },
            {
                name: 'Self team',
                captainUid: 10,
                memberUids: [10],
                managementMode: 'self',
            },
        );
        const invite = await batchModel.createInvite('system', batch.batchId, { user: actor(10) }, 11);
        const accepted = await batchModel.acceptInvite('system', batch.batchId, invite.inviteId, { user: actor(11) });
        expect(accepted.memberUids).to.deep.equal([10, 11]);
        expect(batchInvites.find((item) => same(item.inviteId, invite.inviteId)).status).to.equal('accepted');
        await rejects(
            batchModel.createTeam(
                'system',
                batch.batchId,
                { user: actor(11) },
                {
                    name: 'Duplicate member',
                    captainUid: 11,
                    memberUids: [11],
                    managementMode: 'self',
                },
            ),
            TestConflictError,
        );
        const latest = await batchModel.getBatch('system', batch.batchId);
        const closed = await batchModel.closeBatch('system', batch.batchId, latest.revision, { user: actor(99, true) });
        expect(closed.status).to.equal('closed');
        await rejects(
            batchModel.updateTeam('system', batch.batchId, team.teamId, { user: actor(10) }, { expectedRevision: accepted.revision, name: 'Late' }),
            TestConflictError,
        );
    });

    it('keeps invitations many-to-one until one acceptance and enforces the three-member ceiling', async () => {
        const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Choice Batch' });
        const alpha = await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(10) },
            {
                name: 'Alpha',
                captainUid: 10,
                memberUids: [10],
                managementMode: 'self',
            },
        );
        await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(12) },
            {
                name: 'Beta',
                captainUid: 12,
                memberUids: [12],
                managementMode: 'self',
            },
        );
        const alphaInvite = await batchModel.createInvite('system', batch.batchId, { user: actor(10) }, 11);
        const betaInvite = await batchModel.createInvite('system', batch.batchId, { user: actor(12) }, 11);
        await batchModel.acceptInvite('system', batch.batchId, betaInvite.inviteId, { user: actor(11) });
        expect(batchInvites.find((item) => same(item.inviteId, alphaInvite.inviteId)).status).to.equal('superseded');
        expect(batchInvites.find((item) => same(item.inviteId, betaInvite.inviteId)).status).to.equal('accepted');

        const updated = await batchModel.updateTeam(
            'system',
            batch.batchId,
            alpha.teamId,
            { user: actor(99, true) },
            {
                expectedRevision: alpha.revision,
                memberUids: [10, 13],
                captainUid: 10,
            },
        );
        await rejects(
            batchModel.updateTeam(
                'system',
                batch.batchId,
                alpha.teamId,
                { user: actor(99, true) },
                {
                    expectedRevision: updated.revision,
                    memberUids: [10, 12, 13, 99],
                    captainUid: 10,
                },
            ),
            TestValidationError,
        );
    });

    it('reports a durable team update as committed when invitation synchronization fails afterward', async () => {
        const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Post-commit Batch' });
        const team = await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(10) },
            {
                name: 'Writers',
                captainUid: 10,
                memberUids: [10],
                managementMode: 'self',
            },
        );
        await batchModel.createInvite('system', batch.batchId, { user: actor(10) }, 11);
        const originalRevision = team.revision;
        failInviteUpdateManyOnce = true;
        const logged: unknown[][] = [];
        const originalError = console.error;
        console.error = (...args: unknown[]) => logged.push(args);
        try {
            const updated = await batchModel.updateTeam(
                'system',
                batch.batchId,
                team.teamId,
                { user: actor(10) },
                { expectedRevision: team.revision, name: 'Writers Updated' },
            );
            expect(updated).to.include({ name: 'Writers Updated', revision: originalRevision + 1 });
        } finally {
            console.error = originalError;
        }
        expect(logged).to.have.length(1);
        expect(String(logged[0][0])).to.include('committed mutation post-commit step failed');
        expect(audits.at(-1)).to.include({ operation: 'team-update', result: 'success' });
    });

    it('copies active one-to-three-person rosters into independent open batches', async () => {
        const source = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Reusable Teams', description: 'Summer roster' });
        await batchModel.createTeam(
            'system',
            source.batchId,
            { user: actor(10) },
            { name: 'Solo', captainUid: 10, memberUids: [10], managementMode: 'self' },
        );
        await batchModel.createInvite('system', source.batchId, { user: actor(10) }, 16);
        await batchModel.createTeam(
            'system',
            source.batchId,
            { user: actor(99, true) },
            { name: 'Duo', captainUid: 11, memberUids: [11, 12], managementMode: 'admin' },
        );
        await batchModel.createTeam(
            'system',
            source.batchId,
            { user: actor(99, true) },
            { name: 'Trio', captainUid: 13, memberUids: [13, 14, 15], managementMode: 'admin' },
        );
        const sourceTeams = await batchModel.getMultiTeam('system', source.batchId).toArray();

        const copied = await batchModel.copyBatch(
            'system',
            source.batchId,
            { user: actor(99, true) },
            { name: 'Reusable Teams（副本）', description: 'Next contest' },
        );

        expect(copied).to.include({ teamCount: 3, memberCount: 6 });
        expect(copied.batch).to.include({ name: 'Reusable Teams（副本）', description: 'Next contest', status: 'open', revision: 1 });
        expect(copied.batch.copiedFromBatchId.equals(source.batchId)).to.equal(true);
        expect(copied.batch.batchId.equals(source.batchId)).to.equal(false);
        const targetTeams = await batchModel.getMultiTeam('system', copied.batch.batchId).toArray();
        expect(targetTeams.map((team) => [team.name, team.memberUids, team.managementMode, team.revision])).to.deep.equal(
            sourceTeams.map((team) => [team.name, team.memberUids, team.managementMode, 1]),
        );
        expect(new Set([...sourceTeams, ...targetTeams].map((team) => team.teamId.toHexString())).size).to.equal(6);
        expect(batchInvites.filter((invite) => same(invite.batchId, copied.batch.batchId))).to.have.length(0);
        expect(audits.at(-1)).to.include({ operation: 'copy', result: 'success', teamCount: 3, memberCount: 6 });
        expect(audits.at(-1).sourceBatchId.equals(source.batchId)).to.equal(true);
        expect(audits.at(-1)).to.include({ sourceRevision: source.revision, fromRevision: 0, toRevision: 1 });

        const targetSolo = targetTeams.find((team) => team.name === 'Solo');
        await batchModel.updateTeam(
            'system',
            copied.batch.batchId,
            targetSolo.teamId,
            { user: actor(99, true) },
            { expectedRevision: targetSolo.revision, name: 'Solo Copy' },
        );
        expect((await batchModel.getTeam('system', source.batchId, sourceTeams.find((team) => team.name === 'Solo').teamId)).name).to.equal('Solo');
    });

    it('rejects unauthorized, duplicate, cross-domain and malformed copy sources before writing', async () => {
        const source = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Validated Source' });
        await batchModel.createTeam(
            'system',
            source.batchId,
            { user: actor(99, true) },
            { name: 'Alpha', captainUid: 10, memberUids: [10, 11], managementMode: 'admin' },
        );
        await batchModel.createTeam(
            'system',
            source.batchId,
            { user: actor(99, true) },
            { name: 'Beta', captainUid: 12, memberUids: [12], managementMode: 'admin' },
        );
        const baseline = { batches: batches.length, teams: batchTeams.length };

        await rejects(batchModel.copyBatch('system', source.batchId, { user: actor(10) }, { name: 'Denied Copy' }), TestPermissionError);
        await rejects(batchModel.copyBatch('system', source.batchId, { user: actor(99, true) }, { name: source.name }), TestConflictError);
        await rejects(
            batchModel.copyBatch('another-domain', source.batchId, { user: actor(99, true) }, { name: 'Cross-domain Copy' }),
            TestConflictError,
        );

        const alpha = batchTeams.find((team) => same(team.batchId, source.batchId) && team.name === 'Alpha');
        const beta = batchTeams.find((team) => same(team.batchId, source.batchId) && team.name === 'Beta');
        alpha.memberUids = [10, 10];
        await rejects(batchModel.copyBatch('system', source.batchId, { user: actor(99, true) }, { name: 'Malformed Copy' }), TestConflictError);
        alpha.memberUids = [10, 11];
        beta.memberUids = [11, 12];
        await rejects(batchModel.copyBatch('system', source.batchId, { user: actor(99, true) }, { name: 'Repeated Member Copy' }), TestConflictError);
        expect({ batches: batches.length, teams: batchTeams.length }).to.deep.equal(baseline);
    });

    it('removes exact target documents when either copy write stage fails', async () => {
        const source = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Failure Source' });
        for (const [name, uid] of [
            ['Alpha', 10],
            ['Beta', 11],
        ] as const) {
            await batchModel.createTeam(
                'system',
                source.batchId,
                { user: actor(99, true) },
                { name, captainUid: uid, memberUids: [uid], managementMode: 'admin' },
            );
        }
        const baseline = { batches: batches.length, teams: batchTeams.length };

        failInsertManyAfter = 1;
        const partialError = await rejects(
            batchModel.copyBatch('system', source.batchId, { user: actor(99, true) }, { name: 'Partial Copy' }),
            Error,
        );
        expect(partialError.message).to.equal('injected partial insert failure');
        expect({ batches: batches.length, teams: batchTeams.length }).to.deep.equal(baseline);
        failInsertManyAfter = null;

        failBatchInsertOnce = true;
        const publishError = await rejects(
            batchModel.copyBatch('system', source.batchId, { user: actor(99, true) }, { name: 'Publish Failure Copy' }),
            Error,
        );
        expect(publishError.message).to.equal('injected batch publish failure');
        expect({ batches: batches.length, teams: batchTeams.length }).to.deep.equal(baseline);
        expect(audits.slice(-2).every((entry) => entry.operation === 'copy' && entry.result === 'rejected')).to.equal(true);
    });

    it('reopens an unused closed batch with its pending invitations intact', async () => {
        const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Reopen Me' });
        await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(10) },
            { name: 'Self Team', captainUid: 10, memberUids: [10], managementMode: 'self' },
        );
        const invite = await batchModel.createInvite('system', batch.batchId, { user: actor(10) }, 11);
        const latest = await batchModel.getBatch('system', batch.batchId);
        const closed = await batchModel.closeBatch('system', batch.batchId, latest.revision, { user: actor(99, true) });
        const closedRevision = closed.revision;

        expect(await batchModel.canReopenBatch('system', batch.batchId)).to.equal(true);
        await rejects(batchModel.reopenBatch('system', batch.batchId, closedRevision - 1, { user: actor(99, true) }), TestConflictError);
        expect((await batchModel.getBatch('system', batch.batchId)).status).to.equal('closed');
        const reopened = await batchModel.reopenBatch('system', batch.batchId, closedRevision, { user: actor(99, true) });
        expect(reopened).to.include({ status: 'open', revision: closedRevision + 1 });
        expect(reopened.closedAt).to.equal(undefined);
        expect(reopened.closedBy).to.equal(undefined);
        expect(
            (await batchModel.getPendingInvitesForUser('system', batch.batchId, 11).toArray()).map((item) => item.inviteId.toHexString()),
        ).to.deep.equal([invite.inviteId.toHexString()]);
        await rejects(batchModel.reopenBatch('system', batch.batchId, closedRevision, { user: actor(99, true) }), TestConflictError);
        await rejects(batchModel.reopenBatch('system', batch.batchId, reopened.revision, { user: actor(10) }), TestPermissionError);
        expect(audits.find((entry) => entry.operation === 'reopen' && entry.result === 'success')).to.include({
            fromRevision: closedRevision,
            toRevision: reopened.revision,
        });
    });

    it('rejects reopening when any finalized binding, source team or success audit remains', async () => {
        const bound = await createClosedBatch('Bound Evidence');
        contestDocs[0].teamBatchId = bound.batchId;

        const sourced = await createClosedBatch('Source Evidence');
        contestTeams.push({
            _id: new ObjectId(),
            teamId: new ObjectId(),
            domainId: 'system',
            contestId: new ObjectId(),
            sourceBatchId: sourced.batchId,
            active: false,
        });

        const audited = await createClosedBatch('Audit Evidence');
        audits.push({
            type: 'contest.team-batch.snapshot',
            operation: 'snapshot',
            domainId: 'system',
            batchId: audited.batchId,
            result: 'success',
        });

        for (const batch of [bound, sourced, audited]) {
            expect(await batchModel.canReopenBatch('system', batch.batchId)).to.equal(false);
            await rejects(batchModel.reopenBatch('system', batch.batchId, batch.revision, { user: actor(99, true) }), TestConflictError);
        }
    });

    it('persists first use and serializes snapshot activation against reopen', async () => {
        const batch = await createPlannedClosedBatch('First Use');
        await batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99);
        const used = await batchModel.getBatch('system', batch.batchId);
        expect(used.firstSnapshotContestId.equals(contestDocs[0].docId)).to.equal(true);
        expect(used.firstSnapshotHash).to.match(/^[a-f0-9]{64}$/);
        expect(used.firstSnapshotAt).to.be.instanceOf(Date);

        contestTeams.length = 0;
        delete contestDocs[0].teamBatchId;
        delete contestDocs[0].teamBatchSnapshotHash;
        delete contestDocs[0].teamBatchSnapshotAt;
        delete contestDocs[0].teamBatchSnapshotCount;
        for (let index = audits.length - 1; index >= 0; index -= 1) {
            if (audits[index].operation === 'snapshot') audits.splice(index, 1);
        }
        expect(await batchModel.canReopenBatch('system', batch.batchId)).to.equal(false);
        await rejects(batchModel.reopenBatch('system', batch.batchId, used.revision, { user: actor(99, true) }), TestConflictError);

        const racing = await createClosedBatch('Race');
        contestDocs[0].plannedTeamBatchId = racing.batchId;
        const outcomes = await Promise.allSettled([
            batchModel.snapshotToContest('system', contestDocs[0].docId, racing.batchId, 99),
            batchModel.reopenBatch('system', racing.batchId, racing.revision, { user: actor(99, true) }),
        ]);
        expect(outcomes.filter((item) => item.status === 'fulfilled')).to.have.length(1);
        const racedBatch = await batchModel.getBatch('system', racing.batchId);
        if (outcomes[0].status === 'fulfilled') {
            expect(racedBatch.status).to.equal('closed');
            expect(contestDocs[0].teamBatchId.equals(racing.batchId)).to.equal(true);
        } else {
            expect(racedBatch.status).to.equal('open');
            expect(contestDocs[0].teamBatchId).to.equal(undefined);
            expect(contestTeams).to.have.length(0);
        }
    });

    it('pre-binds open or closed batches without materializing teams and supports change or clear', async () => {
        const open = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Open Plan' });
        await batchModel.createTeam(
            'system',
            open.batchId,
            { user: actor(99, true) },
            { name: 'Early Team', captainUid: 10, memberUids: [10], managementMode: 'admin' },
        );
        const plannedOpen = await batchModel.setContestPlannedBatch('system', contestDocs[0].docId, open.batchId, null, {
            user: actor(99, true),
        });
        expect(plannedOpen.plannedTeamBatchId.equals(open.batchId)).to.equal(true);
        expect(contestTeams).to.have.length(0);

        await batchModel.createTeam(
            'system',
            open.batchId,
            { user: actor(99, true) },
            { name: 'Late Team', captainUid: 11, memberUids: [11], managementMode: 'admin' },
        );
        expect(await batchModel.countBatchTeams('system', open.batchId)).to.equal(2);
        expect(contestTeams).to.have.length(0);

        const closed = await createClosedBatch('Closed Plan');
        const plannedClosed = await batchModel.setContestPlannedBatch('system', contestDocs[0].docId, closed.batchId, open.batchId, {
            user: actor(99, true),
        });
        expect(plannedClosed.plannedTeamBatchId.equals(closed.batchId)).to.equal(true);
        const cleared = await batchModel.setContestPlannedBatch('system', contestDocs[0].docId, null, closed.batchId, {
            user: actor(99, true),
        });
        expect(cleared.plannedTeamBatchId).to.equal(undefined);
        expect(contestTeams).to.have.length(0);

        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, open.batchId, null, { user: actor(10) }),
            TestPermissionError,
        );
        await rejects(
            batchModel.setContestPlannedBatch('another-domain', contestDocs[0].docId, open.batchId, null, { user: actor(99, true) }),
            TestConflictError,
        );
        contestDocs[0].participationMode = 'individual';
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, open.batchId, null, { user: actor(99, true) }),
            TestValidationError,
        );
    });

    it('rejects stale or late plan changes and any mutation after a finalized roster exists', async () => {
        const first = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'First Plan' });
        const second = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Second Plan' });
        await batchModel.setContestPlannedBatch('system', contestDocs[0].docId, first.batchId, null, { user: actor(99, true) });
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, second.batchId, null, { user: actor(99, true) }),
            TestConflictError,
        );

        records.push({ domainId: 'system', contest: contestDocs[0].docId });
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, second.batchId, first.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        records.length = 0;
        contestTeams.push({
            _id: new ObjectId(),
            teamId: new ObjectId(),
            domainId: 'system',
            contestId: contestDocs[0].docId,
            name: 'Existing',
            nameKey: 'existing',
            captainUid: 12,
            memberUids: [12],
            active: true,
        });
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, second.batchId, first.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        contestTeams.length = 0;
        contestDocs[0].teamBatchId = first.batchId;
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, second.batchId, first.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        delete contestDocs[0].teamBatchId;
        contestDocs[0].beginAt = new Date('2000-01-01T00:00:00Z');
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, second.batchId, first.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
    });

    it('runs a manager-only read-only readiness check and shares roster blockers with finalization', async () => {
        Object.assign(contestDocs[0], {
            vigilEnabled: true,
            entryMode: 'client_required',
            rated: false,
            endAt: new Date('2099-01-01T05:00:00Z'),
            lockAt: new Date('2099-01-01T04:00:00Z'),
        });
        const batch = await createPlannedClosedBatch('Readiness');
        const before = JSON.stringify({ batches, batchTeams, contestTeams, contestDocs, records, audits });
        await rejects(batchModel.checkContestReadiness('system', contestDocs[0].docId, { user: actor(10) }), TestPermissionError);

        const ready = await batchModel.checkContestReadiness('system', contestDocs[0].docId, { user: actor(99, true) });
        expect(ready).to.include({ result: 'warning', canFinalize: true, canStart: false, teamCount: 2, memberCount: 3, batchStatus: 'closed' });
        expect(ready.snapshotHash).to.match(/^[a-f0-9]{64}$/);
        expect(ready.items.some((item) => item.code === 'members_eligible' && item.level === 'pass')).to.equal(true);
        expect(JSON.stringify({ batches, batchTeams, contestTeams, contestDocs, records, audits })).to.equal(before);

        rejectedRosterUid = 11;
        const blocked = await batchModel.checkContestReadiness('system', contestDocs[0].docId, { user: actor(99, true) });
        expect(blocked).to.include({ result: 'block', canFinalize: false });
        expect(blocked.items.some((item) => item.code === 'member_ineligible')).to.equal(true);
        await rejects(
            batchModel.finalizePlannedBatchToContest('system', contestDocs[0].docId, batch.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        expect(contestTeams).to.have.length(0);
    });

    it('reports open, duplicate, started, record, Vigil and lock findings without automatic repair', async () => {
        const batch = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Open Readiness' });
        await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(99, true) },
            { name: 'First', captainUid: 10, memberUids: [10, 11], managementMode: 'admin' },
        );
        await batchModel.createTeam(
            'system',
            batch.batchId,
            { user: actor(99, true) },
            { name: 'Second', captainUid: 12, memberUids: [12], managementMode: 'admin' },
        );
        contestDocs[0].plannedTeamBatchId = batch.batchId;
        batchTeams.find((team) => team.name === 'Second').memberUids = [11, 12];
        records.push({ domainId: 'system', contest: contestDocs[0].docId });

        const report = await batchModel.checkContestReadiness('system', contestDocs[0].docId, {
            user: actor(99, true),
            now: new Date('2100-01-01T00:00:00Z'),
        });
        const codes = new Set(report.items.map((item) => item.code));
        for (const code of [
            'batch_open',
            'duplicate_members',
            'contest_started',
            'contest_has_records',
            'vigil_team_protocol_invalid',
            'scoreboard_lock_missing',
        ]) {
            expect(codes.has(code), code).to.equal(true);
        }
        expect(report).to.include({ result: 'block', canFinalize: false });
        expect(contestDocs[0].plannedTeamBatchId.equals(batch.batchId)).to.equal(true);
        expect(batch.status).to.equal('open');
    });

    it('verifies finalized snapshot hash and count consistency', async () => {
        Object.assign(contestDocs[0], {
            vigilEnabled: true,
            entryMode: 'client_required',
            rated: false,
            endAt: new Date('2099-01-01T05:00:00Z'),
            lockAt: new Date('2099-01-01T04:00:00Z'),
        });
        const batch = await createPlannedClosedBatch('Finalized Readiness');
        await batchModel.finalizePlannedBatchToContest('system', contestDocs[0].docId, batch.batchId, { user: actor(99, true) });
        expect(lockoutInvalidations).to.deep.equal(['system']);
        const repeated = await batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99);
        expect(repeated.alreadyApplied).to.equal(true);
        expect(lockoutInvalidations).to.deep.equal(['system', 'system']);
        const ready = await batchModel.checkContestReadiness('system', contestDocs[0].docId, { user: actor(99, true) });
        expect(ready).to.include({ result: 'pass', canFinalize: false, canStart: true, teamCount: 2, memberCount: 3 });
        expect(ready.items.some((item) => item.code === 'snapshot_consistent')).to.equal(true);

        contestDocs[0].teamBatchSnapshotCount = 99;
        const drifted = await batchModel.checkContestReadiness('system', contestDocs[0].docId, { user: actor(99, true) });
        expect(drifted).to.include({ result: 'block', canFinalize: false });
        expect(drifted.items.some((item) => item.code === 'snapshot_inconsistent')).to.equal(true);
    });

    for (const source of ['new', 'copied']) {
        it(`pre-binds and finalizes a ${source} configured ACM contest without rewriting its rule`, async () => {
            const setConfig = source === 'copied'
                ? copiedDraftUpdate({ rule: 'acm', pids: [1] }, 'contest').setConfig
                : createDraftConfig('contest');
            if (source === 'new') setConfig.settings.codePolicy = 'acm';
            Object.assign(contestDocs[0], { rule: 'contest', setConfig, participationRevision: 3 });
            const batch = await createClosedBatch();
            const contestId = contestDocs[0].docId;
            const manager = { user: actor(99, true) };
            await batchModel.setContestPlannedBatch('system', contestId, batch.batchId, null, manager);
            expect(contestTeams).to.have.length(0);
            await batchModel.finalizePlannedBatchToContest('system', contestId, batch.batchId, manager);
            expect(contestTeams.filter((team) => team.active)).to.have.length(2);
            expect(contestDocs[0]).to.include({ rule: 'contest', teamBatchSnapshotCount: 2, participationRevision: 3 });
            expect(contestDocs[0].teamBatchId.equals(batch.batchId)).to.equal(true);
            expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
        });
    }

    it('rejects a configured non-ACM policy even when the original rule was ACM', async () => {
        contestDocs[0].setConfig = createDraftConfig('contest');
        const batch = await createClosedBatch();
        await rejects(batchModel.setContestPlannedBatch('system', contestDocs[0].docId, batch.batchId, null, {
            user: actor(99, true),
        }), TestValidationError);
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
    });

    it('requires a schedule before pre-binding or finalizing a draft roster', async () => {
        const setConfig = createDraftConfig('contest');
        setConfig.settings.codePolicy = 'acm';
        Object.assign(contestDocs[0], { rule: 'contest', setConfig });
        delete contestDocs[0].beginAt;
        const batch = await createClosedBatch();
        const manager = { user: actor(99, true) };
        const id = contestDocs[0].docId;
        await rejects(batchModel.setContestPlannedBatch('system', id, batch.batchId, null, manager), TestValidationError);
        contestDocs[0].plannedTeamBatchId = batch.batchId;
        const report = await batchModel.checkContestReadiness('system', id, manager);
        expect(report.items.some((item) => item.code === 'contest_unscheduled' && item.level === 'block')).to.equal(true);
        expect(report.canFinalize).to.equal(false);
        await rejects(batchModel.finalizePlannedBatchToContest('system', id, batch.batchId, manager), TestValidationError);
        expect(contestTeams).to.have.length(0);
    });

    it('rejects a concurrent scoring revision while pre-binding', async (t) => {
        const setConfig = createDraftConfig('contest');
        setConfig.settings.codePolicy = 'acm';
        Object.assign(contestDocs[0], { rule: 'contest', setConfig });
        const batch = await createClosedBatch();
        const { findOneAndUpdate } = contestDocumentCollection;
        t.mock.method(contestDocumentCollection, 'findOneAndUpdate', (filter: unknown, update: unknown) => {
            setConfig.revision++;
            return findOneAndUpdate(filter, update);
        });
        await rejects(batchModel.setContestPlannedBatch('system', contestDocs[0].docId, batch.batchId, null, {
            user: actor(99, true),
        }), TestConflictError);
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
    });

    for (const field of ['revision', 'codePolicy']) {
        it(`rolls back activated teams when the configured ${field} changes just before binding`, async (t) => {
            const config = createDraftConfig('contest');
            config.settings.codePolicy = 'acm';
            Object.assign(contestDocs[0], { rule: 'contest', setConfig: config });
            const batch = await createPlannedClosedBatch();
            const { updateOne } = contestDocumentCollection;
            t.mock.method(contestDocumentCollection, 'updateOne', (filter: unknown, update: unknown) => {
                if (field === 'revision') config.revision++;
                else config.settings.codePolicy = 'highest';
                return updateOne(filter, update);
            });
            await rejects(batchModel.finalizePlannedBatchToContest('system', contestDocs[0].docId, batch.batchId, {
                user: actor(99, true),
            }), TestConflictError);
            expect(contestTeams).to.have.length(0);
            expect(contestDocs[0].teamBatchId).to.equal(undefined);
            expect(contestDocs[0].plannedTeamBatchId.equals(batch.batchId)).to.equal(true);
            expect(audits.at(-1)).to.include({ stage: 'binding-cas', result: 'rejected' });
        });
    }

    it('materializes independent contest teams and rejects a concurrent or repeated explicit finalization', async () => {
        const batch = await createPlannedClosedBatch();
        const contestId = contestDocs[0].docId;
        await rejects(batchModel.finalizePlannedBatchToContest('system', contestId, batch.batchId, { user: actor(10) }), TestPermissionError);
        const concurrent = await Promise.allSettled([
            batchModel.finalizePlannedBatchToContest('system', contestId, batch.batchId, { user: actor(99, true) }),
            batchModel.finalizePlannedBatchToContest('system', contestId, batch.batchId, { user: actor(99, true) }),
        ]);
        expect(concurrent.filter((result) => result.status === 'fulfilled')).to.have.length(1);
        expect(concurrent.filter((result) => result.status === 'rejected')).to.have.length(1);
        expect((concurrent.find((result) => result.status === 'fulfilled') as PromiseFulfilledResult<any>).value.alreadyApplied).to.equal(false);
        expect(contestTeams).to.have.length(2);
        expect(contestTeams.every((team) => team.active && team.snapshotState === 'active')).to.equal(true);
        expect(contestTeams.every((team) => team.sourceBatchId.equals(batch.batchId))).to.equal(true);
        expect(contestTeams.every((team) => !batchTeams.some((source) => source.teamId.equals(team.teamId)))).to.equal(true);
        expect(contestDocs[0]).to.include({ teamBatchSnapshotCount: 2 });
        expect(contestDocs[0].teamBatchId.equals(batch.batchId)).to.equal(true);
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
        expect(contestDocs[0].teamBatchSnapshotHash).to.match(/^[a-f0-9]{64}$/);
        await rejects(batchModel.finalizePlannedBatchToContest('system', contestId, batch.batchId, { user: actor(99, true) }), TestConflictError);

        const secondContestId = new ObjectId('64a000000000000000000002');
        contestDocs.push({
            ...contestDocs[0],
            _id: secondContestId,
            docId: secondContestId,
            teamBatchId: undefined,
            teamBatchSnapshotHash: undefined,
            teamBatchSnapshotAt: undefined,
            teamBatchSnapshotCount: undefined,
            plannedTeamBatchId: batch.batchId,
        });
        const third = await batchModel.snapshotToContest('system', secondContestId, batch.batchId, 99);
        const firstIds = contestTeams.filter((team) => team.contestId.equals(contestId)).map((team) => team.teamId.toHexString());
        const secondIds = contestTeams.filter((team) => team.contestId.equals(secondContestId)).map((team) => team.teamId.toHexString());
        expect(third.alreadyApplied).to.equal(false);
        expect(new Set([...firstIds, ...secondIds]).size).to.equal(4);
        expect(batchTeams.map((team) => team.name)).to.deep.equal(['Alpha', 'Beta']);
    });

    it('rejects open, empty, recorded or already-populated targets before exposing a snapshot', async () => {
        const unplanned = await createClosedBatch('Not Planned');
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, unplanned.batchId, 99), TestConflictError);

        const open = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Still Open' });
        await batchModel.createTeam(
            'system',
            open.batchId,
            { user: actor(99, true) },
            {
                name: 'Open Team',
                captainUid: 10,
                memberUids: [10],
                managementMode: 'admin',
            },
        );
        contestDocs[0].plannedTeamBatchId = open.batchId;
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, open.batchId, 99), TestConflictError);

        const empty = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Empty' });
        await batchModel.closeBatch('system', empty.batchId, empty.revision, { user: actor(99, true) });
        contestDocs[0].plannedTeamBatchId = empty.batchId;
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, empty.batchId, 99), TestConflictError);

        const closed = await createClosedBatch('Ready');
        contestDocs[0].plannedTeamBatchId = closed.batchId;
        records.push({ domainId: 'system', contest: contestDocs[0].docId });
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, closed.batchId, 99), TestConflictError);
        records.length = 0;
        contestTeams.push({
            _id: new ObjectId(),
            teamId: new ObjectId(),
            domainId: 'system',
            contestId: contestDocs[0].docId,
            name: 'Existing',
            nameKey: 'existing',
            captainUid: 13,
            memberUids: [13],
            active: true,
        });
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, closed.batchId, 99), TestConflictError);
        expect(contestTeams).to.have.length(1);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
    });

    it('rejects one ineligible member with exact context and leaves no visible or prepared teams', async () => {
        const batch = await createPlannedClosedBatch();
        rejectedRosterUid = 11;
        const error = await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99), TestConflictError);
        expect(error.message).to.include('teamId=').and.to.include('uid=11').and.to.include('stage=contest-eligibility');
        expect(contestTeams).to.have.length(0);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
    });

    it('rejects target eligibility drift at the final check and audits the exact failed stage', async () => {
        const batch = await createPlannedClosedBatch();
        mutateScopeOnSecondContestRead = true;
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99), TestConflictError);
        expect(contestTeams).to.have.length(0);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
        expect(audits.at(-1)).to.include({ operation: 'snapshot', result: 'rejected', stage: 'target-recheck' });
    });

    it('rejects an ACM rule change at the binding CAS and removes activated snapshot teams', async (t) => {
        const batch = await createPlannedClosedBatch();
        const { updateOne } = contestDocumentCollection;
        t.mock.method(contestDocumentCollection, 'updateOne', (filter: unknown, update: unknown) => {
            contestDocs[0].rule = 'oi';
            return updateOne(filter, update);
        });
        await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99), TestConflictError);
        expect(contestTeams).to.have.length(0);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
        const latest = await batchModel.getBatch('system', batch.batchId);
        expect(latest.firstSnapshotAt).to.equal(undefined);
        expect(latest.firstSnapshotContestId).to.equal(undefined);
        expect(latest.firstSnapshotHash).to.equal(undefined);
        expect(audits.at(-1)).to.include({ operation: 'snapshot', result: 'rejected', stage: 'binding-cas' });
    });

    it('cleans an exact partially inserted snapshot without hiding the original failure', async () => {
        const batch = await createPlannedClosedBatch();
        failInsertManyAfter = 1;
        const error = await rejects(batchModel.snapshotToContest('system', contestDocs[0].docId, batch.batchId, 99), Error);
        expect(error.message).to.equal('injected partial insert failure');
        expect(contestTeams).to.have.length(0);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
    });

    it('writes a created contest planned pointer without the existing-contest plan gates', async () => {
        const open = await batchModel.createBatch('system', { user: actor(99, true) }, { name: 'Create Open' });
        await batchModel.createTeam(
            'system',
            open.batchId,
            { user: actor(99, true) },
            { name: 'Create Team', captainUid: 10, memberUids: [10], managementMode: 'admin' },
        );
        contestDocs[0].beginAt = new Date('2000-01-01T00:00:00Z');
        records.push({ domainId: 'system', contest: contestDocs[0].docId });
        contestTeams.push({
            _id: new ObjectId(),
            teamId: new ObjectId(),
            domainId: 'system',
            contestId: contestDocs[0].docId,
            name: 'Existing',
            nameKey: 'existing',
            captainUid: 13,
            memberUids: [13],
            active: true,
        });
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, open.batchId, null, { user: actor(99, true) }),
            TestConflictError,
        );
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);

        const written = await batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, open.batchId, {
            user: actor(99, true),
        });
        expect(written.plannedTeamBatchId.equals(open.batchId)).to.equal(true);
        expect(contestDocs[0].plannedTeamBatchId.equals(open.batchId)).to.equal(true);
        expect(contestTeams).to.have.length(1);
        expect(audits.at(-1)).to.include({ operation: 'plan', result: 'success', stage: 'create:open' });

        const repeated = await batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, open.batchId, {
            user: actor(99, true),
        });
        expect(repeated.plannedTeamBatchId.equals(open.batchId)).to.equal(true);

        const closed = await createClosedBatch('Create Closed');
        await rejects(
            batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, closed.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        delete contestDocs[0].plannedTeamBatchId;
        const writtenClosed = await batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, closed.batchId, {
            user: actor(99, true),
        });
        expect(writtenClosed.plannedTeamBatchId.equals(closed.batchId)).to.equal(true);
        expect(contestTeams).to.have.length(1);

        await rejects(
            batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, closed.batchId, { user: actor(10) }),
            TestPermissionError,
        );
        await rejects(
            batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, new ObjectId(), { user: actor(99, true) }),
            TestValidationError,
        );
        await rejects(
            batchModel.writeCreatedContestPlannedBatch('another-domain', contestDocs[0].docId, closed.batchId, { user: actor(99, true) }),
            TestValidationError,
        );
    });

    it('lets explicit finalization consume a planned pointer written after create', async () => {
        Object.assign(contestDocs[0], {
            vigilEnabled: true,
            entryMode: 'client_required',
            rated: false,
            endAt: new Date('2099-01-01T05:00:00Z'),
            lockAt: new Date('2099-01-01T04:00:00Z'),
        });
        const batch = await createClosedBatch('Create Then Finalize');
        await batchModel.writeCreatedContestPlannedBatch('system', contestDocs[0].docId, batch.batchId, { user: actor(99, true) });
        const finalized = await batchModel.finalizePlannedBatchToContest('system', contestDocs[0].docId, batch.batchId, {
            user: actor(99, true),
        });
        expect(finalized.alreadyApplied).to.equal(false);
        expect(contestDocs[0].teamBatchId.equals(batch.batchId)).to.equal(true);
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
        expect(contestTeams).to.have.length(2);
        await rejects(
            batchModel.finalizePlannedBatchToContest('system', contestDocs[0].docId, batch.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
    });

    it('clears finalized team-batch pointers inside the contest-team boundary', async () => {
        const batch = await createClosedBatch('Clear Pointers');
        const snapshotAt = new Date('2099-01-01T00:00:00Z');
        Object.assign(contestDocs[0], {
            participationMode: 'individual',
            teamBatchId: batch.batchId,
            plannedTeamBatchId: batch.batchId,
            teamBatchSnapshotHash: 'ab'.repeat(32),
            teamBatchSnapshotAt: snapshotAt,
            teamBatchSnapshotCount: 2,
        });
        await rejects(
            batchModel.setContestPlannedBatch('system', contestDocs[0].docId, null, batch.batchId, { user: actor(99, true) }),
            TestConflictError,
        );
        expect(contestDocs[0].teamBatchId.equals(batch.batchId)).to.equal(true);

        batches.length = 0;
        const cleared = await batchModel.clearContestTeamBatchPointers('system', contestDocs[0].docId, { user: actor(10) });
        expect(cleared.teamBatchId).to.equal(undefined);
        expect(cleared.plannedTeamBatchId).to.equal(undefined);
        expect(cleared.teamBatchSnapshotHash).to.equal(undefined);
        expect(cleared.teamBatchSnapshotAt).to.equal(undefined);
        expect(cleared.teamBatchSnapshotCount).to.equal(undefined);
        expect(contestDocs[0].teamBatchId).to.equal(undefined);
        expect(contestDocs[0].plannedTeamBatchId).to.equal(undefined);
        expect(contestDocs[0].teamBatchSnapshotHash).to.equal(undefined);
        expect(contestDocs[0].teamBatchSnapshotAt).to.equal(undefined);
        expect(contestDocs[0].teamBatchSnapshotCount).to.equal(undefined);
        expect(audits.at(-1)).to.include({ operation: 'plan', result: 'success', stage: 'clear-individual' });

        const repeated = await batchModel.clearContestTeamBatchPointers('system', contestDocs[0].docId, { user: actor(10) });
        expect(repeated.teamBatchId).to.equal(undefined);
        expect(repeated.plannedTeamBatchId).to.equal(undefined);
    });

    it('wires contest create and individual-switch through the exported pointer helpers', () => {
        const { readFileSync } = require('node:fs');
        const handler = readFileSync(require.resolve('../src/handler/contest.ts'), 'utf8');
        expect(handler).to.include('contestTeamBatch.writeCreatedContestPlannedBatch');
        expect(handler).to.include('await contest.del(authoritativeDomainId, tid)');
        expect(handler).to.include('contestTeamBatch.clearContestTeamBatchPointers');
        expect(handler).to.include('contestTeamBatch.setContestPlannedBatch');
        expect(handler).not.to.include('requestedPlannedTeamBatchId ? { plannedTeamBatchId: requestedPlannedTeamBatchId }');
        expect(handler).not.to.include('document.set(authoritativeDomainId, document.TYPE_CONTEST, tid, undefined');
    });
});
