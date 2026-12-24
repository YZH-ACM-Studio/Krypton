import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import * as framework from '@hydrooj/framework';
import { ValidationError } from 'hydrooj/src/error';

const Module = require('module');

interface StoredSession {
    sid: string;
    vigilSessionId: string;
    domainId: string;
    contestId: ObjectId;
    uid: number;
    machineId: string;
    active?: boolean;
    participationMode?: 'individual' | 'team';
    teamId?: ObjectId | null;
    teamRole?: string;
    teamRevision?: number | null;
    capabilities?: Record<string, boolean> | null;
    clientProtocolVersion?: number;
    clientVersion?: string;
    isTemporary: boolean;
    scopeOverride: boolean;
    createdAt: Date;
    updatedAt?: Date;
    expiresAt: Date;
}

const sessions = new Map<string, StoredSession>();

function matches(doc: Record<string, any>, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        const actual = doc[key];
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            if ('$ne' in expected && actual === expected.$ne) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

const sessionCollStub = {
    async findOne(filter: Record<string, any>) {
        for (const doc of sessions.values()) {
            if (matches(doc, filter)) return doc;
        }
        return null;
    },
    async updateOne(filter: Record<string, any>, update: Record<string, any>, options?: { upsert?: boolean }) {
        let hit: StoredSession | undefined;
        for (const doc of sessions.values()) {
            if (matches(doc, filter)) {
                hit = doc;
                break;
            }
        }
        if (hit) {
            if (update.$set) Object.assign(hit, update.$set);
            return { matchedCount: 1, modifiedCount: 1 };
        }
        if (!options?.upsert) {
            return { matchedCount: 0, modifiedCount: 0 };
        }
        const inserted: any = { ...(update.$setOnInsert || {}), ...(update.$set || {}) };
        sessions.set(inserted.vigilSessionId, inserted);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    },
    async updateMany(filter: Record<string, any>, update: Record<string, any>) {
        let modifiedCount = 0;
        for (const doc of sessions.values()) {
            if (matches(doc, filter)) {
                if (update.$set) Object.assign(doc, update.$set);
                modifiedCount++;
            }
        }
        return { modifiedCount };
    },
    async deleteOne(filter: Record<string, any>) {
        for (const [key, doc] of sessions.entries()) {
            if (matches(doc, filter)) {
                sessions.delete(key);
                return { deletedCount: 1 };
            }
        }
        return { deletedCount: 0 };
    },
    find() {
        return { toArray: async () => [...sessions.values()] };
    },
};

const helpersPath = require.resolve('../src/helpers.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === helpersPath) {
        if (request === './db') return { clientSessionsColl: sessionCollStub };
        if (request === 'hydrooj/src/model/contest') {
            return { hasParticipantScope: () => false, isClientRequired: () => true };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let helpers: typeof import('../src/helpers');
try {
    delete require.cache[helpersPath];
    helpers = require(helpersPath);
} finally {
    Module._load = originalLoad;
}

describe('ARCH-043: converged vigil.client_sessions write helpers & VigilForceFinalizeHandler', () => {
    beforeEach(() => {
        sessions.clear();
    });

    it('preserves isTemporary=true and scopeOverride=true when activateVigilClientSession is retried after /vigil-launch', async () => {
        const contestId = new ObjectId();
        const sessionId = 'v_sess_temp_override';

        // 1. /vigil-launch persists a temporary student session with scopeOverride=true
        await helpers.persistVigilClientSession({
            sid: 'hydro-sid-abc',
            vigilSessionId: sessionId,
            domainId: 'system',
            contestId,
            uid: 100,
            machineId: 'm_01',
            clientProtocolVersion: 2,
            clientVersion: '1.5.0',
            participationMode: 'individual',
            isTemporary: true,
            scopeOverride: true,
        });

        expect(sessions.get(sessionId)).to.include({
            sid: 'hydro-sid-abc',
            isTemporary: true,
            scopeOverride: true,
            active: true,
        });

        // 2. Retried /api/vigil/notify-session-opened must NOT clobber isTemporary/scopeOverride/sid
        await helpers.activateVigilClientSession({
            sessionId,
            domainId: 'system',
            contestId,
            uid: 100,
            machineId: 'm_01',
            clientProtocolVersion: 2,
            clientVersion: '1.5.1',
            role: { participationMode: 'individual', role: 'individual' },
        });

        const afterRetry = sessions.get(sessionId)!;
        expect(afterRetry.isTemporary).to.equal(true);
        expect(afterRetry.scopeOverride).to.equal(true);
        expect(afterRetry.sid).to.equal('hydro-sid-abc');
        expect(afterRetry.clientVersion).to.equal('1.5.1');

        // 3. Fresh activation (insert path) sets defaults isTemporary=false, scopeOverride=false via $setOnInsert
        await helpers.activateVigilClientSession({
            sessionId: 'v_sess_fresh',
            domainId: 'system',
            contestId,
            uid: 101,
            machineId: 'm_02',
            clientProtocolVersion: 2,
            clientVersion: '1.5.0',
            role: { participationMode: 'individual', role: 'individual' },
        });
        expect(sessions.get('v_sess_fresh')).to.include({
            sid: 'vigil:v_sess_fresh',
            isTemporary: false,
            scopeOverride: false,
            active: true,
        });
    });

    it('deactivates prior active team session on new activation and enforces activation before team persist', async () => {
        const contestId = new ObjectId();
        const teamId = new ObjectId();
        await helpers.activateVigilClientSession({
            sessionId: 'team_s1',
            domainId: 'system',
            contestId,
            uid: 50,
            machineId: 'm_old',
            clientProtocolVersion: 2,
            clientVersion: '1.5.0',
            role: {
                participationMode: 'team',
                teamId: teamId.toHexString(),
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
        await helpers.activateVigilClientSession({
            sessionId: 'team_s2',
            domainId: 'system',
            contestId,
            uid: 50,
            machineId: 'm_new',
            clientProtocolVersion: 2,
            clientVersion: '1.5.0',
            role: {
                participationMode: 'team',
                teamId: teamId.toHexString(),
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

        expect(sessions.get('team_s1')?.active).to.equal(false);
        expect(sessions.get('team_s2')?.active).to.equal(true);

        // Team persist fails for inactive/missing session and succeeds for active session
        const inactiveErr = await helpers
            .persistVigilClientSession({
                sid: 'sid-old',
                vigilSessionId: 'team_s1',
                domainId: 'system',
                contestId,
                uid: 50,
                machineId: 'm_old',
                participationMode: 'team',
                isTemporary: false,
                scopeOverride: false,
            })
            .catch((e) => e);
        expect(inactiveErr).to.be.instanceOf(Error);

        await helpers.persistVigilClientSession({
            sid: 'sid-new',
            vigilSessionId: 'team_s2',
            domainId: 'system',
            contestId,
            uid: 50,
            machineId: 'm_new',
            participationMode: 'team',
            isTemporary: false,
            scopeOverride: false,
        });
        expect(sessions.get('team_s2')?.sid).to.equal('sid-new');

        expect(await helpers.deleteClientSessionByVigilSessionId('')).to.equal(0);
        expect(await helpers.deleteClientSessionByVigilSessionId('team_s2')).to.equal(1);
        expect(sessions.has('team_s2')).to.equal(false);
    });

    it('VigilForceFinalizeHandler validates ObjectId, queries document.TYPE_CONTEST, uses static closeSessionOnVigil, and deletes local session', async () => {
        const vigilHandlerPath = require.resolve('../../hydrooj/src/handler/vigil-integration.ts');
        const contestId = new ObjectId();
        const closeCalls: Array<[string, string, string]> = [];
        const docQueries: Array<Record<string, any>> = [];
        const routes = new Map<string, any>();

        sessions.set('sess-force', {
            sid: 'hydro-force',
            vigilSessionId: 'sess-force',
            domainId: 'schoolA',
            contestId,
            uid: 77,
            machineId: 'm_77',
            active: true,
            isTemporary: false,
            scopeOverride: false,
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3600_000),
        });

        const loadOrig = Module._load;
        delete require.cache[vigilHandlerPath];
        Module._load = function patched(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === vigilHandlerPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: class {
                            response: Record<string, any> = {};
                            request: Record<string, any> = {};
                            session: Record<string, any> = {};
                        },
                        DomainModel: {},
                        OplogModel: { log: async () => undefined },
                        PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
                        requireServiceToken: () => undefined,
                        UserModel: { coll: { updateOne: async () => ({}) } },
                        ValidationError,
                    };
                }
                if (request === '../model/document') {
                    return { TYPE_CONTEST: 30, coll: {} };
                }
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection(name: string) {
                                if (name === 'vigil.client_sessions') return sessionCollStub;
                                if (name === 'document') {
                                    return {
                                        async findOne(query: Record<string, any>) {
                                            docQueries.push(query);
                                            return { domainId: 'schoolA', docId: contestId, rule: 'exam' };
                                        },
                                    };
                                }
                                return {};
                            },
                        },
                    };
                }
                if (request === '../service/vigil-bridge') {
                    return {
                        buildContestNetworkSyncPayload: () => ({}),
                        classifyVigilBridgeFailure: () => ({}),
                        async closeSessionOnVigil(cid: string, sid: string, reason: string) {
                            closeCalls.push([cid, sid, reason]);
                        },
                        executeRecordingDelete: async () => ({}),
                        parseVigilExamNetworkProjection: () => ({}),
                        previewRecordingDelete: async () => ({}),
                        verifyAccessTokenWithVigil: async () => ({ valid: false }),
                        vigilProtocolLocalizedMessage: () => null,
                    };
                }
                if (request === './paper') {
                    return {
                        async finalizePaperForUser() {
                            return [new ObjectId()];
                        },
                    };
                }
                if (request === '@hydrooj/krypton-vigilguard/src/helpers') {
                    return helpers;
                }
                if (
                    [
                        '../model/contest',
                        '../model/contest-team',
                        '../model/vigil-contest-role',
                        '../model/system',
                        '../service/student-directory',
                        '../lib/vigil-integration-attendance',
                        '../model/exam-network-execution',
                    ].includes(request)
                ) {
                    return {};
                }
            }
            return loadOrig.call(this, request, parent, isMain);
        };

        try {
            const mod = require(vigilHandlerPath);
            await mod.apply({
                Route(name: string, _path: string, Ctor: any) {
                    routes.set(name, Ctor);
                },
            });

            const ForceFinalizeCtor = routes.get('vigil_force_finalize');
            // 1. Invalid ojContestId -> ValidationError before touching DB
            const badHandler = new ForceFinalizeCtor();
            const badErr = await badHandler.post({}, 'sess-force', 77, 'not-a-valid-oid').catch((e: unknown) => e);
            expect(badErr).to.be.instanceOf(ValidationError);
            expect(docQueries).to.have.length(0);

            // 2. Valid ojContestId -> queries TYPE_CONTEST, calls closeSessionOnVigil, deletes session
            const okHandler = new ForceFinalizeCtor();
            await okHandler.post({}, 'sess-force', 77, contestId.toHexString());
            expect(docQueries).to.have.length(1);
            expect(docQueries[0].docType).to.equal(30);
            expect(docQueries[0].docId.equals(contestId)).to.equal(true);
            expect(closeCalls).to.deep.equal([[contestId.toHexString(), 'sess-force', 'force_finalize']]);
            expect(sessions.has('sess-force')).to.equal(false);
            expect(okHandler.response.body.ok).to.equal(true);
            expect(okHandler.response.body.count).to.equal(1);
        } finally {
            Module._load = loadOrig;
            delete require.cache[vigilHandlerPath];
        }

        // Source contract: no hardcoded docType: 30, no dynamic require of vigil-bridge, no (db as any) on vigil.client_sessions
        const src = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/vigil-integration.ts'), 'utf8');
        expect(src).not.to.include('docType: 30');
        expect(src).not.to.include("require('../service/vigil-bridge')");
        expect(src).not.to.include("(db as any).collection('vigil.client_sessions')");
    });

    it('deactivates prior active individual sessions for the same user and contest while isolating other users/contests', async () => {
        const contestA = new ObjectId();
        const contestB = new ObjectId();
        await helpers.activateVigilClientSession({
            sessionId: 'ind_a_old',
            domainId: 'system',
            contestId: contestA,
            uid: 88,
            machineId: 'm_a',
            clientProtocolVersion: 1,
            clientVersion: '1.5.0',
            role: { participationMode: 'individual', role: 'individual' },
        });
        await helpers.activateVigilClientSession({
            sessionId: 'ind_other_contest',
            domainId: 'system',
            contestId: contestB,
            uid: 88,
            machineId: 'm_b',
            clientProtocolVersion: 1,
            clientVersion: '1.5.0',
            role: { participationMode: 'individual', role: 'individual' },
        });
        await helpers.activateVigilClientSession({
            sessionId: 'ind_other_user',
            domainId: 'system',
            contestId: contestA,
            uid: 89,
            machineId: 'm_c',
            clientProtocolVersion: 1,
            clientVersion: '1.5.0',
            role: { participationMode: 'individual', role: 'individual' },
        });

        await helpers.activateVigilClientSession({
            sessionId: 'ind_a_new',
            domainId: 'system',
            contestId: contestA,
            uid: 88,
            machineId: 'm_d',
            clientProtocolVersion: 1,
            clientVersion: '1.5.0',
            role: { participationMode: 'individual', role: 'individual' },
        });

        expect(sessions.get('ind_a_old')?.active).to.equal(false);
        expect(sessions.get('ind_a_new')?.active).to.equal(true);
        expect(sessions.get('ind_other_contest')?.active).to.equal(true);
        expect(sessions.get('ind_other_user')?.active).to.equal(true);
    });
});
