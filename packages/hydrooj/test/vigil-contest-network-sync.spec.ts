import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ObjectId } from 'mongodb';
import * as framework from '@hydrooj/framework';

const Module = require('module');
(global as unknown as { Hydro: { model: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= {
    model: {},
    module: {},
};

class StubHandler {
    domain = { _id: 'system' };
    request: { headers: Record<string, string>; body: Record<string, unknown>; query: Record<string, unknown>; params: Record<string, unknown> } = {
        headers: {},
        body: {},
        query: {},
        params: {},
    };

    response: { status?: number; body?: Record<string, unknown> } = {};
}

test('D2: push sync (contest-sync) and lazy sync (VigilLookupStudentHandler) produce identical merged network whitelist payloads', async () => {
    const contestSyncPath = require.resolve('../../krypton-vigilguard/src/contest-sync.ts');
    const vigilHandlerPath = require.resolve('../src/handler/vigil-integration.ts');
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const originalLoad = Module._load;
    const originalFetch = global.fetch;

    const contestId = new ObjectId('66d300000000000000000001');
    const settings: Record<string, unknown> = {
        'vigil.baseUrl': 'https://vigil.example.edu',
        'serviceToken.oj.outbound': 'test-token',
        'vigil.processWhitelistGlobal': 'code.exe, gcc.exe',
        'vigil.networkLockFailurePolicy': 'report_only',
        'vigil.networkLockDefaultHosts': 'oj.example.edu; cdn.example.edu',
        'vigil.networkLockDefaultIps': '10.0.0.2, 10.0.0.3',
        'vigil.networkLockDefaultPorts': '80, 443, 8443',
    };
    const systemStub = { __esModule: true, default: { get: (key: string) => settings[key] }, get: (key: string) => settings[key] };

    const tdoc = {
        docId: contestId,
        domainId: 'schoolA',
        title: 'Network Whitelist Parity Exam',
        rule: 'exam',
        entryMode: 'client_required',
        beginAt: new Date('2026-10-01T01:00:00.000Z'),
        endAt: new Date('2026-10-01T03:00:00.000Z'),
        approvalMode: 'strict',
        lockdownMode: true,
        vigilEnabled: true,
        networkLockdownMode: true,
        networkWhitelistHosts: ['cdn.example.edu', 'docs.example.edu'],
        networkWhitelistIps: ['10.0.0.3', '10.0.0.9'],
        networkWhitelistPorts: [443, 8080],
        pauseOnDisconnect: true,
        screenshotIntervalMs: 30_000,
        exclusive: true,
        clientLoginBlockBeforeMinutes: 30,
        clientLoginBlockAfterMinutes: 15,
        liveEnabled: true,
        recordEnabled: true,
        cameraEnabled: false,
        screenshotJitterMs: 5000,
        vigilProcessWhitelist: ['gcc.exe', 'gdb.exe'],
    };

    const pushedPayloads: Array<Record<string, unknown>> = [];
    const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();

    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj/src/model/system' || (request === '../model/system' && (parent?.filename === bridgePath || parent?.filename === vigilHandlerPath))) {
            return systemStub;
        }
        if (parent?.filename === vigilHandlerPath) {
            if (request === 'hydrooj') {
                return {
                    ...framework,
                    Handler: StubHandler,
                    OplogModel: { log: async () => undefined },
                    DomainModel: { collUser: {} },
                    UserModel: { coll: {} },
                    PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
                    requireServiceToken: () => undefined,
                };
            }
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection: () => ({
                            find: () => ({ toArray: async () => [tdoc] }),
                        }),
                    },
                };
            }
            if (request === '../service/student-directory') {
                return {
                    studentDirectory: () => ({
                        lookupStudent: async () => ({
                            found: true,
                            userId: 42,
                            domainId: 'schoolA',
                            eligibleContestIds: [contestId],
                        }),
                    }),
                };
            }
            if (request === '../model/contest') return {};
            if (request === '../model/contest-team') return {};
            if (request === '../model/document') return { TYPE_CONTEST: 30 };
            if (request === '../lib/vigil-integration-attendance') return {};
            if (request === '../lib/teach-permissions') {
                return { resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: false }), teachTypeForContestDoc: () => 'exam' };
            }
            if (request === '../model/exam-control') {
                return {
                    computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null }),
                    getParticipantControl: async () => null,
                    listParticipantControls: async () => new Map(),
                };
            }
            if (request === '../model/exam-network-execution') {
                return { ExamNetworkExecutionError: class extends Error {}, examNetworkExecutionService: {} };
            }
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    global.fetch = async (_url, init) => {
        pushedPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    try {
        for (const p of [bridgePath, contestSyncPath, vigilHandlerPath]) delete require.cache[p];
        const { syncContestMirror } = require(contestSyncPath) as {
            syncContestMirror: (domainId: string, contestId: ObjectId | string, tdoc?: unknown) => Promise<void>;
        };
        await syncContestMirror('schoolA', contestId, tdoc as never);
        assert.equal(pushedPayloads.length, 1);

        await require(vigilHandlerPath).apply({
            Route: (name: string, _path: string, ctor: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) =>
                routes.set(name, ctor),
        });
        const lookupHandler = new (routes.get('vigil_lookup_student')!)();
        lookupHandler.request.body = { domainId: 'schoolA', studentId: '2026001', realName: '测试考生' };
        await lookupHandler.post({ domainId: 'system', studentId: '2026001', realName: '测试考生' });

        const eligible = (lookupHandler.response.body?.eligibleContests as Array<Record<string, unknown>>) || [];
        assert.equal(eligible.length, 1);
        assert.equal(pushedPayloads[0].reviewProcessStarts, false);
        assert.equal(eligible[0].reviewProcessStarts, false);
        Object.assign(tdoc, { reviewProcessStarts: true });
        await syncContestMirror('schoolA', contestId, tdoc);
        await lookupHandler.post({ domainId: 'system', studentId: '2026001', realName: '测试考生' });
        const reviewed = lookupHandler.response.body?.eligibleContests as Array<Record<string, unknown>>;
        for (const payload of [pushedPayloads[1], reviewed[0]]) {
            assert.equal(payload.reviewProcessStarts, true);
            assert.equal(payload.pauseOnDisconnect, false);
            assert.deepEqual(payload.processWhitelist, ['code.exe', 'gcc.exe', 'gdb.exe']);
        }

        const pickNetwork = (payload: Record<string, unknown>) => ({
            networkLockdownMode: payload.networkLockdownMode,
            networkLockdownFailurePolicy: payload.networkLockdownFailurePolicy,
            networkWhitelistHosts: payload.networkWhitelistHosts,
            networkWhitelistIps: payload.networkWhitelistIps,
            networkWhitelistPorts: payload.networkWhitelistPorts,
        });

        const pushNetwork = pickNetwork(pushedPayloads[0]);
        const lazyNetwork = pickNetwork(eligible[0]);
        assert.deepEqual(lazyNetwork, pushNetwork);
        assert.deepEqual(lazyNetwork, {
            networkLockdownMode: true,
            networkLockdownFailurePolicy: 'report_only',
            networkWhitelistHosts: ['oj.example.edu', 'cdn.example.edu', 'docs.example.edu'],
            networkWhitelistIps: ['10.0.0.2', '10.0.0.3', '10.0.0.9'],
            networkWhitelistPorts: [80, 443, 8443, 8080],
        });
        assert.equal(pushedPayloads[0].exclusive, false);
        assert.equal(eligible[0].exclusive, false);
        assert.equal(pushedPayloads[0].lockdownMode, true);
        assert.equal(eligible[0].lockdownMode, true);
        const bridge = require(bridgePath) as typeof import('../src/service/vigil-bridge');
        const scope = { domainId: 'schoolA', tid: String(contestId), uid: 23, machineId: 'pc1',
            eventId: 'exam1', sessionId: 's1', bindingRev: 1, bindingEpoch: 3 };
        const items = [{ target: scope, policyRev: 2 }];
        global.fetch = async (url, options) => {
            assert.equal(String(url), 'https://vigil.example.edu/api/integrations/oj/readiness-batch');
            assert.deepEqual(JSON.parse(String(options?.body)), { items });
            return Response.json({ frames: [null] });
        };
        assert.deepEqual(await bridge.readinessPollOnVigil(items), [null]);
        global.fetch = async () => Response.json({ frames: [] });
        await assert.rejects(bridge.readinessPollOnVigil(items), /invalid_readiness_count/);
        const attempts: string[] = [];
        global.fetch = async (url) => {
            attempts.push(String(url));
            return Response.json({ detail: 'unavailable' }, { status: 503 });
        };
        await assert.rejects(bridge.runtimeOnVigil('settings/control', { action: 'confirm' }), bridge.VigilHttpError);
        assert.deepEqual(attempts, ['https://vigil.example.edu/api/integrations/oj/settings/control']);
    } finally {
        global.fetch = originalFetch;
        Module._load = originalLoad;
        for (const p of [bridgePath, contestSyncPath, vigilHandlerPath]) delete require.cache[p];
    }
});
