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
const verified = { valid: true, ojUserId: 42, ojDomainId: 'course', ojContestId: tid.toHexString(), clientProtocolVersion: 2 };
const contest = { docId: tid, domainId: 'course', entryMode: 'client_required', rule: 'acm', vigilEnabled: true };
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
    response: { status?: number; body?: unknown; redirect?: string } = {};
    session: Record<string, unknown> = {};
    request = { ip: '127.0.0.1' };
}
type EntryHandler = Handler & Record<'get' | 'post', (...args: unknown[]) => Promise<void>>;
const routes = new Map<string, new () => EntryHandler>();
const originalHydro = (global as any).Hydro;
const originalFetch = global.fetch;

before(async () => {
    (global as any).Hydro = { model: { vigilguard: guard }, module: {} };
    const Module = require('module');
    const handler = require.resolve('../src/handler/vigil-integration.ts');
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
        if (parent?.filename === handler) {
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
            if (request === '../service/db') return { __esModule: true, default: { collection: () => sessions } };
            if (request === '../lib/vigil-integration-attendance') return attendance;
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
            if (['../model/document', '../service/student-directory', '../model/exam-network-execution'].includes(request)) return {};
        }
        return original.call(this, request, parent, main);
    };
    try {
        await require(handler).apply({
            Route(name: string, _path: string, ctor: new () => EntryHandler) {
                routes.set(name, ctor);
            },
        });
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
        let attempts: number;
        async function run() {
            entry = new (routes.get(route)!)();
            await entry[method]({}, 'test-session', 'one-shot');
            return entry.response;
        }

        beforeEach(() => {
            calls.length = 0;
            audit.length = 0;
            attempts = 0;
            reply = () => Response.json(verified);
            global.fetch = async () => {
                attempts++;
                return reply();
            };
        });

        it('checks one contest snapshot before attendance and session binding', async (t) => {
            const update = t.mock.method(sessions, 'updateOne');
            const response = await run();
            expect(calls).to.deep.equal(['contest', 'status', `attend:course:${tid}:42`, 'bind']);
            expect(entry.session).to.include({ uid: 42, examSessionId: 'test-session', examContestId: verified.ojContestId });
            expect(entry.session.sessionId).to.match(/^[\da-f]{32}$/);
            expect(update.mock.callCount()).to.equal(1);
            const args = update.mock.calls[0].arguments as unknown[];
            expect(args[0]).to.deep.equal({ vigilSessionId: 'test-session' });
            expect(args[1]).to.have.property('$set').that.deep.includes({
                sid: entry.session.sessionId, domainId: 'course', contestId: tid, uid: 42, active: true,
            });
            const redirect = method === 'get' ? response.redirect : (response.body as { redirect: string }).redirect;
            expect(redirect).to.equal(`/exam-mode/${tid}`);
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

        it('distinguishes invalid tokens from malformed replies', async () => {
            reply = () => Response.json({ valid: false });
            const invalid = await run();
            expect(invalid.status).to.equal(401);
            if (method === 'post') expect(invalid.body).to.deep.equal({ error: 'invalid token' });
            reply = () => Response.json({ ...verified, scopeOverride: 'false' });
            expect((await run()).status).to.equal(503);
            expect(calls).to.deep.equal([]);
        });

        it('honors scope decisions and checks active finish even for an override', async (t) => {
            t.mock.method(guard, 'hitsParticipantScope', async () => false);
            expect((await run()).status).to.equal(403);
            expect(audit).to.deep.equal(['vigilguard.scope_miss']);
            reply = () => Response.json({ ...verified, scopeOverride: true });
            t.mock.method(model, 'getStatus', async () => ({ clientFinishedAt: new Date() }));
            expect(JSON.stringify((await run()).body)).to.include('主动结束');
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

        it('binds a configured ACM team using its saved contest rule', async (t) => {
            const setConfig = createDraftConfig('contest');
            setConfig.publication = 'published';
            setConfig.settings.codePolicy = 'acm';
            t.mock.method(model, 'get', async () => ({ ...contest, rule: 'contest', setConfig, participationMode: 'team' }));
            const attach = t.mock.method(sessions, 'updateOne');
            await run();
            expect(entry.session).to.include({ uid: 42, examSessionId: 'test-session' });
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
            });
            expect(args).to.have.lengthOf(2);
            expect(audit).to.deep.equal(['vigilguard.write_fail']);
            expect(entry.session).to.deep.equal({});
        });
    });
}
