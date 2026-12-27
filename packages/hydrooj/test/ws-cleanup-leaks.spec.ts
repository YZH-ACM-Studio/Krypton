import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { handleWebSocketConnection, WebSocketLayer } from '@hydrooj/framework';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {} };

class FakeSocket extends EventEmitter {
    readyState = 1;
    paused = false;
    closed: Array<{ code?: number; reason?: string }> = [];
    terminated = 0;

    pause() {
        this.paused = true;
    }

    close(code?: number, reason?: string) {
        this.closed.push({ code, reason });
    }

    terminate() {
        this.terminated++;
    }
}

describe('MEM-012 framework WebSocket URL parsing & connection error cleanup', () => {
    it('safely parses request URLs with missing, empty, or malformed Host headers without throwing', () => {
        const matched: Array<{ params: Record<string, string> }> = [];
        const layer = new WebSocketLayer('/d/:domainId/record-conn', (_socket, _req, ctx) => {
            matched.push({ params: { ...ctx.params } });
        });

        const makeCtx = () => ({ params: {}, HydroContext: { args: {} } }) as any;

        for (const headers of [{}, { host: '' }, { host: 'bad host:notaport' }, { host: '[::1' }]) {
            const socket = new FakeSocket();
            const ctx = makeCtx();
            const ok = layer.accept(
                socket as any,
                { url: '/d/system/record-conn?rid=123', headers } as IncomingMessage,
                ctx,
            );
            expect(ok).to.equal(true);
            expect(ctx.params.domainId).to.equal('system');
            expect(ctx.HydroContext.args.domainId).to.equal('system');
            expect(layer.clients.has(socket as any)).to.equal(true);
            socket.emit('close');
            expect(layer.clients.has(socket as any)).to.equal(false);
        }

        expect(matched).to.have.length(4);

        const badUrlSocket = new FakeSocket();
        expect(
            layer.accept(
                badUrlSocket as any,
                { url: 'http://[::1', headers: { host: 'bad host' } } as IncomingMessage,
                makeCtx(),
            ),
        ).to.equal(false);
        expect(
            layer.accept(
                badUrlSocket as any,
                { url: undefined, headers: {} } as IncomingMessage,
                makeCtx(),
            ),
        ).to.equal(false);
    });

    it('closes with 1008 and terminates socket when wsLayers reject or manager.accept throws', async () => {
        const rejections: unknown[] = [];
        const onUnhandled = (reason: unknown) => rejections.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            const warnings: unknown[][] = [];
            const log = { warn: (...args: unknown[]) => warnings.push(args) };

            const layerFailSocket = new FakeSocket();
            await handleWebSocketConnection(
                layerFailSocket as any,
                { url: '/websocket', headers: {} } as IncomingMessage,
                {
                    createContext: () => ({}),
                    wsLayers: [
                        {
                            name: 'broken',
                            func: async () => {
                                throw new Error('wsLayer boom');
                            },
                        },
                    ],
                    wsStack: [],
                    log,
                },
            );
            expect(layerFailSocket.paused).to.equal(true);
            expect(layerFailSocket.closed).to.deep.equal([{ code: 1008, reason: 'Websocket connection error' }]);
            expect(layerFailSocket.terminated).to.equal(1);

            const acceptFailSocket = new FakeSocket();
            await handleWebSocketConnection(
                acceptFailSocket as any,
                { url: '/websocket', headers: {} } as IncomingMessage,
                {
                    createContext: () => ({}),
                    wsLayers: [],
                    wsStack: [
                        {
                            accept() {
                                throw new TypeError('accept boom');
                            },
                        },
                    ],
                    log,
                },
            );
            expect(acceptFailSocket.closed).to.deep.equal([{ code: 1008, reason: 'Websocket connection error' }]);
            expect(acceptFailSocket.terminated).to.equal(1);
            expect(warnings).to.have.length(2);

            const unmatchedSocket = new FakeSocket();
            await handleWebSocketConnection(
                unmatchedSocket as any,
                { url: '/unknown', headers: {} } as IncomingMessage,
                {
                    createContext: () => ({}),
                    wsLayers: [],
                    wsStack: [{ accept: () => false }],
                    log,
                },
            );
            expect(unmatchedSocket.closed).to.deep.equal([{ code: undefined, reason: undefined }]);
            expect(unmatchedSocket.terminated).to.equal(0);

            // Async manager.accept rejection must be caught, close(1008) + terminate, and leave zero unhandledRejection
            const asyncAcceptSocket = new FakeSocket();
            await handleWebSocketConnection(
                asyncAcceptSocket as any,
                { url: '/websocket', headers: {} } as IncomingMessage,
                {
                    createContext: () => ({}),
                    wsLayers: [],
                    wsStack: [
                        {
                            async accept() {
                                throw new Error('async accept boom');
                            },
                        },
                    ],
                    log,
                },
            );
            expect(asyncAcceptSocket.closed).to.deep.equal([{ code: 1008, reason: 'Websocket connection error' }]);
            expect(asyncAcceptSocket.terminated).to.equal(1);

            // Real WebSocketLayer with async callback rejection must remove client, close(1008) + terminate, zero unhandledRejection
            const asyncLayer = new WebSocketLayer('/ws-async', async () => {
                await Promise.resolve();
                throw new Error('async callback boom');
            });
            const asyncLayerSocket = new FakeSocket();
            await handleWebSocketConnection(
                asyncLayerSocket as any,
                { url: '/ws-async', headers: { host: 'localhost' } } as IncomingMessage,
                {
                    createContext: () => ({ params: {}, HydroContext: { args: {} } }),
                    wsLayers: [],
                    wsStack: [asyncLayer],
                    log,
                },
            );
            expect(asyncLayer.clients.size).to.equal(0);
            expect(asyncLayerSocket.closed).to.deep.equal([{ code: 1008, reason: 'Websocket connection error' }]);
            expect(asyncLayerSocket.terminated).to.equal(1);

            // Client disconnecting during wsLayers must not be added to WebSocketLayer.clients
            const disconnectLayer = new WebSocketLayer('/ws-dc', () => {
                throw new Error('should not invoke callback for already-closed socket');
            });
            const dcSocket = new FakeSocket();
            await handleWebSocketConnection(
                dcSocket as any,
                { url: '/ws-dc', headers: { host: 'localhost' } } as IncomingMessage,
                {
                    createContext: () => ({ params: {}, HydroContext: { args: {} } }),
                    wsLayers: [
                        {
                            name: 'slow',
                            func: async () => {
                                await Promise.resolve();
                                dcSocket.readyState = 3; // CLOSED during wsLayers
                            },
                        },
                    ],
                    wsStack: [disconnectLayer],
                    log,
                },
            );
            expect(disconnectLayer.clients.size).to.equal(0);
            expect(dcSocket.closed).to.deep.equal([]);
            expect(
                disconnectLayer.accept(
                    dcSocket as any,
                    { url: '/ws-dc', headers: { host: 'localhost' } } as IncomingMessage,
                    { params: {}, HydroContext: { args: {} } } as any,
                ),
            ).to.equal(false);
            expect(disconnectLayer.clients.size).to.equal(0);

            await new Promise((r) => setTimeout(r, 10));
            expect(rejections).to.deep.equal([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});

describe('MEM-013 WebsocketEventsConnectionManagerHandler & home subscription disposal', () => {
    function loadConnectionModule() {
        const connectionPath = require.resolve('../src/handler/connection.ts');
        const originalLoad = Module._load;
        class BaseConn {
            request: any = { headers: {}, ip: '127.0.0.1' };
            ctx: any;
            sent: any[] = [];
            send(payload: any) {
                this.sent.push(payload);
            }
        }
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === connectionPath) {
                if (request === '../service/server') return { ConnectionHandler: BaseConn };
                if (request === '../model/system') return { default: { get: () => '' } };
                if (request === '../model/token') return { default: { TYPE_SESSION: 0, get: async () => null } };
                if (request === '../model/user') return { default: { getById: async () => ({ _id: 1 }) } };
                if (request === '../error') {
                    return {
                        ForbiddenError: class extends Error {},
                        localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                    };
                }
                if (request === '../utils') {
                    return {
                        Logger: class {
                            info() {}
                            error() {}
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[connectionPath];
            return require(connectionPath) as typeof import('../src/handler/connection');
        } finally {
            Module._load = originalLoad;
            delete require.cache[connectionPath];
        }
    }

    it('disposes all channel listeners on cleanup even when one throws, and handles concurrent disconnect during accept', async () => {
        const { WebsocketEventsConnectionManagerHandler } = loadConnectionModule();
        const handler = new (WebsocketEventsConnectionManagerHandler as any)();

        const disposed: string[] = [];
        let releaseSlowEnable!: () => void;
        const slowEnable = new Promise<void>((resolve) => {
            releaseSlowEnable = resolve;
        });

        handler.ctx = {
            async parallel(event: string, channel: string, _h: any, _priv: boolean, onDispose: (fn: () => void) => void) {
                if (event !== 'subscription/enable') return;
                if (channel === 'c1') {
                    onDispose(() => {
                        disposed.push('c1:throw');
                        throw new Error('dispose failure');
                    });
                    onDispose(() => disposed.push('c1:second'));
                } else if (channel === 'c2') {
                    onDispose(() => disposed.push('c2'));
                } else if (channel === 'slow-cleanup') {
                    onDispose(() => disposed.push('slow-cleanup:before-await'));
                    await slowEnable;
                    onDispose(() => disposed.push('slow-cleanup:after-await'));
                } else if (channel === 'slow-unsub') {
                    await slowEnable;
                    onDispose(() => disposed.push('slow-unsub:late'));
                }
            },
        };

        await handler.accept('c1');
        await handler.accept('c2');
        const pendingCleanup = handler.accept('slow-cleanup');
        await Promise.resolve();

        await handler.cleanup();
        expect(disposed).to.deep.equal(['c1:throw', 'c1:second', 'c2', 'slow-cleanup:before-await']);

        releaseSlowEnable();
        await pendingCleanup;
        expect(disposed).to.deep.equal(['c1:throw', 'c1:second', 'c2', 'slow-cleanup:before-await', 'slow-cleanup:after-await']);

        // Subsequent accept after cleanup must be ignored
        let calledAfterDispose = false;
        handler.ctx.parallel = async () => {
            calledAfterDispose = true;
        };
        await handler.accept('c3');
        expect(calledAfterDispose).to.equal(false);

        // Concurrent unsubscribe during accept must dispose late registrations
        const handler2 = new (WebsocketEventsConnectionManagerHandler as any)();
        let releaseUnsubRace!: () => void;
        const unsubRace = new Promise<void>((resolve) => {
            releaseUnsubRace = resolve;
        });
        const lateDisposed: string[] = [];
        handler2.ctx = {
            async parallel(event: string, _channel: string, _h: any, _priv: boolean, onDispose: (fn: () => void) => void) {
                if (event !== 'subscription/enable') return;
                onDispose(() => lateDisposed.push('early'));
                await unsubRace;
                onDispose(() => lateDisposed.push('late'));
            },
        };
        const accepting = handler2.accept('message:7');
        await Promise.resolve();
        await handler2.unsubscribe({ channels: ['message:7'] });
        expect(lateDisposed).to.deep.equal(['early']);
        releaseUnsubRace();
        await accepting;
        expect(lateDisposed).to.deep.equal(['early', 'late']);
    });

    it('registers user/message listener disposer with onDispose in home.ts', () => {
        const fs = require('node:fs');
        const path = require('node:path');
        const source = fs.readFileSync(path.resolve(__dirname, '../src/handler/home.ts'), 'utf8');
        const start = source.indexOf("ctx.on('subscription/enable'");
        const end = source.indexOf("ctx.on('subscription/subscribe'");
        const block = source.slice(start, end);
        expect(block).to.include('(channel, h, privileged, onDispose)');
        expect(block).to.include("onDispose(\n            h.ctx.on('user/message'");
    });
});

describe('MEM-015 RecordMainConnectionHandler & RecordDetailConnectionHandler cleanup and timer safety', () => {
    function loadRecordHandlers() {
        const recordHandlerPath = require.resolve('../src/handler/record.ts');
        const originalLoad = Module._load;
        let contestGetHandler: () => Promise<any> = async () => ({ domainId: 'system', docId: new ObjectId() });
        let canFilterStatusHandler: () => Promise<boolean> = async () => true;
        let getTeamHandler: () => Promise<any> = async () => null;
        let recordGetHandler: () => Promise<any> = async () => null;
        let readContextProblemHandler: () => Promise<any> = async () => ({ docId: 1, title: 'P1', config: {} });
        let assertSetParticipationHandler: () => Promise<any> = async () => ({ status: { attend: 1 } });
        let applyProjectionHandler: (tdoc: any, rdoc: any) => Promise<any> = async (_t, r) => r;
        let renderHtmlHandler: () => Promise<string> = async () => '<div />';

        const sent: any[] = [];
        const closed: Array<{ code: number; reason: string }> = [];
        const errors: unknown[] = [];
        let userGetCalls = 0;
        let problemGetCalls = 0;

        class StubHandler {
            args: any = { domainId: 'system' };
            user: any = { _id: 1, own: () => false, hasPerm: () => false, hasPriv: () => false };
            active = true;
            translate(text: string) {
                return text;
            }
        }
        class StubConnectionHandler extends StubHandler {
            send(payload: unknown) {
                sent.push(payload);
            }

            close(code: number, reason: string) {
                closed.push({ code, reason });
            }

            async renderHTML() {
                return renderHtmlHandler();
            }

            async onerror(err: unknown) {
                errors.push(err);
            }
        }
        const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const STATUS = {
            STATUS_WAITING: 0,
            STATUS_ACCEPTED: 1,
            STATUS_WRONG_ANSWER: 2,
            STATUS_JUDGING: 20,
            STATUS_COMPILING: 21,
            STATUS_FETCHED: 22,
        };
        const recordStub = {
            RECORD_PRETEST: new ObjectId('000000000000000000000000'),
            RECORD_GENERATE: new ObjectId('000000000000000000000001'),
            RECORD_VERIFY: new ObjectId('000000000000000000000002'),
            PROJECTION_LIST: ['_id', 'domainId', 'uid', 'pid', 'contest', 'lang', 'status', 'score'],
            get: () => recordGetHandler(),
            getMulti: () => ({ project: () => ({ toArray: async () => [] }) }),
        };
        const contestStub = {
            get: () => contestGetHandler(),
            applyProjection: (tdoc: any, rdoc: any) => applyProjectionHandler(tdoc, rdoc),
            canShowRecordForUser: async () => true,
            canShowSelfRecordForUser: async () => true,
            canShowScoreboardForUser: async () => true,
            canFilterRecordStatus: () => canFilterStatusHandler(),
            getParticipationMode: () => 'individual',
            isDone: () => false,
            isClientRequired: () => false,
            isOngoing: () => false,
        };
        const problemStub = {
            PROJECTION_LIST: ['docId', 'title'],
            PROJECTION_PUBLIC: ['docId', 'title'],
            PROJECTION_CONTEST_LIST: ['docId', 'title'],
            getList: async () => {
                problemGetCalls++;
                return {};
            },
            get: async () => {
                problemGetCalls++;
                return { docId: 1, title: 'P1', config: {} };
            },
            getViewableAuthorized: async () => {
                problemGetCalls++;
                return { docId: 1, title: 'P1', config: {} };
            },
            getStatus: async () => null,
        };
        class StubPermissionError extends Error {}
        const errProxy = new Proxy(
            { PermissionError: StubPermissionError },
            { get: (target: Record<string, any>, key: string) => target[key] || class extends Error {} },
        );

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === recordHandlerPath) {
                if (request === 'js-yaml') return { load: (v: unknown) => v };
                if (request === '../error') return errProxy;
                if (request === '../lib/teach-permissions') {
                    return {
                        canManageTeachContainer: () => false,
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canView: false, canViewCode: false, canRejudgeRecords: false }),
                    };
                }
                if (request === '../lib/set-problem-access') return { currentSetProblemPids: async () => null, projectCurrentSetTdoc: async (d: any) => d };
                if (request === '../lib/set-participation-access') return { assertSetParticipation: () => assertSetParticipationHandler() };
                if (request === '../lib/set-permissions') return { canUseSetCapability: async () => true, isSetManager: () => false };
                if (request === '../lib/testdataConfig') return { parseConfig: async (c: unknown) => c };
                if (request === '../model/builtin') return { PERM: { PERM_REJUDGE: 1n, PERM_EDIT_CONTEST: 2n }, PRIV: {}, STATUS, STATUS_TEXTS: {} };
                if (request === '../model/contest') return contestStub;
                if (request === '../model/contest-team') return { getTeam: () => getTeamHandler(), getTeamByMember: async () => null };
                if (request === '../model/problem') return { default: problemStub, ...problemStub };
                if (request === '../model/problem-access') {
                    return {
                        PROBLEM_ACL_INTERNAL_FIELDS: new Set(),
                        readContextViewableProblem: () => readContextProblemHandler(),
                    };
                }
                if (request === '../model/record') return { default: recordStub, ...recordStub };
                if (request === '../model/record-score-cancellation') {
                    return {
                        auditRecordScorePermissionRejection: async () => undefined,
                        buildRecordScoreAction: () => null,
                        cancelRecordScore: async () => ({ rdoc: {} }),
                        getRecordScoreAction: async () => null,
                        recoverCanceledRecord: async () => ({ rdoc: {} }),
                    };
                }
                if (request === '../model/setting') return { langs: {} };
                if (request === '../model/storage') return { default: {} };
                if (request === '../model/system') return { default: { get: () => 20 }, get: () => 20 };
                if (request === '../model/user') {
                    return {
                        default: {
                            getList: async () => {
                                userGetCalls++;
                                return {};
                            },
                            getById: async () => {
                                userGetCalls++;
                                return { _id: 1, uname: 'u1' };
                            },
                        },
                    };
                }
                if (request === '../model/virtual-contest') return { canManageVirtualContest: () => false, virtualContestService: {} };
                if (request === '../service/server') {
                    return {
                        ConnectionHandler: StubConnectionHandler,
                        param: noop,
                        subscribe: noop,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === '../logger') {
                    return { Logger: class { info() {} warn() {} error() {} } };
                }
                if (request === '../utils') return { buildProjection: () => ({}), Time: { week: 1 } };
                if (request === './contest') {
                    return {
                        ContestDetailBaseHandler: StubHandler,
                        assertHomeworkAccessOrHide: async () => undefined,
                        hideAssignRestrictedContest: async () => undefined,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[recordHandlerPath];
            const mod = require(recordHandlerPath) as typeof import('../src/handler/record');
            return {
                RecordMainConnectionHandler: mod.RecordMainConnectionHandler,
                RecordDetailConnectionHandler: mod.RecordDetailConnectionHandler,
                StubPermissionError,
                STATUS,
                sent,
                closed,
                errors,
                getDbCounts: () => ({ userGetCalls, problemGetCalls }),
                setContestGet: (fn: () => Promise<any>) => {
                    contestGetHandler = fn;
                },
                setCanFilterStatus: (fn: () => Promise<boolean>) => {
                    canFilterStatusHandler = fn;
                },
                setGetTeam: (fn: () => Promise<any>) => {
                    getTeamHandler = fn;
                },
                setRecordGet: (fn: () => Promise<any>) => {
                    recordGetHandler = fn;
                },
                setReadContextProblem: (fn: () => Promise<any>) => {
                    readContextProblemHandler = fn;
                },
                setAssertSetParticipation: (fn: () => Promise<any>) => {
                    assertSetParticipationHandler = fn;
                },
                setApplyProjection: (fn: (tdoc: any, rdoc: any) => Promise<any>) => {
                    applyProjectionHandler = fn;
                },
                setRenderHtml: (fn: () => Promise<string>) => {
                    renderHtmlHandler = fn;
                },
            };
        } finally {
            Module._load = originalLoad;
            delete require.cache[recordHandlerPath];
        }
    }

    it('RecordMainConnectionHandler.cleanup cancels throttle, clears queue, and blocks subsequent queueClear', async () => {
        const { RecordMainConnectionHandler, sent } = loadRecordHandlers();
        const handler = new (RecordMainConnectionHandler as any)();
        let canceled = 0;
        const throttleStub = Object.assign(() => undefined, {
            cancel() {
                canceled++;
            },
        });
        handler.throttleQueueClear = throttleStub;
        const row = { _id: new ObjectId(), domainId: 'system', uid: 1, pid: 1 };
        await handler.onRecordChange(row);
        expect(handler.queue.size).to.equal(1);
        expect(handler.queue.get(row._id.toHexString())).to.equal(row);

        await handler.cleanup();
        expect(canceled).to.equal(1);
        expect(handler.queue.size).to.equal(0);
        expect(handler.active).to.equal(false);

        await handler.onRecordChange({ ...row, _id: new ObjectId() });
        expect(handler.queue.size).to.equal(0);
        await handler.queueClear();
        expect(sent).to.deep.equal([]);
    });

    it('RecordMainConnectionHandler aborts after in-flight awaits when cleanup runs without calling close or extra DB queries', async () => {
        const {
            RecordMainConnectionHandler,
            StubPermissionError,
            STATUS,
            closed,
            sent,
            getDbCounts,
            setContestGet,
            setCanFilterStatus,
            setGetTeam,
            setAssertSetParticipation,
        } = loadRecordHandlers();

        const tid = new ObjectId();
        const teamId = new ObjectId();

        // Case 1: cleanup during await contest.get in status-filter check
        let releaseContestGet!: (doc: any) => void;
        setContestGet(
            () =>
                new Promise((resolve) => {
                    releaseContestGet = resolve;
                }),
        );
        let filterChecks = 0;
        setCanFilterStatus(async () => {
            filterChecks++;
            return false;
        });
        const h1 = new (RecordMainConnectionHandler as any)();
        h1.tdoc = { domainId: 'system', docId: tid, setConfig: { mode: 'contest' } };
        h1.tid = tid.toHexString();
        h1.applyProjection = true;
        h1.status = STATUS.STATUS_ACCEPTED;
        const row = { _id: new ObjectId(), domainId: 'system', uid: 1, pid: 1, contest: tid, status: STATUS.STATUS_ACCEPTED };
        await h1.onRecordChange(row);
        expect(h1.queue.size).to.equal(1);
        const p1 = h1.queueClear();
        await h1.cleanup();
        releaseContestGet(null);
        await p1;
        expect(filterChecks).to.equal(0);
        expect(closed).to.deep.equal([]);
        expect(getDbCounts()).to.deep.equal({ userGetCalls: 0, problemGetCalls: 0 });

        // Case 2: cleanup during await contestTeam.getTeam
        let releaseTeam!: (team: any) => void;
        setGetTeam(
            () =>
                new Promise((resolve) => {
                    releaseTeam = resolve;
                }),
        );
        const h2 = new (RecordMainConnectionHandler as any)();
        h2.tdoc = { domainId: 'system', docId: tid };
        h2.tid = tid.toHexString();
        h2.teamId = teamId;
        await h2.onRecordChange({ ...row, contestTeamId: teamId });
        expect(h2.queue.size).to.equal(1);
        const p2 = h2.queueClear();
        await h2.cleanup();
        releaseTeam({ teamId, memberUids: [] });
        await p2;
        expect(closed).to.deep.equal([]);
        expect(getDbCounts()).to.deep.equal({ userGetCalls: 0, problemGetCalls: 0 });

        // Case 3: recheckSetRecordParticipation does not call close when handler.active is false
        setContestGet(async () => ({ domainId: 'system', docId: tid, setConfig: { mode: 'contest' } }));
        let participationChecks = 0;
        setAssertSetParticipation(async () => {
            participationChecks++;
            throw new StubPermissionError('revoked');
        });
        const h3 = new (RecordMainConnectionHandler as any)();
        h3.tdoc = { domainId: 'system', docId: tid, setConfig: { mode: 'contest' } };
        h3.tid = tid.toHexString();
        h3.throttleQueueClear = () => undefined;
        await h3.onRecordChange(row);
        h3.active = false;
        await h3.queueClear();
        expect(participationChecks).to.equal(1);
        expect(closed).to.deep.equal([]);
        expect(sent).to.deep.equal([]);
        expect(getDbCounts()).to.deep.equal({ userGetCalls: 0, problemGetCalls: 0 });
    });

    it('RecordDetailConnectionHandler clears overlapping disconnectTimeout across awaits, cancels on cleanup, and catches async throttleSend rejections from prepare()', async (t) => {
        const {
            RecordDetailConnectionHandler,
            STATUS,
            sent,
            closed,
            errors,
            setContestGet,
            setApplyProjection,
            setRenderHtml,
            setRecordGet,
            setReadContextProblem,
        } = loadRecordHandlers();
        const rejections: unknown[] = [];
        const onUnhandled = (reason: unknown) => rejections.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
            const handler = new (RecordDetailConnectionHandler as any)();
            const rid = new ObjectId();
            const tid = new ObjectId();
            handler.tdoc = { domainId: 'system', docId: tid, rule: 'homework' };
            setContestGet(async () => ({ ...handler.tdoc }));
            handler.rid = rid.toString();
            handler.pdoc = { docId: 1, title: 'P1', config: {} };
            handler.noTemplate = true;
            handler.canViewCode = true;

            const clear = t.mock.method(globalThis, 'clearTimeout');
            const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
            const release = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
            let count = 0;
            setApplyProjection(async (_t, r) => {
                const index = count++;
                started[index].resolve();
                await release[index].promise;
                return r;
            });

            let throttleCanceled = 0;
            const updates: Promise<void>[] = [];
            handler.throttleSend = Object.assign(
                (r: any) => {
                    updates.push(handler.sendUpdate(r));
                },
                {
                    cancel() {
                        throttleCanceled++;
                    },
                },
            );

            // Timers are scheduled on receipt. Projection now runs inside the throttled update.
            const rdoc = { _id: rid, domainId: 'system', uid: 1, pid: 1, contest: tid, status: STATUS.STATUS_ACCEPTED, judging: false };
            await handler.onRecordChange(rdoc);
            await started[0].promise;
            const firstTimer = handler.disconnectTimeout;
            expect(firstTimer).to.not.equal(null);
            await handler.onRecordChange({ ...rdoc, score: 100 });
            await started[1].promise;
            expect(updates).to.have.length(2);
            const secondTimer = handler.disconnectTimeout;
            expect(secondTimer).to.not.equal(null);
            expect(secondTimer).to.not.equal(firstTimer);
            expect(clear.mock.calls.some((call) => call.arguments[0] === firstTimer)).to.equal(true);

            // Both projections are in flight when the connection disappears.
            await handler.cleanup();
            expect(handler.disconnectTimeout).to.equal(null);
            expect(clear.mock.calls.some((call) => call.arguments[0] === secondTimer)).to.equal(true);
            expect(throttleCanceled).to.equal(1);
            expect(handler.active).to.equal(false);
            release[1].resolve();
            await updates[1];
            release[0].resolve();
            await updates[0];
            expect(handler.disconnectTimeout).to.equal(null);
            await handler.sendUpdate(rdoc);
            expect(sent).to.deep.equal([]);
            expect(closed).to.deep.equal([]);

            // Verify real RecordDetailConnectionHandler.prepare() throttleSend wrapper catches async rejections without unhandledRejection
            const rid2 = new ObjectId();
            const rdoc2 = { _id: rid2, domainId: 'system', uid: 1, pid: 1, status: STATUS.STATUS_ACCEPTED, judging: false };
            setRecordGet(async () => rdoc2);
            setReadContextProblem(async () => ({ docId: 1, title: 'P1', config: {} }));
            setRenderHtml(async () => {
                throw new Error('template render failed');
            });
            const handler2 = new (RecordDetailConnectionHandler as any)();
            await handler2.prepare('system', rid2, undefined, false, false);
            await new Promise((r) => setTimeout(r, 30));
            expect(errors).to.have.length(1);
            expect((errors[0] as Error).message).to.equal('template render failed');
            await handler2.cleanup();
            expect(rejections).to.deep.equal([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });
});
