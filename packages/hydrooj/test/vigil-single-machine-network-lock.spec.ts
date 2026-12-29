import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Tdoc } from '../src/interface';
import type {
    ExamNetworkExecutionDoc,
    ExamSingleMachineNetworkWindowDoc,
} from '../src/model/exam-network-execution';
import type { VigilSingleMachineWindowProjection } from '../src/service/vigil-bridge';

// Bootstrap minimal global Hydro/db stubs so standalone single-file test runs do not require a live MongoDB boot.
(global as unknown as { Hydro: { model: Record<string, unknown>; ui: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= {
    model: {},
    ui: {},
    module: {},
};
const dbPath = require.resolve('../src/service/db.ts');
const previousDbCache = require.cache[dbPath];
if (!previousDbCache) {
    const stubColl = () => ({
        createIndex: async () => 'idx',
        findOne: async () => null,
        find: () => ({ toArray: async () => [] }),
        insertOne: async () => ({ insertedId: new ObjectId() }),
        updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
        findOneAndUpdate: async () => null,
        deleteMany: async () => ({ deletedCount: 0 }),
    });
    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: {
            __esModule: true,
            default: { collection: stubColl },
        },
    } as unknown as NodeModule;
}

const {
    ExamSingleMachineNetworkWindowService,
} = require('../src/model/exam-network-execution') as typeof import('../src/model/exam-network-execution');
const examNetExecRaw = require('../src/model/exam-network-execution') as Record<string, unknown>;
const {
    parseVigilSingleMachineWindowProjection,
} = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');

function cloneDoc<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map(cloneDoc) as T;
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = cloneDoc(v);
        return out as T;
    }
    return value;
}

function sameValue(a: unknown, b: unknown): boolean {
    if (a instanceof ObjectId || b instanceof ObjectId) return String(a) === String(b);
    if (a instanceof Date || b instanceof Date) return Number(a) === Number(b);
    return a === b;
}

function getField(doc: unknown, path: string): unknown {
    return path.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), doc);
}

function setField(doc: Record<string, unknown>, path: string, value: unknown): void {
    const parts = path.split('.');
    const leaf = parts.pop()!;
    let cursor = doc;
    for (const part of parts) {
        if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
        cursor = cursor[part] as Record<string, unknown>;
    }
    cursor[leaf] = value;
}

function unsetField(doc: Record<string, unknown>, path: string): void {
    const parts = path.split('.');
    const leaf = parts.pop()!;
    let cursor: Record<string, unknown> | undefined = doc;
    for (const part of parts) {
        cursor = cursor?.[part] as Record<string, unknown> | undefined;
    }
    if (cursor) delete cursor[leaf];
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$or') {
            if (!(expected as Record<string, unknown>[]).some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const actual = getField(doc, key);
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !(expected instanceof Date) && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops && !(ops.$in as unknown[]).some((item) => sameValue(actual, item))) return false;
            if ('$ne' in ops && sameValue(actual, ops.$ne)) return false;
            if ('$exists' in ops && (actual !== undefined) !== ops.$exists) return false;
            if ('$lt' in ops && (!(actual instanceof Date) || !(ops.$lt instanceof Date) || actual.getTime() >= ops.$lt.getTime())) return false;
            if ('$gte' in ops && (!(actual instanceof Date) || !(ops.$gte instanceof Date) || actual.getTime() < ops.$gte.getTime())) return false;
            if ('$lte' in ops && (!(actual instanceof Date) || !(ops.$lte instanceof Date) || actual.getTime() > ops.$lte.getTime())) return false;
            continue;
        }
        if (!sameValue(actual, expected)) return false;
    }
    return true;
}

class MemoryColl<T extends Record<string, unknown>> {
    docs: T[] = [];

    async createIndex() {
        return 'idx';
    }

    async findOne(filter: Record<string, unknown>): Promise<T | null> {
        const hit = this.docs.find((doc) => matchesFilter(doc, filter));
        return hit ? cloneDoc(hit) : null;
    }

    find(filter: Record<string, unknown> = {}) {
        let items = this.docs.filter((doc) => matchesFilter(doc, filter)).map(cloneDoc);
        const cursor = {
            sort(spec: Record<string, number>) {
                const entries = Object.entries(spec);
                items = [...items].sort((a, b) => {
                    for (const [k, dir] of entries) {
                        const av = getField(a, k);
                        const bv = getField(b, k);
                        const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
                        const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
                        if (an !== bn) return dir < 0 ? bn - an : an - bn;
                    }
                    return 0;
                });
                return cursor;
            },
            limit(n: number) {
                items = items.slice(0, n);
                return cursor;
            },
            async toArray() {
                return items;
            },
        };
        return cursor;
    }

    async insertOne(doc: T) {
        this.docs.push(cloneDoc(doc));
        return { insertedId: (doc as { _id?: unknown })._id };
    }

    async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) return { matchedCount: 0, modifiedCount: 0 };
        const next = cloneDoc(this.docs[idx]) as Record<string, unknown>;
        for (const [k, v] of Object.entries((update.$set as Record<string, unknown> | undefined) ?? {})) {
            setField(next, k, cloneDoc(v));
        }
        for (const k of Object.keys((update.$unset as Record<string, unknown> | undefined) ?? {})) {
            unsetField(next, k);
        }
        this.docs[idx] = next as T;
        return { matchedCount: 1, modifiedCount: 1 };
    }

    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) return null;
        const next = cloneDoc(this.docs[idx]) as Record<string, unknown>;
        for (const [k, v] of Object.entries((update.$set as Record<string, unknown> | undefined) ?? {})) {
            setField(next, k, cloneDoc(v));
        }
        for (const k of Object.keys((update.$unset as Record<string, unknown> | undefined) ?? {})) {
            unsetField(next, k);
        }
        this.docs[idx] = next as T;
        return cloneDoc(this.docs[idx]);
    }

    async deleteMany(filter: Record<string, unknown>) {
        const before = this.docs.length;
        this.docs = this.docs.filter((doc) => !matchesFilter(doc, filter));
        return { deletedCount: before - this.docs.length };
    }
}

class MemoryDb {
    collections = new Map<string, MemoryColl<Record<string, unknown>>>();

    collection<T extends Record<string, unknown> = Record<string, unknown>>(name: string): MemoryColl<T> {
        let coll = this.collections.get(name);
        if (!coll) {
            coll = new MemoryColl<Record<string, unknown>>();
            this.collections.set(name, coll);
        }
        return coll as unknown as MemoryColl<T>;
    }
}

function makeProjection(overrides: Partial<VigilSingleMachineWindowProjection> = {}): VigilSingleMachineWindowProjection {
    return {
        domainId: 'system',
        contestId: '66b900000000000000000101',
        eventId: '66b900000000000000000201',
        executionId: '66b900000000000000000301',
        activityId: 'exam:66b900000000000000000201',
        endpointId: 'ep_12',
        networkPolicyRevision: 1,
        desiredOperation: 'adjust',
        desiredWindowRevision: 1,
        confirmedWindowRevision: 0,
        baseHardEndAt: '2026-08-11T10:00:00.000Z',
        desiredHardEndAt: '2026-08-11T10:20:00.000Z',
        confirmedLockUntil: '2026-08-11T10:00:00.000Z',
        executionStatus: 'sent',
        clientConfirmed: false,
        lastCommandId: 'winnet_cmd_1',
        failureReason: null,
        retryCount: 0,
        alertSuppressedCount: 0,
        projectionRevision: 1,
        online: true,
        updatedAt: '2026-08-11T09:50:00.000Z',
        affectedUids: [101],
        ...overrides,
    };
}

describe('LINK.2 single-machine network lock window protocol & OJ enforcement', () => {
    const restoreCallbacks: Array<() => void> = [];

    afterEach(() => {
        while (restoreCallbacks.length) {
            restoreCallbacks.pop()!();
        }
    });

    it('parseVigilSingleMachineWindowProjection enforces 8-state contract and blocks forged clientConfirmed', () => {
        const validSent = parseVigilSingleMachineWindowProjection(makeProjection({ executionStatus: 'sent', clientConfirmed: false }));
        assert.equal(validSent.executionStatus, 'sent');
        assert.equal(validSent.clientConfirmed, false);

        const validApplied = parseVigilSingleMachineWindowProjection(
            makeProjection({
                executionStatus: 'applied',
                clientConfirmed: true,
                confirmedWindowRevision: 1,
                confirmedLockUntil: '2026-08-11T10:20:00.000Z',
                projectionRevision: 2,
            }),
        );
        assert.equal(validApplied.clientConfirmed, true);

        // Forged clientConfirmed=true while status is still 'sent' MUST fail closed.
        assert.throws(() =>
            parseVigilSingleMachineWindowProjection(
                makeProjection({
                    executionStatus: 'sent',
                    clientConfirmed: true,
                    confirmedWindowRevision: 1,
                }),
            ),
        );

        // Forged clientConfirmed=true when confirmedWindowRevision < desiredWindowRevision MUST fail closed.
        assert.throws(() =>
            parseVigilSingleMachineWindowProjection(
                makeProjection({
                    executionStatus: 'applied',
                    clientConfirmed: true,
                    desiredWindowRevision: 2,
                    confirmedWindowRevision: 1,
                }),
            ),
        );

        // capability_not_supported is a valid 8-state status with clientConfirmed=false.
        const unsupported = parseVigilSingleMachineWindowProjection(
            makeProjection({
                executionStatus: 'capability_not_supported',
                failureReason: 'capability_not_supported',
                clientConfirmed: false,
            }),
        );
        assert.equal(unsupported.executionStatus, 'capability_not_supported');
    });

    it('OJ-02: computeEffectiveNetworkWait is the single source of truth for A12, A13, A15, and X17 timelines (dead deriveParticipantNetworkWaitFromWindow removed)', () => {
        assert.equal('deriveParticipantNetworkWaitFromWindow' in examNetExecRaw, false);
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const extEnd = new Date('2026-08-11T10:20:00.000Z');
        const makeCtrl = (winPatch: Partial<NonNullable<import('../src/model/exam-control').ParticipantControlView['networkWindow']>>) => ({
            networkWait: { waiting: false, reason: 'none' as const, obscurePaper: false },
            networkWindow: {
                activityId: 'exam:66b900000000000000000002',
                eventId: '66b900000000000000000002',
                executionId: '66b900000000000000000003',
                endpointId: 'ep_12',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust' as const,
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: baseEnd,
                desiredHardEndAt: extEnd,
                confirmedLockUntil: baseEnd,
                executionStatus: 'sent' as const,
                clientConfirmed: false,
                lastCommandId: null,
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 1,
                updatedAt: new Date('2026-08-11T09:50:00.000Z'),
                ...winPatch,
            },
        });

        // A15 before 10:00 (09:55): confirmedLockUntil=10:00 -> keep answering!
        const beforeCutoff = examControl.computeEffectiveNetworkWait(makeCtrl({}), extEnd, new Date('2026-08-11T09:55:00.000Z'));
        assert.equal(beforeCutoff.waiting, false);
        assert.equal(beforeCutoff.obscurePaper, false);

        // A15 at 10:00: original lock expired while extension unconfirmed -> wait & obscurePaper!
        const atCutoff = examControl.computeEffectiveNetworkWait(makeCtrl({}), extEnd, new Date('2026-08-11T10:00:00.000Z'));
        assert.equal(atCutoff.waiting, true);
        assert.equal(atCutoff.obscurePaper, true);
        assert.equal(atCutoff.reason, 'extend_lock_expired_pending');

        // X17 / failed at 10:00 -> lock_apply_failed & obscurePaper!
        const failedAtCutoff = examControl.computeEffectiveNetworkWait(
            makeCtrl({ executionStatus: 'capability_not_supported' }),
            extEnd,
            new Date('2026-08-11T10:00:00.000Z'),
        );
        assert.equal(failedAtCutoff.waiting, true);
        assert.equal(failedAtCutoff.obscurePaper, true);
        assert.equal(failedAtCutoff.reason, 'lock_apply_failed');

        // A15 at 10:03 after receipt confirms 10:20 -> resume answering immediately!
        const confirmedAt1003 = examControl.computeEffectiveNetworkWait(
            makeCtrl({ confirmedLockUntil: extEnd, executionStatus: 'applied', clientConfirmed: true }),
            extEnd,
            new Date('2026-08-11T10:03:00.000Z'),
        );
        assert.equal(confirmedAt1003.waiting, false);
        assert.equal(confirmedAt1003.obscurePaper, false);

        // A13 at 10:21 (past effectiveDeadline=10:20): exam ended, never shown as waiting!
        const afterDeadline = examControl.computeEffectiveNetworkWait(
            makeCtrl({ executionStatus: 'failed' }),
            extEnd,
            new Date('2026-08-11T10:21:00.000Z'),
        );
        assert.equal(afterDeadline.waiting, false);
    });

    it('XSVC-02: ExamSingleMachineNetworkWindowService.upsertProjection and reconcileParticipantNetworkWindowProjection recover from concurrent E11000 duplicate insert via CAS update', async () => {
        // 1) Direct service test: concurrent rev=1 insert wins while rev=2 insert hits E11000
        const coll = new MemoryColl<ExamSingleMachineNetworkWindowDoc & Record<string, unknown>>();
        const origInsert = coll.insertOne.bind(coll);
        let injectedRace = false;
        coll.insertOne = async (doc: ExamSingleMachineNetworkWindowDoc & Record<string, unknown>) => {
            if (!injectedRace && doc.projectionRevision === 2) {
                injectedRace = true;
                // Simulate concurrent winner inserting projectionRevision=1 right before our insertOne lands
                await origInsert({
                    ...doc,
                    _id: new ObjectId(),
                    projectionRevision: 1,
                    executionStatus: 'sent',
                    clientConfirmed: false,
                    confirmedLockUntil: null,
                });
                const dupErr = Object.assign(new Error('E11000 duplicate key error collection: exam.networkWindows'), { code: 11000 });
                throw dupErr;
            }
            return origInsert(doc);
        };
        const svc = new ExamSingleMachineNetworkWindowService(coll as never);
        const recovered = await svc.upsertProjection(
            makeProjection({
                projectionRevision: 2,
                executionStatus: 'applied',
                clientConfirmed: true,
                confirmedWindowRevision: 1,
                confirmedLockUntil: '2026-08-11T10:20:00.000Z',
            }),
        );
        assert.equal(recovered.changed, true);
        assert.equal(recovered.window.projectionRevision, 2);
        assert.equal(recovered.window.clientConfirmed, true);
        assert.equal(recovered.window.executionStatus, 'applied');

        // 2) End-to-end via reconcileParticipantNetworkWindowProjection
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));
        const winColl = memDb.collection('exam.networkWindows');
        const origWinInsert = winColl.insertOne.bind(winColl);
        let winRaceInjected = false;
        winColl.insertOne = async (doc: Record<string, unknown>) => {
            if (!winRaceInjected && doc.projectionRevision === 2) {
                winRaceInjected = true;
                await origWinInsert({
                    ...doc,
                    _id: new ObjectId(),
                    projectionRevision: 1,
                    executionStatus: 'sent',
                    clientConfirmed: false,
                    confirmedLockUntil: null,
                });
                throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
            }
            return origWinInsert(doc);
        };
        const rec = await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                projectionRevision: 2,
                executionStatus: 'applied',
                clientConfirmed: true,
                confirmedWindowRevision: 1,
                confirmedLockUntil: '2026-08-11T10:20:00.000Z',
                affectedUids: [501],
            }),
            { now: new Date('2026-08-11T10:02:00.000Z') },
        );
        assert.equal(rec.changed, true);
        assert.deepEqual(rec.updatedUids, [501]);
        const storedWin = await winColl.findOne({ endpointId: 'ep_12' });
        assert.equal(storedWin?.projectionRevision, 2);
        assert.equal(storedWin?.clientConfirmed, true);
    });

    it('ExamSingleMachineNetworkWindowService enforces monotonic projectionRevision CAS', async () => {
        const coll = new MemoryColl<ExamSingleMachineNetworkWindowDoc & Record<string, unknown>>();
        const svc = new ExamSingleMachineNetworkWindowService(coll as never);
        const first = await svc.upsertProjection(makeProjection({ projectionRevision: 2 }));
        assert.equal(first.changed, true);
        assert.equal(first.window.projectionRevision, 2);

        // Older projectionRevision=1 must be ignored without overwriting rev 2.
        const stale = await svc.upsertProjection(makeProjection({ projectionRevision: 1, executionStatus: 'failed' }));
        assert.equal(stale.changed, false);
        assert.equal(stale.window.projectionRevision, 2);
        assert.equal(stale.window.executionStatus, 'sent');

        // Newer projectionRevision=3 updates cleanly.
        const applied = await svc.upsertProjection(
            makeProjection({
                projectionRevision: 3,
                executionStatus: 'applied',
                clientConfirmed: true,
                confirmedWindowRevision: 1,
                confirmedLockUntil: '2026-08-11T10:20:00.000Z',
            }),
        );
        assert.equal(applied.changed, true);
        assert.equal(applied.window.clientConfirmed, true);
    });

    it('A08/A15/A13/A35 end-to-end: extend triggers single-machine window adjust, obscures at 10:00, resumes at 10:03 without compensation, and late 10:21 receipt never reopens', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
        const netConfigMod = require('../src/model/exam-network-config') as typeof import('../src/model/exam-network-config');

        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };

        const tid = new ObjectId('66b900000000000000000101');
        const eventId = new ObjectId('66b900000000000000000201');
        const schoolId = new ObjectId('66b900000000000000000202');
        const executionId = new ObjectId('66b900000000000000000301');
        const policyId = new ObjectId('66b900000000000000000401');
        const targetId = new ObjectId('66b900000000000000000402');

        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Lab Exam Link2',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: baseEnd,
            setConfig: {
                ...createDraftConfig('exam'),
                publication: 'published',
            },
        } as unknown as Tdoc;

        await memDb.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:101',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: baseEnd,
            effectiveDeadlineAt: baseEnd,
        });
        await memDb.collection('vigil.client_sessions').insertOne({
            _id: new ObjectId(),
            vigilSessionId: 'sess_101',
            domainId: 'system',
            contestId: tid,
            uid: 101,
            machineId: 'ep_12',
            active: true,
            expiresAt: new Date('2026-08-11T14:00:00.000Z'),
        });
        await memDb.collection('exam.events').insertOne({
            _id: eventId,
            domainId: 'system',
            schoolId,
            title: 'Lab Exam Link2',
            type: 'krypton',
            contestId: tid,
            lifecycle: 'scheduled',
            startAt,
            endAt: baseEnd,
        });
        const fullExecution: ExamNetworkExecutionDoc = {
            _id: executionId,
            domainId: 'system',
            eventId,
            schoolId,
            activityId: `exam:${eventId.toHexString()}`,
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            policyRef: { id: policyId, revision: 1, fingerprint: 'a'.repeat(64) },
            targetRef: { id: targetId, revision: 1, fingerprint: 'b'.repeat(64) },
            startAt,
            hardEndAt: baseEnd,
            operation: {
                kind: 'apply',
                requestId: `exam-network:${executionId}:1:apply`,
                idempotencyKey: `exam-network:${executionId}:1:apply`,
                executionRevision: 1,
                status: 'received',
                requestedAt: startAt,
                requestedBy: 1,
                receivedAt: startAt,
            },
            projection: {
                revision: 1,
                fingerprint: 'c'.repeat(64),
                dispatchStatus: 'complete',
                summary: { applied: 2 },
                receivedAt: startAt,
                items: [
                    {
                        commandId: 'cmd_12',
                        endpointId: 'ep_12',
                        executionSessionId: 'ex_12',
                        commandRevision: 1,
                        command: 'apply_network_policy',
                        previousPolicyRevision: null,
                        expectedPolicyRevision: 1,
                        appliedPolicyRevision: 1,
                        status: 'applied',
                        failureReason: null,
                        online: true,
                        networkPolicyState: { state: 'applied', policyRevision: 1 },
                    },
                    {
                        commandId: 'cmd_13',
                        endpointId: 'ep_13',
                        executionSessionId: 'ex_13',
                        commandRevision: 1,
                        command: 'apply_network_policy',
                        previousPolicyRevision: null,
                        expectedPolicyRevision: 1,
                        appliedPolicyRevision: 1,
                        status: 'applied',
                        failureReason: null,
                        online: true,
                        networkPolicyState: { state: 'applied', policyRevision: 1 },
                    },
                ],
            },
            auditRef: `exam-network-execution:${executionId}:1`,
            createdAt: startAt,
            createdBy: 1,
            updatedAt: startAt,
            updatedBy: 1,
        };
        await memDb.collection('exam.networkExecutions').insertOne(fullExecution as unknown as Record<string, unknown>);

        stubCache('../src/model/contest', { get: async () => tdoc, isClientRequired: () => true });
        stubCache('../src/model/contest-participation', { getParticipationMode: () => 'individual' });
        stubCache('../src/lib/teach-permissions', {
            resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
        });
        stubCache('../src/model/set-round', {
            listRounds: async (domainId: string, t: ObjectId, pk: string) =>
                memDb.collection('contest.rounds').find({ domainId, tid: t, participantKey: pk }).toArray(),
            settleParticipant: async () => undefined,
        });
        stubCache('../src/model/document', { TYPE_CONTEST: 30, collStatus: memDb.collection('document.status') });
        stubCache('../src/model/oplog', { log: async () => undefined });

        const dispatchedWindowPayloads: Array<Record<string, unknown>> = [];

        stubCache('../src/model/exam-network-config', {
            ...netConfigMod,
            loadExamPolicyRevisionByFrozenRef: async () => ({
                revision: 1,
                policy: { hosts: ['oj.example.edu'], ips: ['192.0.2.10'], ports: [443] },
                fingerprint: 'a'.repeat(64),
                publishedAt: startAt,
                publishedBy: 1,
            }),
        });
        stubCache('../src/service/vigil-bridge', {
            ...vigilBridge,
            syncExamControlChangeWithVigil: async (input: Record<string, unknown>) => ({
                cacheInvalidated: true,
                cacheGeneration: 1,
                vigilRequired: true,
                ok: true,
                stage: 'synced',
                syncStatus: 'synced',
                expectedControlVersion: input.controlVersion,
                sessionId: 'sess_101',
                machineId: 'ep_12',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            }),
            dispatchSingleMachineNetworkWindowOnVigil: async (payload: Record<string, unknown>) => {
                dispatchedWindowPayloads.push(payload);
                return makeProjection({
                    endpointId: String(payload.endpointId),
                    desiredHardEndAt: String(payload.targetHardEndAt),
                    confirmedLockUntil: baseEnd.toISOString(),
                    executionStatus: 'sent',
                    clientConfirmed: false,
                    desiredWindowRevision: dispatchedWindowPayloads.length,
                    projectionRevision: dispatchedWindowPayloads.length,
                });
            },
        });

        // 1. At 09:50 teacher extends student 101 by 20m -> 10:20.
        const extResult = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 101,
            operationId: 'op_ext_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 20,
            expectedSessionId: 'sess_101',
            now: new Date('2026-08-11T09:50:00.000Z'),
        });
        assert.equal(extResult.ok, true);
        assert.equal(extResult.networkSyncState, 'pending');
        assert.equal(extResult.networkWindow?.executionStatus, 'sent');
        assert.equal(extResult.networkWindow?.clientConfirmed, false);
        assert.equal(dispatchedWindowPayloads.length, 1);
        assert.equal(dispatchedWindowPayloads[0].endpointId, 'ep_12');
        assert.equal(dispatchedWindowPayloads[0].targetHardEndAt, '2026-08-11T10:20:00.000Z');

        // Full-event ExamNetworkExecutionDoc MUST remain untouched!
        const untouchedExec = await memDb.collection<ExamNetworkExecutionDoc & Record<string, unknown>>('exam.networkExecutions').findOne({
            domainId: 'system',
            eventId,
        });
        assert.equal(untouchedExec?.hardEndAt.toISOString(), baseEnd.toISOString());
        assert.equal(untouchedExec?.targetRef.fingerprint, 'b'.repeat(64));

        // 2. A15 at 09:55 (before confirmedLockUntil 10:00): answering continues normally!
        const snap0955 = await examControl.readStudentControlSnapshot('system', tid, 101, {
            now: new Date('2026-08-11T09:55:00.000Z'),
        });
        assert.equal(snap0955.networkWait.waiting, false);
        const write0955 = await examControl.assertParticipantCanWrite('system', tid, 101, {
            roundState: 'open',
            now: new Date('2026-08-11T09:55:00.000Z'),
            effectiveDeadline: new Date('2026-08-11T10:20:00.000Z'),
        });
        assert.equal(write0955.mode, 'resume_current');

        // 3. A15 at 10:00 (original lock expired, extension unconfirmed): wait & obscure paper!
        const snap1000 = await examControl.readStudentControlSnapshot('system', tid, 101, {
            now: new Date('2026-08-11T10:00:00.000Z'),
        });
        assert.equal(snap1000.networkWait.waiting, true);
        assert.equal(snap1000.networkWait.obscurePaper, true);
        assert.equal(snap1000.networkWait.reason, 'extend_lock_expired_pending');
        assert.equal(snap1000.timeSnapshot.effectiveDeadline?.toISOString(), '2026-08-11T10:20:00.000Z');
        await assert.rejects(
            () =>
                examControl.assertParticipantCanWrite('system', tid, 101, {
                    roundState: 'open',
                    now: new Date('2026-08-11T10:00:00.000Z'),
                    effectiveDeadline: new Date('2026-08-11T10:20:00.000Z'),
                }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_network_wait',
        );

        // 4. A15 at 10:03: terminal receipt confirms 10:20 -> answering resumes immediately, deadline STILL 10:20!
        await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                endpointId: 'ep_12',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                confirmedLockUntil: '2026-08-11T10:20:00.000Z',
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 2,
                affectedUids: [101],
            }),
            { now: new Date('2026-08-11T10:03:00.000Z') },
        );
        const snap1003 = await examControl.readStudentControlSnapshot('system', tid, 101, {
            now: new Date('2026-08-11T10:03:00.000Z'),
        });
        assert.equal(snap1003.networkWait.waiting, false);
        assert.equal(snap1003.networkWait.obscurePaper, false);
        assert.equal(snap1003.timeSnapshot.effectiveDeadline?.toISOString(), '2026-08-11T10:20:00.000Z');
        const write1003 = await examControl.assertParticipantCanWrite('system', tid, 101, {
            roundState: 'open',
            now: new Date('2026-08-11T10:03:00.000Z'),
            effectiveDeadline: new Date('2026-08-11T10:20:00.000Z'),
        });
        assert.equal(write1003.mode, 'resume_current');

        // 5. A35: reduce 10:20 -> 10:10 dispatches single-machine adjust ONLY for ep_12.
        const redResult = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 101,
            operationId: 'op_red_1',
            action: 'reduce_deadline',
            expectedControlVersion: 1,
            expectedRoundNo: 1,
            targetDeadline: new Date('2026-08-11T10:10:00.000Z'),
            expectedSessionId: 'sess_101',
            now: new Date('2026-08-11T10:04:00.000Z'),
        });
        assert.equal(redResult.ok, true);
        assert.equal(dispatchedWindowPayloads.length, 2);
        assert.equal(dispatchedWindowPayloads[1].endpointId, 'ep_12');
        assert.equal(dispatchedWindowPayloads[1].targetHardEndAt, '2026-08-11T10:10:00.000Z');

        // 6. A13: late receipt arriving at 10:21 (past deadline 10:10) records factual confirmation, NEVER reopens round!
        await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                endpointId: 'ep_12',
                desiredWindowRevision: 2,
                confirmedWindowRevision: 2,
                desiredHardEndAt: '2026-08-11T10:10:00.000Z',
                confirmedLockUntil: '2026-08-11T10:10:00.000Z',
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 3,
                affectedUids: [101],
            }),
            { now: new Date('2026-08-11T10:21:00.000Z') },
        );
        const snap1021 = await examControl.readStudentControlSnapshot('system', tid, 101, {
            now: new Date('2026-08-11T10:21:00.000Z'),
        });
        assert.equal(snap1021.roundState, 'closed');
        assert.equal(snap1021.closeReason, 'timeout');
        assert.equal(snap1021.networkWindow?.clientConfirmed, true);
        assert.equal(snap1021.networkWait.waiting, false);
        await assert.rejects(
            () =>
                examControl.assertParticipantCanWrite('system', tid, 101, {
                    roundState: 'open',
                    now: new Date('2026-08-11T10:21:00.000Z'),
                    effectiveDeadline: new Date('2026-08-11T10:10:00.000Z'),
                }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_deadline_passed',
        );
    });

    it('X17: capability_not_supported from Vigil fails closed past baseHardEndAt with lock_apply_failed', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
        const netConfigMod = require('../src/model/exam-network-config') as typeof import('../src/model/exam-network-config');

        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };

        const tid = new ObjectId('66b900000000000000000199');
        const eventId = new ObjectId('66b900000000000000000299');
        const schoolId = new ObjectId('66b900000000000000000298');
        const executionId = new ObjectId('66b900000000000000000399');
        const policyId = new ObjectId('66b900000000000000000499');
        const targetId = new ObjectId('66b900000000000000000498');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Lab Exam X17',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: baseEnd,
            setConfig: {
                ...createDraftConfig('exam'),
                publication: 'published',
            },
        } as unknown as Tdoc;

        await memDb.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:199',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: baseEnd,
            effectiveDeadlineAt: baseEnd,
        });
        await memDb.collection('vigil.client_sessions').insertOne({
            _id: new ObjectId(),
            vigilSessionId: 'sess_199',
            domainId: 'system',
            contestId: tid,
            uid: 199,
            machineId: 'ep_old_client',
            active: true,
            expiresAt: new Date('2026-08-11T14:00:00.000Z'),
        });
        await memDb.collection('exam.events').insertOne({
            _id: eventId,
            domainId: 'system',
            schoolId,
            title: 'Lab Exam X17',
            type: 'krypton',
            contestId: tid,
            lifecycle: 'scheduled',
            startAt,
            endAt: baseEnd,
        });
        await memDb.collection('exam.networkExecutions').insertOne({
            _id: executionId,
            domainId: 'system',
            eventId,
            schoolId,
            activityId: `exam:${eventId.toHexString()}`,
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            policyRef: { id: policyId, revision: 1, fingerprint: 'a'.repeat(64) },
            targetRef: { id: targetId, revision: 1, fingerprint: 'b'.repeat(64) },
            startAt,
            hardEndAt: baseEnd,
            operation: {
                kind: 'apply',
                requestId: `exam-network:${executionId}:1:apply`,
                idempotencyKey: `exam-network:${executionId}:1:apply`,
                executionRevision: 1,
                status: 'received',
                requestedAt: startAt,
                requestedBy: 1,
                receivedAt: startAt,
            },
            projection: {
                revision: 1,
                fingerprint: 'c'.repeat(64),
                dispatchStatus: 'complete',
                summary: { applied: 1 },
                receivedAt: startAt,
                items: [
                    {
                        commandId: 'cmd_old',
                        endpointId: 'ep_old_client',
                        executionSessionId: 'ex_old',
                        commandRevision: 1,
                        command: 'apply_network_policy',
                        previousPolicyRevision: null,
                        expectedPolicyRevision: 1,
                        appliedPolicyRevision: 1,
                        status: 'applied',
                        failureReason: null,
                        online: true,
                        networkPolicyState: { state: 'applied', policyRevision: 1 },
                    },
                ],
            },
            auditRef: `exam-network-execution:${executionId}:1`,
            createdAt: startAt,
            createdBy: 1,
            updatedAt: startAt,
            updatedBy: 1,
        });

        stubCache('../src/model/contest', { get: async () => tdoc, isClientRequired: () => true });
        stubCache('../src/model/contest-participation', { getParticipationMode: () => 'individual' });
        stubCache('../src/lib/teach-permissions', {
            resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
        });
        stubCache('../src/model/set-round', {
            listRounds: async (domainId: string, t: ObjectId, pk: string) =>
                memDb.collection('contest.rounds').find({ domainId, tid: t, participantKey: pk }).toArray(),
            settleParticipant: async () => undefined,
        });
        stubCache('../src/model/document', { TYPE_CONTEST: 30, collStatus: memDb.collection('document.status') });
        stubCache('../src/model/oplog', { log: async () => undefined });

        stubCache('../src/model/exam-network-config', {
            ...netConfigMod,
            loadExamPolicyRevisionByFrozenRef: async () => ({
                revision: 1,
                policy: { hosts: ['oj.example.edu'], ips: ['192.0.2.10'], ports: [443] },
                fingerprint: 'a'.repeat(64),
                publishedAt: startAt,
                publishedBy: 1,
            }),
        });
        stubCache('../src/service/vigil-bridge', {
            ...vigilBridge,
            syncExamControlChangeWithVigil: async (input: Record<string, unknown>) => ({
                cacheInvalidated: true,
                cacheGeneration: 1,
                vigilRequired: true,
                ok: true,
                stage: 'synced',
                syncStatus: 'synced',
                expectedControlVersion: input.controlVersion,
                sessionId: 'sess_199',
                machineId: 'ep_old_client',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            }),
            dispatchSingleMachineNetworkWindowOnVigil: async () =>
                makeProjection({
                    contestId: tid.toHexString(),
                    eventId: eventId.toHexString(),
                    executionId: executionId.toHexString(),
                    activityId: `exam:${eventId.toHexString()}`,
                    endpointId: 'ep_old_client',
                    confirmedLockUntil: baseEnd.toISOString(),
                    executionStatus: 'capability_not_supported',
                    failureReason: 'capability_not_supported',
                    clientConfirmed: false,
                    affectedUids: [199],
                }),
        });

        const res = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 199,
            operationId: 'op_x17_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 20,
            expectedSessionId: 'sess_199',
            now: new Date('2026-08-11T09:50:00.000Z'),
        });
        assert.equal(res.networkSyncState, 'failed');
        assert.equal(res.networkWindow?.executionStatus, 'capability_not_supported');
        assert.equal(res.networkWindow?.clientConfirmed, false);

        // At 10:00 (past baseHardEndAt), old client MUST fail closed with lock_apply_failed & obscurePaper!
        const snap1000 = await examControl.readStudentControlSnapshot('system', tid, 199, {
            now: new Date('2026-08-11T10:00:00.000Z'),
        });
        assert.equal(snap1000.networkWait.waiting, true);
        assert.equal(snap1000.networkWait.obscurePaper, true);
        assert.equal(snap1000.networkWait.reason, 'lock_apply_failed');
        await assert.rejects(
            () =>
                examControl.assertParticipantCanPretestInContest('system', tid, 199, null, {
                    now: new Date('2026-08-11T10:00:00.000Z'),
                    effectiveDeadline: new Date('2026-08-11T10:20:00.000Z'),
                }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_network_wait',
        );

        // At 10:21 (past effectiveDeadline=10:20) BEFORE receipt arrives on failed/unsupported window,
        // exam is already ended — computeEffectiveNetworkWait MUST return waiting=false (A13).
        const snapPastEnd = await examControl.readStudentControlSnapshot('system', tid, 199, {
            now: new Date('2026-08-11T10:21:00.000Z'),
        });
        assert.equal(snapPastEnd.networkWait.waiting, false);
        assert.equal(snapPastEnd.roundState, 'closed');
    });

    it('reconcileParticipantNetworkWindowProjection ignores stale projectionRevision and preserves delivery-unknown failures on dispatch errors', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
        const netConfigMod = require('../src/model/exam-network-config') as typeof import('../src/model/exam-network-config');

        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };

        const tid = new ObjectId('66b900000000000000000188');
        const eventId = new ObjectId('66b900000000000000000288');
        const schoolId = new ObjectId('66b900000000000000000287');
        const executionId = new ObjectId('66b900000000000000000388');
        const policyId = new ObjectId('66b900000000000000000488');
        const targetId = new ObjectId('66b900000000000000000487');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Lab Exam Unknown',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: baseEnd,
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        } as unknown as Tdoc;

        await memDb.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:188',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: baseEnd,
            effectiveDeadlineAt: baseEnd,
        });
        await memDb.collection('vigil.client_sessions').insertOne({
            _id: new ObjectId(),
            vigilSessionId: 'sess_188',
            domainId: 'system',
            contestId: tid,
            uid: 188,
            machineId: 'ep_timeout',
            active: true,
            expiresAt: new Date('2026-08-11T14:00:00.000Z'),
        });
        await memDb.collection('exam.events').insertOne({
            _id: eventId,
            domainId: 'system',
            schoolId,
            title: 'Lab Exam Unknown',
            type: 'krypton',
            contestId: tid,
            lifecycle: 'scheduled',
            startAt,
            endAt: baseEnd,
        });
        await memDb.collection('exam.networkExecutions').insertOne({
            _id: executionId,
            domainId: 'system',
            eventId,
            schoolId,
            activityId: `exam:${eventId.toHexString()}`,
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            policyRef: { id: policyId, revision: 1, fingerprint: 'a'.repeat(64) },
            targetRef: { id: targetId, revision: 1, fingerprint: 'b'.repeat(64) },
            startAt,
            hardEndAt: baseEnd,
            operation: {
                kind: 'apply',
                requestId: `exam-network:${executionId}:1:apply`,
                idempotencyKey: `exam-network:${executionId}:1:apply`,
                executionRevision: 1,
                status: 'received',
                requestedAt: startAt,
                requestedBy: 1,
                receivedAt: startAt,
            },
            projection: {
                revision: 1,
                fingerprint: 'c'.repeat(64),
                dispatchStatus: 'complete',
                summary: { applied: 1 },
                receivedAt: startAt,
                items: [
                    {
                        commandId: 'cmd_to',
                        endpointId: 'ep_timeout',
                        executionSessionId: 'ex_to',
                        commandRevision: 1,
                        command: 'apply_network_policy',
                        previousPolicyRevision: null,
                        expectedPolicyRevision: 1,
                        appliedPolicyRevision: 1,
                        status: 'applied',
                        failureReason: null,
                        online: true,
                        networkPolicyState: { state: 'applied', policyRevision: 1 },
                    },
                ],
            },
            auditRef: `exam-network-execution:${executionId}:1`,
            createdAt: startAt,
            createdBy: 1,
            updatedAt: startAt,
            updatedBy: 1,
        });

        stubCache('../src/model/contest', { get: async () => tdoc, isClientRequired: () => true });
        stubCache('../src/model/contest-participation', { getParticipationMode: () => 'individual' });
        stubCache('../src/lib/teach-permissions', {
            resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
        });
        stubCache('../src/model/set-round', {
            listRounds: async (domainId: string, t: ObjectId, pk: string) =>
                memDb.collection('contest.rounds').find({ domainId, tid: t, participantKey: pk }).toArray(),
            settleParticipant: async () => undefined,
        });
        stubCache('../src/model/document', { TYPE_CONTEST: 30, collStatus: memDb.collection('document.status') });
        stubCache('../src/model/oplog', { log: async () => undefined });

        stubCache('../src/model/exam-network-config', {
            ...netConfigMod,
            loadExamPolicyRevisionByFrozenRef: async () => ({
                revision: 1,
                policy: { hosts: ['oj.example.edu'], ips: ['192.0.2.10'], ports: [443] },
                fingerprint: 'a'.repeat(64),
                publishedAt: startAt,
                publishedBy: 1,
            }),
        });
        stubCache('../src/service/vigil-bridge', {
            ...vigilBridge,
            syncExamControlChangeWithVigil: async (input: Record<string, unknown>) => ({
                cacheInvalidated: true,
                cacheGeneration: 1,
                vigilRequired: true,
                ok: true,
                stage: 'synced',
                syncStatus: 'synced',
                expectedControlVersion: input.controlVersion,
                sessionId: 'sess_188',
                machineId: 'ep_timeout',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            }),
            dispatchSingleMachineNetworkWindowOnVigil: async () => {
                const err = new Error('The operation was aborted');
                err.name = 'AbortError';
                throw err;
            },
        });

        const res = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 188,
            operationId: 'op_timeout_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 15,
            expectedSessionId: 'sess_188',
            now: new Date('2026-08-11T09:50:00.000Z'),
        });
        assert.equal(res.networkSyncState, 'unknown');
        assert.equal(res.networkWindow?.executionStatus, 'unknown');
        assert.equal(res.networkWindow?.clientConfirmed, false);
        assert.equal(res.networkWindow?.projectionRevision, 0);
        assert.equal(res.networkWindow?.confirmedLockUntil?.toISOString(), baseEnd.toISOString());

        // A genuine server projection at rev=1 MUST cleanly override the local error fallback (rev=0).
        const rev1 = await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionId.toHexString(),
                activityId: `exam:${eventId.toHexString()}`,
                endpointId: 'ep_timeout',
                desiredHardEndAt: '2026-08-11T10:15:00.000Z',
                confirmedLockUntil: baseEnd.toISOString(),
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                executionStatus: 'sent',
                clientConfirmed: false,
                projectionRevision: 1,
                affectedUids: [188],
            }),
            { now: new Date('2026-08-11T09:50:05.000Z') },
        );
        assert.equal(rev1.changed, true);

        // Apply rev 5 confirmed, then attempt stale rev 2 -> rev 2 must be ignored!
        const rev5 = await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionId.toHexString(),
                activityId: `exam:${eventId.toHexString()}`,
                endpointId: 'ep_timeout',
                desiredHardEndAt: '2026-08-11T10:15:00.000Z',
                confirmedLockUntil: '2026-08-11T10:15:00.000Z',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 5,
                affectedUids: [188],
            }),
            { now: new Date('2026-08-11T10:02:00.000Z') },
        );
        assert.equal(rev5.changed, true);

        // Duplicate identical rev 5 must be an idempotent no-op (changed=false).
        const dupRev5 = await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionId.toHexString(),
                activityId: `exam:${eventId.toHexString()}`,
                endpointId: 'ep_timeout',
                desiredHardEndAt: '2026-08-11T10:15:00.000Z',
                confirmedLockUntil: '2026-08-11T10:15:00.000Z',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 5,
                affectedUids: [188],
            }),
            { now: new Date('2026-08-11T10:02:01.000Z') },
        );
        assert.equal(dupRev5.changed, false);

        const staleRev2 = await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionId.toHexString(),
                activityId: `exam:${eventId.toHexString()}`,
                endpointId: 'ep_timeout',
                desiredHardEndAt: '2026-08-11T10:15:00.000Z',
                confirmedLockUntil: baseEnd.toISOString(),
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                executionStatus: 'failed',
                clientConfirmed: false,
                projectionRevision: 2,
                affectedUids: [188],
            }),
            { now: new Date('2026-08-11T10:02:05.000Z') },
        );
        assert.equal(staleRev2.changed, false);
        const snap = await examControl.readStudentControlSnapshot('system', tid, 188, {
            now: new Date('2026-08-11T10:03:00.000Z'),
        });
        assert.equal(snap.networkWindow?.projectionRevision, 5);
        assert.equal(snap.networkWindow?.clientConfirmed, true);
        assert.equal(snap.networkWait.waiting, false);
    });

    it('computeContestAfterDeadlineState uses live dynamic computeEffectiveNetworkWait (A15)', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const tid = new ObjectId('66b900000000000000000177');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const extEnd = new Date('2026-08-11T10:20:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Lab Exam AfterDeadline',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: baseEnd,
            postExamBufferMinutes: 0,
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        } as unknown as Tdoc;

        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:177',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: baseEnd,
            effectiveDeadlineAt: extEnd,
        });
        await memDb.collection('contest.examControls').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            uid: 177,
            firstEnteredAt: startAt,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 1,
            networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: baseEnd, endpointId: 'ep_177' },
            networkWindow: {
                activityId: 'exam:66b900000000000000000277',
                eventId: '66b900000000000000000277',
                executionId: '66b900000000000000000377',
                endpointId: 'ep_177',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: baseEnd,
                desiredHardEndAt: extEnd,
                confirmedLockUntil: baseEnd,
                executionStatus: 'sent',
                clientConfirmed: false,
                lastCommandId: 'cmd_177',
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 1,
                updatedAt: new Date('2026-08-11T09:50:00.000Z'),
            },
            updatedAt: new Date('2026-08-11T09:50:00.000Z'),
            updatedBy: 1,
        });

        // At 10:02 (past baseEnd, before extEnd), even though student is in dynamic network wait,
        // contest-level after-deadline MUST stay closed because participant 177 is still active until 10:20.
        const afterState = await examControl.computeContestAfterDeadlineState(
            'system',
            tid,
            new Date('2026-08-11T10:02:00.000Z'),
            tdoc,
        );
        assert.equal(afterState.open, false);
        assert.equal(afterState.blockingCount, 1);
    });

    it('P0 #1 (A12 / A14+A15): switch_machine_lock_pending and oldEndpointReleasePending clear waiting once new machine confirms lock', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const tid = new ObjectId('66b900000000000000000161');
        const eventId = new ObjectId('66b900000000000000000261');
        const executionId = new ObjectId('66b900000000000000000361');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const baseEnd = new Date('2026-08-11T10:00:00.000Z');
        const extEnd = new Date('2026-08-11T10:20:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Lab Exam Switch A12/A14',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: baseEnd,
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        } as unknown as Tdoc;

        await memDb.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:161',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: baseEnd,
            effectiveDeadlineAt: extEnd,
        });
        await memDb.collection('contest.examControls').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            uid: 161,
            firstEnteredAt: startAt,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 2,
            networkWait: {
                waiting: true,
                reason: 'switch_machine_lock_pending',
                obscurePaper: true,
                confirmedLockUntil: null,
                endpointId: 'ep_new',
                oldEndpointReleasePending: true,
            },
            updatedAt: new Date('2026-08-11T10:01:00.000Z'),
            updatedBy: 1,
        });

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };
        stubCache('../src/model/contest', { get: async () => tdoc, isClientRequired: () => true });
        stubCache('../src/model/contest-participation', { getParticipationMode: () => 'individual' });
        stubCache('../src/model/set-round', {
            listRounds: async (domainId: string, t: ObjectId, pk: string) =>
                memDb.collection('contest.rounds').find({ domainId, tid: t, participantKey: pk }).toArray(),
            settleParticipant: async () => undefined,
        });

        // A stale projection for ep_old MUST NOT clear switch_machine_lock_pending for ep_new.
        const staleOldWait = examControl.computeEffectiveNetworkWait(
            {
                networkWait: {
                    waiting: true,
                    reason: 'switch_machine_lock_pending',
                    obscurePaper: true,
                    confirmedLockUntil: null,
                    endpointId: 'ep_new',
                    oldEndpointReleasePending: true,
                },
                networkWindow: {
                    activityId: `exam:${eventId.toHexString()}`,
                    eventId: eventId.toHexString(),
                    executionId: executionId.toHexString(),
                    endpointId: 'ep_old',
                    networkPolicyRevision: 1,
                    desiredOperation: 'adjust',
                    desiredWindowRevision: 1,
                    confirmedWindowRevision: 1,
                    baseHardEndAt: baseEnd,
                    desiredHardEndAt: extEnd,
                    confirmedLockUntil: extEnd,
                    executionStatus: 'applied',
                    clientConfirmed: true,
                    lastCommandId: 'cmd_old',
                    failureReason: null,
                    retryCount: 0,
                    alertSuppressedCount: 0,
                    projectionRevision: 1,
                    updatedAt: new Date('2026-08-11T10:01:05.000Z'),
                },
            },
            extEnd,
            new Date('2026-08-11T10:01:10.000Z'),
        );
        assert.equal(staleOldWait.waiting, true);
        assert.equal(staleOldWait.reason, 'switch_machine_lock_pending');

        // Once ep_new confirms lock until 10:20, waiting & obscurePaper MUST clear while preserving oldEndpointReleasePending!
        await examControl.reconcileParticipantNetworkWindowProjection(
            makeProjection({
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionId.toHexString(),
                activityId: `exam:${eventId.toHexString()}`,
                endpointId: 'ep_new',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                confirmedLockUntil: extEnd.toISOString(),
                desiredHardEndAt: extEnd.toISOString(),
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 2,
                affectedUids: [161],
            }),
            { now: new Date('2026-08-11T10:02:00.000Z') },
        );

        const snapAfterConfirm = await examControl.readStudentControlSnapshot('system', tid, 161, {
            now: new Date('2026-08-11T10:02:05.000Z'),
        });
        assert.equal(snapAfterConfirm.networkWait.waiting, false);
        assert.equal(snapAfterConfirm.networkWait.obscurePaper, false);
        assert.equal(snapAfterConfirm.networkWait.oldEndpointReleasePending, true);

        const writeAfterConfirm = await examControl.assertParticipantCanWrite('system', tid, 161, {
            roundState: 'open',
            now: new Date('2026-08-11T10:02:05.000Z'),
            effectiveDeadline: extEnd,
        });
        assert.equal(writeAfterConfirm.mode, 'resume_current');
    });

    it('P1 #4 & #5: selects the matching active ExamEvent execution across multi-event contests and skips window dispatch within baseHardEndAt (X17)', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
        const netConfigMod = require('../src/model/exam-network-config') as typeof import('../src/model/exam-network-config');

        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };

        const tid = new ObjectId('66b900000000000000000162');
        const eventA = new ObjectId('66b900000000000000000262');
        const eventB = new ObjectId('66b900000000000000000263');
        const schoolId = new ObjectId('66b900000000000000000264');
        const execA = new ObjectId('66b900000000000000000362');
        const execB = new ObjectId('66b900000000000000000363');
        const policyId = new ObjectId('66b900000000000000000462');
        const targetA = new ObjectId('66b900000000000000000463');
        const targetB = new ObjectId('66b900000000000000000464');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const personalBase = new Date('2026-08-11T09:30:00.000Z');
        const fullEnd = new Date('2026-08-11T10:00:00.000Z');

        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        cfg.settings.personalLimit = { hours: 1.5, requireFullWindow: false };
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'Multi-Room Lab Exam',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt: fullEnd,
            setConfig: cfg,
        } as unknown as Tdoc;

        await memDb.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        await memDb.collection('contest.rounds').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            participantKey: 'u:162',
            roundNo: 1,
            state: 'open',
            startedAt: startAt,
            closedAt: null,
            baseDeadlineAt: personalBase,
            effectiveDeadlineAt: personalBase,
        });
        await memDb.collection('vigil.client_sessions').insertOne({
            _id: new ObjectId(),
            vigilSessionId: 'sess_162',
            domainId: 'system',
            contestId: tid,
            uid: 162,
            machineId: 'ep_room_b',
            active: true,
            expiresAt: new Date('2026-08-11T14:00:00.000Z'),
        });
        // Insert Event A FIRST (targeting ep_room_a) and Event B SECOND (targeting ep_room_b).
        await memDb.collection('exam.events').insertOne({
            _id: eventA,
            domainId: 'system',
            schoolId,
            title: 'Room A',
            type: 'krypton',
            contestId: tid,
            lifecycle: 'scheduled',
            startAt,
            endAt: fullEnd,
        });
        await memDb.collection('exam.events').insertOne({
            _id: eventB,
            domainId: 'system',
            schoolId,
            title: 'Room B',
            type: 'krypton',
            contestId: tid,
            lifecycle: 'scheduled',
            startAt,
            endAt: fullEnd,
        });
        const makeExec = (
            id: ObjectId,
            evId: ObjectId,
            tgtId: ObjectId,
            ep: string,
        ): ExamNetworkExecutionDoc => ({
            _id: id,
            domainId: 'system',
            eventId: evId,
            schoolId,
            activityId: `exam:${evId.toHexString()}`,
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            policyRef: { id: policyId, revision: 1, fingerprint: 'a'.repeat(64) },
            targetRef: { id: tgtId, revision: 1, fingerprint: 'b'.repeat(64) },
            startAt,
            hardEndAt: fullEnd,
            operation: {
                kind: 'apply',
                requestId: `exam-network:${id}:1:apply`,
                idempotencyKey: `exam-network:${id}:1:apply`,
                executionRevision: 1,
                status: 'received',
                requestedAt: startAt,
                requestedBy: 1,
                receivedAt: startAt,
            },
            projection: {
                revision: 1,
                fingerprint: 'c'.repeat(64),
                dispatchStatus: 'complete',
                summary: { applied: 1 },
                receivedAt: startAt,
                items: [
                    {
                        commandId: `cmd_${ep}`,
                        endpointId: ep,
                        executionSessionId: `ex_${ep}`,
                        commandRevision: 1,
                        command: 'apply_network_policy',
                        previousPolicyRevision: null,
                        expectedPolicyRevision: 1,
                        appliedPolicyRevision: 1,
                        status: 'applied',
                        failureReason: null,
                        online: true,
                        networkPolicyState: { state: 'applied', policyRevision: 1 },
                    },
                ],
            },
            auditRef: `exam-network-execution:${id}:1`,
            createdAt: startAt,
            createdBy: 1,
            updatedAt: startAt,
            updatedBy: 1,
        });
        await memDb.collection('exam.networkExecutions').insertOne(makeExec(execA, eventA, targetA, 'ep_room_a') as unknown as Record<string, unknown>);
        await memDb.collection('exam.networkExecutions').insertOne(makeExec(execB, eventB, targetB, 'ep_room_b') as unknown as Record<string, unknown>);

        stubCache('../src/model/contest', { get: async () => tdoc, isClientRequired: () => true });
        stubCache('../src/model/contest-participation', { getParticipationMode: () => 'individual' });
        stubCache('../src/lib/teach-permissions', {
            resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
        });
        stubCache('../src/model/set-round', {
            listRounds: async (domainId: string, t: ObjectId, pk: string) =>
                memDb.collection('contest.rounds').find({ domainId, tid: t, participantKey: pk }).toArray(),
            settleParticipant: async () => undefined,
        });
        stubCache('../src/model/document', { TYPE_CONTEST: 30, collStatus: memDb.collection('document.status') });
        stubCache('../src/model/oplog', { log: async () => undefined });

        const dispatched: Array<Record<string, unknown>> = [];
        stubCache('../src/model/exam-network-config', {
            ...netConfigMod,
            loadExamPolicyRevisionByFrozenRef: async () => ({
                revision: 1,
                policy: { hosts: ['oj.example.edu'], ips: ['192.0.2.10'], ports: [443] },
                fingerprint: 'a'.repeat(64),
                publishedAt: startAt,
                publishedBy: 1,
            }),
        });
        stubCache('../src/service/vigil-bridge', {
            ...vigilBridge,
            syncExamControlChangeWithVigil: async (input: Record<string, unknown>) => ({
                cacheInvalidated: true,
                cacheGeneration: 1,
                vigilRequired: true,
                ok: true,
                stage: 'synced',
                syncStatus: 'synced',
                expectedControlVersion: input.controlVersion,
                sessionId: 'sess_162',
                machineId: 'ep_room_b',
                clientConfirmed: false,
                deliveryState: 'session_updated',
            }),
            dispatchSingleMachineNetworkWindowOnVigil: async (payload: Record<string, unknown>) => {
                dispatched.push(payload);
                return makeProjection({
                    contestId: tid.toHexString(),
                    eventId: String(payload.eventId),
                    executionId: String(payload.executionId),
                    activityId: String(payload.activityId),
                    endpointId: String(payload.endpointId),
                    baseHardEndAt: fullEnd.toISOString(),
                    desiredHardEndAt: String(payload.targetHardEndAt),
                    confirmedLockUntil: fullEnd.toISOString(),
                    executionStatus: 'sent',
                    clientConfirmed: false,
                    desiredWindowRevision: dispatched.length,
                    projectionRevision: dispatched.length,
                    affectedUids: [162],
                });
            },
        });

        // P1 #5: Extend personal time limit 09:30 -> 09:40 (still <= fullEnd 10:00) MUST NOT dispatch window adjust!
        const withinBase = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 162,
            operationId: 'op_within_1',
            action: 'extend_deadline',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            extendMinutes: 10,
            expectedSessionId: 'sess_162',
            now: new Date('2026-08-11T09:20:00.000Z'),
        });
        assert.equal(withinBase.ok, true);
        assert.equal(dispatched.length, 0);

        // P1 #4: Extend past fullEnd (09:40 -> 10:15) MUST match Event B (ep_room_b), NOT Event A!
        const pastBase = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 162,
            operationId: 'op_past_2',
            action: 'extend_deadline',
            expectedControlVersion: 1,
            expectedRoundNo: 1,
            extendMinutes: 35,
            expectedSessionId: 'sess_162',
            now: new Date('2026-08-11T09:25:00.000Z'),
        });
        assert.equal(pastBase.ok, true);
        assert.equal(dispatched.length, 1);
        assert.equal(dispatched[0].eventId, eventB.toHexString());
        assert.equal(dispatched[0].executionId, execB.toHexString());
        assert.equal(dispatched[0].activityId, `exam:${eventB.toHexString()}`);
        assert.equal(dispatched[0].endpointId, 'ep_room_b');
        assert.equal(dispatched[0].targetHardEndAt, '2026-08-11T10:15:00.000Z');

        // P1 #5 rollback: Reduce 10:15 -> 10:00 (back to fullEnd) MUST dispatch because prior extended window exists!
        const backToBase = await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 1, priv: -1 } as never,
            targetUid: 162,
            operationId: 'op_reduce_3',
            action: 'reduce_deadline',
            expectedControlVersion: 2,
            expectedRoundNo: 1,
            targetDeadline: fullEnd,
            expectedSessionId: 'sess_162',
            now: new Date('2026-08-11T09:26:00.000Z'),
        });
        assert.equal(backToBase.ok, true);
        assert.equal(dispatched.length, 2);
        assert.equal(dispatched[1].targetHardEndAt, fullEnd.toISOString());
    });

    it('CORE-07: reconcileStudentMachineSwitchNetworkLock timeout catch MUST NOT overwrite already-confirmed newer projectionRevision on new machine', async () => {
        const memDb = new MemoryDb();
        const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
        const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
        const netConfigMod = require('../src/model/exam-network-config') as typeof import('../src/model/exam-network-config');

        examControl.setExamControlDbForTest(memDb as never);
        restoreCallbacks.push(() => examControl.setExamControlDbForTest(null));

        const stubCache = (relPath: string, exportsObj: Record<string, unknown>) => {
            const fullPath = require.resolve(relPath);
            const prev = require.cache[fullPath];
            require.cache[fullPath] = {
                id: fullPath,
                filename: fullPath,
                loaded: true,
                exports: exportsObj,
            } as unknown as NodeModule;
            restoreCallbacks.push(() => {
                if (prev) require.cache[fullPath] = prev;
                else delete require.cache[fullPath];
            });
        };

        const tid = new ObjectId('66b900000000000000000707');
        const eventId = new ObjectId('66b900000000000000000708');
        const execId = new ObjectId('66b900000000000000000709');
        const schoolId = new ObjectId('66b90000000000000000070a');
        const startAt = new Date('2026-08-11T08:00:00.000Z');
        const endAt = new Date('2026-08-11T10:00:00.000Z');
        const tdoc = {
            docId: tid,
            docType: 30,
            domainId: 'system',
            title: 'CORE-07 Switch Race',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: startAt,
            endAt,
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        } as unknown as Tdoc;

        await memDb.collection('exam.events').insertOne({
            _id: eventId, domainId: 'system', schoolId, contestId: tid, lifecycle: 'scheduled',
        });
        await memDb.collection('exam.networkExecutions').insertOne({
            _id: execId,
            domainId: 'system',
            eventId,
            schoolId,
            activityId: `exam:${eventId.toHexString()}`,
            desiredState: 'active',
            networkPolicyRevision: 1,
            startAt,
            hardEndAt: endAt,
            policyRef: { id: new ObjectId(), revision: 1, sha256: 'd1' },
            targetRef: { id: new ObjectId(), revision: 1, sha256: 't1' },
            projection: {
                items: [
                    { endpointId: 'ep_m1', status: 'applied', appliedPolicyRevision: 1 },
                    { endpointId: 'ep_m2', status: 'applied', appliedPolicyRevision: 1 },
                ],
            },
        });
        await memDb.collection('contest.examControls').insertOne({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            uid: 707,
            firstEnteredAt: startAt,
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 1,
            lastMachineId: 'ep_m1',
            pendingReleaseEndpoints: [],
            networkWait: { waiting: false, reason: 'none', obscurePaper: false },
            updatedAt: startAt,
            updatedBy: null,
        });

        stubCache('../src/model/exam-network-config', {
            ...netConfigMod,
            loadExamPolicyRevisionByFrozenRef: async () => ({
                policy: { mode: 'whitelist', allowDomains: ['oj.local'] },
            }),
        });
        stubCache('../src/service/vigil-bridge', {
            ...vigilBridge,
            dispatchSingleMachineNetworkWindowOnVigil: async (payload: Record<string, unknown>) => {
                if (payload.operation === 'release') {
                    return makeProjection({
                        contestId: tid.toHexString(),
                        eventId: eventId.toHexString(),
                        executionId: execId.toHexString(),
                        activityId: `exam:${eventId.toHexString()}`,
                        endpointId: 'ep_m1',
                        desiredOperation: 'release',
                        executionStatus: 'released',
                        clientConfirmed: true,
                        desiredWindowRevision: 1,
                        confirmedWindowRevision: 1,
                        projectionRevision: 1,
                        affectedUids: [707],
                    });
                }
                // While Step 3 adjust HTTP is in-flight, webhook delivers rev=2 clientConfirmed=true for ep_m2!
                await examControl.reconcileParticipantNetworkWindowProjection(
                    makeProjection({
                        contestId: tid.toHexString(),
                        eventId: eventId.toHexString(),
                        executionId: execId.toHexString(),
                        activityId: `exam:${eventId.toHexString()}`,
                        endpointId: 'ep_m2',
                        desiredOperation: 'adjust',
                        baseHardEndAt: endAt.toISOString(),
                        desiredHardEndAt: endAt.toISOString(),
                        confirmedLockUntil: endAt.toISOString(),
                        executionStatus: 'applied',
                        clientConfirmed: true,
                        desiredWindowRevision: 1,
                        confirmedWindowRevision: 1,
                        projectionRevision: 2,
                        affectedUids: [707],
                    }),
                    { now: new Date('2026-08-11T09:10:01.000Z') },
                );
                // Then original HTTP call times out!
                const timeoutErr = Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' });
                throw timeoutErr;
            },
        });

        const switchRes = await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 707,
            sessionId: 'ses_m2_race',
            newMachineId: 'ep_m2',
            previousMachineIds: ['ep_m1'],
            now: new Date('2026-08-11T09:10:00.000Z'),
        });
        assert.equal(switchRes.networkWindow?.projectionRevision, 2);
        assert.equal(switchRes.networkWindow?.clientConfirmed, true);
        assert.equal(switchRes.networkWindow?.executionStatus, 'applied');

        const ctrlAfter = await examControl.getParticipantControl('system', tid, 707);
        assert.equal(ctrlAfter.networkWindow?.projectionRevision, 2);
        assert.equal(ctrlAfter.networkWindow?.clientConfirmed, true);
        assert.equal(ctrlAfter.networkWait.waiting, false);
        assert.equal(ctrlAfter.networkWait.obscurePaper, false);
    });
});
