import { expect } from 'chai';
import { localizedErrorText } from '@hydrooj/framework';
import { createDraftConfig } from '@hydrooj/common';
import { existsSync } from 'fs';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { resolve } from 'path';
import { ContestNotFoundError } from '../src/error';
import { requirePublishedForStudent } from '../src/lib/set-publication';

const Module = require('module');
const contestId = new ObjectId('64a000000000000000000702');
const calls: Array<{ action: string; domainId?: string; uid?: number; subscribe?: number }> = [];
let attended = false;
let persistAttendance = true;
let contestExists = true;
let userExists = true;
let contestRule: string | undefined;
let configured = false;

class TestValidationError extends Error {}
class TestNotFoundError extends Error {}

const contestStub = {
    requirePublishedForStudent,
    get: async (domainId: string, tid: ObjectId) => {
        calls.push({ action: 'get', domainId });
        expect(tid.equals(contestId)).to.equal(true);
        return contestExists ? { docId: tid, ...(contestRule ? { rule: contestRule } : {}),
            ...(configured ? { setConfig: { ...createDraftConfig('homework'), publication: 'published' } } : {}) } : null;
    },
    getStatus: async (domainId: string, tid: ObjectId, uid: number) => {
        calls.push({ action: attended ? 'status-attended' : 'status-missing', domainId, uid });
        expect(tid.equals(contestId)).to.equal(true);
        return attended ? { attend: 1 } : null;
    },
    isDone: () => false,
    attend: async (domainId: string, tid: ObjectId, uid: number, options: { subscribe: number }) => {
        calls.push({ action: 'attend', domainId, uid, subscribe: options.subscribe });
        expect(tid.equals(contestId)).to.equal(true);
        if (persistAttendance) attended = true;
    },
    isOngoing: () => true,
    setStatus: async (domainId: string, tid: ObjectId, uid: number) => {
        calls.push({ action: 'set-status', domainId, uid });
        expect(tid.equals(contestId)).to.equal(true);
    },
};

const userStub = {
    getById: async (_domainId: string, id: number) => {
        calls.push({ action: 'get-user', uid: id });
        if (!userExists) return null;
        return {
            _id: id,
            own: () => false,
            hasPerm: () => false,
            hasPriv: () => false,
        };
    },
};

const modulePath = require.resolve('../src/lib/vigil-integration-attendance.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === modulePath) {
        if (request === '../error') {
            return {
                localizedErrorText,
                NotFoundError: TestNotFoundError,
                ValidationError: TestValidationError,
            };
        }
        if (request === '../model/oplog') {
            return {
                log: async (_handler: unknown, type: string, data: { uid: number }) => {
                    calls.push({ action: type, uid: data.uid });
                },
            };
        }
        if (request === '../model/contest') return contestStub;
        if (request === '../model/user') return { default: userStub, ...userStub };
        if (request === './course-exam-gate') {
            return {
                assertCourseExamWatchGate: async (params: { user?: { _id?: number } }) => {
                    const gateUid = params?.user?._id;
                    const attendedUid = [...calls].reverse().find((call) => call.action === 'get-user')?.uid;
                    if (!Number.isSafeInteger(gateUid) || gateUid <= 0 || gateUid !== attendedUid) {
                        throw new Error(`watch gate user ${String(gateUid)} does not match attended uid ${String(attendedUid)}`);
                    }
                    calls.push({ action: 'watch-gate', uid: gateUid });
                },
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let attendance: typeof import('../src/lib/vigil-integration-attendance');
try {
    delete require.cache[modulePath];
    attendance = require(modulePath);
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    calls.length = 0;
    attended = false;
    persistAttendance = true;
    contestExists = true;
    userExists = true;
    contestRule = undefined;
    configured = false;
    (global as any).Hydro = {
        model: {
            vigilguard: {
                invalidateLockoutCache(domainId: string, uid: number) {
                    calls.push({ action: 'invalidate', domainId, uid });
                },
            },
        },
    };
});

describe('P1.28 Vigil Client attendance transition', () => {
    it('checks publication again before auto-attending a team contest', async (t) => {
        const setConfig = createDraftConfig('contest');
        setConfig.settings.codePolicy = 'acm';
        t.mock.method(contestStub, 'get', async () => ({ docId: contestId, rule: 'contest', setConfig, participationMode: 'team' }));
        const error = await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 64)
            .catch((cause: unknown) => cause);
        expect(error).to.be.instanceOf(ContestNotFoundError);
        expect(calls).to.deep.equal([]);
    });

    it('keeps configured personal clocks in rounds while invalidating and auditing attendance', async () => {
        configured = true;
        contestRule = 'homework';
        await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 64);
        expect(calls.filter(({ action }) => ['invalidate', 'vigilguard.auto_attend', 'set-status'].includes(action)))
            .to.deep.equal([{ action: 'invalidate', domainId: 'system', uid: 64 }, { action: 'vigilguard.auto_attend', uid: 64 }]);
    });

    it('awaits exact cache invalidation and propagates rejection before auditing', async () => {
        const failure = new Error('cache invalidation failed');
        (global as any).Hydro.model.vigilguard.invalidateLockoutCache = async (domainId: string, uid: number) => {
            await Promise.resolve();
            calls.push({ action: 'invalidate', domainId, uid });
            throw failure;
        };
        let caught: unknown;
        try {
            await attendance.confirmVigilContestAttendance({} as any, 'system', contestId.toHexString(), 64, true);
        } catch (error) {
            caught = error;
        }
        expect(caught).to.equal(failure);
        expect(calls).to.deep.equal([{ action: 'invalidate', domainId: 'system', uid: 64 }]);
    });

    it('keeps the non-plugin helper outside the auto-loaded handler directory', () => {
        expect(existsSync(resolve(__dirname, '../src/handler/vigil-integration-attendance.ts'))).to.equal(false);
        expect(existsSync(resolve(__dirname, '../src/lib/vigil-integration-attendance.ts'))).to.equal(true);
    });

    it('persists attendance, invalidates the exact user cache, audits, then starts the contest status', async () => {
        await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 64);

        expect(calls).to.deep.equal([
            { action: 'get', domainId: 'system' },
            { action: 'get-user', uid: 64 },
            { action: 'watch-gate', uid: 64 },
            { action: 'status-missing', domainId: 'system', uid: 64 },
            { action: 'attend', domainId: 'system', uid: 64, subscribe: 1 },
            { action: 'status-attended', domainId: 'system', uid: 64 },
            { action: 'invalidate', domainId: 'system', uid: 64 },
            { action: 'vigilguard.auto_attend', uid: 64 },
            { action: 'set-status', domainId: 'system', uid: 64 },
        ]);
    });

    it('does not write startAt for exam-rule contests', async () => {
        contestRule = 'exam';
        await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 64);

        expect(calls).to.deep.equal([
            { action: 'get', domainId: 'system' },
            { action: 'get-user', uid: 64 },
            { action: 'watch-gate', uid: 64 },
            { action: 'status-missing', domainId: 'system', uid: 64 },
            { action: 'attend', domainId: 'system', uid: 64, subscribe: 1 },
            { action: 'status-attended', domainId: 'system', uid: 64 },
            { action: 'invalidate', domainId: 'system', uid: 64 },
            { action: 'vigilguard.auto_attend', uid: 64 },
        ]);
    });

    it('invalidates an existing attended session without fabricating an auto-attend audit', async () => {
        attended = true;
        await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 65);

        expect(calls).to.deep.equal([
            { action: 'get', domainId: 'system' },
            { action: 'get-user', uid: 65 },
            { action: 'watch-gate', uid: 65 },
            { action: 'status-attended', domainId: 'system', uid: 65 },
            { action: 'invalidate', domainId: 'system', uid: 65 },
            { action: 'set-status', domainId: 'system', uid: 65 },
        ]);
    });

    it('fails before cache invalidation when auto-attendance was not persisted', async () => {
        persistAttendance = false;
        let error: unknown;
        try {
            await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 66);
        } catch (caught) {
            error = caught;
        }

        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.include('did not persist');
        expect(calls.some(({ action }) => action === 'invalidate')).to.equal(false);
    });

    it('fails closed on malformed launch identity before reading or mutating contest state', async () => {
        for (const [id, uid] of [
            [undefined, 67],
            ['not-an-object-id', 67],
            [contestId.toHexString(), 0],
        ] as const) {
            calls.length = 0;
            let error: unknown;
            try {
                await attendance.ensureVigilContestParticipation({} as any, 'system', id, uid);
            } catch (caught) {
                error = caught;
            }
            expect(error).to.be.instanceOf(TestValidationError);
            expect(calls).to.deep.equal([]);
        }
    });

    it('fails closed if the contest was deleted after Vigil token verification', async () => {
        contestExists = false;
        let error: unknown;
        try {
            await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 68);
        } catch (caught) {
            error = caught;
        }

        expect(error).to.be.instanceOf(TestNotFoundError);
        expect(calls).to.deep.equal([{ action: 'get', domainId: 'system' }]);
    });

    it('does not write exam startAt during Vigil attend so the first exam-shell GET can freeze the paper', async () => {
        contestRule = 'exam';
        await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 70);

        expect(calls.some(({ action }) => action === 'set-status')).to.equal(false);
        expect(calls.some(({ action }) => action === 'attend')).to.equal(true);
    });

    it('fails closed if the attended student cannot be loaded', async () => {
        userExists = false;
        let error: unknown;
        try {
            await attendance.ensureVigilContestParticipation({} as any, 'system', contestId.toHexString(), 69);
        } catch (caught) {
            error = caught;
        }

        expect(error).to.be.instanceOf(TestValidationError);
        expect(calls).to.deep.equal([
            { action: 'get', domainId: 'system' },
            { action: 'get-user', uid: 69 },
        ]);
        expect(calls.some(({ action }) => action === 'watch-gate' || action === 'status-missing' || action === 'attend')).to.equal(false);
    });
});
