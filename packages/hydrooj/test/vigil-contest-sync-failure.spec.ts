import { expect } from 'chai';
import { createDraftConfig } from '@hydrooj/common';
import { describe, it } from 'node:test';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {} };

describe('Vigil contest mirror failure boundary', () => {
    it('waits for every post-persist observer before propagating a contest edit failure', async () => {
        const busPath = require.resolve('../src/service/bus.ts');
        const previousApp = (global as any).app;
        const observerError = new Error('Vigil unavailable');
        let aclObserverSettled = false;
        (global as any).app = {
            events: {
                dispatch: () => [
                    async () => {
                        throw observerError;
                    },
                    async () => {
                        await new Promise((resolve) => setImmediate(resolve));
                        aclObserverSettled = true;
                    },
                ],
            },
        };

        try {
            delete require.cache[busPath];
            const { parallelAllSettled } = require(busPath);
            const error = await captureFailure(() => parallelAllSettled('contest/edit', {}));

            expect(error).to.equal(observerError);
            expect(aclObserverSettled).to.equal(true);
        } finally {
            (global as any).app = previousApp;
            delete require.cache[busPath];
        }
    });

    it('rejects through the real strict bridge when Vigil is not configured', async () => {
        const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
        const originalLoad = Module._load;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === bridgePath && request === '../model/system') {
                return { __esModule: true, default: { get: () => '' } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[bridgePath];
            const bridge = require(bridgePath);
            const payload = {
                ojContestId: 'contest',
                ojDomainId: 'system',
                title: 'Contest',
                beginAt: new Date('2099-01-01T00:00:00Z'),
                endAt: new Date('2099-01-01T02:00:00Z'),
                approvalMode: 'strict',
                lockdownMode: false,
                pauseOnDisconnect: false,
                screenshotIntervalMs: 60_000,
                exclusive: false,
            };

            const pushError = await captureFailure(() => bridge.pushExamToVigilStrict(payload));
            const deleteError = await captureFailure(() => bridge.deleteExamFromVigilStrict('contest'));

            expect(pushError?.message).to.include('vigil.baseUrl not configured');
            expect(deleteError?.message).to.include('vigil.baseUrl not configured');
        } finally {
            Module._load = originalLoad;
            delete require.cache[bridgePath];
        }
    });

    it('reports rejected manual pushes and deletions as failures without a success audit', async () => {
        const handlerPath = require.resolve('../../krypton-vigilguard/src/handler.ts');
        const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
        const originalLoad = Module._load;
        const originalFetch = global.fetch;
        const audits: string[] = [];
        const requests: RequestInit[] = [];
        const tdoc = {
            title: 'Exam', beginAt: new Date('2099-01-01'), endAt: new Date('2099-01-02'),
            vigilEnabled: true, vigilProcessWhitelist: ['a', 'b'], screenshotJitterMs: 0,
        };
        let lookupFailure: Error | undefined;
        let status = 403;
        const settings: Record<string, string> = {
            'vigil.baseUrl': 'https://vigil.invalid', 'serviceToken.oj.outbound': 'fixture',
            'vigil.processWhitelistGlobal': 'a, c',
        };
        const routes = new Map();
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === handlerPath && request === 'hydrooj') {
                return {
                    Handler: class { response = {}; }, PRIV: { PRIV_EDIT_SYSTEM: 1 }, Types: {},
                    param: () => () => undefined, OplogModel: { log: (_handler: unknown, name: string) => audits.push(name) },
                };
            }
            if (request === 'hydrooj/src/model/contest') {
                return { async get() {
                    if (lookupFailure) throw lookupFailure;
                    return tdoc;
                } };
            }
            if (request === 'hydrooj/src/model/system' || (request === '../model/system' && parent?.filename === bridgePath)) {
                return { get: (key: string) => settings[key] };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        global.fetch = async (_url, init) => {
            requests.push(init!);
            return new Response(null, { status });
        };
        try {
            require(handlerPath).applyHandlers({
                Route: (name: string, _path: string, ctor: unknown) => routes.set(name, ctor),
            });
            const run = async () => {
                const handler = new (routes.get('vigilguard_resync'))();
                await handler.post('system', 'contest');
                return handler.response;
            };
            for (const enabled of [true, false]) {
                tdoc.vigilEnabled = enabled;
                const response = await run();
                expect(response.status).to.equal(502);
                expect(response.body.ok).to.equal(false);
                expect(response.body.error).to.include('403');
            }
            expect(requests.map((item) => item.method)).to.deep.equal(['POST', 'DELETE']);
            expect(JSON.parse(String(requests[0].body))).to.include({ ojContestId: 'contest', screenshotJitterMs: 0 });
            expect(JSON.parse(String(requests[0].body)).processWhitelist).to.deep.equal(['a', 'c', 'b']);
            status = 200;
            expect((await run()).body).to.deep.equal({ ok: true, vigilEnabled: false });
            lookupFailure = new Error('database unavailable');
            expect(await captureFailure(run)).to.equal(lookupFailure);
            expect(audits).to.deep.equal(['vigilguard.resync_fail', 'vigilguard.resync_fail', 'vigilguard.resync']);
        } finally {
            global.fetch = originalFetch;
            Module._load = originalLoad;
            delete require.cache[handlerPath];
            delete require.cache[require.resolve('../../krypton-vigilguard/src/contest-sync.ts')];
            delete require.cache[bridgePath];
        }
    });

    it('propagates add and edit mirror failures to the contest save listener', async () => {
        const pluginPath = require.resolve('../../krypton-vigilguard/index.ts');
        const originalLoad = Module._load;
        const originalConsoleError = console.error;
        const listeners = new Map<string, (...args: any[]) => Promise<void>>();
        const syncError = new Error('Vigil unavailable');
        const tdoc = {
            domainId: 'system',
            docId: 'contest',
            title: 'Contest',
            beginAt: new Date('2099-01-01T00:00:00Z'),
            endAt: new Date('2099-01-01T02:00:00Z'),
            vigilEnabled: true,
        };
        let deleteCalls = 0;
        let contestReads = 0;
        const pushed: string[] = [];
        const documentSets: any[][] = [];
        const bridge = {
            buildContestNetworkSyncPayload: () => ({
                networkLockdownMode: false,
                networkLockdownFailurePolicy: 'off',
                networkWhitelistHosts: [],
                networkWhitelistIps: [],
                networkWhitelistPorts: [],
            }),
            async pushExamToVigilStrict(data: { ojContestId: string }) {
                pushed.push(data.ojContestId);
                if (data.ojContestId === 'scheduled') return;
                throw syncError;
            },
            async deleteExamFromVigilStrict() {
                deleteCalls += 1;
                if (deleteCalls === 1 || deleteCalls === 3 || deleteCalls === 4) throw syncError;
            },
        };
        const helperProxy = new Proxy({}, { get: () => () => undefined });
        const errors: any[][] = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === pluginPath || parent?.filename.endsWith('/krypton-vigilguard/src/contest-sync.ts')) {
                if (request === 'hydrooj') return {};
                if (request === 'hydrooj/src/model/domain') return {};
                if (request === 'hydrooj/src/model/contest') {
                    return {
                        async get() {
                            contestReads++;
                            return tdoc;
                        },
                    };
                }
                if (request === 'hydrooj/src/model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: { find: () => ({ toArray: async () => [] }) },
                        set: async (...args: any[]) => documentSets.push(args),
                    };
                }
                if (request === 'hydrooj/src/model/system') return { get: () => '' };
                if (request === 'hydrooj/src/service/vigil-bridge') return bridge;
                if (request === './src/db') return { ensureIndexes: async () => undefined };
                if (request === './src/handler') return { applyHandlers: () => undefined };
                if (request === './src/helpers') return helperProxy;
                if (request === './src/lockout') return helperProxy;
                if (request === 'hydrooj/src/handler/exam-readiness') return helperProxy;
                if (request === './src/migration') return { migrationScripts: [] };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        console.error = (...args: any[]) => {
            errors.push(args);
        };

        try {
            delete require.cache[pluginPath];
            const plugin = require(pluginPath);
            plugin.apply({
                on(event: string, handler: (...args: any[]) => Promise<void>) {
                    listeners.set(event, handler);
                },
                inject(dependencies: string[], callback: (services: any) => void) {
                    if (dependencies.includes('server')) callback({ server: { addHandlerLayer: () => undefined } });
                    if (dependencies.includes('migration')) callback({ migration: { registerChannel: () => undefined } });
                },
            });

            const setConfig = createDraftConfig('contest');
            setConfig.settings.codePolicy = 'acm';
            const draft = { ...tdoc, rule: 'contest', setConfig, participationMode: 'team', beginAt: undefined, endAt: undefined };
            const edit = listeners.get('contest/edit')!;
            await edit(draft, 'system', 'scheduled', {}, { ...draft, vigilEnabled: false });
            expect(pushed).to.deep.equal([]);
            await edit({ ...draft, beginAt: tdoc.beginAt, endAt: tdoc.endAt }, 'system', 'scheduled', {}, draft);
            expect(pushed).to.deep.equal(['scheduled']);
            const editError = await captureFailure(() => edit(tdoc, 'system', 'contest', {}, tdoc));
            const disabledTdoc = { ...tdoc, vigilEnabled: false, vigilDeletePending: true };
            const disableError = await captureFailure(() => listeners.get('contest/edit')!(disabledTdoc, 'system', 'contest', {}, tdoc));
            const disableRetryError = await captureFailure(() =>
                listeners.get('contest/edit')!(disabledTdoc, 'system', 'contest', {}, { ...tdoc, vigilEnabled: false }),
            );
            const ordinaryDisabledError = await captureFailure(() =>
                listeners.get('contest/edit')!({ ...tdoc, vigilEnabled: false }, 'system', 'contest', {}, { ...tdoc, vigilEnabled: false }),
            );
            const ordinaryAddError = await captureFailure(() => listeners.get('contest/add')!({ ...tdoc, vigilEnabled: false }, 'ordinary'));
            expect(contestReads).to.equal(0);
            expect(ordinaryAddError).to.equal(null);
            const addError = await captureFailure(() => listeners.get('contest/add')!(tdoc, 'contest'));
            expect(contestReads).to.equal(1);
            const ordinaryDeleteError = await captureFailure(() =>
                listeners.get('contest/del')!('system', 'ordinary', { vigilEnabled: false, vigilDeletePending: false }),
            );
            const deleteError = await captureFailure(() => listeners.get('contest/del')!('system', 'contest', tdoc));
            const pendingDeleteError = await captureFailure(() =>
                listeners.get('contest/del')!('system', 'pending', { vigilEnabled: false, vigilDeletePending: true }),
            );

            for (const [error, stage] of [
                [editError, 'contest-edit-push'],
                [disableError, 'contest-edit-delete'],
                [addError, 'contest-add'],
            ] as const) {
                expect(error?.name).to.equal('ContestVigilSyncCommittedError');
                expect((error as any).domainId).to.equal('system');
                expect((error as any).contestId).to.equal('contest');
                expect((error as any).stage).to.equal(stage);
                expect((error as any).cause).to.equal(syncError);
                expect(error?.message).to.include('was saved');
            }
            expect(disableRetryError).to.equal(null);
            expect(ordinaryDisabledError).to.equal(null);
            expect(ordinaryDeleteError).to.equal(null);
            expect(deleteError?.name).to.equal('ContestVigilSyncCommittedError');
            expect((deleteError as any).domainId).to.equal('system');
            expect((deleteError as any).contestId).to.equal('contest');
            expect((deleteError as any).stage).to.equal('contest-delete');
            expect((deleteError as any).cause).to.equal(syncError);
            expect(deleteError?.message).to.include('was deleted');
            expect(pendingDeleteError?.name).to.equal('ContestVigilSyncCommittedError');
            expect((pendingDeleteError as any).domainId).to.equal('system');
            expect((pendingDeleteError as any).contestId).to.equal('pending');
            expect((pendingDeleteError as any).stage).to.equal('contest-delete');
            expect((pendingDeleteError as any).cause).to.equal(syncError);
            expect(deleteCalls).to.equal(4);
            expect(documentSets).to.deep.equal([['system', 30, 'contest', { vigilDeletePending: false }]]);
            expect(errors).to.have.length(5);
            expect(errors.map((entry) => entry[1]?.stage)).to.deep.equal([
                'contest-edit-push',
                'contest-edit-delete',
                'contest-add',
                'contest-delete',
                'contest-delete',
            ]);
        } finally {
            console.error = originalConsoleError;
            Module._load = originalLoad;
            delete require.cache[pluginPath];
            delete require.cache[require.resolve('../../krypton-vigilguard/src/contest-sync.ts')];
        }
    });
});

async function captureFailure(callback: () => Promise<unknown>) {
    try {
        await callback();
        return null;
    } catch (error) {
        return error as Error;
    }
}
