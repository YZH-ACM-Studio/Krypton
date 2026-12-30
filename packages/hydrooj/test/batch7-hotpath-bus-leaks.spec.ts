import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { expect } from 'chai';
import { Context } from 'cordis';
import { BSON, type Collection, type Db, type IndexDescription, MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { STATUS } from '@hydrooj/common';
import { ValidationError } from '../src/error';

(global as any).Hydro = { model: { system: { get: () => '' } }, module: { hash: {} }, ui: {} };
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

let mongoServer: MongoMemoryServer | null = null;
let mongodProc: ChildProcess | null = null;
let mongodTmpDir: string | null = null;
let client: MongoClient;
let database: Db;

async function startMongo(): Promise<string> {
    const candidates = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'];
    const mongodBin = candidates.find((candidate) => fs.existsSync(candidate));
    if (!mongodBin) {
        mongoServer = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        return mongoServer.getUri();
    }
    mongodTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-batch7-idx-'));
    const port = 28620 + Math.floor(Math.random() * 500);
    mongodProc = spawn(mongodBin, [
        '--dbpath', mongodTmpDir,
        '--port', String(port),
        '--bind_ip', '127.0.0.1',
        '--quiet',
        '--logpath', path.join(mongodTmpDir, 'mongod.log'),
    ]);
    const uri = `mongodb://127.0.0.1:${port}/batch7_hotpath`;
    for (let i = 0; i < 50; i++) {
        const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
        try {
            await probe.connect();
            await probe.db().command({ ping: 1 });
            await probe.close();
            return uri;
        } catch {
            await probe.close().catch(() => {});
            await new Promise((r) => setTimeout(r, 150));
        }
    }
    throw new Error('Failed to start local mongod for Batch 7 verification');
}

function planStages(plan: any): string {
    const stages: string[] = [];
    function walk(node: any) {
        if (!node || typeof node !== 'object') return;
        if (node.stage) stages.push(node.indexName ? `${node.stage}(${node.indexName})` : node.stage);
        if (node.inputStage) walk(node.inputStage);
        if (Array.isArray(node.inputStages)) node.inputStages.forEach(walk);
        if (node.queryPlan) walk(node.queryPlan);
        if (Array.isArray(node.stages)) {
            for (const s of node.stages) {
                if (s?.$cursor?.queryPlanner?.winningPlan) walk(s.$cursor.queryPlanner.winningPlan);
            }
        }
    }
    if (plan?.queryPlanner?.winningPlan) walk(plan.queryPlanner.winningPlan);
    else walk(plan);
    return stages.join(' <- ');
}

function loadWithMockedDeps<T>(
    filePath: string,
    resolver: (request: string, parentFilename: string) => unknown,
    extraCleanPaths: string[] = [],
): T {
    const resolvedTarget = require.resolve(filePath);
    const mod = Module as typeof Module & {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const originalLoad = mod._load;
    const savedEntries = new Map<string, NodeModule | undefined>();
    const deleteKey = (key: string) => {
        if (!savedEntries.has(key)) savedEntries.set(key, require.cache[key]);
        delete require.cache[key];
    };
    deleteKey(resolvedTarget);
    for (const extra of extraCleanPaths) deleteKey(require.resolve(extra));
    mod._load = function mockLoad(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        const parentFile = parent?.filename || '';
        const mocked = resolver(request, parentFile);
        if (mocked !== undefined) return mocked;
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require(resolvedTarget) as T;
    } finally {
        mod._load = originalLoad;
        delete require.cache[resolvedTarget];
        for (const [key, prev] of savedEntries) {
            if (prev) require.cache[key] = prev;
            else delete require.cache[key];
        }
    }
}

function makeDbShim(targetDb: Db, failures: string[]) {
    return {
        collection: (name: string) => targetDb.collection(name),
        clearIndexes: async () => {},
        ensureIndexes: async <T>(coll: Collection<T>, ...indexes: IndexDescription[]) => {
            for (const index of indexes) {
                try {
                    await coll.createIndexes([index]);
                } catch (err: any) {
                    failures.push(`${coll.collectionName}.${index.name}: ${err?.message || err}`);
                }
            }
        },
    };
}

describe('Batch 7: OJ Backend Hot-Path, Bus & Leaks', () => {
    before(async () => {
        const uri = await startMongo();
        client = new MongoClient(uri);
        await client.connect();
        database = client.db('batch7_hotpath');
        await database.dropDatabase();
    });

    after(async () => {
        await client?.close().catch(() => {});
        if (mongodProc) {
            mongodProc.kill('SIGTERM');
            await new Promise<void>((resolve) => {
                mongodProc?.once('exit', () => resolve());
                setTimeout(resolve, 2000);
            });
            mongodProc = null;
        }
        if (mongodTmpDir) {
            fs.rmSync(mongodTmpDir, { recursive: true, force: true });
            mongodTmpDir = null;
        }
        if (mongoServer) {
            await mongoServer.stop();
            mongoServer = null;
        }
    });

    describe('MEM-017: model/task.ts change stream polling guard, error isolation & disposal', () => {
        it('prevents duplicate polling loops on repeated error events, isolates handler/insert/change errors, and cleans up on dispose', async () => {
            const prevInstance = process.env.NODE_APP_INSTANCE;
            process.env.NODE_APP_INSTANCE = '0';
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => unhandled.push(reason);
            process.on('unhandledRejection', onUnhandled);

            try {
                const stream = new EventEmitter() as EventEmitter & { close: () => Promise<void> };
                let closeCalls = 0;
                stream.close = async () => {
                    closeCalls++;
                    throw new Error('simulated stream close failure');
                };

                let activeFinds = 0;
                let maxConcurrentFinds = 0;
                let totalFinds = 0;
                let insertCalls = 0;
                const polledQueue: any[] = [
                    { _id: new ObjectId(), ack: [], event: 'test/fail', payload: BSON.EJSON.stringify(['boom']) },
                    { _id: new ObjectId(), ack: [], event: 'test/ok', payload: BSON.EJSON.stringify(['recovered']) },
                ];

                const collEventStub = {
                    watch: () => stream,
                    async insertOne() {
                        insertCalls++;
                        throw new Error('simulated insert failure');
                    },
                    async findOneAndUpdate() {
                        totalFinds++;
                        activeFinds++;
                        maxConcurrentFinds = Math.max(maxConcurrentFinds, activeFinds);
                        await new Promise((r) => setTimeout(r, 15));
                        activeFinds--;
                        return polledQueue.shift() || null;
                    },
                };

                const handledEvents: Array<{ event: string; arg: unknown }> = [];
                const busStub = {
                    on() {},
                    async parallel(event: string, arg: unknown) {
                        handledEvents.push({ event, arg });
                        if (event === 'test/fail' || event === 'change/fail') {
                            throw new Error(`listener failure for ${event}`);
                        }
                    },
                };

                const taskMod = loadWithMockedDeps<typeof import('../src/model/task')>(
                    path.resolve(__dirname, '../src/model/task.ts'),
                    (request, parentFile) => {
                        if (!parentFile.endsWith('/model/task.ts')) return undefined;
                        if (request === '../service/db') {
                            return {
                                __esModule: true,
                                default: {
                                    collection: (name: string) => (name === 'event' ? collEventStub : {}),
                                    ensureIndexes: async () => {},
                                },
                            };
                        }
                        if (request === '../service/bus') return { __esModule: true, default: busStub };
                        return undefined;
                    },
                );

                const ctxEmitter = new EventEmitter();
                const fakeCtx: any = {
                    on: (name: string, fn: (...args: any[]) => void) => {
                        ctxEmitter.on(name, fn);
                    },
                };
                await taskMod.apply(fakeCtx);

                // 1) Guard collEvent.insertOne failure on bus/broadcast
                ctxEmitter.emit('bus/broadcast', 'user/delcache', ['"sys"'], null);
                await new Promise((r) => setTimeout(r, 10));
                expect(insertCalls).to.equal(1);

                // 2) Guard stream 'change' handler errors
                stream.emit('change', {
                    operationType: 'insert',
                    fullDocument: { _id: new ObjectId(), ack: [], event: 'change/fail', payload: BSON.EJSON.stringify(['x']) },
                });
                await new Promise((r) => setTimeout(r, 10));
                expect(handledEvents.some((e) => e.event === 'change/fail')).to.equal(true);

                // 3) Multiple 'error' events must spawn ONLY ONE fallback polling loop
                stream.emit('error', new Error('not a replica set 1'));
                stream.emit('error', new Error('not a replica set 2'));
                stream.emit('error', new Error('not a replica set 3'));

                // Wait until both queued events (one throwing, one succeeding) have been drained
                await new Promise((r) => setTimeout(r, 90));
                expect(maxConcurrentFinds).to.equal(1);
                expect(handledEvents.some((e) => e.event === 'test/fail')).to.equal(true);
                expect(handledEvents.some((e) => e.event === 'test/ok' && e.arg === 'recovered')).to.equal(true);

                // 4) Dispose stops the loop immediately and closes the stream cleanly
                ctxEmitter.emit('dispose');
                const findsAtDispose = totalFinds;
                expect(closeCalls).to.equal(1);
                await new Promise((r) => setTimeout(r, 80));
                expect(totalFinds).to.be.at.most(findsAtDispose + 1);

                // Emitting 'error' after dispose must never restart polling
                stream.emit('error', new Error('late error after dispose'));
                await new Promise((r) => setTimeout(r, 50));
                expect(totalFinds).to.be.at.most(findsAtDispose + 1);
                expect(unhandled).to.deep.equal([]);
            } finally {
                process.off('unhandledRejection', onUnhandled);
                if (prevInstance === undefined) delete process.env.NODE_APP_INSTANCE;
                else process.env.NODE_APP_INSTANCE = prevInstance;
            }
        });
    });

    describe('PERF-159: UserModel secondary cache indexes, self-broadcast skip & batched invalidation', () => {
        it('evicts in O(domains_for_user) without scanning cache.keys(), skips self-originated re-eviction, and batches UserModel.inc', async () => {
            const userDb = client.db('batch7_user_cache');
            await userDb.dropDatabase();

            const realApp = new Context();
            const { ApiMixin } = require('../src/context') as typeof import('../src/context');
            await realApp.plugin(ApiMixin);

            const prevApp = (global as any).app;
            (global as any).app = realApp;
            const prevBus = (global as any).bus;
            (global as any).bus = realApp;

            const busMod = loadWithMockedDeps<typeof import('../src/service/bus')>(
                path.resolve(__dirname, '../src/service/bus.ts'),
                (request) => {
                    if (request === '@hydrooj/utils/lib/locate-pm2') return { __esModule: true, default: null };
                    return undefined;
                },
            );

            const events: string[] = [];
            const observedBroadcasts: Array<{ content: unknown; origin: unknown }> = [];
            realApp.on('user/delcache', (content, origin) => {
                observedBroadcasts.push({ content, origin });
            });
            realApp.on('bus/broadcast', (event, payload) => {
                events.push(`broadcast:${String(event)}`);
                return (realApp.parallel as any)(event, ...(payload as any[]));
            });

            try {
                const realUser = userDb.collection('user');
                const realVUser = userDb.collection('vuser');
                const realGroup = userDb.collection('user.group');
                const realDomainUser = userDb.collection('domain.user');

                const trackedUser = new Proxy(realUser, {
                    get(target, prop, receiver) {
                        if (prop === 'updateMany') {
                            return async (...args: any[]) => {
                                events.push('db:user.updateMany');
                                return (target.updateMany as any)(...args);
                            };
                        }
                        if (prop === 'findOneAndUpdate') {
                            return async (...args: any[]) => {
                                events.push('db:user.findOneAndUpdate');
                                return (target.findOneAndUpdate as any)(...args);
                            };
                        }
                        return Reflect.get(target, prop, receiver);
                    },
                });

                const domainStub = {
                    get: async (domainId: string) => ({ _id: domainId, roles: {} }),
                    getDomainUser: async (domainId: string, udoc: any) => ({ domainId, uid: udoc._id, join: true, role: 'default', perm: 0n }),
                    getDomainUserMulti: (domainId: string, uids: number[]) => realDomainUser.find({ domainId, uid: { $in: uids } }),
                    getMultiUserInDomain: (domainId: string, q: any) => realDomainUser.find({ domainId, ...q }),
                };

                const userMod = loadWithMockedDeps<typeof import('../src/model/user')>(
                    path.resolve(__dirname, '../src/model/user.ts'),
                    (request, parentFile) => {
                        if (!parentFile.endsWith('/model/user.ts')) return undefined;
                        if (request === '../service/db') {
                            return {
                                __esModule: true,
                                default: {
                                    collection: (name: string) => {
                                        if (name === 'user') return trackedUser;
                                        if (name === 'vuser') return realVUser;
                                        if (name === 'user.group') return realGroup;
                                        return userDb.collection(name);
                                    },
                                    ensureIndexes: async () => {},
                                },
                            };
                        }
                        if (request === '../service/bus') return { __esModule: true, default: realApp, parallelAllSettled: busMod.parallelAllSettled };
                        if (request === './domain') return { __esModule: true, default: domainStub };
                        if (request === './setting') return { SETTINGS_BY_KEY: {}, DOMAIN_USER_SETTINGS_BY_KEY: {}, FLAG_PUBLIC: 1, FLAG_PRIVATE: 2 };
                        if (request === './system') return { __esModule: true, default: { get: () => 0 } };
                        if (request === './token') return { __esModule: true, default: { delByUid: async () => {} } };
                        return undefined;
                    },
                );

                const UserModel = userMod.default;
                const seedUsers = Array.from({ length: 60 }, (_, idx) => {
                    const id = idx + 1;
                    return {
                        _id: id,
                        uname: `User${id}`,
                        unameLower: `user${id}`,
                        mail: `u${id}@example.com`,
                        mailLower: `u${id}@example.com`,
                        priv: PRIV.PRIV_USER_PROFILE,
                        rp: 0,
                    };
                });
                await realUser.insertMany(seedUsers as any[]);

                // Warm cache across 3 domains
                for (let id = 1; id <= 60; id++) {
                    await UserModel.getById('d1', id);
                    if (id <= 10) await UserModel.getById('d2', id);
                    if (id <= 5) await UserModel.getById('d3', id);
                }

                // Overwriting an existing key (reason === 'set') must NOT drop secondary index entries
                const u1 = UserModel.cache.get('id/1/d1')!;
                UserModel.cache.set('id/1/d1', u1);

                let keysScanCalls = 0;
                const origKeys = UserModel.cache.keys.bind(UserModel.cache);
                UserModel.cache.keys = (() => {
                    keysScanCalls++;
                    return origKeys();
                }) as typeof UserModel.cache.keys;

                let deleteCalls = 0;
                const origDelete = UserModel.cache.delete.bind(UserModel.cache);
                UserModel.cache.delete = ((key: string) => {
                    deleteCalls++;
                    return origDelete(key);
                }) as typeof UserModel.cache.delete;

                // 1) Evict user 1 (cached in 3 domains -> 9 keys total)
                // Self-originated broadcast must NOT trigger a second local re-eviction
                observedBroadcasts.length = 0;
                deleteCalls = 0;
                userMod.deleteUserCache(seedUsers[0]);
                expect(keysScanCalls).to.equal(0);
                expect(deleteCalls).to.equal(9); // exactly 3 keys x 3 domains, NOT 18
                expect(observedBroadcasts).to.have.length(1);
                expect(observedBroadcasts[0].content).to.equal(JSON.stringify({ uname: 'User1', mail: 'u1@example.com', _id: 1 }));
                expect(UserModel.cache.has('id/1/d1')).to.equal(false);
                expect(UserModel.cache.has('name/user1/d2')).to.equal(false);
                expect(UserModel.cache.has('mail/u1@example.com/d3')).to.equal(false);
                expect(UserModel.cache.has('id/2/d1')).to.equal(true);

                // 2) Domain invalidation evicts ONLY keys in 'd3' without scanning other domains
                deleteCalls = 0;
                userMod.deleteUserCache('d3');
                expect(keysScanCalls).to.equal(0);
                expect(deleteCalls).to.equal(12); // users 2..5 x 3 keys in d3
                expect(UserModel.cache.has('id/2/d3')).to.equal(false);
                expect(UserModel.cache.has('id/2/d2')).to.equal(true);
                expect(UserModel.cache.has('id/2/d1')).to.equal(true);

                // 3) External broadcast (different/missing origin) MUST still evict locally
                deleteCalls = 0;
                await realApp.parallel('user/delcache', JSON.stringify({ _id: 2, uname: 'User2', mail: 'u2@example.com' }));
                expect(keysScanCalls).to.equal(0);
                expect(deleteCalls).to.equal(6); // user 2 in d1 and d2
                expect(UserModel.cache.has('id/2/d1')).to.equal(false);
                expect(UserModel.cache.has('id/2/d2')).to.equal(false);

                // 4) UserModel.inc batches invalidation into ONE broadcast AFTER DB updateMany
                events.length = 0;
                observedBroadcasts.length = 0;
                await UserModel.inc([3, 4, 5], 'rp', 10);
                expect(keysScanCalls).to.equal(0);
                expect(events).to.deep.equal(['db:user.updateMany', 'broadcast:user/delcache']);
                expect(observedBroadcasts).to.have.length(1);
                expect(JSON.parse(observedBroadcasts[0].content as string)).to.have.length(3);
                expect(UserModel.cache.has('id/3/d1')).to.equal(false);
                expect(UserModel.cache.has('id/4/d2')).to.equal(false);
                expect(UserModel.cache.has('id/5/d1')).to.equal(false);
                expect(UserModel.cache.has('id/6/d1')).to.equal(true);

                // 5) Remote batched payload also evicts every listed user cleanly
                await realApp.parallel(
                    'user/delcache',
                    JSON.stringify([
                        { _id: 6, uname: 'User6', mail: 'u6@example.com' },
                        { _id: 7, uname: 'User7', mail: 'u7@example.com' },
                    ]),
                    'remote-worker-origin',
                );
                expect(UserModel.cache.has('id/6/d1')).to.equal(false);
                expect(UserModel.cache.has('id/7/d1')).to.equal(false);
                expect(UserModel.cache.has('id/8/d1')).to.equal(true);
            } finally {
                (global as any).app = prevApp;
                (global as any).bus = prevBus;
            }
        });
    });

    describe('ARCH-031: ContestTeamCodeHandler awaits async broadcast listeners and aggregates rejections', () => {
        it('awaits contest/team-code-snapshot listeners, records saved_with_wakeup_errors & notificationFailures, and avoids unhandledRejection', async () => {
            const unhandled: unknown[] = [];
            const onUnhandled = (reason: unknown) => unhandled.push(reason);
            process.on('unhandledRejection', onUnhandled);

            const prevApp = (global as any).app;
            const prevHydro = (global as any).Hydro;
            try {
                const testApp = new Context();
                const { ApiMixin } = require('../src/context') as typeof import('../src/context');
                await testApp.plugin(ApiMixin);
                (global as any).app = testApp;

                const busMod = loadWithMockedDeps<typeof import('../src/service/bus')>(
                    path.resolve(__dirname, '../src/service/bus.ts'),
                    (request) => {
                        if (request === '@hydrooj/utils/lib/locate-pm2') return { __esModule: true, default: null };
                        return undefined;
                    },
                );
                busMod.apply(testApp);

                const contestId = new ObjectId();
                const teamId = new ObjectId();
                const snapOkId = new ObjectId();
                const snapFailId = new ObjectId();
                const auditDocs: any[] = [];
                const listenerTimeline: string[] = [];

                testApp.on('contest/team-code-snapshot', async (payload) => {
                    await new Promise((r) => setTimeout(r, 15));
                    listenerTimeline.push(`l1:${payload.targetUid}`);
                    if (payload.targetUid === 12) throw new Error('ws_send_failed');
                });
                testApp.on('contest/team-code-snapshot', async (payload) => {
                    await new Promise((r) => setTimeout(r, 25));
                    listenerTimeline.push(`l2:${payload.targetUid}`);
                    if (payload.targetUid === 12) throw new Error('mark_notified_failed');
                });

                (global as any).Hydro = {
                    model: {
                        vigilguard: {
                            clientSessionKeyFromSession: () => 'sid-1',
                            assertActiveTeamVirtualPrintSession: async () => ({ clientVersion: '1.5.0' }),
                        },
                    },
                };

                const noopDecorator = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
                const handlerMod = loadWithMockedDeps<typeof import('../src/handler/contest-team-code')>(
                    path.resolve(__dirname, '../src/handler/contest-team-code.ts'),
                    (request, parentFile) => {
                        if (!parentFile.endsWith('/handler/contest-team-code.ts')) return undefined;
                        if (request === '../service/bus') return busMod;
                        if (request === '../service/server') {
                            return {
                                Handler: class {
                                    response: { body?: any } = {};
                                    user = { _id: 10 };
                                    session = {};
                                },
                                param: noopDecorator,
                                Types: new Proxy({}, { get: () => () => ({}) }),
                            };
                        }
                        if (request === '../service/vigil-bridge') return { getTeamCodePresenceOnVigil: async () => [] };
                        if (request === './contest') return { hideAssignRestrictedContest: async () => {} };
                        if (request === '../model/contest') return {};
                        if (request === '../model/contest-team') return {};
                        if (request === '../model/contest-team-code') {
                            return {
                                MAX_TEAM_CODE_BYTES: 65536,
                                teamCodeAuditMetadata: () => ({ codeBytes: 12, codeHash: 'abc' }),
                                snapshotState: () => 'pending',
                                createSnapshots: async () => [
                                    {
                                        _id: snapOkId,
                                        teamId,
                                        senderUid: 10,
                                        targetUid: 11,
                                        problemId: 501,
                                        pid: 'P0501',
                                        title: 'A',
                                        language: 'cc.cc20o2',
                                        clientVersion: '1.5.0',
                                        sequence: 1,
                                        createdAt: new Date(),
                                        code: 'int main(){}',
                                    },
                                    {
                                        _id: snapFailId,
                                        teamId,
                                        senderUid: 10,
                                        targetUid: 12,
                                        problemId: 501,
                                        pid: 'P0501',
                                        title: 'A',
                                        language: 'cc.cc20o2',
                                        clientVersion: '1.5.0',
                                        sequence: 1,
                                        createdAt: new Date(),
                                        code: 'int main(){}',
                                    },
                                ],
                            };
                        }
                        if (request === '../model/oplog') {
                            return {
                                add: async (doc: any) => {
                                    listenerTimeline.push('audit');
                                    auditDocs.push(doc);
                                },
                            };
                        }
                        if (request === '../model/user') {
                            return {
                                __esModule: true,
                                default: {
                                    getListForRender: async () => ({
                                        10: { uname: 'cap', displayName: 'Cap' },
                                        11: { uname: 'm1', displayName: 'M1' },
                                        12: { uname: 'm2', displayName: 'M2' },
                                    }),
                                },
                            };
                        }
                        return undefined;
                    },
                );

                const h: any = Reflect.construct(handlerMod.ContestTeamCodeHandler, []);
                h.domainId = 'system';
                h.user = { _id: 10 };
                h.session = {};
                h.team = { teamId, memberUids: [10, 11, 12], captainUid: 10 };
                h.response = {};

                await h.postSend('system', contestId, 501, ['11', '12'], 'cc.cc20o2', 'int main(){}');
                await new Promise((r) => setTimeout(r, 40));

                // Both async listeners for BOTH targets MUST settle before audit runs
                expect(listenerTimeline).to.deep.equal(['l1:11', 'l2:11', 'l1:12', 'l2:12', 'audit']);
                expect(auditDocs).to.have.length(1);
                expect(auditDocs[0].result).to.equal('saved_with_wakeup_errors');
                expect(auditDocs[0].notificationFailures).to.deep.equal([
                    { snapshotId: snapFailId.toHexString(), targetUid: 12 },
                ]);
                expect(h.response.body.notificationFailures).to.deep.equal([
                    { snapshotId: snapFailId.toHexString(), targetUid: 12 },
                ]);
                expect(unhandled).to.deep.equal([]);
            } finally {
                process.off('unhandledRejection', onUnhandled);
                (global as any).app = prevApp;
                (global as any).Hydro = prevHydro;
            }
        });
    });

    describe('PERF-148: ProblemSetAccessService.evaluateMany batches enrollments and deduplicates group lookups', () => {
        it('loads enrollments in one $in query on document.status and calls findStudentGroupIds once across 20 sets', async () => {
            const accessDb = client.db('batch7_ps_access');
            await accessDb.dropDatabase();

            const statusColl = accessDb.collection('document.status');
            await statusColl.createIndex(
                { domainId: 1, docType: 1, uid: 1, enroll: 1, docId: 1 },
                { name: 'training', sparse: true },
            );

            let multiStatusCalls = 0;
            let lastStatusFilter: any = null;
            const accessMod = loadWithMockedDeps<typeof import('../src/model/problem-set-access')>(
                path.resolve(__dirname, '../src/model/problem-set-access.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/problem-set-access.ts')) return undefined;
                    if (request === '../service/db') return { __esModule: true, default: { collection: (n: string) => accessDb.collection(n) } };
                    if (request === './document') {
                        return {
                            TYPE_TRAINING: 40,
                            coll: accessDb.collection('document'),
                            getMultiStatus: (domainId: string, docType: number, args: any) => {
                                multiStatusCalls++;
                                lastStatusFilter = { ...args, docType, domainId };
                                return statusColl.find(lastStatusFilter);
                            },
                        };
                    }
                    return undefined;
                },
            );

            const sets = Array.from({ length: 20 }, (_, i) => ({
                _id: new ObjectId(),
                domainId: 'system',
                docType: 40,
                docId: new ObjectId(),
                owner: 7,
                kind: 'problem_set',
                title: `Set ${i}`,
                dag: [],
            }));
            const enrolledIds = new Set([String(sets[0].docId), String(sets[5].docId), String(sets[19].docId)]);
            await statusColl.insertMany([
                ...sets.map((s) => ({
                    domainId: 'system',
                    docType: 40,
                    docId: s.docId,
                    uid: 42,
                    enroll: enrolledIds.has(String(s.docId)) ? 1 : 0,
                })),
                { domainId: 'system', docType: 40, docId: sets[1].docId, uid: 99, enroll: 1 },
            ]);

            let groupLookupCalls = 0;
            const service = new accessMod.ProblemSetAccessService({
                entitlements: accessDb.collection('access.entitlements') as any,
                courses: accessDb.collection('document') as any,
                findStudentGroupIds: async () => {
                    groupLookupCalls++;
                    return new Set();
                },
            });

            const viewer = {
                _id: 42,
                hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_VIEW_TRAINING),
                hasPriv: () => false,
                own: () => false,
            };

            // Include a duplicate problem set and a non-problem-set course
            const mixedTdocs = [...sets, sets[0], { domainId: 'system', docId: new ObjectId(), owner: 7, kind: 'course', dag: [] }];
            const decisions = await service.evaluateMany('system', viewer, mixedTdocs as any);

            expect(groupLookupCalls).to.equal(1);
            expect(multiStatusCalls).to.equal(1);
            expect(lastStatusFilter.docId.$in).to.have.length(20); // deduplicated and excludes course
            for (const set of sets) {
                const d = decisions.get(String(set.docId));
                expect(d?.accessible).to.equal(true);
                expect(d?.enrolled).to.equal(enrolledIds.has(String(set.docId)));
            }

            // Guest uid=0 must make ZERO enrollment queries
            multiStatusCalls = 0;
            const guestDecisions = await service.evaluateMany('system', { ...viewer, _id: 0 }, sets as any);
            expect(multiStatusCalls).to.equal(0);
            expect(guestDecisions.get(String(sets[0].docId))?.enrolled).to.equal(false);

            // Pre-populated enrollments map must make ZERO enrollment queries
            multiStatusCalls = 0;
            const preloaded = new Map(sets.map((s) => [String(s.docId), true]));
            const preDecisions = await service.evaluateMany('system', viewer, sets as any, preloaded);
            expect(multiStatusCalls).to.equal(0);
            expect(preDecisions.get(String(sets[1].docId))?.enrolled).to.equal(true);
        });
    });

    describe('PERF-151: document problemReference partial index & ProblemModel.listActiveDataWriteContainers', () => {
        it('creates partial index problemReference (not sparse) and hits IXSCAN(problemReference)', async () => {
            const docDb = client.db('batch7_problem_ref');
            await docDb.dropDatabase();
            const failures: string[] = [];
            const dbShim = makeDbShim(docDb, failures);

            const docMod = loadWithMockedDeps<typeof import('../src/model/document')>(
                path.resolve(__dirname, '../src/model/document.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/document.ts')) return undefined;
                    if (request === '../service/db') return { __esModule: true, default: dbShim };
                    if (request === '../service/bus') return { __esModule: true, default: { parallel: async () => {}, on() {} } };
                    return undefined;
                },
            );
            await docMod.apply({ on() {}, db: dbShim } as any);
            expect(failures).to.deep.equal([]);

            const docColl = docDb.collection('document');
            const indexes = new Map((await docColl.indexes()).map((idx) => [idx.name, idx]));
            const refIdx = indexes.get('problemReference');
            expect(refIdx).to.not.equal(undefined);
            expect(refIdx?.key).to.deep.equal({ docType: 1, 'reference.domainId': 1, 'reference.pid': 1 });
            expect(refIdx?.partialFilterExpression).to.deep.equal({ 'reference.pid': { $exists: true } });
            expect(refIdx?.sparse).to.equal(undefined);

            // Seed 300 regular problems + 2 wrapper problems referencing system/100
            const regularProblems = Array.from({ length: 300 }, (_, i) => ({
                _id: new ObjectId(),
                domainId: 'system',
                docType: 10,
                docId: i + 1,
                title: `P${i + 1}`,
            }));
            await docColl.insertMany([
                ...regularProblems,
                { _id: new ObjectId(), domainId: 'contest-a', docType: 10, docId: 5001, reference: { domainId: 'system', pid: 100 } },
                { _id: new ObjectId(), domainId: 'contest-b', docType: 10, docId: 5002, reference: { domainId: 'system', pid: 100 } },
                { _id: new ObjectId(), domainId: 'contest-c', docType: 10, docId: 5003, reference: { domainId: 'system', pid: 200 } },
            ]);

            const explain = await docColl
                .find({ docType: 10, 'reference.domainId': 'system', 'reference.pid': 100 }, { projection: { domainId: 1, docId: 1 } })
                .explain('executionStats');
            const stages = planStages(explain);
            expect(stages).to.include('IXSCAN(problemReference)');
            expect(stages).not.to.include('COLLSCAN');
            expect(explain.executionStats.nReturned).to.equal(2);
            expect(explain.executionStats.totalKeysExamined).to.equal(2);
        });
    });

    describe('PERF-106: record pendingQueue partial index & JudgeQueue/Stuck/Rejudge indexed queries', () => {
        it('uses IXSCAN(pendingQueue) across queue aggregation, stuck listing, and stuckOnly rejudge while preserving payload & excluding manualPending', async () => {
            const recDb = client.db('batch7_judgeops');
            await recDb.dropDatabase();
            const failures: string[] = [];
            const dbShim = makeDbShim(recDb, failures);

            const recMod = loadWithMockedDeps<typeof import('../src/model/record')>(
                path.resolve(__dirname, '../src/model/record.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/record.ts')) return undefined;
                    if (request === '../service/db') return { __esModule: true, default: dbShim };
                    if (request === './domain') return { __esModule: true, default: {} };
                    if (request === './message') return { __esModule: true, default: {} };
                    if (request === './problem') return { __esModule: true, default: {} };
                    if (request === './system') return { __esModule: true, default: { get: () => '' } };
                    if (request === './task') return { __esModule: true, default: {} };
                    if (request === './practice-integrity') return { assertTrustedPracticeContextBinding: () => {} };
                    if (request === './contest-team-gate') return { withContestTeamReadBoundary: (_d: any, _c: any, fn: any) => fn() };
                    return undefined;
                },
            );
            await recMod.apply({ on() {} } as any);
            expect(failures).to.deep.equal([]);

            const recColl = recDb.collection('record');
            const indexes = new Map((await recColl.indexes()).map((idx) => [idx.name, idx]));
            const pqIdx = indexes.get('pendingQueue');
            expect(pqIdx).to.not.equal(undefined);
            expect(pqIdx?.key).to.deep.equal({ domainId: 1, status: 1, _id: 1 });
            expect(pqIdx?.partialFilterExpression).to.deep.equal({
                status: {
                    $in: [STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED],
                },
            });

            const nowSec = Math.floor(Date.now() / 1000);
            const oidAgo = (minAgo: number, seq = 0) => {
                const oid = ObjectId.createFromTime(nowSec - minAgo * 60);
                const bytes = Buffer.from(oid.id);
                bytes.writeUInt32BE(seq, 8);
                return new ObjectId(bytes);
            };

            // Seed 250 completed records (outside partial index) + 5 manualPending WAITING (judgeAt != null)
            // + active queued/stuck records
            const docs: any[] = [];
            for (let i = 0; i < 250; i++) {
                docs.push({
                    _id: oidAgo(30 + (i % 1000), i + 1),
                    domainId: 'system',
                    pid: 100,
                    uid: 10,
                    status: i % 2 === 0 ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
                    judgeAt: new Date(),
                    lang: 'cc',
                });
            }
            for (let i = 0; i < 5; i++) {
                docs.push({
                    _id: oidAgo(25, 1000 + i),
                    domainId: 'system',
                    pid: 101,
                    uid: 10,
                    status: STATUS.STATUS_WAITING,
                    judgeAt: new Date(),
                    manualPending: true,
                    lang: '_',
                });
            }
            const oldestStuckWaiting = oidAgo(20, 2001);
            const stuckJudging = oidAgo(15, 2002);
            const recentWaiting = oidAgo(2, 2003);
            const recentCompiling = oidAgo(1, 2004);
            const recentFetched = oidAgo(1, 2005);
            docs.push(
                { _id: oldestStuckWaiting, domainId: 'system', pid: 102, uid: 11, status: STATUS.STATUS_WAITING, judgeAt: null, lang: 'cc' },
                { _id: stuckJudging, domainId: 'system', pid: 102, uid: 12, status: STATUS.STATUS_JUDGING, judgeAt: null, lang: 'py' },
                { _id: recentWaiting, domainId: 'system', pid: 103, uid: 13, status: STATUS.STATUS_WAITING, judgeAt: null, lang: 'cc' },
                { _id: recentCompiling, domainId: 'system', pid: 103, uid: 14, status: STATUS.STATUS_COMPILING, judgeAt: null, lang: 'cc' },
                { _id: recentFetched, domainId: 'system', pid: 103, uid: 15, status: STATUS.STATUS_FETCHED, judgeAt: null, lang: 'cc' },
                // Different domain should not pollute system queue
                { _id: oidAgo(40, 2006), domainId: 'other', pid: 102, uid: 11, status: STATUS.STATUS_WAITING, judgeAt: null, lang: 'cc' },
            );
            await recColl.insertMany(docs);

            let statCalled = 0;
            const recordStub = {
                coll: recColl,
                RECORD_PRETEST: new ObjectId('000000000000000000000000'),
                RECORD_GENERATE: new ObjectId('000000000000000000000001'),
                RECORD_VERIFY: new ObjectId('000000000000000000000002'),
                count: (domainId: string, q: any) => recColl.countDocuments({ domainId, ...q }),
                getMulti: (domainId: string, q: any) => recColl.find({ domainId, ...q }),
                stat: async () => {
                    statCalled++;
                    throw new Error('record.stat must not be called by JudgeQueueHandler');
                },
            };

            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            const judgeopsMod = loadWithMockedDeps<typeof import('../src/handler/judgeops')>(
                path.resolve(__dirname, '../src/handler/judgeops.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/judgeops.ts')) return undefined;
                    if (request === 'hydrooj') {
                        return {
                            Context: class {},
                            Handler: class {
                                response: { status?: number; body?: any } = {};
                                user = { _id: 2, uname: 'worker' };
                                checkPerm() {}
                            },
                            OplogModel: { log: async () => {} },
                            param: noop,
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        };
                    }
                    if (request === '../lib/auth-token') return { requireAuthToken: async () => {} };
                    if (request === '../lib/rejudge-eligibility') {
                        return { filterRejudgeRecords: async (_d: string, rdocs: any[]) => ({ eligible: rdocs, skippedLockedLegacy: 0 }) };
                    }
                    if (request === '../model/builtin') return { PERM: { PERM_REJUDGE_PROBLEM: 1n }, STATUS };
                    if (request === '../model/record') return { __esModule: true, default: recordStub };
                    if (request === '../model/system') return { __esModule: true, default: { get: () => 'system' } };
                    return undefined;
                },
            );

            // 1) JudgeQueueHandler.get returns exact pending breakdown + oldestPendingAgeSec + pulse without calling record.stat
            const queueHandler: any = Reflect.construct(judgeopsMod.JudgeQueueHandler, []);
            queueHandler.response = {};
            queueHandler.user = { _id: 2, uname: 'worker' };
            await queueHandler.get();
            expect(statCalled).to.equal(0);
            expect(queueHandler.response.body.domainId).to.equal('system');
            expect(queueHandler.response.body.pending).to.deep.equal({
                waiting: 2,
                judging: 1,
                compiling: 1,
                fetched: 1,
            });
            expect(queueHandler.response.body.totalPending).to.equal(5);
            expect(queueHandler.response.body.oldestPendingAgeSec).to.be.within(1150, 1250);
            expect(queueHandler.response.body.pulse.d5min).to.equal(3);
            expect(queueHandler.response.body.pulse.day).to.be.greaterThan(5);

            // 2) JudgeStuckHandler.get returns only the 2 genuinely stuck pending records
            const stuckHandler: any = Reflect.construct(judgeopsMod.JudgeStuckHandler, []);
            stuckHandler.response = {};
            stuckHandler.user = { _id: 2, uname: 'worker' };
            await stuckHandler.get();
            expect(stuckHandler.response.body.records.map((r: any) => r.rid)).to.deep.equal([
                oldestStuckWaiting.toHexString(),
                stuckJudging.toHexString(),
            ]);

            // 3) Verify real MongoDB explain plans hit IXSCAN(pendingQueue)
            const pendingMatch = {
                domainId: 'system',
                status: { $in: [STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED] },
                $or: [
                    { status: { $in: [STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED] } },
                    { status: STATUS.STATUS_WAITING, judgeAt: null },
                ],
            };
            const queueExplain = await recColl
                .aggregate([
                    { $match: pendingMatch },
                    { $group: { _id: '$status', count: { $sum: 1 }, oldestId: { $min: '$_id' } } },
                ])
                .explain('executionStats');
            expect(planStages(queueExplain)).to.include('IXSCAN(pendingQueue)');
            expect(planStages(queueExplain)).not.to.include('COLLSCAN');

            const cutoff = oidAgo(10, 0);
            const stuckExplain = await recColl
                .find({ ...pendingMatch, _id: { $lt: cutoff } })
                .project({ _id: 1, pid: 1, uid: 1, status: 1, lang: 1 })
                .sort({ _id: 1 })
                .limit(200)
                .explain('executionStats');
            expect(planStages(stuckExplain)).to.include('IXSCAN(pendingQueue)');
            expect(planStages(stuckExplain)).not.to.include('COLLSCAN');
            expect(stuckExplain.executionStats.nReturned).to.equal(2);
            expect(stuckExplain.executionStats.totalDocsExamined).to.be.at.most(10);

            const rejudgeStuckExplain = await recColl
                .find({
                    domainId: 'system',
                    $and: [
                        {
                            contest: { $nin: [recordStub.RECORD_GENERATE, recordStub.RECORD_PRETEST, recordStub.RECORD_VERIFY] },
                            virtualAttemptId: { $exists: false },
                            status: { $ne: STATUS.STATUS_CANCELED },
                            'files.hack': { $exists: false },
                            manualPending: { $ne: true },
                            manualGrade: { $exists: false },
                        },
                        {
                            status: pendingMatch.status,
                            $or: pendingMatch.$or,
                            _id: { $lt: cutoff },
                        },
                    ],
                })
                .project({ _id: 1, contest: 1, setRoundId: 1 })
                .limit(5000)
                .explain('executionStats');
            expect(planStages(rejudgeStuckExplain)).to.include('IXSCAN(pendingQueue)');
            expect(planStages(rejudgeStuckExplain)).not.to.include('COLLSCAN');
            expect(rejudgeStuckExplain.executionStats.nReturned).to.equal(2);
        });
    });

    describe('PERF-118: user loginip partial index, strict loginip findOne & ContestModeHandler pagination', () => {
        it('uses covered IXSCAN(loginip) for strict IP conflict check and paginates ContestModeHandler.get cleanly', async () => {
            const uDb = client.db('batch7_loginip');
            await uDb.dropDatabase();
            const failures: string[] = [];
            const dbShim = makeDbShim(uDb, failures);

            const userMod = loadWithMockedDeps<typeof import('../src/model/user')>(
                path.resolve(__dirname, '../src/model/user.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/model/user.ts')) return undefined;
                    if (request === '../service/db') return { __esModule: true, default: dbShim };
                    if (request === '../service/bus') return { __esModule: true, default: { on() {}, broadcast() {}, parallel: async () => {} } };
                    if (request === './domain') return { __esModule: true, default: {} };
                    if (request === './setting') return { SETTINGS_BY_KEY: {}, DOMAIN_USER_SETTINGS_BY_KEY: {}, FLAG_PUBLIC: 1, FLAG_PRIVATE: 2 };
                    if (request === './system') return { __esModule: true, default: { get: () => 0 } };
                    if (request === './token') return { __esModule: true, default: {} };
                    return undefined;
                },
            );
            await userMod.apply();
            expect(failures).to.deep.equal([]);

            const userColl = uDb.collection<{ _id: number; uname: string; unameLower: string; mail: string; mailLower: string; loginip?: string | null }>('user');
            const indexes = new Map((await userColl.indexes()).map((idx) => [idx.name, idx]));
            const loginipIdx = indexes.get('loginip');
            expect(loginipIdx).to.not.equal(undefined);
            expect(loginipIdx?.key).to.deep.equal({ loginip: 1, _id: 1 });
            expect(loginipIdx?.partialFilterExpression).to.deep.equal({ loginip: { $gt: '' } });

            const docs: any[] = [];
            for (let i = 1; i <= 120; i++) {
                docs.push({
                    _id: i,
                    uname: `u${i}`,
                    unameLower: `u${i}`,
                    mail: `u${i}@test.local`,
                    mailLower: `u${i}@test.local`,
                    ...(i <= 105 ? { loginip: `10.0.0.${i}` } : i <= 112 ? { loginip: '' } : i <= 116 ? { loginip: null } : {}),
                });
            }
            await userColl.insertMany(docs);

            // Strict IP conflict lookup must use covered IXSCAN(loginip)
            const strictExplain = await userColl
                .find({ loginip: '10.0.0.95', _id: { $ne: 99 } })
                .project({ _id: 1 })
                .limit(1)
                .explain('executionStats');
            expect(planStages(strictExplain)).to.include('IXSCAN(loginip)');
            expect(planStages(strictExplain)).to.include('PROJECTION_COVERED');
            expect(planStages(strictExplain)).not.to.include('COLLSCAN');
            expect(strictExplain.executionStats.totalDocsExamined).to.equal(0);

            // ContestModeHandler query must use covered IXSCAN(loginip) with zero in-memory SORT
            const cmExplain = await userColl
                .find({ loginip: { $gt: '' } })
                .sort({ loginip: 1, _id: 1 })
                .skip(20)
                .limit(20)
                .project({ _id: 1, loginip: 1 })
                .explain('executionStats');
            const cmStages = planStages(cmExplain);
            expect(cmStages).to.include('IXSCAN(loginip)');
            expect(cmStages).to.include('PROJECTION_COVERED');
            expect(cmStages).not.to.include('COLLSCAN');
            expect(cmStages).not.to.include('SORT');
            expect(cmExplain.executionStats.totalDocsExamined).to.equal(0);

            // Test handler execution directly: UserLoginHandler uses coll.findOne (not getMulti) & ContestModeHandler paginates
            let loginGetMultiCalls = 0;
            let loginFindOneCalls = 0;
            const userModelStub = {
                coll: {
                    findOne: async (...args: any[]) => {
                        loginFindOneCalls++;
                        return (userColl.findOne as any)(...args);
                    },
                    countDocuments: (f: any) => userColl.countDocuments(f),
                },
                getMulti: (f: any) => {
                    loginGetMultiCalls++;
                    return userColl.find(f);
                },
                getByEmail: async () => null,
                getByUname: async () => ({
                    _id: 99,
                    uname: 'u99',
                    _loginip: '',
                    hasPriv: () => false,
                    checkPassword: async () => {},
                }),
            };

            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            const emptyProxy = new Proxy({}, { get: () => () => undefined });
            const handlerUserMod = loadWithMockedDeps<typeof import('../src/handler/user')>(
                path.resolve(__dirname, '../src/handler/user.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/user.ts')) return undefined;
                    if (request === '../model/user') return { __esModule: true, default: userModelStub, deleteUserCache: () => true };
                    if (request === '../model/system') {
                        return {
                            __esModule: true,
                            default: {
                                get: (key: string) => {
                                    if (key === 'server.login') return true;
                                    if (key === 'system.contestmode') return 'strict';
                                    return '';
                                },
                            },
                        };
                    }
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                response: { body?: any; template?: string; redirect?: string } = {};
                                request: any = { ip: '10.0.0.5' };
                                args: any = {};
                                domain: any = { _id: 'system' };
                                async limitRate() {
                                    return undefined;
                                }

                                url() {
                                    return '/';
                                }
                            },
                            param: noop,
                            post: noop,
                            Query: () => () => {},
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        };
                    }
                    if (request === '../model/builtin') return { PERM, PRIV, STATUS };
                    if (request === '../error') return require('../src/error');
                    if (request === '../service/student-directory') return { studentDirectory: () => emptyProxy };
                    if (request === '../script/deleteUser') return { assertUserHasNoSharedAssets: async () => {} };
                    if (request.startsWith('../model/') || request.startsWith('../lib/')) return emptyProxy;
                    return undefined;
                },
            );

            // UserLoginHandler.post rejects conflicting IP via coll.findOne, never calling getMulti
            const loginHandler: any = Reflect.construct(handlerUserMod.UserLoginHandler, []);
            loginHandler.request = { ip: '10.0.0.5' };
            loginHandler.args = {};
            loginHandler.domain = { _id: 'system' };
            loginHandler.response = {};
            await assert.rejects(
                loginHandler.post('system', 'u99', 'pass1234', false, '', '', '', false),
                (err: any) => err instanceof ValidationError,
            );
            expect(loginFindOneCalls).to.equal(1);
            expect(loginGetMultiCalls).to.equal(0);

            // ContestModeHandler.get paginates bounded slices and preserves `bindings` payload
            const cmHandler: any = Reflect.construct(handlerUserMod.ContestModeHandler, []);
            cmHandler.response = {};
            await cmHandler.get('system', 2, 40);
            expect(cmHandler.response.template).to.equal('contest_mode.html');
            expect(cmHandler.response.body.total).to.equal(105);
            expect(cmHandler.response.body.page).to.equal(2);
            expect(cmHandler.response.body.limit).to.equal(40);
            expect(cmHandler.response.body.pcount).to.equal(3);
            expect(cmHandler.response.body.bindings).to.have.length(40);
            expect(cmHandler.response.body.bindings.every((b: any) => typeof b.loginip === 'string' && b.loginip.length > 0)).to.equal(true);

            // Cap excessive limit at 500
            cmHandler.response = {};
            await cmHandler.get('system', 1, 99999);
            expect(cmHandler.response.body.limit).to.equal(500);
            expect(cmHandler.response.body.bindings).to.have.length(105);
        });
    });

    describe('PERF-103 & PERF-104: HomeHandler.getStarredProblems batching & HomeMessagesHandler peer-only UID collection', () => {
        it('batches starred problem reads with PROJECTION_LIST preserving order, and loads only peer UIDs for 500-recipient broadcasts', async () => {
            const getListUserCalls: Array<{ domainId: string; uids: number[] }> = [];
            const getListViewableCalls: any[] = [];
            const getViewableCalls: any[] = [];

            const starredStatuses = [{ docId: 30 }, { docId: 10 }, { docId: 20 }, { docId: 30 }];
            const problemDocs: Record<number, any> = {
                10: { domainId: 'system', docId: 10, title: 'Hidden' },
                20: { domainId: 'system', docId: 20, title: 'Second' },
                30: { domainId: 'system', docId: 30, title: 'First' },
            };
            const projectionList = ['domainId', 'docId', 'pid', 'title', 'tag', 'hidden'];

            const broadcast500 = Array.from({ length: 500 }, (_, i) => i + 100);
            broadcast500[0] = 42;
            const userMessages = [
                { _id: new ObjectId(), from: 1, to: broadcast500, content: 'Global broadcast' },
                { _id: new ObjectId(), from: 7, to: 42, content: 'Hi from 7' },
                { _id: new ObjectId(), from: 42, to: 8, content: 'Reply to 8' },
                { _id: new ObjectId(), from: 42, to: [9, 10], content: 'Group DM from me' },
            ];

            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            const emptyProxy = new Proxy({}, { get: () => () => undefined });
            const homeMod = loadWithMockedDeps<typeof import('../src/handler/home')>(
                path.resolve(__dirname, '../src/handler/home.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/home.ts')) return undefined;
                    if (request === '../model/builtin') return { PERM, PRIV };
                    if (request === '../lib/avatar') return { __esModule: true, default: (a: string) => `url:${a}`, validate: () => true };
                    if (request === '../model/problem') {
                        return {
                            __esModule: true,
                            default: {
                                PROJECTION_LIST: projectionList,
                                canBrowseProblemBank: () => true,
                                getMultiStatus: () => ({
                                    sort() {
                                        return this;
                                    },
                                    limit() {
                                        return this;
                                    },
                                    async toArray() {
                                        return starredStatuses;
                                    },
                                }),
                                getViewableAuthorized: async (...args: any[]) => {
                                    getViewableCalls.push(args);
                                    return null;
                                },
                                getListViewableAuthorized: async (
                                    domainId: string,
                                    pids: number[],
                                    _user: any,
                                    projection: any,
                                    rawConfig: boolean,
                                    indexByDocIdOnly: boolean,
                                ) => {
                                    getListViewableCalls.push({ domainId, pids, projection, rawConfig, indexByDocIdOnly });
                                    // Return only 20 and 30 (10 is unauthorized), in arbitrary object key order
                                    return { 20: problemDocs[20], 30: problemDocs[30] };
                                },
                            },
                        };
                    }
                    if (request === '../model/message') {
                        return { __esModule: true, default: { getByUser: async () => userMessages } };
                    }
                    if (request === '../model/user') {
                        return {
                            __esModule: true,
                            default: {
                                getList: async (domainId: string, uids: number[]) => {
                                    getListUserCalls.push({ domainId, uids });
                                    return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}`, avatar: `av:${uid}` }]));
                                },
                            },
                        };
                    }
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                response: { body?: any; template?: string } = {};
                            },
                            param: noop,
                            query: noop,
                            requireSudo: (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        };
                    }
                    if (request === './contest') return emptyProxy;
                    if (request === '../utils') return { camelCase: (v: string) => v, md5: (v: string) => v };
                    if (request.startsWith('../model/') || request.startsWith('../lib/')) return emptyProxy;
                    return undefined;
                },
            );

            // PERF-103: batched getStarredProblems preserving exact star order without YAML parseConfig
            const homeHandler: any = Reflect.construct(homeMod.HomeHandler, []);
            homeHandler.domain = { _id: 'system' };
            homeHandler.user = {
                _id: 42,
                _problemAclLoaded: true,
                _problemAclDomainId: 'system',
                hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_VIEW_PROBLEM),
                hasPriv: () => true,
            };
            const [starred] = await homeHandler.getStarredProblems('system', 50);
            expect(getViewableCalls).to.deep.equal([]);
            expect(getListViewableCalls).to.have.length(1);
            expect(getListViewableCalls[0]).to.deep.equal({
                domainId: 'system',
                pids: [30, 10, 20, 30],
                projection: projectionList,
                rawConfig: false,
                indexByDocIdOnly: true,
            });
            expect(starred.map((p: any) => p.docId)).to.deep.equal([30, 20]);

            // PERF-104: HomeMessagesHandler loads ONLY peer UIDs [1, 7, 8, 9, 10], NOT the 500 broadcast recipients
            const msgHandler: any = Reflect.construct(homeMod.HomeMessagesHandler, []);
            msgHandler.user = { _id: 42 };
            msgHandler.response = {};
            await msgHandler.get();
            expect(getListUserCalls).to.have.length(1);
            expect(getListUserCalls[0].domainId).to.equal('system');
            expect([...getListUserCalls[0].uids].sort((a, b) => a - b)).to.deep.equal([1, 7, 8, 9, 10]);
            expect(Object.keys(msgHandler.response.body.messages).map(Number).sort((a, b) => a - b)).to.deep.equal([1, 7, 8, 9, 10]);
            expect(msgHandler.response.body.messages[1].udoc.avatarUrl).to.equal('url:av:1');
        });

        it('projects DM peer udoc via serialize without leaking private/hidden User fields (#39:T08-3-03)', async () => {
            const serializer = require('@hydrooj/framework/serializer').default as (
                ignoreSerializeFunction?: boolean,
                h?: unknown,
            ) => (k: string, v: unknown) => unknown;
            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            const emptyProxy = new Proxy({}, { get: () => () => undefined });
            const homeMod = loadWithMockedDeps<typeof import('../src/handler/home')>(
                path.resolve(__dirname, '../src/handler/home.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/home.ts')) return undefined;
                    if (request === '../model/builtin') return { PERM, PRIV };
                    if (request === '../lib/avatar') return { __esModule: true, default: (a: string) => `url:${a}`, validate: () => true };
                    if (request === '../model/message') {
                        return {
                            __esModule: true,
                            default: {
                                getByUser: async () => [{ _id: new ObjectId(), from: 7, to: 42, content: 'hi' }],
                            },
                        };
                    }
                    if (request === '../model/user') {
                        return {
                            __esModule: true,
                            default: {
                                getList: async () => {
                                    const userProto = {
                                        serialize() {
                                            return { _id: this._id, uname: this.uname, avatar: this.avatar };
                                        },
                                    };
                                    const alice = Object.assign(Object.create(userProto), {
                                        _id: 7,
                                        uname: 'alice',
                                        avatar: 'av:7',
                                        codeforcesHandle: 'tourist_secret',
                                        nowcoderName: 'nc_secret',
                                        phone: '13800138000',
                                        studentId: '20260099',
                                        banReason: 'internal_ban',
                                        codeTemplate: '// secret tpl',
                                        tfa: true,
                                        authn: true,
                                    });
                                    return { 7: alice };
                                },
                            },
                        };
                    }
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                response: { body?: any; template?: string } = {};
                            },
                            param: noop,
                            query: noop,
                            requireSudo: (_t: unknown, _k: string, d: PropertyDescriptor) => d,
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        };
                    }
                    if (request === './contest') return emptyProxy;
                    if (request === '../utils') return { camelCase: (v: string) => v, md5: (v: string) => v };
                    if (request.startsWith('../model/') || request.startsWith('../lib/')) return emptyProxy;
                    return undefined;
                },
            );
            const msgHandler: any = Reflect.construct(homeMod.HomeMessagesHandler, []);
            msgHandler.user = { _id: 42, hasPerm: () => false };
            msgHandler.response = {};
            await msgHandler.get();
            const json = JSON.stringify(msgHandler.response.body, serializer(false, msgHandler));
            const parsed = JSON.parse(json) as { messages: Record<string, { udoc: Record<string, unknown> }> };
            const udoc = parsed.messages['7'].udoc;
            expect(udoc._id).to.equal(7);
            expect(udoc.uname).to.equal('alice');
            expect(udoc.avatarUrl).to.equal('url:av:7');
            for (const leaked of ['codeforcesHandle', 'nowcoderName', 'phone', 'studentId', 'banReason', 'codeTemplate', 'tfa', 'authn']) {
                expect(Object.hasOwn(udoc, leaked), `leaked ${leaked}`).to.equal(false);
            }
        });
    });

    describe('PERF-099: DiscussionDetailHandler batches reply reactions and skips them for guests', () => {
        it('skips reply reaction queries for guests and performs one projected $in query on document.status for logged-in users', async () => {
            const did = new ObjectId();
            const replyIds = Array.from({ length: 15 }, () => new ObjectId());
            const drdocs = replyIds.map((_id, idx) => ({ _id, owner: 100 + idx, reply: [] }));

            let getReactionCalls = 0;
            const multiStatusCalls: Array<{ domainId: string; docType: number; args: any; projection: any }> = [];

            const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            const discMod = loadWithMockedDeps<typeof import('../src/handler/discussion')>(
                path.resolve(__dirname, '../src/handler/discussion.ts'),
                (request, parentFile) => {
                    if (!parentFile.endsWith('/handler/discussion.ts')) return undefined;
                    if (request === '../model/builtin') return { PERM, PRIV };
                    if (request === '../model/discussion') {
                        return {
                            typeDisplay: { 20: 'node' },
                            getStatus: async () => ({ view: true, react: { thumbsup: 1 } }),
                            getMultiReply: () => ({}),
                            getReaction: async () => {
                                getReactionCalls++;
                                return {};
                            },
                            inc: async () => {},
                            setStatus: async () => {},
                        };
                    }
                    if (request === '../model/document') {
                        return {
                            TYPE_PROBLEM: 10,
                            TYPE_CONTEST: 30,
                            TYPE_DISCUSSION_NODE: 20,
                            TYPE_DISCUSSION: 21,
                            TYPE_DISCUSSION_REPLY: 22,
                            TYPE_TRAINING: 40,
                            getMultiStatus: (domainId: string, docType: number, args: any) => {
                                const call = { domainId, docType, args, projection: null as any };
                                multiStatusCalls.push(call);
                                return {
                                    project(proj: any) {
                                        call.projection = proj;
                                        return this;
                                    },
                                    async toArray() {
                                        return [
                                            { docId: replyIds[0], react: { heart: 1 } },
                                            { docId: replyIds[5], react: { rocket: 1 } },
                                        ];
                                    },
                                };
                            },
                        };
                    }
                    if (request === '../model/user') {
                        return { __esModule: true, default: { getList: async () => ({}) } };
                    }
                    if (request === '../model/message') return { __esModule: true, default: {} };
                    if (request === '../model/oplog') return {};
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                response: { body?: any; template?: string } = {};
                                async paginate() {
                                    return [drdocs, 1, drdocs.length];
                                }
                            },
                            param: noop,
                            Types: new Proxy({}, { get: () => () => ({}) }),
                        };
                    }
                    return undefined;
                },
            );

            // 1) Guest user: ZERO getMultiStatus / getReaction calls, empty reaction maps preserved
            const guestHandler: any = Reflect.construct(discMod.DiscussionDetailHandler, []);
            guestHandler.response = {};
            guestHandler.ddoc = { _id: did, owner: 2, parentType: 20, parentId: 'general', title: 'Topic' };
            guestHandler.vnode = { title: 'General', owner: 2 };
            guestHandler.user = {
                _id: 0,
                hasPriv: () => false,
                hasPerm: () => false,
                own: () => false,
            };
            await guestHandler.get('system', did, 1);
            expect(getReactionCalls).to.equal(0);
            expect(multiStatusCalls).to.have.length(0);
            expect(guestHandler.response.body.reactions[did.toHexString()]).to.deep.equal({});
            for (const id of replyIds) {
                expect(guestHandler.response.body.reactions[id.toHexString()]).to.deep.equal({});
            }

            // 2) Logged-in user: ONE batched getMultiStatus call with projection { docId: 1, react: 1 }
            const memberHandler: any = Reflect.construct(discMod.DiscussionDetailHandler, []);
            memberHandler.response = {};
            memberHandler.ddoc = { _id: did, owner: 2, parentType: 20, parentId: 'general', title: 'Topic' };
            memberHandler.vnode = { title: 'General', owner: 2 };
            memberHandler.user = {
                _id: 42,
                hasPriv: (priv: number) => priv === PRIV.PRIV_USER_PROFILE,
                hasPerm: () => false,
                own: () => false,
            };
            await memberHandler.get('system', did, 1);
            expect(getReactionCalls).to.equal(0);
            expect(multiStatusCalls).to.have.length(1);
            expect(multiStatusCalls[0]).to.deep.equal({
                domainId: 'system',
                docType: 22,
                args: { docId: { $in: replyIds }, uid: 42 },
                projection: { docId: 1, react: 1 },
            });
            expect(memberHandler.response.body.reactions[did.toHexString()]).to.deep.equal({ thumbsup: 1 });
            expect(memberHandler.response.body.reactions[replyIds[0].toHexString()]).to.deep.equal({ heart: 1 });
            expect(memberHandler.response.body.reactions[replyIds[1].toHexString()]).to.deep.equal({});
            expect(memberHandler.response.body.reactions[replyIds[5].toHexString()]).to.deep.equal({ rocket: 1 });
        });
    });
});
