import { rejects } from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { buildDraftFields, createDraftConfig, SET_EXPERIENCE_DEFAULTS, SET_DEFAULT_PERMISSIONS } from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import { ValidationError } from '../src/error';
import { useExamControlStore } from './helpers/exam-control-store';

useExamControlStore();

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};
const host = globalThis as unknown as { Hydro?: { model: Record<string, unknown> } };
host.Hydro ||= { model: {} };
const target = require.resolve('../src/handler/set-settings.ts');
const id = new ObjectId('64b000000000000000000077');
const writes: Array<Partial<Tdoc>> = [];
const schedules: Array<{ domain: string; id: ObjectId; end: Date; pids: number[] }> = [];
let rounds = 0;
let recalcCalls = 0;
let failRecalc = false;
let current: Tdoc;
let rejectGroups = false;
const groupChecks: unknown[] = [];

interface SettingsHandler {
    domain: { _id: string };
    user: { _id: number; hasPriv: () => boolean };
    args: Record<string, unknown>;
    request: { body: Record<string, unknown> };
    response: { body?: Record<string, unknown>; template?: string | null };
    checkPriv: () => void;
    get: (domain: string, type: string, id: string) => Promise<void>;
    post: (domain: string, type: string, id: string) => Promise<void>;
}
let HandlerClass: new () => SettingsHandler;
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (parent?.filename.endsWith('/lib/set-publish-facts.ts') && request === '../model/problem') {
        return { __esModule: true, default: { getList: async (_domain: string, pids: number[]) =>
            Object.fromEntries(pids.map((pid) => [pid, { docId: pid, problemKind: 'programming', config: { type: 'default', maxScore: 100 } }])) } };
    }
    if (parent?.filename !== target) return originalLoad.call(this, request, parent, isMain);
    if (request === './contest') {
        return {
            async saveContestVisibility(_handler: unknown, doc: Tdoc, pids: number[], persist: (patch: Partial<Tdoc>) => Promise<ObjectId>,
                window: { endAt: Date }) {
                const tid = await persist({});
                schedules.push({ domain: doc.domainId, id: tid, end: window.endAt, pids: doc.autoHideProblemPids ?? pids });
                return tid;
            },
        };
    }
    if (request === '../service/server') {
        return {
            Handler: class {},
            param: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
            Types: { String: {} },
        };
    }
    if (request === '../lib/teach-access') {
        return {
            assertTeachManage: async () => current,
            assertTeachCapability: async () => current,
            assertTeachView: async () => ({ doc: current, access: { canView: true, canEditContent: true } }),
        };
    }
    if (request === '../lib/user-group-attach') {
        return {
            listAttachableGroups: async () => [],
            describeGroupRefs: async () => [],
            parseGroupIdList: (_field: string, raw: readonly string[] | undefined) => (raw ?? []).map((groupId) => new ObjectId(groupId)),
            assertGroupsAttachable: async (...args: unknown[]) => {
                groupChecks.push(args);
                if (rejectGroups) throw new Error('group forbidden');
            },
        };
    }
    if (request === '../model/oplog') return { log: async () => undefined };
    if (request === '../model/setting') return { langs: { cc: { display: 'C++' } } };
    if (request === '../model/contest') {
        return {
            edit: async (_domain: string, _id: ObjectId, patch: Partial<Tdoc>, options?: { unset?: { setPoints?: true; setTargetScore?: true } }) => {
                writes.push(patch);
                current = { ...current, ...patch };
                if (options?.unset?.setPoints) delete current.setPoints;
                if (options?.unset?.setTargetScore) delete current.setTargetScore;
            },
            recalcStatus: async () => { recalcCalls += 1; if (failRecalc) throw new Error('fixture recalc failure'); },
            recalcConfiguredSet: async () => {
                recalcCalls += 1;
                if (failRecalc) throw new Error('fixture recalc failure');
                delete current.statusRecalcToken;
            },
        };
    }
    if (request === '../model/document') {
        return { TYPE_CONTEST: 30, coll: { updateOne: async (filter: Partial<Tdoc>) => {
            if (current.statusRecalcToken === filter.statusRecalcToken) delete current.statusRecalcToken;
        } } };
    }
    if (request === '../service/db') return { __esModule: true, default: { collection: () => ({ countDocuments: async () => rounds }) } };
    return originalLoad.call(this, request, parent, isMain);
};
try {
    const module = require(target) as { apply: (ctx: { Route: (...args: unknown[]) => void }) => Promise<void> };
    void module.apply({
        Route: (name, _path, ctor) => {
            if (name === 'set_settings') HandlerClass = ctor as new () => SettingsHandler;
        },
    });
} finally {
    Module._load = originalLoad;
}

function handler(body: Record<string, unknown> = {}): SettingsHandler {
    return Object.assign(new HandlerClass(), {
        domain: { _id: 'system' }, user: { _id: 7, hasPriv: () => true }, args: {}, request: { body }, response: {}, checkPriv() {},
    });
}

beforeEach(() => {
    writes.length = 0;
    groupChecks.length = 0;
    rejectGroups = false;
    schedules.length = 0;
    rounds = 0;
    recalcCalls = 0;
    failRecalc = false;
    current = {
        _id: id, docId: id, domainId: 'system', docType: 30, owner: 7,
        rule: 'contest', title: 'Draft', content: '', pids: [], attend: 0,
        beginAt: new Date('2099-01-01T00:00:00Z'), endAt: new Date('2099-01-01T02:00:00Z'), duration: 0,
        setConfig: createDraftConfig('contest'), unlocked: true, allowPrint: false, allowVirtual: false,
    };
});

describe('set settings persistence', () => {
    it('keeps withdrawn questions excluded when switching a fixed paper to ACM', async () => {
        current.pids = [1, 2];
        current.setPoints = { 1: { rawMax: 100, points: 10 }, 2: { rawMax: 50, points: 10, excluded: true } };
        current.setTargetScore = 10;
        const { revision, settings } = current.setConfig;
        const before = JSON.stringify(current);
        await rejects(handler({ settings: { ...settings, codePolicy: 'acm' }, expectedRevision: revision, confirmClearPointsRevision: revision })
            .post('system', 'exam', String(id)), (e: unknown) => e instanceof ValidationError && /剔除.*移出.*ACM/.test(e.params[2]));
        expect(writes).to.have.length(0);
        expect(JSON.stringify(current)).to.equal(before);
    });

    it('clears fixed paper marks only after confirming the displayed revision for ACM', async () => {
        current.pids = [1];
        current.setPoints = { 1: { rawMax: 100, points: 10 } };
        current.setTargetScore = 10;
        current.setConfig.revision = 2;
        const { revision, settings } = current.setConfig;
        const request = { settings: { ...settings, codePolicy: 'acm' }, expectedRevision: revision };
        for (const confirmation of [{}, { confirmClearPointsRevision: revision - 1 }, { confirmClearPointsRevision: String(revision) }]) {
            await rejects(handler({ ...request, ...confirmation }).post('system', 'exam', String(id)),
                (e: unknown) => e instanceof ValidationError && /确认.*配分/.test(e.params[2]));
            expect(writes).to.have.length(0);
        }
        await handler({ ...request, confirmClearPointsRevision: revision }).post('system', 'exam', String(id));
        expect(current.setConfig.settings.codePolicy).to.equal('acm');
        expect(current.setConfig.revision).to.equal(revision + 1);
        expect(current.setPoints).to.equal(undefined);
        expect(current.setTargetScore).to.equal(undefined);
        expect(current.pids).to.deep.equal([1]);
    });

    it('allows an empty draft to switch to ACM but protects an advisory target even without questions', async () => {
        const { revision, settings } = current.setConfig;
        const request = { settings: { ...settings, codePolicy: 'acm' }, expectedRevision: revision };
        current.setTargetScore = 100;
        await rejects(handler(request).post('system', 'exam', String(id)), ValidationError);
        expect(writes).to.have.length(0);
        delete current.setTargetScore;
        await handler(request).post('system', 'exam', String(id));
        expect(current.setConfig.settings.codePolicy).to.equal('acm');
    });

    it('refuses to switch a draft with a draw to ACM before clearing marks or changing the revision', async () => {
        current.pids = [1, 2];
        current.setPoints = { 1: { rawMax: 100, points: 10 }, 2: { rawMax: 50, points: 10 } };
        current.setTargetScore = 10;
        const { settings, revision } = current.setConfig;
        settings.draw = { enabled: true, quotas: null, redrawEachRound: true, allowRepeatAcrossRounds: true,
            pools: [{ id: 'a', name: '数组', kind: 'programming', pids: [1, 2], count: 1 }] };
        const before = JSON.stringify(current);
        await rejects(handler({ settings: { ...settings, codePolicy: 'acm' }, expectedRevision: revision })
            .post('system', 'exam', String(id)), (e: unknown) => e instanceof ValidationError && /ACM/.test(e.params[2]));
        expect(writes).to.have.length(0);
        expect(JSON.stringify(current)).to.equal(before);
    });

    it('releases grades on a closed legacy quota paper without changing its retake or draw rules', async () => {
        current.pids = [1, 2, 3, 4];
        current.beginAt = new Date('2025-01-01');
        current.endAt = new Date('2025-01-02');
        current.setConfig = { ...createDraftConfig('exam'), publication: 'published' };
        const { settings, revision } = current.setConfig;
        settings.draw = { enabled: true, quotas: { programming: 2 }, redrawEachRound: true, allowRepeatAcrossRounds: false };
        settings.retake.extra = 2;
        settings.feedback.code.when = 'after_release';
        rounds = 1;
        const released = { ...settings, feedback: { ...settings.feedback, gradesReleased: true } };
        await handler({ settings: released, expectedRevision: revision }).post('system', 'exam', String(id));
        expect(current.setConfig.settings).to.deep.equal(released);
        expect(recalcCalls).to.equal(0);
        expect(writes).to.have.length(1);
    });

    it('clears a future standing freeze when the teacher closes the grace period, then accepts a title edit', async () => {
        const day = 86400000;
        const now = Date.now();
        current.beginAt = new Date(now - 4 * day);
        current.endAt = new Date(now + 3 * day);
        current.lockAt = new Date(now + day);
        current.pids = [1];
        current.rule = 'homework';
        current.setConfig = { ...createDraftConfig('homework'), publication: 'published' };
        current.setConfig.settings.late = { enabled: true, onTimeAt: new Date(now - day), rules: { 0: 0.8 } };
        const next = { ...current.setConfig.settings, late: { enabled: false, practice: true } };
        await handler({ settings: next, lockAt: current.lockAt.toISOString(), expectedRevision: 1 }).post('system', 'homework', String(id));
        expect(current.lockAt).to.equal(null);
        expect(+current.endAt).to.be.within(now, Date.now());
        const read = handler();
        await read.get('system', 'homework', String(id));
        await handler({ settings: next, expectedRevision: 2, basic: { ...read.response.body.basic as object, title: 'Updated' } })
            .post('system', 'homework', String(id));
        expect(current.title).to.equal('Updated');
    });
    it('retries failed legacy regrading with the same revision and settings', async () => {
        delete current.setConfig;
        current.rule = 'homework';
        current.penaltySince = new Date(+current.endAt - 60000);
        current.penaltyRules = { 0: 0.8 };
        const body = { late: { enabled: true, onTimeAt: current.penaltySince, rules: { 0: 0.5 } }, expectedRevision: 1 };
        failRecalc = true;
        await rejects(handler(body).post('system', 'homework', String(id)), /fixture recalc failure/);
        expect(current.statusRecalcToken).to.be.a('string');
        failRecalc = false;
        await handler(body).post('system', 'homework', String(id));
        expect(current.statusRecalcToken).to.equal(undefined);
        expect(writes).to.have.length(1);
        expect(recalcCalls).to.equal(2);
    });
    [true, false].forEach((unified) => {
        it(`allows only one of two simultaneous teacher edits for ${unified ? 'unified' : 'legacy'} homework`, async () => {
            current.rule = 'homework';
            current.allowPostContestPractice = true;
            if (unified) current.setConfig = createDraftConfig('homework');
            else {
                delete current.setConfig;
                current.penaltySince = current.endAt;
                current.penaltyRules = {};
            }
            const get = handler();
            await get.get('system', 'homework', String(id));
            const settings = unified ? current.setConfig.settings : null;
            expect(settings?.late ?? get.response.body.late).to.deep.equal({ enabled: false });
            const late = { enabled: false, practice: true };
            const body = { ...(unified ? { settings: { ...settings, late } } : { late }), expectedRevision: get.response.body.revision };
            const results = await Promise.allSettled([handler(body).post('system', 'homework', String(id)), handler(body).post('system', 'homework', String(id))]);
            expect(results.map((r) => r.status).sort()).to.deep.equal(['fulfilled', 'rejected']);
            expect(writes).to.have.length(1);
            await get.get('system', 'homework', String(id));
            expect(get.response.body.revision).to.equal(2);
            expect(unified ? current.setConfig.settings.late : get.response.body.late).to.deep.equal(late);
            if (!unified) expect(current).not.to.have.property('setConfig');
        });
    });
    (['homework', 'exam', 'contest'] as const).forEach((purpose) => {
        it(`loads an unscheduled ${purpose} draft, saves policies and initializes its first window`, async () => {
            Object.assign(current, buildDraftFields(purpose, 'New draft'));
            Reflect.deleteProperty(current, 'beginAt');
            Reflect.deleteProperty(current, 'endAt');
            current.autoHide = purpose === 'contest';
            const type = purpose === 'homework' ? 'homework' : 'exam';
            const get = handler();
            await get.get('system', type, String(id));
            const basic = { title: 'New draft', content: '', beginAt: null, endAt: null, maintainer: [], hidden: false };
            expect(get.response.body.basic).to.deep.equal(basic);
            const settings = { ...current.setConfig.settings, codePolicy: 'last' };
            await handler({ basic, settings, expectedRevision: current.setConfig.revision }).post('system', type, String(id));
            expect(current.setConfig.settings.codePolicy).to.equal('last');
            expect(writes[0]).not.to.have.property('beginAt');
            expect(schedules).to.have.length(0);
            const window = { beginAt: '2099-01-02T00:00:00.000Z', endAt: '2099-01-02T02:00:00.000Z' };
            const firstWindow = handler({ basic: { ...basic, ...window }, settings, expectedRevision: current.setConfig.revision });
            await firstWindow.post('system', type, String(id));
            expect(writes).to.have.length(2);
            expect(current.beginAt).to.deep.equal(new Date(window.beginAt));
            expect(current.endAt).to.deep.equal(new Date(window.endAt));
            expect(firstWindow.response.body.basic).to.deep.equal({ ...basic, ...window });
        });
    });

    it('saves basic metadata and independent settings in one versioned write without mutating maintainer', async () => {
        const get = handler();
        await get.get('system', 'exam', String(id));
        expect(get.response.body.basic).to.deep.equal({
            title: 'Draft', content: '', beginAt: current.beginAt.toISOString(), endAt: current.endAt.toISOString(),
            maintainer: [], hidden: false,
        });
        const basic = { ...get.response.body.basic as object, title: 'New title', content: 'Instructions', hidden: true };
        const settings = { ...current.setConfig.settings, codePolicy: 'last' };
        const post = handler({ basic, settings, expectedRevision: current.setConfig.revision });
        await post.post('system', 'exam', String(id));
        expect(writes).to.have.length(1);
        expect(current).to.include({ title: 'New title', content: 'Instructions', hidden: true });
        expect(current.maintainer).to.equal(undefined);
        expect(current.setConfig.settings.codePolicy).to.equal('last');
        expect(post.response.body.basic).to.deep.equal(basic);
    });

    it('P0 #107:T05-B-01: rejects any attempt to modify basic.maintainer and never writes maintainer from set-settings', async () => {
        current.maintainer = [5];
        const unchangedBasic = {
            title: 'Allowed Edit',
            content: 'Updated instructions',
            beginAt: current.beginAt.toISOString(),
            endAt: current.endAt.toISOString(),
            maintainer: [5],
            hidden: false,
        };
        const collabHandler = Object.assign(new HandlerClass(), {
            domain: { _id: 'system' },
            user: { _id: 12, hasPriv: () => false },
            args: {},
            request: {
                body: {
                    basic: { ...unchangedBasic, maintainer: [12, 99] },
                    settings: current.setConfig.settings,
                    expectedRevision: current.setConfig.revision,
                },
            },
            response: {},
            checkPriv() {},
        });
        await rejects(collabHandler.post('system', 'exam', String(id)));
        await rejects(handler({
            basic: { ...unchangedBasic, maintainer: [5, 8] },
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id)));
        await rejects(handler({
            basic: { ...unchangedBasic, maintainer: [] },
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id)));
        expect(writes).to.have.length(0);
        expect(current.maintainer).to.deep.equal([5]);

        // Unchanged maintainer passes validation and does not include maintainer in basicPatch.
        const post = handler({
            basic: unchangedBasic,
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
        });
        await post.post('system', 'exam', String(id));
        expect(writes).to.have.length(1);
        expect(writes[0]).not.to.have.property('maintainer');
        expect(current.maintainer).to.deep.equal([5]);
        expect(post.response.body.basic).to.deep.equal(unchangedBasic);
    });

    it('T06-D-01 parity: rejects active unrank roster when setConfig purpose is exam or homework', async () => {
        current.rule = 'exam';
        current.setConfig = createDraftConfig('exam');
        current.unrankRosterEnabled = true;
        await rejects(handler({
            settings: { ...current.setConfig.settings, codePolicy: 'highest' },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id)), ValidationError);
        await rejects(handler({
            settings: { ...current.setConfig.settings, codePolicy: 'acm' },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id)), ValidationError);
        expect(writes).to.have.length(0);

        current.rule = 'contest';
        current.setConfig = createDraftConfig('contest');
        await handler({
            settings: { ...current.setConfig.settings, codePolicy: 'highest' },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id));
        expect(writes).to.have.length(1);

        // Switching an active unrankRoster contest from highest/acm to unsupported codePolicy must reject.
        for (const unsupportedPolicy of ['last', 'subtask_best', 'retry_decay'] as const) {
            await rejects(handler({
                settings: { ...current.setConfig.settings, codePolicy: unsupportedPolicy },
                expectedRevision: current.setConfig.revision,
            }).post('system', 'exam', String(id)), (error: unknown) => {
                expect(error).to.be.instanceOf(ValidationError);
                expect((error as { params?: unknown[] }).params?.[0]).to.equal('rule');
                return true;
            });
        }
        expect(writes).to.have.length(1);

        // Switching to acm remains allowed when unrankRosterEnabled is true (rounds === 0).
        await handler({
            settings: { ...current.setConfig.settings, codePolicy: 'acm' },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'exam', String(id));
        expect(writes).to.have.length(2);
    });

    it('rejects invalid basic fields, unknown fields, settings and stale revisions without partial saves', async () => {
        const basic = { title: 'Changed', content: '', beginAt: current.beginAt.toISOString(), endAt: current.endAt.toISOString(), maintainer: [], hidden: false };
        const valid = { basic, settings: current.setConfig.settings, expectedRevision: current.setConfig.revision };
        const cases = [
            { ...valid, basic: { ...basic, title: '' } },
            { ...valid, basic: { ...basic, endAt: basic.beginAt } },
            { ...valid, basic: { ...basic, beginAt: null, endAt: null } },
            { ...valid, basic: { ...basic, endAt: null } },
            { ...valid, basic: { ...basic, maintainer: [8, 8] } },
            { ...valid, basic: { ...basic, hidden: 'false' } },
            { ...valid, basic: { ...basic, owner: 99 } },
            { ...valid, settings: { ...current.setConfig.settings, codePolicy: 'invalid' } },
            { ...valid, expectedRevision: current.setConfig.revision - 1 },
        ];
        for (const body of cases) await rejects(handler(body).post('system', 'exam', String(id)));
        expect(writes).to.have.length(0);
        expect(current.title).to.equal('Draft');
    });

    it('validates the lock against the same-request window and rejects invalid retained locks', async () => {
        const basic = { title: 'Draft', content: '', beginAt: '2099-01-02T00:00:00Z', endAt: '2099-01-02T02:00:00Z', maintainer: [], hidden: false };
        await handler({ basic, settings: current.setConfig.settings, expectedRevision: current.setConfig.revision,
            lockAt: '2099-01-02T01:00:00Z' }).post('system', 'exam', String(id));
        expect(writes).to.have.length(1);
        await rejects(handler({ basic: { ...basic, endAt: '2099-01-02T00:30:00Z' }, settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision }).post('system', 'exam', String(id)));
        expect(writes).to.have.length(1);
    });

    it('reschedules hidden problems and recalculates existing rounds when extending the deadline', async () => {
        rounds = 1;
        current.autoHide = true;
        current.autoHideProblemPids = [4, 8];
        const endAt = '2099-01-01T03:00:00.000Z';
        await handler({ basic: { title: 'Draft', content: '', beginAt: current.beginAt.toISOString(), endAt, maintainer: [], hidden: false },
            settings: current.setConfig.settings, expectedRevision: current.setConfig.revision }).post('system', 'exam', String(id));
        expect(recalcCalls).to.equal(1);
        expect(schedules).to.deep.equal([{ domain: 'system', id, end: new Date(endAt), pids: [4, 8] }]);
    });

    it('projects existing option defaults and atomically restores a changed scoreboard lock', async () => {
        const get = handler();
        await get.get('forged-domain', 'exam', String(id));
        expect(get.response.body).to.include({ allowVirtual: false, allowPrint: false, allowPostContestView: true });
        const revision = current.setConfig.revision;
        const post = handler({ settings: current.setConfig.settings, expectedRevision: revision,
            lockAt: '2099-01-01T01:00:00Z', allowPrint: true });
        await post.post('forged-domain', 'exam', String(id));
        expect(writes).to.have.length(1);
        expect(writes[0]).to.include({ unlocked: false, allowPrint: true });
        expect(writes[0].setConfig.revision).to.equal(revision + 1);
        expect(current.allowVirtual).to.equal(false);
        expect(post.response.body).to.include({ allowPrint: true, allowVirtual: false, lockAt: '2099-01-01T01:00:00.000Z' });
    });

    it('rejects stale revisions and malformed options before any write', async () => {
        const bad = handler({ settings: current.setConfig.settings, expectedRevision: current.setConfig.revision, allowPrint: 'true' });
        let malformed: unknown;
        try {
            await bad.post('system', 'exam', String(id));
        } catch (error) { malformed = error; }
        expect(malformed).to.be.instanceOf(Error);
        const stale = handler({ settings: current.setConfig.settings, expectedRevision: current.setConfig.revision - 1, allowPrint: true });
        let conflict: unknown;
        try {
            await stale.post('system', 'exam', String(id));
        } catch (error) { conflict = error; }
        expect(conflict).to.be.instanceOf(Error);
        expect(writes).to.have.length(0);
    });

    it('clears a pending recalculation even when no formal rounds exist yet', async () => {
        current.statusRecalcToken = 'failed-before-first-round';
        const post = handler({ settings: current.setConfig.settings, expectedRevision: current.setConfig.revision });
        await post.post('system', 'exam', String(id));
        expect(recalcCalls).to.equal(1);
        expect(current.statusRecalcToken).to.equal(undefined);
    });

    it('persists a pending recalc with settings and retries unchanged values after failure', async () => {
        rounds = 1;
        const settings = { ...current.setConfig.settings, retake: { ...current.setConfig.settings.retake, passScore: 30 } };
        failRecalc = true;
        const first = handler({ settings, expectedRevision: current.setConfig.revision });
        let failure: unknown;
        try {
            await first.post('system', 'exam', String(id));
        } catch (error) { failure = error; }
        expect((failure as Error).message).to.equal('fixture recalc failure');
        expect(writes[0].statusRecalcToken).to.be.a('string');
        expect(current.statusRecalcToken).to.be.a('string');
        expect(current.setConfig.settings.retake.passScore).to.equal(30);
        failRecalc = false;
        const retry = handler({ settings, expectedRevision: current.setConfig.revision });
        await retry.post('system', 'exam', String(id));
        expect(recalcCalls).to.equal(2);
        expect(current.statusRecalcToken).to.equal(undefined);
    });
});

describe('experience, compiler and group settings', () => {
    it('persists rules and allowed compilers atomically without recalculating scores', async () => {
        const settings = { ...current.setConfig.settings, experience: { ...SET_EXPERIENCE_DEFAULTS, hideTotalScore: true, allowSelfTest: false },
            authorization: { defaults: SET_DEFAULT_PERMISSIONS, groups: [{ groupId: '64b000000000000000000001', ...SET_DEFAULT_PERMISSIONS }] } };
        await handler({ settings, langs: ['cc'], expectedRevision: current.setConfig.revision }).post('system', 'exam', String(id));
        expect(current.langs).to.deep.equal(['cc']);
        expect(current.setConfig.settings).to.deep.equal(settings);
        expect(writes).to.have.length(1);
        expect(groupChecks).to.have.length(1);
        expect(recalcCalls).to.equal(0);
    });
    it('rejects unauthorized groups and invalid compilers before writing', async () => {
        const settings = { ...current.setConfig.settings, authorization: { defaults: SET_DEFAULT_PERMISSIONS, groups: [{ groupId: '64b000000000000000000001', ...SET_DEFAULT_PERMISSIONS }] } };
        rejectGroups = true;
        await rejects(handler({ settings, expectedRevision: current.setConfig.revision }).post('system', 'exam', String(id)), /group forbidden/);
        rejectGroups = false;
        for (const langs of [['missing'], ['cc', 'cc'], 'cc']) await rejects(handler({ settings: current.setConfig.settings, langs, expectedRevision: current.setConfig.revision }).post('system', 'exam', String(id)));
        expect(writes).to.have.length(0);
    });

    it('rejects post-deadline practice on team containers and reschedules autoHide on endAt change without basic', async () => {
        current.participationMode = 'team';
        current.rule = 'homework';
        current.setConfig = { ...createDraftConfig('homework'), publication: 'published' };
        await rejects(handler({
            settings: { ...current.setConfig.settings, late: { enabled: false, practice: true } },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'homework', String(id)), /ValidationError|late/);
        expect(writes).to.have.length(0);

        const day = 86400000;
        const now = Date.now();
        current.participationMode = 'individual';
        current.pids = [1];
        current.autoHide = true;
        current.autoHideProblemPids = [11];
        current.beginAt = new Date(now - 2 * day);
        current.endAt = new Date(now + 2 * day);
        current.setConfig = {
            ...createDraftConfig('homework'),
            publication: 'published',
            settings: {
                ...createDraftConfig('homework').settings,
                late: { enabled: true, onTimeAt: new Date(now - day), rules: { 0: 0.8 } },
            },
        };
        await handler({
            settings: { ...current.setConfig.settings, late: { enabled: false, practice: true } },
            expectedRevision: current.setConfig.revision,
        }).post('system', 'homework', String(id));
        expect(schedules).to.have.length(1);
        expect(schedules[0].pids).to.deep.equal([11]);
    });
});

describe('POST.1 post-exam buffer, tri-state preservation, and formal late retention (Q14-Q16 / Q39 / X05 / A80)', () => {
    it('persists web postExamBufferMinutes and client clientLoginBlockAfterMinutes preserving explicit 0 and rejecting invalid values', async () => {
        // Web session defaults to 0 and saves explicit positive/0 values.
        const webGet = handler();
        await webGet.get('system', 'exam', String(id));
        expect(webGet.response.body).to.include({
            entryMode: 'open',
            postExamBufferMinutes: 0,
            clientLoginBlockAfterMinutes: 30,
        });

        const setWebTen = handler({
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
            postExamBufferMinutes: 10,
        });
        await setWebTen.post('system', 'exam', String(id));
        expect(current.postExamBufferMinutes).to.equal(10);
        expect(setWebTen.response.body).to.include({ entryMode: 'open', postExamBufferMinutes: 10 });

        const setWebZero = handler({
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
            postExamBufferMinutes: 0,
        });
        await setWebZero.post('system', 'exam', String(id));
        expect(current.postExamBufferMinutes).to.equal(0);
        expect(setWebZero.response.body).to.include({ entryMode: 'open', postExamBufferMinutes: 0 });

        for (const bad of [-1, 1.5, Number.NaN, '5', null]) {
            await rejects(
                handler({
                    settings: current.setConfig.settings,
                    expectedRevision: current.setConfig.revision,
                    postExamBufferMinutes: bad,
                }).post('system', 'exam', String(id)),
                ValidationError,
            );
        }
        await rejects(
            handler({
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
                clientLoginBlockAfterMinutes: 15,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );
        expect(writes).to.have.length(2);

        // Client-required session uses clientLoginBlockAfterMinutes ?? 30 and preserves explicit 0 across unrelated edits.
        current.entryMode = 'client_required';
        delete current.clientLoginBlockAfterMinutes;
        const clientGet = handler();
        await clientGet.get('system', 'exam', String(id));
        expect(clientGet.response.body).to.include({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 30 });

        const setClientZero = handler({
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
            clientLoginBlockAfterMinutes: 0,
        });
        await setClientZero.post('system', 'exam', String(id));
        expect(current.clientLoginBlockAfterMinutes).to.equal(0);
        expect(setClientZero.response.body).to.include({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 0 });

        // Unrelated edit must NOT reset explicit 0 to 30.
        const titleEdit = handler({
            basic: {
                title: '保持零缓冲',
                content: '',
                beginAt: current.beginAt.toISOString(),
                endAt: current.endAt.toISOString(),
                maintainer: [],
                hidden: false,
            },
            settings: current.setConfig.settings,
            expectedRevision: current.setConfig.revision,
        });
        await titleEdit.post('system', 'exam', String(id));
        expect(current.clientLoginBlockAfterMinutes).to.equal(0);
        expect(titleEdit.response.body).to.include({ clientLoginBlockAfterMinutes: 0 });

        for (const bad of [-1, 2.5, Number.NaN, '0', null]) {
            await rejects(
                handler({
                    settings: current.setConfig.settings,
                    expectedRevision: current.setConfig.revision,
                    clientLoginBlockAfterMinutes: bad,
                }).post('system', 'exam', String(id)),
                ValidationError,
            );
        }
        await rejects(
            handler({
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
                postExamBufferMinutes: 5,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );
    });

    it('supports buffer minutes and explicit tri-state preservation on legacy exam set-settings', async () => {
        delete current.setConfig;
        current.rule = 'exam';
        current.entryMode = 'client_required';
        current.allowPostContestView = undefined;
        current.allowPostContestPractice = false;
        current.allowPostContestSubmit = undefined;

        const read = handler();
        await read.get('system', 'exam', String(id));
        expect(read.response.body).to.include({
            entryMode: 'client_required',
            clientLoginBlockAfterMinutes: 30,
            allowPostContestView: true,
            allowPostContestSubmit: true,
        });

        const saveZero = handler({
            expectedRevision: 1,
            late: { enabled: false },
            clientLoginBlockAfterMinutes: 0,
        });
        await saveZero.post('system', 'exam', String(id));
        expect(current.clientLoginBlockAfterMinutes).to.equal(0);
        expect(saveZero.response.body).to.include({ clientLoginBlockAfterMinutes: 0 });
        expect(current.allowPostContestView).to.equal(undefined);
        expect(current.allowPostContestPractice).to.equal(false);
        expect(current.allowPostContestSubmit).to.equal(undefined);

        await rejects(
            handler({ expectedRevision: 2, late: { enabled: false }, clientLoginBlockAfterMinutes: -5 }).post('system', 'exam', String(id)),
            ValidationError,
        );
    });

    it('preserves all 27 raw combinations of (allowPostContestView, allowPostContestPractice, allowPostContestSubmit) on unrelated saves (X05)', async () => {
        const tri = [undefined, true, false] as const;
        for (const mode of ['homework-off', 'homework-practice', 'contest-acm'] as const) {
            for (const view of tri) {
                for (const practice of tri) {
                    for (const submit of tri) {
                        const purpose = mode === 'contest-acm' ? 'contest' : 'homework';
                        const type = mode === 'contest-acm' ? 'acm' : 'homework';
                        current = {
                            _id: id, docId: id, domainId: 'system', docType: 30, owner: 7,
                            rule: mode === 'contest-acm' ? 'acm' : 'homework',
                            title: 'Orig', content: '', pids: [], attend: 0,
                            beginAt: new Date('2099-01-01T00:00:00Z'), endAt: new Date('2099-01-01T02:00:00Z'), duration: 0,
                            setConfig: createDraftConfig(purpose),
                            unlocked: true,
                        };
                        if (mode === 'homework-practice') {
                            current.setConfig!.settings.late = { enabled: false, practice: true };
                        }
                        if (view !== undefined) current.allowPostContestView = view;
                        if (practice !== undefined) current.allowPostContestPractice = practice;
                        if (submit !== undefined) current.allowPostContestSubmit = submit;

                        const get = handler();
                        await get.get('system', type, String(id));
                        await handler({
                            basic: { ...(get.response.body!.basic as object), title: 'Unrelated Edit' },
                            settings: current.setConfig!.settings,
                            expectedRevision: current.setConfig!.revision,
                        }).post('system', type, String(id));

                        expect(Object.hasOwn(current, 'allowPostContestView')).to.equal(view !== undefined);
                        expect(current.allowPostContestView).to.equal(view);
                        expect(Object.hasOwn(current, 'allowPostContestPractice')).to.equal(practice !== undefined);
                        expect(current.allowPostContestPractice).to.equal(practice);
                        expect(Object.hasOwn(current, 'allowPostContestSubmit')).to.equal(submit !== undefined);
                        expect(current.allowPostContestSubmit).to.equal(submit);
                    }
                }
            }
        }
    });

    it('retains formal late penalty history and personal limit across unrelated buffer/title saves (A80 / X05)', async () => {
        const beginAt = new Date('2099-01-01T00:00:00.000Z');
        const onTimeAt = new Date('2099-01-02T00:00:00.000Z');
        const endAt = new Date('2099-01-05T00:00:00.000Z');
        const history = [{
            until: new Date('2099-01-01T12:00:00.000Z'),
            endAt,
            revision: 1,
            terms: { enabled: false as const },
        }];
        current.rule = 'homework';
        current.beginAt = beginAt;
        current.endAt = endAt;
        current.pids = [1];
        current.participantScopeMode = 'groups';
        current.participantGroupIds = [new ObjectId('64b000000000000000000001')];
        current.setConfig = {
            ...createDraftConfig('homework'),
            publication: 'published',
            revision: 2,
            settings: {
                ...createDraftConfig('homework').settings,
                personalLimit: { hours: 1.5, requireFullWindow: false },
                late: { enabled: true, onTimeAt, rules: { 0: 0.85, 24: 0.6 }, history },
            },
        };

        await handler({
            settings: current.setConfig.settings,
            expectedRevision: 2,
            postExamBufferMinutes: 8,
        }).post('system', 'homework', String(id));

        expect(current.postExamBufferMinutes).to.equal(8);
        expect(current.setConfig.settings.personalLimit).to.deep.equal({ hours: 1.5, requireFullWindow: false });
        expect(current.setConfig.settings.late).to.deep.equal({
            enabled: true,
            onTimeAt,
            rules: { 0: 0.85, 24: 0.6 },
            history,
        });
    });

    it('rejects overflowing buffer minutes on unscheduled drafts and when updating endAt with an existing buffer', async () => {
        // 1. Unscheduled web draft rejects huge safe integer buffer even when endAt is absent.
        delete current.beginAt;
        delete current.endAt;
        current.entryMode = 'open';
        await rejects(
            handler({
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
                postExamBufferMinutes: Number.MAX_SAFE_INTEGER,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );

        // 2. Unscheduled client draft rejects huge safe integer clientLoginBlockAfterMinutes.
        current.entryMode = 'client_required';
        await rejects(
            handler({
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
                clientLoginBlockAfterMinutes: Number.MAX_SAFE_INTEGER,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );

        // 3. Updating ONLY basic.beginAt/endAt against an existing stored huge buffer rejects Date overflow.
        current.entryMode = 'open';
        current.postExamBufferMinutes = Number.MAX_SAFE_INTEGER;
        await rejects(
            handler({
                basic: {
                    title: 'Later Scheduled',
                    content: '',
                    beginAt: '2099-01-01T00:00:00.000Z',
                    endAt: '2099-01-01T02:00:00.000Z',
                    maintainer: [],
                    hidden: false,
                },
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );

        // 4. Updating ONLY basic.endAt close to Date max with a valid stored buffer also rejects Date overflow.
        current.postExamBufferMinutes = 60;
        await rejects(
            handler({
                basic: {
                    title: 'Extreme End',
                    content: '',
                    beginAt: '2099-01-01T00:00:00.000Z',
                    endAt: '+275760-09-13T00:00:00.000Z',
                    maintainer: [],
                    hidden: false,
                },
                settings: current.setConfig.settings,
                expectedRevision: current.setConfig.revision,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );
    });

    it('rejects retake.extra > 0 when onlyAfterFail is true and passScore is null while keeping extra === 0 valid (X1-B4)', async () => {
        const { settings, revision } = current.setConfig;
        await rejects(
            handler({
                settings: {
                    ...settings,
                    retake: { ...settings.retake, extra: 2, onlyAfterFail: true, passScore: null },
                },
                expectedRevision: revision,
            }).post('system', 'exam', String(id)),
            ValidationError,
        );
        expect(writes).to.have.length(0);

        await handler({
            settings: {
                ...settings,
                retake: { ...settings.retake, extra: 0, onlyAfterFail: true, passScore: null },
            },
            expectedRevision: revision,
        }).post('system', 'exam', String(id));
        expect(writes).to.have.length(1);
    });

    it('refreshes stale setPoints rawMax from live publish facts when publishing an unstarted draft', async () => {
        rounds = 0;
        current.pids = [1];
        current.setConfig = {
            ...current.setConfig,
            publication: 'published',
        };
        current.setPoints = { 1: { rawMax: 20, points: 20 } };
        const { settings, revision } = current.setConfig;
        await handler({
            settings,
            expectedRevision: revision,
        }).post('system', 'exam', String(id));
        expect(writes).to.have.length(1);
        expect(writes[0].setPoints).to.deep.equal({ 1: { rawMax: 100, points: 20 } });
    });
});
