import { expect } from 'chai';
import { rejects } from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    canGrantTeachShareCodeCapabilities,
    parseTeachShareCodeCollabConfig,
    PERM,
    PRIV,
    TEACH_COLLABORATOR_CAPABILITIES,
    TEACH_COLLABORATOR_PRESETS,
} from '@hydrooj/common';
import * as teachCollaborator from '../src/model/teach-collaborator';
import type { TeachCollaboratorDoc } from '../src/model/teach-collaborator';
import {
    applyTeachCollabMigration,
    planTeachCollabMigration,
    runTeachCollabMigrateCommand,
    verifyTeachCollabMigration,
    type TeachCollabMigrateRawDocument,
    type TeachCollabMigrateStore,
    type TeachCollabMigrationEntry,
} from '../src/commands/teach-collab-migrate';

const Module = require('module');

function createInMemoryCollaboratorColl() {
    const rows: TeachCollaboratorDoc[] = [];
    const indexes: Array<{ key: Record<string, number>; options: Record<string, unknown> }> = [];

    function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
        for (const [k, v] of Object.entries(filter)) {
            const actual = doc[k];
            if (v && typeof v === 'object' && !(v instanceof ObjectId) && !Array.isArray(v)) {
                const ops = v as Record<string, unknown>;
                if ('$in' in ops && Array.isArray(ops.$in)) {
                    const hit = ops.$in.some((item) =>
                        item instanceof ObjectId && actual instanceof ObjectId ? item.equals(actual) : item === actual,
                    );
                    if (!hit) return false;
                    continue;
                }
            }
            if (v instanceof ObjectId && actual instanceof ObjectId) {
                if (!v.equals(actual)) return false;
            } else if (actual !== v) {
                return false;
            }
        }
        return true;
    }

    function applyUpdate(doc: TeachCollaboratorDoc, update: Record<string, Record<string, unknown>>) {
        if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
                (doc as unknown as Record<string, unknown>)[k] = v;
            }
        }
        if (update.$unset) {
            for (const k of Object.keys(update.$unset)) {
                delete (doc as unknown as Record<string, unknown>)[k];
            }
        }
        if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
                const cur = Number((doc as unknown as Record<string, unknown>)[k] ?? 0);
                (doc as unknown as Record<string, unknown>)[k] = cur + Number(v);
            }
        }
    }

    const coll = {
        rows,
        indexes,
        async createIndex(key: Record<string, number>, options: Record<string, unknown> = {}) {
            indexes.push({ key, options });
            return String(options.name || 'idx');
        },
        async findOne(filter: Record<string, unknown>) {
            const found = rows.find((row) => matches(row as unknown as Record<string, unknown>, filter));
            return found ? { ...found, capabilities: [...found.capabilities] } : null;
        },
        find(filter: Record<string, unknown>) {
            let result = rows.filter((row) => matches(row as unknown as Record<string, unknown>, filter));
            return {
                sort(spec: Record<string, 1 | -1>) {
                    const entries = Object.entries(spec);
                    result = [...result].sort((a, b) => {
                        for (const [field, dir] of entries) {
                            const av = (a as unknown as Record<string, unknown>)[field];
                            const bv = (b as unknown as Record<string, unknown>)[field];
                            const an = av instanceof Date ? av.getTime() : Number(av ?? 0);
                            const bn = bv instanceof Date ? bv.getTime() : Number(bv ?? 0);
                            if (an !== bn) return (an - bn) * dir;
                        }
                        return 0;
                    });
                    return this;
                },
                async toArray() {
                    return result.map((row) => ({ ...row, capabilities: [...row.capabilities] }));
                },
            };
        },
        async insertOne(doc: TeachCollaboratorDoc) {
            const dup = rows.find(
                (row) =>
                    row.domainId === doc.domainId &&
                    row.docType === doc.docType &&
                    row.docId.equals(doc.docId) &&
                    row.uid === doc.uid,
            );
            if (dup) {
                const err = new Error('E11000 duplicate key') as Error & { code: number };
                err.code = 11000;
                throw err;
            }
            rows.push({ ...doc, capabilities: [...doc.capabilities] });
            return { insertedId: doc._id };
        },
        async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) {
            const found = rows.find((row) => matches(row as unknown as Record<string, unknown>, filter));
            if (!found) return null;
            applyUpdate(found, update);
            return { ...found, capabilities: [...found.capabilities] };
        },
        async deleteMany(filter: Record<string, unknown>) {
            let deletedCount = 0;
            for (let i = rows.length - 1; i >= 0; i--) {
                if (matches(rows[i] as unknown as Record<string, unknown>, filter)) {
                    rows.splice(i, 1);
                    deletedCount += 1;
                }
            }
            return { deletedCount };
        },
        async distinct(field: string, filter: Record<string, unknown>) {
            const matched = rows.filter((row) => matches(row as unknown as Record<string, unknown>, filter));
            const seen = new Set<string>();
            const out: unknown[] = [];
            for (const row of matched) {
                const val = (row as unknown as Record<string, unknown>)[field];
                const key = val instanceof ObjectId ? val.toHexString() : String(val);
                if (!seen.has(key)) {
                    seen.add(key);
                    out.push(val);
                }
            }
            return out;
        },
    };
    return coll;
}

function makeActor(uid: number, perms: readonly bigint[] = [], privs: readonly number[] = []) {
    const permSet = new Set(perms);
    const privSet = new Set(privs);
    return {
        _id: uid,
        uname: `user_${uid}`,
        hasPerm: (...wanted: bigint[]) => wanted.some((p) => permSet.has(p)),
        hasPriv: (...wanted: number[]) => wanted.some((p) => privSet.has(p)),
        own: (doc: { owner?: number; maintainer?: number[] }, exact?: boolean) =>
            exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer || []).includes(uid),
    };
}

describe('teach.collaborators model, handler, anti-escalation, cascade & migration CLI', () => {
    const domainId = 'system';
    const ownerUid = 10;
    const managerUid = 20;
    const restrictedManagerUid = 21;
    const taUid = 30;
    const verifierUid = 40;
    const viewerUid = 50;
    const contestId = new ObjectId();
    const practiceId = new ObjectId();

    let coll: ReturnType<typeof createInMemoryCollaboratorColl>;
    let invalidatedLockout: Array<{ domainId: string; uid: number }>;
    let syncedVerifiers: Array<{ domainId: string; containerId: string; pids: number[]; verifiers: number[] }>;
    let revokedContainerAll: Array<{ domainId: string; containerId: string }>;
    let revokedContainerUser: Array<{ domainId: string; containerId: string; uid: number }>;
    let savedHydro: unknown;

    beforeEach(() => {
        coll = createInMemoryCollaboratorColl();
        teachCollaborator.setTeachCollaboratorCollectionForTest(coll as unknown as Parameters<typeof teachCollaborator.setTeachCollaboratorCollectionForTest>[0]);
        invalidatedLockout = [];
        syncedVerifiers = [];
        revokedContainerAll = [];
        revokedContainerUser = [];
        savedHydro = (globalThis as { Hydro?: unknown }).Hydro;
        (globalThis as { Hydro?: unknown }).Hydro = {
            model: {
                vigilguard: {
                    invalidateLockoutCache(d: string, u: number) {
                        invalidatedLockout.push({ domainId: d, uid: u });
                    },
                },
                permits: {
                    async syncContainerVerifiers(d: string, cid: ObjectId, pids: number[], verifiers: number[]) {
                        syncedVerifiers.push({ domainId: d, containerId: cid.toHexString(), pids: [...pids], verifiers: [...verifiers] });
                        return { added: verifiers.length, removed: 0 };
                    },
                    async revokeContainerAllVerifiers(d: string, cid: ObjectId) {
                        revokedContainerAll.push({ domainId: d, containerId: cid.toHexString() });
                        return 1;
                    },
                    async revokeContainerUserVerifiers(d: string, cid: ObjectId, uid: number) {
                        revokedContainerUser.push({ domainId: d, containerId: cid.toHexString(), uid });
                        return 1;
                    },
                },
            },
        };
    });

    afterEach(() => {
        teachCollaborator.setTeachCollaboratorCollectionForTest(null);
        (globalThis as { Hydro?: unknown }).Hydro = savedHydro;
    });

    it('keeps student papers out of every preset and limits explicit invitation grants to the issuer’s scope', () => {
        for (const preset of Object.keys(TEACH_COLLABORATOR_PRESETS)) {
            const grant = parseTeachShareCodeCollabConfig({ preset, syncProblemVerify: false });
            expect(grant.capabilities, preset).not.to.include('export_student_papers');
        }
        const existing = parseTeachShareCodeCollabConfig({
            preset: 'manager',
            capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
            syncProblemVerify: false,
        });
        expect(existing.capabilities).to.include('export_answers').and.not.include('export_student_papers');
        const explicit = parseTeachShareCodeCollabConfig({
            capabilities: [...TEACH_COLLABORATOR_PRESETS.ta, 'export_student_papers'],
            syncProblemVerify: false,
        });
        expect(explicit.preset).to.equal('custom');
        expect(explicit.capabilities).to.include('export_student_papers').and.not.include('export_answers');
        const actor = {
            isOwner: false,
            isAdmin: false,
            capabilities: [...TEACH_COLLABORATOR_PRESETS.manager, 'manage_collaborators'] as const,
        };
        expect(canGrantTeachShareCodeCapabilities(actor, explicit.capabilities)).to.equal(false);
        expect(canGrantTeachShareCodeCapabilities({
            ...actor,
            capabilities: [...actor.capabilities, 'export_student_papers'],
        }, explicit.capabilities)).to.equal(true);
    });

    it('creates the 3 required indexes and enforces CAS revision & vigil cache invalidation on upsert/revoke', async () => {
        await teachCollaborator.ensureIndexes();
        expect(coll.indexes.map((idx) => idx.options.name)).to.deep.equal([
            'teach_collab_domain_doc_uid_unique',
            'teach_collab_domain_uid_active_type',
            'teach_collab_domain_doc_active',
        ]);
        expect(coll.indexes[0].options.unique).to.equal(true);

        const created = await teachCollaborator.upsertCollaborator({
            domainId,
            docType: 30,
            docId: contestId,
            uid: taUid,
            capabilities: [...TEACH_COLLABORATOR_PRESETS.ta],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: ownerUid,
            expectedRevision: 0,
        });
        expect(created.doc.revision).to.equal(1);
        expect(created.doc.preset).to.equal('ta');
        expect(invalidatedLockout).to.deep.equal([{ domainId, uid: taUid }]);

        let conflictErr: unknown = null;
        try {
            await teachCollaborator.upsertCollaborator({
                domainId,
                docType: 30,
                docId: contestId,
                uid: taUid,
                capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
                syncProblemVerify: false,
                source: 'direct',
                actorUid: ownerUid,
                expectedRevision: 0,
            });
        } catch (err) {
            conflictErr = err;
        }
        expect(conflictErr).to.be.an('error');
        expect((conflictErr as { name?: string }).name).to.equal('TeachCollaboratorConflictError');

        const updated = await teachCollaborator.upsertCollaborator({
            domainId,
            docType: 30,
            docId: contestId,
            uid: taUid,
            capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
            syncProblemVerify: false,
            source: 'direct',
            actorUid: ownerUid,
            expectedRevision: 1,
        });
        expect(updated.doc.revision).to.equal(2);
        expect(updated.doc.preset).to.equal('manager');
        expect(updated.doc.capabilities).to.not.include('manage_collaborators');

        const revoked = await teachCollaborator.revokeCollaborator({
            domainId,
            docType: 30,
            docId: contestId,
            uid: taUid,
            actorUid: ownerUid,
            expectedRevision: 2,
        });
        expect(revoked.revoked).to.equal(true);
        expect(await teachCollaborator.getCollaboratorStateForUser(domainId, 30, contestId, taUid)).to.equal('revoked');
        expect(invalidatedLockout.length).to.equal(3);
    });

    it('enforces delegation anti-escalation, syncProblemVerify, site messages, oplog, and selfRevoke via handler', async () => {
        const handlerPath = require.resolve('../src/handler/teach-collaborator.ts');
        const originalLoad = Module._load;
        const sentMessages: Array<{ from: number; to: number; body: string }> = [];
        const oplogs: Array<{ type: string; payload: Record<string, unknown> }> = [];
        const virtualUid = 500;
        const users: Record<number, { _id: number; uname: string; isVirtual?: boolean }> = {
            [ownerUid]: { _id: ownerUid, uname: 'owner' },
            [managerUid]: { _id: managerUid, uname: 'mgr' },
            [restrictedManagerUid]: { _id: restrictedManagerUid, uname: 'restricted' },
            [taUid]: { _id: taUid, uname: 'ta' },
            [verifierUid]: { _id: verifierUid, uname: 'verifier' },
            [viewerUid]: { _id: viewerUid, uname: 'viewer' },
            [virtualUid]: { _id: virtualUid, uname: '算法课程组', isVirtual: true },
        };
        const contestDoc = {
            _id: contestId,
            docId: contestId,
            domainId,
            docType: 30,
            rule: 'acm',
            title: '期中比赛',
            owner: ownerUid,
            pids: [101, 102],
            verifiers: [],
        };
        const practiceDoc = {
            _id: practiceId,
            docId: practiceId,
            domainId,
            docType: 40,
            kind: 'problem_set',
            title: '动态规划练习',
            owner: ownerUid,
            dag: [{ _id: 1, title: '阶段一', requireNids: [], pids: [201, 202] }],
        };

        const mockBaseHandler = class MockHandler {
            domain = { _id: domainId };
            user: unknown = null;
            request: { body?: Record<string, unknown> } = { body: {} };
            args: Record<string, unknown> = {};
            response: { body?: Record<string, unknown> } = {};
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === handlerPath) {
                if (request === '../service/server') {
                    return {
                        Handler: mockBaseHandler,
                        param: () => () => undefined,
                        Types: { String: 'String' },
                    };
                }
                if (request === '../model/message') {
                    return {
                        __esModule: true,
                        default: {
                            FLAG_UNREAD: 1,
                            async send(from: number, to: number, body: string) {
                                sentMessages.push({ from, to, body });
                            },
                        },
                    };
                }
                if (request === '../model/oplog') {
                    return {
                        async log(_h: unknown, type: string, payload: Record<string, unknown>) {
                            oplogs.push({ type, payload });
                        },
                    };
                }
                if (request === '../model/user') {
                    return {
                        __esModule: true,
                        default: {
                            async getList(_d: string, uids: number[]) {
                                const out: Record<number, { _id: number; uname: string }> = {};
                                for (const u of uids) {
                                    if (users[u]) out[u] = users[u];
                                }
                                return out;
                            },
                        },
                    };
                }
                if (request === '../model/training') {
                    return {
                        getPids(dag: Array<{ pids?: number[] }>) {
                            return dag.flatMap((n) => n.pids || []);
                        },
                    };
                }
            }
            if (request === '../model/contest' && parent?.filename?.endsWith('teach-access.ts')) {
                return {
                    RULES: { acm: { hidden: false } },
                    async get(_d: string, id: ObjectId) {
                        if (id.equals(contestId)) return contestDoc;
                        throw new Error('not found');
                    },
                };
            }
            if (request === '../model/training' && parent?.filename?.endsWith('teach-access.ts')) {
                return {
                    async get(_d: string, id: ObjectId) {
                        if (id.equals(practiceId)) return practiceDoc;
                        throw new Error('not found');
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let TeachCollaboratorsHandler: new () => {
            domain: { _id: string };
            user: unknown;
            request: { body: Record<string, unknown> };
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            get(d: string, type: string, id: string): Promise<void>;
            post(d: string, type: string, id: string): Promise<void>;
        };
        let TeachCollaboratorsRevokeHandler: new () => {
            domain: { _id: string };
            user: unknown;
            request: { body: Record<string, unknown> };
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            post(d: string, type: string, id: string): Promise<void>;
        };
        const accessPath = require.resolve('../src/lib/teach-access.ts');
        try {
            delete require.cache[accessPath];
            delete require.cache[handlerPath];
            ({ TeachCollaboratorsHandler, TeachCollaboratorsRevokeHandler } = require(handlerPath));
        } finally {
            Module._load = originalLoad;
        }

        const ownerActor = makeActor(ownerUid, [PERM.PERM_EDIT_CONTEST_SELF, PERM.PERM_EDIT_TRAINING_SELF]);

        const { assertTeachCapability, resolveTeachCapabilities } = require(accessPath) as typeof import('../src/lib/teach-access');
        const exportPapers = (actor: ReturnType<typeof makeActor>) =>
            assertTeachCapability(domainId, actor, 'acm', contestId, 'export_student_papers');
        expect(await exportPapers(ownerActor)).to.equal(contestDoc);
        expect(await exportPapers(makeActor(88, [PERM.PERM_EDIT_CONTEST]))).to.equal(contestDoc);

        const paperGrant = new TeachCollaboratorsHandler();
        paperGrant.user = ownerActor;
        const paperActor = makeActor(taUid);
        const required = ['view_grades', 'view_roster', 'view_code', 'export_student_papers'];
        for (const omitted of [null, ...required]) {
            const capabilities = ['view_set', ...required.filter((cap) => cap !== omitted)];
            paperGrant.request = { body: { uid: taUid, capabilities } };
            await paperGrant.post(domainId, 'acm', contestId.toHexString());
            const access = await resolveTeachCapabilities(domainId, paperActor, 'acm', contestDoc);
            expect(access.canExportStudentPapers, String(omitted)).to.equal(omitted === null);
            expect(access.canExportAnswers).to.equal(false);
            if (omitted === null) expect(await exportPapers(paperActor)).to.equal(contestDoc);
            else await rejects(exportPapers(paperActor), { name: 'PermissionError' });
        }

        // 1. Owner adds a verifier with syncProblemVerify: true on contest AND practice
        const grantH = new TeachCollaboratorsHandler();
        grantH.user = ownerActor;
        grantH.request = {
            body: {
                uids: [verifierUid],
                preset: 'verifier',
                syncProblemVerify: true,
                note: '请帮忙验题',
            },
        };
        await grantH.post(domainId, 'acm', contestId.toHexString());
        expect(syncedVerifiers).to.have.length(1);
        expect(syncedVerifiers[0].verifiers).to.deep.equal([verifierUid]);
        expect(syncedVerifiers[0].pids).to.deep.equal([101, 102]);
        expect(sentMessages.some((m) => m.to === verifierUid && m.body.includes('期中比赛'))).to.equal(true);
        expect(oplogs.some((o) => o.type === 'teach.collaborator.grant')).to.equal(true);

        // Practice syncProblemVerify
        const grantPracticeH = new TeachCollaboratorsHandler();
        grantPracticeH.user = ownerActor;
        grantPracticeH.request = {
            body: {
                uid: verifierUid,
                preset: 'verifier',
                syncProblemVerify: true,
            },
        };
        await grantPracticeH.post(domainId, 'practice', practiceId.toHexString());
        expect(syncedVerifiers).to.have.length(2);
        expect(syncedVerifiers[1].containerId).to.equal(practiceId.toHexString());
        expect(syncedVerifiers[1].pids).to.deep.equal([201, 202]);

        // 2. Owner adds restricted manager (view_set + view_grades + manage_collaborators ONLY)
        const grantRestricted = new TeachCollaboratorsHandler();
        grantRestricted.user = ownerActor;
        grantRestricted.request = {
            body: {
                uid: restrictedManagerUid,
                capabilities: ['view_set', 'view_grades', 'manage_collaborators'],
                syncProblemVerify: false,
            },
        };
        await grantRestricted.post(domainId, 'acm', contestId.toHexString());

        // Also owner adds full manager (with edit_content)
        const grantMgr = new TeachCollaboratorsHandler();
        grantMgr.user = ownerActor;
        grantMgr.request = {
            body: {
                uid: managerUid,
                preset: 'manager',
                syncProblemVerify: false,
            },
        };
        await grantMgr.post(domainId, 'acm', contestId.toHexString());
        await rejects(exportPapers(makeActor(managerUid)), { name: 'PermissionError' });

        const restrictedActor = makeActor(restrictedManagerUid);
        const overGrant = new TeachCollaboratorsHandler();
        overGrant.user = restrictedActor;
        overGrant.request = { body: { uid: viewerUid, capabilities: ['view_set', 'export_student_papers'] } };
        await rejects(overGrant.post(domainId, 'acm', contestId.toHexString()), { name: 'PermissionError' });

        // 3a. Restricted manager CAN grant subset (view_set + view_grades) to viewerUid
        const subsetH = new TeachCollaboratorsHandler();
        subsetH.user = restrictedActor;
        subsetH.request = {
            body: {
                uid: viewerUid,
                capabilities: ['view_set', 'view_grades'],
            },
        };
        await subsetH.post(domainId, 'acm', contestId.toHexString());
        expect(await teachCollaborator.isActiveCollaborator(domainId, 30, contestId, viewerUid)).to.equal(true);

        // 3a-2. Owner CANNOT add a virtual account as collaborator (and sends no message)
        const msgCountBeforeVirtual = sentMessages.length;
        const virtualGrantH = new TeachCollaboratorsHandler();
        virtualGrantH.user = ownerActor;
        virtualGrantH.request = {
            body: {
                uid: virtualUid,
                preset: 'verifier',
                syncProblemVerify: false,
            },
        };
        await rejects(virtualGrantH.post(domainId, 'acm', contestId.toHexString()), { name: 'ValidationError' });
        expect(await teachCollaborator.isActiveCollaborator(domainId, 30, contestId, virtualUid)).to.equal(false);
        expect(sentMessages.length).to.equal(msgCountBeforeVirtual);

        // 3b. Restricted manager CANNOT escalate by granting edit_content (not held)
        let escalateErr: unknown = null;
        try {
            const h = new TeachCollaboratorsHandler();
            h.user = restrictedActor;
            h.request = {
                body: { uid: taUid, capabilities: ['view_set', 'edit_content'] },
            };
            await h.post(domainId, 'acm', contestId.toHexString());
        } catch (err) {
            escalateErr = err;
        }
        expect((escalateErr as { name?: string })?.name).to.equal('PermissionError');

        // 3c. Restricted manager CANNOT modify own collaborator record
        let selfModErr: unknown = null;
        try {
            const h = new TeachCollaboratorsHandler();
            h.user = restrictedActor;
            h.request = {
                body: { uid: restrictedManagerUid, capabilities: ['view_set', 'view_grades'] },
            };
            await h.post(domainId, 'acm', contestId.toHexString());
        } catch (err) {
            selfModErr = err;
        }
        expect((selfModErr as { name?: string })?.name).to.equal('PermissionError');

        // 3d. Restricted manager CANNOT overwrite or revoke higher-capability collaborator (managerUid)
        let revokeHigherErr: unknown = null;
        try {
            const h = new TeachCollaboratorsRevokeHandler();
            h.user = restrictedActor;
            h.request = { body: { uid: managerUid } };
            await h.post(domainId, 'acm', contestId.toHexString());
        } catch (err) {
            revokeHigherErr = err;
        }
        expect((revokeHigherErr as { name?: string })?.name).to.equal('PermissionError');

        // 3e. GET collaborator list exposes restricted grantableCapabilities
        const getH = new TeachCollaboratorsHandler();
        getH.user = restrictedActor;
        await getH.get(domainId, 'acm', contestId.toHexString());
        expect(getH.response.body?.grantableCapabilities).to.deep.equal(['view_set', 'view_grades', 'manage_collaborators']);
        expect(getH.response.body?.canGrantSyncProblemVerify).to.equal(false);

        // 3f. Manager preset collaborator (WITHOUT manage_collaborators) CANNOT add or revoke collaborators
        const managerActor = makeActor(managerUid);
        let mgrAddErr: unknown = null;
        try {
            const h = new TeachCollaboratorsHandler();
            h.user = managerActor;
            h.request = { body: { uid: taUid, capabilities: ['view_set'] } };
            await h.post(domainId, 'acm', contestId.toHexString());
        } catch (err) {
            mgrAddErr = err;
        }
        expect((mgrAddErr as { name?: string })?.name).to.equal('PermissionError');

        let mgrRevokeErr: unknown = null;
        try {
            const h = new TeachCollaboratorsRevokeHandler();
            h.user = managerActor;
            h.request = { body: { uid: viewerUid } };
            await h.post(domainId, 'acm', contestId.toHexString());
        } catch (err) {
            mgrRevokeErr = err;
        }
        expect((mgrRevokeErr as { name?: string })?.name).to.equal('PermissionError');

        // 4. Verifier selfRevoke succeeds and cleans derived problem permits
        const selfRevokeH = new TeachCollaboratorsRevokeHandler();
        selfRevokeH.user = makeActor(verifierUid);
        selfRevokeH.request = { body: { selfRevoke: true } };
        await selfRevokeH.post(domainId, 'acm', contestId.toHexString());
        expect(await teachCollaborator.isActiveCollaborator(domainId, 30, contestId, verifierUid)).to.equal(false);
        expect(revokedContainerUser.some((r) => r.containerId === contestId.toHexString() && r.uid === verifierUid)).to.equal(true);
        expect(oplogs.some((o) => o.type === 'teach.collaborator.revoke' && o.payload.selfRevoke === true)).to.equal(true);

        // 5. Cascade cleanup via deleteForContainer cleans teach.collaborators & practice derived permits
        const deleted = await teachCollaborator.deleteForContainer(domainId, 40, practiceId, { revokeProblemVerifiers: true });
        expect(deleted.deletedCount).to.equal(1);
        expect(revokedContainerAll.some((r) => r.containerId === practiceId.toHexString())).to.equal(true);
    });

    it('isolates manage_exam_answers from presets/legacy permissions, blocks delegation escalation, enforces immediate revocation & share-code checks (A36/A37/X03)', async () => {
        const handlerPath = require.resolve('../src/handler/teach-collaborator.ts');
        const accessPath = require.resolve('../src/lib/teach-access.ts');
        const shareCodePath = require.resolve('../src/model/teach-share-code.ts');
        const originalLoad = Module._load;
        const contestAId = new ObjectId();
        const contestBId = new ObjectId();
        const examIssuerUid = 22;
        const recipient1Uid = 61;
        const recipient2Uid = 62;
        const examAdminUid = 89;

        const users: Record<number, { _id: number; uname: string }> = {
            [ownerUid]: { _id: ownerUid, uname: 'owner' },
            [managerUid]: { _id: managerUid, uname: 'mgr' },
            [restrictedManagerUid]: { _id: restrictedManagerUid, uname: 'restricted' },
            [examIssuerUid]: { _id: examIssuerUid, uname: 'exam_issuer' },
            [taUid]: { _id: taUid, uname: 'ta' },
            [viewerUid]: { _id: viewerUid, uname: 'viewer' },
            [recipient1Uid]: { _id: recipient1Uid, uname: 'r1' },
            [recipient2Uid]: { _id: recipient2Uid, uname: 'r2' },
            [examAdminUid]: { _id: examAdminUid, uname: 'admin' },
        };
        const liveActors = new Map<number, ReturnType<typeof makeActor>>([
            [ownerUid, makeActor(ownerUid, [PERM.PERM_VIEW, PERM.PERM_EDIT_CONTEST_SELF], [PRIV.PRIV_USER_PROFILE])],
            [managerUid, makeActor(managerUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [restrictedManagerUid, makeActor(restrictedManagerUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [examIssuerUid, makeActor(examIssuerUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [taUid, makeActor(taUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [viewerUid, makeActor(viewerUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [recipient1Uid, makeActor(recipient1Uid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [recipient2Uid, makeActor(recipient2Uid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE])],
            [examAdminUid, makeActor(examAdminUid, [PERM.PERM_VIEW, PERM.PERM_EDIT_CONTEST], [PRIV.PRIV_USER_PROFILE])],
        ]);
        const contestADoc = {
            _id: contestAId,
            docId: contestAId,
            domainId,
            docType: 30,
            rule: 'exam',
            title: '甲场机考',
            owner: ownerUid,
            maintainer: [viewerUid],
            pids: [101],
            verifiers: [],
        };
        const contestBDoc = {
            _id: contestBId,
            docId: contestBId,
            domainId,
            docType: 30,
            rule: 'exam',
            title: '乙场机考',
            owner: ownerUid,
            maintainer: [],
            pids: [102],
            verifiers: [],
        };

        const mockBaseHandler = class MockHandler {
            domain = { _id: domainId };
            user: unknown = null;
            request: { body?: Record<string, unknown> } = { body: {} };
            args: Record<string, unknown> = {};
            response: { body?: Record<string, unknown> } = {};
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === handlerPath || parent?.filename === shareCodePath) {
                if (request === '../service/server') {
                    return {
                        Handler: mockBaseHandler,
                        param: () => () => undefined,
                        Types: { String: 'String' },
                    };
                }
                if (request === '../model/message') {
                    return { __esModule: true, default: { FLAG_UNREAD: 1, async send() { return undefined; } } };
                }
                if (request === '../model/oplog') {
                    return { async log() { return undefined; } };
                }
                if (request === '../model/user' || request === './user') {
                    return {
                        __esModule: true,
                        default: {
                            async getById(_d: string, uid: number) {
                                return liveActors.get(uid) ?? null;
                            },
                            async getList(_d: string, uids: number[]) {
                                const out: Record<number, { _id: number; uname: string }> = {};
                                for (const u of uids) {
                                    if (users[u]) out[u] = users[u];
                                }
                                return out;
                            },
                        },
                    };
                }
                if (request === '../model/training' || request === './training') {
                    return { getPids: () => [] };
                }
                if (request === './contest') {
                    return {
                        RULES: { exam: { hidden: false } },
                        async get(_d: string, id: ObjectId) {
                            if (id.equals(contestAId)) return contestADoc;
                            if (id.equals(contestBId)) return contestBDoc;
                            throw new Error('ContestNotFoundError');
                        },
                    };
                }
                if (request === './system') {
                    return { __esModule: true, default: { get: () => undefined, set: async () => undefined } };
                }
                if (request === './document') {
                    return { TYPE_PROBLEM: 10, getMulti: () => ({ toArray: async () => [] }) };
                }
                if (request === './problem-access') {
                    return { assertProblemBankSelection: async () => undefined, refreshProblemAcl: async () => undefined };
                }
                if (request === './problem-share-grant') {
                    return { isEligibleForShareGrant: () => false, grantProblemsFromShareCode: async () => ({ grantedPids: [], skippedPids: [] }) };
                }
                if (request === './teach-share') {
                    return { classifyShareCodeProblems: async () => ({ pids: [], found: new Map(), ownGrantable: [], unshareable: [], missing: [] }) };
                }
                if (request === '../lib/teach-copy') {
                    return { isProblemReadyForCopy: () => false, loadUsableDocIds: async () => new Set() };
                }
                if (request === '../lib/set-publication') {
                    return {
                        copiedDraftUpdate: () => ({}),
                        isExcludedPointEntry: () => false,
                        sanitizeCopiedSetDraw: (x: unknown) => x,
                        sanitizeCopiedSetPoints: () => undefined,
                        selectCopiedDraftFields: () => ({ pids: [], content: '' }),
                    };
                }
                if (request === '../lib/set-hint-overrides') {
                    return { copiedHintOverrides: () => ({}) };
                }
                if (request === '../lib/set-config-error') {
                    return { rejectSetConfigError: (_f: string, e: unknown) => { throw e; } };
                }
                if (request === './domain-lifecycle-boundary') {
                    return { settleDomainCleanupOperations: async () => undefined };
                }
            }
            if (request === '../model/contest' && parent?.filename?.endsWith('teach-access.ts')) {
                return {
                    RULES: { exam: { hidden: false } },
                    async get(_d: string, id: ObjectId) {
                        if (id.equals(contestAId)) return contestADoc;
                        if (id.equals(contestBId)) return contestBDoc;
                        throw new Error('ContestNotFoundError');
                    },
                };
            }
            if (request === '../model/training' && parent?.filename?.endsWith('teach-access.ts')) {
                return {
                    async get() {
                        throw new Error('TrainingNotFoundError');
                    },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let TeachCollaboratorsHandler: new () => {
            domain: { _id: string };
            user: unknown;
            request: { body: Record<string, unknown> };
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            get(d: string, type: string, id: string): Promise<void>;
            post(d: string, type: string, id: string): Promise<void>;
        };
        let TeachCollaboratorsRevokeHandler: new () => {
            domain: { _id: string };
            user: unknown;
            request: { body: Record<string, unknown> };
            args: Record<string, unknown>;
            response: { body?: Record<string, unknown> };
            post(d: string, type: string, id: string): Promise<void>;
        };
        let teachShareCode: typeof import('../src/model/teach-share-code');
        let assertTeachCapability: typeof import('../src/lib/teach-access').assertTeachCapability;
        let resolveTeachCapabilities: typeof import('../src/lib/teach-access').resolveTeachCapabilities;
        try {
            delete require.cache[accessPath];
            delete require.cache[handlerPath];
            delete require.cache[shareCodePath];
            ({ TeachCollaboratorsHandler, TeachCollaboratorsRevokeHandler } = require(handlerPath));
            ({ assertTeachCapability, resolveTeachCapabilities } = require(accessPath));
            teachShareCode = require(shareCodePath);
        } finally {
            Module._load = originalLoad;
        }

        const ownerActor = liveActors.get(ownerUid)!;
        const ownerWithoutSelfEdit = makeActor(ownerUid, [PERM.PERM_VIEW], [PRIV.PRIV_USER_PROFILE]);
        const adminActor = liveActors.get(examAdminUid)!;
        const legacyMaintainerActor = liveActors.get(viewerUid)!;

        // 1. Only full owner and domain admin have canManageExamAnswers by default; legacy maintainer and owner without self-edit do not
        expect((await resolveTeachCapabilities(domainId, ownerActor, 'exam', contestADoc)).canManageExamAnswers).to.equal(true);
        expect((await resolveTeachCapabilities(domainId, adminActor, 'exam', contestADoc)).canManageExamAnswers).to.equal(true);
        expect((await resolveTeachCapabilities(domainId, ownerWithoutSelfEdit, 'exam', contestADoc)).canManageExamAnswers).to.equal(false);
        expect((await resolveTeachCapabilities(domainId, legacyMaintainerActor, 'exam', contestADoc)).canManageExamAnswers).to.equal(false);

        // 2. Presets (ta, manager) and operate_runtime/grade_manual NEVER grant manage_exam_answers (A36)
        const grantByOwner = new TeachCollaboratorsHandler();
        grantByOwner.user = ownerActor;
        grantByOwner.request = { body: { uid: taUid, preset: 'ta' } };
        await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
        const taAccess = await resolveTeachCapabilities(domainId, liveActors.get(taUid)!, 'exam', contestADoc);
        expect(taAccess.canOperateRuntime).to.equal(true);
        expect(taAccess.canGrade).to.equal(true);
        expect(taAccess.canManageExamAnswers).to.equal(false);
        await rejects(
            assertTeachCapability(domainId, liveActors.get(taUid)!, 'exam', contestAId, 'manage_exam_answers' as never),
            { name: 'PermissionError' },
        );

        grantByOwner.request = {
            body: { uid: managerUid, capabilities: [...TEACH_COLLABORATOR_PRESETS.manager, 'manage_collaborators'] },
        };
        await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
        const mgrAccess = await resolveTeachCapabilities(domainId, liveActors.get(managerUid)!, 'exam', contestADoc);
        expect(mgrAccess.canOperateRuntime).to.equal(true);
        expect(mgrAccess.canEditContent).to.equal(true);
        expect(mgrAccess.canManageCollaborators).to.equal(true);
        expect(mgrAccess.canManageExamAnswers).to.equal(false);

        for (const actor of [ownerActor, adminActor, ownerWithoutSelfEdit, legacyMaintainerActor, liveActors.get(taUid)!, liveActors.get(managerUid)!]) {
            const access = await resolveTeachCapabilities(domainId, actor, 'exam', contestADoc);
            const full = actor === ownerActor || actor === adminActor;
            expect(access.canAdjustClientPerformance).to.equal(full);
            expect(access.canApproveOpenException).to.equal(full);
        }
        for (const cap of ['adjust_client_performance', 'approve_open_exception'] as const) {
            grantByOwner.request = { body: { uid: viewerUid, capabilities: ['view_set', cap] } };
            await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
            const access = await resolveTeachCapabilities(domainId, legacyMaintainerActor, 'exam', contestADoc);
            expect(access.canAdjustClientPerformance).to.equal(cap === 'adjust_client_performance');
            expect(access.canApproveOpenException).to.equal(cap === 'approve_open_exception');
            expect(access.canManageExamAnswers || access.canOperateRuntime || access.canViewCode).to.equal(false);
            await assertTeachCapability(domainId, legacyMaintainerActor, 'exam', contestAId, cap);
            await rejects(assertTeachCapability(domainId, legacyMaintainerActor, 'exam', contestBId, cap), { name: 'PermissionError' });
        }

        // 3. Direct grant of view_set + manage_exam_answers ONLY grants manage_exam_answers on contestA, not contestB
        grantByOwner.request = { body: { uid: viewerUid, capabilities: ['view_set', 'manage_exam_answers'] } };
        await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
        const viewerA = await resolveTeachCapabilities(domainId, liveActors.get(viewerUid)!, 'exam', contestADoc);
        expect(viewerA.preset).to.equal('custom');
        expect(viewerA.canView).to.equal(true);
        expect(viewerA.canManageExamAnswers).to.equal(true);
        expect(viewerA.canAdjustClientPerformance || viewerA.canApproveOpenException).to.equal(false);
        await rejects(assertTeachCapability(domainId, legacyMaintainerActor, 'exam', contestAId, 'approve_open_exception'), {
            name: 'PermissionError',
        });
        expect(viewerA.canViewGrades).to.equal(false);
        expect(viewerA.canViewRoster).to.equal(false);
        expect(viewerA.canViewCode).to.equal(false);
        expect(viewerA.canOperateRuntime).to.equal(false);
        expect(viewerA.canGrade).to.equal(false);
        expect(viewerA.canEditContent).to.equal(false);
        expect(viewerA.canManageCollaborators).to.equal(false);
        expect(await assertTeachCapability(domainId, liveActors.get(viewerUid)!, 'exam', contestAId, 'manage_exam_answers' as never)).to.equal(contestADoc);

        const viewerB = await resolveTeachCapabilities(domainId, liveActors.get(viewerUid)!, 'exam', contestBDoc);
        expect(viewerB.canManageExamAnswers).to.equal(false);
        await rejects(
            assertTeachCapability(domainId, liveActors.get(viewerUid)!, 'exam', contestBId, 'manage_exam_answers' as never),
            { name: 'PermissionError' },
        );

        // 4. Manager with manage_collaborators but WITHOUT manage_exam_answers cannot delegate, edit, or revoke a manage_exam_answers holder
        const mgrGet = new TeachCollaboratorsHandler();
        mgrGet.user = liveActors.get(managerUid)!;
        await mgrGet.get(domainId, 'exam', contestAId.toHexString());
        expect(mgrGet.response.body?.grantableCapabilities).not.to.include('manage_exam_answers');

        const mgrEscalate = new TeachCollaboratorsHandler();
        mgrEscalate.user = liveActors.get(managerUid)!;
        mgrEscalate.request = { body: { uid: restrictedManagerUid, capabilities: ['view_set', 'manage_exam_answers'] } };
        await rejects(mgrEscalate.post(domainId, 'exam', contestAId.toHexString()), { name: 'PermissionError' });

        const mgrRevokeHigher = new TeachCollaboratorsRevokeHandler();
        mgrRevokeHigher.user = liveActors.get(managerUid)!;
        mgrRevokeHigher.request = { body: { uid: viewerUid } };
        await rejects(mgrRevokeHigher.post(domainId, 'exam', contestAId.toHexString()), { name: 'PermissionError' });

        // 5. Partial revocation (keeping view_roster, removing manage_exam_answers) takes effect immediately (A37)
        grantByOwner.request = { body: { uid: viewerUid, capabilities: ['view_set', 'view_roster'] } };
        await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
        const viewerAfterStrip = await resolveTeachCapabilities(domainId, liveActors.get(viewerUid)!, 'exam', contestADoc);
        expect(viewerAfterStrip.canViewRoster).to.equal(true);
        expect(viewerAfterStrip.canManageExamAnswers).to.equal(false);
        await rejects(
            assertTeachCapability(domainId, liveActors.get(viewerUid)!, 'exam', contestAId, 'manage_exam_answers' as never),
            { name: 'PermissionError' },
        );

        // 6. Share-code anti-escalation, old-code preservation, multi-claim & immediate issuer-revocation invalidation
        const codesRows: Record<string, unknown>[] = [];
        const claimRows: Record<string, unknown>[] = [];
        const matchSimple = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
            for (const [k, v] of Object.entries(filter)) {
                if (k === '$or' && Array.isArray(v)) {
                    if (!v.some((b) => matchSimple(doc, b as Record<string, unknown>))) return false;
                    continue;
                }
                const actual = doc[k];
                if (v && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date) && !Array.isArray(v)) {
                    const ops = v as Record<string, unknown>;
                    if ('$lt' in ops && (typeof actual !== 'number' || actual >= Number(ops.$lt))) return false;
                    if ('$gt' in ops) {
                        if (actual instanceof Date && ops.$gt instanceof Date) {
                            if (actual.getTime() <= ops.$gt.getTime()) return false;
                        } else if (typeof actual !== 'number' || actual <= Number(ops.$gt)) {
                            return false;
                        }
                    }
                    if ('$nin' in ops && Array.isArray(ops.$nin)) {
                        const list = Array.isArray(actual) ? actual : [actual];
                        if (list.some((x) => ops.$nin && (ops.$nin as unknown[]).includes(x))) return false;
                    }
                    if ('$in' in ops && Array.isArray(ops.$in)) {
                        if (!(ops.$in as unknown[]).some((x) => (x instanceof ObjectId && actual instanceof ObjectId ? x.equals(actual) : x === actual))) {
                            return false;
                        }
                    }
                    continue;
                }
                if (v instanceof ObjectId && actual instanceof ObjectId) {
                    if (!v.equals(actual)) return false;
                } else if (actual !== v) {
                    return false;
                }
            }
            return true;
        };
        const fakeCodesColl = {
            async findOne(filter: Record<string, unknown>) {
                return codesRows.find((r) => matchSimple(r, filter)) ?? null;
            },
            find(filter: Record<string, unknown>) {
                const matched = codesRows.filter((r) => matchSimple(r, filter));
                return {
                    sort() { return this; },
                    async toArray() { return [...matched]; },
                };
            },
            async insertOne(doc: Record<string, unknown>) {
                codesRows.push(doc);
                return { insertedId: doc._id };
            },
            async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) {
                const found = codesRows.find((r) => matchSimple(r, filter));
                if (!found) return null;
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) found[k] = Number(found[k] ?? 0) + Number(v);
                }
                if (update.$addToSet) {
                    for (const [k, v] of Object.entries(update.$addToSet)) {
                        const list = Array.isArray(found[k]) ? (found[k] as unknown[]) : [];
                        if (!list.includes(v)) list.push(v);
                        found[k] = list;
                    }
                }
                if (update.$set) Object.assign(found, update.$set);
                return found;
            },
            async updateOne(filter: Record<string, unknown>, update: Record<string, Record<string, unknown>>) {
                const found = codesRows.find((r) => matchSimple(r, filter));
                if (!found) return { modifiedCount: 0 };
                if (update.$inc) {
                    for (const [k, v] of Object.entries(update.$inc)) found[k] = Number(found[k] ?? 0) + Number(v);
                }
                if (update.$pull) {
                    for (const [k, v] of Object.entries(update.$pull)) {
                        if (Array.isArray(found[k])) found[k] = (found[k] as unknown[]).filter((x) => x !== v);
                    }
                }
                return { modifiedCount: 1 };
            },
        };
        const fakeClaimsColl = {
            find(filter: Record<string, unknown>) {
                const matched = claimRows.filter((r) => matchSimple(r, filter));
                return {
                    sort() { return this; },
                    async toArray() { return [...matched]; },
                };
            },
            async insertOne(doc: Record<string, unknown>) {
                claimRows.push(doc);
                return { insertedId: doc._id };
            },
        };
        const testNow = new Date('2026-12-28T10:00:00.000Z');
        teachShareCode.setTeachShareCodeTestOverrides({
            codes: fakeCodesColl as never,
            claims: fakeClaimsColl as never,
            hmacKeys: async () => ({ current: 1, keys: { 1: 'a'.repeat(64) } }),
            now: () => testNow,
        });
        try {
            // Manager without manage_exam_answers cannot issue a share code containing manage_exam_answers
            await rejects(
                teachShareCode.createShareCode({
                    domainId,
                    actor: liveActors.get(managerUid)!,
                    type: 'exam',
                    id: contestAId,
                    mode: 'collaborate',
                    maxUses: 2,
                    collabConfig: { preset: 'custom', capabilities: ['view_set', 'manage_exam_answers'], syncProblemVerify: false },
                }),
                { name: 'PermissionError' },
            );

            // Legacy TA share code claimed by recipient2 does NOT grant manage_exam_answers
            const legacyTaCode = await teachShareCode.createShareCode({
                domainId,
                actor: ownerActor,
                type: 'exam',
                id: contestAId,
                mode: 'collaborate',
                maxUses: 1,
                collabConfig: { preset: 'ta', capabilities: [...TEACH_COLLABORATOR_PRESETS.ta], syncProblemVerify: false },
            });
            const claimedTa = await teachShareCode.claimShareCode(domainId, liveActors.get(recipient2Uid)! as never, legacyTaCode.code);
            expect(claimedTa.mode === 'collaborate' && claimedTa.capabilities).not.to.include('manage_exam_answers');
            expect((await resolveTeachCapabilities(domainId, liveActors.get(recipient2Uid)!, 'exam', contestADoc)).canManageExamAnswers).to.equal(false);

            // Collaborator holding manage_collaborators + manage_exam_answers can issue share code for view_set + manage_exam_answers
            grantByOwner.request = {
                body: { uid: examIssuerUid, capabilities: ['view_set', 'manage_collaborators', 'manage_exam_answers'] },
            };
            await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
            const examCode = await teachShareCode.createShareCode({
                domainId,
                actor: liveActors.get(examIssuerUid)!,
                type: 'exam',
                id: contestAId,
                mode: 'collaborate',
                maxUses: 3,
                collabConfig: { preset: 'custom', capabilities: ['view_set', 'manage_exam_answers'], syncProblemVerify: false },
            });
            const claimed1 = await teachShareCode.claimShareCode(domainId, liveActors.get(recipient1Uid)! as never, examCode.code);
            expect(claimed1.mode === 'collaborate' && claimed1.capabilities).to.deep.equal(['view_set', 'manage_exam_answers']);
            expect((await resolveTeachCapabilities(domainId, liveActors.get(recipient1Uid)!, 'exam', contestADoc)).canManageExamAnswers).to.equal(true);
            // Recipient1 cannot re-delegate via share code
            await rejects(
                teachShareCode.createShareCode({
                    domainId,
                    actor: liveActors.get(recipient1Uid)!,
                    type: 'exam',
                    id: contestAId,
                    mode: 'collaborate',
                    maxUses: 1,
                    collabConfig: { preset: 'custom', capabilities: ['view_set', 'manage_exam_answers'], syncProblemVerify: false },
                }),
                { name: 'PermissionError' },
            );

            // Stripping manage_exam_answers from issuer immediately blocks further preview/claim of the share code
            grantByOwner.request = { body: { uid: examIssuerUid, capabilities: ['view_set', 'manage_collaborators'] } };
            await grantByOwner.post(domainId, 'exam', contestAId.toHexString());
            await rejects(
                teachShareCode.previewShareCode(domainId, liveActors.get(restrictedManagerUid)! as never, examCode.code),
                { name: 'NotFoundError' },
            );
            await rejects(
                teachShareCode.claimShareCode(domainId, liveActors.get(restrictedManagerUid)! as never, examCode.code),
                { name: 'NotFoundError' },
            );
        } finally {
            teachShareCode.setTeachShareCodeTestOverrides(null);
        }
    });

    it('runs stop-the-world migration CLI plan -> apply -> verify with merge, anti-escalation, and diagnostics', async () => {
        const contestLegacyId = new ObjectId();
        const hwEmptyGroupId = new ObjectId();
        const practiceLegacyId = new ObjectId();
        const courseId = new ObjectId();

        const rawDocs: TeachCollabMigrateRawDocument[] = [
            {
                _id: contestLegacyId,
                domainId,
                docType: 30,
                docId: contestLegacyId,
                rule: 'acm',
                title: '历史省赛',
                owner: ownerUid,
                maintainer: [managerUid, taUid, ownerUid, -1],
                verifiers: [taUid, verifierUid, 9999],
                assign: ['old-group-a'],
            },
            {
                _id: hwEmptyGroupId,
                domainId,
                docType: 30,
                docId: hwEmptyGroupId,
                rule: 'homework',
                title: '空组作业',
                owner: ownerUid,
                participantScopeMode: 'none',
                participantGroupIds: [],
            },
            {
                _id: practiceLegacyId,
                domainId,
                docType: 40,
                docId: practiceLegacyId,
                kind: 'problem_set',
                title: '历史练习',
                owner: ownerUid,
                maintainer: [viewerUid],
            },
            {
                // Courses MUST NOT be migrated to teach.collaborators (preserved in nonTargetHash)
                _id: courseId,
                domainId,
                docType: 40,
                docId: courseId,
                kind: 'course',
                title: '数据结构课程',
                owner: ownerUid,
                maintainer: [managerUid],
            },
        ];

        const existingUsers = new Set<number>([ownerUid, managerUid, taUid, verifierUid, viewerUid]);
        const migratedRows = new Map<string, TeachCollaboratorDoc>();
        let indexesEnsured = false;

        const store: TeachCollabMigrateStore = {
            databaseName: 'hydro_test',
            async listDocuments() {
                return rawDocs;
            },
            async listExistingUserIds(uids) {
                return new Set(uids.filter((u) => existingUsers.has(u)));
            },
            async listCollaborators() {
                return [...migratedRows.values()];
            },
            async ensureCollaboratorIndexes() {
                indexesEnsured = true;
            },
            async upsertCollaboratorEntry(entry: TeachCollabMigrationEntry, actorUid: number, now: Date) {
                const key = `${entry.domainId}:${entry.docType}:${entry.docId}:${entry.uid}`;
                const existing = migratedRows.get(key);
                if (!existing) {
                    migratedRows.set(key, {
                        _id: new ObjectId(),
                        domainId: entry.domainId,
                        docType: entry.docType,
                        docId: new ObjectId(entry.docId),
                        uid: entry.uid,
                        active: true,
                        preset: entry.preset,
                        capabilities: [...entry.capabilities],
                        syncProblemVerify: entry.syncProblemVerify,
                        source: entry.source,
                        revision: 1,
                        grantedBy: entry.ownerUid || actorUid,
                        grantedAt: now,
                        updatedBy: actorUid,
                        updatedAt: now,
                    });
                    return 'inserted';
                }
                return 'unchanged';
            },
            async verifyProblemPermitIndexes() {
                return { ok: true, issues: [] };
            },
            async close() {
                return undefined;
            },
        };

        const plan = await planTeachCollabMigration(store, { now: new Date('2026-12-25T10:00:00Z') });
        expect(plan.counts.entries).to.equal(4);
        expect(plan.counts.fromMaintainer).to.equal(2); // managerUid on contest + viewerUid on practice
        expect(plan.counts.fromVerifier).to.equal(1); // verifierUid on contest
        expect(plan.counts.mergedMaintainerAndVerifier).to.equal(1); // taUid merged!
        expect(plan.counts.anomalies).to.equal(3); // owner_in_legacy_list, invalid_uid(-1), missing_user(9999)
        expect(plan.diagnostics.legacyAssignContests).to.have.length(1);
        expect(plan.diagnostics.legacyAssignContests[0].assign).to.deep.equal(['old-group-a']);
        expect(plan.diagnostics.emptyGroupHomeworks).to.have.length(1);
        expect(plan.diagnostics.emptyGroupHomeworks[0].docId).to.equal(hwEmptyGroupId.toHexString());

        const mergedTa = plan.entries.find((e) => e.uid === taUid)!;
        expect(mergedTa.preset).to.equal('manager');
        expect(mergedTa.syncProblemVerify).to.equal(true);
        expect(mergedTa.capabilities).to.not.include('manage_collaborators');

        // Apply fails closed without backupConfirmed or with wrong fingerprint
        let errNoBackup: unknown = null;
        try {
            await applyTeachCollabMigration(store, plan, { backupConfirmed: false, fingerprint: plan.planFingerprint, actorUid: 1 });
        } catch (e) {
            errNoBackup = e;
        }
        expect((errNoBackup as Error)?.message).to.equal('teach_collab_migrate_backup_confirmation_required');

        let errBadFp: unknown = null;
        try {
            await applyTeachCollabMigration(store, plan, { backupConfirmed: true, fingerprint: 'deadbeef', actorUid: 1 });
        } catch (e) {
            errBadFp = e;
        }
        expect((errBadFp as Error)?.message).to.equal('teach_collab_migrate_fingerprint_mismatch');

        // Apply succeeds with backupConfirmed + exact fingerprint
        const applied = await applyTeachCollabMigration(store, plan, {
            backupConfirmed: true,
            fingerprint: plan.planFingerprint,
            actorUid: 1,
        });
        expect(indexesEnsured).to.equal(true);
        expect(applied).to.deep.equal({ inserted: 4, updated: 0, unchanged: 0, total: 4 });

        // Verify passes with zero drift
        const verified = await verifyTeachCollabMigration(store, plan);
        expect(verified.ok).to.equal(true);
        expect(verified.missingEntries).to.deep.equal([]);
        expect(verified.driftedEntries).to.deep.equal([]);
        expect(verified.danglingRows).to.deep.equal([]);
        expect(verified.nonTargetHashMatched).to.equal(true);

        // Mutating a migrated row to include manage_collaborators triggers verify failure
        const mgrKey = `${domainId}:30:${contestLegacyId.toHexString()}:${managerUid}`;
        migratedRows.get(mgrKey)!.capabilities = [...TEACH_COLLABORATOR_CAPABILITIES];
        const drifted = await verifyTeachCollabMigration(store, plan);
        expect(drifted.ok).to.equal(false);
        expect(drifted.driftedEntries).to.include(mgrKey);
    });

    it('runTeachCollabMigrateCommand completes plan -> apply -> verify across disk EJSON roundtrip', async () => {
        const cliDomainId = 'system';
        const cliOwnerUid = 2;
        const cliMaintainerUid = 41;
        const cliContestId = new ObjectId();
        const rawDocs: TeachCollabMigrateRawDocument[] = [
            {
                _id: cliContestId,
                domainId: cliDomainId,
                docType: 30,
                docId: cliContestId,
                rule: 'homework',
                title: '磁盘往返迁移测试',
                owner: cliOwnerUid,
                maintainer: [cliOwnerUid, cliMaintainerUid],
            },
        ];
        const migratedRows = new Map<string, TeachCollaboratorDoc>();
        const store: TeachCollabMigrateStore = {
            databaseName: 'hydro_test',
            async listDocuments() {
                return rawDocs;
            },
            async listExistingUserIds(uids) {
                return new Set(uids.filter((u) => u === cliOwnerUid || u === cliMaintainerUid));
            },
            async listCollaborators() {
                return [...migratedRows.values()];
            },
            async ensureCollaboratorIndexes() {
                return undefined;
            },
            async upsertCollaboratorEntry(entry, actorUid, now) {
                const key = `${entry.domainId}:${entry.docType}:${entry.docId}:${entry.uid}`;
                if (migratedRows.has(key)) return 'unchanged';
                migratedRows.set(key, {
                    _id: new ObjectId(),
                    domainId: entry.domainId,
                    docType: entry.docType,
                    docId: new ObjectId(entry.docId),
                    uid: entry.uid,
                    active: true,
                    preset: entry.preset,
                    capabilities: [...entry.capabilities],
                    syncProblemVerify: entry.syncProblemVerify,
                    source: entry.source,
                    revision: 1,
                    grantedBy: entry.ownerUid || actorUid,
                    grantedAt: now,
                    updatedBy: actorUid,
                    updatedAt: now,
                });
                return 'inserted';
            },
            async verifyProblemPermitIndexes() {
                return { ok: true, issues: [] };
            },
            async close() {
                return undefined;
            },
        };

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'teach-collab-cli-'));
        const reportPath = path.join(tmpDir, 'plan.json');
        const deps = {
            connect: async () => store,
            now: () => new Date('2026-12-25T16:00:00Z'),
        };
        try {
            const planRes = await runTeachCollabMigrateCommand(
                'plan',
                reportPath,
                { uri: 'mongodb://127.0.0.1:27017/hydro_test', database: 'hydro_test' },
                deps,
            );
            expect(planRes.ok).to.equal(true);
            const planFp = (planRes as { planFingerprint: string }).planFingerprint;

            const applyRes = await runTeachCollabMigrateCommand(
                'apply',
                reportPath,
                {
                    uri: 'mongodb://127.0.0.1:27017/hydro_test',
                    database: 'hydro_test',
                    backupConfirmed: true,
                    fingerprint: planFp,
                    actor: '1',
                },
                deps,
            );
            expect(applyRes.ok).to.equal(true);

            const verifyRes = await runTeachCollabMigrateCommand(
                'verify',
                reportPath,
                { uri: 'mongodb://127.0.0.1:27017/hydro_test', database: 'hydro_test' },
                deps,
            );
            expect(verifyRes.ok).to.equal(true);
        } finally {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
    });
});
