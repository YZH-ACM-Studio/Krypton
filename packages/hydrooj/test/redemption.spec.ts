import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';

(global as any).Hydro ||= { model: {} };
const { PERM, PRIV } = require('../src/model/builtin.ts') as typeof import('../src/model/builtin');

const dbPath = require.resolve('../src/service/db.ts');
const documentPath = require.resolve('../src/model/document.ts');
const trainingPath = require.resolve('../src/model/training.ts');
const accessPath = require.resolve('../src/model/problem-set-access.ts');
const systemPath = require.resolve('../src/model/system.ts');
const redemptionPath = require.resolve('../src/model/redemption.ts');

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { collection: () => ({ createIndex: async () => 'ok', find: () => ({ toArray: async () => [] }) }) },
} as NodeModule;
require.cache[documentPath] = {
    id: documentPath,
    filename: documentPath,
    loaded: true,
    exports: { TYPE_TRAINING: 40, coll: { find: () => ({ toArray: async () => [] }) } },
} as NodeModule;
require.cache[systemPath] = {
    id: systemPath,
    filename: systemPath,
    loaded: true,
    exports: { get: () => ({ current: 1, keys: { 1: 'aa'.repeat(32) } }), set: async () => undefined },
} as NodeModule;

const granted: any[] = [];
require.cache[accessPath] = {
    id: accessPath,
    filename: accessPath,
    loaded: true,
    exports: {
        ACCESS_ENTITLEMENT_WHOLE_SET_STAGE: 0,
        problemSetAccessService: {
            async grantRedemptionEntitlement(input: any) {
                const existing = granted.find(
                    (row) =>
                        String(row.sourceId) === String(input.sourceId) &&
                        row.uid === input.uid &&
                        row.targetKind === input.targetKind &&
                        String(row.targetId) === String(input.targetId) &&
                        !row.revokedAt,
                );
                if (existing) return existing;
                const doc = { _id: new ObjectId(), revokedAt: null, ...input };
                granted.push(doc);
                return doc;
            },
            async grantStageRedemptionWithClosure(input: any) {
                const docs = (input.tdoc.dag || []).map((node: any) => ({
                    _id: new ObjectId(),
                    stageId: node._id,
                    revokedAt: null,
                    ...input,
                }));
                granted.push(...docs);
                return docs;
            },
            async revokeRedemptionEntitlement(input: any) {
                const current = granted.find((row) => String(row._id) === String(input.entitlementId) && row.uid === input.uid);
                if (!current) throw new Error('entitlement missing');
                current.revokedAt = new Date();
                return current;
            },
            async listActiveBySource(_domainId: string, uid: number, sourceId: ObjectId) {
                return granted.filter((row) => row.uid === uid && String(row.sourceId) === String(sourceId));
            },
            async getEntitlement(_domainId: string, uid: number, entitlementId: ObjectId) {
                return granted.find((row) => row.uid === uid && String(row._id) === String(entitlementId)) || null;
            },
            async evaluate() {
                return { discoverable: true, accessible: true, enrolled: true, sources: [{ kind: 'public' }], stageAccess: 'all' };
            },
        },
    },
} as NodeModule;
require.cache[trainingPath] = {
    id: trainingPath,
    filename: trainingPath,
    loaded: true,
    exports: {
        async get(_domainId: string, tid: ObjectId) {
            return currentTarget && String(currentTarget.docId) === String(tid) ? currentTarget : null;
        },
        async ensureEnrolled() {
            enrollments += 1;
            return true;
        },
    },
} as NodeModule;
delete require.cache[redemptionPath];
const { RedemptionService, normalizeRedemptionCode, redemptionCodeIsWeak, redemptionLookupSourceIds } = require(redemptionPath) as typeof import('../src/model/redemption');

const domainId = 'system';
const setId = new ObjectId();
const uid = 42;
let currentTarget: any = { domainId, docId: setId, owner: uid, kind: 'problem_set', dag: [{ _id: 1, title: 'A', requireNids: [], pids: [11] }] };
let enrollments = 0;

function actor(overrides: Record<string, unknown> = {}) {
    const perms = new Set<bigint>([PERM.PERM_CREATE_REDEMPTION_CODE, PERM.PERM_EDIT_TRAINING_SELF, ...(overrides.perms as bigint[] | undefined) || []]);
    return {
        _id: uid,
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => perms.has(perm)),
        hasPriv: (priv: number) => priv !== PRIV.PRIV_EDIT_SYSTEM,
        own: (doc: { owner?: number }) => doc?.owner === uid,
        ...overrides,
    };
}

function cloneDoc<V>(value: V): V {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (value instanceof Date) return new Date(value.getTime()) as V;
    if (value instanceof ObjectId || (value as any)._bsontype === 'ObjectId') return new ObjectId(String(value)) as V;
    if (Array.isArray(value)) return value.map((item) => cloneDoc(item)) as V;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) copy[k] = cloneDoc(v);
    return copy as V;
}

function memory<T extends { _id: ObjectId }>(rows: T[], cloneReads = false) {
    const out = <V>(value: V): V => (cloneReads ? cloneDoc(value) : value);
    return {
        async createIndex() {
            return 'ok';
        },
        find(filter: any = {}) {
            return {
                async toArray() {
                    return rows.filter((row) => match(row, filter)).map((row) => out(row));
                },
            };
        },
        async findOne(filter: any) {
            const hit = rows.find((row) => match(row, filter)) || null;
            return out(hit);
        },
        async insertOne(doc: T) {
            if (rows.some((row) => String(row._id) === String(doc._id))) {
                const error: any = new Error('duplicate');
                error.code = 11000;
                throw error;
            }
            if (
                'codeId' in (doc as object) &&
                'uid' in (doc as object) &&
                rows.some(
                    (row: any) =>
                        String(row.codeId) === String((doc as any).codeId) &&
                        row.uid === (doc as any).uid &&
                        row.domainId === (doc as any).domainId,
                )
            ) {
                const error: any = new Error('duplicate');
                error.code = 11000;
                throw error;
            }
            rows.push(doc);
            return { insertedId: doc._id };
        },
        async insertMany(docs: T[]) {
            for (const doc of docs) await this.insertOne(doc);
            return { insertedCount: docs.length };
        },
        async updateOne(filter: any, update: any) {
            const current = rows.find((row) => match(row, filter));
            if (!current) return { matchedCount: 0, modifiedCount: 0 };
            applyUpdate(current, update);
            return { matchedCount: 1, modifiedCount: 1 };
        },
        async findOneAndUpdate(filter: any, update: any) {
            const current = rows.find((row) => match(row, filter));
            if (!current) return null;
            applyUpdate(current, update);
            return current;
        },
        async deleteMany(filter: any) {
            const kept = rows.filter((row) => !match(row, filter));
            rows.length = 0;
            rows.push(...kept);
        },
    };
}

function applyUpdate(current: any, update: any) {
    Object.assign(current, update.$set || {});
    if (update.$inc) {
        for (const [key, value] of Object.entries(update.$inc)) current[key] = (current[key] || 0) + (value as number);
    }
    if (update.$addToSet) {
        for (const [key, value] of Object.entries(update.$addToSet)) {
            const list = current[key] || [];
            if (!list.some((item: unknown) => String(item) === String(value))) list.push(value);
            current[key] = list;
        }
    }
}

function matchValue(actual: unknown, expected: unknown): boolean {
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof ObjectId) && !(expected as any)._bsontype) {
        const ops = expected as Record<string, unknown>;
        if ('$lt' in ops) return typeof actual === 'number' && actual < (ops.$lt as number);
        if ('$ne' in ops) return String(actual) !== String(ops.$ne) && actual !== ops.$ne;
        if ('$nin' in ops) {
            const list = Array.isArray(actual) ? actual : [];
            return !(ops.$nin as unknown[]).some((item) => list.some((entry) => String(entry) === String(item)));
        }
        if ('$in' in ops) return (ops.$in as unknown[]).some((item) => String(actual) === String(item));
    }
    if (expected instanceof ObjectId || (expected && typeof expected === 'object' && (expected as any)._bsontype)) {
        return String(actual) === String(expected);
    }
    if (expected === null) return actual === null || actual === undefined;
    return actual === expected || String(actual) === String(expected);
}

function match(row: any, filter: any) {
    for (const [key, value] of Object.entries(filter || {})) {
        if (!matchValue(row[key], value)) return false;
    }
    return true;
}

function harness(cloneReads = false) {
    granted.length = 0;
    enrollments = 0;
    const batches = memory([], cloneReads) as any;
    const codes = memory([], cloneReads) as any;
    const redemptions = memory([], cloneReads) as any;
    return {
        batches,
        codes,
        redemptions,
        redemption: new RedemptionService({
            batches,
            codes,
            redemptions,
            hmacKeys: async () => ({ current: 1, keys: { 1: 'ab'.repeat(32) } }),
            loadTraining: async () => currentTarget,
            findStudentGroupIds: async () => new Set(['g1']),
            randomCode: () => 'AUTOCODE-1',
        }),
    };
}

function service() {
    return harness().redemption;
}

describe('P3.6 redemption codes', () => {
    it('normalizes by trimming only and rejects control characters', () => {
        expect(normalizeRedemptionCode('  AbC 1  ')).to.equal('AbC 1');
        expect(redemptionCodeIsWeak('1234')).to.equal(true);
        expect(() => normalizeRedemptionCode('bad\ncode')).to.throw();
    });

    it('creates a single-use code, redeems atomically, and is idempotent for the same user', async () => {
        const redemption = service();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            count: 1,
        });
        expect(created.plaintext).to.have.length(1);
        const first = await redemption.redeem({ domainId, uid, user: actor(), code: created.plaintext[0].code });
        const again = await redemption.redeem({ domainId, uid, user: actor(), code: created.plaintext[0].code });
        expect(String(again._id)).to.equal(String(first._id));
        expect(enrollments).to.equal(2);
        expect(granted).to.have.length(1);
        await expectReject(redemption.redeem({ domainId, uid: 99, user: actor({ _id: 99 }), code: created.plaintext[0].code }));
    });

    it('keeps a limited code from overselling the last slot', async () => {
        const redemption = service();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'limited',
            maxUses: 1,
            count: 1,
            manualCodes: ['Limited-One-99'],
        });
        expect(created.warning).to.equal(undefined);
        await redemption.redeem({ domainId, uid, user: actor(), code: 'Limited-One-99' });
        await expectReject(redemption.redeem({ domainId, uid: 7, user: actor({ _id: 7 }), code: 'Limited-One-99' }));
    });

    it('freezes target edits after the first redemption', async () => {
        const redemption = service();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['FreezeMe12'],
        });
        await redemption.redeem({ domainId, uid, user: actor(), code: 'FreezeMe12' });
        await expectReject(
            redemption.editBatch({
                domainId,
                user: actor(),
                batchId: created.batch._id,
                allowedGroupIds: ['g2'],
            }),
        );
        const edited = await redemption.editBatch({
            domainId,
            user: actor(),
            batchId: created.batch._id,
            note: 'keep',
            maxUses: 2,
        });
        expect(edited.codes[0].maxUses).to.equal(2);
        expect(edited.codes[0].note).to.equal('keep');
    });

    it('refuses to shorten expiry after the first redemption', async () => {
        const redemption = service();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            expiresAt: new Date('2027-01-01T00:00:00Z'),
            manualCodes: ['ExpireLater1'],
        });
        await redemption.redeem({ domainId, uid, user: actor(), code: 'ExpireLater1' });
        await expectReject(
            redemption.editBatch({
                domainId,
                user: actor(),
                batchId: created.batch._id,
                expiresAt: new Date('2026-01-01T00:00:00Z'),
            }),
        );
    });

    it('serializes concurrent frozen batch edits so monotonic expiresAt and maxUses cannot be downgraded (CR-O5-2)', async () => {
        // Clone read results like real MongoDB so concurrent snapshots do not share mutable JS references.
        const redemption = harness(true).redemption;
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'limited',
            maxUses: 10,
            expiresAt: new Date('2027-01-01T00:00:00Z'),
            manualCodes: ['FrozenRace9'],
        });
        await redemption.redeem({ domainId, uid, user: actor(), code: 'FrozenRace9' });

        const [firstEdit, secondEdit] = await Promise.allSettled([
            redemption.editBatch({
                domainId,
                user: actor(),
                batchId: created.batch._id,
                maxUses: 20,
                expiresAt: new Date('2027-12-31T00:00:00Z'),
            }),
            redemption.editBatch({
                domainId,
                user: actor(),
                batchId: created.batch._id,
                maxUses: 15,
                expiresAt: new Date('2027-06-01T00:00:00Z'),
            }),
        ]);

        expect(firstEdit.status).to.equal('fulfilled');
        expect(secondEdit.status).to.equal('rejected');
        const current = await redemption.getBatch(domainId, actor(), created.batch._id);
        expect(current.codes[0].maxUses).to.equal(20);
        expect(current.codes[0].expiresAt?.toISOString()).to.equal('2027-12-31T00:00:00.000Z');
    });

    it('serializes concurrent redeem and unfrozen editBatch without wasting usedCount or wedging retries (CR3-O5-01)', async () => {
        const setIdB = new ObjectId();
        const targets = new Map<string, any>([
            [String(setId), { domainId, docId: setId, owner: uid, kind: 'problem_set', dag: [{ _id: 1, title: 'A', requireNids: [], pids: [11] }] }],
            [String(setIdB), { domainId, docId: setIdB, owner: uid, kind: 'problem_set', dag: [{ _id: 1, title: 'B', requireNids: [], pids: [22] }] }],
        ]);
        const groupByUid = new Map<number, Set<string>>([
            [uid, new Set(['g1'])],
            [99, new Set(['g2'])],
        ]);

        // Case 1: redeem enters first while editBatch({ allowedGroupIds: ['g2'] }) & ({ targetId: setIdB }) race mid-flight
        granted.length = 0;
        const batches1 = memory([], true) as any;
        const codes1 = memory([], true) as any;
        const redemptions1 = memory([], true) as any;
        let signalRedeemInFlight!: () => void;
        const redeemInFlight = new Promise<void>((resolve) => {
            signalRedeemInFlight = resolve;
        });
        let pauseRedeemOnce = true;
        const service1 = new RedemptionService({
            batches: batches1,
            codes: codes1,
            redemptions: redemptions1,
            hmacKeys: async () => ({ current: 1, keys: { 1: 'ab'.repeat(32) } }),
            loadTraining: async (_d, tid) => targets.get(String(tid)) || null,
            findStudentGroupIds: async (_d, targetUid) => {
                if (pauseRedeemOnce) {
                    pauseRedeemOnce = false;
                    signalRedeemInFlight();
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
                return groupByUid.get(targetUid) || new Set();
            },
        });
        const created1 = await service1.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            allowedGroupIds: ['g1'],
            kind: 'single',
            manualCodes: ['RaceGroup1'],
        });
        const redeemPromise = service1.redeem({ domainId, uid, user: actor(), code: 'RaceGroup1' });
        await redeemInFlight;
        const editPromise = service1.editBatch({
            domainId,
            user: actor(),
            batchId: created1.batch._id,
            targetId: setIdB,
            allowedGroupIds: ['g2'],
        });
        const [redeemResult, editResult] = await Promise.allSettled([redeemPromise, editPromise]);
        expect(redeemResult.status).to.equal('fulfilled');
        expect(editResult.status).to.equal('rejected');
        const stateAfter1 = await service1.getBatch(domainId, actor(), created1.batch._id);
        expect(stateAfter1.batch.firstRedeemedAt).to.be.instanceOf(Date);
        expect(String(stateAfter1.batch.targetId)).to.equal(String(setId));
        expect(stateAfter1.batch.allowedGroupIds).to.deep.equal(['g1']);
        expect(stateAfter1.codes[0].usedCount).to.equal(1);
        expect(granted).to.have.length(1);
        expect(String(granted[0].targetId)).to.equal(String(setId));

        // Case 2: unfrozen editBatch enters first, commits targetId: setIdB + allowedGroupIds: ['g2'], then concurrent redeem observes updated batch cleanly
        granted.length = 0;
        const batches2 = memory([], true) as any;
        const codes2 = memory([], true) as any;
        const redemptions2 = memory([], true) as any;
        let signalEditInFlight!: () => void;
        const editInFlight = new Promise<void>((resolve) => {
            signalEditInFlight = resolve;
        });
        let pauseEditTargetOnce = false;
        const service2 = new RedemptionService({
            batches: batches2,
            codes: codes2,
            redemptions: redemptions2,
            hmacKeys: async () => ({ current: 1, keys: { 1: 'ab'.repeat(32) } }),
            loadTraining: async (_d, tid) => {
                if (pauseEditTargetOnce && String(tid) === String(setIdB)) {
                    pauseEditTargetOnce = false;
                    signalEditInFlight();
                    await new Promise((resolve) => setTimeout(resolve, 25));
                }
                return targets.get(String(tid)) || null;
            },
            findStudentGroupIds: async (_d, targetUid) => groupByUid.get(targetUid) || new Set(),
        });
        const created2 = await service2.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            allowedGroupIds: ['g1'],
            kind: 'single',
            manualCodes: ['RaceTarget2'],
        });
        pauseEditTargetOnce = true;
        const editFirstPromise = service2.editBatch({
            domainId,
            user: actor(),
            batchId: created2.batch._id,
            targetId: setIdB,
            allowedGroupIds: ['g2'],
        });
        await editInFlight;
        const g1RedeemPromise = service2.redeem({ domainId, uid, user: actor(), code: 'RaceTarget2' });
        const [editFirstRes, g1RedeemRes] = await Promise.allSettled([editFirstPromise, g1RedeemPromise]);
        expect(editFirstRes.status).to.equal('fulfilled');
        expect(g1RedeemRes.status).to.equal('rejected');
        const stateAfter2 = await service2.getBatch(domainId, actor(), created2.batch._id);
        expect(stateAfter2.codes[0].usedCount).to.equal(0);
        expect(granted).to.have.length(0);

        const g2Doc = await service2.redeem({ domainId, uid: 99, user: actor({ _id: 99 }), code: 'RaceTarget2' });
        expect(String(g2Doc.targetId)).to.equal(String(setIdB));
        expect(granted).to.have.length(1);
        expect(String(granted[0].targetId)).to.equal(String(setIdB));
    });

    it('does not grant an edited target after quota is claimed', async () => {
        const { redemption, batches, codes, redemptions } = harness();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['PinRace99'],
        });
        const code = await codes.findOne({ batchId: created.batch._id });
        const claimId = new ObjectId();
        await redemptions.insertOne({
            _id: claimId,
            domainId,
            codeId: code._id,
            batchId: created.batch._id,
            uid,
            createdAt: new Date(),
            entitlementIds: [],
            quotaClaimed: true,
            targetKind: 'problem_set',
            targetId: setId,
            stageId: 0,
            allowedGroupIds: [],
        });
        await codes.updateOne({ _id: code._id }, { $inc: { usedCount: 1 }, $addToSet: { claimedRedemptionIds: claimId } });
        await batches.updateOne({ _id: created.batch._id }, { $set: { targetKind: 'course', targetId: new ObjectId() } });
        await expectReject(redemption.redeem({ domainId, uid, user: actor(), code: 'PinRace99' }));
        expect(granted).to.have.length(0);
    });

    it('hides a deleted target as a missing code and refuses a revoked source on retry', async () => {
        const redemption = service();
        await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['RevokeRetry1'],
        });
        const first = await redemption.redeem({ domainId, uid, user: actor(), code: 'RevokeRetry1' });
        expect(first.entitlementIds).to.have.length(1);
        const revoked = await redemption.revokeUserSource({
            domainId,
            user: actor(),
            uid,
            entitlementId: first.entitlementIds[0],
        });
        expect(revoked.revoked).to.have.length(1);
        expect(revoked.remainingSources.map((source) => source.kind)).to.deep.equal(['public']);
        await expectReject(redemption.redeem({ domainId, uid, user: actor(), code: 'RevokeRetry1' }));
        const missing = service();
        await missing.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['DeletedTarget'],
        });
        currentTarget = null;
        try {
            await missing.redeem({ domainId, uid, user: actor(), code: 'DeletedTarget' });
            expect.fail('expected missing target to fail closed');
        } catch (error: any) {
            expect(error.name).to.equal('NotFoundError');
            expect(String(error.message || error.params || '')).to.not.include(String(setId));
        } finally {
            currentTarget = { domainId, docId: setId, owner: uid, kind: 'problem_set', dag: [{ _id: 1, title: 'A', requireNids: [], pids: [11] }] };
        }
    });

    it('scopes lookup source ids to the actor batch code ids', async () => {
        const redemption = service();
        const own = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['LookupOwn1'],
        });
        const other = await redemption.createBatch({
            domainId,
            user: actor({ _id: 99, perms: [PERM.PERM_CREATE_REDEMPTION_CODE, PERM.PERM_EDIT_TRAINING] }),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['LookupOther1'],
        });
        const ownIds = redemptionLookupSourceIds(await redemption.listBatches(domainId, actor()));
        expect(ownIds.has(String(own.plaintext[0].codeId))).to.equal(true);
        expect(ownIds.has(String(other.plaintext[0].codeId))).to.equal(false);
        const admin = actor({
            _id: 1,
            hasPerm: () => false,
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        const allIds = redemptionLookupSourceIds(await redemption.listBatches(domainId, admin));
        expect(allIds.has(String(own.plaintext[0].codeId))).to.equal(true);
        expect(allIds.has(String(other.plaintext[0].codeId))).to.equal(true);
    });

    it('refuses another creator without canManageAll from revoking a source', async () => {
        const redemption = service();
        await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set',
            targetId: setId,
            kind: 'single',
            manualCodes: ['RevokeOther1'],
        });
        const first = await redemption.redeem({ domainId, uid, user: actor(), code: 'RevokeOther1' });
        try {
            await redemption.revokeUserSource({
                domainId,
                user: actor({ _id: 99 }),
                uid,
                entitlementId: first.entitlementIds[0],
            });
            expect.fail('expected forbidden');
        } catch (error: any) {
            expect(error.name).to.equal('ForbiddenError');
        }
    });

    it('resets stageId to 0 when editing an unfrozen problem_set_stage batch to problem_set or course (#57:T07-D-08)', async () => {
        const redemption = service();
        const created = await redemption.createBatch({
            domainId,
            user: actor(),
            targetKind: 'problem_set_stage',
            targetId: setId,
            stageId: 1,
            kind: 'single',
            allowedGroupIds: ['g1', 'g2'],
            manualCodes: ['StageReset1'],
        });
        expect(created.batch.stageId).to.equal(1);

        const edited = await redemption.editBatch({
            domainId,
            user: actor(),
            batchId: created.batch._id,
            targetKind: 'problem_set',
            targetId: setId,
        });
        expect(edited.batch.targetKind).to.equal('problem_set');
        expect(edited.batch.stageId).to.equal(0);

        // Handler postEdit clears allowedGroupIds when empty string is explicitly submitted on unfrozen batch,
        // while preserving allowedGroupIds when omitted from body.
        const Module = require('module');
        const serverPath = require.resolve('../src/service/server.ts');
        const busPath = require.resolve('../src/service/bus.ts');
        const oplogPath = require.resolve('../src/model/oplog.ts');
        const handlerPath = require.resolve('../src/handler/redemption.ts');
        const { Types } = require('@hydrooj/framework/validator') as typeof import('@hydrooj/framework/validator');
        const decorators = require('@hydrooj/framework/decorators') as typeof import('@hydrooj/framework/decorators');
        class StubHandler {
            domain: any;
            user: any;
            request: any;
            response: any;
            checkPerm() {}
            checkPriv() {}
            back() {}
            url() { return ''; }
        }
        const serverStub = {
            __esModule: true,
            Handler: StubHandler,
            ...decorators,
            Types,
        };
        const beforeKeys = new Set(Object.keys(require.cache));
        const cacheSnap = new Map<string, NodeModule | undefined>();
        for (const p of [handlerPath, serverPath, busPath, oplogPath]) {
            cacheSnap.set(p, require.cache[p]);
            delete require.cache[p];
        }
        const origLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (typeof request === 'string') {
                try {
                    const resolved = Module._resolveFilename(request, parent, isMain);
                    if (resolved === serverPath) return serverStub;
                    if (resolved === busPath) return { parallel: async () => undefined, emit: () => undefined, on: () => () => undefined, once: () => () => undefined };
                    if (resolved === oplogPath) return { log: async () => undefined };
                } catch {
                    // ignore
                }
            }
            return origLoad.call(this, request, parent, isMain);
        };
        let ManageHandler!: any;
        try {
            const handlerMod = require(handlerPath) as {
                apply: (ctx: { Route: (name: string, path: string, ctor: any) => void }) => Promise<void> | void;
            };
            const routeMap: Record<string, any> = {};
            void handlerMod.apply({
                Route(name, _path, ctor) {
                    routeMap[name] = ctor;
                },
            });
            ManageHandler = routeMap.manage_redemption_codes;
        } finally {
            Module._load = origLoad;
            for (const key of Object.keys(require.cache)) {
                if (!beforeKeys.has(key)) delete require.cache[key];
            }
            for (const [p, snap] of cacheSnap) {
                if (snap) require.cache[p] = snap;
                else delete require.cache[p];
            }
        }
        const { redemptionService: singleton } = require('../src/model/redemption.ts') as typeof import('../src/model/redemption');
        const originalEdit = singleton.editBatch;
        const receivedInputs: Array<Record<string, unknown>> = [];
        singleton.editBatch = (async (input: any) => {
            receivedInputs.push(input);
            return edited;
        }) as typeof singleton.editBatch;
        try {
            const makeManage = (body: Record<string, unknown>) => {
                const instance = new ManageHandler();
                instance.domain = { _id: domainId };
                instance.user = actor();
                instance.request = { body, headers: {} };
                instance.response = { addHeader: () => undefined, body: {} };
                return instance;
            };
            await makeManage({ batchId: created.batch._id, targetKind: 'problem_set', allowedGroupIds: '' }).postEdit(
                domainId,
                created.batch._id,
                undefined,
                'problem_set',
                undefined,
                undefined,
                undefined,
            );
            expect(receivedInputs[0]?.allowedGroupIds).to.deep.equal([]);

            await makeManage({ batchId: created.batch._id, note: 'only note' }).postEdit(
                domainId,
                created.batch._id,
                'only note',
            );
            expect(receivedInputs[1]?.allowedGroupIds).to.equal(undefined);
        } finally {
            singleton.editBatch = originalEdit;
        }
    });
});

async function expectReject(work: Promise<unknown>) {
    try {
        await work;
        expect.fail('expected rejection');
    } catch (error) {
        expect(error).to.be.instanceOf(Error);
    }
}
