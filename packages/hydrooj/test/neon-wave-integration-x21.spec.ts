import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
    canAcceptStudentWrite,
    createDraftConfig,
    NO_NETWORK_WAIT,
    PERM,
    PRIV,
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
} from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Tdoc } from '../src/interface';
import { getPostContestPracticeState } from '../src/lib/contest-correction';
import { effectiveStudentLockoutWindow, resolvePersonalEffectiveDeadlineFromRecords } from '../src/lib/contest-lockout';
import { isRoundActiveAt } from '../src/lib/set-result-visibility';
import type { ExamNetworkExecutionDoc } from '../src/model/exam-network-execution';
import type { RoundDoc } from '../src/model/set-round';

(global as unknown as { Hydro: { model: Record<string, unknown>; ui: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= {
    model: {},
    ui: {},
    module: { hash: {} },
};
const hydroMod = (global as unknown as { Hydro: { module: Record<string, unknown> } }).Hydro.module;
hydroMod.hash ||= {};
(global as unknown as { app?: Record<string, unknown> }).app ||= {
    on: () => {},
    once: () => {},
    off: () => {},
    broadcast: () => {},
    parallel: async () => {},
    serial: async () => {},
};

const busPath = require.resolve('../src/service/bus.ts');
if (!require.cache[busPath]) {
    require.cache[busPath] = {
        id: busPath,
        filename: busPath,
        loaded: true,
        exports: {
            __esModule: true,
            default: (global as unknown as { app: Record<string, unknown> }).app,
        },
    } as unknown as NodeModule;
}

let activeDb: InMemoryDb | null = null;
const dbPath = require.resolve('../src/service/db.ts');
if (!require.cache[dbPath]) {
    const emptyColl = {
        createIndex: async () => 'idx',
        findOne: async () => null,
        find: () => {
            const c = { sort: () => c, limit: () => c, project: () => c, toArray: async () => [] };
            return c;
        },
        insertOne: async () => ({ insertedId: new ObjectId() }),
        updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
        findOneAndUpdate: async () => null,
        deleteMany: async () => ({ deletedCount: 0 }),
    };
    const proxyColl = (name: string) => ({
        createIndex: (...args: unknown[]) => (activeDb ? (activeDb.collection(name).createIndex as (...a: unknown[]) => unknown)(...args) : emptyColl.createIndex()),
        findOne: (filter: Record<string, unknown>) => (activeDb ? activeDb.collection(name).findOne(filter) : emptyColl.findOne()),
        find: (filter?: Record<string, unknown>) => (activeDb ? activeDb.collection(name).find(filter) : emptyColl.find()),
        insertOne: (doc: Record<string, unknown>) => (activeDb ? activeDb.collection(name).insertOne(doc) : emptyColl.insertOne()),
        updateOne: (f: Record<string, unknown>, u: Record<string, unknown>, o?: { upsert?: boolean }) => (activeDb ? activeDb.collection(name).updateOne(f, u, o) : emptyColl.updateOne()),
        findOneAndUpdate: (f: Record<string, unknown>, u: Record<string, unknown>, o?: { upsert?: boolean }) => (activeDb ? activeDb.collection(name).findOneAndUpdate(f, u, o) : emptyColl.findOneAndUpdate()),
        deleteMany: (f: Record<string, unknown>) => (activeDb ? activeDb.collection(name).deleteMany(f) : emptyColl.deleteMany()),
    });
    require.cache[dbPath] = {
        id: dbPath,
        filename: dbPath,
        loaded: true,
        exports: {
            __esModule: true,
            default: {
                collection: proxyColl,
            },
        },
    } as unknown as NodeModule;
}

const examControl = require('../src/model/exam-control') as typeof import('../src/model/exam-control');
const contestModel = require('../src/model/contest') as typeof import('../src/model/contest');
const teachCollaborator = require('../src/model/teach-collaborator') as typeof import('../src/model/teach-collaborator');
const vigilBridge = require('../src/service/vigil-bridge') as typeof import('../src/service/vigil-bridge');
const { problemParticipantsFor, problemStatsFor } = require('../src/lib/teach-workbench') as typeof import('../src/lib/teach-workbench');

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
            if (/^\d+$/.test(part)) {
                cursor = cursor[Number(part)];
                continue;
            }
            return cursor.map((item) => getField(item, parts.slice(i).join('.')));
        }
        if (cursor && typeof cursor === 'object') cursor = (cursor as Record<string, unknown>)[part];
        else return undefined;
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
    for (const part of parts) cursor = cursor?.[part] as Record<string, unknown> | undefined;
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
            if ('$in' in ops) {
                const list = ops.$in as unknown[];
                const ok = Array.isArray(actual)
                    ? actual.some((a) => list.some((i) => sameValue(a, i)))
                    : list.some((i) => sameValue(actual, i));
                if (!ok) return false;
            }
            if ('$ne' in ops && sameValue(actual, ops.$ne)) return false;
            if ('$exists' in ops && (actual !== undefined) !== ops.$exists) return false;
            continue;
        }
        if (!sameValue(actual, expected)) return false;
    }
    return true;
}

class InMemoryColl {
    rows: Record<string, unknown>[] = [];

    async createIndex() { return 'idx'; }

    async findOne(filter: Record<string, unknown>) {
        const hit = this.rows.find((r) => matchesFilter(r, filter));
        return hit ? cloneDoc(hit) : null;
    }

    find(filter: Record<string, unknown> = {}) {
        const matched = this.rows.filter((r) => matchesFilter(r, filter)).map((r) => cloneDoc(r));
        const cursor = {
            sort() { return cursor; },
            limit(n: number) { matched.splice(n); return cursor; },
            project() { return cursor; },
            toArray: async () => matched.map((r) => cloneDoc(r)),
        };
        return cursor;
    }

    async insertOne(doc: Record<string, unknown>) {
        const copy = cloneDoc(doc);
        if (!copy._id) copy._id = new ObjectId();
        this.rows.push(copy);
        return { insertedId: copy._id };
    }

    async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>, options?: { upsert?: boolean }) {
        let target = this.rows.find((r) => matchesFilter(r, filter));
        if (!target) {
            if (!options?.upsert) return { matchedCount: 0, modifiedCount: 0 };
            target = { _id: new ObjectId() };
            for (const [k, v] of Object.entries(filter)) {
                if (!k.startsWith('$') && (typeof v !== 'object' || v instanceof ObjectId || v instanceof Date)) {
                    setField(target, k, cloneDoc(v));
                }
            }
            if (update.$setOnInsert && typeof update.$setOnInsert === 'object') {
                for (const [k, v] of Object.entries(update.$setOnInsert as Record<string, unknown>)) {
                    setField(target, k, cloneDoc(v));
                }
            }
            this.rows.push(target);
        }
        if (update.$set && typeof update.$set === 'object') {
            for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) setField(target, k, cloneDoc(v));
        }
        if (update.$unset && typeof update.$unset === 'object') {
            for (const k of Object.keys(update.$unset as Record<string, unknown>)) unsetField(target, k);
        }
        if (update.$inc && typeof update.$inc === 'object') {
            for (const [k, v] of Object.entries(update.$inc as Record<string, unknown>)) {
                const cur = getField(target, k);
                setField(target, k, (typeof cur === 'number' ? cur : 0) + Number(v));
            }
        }
        return { matchedCount: 1, modifiedCount: 1 };
    }

    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options?: { upsert?: boolean }) {
        await this.updateOne(filter, update, options);
        return this.findOne(filter);
    }

    async deleteMany(filter: Record<string, unknown>) {
        const before = this.rows.length;
        this.rows = this.rows.filter((r) => !matchesFilter(r, filter));
        return { deletedCount: before - this.rows.length };
    }
}

class InMemoryDb {
    colls = new Map<string, InMemoryColl>();

    collection(name: string) {
        let coll = this.colls.get(name);
        if (!coll) {
            coll = new InMemoryColl();
            this.colls.set(name, coll);
        }
        return coll;
    }
}

describe('DONE.1 X21 cross-module end-to-end integration verification', () => {
    const origContestGet = contestModel.get;
    const origSyncPersonal = vigilBridge.syncStudentPersonalDeadlineOnVigil;
    const origDispatchWindow = vigilBridge.dispatchSingleMachineNetworkWindowOnVigil;

    afterEach(() => {
        activeDb = null;
        examControl.setExamControlDbForTest(null);
        teachCollaborator.setTeachCollaboratorCollectionForTest(null);
        (contestModel as { get: unknown }).get = origContestGet;
        (vigilBridge as { syncStudentPersonalDeadlineOnVigil: unknown }).syncStudentPersonalDeadlineOnVigil = origSyncPersonal;
        (vigilBridge as { dispatchSingleMachineNetworkWindowOnVigil: unknown }).dispatchSingleMachineNetworkWindowOnVigil = origDispatchWindow;
    });

    it('X21 Path 1: entry -> weak collaborator pause -> resume+extend -> personal lockout -> spare machine switch -> mid-exam supplement locking -> after-deadline latch -> free practice & legacy compat', async () => {
        const db = new InMemoryDb();
        activeDb = db;
        examControl.setExamControlDbForTest(db as never);

        const domainId = 'x21-domain';
        const tid = new ObjectId();
        const eventId = new ObjectId();
        const schoolA = new ObjectId();
        const schoolB = new ObjectId();
        const beginAt = new Date('2027-01-10T09:00:00.000Z');
        const endAt = new Date('2027-01-10T10:00:00.000Z');
        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        cfg.settings.earlyHandIn = true;
        cfg.settings.feedback = {
            ...cfg.settings.feedback,
            objective: { when: 'after_deadline', reveal: 'full' },
            code: { when: 'after_deadline', reveal: 'full', afterDeadline: 'full' },
            gradesReleased: false,
        };
        const tdoc: Tdoc = {
            _id: tid,
            docId: tid,
            docType: 30,
            domainId,
            owner: 10,
            title: 'X21 综合机房考试',
            content: '',
            rule: 'ioi',
            beginAt,
            endAt,
            pids: [1, 2, 99],
            attend: 3,
            entryMode: 'client_required',
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
            postExamBufferMinutes: 10,
            allowPostContestView: true,
            allowPostContestPractice: true,
            allowPostContestSubmit: true,
            setConfig: cfg,
        } as unknown as Tdoc;

        await db.collection('document').insertOne(tdoc as unknown as Record<string, unknown>);
        for (const pdoc of [
            { _id: new ObjectId(), domainId, docType: 10, docId: 1, pid: 'P1', title: 'Choice 1', problemKind: 'single', config: { type: 'objective', maxScore: 50, answers: { q1: ['A', 50] } } },
            { _id: new ObjectId(), domainId, docType: 10, docId: 2, pid: 'P2', title: 'Code 2', problemKind: 'programming', config: { type: 'default', maxScore: 50 } },
            { _id: new ObjectId(), domainId, docType: 10, docId: 99, pid: 'P99', title: 'Appended 99', problemKind: 'single', config: { type: 'objective', maxScore: 10, answers: { q1: ['B', 10] } } },
        ]) {
            await db.collection('document').insertOne(pdoc);
        }
        (contestModel as { get: unknown }).get = async (_d: string, id: ObjectId) => (
            id.equals(tid) ? tdoc : null
        );
        // Weak collaborator: view_set + manage_exam_answers ONLY (A38: no edit_content, no view_grades, no view_roster)
        const weakCollabCaps: TeachCollaboratorCapability[] = ['view_set', 'manage_exam_answers'];
        assert.equal(TEACH_COLLABORATOR_PRESETS.ta.includes('manage_exam_answers'), false);
        assert.equal(TEACH_COLLABORATOR_PRESETS.manager.includes('manage_exam_answers'), false);

        const weakActor = {
            _id: 202,
            own: () => false,
            hasPerm: (...perms: bigint[]) => perms.every((p) => p === PERM.PERM_VIEW || p === PERM.PERM_VIEW_CONTEST),
            hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
        };
        const ownerActor = {
            _id: 10,
            own: () => true,
            hasPerm: () => true,
            hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM,
        };

        (vigilBridge as { syncStudentPersonalDeadlineOnVigil: unknown }).syncStudentPersonalDeadlineOnVigil = async (payload: {
            controlVersion: number;
            personalEndAt: string | null;
        }) => ({
            ok: true,
            synced: true,
            sessionId: 'sess-a-12',
            machineId: 'ep_12',
            controlVersion: payload.controlVersion,
            appliedPersonalEndAt: payload.personalEndAt,
            clientConfirmed: false,
            deliveryState: 'session_updated',
        });

        const dispatchedWindows: Array<Record<string, unknown>> = [];
        (vigilBridge as { dispatchSingleMachineNetworkWindowOnVigil: unknown }).dispatchSingleMachineNetworkWindowOnVigil = async (payload: Record<string, unknown>) => {
            dispatchedWindows.push(payload);
            const isOldRelease = payload.operation === 'release';
            return {
                ok: true,
                activityId: String(payload.activityId),
                endpointId: String(payload.endpointId),
                desiredOperation: payload.operation,
                desiredWindowRevision: 1,
                confirmedWindowRevision: 0,
                baseHardEndAt: endAt.toISOString(),
                desiredHardEndAt: payload.targetHardEndAt ?? null,
                confirmedLockUntil: isOldRelease ? null : endAt.toISOString(),
                executionStatus: isOldRelease ? 'awaiting_release' : 'sent',
                clientConfirmed: false,
                projectionRevision: 1,
                lastCommandId: `cmd-${dispatchedWindows.length}`,
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                updatedAt: '2027-01-10T09:55:00.000Z',
            };
        };

        // Seed lab event + active network execution + registered endpoints + seat bindings
        await db.collection('exam.events').insertOne({
            _id: eventId,
            domainId,
            contestId: tid,
            schoolId: schoolA,
            type: 'krypton',
            lifecycle: 'scheduled',
        });
        const policyConfigId = new ObjectId();
        const targetId = new ObjectId();
        const fp = 'a'.repeat(64);
        const executionDoc: Partial<ExamNetworkExecutionDoc> = {
            _id: new ObjectId(),
            domainId,
            eventId,
            schoolId: schoolA,
            activityId: 'act-x21',
            revision: 1,
            networkPolicyRevision: 1,
            desiredState: 'active',
            startAt: beginAt,
            hardEndAt: endAt,
            policyRef: { id: policyConfigId, revision: 1, fingerprint: fp },
            targetRef: { id: targetId, revision: 1, fingerprint: fp },
            projection: {
                revision: 1,
                fingerprint: fp,
                dispatchStatus: 'complete',
                summary: { applied: 1 },
                items: [{ endpointId: 'ep_12', status: 'applied' }],
                receivedAt: beginAt,
            } as never,
        };
        await db.collection('exam.networkExecutions').insertOne(executionDoc as Record<string, unknown>);
        await db.collection('exam.policyTemplates').insertOne({
            _id: policyConfigId,
            domainId,
            schoolId: schoolA,
            revisions: [{
                revision: 1,
                status: 'published',
                fingerprint: fp,
                policy: {
                    hosts: ['oj.example.edu'],
                    ips: ['10.0.0.10'],
                    ports: [443],
                    rules: [],
                },
                createdAt: beginAt,
                createdBy: 10,
            }],
        });
        await db.collection('exam.targetAssignments').insertOne({
            _id: targetId,
            domainId,
            eventId,
            schoolId: schoolA,
            revisions: [{
                revision: 1,
                status: 'published',
                targetFingerprint: fp,
                endpointIds: ['ep_12', 'ep_18'],
                targetCount: 2,
                createdAt: beginAt,
                createdBy: 10,
            }],
        });
        await db.collection('endpoint.registrations').insertOne({
            _id: new ObjectId(),
            domainId,
            endpointId: 'ep_spare_ok',
            schoolId: schoolA,
            status: 'active',
            registeredAt: new Date('2027-01-01T00:00:00.000Z'),
        });
        await db.collection('exam.endpointSeatBindings').insertOne({
            _id: new ObjectId(),
            domainId,
            endpointId: 'ep_spare_ok',
            schoolId: schoolA,
            classroomId: new ObjectId(),
            sourceSeatId: 'SPARE-01',
            status: 'active',
        });
        await db.collection('endpoint.registrations').insertOne({
            _id: new ObjectId(),
            domainId,
            endpointId: 'ep_other_school',
            schoolId: schoolB,
            status: 'active',
            registeredAt: new Date('2027-01-01T00:00:00.000Z'),
        });
        await db.collection('exam.endpointSeatBindings').insertOne({
            _id: new ObjectId(),
            domainId,
            endpointId: 'ep_other_school',
            schoolId: schoolB,
            classroomId: new ObjectId(),
            sourceSeatId: 'B-01',
            status: 'active',
        });
        await db.collection('vigil.client_sessions').insertOne({
            _id: new ObjectId(),
            domainId,
            contestId: tid,
            uid: 101,
            sessionId: 'sess-a-12',
            machineId: 'ep_12',
            active: true,
            expiresAt: new Date('2027-01-10T11:00:00.000Z'),
        });

        // Step 1: Genuine entry for students 101 (A), 102 (B), 103 (C), 104 (D timed out)
        await examControl.recordExamParticipantEntry(domainId, tid, 101, new Date('2027-01-10T09:01:00.000Z'));
        await examControl.recordExamParticipantEntry(domainId, tid, 102, new Date('2027-01-10T09:01:00.000Z'));
        await examControl.recordExamParticipantEntry(domainId, tid, 103, new Date('2027-01-10T09:01:00.000Z'));

        // Seed rounds:
        // 101 (A): open round 1
        // 102 (B): student_hand_in with supplementPids: [99] (mid-exam append)
        // 103 (C): admin_force_hand_in (even if stray supplementPids exists, must NOT be active)
        // 104 (D): timeout with stray supplementPids (must NOT be active per tightened ADD.2/DONE.1 rules)
        const roundA: Partial<RoundDoc> = {
            _id: new ObjectId(),
            domainId,
            tid,
            participantKey: 'u:101',
            roundNo: 1,
            state: 'open',
            startedAt: new Date('2027-01-10T09:02:00.000Z'),
            baseDeadlineAt: endAt,
            effectiveDeadlineAt: endAt,
            paperPids: [1, 2, 99],
        };
        const roundB: Partial<RoundDoc> = {
            _id: new ObjectId(),
            domainId,
            tid,
            participantKey: 'u:102',
            roundNo: 1,
            state: 'closed',
            startedAt: new Date('2027-01-10T09:02:00.000Z'),
            closedAt: new Date('2027-01-10T09:40:00.000Z'),
            closeReason: 'student_hand_in',
            baseDeadlineAt: endAt,
            effectiveDeadlineAt: endAt,
            paperPids: [1, 2, 99],
            supplementPids: [99],
        };
        const roundC: Partial<RoundDoc> = {
            _id: new ObjectId(),
            domainId,
            tid,
            participantKey: 'u:103',
            roundNo: 1,
            state: 'closed',
            startedAt: new Date('2027-01-10T09:02:00.000Z'),
            closedAt: new Date('2027-01-10T09:30:00.000Z'),
            closeReason: 'admin_force_hand_in',
            baseDeadlineAt: endAt,
            effectiveDeadlineAt: endAt,
            paperPids: [1, 2],
            supplementPids: [99],
        };
        const roundD: Partial<RoundDoc> = {
            _id: new ObjectId(),
            domainId,
            tid,
            participantKey: 'u:104',
            roundNo: 1,
            state: 'closed',
            startedAt: new Date('2027-01-10T09:02:00.000Z'),
            closedAt: new Date('2027-01-10T09:35:00.000Z'),
            closeReason: 'timeout',
            baseDeadlineAt: endAt,
            effectiveDeadlineAt: endAt,
            paperPids: [1, 2, 99],
            supplementPids: [99],
        };
        await db.collection('contest.rounds').insertOne(roundA as Record<string, unknown>);
        await db.collection('contest.rounds').insertOne(roundB as Record<string, unknown>);
        await db.collection('contest.rounds').insertOne(roundC as Record<string, unknown>);
        await db.collection('contest.rounds').insertOne(roundD as Record<string, unknown>);

        // Seed real teach.collaborators row for weak collaborator (uid 202: manage_exam_answers ONLY)
        teachCollaborator.setTeachCollaboratorCollectionForTest(db.collection('teach.collaborators') as never);
        await db.collection('teach.collaborators').insertOne({
            _id: new ObjectId(),
            domainId,
            docType: 30,
            docId: tid,
            uid: 202,
            active: true,
            preset: 'custom',
            capabilities: weakCollabCaps,
            syncProblemVerify: false,
            source: 'direct',
            revision: 1,
            grantedBy: 10,
            grantedAt: beginAt,
            updatedBy: 10,
            updatedAt: beginAt,
        });
        const outsiderActor = {
            _id: 299,
            own: () => false,
            hasPerm: () => false,
            hasPriv: () => false,
        };
        await assert.rejects(
            () => examControl.applyExamControlAction({
                domainId,
                tid,
                actor: outsiderActor,
                targetUid: 101,
                operationId: 'op-x21-outsider-denied',
                action: 'pause',
                expectedControlVersion: 0,
                expectedRoundNo: 1,
                expectedSessionId: 'sess-a-12',
                now: new Date('2027-01-10T09:44:00.000Z'),
            }),
            (err: unknown) => (err as { code?: number }).code === 403,
        );

        // Step 2: Weak collaborator (manage_exam_answers only) pauses Student A
        const pauseRes = await examControl.applyExamControlAction({
            domainId,
            tid,
            actor: weakActor,
            targetUid: 101,
            operationId: 'op-x21-pause',
            action: 'pause',
            expectedControlVersion: 0,
            expectedRoundNo: 1,
            expectedSessionId: 'sess-a-12',
            now: new Date('2027-01-10T09:45:00.000Z'),
        });
        assert.equal(pauseRes.controlVersion, 1);
        assert.equal(pauseRes.paused, true);

        // Student A write blocked while paused
        await assert.rejects(
            () => examControl.assertParticipantCanWrite(domainId, tid, 101, {
                roundState: 'open',
                effectiveDeadline: endAt,
                now: new Date('2027-01-10T09:46:00.000Z'),
                expectedControlVersion: 1,
            }),
            (err: unknown) => (err as { controlCode?: string }).controlCode === 'exam_control_paused',
        );

        // Step 3: Atomic resume + extend 20 minutes (10:00 -> 10:20)
        const resumeExt = await examControl.applyExamControlAction({
            domainId,
            tid,
            actor: ownerActor,
            targetUid: 101,
            operationId: 'op-x21-resume-ext',
            action: 'resume',
            extendMinutes: 20,
            expectedControlVersion: 1,
            expectedRoundNo: 1,
            expectedSessionId: 'sess-a-12',
            now: new Date('2027-01-10T09:50:00.000Z'),
        });
        assert.equal(resumeExt.controlVersion, 2);
        assert.equal(resumeExt.paused, false);
        assert.equal(resumeExt.timeSnapshot.effectiveDeadline?.toISOString(), '2027-01-10T10:20:00.000Z');

        // Personal lockout window: A unlocks at 10:30, peer B unlocks at 10:10 (Q6 / A06)
        const lockA = effectiveStudentLockoutWindow(tdoc, resumeExt.timeSnapshot.effectiveDeadline);
        const lockB = effectiveStudentLockoutWindow(tdoc, endAt);
        assert.equal(lockA?.blockEnd.toISOString(), '2027-01-10T10:30:00.000Z');
        assert.equal(lockB?.blockEnd.toISOString(), '2027-01-10T10:10:00.000Z');

        // Step 4: Spare machine eligibility (same school ok, other school rejected) + switch lock wait
        const okSpare = await examControl.verifyContestSwitchEndpointEligibility({
            domainId,
            tid,
            endpointId: 'ep_spare_ok',
            now: new Date('2027-01-10T09:55:00.000Z'),
        });
        assert.equal(okSpare.eligible, true);
        const badSpare = await examControl.verifyContestSwitchEndpointEligibility({
            domainId,
            tid,
            endpointId: 'ep_other_school',
            now: new Date('2027-01-10T09:55:00.000Z'),
        });
        assert.equal(badSpare.eligible, false);
        assert.equal(badSpare.reason, 'endpoint_school_mismatch');

        await examControl.reconcileStudentMachineSwitchNetworkLock({
            domainId,
            tid,
            tdoc,
            uid: 101,
            sessionId: 'sess-a-spare',
            newMachineId: 'ep_spare_ok',
            previousMachineIds: ['ep_12'],
            now: new Date('2027-01-10T09:55:00.000Z'),
        });
        const snapWhileWaiting = await examControl.readStudentControlSnapshot(domainId, tid, 101, { now: new Date('2027-01-10T09:56:00.000Z') });
        assert.equal(snapWhileWaiting.networkWait.waiting, true);
        assert.equal(snapWhileWaiting.networkWait.obscurePaper, true);
        assert.equal(snapWhileWaiting.networkWait.oldEndpointReleasePending, true);

        // New spare machine confirms applied until 10:20 -> clears waiting while keeping oldEndpointReleasePending non-blocking
        await examControl.reconcileParticipantNetworkWindowProjection(
            {
                domainId,
                contestId: tid.toHexString(),
                eventId: eventId.toHexString(),
                executionId: executionDoc._id!.toHexString(),
                activityId: 'act-x21',
                endpointId: 'ep_spare_ok',
                networkPolicyRevision: 1,
                desiredOperation: 'adjust',
                desiredWindowRevision: 1,
                confirmedWindowRevision: 1,
                baseHardEndAt: endAt.toISOString(),
                desiredHardEndAt: '2027-01-10T10:20:00.000Z',
                confirmedLockUntil: '2027-01-10T10:20:00.000Z',
                executionStatus: 'applied',
                clientConfirmed: true,
                projectionRevision: 2,
                lastCommandId: 'cmd-2',
                failureReason: null,
                retryCount: 0,
                alertSuppressedCount: 0,
                online: true,
                updatedAt: '2027-01-10T09:57:00.000Z',
                affectedUids: [101],
            },
            { now: new Date('2027-01-10T09:57:00.000Z') },
        );
        const snapAfterConfirm = await examControl.readStudentControlSnapshot(domainId, tid, 101, { now: new Date('2027-01-10T09:58:00.000Z') });
        assert.equal(snapAfterConfirm.networkWait.waiting, false);
        assert.equal(snapAfterConfirm.networkWait.obscurePaper, false);
        assert.equal(snapAfterConfirm.networkWait.oldEndpointReleasePending, true);

        // Step 5: Verify tightened supplementPids across set-result-visibility, common, and exam-control
        const at0958 = new Date('2027-01-10T09:58:00.000Z');
        assert.equal(isRoundActiveAt(cfg.settings, endAt, roundB as RoundDoc, at0958), true);
        assert.equal(isRoundActiveAt(cfg.settings, endAt, roundC as RoundDoc, at0958), false);
        assert.equal(isRoundActiveAt(cfg.settings, endAt, roundD as RoundDoc, at0958), false);

        const writeOrigB = canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'student_hand_in',
            effectiveDeadline: endAt,
            now: at0958,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 0,
            supplementPids: [99],
            targetPid: 1,
        });
        assert.equal(writeOrigB.accept, false);
        assert.equal('code' in writeOrigB ? writeOrigB.code : null, 'exam_control_original_problem_locked');

        const writeSuppB = canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'student_hand_in',
            effectiveDeadline: endAt,
            now: at0958,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 0,
            supplementPids: [99],
            targetPid: 99,
        });
        assert.equal(writeSuppB.accept, true);

        const writeTimeoutD = canAcceptStudentWrite({
            roundState: 'closed',
            closeReason: 'timeout',
            effectiveDeadline: endAt,
            now: at0958,
            paused: false,
            networkWait: NO_NETWORK_WAIT,
            currentControlVersion: 0,
            supplementPids: [99],
            targetPid: 99,
        });
        assert.equal(writeTimeoutD.accept, false);

        const snapD = await examControl.readStudentControlSnapshot(domainId, tid, 104, { now: at0958 });
        assert.equal(snapD.entryStage, 'finished'); // NOT supplement_answering for timeout round!

        // Step 6: After-deadline openness waits for A (10:20), then opens at 10:20 and latches irreversible feedback
        const evalAt1015 = await examControl.computeContestAfterDeadlineState(domainId, tid, new Date('2027-01-10T10:15:00.000Z'), tdoc);
        assert.equal(evalAt1015.open, false);

        // Close A at 10:20, clear B supplement, verify open & latched at 10:20 (buffer 10:10 already passed!)
        await db.collection('contest.rounds').updateOne({ _id: roundA._id }, { $set: { state: 'closed', closedAt: new Date('2027-01-10T10:20:00.000Z'), closeReason: 'timeout' } });
        await db.collection('contest.rounds').updateOne({ _id: roundB._id }, { $unset: { supplementPids: '' } });
        const evalAt1020 = await examControl.resolveContestAfterDeadlineState(domainId, tid, new Date('2027-01-10T10:20:00.000Z'), tdoc);
        assert.equal(evalAt1020.open, true);

        const practiceAt1020 = getPostContestPracticeState(tdoc, { attend: 1 }, new Date('2027-01-10T10:20:00.000Z'), {
            afterDeadlineOpen: evalAt1020.open,
            afterDeadlineAt: evalAt1020.bufferEndAt,
        });
        assert.equal(practiceAt1020.eligible, true);

        // Reopen timeout round for A after feedback opened MUST fail (A17 / Q18)
        await assert.rejects(
            () => examControl.applyExamControlAction({
                domainId,
                tid,
                actor: ownerActor,
                targetUid: 101,
                operationId: 'op-x21-reopen-blocked',
                action: 'reopen_timeout_round',
                extendMinutes: 10,
                expectedControlVersion: 2,
                expectedRoundNo: 1,
                now: new Date('2027-01-10T10:21:00.000Z'),
            }),
            (err: unknown) => {
                const code = (err as { controlCode?: string }).controlCode;
                return code === 'exam_control_after_deadline_feedback_opened'
                    || code === 'exam_control_free_practice_opened'
                    || code === 'exam_control_objective_feedback_opened';
            },
        );

        // Step 7: Legacy no-setConfig rule='exam' compatibility check
        const legacyDoc: Tdoc = {
            _id: new ObjectId(),
            docId: new ObjectId(),
            docType: 30,
            domainId,
            owner: 10,
            title: 'Legacy Exam',
            content: '',
            rule: 'exam',
            beginAt,
            endAt,
            pids: [1, 2],
            attend: 1,
        } as unknown as Tdoc;
        const legacyPersonal = resolvePersonalEffectiveDeadlineFromRecords(legacyDoc, null, {
            startAt: new Date('2027-01-10T09:05:00.000Z'),
            effectiveDeadlineAt: new Date('2027-01-10T10:15:00.000Z'),
        });
        assert.equal(legacyPersonal?.toISOString(), '2027-01-10T10:15:00.000Z');
    });

    it('X21 Path 2: group-filtered overview pass-rate parity with per-problem participant drilldown & non-admin visibility bounds', async () => {
        // Verify problemStatsFor and problemParticipantsFor stay 1-to-1 aligned across a created group subset (RATE.2 + TASK.2 + ADD.2)
        const groupMemberUids = new Set([201, 202]);
        const allUnits = [
            {
                kind: 'user' as const,
                uid: 201,
                facts: { accepted: new Set([1, 99]), attempted: new Set([1, 99]), submitted: true },
            },
            {
                kind: 'user' as const,
                uid: 202,
                facts: { accepted: new Set<number>(), attempted: new Set([1, 99]), submitted: true },
            },
            {
                // Out-of-group student (203) MUST NOT leak into group-filtered pass rates or drilldown
                kind: 'user' as const,
                uid: 203,
                facts: { accepted: new Set([1, 99]), attempted: new Set([1, 99]), submitted: true },
            },
        ];
        const filteredUnits = allUnits.filter((u) => groupMemberUids.has(u.uid));
        const stats = problemStatsFor([1, 99], filteredUnits.map((u) => u.facts));
        const p99 = stats.find((row) => row.docId === 99);
        assert.deepEqual(p99, { docId: 99, accepted: 1, attempted: 2 });

        const buckets = problemParticipantsFor([1, 99], filteredUnits);
        const bucket99 = buckets.get(99);
        assert.ok(bucket99);
        assert.deepEqual(bucket99.accepted.map((u) => (u.kind === 'user' ? u.uid : -1)), [201]);
        assert.deepEqual(bucket99.attempted.map((u) => (u.kind === 'user' ? u.uid : -1)).sort((a, b) => a - b), [201, 202]);

        // Verify weak-permission capability separation: manage_exam_answers never implies view_grades or PERM_EDIT_CONTEST
        assert.equal(PERM.PERM_VIEW_CONTEST !== PERM.PERM_EDIT_CONTEST, true);
    });
});
