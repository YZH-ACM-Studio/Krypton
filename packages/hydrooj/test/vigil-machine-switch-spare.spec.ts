import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Tdoc } from '../src/interface';
import type { ExamNetworkExecutionDoc } from '../src/model/exam-network-execution';
import type {
    VigilSingleMachineWindowProjection,
    VigilSingleMachineWindowRequestPayload,
} from '../src/service/vigil-bridge';

// Bootstrap minimal Hydro/db stubs so standalone single-file test runs do not require live MongoDB.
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
    const parts = path.split('.');
    let cursor: unknown = doc;
    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (Array.isArray(cursor)) {
            const rest = parts.slice(i).join('.');
            return cursor.map((item) => getField(item, rest));
        }
        if (cursor && typeof cursor === 'object') {
            cursor = (cursor as Record<string, unknown>)[part];
        } else {
            return undefined;
        }
    }
    return cursor;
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
        const actual = getField(doc, key);
        if (
            expected
            && typeof expected === 'object'
            && !(expected instanceof ObjectId)
            && !(expected instanceof Date)
            && !Array.isArray(expected)
        ) {
            const ops = expected as Record<string, unknown>;
            if ('$in' in ops) {
                const list = ops.$in as unknown[];
                const matched = Array.isArray(actual)
                    ? actual.some((a) => list.some((item) => sameValue(a, item)))
                    : list.some((item) => sameValue(actual, item));
                if (!matched) return false;
            }
            if ('$ne' in ops && sameValue(actual, ops.$ne)) return false;
            if ('$exists' in ops && (actual !== undefined) !== ops.$exists) return false;
            if ('$lt' in ops && (!(actual instanceof Date) || !(ops.$lt instanceof Date) || actual.getTime() >= ops.$lt.getTime())) return false;
            if ('$gte' in ops && (!(actual instanceof Date) || !(ops.$gte instanceof Date) || actual.getTime() < ops.$gte.getTime())) return false;
            if ('$lte' in ops && (!(actual instanceof Date) || !(ops.$lte instanceof Date) || actual.getTime() > ops.$lte.getTime())) return false;
            continue;
        }
        if (Array.isArray(actual)) {
            if (!actual.some((item) => sameValue(item, expected))) return false;
        } else if (!sameValue(actual, expected)) {
            return false;
        }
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
            sort(spec: Record<string, 1 | -1>) {
                const entries = Object.entries(spec);
                items = items.sort((a, b) => {
                    for (const [field, dir] of entries) {
                        const av = getField(a, field);
                        const bv = getField(b, field);
                        const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
                        const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
                        if (an !== bn) return (an - bn) * dir;
                    }
                    return 0;
                });
                return cursor;
            },
            limit(n: number) {
                items = items.slice(0, n);
                return cursor;
            },
            project() {
                return cursor;
            },
            async toArray(): Promise<T[]> {
                return items;
            },
        };
        return cursor;
    }

    async insertOne(doc: T) {
        const copy = cloneDoc(doc);
        if (!copy._id) (copy as Record<string, unknown>)._id = new ObjectId();
        this.docs.push(copy);
        return { insertedId: copy._id };
    }

    async updateOne(
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown>; $unset?: Record<string, unknown> },
        options?: { upsert?: boolean },
    ) {
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) {
            if (!options?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            const inserted: Record<string, unknown> = { _id: new ObjectId(), ...cloneDoc(filter) };
            if (update.$setOnInsert) {
                for (const [k, v] of Object.entries(update.$setOnInsert)) setField(inserted, k, cloneDoc(v));
            }
            if (update.$set) {
                for (const [k, v] of Object.entries(update.$set)) setField(inserted, k, cloneDoc(v));
            }
            this.docs.push(inserted as T);
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
        }
        const target = this.docs[idx];
        if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) setField(target, k, cloneDoc(v));
        }
        if (update.$unset) {
            for (const k of Object.keys(update.$unset)) unsetField(target, k);
        }
        return { matchedCount: 1, modifiedCount: 1 };
    }

    async deleteOne(filter: Record<string, unknown>) {
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) return { deletedCount: 0 };
        this.docs.splice(idx, 1);
        return { deletedCount: 1 };
    }

    async updateMany(
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> },
    ) {
        let count = 0;
        for (const doc of this.docs) {
            if (!matchesFilter(doc, filter)) continue;
            count += 1;
            if (update.$set) {
                for (const [k, v] of Object.entries(update.$set)) setField(doc, k, cloneDoc(v));
            }
            if (update.$unset) {
                for (const k of Object.keys(update.$unset)) unsetField(doc, k);
            }
        }
        return { matchedCount: count, modifiedCount: count };
    }

    async findOneAndUpdate(
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        _opts?: { returnDocument?: 'before' | 'after' },
    ): Promise<T | null> {
        const idx = this.docs.findIndex((doc) => matchesFilter(doc, filter));
        if (idx === -1) return null;
        if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) setField(this.docs[idx], k, cloneDoc(v));
        }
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

    collection<T extends Record<string, unknown>>(name: string): MemoryColl<T> {
        let coll = this.collections.get(name);
        if (!coll) {
            coll = new MemoryColl();
            this.collections.set(name, coll);
        }
        return coll as unknown as MemoryColl<T>;
    }
}

function makeFakeContest(opts: {
    tid: ObjectId;
    domainId?: string;
    beginAt: Date;
    endAt: Date;
    owner?: number;
}): Tdoc {
    const config = {
        ...createDraftConfig('exam'),
        publication: 'published' as const,
    };
    return {
        _id: new ObjectId(),
        docType: 30,
        docId: opts.tid,
        domainId: opts.domainId ?? 'system',
        title: '换机与备用机网络锁测试考试',
        owner: opts.owner ?? 10,
        rule: 'exam',
        entryMode: 'client_required',
        vigilEnabled: true,
        beginAt: opts.beginAt,
        endAt: opts.endAt,
        setConfig: config,
        pids: [101],
    } as unknown as Tdoc;
}

const examControlPath = require.resolve('../src/model/exam-control.ts');
const contestPath = require.resolve('../src/model/contest.ts');
const permissionsPath = require.resolve('../src/lib/teach-permissions.ts');
const setRoundPath = require.resolve('../src/model/set-round.ts');
const documentPath = require.resolve('../src/model/document.ts');
const oplogPath = require.resolve('../src/model/oplog.ts');
const vigilBridgePath = require.resolve('../src/service/vigil-bridge.ts');
const examNetworkConfigPath = require.resolve('../src/model/exam-network-config.ts');
const participationPath = require.resolve('../src/model/contest-participation.ts');

interface SwitchTestHarness {
    db: MemoryDb;
    tid: ObjectId;
    eventId: ObjectId;
    executionId: ObjectId;
    schoolId: ObjectId;
    otherSchoolId: ObjectId;
    tdoc: Tdoc;
    executionDoc: ExamNetworkExecutionDoc;
    windowCalls: VigilSingleMachineWindowRequestPayload[];
    examControl: typeof import('../src/model/exam-control');
    setWindowDispatcher: (
        fn: (payload: VigilSingleMachineWindowRequestPayload) => Promise<VigilSingleMachineWindowProjection>,
    ) => void;
    setPolicyLoader: (
        fn: () => Promise<{ policy: { hosts: string[]; ips: string[]; ports: number[] } }>,
    ) => void;
    cleanup: () => void;
}

function createSwitchHarness(opts: {
    beginAt?: Date;
    endAt?: Date;
    studentDeadline?: Date;
    rosterEndpoints?: string[];
    initialEndpointId?: string;
} = {}): SwitchTestHarness {
    const beginAt = opts.beginAt ?? new Date('2026-12-28T01:00:00.000Z'); // 09:00 CST
    const endAt = opts.endAt ?? new Date('2026-12-28T02:00:00.000Z'); // 10:00 CST
    const studentDeadline = opts.studentDeadline ?? new Date('2026-12-28T02:20:00.000Z'); // 10:20 CST
    const rosterEndpoints = opts.rosterEndpoints ?? ['ep_12', 'ep_15', 'ep_18', 'ep_25'];
    const initialEndpointId = opts.initialEndpointId ?? 'ep_12';

    const db = new MemoryDb();
    const tid = new ObjectId();
    const eventId = new ObjectId();
    const executionId = new ObjectId();
    const schoolId = new ObjectId();
    const otherSchoolId = new ObjectId();
    const policyId = new ObjectId();
    const targetId = new ObjectId();
    const fp = 'a'.repeat(64);
    const tdoc = makeFakeContest({ tid, beginAt, endAt });

    const executionDoc: ExamNetworkExecutionDoc = {
        _id: executionId,
        domainId: 'system',
        eventId,
        schoolId,
        activityId: `exam-event:${eventId.toHexString()}`,
        revision: 1,
        networkPolicyRevision: 1,
        desiredState: 'active',
        policyRef: { id: policyId, revision: 1, fingerprint: fp },
        targetRef: { id: targetId, revision: 1, fingerprint: fp },
        startAt: beginAt,
        hardEndAt: endAt,
        operation: {
            kind: 'apply',
            requestId: 'req-base-1',
            idempotencyKey: 'idem-base-1',
            executionRevision: 1,
            status: 'received',
            requestedAt: beginAt,
            requestedBy: 10,
            receivedAt: beginAt,
        },
        projection: {
            revision: 1,
            fingerprint: fp,
            dispatchStatus: 'complete',
            summary: { applied: rosterEndpoints.length },
            items: rosterEndpoints.map((ep, idx) => ({
                commandId: `cmd-base-${idx}`,
                endpointId: ep,
                executionSessionId: `es-${ep}`,
                commandRevision: 1,
                command: 'apply_network_policy' as const,
                previousPolicyRevision: null,
                expectedPolicyRevision: 1,
                appliedPolicyRevision: 1,
                status: 'applied' as const,
                failureReason: null,
                online: true,
                networkPolicyState: { state: 'applied', activityId: `exam-event:${eventId.toHexString()}`, policyRevision: 1 },
            })),
            receivedAt: beginAt,
        },
        auditRef: 'audit-base-1',
        createdAt: beginAt,
        createdBy: 10,
        updatedAt: beginAt,
        updatedBy: 10,
    };

    db.collection('exam.events').docs.push({
        _id: eventId,
        domainId: 'system',
        schoolId,
        contestId: tid,
        lifecycle: 'scheduled',
        startAt: beginAt,
        endAt,
    });
    db.collection('exam.networkExecutions').docs.push(executionDoc as unknown as Record<string, unknown>);
    db.collection('contest.rounds').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        tid,
        participantKey: 'u:1001',
        roundNo: 1,
        state: 'open',
        startedAt: beginAt,
        closedAt: null,
        baseDeadlineAt: endAt,
        effectiveDeadlineAt: studentDeadline,
    });
    db.collection('vigil.client_sessions').docs.push({
        _id: new ObjectId(),
        sid: 'sid-ep12',
        vigilSessionId: 'ses-ep12',
        domainId: 'system',
        contestId: tid,
        uid: 1001,
        machineId: initialEndpointId,
        active: true,
        expiresAt: new Date(endAt.getTime() + 4 * 3600_000),
    });

    // Seed registered + seat-bound roster endpoints
    for (const ep of rosterEndpoints) {
        db.collection('endpoint.registrations').docs.push({
            _id: new ObjectId(),
            domainId: 'system',
            endpointId: ep,
            machineFingerprint: 'b'.repeat(64),
            registeredAt: new Date(beginAt.getTime() - 3600_000),
            revision: 1,
        });
        db.collection('exam.endpointSeatBindings').docs.push({
            _id: new ObjectId(),
            domainId: 'system',
            schoolId,
            classroomId: new ObjectId(),
            sourceSeatId: `seat-${ep}`,
            status: 'active',
            endpointId: ep,
            revision: 1,
            history: [],
            createdBy: 10,
            createdAt: beginAt,
            updatedBy: 10,
            updatedAt: beginAt,
        });
    }

    // Seed 4 spare endpoint cases (out of immutable target roster):
    // 1. Qualified spare: same school, registered, active seat binding
    db.collection('endpoint.registrations').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        endpointId: 'ep_spare_ok',
        machineFingerprint: 'c'.repeat(64),
        registeredAt: new Date(beginAt.getTime() - 3600_000),
        revision: 1,
    });
    db.collection('exam.endpointSeatBindings').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        schoolId,
        classroomId: new ObjectId(),
        sourceSeatId: 'seat-spare-01',
        status: 'active',
        endpointId: 'ep_spare_ok',
        revision: 1,
        history: [],
        createdBy: 10,
        createdAt: beginAt,
        updatedBy: 10,
        updatedAt: beginAt,
    });

    // 2. Cross-school spare: registered, active seat binding, DIFFERENT schoolId
    db.collection('endpoint.registrations').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        endpointId: 'ep_other_school',
        machineFingerprint: 'd'.repeat(64),
        registeredAt: new Date(beginAt.getTime() - 3600_000),
        revision: 1,
    });
    db.collection('exam.endpointSeatBindings').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        schoolId: otherSchoolId,
        classroomId: new ObjectId(),
        sourceSeatId: 'seat-other-01',
        status: 'active',
        endpointId: 'ep_other_school',
        revision: 1,
        history: [],
        createdBy: 10,
        createdAt: beginAt,
        updatedBy: 10,
        updatedAt: beginAt,
    });

    // 3. Unregistered spare: seat binding exists, NO endpoint registration or enrollment batch
    db.collection('exam.endpointSeatBindings').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        schoolId,
        classroomId: new ObjectId(),
        sourceSeatId: 'seat-unreg-01',
        status: 'active',
        endpointId: 'ep_unregistered',
        revision: 1,
        history: [],
        createdBy: 10,
        createdAt: beginAt,
        updatedBy: 10,
        updatedAt: beginAt,
    });

    // 4. Unbound spare: registered, NO active seat binding (status='unbound')
    db.collection('endpoint.registrations').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        endpointId: 'ep_unbound',
        machineFingerprint: 'e'.repeat(64),
        registeredAt: new Date(beginAt.getTime() - 3600_000),
        revision: 1,
    });
    db.collection('exam.endpointSeatBindings').docs.push({
        _id: new ObjectId(),
        domainId: 'system',
        schoolId,
        classroomId: new ObjectId(),
        sourceSeatId: 'seat-unbound-01',
        status: 'unbound',
        endpointId: 'ep_unbound',
        revision: 2,
        history: [],
        createdBy: 10,
        createdAt: beginAt,
        updatedBy: 10,
        updatedAt: beginAt,
    });

    const savedCache = new Map<string, NodeModule | undefined>();
    const putCache = (key: string, exportsObj: Record<string, unknown>) => {
        savedCache.set(key, require.cache[key]);
        require.cache[key] = {
            id: key,
            filename: key,
            loaded: true,
            exports: exportsObj,
        } as unknown as NodeModule;
    };

    const windowCalls: VigilSingleMachineWindowRequestPayload[] = [];
    let projectionSeq = 10;
    let customDispatcher: (
        payload: VigilSingleMachineWindowRequestPayload,
    ) => Promise<VigilSingleMachineWindowProjection> = async (payload) => {
        projectionSeq += 1;
        return {
            domainId: payload.domainId,
            contestId: payload.contestId,
            eventId: payload.eventId,
            executionId: payload.executionId,
            activityId: payload.activityId,
            endpointId: payload.endpointId,
            networkPolicyRevision: payload.networkPolicyRevision,
            desiredOperation: payload.operation,
            desiredWindowRevision: 1,
            confirmedWindowRevision: 0,
            baseHardEndAt: payload.baseHardEndAt,
            desiredHardEndAt: payload.targetHardEndAt ?? payload.baseHardEndAt,
            confirmedLockUntil: rosterEndpoints.includes(payload.endpointId) ? payload.baseHardEndAt : null,
            executionStatus: 'sent',
            clientConfirmed: false,
            lastCommandId: `cmd-${projectionSeq}`,
            failureReason: null,
            retryCount: 0,
            alertSuppressedCount: 0,
            projectionRevision: projectionSeq,
            online: true,
            updatedAt: new Date().toISOString(),
            affectedUids: [payload.ojUserId],
        };
    };

    putCache(contestPath, {
        __esModule: true,
        get: async () => tdoc,
        getStatus: async () => null,
        isClientRequired: () => true,
        clearClientFinished: async () => undefined,
        persistSetParticipantStatus: async () => undefined,
        getParticipationMode: () => 'individual',
    });
    putCache(participationPath, {
        __esModule: true,
        getParticipationMode: () => 'individual',
    });
    putCache(permissionsPath, {
        __esModule: true,
        resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: true }),
    });
    putCache(setRoundPath, {
        __esModule: true,
        listRounds: async (_d: string, _t: ObjectId, pk: string) =>
            db.collection('contest.rounds').find({ participantKey: pk }).toArray(),
        settleParticipant: async () => undefined,
        projectParticipantStatus: async () => ({}),
    });
    putCache(documentPath, {
        __esModule: true,
        TYPE_CONTEST: 30,
        collStatus: db.collection('document.status'),
    });
    putCache(oplogPath, {
        __esModule: true,
        log: async () => undefined,
    });
    let customPolicyLoader: () => Promise<{ policy: { hosts: string[]; ips: string[]; ports: number[] } }> = async () => ({
        policy: { hosts: ['oj.example.edu'], ips: ['10.0.0.10'], ports: [443] },
    });
    putCache(examNetworkConfigPath, {
        __esModule: true,
        loadExamPolicyRevisionByFrozenRef: async () => customPolicyLoader(),
        loadExamTargetRevisionByFrozenRef: async () => ({
            endpointIds: [...rosterEndpoints],
            targetCount: rosterEndpoints.length,
        }),
    });
    putCache(vigilBridgePath, {
        __esModule: true,
        syncExamControlChangeWithVigil: async (req: { ojUserId: number; controlVersion: number }) => {
            const liveSessions = await db.collection('vigil.client_sessions').find({
                uid: req.ojUserId,
                active: true,
            }).toArray();
            const active = liveSessions[liveSessions.length - 1];
            return {
                syncStatus: 'synced',
                stage: 'synced',
                expectedControlVersion: req.controlVersion,
                sessionId: active ? String(active.vigilSessionId) : null,
                machineId: active ? String(active.machineId) : null,
                clientConfirmed: false,
                deliveryState: active ? 'session_updated' : 'no_active_session_cached',
                conflictDetail: null,
                failure: null,
            };
        },
        dispatchSingleMachineNetworkWindowOnVigil: async (payload: VigilSingleMachineWindowRequestPayload) => {
            windowCalls.push(cloneDoc(payload));
            return customDispatcher(payload);
        },
        classifyVigilBridgeFailure: (err: unknown) => ({
            reason: err instanceof Error ? err.message : 'bridge_failed',
            httpStatus: 503,
            deliveryUnknown: false,
        }),
    });

    savedCache.set(examControlPath, require.cache[examControlPath]);
    delete require.cache[examControlPath];
    const examControl = require(examControlPath) as typeof import('../src/model/exam-control');
    examControl.setExamControlDbForTest(db as unknown as Parameters<typeof examControl.setExamControlDbForTest>[0]);

    return {
        db,
        tid,
        eventId,
        executionId,
        schoolId,
        otherSchoolId,
        tdoc,
        executionDoc,
        windowCalls,
        examControl,
        setWindowDispatcher: (fn) => {
            customDispatcher = fn;
        },
        setPolicyLoader: (fn) => {
            customPolicyLoader = fn;
        },
        cleanup: () => {
            examControl.setExamControlDbForTest(null);
            for (const [key, prev] of savedCache.entries()) {
                if (prev) require.cache[key] = prev;
                else delete require.cache[key];
            }
        },
    };
}

let activeHarness: SwitchTestHarness | null = null;
afterEach(() => {
    activeHarness?.cleanup();
    activeHarness = null;
});

describe('LINK.3 — OJ machine switch, qualified spare machine verification & offline old-machine release', () => {
    it('A11 / X19: allows qualified same-school registered seat-bound spare machine and rejects cross-school, unregistered, and unbound machines fail-closed', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, tid, executionDoc } = activeHarness;
        const now = new Date('2026-12-28T02:05:00.000Z'); // 10:05 CST

        const roster = await examControl.verifyContestSwitchEndpointEligibility({
            domainId: 'system',
            tid,
            endpointId: 'ep_18',
            now,
        });
        assert.equal(roster.eligible, true);
        assert.equal(roster.isSpare, false);
        assert.equal(roster.networkLockActive, true);

        const qualifiedSpare = await examControl.verifyContestSwitchEndpointEligibility({
            domainId: 'system',
            tid,
            endpointId: 'ep_spare_ok',
            now,
        });
        assert.equal(qualifiedSpare.eligible, true);
        assert.equal(qualifiedSpare.isSpare, true);
        assert.equal(qualifiedSpare.networkLockActive, true);
        assert.equal(qualifiedSpare.execution?._id.toHexString(), executionDoc._id.toHexString());

        const crossSchool = await examControl.verifyContestSwitchEndpointEligibility({
            domainId: 'system',
            tid,
            endpointId: 'ep_other_school',
            now,
        });
        assert.equal(crossSchool.eligible, false);
        assert.equal(crossSchool.reason, 'endpoint_school_mismatch');

        const unregistered = await examControl.verifyContestSwitchEndpointEligibility({
            domainId: 'system',
            tid,
            endpointId: 'ep_unregistered',
            now,
        });
        assert.equal(unregistered.eligible, false);
        assert.equal(unregistered.reason, 'endpoint_not_registered');

        const unbound = await examControl.verifyContestSwitchEndpointEligibility({
            domainId: 'system',
            tid,
            endpointId: 'ep_unbound',
            now,
        });
        assert.equal(unbound.eligible, false);
        assert.equal(unbound.reason, 'endpoint_seat_binding_required');
    });

    it('A09 / Q10: 09:55 switch from ep_12 to roster ep_18 releases ep_12 back to 10:00, adjusts ep_18 to 10:20, and obscures paper until ep_18 confirms', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, db, tid, tdoc, executionDoc, windowCalls } = activeHarness;
        const at0955 = new Date('2026-12-28T01:55:00.000Z');
        const end1000 = new Date('2026-12-28T02:00:00.000Z');
        const ext1020 = new Date('2026-12-28T02:20:00.000Z');

        // Seed existing extended window on ep_12 (confirmed to 10:20)
        db.collection('contest.examControls').docs.push({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            uid: 1001,
            firstEnteredAt: new Date('2026-12-28T01:00:00.000Z'),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 2,
            lastMachineId: 'ep_12',
            networkWait: {
                waiting: false,
                reason: 'none',
                obscurePaper: false,
                confirmedLockUntil: ext1020,
                endpointId: 'ep_12',
            },
            networkWindow: {
                activityId: executionDoc.activityId,
                eventId: executionDoc.eventId.toHexString(),
                executionId: executionDoc._id.toHexString(),
                endpointId: 'ep_12',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                baseHardEndAt: end1000,
                desiredHardEndAt: ext1020,
                confirmedLockUntil: ext1020,
                executionStatus: 'applied',
                clientConfirmed: true,
                lastCommandId: 'cmd-ep12-1',
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 2,
                updatedAt: new Date('2026-12-28T01:50:00.000Z'),
            },
            updatedAt: new Date('2026-12-28T01:50:00.000Z'),
            updatedBy: 10,
        });

        // Student switches and activates real session on ep_18 at 09:55
        const switched = await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 1001,
            sessionId: 'ses-ep18',
            newMachineId: 'ep_18',
            previousMachineIds: ['ep_12'],
            now: at0955,
        });
        assert.equal(switched.active, true);
        assert.equal(switched.isSpare, false);

        // Must send exactly one adjust to ep_18 (10:20) and one release to ep_12 (base=10:00), ZERO to ep_15!
        const adjustCalls = windowCalls.filter((c) => c.operation === 'adjust');
        const releaseCalls = windowCalls.filter((c) => c.operation === 'release');
        assert.equal(adjustCalls.length, 1);
        assert.equal(adjustCalls[0].endpointId, 'ep_18');
        assert.equal(adjustCalls[0].targetHardEndAt, ext1020.toISOString());
        assert.equal(adjustCalls[0].baseHardEndAt, end1000.toISOString());
        assert.equal(releaseCalls.length, 1);
        assert.equal(releaseCalls[0].endpointId, 'ep_12');
        assert.equal(releaseCalls[0].baseHardEndAt, end1000.toISOString());
        assert.equal(windowCalls.some((c) => c.endpointId === 'ep_15'), false);

        // Q10: Even at 09:55 (< 10:00), student on new machine ep_18 MUST wait & obscurePaper until ep_18 confirms!
        const ctrlBeforeConfirm = await examControl.getParticipantControl('system', tid, 1001);
        const waitBeforeConfirm = examControl.computeEffectiveNetworkWait(ctrlBeforeConfirm, ext1020, at0955);
        assert.equal(waitBeforeConfirm.waiting, true);
        assert.equal(waitBeforeConfirm.reason, 'switch_machine_lock_pending');
        assert.equal(waitBeforeConfirm.obscurePaper, true);
        assert.equal(waitBeforeConfirm.endpointId, 'ep_18');

        await assert.rejects(
            () => examControl.assertParticipantCanWrite('system', tid, 1001, {
                roundState: 'open',
                now: at0955,
                effectiveDeadline: ext1020,
            }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_network_wait',
        );

        // Once ep_18 confirms clientConfirmed=true to 10:20, paper unlocks without changing deadline!
        await examControl.reconcileParticipantNetworkWindowProjection(
            {
                domainId: 'system',
                contestId: tid.toHexString(),
                eventId: executionDoc.eventId.toHexString(),
                executionId: executionDoc._id.toHexString(),
                activityId: executionDoc.activityId,
                endpointId: 'ep_18',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                baseHardEndAt: end1000.toISOString(),
                desiredHardEndAt: ext1020.toISOString(),
                confirmedLockUntil: ext1020.toISOString(),
                executionStatus: 'applied',
                clientConfirmed: true,
                lastCommandId: 'cmd-ep18-ok',
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 99,
                online: true,
                updatedAt: at0955.toISOString(),
                affectedUids: [1001],
            },
            { now: at0955 },
        );

        const ctrlAfterConfirm = await examControl.getParticipantControl('system', tid, 1001);
        const waitAfterConfirm = examControl.computeEffectiveNetworkWait(ctrlAfterConfirm, ext1020, at0955);
        assert.equal(waitAfterConfirm.waiting, false);
        assert.equal(waitAfterConfirm.obscurePaper, false);
        assert.equal(waitAfterConfirm.confirmedLockUntil?.toISOString(), ext1020.toISOString());
    });

    it('A11 / X19: switching to qualified spare ep_spare_ok applies policy individually without mutating immutable full-event targetRef', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, db, tid, tdoc, executionDoc, windowCalls } = activeHarness;
        const at1005 = new Date('2026-12-28T02:05:00.000Z');
        const ext1020 = new Date('2026-12-28T02:20:00.000Z');
        const beforeTargetRef = cloneDoc(executionDoc.targetRef);
        const beforeProjectionEndpoints = executionDoc.projection!.items.map((i) => i.endpointId);

        const switched = await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 1001,
            sessionId: 'ses-spare',
            newMachineId: 'ep_spare_ok',
            previousMachineIds: ['ep_12'],
            now: at1005,
        });
        assert.equal(switched.active, true);
        assert.equal(switched.isSpare, true);
        assert.ok(windowCalls.some((c) => c.operation === 'adjust' && c.endpointId === 'ep_spare_ok' && c.targetHardEndAt === ext1020.toISOString()));
        assert.ok(windowCalls.some((c) => c.operation === 'release' && c.endpointId === 'ep_12'));

        // Immutable full-event targetRef & projection roster MUST remain completely untouched!
        const storedExec = await db.collection('exam.networkExecutions').findOne({ _id: executionDoc._id }) as unknown as ExamNetworkExecutionDoc;
        assert.deepEqual(storedExec.targetRef, beforeTargetRef);
        assert.deepEqual(storedExec.projection!.items.map((i) => i.endpointId), beforeProjectionEndpoints);
    });

    it('A12 / A13 / A14: first switch apply failure stays obscured without time comp; offline old machine sets oldEndpointReleasePending without blocking new machine and clears on release callback without overwriting ep_18; late receipt at 10:21 never reopens ended exam', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, db, tid, tdoc, executionDoc, setWindowDispatcher } = activeHarness;
        const at1005 = new Date('2026-12-28T02:05:00.000Z');
        const at1008 = new Date('2026-12-28T02:08:00.000Z');
        const at1021 = new Date('2026-12-28T02:21:00.000Z');
        const end1000 = new Date('2026-12-28T02:00:00.000Z');
        const ext1020 = new Date('2026-12-28T02:20:00.000Z');

        // Simulate A12 + A14 together: ep_18 first apply fails, ep_12 is offline -> awaiting_release
        setWindowDispatcher(async (payload) => {
            if (payload.operation === 'release' && payload.endpointId === 'ep_12') {
                return {
                    domainId: payload.domainId,
                    contestId: payload.contestId,
                    eventId: payload.eventId,
                    executionId: payload.executionId,
                    activityId: payload.activityId,
                    endpointId: 'ep_12',
                    networkPolicyRevision: 1,
                    desiredOperation: 'release',
                    desiredWindowRevision: 2,
                    confirmedWindowRevision: 1,
                    baseHardEndAt: end1000.toISOString(),
                    desiredHardEndAt: end1000.toISOString(),
                    confirmedLockUntil: ext1020.toISOString(),
                    executionStatus: 'awaiting_release',
                    clientConfirmed: false,
                    lastCommandId: null,
                    failureReason: 'endpoint_offline',
                    retryCount: 0,
                    alertSuppressedCount: 0,
                    projectionRevision: 30,
                    online: false,
                    updatedAt: at1005.toISOString(),
                    affectedUids: [1001],
                };
            }
            return {
                domainId: payload.domainId,
                contestId: payload.contestId,
                eventId: payload.eventId,
                executionId: payload.executionId,
                activityId: payload.activityId,
                endpointId: payload.endpointId,
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: end1000.toISOString(),
                desiredHardEndAt: ext1020.toISOString(),
                confirmedLockUntil: null,
                executionStatus: 'failed',
                clientConfirmed: false,
                lastCommandId: 'cmd-ep18-fail-1',
                failureReason: 'endpoint_rpc_timeout',
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 31,
                online: true,
                updatedAt: at1005.toISOString(),
                affectedUids: [1001],
            };
        });

        await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 1001,
            sessionId: 'ses-ep18',
            newMachineId: 'ep_18',
            previousMachineIds: ['ep_12'],
            now: at1005,
        });

        // At 10:05 after first failure: paper obscured, reason=lock_apply_failed, oldEndpointReleasePending=true
        const ctrlFail = await examControl.getParticipantControl('system', tid, 1001);
        const waitFail = examControl.computeEffectiveNetworkWait(ctrlFail, ext1020, at1005);
        assert.equal(waitFail.waiting, true);
        assert.equal(waitFail.reason, 'lock_apply_failed');
        assert.equal(waitFail.obscurePaper, true);
        assert.equal(waitFail.oldEndpointReleasePending, true);

        // At 10:08 ep_18 retry succeeds -> student can answer on ep_18 EVEN THOUGH ep_12 is still awaiting_release!
        await examControl.reconcileParticipantNetworkWindowProjection(
            {
                domainId: 'system',
                contestId: tid.toHexString(),
                eventId: executionDoc.eventId.toHexString(),
                executionId: executionDoc._id.toHexString(),
                activityId: executionDoc.activityId,
                endpointId: 'ep_18',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                baseHardEndAt: end1000.toISOString(),
                desiredHardEndAt: ext1020.toISOString(),
                confirmedLockUntil: ext1020.toISOString(),
                executionStatus: 'applied',
                clientConfirmed: true,
                lastCommandId: 'cmd-ep18-ok-2',
                failureReason: null,
                retryCount: 1,
                alertSuppressedCount: 0,
                projectionRevision: 32,
                online: true,
                updatedAt: at1008.toISOString(),
                affectedUids: [1001],
            },
            { now: at1008 },
        );

        const ctrlRecovered = await examControl.getParticipantControl('system', tid, 1001);
        const waitRecovered = examControl.computeEffectiveNetworkWait(ctrlRecovered, ext1020, at1008);
        assert.equal(waitRecovered.waiting, false);
        assert.equal(waitRecovered.obscurePaper, false);
        assert.equal(waitRecovered.oldEndpointReleasePending, true);
        assert.equal(ctrlRecovered.networkWindow?.endpointId, 'ep_18');

        // No time compensation: student's round deadline is still 10:20!
        const roundDoc = await db.collection('contest.rounds').findOne({ participantKey: 'u:1001' });
        assert.equal((roundDoc?.effectiveDeadlineAt as Date).toISOString(), ext1020.toISOString());

        // Later ep_12 reconnects and releases -> MUST clear oldEndpointReleasePending WITHOUT overwriting ep_18's window!
        await examControl.reconcileParticipantNetworkWindowProjection(
            {
                domainId: 'system',
                contestId: tid.toHexString(),
                eventId: executionDoc.eventId.toHexString(),
                executionId: executionDoc._id.toHexString(),
                activityId: executionDoc.activityId,
                endpointId: 'ep_12',
                networkPolicyRevision: 1,
                desiredOperation: 'release',
                desiredWindowRevision: 2,
                confirmedWindowRevision: 2,
                baseHardEndAt: end1000.toISOString(),
                desiredHardEndAt: end1000.toISOString(),
                confirmedLockUntil: end1000.toISOString(),
                executionStatus: 'released',
                clientConfirmed: true,
                lastCommandId: 'cmd-ep12-rel-1',
                failureReason: null,
                retryCount: 1,
                alertSuppressedCount: 0,
                projectionRevision: 35,
                online: true,
                updatedAt: at1008.toISOString(),
                affectedUids: [1001],
            },
            { now: at1008 },
        );

        const ctrlAfterOldRelease = await examControl.getParticipantControl('system', tid, 1001);
        assert.equal(ctrlAfterOldRelease.networkWindow?.endpointId, 'ep_18');
        assert.equal(ctrlAfterOldRelease.networkWindow?.clientConfirmed, true);
        const waitAfterOldRelease = examControl.computeEffectiveNetworkWait(ctrlAfterOldRelease, ext1020, at1008);
        assert.equal(waitAfterOldRelease.oldEndpointReleasePending, undefined);

        // A13: Late receipt at 10:21 (> 10:20) NEVER reopens ended round!
        await assert.rejects(
            () => examControl.assertParticipantCanWrite('system', tid, 1001, {
                roundState: 'open',
                now: at1021,
                effectiveDeadline: ext1020,
            }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_deadline_passed',
        );
    });

    it('X19: consecutive switches ep_12 -> ep_18 -> ep_25 release each predecessor and post-switch reduce_deadline targets ep_25', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, db, tid, tdoc, windowCalls } = activeHarness;
        const at1005 = new Date('2026-12-28T02:05:00.000Z');
        const at1007 = new Date('2026-12-28T02:07:00.000Z');
        const at1009 = new Date('2026-12-28T02:09:00.000Z');
        const target1015 = new Date('2026-12-28T02:15:00.000Z');

        // First switch: ep_12 -> ep_18
        await db.collection('vigil.client_sessions').updateOne(
            { uid: 1001 },
            { $set: { machineId: 'ep_18', vigilSessionId: 'ses-ep18' } },
        );
        await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 1001,
            sessionId: 'ses-ep18',
            newMachineId: 'ep_18',
            previousMachineIds: ['ep_12'],
            now: at1005,
        });

        // Second switch: ep_18 -> ep_25 (Path A style where previousMachineIds=[] because old session was already closed!)
        await db.collection('vigil.client_sessions').updateOne(
            { uid: 1001 },
            { $set: { machineId: 'ep_25', vigilSessionId: 'ses-ep25' } },
        );
        windowCalls.length = 0;
        await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId: 'system',
            tid,
            tdoc,
            uid: 1001,
            sessionId: 'ses-ep25',
            newMachineId: 'ep_25',
            previousMachineIds: [],
            now: at1007,
        });

        assert.ok(windowCalls.some((c) => c.operation === 'adjust' && c.endpointId === 'ep_25'));
        assert.ok(windowCalls.some((c) => c.operation === 'release' && c.endpointId === 'ep_18'));

        // Post-switch reduce_deadline (10:20 -> 10:15) MUST target ep_25, NOT ep_12 or ep_18!
        windowCalls.length = 0;
        const ctrl = await examControl.getParticipantControl('system', tid, 1001);
        await examControl.applyExamControlAction({
            domainId: 'system',
            tid,
            actor: { _id: 10, priv: 0, hasPerm: () => true, hasPriv: () => true } as unknown as Parameters<typeof examControl.applyExamControlAction>[0]['actor'],
            targetUid: 1001,
            operationId: 'op-reduce-after-switch',
            action: 'reduce_deadline',
            expectedControlVersion: ctrl.controlVersion,
            expectedRoundNo: 1,
            targetDeadline: target1015,
            expectedSessionId: 'ses-ep25',
            now: at1009,
        });

        assert.equal(windowCalls.length, 1);
        assert.equal(windowCalls[0].operation, 'adjust');
        assert.equal(windowCalls[0].endpointId, 'ep_25');
        assert.equal(windowCalls[0].targetHardEndAt, target1015.toISOString());
    });

    it('P0 #2 (Q10 fail-closed): latches switch_machine_lock_pending + obscurePaper BEFORE policy load, sets lock_apply_failed on error, and VigilNotifySessionOpenedHandler fails closed without swallowing', async () => {
        activeHarness = createSwitchHarness();
        const { examControl, db, tid, tdoc, setPolicyLoader } = activeHarness;
        const at0955 = new Date('2026-12-28T01:55:00.000Z');
        const ext1020 = new Date('2026-12-28T02:20:00.000Z');

        // Seed prior confirmed lock on ep_12 (so pre-switch state had obscurePaper=false, clientConfirmed=true)
        db.collection('contest.examControls').docs.push({
            _id: new ObjectId(),
            domainId: 'system',
            tid,
            uid: 1001,
            firstEnteredAt: new Date('2026-12-28T01:00:00.000Z'),
            paused: false,
            pausedAt: null,
            pausedBy: null,
            controlVersion: 2,
            lastMachineId: 'ep_12',
            networkWait: {
                waiting: false,
                reason: 'none',
                obscurePaper: false,
                confirmedLockUntil: ext1020,
                endpointId: 'ep_12',
            },
            networkWindow: {
                activityId: activeHarness.executionDoc.activityId,
                eventId: activeHarness.executionDoc.eventId.toHexString(),
                executionId: activeHarness.executionDoc._id.toHexString(),
                endpointId: 'ep_12',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                baseHardEndAt: new Date('2026-12-28T02:00:00.000Z'),
                desiredHardEndAt: ext1020,
                confirmedLockUntil: ext1020,
                executionStatus: 'applied',
                clientConfirmed: true,
                lastCommandId: 'cmd-ep12-1',
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                projectionRevision: 2,
                updatedAt: new Date('2026-12-28T01:50:00.000Z'),
            },
            updatedAt: new Date('2026-12-28T01:50:00.000Z'),
            updatedBy: 10,
        });

        let waitObservedDuringPolicyLoad: ReturnType<typeof examControl.computeEffectiveNetworkWait> | null = null;
        setPolicyLoader(async () => {
            const duringCtrl = await examControl.getParticipantControl('system', tid, 1001);
            waitObservedDuringPolicyLoad = examControl.computeEffectiveNetworkWait(duringCtrl, ext1020, at0955);
            throw new Error('frozen_policy_corrupted');
        });

        await assert.rejects(
            () => examControl.reconcileStudentMachineSwitchNetworkLock({
                domainId: 'system',
                tid,
                tdoc,
                uid: 1001,
                sessionId: 'ses-spare-fail',
                newMachineId: 'ep_spare_ok',
                previousMachineIds: ['ep_12'],
                now: at0955,
            }),
            /frozen_policy_corrupted/,
        );

        // BEFORE policy load threw, Step 1 MUST already have latched switch_machine_lock_pending + obscurePaper!
        assert.ok(waitObservedDuringPolicyLoad);
        assert.equal((waitObservedDuringPolicyLoad as { waiting: boolean }).waiting, true);
        assert.equal((waitObservedDuringPolicyLoad as { obscurePaper: boolean }).obscurePaper, true);
        assert.equal((waitObservedDuringPolicyLoad as { reason: string }).reason, 'switch_machine_lock_pending');

        // AFTER policy load threw, DB MUST persist fail-closed lock_apply_failed + obscurePaper=true (never stale ep_12 clientConfirmed=true)!
        const afterFailCtrl = await examControl.getParticipantControl('system', tid, 1001);
        const waitAfterFail = examControl.computeEffectiveNetworkWait(afterFailCtrl, ext1020, at0955);
        assert.equal(waitAfterFail.waiting, true);
        assert.equal(waitAfterFail.obscurePaper, true);
        assert.equal(waitAfterFail.reason, 'lock_apply_failed');
        assert.equal(waitAfterFail.endpointId, 'ep_spare_ok');

        // Now verify VigilNotifySessionOpenedHandler itself NEVER swallows contestModel.get or reconcile failures!
        const Module = require('module');
        const framework = require('@hydrooj/framework');
        const origLoad = Module._load;
        const origHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro?: unknown }).Hydro = {
            model: { vigilguard: { invalidateLockoutCache: () => undefined } },
            module: { hash: {} },
            ui: {},
        };
        const vigilIntegrationPath = require.resolve('../src/handler/vigil-integration.ts');
        const savedIntegration = require.cache[vigilIntegrationPath];
        delete require.cache[vigilIntegrationPath];
        let contestGetCalls = 0;
        let failContestGetOnCall = 2;
        let reconcileShouldFail = false;
        let sessionActivatedCount = 0;
        const routes = new Map<string, any>();

        class MockHandler {
            domain: Record<string, unknown> = { _id: 'system' };
            response: { status: number; body: unknown } = { status: 200, body: null };
            request: Record<string, unknown> = { ip: '127.0.0.1', headers: {}, body: {}, query: {} };
            user: Record<string, unknown> = { _id: 0 };
        }

        Module._load = function patchedLoad(request: string, parent: NodeModule | null, isMain: boolean) {
            if (parent?.filename === vigilIntegrationPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: MockHandler,
                        OplogModel: { log: async () => undefined },
                        UserModel: { coll: { updateOne: async () => undefined } },
                        DomainModel: {},
                        PRIV: { PRIV_EDIT_SYSTEM: 42, PRIV_USER_PROFILE: 1 },
                        requireServiceToken: () => undefined,
                    };
                }
                if (request === '../service/db') return { __esModule: true, default: db };
                if (request === '../model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            find: () => ({ toArray: async () => [tdoc] }),
                            findOne: async () => tdoc,
                        },
                    };
                }
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent: () => undefined,
                        usesAcmScoring: () => false,
                        get: async () => {
                            contestGetCalls += 1;
                            if (failContestGetOnCall > 0 && contestGetCalls === failContestGetOnCall) {
                                throw new Error('contest_db_timeout');
                            }
                            return tdoc;
                        },
                        getParticipationMode: () => 'individual',
                        isTeamBatchFinalizationPending: () => false,
                        isClientRequired: () => true,
                        isClientFinished: () => false,
                        getStatus: async () => null,
                    };
                }
                if (request === '../model/contest-team') return {};
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({ lookupStudent: async () => ({ found: false }) }) };
                }
                if (request === '../lib/vigil-integration-attendance') {
                    return { ensureVigilContestParticipation: async () => undefined };
                }
                if (request === '../lib/exam-load') {
                    return { logExamLaunch: () => undefined };
                }
                if (request === '../model/exam-network-execution') {
                    return { ExamNetworkExecutionError: Error, examNetworkExecutionService: {} };
                }
                if (request === '../service/vigil-bridge') {
                    return {};
                }
                if (request === '../model/exam-control') {
                    return {
                        ...examControl,
                        verifyContestSwitchEndpointEligibility: async () => ({
                            eligible: true,
                            networkLockActive: true,
                            isSpare: true,
                            event: { _id: activeHarness!.eventId },
                            execution: activeHarness!.executionDoc,
                        }),
                        reconcileStudentMachineSwitchNetworkLock: async (args: Parameters<typeof examControl.reconcileStudentMachineSwitchNetworkLock>[0]) => {
                            if (reconcileShouldFail) throw new Error('policy_store_down');
                            return examControl.reconcileStudentMachineSwitchNetworkLock(args);
                        },
                    };
                }
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
            }
            return origLoad.call(this, request, parent, isMain);
        };

        try {
            const integration = require(vigilIntegrationPath) as typeof import('../src/handler/vigil-integration');
            await integration.apply({
                Route: (name: string, _path: string, handler: unknown) => routes.set(name, handler),
            } as never);
            const NotifyHandler = routes.get('vigil_notify_session_opened');
            assert.ok(NotifyHandler);

            const makeHandler = () => {
                const inst = Object.create(NotifyHandler.prototype);
                inst.domain = { _id: 'system' };
                inst.response = { status: 200, body: null };
                inst.request = { ip: '127.0.0.1' };
                inst.user = { _id: 0 };
                return inst;
            };

            // Intercept vigil.client_sessions writes to confirm sessionActivatedCount
            const sessionsColl = db.collection('vigil.client_sessions');
            const origUpdateOne = sessionsColl.updateOne.bind(sessionsColl);
            sessionsColl.updateOne = async (filter, update, options) => {
                sessionActivatedCount += 1;
                return origUpdateOne(filter, update, options);
            };

            // Case 1: contestModel.get fails on an active-network-lock contest -> fail closed 503 BEFORE activating session!
            const h1 = makeHandler();
            await h1.post({
                domainId: 'system',
                sessionId: 'ses-fail-1',
                ojUserId: 1001,
                tid: tid.toHexString(),
                machineId: 'ep_spare_ok',
                clientProtocolVersion: 2,
                clientVersion: '1.0.0',
            });
            assert.equal(h1.response.status, 503);
            assert.notEqual((h1.response.body as { ok?: boolean })?.ok, true);
            assert.equal(sessionActivatedCount, 0);

            // Case 1b (XSVC-04): frozen policy load fails -> fail closed 503 BEFORE activating session; M1 stays active!
            failContestGetOnCall = 0;
            const h1b = makeHandler();
            await h1b.post({
                domainId: 'system',
                sessionId: 'ses-fail-policy',
                ojUserId: 1001,
                tid: tid.toHexString(),
                machineId: 'ep_spare_ok',
                clientProtocolVersion: 2,
                clientVersion: '1.0.0',
            });
            assert.equal(h1b.response.status, 503);
            assert.equal((h1b.response.body as { error?: string })?.error, 'exam_network_lock_unavailable');
            assert.equal(sessionActivatedCount, 0);
            const m1AfterPolicyFail = await sessionsColl.findOne({ vigilSessionId: 'ses-ep12' });
            assert.equal(m1AfterPolicyFail?.active, true);

            // Case 2: policy load succeeds, session activates, then reconcile throws -> fail closed 503 + DB obscured + M1 session restored!
            setPolicyLoader(async () => ({ policy: { hosts: ['oj.example.edu'], ips: ['10.0.0.10'], ports: [443] } }));
            reconcileShouldFail = true;
            await db.collection('contest.examControls').updateOne(
                { domainId: 'system', tid, uid: 1001 },
                { $set: { networkWait: { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: ext1020, endpointId: 'ep_12' } } },
            );
            const h2 = makeHandler();
            await h2.post({
                domainId: 'system',
                sessionId: 'ses-fail-2',
                ojUserId: 1001,
                tid: tid.toHexString(),
                machineId: 'ep_spare_ok',
                clientProtocolVersion: 2,
                clientVersion: '1.0.0',
            });
            assert.equal(h2.response.status, 503);
            assert.equal((h2.response.body as { error?: string })?.error, 'exam_network_lock_reconcile_failed');
            assert.notEqual((h2.response.body as { ok?: boolean })?.ok, true);
            assert.equal(await sessionsColl.findOne({ vigilSessionId: 'ses-fail-2' }), null);
            const m1Restored = await sessionsColl.findOne({ vigilSessionId: 'ses-ep12' });
            assert.equal(m1Restored?.active, true);
            const latchedCtrl = await examControl.getParticipantControl('system', tid, 1001);
            const latchedWait = examControl.computeEffectiveNetworkWait(latchedCtrl, ext1020, at0955);
            assert.equal(latchedWait.waiting, true);
            assert.equal(latchedWait.obscurePaper, true);
            assert.equal(latchedWait.reason, 'lock_apply_failed');
        } finally {
            Module._load = origLoad;
            (global as unknown as { Hydro?: unknown }).Hydro = origHydro;
            if (savedIntegration) require.cache[vigilIntegrationPath] = savedIntegration;
            else delete require.cache[vigilIntegrationPath];
        }
    });
});
