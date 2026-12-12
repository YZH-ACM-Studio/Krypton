import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, before, beforeEach, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { ContestNotFoundError } from '../src/error';

const tid = new ObjectId();
const verified = { valid: true, ojUserId: 42, ojDomainId: 'course', ojContestId: tid.toHexString(), clientProtocolVersion: 2 };
const contest = { docId: tid, domainId: 'course', entryMode: 'client_required', rule: 'acm', vigilEnabled: true };
const calls: string[] = [];
const audit: string[] = [];
const model = {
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
}
type EntryHandler = Handler & Record<'get' | 'post', (args: object, sessionId: string, token: string) => Promise<void>>;
const routes = new Map<string, new () => EntryHandler>();
const originalHydro = (global as any).Hydro;
const originalFetch = global.fetch;

before(async () => {
    (global as any).Hydro = { model: { vigilguard: guard }, module: {} };
    const Module = require('module');
    const handler = require.resolve('../src/handler/vigil-integration.ts');
    const bridge = require.resolve('../src/service/vigil-bridge.ts');
    const original = Module._load;
    Module._load = function load(request: string, parent: NodeModule, main: boolean) {
        if (parent?.filename === bridge && request === '../model/system') {
            return { __esModule: true, default: { get: (key: string) => key === 'vigil.baseUrl' ? 'https://vigil.test' : 'test-key' } };
        }
        if (parent?.filename === handler) {
            if (request === 'hydrooj') {
                const OplogModel = { log: async (_handler: Handler, key: string) => audit.push(key) };
                return { ...framework, Handler, OplogModel, PRIV: { PRIV_EDIT_SYSTEM: 42 } };
            }
            if (request === '../model/contest') return model;
            if (request === '../model/contest-team') return teams;
            if (request === '../service/db') return { __esModule: true, default: { collection: () => sessions } };
            if (request === '../lib/vigil-integration-attendance') return attendance;
            if (['../model/document', '../model/system', '../service/student-directory', '../model/exam-network-execution'].includes(request)) return {};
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
    }
});
after(() => {
    (global as any).Hydro = originalHydro;
    global.fetch = originalFetch;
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
