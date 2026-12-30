import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: { hash: {} }, ui: {} };
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.module.hash ||= {};
(global as any).Hydro.ui ||= {};

// --- Direct unit coverage of problem-access.ts (implied-edge removal, 8 caps, Bug 3, Bug 5) ---
const accessPath = require.resolve('../src/model/problem-access.ts');
const patchGuardPath = require.resolve('../src/model/managed-problem-patch.ts');

let liveProblem: any = null;
const updateCalls: Array<{ filter: any; update: any }> = [];

const fakeDocumentColl = {
    async findOneAndUpdate(filter: any, update: any) {
        updateCalls.push({ filter: structuredClone(filter), update: structuredClone(update) });
        if (!liveProblem) return null;
        if (filter['aclWriteClaim.requestId'] && liveProblem.aclWriteClaim?.requestId !== filter['aclWriteClaim.requestId']) {
            return null;
        }
        if (filter['aclWriteClaim.state'] && liveProblem.aclWriteClaim?.state !== filter['aclWriteClaim.state']) {
            return null;
        }
        if (filter.aclWriteClaim?.$exists === false && liveProblem.aclWriteClaim !== undefined) {
            return null;
        }
        if (update.$set) {
            for (const [k, v] of Object.entries(update.$set)) {
                liveProblem[k] = structuredClone(v);
            }
        }
        if (update.$unset) {
            for (const k of Object.keys(update.$unset)) delete liveProblem[k];
        }
        if (update.$inc) {
            for (const [k, delta] of Object.entries(update.$inc)) {
                liveProblem[k] = (Number(liveProblem[k]) || 0) + Number(delta);
            }
        }
        return structuredClone(liveProblem);
    },
    async findOne() {
        return liveProblem ? structuredClone(liveProblem) : null;
    },
    find() {
        return {
            project() {
                return { toArray: async () => [] };
            },
            sort() {
                return { toArray: async () => [] };
            },
            async toArray() {
                return [];
            },
        };
    },
};

const originalLoad = Module._load;
let access: typeof import('../src/model/problem-access');
let managedPatch: typeof import('../src/model/managed-problem-patch');

Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../service/bus' || request === './bus') {
        return { __esModule: true, default: { parallel() {}, on() {}, emit() {} }, parallelAllSettled: async (items: unknown[]) => items };
    }
    if (request === '../service/db' || request === './db') {
        return { __esModule: true, default: { collection: () => fakeDocumentColl }, collection: () => fakeDocumentColl };
    }
    if (parent?.filename === accessPath) {
        if (request === './document') return { TYPE_PROBLEM: 10, TYPE_CONTEST: 30, coll: fakeDocumentColl };
        if (request === './oplog') return { add: async () => undefined };
        if (request === './problem-pid-namespace') {
            return {
                resolveProblemPidNamespaceId: (pdoc: any) => pdoc.pidNamespaceId || 'builtin:self',
                pidNamespaceCapabilityForProblem: () => null,
                hasPidNamespaceAuthor: () => false,
                hasPidNamespaceManager: () => false,
                hasPidNamespaceEditAll: () => false,
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};
try {
    delete require.cache[accessPath];
    delete require.cache[patchGuardPath];
    access = require('../src/model/problem-access');
    managedPatch = require('../src/model/managed-problem-patch');
} finally {
    Module._load = originalLoad;
}

function makeUser(overrides: Record<string, unknown> = {}): any {
    const admin = overrides.admin === true;
    return {
        _id: 42,
        _problemAclDomainId: 'system',
        _problemAclLoaded: true,
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _problemCapabilitiesByPid: new Map(),
        _aclFencedPids: new Set<number>(),
        _managedContainerPids: new Set<number>(),
        _managedContainerPidsLoaded: true,
        _ownsLegacyProblems: false,
        _pidNamespaceAclDomainId: 'system',
        _pidNamespaceAclLoaded: true,
        _pidNamespaceAuthorIds: new Set<string>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        hasPriv: (priv: number) => admin && priv === PRIV.PRIV_EDIT_SYSTEM,
        hasPerm: (perm: bigint) => admin || perm === PERM.PERM_VIEW_PROBLEM,
        ...overrides,
    };
}

function makeProblem(overrides: Record<string, unknown> = {}): any {
    return {
        domainId: 'system',
        docType: 10,
        docId: 100,
        pid: 'P5100',
        owner: 1,
        title: 'Test Problem',
        content: 'Statement',
        tag: [],
        hidden: true,
        difficulty: 2,
        problemKind: 'programming',
        structureRevision: 3,
        aclMutationRevision: 0,
        aclMutationLocks: [],
        data: [{ _id: '1.in', name: '1.in', size: 10 }],
        additional_file: [{ _id: 'img.png', name: 'img.png', size: 20 }],
        ...overrides,
    };
}

async function captureError(fn: () => Promise<unknown>): Promise<Error | null> {
    try {
        await fn();
        return null;
    } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
    }
}

describe('W3 problem-access: implied-edge removal, 8 atomic capabilities, Bug 3 & Bug 5', () => {
    beforeEach(() => {
        liveProblem = null;
        updateCalls.length = 0;
        (global as any).Hydro.model.permits = {
            async prepareProblemWriteClaim() {
                return undefined;
            },
            async loadAclForUser() {
                return {
                    permitPids: new Set([100]),
                    authoredPids: new Set<number>(),
                    maintainedPids: new Set<number>(),
                    dataContributionPids: new Set<number>(),
                    tagContributionPids: new Set<number>(),
                    problemCapabilitiesByPid: new Map(),
                    fencedPids: new Set<number>(),
                    ownsLegacyProblems: false,
                };
            },
        };
    });

    it('removes implied escalation edges content -> [data, tag] and metadata -> [content, data, tag]', () => {
        expect(access.problemWriteCapabilityAllows('content', 'content')).to.equal(true);
        expect(access.problemWriteCapabilityAllows('content', 'data')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('content', 'tag')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('content', 'reference')).to.equal(false);

        expect(access.problemWriteCapabilityAllows('metadata', 'metadata')).to.equal(true);
        expect(access.problemWriteCapabilityAllows('metadata', 'content')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('metadata', 'data')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('metadata', 'tag')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('metadata', 'reference')).to.equal(false);

        expect(access.problemWriteCapabilityAllows('data', 'data')).to.equal(true);
        expect(access.problemWriteCapabilityAllows('data', 'content')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('data', 'reference')).to.equal(false);

        expect(access.problemWriteCapabilityAllows('reference', 'reference')).to.equal(true);
        expect(access.problemWriteCapabilityAllows('reference', 'data')).to.equal(false);
        expect(access.problemWriteCapabilityAllows('reference', 'content')).to.equal(false);

        expect(access.problemWriteCapabilityAllows('maintain', 'reference')).to.equal(true);
        expect(access.problemWriteCapabilityAllows('publish', 'reference')).to.equal(true);
    });

    it('enforces strict per-capability field whitelists in commitProblemWriteClaimUpdate', async () => {
        const makeClaim = (capability: any, extra: Record<string, unknown> = {}) => ({
            domainId: 'system',
            pid: 100,
            requestId: `req-${capability}`,
            actor: 42,
            operation: capability === 'data' ? 'files-upload' : 'edit',
            capability,
            state: 'active' as const,
            lastError: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...extra,
        });

        liveProblem = makeProblem({ aclWriteClaim: makeClaim('content') });
        const contentClaim = liveProblem.aclWriteClaim;
        // Statement editor claim allows content & additional_file, rejects data/tag/title/difficulty/referenceSolution
        expect(await access.commitProblemWriteClaimUpdate(contentClaim, { content: 'new' }, {}, 'content')).not.to.equal(null);
        for (const forbidden of [
            { data: [] },
            { tag: ['x'] },
            { title: 'hijack' },
            { difficulty: 5 },
            { hidden: false },
            { referenceSolution: { lang: 'cc.cc17o2', code: 'x', updatedAt: new Date(), updatedBy: 42 } },
        ]) {
            const err = await captureError(() => access.commitProblemWriteClaimUpdate(contentClaim, forbidden, {}, 'content'));
            expect(err?.name, `content should reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Narrow metadata claim allows title/difficulty/tag/knowledgeNodeIds, rejects content/config/data/additional_file/hidden
        liveProblem = makeProblem({ aclWriteClaim: makeClaim('metadata', { narrowMetadataOnly: true }) });
        const metadataClaim = liveProblem.aclWriteClaim;
        expect(await access.commitProblemWriteClaimUpdate(metadataClaim, { difficulty: 4 }, {}, 'metadata')).not.to.equal(null);
        for (const forbidden of [{ content: 'hijack' }, { config: 'time: 1000ms' }, { data: [] }, { additional_file: [] }, { hidden: false }]) {
            const err = await captureError(() => access.commitProblemWriteClaimUpdate(metadataClaim, forbidden, {}, 'metadata'));
            expect(err?.name, `narrow metadata should reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Fix 3: Non-maintainer with edit_statement + edit_metadata_tags (!narrowMetadataOnly) on non-programming structured problem
        // can commit both metadata and structured statement/config fields during structure-save, while still rejecting hidden/data.
        liveProblem = makeProblem({
            problemKind: 'single',
            config: { type: 'single', main: { options: ['A', 'B'], answer: 0 } },
            aclWriteClaim: makeClaim('metadata', { operation: 'structure-save' }),
        });
        const structuredMetaAndStmtClaim = liveProblem.aclWriteClaim;
        expect(
            await access.commitProblemWriteClaimUpdate(
                structuredMetaAndStmtClaim,
                {
                    title: 'Updated Single Choice',
                    difficulty: 3,
                    content: 'New Stem',
                    config: { type: 'single', main: { options: ['A', 'B'], answer: 1 } } as any,
                    problemKind: 'single',
                },
                {},
                'metadata',
            ),
        ).not.to.equal(null);
        for (const forbidden of [{ hidden: false }, { data: [] }, { pid: 'P9999' }]) {
            const err = await captureError(() =>
                access.commitProblemWriteClaimUpdate(structuredMetaAndStmtClaim, forbidden, {}, 'metadata'),
            );
            expect(err?.name, `structured metadata+statement should still reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Narrow metadata-only (without edit_statement) on a structured problem STILL rejects content/config/problemKind
        liveProblem = makeProblem({
            problemKind: 'single',
            config: { type: 'single', main: { options: ['A', 'B'], answer: 0 } },
            aclWriteClaim: makeClaim('metadata', { operation: 'structure-save', narrowMetadataOnly: true }),
        });
        const narrowStructuredMetaClaim = liveProblem.aclWriteClaim;
        for (const forbidden of [{ content: 'hijack' }, { config: {} as any }, { problemKind: 'single' as any }]) {
            const err = await captureError(() =>
                access.commitProblemWriteClaimUpdate(narrowStructuredMetaClaim, forbidden, {}, 'metadata'),
            );
            expect(err?.name, `narrow metadata on structured problem should reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Non-narrow metadata claim on a programming problem STILL rejects config/data
        liveProblem = makeProblem({
            problemKind: 'programming',
            aclWriteClaim: makeClaim('metadata', { operation: 'structure-save' }),
        });
        const progMetaClaim = liveProblem.aclWriteClaim;
        for (const forbidden of [{ config: 'time: 1000ms' }, { data: [] }]) {
            const err = await captureError(() => access.commitProblemWriteClaimUpdate(progMetaClaim, forbidden, {}, 'metadata'));
            expect(err?.name, `programming metadata claim should reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Reference claim allows only referenceSolution
        liveProblem = makeProblem({ aclWriteClaim: makeClaim('reference', { operation: 'self-check-reference-save' }) });
        const referenceClaim = liveProblem.aclWriteClaim;
        for (const forbidden of [{ data: [] }, { content: 'hijack' }, { title: 'hijack' }]) {
            const err = await captureError(() => access.commitProblemWriteClaimUpdate(referenceClaim, forbidden, {}, 'reference'));
            expect(err?.name, `reference should reject ${Object.keys(forbidden)[0]}`).to.equal('ValidationError');
        }

        // Managed patch classifier splits config/data into 'data' instead of 'content'
        expect(
            managedPatch.managedProblemPatchCapability(
                makeProblem({ authoringMode: 'managed', managedAuthoring: { metadataStatus: 'draft' } }),
                { data: [] },
                {},
            ).capability,
        ).to.equal('data');
    });

    it('separates viewer, verifier (view_data), statement_editor, edit_data, edit_reference, edit_metadata_tags, and manage_collaborators cleanly', () => {
        const pdoc = makeProblem();
        const capUser = (caps: string[]) =>
            makeUser({
                _permitPids: new Set([100]),
                _problemCapabilitiesByPid: new Map([[100, new Set(caps)]]),
            });

        // 1. viewer: statement only
        const viewer = capUser(['view_statement']);
        expect(access.canViewProblem(viewer, pdoc)).to.equal(true);
        expect(access.canViewProblemData(viewer, pdoc)).to.equal(false);
        expect(access.canViewProblemSelfCheck(viewer, pdoc)).to.equal(false);
        expect(access.canRunProblemSelfCheck(viewer, pdoc)).to.equal(false);
        expect(access.canSubmitProblem(viewer, pdoc)).to.equal(false);
        expect(access.canEditProblemContent(viewer, pdoc)).to.equal(false);
        expect(access.canEditProblemData(viewer, pdoc)).to.equal(false);

        // 2. verifier (both explicit and legacy row without capabilities): view_data + submit_verify + read-only self-check, zero writes
        for (const verifier of [
            capUser(['view_statement', 'view_data', 'submit_verify']),
            makeUser({ _permitPids: new Set([100]) }),
        ]) {
            expect(access.canViewProblem(verifier, pdoc)).to.equal(true);
            expect(access.canViewProblemData(verifier, pdoc)).to.equal(true);
            expect(access.canViewProblemSelfCheck(verifier, pdoc)).to.equal(true);
            expect(access.canRunProblemSelfCheck(verifier, pdoc)).to.equal(true);
            expect(access.canSubmitProblem(verifier, pdoc)).to.equal(true);
            expect(access.canEditProblemContent(verifier, pdoc)).to.equal(false);
            expect(access.canEditProblemData(verifier, pdoc)).to.equal(false);
            expect(access.canEditProblemReferenceSolution(verifier, pdoc)).to.equal(false);
            expect(access.canEditProblemTags(verifier, pdoc)).to.equal(false);
            expect(access.canEditProblemMetadata(verifier, pdoc)).to.equal(false);
            expect(access.canManageProblemCollaborators(verifier, pdoc)).to.equal(false);
        }

        // 3. statement_editor: statement only, zero data/tag/reference/metadata
        const stmt = capUser(['view_statement', 'edit_statement']);
        expect(access.canEditProblemContent(stmt, pdoc)).to.equal(true);
        expect(access.canViewProblemData(stmt, pdoc)).to.equal(false);
        expect(access.canEditProblemData(stmt, pdoc)).to.equal(false);
        expect(access.canEditProblemReferenceSolution(stmt, pdoc)).to.equal(false);
        expect(access.canEditProblemTags(stmt, pdoc)).to.equal(false);
        expect(access.canEditProblemMetadata(stmt, pdoc)).to.equal(false);

        // 4. edit_data ONLY: data only, cannot edit statement or referenceSolution
        const dataOnly = capUser(['view_statement', 'view_data', 'edit_data']);
        expect(access.canViewProblemData(dataOnly, pdoc)).to.equal(true);
        expect(access.canEditProblemData(dataOnly, pdoc)).to.equal(true);
        expect(access.canEditProblemContent(dataOnly, pdoc)).to.equal(false);
        expect(access.canEditProblemReferenceSolution(dataOnly, pdoc)).to.equal(false);

        // 5. edit_reference ONLY: can edit/run referenceSolution, cannot view/edit testdata
        const refOnly = capUser(['view_statement', 'edit_reference']);
        expect(access.canEditProblemReferenceSolution(refOnly, pdoc)).to.equal(true);
        expect(access.canViewProblemSelfCheck(refOnly, pdoc)).to.equal(true);
        expect(access.canRunProblemSelfCheck(refOnly, pdoc)).to.equal(true);
        expect(access.canViewProblemData(refOnly, pdoc)).to.equal(false);
        expect(access.canEditProblemData(refOnly, pdoc)).to.equal(false);

        // 6. edit_metadata_tags ONLY: metadata & tags, zero statement/data
        const metaOnly = capUser(['view_statement', 'edit_metadata_tags']);
        expect(access.canEditProblemTags(metaOnly, pdoc)).to.equal(true);
        expect(access.canEditProblemMetadata(metaOnly, pdoc)).to.equal(true);
        expect(access.canEditProblemContent(metaOnly, pdoc)).to.equal(false);
        expect(access.canEditProblemData(metaOnly, pdoc)).to.equal(false);

        // 7. manage_collaborators ONLY: can manage collaborators & open workspace, zero content/data/maintainer
        const collabMgr = capUser(['view_statement', 'manage_collaborators']);
        expect(access.canManageProblemCollaborators(collabMgr, pdoc)).to.equal(true);
        expect(access.canOpenProblemWorkspace(collabMgr, pdoc)).to.equal(true);
        expect(access.canEditProblemContent(collabMgr, pdoc)).to.equal(false);
        expect(access.canEditProblemData(collabMgr, pdoc)).to.equal(false);
        expect(access.canManageProblemMaintainers(collabMgr, pdoc)).to.equal(false);
    });

    it('Bug 3 & Bug 5: restricts managed canManageProblemMaintainers to admin only, and allows managed confirmed maintainer/edit_metadata_tags to edit difficulty without formalTitle', () => {
        const draftManaged = makeProblem({
            authoringMode: 'managed',
            managedAuthoring: { metadataStatus: 'draft', workingTitle: 'Draft' },
        });
        const confirmedManaged = makeProblem({
            authoringMode: 'managed',
            hidden: false,
            managedAuthoring: { metadataStatus: 'confirmed', workingTitle: 'Draft' },
        });
        const author = makeUser({ _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        const maintainer = makeUser({ _permitPids: new Set([100]), _maintainedPids: new Set([100]) });
        const metaEditor = makeUser({
            _permitPids: new Set([100]),
            _problemCapabilitiesByPid: new Map([[100, new Set(['view_statement', 'edit_metadata_tags'])]]),
        });
        const admin = makeUser({ admin: true });

        // Bug 3: managed maintainer management is admin-only
        expect(access.canManageProblemMaintainers(author, draftManaged)).to.equal(false);
        expect(access.canManageProblemMaintainers(maintainer, draftManaged)).to.equal(false);
        expect(access.canManageProblemMaintainers(admin, draftManaged)).to.equal(true);

        // Bug 5: managed confirmed maintainer and edit_metadata_tags can edit difficulty, never formalTitle
        expect(access.canEditProblemMetadata(maintainer, confirmedManaged)).to.equal(true);
        expect(access.canEditProblemMetadata(metaEditor, confirmedManaged)).to.equal(true);
        expect(access.canEditManagedFormalTitle(maintainer, confirmedManaged)).to.equal(false);
        expect(access.canEditManagedFormalTitle(metaEditor, confirmedManaged)).to.equal(false);
        expect(access.canEditManagedFormalTitle(author, confirmedManaged)).to.equal(false);
        expect(access.canEditManagedFormalTitle(admin, confirmedManaged)).to.equal(true);
    });
});

// --- Handler-level W3 coverage (view_data read-only, additional_file split, Bug 1 structured cases save) ---
describe('W3 Problem handlers: view_data read-only, additional_file vs testdata split, and Bug 1 structured code cases save', () => {
    const calls = {
        saveStructuredCases: [] as any[],
        addTestdata: [] as any[],
        addAdditional: [] as any[],
        editAuthorized: [] as any[],
        storageSign: [] as any[],
    };
    let handlerProblemMod: typeof import('../src/handler/problem');

    class TestPermissionError extends Error {
        name = 'PermissionError';
    }
    class TestValidationError extends Error {
        name = 'ValidationError';
        field: string;
        constructor(field: string, _?: unknown, detail?: unknown) {
            super(String(detail || field));
            this.field = field;
        }
    }

    const problemHandlerPath = require.resolve('../src/handler/problem.ts');
    const problemModelStub: any = {
        PROJECTION_PUBLIC: ['domainId', 'docId', 'pid', 'title', 'data', 'additional_file'],
        PROJECTION_MANAGED_EDITOR: ['domainId', 'docId', 'pid', 'title', 'data', 'additional_file', 'problemKind', 'config', 'structureRevision'],
        PROJECTION_LIST: ['domainId', 'docId', 'pid'],
        assertProblemAclDomain() {},
        canViewProblem: () => true,
        canViewProblemData: (u: any) => Boolean(u.canViewData || u.canEditData),
        canEditProblemContent: (u: any) => Boolean(u.canEditContent),
        canEditProblemData: (u: any) => Boolean(u.canEditData),
        canEditProblemTags: (u: any) => Boolean(u.canEditTags || u.canEditMetadata),
        canEditProblemMetadata: (u: any) => Boolean(u.canEditMetadata),
        canEditProblemReferenceSolution: (u: any) => Boolean(u.canEditReference),
        canViewProblemSelfCheck: (u: any) => Boolean(u.canViewData || u.canEditData || u.canEditReference),
        canRunProblemSelfCheck: (u: any) => Boolean(u.canViewData || u.canEditData || u.canEditReference),
        canManageProblemCollaborators: (u: any) => Boolean(u.canManageCollaborators),
        canManageProblemContributions: (u: any) => Boolean(u.canManageContributions),
        canManageProblemMaintainers: (u: any) => Boolean(u.canManageMaintainers),
        canMaintainProblem: (u: any) => Boolean(u.canMaintain),
        canPublishProblem: (u: any) => Boolean(u.canPublish),
        canArchiveProblem: (u: any) => Boolean(u.canArchive),
        canDeleteProblem: (u: any) => Boolean(u.canDelete),
        canCloneProblem: () => false,
        canEditManagedFormalTitle: () => false,
        canSubmitProblem: (u: any) => Boolean(u.canSubmit),
        canOpenProblemWorkspace: (u: any) =>
            Boolean(u.canViewData || u.canEditContent || u.canEditData || u.canEditMetadata || u.canEditTags || u.canManageCollaborators),
        isProblemBankAdmin: (u: any) => Boolean(u.admin),
        listActiveDataWriteContainers: async () => [],
        activeDataWriteContainerFacts: () => [],
        pendingProblemContributionFingerprint: () => '',
        async get(_d: string, _pid: any) {
            return null;
        },
        async getViewDataAuthorized(_d: string, _pid: any, u: any) {
            return u.canViewData || u.canEditData ? u._pdoc : null;
        },
        async getCapabilityAuthorized(_d: string, _pid: any, u: any, cap: string) {
            if (cap === 'data') return u.canEditData ? u._pdoc : null;
            if (cap === 'content') return u.canEditContent ? u._pdoc : null;
            if (cap === 'metadata' || cap === 'tag') return u.canEditMetadata || u.canEditTags ? u._pdoc : null;
            return u.canMaintain ? u._pdoc : null;
        },
        async withAuthorizedDataWriteClaim(_d: string, pid: number, u: any, op: string, work: any) {
            if (!u.canEditData) throw new TestPermissionError();
            return work({ domainId: 'system', pid, actor: u._id, requestId: 'd1', capability: 'data', operation: op, state: 'active' });
        },
        async withAuthorizedAdditionalFileWriteClaim(_d: string, pid: number, u: any, op: string, work: any) {
            if (!u.canEditData && !u.canEditContent) throw new TestPermissionError();
            return work({
                domainId: 'system',
                pid,
                actor: u._id,
                requestId: 'a1',
                capability: u.canEditData ? 'data' : 'content',
                operation: op,
                state: 'active',
            });
        },
        async addTestdataWithClaim(claim: any, name: string) {
            calls.addTestdata.push({ claim, name });
        },
        async addAdditionalFileWithClaim(claim: any, name: string) {
            calls.addAdditional.push({ claim, name });
        },
        async saveStructuredCodeCases(input: any) {
            calls.saveStructuredCases.push(input);
            return { docId: input.pid, pid: 'P5200', structureRevision: input.expectedStructureRevision + 1 };
        },
        async editAuthorized(...args: any[]) {
            calls.editAuthorized.push(args);
            return { docId: 100, pid: 'P5100', ...args[2] };
        },
    };

    const origLoad2 = Module._load;
    const noopProxy = new Proxy(
        {},
        {
            get(_target, key) {
                if (key === '__esModule') return false;
                return () => undefined;
            },
        },
    );
    const baseServerStub = {
        Handler: class BaseHandler {
            domain: any = { _id: 'system', langs: '' };
            user: any = {};
            args: any = {};
            request: any = { body: {}, files: {} };
            response: any = { body: {} };
            ctx: any = { setting: { get: () => 1024 * 1024 * 10 } };
            translate = (s: string) => s;
            url = (_name: string, params: any) => `/p/${params?.pid || 100}`;
            back = () => undefined;
            checkPerm = () => {
                throw new TestPermissionError();
            };
        },
        param: () => () => undefined,
        post: () => () => undefined,
        query: () => () => undefined,
        route: () => () => undefined,
        Query: () => () => undefined,
        Mutation: () => () => undefined,
        ConnectionHandler: class {},
        Types: new Proxy(
            {},
            {
                get() {
                    return () => 'Any';
                },
            },
        ),
    };
    Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
        if (request === '../service/bus' || request === './bus') {
            return { __esModule: true, default: { parallel() {}, on() {}, emit() {} }, parallelAllSettled: async (items: unknown[]) => items };
        }
        if (request === '../service/db' || request === './db') {
            return { __esModule: true, default: { collection: () => fakeDocumentColl }, collection: () => fakeDocumentColl };
        }
        if (request === '../service/server') return baseServerStub;
        if (request === '../model/builtin') return { PERM, PRIV, STATUS: { STATUS_ACCEPTED: 1 }, BUILTIN_ROLES: {} };
        if (request === '../model/problem') return { __esModule: true, default: problemModelStub, ...problemModelStub };
        if (request === '../model/storage') {
            return {
                __esModule: true,
                default: {
                    getMeta: async () => ({ size: 10 }),
                    signDownloadLink: async (target: string) => {
                        calls.storageSign.push(target);
                        return `https://signed/${target}`;
                    },
                    get: async () => ({}),
                },
            };
        }
        if (request === '../model/oplog') return { __esModule: true, default: { log: async () => undefined }, log: async () => undefined };
        if (request === '../model/contest') return { __esModule: true, default: { isDone: () => true, get: async () => null } };
        if (request === './contest') return { ContestDetailBaseHandler: baseServerStub.Handler };
        if (request === '../model/document') {
            return {
                __esModule: true,
                default: {
                    TYPE_PROBLEM: 10,
                    TYPE_CONTEST: 30,
                    getMulti: () => ({ project: () => ({ toArray: async () => [] }) }),
                },
            };
        }
        if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
        if (request === '../model/setting') {
            return {
                __esModule: true,
                langs: { 'cc.cc17o2': { display: 'C++17', hidden: false, disabled: false, remote: false } },
                SETTINGS_BY_KEY: { codeLang: { range: { 'cc.cc17o2': 'C++17' } } },
            };
        }
        if (request === '../model/domain') return { __esModule: true, default: { get: async () => ({ _id: 'system' }) } };
        if (request === '../model/user') return { __esModule: true, default: { getList: async () => ({}), getById: async () => null } };
        if (request === '../model/record' || request === '../model/discussion' || request === '../model/solution' || request === '../model/virtual-contest' || request === '../model/manual-grade' || request === '../model/practice-integrity' || request === '../model/practice-integrity-access' || request === '../model/problem-source-template' || request === '../model/managed-problem-authoring' || request === '../model/problem-pid-namespace') {
            return noopProxy;
        }
        if (request === '../lib/problem-self-check') {
            return {
                __esModule: true,
                loadProblemSelfCheckSummary: async () => null,
                buildProblemSelfCheckView: async () => ({ supported: true }),
            };
        }
        if (request === '../model/problem-lifecycle') {
            return {
                __esModule: true,
                structuredProblemConfigForEditor: (_kind: string, config: any) => ({
                    main: {
                        mode: 'function',
                        lang: config.template.lang,
                        source: config.template.source,
                        publicRanges: config.template.publicRanges,
                        regions: config.template.regions,
                        cases: config.cases,
                    },
                }),
                structuredProblemUsesTestdata: () => true,
                findActiveDataWriteContainers: async () => [],
                consumeActiveContainerDataWriteConfirmation: async () => null,
                prepareActiveContainerDataWriteConfirmation: async () => ({ active: [], canOverride: false }),
            };
        }
        if (request === '../error') {
            const actual = origLoad2.call(this, request, parent, isMain);
            return {
                ...actual,
                PermissionError: TestPermissionError,
                ValidationError: TestValidationError,
            };
        }
        return origLoad2.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[problemHandlerPath];
        handlerProblemMod = require('../src/handler/problem');
    } finally {
        Module._load = origLoad2;
    }

    function makeHandler(Cls: any, userFlags: Record<string, unknown>, pdoc: any) {
        const inst = new Cls();
        const user = {
            _id: 42,
            hasPerm: () => false,
            hasPriv: () => false,
            _pdoc: pdoc,
            ...userFlags,
        };
        Object.assign(inst, {
            domain: { _id: 'system', langs: '' },
            user,
            pdoc,
            args: {},
            request: { body: {}, files: {} },
            response: { body: {} },
            ctx: { setting: { get: () => 1024 * 1024 * 10 } },
            translate: (s: string) => s,
            url: (_name: string, params: any) => `/p/${params?.pid || pdoc.docId}`,
            back: () => undefined,
            checkPerm: () => {
                throw new TestPermissionError();
            },
        });
        return inst;
    }

    beforeEach(() => {
        calls.saveStructuredCases.length = 0;
        calls.addTestdata.length = 0;
        calls.addAdditional.length = 0;
        calls.editAuthorized.length = 0;
        calls.storageSign.length = 0;
    });

    it('lets view_data user inspect /files and download testdata read-only, while strictly blocking POST /files mutations', async () => {
        const pdoc = makeProblem();
        const filesGet = makeHandler(handlerProblemMod.ProblemFilesHandler, { canViewData: true }, pdoc);
        await filesGet.get({}, ['testdata', 'additional_file'], false);
        expect(filesGet.response.body.testdata).to.have.lengthOf(1);
        expect(filesGet.response.body.problemAuthoringCapabilities.canViewData).to.equal(true);
        expect(filesGet.response.body.problemAuthoringCapabilities.canEditData).to.equal(false);
        expect(filesGet.response.pjax[0][1].can_edit).to.equal(false);

        const dl = makeHandler(handlerProblemMod.ProblemFileDownloadHandler, { canViewData: true }, pdoc);
        await dl.get({}, 'testdata', '1.in', true, new ObjectId());
        expect(calls.storageSign).to.deep.equal(['problem/system/100/testdata/1.in']);

        // Mutation attempts (upload & delete) by view_data-only user are strictly denied
        const postMut = makeHandler(handlerProblemMod.ProblemFilesHandler, { canViewData: true }, pdoc);
        postMut.args = { operation: 'upload_file' };
        postMut.request.body = { operation: 'upload_file', type: 'testdata' };
        const postErr = await captureError(() => postMut.post());
        expect(postErr).to.be.instanceOf(TestPermissionError);

        const delMut = makeHandler(handlerProblemMod.ProblemFilesHandler, { canViewData: true }, pdoc);
        delMut.args = { operation: 'delete_files' };
        delMut.request.body = { operation: 'delete_files', type: 'testdata', files: ['1.in'] };
        const delErr = await captureError(() => delMut.post());
        expect(delErr).to.be.instanceOf(TestPermissionError);
    });

    it('lets edit_statement user manage additional_file while blocking testdata writes', async () => {
        const pdoc = makeProblem();
        const additionalPost = makeHandler(handlerProblemMod.ProblemFilesHandler, { canEditContent: true }, pdoc);
        additionalPost.args = { operation: 'upload_file' };
        additionalPost.request.body = { operation: 'upload_file', type: 'additional_file' };
        await additionalPost.post();
        expect(additionalPost.canEditLoadedProblem).to.equal(true);

        const testdataPost = makeHandler(handlerProblemMod.ProblemFilesHandler, { canEditContent: true }, pdoc);
        testdataPost.args = { operation: 'upload_file' };
        testdataPost.request.body = { operation: 'upload_file', type: 'testdata' };
        const err = await captureError(() => testdataPost.post());
        expect(err).to.be.instanceOf(TestPermissionError);

        const configPost = makeHandler(handlerProblemMod.ProblemFilesHandler, { canEditContent: true }, pdoc);
        configPost.args = { operation: 'upload_file' };
        configPost.request.body = { operation: 'upload_file', type: 'testdata', filename: 'config.yaml' };
        const cfgPostErr = await captureError(() => configPost.post());
        expect(cfgPostErr).to.be.instanceOf(TestPermissionError);
    });

    it('Bug 1: opens dedicated structured code editor for edit_data-only user, saves config.cases with CAS, and still forbids config.yaml upload', async () => {
        const funcPdoc = makeProblem({
            docId: 200,
            pid: 'P5200',
            problemKind: 'function',
            codeEvaluationStatus: 'ready',
            structureRevision: 4,
            config: {
                type: 'function',
                score: 100,
                langs: ['cc.cc17o2'],
                template: { lang: 'cc.cc17o2', source: 'int add(int a, int b) { return a + b; }', publicRanges: [], regions: [] },
                cases: [{ input: '1.in', output: '1.out' }],
            },
        });

        const editGet = makeHandler(handlerProblemMod.ProblemEditHandler, { canEditData: true }, funcPdoc);
        editGet.canEditLoadedProblem = false;
        await editGet.get();
        expect(editGet.response.template).to.equal('problem_edit_function.html');
        expect(editGet.response.body.problemAuthoringCapabilities.canEditData).to.equal(true);
        expect(editGet.response.body.problemAuthoringCapabilities.canEditContent).to.equal(false);

        const saveCases = makeHandler(handlerProblemMod.ProblemEditHandler, { canEditData: true }, funcPdoc);
        saveCases.request.body = {
            operation: 'save_structured_cases',
            editorProblemKind: 'function',
            cases: JSON.stringify([{ input: '1.in', output: '1.out', score: 100 }]),
            expectedStructureRevision: '4',
        };
        await saveCases.postSaveStructuredCases(
            'system',
            'P5200',
            'function',
            JSON.stringify([{ input: '1.in', output: '1.out', score: 100 }]),
            4,
        );
        expect(calls.saveStructuredCases).to.have.lengthOf(1);
        expect(calls.saveStructuredCases[0].expectedStructureRevision).to.equal(4);
        expect(saveCases.response.body.structureRevision).to.equal(5);

        // Uploading config.yaml to structured code problem remains strictly rejected
        const badUpload = makeHandler(handlerProblemMod.ProblemFilesHandler, { canEditData: true }, funcPdoc);
        badUpload.request.files = { file: { originalFilename: 'config.yaml', filepath: '/tmp/nope', size: 10 } };
        const uploadErr = await captureError(() => badUpload.postUploadFile('system', 'config.yaml', 'testdata'));
        expect(uploadErr).to.be.instanceOf(TestValidationError);
    });

    it('allows edit_metadata_tags to save programming metadata-only and denies hidden changes without publish', async () => {
        const pdoc = makeProblem({ hidden: true, difficulty: 2, title: 'Old Title' });
        const metaEdit = makeHandler(handlerProblemMod.ProblemEditHandler, { canEditMetadata: true }, pdoc);
        metaEdit.canEditLoadedProblem = false;
        metaEdit.request.body = { title: 'Updated Title', difficulty: '5', expectedStructureRevision: '3' };
        await metaEdit.post(
            'system',
            'P5100',
            'Updated Title',
            undefined,
            undefined,
            false,
            [],
            '',
            [],
            5,
            undefined,
            3,
        );
        expect(calls.editAuthorized).to.have.lengthOf(1);
        expect(calls.editAuthorized[0][2]).to.deep.equal({ title: 'Updated Title', difficulty: 5 });

        // view_data user can open /config read-only; statement-only editor cannot
        const cfgViewData = makeHandler(handlerProblemMod.ProblemConfigHandler, { canViewData: true }, pdoc);
        await cfgViewData.get();
        expect(cfgViewData.response.body.problemAuthoringCapabilities.canViewData).to.equal(true);
        expect(cfgViewData.response.body.problemAuthoringCapabilities.canEditData).to.equal(false);

        const cfgStmtOnly = makeHandler(handlerProblemMod.ProblemConfigHandler, { canEditContent: true }, pdoc);
        const cfgErr = await captureError(() => cfgStmtOnly.get());
        expect(cfgErr).to.be.instanceOf(TestPermissionError);

        // Structured problems must use /edit rather than /config (config.yaml edits are rejected on POST)
        for (const structuredKind of ['function', 'program_fill']) {
            const cfgStructured = makeHandler(
                handlerProblemMod.ProblemConfigHandler,
                { canViewData: true, canEditData: true },
                { ...pdoc, problemKind: structuredKind },
            );
            const structuredErr = await captureError(() => cfgStructured.get());
            expect(structuredErr).to.be.instanceOf(TestValidationError);
        }
    });
});

// --- Real ProblemModel.saveStructuredProblem coverage for Fix 2 & Fix 3 ---
describe('W3 ProblemModel.saveStructuredProblem: compiled cases tampering guard (Fix 2) & edit_statement+edit_metadata_tags save (Fix 3)', () => {
    const problemModelPath = require.resolve('../src/model/problem.ts');
    const lifecyclePath = require.resolve('../src/model/problem-lifecycle.ts');
    const codeEvalLifecyclePath = require.resolve('../src/model/code-evaluation-lifecycle.ts');
    const structuredMetaPath = require.resolve('../src/model/structured-problem-metadata.ts');

    let storedDoc: any = null;
    const savedPatches: any[] = [];
    const storageMap = new Map<string, Buffer>();

    const docColl = {
        async findOne(filter: any) {
            if (!storedDoc) return null;
            if (filter?.docType !== undefined && filter.docType !== 10) return null;
            if (filter?.['aclWriteClaim.requestId'] && storedDoc.aclWriteClaim?.requestId !== filter['aclWriteClaim.requestId']) {
                return null;
            }
            if (filter?.['aclWriteClaim.capability'] && storedDoc.aclWriteClaim?.capability !== filter['aclWriteClaim.capability']) {
                return null;
            }
            if (filter?.['aclWriteClaim.state'] && storedDoc.aclWriteClaim?.state !== filter['aclWriteClaim.state']) {
                return null;
            }
            return structuredClone(storedDoc);
        },
        async findOneAndUpdate(filter: any, update: any) {
            if (!storedDoc) return null;
            if (filter?.docType !== undefined && filter.docType !== 10) return null;
            if (filter?.aclWriteClaim?.$exists === false && storedDoc.aclWriteClaim !== undefined) return null;
            if (filter?.['aclWriteClaim.requestId'] && storedDoc.aclWriteClaim?.requestId !== filter['aclWriteClaim.requestId']) {
                return null;
            }
            if (filter?.['aclWriteClaim.state'] && storedDoc.aclWriteClaim?.state !== filter['aclWriteClaim.state']) {
                return null;
            }
            if (filter?.structureRevision !== undefined && storedDoc.structureRevision !== filter.structureRevision) {
                return null;
            }
            if (update.$set) {
                savedPatches.push(structuredClone(update.$set));
                for (const [k, v] of Object.entries(update.$set)) storedDoc[k] = structuredClone(v);
            }
            if (update.$unset) {
                for (const k of Object.keys(update.$unset)) delete storedDoc[k];
            }
            if (update.$inc) {
                for (const [k, d] of Object.entries(update.$inc)) storedDoc[k] = (Number(storedDoc[k]) || 0) + Number(d);
            }
            return structuredClone(storedDoc);
        },
        async updateOne(filter: any, update: any) {
            if (!storedDoc || (filter?.docType !== undefined && filter.docType !== 10)) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (filter?.['aclWriteClaim.requestId'] && storedDoc.aclWriteClaim?.requestId !== filter['aclWriteClaim.requestId']) {
                return { matchedCount: 0, modifiedCount: 0 };
            }
            if (update?.$set) {
                for (const [k, v] of Object.entries(update.$set)) storedDoc[k] = structuredClone(v);
            }
            if (update?.$unset) {
                for (const k of Object.keys(update.$unset)) delete storedDoc[k];
            }
            if (update?.$inc) {
                for (const [k, d] of Object.entries(update.$inc)) storedDoc[k] = (Number(storedDoc[k]) || 0) + Number(d);
            }
            return { matchedCount: 1, modifiedCount: 1 };
        },
        find() {
            return { toArray: async () => [] };
        },
    };
    const docStub = {
        TYPE_PROBLEM: 10,
        TYPE_CONTEST: 30,
        coll: docColl,
        async get() {
            return storedDoc ? structuredClone(storedDoc) : null;
        },
        getMulti() {
            const chain = {
                project: () => chain,
                toArray: async () => [],
            };
            return chain;
        },
    };
    const genericStub = new Proxy(
        {},
        {
            get(_target, key) {
                if (key === '__esModule') return false;
                return () => undefined;
            },
        },
    );

    let RealProblemModel: any;
    const origLoad3 = Module._load;
    Module._load = function patchedLoad3(request: string, parent: NodeModule, isMain: boolean) {
        if (request === '../service/bus' || request === './bus') {
            return { __esModule: true, default: { parallel: async () => {}, on() {}, emit() {} }, parallelAllSettled: async () => [] };
        }
        if (request === '../service/db' || request === './db') {
            return { __esModule: true, default: { collection: () => docColl }, collection: () => docColl };
        }
        if (
            (parent?.filename === accessPath ||
                parent?.filename === problemModelPath ||
                parent?.filename === lifecyclePath ||
                parent?.filename === codeEvalLifecyclePath) &&
            request === './document'
        ) {
            return docStub;
        }
        if (
            (parent?.filename === accessPath || parent?.filename === problemModelPath) &&
            request === './problem-pid-namespace'
        ) {
            return {
                resolveProblemPidNamespaceId: (pdoc: any) => pdoc.pidNamespaceId || 'builtin:self',
                pidNamespaceCapabilityForProblem: () => null,
                hasPidNamespaceAuthor: () => false,
                hasPidNamespaceManager: () => false,
                hasPidNamespaceEditAll: () => false,
                withLivePidNamespaceGrant: async (_claim: any, work: any) => work(),
            };
        }
        if (parent?.filename === problemModelPath) {
            if (
                request === './problem-access' ||
                request === './problem-lifecycle' ||
                request === './code-evaluation-lifecycle' ||
                request === './structured-problem-metadata' ||
                request === './managed-problem-patch' ||
                request === './builtin' ||
                request === '../lib/problem-config' ||
                request === '../lib/problem-testdata-files' ||
                request === '../lib/testdataConfig' ||
                request === '../error'
            ) {
                return origLoad3.call(this, request, parent, isMain);
            }
            if (request === './storage') {
                return {
                    __esModule: true,
                    default: {
                        async put(target: string, value: unknown) {
                            const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
                            storageMap.set(target, buf);
                        },
                        async getMeta(target: string) {
                            const buf = storageMap.get(target);
                            if (!buf) return null;
                            return { size: buf.length, lastModified: new Date('2026-07-19T00:00:00.000Z'), etag: target };
                        },
                        async rename(source: string, target: string) {
                            const buf = storageMap.get(source);
                            if (buf) {
                                storageMap.delete(source);
                                storageMap.set(target, buf);
                            }
                        },
                        async del(targets: string | string[]) {
                            for (const t of Array.isArray(targets) ? targets : [targets]) storageMap.delete(t);
                        },
                    },
                };
            }
            if (request === '../lib/problem-testdata-upload') {
                return {
                    readProblemTestdataConfig: async () => ({ content: Buffer.from('') }),
                    normalizeProblemTestdataUpload: async (_name: string, val: unknown) => val,
                };
            }
            if (request === './oplog') return { add: async () => undefined };
            if (request === './domain') return { get: async () => ({ namespaces: {} }) };
            if (request === '../lib/set-points-sync') return { syncUnstartedSetRawMaxForProblem: async () => undefined };
            if (request === '../model/setting' || request === './setting') {
                return {
                    langs: { 'cc.cc17o2': { display: 'C++17', hidden: false, disabled: false, remote: false } },
                    SETTINGS_BY_KEY: { codeLang: { range: { 'cc.cc17o2': 'C++17' } } },
                };
            }
            if (request.startsWith('.')) return genericStub;
        }
        if (parent?.filename === codeEvalLifecyclePath && (request === './setting' || request === '../model/setting')) {
            return {
                langs: { 'cc.cc17o2': { display: 'C++17', hidden: false, disabled: false, remote: false } },
                SETTINGS_BY_KEY: { codeLang: { range: { 'cc.cc17o2': 'C++17' } } },
            };
        }
        if (parent?.filename === accessPath && request === './oplog') {
            return { add: async () => undefined };
        }
        return origLoad3.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[accessPath];
        delete require.cache[lifecyclePath];
        delete require.cache[codeEvalLifecyclePath];
        delete require.cache[structuredMetaPath];
        delete require.cache[problemModelPath];
        RealProblemModel = require(problemModelPath).default;
    } finally {
        Module._load = origLoad3;
    }

    function makeCompiledFunctionDoc() {
        return {
            domainId: 'system',
            docType: 10,
            docId: 300,
            pid: 'P5300',
            owner: 1,
            maintainer: [],
            title: 'Add Two Numbers',
            content: 'Original statement',
            tag: [],
            hidden: true,
            difficulty: 2,
            problemKind: 'function',
            codeEvaluationStatus: 'ready',
            structureRevision: 4,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            data: [
                { _id: '1.in', name: '1.in', size: 10 },
                { _id: '1.out', name: '1.out', size: 10 },
                { _id: '2.in', name: '2.in', size: 10 },
                { _id: '2.out', name: '2.out', size: 10 },
            ],
            config: {
                type: 'function',
                score: 100,
                langs: ['cc.cc17o2'],
                template: {
                    lang: 'cc.cc17o2',
                    source: 'int add(int a, int b) {\n    return a + b;\n}',
                    sourceHash: 'hash',
                    publicRanges: [{ startLine: 0, endLine: 1 }],
                    regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                },
                cases: [{ input: '1.in', output: '1.out' }],
            },
        };
    }

    function setPermitsAcl(caps: string[]) {
        (global as any).Hydro.model.permits = {
            async prepareProblemWriteClaim() {
                return undefined;
            },
            async loadAclForUser() {
                return {
                    permitPids: new Set([300]),
                    authoredPids: new Set<number>(),
                    maintainedPids: new Set<number>(),
                    dataContributionPids: new Set<number>(),
                    tagContributionPids: new Set<number>(),
                    problemCapabilitiesByPid: new Map([[300, new Set(caps)]]),
                    fencedPids: new Set<number>(),
                    ownsLegacyProblems: false,
                };
            },
        };
    }

    beforeEach(() => {
        savedPatches.length = 0;
        storageMap.clear();
        storedDoc = makeCompiledFunctionDoc();
        (global as any).Hydro.model.pidNamespaces = {
            async loadAclForUser() {
                return {
                    authorNamespaceIds: new Set<string>(),
                    managerNamespaceIds: new Set<string>(),
                    editAllNamespaceIds: new Set<string>(),
                };
            },
        };
    });

    it('Fix 2: rejects config.cases tampering by pure edit_statement collaborator while allowing statement/template edits with unchanged cases', async () => {
        const stmtCaps = ['view_statement', 'edit_statement'];
        setPermitsAcl(stmtCaps);
        const stmtUser = makeUser({
            _id: 42,
            _permitPids: new Set([300]),
            _problemCapabilitiesByPid: new Map([[300, new Set(stmtCaps)]]),
        });

        // Tampering with cases is rejected with PermissionError before committing config
        const tamperErr = await captureError(() =>
            RealProblemModel.saveStructuredProblem({
                domainId: 'system',
                pid: 300,
                actor: 42,
                user: stmtUser,
                expectedStructureRevision: 4,
                problemKind: 'function',
                content: 'Updated statement',
                config: {
                    main: {
                        mode: 'function',
                        lang: 'cc.cc17o2',
                        source: 'int add(int a, int b) {\n    return a + b;\n}',
                        publicRanges: [{ startLine: 0, endLine: 1 }],
                        regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                        cases: [
                            { input: '1.in', output: '1.out' },
                            { input: '2.in', output: '2.out' },
                        ],
                    },
                },
            }),
        );
        expect(tamperErr?.name).to.equal('PermissionError');
        expect(storedDoc.config.cases).to.deep.equal([{ input: '1.in', output: '1.out' }]);
        expect(storedDoc.structureRevision).to.equal(4);

        // Saving statement & template with identical cases succeeds
        const ok = await RealProblemModel.saveStructuredProblem({
            domainId: 'system',
            pid: 300,
            actor: 42,
            user: stmtUser,
            expectedStructureRevision: 4,
            problemKind: 'function',
            content: 'Polished statement',
            config: {
                main: {
                    mode: 'function',
                    lang: 'cc.cc17o2',
                    source: 'int add(int a, int b) {\n    return a + b; // ok\n}',
                    publicRanges: [{ startLine: 0, endLine: 1 }],
                    regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                    cases: [{ input: '1.in', output: '1.out' }],
                },
            },
        });
        expect(ok.content).to.equal('Polished statement');
        expect(ok.config.cases).to.deep.equal([{ input: '1.in', output: '1.out' }]);
    });

    it('Fix 2 + Fix 3 end-to-end: edit_statement + edit_metadata_tags non-maintainer can save metadata + statement/template on structured code problem, still cannot alter cases', async () => {
        const comboCaps = ['view_statement', 'edit_statement', 'edit_metadata_tags'];
        setPermitsAcl(comboCaps);
        const comboUser = makeUser({
            _id: 42,
            _permitPids: new Set([300]),
            _problemCapabilitiesByPid: new Map([[300, new Set(comboCaps)]]),
        });

        // Metadata + statement + template with unchanged cases succeeds under capability='metadata' (!narrowMetadataOnly)
        const saved = await RealProblemModel.saveStructuredProblem({
            domainId: 'system',
            pid: 300,
            actor: 42,
            user: comboUser,
            expectedStructureRevision: 4,
            problemKind: 'function',
            content: 'Revised statement with new title',
            metadata: { title: 'Add Two Numbers v2', difficulty: 3 },
            config: {
                main: {
                    mode: 'function',
                    lang: 'cc.cc17o2',
                    source: 'int add(int a, int b) {\n    return a + b; // v2\n}',
                    publicRanges: [{ startLine: 0, endLine: 1 }],
                    regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                    cases: [{ input: '1.in', output: '1.out' }],
                },
            },
        });
        expect(saved.title).to.equal('Add Two Numbers v2');
        expect(saved.difficulty).to.equal(3);
        expect(saved.content).to.equal('Revised statement with new title');

        // Still blocked from tampering with cases without edit_data
        const nextRev = Number(storedDoc.structureRevision);
        const tamperErr = await captureError(() =>
            RealProblemModel.saveStructuredProblem({
                domainId: 'system',
                pid: 300,
                actor: 42,
                user: comboUser,
                expectedStructureRevision: nextRev,
                problemKind: 'function',
                content: 'Revised statement v3',
                metadata: { title: 'Add Two Numbers v3' },
                config: {
                    main: {
                        mode: 'function',
                        lang: 'cc.cc17o2',
                        source: 'int add(int a, int b) {\n    return a + b; // v2\n}',
                        publicRanges: [{ startLine: 0, endLine: 1 }],
                        regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                        cases: [{ input: '2.in', output: '2.out' }],
                    },
                },
            }),
        );
        expect(tamperErr?.name).to.equal('PermissionError');

        // Legacy owner (authorized via before.owner projected in editAuthorizedWithSnapshot) CAN update cases
        const ownerUser = makeUser({ _id: 1 });
        (global as any).Hydro.model.permits = {
            async prepareProblemWriteClaim() {
                return undefined;
            },
            async loadAclForUser() {
                return {
                    permitPids: new Set<number>(),
                    authoredPids: new Set<number>(),
                    maintainedPids: new Set<number>(),
                    dataContributionPids: new Set<number>(),
                    tagContributionPids: new Set<number>(),
                    problemCapabilitiesByPid: new Map(),
                    fencedPids: new Set<number>(),
                    ownsLegacyProblems: true,
                };
            },
        };
        const ownerSaved = await RealProblemModel.saveStructuredProblem({
            domainId: 'system',
            pid: 300,
            actor: 1,
            user: ownerUser,
            expectedStructureRevision: nextRev,
            problemKind: 'function',
            content: 'Owner updated cases',
            config: {
                main: {
                    mode: 'function',
                    lang: 'cc.cc17o2',
                    source: 'int add(int a, int b) {\n    return a + b; // v2\n}',
                    publicRanges: [{ startLine: 0, endLine: 1 }],
                    regions: [{ id: 'r_1234567890abcdef', startLine: 1, endLine: 2 }],
                    cases: [
                        { input: '1.in', output: '1.out' },
                        { input: '2.in', output: '2.out' },
                    ],
                },
            },
        });
        expect(ownerSaved.config.cases).to.deep.equal([
            { input: '1.in', output: '1.out' },
            { input: '2.in', output: '2.out' },
        ]);
    });

    it('allows active content write claim for additional_file add/rename/del while still rejecting testdata with content capability', async () => {
        storedDoc.problemKind = 'programming';
        delete storedDoc.config;
        delete storedDoc.codeEvaluationStatus;
        storedDoc.authoringMode = 'managed';
        storedDoc.managedAuthoring = { workingTitle: 'W', selectedMindmapNodeIds: [], metadataStatus: 'draft' };
        storedDoc.additional_file = [];

        const uploadClaim = {
            domainId: 'system',
            pid: 300,
            actor: 42,
            operation: 'files-upload',
            capability: 'content',
            state: 'active',
            requestId: 'content-add-file',
        };
        storedDoc.aclWriteClaim = { ...uploadClaim };
        await RealProblemModel.addAdditionalFileWithClaim(uploadClaim, 'sample.txt', Buffer.from('hello'), 42);
        expect(storedDoc.additional_file.map((f: any) => f.name)).to.deep.equal(['sample.txt']);

        const renameClaim = { ...uploadClaim, operation: 'files-rename', requestId: 'content-rename-file' };
        storedDoc.aclWriteClaim = { ...renameClaim };
        await RealProblemModel.renameAdditionalFileWithClaim(renameClaim, 'sample.txt', 'renamed.txt', 42);
        expect(storedDoc.additional_file.map((f: any) => f.name)).to.deep.equal(['renamed.txt']);

        const delClaim = { ...uploadClaim, operation: 'files-delete', requestId: 'content-del-file' };
        storedDoc.aclWriteClaim = { ...delClaim };
        await RealProblemModel.delAdditionalFileWithClaim(delClaim, 'renamed.txt', 42);
        expect(storedDoc.additional_file).to.deep.equal([]);

        storedDoc.aclWriteClaim = { ...uploadClaim };
        const testdataErr = await captureError(() =>
            RealProblemModel.addTestdataWithClaim(uploadClaim, '3.in', Buffer.from('1'), 42),
        );
        expect(testdataErr).to.be.instanceOf(Error);
    });
});
