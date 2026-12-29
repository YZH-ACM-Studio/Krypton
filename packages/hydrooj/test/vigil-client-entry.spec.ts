import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { rejects } from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { createDraftConfig } from '@hydrooj/common';
import { ContestNotFoundError } from '../src/error';
import { requirePublishedForStudent } from '../src/lib/set-publication';
import { usesAcmScoring } from '../src/model/contest-participation';

const tid = new ObjectId();
const otherTid = new ObjectId();
const verified = { valid: true, ojUserId: 42, ojDomainId: 'course', ojContestId: tid.toHexString(), clientProtocolVersion: 2 };
const contest = { docId: tid, domainId: 'course', entryMode: 'client_required', rule: 'acm', vigilEnabled: true };
const launchState = { otherActiveContests: [] as Array<Record<string, unknown>> };
const calls: string[] = [];
const audit: string[] = [];
const systemSets: Array<[string, unknown]> = [];
const temporaryUsers = new Map<string, Record<string, unknown>>();
const memberships = new Map<number, boolean>();
const users = {
    find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [{ _id: 99 + temporaryUsers.size }] }) }) }),
    findOne: async ({ mailLower }: { mailLower: string }) => temporaryUsers.get(mailLower),
    async insertOne(doc: { mailLower: string }) {
        if (temporaryUsers.has(doc.mailLower)) throw new Error('duplicate temporary account');
        temporaryUsers.set(doc.mailLower, doc);
    },
};
const domainUsers = {
    async updateOne({ uid, domainId }: { uid: number; domainId: string }, { $set }: { $set: { join: boolean } }) {
        expect(domainId).to.equal('system');
        memberships.set(uid, $set.join);
    },
    async findOneAndUpdate({ uid, domainId }: { uid: number; domainId: string }, { $setOnInsert }: { $setOnInsert: { join: boolean } }) {
        expect(domainId).to.equal('system');
        if (!memberships.has(uid)) memberships.set(uid, $setOnInsert.join);
        return { join: memberships.get(uid) };
    },
};
const userReads = { getById: async (domainId: string, uid: number) => ({ domainId, uid }) };
const model = {
    requirePublishedForStudent,
    usesAcmScoring,
    async get() {
        calls.push('contest');
        return contest;
    },
    getParticipationMode: (doc: { participationMode?: string }) => doc.participationMode || 'individual',
    isTeamBatchFinalizationPending: () => false,
    isClientRequired: () => true,
    isClientFinished: (value: { clientFinishedAt?: Date } | null) => !!value?.clientFinishedAt,
    async getStatus() {
        calls.push('status');
        return null;
    },
};
const teams = {
    assertContestTeamEligibility: async () => {},
    getTeamByMember: async () => ({ active: true, captainUid: 42, memberUids: [42], teamId: new ObjectId(), revision: 2 }),
};
const sessions = {
    async updateOne() {
        calls.push('bind');
        return { matchedCount: 1 };
    },
};
const guard = { hitsParticipantScope: async () => true };
const attendance = {
    async ensureVigilContestParticipation(_handler: unknown, domain: string, id: string, uid: number) {
        calls.push(`attend:${domain}:${id}:${uid}`);
    },
};

class Handler {
    domain?: { _id: string; host?: string | string[] };
    response: { status?: number; body?: unknown; redirect?: string } = {};
    session: Record<string, unknown> = {};
    request: { ip: string; host?: string; body?: unknown } = { ip: '127.0.0.1' };
}
type EntryHandler = Handler & Record<'get' | 'post', (...args: unknown[]) => Promise<void>>;
const routes = new Map<string, new () => EntryHandler>();
const originalHydro = (global as any).Hydro;
const originalFetch = global.fetch;

before(async () => {
    (global as any).Hydro = { model: { vigilguard: guard }, module: {} };
    const Module = require('module');
    const handler = require.resolve('../src/handler/vigil-integration.ts');
    const entryHandler = require.resolve('../src/handler/vigil-entry.ts');
    const userModel = require.resolve('../src/model/user.ts');
    const bridge = require.resolve('../src/service/vigil-bridge.ts');
    const original = Module._load;
    Module._load = function load(request: string, parent: NodeModule, main: boolean) {
        if (parent?.filename === userModel) {
            if (request === '../service/db') return { collection: () => users };
            if (request === '../service/bus') return { on() {}, broadcast() {} };
            if (request === '../lib/hash.hydro') return async () => 'hash';
            if (request === '../utils') return { ArgMethod() {}, randomstring: () => 'salt' };
            if (request === './domain') return { collUser: domainUsers };
            if (['./setting', './system', './token', '../lib/avatar'].includes(request)) return {};
        }
        if (parent?.filename === bridge && request === '../model/system') {
            return { __esModule: true, default: { get: (key: string) => key === 'vigil.baseUrl' ? 'https://vigil.test' : 'test-key' } };
        }
        if (parent?.filename === handler || parent?.filename === entryHandler) {
            if (request === 'hydrooj') {
                const OplogModel = { log: async (_handler: Handler, key: string) => audit.push(key) };
                const UserModel = require(userModel).default;
                UserModel.getById = (domainId: string, uid: number) => userReads.getById(domainId, uid);
                return {
                    ...framework, Handler, OplogModel, UserModel, DomainModel: { collUser: domainUsers },
                    PRIV: { PRIV_EDIT_SYSTEM: 42, PRIV_USER_PROFILE: 1 },
                };
            }
            if (request === '../model/contest') return model;
            if (request === '../model/contest-team') return teams;
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: (name: string) => {
                            if (name === 'document') {
                                return {
                                    find: () => ({
                                        limit() { return this; },
                                        toArray: async () => launchState.otherActiveContests,
                                    }),
                                    findOne: async () => null,
                                };
                            }
                            return sessions;
                        },
                    },
                };
            }
            if (request === '../lib/vigil-integration-attendance') return attendance;
            if (request === '../model/exam-control') {
                return {
                    computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null }),
                    getParticipantControl: async () => null,
                    listParticipantControls: async () => new Map(),
                };
            }
            if (request === '../model/system') {
                return {
                    __esModule: true,
                    default: {
                        get: () => '',
                        set: async (key: string, value: unknown) => {
                            systemSets.push([key, value]);
                        },
                    },
                };
            }
            if (request === '../model/document') return { TYPE_CONTEST: 30 };
            if (['../service/student-directory', '../model/exam-network-execution'].includes(request)) return {};
        }
        return original.call(this, request, parent, main);
    };
    try {
        for (const path of [handler, entryHandler]) {
 await require(path).apply({
            Route(name: string, _path: string, ctor: new () => EntryHandler) {
                routes.set(name, ctor);
            },
        });
}
    } finally {
        Module._load = original;
        delete require.cache[userModel];
    }
});
after(() => {
    (global as any).Hydro = originalHydro;
    global.fetch = originalFetch;
});

describe('Vigil temporary users', () => {
    beforeEach(() => {
        audit.length = 0;
        systemSets.length = 0;
        temporaryUsers.clear();
        memberships.clear();
    });

    async function approve(key?: string, machine = 'm1', contestId = String(tid)) {
        const handler = new (routes.get('vigil_temporary_user')!)();
        await handler.post({}, '001', '测试学生', machine, contestId, 2, key);
        return handler.response.body;
    }

    it('creates a temporary account without writing vigil.oneshot.* when approvalId is omitted', async () => {
        const result = await approve(undefined);
        expect(result).to.deep.equal({ tempUserId: 100 });
        expect(systemSets).to.deep.equal([]);
        expect(audit).to.deep.equal(['vigil.temporary_user_created']);
    });

    it('reuses only the enabled temporary account bound to the identical request', async () => {
        const key = `app_${new ObjectId()}`;
        expect(await approve(key)).to.deep.equal({ tempUserId: 100 });
        expect(await approve(key)).to.deep.equal({ tempUserId: 100 });
        expect(audit).to.deep.equal(['vigil.temporary_user_created', 'vigil.temporary_user_reused']);
        await rejects(approve(key, 'm2'), framework.ValidationError);
        await rejects(approve(key, 'm1', String(new ObjectId())), framework.ValidationError);
        const original = [...temporaryUsers.values()][0];
        original.priv = 0;
        await rejects(approve(key), framework.ValidationError);
        original.priv = 1;
        original.isTemporary = false;
        await rejects(approve(key), framework.ValidationError);
        expect(await approve(`app_${new ObjectId()}`)).to.deep.equal({ tempUserId: 101 });
        expect(temporaryUsers.size).to.equal(2);
    });

    for (const stage of ['domain', 'cache']) {
        it(`retries an interrupted ${stage} step without creating another account`, async (t) => {
            const key = `app_${new ObjectId()}`;
            const fail = async (): Promise<never> => { throw new Error(`interrupted ${stage}`); };
            if (stage === 'domain') t.mock.method(domainUsers, 'updateOne', fail, { times: 1 });
            else t.mock.method(userReads, 'getById', fail, { times: 1 });
            await rejects(approve(key), new RegExp(`interrupted ${stage}`));
            expect([...temporaryUsers.values()][0]).to.include({
                _id: 100, isTemporary: true, tempApprovalId: key, tempContestId: String(tid), tempMachineId: 'm1',
                tempApprovedBy: 2, tempRealNameInput: '测试学生', tempStudentIdInput: '001', displayName: '[临时] 测试学生',
            });
            await rejects(approve(key, 'm2'), framework.ValidationError);
            expect(memberships.has(100)).to.equal(stage === 'cache');
            expect(await approve(key)).to.deep.equal({ tempUserId: 100 });
            expect(memberships.get(100)).to.equal(true);
            expect(temporaryUsers.size).to.equal(1);
            expect(audit).to.deep.equal(['vigil.temporary_user_reused']);
            memberships.set(100, false);
            await rejects(approve(key), framework.ValidationError);
            expect(memberships.get(100)).to.equal(false);
        });
    }
});

for (const [route, method] of [['vigil_launch', 'get'], ['vigil_exchange_access_token', 'post']] as const) {
    describe(route, () => {
        let entry: EntryHandler;
        let reply: () => Response;
        let unbindReply: ((body: Record<string, unknown>) => Response) | null;
        let unbindBodies: Array<Record<string, unknown>>;
        let attempts: number;
        async function run(configure?: (handler: EntryHandler) => void) {
            entry = new (routes.get(route)!)();
            configure?.(entry);
            await entry[method]({}, 'test-session', 'one-shot');
            return entry.response;
        }

        beforeEach(() => {
            calls.length = 0;
            audit.length = 0;
            launchState.otherActiveContests = [];
            attempts = 0;
            unbindReply = null;
            unbindBodies = [];
            reply = () => Response.json(verified);
            global.fetch = async (url, init) => {
                const urlStr = String(url);
                if (urlStr.endsWith('/api/integrations/oj/unbind-contest')) {
                    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
                    unbindBodies.push(body);
                    if (unbindReply) return unbindReply(body);
                    return Response.json({
                        status: 'unbound',
                        sessionId: body.sessionId,
                        previousContestId: body.expectedContestId,
                    });
                }
                attempts++;
                return reply();
            };
        });

        it('waits only for activation and persists the exact confirmed binding before entering the requested waiting room', async (t) => {
            const update = t.mock.method(sessions, 'updateOne');
            reply = () => attempts === 1 ? Response.json({ valid: false, reason: 'activation_pending' }) : Response.json({
                ...verified, directedContestId: String(tid), bindingEpoch: 6, bindingRevision: 4,
            });
            const response = await run();
            expect(attempts).to.equal(2);
            const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
            expect(redirect).to.equal(`/d/course/exam-mode/${tid}`);
            expect((update.mock.calls[0].arguments as unknown[])[1]).to.have.property('$set').that.deep.includes({
                bindingEpoch: 6, bindingRevision: 4,
            });
            expect((update.mock.calls[0].arguments as unknown[])[0]).to.deep.include({
                active: true, contestId: tid, uid: 42, $or: [{ bindingEpoch: { $exists: false } }, { bindingEpoch: { $lte: 6 } }],
            });
        });

        it('refuses mixed target or malformed binding and control projection before attendance', async () => {
            for (const extras of [{ directedContestId: String(otherTid) }, { bindingEpoch: 0 },
                { bindingRevision: -1 }, { controlSnapshot: { seatLabel: 'D2' } }]) {
                reply = () => Response.json({ ...verified, ...extras });
                await run();
                expect(calls).to.deep.equal([]);
            }
        });

        it('preserves bound contestId and auto-attendance while still redirecting to domain /exam-mode', async (t) => {
            const update = t.mock.method(sessions, 'updateOne');
            const response = await run();
            expect(calls).to.deep.equal(['contest', 'status', `attend:course:${tid}:42`, 'bind']);
            expect(entry.session).to.include({ uid: 42, examSessionId: 'test-session', examContestId: verified.ojContestId });
            expect(entry.session.sessionId).to.match(/^[\da-f]{32}$/);
            expect(update.mock.callCount()).to.equal(1);
            const args = update.mock.calls[0].arguments as unknown[];
            expect(args[0]).to.deep.equal({
                vigilSessionId: 'test-session', domainId: 'course', uid: 42, active: true, machineId: '', bindingEpoch: { $exists: false },
            });
            expect(args[1]).to.have.property('$set').that.deep.includes({
                sid: entry.session.sessionId,
                domainId: 'course',
                contestId: tid,
                uid: 42,
                active: true,
                participationMode: 'individual',
                scopeOverride: false,
                scopeOverrideContestId: null,
            });
            const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
            expect(redirect).to.equal('/d/course/exam-mode');
        });

        it('accepts empty or null ojContestId without single-contest checks and redirects to domain /exam-mode', async (t) => {
            for (const emptyContestId of ['', null]) {
                calls.length = 0;
                reply = () => Response.json({ ...verified, ojDomainId: 'system', ojContestId: emptyContestId });
                const update = t.mock.method(sessions, 'updateOne');
                const response = await run((handler) => {
                    handler.session.examContestId = tid.toHexString();
                });
                const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
                expect(redirect).to.equal('/exam-mode');
                expect(calls).to.deep.equal(['bind']);
                expect(entry.session.examContestId).to.equal(undefined);
                const setPayload = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
                expect(setPayload.contestId).to.equal(null);
                expect(setPayload.scopeOverride).to.equal(false);
                expect(setPayload.scopeOverrideContestId).to.equal(null);
                update.mock.restore();
            }

            reply = () => Response.json({ ...verified, ojDomainId: 'course', ojContestId: '' });
            const customHostResponse = await run((handler) => {
                handler.domain = { _id: 'course', host: 'course.oj.test' };
                handler.request.host = 'course.oj.test';
            });
            const customRedirect = method === 'get' ? customHostResponse.redirect : (customHostResponse.body as { redirect: string }).redirect;
            expect(customRedirect).to.equal('/exam-mode');
        });

        it('keeps a failed status read out of attendance and session binding', async (t) => {
            t.mock.method(model, 'getStatus', async () => {
                throw new Error('private database detail');
            });
            const response = await run();
            expect(response.status).to.equal(503);
            expect(JSON.stringify(response.body)).not.to.include('private database detail');
            expect(entry.session).to.deep.equal({});
            expect(audit).to.deep.equal(['vigilguard.entry_fail']);
            expect(calls).to.deep.equal(['contest']);
        });

        it('does not treat a failed one-shot verification as an expired token', async () => {
            reply = () => new Response(null, { status: 503 });
            expect((await run()).status).to.equal(503);
            expect(attempts).to.equal(1);
            expect(entry.session).to.deep.equal({});
            expect(calls).to.deep.equal([]);
        });

        it('distinguishes invalid tokens from malformed replies including invalid ojContestId', async () => {
            reply = () => Response.json({ valid: false });
            const invalid = await run();
            expect(invalid.status).to.equal(401);
            if (method === 'post') expect(invalid.body).to.deep.equal({ error: 'invalid token' });

            reply = () => Response.json({ ...verified, scopeOverride: 'false' });
            expect((await run()).status).to.equal(503);
            expect(calls).to.deep.equal([]);

            reply = () => Response.json({ ...verified, ojContestId: 'not-a-24-hex-id' });
            expect((await run()).status).to.equal(503);
            expect(calls).to.deep.equal([]);
        });

        it('honors scopeOverride on bound launch with auto-attendance and rejects finished contest when no other active contest exists', async (t) => {
            t.mock.method(guard, 'hitsParticipantScope', async () => false);
            expect((await run()).status).to.equal(403);
            expect(audit).to.deep.equal(['vigilguard.scope_miss']);

            // Temporary user with scopeOverride enters bound contest (auto-attends `_code` contest) and lands on /exam-mode
            calls.length = 0;
            reply = () => Response.json({ ...verified, isTemporary: true, scopeOverride: true });
            const update = t.mock.method(sessions, 'updateOne');
            const tempRes = await run();
            const tempRedirect = method === 'get' ? tempRes.redirect : (tempRes.body as { redirect: string }).redirect;
            expect(tempRedirect).to.equal('/d/course/exam-mode');
            expect(calls).to.deep.equal(['contest', 'status', `attend:course:${tid}:42`, 'bind']);
            const setPayload = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
            expect(setPayload.contestId).to.be.instanceOf(ObjectId);
            expect(setPayload.contestId.equals(tid)).to.equal(true);
            expect(setPayload.scopeOverride).to.equal(true);
            expect(setPayload.scopeOverrideContestId.equals(tid)).to.equal(true);
            expect(setPayload.scopeOverrideContestIds).to.have.length(1);
            expect(setPayload.scopeOverrideContestIds[0].equals(tid)).to.equal(true);

            // Finished single contest rejects 403 even with scopeOverride
            t.mock.method(model, 'getStatus', async () => ({ clientFinishedAt: new Date() }));
            expect(JSON.stringify((await run()).body)).to.include('主动结束');
            expect(entry.session).to.deep.equal({});
        });

        it('honors scopeOverrideContestIds per contest without cross-contest laundering or reconnect erasure', async (t) => {
            // 1. Reconnect on contest A when Vigil reports scopeOverride=false + scopeOverrideContestIds=[A]: allowed & preserved
            let scopeHits = false;
            t.mock.method(guard, 'hitsParticipantScope', async () => scopeHits);
            reply = () => Response.json({ ...verified, scopeOverride: false, scopeOverrideContestIds: [tid.toHexString()] });
            const update = t.mock.method(sessions, 'updateOne');
            const reconnectA = await run();
            const redirectA = method === 'get' ? reconnectA.redirect : (reconnectA.body as { redirect: string }).redirect;
            expect(redirectA).to.equal('/d/course/exam-mode');
            const setA = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
            expect(setA.scopeOverride).to.equal(true);
            expect(setA.scopeOverrideContestIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([tid.toHexString()]);

            // 2. Reconnect on contest A when Vigil only grants scopeOverrideContestIds=[otherTid] and scope fails: STILL 403 scope_miss
            audit.length = 0;
            reply = () => Response.json({ ...verified, scopeOverride: false, scopeOverrideContestIds: [otherTid.toHexString()] });
            const deniedB = await run();
            expect(deniedB.status).to.equal(403);
            expect(audit).to.deep.equal(['vigilguard.scope_miss']);

            // 3. Reconnect on open contest A (hitsParticipantScope=true) with scopeOverrideContestIds=[otherTid]: preserves [otherTid] without laundering A
            scopeHits = true;
            update.mock.resetCalls();
            const openA = await run();
            const redirectOpenA = method === 'get' ? openA.redirect : (openA.body as { redirect: string }).redirect;
            expect(redirectOpenA).to.equal('/d/course/exam-mode');
            const setOpenA = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
            expect(setOpenA.scopeOverride).to.equal(true);
            expect(setOpenA.scopeOverrideContestIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([otherTid.toHexString()]);

            // 4. Reconnect on unbound shell (ojContestId="") with scopeOverrideContestIds=[otherTid]: preserves [otherTid]
            reply = () => Response.json({ ...verified, ojContestId: '', scopeOverride: false, scopeOverrideContestIds: [otherTid.toHexString()] });
            update.mock.resetCalls();
            const unboundRes = await run();
            const redirectUnbound = method === 'get' ? unboundRes.redirect : (unboundRes.body as { redirect: string }).redirect;
            expect(redirectUnbound).to.equal('/d/course/exam-mode');
            const setUnbound = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
            expect(setUnbound.contestId).to.equal(null);
            expect(setUnbound.scopeOverride).to.equal(true);
            expect(setUnbound.scopeOverrideContestIds.map((id: ObjectId) => id.toHexString())).to.deep.equal([otherTid.toHexString()]);
        });

        it('unbinds on Vigil before falling back to unbound selector when bound contest A is finished and B is active; fails closed if unbind fails', async (t) => {
            const now = Date.now();
            launchState.otherActiveContests = [{
                docId: otherTid,
                domainId: 'course',
                vigilEnabled: true,
                rule: 'acm',
                beginAt: new Date(now - 10 * 60_000),
                endAt: new Date(now + 60 * 60_000),
            }];
            t.mock.method(model, 'getStatus', async (_d: string, qTid: ObjectId) => (
                qTid.equals(tid) ? { clientFinishedAt: new Date(now - 60_000) } : null
            ));
            const update = t.mock.method(sessions, 'updateOne');
            const response = await run((handler) => {
                handler.session.examContestId = tid.toHexString();
            });
            const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
            expect(redirect).to.equal('/d/course/exam-mode');
            expect(calls).to.deep.equal(['contest', 'bind']);
            expect(unbindBodies).to.deep.equal([{
                sessionId: 'test-session',
                ojDomainId: 'course',
                expectedContestId: tid.toHexString(),
                ojUserId: 42,
                remainingContestIds: [otherTid.toHexString()],
            }]);
            expect(entry.session.examContestId).to.equal(undefined);
            const setPayload = (update.mock.calls[0].arguments as Array<Record<string, any>>)[1].$set;
            expect(setPayload.contestId).to.equal(null);
            expect(setPayload.scopeOverride).to.equal(false);
            expect(setPayload.scopeOverrideContestId).to.equal(null);

            // Fail closed when Vigil rejects unbind-contest: must NOT write contestId=null or redirect
            calls.length = 0;
            audit.length = 0;
            update.mock.resetCalls();
            unbindReply = () => Response.json({ status: 'rejected', sessionId: 'test-session', reason: 'switch_push_failed' });
            const rejectedRes = await run();
            expect(rejectedRes.status).to.equal(403);
            expect(update.mock.callCount()).to.equal(0);
            expect(entry.session).to.deep.equal({});
            expect(audit).to.deep.equal(['vigilguard.finished_launch_unbind_rejected']);

            // Fail closed when Vigil unbind-contest returns 503
            audit.length = 0;
            unbindReply = () => new Response(JSON.stringify({ detail: { reason: 'switch_push_failed' } }), {
                status: 503,
                headers: { 'content-type': 'application/json' },
            });
            const err503Res = await run();
            expect(err503Res.status).to.equal(403);
            expect(update.mock.callCount()).to.equal(0);
            expect(entry.session).to.deep.equal({});
            expect(audit).to.deep.equal(['vigilguard.finished_launch_unbind_failed']);

            // Temporary user NEVER calls unbind-contest or falls back to another contest
            unbindBodies.length = 0;
            unbindReply = null;
            reply = () => Response.json({ ...verified, isTemporary: true, scopeOverride: true });
            const tempFinished = await run();
            expect(tempFinished.status).to.equal(403);
            expect(unbindBodies).to.deep.equal([]);
            expect(entry.session).to.deep.equal({});
        });

        it('does not convert a team lookup outage into a role denial', async (t) => {
            t.mock.method(model, 'get', async () => ({ ...contest, participationMode: 'team' }));
            t.mock.method(teams, 'assertContestTeamEligibility', async () => {
                throw new Error('private team error');
            });
            const response = await run();
            expect(response.status).to.equal(503);
            expect(JSON.stringify(response.body)).not.to.include('private team error');
            expect(calls).to.deep.equal([]);
        });

        it('does not bind when attendance fails', async (t) => {
            t.mock.method(attendance, 'ensureVigilContestParticipation', async () => {
                throw new Error('attendance unavailable');
            });
            expect((await run()).status).to.equal(500);
            expect(entry.session).to.deep.equal({});
            expect(audit).to.deep.equal(['vigilguard.attend_fail']);
            expect(calls).to.deep.equal(['contest', 'status']);
        });

        it('rejects a missing contest before attempting attendance', async (t) => {
            t.mock.method(model, 'get', async () => {
                throw new ContestNotFoundError('course', tid);
            });
            expect((await run()).status).to.equal(403);
            expect(calls).to.deep.equal([]);
        });

        it('rejects an unpublished team contest before attendance or session binding', async (t) => {
            const setConfig = createDraftConfig('contest');
            setConfig.settings.codePolicy = 'acm';
            t.mock.method(model, 'get', async () => ({ ...contest, rule: 'contest', setConfig, participationMode: 'team' }));
            expect((await run()).status).to.equal(403);
            expect(entry.session).to.deep.equal({});
            expect(calls).to.deep.equal([]);
        });

        it('binds a configured ACM team preserving team session attachment and still redirects to /exam-mode', async (t) => {
            const setConfig = createDraftConfig('contest');
            setConfig.publication = 'published';
            setConfig.settings.codePolicy = 'acm';
            t.mock.method(model, 'get', async () => ({ ...contest, rule: 'contest', setConfig, participationMode: 'team' }));
            const attach = t.mock.method(sessions, 'updateOne');
            const response = await run();
            expect(entry.session).to.include({ uid: 42, examSessionId: 'test-session', examContestId: tid.toHexString() });
            const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
            expect(redirect).to.equal('/d/course/exam-mode');
            const args = attach.mock.calls[0].arguments as unknown[];
            expect(args[0]).to.include({ participationMode: 'team', active: true });
        });

        it('requires both a compatible team client and a successful session attachment', async (t) => {
            t.mock.method(model, 'get', async () => ({ ...contest, participationMode: 'team' }));
            reply = () => Response.json({ ...verified, clientProtocolVersion: 1 });
            expect((await run()).status).to.equal(426);
            expect(calls).to.deep.equal([]);
            reply = () => Response.json(verified);
            const attach = t.mock.method(sessions, 'updateOne', async () => ({ matchedCount: 0 }));
            expect((await run()).status).to.equal(503);
            const args = attach.mock.calls[0].arguments as unknown[];
            expect(args[0]).to.deep.equal({
                vigilSessionId: 'test-session', domainId: 'course', contestId: tid, uid: 42, active: true, participationMode: 'team',
                machineId: '', bindingEpoch: { $exists: false },
            });
            expect(args).to.have.lengthOf(2);
            expect(audit).to.deep.equal(['vigilguard.write_fail']);
            expect(entry.session).to.deep.equal({});
        });
    });
}

describe('isolated web login', () => {
    it('accepts the native form only from a fresh context and never projects a service credential to the page', async () => {
        const entry = new (routes.get('vigil_entry')!)();
        const context = 's'.repeat(43);
        const requests: Record<string, unknown>[] = [];
        global.fetch = async (url, init) => {
            expect(String(url)).to.equal('https://vigil.test/api/integrations/oj/client-entry');
            const body = JSON.parse(String(init?.body));
            requests.push(body);
            if (body.action === 'redeem') return Response.json({ status: 'ready', domainId: 'course', context, pending: false });
            return Response.json({ status: 'pending_approval', sessionId: 'private' });
        };
        entry.domain = { _id: 'system' };
        entry.request.body = { machineId: 'pc-2', ticket: 't'.repeat(43) };
        await entry.post();
        expect(requests).to.have.length(1);
        expect(entry.response.redirect).to.equal('/vigil-entry');
        await entry.get();
        const view = entry.response.body as { nonce: string };
        expect(view.nonce).to.match(/^[a-f0-9]{32}$/);
        expect(JSON.stringify(view)).not.to.include(context);
        const action = new (routes.get('vigil_entry_action')!)();
        action.session = entry.session;
        action.domain = entry.domain;
        const fields = { studentIdInput: 'S-1', realNameInput: '李同学' };
        const form = { nonce: view.nonce, action: 'login', ...fields };
        for (const bad of [{ ...form, nonce: 'other' }, { ...form, machineId: 'pc-1' }, { ...form, approvalId: 'other' }]) {
            action.request.body = bad;
            await action.post();
            expect(action.response.status).to.equal(400);
        }
        expect(requests).to.have.length(1);
        action.request.body = form;
        action.response = {};
        await action.post();
        expect(requests[1]).to.deep.equal({ action: 'login', machineId: 'pc-2', key: context, fields });
        expect(action.response.body).to.deep.equal({ status: 'pending_approval' });
        action.session.uid = 42;
        await action.post();
        expect(action.response.status).to.equal(403);
        expect(requests).to.have.length(2);
    });

    it('starts a verified shell by native POST without putting either credential in the redirect', async () => {
        const launch = new (routes.get('vigil_launch')!)();
        launch.request.body = { session: 'test-session', token: 'one-shot' };
        global.fetch = async (_url, init) => {
            expect(JSON.parse(String(init?.body))).to.deep.equal({ sessionId: 'test-session', accessToken: 'one-shot' });
            return Response.json({ ...verified, ojContestId: '' });
        };
        await launch.post();
        expect(launch.response.redirect).to.equal('/d/course/exam-mode');
        expect(launch.session.recreate).to.equal(true);
    });
});
