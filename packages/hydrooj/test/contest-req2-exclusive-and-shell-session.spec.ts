import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createDraftConfig, PERM, PRIV } from '@hydrooj/common';
import { param as frameworkParam, Types as FrameworkTypes } from '@hydrooj/framework';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import {
    ContestClientRequiredError,
    ContestNotFoundError,
    PermissionError,
    ValidationError,
} from '../src/error';
import type { Tdoc } from '../src/interface';

const host = globalThis as unknown as {
    Hydro?: { model: Record<string, unknown>; module: Record<string, unknown>; ui: Record<string, unknown> };
};
host.Hydro ||= { model: {}, module: {}, ui: {} };

type ModuleLoad = (this: unknown, request: string, parent: NodeJS.Module | undefined, isMain: boolean) => unknown;

function loadIsolated<T>(
    relPath: string,
    intercept: (request: string, parent: NodeJS.Module | undefined) => unknown,
): { mod: T; restore: () => void } {
    const absPath = require.resolve(relPath);
    const saved = require.cache[absPath];
    delete require.cache[absPath];
    const originalLoad = (Module as unknown as { _load: ModuleLoad })._load;
    (Module as unknown as { _load: ModuleLoad })._load = function patchedLoad(request, parent, isMain) {
        const overridden = intercept(request, parent);
        if (overridden !== undefined) return overridden;
        return originalLoad.call(this, request, parent, isMain);
    };
    let mod: T;
    try {
        mod = require(absPath) as T;
    } finally {
        (Module as unknown as { _load: ModuleLoad })._load = originalLoad;
    }
    return {
        mod,
        restore() {
            if (saved) require.cache[absPath] = saved;
            else delete require.cache[absPath];
        },
    };
}

function withCachedStub<T>(relPath: string, exportsObj: unknown, fn: () => Promise<T>): Promise<T> {
    const absPath = require.resolve(relPath);
    const saved = require.cache[absPath];
    require.cache[absPath] = {
        id: absPath,
        filename: absPath,
        loaded: true,
        exports: exportsObj,
    } as unknown as NodeJS.Module;
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            if (saved) require.cache[absPath] = saved;
            else delete require.cache[absPath];
        });
}

function makeStudentUser(uid = 101, perms: bigint[] = [PERM.PERM_ATTEND_CONTEST, PERM.PERM_ATTEND_HOMEWORK]) {
    const permSet = new Set(perms);
    return {
        _id: uid,
        uname: `stu${uid}`,
        group: [] as string[],
        timeZone: 'Asia/Shanghai',
        _problemAclLoaded: true,
        _problemAclDomainId: 'system',
        own: () => false,
        hasPerm: (...required: bigint[]) => required.every((perm) => permSet.has(perm)),
        hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
    };
}

function makePublishedConfig(purpose: 'contest' | 'exam' | 'homework' = 'contest') {
    return {
        ...createDraftConfig(purpose),
        publication: 'published' as const,
    };
}

describe('req2 slice 2: model/contest removes exclusive writes and unsets legacy exclusive', () => {
    function loadContestModel() {
        const docAdds: Array<Record<string, unknown>> = [];
        const docSets: Array<{ $set: Record<string, unknown>; $unset: Record<string, unknown> | undefined }> = [];
        const casUpdates: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
        let storedContest: Record<string, unknown> | null = null;
        const tid = new ObjectId();

        const { mod, restore } = loadIsolated<typeof import('../src/model/contest')>(
            '../src/model/contest.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/model/contest.ts')) return undefined;
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => ({
                                countDocuments: async () => 0,
                                findOne: async () => null,
                                updateMany: async () => ({ modifiedCount: 0 }),
                                ...(name === 'contest.rounds' ? { countDocuments: async () => 0 } : {}),
                            }),
                        },
                    };
                }
                if (request === '../service/bus') {
                    return {
                        __esModule: true,
                        default: {
                            on() {},
                            parallel: async () => [],
                        },
                        parallelAllSettled: async () => [],
                    };
                }
                if (request === '../service/student-directory') {
                    return { studentDirectory: () => ({}) };
                }
                if (request === './document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            findOneAndUpdate: async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
                                casUpdates.push({ filter, update });
                                const next = { ...(storedContest || {}), ...((update.$set as Record<string, unknown>) || {}) };
                                for (const key of Object.keys((update.$unset as Record<string, unknown>) || {})) {
                                    delete next[key];
                                }
                                storedContest = next;
                                return next;
                            },
                        },
                        collStatus: {
                            findOne: async () => null,
                            find: () => ({ toArray: async () => [] }),
                        },
                        add: async (
                            _domainId: string,
                            _content: string,
                            _owner: number,
                            _docType: number,
                            _docId: unknown,
                            _parentType: unknown,
                            _parentId: unknown,
                            args: Record<string, unknown>,
                        ) => {
                            docAdds.push({ ...args });
                            return tid;
                        },
                        get: async () => storedContest,
                        set: async (
                            _domainId: string,
                            _docType: number,
                            _docId: ObjectId,
                            $set: Record<string, unknown>,
                            $unset?: Record<string, unknown>,
                        ) => {
                            docSets.push({ $set: { ...$set }, $unset: $unset ? { ...$unset } : undefined });
                            const next = { ...(storedContest || {}), ...$set };
                            for (const key of Object.keys($unset || {})) delete next[key];
                            storedContest = next;
                            return next;
                        },
                    };
                }
                if (request === './record') {
                    return { __esModule: true, default: { coll: { countDocuments: async () => 0 } } };
                }
                if (request === './oplog') {
                    return { add: async () => undefined };
                }
                if (request === './contest-team-gate') {
                    return {
                        withContestTeamBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn(),
                        withContestTeamReadBoundary: async (_d: string, _t: ObjectId, fn: () => unknown) => fn(),
                    };
                }
                if (
                    request === './message'
                    || request === './problem'
                    || request === './user'
                    || request === './contest-team-status'
                ) {
                    return { __esModule: true, default: {} };
                }
                return undefined;
            },
        );

        return {
            mod,
            restore,
            tid,
            docAdds,
            docSets,
            casUpdates,
            setStoredContest(doc: Record<string, unknown>) {
                storedContest = doc;
            },
            getStoredContest() {
                return storedContest;
            },
        };
    }

    it('rejects explicit exclusive: true (and truthy variants) in contest.add without writing to DB', async () => {
        const harness = loadContestModel();
        try {
            const beginAt = new Date('2099-01-01T00:00:00Z');
            const endAt = new Date('2099-01-01T02:00:00Z');
            for (const badValue of [true, 'true', '1', 1, 'on', {}]) {
                await assert.rejects(
                    () => harness.mod.add(
                        'system',
                        'Exam',
                        'Body',
                        2,
                        'exam',
                        beginAt,
                        endAt,
                        [],
                        false,
                        { lockdownMode: true, networkLockdownMode: true, exclusive: badValue } as unknown as Partial<Tdoc>,
                    ),
                    (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'exclusive',
                );
            }
            expect(harness.docAdds).to.have.length(0);

            await harness.mod.add(
                'system',
                'Exam',
                'Body',
                2,
                'exam',
                beginAt,
                endAt,
                [],
                false,
                { lockdownMode: true, networkLockdownMode: true, exclusive: false } as unknown as Partial<Tdoc>,
            );
            expect(harness.docAdds).to.have.length(1);
            expect(harness.docAdds[0]).not.to.have.property('exclusive');
            expect(harness.docAdds[0].lockdownMode).to.equal(true);
            expect(harness.docAdds[0].networkLockdownMode).to.equal(true);
        } finally {
            harness.restore();
        }
    });

    it('rejects exclusive: true in contest.edit and always $unsets legacy exclusive on save (normal & modeChanged)', async () => {
        const harness = loadContestModel();
        try {
            const beginAt = new Date('2099-01-01T00:00:00Z');
            const endAt = new Date('2099-01-01T02:00:00Z');
            harness.setStoredContest({
                domainId: 'system',
                docId: harness.tid,
                owner: 2,
                title: 'Legacy Locked Exam',
                content: '',
                rule: 'acm',
                beginAt,
                endAt,
                pids: [],
                exclusive: true,
                lockdownMode: true,
                networkLockdownMode: true,
            });

            await assert.rejects(
                () => harness.mod.edit(
                    'system',
                    harness.tid,
                    { title: 'Updated', exclusive: true } as unknown as Partial<Tdoc>,
                ),
                (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'exclusive',
            );
            expect(harness.docSets).to.have.length(0);

            // Editing a legacy contest with exclusive: true in DB succeeds when patch omits or passes exclusive: false,
            // strips exclusive from $set, and sends $unset: { exclusive: '' }.
            await harness.mod.edit(
                'system',
                harness.tid,
                { title: 'Updated', exclusive: false, lockdownMode: true, networkLockdownMode: true } as unknown as Partial<Tdoc>,
            );
            expect(harness.docSets).to.have.length(1);
            expect(harness.docSets[0].$set).not.to.have.property('exclusive');
            expect(harness.docSets[0].$set.lockdownMode).to.equal(true);
            expect(harness.docSets[0].$set.networkLockdownMode).to.equal(true);
            expect(harness.docSets[0].$unset).to.deep.equal({ exclusive: '' });
            expect(harness.getStoredContest()).not.to.have.property('exclusive');

            // modeChanged CAS path also unsets legacy exclusive without setting it.
            harness.setStoredContest({
                domainId: 'system',
                docId: harness.tid,
                owner: 2,
                title: 'Legacy Team Transition',
                content: '',
                rule: 'acm',
                beginAt,
                endAt,
                pids: [],
                exclusive: true,
                participationMode: 'individual',
                participationRevision: 0,
            });
            const adminActor = {
                _id: 2,
                own: () => true,
                hasPerm: () => true,
                hasPriv: () => true,
            } as any;
            await harness.mod.edit(
                'system',
                harness.tid,
                { participationMode: 'team' },
                { actor: adminActor, expectedParticipationRevision: 0, now: new Date('2098-12-31T00:00:00Z') },
            );
            expect(harness.casUpdates).to.have.length(1);
            expect(harness.casUpdates[0].update.$set).not.to.have.property('exclusive');
            expect(harness.casUpdates[0].update.$unset).to.deep.equal({ exclusive: '' });
            expect(harness.getStoredContest()).not.to.have.property('exclusive');
        } finally {
            harness.restore();
        }
    });

    it('removes exclusive from exam rule documentation in model/contest.ts', () => {
        const src = readFileSync(resolve(__dirname, '../src/model/contest.ts'), 'utf8');
        expect(src).not.to.include('hide contest picker on entry');
    });
});

describe('req2 slice 2: ContestEditHandler.postUpdate and buildWorkspaceUrls', () => {
    function loadContestHandler(useRealParam = false) {
        const addCalls: Array<Record<string, unknown>> = [];
        const editCalls: Array<{ patch: Record<string, unknown>; options: Record<string, unknown> | undefined }> = [];
        const createdTid = new ObjectId();
        let currentTdoc: any = null;

        class FakeHandler {
            domain: any = { _id: 'system' };
            user: any = {
                _id: 2,
                timeZone: 'Asia/Shanghai',
                _problemAclLoaded: true,
                _problemAclDomainId: 'system',
                hasPerm: () => true,
                hasPriv: () => true,
                own: () => true,
            };

            request: any = { method: 'post', body: {}, params: {}, query: {} };
            response: any = { body: {} };
            session: any = {};
            args: any = {};

            url = (name: string, params?: Record<string, unknown>) => {
                if (name === 'exam_mode_home') return '/exam-mode';
                if (name === 'training_main') return '/problem-sets';
                return `/${name}/${params?.tid ?? ''}`;
            };

            checkPerm() {}
        }
        const noopDec = () => () => undefined;

        const { mod, restore } = loadIsolated<typeof import('../src/handler/contest')>(
            '../src/handler/contest.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/contest.ts')) return undefined;
                if (request === '../context') return { Context: class {}, Service: class {} };
                if (request === '../service/server') {
                    return {
                        Handler: FakeHandler,
                        ConnectionHandler: class {},
                        param: useRealParam ? frameworkParam : noopDec,
                        post: noopDec,
                        Type: {},
                        Types: useRealParam ? FrameworkTypes : new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/contest') {
                    return {
                        RULES: {
                            acm: { check() {} },
                            exam: { check() {} },
                        },
                        get: async () => currentTdoc,
                        add: async (...args: unknown[]) => {
                            addCalls.push((args[9] as Record<string, unknown>) || {});
                            return createdTid;
                        },
                        edit: async (_d: string, _t: ObjectId, patch: Record<string, unknown>, options?: Record<string, unknown>) => {
                            editCalls.push({ patch: { ...patch }, options });
                            return { ...patch, docId: _t };
                        },
                        getParticipationMode: () => 'individual',
                        usesAcmScoring: () => false,
                        recalcStatus: async () => undefined,
                    };
                }
                if (request === '../model/contest-team-gate') {
                    return {
                        withContestTeamBoundary: async (_d: string, _t: unknown, fn: () => unknown) => fn(),
                        withContestTeamReadBoundary: async (_d: string, _t: unknown, fn: () => unknown) => fn(),
                    };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canEditContent: true, canView: true }),
                        canDeleteTeachContainer: () => true,
                        canManageTeachContainer: () => true,
                        isActiveTeachCollaboratorForContestDoc: async () => false,
                        teachTypeForContestDoc: () => 'contest',
                    };
                }
                if (request === '../model/exam-control') {
                    return {
                        latchContestFeedbackBeforeSettingsChange: async () => undefined,
                        latchContestFeedbackAfterSettingsChange: async () => undefined,
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            assertProblemAclDomain() {},
                            getList: async () => ({}),
                        },
                    };
                }
                if (request === '../model/problem-access') {
                    return { assertProblemBankSelection: async () => undefined, problemViewReadFace: () => ({}) };
                }
                if (request === '../model/document') {
                    return { TYPE_CONTEST: 30, coll: { findOneAndUpdate: async () => ({}) } };
                }
                if (request === '../model/schedule') {
                    return { __esModule: true, default: { add: async () => new ObjectId(), deleteMany: async () => undefined } };
                }
                if (request === '../model/contest-team-batch') {
                    return {
                        canManageTeamBatches: () => true,
                        clearContestTeamBatchPointers: async () => undefined,
                        setContestPlannedBatch: async () => undefined,
                        writeCreatedContestPlannedBatch: async () => undefined,
                    };
                }
                if (request === '../lib/contest-edit-boundary') {
                    return {
                        withContestEditBoundary: async (_d: string, _t: unknown, fn: () => unknown) => fn(),
                        withContestVisibilityBoundary: async (_d: string, _p: unknown, fn: () => unknown) => fn(),
                    };
                }
                if (request === '../lib/set-hint-overrides') {
                    return { planFormHintOverrides: async () => undefined };
                }
                if (request === '../lib/legacy-paper-edit') {
                    return {
                        assertLegacySettingsPaper: () => undefined,
                        competitionPaperRetryVersion: () => 'v1',
                        finishLegacyPaperRecalc: async () => undefined,
                        legacyPaperVersion: () => 'v1',
                        planLegacyPaperEdit: () => undefined,
                        planLegacyScoreEdit: () => undefined,
                    };
                }
                if (request === '../lib/contest-unrank-roster') {
                    return {
                        assertAddedRosterUids: () => undefined,
                        assertUnrankRosterCanEnable: () => undefined,
                        canonicalizeRosterUids: () => [],
                        contestHasGroupScope: () => false,
                        publicUnrankRoster: () => null,
                        readUnrankRoster: () => ({ kind: 'off', uids: [] }),
                        resolveAttendUnrank: () => false,
                        rosterUidChanges: () => ({ added: [], removed: [] }),
                    };
                }
                if (request === '../lib/set-publication') {
                    return { storedSetConfigOrNull: () => null };
                }
                if (request === '../lib/exam-paper') {
                    return {
                        assertExamPaperPoolSatisfiesQuotas: () => undefined,
                        assignContestProblemScores: () => ({}),
                        contestProblemScoreWeight: () => 100,
                        examPaperQuotasEqual: () => true,
                        examDefinitePaperMax: () => 100,
                        examScoresForPool: () => ({}),
                        normalizeExamPaperPids: (pids: number[]) => pids,
                        parseContestProblemScores: () => ({}),
                        parseExamAttemptLimit: () => 1,
                        parseExamPaperQuotas: () => null,
                        parseExamPassScore: () => null,
                        assertExamPassScoreFitsPaper: () => undefined,
                        readExamPaperQuotas: () => null,
                        studentContestProblemPids: () => [],
                    };
                }
                if (request === '../model/user' || request === '../model/record' || request === '../model/storage') {
                    return { __esModule: true, default: {} };
                }
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );
        return {
            mod,
            restore,
            addCalls,
            editCalls,
            createdTid,
            setCurrentTdoc(doc: any) {
                currentTdoc = doc;
            },
        };
    }

    function postUpdateArgs(tid: ObjectId | null, opts: { exclusive?: boolean; lockdownMode?: boolean; networkLockdownMode?: boolean } = {}) {
        return [
            'system',
            tid,
            '2099-01-01',
            '08:00',
            2,
            'Exam Title',
            'Body',
            'acm',
            '',
            false,
            '',
            false,
            [],
            false,
            null,
            null,
            [],
            false,
            false,
            false,
            null,
            null,
            null,
            null,
            [],
            true, // vigilEnabled
            'client_required', // entryMode
            'strict', // approvalMode
            opts.lockdownMode ?? true, // lockdownMode
            opts.networkLockdownMode ?? true, // networkLockdownMode
            'strict', // networkLockdownFailurePolicy
            '',
            '',
            '',
            false,
            60000,
            opts.exclusive ?? false, // exclusive (slot 36)
            60,
            30,
            true,
            false,
            true,
            30000,
            '',
            'none',
            [],
            [],
            null,
            null,
            '',
            null,
        ];
    }

    it('rejects explicit exclusive: true (positional or raw request.body) and unsets exclusive while keeping lockdownMode/networkLockdownMode', async () => {
        const harness = loadContestHandler();
        try {
            const tid = new ObjectId();
            const makeEditor = () => {
                const handler = new (harness.mod.ContestEditHandler as any)();
                const doc = {
                    domainId: 'system',
                    docId: tid,
                    owner: 2,
                    rule: 'acm',
                    title: 'Old Exam',
                    content: '',
                    pids: [],
                    beginAt: new Date('2099-01-01T00:00:00Z'),
                    endAt: new Date('2099-01-01T02:00:00Z'),
                    lockAt: null,
                    exclusive: true,
                    score: {},
                };
                handler.tdoc = doc;
                harness.setCurrentTdoc(doc);
                return handler;
            };

            // 1) Explicit positional exclusive=true throws ValidationError before any write
            const h1 = makeEditor();
            await assert.rejects(
                () => h1.postUpdate(...postUpdateArgs(tid, { exclusive: true })),
                (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'exclusive',
            );
            expect(harness.addCalls).to.have.length(0);
            expect(harness.editCalls).to.have.length(0);

            // 2) Raw request.body.exclusive='true' (even if positional arg defaulted false) throws ValidationError
            const h2 = makeEditor();
            h2.request.body = { exclusive: 'true' };
            await assert.rejects(
                () => h2.postUpdate(...postUpdateArgs(tid, { exclusive: false })),
                (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'exclusive',
            );
            expect(harness.editCalls).to.have.length(0);

            await withCachedStub('../src/model/exam-control.ts', {
                latchContestFeedbackBeforeSettingsChange: async () => undefined,
                latchContestFeedbackAfterSettingsChange: async () => undefined,
            }, async () => {
                // 3) Saving edit omits exclusive from $set, leaves unset cleanup to model/contest.ts, and keeps lockdownMode + networkLockdownMode
                const h3 = makeEditor();
                h3.request.body = {};
                await h3.postUpdate(...postUpdateArgs(tid, { exclusive: false, lockdownMode: true, networkLockdownMode: true }));
                expect(harness.editCalls.length).to.be.greaterThanOrEqual(2);
                for (const call of harness.editCalls) {
                    expect(call.patch).not.to.have.property('exclusive');
                }
                const settingsWrite = harness.editCalls[harness.editCalls.length - 1];
                expect(settingsWrite.patch.lockdownMode).to.equal(true);
                expect(settingsWrite.patch.networkLockdownMode).to.equal(true);
                expect(settingsWrite.options?.unset).to.equal(undefined);

                // 4) Creating contest never writes exclusive and keeps lockdownMode + networkLockdownMode
                harness.addCalls.length = 0;
                harness.editCalls.length = 0;
                const h4 = new (harness.mod.ContestEditHandler as any)();
                h4.tdoc = undefined;
                h4.request.body = {};
                await h4.postUpdate(...postUpdateArgs(null, { exclusive: false, lockdownMode: true, networkLockdownMode: true }));
                expect(harness.addCalls).to.have.length(1);
                expect(harness.addCalls[0]).not.to.have.property('exclusive');
                expect(harness.editCalls).to.have.length(1);
                expect(harness.editCalls[0].patch).not.to.have.property('exclusive');
                expect(harness.editCalls[0].patch.lockdownMode).to.equal(true);
                expect(harness.editCalls[0].patch.networkLockdownMode).to.equal(true);
                expect(harness.editCalls[0].options?.unset).to.equal(undefined);
            });
        } finally {
            harness.restore();
        }
    });

    it('accepts case-insensitive falsy exclusive values like "FALSE" via real @param decorator and rejects truthy values', async () => {
        const harness = loadContestHandler(true);
        try {
            const tid = new ObjectId();
            const baseDoc = {
                domainId: 'system',
                docId: tid,
                owner: 2,
                rule: 'acm',
                title: 'Old Exam',
                content: '',
                pids: [],
                beginAt: new Date('2099-01-01T00:00:00Z'),
                endAt: new Date('2099-01-01T02:00:00Z'),
                lockAt: null,
                exclusive: true,
                score: {},
            };
            const makeDecoratedEditor = () => {
                const handler = new (harness.mod.ContestEditHandler as any)();
                handler.tdoc = { ...baseDoc };
                harness.setCurrentTdoc({ ...baseDoc });
                return handler;
            };
            const basePayload = {
                domainId: 'system',
                tid: tid.toHexString(),
                beginAtDate: '2099-01-01',
                beginAtTime: '08:00',
                duration: 2,
                title: 'Exam Title',
                content: 'Body',
                rule: 'acm',
                vigilEnabled: true,
                entryMode: 'client_required',
                lockdownMode: true,
                networkLockdownMode: true,
            };

            await withCachedStub('../src/model/exam-control.ts', {
                latchContestFeedbackBeforeSettingsChange: async () => undefined,
                latchContestFeedbackAfterSettingsChange: async () => undefined,
            }, async () => {
                for (const falsyValue of ['FALSE', 'False', 'OFF', 'No', ' 0 ', '', false]) {
                    harness.editCalls.length = 0;
                    const handler = makeDecoratedEditor();
                    handler.request.body = { exclusive: falsyValue };
                    await handler.postUpdate({ ...basePayload, exclusive: falsyValue });
                    expect(harness.editCalls.length, `expected save for exclusive=${JSON.stringify(falsyValue)}`).to.be.greaterThanOrEqual(2);
                    for (const call of harness.editCalls) {
                        expect(call.patch).not.to.have.property('exclusive');
                    }
                }

                for (const truthyValue of [true, 'true', 'TRUE', '1', 'ON', 'yes']) {
                    harness.editCalls.length = 0;
                    const handler = makeDecoratedEditor();
                    handler.request.body = { exclusive: truthyValue };
                    await assert.rejects(
                        () => handler.postUpdate({ ...basePayload, exclusive: truthyValue }),
                        (err: unknown) => err instanceof ValidationError && (err as { params?: unknown[] }).params?.[0] === 'exclusive',
                        `expected ValidationError for exclusive=${JSON.stringify(truthyValue)}`,
                    );
                    expect(harness.editCalls).to.have.length(0);
                }
            });
        } finally {
            harness.restore();
        }
    });

    it('buildWorkspaceUrls preserves domain-aware /exam-mode back link in client mode and /problem-sets in browser/preview', () => {
        const harness = loadContestHandler();
        try {
            const tid = new ObjectId();
            const makeUrl = (prefix: string) => (name: string, params?: Record<string, unknown>) => {
                if (name === 'exam_mode_home') return `${prefix}/exam-mode`;
                if (name === 'training_main') return `${prefix}/problem-sets`;
                return `${prefix}/${name}/${params?.tid ?? ''}`;
            };
            const baseOptions = {
                kind: 'contest' as const,
                tid,
                uid: 101,
                overview: 'exam_mode_entry' as const,
                canManage: false,
                teachType: 'exam' as const,
                showScoreboard: false,
                canClarify: false,
                allowPrint: false,
                canAttend: false,
                practiceOpen: false,
                virtualAvailable: false,
                teamAcm: false,
                submitByKind: false,
            };

            const rootClient = harness.mod.buildWorkspaceUrls(makeUrl(''), { ...baseOptions, mode: 'client' });
            expect(rootClient.back).to.equal('/exam-mode');

            const domainClient = harness.mod.buildWorkspaceUrls(makeUrl('/d/cs101'), {
                ...baseOptions,
                mode: 'client',
                kind: 'paper',
                overview: 'paper_layout',
            });
            expect(domainClient.back).to.equal('/d/cs101/exam-mode');

            const browser = harness.mod.buildWorkspaceUrls(makeUrl('/d/cs101'), {
                ...baseOptions,
                mode: 'browser',
                overview: 'contest_detail',
            });
            expect(browser.back).to.equal('/d/cs101/problem-sets');

            const preview = harness.mod.buildWorkspaceUrls(makeUrl(''), {
                ...baseOptions,
                mode: 'preview',
                overview: 'contest_detail',
            });
            expect(preview.back).to.equal('/problem-sets');
        } finally {
            harness.restore();
        }
    });
});

describe('req2 slice 2: set-participation-access handles unselected/switched client sessions fail-closed', () => {
    it('blocks write & non-overview reads for unselected (contestId=null) and switched client sessions on client_required and open sets', async () => {
        const now = Date.now();
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        let activeSession: Record<string, unknown> | null = null;
        let isManager = false;

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                vigilguard: {
                    clientSessionKeyFromSession: (s: { sessionId?: string } | undefined) => s?.sessionId || '',
                    currentClientSession: async () => activeSession,
                    isValidClientSessionForContest: async (_key: string, domainId: string, tid: ObjectId, uid: number) => Boolean(
                        activeSession
                        && activeSession.active !== false
                        && activeSession.domainId === domainId
                        && activeSession.uid === uid
                        && activeSession.contestId instanceof ObjectId
                        && activeSession.contestId.equals(tid),
                    ),
                },
            },
        } as unknown as typeof global.Hydro;

        const { mod, restore } = loadIsolated<typeof import('../src/lib/set-participation-access')>(
            '../src/lib/set-participation-access.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/set-participation-access.ts')) return undefined;
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent() {},
                        getStatus: async () => ({ attend: 1 }),
                        isClientRequired: (doc: Tdoc) => doc.entryMode === 'client_required',
                        isClientFinished: () => false,
                        studentRecordHitsContestScope: async () => true,
                    };
                }
                if (request === '../model/homework-access') return { assertHomeworkAccess: async () => undefined };
                if (request === './container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === './course-exam-gate') return { assertCourseExamWatchGate: async () => undefined };
                if (request === './set-permissions') {
                    return {
                        assertSetCapability: async () => undefined,
                        isSetManager: () => isManager,
                    };
                }
                if (request === './teach-permissions') {
                    return { isActiveTeachCollaboratorForContestDoc: async () => false };
                }
                if (request === '../model/exam-control') {
                    return { hasActiveExtendedRoundForUser: async () => false };
                }
                return undefined;
            },
        );

        try {
            const makeTdoc = (entryMode: 'open' | 'client_required') => ({
                domainId: 'test',
                docId: tidA,
                owner: 1,
                rule: 'contest',
                beginAt: new Date(now - 600_000),
                endAt: new Date(now + 3_600_000),
                allowPostContestView: true,
                entryMode,
                setConfig: makePublishedConfig('contest'),
            }) as unknown as Tdoc;

            const handler = {
                domain: { _id: 'test' },
                user: makeStudentUser(101),
                session: { sessionId: 'shell-sid' },
            } as any;

            await withCachedStub('../src/model/exam-control.ts', {
                hasActiveExtendedRoundForUser: async () => false,
            }, async () => {
                for (const entryMode of ['client_required', 'open'] as const) {
                    const tdoc = makeTdoc(entryMode);

                    // (1) Unselected shell session (contestId: null)
                    activeSession = { domainId: 'test', uid: 101, contestId: null, active: true };
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, true, false),
                        (err: unknown) => err instanceof PermissionError,
                    );
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, false, false),
                        (err: unknown) => err instanceof PermissionError,
                    );
                    const unselectedOverview = await mod.assertSetParticipation(handler, tdoc, false, true);
                    expect(unselectedOverview.hasClient).to.equal(false);
                    expect(unselectedOverview.clientOnlyView).to.equal(true);
                    expect(unselectedOverview.clientSessionState).to.equal('unselected');

                    // (2) Switched shell session (contestId: tidB !== tidA)
                    activeSession = { domainId: 'test', uid: 101, contestId: tidB, active: true };
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, true, false),
                        (err: unknown) => err instanceof PermissionError,
                    );
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, false, false),
                        (err: unknown) => err instanceof PermissionError,
                    );
                    const switchedOverview = await mod.assertSetParticipation(handler, tdoc, false, true);
                    expect(switchedOverview.hasClient).to.equal(false);
                    expect(switchedOverview.clientOnlyView).to.equal(true);
                    expect(switchedOverview.clientSessionState).to.equal('switched');

                    // (3) Cross-domain or cross-uid session bound to tidA still fails closed on write
                    activeSession = { domainId: 'other-domain', uid: 101, contestId: tidA, active: true };
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, true, false),
                        (err: unknown) => err instanceof PermissionError,
                    );
                    activeSession = { domainId: 'test', uid: 999, contestId: tidA, active: true };
                    await assert.rejects(
                        () => mod.assertSetParticipation(handler, tdoc, true, false),
                        (err: unknown) => err instanceof PermissionError,
                    );

                    // (4) Properly bound session (contestId: tidA) passes both read and write
                    activeSession = { domainId: 'test', uid: 101, contestId: tidA, active: true };
                    const boundWrite = await mod.assertSetParticipation(handler, tdoc, true, false);
                    expect(boundWrite.hasClient).to.equal(true);
                    expect(boundWrite.clientOnlyView).to.equal(false);
                    expect(boundWrite.clientSessionState).to.equal('bound');
                }

                // (5) Ordinary browser (no active Vigil client session) on open set remains unaffected
                activeSession = null;
                const browserOpen = await mod.assertSetParticipation(handler, makeTdoc('open'), true, false);
                expect(browserOpen.hasClient).to.equal(false);
                expect(browserOpen.clientOnlyView).to.equal(false);
                expect(browserOpen.clientSessionState).to.equal('none');

                // (6) Manager reading with an unselected client session keeps preview access
                isManager = true;
                activeSession = { domainId: 'test', uid: 101, contestId: null, active: true };
                const managerPreview = await mod.assertSetParticipation(handler, makeTdoc('client_required'), false, false);
                expect(managerPreview.clientOnlyView).to.equal(false);
            });
        } finally {
            restore();
            global.Hydro = prevHydro;
        }
    });
});

describe('req2 slice 2: ContestDetailBaseHandler handles unselected/switched client sessions fail-closed', () => {
    it('enforces client-session contest binding across client_required, open, and homework routes while keeping scope_miss hidden', async () => {
        const now = Date.now();
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        let activeSession: Record<string, unknown> | null = null;
        let scopeHit = true;
        let currentTdoc: any = null;

        const prevHydro = global.Hydro;
        global.Hydro = {
            ...(prevHydro ?? { module: {}, ui: {} }),
            model: {
                ...(prevHydro?.model ?? {}),
                vigilguard: {
                    clientSessionKeyFromSession: (s: { sessionId?: string } | undefined) => s?.sessionId || '',
                    currentClientSession: async () => activeSession,
                    effectiveContestAccess: async (_domainId: string, doc: Tdoc, uid: number, sid: string) => {
                        if (!scopeHit) return { ok: false, reason: 'scope_miss' };
                        if (doc.entryMode === 'client_required') {
                            const bound = Boolean(
                                sid
                                && activeSession
                                && activeSession.active !== false
                                && activeSession.domainId === doc.domainId
                                && activeSession.uid === uid
                                && activeSession.contestId instanceof ObjectId
                                && activeSession.contestId.equals(doc.docId),
                            );
                            if (!bound) return { ok: false, reason: 'client_only' };
                        }
                        return { ok: true };
                    },
                },
            },
        } as unknown as typeof global.Hydro;

        class FakeHandler {
            domain: any = { _id: 'test' };
            user: any = makeStudentUser(101);
            request: any = { method: 'post', params: { tid: tidA.toHexString() } };
            response: any = { body: {} };
            session: any = { sessionId: 'shell-sid' };
            args: any = {};
            checkPerm() {}
        }
        const noopDec = () => () => undefined;

        const { mod: participationAccess, restore: restoreParticipationAccess } = loadIsolated<typeof import('../src/lib/set-participation-access')>(
            '../src/lib/set-participation-access.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/set-participation-access.ts')) return undefined;
                if (request.startsWith('../model/') || request.startsWith('./')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        const { mod, restore } = loadIsolated<typeof import('../src/handler/contest')>(
            '../src/handler/contest.ts',
            (request, parent) => {
                if (!parent?.filename?.endsWith('/handler/contest.ts')) return undefined;
                if (request === '../context') return { Context: class {}, Service: class {} };
                if (request === '../service/server') {
                    return {
                        Handler: FakeHandler,
                        ConnectionHandler: class {},
                        param: noopDec,
                        post: noopDec,
                        Type: {},
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/contest') {
                    return {
                        get: async () => currentTdoc,
                        getStatus: async () => ({ attend: 1 }),
                        requirePublishedForStudent() {},
                        isDone: (d: any) => d.endAt.getTime() <= Date.now(),
                        isClientRequired: (d: any) => d.entryMode === 'client_required',
                        isClientFinished: () => false,
                        getParticipationMode: () => 'individual',
                        parentSchoolIdsFromUser: () => [],
                        contestVisibleByStaffSchoolScope: async () => false,
                    };
                }
                if (request === '../model/homework-access') {
                    return { assertHomeworkAccess: async () => undefined };
                }
                if (request === '../lib/teach-permissions') {
                    return {
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canView: false }),
                        canDeleteTeachContainer: () => false,
                        canManageTeachContainer: () => false,
                        isActiveTeachCollaboratorForContestDoc: async () => false,
                        teachTypeForContestDoc: () => 'contest',
                    };
                }
                if (request === '../lib/container-visibility') return { decideContainerVisibility: async () => undefined };
                if (request === '../lib/contest-correction') {
                    return {
                        allowsPostContestView: () => true,
                        contestMembershipUsesContainerFace: () => true,
                        getPostContestPracticeState: () => ({ open: false, eligible: false }),
                        hasActiveExtendedRound: async () => false,
                        resolveCanUsePostContestPractice: async () => false,
                        resolveContestAfterDeadline: async () => ({ open: false, bufferEndAt: new Date(now + 600_000) }),
                    };
                }
                if (request === '../lib/set-publication') return { storedSetConfigOrNull: () => null };
                if (request === '../lib/set-participation-access') {
                    return {
                        assertSetPreviewWindow() {},
                        clientSessionMatchesContest: participationAccess.clientSessionMatchesContest,
                        resolveActiveClientSessionState: participationAccess.resolveActiveClientSessionState,
                    };
                }
                if (request === '../model/user') return { __esModule: true, default: {} };
                if (request.startsWith('../model/') || request.startsWith('../lib/') || request.startsWith('../service/')) {
                    return new Proxy({}, { get: (_t, k) => (k === '__esModule' ? true : () => undefined) });
                }
                return undefined;
            },
        );

        try {
            const cases = [
                { label: 'client_required running', rule: 'acm', entryMode: 'client_required', endOffsetMs: 3_600_000 },
                { label: 'open running', rule: 'acm', entryMode: 'open', endOffsetMs: 3_600_000 },
                { label: 'open ended', rule: 'acm', entryMode: 'open', endOffsetMs: -600_000 },
                { label: 'homework', rule: 'homework', entryMode: 'open', endOffsetMs: 3_600_000 },
            ];

            for (const c of cases) {
                currentTdoc = {
                    domainId: 'test',
                    docId: tidA,
                    owner: 1,
                    rule: c.rule,
                    beginAt: new Date(now - 3_600_000),
                    endAt: new Date(now + c.endOffsetMs),
                    entryMode: c.entryMode,
                    pids: [1001],
                };
                scopeHit = true;

                for (const [label, sessionDoc, expectedState] of [
                    ['unselected', { domainId: 'test', uid: 101, contestId: null, active: true }, 'unselected'],
                    ['switched', { domainId: 'test', uid: 101, contestId: tidB, active: true }, 'switched'],
                ] as const) {
                    activeSession = sessionDoc;

                    // Write / non-overview base handler MUST fail-closed with ContestClientRequiredError
                    const writeHandler = new (mod.ContestDetailBaseHandler as any)();
                    writeHandler.request.method = 'post';
                    await assert.rejects(
                        () => writeHandler.__prepare('test', tidA),
                        (err: unknown) => err instanceof ContestClientRequiredError,
                        `${c.label} ${label} write`,
                    );

                    // ContestDetailHandler POST MUST fail-closed with ContestClientRequiredError
                    const detailPost = new (mod.ContestDetailHandler as any)();
                    detailPost.request.method = 'post';
                    await assert.rejects(
                        () => detailPost.__prepare('test', tidA),
                        (err: unknown) => err instanceof ContestClientRequiredError,
                        `${c.label} ${label} detail post`,
                    );

                    // ContestDetailHandler GET enters locked clientOnlyView without throwing
                    const detailGet = new (mod.ContestDetailHandler as any)();
                    detailGet.request.method = 'get';
                    await detailGet.__prepare('test', tidA);
                    expect(detailGet.clientOnlyView, `${c.label} ${label} detail get clientOnlyView`).to.equal(true);
                    expect(detailGet.clientSessionState, `${c.label} ${label} detail get state`).to.equal(expectedState);
                }

                // Bound session to tidA succeeds on both GET and POST
                activeSession = { domainId: 'test', uid: 101, contestId: tidA, active: true };
                const boundPost = new (mod.ContestDetailBaseHandler as any)();
                boundPost.request.method = 'post';
                await boundPost.__prepare('test', tidA);
                expect(boundPost.clientOnlyView).to.equal(false);
                expect(boundPost.clientSessionState).to.equal('bound');
            }

            // Scope-ineligible user with unselected client session still gets ContestNotFoundError (404), not leaked
            currentTdoc = {
                domainId: 'test',
                docId: tidA,
                owner: 1,
                rule: 'acm',
                beginAt: new Date(now - 3_600_000),
                endAt: new Date(now + 3_600_000),
                entryMode: 'client_required',
                pids: [1001],
            };
            scopeHit = false;
            activeSession = { domainId: 'test', uid: 101, contestId: null, active: true };
            const scopeMissHandler = new (mod.ContestDetailHandler as any)();
            scopeMissHandler.request.method = 'get';
            await assert.rejects(
                () => scopeMissHandler.__prepare('test', tidA),
                (err: unknown) => err instanceof ContestNotFoundError,
            );

            // Ordinary browser past endAt (no client session) still lifts client_required gate cleanly
            scopeHit = true;
            activeSession = null;
            currentTdoc.endAt = new Date(now - 600_000);
            const postEndBrowser = new (mod.ContestDetailBaseHandler as any)();
            postEndBrowser.request.method = 'get';
            await postEndBrowser.__prepare('test', tidA);
            expect(postEndBrowser.clientOnlyView).to.equal(false);
            expect(postEndBrowser.clientSessionState).to.equal('none');

            // handler/contest.ts must reuse resolveActiveClientSessionState from set-participation-access.ts without duplicating it
            const contestHandlerSrc = readFileSync(resolve(__dirname, '../src/handler/contest.ts'), 'utf8');
            expect(contestHandlerSrc).not.to.include('function clientSessionMatchesContest');
            expect(contestHandlerSrc).not.to.include('function resolveActiveClientSessionState');
        } finally {
            restore();
            restoreParticipationAccess();
            global.Hydro = prevHydro;
        }
    });
});
