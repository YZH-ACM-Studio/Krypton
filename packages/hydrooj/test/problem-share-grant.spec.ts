import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { buildProblemBankScope, buildProblemContainerSelectionScope, canBrowseProblemBank } from '../src/lib/problem-access-scope';
import type { ProblemShareGrantDoc } from '../src/model/problem-share-grant';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const { preloadProblemAcl, resetProblemAcl } = requireFromTest('../../krypton-permits/src/preload.ts') as {
    preloadProblemAcl: (...args: any[]) => Promise<void>;
    resetProblemAcl: (user: any) => void;
};
const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown>; ui?: Record<string, unknown> } };
hydroHost.Hydro ||= { model: {}, ui: {} };
hydroHost.Hydro.model ||= {};
hydroHost.Hydro.ui ||= {};
const Module = requireFromTest('module') as {
    _cache: Record<string, NodeModule | undefined>;
};

const DOMAIN = 'grant-domain';
const OTHER_DOMAIN = 'other-domain';
const OWNER_UID = 10;
const GRANTEE_UID = 20;
const OTHER_UID = 30;
const TYPE_PROBLEM = 10;

interface MockIndex {
    key: Record<string, number>;
    options: Record<string, unknown>;
}

function createInMemoryGrantColl() {
    const rows: ProblemShareGrantDoc[] = [];
    const indexes: MockIndex[] = [];

    function matches(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
        for (const [key, value] of Object.entries(filter)) {
            const actual = doc[key];
            if (value instanceof ObjectId && actual instanceof ObjectId) {
                if (!value.equals(actual)) return false;
            } else if (actual !== value) {
                return false;
            }
        }
        return true;
    }

    return {
        rows,
        indexes,
        async createIndex(key: Record<string, number>, options: Record<string, unknown> = {}) {
            indexes.push({ key, options });
            return String(options.name || 'idx');
        },
        find(filter: Record<string, unknown>) {
            const matched = rows.filter((row) => matches(row as unknown as Record<string, unknown>, filter));
            return {
                async toArray() {
                    return matched.map((row) => ({ ...row }));
                },
            };
        },
        async updateOne(
            filter: Record<string, unknown>,
            update: { $set?: Record<string, unknown>; $setOnInsert?: Record<string, unknown> },
            options?: { upsert?: boolean },
        ) {
            const existing = rows.find((row) => matches(row as unknown as Record<string, unknown>, filter));
            if (existing) {
                if (update.$set) Object.assign(existing, update.$set);
                return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
            }
            if (options?.upsert) {
                const inserted = { ...(update.$setOnInsert ?? {}), ...(update.$set ?? {}) } as unknown as ProblemShareGrantDoc;
                const duplicate = rows.find(
                    (row) =>
                        row.domainId === inserted.domainId
                        && row.pid === inserted.pid
                        && row.granteeUid === inserted.granteeUid,
                );
                if (duplicate) throw new Error('E11000 duplicate key');
                rows.push(inserted);
                return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
            }
            return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
        },
        async deleteMany(filter: Record<string, unknown>) {
            let deleted = 0;
            for (let index = rows.length - 1; index >= 0; index -= 1) {
                if (matches(rows[index] as unknown as Record<string, unknown>, filter)) {
                    rows.splice(index, 1);
                    deleted += 1;
                }
            }
            return { deletedCount: deleted };
        },
    };
}

const problems = new Map<string, Record<string, unknown>>();
const problemWrites: Array<{ kind: string; payload: unknown }> = [];
const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

function problemKey(domainId: string, docId: number): string {
    return `${domainId}:${docId}`;
}

function putProblem(domainId: string, docId: number, fields: Record<string, unknown> = {}) {
    problems.set(problemKey(domainId, docId), {
        domainId,
        docType: TYPE_PROBLEM,
        docId,
        pid: `P${docId}`,
        title: `题目${docId}`,
        owner: OWNER_UID,
        hidden: true,
        problemKind: 'programming',
        ...fields,
    });
}

function installStub(relativePath: string, exports: Record<string, unknown>): void {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: Module._cache[resolved] });
    const entry = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports,
        children: [],
        paths: [],
    } as NodeModule;
    Module._cache[resolved] = entry;
    requireFromTest.cache[resolved] = entry;
}

const documentStub = {
    TYPE_PROBLEM,
    TYPE_CONTEST: 30,
    TYPE_TRAINING: 40,
    getMulti(domainId: string, docType: number, query: { docId?: { $in?: number[] } }) {
        const ids = query?.docId?.$in ?? [];
        const matched = ids
            .map((id) => problems.get(problemKey(domainId, id)))
            .filter((row): row is Record<string, unknown> => Boolean(row && docType === TYPE_PROBLEM));
        return {
            async toArray() {
                return matched.map((row) => ({ ...row }));
            },
        };
    },
    coll: {
        find: () => ({ toArray: async () => [] }),
        async updateMany(filter: unknown, update: unknown) {
            problemWrites.push({ kind: 'updateMany', payload: { filter, update } });
            return { matchedCount: 0, modifiedCount: 0 };
        },
        async updateOne(filter: unknown, update: unknown) {
            problemWrites.push({ kind: 'updateOne', payload: { filter, update } });
            return { matchedCount: 0, modifiedCount: 0 };
        },
    },
};

installStub('../src/model/document.ts', { __esModule: true, ...documentStub, default: documentStub });
installStub('../src/model/contest.ts', { __esModule: true, RULES: { homework: { hidden: true } } });
installStub('../src/model/training.ts', { __esModule: true, getPids: () => [] });
installStub('../src/model/user.ts', { __esModule: true, default: { getList: async () => ({}) }, getList: async () => ({}) });
installStub('../src/service/db.ts', { __esModule: true, default: { collection: () => ({}) } });
installStub('../src/service/bus.ts', { __esModule: true, default: { parallel: async () => undefined, on: () => undefined } });

const { canToggleProblemSchoolBank } = requireFromTest('../src/model/problem-school-bank.ts') as typeof import('../src/model/problem-school-bank');
const problemShareGrant = requireFromTest('../src/model/problem-share-grant.ts') as typeof import('../src/model/problem-share-grant');
const problemAccess = requireFromTest('../src/model/problem-access.ts') as typeof import('../src/model/problem-access');
const teachShare = requireFromTest('../src/model/teach-share.ts') as typeof import('../src/model/teach-share');

function makeUser(uid: number, perms: readonly bigint[], privs: readonly number[] = [], overrides: Record<string, unknown> = {}) {
    let permMask = 0n;
    for (const perm of perms) permMask |= perm;
    let privMask = 0;
    for (const priv of privs) privMask |= priv;
    return {
        _id: uid,
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => (permMask & perm) === perm),
        hasPriv: (...wanted: number[]) => wanted.some((priv) => (privMask & priv) === priv),
        _problemAclLoaded: true,
        _problemAclDomainId: DOMAIN,
        _pidNamespaceAclLoaded: true,
        _pidNamespaceAclDomainId: DOMAIN,
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _problemCapabilitiesByPid: new Map(),
        _aclFencedPids: new Set<number>(),
        _ownsLegacyProblems: false,
        _shareGrantPids: new Set<number>(),
        _managedContainerPids: new Set<number>(),
        _managedContainerPidsLoaded: true,
        _pidNamespaceAuthorIds: new Set<string>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        ...overrides,
    };
}

let grantColl: ReturnType<typeof createInMemoryGrantColl>;

after(() => {
    problemShareGrant.setProblemShareGrantCollectionForTest(null);
    for (const item of replaced) {
        if (item.previous) {
            Module._cache[item.resolved] = item.previous;
            requireFromTest.cache[item.resolved] = item.previous;
        } else {
            delete Module._cache[item.resolved];
            delete requireFromTest.cache[item.resolved];
        }
    }
});

beforeEach(() => {
    problems.clear();
    problemWrites.length = 0;
    grantColl = createInMemoryGrantColl();
    problemShareGrant.setProblemShareGrantCollectionForTest(grantColl as any);
    hydroHost.Hydro!.model!.problemShareGrant = problemShareGrant.default;
    hydroHost.Hydro!.model!.permits = {
        async loadAclForUser() {
            return {
                permitPids: new Set<number>(),
                authoredPids: new Set<number>(),
                maintainedPids: new Set<number>(),
                dataContributionPids: new Set<number>(),
                tagContributionPids: new Set<number>(),
                fencedPids: new Set<number>(),
                ownsLegacyProblems: false,
            };
        },
    };
    hydroHost.Hydro!.model!.pidNamespaces = {
        async loadAclForUser() {
            return {
                authorNamespaceIds: new Set<string>(),
                managerNamespaceIds: new Set<string>(),
                editAllNamespaceIds: new Set<string>(),
            };
        },
    };
});

describe('problem.shareGrants directional hidden problem authorization', { concurrency: false }, () => {
    it('ensures the three required indexes on problem.shareGrants', async () => {
        await problemShareGrant.ensureIndexes();
        expect(grantColl.indexes).to.deep.equal([
            {
                key: { domainId: 1, pid: 1, granteeUid: 1 },
                options: { unique: true, name: 'problem_share_grant_domain_pid_grantee_unique' },
            },
            {
                key: { domainId: 1, granteeUid: 1, active: 1 },
                options: { name: 'problem_share_grant_domain_grantee_active' },
            },
            {
                key: { domainId: 1, pid: 1, active: 1 },
                options: { name: 'problem_share_grant_domain_pid_active' },
            },
        ]);
    });

    it('idempotently grants only non-managed, non-archived hidden problems with unchanged owner and never touches schoolBank', async () => {
        putProblem(DOMAIN, 101, { owner: OWNER_UID, hidden: true });
        putProblem(DOMAIN, 102, { owner: OWNER_UID, hidden: true, authoringMode: 'managed' });
        putProblem(DOMAIN, 103, { owner: OWNER_UID, hidden: true, archivedAt: new Date('2026-12-01T00:00:00Z') });
        putProblem(DOMAIN, 104, { owner: OTHER_UID, hidden: true }); // owner changed / not owner
        putProblem(DOMAIN, 105, { owner: OWNER_UID, hidden: false }); // public
        putProblem(OTHER_DOMAIN, 106, { owner: OWNER_UID, hidden: true }); // cross-domain

        const codeId = new ObjectId();
        const setId = new ObjectId();
        const first = await problemShareGrant.grantProblemsFromShareCode({
            domainId: DOMAIN,
            pids: [101, 102, 103, 104, 105, 106, 999],
            granteeUid: GRANTEE_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: codeId,
            sourceSetDocType: 30,
            sourceSetId: setId,
            grantedBy: OWNER_UID,
        });

        expect(first.grantedPids).to.deep.equal([101]);
        expect(first.skippedPids).to.deep.equal([102, 103, 104, 105, 106, 999]);
        expect(grantColl.rows).to.have.lengthOf(1);
        expect(grantColl.rows[0].pid).to.equal(101);
        expect(grantColl.rows[0].granteeUid).to.equal(GRANTEE_UID);
        expect(grantColl.rows[0].ownerUid).to.equal(OWNER_UID);
        expect(grantColl.rows[0].active).to.equal(true);
        // Never touches ProblemDoc.schoolBank or document collection!
        expect(problemWrites).to.have.lengthOf(0);
        expect(problems.get(problemKey(DOMAIN, 101))?.schoolBank).to.equal(undefined);

        // Idempotent second call
        const second = await problemShareGrant.grantProblemsFromShareCode({
            domainId: DOMAIN,
            pids: [101],
            granteeUid: GRANTEE_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: new ObjectId(),
            sourceSetDocType: 30,
            sourceSetId: setId,
            grantedBy: OWNER_UID,
        });
        expect(second.grantedPids).to.deep.equal([101]);
        expect(grantColl.rows).to.have.lengthOf(1);

        // Self-grant is skipped
        const selfGrant = await problemShareGrant.grantProblemsFromShareCode({
            domainId: DOMAIN,
            pids: [101],
            granteeUid: OWNER_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: codeId,
            sourceSetDocType: 30,
            sourceSetId: setId,
            grantedBy: OWNER_UID,
        });
        expect(selfGrant.grantedPids).to.deep.equal([]);
        expect(selfGrant.skippedPids).to.deep.equal([101]);
    });

    it('preloads and refreshes _shareGrantPids atomically and fails closed on load errors', async () => {
        putProblem(DOMAIN, 201, { owner: OWNER_UID, hidden: true });
        await problemShareGrant.grantProblemsFromShareCode({
            domainId: DOMAIN,
            pids: [201],
            granteeUid: GRANTEE_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: new ObjectId(),
            sourceSetDocType: 30,
            sourceSetId: new ObjectId(),
            grantedBy: OWNER_UID,
        });

        // preloadProblemAcl path
        const userForPreload: any = { _id: GRANTEE_UID, _shareGrantPids: new Set([999]) };
        await preloadProblemAcl(
            userForPreload,
            DOMAIN,
            async () => ({
                permitPids: new Set(),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            async () => ({
                authorNamespaceIds: new Set(),
                managerNamespaceIds: new Set(),
                editAllNamespaceIds: new Set(),
            }),
            (err) => { throw err; },
            async () => new Set(),
            {
                loadShareGrantPids: (d, u) => problemShareGrant.loadActiveGrantedPidsForUser(d, u),
            },
        );
        expect([...userForPreload._shareGrantPids]).to.deep.equal([201]);

        // preloadProblemAcl fail-closed on invalid share grant loader return
        const errors: unknown[] = [];
        await preloadProblemAcl(
            userForPreload,
            DOMAIN,
            async () => ({
                permitPids: new Set(),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            async () => ({
                authorNamespaceIds: new Set(),
                managerNamespaceIds: new Set(),
                editAllNamespaceIds: new Set(),
            }),
            (err) => errors.push(err),
            async () => new Set(),
            {
                loadShareGrantPids: async () => ['not-a-set'] as any,
            },
        );
        expect(userForPreload._problemAclLoaded).to.equal(false);
        expect([...userForPreload._shareGrantPids]).to.deep.equal([]);
        expect(errors).to.have.lengthOf(1);

        resetProblemAcl(userForPreload);
        expect([...userForPreload._shareGrantPids]).to.deep.equal([]);

        // refreshProblemAcl path
        const refreshedUser = makeUser(GRANTEE_UID, [PERM.PERM_VIEW_PROBLEM]);
        await problemAccess.refreshProblemAcl(refreshedUser as any, DOMAIN, { includeManagedContainers: false });
        expect([...refreshedUser._shareGrantPids]).to.deep.equal([201]);

        // refreshProblemAcl fails closed if problemShareGrant throws
        hydroHost.Hydro!.model!.problemShareGrant = {
            loadActiveGrantedPidsForUser: async () => {
                throw new Error('share grants db offline');
            },
        };
        let threw = false;
        try {
            await problemAccess.refreshProblemAcl(refreshedUser as any, DOMAIN, { includeManagedContainers: false });
        } catch {
            threw = true;
        }
        expect(threw).to.equal(true);
        expect(refreshedUser._problemAclLoaded).to.equal(false);
        expect([...refreshedUser._shareGrantPids]).to.deep.equal([]);
    });

    it('grants statement view and container selection ONLY, while blocking bank list, managed problems, writes, data/self-check, and re-sharing', async () => {
        const legacyHidden: any = {
            domainId: DOMAIN,
            docId: 301,
            pid: 'P301',
            title: '非托管隐藏题',
            owner: OWNER_UID,
            hidden: true,
            problemKind: 'programming',
        };
        const managedHidden: any = {
            domainId: DOMAIN,
            docId: 302,
            pid: 'P302',
            title: '托管隐藏题',
            owner: OWNER_UID,
            hidden: true,
            authoringMode: 'managed',
            problemKind: 'programming',
        };

        const grantee = makeUser(
            GRANTEE_UID,
            [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_PROBLEM],
            [],
            { _shareGrantPids: new Set([301, 302]) },
        );

        // 1. Statement view allowed ONLY for non-managed hidden problem
        expect(problemAccess.canViewProblem(grantee as any, legacyHidden)).to.equal(true);
        expect(problemAccess.canViewProblem(grantee as any, managedHidden)).to.equal(false);

        // Fenced problem is denied even with _shareGrantPids
        const fencedGrantee = makeUser(
            GRANTEE_UID,
            [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_PROBLEM],
            [],
            { _shareGrantPids: new Set([301]), _aclFencedPids: new Set([301]) },
        );
        expect(problemAccess.canViewProblem(fencedGrantee as any, legacyHidden)).to.equal(false);

        // Missing PERM_VIEW_PROBLEM is denied
        const noViewPerm = makeUser(GRANTEE_UID, [PERM.PERM_VIEW_PROBLEM_BANK, PERM.PERM_CREATE_PROBLEM], [], {
            _shareGrantPids: new Set([301]),
        });
        expect(problemAccess.canViewProblem(noViewPerm as any, legacyHidden)).to.equal(false);

        // 2. Container selection scope includes _shareGrantPids (authoringMode != managed), global bank scope does NOT
        const bankScope = JSON.stringify(buildProblemBankScope(grantee as any));
        expect(bankScope).to.not.include('301');
        expect(bankScope).to.not.include('302');

        const selectionScope = JSON.stringify(buildProblemContainerSelectionScope(grantee as any));
        expect(selectionScope).to.include('301');
        expect(selectionScope).to.include('"authoringMode":{"$ne":"managed"}');

        // Without PERM_CREATE_PROBLEM or PERM_VIEW_PROBLEM_BANK, shareGrantPids does NOT widen selection or bank browse
        const noCreate = makeUser(GRANTEE_UID, [PERM.PERM_VIEW_PROBLEM], [], { _shareGrantPids: new Set([301]) });
        expect(canBrowseProblemBank(noCreate as any)).to.equal(false);
        expect(JSON.stringify(buildProblemContainerSelectionScope(noCreate as any))).to.not.include('301');

        // 3. Absolute write/data/self-check/school-bank blocks
        expect(problemAccess.canEditProblemContent(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canEditProblemData(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canEditProblemMetadata(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canEditProblemTags(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canViewProblemData(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canViewProblemSelfCheck(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canRunProblemSelfCheck(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canEditProblemReferenceSolution(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canManageProblemCollaborators(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canMaintainProblem(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canPublishProblem(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canArchiveProblem(grantee as any, legacyHidden)).to.equal(false);
        expect(problemAccess.canDeleteProblem(grantee as any, legacyHidden)).to.equal(false);
        expect(canToggleProblemSchoolBank(grantee as any, legacyHidden)).to.equal(false);

        // 4. Secondary re-share block in classifyShareCodeProblems
        putProblem(DOMAIN, 301, { owner: OWNER_UID, hidden: true });
        const classified = await teachShare.classifyShareCodeProblems(
            DOMAIN,
            { _id: GRANTEE_UID },
            'homework',
            { _id: new ObjectId(), docId: new ObjectId(), domainId: DOMAIN, owner: GRANTEE_UID, rule: 'homework', title: '副本', pids: [301] } as any,
        );
        expect(classified.ownGrantable).to.deep.equal([]);
        expect(classified.unshareable.map((item) => ({ docId: item.docId, reason: item.reason }))).to.deep.equal([
            { docId: 301, reason: 'other_owner' },
        ]);
    });

    it('cleans up problem.shareGrants on problem/before-del and domain/delete hooks', async () => {
        putProblem(DOMAIN, 401, { owner: OWNER_UID, hidden: true });
        putProblem(DOMAIN, 402, { owner: OWNER_UID, hidden: true });
        putProblem(OTHER_DOMAIN, 401, { owner: OWNER_UID, hidden: true });

        await problemShareGrant.grantProblemsFromShareCode({
            domainId: DOMAIN,
            pids: [401, 402],
            granteeUid: GRANTEE_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: new ObjectId(),
            sourceSetDocType: 30,
            sourceSetId: new ObjectId(),
            grantedBy: OWNER_UID,
        });
        await problemShareGrant.grantProblemsFromShareCode({
            domainId: OTHER_DOMAIN,
            pids: [401],
            granteeUid: GRANTEE_UID,
            expectedOwnerUid: OWNER_UID,
            sourceShareCodeId: new ObjectId(),
            sourceSetDocType: 30,
            sourceSetId: new ObjectId(),
            grantedBy: OWNER_UID,
        });
        expect(grantColl.rows).to.have.lengthOf(3);

        const handlers = new Map<string, Array<(...args: any[]) => Promise<void>>>();
        const mockCtx: any = {
            db: { collection: () => grantColl },
            on(event: string, fn: (...args: any[]) => Promise<void>) {
                const list = handlers.get(event) ?? [];
                list.push(fn);
                handlers.set(event, list);
            },
        };
        await problemShareGrant.apply(mockCtx);

        // Fire problem/before-del for DOMAIN/401
        for (const fn of handlers.get('problem/before-del') ?? []) {
            await fn(DOMAIN, 401);
        }
        expect(grantColl.rows.map((r) => `${r.domainId}:${r.pid}`)).to.deep.equal([`${DOMAIN}:402`, `${OTHER_DOMAIN}:401`]);

        // Fire domain/delete for DOMAIN
        for (const fn of handlers.get('domain/delete') ?? []) {
            await fn(DOMAIN);
        }
        expect(grantColl.rows.map((r) => `${r.domainId}:${r.pid}`)).to.deep.equal([`${OTHER_DOMAIN}:401`]);
    });
});
