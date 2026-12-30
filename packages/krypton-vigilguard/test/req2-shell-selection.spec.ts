import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { PERM } from '@hydrooj/common';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ContestTeamConflictError } from 'hydrooj/src/error';
import type { ClientSessionDoc } from '../src/types';

const Module = require('node:module');

describe('REQ-2 slice 1: interface & contest-sync exclusive removal', () => {
    it('removes Tdoc.exclusive and allows nullable VigilClientSessionDoc.contestId + scopeOverrideContestIds in interface.ts, migration.ts, and index.ts', () => {
        const ifaceSrc = readFileSync(resolve(__dirname, '../../hydrooj/src/interface.ts'), 'utf8');
        expect(ifaceSrc).to.not.match(/\bexclusive\?:\s*boolean\s*;/);
        expect(ifaceSrc).to.match(/interface VigilClientSessionDoc \{[\s\S]*?contestId:\s*ObjectId\s*\|\s*null;/);
        expect(ifaceSrc).to.match(/interface VigilClientSessionDoc \{[\s\S]*?scopeOverrideContestId\?:\s*ObjectId\s*\|\s*null;/);
        expect(ifaceSrc).to.match(/interface VigilClientSessionDoc \{[\s\S]*?scopeOverrideContestIds\?:\s*ObjectId\[\];/);

        const migrationSrc = readFileSync(resolve(__dirname, '../src/migration.ts'), 'utf8');
        expect(migrationSrc).to.not.include('update.exclusive');

        const indexSrc = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
        expect(indexSrc).to.match(/export const vigilGuardModel = \{[\s\S]*rebindVigilClientSessionContest,/);
        expect(indexSrc).to.match(/export const vigilGuardModel = \{[\s\S]*resolveSessionScopeOverrideContestIds,/);
        expect(indexSrc).to.match(/export const vigilGuardModel = \{[\s\S]*sessionHasScopeOverrideForContest,/);
    });

    it('always pushes exclusive: false in syncContestMirror even when legacy DB tdoc has exclusive: true, while preserving lockdownMode and networkLockdownMode', async () => {
        const pushCalls: Array<Record<string, unknown>> = [];
        const syncPath = require.resolve('../src/contest-sync.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === syncPath) {
                if (request === 'hydrooj/src/model/system') {
                    return { __esModule: true, default: { get: () => 'notepad.exe' } };
                }
                if (request === 'hydrooj/src/service/vigil-bridge') {
                    return {
                        buildContestNetworkSyncPayload: (tdoc: Record<string, unknown>) => ({
                            networkLockdownMode: !!tdoc.networkLockdownMode,
                            networkLockdownFailurePolicy: tdoc.networkLockdownFailurePolicy || 'off',
                        }),
                        deleteExamFromVigilStrict: async () => undefined,
                        pushExamToVigilStrict: async (payload: Record<string, unknown>) => {
                            pushCalls.push(payload);
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[syncPath];
            const { syncContestMirror } = require(syncPath) as typeof import('../src/contest-sync');
            const tid = new ObjectId();
            const legacyTdoc = {
                docId: tid,
                domainId: 'system',
                title: 'Legacy Exclusive Exam',
                rule: 'exam',
                vigilEnabled: true,
                entryMode: 'client_required',
                approvalMode: 'strict',
                lockdownMode: true,
                networkLockdownMode: true,
                networkLockdownFailurePolicy: 'strict',
                pauseOnDisconnect: true,
                screenshotIntervalMs: 30000,
                exclusive: true,
                beginAt: new Date('2026-12-29T08:00:00Z'),
                endAt: new Date('2026-12-29T10:00:00Z'),
            };
            await syncContestMirror('system', tid, legacyTdoc as any);
            expect(pushCalls).to.have.lengthOf(1);
            expect(pushCalls[0].exclusive).to.equal(false);
            expect(pushCalls[0].lockdownMode).to.equal(true);
            expect(pushCalls[0].networkLockdownMode).to.equal(true);
            expect(pushCalls[0].networkLockdownFailurePolicy).to.equal('strict');
        } finally {
            Module._load = originalLoad;
            delete require.cache[syncPath];
        }
    });

    it('does not write deprecated exclusive field during migrateV1 backfill (#352 #10)', async () => {
        const updates: Array<Record<string, unknown>> = [];
        const migrationPath = require.resolve('../src/migration.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === migrationPath) {
                if (request === 'hydrooj/src/lib/migration-helpers') {
                    return { oncePerSetting: async (_key: string, fn: () => Promise<void>) => fn() };
                }
                if (request === 'hydrooj/src/model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            find: () => ({
                                async *[Symbol.asyncIterator]() {
                                    yield { _id: new ObjectId(), docType: 30, rule: 'exam' };
                                },
                            }),
                            updateOne: async (_filter: unknown, op: { $set?: Record<string, unknown> }) => {
                                if (op.$set) updates.push(op.$set);
                            },
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[migrationPath];
            const { migrationScripts } = require(migrationPath) as typeof import('../src/migration');
            await migrationScripts[0]({} as any);
            expect(updates).to.have.lengthOf(1);
            expect(Object.hasOwn(updates[0], 'exclusive')).to.equal(false);
            expect(updates[0].lockdownMode).to.equal(false);
            expect(updates[0].vigilEnabled).to.equal(true);
            expect(updates[0].entryMode).to.equal('client_required');
        } finally {
            Module._load = originalLoad;
            delete require.cache[migrationPath];
        }
    });
});

describe('REQ-2 slice 1: vigil.client_sessions null-safety, scopeOverride isolation & atomic rebind (MongoMemoryServer)', () => {
    let server: MongoMemoryServer;
    let client: MongoClient;
    let mongoDb: Db;
    let coll: Collection<ClientSessionDoc>;
    let helpers: typeof import('../src/helpers');
    let scopeResult = true;
    let clientRequiredResult = true;
    let origHydro: unknown;

    before(async () => {
        server = await MongoMemoryServer.create();
        client = await MongoClient.connect(server.getUri());
        mongoDb = client.db('vigilguard_req2_rebind_test');
        coll = mongoDb.collection<ClientSessionDoc>('vigil.client_sessions');

        // Mirror production indexes from src/db.ts exactly so unique-key regressions fail loudly.
        await Promise.all([
            coll.createIndex({ sid: 1 }, { unique: true }),
            coll.createIndex({ vigilSessionId: 1 }, { unique: true }),
            coll.createIndex({ domainId: 1, contestId: 1 }),
            coll.createIndex({ uid: 1 }),
            coll.createIndex(
                { domainId: 1, contestId: 1, uid: 1 },
                {
                    unique: true,
                    name: 'oneActiveTeamClientSession',
                    partialFilterExpression: { participationMode: 'team', active: true },
                },
            ),
            coll.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 }),
        ]);

        const helpersPath = require.resolve('../src/helpers.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === helpersPath) {
                if (request === './db') return { clientSessionsColl: coll };
                if (request === 'hydrooj/src/model/contest') {
                    return {
                        hasParticipantScope: () => !scopeResult,
                        isClientRequired: () => clientRequiredResult,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[helpersPath];
            helpers = require(helpersPath);
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        await client?.close();
        await server?.stop();
    });

    beforeEach(async () => {
        scopeResult = true;
        clientRequiredResult = true;
        origHydro = (global as any).Hydro;
        (global as any).Hydro = {
            model: {
                userbind: {
                    findStudentsByUserIds: async () => ({}),
                },
            },
        };
        await coll.deleteMany({});
    });

    const restoreHydro = () => {
        (global as any).Hydro = origHydro;
    };

    it('persists unbound selector session (contestId: null) safely and fails closed on all contest/team gates', async () => {
        try {
            const tidA = new ObjectId();
            const teamId = new ObjectId();

            await helpers.persistVigilClientSession({
                sid: 'hydro-selector-1',
                vigilSessionId: 'vigil-selector-1',
                domainId: 'system',
                contestId: null,
                uid: 101,
                machineId: 'm_01',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
            });

            const stored = await coll.findOne({ sid: 'hydro-selector-1' });
            expect(stored).to.not.equal(null);
            expect(stored!.contestId).to.equal(null);
            expect(stored!.participationMode).to.equal('individual');
            expect(stored!.teamId).to.equal(null);
            expect(stored!.teamRole).to.equal('none');
            expect(stored!.capabilities).to.equal(null);

            // Empty string contestId also normalizes to null.
            await helpers.persistVigilClientSession({
                sid: 'hydro-selector-2',
                vigilSessionId: 'vigil-selector-2',
                domainId: 'system',
                contestId: '',
                uid: 101,
                machineId: 'm_02',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
            });
            expect((await coll.findOne({ sid: 'hydro-selector-2' }))!.contestId).to.equal(null);

            // Unbound session must fail closed without throwing TypeError.
            expect(await helpers.isValidClientSessionForContest('hydro-selector-1', 'system', tidA, 101)).to.equal(false);
            expect(await helpers.listActiveSessionsForContest('system', tidA)).to.deep.equal([]);

            const access = await helpers.effectiveContestAccess(
                'system',
                { docId: tidA, participantScopeMode: 'none' } as any,
                101,
                'hydro-selector-1',
            );
            expect(access).to.deep.equal({ ok: false, reason: 'client_only' });

            const teamSubErr = await helpers
                .assertActiveTeamSubmissionSession('hydro-selector-1', 'system', tidA, 101, teamId)
                .catch((e) => e);
            expect(teamSubErr).to.be.instanceOf(ContestTeamConflictError);
            expect(teamSubErr.code).to.equal(409);

            const teamPrintErr = await helpers
                .assertActiveTeamVirtualPrintSession('hydro-selector-1', 'system', tidA, 101, teamId)
                .catch((e) => e);
            expect(teamPrintErr).to.be.instanceOf(ContestTeamConflictError);
            expect(teamPrintErr.code).to.equal(409);

            // Team mode with contestId: null is forbidden (protects oneActiveTeamClientSession).
            const badTeamErr = await helpers
                .persistVigilClientSession({
                    sid: 'hydro-bad-team',
                    vigilSessionId: 'vigil-bad-team',
                    domainId: 'system',
                    contestId: null,
                    uid: 101,
                    machineId: 'm_01',
                    participationMode: 'team',
                    isTemporary: false,
                    scopeOverride: false,
                })
                .catch((e) => e);
            expect(badTeamErr).to.be.instanceOf(TypeError);

            const badOidErr = await helpers
                .persistVigilClientSession({
                    sid: 'hydro-bad-oid',
                    vigilSessionId: 'vigil-bad-oid',
                    domainId: 'system',
                    contestId: 'not-a-valid-oid',
                    uid: 101,
                    machineId: 'm_01',
                    participationMode: 'individual',
                    isTemporary: false,
                    scopeOverride: false,
                })
                .catch((e) => e);
            expect(badOidErr).to.be.instanceOf(TypeError);
        } finally {
            restoreHydro();
        }
    });

    it('refuses a delayed exchange after takeover, deletion, or switching to another epoch', async () => {
        try {
            const contestId = new ObjectId();
            const principal = { domainId: 'system', contestId, uid: 100, clientProtocolVersion: 2, clientVersion: '2.0' };
            const role = { participationMode: 'individual' as const, role: 'individual' as const };
            const launch = (machineId: string) => helpers.activateVigilClientSession({
                ...principal, sessionId: machineId, machineId, role,
            });
            const exchange = (machineId: string, bindingEpoch: number, tid: ObjectId | null = contestId) => helpers.persistVigilClientSession({
                ...principal, sid: `sid-${machineId}-${bindingEpoch}`, vigilSessionId: machineId, machineId, contestId: tid,
                bindingEpoch, bindingRevision: 2, isTemporary: false, scopeOverride: false, participationMode: 'individual',
            });
            await launch('A');
            await launch('B');
            await exchange('B', 3);
            for (const attempt of [() => exchange('A', 1), () => exchange('B', 1), () => exchange('B', 3, null)]) {
                expect(await attempt().catch((e: unknown) => e)).to.be.instanceOf(Error);
            }
            expect(await coll.countDocuments({ active: true })).to.equal(1);
            expect((await helpers.currentClientSession('sid-B-3'))?.bindingEpoch).to.equal(3);
            await coll.deleteOne({ vigilSessionId: 'B' });
            expect(await exchange('B', 3).catch((e: unknown) => e)).to.be.instanceOf(Error);
            expect(await coll.countDocuments({ active: true })).to.equal(0);
        } finally {
            restoreHydro();
        }
    });

    it('rebinds in place across null -> A -> B (team, displacing prior machine) -> A (individual) -> null without colliding with unique indexes', async () => {
        try {
            const tidA = new ObjectId();
            const tidB = new ObjectId();
            const teamB = new ObjectId();

            // Seed an unbound shell session for uid=200 on machine m_new.
            await helpers.persistVigilClientSession({
                bindingEpoch: 1, bindingRevision: 1,
                sid: 'hydro-shell-200',
                vigilSessionId: 'v-shell-200',
                domainId: 'system',
                contestId: null,
                uid: 200,
                machineId: 'm_new',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
            });

            // Seed another active team captain session for the SAME user on tidB from an old machine m_old.
            await helpers.activateVigilClientSession({
                sessionId: 'v-old-machine',
                domainId: 'system',
                contestId: tidB,
                uid: 200,
                machineId: 'm_old',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                role: {
                    participationMode: 'team',
                    teamId: teamB.toHexString(),
                    role: 'captain',
                    teamRevision: 3,
                    capabilities: {
                        canBrowseProblems: true,
                        canViewTeamRecords: true,
                        canEditCode: true,
                        canRun: true,
                        canSubmit: true,
                        canUseVirtualPrint: true,
                        canMinimize: true,
                    },
                },
            });

            // 1. Bind null -> tidA (individual) in place using sid + vigilSessionId.
            const bindA = await helpers.rebindVigilClientSessionContest({
                bindingEpoch: 2, bindingRevision: 1,
                sid: 'hydro-shell-200',
                vigilSessionId: 'v-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: tidA,
                expectedContestId: null,
            });
            expect(bindA.rebound).to.equal(true);
            expect(bindA.previousContestId).to.equal(null);
            expect(bindA.displacedCount).to.equal(0);
            expect(bindA.session!.sid).to.equal('hydro-shell-200');
            expect(bindA.session!.contestId!.equals(tidA)).to.equal(true);
            expect(await helpers.isValidClientSessionForContest('hydro-shell-200', 'system', tidA, 200)).to.equal(true);
            expect(await helpers.isValidClientSessionForContest('hydro-shell-200', 'system', tidB, 200)).to.equal(false);

            // 2. Switch tidA -> tidB (team captain) in place; must displace v-old-machine BEFORE updating so oneActiveTeamClientSession succeeds.
            const switchB = await helpers.rebindVigilClientSessionContest({
                bindingEpoch: 3, bindingRevision: 1,
                sid: 'hydro-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: tidB,
                role: {
                    participationMode: 'team',
                    teamId: teamB,
                    role: 'captain',
                    teamRevision: 4,
                    capabilities: {
                        canBrowseProblems: true,
                        canViewTeamRecords: true,
                        canEditCode: true,
                        canRun: true,
                        canSubmit: true,
                        canUseVirtualPrint: true,
                        canMinimize: true,
                    },
                },
            });
            expect(switchB.rebound).to.equal(true);
            expect(switchB.previousContestId!.equals(tidA)).to.equal(true);
            expect(switchB.displacedCount).to.equal(1);
            expect((await coll.findOne({ vigilSessionId: 'v-old-machine' }))!.active).to.equal(false);
            expect(await helpers.assertActiveTeamSubmissionSession('hydro-shell-200', 'system', tidB, 200, teamB)).to.not.equal(null);
            expect(await helpers.isValidClientSessionForContest('hydro-shell-200', 'system', tidA, 200)).to.equal(false);

            // 3. Switch tidB (team) -> tidA (individual, role omitted): clears stale team authority.
            const backToA = await helpers.rebindVigilClientSessionContest({
                bindingEpoch: 4, bindingRevision: 1,
                sid: 'hydro-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: tidA,
            });
            expect(backToA.rebound).to.equal(true);
            expect(backToA.session!.bindingEpoch).to.equal(4);
            for (const epochs of [{ bindingEpoch: 2 }, { expectedBindingEpoch: 2, bindingEpoch: 5 }, { bindingEpoch: 4 }]) {
                const stale = await helpers.rebindVigilClientSessionContest({
                    sid: 'hydro-shell-200', domainId: 'system', uid: 200, contestId: tidB, expectedContestId: tidA, ...epochs,
                });
                expect(stale.rebound).to.equal(false);
            }
            expect(backToA.session!.participationMode).to.equal('individual');
            expect(backToA.session!.teamId).to.equal(null);
            expect(backToA.session!.teamRole).to.equal('individual');
            expect(backToA.session!.capabilities).to.equal(null);
            const staleTeamErr = await helpers
                .assertActiveTeamSubmissionSession('hydro-shell-200', 'system', tidB, 200, teamB)
                .catch((e) => e);
            expect(staleTeamErr).to.be.instanceOf(ContestTeamConflictError);

            // 4. Stale finish callback with mismatched expectedContestId (tidB while currently on tidA) MUST NOT clobber tidA.
            const staleUnbind = await helpers.rebindVigilClientSessionContest({
                vigilSessionId: 'v-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: null,
                expectedContestId: tidB,
            });
            expect(staleUnbind.rebound).to.equal(false);
            expect(await helpers.isValidClientSessionForContest('hydro-shell-200', 'system', tidA, 200)).to.equal(true);

            // 5. Server-to-server unbind by vigilSessionId only (VigilStudentFinishHandler multi-contest case).
            const unbind = await helpers.rebindVigilClientSessionContest({
                vigilSessionId: 'v-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: null,
                expectedContestId: tidA,
            });
            expect(unbind.rebound).to.equal(true);
            expect(unbind.previousContestId!.equals(tidA)).to.equal(true);
            expect(unbind.session!.contestId).to.equal(null);
            expect(unbind.session!.participationMode).to.equal('individual');
            expect(unbind.session!.teamRole).to.equal('none');
            expect(await helpers.isValidClientSessionForContest('hydro-shell-200', 'system', tidA, 200)).to.equal(false);
            expect(await coll.countDocuments({ sid: 'hydro-shell-200' })).to.equal(1);

            // 6. Idempotent rebind tidA -> tidA does not self-deactivate.
            const rebindA = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: tidA,
            });
            expect(rebindA.rebound).to.equal(true);
            const sameContestRebind = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-shell-200',
                domainId: 'system',
                uid: 200,
                contestId: tidA,
            });
            expect(sameContestRebind.rebound).to.equal(true);
            expect(sameContestRebind.displacedCount).to.equal(0);
            expect(sameContestRebind.previousContestId!.equals(tidA)).to.equal(true);
            expect((await coll.findOne({ sid: 'hydro-shell-200' }))!.active).to.equal(true);
        } finally {
            restoreHydro();
        }
    });

    it('supports activateVigilClientSession(contestId: null) without displacing bound contests and handles concurrent rebind CAS miss', async () => {
        try {
            const tidA = new ObjectId();
            const tidB = new ObjectId();

            await helpers.activateVigilClientSession({
                sessionId: 'v-bound-a',
                domainId: 'system',
                contestId: tidA,
                uid: 250,
                machineId: 'm_a',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                role: { participationMode: 'individual', role: 'individual' },
            });

            await helpers.activateVigilClientSession({
                sessionId: 'v-unbound-shell',
                domainId: 'system',
                contestId: null,
                uid: 250,
                machineId: 'm_b',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                role: { participationMode: 'individual', role: 'none' },
            });

            expect((await coll.findOne({ vigilSessionId: 'v-unbound-shell' }))!.contestId).to.equal(null);
            expect((await coll.findOne({ vigilSessionId: 'v-bound-a' }))!.active).to.equal(true);

            const badActivateErr = await helpers
                .activateVigilClientSession({
                    sessionId: 'v-unbound-team-bad',
                    domainId: 'system',
                    contestId: null,
                    uid: 250,
                    machineId: 'm_c',
                    clientProtocolVersion: 2,
                    clientVersion: '1.6.0',
                    role: { participationMode: 'team', role: 'captain' },
                })
                .catch((e) => e);
            expect(badActivateErr).to.be.instanceOf(TypeError);

            // Simulate concurrent rebind race: another writer moves v-unbound-shell to tidB between findOne and updateOne.
            const racingColl = {
                async findOne(filter: any) {
                    const doc = await coll.findOne(filter);
                    if (doc && doc.vigilSessionId === 'v-unbound-shell') {
                        await coll.updateOne({ vigilSessionId: 'v-unbound-shell' }, { $set: { contestId: tidB } });
                    }
                    return doc;
                },
                updateOne: (filter: any, update: any, options?: any) => coll.updateOne(filter, update, options),
                updateMany: (filter: any, update: any) => coll.updateMany(filter, update),
            };
            const raceResult = await helpers.rebindVigilClientSessionContest(
                {
                    vigilSessionId: 'v-unbound-shell',
                    domainId: 'system',
                    uid: 250,
                    contestId: tidA,
                },
                racingColl,
            );
            expect(raceResult.rebound).to.equal(false);
            expect(raceResult.session).to.equal(null);
            expect((await coll.findOne({ vigilSessionId: 'v-unbound-shell' }))!.contestId!.equals(tidB)).to.equal(true);
        } finally {
            restoreHydro();
        }
    });

    it('rejects rebind on inactive, expired, wrong-user, wrong-domain, or invalid inputs without displacing active peers', async () => {
        try {
            const tidA = new ObjectId();
            const now = new Date('2026-12-29T12:00:00Z');

            await helpers.persistVigilClientSession({
                sid: 'hydro-active-peer',
                vigilSessionId: 'v-active-peer',
                domainId: 'system',
                contestId: tidA,
                uid: 300,
                machineId: 'm_peer',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                now,
            });

            await helpers.persistVigilClientSession({
                sid: 'hydro-expired',
                vigilSessionId: 'v-expired',
                domainId: 'system',
                contestId: null,
                uid: 300,
                machineId: 'm_old',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                now: new Date(now.getTime() - 24 * 60 * 60 * 1000),
            });

            // Expired session cannot rebind and must NOT displace v-active-peer.
            const expiredRes = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-expired',
                domainId: 'system',
                uid: 300,
                contestId: tidA,
                now,
            });
            expect(expiredRes.rebound).to.equal(false);
            expect((await coll.findOne({ vigilSessionId: 'v-active-peer' }))!.active).to.equal(true);

            // Wrong uid / wrong domain cannot rebind.
            expect(
                (await helpers.rebindVigilClientSessionContest({
                    sid: 'hydro-active-peer',
                    domainId: 'system',
                    uid: 999,
                    contestId: null,
                    now,
                })).rebound,
            ).to.equal(false);
            expect(
                (await helpers.rebindVigilClientSessionContest({
                    sid: 'hydro-active-peer',
                    domainId: 'other-domain',
                    uid: 300,
                    contestId: null,
                    now,
                })).rebound,
            ).to.equal(false);

            // Missing sid & vigilSessionId throws TypeError.
            const missingKeyErr = await helpers
                .rebindVigilClientSessionContest({ domainId: 'system', uid: 300, contestId: null })
                .catch((e) => e);
            expect(missingKeyErr).to.be.instanceOf(TypeError);

            // Unbind with team role throws TypeError.
            const teamUnbindErr = await helpers
                .rebindVigilClientSessionContest({
                    sid: 'hydro-active-peer',
                    domainId: 'system',
                    uid: 300,
                    contestId: null,
                    role: { participationMode: 'team', role: 'captain' },
                    now,
                })
                .catch((e) => e);
            expect(teamUnbindErr).to.be.instanceOf(TypeError);
        } finally {
            restoreHydro();
        }
    });

    it('preserves peer sessions on non-team and team CAS misses (including post-E11000 compensation) (#352 #6)', async () => {
        try {
            const tidA = new ObjectId();
            const tidB = new ObjectId();
            const tidC = new ObjectId();
            const teamB = new ObjectId();
            const now = new Date('2026-12-29T14:00:00Z');
            const peerExpiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);

            // 1. Non-team CAS miss MUST NOT touch M1's active peer session on tidB.
            await helpers.persistVigilClientSession({
                sid: 'sid-m1-ind',
                vigilSessionId: 'v-m1-ind',
                domainId: 'system',
                contestId: tidB,
                uid: 260,
                machineId: 'm_1',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                now,
            });
            await helpers.persistVigilClientSession({
                sid: 'sid-m2-ind',
                vigilSessionId: 'v-m2-ind',
                domainId: 'system',
                contestId: tidA,
                uid: 260,
                machineId: 'm_2',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                now,
            });

            const nonTeamRaceColl = {
                async findOne(filter: any) {
                    const doc = await coll.findOne(filter);
                    if (doc && doc.vigilSessionId === 'v-m2-ind') {
                        // Concurrently switch v-m2-ind to tidC before CAS updateOne runs.
                        await coll.updateOne({ vigilSessionId: 'v-m2-ind' }, { $set: { contestId: tidC } });
                    }
                    return doc;
                },
                find: (filter: any) => coll.find(filter),
                updateOne: (filter: any, update: any, options?: any) => coll.updateOne(filter, update, options),
                updateMany: (filter: any, update: any) => coll.updateMany(filter, update),
            };
            const nonTeamRace = await helpers.rebindVigilClientSessionContest(
                {
                    sid: 'sid-m2-ind',
                    domainId: 'system',
                    uid: 260,
                    contestId: tidB,
                    now,
                },
                nonTeamRaceColl,
            );
            expect(nonTeamRace.rebound).to.equal(false);
            expect(nonTeamRace.displacedCount).to.equal(0);
            const m1AfterInd = await coll.findOne({ vigilSessionId: 'v-m1-ind' });
            expect(m1AfterInd!.active).to.equal(true);
            expect(m1AfterInd!.expiresAt.getTime()).to.equal(peerExpiresAt.getTime());

            // 2. Team CAS miss before updateOne (S2 concurrently revoked) MUST NOT evict M1's active team session.
            const teamRoleB = {
                participationMode: 'team' as const,
                teamId: teamB.toHexString(),
                role: 'captain' as const,
                teamRevision: 1,
                capabilities: {
                    canBrowseProblems: true,
                    canViewTeamRecords: true,
                    canEditCode: true,
                    canRun: true,
                    canSubmit: true,
                    canUseVirtualPrint: true,
                    canMinimize: true,
                },
            };
            await helpers.activateVigilClientSession({
                sessionId: 'v-m1-team',
                domainId: 'system',
                contestId: tidB,
                uid: 261,
                machineId: 'm_1',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                role: teamRoleB,
                now,
            });
            await helpers.persistVigilClientSession({
                sid: 'sid-m2-team',
                vigilSessionId: 'v-m2-team',
                domainId: 'system',
                contestId: tidA,
                uid: 261,
                machineId: 'm_2',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                now,
            });

            const preConflictTeamRaceColl = {
                async findOne(filter: any) {
                    const doc = await coll.findOne(filter);
                    if (doc && doc.vigilSessionId === 'v-m2-team') {
                        await coll.updateOne({ vigilSessionId: 'v-m2-team' }, { $set: { active: false } });
                    }
                    return doc;
                },
                find: (filter: any) => coll.find(filter),
                updateOne: (filter: any, update: any, options?: any) => coll.updateOne(filter, update, options),
                updateMany: (filter: any, update: any) => coll.updateMany(filter, update),
            };
            const preTeamRace = await helpers.rebindVigilClientSessionContest(
                {
                    sid: 'sid-m2-team',
                    domainId: 'system',
                    uid: 261,
                    contestId: tidB,
                    role: teamRoleB,
                    now,
                },
                preConflictTeamRaceColl,
            );
            expect(preTeamRace.rebound).to.equal(false);
            expect(preTeamRace.displacedCount).to.equal(0);
            expect((await coll.findOne({ vigilSessionId: 'v-m1-team' }))!.active).to.equal(true);

            // 3. Micro-race AFTER real E11000 + peer displacement: S2 closes right before retry CAS -> M1 MUST be restored!
            await coll.updateOne({ vigilSessionId: 'v-m2-team' }, { $set: { active: true, contestId: tidA } });
            const postDisplaceRaceColl = {
                findOne: (filter: any) => coll.findOne(filter),
                find: (filter: any) => coll.find(filter),
                updateOne: (filter: any, update: any, options?: any) => coll.updateOne(filter, update, options),
                async updateMany(filter: any, update: any) {
                    const res = await coll.updateMany(filter, update);
                    // Simulate micro-race: S2 is closed immediately after peer displacement and before retry CAS.
                    await coll.updateOne({ vigilSessionId: 'v-m2-team' }, { $set: { active: false } });
                    return res;
                },
            };
            const postTeamRace = await helpers.rebindVigilClientSessionContest(
                {
                    sid: 'sid-m2-team',
                    domainId: 'system',
                    uid: 261,
                    contestId: tidB,
                    role: teamRoleB,
                    now,
                },
                postDisplaceRaceColl,
            );
            expect(postTeamRace.rebound).to.equal(false);
            expect(postTeamRace.displacedCount).to.equal(0);
            const m1Restored = await coll.findOne({ vigilSessionId: 'v-m1-team' });
            expect(m1Restored!.active).to.equal(true);
            expect(m1Restored!.expiresAt.getTime()).to.equal(peerExpiresAt.getTime());
        } finally {
            restoreHydro();
        }
    });

    it('strictly scopes scopeOverrideContestIds per contest: prevents cross-contest bleed, preserves A across A->B->A, and restores accurately on rollback (#352 #1)', async () => {
        try {
            scopeResult = false;
            const tidA = new ObjectId();
            const tidB = new ObjectId();
            const tidC = new ObjectId();
            const contestA = { docId: tidA, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;
            const contestB = { docId: tidB, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;
            const contestC = { docId: tidC, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;

            // 1. Selector session with scopeOverride authorized ONLY for tidA.
            await helpers.persistVigilClientSession({
                sid: 'hydro-override-1',
                vigilSessionId: 'v-override-1',
                domainId: 'system',
                contestId: null,
                uid: 400,
                machineId: 'm_400',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: true,
                scopeOverrideContestIds: [tidA],
            });

            // While unbound (contestId === null), effectiveContestAccess MUST still fail closed even for tidA.
            expect(await helpers.effectiveContestAccess('system', contestA, 400, 'hydro-override-1')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });

            // Bind to tidA -> scopeOverride applies to tidA.
            const bindA = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-override-1',
                domainId: 'system',
                uid: 400,
                contestId: tidA,
            });
            expect(bindA.rebound).to.equal(true);
            expect(await helpers.effectiveContestAccess('system', contestA, 400, 'hydro-override-1')).to.deep.equal({ ok: true });

            // Switch A -> B (both omitting override and passing scopeOverride: false):
            // tidA's override MUST NOT bleed into out-of-scope tidB AND MUST NOT be wiped!
            const bindB = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-override-1',
                domainId: 'system',
                uid: 400,
                contestId: tidB,
                scopeOverride: false,
            });
            expect(bindB.rebound).to.equal(true);
            expect(await helpers.effectiveContestAccess('system', contestB, 400, 'hydro-override-1')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });
            expect(helpers.resolveSessionScopeOverrideContestIds(bindB.session).map((id) => id.toHexString())).to.deep.equal([
                tidA.toHexString(),
            ]);

            // Switch back B -> A: student MUST still retain approved override for A (anti-example B of #352 #1)!
            const backToA = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-override-1',
                domainId: 'system',
                uid: 400,
                contestId: tidA,
            });
            expect(backToA.rebound).to.equal(true);
            expect(await helpers.effectiveContestAccess('system', contestA, 400, 'hydro-override-1')).to.deep.equal({ ok: true });

            // Granting override for tidB unions [tidA, tidB] without bleeding into tidC; rollback restores exact [tidA].
            const snapshotBeforeGrant = helpers.resolveSessionScopeOverrideContestIds(backToA.session);
            const grantB = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-override-1',
                domainId: 'system',
                uid: 400,
                contestId: tidB,
                grantScopeOverrideContestId: tidB,
            });
            expect(grantB.rebound).to.equal(true);
            expect(await helpers.effectiveContestAccess('system', contestB, 400, 'hydro-override-1')).to.deep.equal({ ok: true });
            expect(helpers.sessionHasScopeOverrideForContest(grantB.session, tidC)).to.equal(false);
            expect(await helpers.effectiveContestAccess('system', contestC, 400, 'hydro-override-1')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });

            const rolledBack = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-override-1',
                domainId: 'system',
                uid: 400,
                contestId: tidA,
                expectedContestId: tidB,
                scopeOverrideContestIds: snapshotBeforeGrant,
            });
            expect(rolledBack.rebound).to.equal(true);
            expect(helpers.resolveSessionScopeOverrideContestIds(rolledBack.session).map((id) => id.toHexString())).to.deep.equal([
                tidA.toHexString(),
            ]);
            expect(await helpers.effectiveContestAccess('system', contestA, 400, 'hydro-override-1')).to.deep.equal({ ok: true });

            // 2. Unscoped scopeOverride: true with contestId: null and no scopeOverrideContestId(s) MUST fail closed on persist.
            await helpers.persistVigilClientSession({
                sid: 'hydro-unscoped-override',
                vigilSessionId: 'v-unscoped-override',
                domainId: 'system',
                contestId: null,
                uid: 401,
                machineId: 'm_401',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: true,
            });
            const unscopedDoc = await coll.findOne({ sid: 'hydro-unscoped-override' });
            expect(unscopedDoc!.scopeOverride).to.equal(false);
            expect(unscopedDoc!.scopeOverrideContestId).to.equal(null);
            expect(unscopedDoc!.scopeOverrideContestIds).to.deep.equal([]);

            // 3. Legacy row with scopeOverride: true and NO scopeOverrideContestId(s) pins to original tidA on switch & survives rollback!
            await coll.insertOne({
                _id: new ObjectId(),
                sid: 'hydro-legacy-override',
                vigilSessionId: 'v-legacy-override',
                domainId: 'system',
                contestId: tidA,
                uid: 402,
                machineId: 'm_402',
                active: true,
                participationMode: 'individual',
                isTemporary: true,
                scopeOverride: true,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 60_000),
            });
            const legacyBefore = await coll.findOne({ sid: 'hydro-legacy-override' });
            const legacyOverrideSnapshot = helpers.resolveSessionScopeOverrideContestIds(legacyBefore);
            expect(legacyOverrideSnapshot.map((id) => id.toHexString())).to.deep.equal([tidA.toHexString()]);
            expect(await helpers.effectiveContestAccess('system', contestA, 402, 'hydro-legacy-override')).to.deep.equal({ ok: true });
            await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-legacy-override',
                domainId: 'system',
                uid: 402,
                contestId: tidB,
            });
            expect(await helpers.effectiveContestAccess('system', contestB, 402, 'hydro-legacy-override')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });
            await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-legacy-override',
                domainId: 'system',
                uid: 402,
                contestId: tidA,
                expectedContestId: tidB,
                scopeOverrideContestIds: legacyOverrideSnapshot,
            });
            expect(await helpers.effectiveContestAccess('system', contestA, 402, 'hydro-legacy-override')).to.deep.equal({ ok: true });
        } finally {
            restoreHydro();
        }
    });

    it('preserves and merges scopeOverrideContestIds across persistVigilClientSession reconnects without erasing [A] or laundering into B (#388 #1B)', async () => {
        try {
            scopeResult = false;
            const tidA = new ObjectId();
            const tidB = new ObjectId();
            const tidC = new ObjectId();
            const contestA = { docId: tidA, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;
            const contestB = { docId: tidB, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;
            const contestC = { docId: tidC, participantScopeMode: 'schools', participantSchoolIds: [new ObjectId()] } as any;

            // 1. Session initially bound to tidA with approved scopeOverride for [tidA].
            await helpers.persistVigilClientSession({
                sid: 'hydro-reconn-1',
                vigilSessionId: 'v-reconn-1',
                domainId: 'system',
                contestId: tidA,
                uid: 410,
                machineId: 'm_410',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: true,
                scopeOverrideContestIds: [tidA],
            });
            expect(await helpers.effectiveContestAccess('system', contestA, 410, 'hydro-reconn-1')).to.deep.equal({ ok: true });

            // 2. Reconnect on same vigilSessionId while on open contest tidB with scopeOverride: false and empty/omitted list:
            //    MUST preserve existing [tidA], MUST NOT launder into tidB, and switching back to tidA MUST still pass!
            await helpers.persistVigilClientSession({
                sid: 'hydro-reconn-2',
                vigilSessionId: 'v-reconn-1',
                domainId: 'system',
                contestId: tidB,
                uid: 410,
                machineId: 'm_410',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
            });
            const afterReconnB = await coll.findOne({ vigilSessionId: 'v-reconn-1' });
            expect(afterReconnB!.scopeOverride).to.equal(true);
            expect(helpers.resolveSessionScopeOverrideContestIds(afterReconnB).map((id) => id.toHexString())).to.deep.equal([
                tidA.toHexString(),
            ]);
            expect(await helpers.effectiveContestAccess('system', contestB, 410, 'hydro-reconn-2')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });

            // 3. Reconnect on same vigilSessionId into unbound shell (contestId: null, scopeOverride: false):
            //    MUST STILL preserve [tidA], while failing closed while unbound.
            await helpers.persistVigilClientSession({
                sid: 'hydro-reconn-3',
                vigilSessionId: 'v-reconn-1',
                domainId: 'system',
                contestId: null,
                uid: 410,
                machineId: 'm_410',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                scopeOverrideContestIds: [],
            });
            const afterReconnNull = await coll.findOne({ vigilSessionId: 'v-reconn-1' });
            expect(afterReconnNull!.contestId).to.equal(null);
            expect(afterReconnNull!.scopeOverride).to.equal(true);
            expect(helpers.resolveSessionScopeOverrideContestIds(afterReconnNull).map((id) => id.toHexString())).to.deep.equal([
                tidA.toHexString(),
            ]);
            expect(await helpers.effectiveContestAccess('system', contestA, 410, 'hydro-reconn-3')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });

            // Rebinding back to tidA succeeds because [tidA] was preserved across reconnects!
            const backA = await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-reconn-3',
                domainId: 'system',
                uid: 410,
                contestId: tidA,
            });
            expect(backA.rebound).to.equal(true);
            expect(await helpers.effectiveContestAccess('system', contestA, 410, 'hydro-reconn-3')).to.deep.equal({ ok: true });

            // 4. Fresh persist with scopeOverride: false for current tidB BUT explicit scopeOverrideContestIds: [tidA] from Vigil:
            //    MUST retain [tidA] without allowing out-of-scope tidB or tidC!
            await helpers.persistVigilClientSession({
                sid: 'hydro-reconn-vigil-list',
                vigilSessionId: 'v-reconn-vigil-list',
                domainId: 'system',
                contestId: tidB,
                uid: 411,
                machineId: 'm_411',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
                scopeOverrideContestIds: [tidA],
            });
            expect(await helpers.effectiveContestAccess('system', contestB, 411, 'hydro-reconn-vigil-list')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });
            expect(await helpers.effectiveContestAccess('system', contestC, 411, 'hydro-reconn-vigil-list')).to.deep.equal({
                ok: false,
                reason: 'scope_miss',
            });
            await helpers.rebindVigilClientSessionContest({
                sid: 'hydro-reconn-vigil-list',
                domainId: 'system',
                uid: 411,
                contestId: tidA,
            });
            expect(await helpers.effectiveContestAccess('system', contestA, 411, 'hydro-reconn-vigil-list')).to.deep.equal({ ok: true });

            // 5. Fresh unbound session (contestId: null, no prior history, scopeOverride: false) remains scopeOverride: false / [].
            await helpers.persistVigilClientSession({
                sid: 'hydro-fresh-unbound',
                vigilSessionId: 'v-fresh-unbound',
                domainId: 'system',
                contestId: null,
                uid: 412,
                machineId: 'm_412',
                participationMode: 'individual',
                isTemporary: false,
                scopeOverride: false,
            });
            const freshUnbound = await coll.findOne({ vigilSessionId: 'v-fresh-unbound' });
            expect(freshUnbound!.scopeOverride).to.equal(false);
            expect(freshUnbound!.scopeOverrideContestIds).to.deep.equal([]);
            expect(freshUnbound!.scopeOverrideContestId).to.equal(null);

            // 6. Team persist also merges existing [tidA] with incoming [tidB] without erasing [tidA].
            const teamB = new ObjectId();
            await helpers.activateVigilClientSession({
                sessionId: 'v-reconn-team',
                domainId: 'system',
                contestId: tidB,
                uid: 413,
                machineId: 'm_413',
                clientProtocolVersion: 2,
                clientVersion: '1.6.0',
                role: {
                    participationMode: 'team',
                    teamId: teamB.toHexString(),
                    role: 'captain',
                    teamRevision: 1,
                    capabilities: {
                        canBrowseProblems: true,
                        canViewTeamRecords: true,
                        canEditCode: true,
                        canRun: true,
                        canSubmit: true,
                        canUseVirtualPrint: true,
                        canMinimize: true,
                    },
                },
            });
            await coll.updateOne(
                { vigilSessionId: 'v-reconn-team' },
                { $set: { scopeOverride: true, scopeOverrideContestId: tidA, scopeOverrideContestIds: [tidA] } },
            );
            await helpers.persistVigilClientSession({
                sid: 'hydro-reconn-team',
                vigilSessionId: 'v-reconn-team',
                domainId: 'system',
                contestId: tidB,
                uid: 413,
                machineId: 'm_413',
                participationMode: 'team',
                isTemporary: false,
                scopeOverride: false,
                scopeOverrideContestIds: [],
            });
            const afterTeamReconn = await coll.findOne({ vigilSessionId: 'v-reconn-team' });
            expect(afterTeamReconn!.scopeOverride).to.equal(true);
            expect(helpers.resolveSessionScopeOverrideContestIds(afterTeamReconn).map((id) => id.toHexString())).to.deep.equal([
                tidA.toHexString(),
            ]);
        } finally {
            restoreHydro();
        }
    });
});

describe('REQ-2 slice 1: lockout.ts selector & exam-mode API allowance without WHITELIST_PATHS bypass', () => {
    const contestA = new ObjectId('64a000000000000000000a01');
    const contestB = new ObjectId('64a000000000000000000b02');
    const contests: any[] = [];
    const clientSessions = new Map<string, any>();
    let lockout: typeof import('../src/lockout');

    before(() => {
        const lockoutPath = require.resolve('../src/lockout.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === lockoutPath) {
                if (request === 'hydrooj/src/model/builtin') {
                    return {
                        PERM: { PERM_EDIT_CONTEST: 2, PERM_ALL: PERM.PERM_ALL },
                        PRIV: { PRIV_EDIT_SYSTEM: 1 },
                    };
                }
                if (request === 'hydrooj/src/model/contest') {
                    return {
                        effectiveLockoutWindow: () => ({
                            blockStart: new Date(Date.now() - 60_000),
                            blockEnd: new Date(Date.now() + 60_000),
                        }),
                        getParticipationMode: () => 'individual',
                        isTeamBatchFinalizationPending: () => false,
                        hasParticipantScope: () => true,
                        getStatus: async () => ({ attend: 1 }),
                    };
                }
                if (request === 'hydrooj/src/model/contest-team') return { getTeamByMember: async () => null };
                if (request === 'hydrooj/src/model/document') {
                    return {
                        TYPE_CONTEST: 30,
                        coll: {
                            find() {
                                return {
                                    async *[Symbol.asyncIterator]() {
                                        for (const c of contests) yield c;
                                    },
                                };
                            },
                        },
                    };
                }
                if (request === 'hydrooj/src/model/user') {
                    return { __esModule: true, default: { listGroup: async () => [] } };
                }
                if (request === './helpers') {
                    return {
                        clientSessionKeyFromSession: (session: any) => session?.sessionId || session?.sid || '',
                        currentClientSession: async (sid: string) => clientSessions.get(sid) || null,
                        hitsParticipantScope: async () => true,
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[lockoutPath];
            lockout = require(lockoutPath);
        } finally {
            Module._load = originalLoad;
        }
    });

    beforeEach(() => {
        contests.length = 0;
        clientSessions.clear();
        lockout.invalidateLockoutCache();
    });

    function buildCtx(
        path: string,
        options: {
            method?: string;
            query?: Record<string, string>;
            json?: boolean;
            domainId?: string;
            uid?: number;
            session?: Record<string, unknown>;
            originalPath?: string;
        } = {},
    ) {
        const method = options.method || 'GET';
        const uid = options.uid ?? 62;
        const domainId = options.domainId || 'system';
        const response = { status: null as number | null, template: null as string | null, body: {}, redirect: null as string | null };
        const session = { uid, ...(options.session || {}) };
        const context = {
            request: { path, method, query: options.query || {} },
            originalPath: options.originalPath,
            query: options.query || {},
            session,
            HydroContext: {
                request: { path, method: method.toLowerCase(), json: options.json === true },
                response,
                user: { _id: uid, hasPriv: () => false, hasPerm: () => false },
                domain: { _id: domainId },
            },
        } as any;
        const handler = {
            context,
            request: context.HydroContext.request,
            response,
            session,
            user: context.HydroContext.user,
            domain: context.HydroContext.domain,
        } as any;
        return { context, handler, response };
    }

    async function runRequest(req: ReturnType<typeof buildCtx>, onAllowed?: () => void) {
        let businessLogicRan = false;
        let control: string | undefined;
        await lockout.vigilGuardLockoutLayer(req.context, async () => {
            control = lockout.enforceBoundClientHandler(req.handler);
            if (!control) {
                businessLogicRan = true;
                onAllowed?.();
            }
        });
        return { businessLogicRan, control };
    }

    it('NEVER adds /exam-mode or /api/exam-mode/* to WHITELIST_PATHS and keeps ordinary browsers locked out on them', async () => {
        const lockoutSrc = readFileSync(resolve(__dirname, '../src/lockout.ts'), 'utf8');
        const whitelistBlock = lockoutSrc.match(/const WHITELIST_PATHS = \[[\s\S]*?\];/)?.[0] || '';
        expect(whitelistBlock).to.not.equal('');
        expect(whitelistBlock).to.not.include('/exam-mode');
        expect(whitelistBlock).to.not.include('/api/exam-mode');

        contests.push({
            _id: contestA,
            docId: contestA,
            domainId: 'system',
            owner: 2,
            maintainer: [],
            title: 'Client Required Exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            participantScopeMode: 'schools',
        });

        for (const spec of [
            { path: '/exam-mode', method: 'GET', expected: `/client-required-notice?tid=${contestA.toHexString()}` },
            { path: '/d/system/exam-mode', method: 'GET', expected: `/d/system/client-required-notice?tid=${contestA.toHexString()}` },
            { path: '/api/exam-mode/select', method: 'POST', json: true, expected: `/client-required-notice?tid=${contestA.toHexString()}` },
            {
                path: '/d/system/api/exam-mode/select-status',
                method: 'GET',
                json: true,
                expected: `/d/system/client-required-notice?tid=${contestA.toHexString()}`,
            },
        ]) {
            const req = buildCtx(spec.path, { method: spec.method, json: spec.json, uid: 70 });
            const outcome = await runRequest(req);
            expect(outcome).to.deep.equal({ businessLogicRan: false, control: 'cleanup' });
            expect(req.context.session.uid).to.equal(0);
            expect(req.response.status).to.equal(302);
            expect(req.response.redirect).to.equal(spec.expected);
        }

        // Stale/revoked client cookie attempting /exam-mode or /api/exam-mode/select must also be evicted.
        for (const path of ['/exam-mode', '/api/exam-mode/select']) {
            const stale = buildCtx(path, {
                method: path.includes('select') ? 'POST' : 'GET',
                uid: 71,
                session: { sessionId: 'revoked-sid', examSessionId: 'v-revoked' },
            });
            const outcome = await runRequest(stale);
            expect(outcome).to.deep.equal({ businessLogicRan: false, control: 'cleanup' });
            expect(stale.context.session.uid).to.equal(0);
            expect(stale.context.session.sessionId).to.equal(undefined);
            expect(stale.response.status).to.equal(302);
            expect(stale.response.redirect).to.equal('/login');
        }
    });

    it('allows selector, exam-mode APIs, and Vigil launch paths for unbound client sessions (contestId: null) while redirecting all other routes to /d/:domain/exam-mode', async () => {
        clientSessions.set('shell-unbound', {
            sid: 'shell-unbound',
            vigilSessionId: 'v-unbound',
            domainId: 'schoolA',
            contestId: null,
            uid: 62,
            active: true,
            expiresAt: new Date(Date.now() + 60_000),
        });

        const allowedSpecs = [
            { path: '/exam-mode', domainId: 'schoolA' },
            { path: '/exam-mode/', domainId: 'schoolA' },
            { path: '/d/schoolA/exam-mode', domainId: 'schoolA' },
            { path: '/api/exam-mode/select', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/d/schoolA/api/exam-mode/finish', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/d/schoolA/api/exam-mode/select', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/api/exam-mode/select-status', method: 'GET', json: true, query: { requestId: 'r1' }, domainId: 'schoolA' },
            { path: '/vigil-launch', method: 'GET', domainId: 'schoolA' },
            { path: '/d/schoolA/vigil-launch', method: 'GET', domainId: 'schoolA' },
            { path: '/api/vigil/exchange-access-token', method: 'POST', json: true, domainId: 'schoolA' },
        ];
        for (const spec of allowedSpecs) {
            const req = buildCtx(spec.path, {
                method: spec.method,
                json: spec.json,
                query: spec.query,
                domainId: spec.domainId,
                session: { sessionId: 'shell-unbound' },
            });
            expect(await runRequest(req)).to.deep.equal({ businessLogicRan: true, control: undefined });
            expect(req.response.redirect).to.equal(null);
        }

        const deniedSpecs = [
            { path: '/', domainId: 'schoolA' },
            { path: '/p', domainId: 'schoolA' },
            { path: '/logout', domainId: 'schoolA' },
            { path: `/exam-mode/${contestA.toHexString()}`, domainId: 'schoolA' },
            { path: `/paper/${contestA.toHexString()}`, domainId: 'schoolA' },
            { path: '/p/100/submit', method: 'POST', query: { tid: contestA.toHexString() }, json: true, domainId: 'schoolA' },
            { path: '/record', query: { tid: contestA.toHexString() }, json: true, domainId: 'schoolA' },
            { path: '/api/exam-mode/', domainId: 'schoolA' },
            { path: '/api/exam-mode/../admin', domainId: 'schoolA' },
            { path: '/api/exam-mode/unknown', domainId: 'schoolA' },
            { path: '/api/exam-mode/finish/extra', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/d/otherDomain/api/exam-mode/finish', method: 'POST', json: true, domainId: 'otherDomain' },
            { path: '/api/exam-mode/select/extra', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/api/exam-mode/select-status/extra', domainId: 'schoolA' },
            { path: '/d/schoolA/api/exam-mode/debug', domainId: 'schoolA' },
            { path: '/api/exam-mode-evil/select', domainId: 'schoolA' },
            { path: '/exam-mode-evil', domainId: 'schoolA' },
            { path: '/exam-mode', domainId: 'otherDomain' },
            { path: '/api/exam-mode/select', method: 'POST', json: true, domainId: 'otherDomain' },
        ];
        for (const spec of deniedSpecs) {
            const req = buildCtx(spec.path, {
                method: spec.method,
                json: spec.json,
                query: spec.query,
                domainId: spec.domainId,
                session: { sessionId: 'shell-unbound' },
            });
            expect(await runRequest(req)).to.deep.equal({ businessLogicRan: false, control: 'cleanup' });
            expect(req.response.status).to.equal(302);
            expect(req.response.redirect).to.equal('/d/schoolA/exam-mode');
            expect(req.context.session.uid).to.equal(62);
        }
    });

    it('allows selector, exam-mode APIs, and launch routes for bound client sessions, guides cross-contest GET /exam-mode/:otherTid to /d/:domain/exam-mode, and confines other escapes', async () => {
        const cidA = contestA.toHexString();
        const cidB = contestB.toHexString();
        clientSessions.set('shell-bound', {
            sid: 'shell-bound',
            vigilSessionId: 'v-bound',
            domainId: 'system',
            contestId: contestA,
            uid: 62,
            active: true,
            expiresAt: new Date(Date.now() + 60_000),
        });

        for (const spec of [
            { path: '/exam-mode' },
            { path: '/d/system/exam-mode' },
            { path: '/api/exam-mode/select', method: 'POST', json: true },
            { path: '/api/exam-mode/select-status', method: 'GET', json: true },
            { path: '/vigil-launch' },
            { path: '/api/vigil/exchange-access-token', method: 'POST', json: true },
            { path: `/exam-mode/${cidA}` },
            { path: `/paper/${cidA}` },
        ]) {
            const req = buildCtx(spec.path, {
                method: spec.method,
                json: spec.json,
                session: { sessionId: 'shell-bound' },
            });
            expect(await runRequest(req)).to.deep.equal({ businessLogicRan: true, control: undefined });
        }

        // Cross-contest GET /exam-mode/:cidB in same domain redirects cleanly to selector /d/system/exam-mode.
        const crossExamGet = buildCtx(`/exam-mode/${cidB}`, { session: { sessionId: 'shell-bound' } });
        expect(await runRequest(crossExamGet)).to.deep.equal({ businessLogicRan: false, control: 'cleanup' });
        expect(crossExamGet.response.status).to.equal(302);
        expect(crossExamGet.response.redirect).to.equal('/d/system/exam-mode');

        // Cross-contest POST or /paper/:cidB or general OJ escape stays confined to bound contest /d/system/exam-mode/:cidA.
        for (const spec of [
            { path: `/exam-mode/${cidB}`, method: 'POST' },
            { path: `/paper/${cidB}` },
            { path: '/' },
            { path: '/p/100/submit', method: 'POST', query: { tid: cidB }, json: true },
            { path: '/api/exam-mode/unknown', json: true },
            { path: '/api/exam-mode/finish/extra', method: 'POST', json: true, domainId: 'schoolA' },
            { path: '/d/otherDomain/api/exam-mode/finish', method: 'POST', json: true, domainId: 'otherDomain' },
            { path: '/api/exam-mode/select/extra', method: 'POST', json: true },
        ]) {
            const req = buildCtx(spec.path, {
                method: spec.method,
                query: spec.query,
                json: spec.json,
                session: { sessionId: 'shell-bound' },
            });
            expect(await runRequest(req)).to.deep.equal({ businessLogicRan: false, control: 'cleanup' });
            expect(req.response.status).to.equal(302);
            expect(req.response.redirect).to.equal(`/d/system/exam-mode/${cidA}`);
        }

        // Malformed non-null contestId fails fast with TypeError.
        clientSessions.set('shell-corrupt', {
            sid: 'shell-corrupt',
            vigilSessionId: 'v-corrupt',
            domainId: 'system',
            contestId: 'corrupted-non-objectid',
            uid: 62,
            active: true,
            expiresAt: new Date(Date.now() + 60_000),
        });
        const corruptReq = buildCtx('/exam-mode', { session: { sessionId: 'shell-corrupt' } });
        const corruptErr = await runRequest(corruptReq).catch((e) => e);
        expect(corruptErr).to.be.instanceOf(TypeError);

        // Unbound HTML form 4xx error redirects cleanly back to /d/system/exam-mode while JSON API 4xx stays JSON.
        clientSessions.set('shell-unbound-form', {
            sid: 'shell-unbound-form',
            vigilSessionId: 'v-unbound-form',
            domainId: 'system',
            contestId: null,
            uid: 62,
            active: true,
            expiresAt: new Date(Date.now() + 60_000),
        });
        const htmlFormErr = buildCtx('/exam-mode', { method: 'POST', session: { sessionId: 'shell-unbound-form' } });
        await runRequest(htmlFormErr, () => {
            htmlFormErr.response.status = 400;
            htmlFormErr.response.template = 'error.html';
        });
        expect(htmlFormErr.response).to.include({
            status: 302,
            template: null,
            redirect: '/d/system/exam-mode',
        });

        const jsonApiErr = buildCtx('/api/exam-mode/select', {
            method: 'POST',
            json: true,
            session: { sessionId: 'shell-unbound-form' },
        });
        await runRequest(jsonApiErr, () => {
            jsonApiErr.response.status = 400;
            jsonApiErr.response.template = 'error.html';
            jsonApiErr.response.body = { ok: false, status: 'rejected', reason: 'invalid_tid' };
        });
        expect(jsonApiErr.response.status).to.equal(400);
        expect(jsonApiErr.response.redirect).to.equal(null);
    });
});
