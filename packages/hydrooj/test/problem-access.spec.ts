import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { expect } from 'chai';
import { after, beforeEach, describe, it } from 'node:test';
import { lookupErrorMessageTranslation, resolveErrorTransport } from '@hydrooj/framework';

const Module = require('module');
(global as any).Hydro ||= { model: {} };
const documentPath = require.resolve('../src/model/document.ts');
const accessPath = require.resolve('../src/model/problem-access.ts');
const previousDocumentCache = require.cache[documentPath];
const originalLoad = Module._load;
const realUtils = require('@hydrooj/utils');
const loggerErrorCalls: any[][] = [];
const loggerWarnCalls: any[][] = [];
const managedMindmapMaterializations: string[][] = [];
const knowledgeMapId = '507f1f77bcf86cd799439010';
const managedAuthoringPath = require.resolve('../src/model/managed-problem-authoring.ts');
const previousManagedAuthoringCache = require.cache[managedAuthoringPath];
const sourceTemplatesPath = require.resolve('../src/model/problem-source-template.ts');
const previousSourceTemplatesCache = require.cache[sourceTemplatesPath];
require.cache[sourceTemplatesPath] = {
    id: sourceTemplatesPath,
    filename: sourceTemplatesPath,
    loaded: true,
    exports: { listManagedSourceTemplates: async () => require('../src/model/managed-problem-source').MANAGED_SOURCE_TEMPLATES },
} as NodeModule;
const managedAuthoringExports = {
    validateManagedTrainingPlacement: async (domainId: string, template: string, placement: { trainingId: string; chapterId: number } | null) => {
        if (!placement) return undefined;
        if (domainId !== 'system' || template !== 'self' || placement.chapterId !== 40) throw new Error('chapter missing');
        return placement;
    },
    materializeKnowledgeMindmapTags: async (input: unknown, options: { knowledgeMapId: unknown }) => {
        const nodeIds = Array.isArray(input) ? input : [];
        const tags = nodeIds.map(String).flatMap((nodeId) => (nodeId === 'node-new' ? ['动态规划'] : nodeId === 'node-old' ? ['计算几何'] : []));
        return { mapId: options.knowledgeMapId, nodeIds, tags };
    },
    canonicalizeManagedDraftMindmapPatch: async (current: any, $set: any) => {
        if (current.authoringMode !== 'managed' || !Object.hasOwn($set, 'managedAuthoring')) return null;
        const ids = $set.managedAuthoring?.selectedMindmapNodeIds;
        if (!Array.isArray(ids) || ids.map(String).includes('stale-node')) {
            const error = new Error('stale managed mindmap node');
            error.name = 'ValidationError';
            throw error;
        }
        const canonical = ids.map(String);
        managedMindmapMaterializations.push(canonical);
        $set.managedAuthoring = { ...$set.managedAuthoring, selectedMindmapNodeIds: canonical };
        return canonical;
    },
};
const pidNamespaceExports = {
    async loadPidNamespaceAclForUser(domainId: string, uid: number) {
        return (global as any).Hydro.model.pidNamespaces.loadAclForUser(domainId, uid);
    },
    pidNamespaceCapabilityForProblem(user: any, problemDoc: any, capability: string) {
        if (user._pidNamespaceEditAllIds?.has(problemDoc.pidNamespaceId) && ['content', 'metadata', 'data', 'tag'].includes(capability)) {
            return 'editAll';
        }
        if (
            user._pidNamespaceManagerIds?.has(problemDoc.pidNamespaceId) &&
            problemDoc.authoringMode === 'managed' &&
            problemDoc.hidden === true &&
            !problemDoc.archivedAt &&
            ['draft', 'confirmed'].includes(problemDoc.managedAuthoring?.metadataStatus) &&
            ['metadata', 'tag', 'publish'].includes(capability)
        ) {
            return 'manager';
        }
        return null;
    },
    async withPidNamespaceBoundary(_domainId: string, _namespaceId: string, work: () => Promise<unknown>) {
        return work();
    },
};
require.cache[managedAuthoringPath] = {
    id: managedAuthoringPath,
    filename: managedAuthoringPath,
    loaded: true,
    exports: managedAuthoringExports,
} as NodeModule;

after(() => {
    if (previousManagedAuthoringCache) require.cache[managedAuthoringPath] = previousManagedAuthoringCache;
    else delete require.cache[managedAuthoringPath];
    if (previousSourceTemplatesCache) require.cache[sourceTemplatesPath] = previousSourceTemplatesCache;
    else delete require.cache[sourceTemplatesPath];
});

const TYPE_PROBLEM = 10;
const TYPE_CONTEST = 30;
const TYPE_TRAINING = 40;
const countCalls: Array<{ domainId: string; docType: number; query: unknown }> = [];
const selectionReadCalls: Array<{ filter: any; options: any }> = [];
const containerFindCalls: Array<{ filter: any; options: any }> = [];
const findOneCalls: Array<{ filter: any; options: any }> = [];
const guardedUpdateCalls: Array<{ filter: any; update: any }> = [];
const updateCalls: Array<{ filter: any; update: any }> = [];
let containerDocs: any[] = [];
let countResult = 0;
let selectionNotReady: any = null;
let liveProblem: any = null;
let failNextUpdateAfterApply = false;
let beforeFindOneAndUpdate: (() => void) | null = null;

function matchesGuardedFilter(doc: any, filter: any): boolean {
    if (!doc || doc.domainId !== filter.domainId || doc.docType !== filter.docType
        || (filter.docId?.$in ? !filter.docId.$in.includes(doc.docId) : doc.docId !== filter.docId)) {
        return false;
    }
    const revision = filter.aclMutationRevision;
    const actualRevision = doc.aclMutationRevision ?? null;
    if (revision !== undefined && (revision?.$in ? !revision.$in.includes(actualRevision) : actualRevision !== revision)) return false;
    const lockedUid = filter['aclMutationLocks.uid']?.$ne;
    if (lockedUid !== undefined && doc.aclMutationLocks?.some((lock: any) => lock.uid === lockedUid)) return false;
    if (filter['aclMutationLocks.0']?.$exists === false && doc.aclMutationLocks?.length) return false;
    if (filter.aclWriteClaim?.$exists === false && doc.aclWriteClaim !== undefined) return false;
    for (const key of [
        'aclWriteClaim.requestId',
        'aclWriteClaim.actor',
        'aclWriteClaim.operation',
        'aclWriteClaim.capability',
        'aclWriteClaim.state',
        'aclWriteClaim.managedAuthorDraftOnly',
    ]) {
        if (filter[key] !== undefined && doc.aclWriteClaim?.[key.split('.')[1]] !== filter[key]) return false;
    }
    if (filter.authoringMode !== undefined && doc.authoringMode !== filter.authoringMode) return false;
    if (filter.hidden !== undefined && doc.hidden !== filter.hidden) return false;
    if (filter.managedAuthoring !== undefined && !isDeepStrictEqual(doc.managedAuthoring, filter.managedAuthoring)) return false;
    if (
        filter['managedAuthoring.metadataStatus'] !== undefined &&
        doc.managedAuthoring?.metadataStatus !== filter['managedAuthoring.metadataStatus']
    ) {
        return false;
    }
    if (filter.structureRevision !== undefined) {
        if (filter.structureRevision?.$exists !== undefined) {
            if (Object.hasOwn(doc, 'structureRevision') !== filter.structureRevision.$exists) return false;
        } else if (doc.structureRevision !== filter.structureRevision) return false;
    }
    if (Object.hasOwn(filter, 'data') && !matchesDataCondition(doc, filter.data)) return false;
    if (filter.$and?.some((term: any) => Object.hasOwn(term, 'data') && !matchesDataCondition(doc, term.data))) return false;
    if (filter.$expr?.$eq) {
        const [left, right] = filter.$expr.$eq;
        if (left !== '$data' || !Object.hasOwn(right, '$literal') || !isDeepStrictEqual(doc.data, right.$literal)) return false;
    }
    if (filter.tag !== undefined && !isDeepStrictEqual(doc.tag, filter.tag)) return false;
    if (filter.structureLockedAt?.$exists === false && doc.structureLockedAt !== undefined) return false;
    if (filter.maintainer !== undefined && !doc.maintainer?.includes(filter.maintainer)) return false;
    if (
        filter.$or &&
        !filter.$or.some(
            (term: any) =>
                (term.owner !== undefined && doc.owner === term.owner) ||
                (term.maintainer !== undefined && doc.maintainer?.includes(term.maintainer)),
        )
    ) {
        return false;
    }
    return true;
}

function matchesDataCondition(doc: any, condition: any): boolean {
    const present = Object.hasOwn(doc, 'data');
    if (condition === null) {
        return !present || doc.data === null || (Array.isArray(doc.data) && doc.data.includes(null));
    }
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
        return isDeepStrictEqual(doc.data, condition);
    }
    if (condition.$exists !== undefined && present !== condition.$exists) return false;
    if (condition.$not?.$type === 'array' && Array.isArray(doc.data)) return false;
    if (condition.$in && !condition.$in.some((value: unknown) => isDeepStrictEqual(doc.data ?? null, value))) return false;
    if (Object.hasOwn(condition, '$eq') && !isDeepStrictEqual(doc.data, condition.$eq)) return false;
    return true;
}

function setPath(target: any, key: string, value: unknown) {
    const parts = key.split('.');
    const last = parts.pop();
    let cursor = target;
    for (const part of parts) cursor = cursor[part] ||= {};
    cursor[last] = value;
}

function unsetPath(target: any, key: string) {
    const parts = key.split('.');
    const last = parts.pop();
    let cursor = target;
    for (const part of parts) {
        cursor = cursor?.[part];
        if (!cursor) return;
    }
    delete cursor[last];
}

function applyUpdate(target: any, update: any) {
    for (const [key, value] of Object.entries(update.$set || {})) setPath(target, key, value);
    for (const key of Object.keys(update.$unset || {})) unsetPath(target, key);
    for (const [key, value] of Object.entries(update.$inc || {})) {
        setPath(target, key, (target[key] || 0) + Number(value));
    }
}

function matchesContainerFilter(doc: any, filter: any): boolean {
    if (!filter || typeof filter !== 'object') return false;
    const rest = { ...filter };
    delete rest.$or;
    if (rest.domainId !== undefined && doc.domainId !== rest.domainId) return false;
    if (rest.docType !== undefined && doc.docType !== rest.docType) return false;
    if (rest.kind !== undefined && doc.kind !== rest.kind) return false;
    if (rest.owner !== undefined && doc.owner !== rest.owner) return false;
    if (rest.maintainer !== undefined && !(doc.maintainer || []).includes(rest.maintainer)) return false;
    if (rest.rule === 'homework' && doc.rule !== 'homework') return false;
    if (rest.rule && typeof rest.rule === 'object' && rest.rule.$ne === 'homework' && doc.rule === 'homework') return false;
    if (rest.docId?.$in && !rest.docId.$in.some((id: unknown) => String(id) === String(doc.docId))) return false;
    if (rest.pids !== undefined) {
        const pids = doc.pids;
        if (Array.isArray(pids) ? !pids.includes(rest.pids) : pids !== rest.pids) return false;
    }
    if (rest['dag.pids'] !== undefined) {
        const target = rest['dag.pids'];
        const matches = Array.isArray(doc.dag) && doc.dag.some((node: any) => Array.isArray(node?.pids) && node.pids.includes(target));
        if (!matches) return false;
    }
    if (rest['dag.sections.pids'] !== undefined) {
        const target = rest['dag.sections.pids'];
        const matches =
            Array.isArray(doc.dag) &&
            doc.dag.some(
                (node: any) =>
                    Array.isArray(node?.sections) &&
                    node.sections.some((sec: any) => Array.isArray(sec?.pids) && sec.pids.includes(target)),
            );
        if (!matches) return false;
    }
    if (rest['dag.problemSetId']?.$in) {
        const wanted = rest['dag.problemSetId'].$in.map(String);
        const matches = Array.isArray(doc.dag) && doc.dag.some((node: any) => node?.problemSetId != null && wanted.includes(String(node.problemSetId)));
        if (!matches) return false;
    }
    if (!filter.$or) return true;
    return filter.$or.some((term: any) => matchesContainerFilter(doc, term));
}

function assertNoProjectionPathCollision(projection: Record<string, unknown> | undefined) {
    const paths = Object.keys(projection || {});
    for (const path of paths) {
        const segments = path.split('.');
        for (let index = 1; index < segments.length; index++) {
            const parent = segments.slice(0, index).join('.');
            if (Object.hasOwn(projection || {}, parent)) throw new Error(`Path collision at ${parent}`);
        }
    }
}

require.cache[documentPath] = {
    id: documentPath,
    filename: documentPath,
    loaded: true,
    exports: {
        TYPE_PROBLEM,
        TYPE_CONTEST,
        TYPE_TRAINING,
        getMulti(domainId: string, docType: number, filter: any, projection: string[]) {
            return { toArray: async () => {
                const doc = liveProblem;
                if (!doc || doc.domainId !== domainId || doc.docType !== docType) return [];
                const matches = filter.$or
                    ? filter.$or.some((term: any) => matchesGuardedFilter(doc, term))
                    : filter.docId.$in.includes(doc.docId);
                return matches ? [Object.fromEntries(projection.filter((field) => Object.hasOwn(doc, field)).map((field) => [field, doc[field]]))] : [];
            } };
        },
        coll: {
            async findOneAndUpdate(filter: any, update: any) {
                guardedUpdateCalls.push({ filter: structuredClone(filter), update: structuredClone(update) });
                beforeFindOneAndUpdate?.();
                beforeFindOneAndUpdate = null;
                if (!matchesGuardedFilter(liveProblem, filter)) return null;
                applyUpdate(liveProblem, update);
                return structuredClone(liveProblem);
            },
            async updateOne(filter: any, update: any) {
                updateCalls.push({ filter: structuredClone(filter), update: structuredClone(update) });
                if (!matchesGuardedFilter(liveProblem, filter)) return { matchedCount: 0 };
                applyUpdate(liveProblem, update);
                if (failNextUpdateAfterApply) {
                    failNextUpdateAfterApply = false;
                    throw new Error('injected update response loss');
                }
                return { matchedCount: 1 };
            },
            find(filter: any, options?: any) {
                if (filter?.docType === TYPE_PROBLEM) {
                    selectionReadCalls.push({ filter: structuredClone(filter), options: structuredClone(options) });
                } else {
                    assertNoProjectionPathCollision(options?.projection);
                    containerFindCalls.push({ filter: structuredClone(filter), options: structuredClone(options) });
                }
                const cursor = {
                    project() {
                        return cursor;
                    },
                    async toArray() {
                        if (filter?.docType === TYPE_PROBLEM) {
                            return selectionNotReady ? [structuredClone(selectionNotReady)] : [];
                        }
                        return containerDocs.filter((doc) => matchesContainerFilter(doc, filter)).map((doc) => structuredClone(doc));
                    },
                };
                return cursor;
            },
            async findOne(filter: any, options?: any) {
                findOneCalls.push({ filter: structuredClone(filter), options: structuredClone(options) });
                assertNoProjectionPathCollision(options?.projection);
                return matchesGuardedFilter(liveProblem, filter) ? structuredClone(liveProblem) : null;
            },
        },
        async count(domainId: string, docType: number, query: unknown) {
            countCalls.push({ domainId, docType, query });
            return countResult;
        },
    },
} as NodeModule;

let access: typeof import('../src/model/problem-access');
let references: typeof import('../src/handler/problem-reference');
try {
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === '@hydrooj/utils') {
            return {
                ...realUtils,
                Logger: class TestLogger {
                    info() {}

                    error(...args: any[]) {
                        loggerErrorCalls.push(args);
                    }

                    warn(...args: any[]) {
                        loggerWarnCalls.push(args);
                    }
                },
            };
        }
        if (request === './managed-problem-authoring') {
            return managedAuthoringExports;
        }
        if (request === './problem-pid-namespace') {
            return pidNamespaceExports;
        }
        if (request === '../model/problem' && parent?.filename.endsWith('/handler/problem-reference.ts')) return { PROJECTION_LIST: [] };
        return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[accessPath];
    access = require(accessPath);
    references = require('../src/handler/problem-reference.ts');
} finally {
    Module._load = originalLoad;
    if (previousDocumentCache) require.cache[documentPath] = previousDocumentCache;
    else delete require.cache[documentPath];
}

const {
    assertProblemAclDomain,
    assertProblemBankSelection,
    buildProblemBankScope,
    buildProblemContainerSelectionScope,
    canArchiveProblem,
    canAuthorProblem,
    canAssignManagedAuthor,
    canBrowseProblemBank,
    canCreateAllProblemKinds,
    canCreateManagedProgrammingDraft,
    canCloneProblem,
    canDeleteProblem,
    canEditManagedFormalTitle,
    canEditProblemContent,
    canEditProblemData,
    canEditProblemMetadata,
    canEditProblemTags,
    canManageProblemCollaborators,
    canManageProblemContributions,
    canManageProblemMaintainers,
    canMaintainProblem,
    canOpenProblemWorkspace,
    canPublishProblem,
    canSubmitProblem,
    canImportProblems,
    canUseProblemWriteCapability,
    canViewProblem,
    canViewAllContestProblems,
    isProblemBankAdmin,
    problemViewReadFace,
    problemWriteCapabilityAllows,
    readContextViewableProblem,
    readContextViewableProblems,
    recordDetailConnectionRequiresDirectProblemAccess,
    recordDetailRequiresDirectProblemAccess,
    readStableEditableProblem,
    readStableMaintainableProblem,
    readStableViewableProblem,
    readStableViewableProblems,
    refreshProblemAcl,
    normalizeProblemFileListSnapshot,
} = access;

const { PERM, PRIV } = require('../src/model/builtin.ts');

type UserKind = 'student' | 'creator' | 'draft-creator' | 'hidden-viewer' | 'bank-viewer' | 'admin';

function makeUser(kind: UserKind, overrides: Record<string, unknown> = {}) {
    const perms = new Set<bigint>();
    if (kind === 'creator') perms.add(PERM.PERM_CREATE_PROBLEM);
    if (kind === 'draft-creator') perms.add(PERM.PERM_CREATE_PROGRAMMING_DRAFT);
    if (kind === 'hidden-viewer') perms.add(PERM.PERM_VIEW_PROBLEM_HIDDEN);
    if (kind === 'bank-viewer') perms.add(PERM.PERM_VIEW_PROBLEM_BANK);
    if (kind !== 'student') perms.add(PERM.PERM_VIEW_PROBLEM);
    if (kind === 'student') perms.add(PERM.PERM_VIEW_PROBLEM);
    const extraPerms = Array.isArray(overrides.extraPerms) ? (overrides.extraPerms as bigint[]) : [];
    for (const perm of extraPerms) perms.add(perm);
    const rest = { ...overrides };
    delete rest.extraPerms;
    return {
        _id: 42,
        role: kind === 'admin' ? 'default' : 'root',
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _aclFencedPids: new Set<number>(),
        _ownsLegacyProblems: false,
        _managedContainerPids: new Set<number>(),
        _problemAclDomainId: 'system',
        _problemAclLoaded: true,
        _pidNamespaceAuthorIds: new Set<string>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        _pidNamespaceAclDomainId: 'system',
        _pidNamespaceAclLoaded: true,
        hasPerm: (...wanted: bigint[]) => wanted.some((perm) => perms.has(perm)),
        hasPriv: (...wanted: number[]) => kind === 'admin' && wanted.includes(PRIV.PRIV_EDIT_SYSTEM),
        ...rest,
    } as any;
}

function aclSnapshot({
    permits = [],
    authored = [],
    maintained = [],
    data = [],
    tag = [],
}: {
    permits?: number[];
    authored?: number[];
    maintained?: number[];
    data?: number[];
    tag?: number[];
} = {}) {
    return {
        permitPids: new Set(permits),
        authoredPids: new Set(authored),
        maintainedPids: new Set(maintained),
        dataContributionPids: new Set(data),
        tagContributionPids: new Set(tag),
        fencedPids: new Set<number>(),
        ownsLegacyProblems: false,
    };
}

function pdoc(docId: number, owner = 7, hidden = true, maintainer: number[] = [], domainId = 'system') {
    return { domainId, docId, owner, hidden, maintainer } as any;
}

function managedPdoc(docId: number, owner = 7, hidden = true, maintainer: number[] = [], domainId = 'system') {
    return {
        ...pdoc(docId, owner, hidden, maintainer, domainId),
        authoringMode: 'managed',
        managedAuthoring: { workingTitle: 'working', selectedMindmapNodeIds: ['node-1'], metadataStatus: 'draft' },
    } as any;
}

async function captureFailure(run: () => Promise<unknown>) {
    try {
        await run();
        return null;
    } catch (error) {
        return error as any;
    }
}

function presentSelectionError(error: unknown) {
    return resolveErrorTransport(error, {
        locale: 'zh-CN',
        lookup: lookupErrorMessageTranslation,
        createTraceId: () => 'selection-error-test',
    });
}

beforeEach(() => {
    countCalls.length = 0;
    selectionReadCalls.length = 0;
    containerFindCalls.length = 0;
    containerDocs = [];
    findOneCalls.length = 0;
    guardedUpdateCalls.length = 0;
    updateCalls.length = 0;
    countResult = 0;
    selectionNotReady = null;
    liveProblem = null;
    failNextUpdateAfterApply = false;
    beforeFindOneAndUpdate = null;
    loggerErrorCalls.length = 0;
    loggerWarnCalls.length = 0;
    managedMindmapMaterializations.length = 0;
    (global as any).Hydro.model.permits = {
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

describe('P2.11 problem-bank capability matrix', () => {
    it('recognizes administrators only through PRIV_EDIT_SYSTEM, never role names', () => {
        expect(isProblemBankAdmin(makeUser('admin'))).to.equal(true);
        expect(isProblemBankAdmin(makeUser('student', { role: 'root' }))).to.equal(false);
        expect(isProblemBankAdmin(makeUser('creator', { role: 'admin' }))).to.equal(false);
    });

    it('derives creation capabilities from the canonical upper and narrow permissions', () => {
        const student = makeUser('student');
        const broadCreator = makeUser('creator');
        const managedCreator = makeUser('draft-creator');
        const administrator = makeUser('admin');

        expect(canCreateAllProblemKinds(student)).to.equal(false);
        expect(canCreateManagedProgrammingDraft(student)).to.equal(false);
        expect(canImportProblems(student)).to.equal(false);
        expect(canAssignManagedAuthor(student)).to.equal(false);

        expect(canCreateAllProblemKinds(managedCreator)).to.equal(false);
        expect(canCreateManagedProgrammingDraft(managedCreator)).to.equal(true);
        expect(canImportProblems(managedCreator)).to.equal(false);
        expect(canAssignManagedAuthor(managedCreator)).to.equal(false);

        expect(canCreateAllProblemKinds(broadCreator)).to.equal(true);
        expect(canCreateManagedProgrammingDraft(broadCreator)).to.equal(true);
        expect(canImportProblems(broadCreator)).to.equal(true);
        expect(canAssignManagedAuthor(broadCreator)).to.equal(false);

        expect(canCreateAllProblemKinds(administrator)).to.equal(true);
        expect(canCreateManagedProgrammingDraft(administrator)).to.equal(true);
        expect(canImportProblems(administrator)).to.equal(true);
        expect(canAssignManagedAuthor(administrator)).to.equal(true);

        const bankViewer = makeUser('bank-viewer');
        expect(canCreateAllProblemKinds(bankViewer)).to.equal(false);
        expect(canCreateManagedProgrammingDraft(bankViewer)).to.equal(false);
        expect(canImportProblems(bankViewer)).to.equal(false);
        expect(canAssignManagedAuthor(bankViewer)).to.equal(false);
    });

    it('lets admins, creators, bank viewers, and actual legacy owners with a successfully loaded ACL browse', () => {
        expect(canBrowseProblemBank(makeUser('student'))).to.equal(false);
        expect(canBrowseProblemBank(makeUser('hidden-viewer'))).to.equal(false);
        expect(canBrowseProblemBank(makeUser('bank-viewer'))).to.equal(true);
        expect(canBrowseProblemBank(makeUser('bank-viewer', { _problemAclLoaded: false }))).to.equal(false);
        expect(canBrowseProblemBank(makeUser('student', { _ownsLegacyProblems: true }))).to.equal(true);
        expect(canBrowseProblemBank(makeUser('creator'))).to.equal(true);
        expect(canBrowseProblemBank(makeUser('creator', { _problemAclLoaded: false }))).to.equal(false);
        expect(canBrowseProblemBank(makeUser('admin', { _problemAclLoaded: false }))).to.equal(false);
    });

    it('enumerates the public catalog for browse-only viewers and keeps creator workbenches', () => {
        expect(buildProblemBankScope(makeUser('bank-viewer'))).to.deep.equal({
            $and: [{ hidden: { $ne: true } }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
        expect(buildProblemContainerSelectionScope(makeUser('bank-viewer'))).to.deep.equal({
            $and: [{ hidden: { $ne: true } }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
        expect(
            buildProblemBankScope(
                makeUser('bank-viewer', {
                    _aclFencedPids: new Set([9, 3]),
                }),
            ),
        ).to.deep.equal({
            $and: [{ hidden: { $ne: true } }, { docId: { $nin: [3, 9] } }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
        expect(buildProblemBankScope(makeUser('creator', { extraPerms: [PERM.PERM_VIEW_PROBLEM_BANK] }))).to.deep.equal({
            $and: [{ $and: [{ owner: 42 }, { authoringMode: { $ne: 'managed' } }] }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
    });

    it('enumerates only own legacy problems for an owner without broad create permission', () => {
        const scope = buildProblemBankScope(makeUser('student', { _ownsLegacyProblems: true }));
        expect(scope).to.deep.equal({
            $and: [{ $and: [{ owner: 42 }, { authoringMode: { $ne: 'managed' } }] }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
    });

    it('builds an owner plus active-maintainer Mongo scope and excludes fenced pairs', () => {
        const scope = buildProblemBankScope(
            makeUser('creator', {
                _permitPids: new Set([101, 102, 103]),
                _maintainedPids: new Set([102, 103]),
                _aclFencedPids: new Set([103, 104]),
            }),
        );
        expect(scope).to.deep.equal({
            $and: [
                {
                    $or: [
                        { $and: [{ owner: 42 }, { authoringMode: { $ne: 'managed' } }] },
                        { $and: [{ docId: { $in: [102] } }, { maintainer: 42 }] },
                    ],
                },
                { docId: { $nin: [103, 104] } },
                { 'aclMutationLocks.uid': { $ne: 42 } },
            ],
        });
    });

    it('returns an impossible scope for students and every failed ACL preload', () => {
        expect(buildProblemBankScope(makeUser('student'))).to.deep.equal({ docId: { $in: [] } });
        expect(buildProblemBankScope(makeUser('creator', { _problemAclLoaded: false }))).to.deep.equal({ docId: { $in: [] } });
        expect(buildProblemBankScope(makeUser('admin', { _problemAclLoaded: false }))).to.deep.equal({ docId: { $in: [] } });
    });

    it('excludes an administrator own fenced pair from the otherwise global scope', () => {
        expect(
            buildProblemBankScope(
                makeUser('admin', {
                    _aclFencedPids: new Set([103, 101]),
                }),
            ),
        ).to.deep.equal({
            $and: [{ docId: { $nin: [101, 103] } }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
    });

    it('allows exact owners and active maintainers, not verifier or legacy-maintainer grants', () => {
        const owner = makeUser('creator');
        expect(canMaintainProblem(owner, pdoc(100, owner._id))).to.equal(true);

        const maintainerWithoutCreate = makeUser('student', {
            _maintainedPids: new Set([100]),
        });
        expect(canMaintainProblem(maintainerWithoutCreate, pdoc(100))).to.equal(true);

        const verifier = makeUser('creator', { _permitPids: new Set([100]) });
        expect(canMaintainProblem(verifier, pdoc(100))).to.equal(false);
        expect(canMaintainProblem(makeUser('creator'), pdoc(100, 7, true, [42]))).to.equal(false);
        expect(canMaintainProblem(makeUser('creator'), pdoc(100, 99))).to.equal(false);
    });

    it('denies maintenance on fence or ACL preload failure, including owner and admin pairs', () => {
        expect(canMaintainProblem(makeUser('creator', { _aclFencedPids: new Set([100]) }), pdoc(100, 42))).to.equal(false);
        expect(canMaintainProblem(makeUser('creator', { _problemAclLoaded: false }), pdoc(100, 42))).to.equal(false);
        expect(canMaintainProblem(makeUser('admin', { _aclFencedPids: new Set([100]) }), pdoc(100))).to.equal(false);
        expect(canMaintainProblem(makeUser('admin', { _problemAclLoaded: false }), pdoc(100))).to.equal(false);
    });

    it('never applies current-domain maintenance state to the same pid in another domain', () => {
        const otherDomain = pdoc(100, 42, true, [], 'course-domain');
        expect(
            canMaintainProblem(
                makeUser('creator', {
                    _maintainedPids: new Set([100]),
                }),
                otherDomain,
            ),
        ).to.equal(false);
        expect(canMaintainProblem(makeUser('creator'), otherDomain)).to.equal(false);
        expect(canMaintainProblem(makeUser('admin'), otherDomain)).to.equal(false);
    });
});

describe('P2.13 managed programming authoring matrix', () => {
    it('enumerates only explicitly assigned managed drafts for restricted creators and authors', () => {
        const unassigned = makeUser('draft-creator');
        expect(canBrowseProblemBank(unassigned)).to.equal(true);
        expect(buildProblemBankScope(unassigned)).to.deep.equal({ docId: { $in: [] } });

        const assigned = makeUser('student', {
            _permitPids: new Set([100, 101]),
            _authoredPids: new Set([100, 101]),
            _aclFencedPids: new Set([101]),
        });
        expect(canBrowseProblemBank(assigned)).to.equal(true);
        expect(buildProblemBankScope(assigned)).to.deep.equal({
            $and: [
                { $and: [{ docId: { $in: [100] } }, { authoringMode: 'managed' }] },
                { docId: { $nin: [101] } },
                { 'aclMutationLocks.uid': { $ne: 42 } },
            ],
        });

        const restrictedMaintainer = makeUser('student', {
            _permitPids: new Set([120]),
            _maintainedPids: new Set([120]),
        });
        expect(buildProblemBankScope(restrictedMaintainer)).to.deep.equal({
            $and: [
                {
                    $and: [{ docId: { $in: [120] } }, { maintainer: 42 }, { authoringMode: 'managed' }],
                },
                { 'aclMutationLocks.uid': { $ne: 42 } },
            ],
        });

        const legacyCreator = makeUser('creator');
        expect(buildProblemBankScope(legacyCreator)).to.deep.equal({
            $and: [{ $and: [{ owner: 42 }, { authoringMode: { $ne: 'managed' } }] }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
    });

    it('enforces the seven-identity capability matrix without granting managed owners implicit maintenance', () => {
        const draft = managedPdoc(100, 42, true, [77]);
        const ordinary = makeUser('student');
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        const trustedCreator = makeUser('draft-creator');
        const verifier = makeUser('student', { _permitPids: new Set([100]) });
        const maintainer = makeUser('student', { _permitPids: new Set([100]), _maintainedPids: new Set([100]), _id: 77 });
        const legacyOwner = makeUser('creator');
        const admin = makeUser('admin');

        expect(canMaintainProblem(ordinary, draft)).to.equal(false);
        expect(canMaintainProblem(makeUser('student'), draft)).to.equal(false);
        expect(canEditProblemContent(ordinary, draft)).to.equal(false);
        expect(canViewProblem(ordinary, draft)).to.equal(false);
        expect(canViewProblem(makeUser('hidden-viewer'), draft)).to.equal(false);

        expect(canAuthorProblem(author, draft)).to.equal(true);
        expect(canViewProblem(author, draft)).to.equal(true);
        expect(canSubmitProblem(author, draft)).to.equal(true);
        expect(canEditProblemContent(author, draft)).to.equal(true);
        expect(canEditProblemMetadata(author, draft)).to.equal(true);
        expect(canManageProblemCollaborators(author, draft)).to.equal(true);
        expect(canManageProblemMaintainers(author, draft)).to.equal(false);
        expect(canPublishProblem(author, draft)).to.equal(false);
        expect(canArchiveProblem(author, draft)).to.equal(false);
        expect(canDeleteProblem(author, draft)).to.equal(false);

        expect(canEditProblemContent(trustedCreator, draft)).to.equal(false);
        expect(canEditProblemContent(verifier, draft)).to.equal(false);
        expect(canSubmitProblem(verifier, draft)).to.equal(true);
        expect(canSubmitProblem(verifier, { ...draft, hidden: false })).to.equal(false);
        expect(canSubmitProblem(author, { ...draft, archivedAt: new Date() })).to.equal(false);
        expect(canSubmitProblem(makeUser('student', { _authoredPids: new Set([100]), _problemAclLoaded: false }), draft)).to.equal(false);
        expect(canViewProblem(verifier, draft)).to.equal(true);

        expect(canMaintainProblem(maintainer, draft)).to.equal(true);
        expect(canEditProblemContent(maintainer, draft)).to.equal(true);
        expect(canEditProblemMetadata(maintainer, draft)).to.equal(true);
        expect(canSubmitProblem(maintainer, draft)).to.equal(false);
        expect(canManageProblemCollaborators(maintainer, draft)).to.equal(true);
        expect(canManageProblemMaintainers(maintainer, draft)).to.equal(false);
        expect(canPublishProblem(maintainer, draft)).to.equal(false);
        expect(canArchiveProblem(maintainer, draft)).to.equal(false);
        expect(canDeleteProblem(maintainer, draft)).to.equal(false);

        const confirmed = { ...draft, hidden: false, managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' } };
        expect(canSubmitProblem(author, confirmed)).to.equal(false);
        expect(canSubmitProblem(makeUser('student', { _dataContributionPids: new Set([100]) }), confirmed)).to.equal(true);
        expect(canSubmitProblem(makeUser('student', { _tagContributionPids: new Set([100]) }), confirmed)).to.equal(true);
        expect(
            canSubmitProblem(
                makeUser('student', {
                    hasPerm: (permission: bigint) => permission === PERM.PERM_SUBMIT_PROBLEM,
                }),
                confirmed,
            ),
        ).to.equal(true);
        expect(canEditProblemContent(author, confirmed)).to.equal(true);
        expect(canEditProblemMetadata(author, confirmed)).to.equal(true);
        expect(canEditProblemTags(author, confirmed)).to.equal(true);
        expect(canEditProblemContent(author, { ...draft, hidden: false })).to.equal(false);
        expect(canEditProblemMetadata(author, { ...draft, managedAuthoring: undefined })).to.equal(false);
        expect(canEditProblemContent(maintainer, confirmed)).to.equal(true);
        expect(canEditProblemContent(admin, confirmed)).to.equal(true);
        expect(canEditProblemMetadata(maintainer, confirmed)).to.equal(true);

        const legacy = pdoc(200, legacyOwner._id);
        expect(canEditProblemContent(legacyOwner, legacy)).to.equal(true);
        expect(canEditProblemMetadata(legacyOwner, legacy)).to.equal(true);
        expect(canManageProblemMaintainers(legacyOwner, legacy)).to.equal(true);
        expect(canPublishProblem(legacyOwner, legacy)).to.equal(true);
        expect(canArchiveProblem(legacyOwner, legacy)).to.equal(true);
        expect(canDeleteProblem(legacyOwner, legacy)).to.equal(true);

        expect(canEditProblemContent(admin, draft)).to.equal(true);
        expect(canEditProblemMetadata(admin, draft)).to.equal(true);
        expect(canEditProblemMetadata(makeUser('admin', { _problemAclLoaded: false }), draft)).to.equal(false);
        expect(canEditProblemMetadata(makeUser('admin', { _aclFencedPids: new Set([100]) }), draft)).to.equal(false);
        expect(canManageProblemMaintainers(admin, draft)).to.equal(true);
        expect(canPublishProblem(admin, draft)).to.equal(true);
        expect(canArchiveProblem(admin, draft)).to.equal(true);
        expect(canDeleteProblem(admin, draft)).to.equal(true);
        expect(canCloneProblem(admin, draft)).to.equal(false);
        expect(canCloneProblem(legacyOwner, legacy)).to.equal(false);
        expect(canCloneProblem(legacyOwner, { ...legacy, problemKind: 'single' })).to.equal(true);
    });

    it('lets the assigned author update draft metadata and tags without a maintainer mirror', async () => {
        const acquire = (access as any).acquireProblemWriteClaim;
        const clear = (access as any).clearProblemWriteClaim;
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            content: 'before',
            aclMutationRevision: 2,
            aclMutationLocks: [],
            maintainer: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], authored: [100] });

        const metadataClaim = await acquire(author, structuredClone(liveProblem), 'author-draft-metadata', 'metadata-edit', {
            capability: 'metadata',
        });
        expect(metadataClaim?.capability).to.equal('metadata');
        expect(metadataClaim?.managedAuthorDraftOnly).to.equal(true);
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(guardedUpdateCalls.at(-1)?.filter).to.include({ hidden: true, 'managedAuthoring.metadataStatus': 'draft' });
        expect(await clear(metadataClaim)).to.equal(true);

        const collaborationClaim = await acquire(author, structuredClone(liveProblem), 'author-draft-collaborators', 'permit-grant', {
            capability: 'collaborators',
        });
        expect(collaborationClaim?.capability).to.equal('collaborators');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(await clear(collaborationClaim)).to.equal(true);

        const tagClaim = await acquire(author, structuredClone(liveProblem), 'author-draft-tags', 'programming-tag-normalize', {
            capability: 'tag',
        });
        expect(tagClaim?.capability).to.equal('tag');
        expect(tagClaim?.managedAuthorDraftOnly).to.equal(true);
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(guardedUpdateCalls.at(-1)?.filter).to.include({ hidden: true, 'managedAuthoring.metadataStatus': 'draft' });
        expect(await clear(tagClaim)).to.equal(true);
    });

    it('binds review claims to the manager role even when edit-all is also present', async () => {
        const acquire = (access as any).acquireProblemWriteClaim;
        const clear = (access as any).clearProblemWriteClaim;
        const namespaceId = 'builtin:nowcoder';
        const manager = makeUser('student', {
            _pidNamespaceManagerIds: new Set([namespaceId]),
            _pidNamespaceEditAllIds: new Set([namespaceId]),
        });
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            pidNamespaceId: namespaceId,
            aclMutationRevision: 2,
            aclMutationLocks: [],
            maintainer: [],
        };
        (global as any).Hydro.model.pidNamespaces.loadAclForUser = async () => ({
            authorNamespaceIds: new Set([namespaceId]),
            managerNamespaceIds: new Set([namespaceId]),
            editAllNamespaceIds: new Set([namespaceId]),
        });

        const reviewClaim = await acquire(manager, structuredClone(liveProblem), 'manager-review', 'managed-review-update', {
            capability: 'metadata',
            requiredPidNamespaceGrant: 'manager',
        });
        expect(reviewClaim?.pidNamespaceId).to.equal(namespaceId);
        expect(reviewClaim?.pidNamespaceGrant).to.equal('manager');
        expect(await clear(reviewClaim)).to.equal(true);

        const editAllOnly = makeUser('student', {
            _pidNamespaceEditAllIds: new Set([namespaceId]),
        });
        (global as any).Hydro.model.pidNamespaces.loadAclForUser = async () => ({
            authorNamespaceIds: new Set([namespaceId]),
            managerNamespaceIds: new Set<string>(),
            editAllNamespaceIds: new Set([namespaceId]),
        });
        const denied = await acquire(editAllOnly, structuredClone(liveProblem), 'edit-all-review', 'managed-review-update', {
            capability: 'metadata',
            requiredPidNamespaceGrant: 'manager',
        });
        expect(denied).to.equal(null);
    });

    it('updates pending placement, working title and statement in one guarded revision or leaves all unchanged', async () => {
        liveProblem = {
            ...managedPdoc(100), docType: TYPE_PROBLEM, problemKind: 'programming', structureRevision: 2,
            sourceMeta: { template: 'self' }, aclMutationRevision: 3, aclMutationLocks: [], content: '旧题面',
        };
        const claim = await access.acquireProblemWriteClaim(makeUser('admin'), structuredClone(liveProblem), 'edit-draft', 'metadata-edit', {
            capability: 'publish',
        });
        const commit = (chapterId: number) => access.commitProblemWriteClaimUpdate(
            claim!,
            { content: '新题面', title: '待审核 · 新标题', managedAuthoring: { ...liveProblem.managedAuthoring, workingTitle: '新标题' } },
            {},
            'metadata',
            { expectedStructureRevision: 2, draftPlacement: { trainingId: 'training-1', chapterId } },
        );
        const initialWrites = guardedUpdateCalls.length;
        expect((await captureFailure(() => commit(99)))?.message).to.equal('chapter missing');
        expect(guardedUpdateCalls).to.have.length(initialWrites);
        expect(liveProblem).to.include({ structureRevision: 2, content: '旧题面' });
        await commit(40);
        expect(guardedUpdateCalls).to.have.length(initialWrites + 1);
        expect(liveProblem).to.include({ structureRevision: 3, content: '新题面' });
        expect(liveProblem.managedAuthoring).to.deep.include({
            workingTitle: '新标题', pendingTrainingPlacement: { trainingId: 'training-1', chapterId: 40 },
        });
        expect(await commit(40)).to.equal(null);
        await access.commitProblemWriteClaimUpdate(claim!, {}, {}, 'content', { expectedStructureRevision: 3, draftPlacement: null });
        expect(liveProblem.managedAuthoring).not.to.have.property('pendingTrainingPlacement');
        expect(liveProblem.structureRevision).to.equal(4);
    });

    it('commits an unclassified draft working-title update under the author metadata claim', async () => {
        const acquire = (access as any).acquireProblemWriteClaim;
        const commit = (access as any).commitProblemWriteClaimUpdate;
        const clear = (access as any).clearProblemWriteClaim;
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            title: '待审核 · 旧标题',
            content: '旧题面',
            difficulty: 1,
            managedAuthoring: {
                workingTitle: '旧标题',
                selectedMindmapNodeIds: [],
                metadataStatus: 'draft',
            },
            aclMutationRevision: 2,
            aclMutationLocks: [],
            maintainer: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], authored: [100] });

        const claim = await acquire(author, structuredClone(liveProblem), 'author-empty-draft-metadata', 'metadata-edit', {
            capability: 'metadata',
        });
        const updated = await commit(
            claim,
            {
                content: '新题面',
                html: false,
                title: '待审核 · 新标题',
                difficulty: 2,
                managedAuthoring: {
                    workingTitle: '新标题',
                    selectedMindmapNodeIds: [],
                    metadataStatus: 'draft',
                },
            },
            {},
            'metadata',
        );

        expect(updated).not.to.equal(null);
        expect(liveProblem).to.include({ title: '待审核 · 新标题', content: '新题面', difficulty: 2 });
        expect(liveProblem.managedAuthoring).to.deep.equal({
            workingTitle: '新标题',
            selectedMindmapNodeIds: [],
            metadataStatus: 'draft',
        });
        expect(managedMindmapMaterializations.at(-1)).to.deep.equal([]);
        expect(await clear(claim)).to.equal(true);
    });

    it('lets an active author maintain a published problem without a maintainer mirror while keeping the formal title locked', async () => {
        const acquire = (access as any).acquireProblemWriteClaim;
        const clear = (access as any).clearProblemWriteClaim;
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            content: 'before',
            aclMutationRevision: 2,
            aclMutationLocks: [],
            maintainer: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], authored: [100] });
        const contentClaim = await acquire(author, structuredClone(liveProblem), 'author-content', 'metadata-edit', { capability: 'content' });
        expect(contentClaim?.actor).to.equal(42);
        expect(contentClaim?.capability).to.equal('content');
        expect(contentClaim?.managedAuthorDraftOnly).to.equal(true);
        expect(liveProblem.aclWriteClaim.capability).to.equal('content');
        expect(liveProblem.aclWriteClaim.managedAuthorDraftOnly).to.equal(true);
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('$or');
        expect(guardedUpdateCalls.at(-1)?.filter).to.include({ hidden: true, 'managedAuthoring.metadataStatus': 'draft' });
        const escalation = await captureFailure(() => (access as any).commitProblemWriteClaimUpdate(contentClaim, { hidden: false }, {}, 'publish'));
        expect(escalation).to.be.instanceOf(TypeError);
        expect(liveProblem.hidden).to.equal(true);

        liveProblem.hidden = false;
        liveProblem.managedAuthoring.metadataStatus = 'confirmed';
        const staleAuthorCommit = await captureFailure(() =>
            (access as any).commitProblemWriteClaimUpdate(contentClaim, { content: 'after publish' }, {}, 'content'),
        );
        expect(staleAuthorCommit).to.have.property('name', 'ValidationError');
        expect(liveProblem.content).to.equal('before');
        expect(await clear(contentClaim)).to.equal(true);

        const publishedContentClaim = await acquire(author, structuredClone(liveProblem), 'author-published-content', 'metadata-edit', {
            capability: 'content',
        });
        expect(publishedContentClaim?.capability).to.equal('content');
        expect(publishedContentClaim).not.to.have.property('managedAuthorDraftOnly');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('hidden');
        expect(await (access as any).commitProblemWriteClaimUpdate(publishedContentClaim, { content: 'after publish' }, {}, 'content')).to.not.equal(
            null,
        );
        expect(liveProblem.content).to.equal('after publish');
        expect(await clear(publishedContentClaim)).to.equal(true);

        const publishedDataClaim = await acquire(author, structuredClone(liveProblem), 'author-published-data', 'files-upload', {
            capability: 'data',
        });
        expect(publishedDataClaim?.actor).to.equal(42);
        expect(publishedDataClaim?.capability).to.equal('data');
        expect(publishedDataClaim).not.to.have.property('managedAuthorDraftOnly');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(await clear(publishedDataClaim)).to.equal(true);

        const metadataClaim = await acquire(author, structuredClone(liveProblem), 'author-metadata', 'metadata-edit', { capability: 'metadata' });
        expect(metadataClaim?.capability).to.equal('metadata');
        expect(metadataClaim).not.to.have.property('managedAuthorDraftOnly');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(await (access as any).commitProblemWriteClaimUpdate(metadataClaim, { difficulty: 5 }, {}, 'metadata')).to.not.equal(null);
        expect(liveProblem.difficulty).to.equal(5);
        const forgedTitle = await captureFailure(() =>
            (access as any).commitProblemWriteClaimUpdate(metadataClaim, { title: 'forged formal title' }, {}, 'metadata'),
        );
        expect(forgedTitle).to.have.property('name', 'ValidationError');
        expect(liveProblem.title).not.to.equal('forged formal title');
        expect(await clear(metadataClaim)).to.equal(true);

        const tagClaim = await acquire(author, structuredClone(liveProblem), 'author-published-tag', 'programming-tag-normalize', {
            capability: 'tag',
        });
        expect(tagClaim?.capability).to.equal('tag');
        expect(tagClaim).not.to.have.property('managedAuthorDraftOnly');
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('maintainer');
        expect(await clear(tagClaim)).to.equal(true);
    });

    it('lets only a site administrator correct a confirmed formal title in place', async () => {
        const acquire = (access as any).acquireProblemWriteClaim;
        const clear = (access as any).clearProblemWriteClaim;
        const commit = (access as any).commitProblemWriteClaimUpdate;
        const draft = managedPdoc(100, 7, true, [77]);
        const confirmed = {
            ...draft,
            hidden: false,
            pidNamespaceId: 'ns-pat',
            managedAuthoring: { ...draft.managedAuthoring, metadataStatus: 'confirmed' },
        };
        const admin = makeUser('admin');
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        const maintainer = makeUser('student', { _permitPids: new Set([100]), _maintainedPids: new Set([100]), _id: 77 });
        const manager = makeUser('student', { _pidNamespaceManagerIds: new Set(['ns-pat']) });
        const editAll = makeUser('student', { _pidNamespaceEditAllIds: new Set(['ns-pat']) });

        expect(canEditManagedFormalTitle(admin, confirmed)).to.equal(true);
        expect(canEditManagedFormalTitle(admin, { ...confirmed, hidden: true })).to.equal(true);
        expect(canEditManagedFormalTitle(admin, draft)).to.equal(false);
        expect(canEditManagedFormalTitle(admin, pdoc(200))).to.equal(false);
        expect(canEditManagedFormalTitle(makeUser('admin', { _problemAclLoaded: false }), confirmed)).to.equal(false);
        expect(canEditManagedFormalTitle(makeUser('admin', { _aclFencedPids: new Set([100]) }), confirmed)).to.equal(false);
        for (const user of [author, maintainer, manager, editAll, makeUser('creator')]) {
            expect(canEditManagedFormalTitle(user, confirmed)).to.equal(false);
            expect(canUseProblemWriteCapability(user, confirmed, 'formal-title')).to.equal(false);
        }
        // The namespace manager may publish the hidden problem from review, yet
        // that publish grant never implies an in-place formal-title correction.
        expect(canPublishProblem(manager, { ...confirmed, hidden: true })).to.equal(true);
        expect(canEditManagedFormalTitle(manager, { ...confirmed, hidden: true })).to.equal(false);
        for (const granted of ['maintain', 'content', 'metadata', 'publish'] as const) {
            expect(problemWriteCapabilityAllows(granted, 'formal-title'), granted).to.equal(false);
        }

        liveProblem = {
            ...confirmed,
            docType: TYPE_PROBLEM,
            title: 'Formal title',
            aclMutationRevision: 2,
            aclMutationLocks: [],
        };
        for (const [role, user] of Object.entries({ author, maintainer, manager, editAll })) {
            const denied = await acquire(user, structuredClone(liveProblem), `${role}-formal-title`, 'metadata-edit', { capability: 'formal-title' });
            expect(denied, role).to.equal(null);
        }
        expect(liveProblem.aclWriteClaim).to.equal(undefined);

        const publishClaim = await acquire(admin, structuredClone(liveProblem), 'admin-publish-title', 'metadata-edit', { capability: 'publish' });
        const publishTitle = await captureFailure(() => commit(publishClaim, { title: 'Forged through publish' }, {}, 'publish'));
        expect(publishTitle).to.have.property('name', 'ValidationError');
        expect(liveProblem.title).to.equal('Formal title');
        expect(await clear(publishClaim)).to.equal(true);

        const titleClaim = await acquire(admin, structuredClone(liveProblem), 'admin-formal-title', 'metadata-edit', { capability: 'formal-title' });
        expect(titleClaim?.capability).to.equal('formal-title');
        expect(await commit(titleClaim, { title: 'Corrected formal title', content: 'statement' }, {}, 'formal-title')).to.not.equal(null);
        expect(liveProblem).to.include({ title: 'Corrected formal title', content: 'statement' });
        const canonicalTitle = await captureFailure(() => commit(titleClaim, { title: 'Again', sourceMeta: { template: 'self' } }, {}, 'formal-title'));
        expect(canonicalTitle).to.have.property('name', 'ValidationError');
        expect(liveProblem.title).to.equal('Corrected formal title');
        expect(await clear(titleClaim)).to.equal(true);

        liveProblem.hidden = true;
        const hiddenClaim = await acquire(admin, structuredClone(liveProblem), 'admin-hidden-title', 'metadata-edit', { capability: 'formal-title' });
        const revealing = await captureFailure(() => commit(hiddenClaim, { title: 'Revealed title', hidden: false }, {}, 'formal-title'));
        expect(revealing).to.have.property('name', 'ValidationError');
        expect(loggerWarnCalls.at(-1)?.[0]).to.include('Managed claim commit rejected');
        expect(loggerWarnCalls.at(-1)?.slice(5)).to.deep.equal(['formal-title', 'formal-title', ['title', 'hidden'], true]);
        expect(liveProblem).to.include({ hidden: true, title: 'Corrected formal title' });
        expect(await clear(hiddenClaim)).to.equal(true);
    });
});

describe('P2.24 orthogonal problem contribution capabilities', () => {
    const confirmedManaged = {
        ...managedPdoc(100, 7, false),
        managedAuthoring: { ...managedPdoc(100).managedAuthoring, metadataStatus: 'confirmed' },
    } as any;

    it('keeps one formal author while combining data and tag scopes independently', () => {
        const author = makeUser('student', { _permitPids: new Set([100]), _authoredPids: new Set([100]) });
        const data = makeUser('student', { _dataContributionPids: new Set([100]) });
        const tag = makeUser('student', { _tagContributionPids: new Set([100]) });
        const both = makeUser('student', {
            _dataContributionPids: new Set([100]),
            _tagContributionPids: new Set([100]),
        });

        expect(canEditProblemContent(author, confirmedManaged)).to.equal(true);
        expect(canManageProblemContributions(author, confirmedManaged)).to.equal(true);
        expect(canEditProblemData(author, confirmedManaged)).to.equal(true);
        expect(canEditProblemTags(author, confirmedManaged)).to.equal(true);

        expect(canEditProblemContent(data, confirmedManaged)).to.equal(false);
        expect(canEditProblemData(data, confirmedManaged)).to.equal(true);
        expect(canEditProblemTags(data, confirmedManaged)).to.equal(false);
        expect(canManageProblemContributions(data, confirmedManaged)).to.equal(false);
        expect(canViewProblem(data, confirmedManaged)).to.equal(true);

        expect(canEditProblemData(tag, confirmedManaged)).to.equal(false);
        expect(canEditProblemTags(tag, confirmedManaged)).to.equal(true);
        expect(canEditProblemData(both, confirmedManaged)).to.equal(true);
        expect(canEditProblemTags(both, confirmedManaged)).to.equal(true);
        expect(canOpenProblemWorkspace(both, confirmedManaged)).to.equal(true);
    });

    it('lets legacy owners and maintainers manage assignments without giving contributors delegation rights', () => {
        const legacy = pdoc(200, 42, true, [77]);
        const owner = makeUser('creator');
        const maintainer = makeUser('student', { _id: 77, _maintainedPids: new Set([200]) });
        const contributor = makeUser('student', { _id: 88, _dataContributionPids: new Set([200]) });

        expect(canManageProblemContributions(owner, legacy)).to.equal(true);
        expect(canManageProblemContributions(maintainer, legacy)).to.equal(true);
        expect(canEditProblemData(contributor, legacy)).to.equal(true);
        expect(canManageProblemContributions(contributor, legacy)).to.equal(false);
    });

    it('rejects every field outside each narrow contribution scope', () => {
        const dataClaim = {
            domainId: 'system',
            pid: 100,
            actor: 42,
            requestId: 'data-claim',
            operation: 'files-upload',
            capability: 'data',
            state: 'active',
        } as any;
        const tagClaim = { ...dataClaim, requestId: 'tag-claim', operation: 'tag-edit', capability: 'tag' };
        expect(() => (access as any).assertProblemWriteClaimFieldScope(dataClaim, ['config', 'data.0', 'additional_file'])).not.to.throw();
        expect(() => (access as any).assertProblemWriteClaimFieldScope(dataClaim, ['title'])).to.throw();
        expect(() =>
            (access as any).assertProblemWriteClaimFieldScope(tagClaim, ['tag', 'knowledgeNodeIds', 'managedAuthoring.selectedMindmapNodeIds']),
        ).not.to.throw();
        expect(() => (access as any).assertProblemWriteClaimFieldScope(tagClaim, ['managedAuthoring.metadataStatus'])).to.throw();
        expect(() => (access as any).assertProblemWriteClaimFieldScope(tagClaim, ['sourceMeta'])).to.throw();
    });

    it('limits namespace edit-all claims to problem content, metadata, tags, and evaluation data', () => {
        const metadataClaim = {
            domainId: 'system',
            pid: 100,
            actor: 42,
            requestId: 'namespace-edit-all',
            operation: 'metadata-edit',
            capability: 'metadata',
            pidNamespaceId: 'custom:os',
            pidNamespaceGrant: 'editAll',
            state: 'active',
        } as any;
        expect(() =>
            (access as any).assertProblemWriteClaimFieldScope(metadataClaim, [
                'title',
                'content',
                'html',
                'difficulty',
                'tag',
                'knowledgeMapId',
                'knowledgeNodeIds',
                'config',
                'data',
                'additional_file',
                'managedAuthoring',
            ]),
        ).not.to.throw();
        for (const protectedField of [
            'pid',
            'pidNamespaceId',
            'sourceMeta',
            'hidden',
            'lockHidden',
            'archivedAt',
            'owner',
            'maintainer',
            'problemKind',
            'codeEvaluationStatus',
        ]) {
            expect(() => (access as any).assertProblemWriteClaimFieldScope(metadataClaim, [protectedField]), protectedField).to.throw();
        }
    });
});

describe('P2.11 linearizable problem metadata writes', () => {
    const commit = (access as any).commitProblemAclGuardedUpdate;

    it('rejects a stale maintainer snapshot when downgrade increments the live ProblemDoc revision first', async () => {
        const staleUser = makeUser('creator', { _maintainedPids: new Set([100]) });
        const stalePdoc = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            maintainer: [42],
            aclMutationRevision: 0,
        };
        expect(canMaintainProblem(staleUser, stalePdoc)).to.equal(true);
        liveProblem = {
            ...stalePdoc,
            title: 'before',
            maintainer: [],
            aclMutationRevision: 1,
            aclMutationLocks: [],
        };

        const result = await commit(staleUser, stalePdoc, { title: 'stale overwrite' }, {});

        expect(result).to.equal(null);
        expect(liveProblem.title).to.equal('before');
        expect(guardedUpdateCalls[0].filter).to.deep.include({
            domainId: 'system',
            docType: TYPE_PROBLEM,
            docId: 100,
            aclMutationRevision: { $in: [null, 0] },
            maintainer: 42,
            'aclMutationLocks.uid': { $ne: 42 },
        });
    });

    it('allows a current owner, administrator, or live mirrored maintainer with the current revision', async () => {
        for (const [kind, user, owner, maintainer] of [
            ['owner', makeUser('creator'), 42, []],
            ['admin', makeUser('admin'), 7, []],
            ['maintainer', makeUser('creator', { _maintainedPids: new Set([100]) }), 7, [42]],
        ] as const) {
            liveProblem = {
                domainId: 'system',
                docType: TYPE_PROBLEM,
                docId: 100,
                owner,
                maintainer,
                title: 'before',
                aclMutationRevision: 3,
                aclMutationLocks: [],
            };
            const snapshot = structuredClone(liveProblem);

            const result = await commit(user, snapshot, { title: kind }, {});
            expect(result?.title).to.equal(kind);
        }
    });

    it('rejects a raw structured tag update at the ACL-guarded write primitive', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            problemKind: 'single',
            tag: [],
            knowledgeMapId,
            knowledgeNodeIds: [],
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };

        const error = await captureFailure(() => commit(user, structuredClone(liveProblem), { tag: ['forged'] }, {}));

        expect(error).to.have.property('name', 'ValidationError');
        expect(liveProblem.tag).to.deep.equal([]);
        expect(liveProblem.knowledgeNodeIds).to.deep.equal([]);
        expect(findOneCalls.at(-1)?.options.projection).to.deep.include({
            tag: 1,
            authoringMode: 1,
            knowledgeMapId: 1,
            knowledgeNodeIds: 1,
        });
    });

    it('rejects a low-level config change that would detach a ready status from compile evaluation', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
            problemKind: 'program_fill',
            codeEvaluationStatus: 'ready',
            structureRevision: 3,
            config: { type: 'program_fill', mode: 'compile' },
            data: [{ name: '1.in' }, { name: '1.out' }],
        };

        const error = await captureFailure(() =>
            (access as any).commitProblemAclGuardedUpdate(user, structuredClone(liveProblem), { config: { type: 'program_fill', mode: 'text' } }, {}),
        );

        expect(error?.name).to.equal('ValidationError');
        expect(liveProblem.config).to.deep.equal({ type: 'program_fill', mode: 'compile' });
        expect(guardedUpdateCalls).to.deep.equal([]);
        expect(loggerWarnCalls[0]?.slice(0, 8)).to.deep.equal([
            'Code evaluation lifecycle patch rejected domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=%s structureRevision=%s result=denied fields=%o error=%o',
            'system',
            '-',
            100,
            'program_fill',
            42,
            'acl-guarded-update',
            3,
        ]);
    });

    it('rejects publishing a code-evaluation draft at the ACL-guarded commit primitive', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
            problemKind: 'function',
            codeEvaluationStatus: 'draft',
            structureRevision: 3,
            config: { main: { mode: 'function', lang: 'cc.cc17' } },
            data: [],
        };

        const error = await captureFailure(() => commit(user, structuredClone(liveProblem), { hidden: false }, {}));

        expect(error?.name).to.equal('ValidationError');
        expect(liveProblem.hidden).to.equal(true);
        expect(guardedUpdateCalls).to.deep.equal([]);
        expect(loggerWarnCalls.at(-1)?.[6]).to.equal('acl-guarded-publish');
    });

    it('rejects forged testdata metadata at the ACL-guarded commit primitive', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
            problemKind: 'function',
            codeEvaluationStatus: 'draft',
            structureRevision: 3,
            config: { main: { mode: 'function', lang: 'cc.cc17' } },
            data: [],
        };

        const error = await captureFailure(() =>
            commit(user, structuredClone(liveProblem), { data: [{ name: 'ghost.in' }, { name: 'ghost.out' }] }, {}),
        );

        expect(error?.name).to.equal('ValidationError');
        expect(liveProblem.data).to.deep.equal([]);
        expect(guardedUpdateCalls).to.deep.equal([]);
    });

    it('denies the guarded update while the same uid has a persistent ProblemDoc lock', async () => {
        const user = makeUser('admin');
        liveProblem = {
            domainId: 'system',
            docType: TYPE_PROBLEM,
            docId: 100,
            owner: 7,
            maintainer: [],
            title: 'before',
            aclMutationRevision: 4,
            aclMutationLocks: [{ uid: 42, requestId: 'downgrade' }],
        };

        const result = await commit(user, structuredClone(liveProblem), { title: 'blocked' }, {});

        expect(result).to.equal(null);
        expect(liveProblem.title).to.equal('before');
    });
});

describe('P2.11 durable global problem write claim', () => {
    const acquire = (access as any).acquireProblemWriteClaim;
    const commit = (access as any).commitProblemWriteClaimUpdate;
    const markError = (access as any).markProblemWriteClaimError;
    const clear = (access as any).clearProblemWriteClaim;

    it('allows only the explicit server operations needed by each physical testdata mutation', () => {
        const allows = (access as any).problemWriteClaimAllowsTestdataMutation;
        const claim = (operation: string, overrides: Record<string, unknown> = {}) => ({
            domainId: 'system',
            pid: 100,
            requestId: `claim-${operation}`,
            actor: 42,
            operation,
            capability: 'data',
            state: 'active',
            lastError: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...overrides,
        });

        for (const [operation, mutation] of [
            ['files-upload', 'upload'],
            ['files-rename', 'rename'],
            ['files-delete', 'delete'],
            ['generate-testdata-callback', 'upload'],
            ['crawler-testdata-replace', 'delete'],
            ['crawler-testdata-replace', 'upload'],
        ]) {
            expect(allows(claim(operation), mutation), `${operation}:${mutation}`).to.equal(true);
        }
        for (const [operation, mutation, overrides] of [
            ['files-upload', 'delete', {}],
            ['generate-testdata-callback', 'delete', {}],
            ['crawler-testdata-replace', 'rename', {}],
            ['metadata-edit', 'upload', {}],
            ['files-upload', 'upload', { state: 'error' }],
            ['files-upload', 'upload', { capability: 'content' }],
            ['files-upload', 'upload', { capability: 'archive' }],
        ] as const) {
            expect(allows(claim(operation, overrides), mutation), `${operation}:${mutation}:${JSON.stringify(overrides)}`).to.equal(false);
        }
    });

    it('binds an in-memory testdata operation to the operation stored by the active claim', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            data: [],
        };
        const actualClaim = await acquire(user, structuredClone(liveProblem), 'operation-bound', 'metadata-edit', {
            capability: 'data',
        });
        const forgedClaim = { ...actualClaim, operation: 'files-upload' };

        const result = await commit(forgedClaim, { data: [{ _id: '1.in', name: '1.in', size: 1 }] }, {}, 'data', {
            expectedData: { state: 'array', value: [] },
        });

        expect(result).to.equal(null);
        expect(findOneCalls.at(-1)?.filter['aclWriteClaim.operation']).to.equal('files-upload');
        expect(liveProblem.data).to.deep.equal([]);
        expect(await clear(forgedClaim)).to.equal(false);
        expect(liveProblem.aclWriteClaim.operation).to.equal('metadata-edit');
        expect(await clear(actualClaim)).to.equal(true);
    });

    it('lets a live maintainer claim the global latch and rejects every overlapping writer', async () => {
        const user = makeUser('creator', { _maintainedPids: new Set([100]) });
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            maintainer: [42],
            aclMutationRevision: 3,
            aclMutationLocks: [],
            title: 'before',
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], maintained: [100] });
        const snapshot = structuredClone(liveProblem);
        const claim = await acquire(user, snapshot, 'files-100', 'files-upload', { now: new Date('2026-07-11T00:00:00.000Z') });
        expect(claim).to.deep.include({
            domainId: 'system',
            pid: 100,
            requestId: 'files-100',
            actor: 42,
            operation: 'files-upload',
            state: 'active',
            lastError: null,
        });
        expect(liveProblem.aclMutationRevision).to.equal(4);

        const second = await acquire(user, structuredClone(liveProblem), 'other', 'metadata-edit');
        expect(second).to.equal(null);
        const stale = await (access as any).commitProblemAclGuardedUpdate(user, snapshot, { title: 'stale' }, {});
        expect(stale).to.equal(null);
        expect(liveProblem.title).to.equal('before');
    });

    it('rejects unsetting hidden on a code-evaluation draft at the claimed commit primitive', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            problemKind: 'function',
            codeEvaluationStatus: 'draft',
            structureRevision: 3,
            config: { main: { mode: 'function', lang: 'cc.cc17' } },
            data: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'draft-publish', 'metadata-edit');
        expect(claim).not.to.equal(null);

        const error = await captureFailure(() => commit(claim, {}, { hidden: '' }));

        expect(error?.name).to.equal('ValidationError');
        expect(liveProblem.hidden).to.equal(true);
        expect(loggerWarnCalls.at(-1)?.[6]).to.equal('claim-publish');
    });

    it('does not trust a caller-controlled files-upload claim to write testdata metadata generically', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            problemKind: 'function',
            codeEvaluationStatus: 'draft',
            structureRevision: 3,
            config: { main: { mode: 'function', lang: 'cc.cc17' } },
            data: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'forged-files-upload', 'files-upload');
        expect(claim).not.to.equal(null);

        const error = await captureFailure(() => commit(claim, { data: [{ name: 'ghost.in' }, { name: 'ghost.out' }] }, {}, 'content'));

        expect(error?.name).to.equal('ValidationError');
        expect(liveProblem.data).to.deep.equal([]);
    });

    it('makes revoke-first and write-first mutually exclusive at revision plus lock state', async () => {
        const user = makeUser('creator', { _maintainedPids: new Set([100]) });
        const stale = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            maintainer: [42],
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        liveProblem = {
            ...stale,
            maintainer: [],
            aclMutationRevision: 1,
            aclMutationLocks: [{ uid: 42, requestId: 'owner-revoke' }],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot();
        expect(await acquire(user, stale, 'old-files', 'files-delete')).to.equal(null);

        liveProblem = structuredClone(stale);
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], maintained: [100] });
        const claim = await acquire(user, stale, 'write-first', 'files-delete');
        expect(claim).not.to.equal(null);
        expect(liveProblem.aclWriteClaim.requestId).to.equal('write-first');
        // Repository ACL-lock creation is required to match this exact active
        // claim; an unbound revoke cannot match the same ProblemDoc state.
        expect(liveProblem.aclWriteClaim.state).to.equal('active');
    });

    it('keeps one claim across metadata steps, then clears only the exact owner', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            title: 'before',
            config: '',
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'problem-save', 'problem-structure-save');
        expect((await commit(claim, { title: 'after' }, {}))?.title).to.equal('after');
        expect((await commit(claim, { config: 'type: objective' }, {}))?.config).to.equal('type: objective');
        expect(await clear({ ...claim, requestId: 'forged' })).to.equal(false);
        expect(await clear(claim)).to.equal(true);
        expect(liveProblem.aclWriteClaim).to.equal(undefined);
    });

    it('makes the expected tag array part of the final atomic claim update', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            tag: ['L2'],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'tag-cas', 'metadata-edit');
        beforeFindOneAndUpdate = () => {
            liveProblem.tag = ['L2', 'manual-tag'];
        };

        const result = await commit(claim, { tag: ['L2', '数学'] }, {}, 'maintain', { expectedTag: ['L2'] });

        expect(result).to.equal(null);
        expect(liveProblem.tag).to.deep.equal(['L2', 'manual-tag']);
        expect(guardedUpdateCalls.at(-1)?.filter).to.deep.include({ tag: ['L2'] });
    });

    it('commits canonical tags for a published managed problem without a projection path collision', async () => {
        const admin = makeUser('admin');
        liveProblem = {
            ...managedPdoc(100, 7, false),
            docType: TYPE_PROBLEM,
            problemKind: 'programming',
            managedAuthoring: {
                ...managedPdoc(100).managedAuthoring,
                metadataStatus: 'confirmed',
            },
            aclMutationRevision: 0,
            aclMutationLocks: [],
            tag: ['MultiSchool', '牛客暑期多校', '计算几何'],
            knowledgeMapId,
            knowledgeNodeIds: ['node-old'],
        };
        const claim = await acquire(admin, structuredClone(liveProblem), 'managed-tag-normalize', 'programming-tag-normalize', {
            capability: 'tag',
        });

        const result = await commit(
            claim,
            {
                tag: ['MultiSchool', '牛客暑期多校', '动态规划'],
                knowledgeMapId,
                knowledgeNodeIds: ['node-new'],
                'managedAuthoring.selectedMindmapNodeIds': ['node-new'],
            },
            {},
            'tag',
            { expectedTag: ['MultiSchool', '牛客暑期多校', '计算几何'] },
        );

        expect(result?.tag).to.deep.equal(['MultiSchool', '牛客暑期多校', '动态规划']);
        expect(result?.knowledgeNodeIds).to.deep.equal(['node-new']);
        expect(result?.managedAuthoring.selectedMindmapNodeIds).to.deep.equal(['node-new']);
        expect(await clear(claim)).to.equal(true);
    });

    it('commits legacy testdata metadata under the active claim without inventing a structure revision', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            data: [{ _id: '1.in', name: '1.in', size: 2 }],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'legacy-files-upload', 'files-upload', { capability: 'data' });
        const previousData = structuredClone(liveProblem.data);
        const nextData = [...previousData, { _id: '1.out', name: '1.out', size: 2 }];

        const result = await commit(claim, { data: nextData }, {}, 'data', {
            expectedData: { state: 'array', value: previousData },
        });

        expect(result?.data).to.deep.equal(nextData);
        expect(guardedUpdateCalls.at(-1)?.filter.$expr).to.deep.equal({
            $eq: ['$data', { $literal: previousData }],
        });
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('structureRevision');
    });

    it('rejects a legacy testdata metadata race at the final data snapshot CAS', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            data: [{ _id: '1.in', name: '1.in', size: 2 }],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'legacy-files-delete', 'files-delete', { capability: 'data' });
        const previousData = structuredClone(liveProblem.data);
        beforeFindOneAndUpdate = () => {
            liveProblem.data = [...previousData, { _id: 'raced.out', name: 'raced.out', size: 3 }];
        };

        const result = await commit(claim, { data: [] }, {}, 'data', {
            expectedData: { state: 'array', value: previousData },
        });

        expect(result).to.equal(null);
        expect(liveProblem.data).to.deep.equal([...previousData, { _id: 'raced.out', name: 'raced.out', size: 3 }]);
    });

    it('commits the first legacy testdata file only while the data field remains absent', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'legacy-first-file', 'files-upload', { capability: 'data' });
        const nextData = [{ _id: 'config.yaml', name: 'config.yaml', size: 14 }];

        const result = await commit(claim, { data: nextData }, {}, 'data', { expectedData: { state: 'missing' } });

        expect(result?.data).to.deep.equal(nextData);
        expect(guardedUpdateCalls.at(-1)?.filter.data).to.deep.equal({ $exists: false });
    });

    it('commits the first legacy testdata file only while the data field remains exactly null', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, user._id),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            data: null,
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'legacy-null-first-file', 'files-upload', {
            capability: 'data',
        });
        const nextData = [{ _id: 'config.yaml', name: 'config.yaml', size: 14 }];

        const result = await commit(claim, { data: nextData }, {}, 'data', { expectedData: { state: 'null' } });

        expect(result?.data).to.deep.equal(nextData);
        expect(guardedUpdateCalls.at(-1)?.filter.$and).to.deep.equal([
            { data: null },
            { data: { $exists: true } },
            { data: { $not: { $type: 'array' } } },
        ]);
    });

    it('does not mistake malformed concurrent arrays for an empty legacy data snapshot', async () => {
        const user = makeUser('creator');
        const assertRejectedRace = async (racedData: unknown[], requestId: string) => {
            liveProblem = {
                ...pdoc(100, user._id),
                docType: TYPE_PROBLEM,
                aclMutationRevision: 0,
                aclMutationLocks: [],
                data: [],
            };
            const claim = await acquire(user, structuredClone(liveProblem), requestId, 'files-upload', {
                capability: 'data',
            });
            beforeFindOneAndUpdate = () => {
                liveProblem.data = structuredClone(racedData);
            };

            const result = await commit(claim, { data: [{ _id: '1.in', name: '1.in', size: 1 }] }, {}, 'data', {
                expectedData: { state: 'array', value: [] },
            });

            expect(result).to.equal(null);
            expect(liveProblem.data).to.deep.equal(racedData);
        };

        await assertRejectedRace([null], 'legacy-empty-race-null');
        await assertRejectedRace([[]], 'legacy-empty-race-nested-array');
    });

    it('rejects malformed problem file metadata instead of normalizing it to an empty list', () => {
        expect(normalizeProblemFileListSnapshot(undefined, false, 'data')).to.deep.equal({
            files: [],
            snapshot: { state: 'missing' },
        });
        expect(normalizeProblemFileListSnapshot(null, true, 'data')).to.deep.equal({
            files: [],
            snapshot: { state: 'null' },
        });
        const files = [{ _id: '1.in', name: '1.in', size: 1 }];
        expect(normalizeProblemFileListSnapshot(files, true, 'data')).to.deep.equal({
            files,
            snapshot: { state: 'array', value: files },
        });
        for (const malformed of [undefined, {}, 'broken', [null], [[]], [{ _id: '1.in' }]]) {
            expect(() => normalizeProblemFileListSnapshot(malformed, true, 'data'))
                .to.throw()
                .with.property('name', 'ValidationError');
        }
    });

    it('rejects raw structured metadata at the lowest claim commit primitive', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            problemKind: 'single',
            tag: [],
            knowledgeMapId,
            knowledgeNodeIds: [],
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'structured-tag', 'metadata-edit');

        for (const patch of [{ tag: ['forged'] }, { knowledgeMapId }, { knowledgeNodeIds: [] }, { 'tag.0': 'forged' }, { problemKind: 'multi' }]) {
            const error = await captureFailure(() => commit(claim, patch as any, {}));
            expect(error).to.have.property('name', 'ValidationError');
        }
        const knowledgeNodeIds = ['507f1f77bcf86cd799439011'];
        expect(await commit(claim, { tag: [], knowledgeMapId, knowledgeNodeIds }, {})).to.deep.include({
            tag: [],
            knowledgeMapId,
            knowledgeNodeIds,
        });
        expect(liveProblem).to.deep.include({ problemKind: 'single', tag: [], knowledgeMapId, knowledgeNodeIds });
        expect(findOneCalls.at(-1)?.options.projection).to.deep.include({ tag: 1, knowledgeMapId: 1, knowledgeNodeIds: 1 });
    });

    it('supports a missing revision CAS while bypassing only the explicitly approved historical structure lock', async () => {
        const admin = makeUser('admin');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            problemKind: 'single',
            tag: [],
            knowledgeMapId,
            knowledgeNodeIds: [],
            structureLockedAt: new Date('2026-07-01T00:00:00.000Z'),
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(admin, structuredClone(liveProblem), 'tag-backfill-missing-revision', 'problem-tag-backfill', {
            capability: 'tag',
        });

        const knowledgeNodeIds = ['507f1f77bcf86cd799439011'];
        const blocked = await commit(claim, { tag: [], knowledgeMapId, knowledgeNodeIds }, {}, 'tag', {
            expectedStructureRevisionAbsent: true,
            expectedTag: [],
        });
        expect(blocked).to.equal(null);

        const result = await commit(claim, { tag: [], knowledgeMapId, knowledgeNodeIds }, {}, 'tag', {
            expectedStructureRevisionAbsent: true,
            expectedTag: [],
            allowHistoricalStructureLock: true,
        });
        expect(result?.structureRevision).to.equal(1);
        expect(guardedUpdateCalls.at(-1)?.filter).to.deep.include({ structureRevision: { $exists: false } });
        expect(guardedUpdateCalls.at(-1)?.filter).not.to.have.property('structureLockedAt');
        expect(guardedUpdateCalls.at(-1)?.update.$inc).to.deep.equal({ structureRevision: 1 });
        expect(await clear(claim)).to.equal(true);
    });

    it('rejects direct managed publication and canonical bypasses at the lowest claim commit primitive', async () => {
        const admin = makeUser('admin');
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            content: 'before',
            sourceMeta: { template: 'pat_basic', year: 2026, season: 'spring' },
            tag: ['PAT乙级'],
        };
        const claim = await acquire(admin, structuredClone(liveProblem), 'managed-direct-publish', 'managed-review', { capability: 'publish' });
        expect(claim?.capability).to.equal('publish');

        for (const [$set, $unset] of [
            [{ hidden: false }, {}],
            [{ hidden: null }, {}],
            [{ hidden: undefined }, {}],
            [{}, { hidden: '' }],
            [{ hidden: true }, { hidden: '' }],
            [{ 'sourceMeta.template': 'self' }, {}],
            [{ 'tag.0': 'forged' }, {}],
        ] as Array<[Record<string, unknown>, Record<string, unknown>]>) {
            const error = await captureFailure(() => commit(claim, $set as any, $unset, 'publish'));
            expect(error).to.have.property('name', 'ValidationError');
            expect(liveProblem.hidden).to.equal(true);
            expect(liveProblem.sourceMeta.template).to.equal('pat_basic');
            expect(liveProblem.tag).to.deep.equal(['PAT乙级']);
        }

        const aclError = await captureFailure(() => commit(claim, { 'aclWriteClaim.state': 'error' } as any));
        expect(aclError).to.be.instanceOf(TypeError);
        expect((await commit(claim, { content: 'after' }, {}, 'content'))?.content).to.equal('after');
        expect(await clear(claim)).to.equal(true);
    });

    it('revalidates managed draft mindmap suggestions at the lowest claim commit primitive', async () => {
        const author = makeUser('draft-creator', { _authoredPids: new Set([100]) });
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            content: 'before',
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], authored: [100] });
        const claim = await acquire(author, structuredClone(liveProblem), 'managed-knowledge-suggestion', 'metadata-edit', {
            capability: 'metadata',
        });
        const nextAuthoring = { ...liveProblem.managedAuthoring, selectedMindmapNodeIds: ['node-2'] };

        const result = await commit(claim, { managedAuthoring: nextAuthoring }, {}, 'metadata');

        expect(result?.managedAuthoring.selectedMindmapNodeIds).to.deep.equal(['node-2']);
        expect(managedMindmapMaterializations).to.deep.equal([['node-2']]);

        const stale = { ...result!.managedAuthoring, selectedMindmapNodeIds: ['stale-node'] };
        const error = await captureFailure(() => commit(claim, { managedAuthoring: stale }, {}, 'metadata'));
        expect(error).to.have.property('name', 'ValidationError');
        expect(liveProblem.managedAuthoring.selectedMindmapNodeIds).to.deep.equal(['node-2']);
    });

    it('rejects a stale managed structural save when publication wins between guard read and final CAS', async () => {
        const admin = makeUser('admin');
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
            structureRevision: 3,
            title: '待审核 · working',
            content: 'before',
        };
        const claim = await acquire(admin, structuredClone(liveProblem), 'managed-structural-race', 'managed-review', {
            capability: 'publish',
        });
        beforeFindOneAndUpdate = () => {
            liveProblem.hidden = false;
            liveProblem.title = '正式标题';
            liveProblem.managedAuthoring = {
                ...liveProblem.managedAuthoring,
                metadataStatus: 'confirmed',
                approvedBy: admin._id,
            };
        };

        const result = await commit(
            claim,
            {
                content: 'stale content',
                title: '待审核 · revised',
                managedAuthoring: { workingTitle: 'revised', selectedMindmapNodeIds: ['node-1'], metadataStatus: 'draft' },
            },
            {},
            'metadata',
            { expectedStructureRevision: 3 },
        );

        expect(result).to.equal(null);
        expect(liveProblem).to.include({ hidden: false, title: '正式标题', content: 'before', structureRevision: 3 });
        expect(liveProblem.managedAuthoring).to.include({ metadataStatus: 'confirmed', approvedBy: admin._id });
        expect(guardedUpdateCalls.at(-1)?.filter).to.deep.include({
            authoringMode: 'managed',
            hidden: true,
            structureRevision: 3,
            structureLockedAt: { $exists: false },
        });
    });

    it('confirms an exact claim was cleared when the database response is lost', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'response-loss', 'metadata-edit');
        failNextUpdateAfterApply = true;

        expect(await clear(claim)).to.equal(true);
        expect(liveProblem.aclWriteClaim).to.equal(undefined);
        expect(loggerWarnCalls).to.have.length(1);
        expect(loggerWarnCalls[0][0]).to.include('clear confirmed after lost response');
    });

    it('persists an ERROR marker without TTL for the fenced repair service', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'failed-upload', 'files-upload');
        expect(await markError(claim, new Error('storage failed'), new Date('2026-07-11T00:01:00.000Z'))).to.equal(true);
        expect(liveProblem.aclWriteClaim).to.deep.include({
            requestId: 'failed-upload',
            state: 'error',
            lastError: 'Error: storage failed',
        });
        expect(await clear(claim)).to.equal(false);
        expect(liveProblem.aclWriteClaim.state).to.equal('error');
        expect((access as any).clearErroredProblemWriteClaimForRepair).to.equal(undefined);
    });

    it('refuses to clear an ACTIVE claim while any ACL mutation lock remains', async () => {
        const user = makeUser('creator');
        liveProblem = {
            ...pdoc(100, 42),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const claim = await acquire(user, structuredClone(liveProblem), 'permit-edit', 'permit-grant');
        liveProblem.aclMutationLocks.push({ uid: 77, requestId: 'permit-target' });
        expect(await clear(claim)).to.equal(false);
        expect(liveProblem.aclWriteClaim.requestId).to.equal('permit-edit');
        liveProblem.aclMutationLocks = [];
        expect(await clear(claim)).to.equal(true);
    });

    it('allows only an actor-exact self-revoke claim without maintenance authority', async () => {
        const verifier = makeUser('student', { _id: 55 });
        liveProblem = {
            ...pdoc(100, 7),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
            maintainer: [],
        };
        const claim = await acquire(verifier, structuredClone(liveProblem), 'self-revoke', 'permit-revoke', { selfRevokeUid: 55 });
        expect(claim?.actor).to.equal(55);
        await clear(claim);
        const error = await captureFailure(() =>
            acquire(verifier, structuredClone(liveProblem), 'forged-self', 'permit-revoke', { selfRevokeUid: 56 }),
        );
        expect(error).to.be.instanceOf(TypeError);
    });
});

describe('P2.11 concrete-problem viewing', () => {
    it('preserves public and owner access without a global hidden-problem pass', () => {
        expect(canViewProblem(makeUser('student'), pdoc(100, 7, false))).to.equal(true);
        expect(canViewProblem(makeUser('student'), pdoc(100, 42, true))).to.equal(true);
        expect(canViewProblem(makeUser('hidden-viewer'), pdoc(100))).to.equal(false);
        expect(canViewProblem(makeUser('hidden-viewer', { _managedContainerPids: new Set([100]) }), pdoc(100))).to.equal(true);
        expect(canViewProblem(makeUser('hidden-viewer', { _managedContainerPids: new Set([100]) }), managedPdoc(100))).to.equal(true);
        expect(canViewProblem(makeUser('hidden-viewer', { _managedContainerPids: new Set([99]) }), pdoc(100))).to.equal(false);
        expect(
            canViewProblem(makeUser('hidden-viewer', { _managedContainerPids: new Set([100]), _aclFencedPids: new Set([100]) }), pdoc(100)),
        ).to.equal(false);
    });

    it('does not let managed owner or global hidden permission bypass direct ACL assignment', () => {
        const managed = managedPdoc(100, 42, true);
        expect(canViewProblem(makeUser('student'), managed)).to.equal(false);
        expect(canViewProblem(makeUser('hidden-viewer'), managed)).to.equal(false);
        expect(canViewProblem(makeUser('student', { _permitPids: new Set([100]) }), managed)).to.equal(true);
        expect(canViewProblem(makeUser('admin'), managed)).to.equal(true);
        expect(canViewProblem(makeUser('admin', { hasPerm: () => false }), pdoc(100, 7, false))).to.equal(true);
        expect(canViewProblem(makeUser('admin', { hasPerm: () => false }), managed)).to.equal(true);
        expect(canViewProblem(makeUser('student', { hasPerm: () => false }), pdoc(100, 7, false))).to.equal(false);
    });

    it('fails closed for public, owner, and administrator access when ACL preload fails', () => {
        const failedPreload = { _problemAclLoaded: false };
        expect(canViewProblem(makeUser('student', failedPreload), pdoc(100, 7, false))).to.equal(false);
        expect(canViewProblem(makeUser('student', failedPreload), pdoc(100, 42))).to.equal(false);
        expect(
            canViewProblem(
                makeUser('admin', {
                    ...failedPreload,
                    hasPerm: (...wanted: bigint[]) => wanted.some((perm) => [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_HIDDEN].includes(perm)),
                }),
                pdoc(100),
            ),
        ).to.equal(false);
    });

    it('fails closed for public, owner, and administrator access when ACL state belongs to another domain', () => {
        const wrongDomain = { _problemAclDomainId: 'course-domain' };
        expect(canViewProblem(makeUser('student', wrongDomain), pdoc(100, 7, false))).to.equal(false);
        expect(canViewProblem(makeUser('student', wrongDomain), pdoc(100, 42))).to.equal(false);
        expect(
            canViewProblem(
                makeUser('admin', {
                    ...wrongDomain,
                    hasPerm: (...wanted: bigint[]) => wanted.some((perm) => [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_HIDDEN].includes(perm)),
                }),
                pdoc(100),
            ),
        ).to.equal(false);
    });

    it('accepts active verifier/maintainer permits only after ACL preload', () => {
        expect(canViewProblem(makeUser('student', { _permitPids: new Set([100]) }), pdoc(100))).to.equal(true);
        expect(
            canViewProblem(
                makeUser('student', {
                    _permitPids: new Set([100]),
                    _problemAclLoaded: false,
                }),
                pdoc(100),
            ),
        ).to.equal(false);
        expect(canViewProblem(makeUser('student'), pdoc(100, 7, true, [42]))).to.equal(false);
    });

    it('denies a fenced pair before every other concrete-problem grant', () => {
        for (const user of [
            makeUser('student', { _aclFencedPids: new Set([100]) }),
            makeUser('hidden-viewer', { _aclFencedPids: new Set([100]) }),
            makeUser('admin', { _aclFencedPids: new Set([100]) }),
        ]) {
            expect(canViewProblem(user, pdoc(100, user._id, false))).to.equal(false);
        }
    });

    it('does not reuse current-domain ACL state for the same pid in another domain', () => {
        const hiddenOther = pdoc(100, 7, true, [], 'course-domain');
        expect(
            canViewProblem(
                makeUser('student', {
                    _permitPids: new Set([100]),
                }),
                hiddenOther,
            ),
        ).to.equal(false);
        expect(
            canViewProblem(
                makeUser('student', {
                    _aclFencedPids: new Set([100]),
                }),
                pdoc(100, 7, false, [], 'course-domain'),
            ),
        ).to.equal(false);
    });
});

describe('P2.11 stable direct-problem reads', () => {
    function readLiveProblem(onFinal?: (filter: any) => void) {
        return async (filter?: any) => {
            if (!filter) return liveProblem ? structuredClone(liveProblem) : null;
            onFinal?.(filter);
            return matchesGuardedFilter(liveProblem, filter) ? structuredClone(liveProblem) : null;
        };
    }

    function permitSnapshot(...pids: number[]) {
        return {
            permitPids: new Set(pids),
            authoredPids: new Set<number>(),
            maintainedPids: new Set<number>(),
            dataContributionPids: new Set<number>(),
            tagContributionPids: new Set<number>(),
            fencedPids: new Set<number>(),
            ownsLegacyProblems: false,
        };
    }

    function maintainerSnapshot(...pids: number[]) {
        return {
            permitPids: new Set(pids),
            authoredPids: new Set<number>(),
            maintainedPids: new Set(pids),
            dataContributionPids: new Set<number>(),
            tagContributionPids: new Set<number>(),
            fencedPids: new Set<number>(),
            ownsLegacyProblems: false,
        };
    }

    function authorSnapshot(...pids: number[]) {
        return {
            permitPids: new Set(pids),
            authoredPids: new Set(pids),
            maintainedPids: new Set<number>(),
            dataContributionPids: new Set<number>(),
            tagContributionPids: new Set<number>(),
            fencedPids: new Set<number>(),
            ownsLegacyProblems: false,
        };
    }

    it('returns a stable permitted snapshot and strips every persistent coordination field', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            title: 'secret',
            aclMutationRevision: 4,
            aclMutationLocks: [],
            aclWriteClaim: { requestId: 'edit-1', state: 'active' },
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => permitSnapshot(100);

        const result = await readStableViewableProblem('system', makeUser('student'), readLiveProblem());

        expect(result?.title).to.equal('secret');
        expect(result).not.to.have.property('aclMutationRevision');
        expect(result).not.to.have.property('aclMutationLocks');
        expect(result).not.to.have.property('aclWriteClaim');
    });

    it('keeps anonymous stable reads available for public problems with an empty namespace ACL', async () => {
        liveProblem = {
            ...pdoc(100, 7, false),
            docType: TYPE_PROBLEM,
            title: 'public',
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        const loadedUids: number[] = [];
        (global as any).Hydro.model.pidNamespaces.loadAclForUser = async (_domainId: string, uid: number) => {
            loadedUids.push(uid);
            return {
                authorNamespaceIds: new Set<string>(),
                managerNamespaceIds: new Set<string>(),
                editAllNamespaceIds: new Set<string>(),
            };
        };

        const result = await readStableViewableProblem('system', makeUser('student', { _id: 0 }), readLiveProblem());

        expect(result?.title).to.equal('public');
        expect(loadedUids).to.deep.equal([0]);
    });

    it('batch-reads referenced problems with one ACL load and two collection reads', async () => {
        const docs = [
            { ...pdoc(100), docType: TYPE_PROBLEM, title: 'hidden', aclMutationRevision: 2, aclMutationLocks: [] },
            { ...pdoc(101, 7, false), docType: TYPE_PROBLEM, title: 'public', aclMutationRevision: 0, aclMutationLocks: [] },
        ];
        let loads = 0;
        let reads = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            return permitSnapshot(100);
        };
        const read = async (filter: any) => {
            reads++;
            const selected = filter.docId?.$in
                ? docs.filter((doc) => filter.docId.$in.includes(doc.docId))
                : docs.filter((doc) => filter.$or.some((term: any) => matchesGuardedFilter(doc, term)));
            return structuredClone(selected);
        };

        const result = await readStableViewableProblems('system', makeUser('student'), [100, 101, 100], read);

        expect(result.map((doc) => doc.docId)).to.deep.equal([100, 101]);
        expect(result.every((doc) => !('aclMutationRevision' in doc) && !('aclMutationLocks' in doc))).to.equal(true);
        expect(loads).to.equal(1);
        expect(reads).to.equal(2);
    });

    it('batch retry fails closed for a problem revoked before the final read', async () => {
        const docs = [
            { ...pdoc(100), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
            { ...pdoc(101, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
        ];
        let loads = 0;
        let finalReads = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            return loads === 1 ? permitSnapshot(100) : permitSnapshot();
        };
        const read = async (filter: any) => {
            if (filter.docId?.$in) return structuredClone(docs.filter((doc) => filter.docId.$in.includes(doc.docId)));
            if (finalReads++ === 0) docs[0].aclMutationRevision = 1;
            return structuredClone(docs.filter((doc) => filter.$or.some((term: any) => matchesGuardedFilter(doc, term))));
        };

        const result = await readStableViewableProblems('system', makeUser('student'), [100, 101], read);

        expect(result.map((doc) => doc.docId)).to.deep.equal([101]);
        expect(loads).to.equal(2);
    });

    it('groups a large card lookup by exact revision and preserves requested order across ACL changes', async () => {
        const docs = Array.from({ length: 441 }, (_, i) => ({
            ...pdoc(i + 1, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: [undefined, null, 0, 3, 5][i % 5],
            aclMutationLocks: [] as { uid: number }[],
        }));
        const ids = docs.map((doc) => doc.docId).reverse();
        const user = makeUser('student');
        let groups = 0;
        const read = async (filter: any) => {
            if (!filter.$or) return structuredClone(docs);
            groups = filter.$or.length;
            // Both revisions still occur elsewhere in the request.
            docs[3].aclMutationRevision = 5;
            docs[4].aclMutationRevision = 3;
            docs[0].aclMutationLocks.push({ uid: user._id });
            return structuredClone(docs.filter((doc) => filter.$or.some((term: any) => matchesGuardedFilter(doc, term))));
        };
        const result = await readStableViewableProblems('system', user, ids, read, 1);
        expect(result.map((doc) => doc.docId)).to.deep.equal(ids.filter((id) => ![1, 4, 5].includes(id)));
        expect(groups).to.equal(3);
    });

    it('checks archived hidden problems even when practice progress only requests IDs', async () => {
        const namespace = 'test:practice';
        (global as any).Hydro.model.pidNamespaces.loadAclForUser = async () => ({
            authorNamespaceIds: new Set(), managerNamespaceIds: new Set([namespace]), editAllNamespaceIds: new Set(),
        });
        liveProblem = { ...managedPdoc(100), docType: TYPE_PROBLEM, pidNamespaceId: namespace, archivedAt: new Date() };
        const read = () => references.getVisibleReferencedProblems('system', [100], makeUser('student'), ['docId']);
        expect(await read()).to.deep.equal({});
        delete liveProblem.archivedAt;
        expect(await read()).to.deep.equal({ 100: { docId: 100 } });
    });

    it('denies when revocation starts after the initial read but before ACL loading', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            liveProblem.aclMutationRevision = 1;
            return permitSnapshot();
        };

        const result = await readStableViewableProblem('system', makeUser('student'), readLiveProblem());

        expect(result).to.equal(null);
    });

    it('rejects an old ACL snapshot when revocation completes during ACL loading', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        let loads = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            if (loads === 1) {
                liveProblem.aclMutationRevision = 1;
                return permitSnapshot(100);
            }
            return permitSnapshot();
        };

        const result = await readStableViewableProblem('system', makeUser('student'), readLiveProblem());

        expect(result).to.equal(null);
        expect(loads).to.equal(2);
    });

    it('rejects an old ACL snapshot when revocation wins immediately before the final read', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        let loads = 0;
        let finals = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            return loads === 1 ? permitSnapshot(100) : permitSnapshot();
        };

        const result = await readStableViewableProblem(
            'system',
            makeUser('student'),
            readLiveProblem(() => {
                if (finals++ === 0) {
                    liveProblem.aclMutationRevision = 1;
                    liveProblem.aclMutationLocks = [];
                }
            }),
        );

        expect(result).to.equal(null);
        expect(finals).to.equal(1);
        expect(loads).to.equal(2);
    });

    it('keeps public, owner, verifier, and administrator reads stable', async () => {
        for (const [user, doc, permits] of [
            [makeUser('student'), pdoc(100, 7, false), []],
            [makeUser('student'), pdoc(100, 42, true), []],
            [makeUser('student'), pdoc(100), [100]],
            [
                makeUser('admin', {
                    hasPerm: (...wanted: bigint[]) => wanted.some((perm) => [PERM.PERM_VIEW_PROBLEM, PERM.PERM_VIEW_PROBLEM_HIDDEN].includes(perm)),
                }),
                pdoc(100),
                [],
            ],
        ] as const) {
            liveProblem = {
                ...doc,
                docType: TYPE_PROBLEM,
                aclMutationRevision: 2,
                aclMutationLocks: [],
            };
            (global as any).Hydro.model.permits.loadAclForUser = async () => permitSnapshot(...permits);

            const result = await readStableViewableProblem('system', user, readLiveProblem());
            expect(result?.docId).to.equal(100);
        }
    });

    it('does not stabilize another teacher unpublished hidden problem from global hidden permission', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => permitSnapshot();

        const result = await readStableViewableProblem('system', makeUser('hidden-viewer'), readLiveProblem());
        expect(result).to.equal(null);
    });

    it('stabilizes a hidden problem already hung in a managed contest', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            aclMutationRevision: 2,
            aclMutationLocks: [],
        };
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] }];
        (global as any).Hydro.model.permits.loadAclForUser = async () => permitSnapshot();

        const result = await readStableViewableProblem('system', makeUser('hidden-viewer'), readLiveProblem());
        expect(result?.docId).to.equal(100);
    });

    it('rejects an old maintainer snapshot when downgrade completes before the final raw read', async () => {
        liveProblem = {
            ...pdoc(100, 7, true, [42]),
            docType: TYPE_PROBLEM,
            config: 'secret: true',
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        let loads = 0;
        let finals = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            return loads === 1 ? maintainerSnapshot(100) : maintainerSnapshot();
        };

        const result = await readStableMaintainableProblem(
            'system',
            makeUser('creator'),
            readLiveProblem(() => {
                if (finals++ === 0) {
                    // The downgrade has completed and its marker is already
                    // clear: only the ProblemDoc revision/mirror changed.
                    liveProblem.aclMutationRevision = 1;
                    liveProblem.maintainer = [];
                }
            }),
        );

        expect(result).to.equal(null);
        expect(finals).to.equal(1);
        expect(loads).to.equal(2);
    });

    it('fails closed when an author revoke completes before the final editor read', async () => {
        liveProblem = {
            ...managedPdoc(100),
            docType: TYPE_PROBLEM,
            config: 'secret: true',
            aclMutationRevision: 0,
            aclMutationLocks: [],
        };
        let loads = 0;
        let finals = 0;
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            loads++;
            return loads === 1 ? authorSnapshot(100) : authorSnapshot();
        };

        const result = await readStableEditableProblem(
            'system',
            makeUser('student'),
            readLiveProblem(() => {
                if (finals++ === 0) liveProblem.aclMutationRevision = 1;
            }),
        );

        expect(result).to.equal(null);
        expect(loads).to.equal(2);
    });

    it('keeps the stable editor workspace available to the canonical author after publication', async () => {
        liveProblem = {
            ...managedPdoc(100, 7, false),
            managedAuthoring: { ...managedPdoc(100).managedAuthoring, metadataStatus: 'confirmed' },
            docType: TYPE_PROBLEM,
            config: 'secret: true',
            aclMutationRevision: 1,
            aclMutationLocks: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => authorSnapshot(100);

        const result = await readStableEditableProblem('system', makeUser('student'), readLiveProblem());

        expect(result?.config).to.equal('secret: true');
    });

    it('requires a stable owner-or-maintainer mirror for maintainer-only reads', async () => {
        liveProblem = {
            ...pdoc(100, 7, true, []),
            docType: TYPE_PROBLEM,
            config: 'secret: true',
            aclMutationRevision: 4,
            aclMutationLocks: [],
        };
        (global as any).Hydro.model.permits.loadAclForUser = async () => maintainerSnapshot(100);
        const finalFilters: any[] = [];

        const result = await readStableMaintainableProblem(
            'system',
            makeUser('creator'),
            readLiveProblem((filter) => finalFilters.push(filter)),
        );

        expect(result).to.equal(null);
        expect(finalFilters).to.have.length(2);
        expect(finalFilters.every((filter) => filter.$or?.some((term: any) => term.maintainer === 42))).to.equal(true);
    });

    it('preserves stable raw reads for owners, active maintainers, and administrators', async () => {
        for (const [user, owner, maintainer, snapshot] of [
            [makeUser('creator'), 42, [], maintainerSnapshot()],
            [makeUser('creator'), 7, [42], maintainerSnapshot(100)],
            [makeUser('admin'), 7, [], maintainerSnapshot()],
        ] as const) {
            liveProblem = {
                ...pdoc(100, owner, true, [...maintainer]),
                docType: TYPE_PROBLEM,
                config: 'secret: true',
                aclMutationRevision: 5,
                aclMutationLocks: [],
            };
            (global as any).Hydro.model.permits.loadAclForUser = async () => snapshot;

            const result = await readStableMaintainableProblem('system', user, readLiveProblem());

            expect(result?.config).to.equal('secret: true');
            expect((result as any)?.aclMutationRevision).to.equal(undefined);
            expect((result as any)?.aclMutationLocks).to.equal(undefined);
        }
    });
});

describe('problem view context read adapters', () => {
    function contestDoc(overrides: Record<string, unknown> = {}) {
        const now = Date.now();
        return {
            owner: 7,
            maintainer: [],
            beginAt: new Date(now - 3600_000),
            endAt: new Date(now + 3600_000),
            rule: 'acm',
            entryMode: 'open',
            title: 'C',
            content: '',
            pids: [100],
            attend: 1,
            duration: 5,
            ...overrides,
        } as any;
    }

    function endedContestDoc() {
        const now = Date.now();
        return contestDoc({
            beginAt: new Date(now - 7200_000),
            endAt: new Date(now - 3600_000),
        });
    }

    function trackingAdapters() {
        const calls = { direct: 0, container: 0, directBatch: 0, containerBatch: 0 };
        return {
            calls,
            adapters: {
                readDirectStable: async (filter?: any) => {
                    calls.direct++;
                    if (!filter) return liveProblem ? structuredClone(liveProblem) : null;
                    return matchesGuardedFilter(liveProblem, filter) ? structuredClone(liveProblem) : null;
                },
                readContainer: async () => {
                    calls.container++;
                    return liveProblem ? structuredClone(liveProblem) : null;
                },
            },
            batch: {
                readDirectStable: async (filter: any) => {
                    calls.directBatch++;
                    const docs = liveProblem ? [structuredClone(liveProblem)] : [];
                    if (filter.docId?.$in) return docs.filter((doc) => filter.docId.$in.includes(doc.docId));
                    return docs.filter((doc) => filter.$or?.some((term: any) => matchesGuardedFilter(doc, term)));
                },
                readContainer: async (pids: number[]) => {
                    calls.containerBatch++;
                    if (!liveProblem || !pids.includes(liveProblem.docId)) return [];
                    return [structuredClone(liveProblem)];
                },
            },
        };
    }

    async function readHidden(user: any, context: any) {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            title: 'hidden',
            aclMutationRevision: 2,
            aclMutationLocks: [],
        };
        const tracked = trackingAdapters();
        const result = await readContextViewableProblem('system', user, context, tracked.adapters);
        const batch = await readContextViewableProblems('system', user, [100], context, tracked.batch);
        return { result, batch, calls: tracked.calls };
    }

    it('copies ContestProblemListHandler canViewAllContestProblems, including system-admin manage', () => {
        const student = makeUser('student');
        const attendee = { attend: 1 };
        expect(canViewAllContestProblems(student, contestDoc(), attendee)).to.equal(true);
        expect(canViewAllContestProblems(student, contestDoc(), null)).to.equal(false);
        expect(canViewAllContestProblems(student, endedContestDoc(), null)).to.equal(false);
        expect(canViewAllContestProblems(student, endedContestDoc(), attendee)).to.equal(true);
        expect(canViewAllContestProblems(makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST] }), endedContestDoc(), null)).to.equal(true);
        expect(canViewAllContestProblems(makeUser('admin'), endedContestDoc(), null)).to.equal(true);
        expect(canViewAllContestProblems(makeUser('student', { _id: 7 }), endedContestDoc(), null)).to.equal(true);
        expect(canViewAllContestProblems(makeUser('student'), contestDoc({ owner: 9, maintainer: [42] }), null)).to.equal(true);
        const endedHiddenPractice = contestDoc({
            beginAt: new Date(Date.now() - 7200_000),
            endAt: new Date(Date.now() - 3600_000),
            allowPostContestPractice: false,
        });
        expect(canViewAllContestProblems(student, endedHiddenPractice, attendee)).to.equal(true);
        expect(canViewAllContestProblems(student, contestDoc({ ...endedHiddenPractice, allowPostContestView: false }), attendee)).to.equal(false);
    });

    it('keeps the record detail and connection requiresDirectProblemAccess forks distinct', () => {
        const viewer = makeUser('student');
        expect(
            recordDetailRequiresDirectProblemAccess({
                contextualProblemAccess: false,
                tdoc: { id: 'contest' },
                teamRecordAccess: false,
                tsdoc: { attend: 1 },
            }),
        ).to.equal(false);
        expect(
            recordDetailRequiresDirectProblemAccess({
                contextualProblemAccess: false,
                tdoc: { id: 'contest' },
                teamRecordAccess: false,
                tsdoc: null,
            }),
        ).to.equal(true);
        expect(
            recordDetailConnectionRequiresDirectProblemAccess(viewer, {
                contextualProblemAccess: false,
                contest: { id: 'contest' },
                teamRecordAccess: false,
                recordUid: viewer._id,
            }),
        ).to.equal(false);
        expect(
            recordDetailConnectionRequiresDirectProblemAccess(viewer, {
                contextualProblemAccess: false,
                contest: { id: 'contest' },
                teamRecordAccess: false,
                recordUid: 99,
            }),
        ).to.equal(true);
        expect(
            recordDetailRequiresDirectProblemAccess({
                contextualProblemAccess: false,
                tdoc: { id: 'contest' },
                teamRecordAccess: false,
                tsdoc: null,
            }),
        ).to.equal(
            recordDetailConnectionRequiresDirectProblemAccess(viewer, {
                contextualProblemAccess: false,
                contest: { id: 'contest' },
                teamRecordAccess: false,
                recordUid: 99,
            }),
        );
        expect(
            recordDetailRequiresDirectProblemAccess({
                contextualProblemAccess: false,
                tdoc: { id: 'contest' },
                teamRecordAccess: false,
                tsdoc: { attend: 1 },
            }),
        ).to.not.equal(
            recordDetailConnectionRequiresDirectProblemAccess(viewer, {
                contextualProblemAccess: false,
                contest: { id: 'contest' },
                teamRecordAccess: false,
                recordUid: 99,
            }),
        );
    });

    it('uses direct-stable for direct and referenced-card, and hides a hidden problem from a student', async () => {
        const student = makeUser('student');
        for (const kind of ['direct', 'referenced-card'] as const) {
            const { result, batch, calls } = await readHidden(student, { kind });
            expect(problemViewReadFace(student, { kind })).to.equal('direct-stable');
            expect(result).to.equal(null);
            expect(batch).to.deep.equal([]);
            expect(calls.direct).to.be.greaterThan(0);
            expect(calls.directBatch).to.be.greaterThan(0);
            expect(calls.container).to.equal(0);
            expect(calls.containerBatch).to.equal(0);
        }
    });

    it('does not switch referenced-card to the contest container face for an attending student', async () => {
        const student = makeUser('student');
        const contestContext = { kind: 'contest-membership' as const, tdoc: contestDoc(), tsdoc: { attend: 1 } };
        expect(problemViewReadFace(student, contestContext)).to.equal('container');
        expect(problemViewReadFace(student, { kind: 'referenced-card' })).to.equal('direct-stable');

        const contestRead = await readHidden(student, contestContext);
        expect(contestRead.result?.docId).to.equal(100);
        expect(contestRead.batch.map((doc) => doc.docId)).to.deep.equal([100]);
        expect(contestRead.calls.container).to.equal(1);
        expect(contestRead.calls.containerBatch).to.equal(1);
        expect(contestRead.calls.direct).to.equal(0);

        const cardRead = await readHidden(student, { kind: 'referenced-card' });
        expect(cardRead.result).to.equal(null);
        expect(cardRead.batch).to.deep.equal([]);
        expect(cardRead.calls.direct).to.be.greaterThan(0);
        expect(cardRead.calls.container).to.equal(0);
    });

    it('keeps homework membership on container even when the same user would fail canViewAllContestProblems', async () => {
        const student = makeUser('student');
        const ended = endedContestDoc();
        expect(canViewAllContestProblems(student, ended, null)).to.equal(false);
        expect(problemViewReadFace(student, { kind: 'contest-membership', tdoc: ended, tsdoc: null })).to.equal('direct-stable');
        expect(problemViewReadFace(student, { kind: 'homework-membership' })).to.equal('container');

        const homeworkRead = await readHidden(student, { kind: 'homework-membership' });
        expect(homeworkRead.result?.docId).to.equal(100);
        expect(homeworkRead.batch.map((doc) => doc.docId)).to.deep.equal([100]);
        expect(homeworkRead.calls.container).to.equal(1);
        expect(homeworkRead.calls.direct).to.equal(0);

        const contestRead = await readHidden(student, { kind: 'contest-membership', tdoc: ended, tsdoc: null });
        expect(contestRead.result).to.equal(null);
        expect(contestRead.batch).to.deep.equal([]);
        expect(contestRead.calls.direct).to.be.greaterThan(0);
        expect(contestRead.calls.container).to.equal(0);
    });

    it('uses container for contest membership when the list-handler predicate is true', async () => {
        const student = makeUser('student');
        const { result, calls } = await readHidden(student, {
            kind: 'contest-membership',
            tdoc: contestDoc(),
            tsdoc: { attend: 1 },
        });
        expect(result?.docId).to.equal(100);
        expect(calls.container).to.equal(1);
        expect(calls.direct).to.equal(0);
    });

    it('keeps ContestProblemListHandler on contest-membership and ContestDetailHandler off the list helper', () => {
        const contestSource = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/contest.ts'), 'utf8');
        const listBody = contestSource.slice(
            contestSource.indexOf('export class ContestProblemListHandler'),
            contestSource.indexOf('export class ContestEditHandler'),
        );
        expect(listBody).to.include("kind: 'contest-membership'");
        expect(listBody).to.include('problemViewReadFace(');
        expect(listBody).not.to.match(/const canViewAllContestProblems/);
        expect(listBody).not.to.include('PRIV.PRIV_EDIT_SYSTEM');

        const detailBody = contestSource.slice(
            contestSource.indexOf('export class ContestDetailHandler'),
            contestSource.indexOf('export class ContestPrintHandler'),
        );
        expect(detailBody).to.include('canPeekProblems');
        expect(detailBody).to.include('const canManageContest = this.canManageLoadedContest();');
        expect(contestSource).to.match(/canManageLoadedContest\(\)\s*\{\s*if \(!this\.tdoc\) return false;\s*if \(this\.teachAccess\) \{/);
        expect(contestSource).to.include('this.user.own(this.tdoc, true) || this.user.hasPerm(PERM.PERM_EDIT_CONTEST) || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)');
        expect(detailBody.slice(0, detailBody.indexOf('async postAttend'))).not.to.include('PRIV.PRIV_EDIT_SYSTEM');
        expect(detailBody).not.to.include('problemViewReadFace(');
        expect(detailBody).not.to.include('canViewAllContestProblems(');
    });

    it('uses managed-container pids only on direct-stable faces, not as a container substitute', async () => {
        liveProblem = {
            ...pdoc(100),
            docType: TYPE_PROBLEM,
            title: 'hidden',
            aclMutationRevision: 2,
            aclMutationLocks: [],
        };
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] }];
        const manager = makeUser('hidden-viewer');
        const student = makeUser('student', { _id: 99 });

        const managerCard = trackingAdapters();
        const managerCardResult = await readContextViewableProblem('system', manager, { kind: 'referenced-card' }, managerCard.adapters);
        expect(managerCardResult?.docId).to.equal(100);
        expect(managerCard.calls.direct).to.be.greaterThan(0);
        expect(managerCard.calls.container).to.equal(0);

        const studentCard = trackingAdapters();
        const studentCardResult = await readContextViewableProblem('system', student, { kind: 'referenced-card' }, studentCard.adapters);
        expect(studentCardResult).to.equal(null);
        expect(studentCard.calls.direct).to.be.greaterThan(0);
        expect(studentCard.calls.container).to.equal(0);

        const studentHomework = trackingAdapters();
        const studentHomeworkResult = await readContextViewableProblem('system', student, { kind: 'homework-membership' }, studentHomework.adapters);
        expect(studentHomeworkResult?.docId).to.equal(100);
        expect(studentHomework.calls.container).to.equal(1);
        expect(studentHomework.calls.direct).to.equal(0);
    });

    it('keeps the record detail ternary on the current attend vs tdoc fork', async () => {
        const student = makeUser('student');
        const withoutContest = await readHidden(student, {
            kind: 'record-detail',
            contextualProblemAccess: false,
            teamRecordAccess: false,
        });
        expect(withoutContest.result).to.equal(null);
        expect(withoutContest.calls.direct).to.be.greaterThan(0);
        expect(withoutContest.calls.container).to.equal(0);

        const attending = await readHidden(student, {
            kind: 'record-detail',
            contextualProblemAccess: false,
            tdoc: { id: 'contest' },
            teamRecordAccess: false,
            tsdoc: { attend: 1 },
        });
        expect(attending.result?.docId).to.equal(100);
        expect(attending.calls.container).to.equal(1);
        expect(attending.calls.direct).to.equal(0);

        const contextual = await readHidden(student, {
            kind: 'record-detail',
            contextualProblemAccess: true,
            teamRecordAccess: false,
        });
        expect(contextual.result?.docId).to.equal(100);
        expect(contextual.calls.container).to.equal(1);
    });

    it('allows authorized set records to use hidden problems in both HTTP and WebSocket', async () => {
        const student = makeUser('student');
        for (const kind of ['record-detail', 'record-detail-connection'] as const) {
            const checked = await readHidden(student, {
                kind,
                authorizedSetRecord: true,
                contextualProblemAccess: false,
                teamRecordAccess: false,
                recordUid: 99,
            });
            expect(checked.result?.docId).to.equal(100);
            expect(checked.calls.container).to.equal(1);
            expect(checked.calls.direct).to.equal(0);
        }
    });

    it('keeps the legacy record connection access on contest plus record-owner', async () => {
        const student = makeUser('student');
        const owner = await readHidden(student, {
            kind: 'record-detail-connection',
            contextualProblemAccess: false,
            contest: { id: 'contest' },
            teamRecordAccess: false,
            recordUid: student._id,
        });
        expect(owner.result?.docId).to.equal(100);
        expect(owner.calls.container).to.equal(1);
        expect(owner.calls.direct).to.equal(0);

        const outsider = await readHidden(student, {
            kind: 'record-detail-connection',
            contextualProblemAccess: false,
            contest: { id: 'contest' },
            teamRecordAccess: false,
            recordUid: 99,
        });
        expect(outsider.result).to.equal(null);
        expect(outsider.calls.direct).to.be.greaterThan(0);
        expect(outsider.calls.container).to.equal(0);

        const team = await readHidden(student, {
            kind: 'record-detail-connection',
            contextualProblemAccess: false,
            contest: { id: 'contest' },
            teamRecordAccess: true,
            recordUid: 99,
        });
        expect(team.result?.docId).to.equal(100);
        expect(team.calls.container).to.equal(1);
    });
});

describe('P2.11 ACL reload observability', () => {
    it('fails closed with one client-safe 403 while logging and preserving the original server error', async () => {
        const raw = new Error('database unavailable');
        const user = makeUser('creator', {
            _permitPids: new Set([901]),
            _authoredPids: new Set([900]),
            _maintainedPids: new Set([902]),
            _aclFencedPids: new Set([903]),
            _managedContainerPids: new Set([904]),
            _problemAclDomainId: 'system',
            _problemAclLoaded: true,
        });
        (global as any).Hydro.model.permits.loadAclForUser = async () => {
            throw raw;
        };

        const denied = await captureFailure(() => refreshProblemAcl(user, 'system'));

        expect(denied?.name).to.equal('PermissionError');
        expect(denied?.code).to.equal(403);
        expect(denied?.cause).to.equal(raw);
        expect(Object.prototype.propertyIsEnumerable.call(denied, 'cause')).to.equal(false);
        expect(Object.keys(denied)).not.to.include('cause');
        expect([...user._permitPids]).to.deep.equal([]);
        expect([...user._authoredPids]).to.deep.equal([]);
        expect([...user._maintainedPids]).to.deep.equal([]);
        expect([...user._aclFencedPids]).to.deep.equal([]);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(user._problemAclDomainId).to.equal(undefined);
        expect(user._problemAclLoaded).to.equal(false);
        expect(loggerErrorCalls).to.deep.equal([['Problem ACL reload failed domain=%s uid=%d error=%o', 'system', 42, raw]]);

        (global as any).Hydro.model.permits.loadAclForUser = async () => ({
            permitPids: [],
            authoredPids: new Set(),
            maintainedPids: new Set(),
            fencedPids: new Set(),
        });
        const invalid = await captureFailure(() => refreshProblemAcl(user, 'system'));
        expect(invalid?.name).to.equal(denied?.name);
        expect(invalid?.code).to.equal(denied?.code);
        expect(invalid?.params).to.deep.equal(denied?.params);
        expect(invalid?.cause).to.be.instanceOf(TypeError);
        expect(invalid?.cause?.message).to.equal('permits.loadAclForUser returned an invalid ACL snapshot');
        expect(loggerErrorCalls[1]?.slice(0, 3)).to.deep.equal(['Problem ACL reload failed domain=%s uid=%d error=%o', 'system', 42]);
        expect(loggerErrorCalls[1]?.[3]).to.equal(invalid?.cause);
    });
});

describe('P2.15 managed container hidden view and bank browse', () => {
    it('loads hung pids from owned contests, homework, course chapters, sections, and live problem-set refs', async () => {
        containerDocs = [
            { domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [11, 12] },
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, maintainer: [42], rule: 'homework', pids: [13] },
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'acm', pids: [99] },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                dag: [{ _id: 1, pids: [21], sections: [{ _id: 1, pids: [22] }], problemSetId: 'set-1', stageIds: [2] }],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-1',
                dag: [
                    { _id: 1, pids: [31] },
                    { _id: 2, pids: [32] },
                ],
            },
        ];
        const user = makeUser('student');
        await refreshProblemAcl(user, 'system');
        // Legacy maintainer without teach.collaborators (pid 13) is intentionally excluded after W4.
        expect([...user._managedContainerPids].sort((a, b) => a - b)).to.deep.equal([11, 12, 21, 22, 32]);
        expect(canViewProblem(user, pdoc(11))).to.equal(true);
        expect(canViewProblem(user, pdoc(13))).to.equal(false);
        expect(canViewProblem(user, pdoc(99))).to.equal(false);
        expect(canViewProblem(user, managedPdoc(22))).to.equal(true);
    });

    it('does not load another teacher contest without an edit-all contest permission', async () => {
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'acm', pids: [99] }];
        const user = makeUser('hidden-viewer');
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(canViewProblem(user, pdoc(99))).to.equal(false);
    });

    it('loads every non-homework contest when the caller can edit all contests', async () => {
        containerDocs = [
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'acm', pids: [41] },
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'homework', pids: [42] },
        ];
        const user = makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST] });
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([41]);
    });

    it('loads every homework when the caller can edit all homework', async () => {
        containerDocs = [
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'acm', pids: [41] },
            { domainId: 'system', docType: TYPE_CONTEST, owner: 7, rule: 'homework', pids: [42] },
        ];
        const user = makeUser('student', { extraPerms: [PERM.PERM_EDIT_HOMEWORK] });
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([42]);
    });

    it('skips container queries for problem-bank administrators', async () => {
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 1, rule: 'acm', pids: [1] }];
        const user = makeUser('admin');
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(containerFindCalls).to.deep.equal([]);
        expect(canViewProblem(user, pdoc(1))).to.equal(true);
    });

    it('does not treat invalid stageIds as the whole referenced problem set', async () => {
        containerDocs = [
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                docId: 'course-1',
                dag: [{ _id: 1, pids: [21], problemSetId: 'set-1', stageIds: [null] }],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-1',
                dag: [
                    { _id: 1, pids: [31] },
                    { _id: 2, pids: [32] },
                ],
            },
        ];
        const user = makeUser('student');
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([21]);
        expect(loggerWarnCalls.some((args) => args.includes('invalid-stage-ids'))).to.equal(true);
    });

    it('loads only matching live-ref stages and treats an empty stageIds list as the whole set', async () => {
        containerDocs = [
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                dag: [
                    { _id: 1, pids: [21], problemSetId: 'set-1', stageIds: [2] },
                    { _id: 2, pids: [22], problemSetId: 'set-2', stageIds: [] },
                ],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-1',
                dag: [
                    { _id: 1, pids: [31] },
                    { _id: 2, pids: [32] },
                ],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-2',
                dag: [
                    { _id: 1, pids: [41] },
                    { _id: 2, pids: [42] },
                ],
            },
        ];
        const user = makeUser('student');
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids].sort((a, b) => a - b)).to.deep.equal([21, 22, 32, 41, 42]);
    });

    it('loads every course when the caller can edit all courses', async () => {
        containerDocs = [
            { domainId: 'system', docType: TYPE_TRAINING, kind: 'course', owner: 7, dag: [{ _id: 1, pids: [55] }] },
            { domainId: 'system', docType: TYPE_TRAINING, kind: 'problem_set', owner: 7, dag: [{ _id: 1, pids: [66] }] },
        ];
        const user = makeUser('student', { extraPerms: [PERM.PERM_EDIT_COURSE] });
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids]).to.deep.equal([55]);
    });

    it('skips a missing or non-problem-set live reference without dropping direct course pids', async () => {
        containerDocs = [
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                docId: 'course-1',
                dag: [
                    { _id: 1, pids: [21], problemSetId: 'missing-set' },
                    { _id: 2, pids: [22], problemSetId: 'course-shaped' },
                ],
            },
            { domainId: 'system', docType: TYPE_TRAINING, kind: 'course', docId: 'course-shaped', dag: [{ _id: 1, pids: [88] }] },
        ];
        const user = makeUser('student');
        await refreshProblemAcl(user, 'system');
        expect([...user._managedContainerPids].sort((a, b) => a - b)).to.deep.equal([21, 22]);
        expect(loggerWarnCalls).to.have.length(2);
        expect(loggerWarnCalls[0][0]).to.equal('Managed container live-ref skipped domain=%s uid=%d courseDocId=%s problemSetId=%s reason=%s');
    });

    it('projects only minimal DAG fields in loadManagedContainerPids without fetching full dag documents', async () => {
        containerDocs = [
            { domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [11] },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                docId: 'course-1',
                dag: [{ _id: 1, title: 'Heavy', pids: [21], sections: [{ _id: 1, pids: [22] }], problemSetId: 'set-1', stageIds: [2] }],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-1',
                dag: [{ _id: 2, title: 'Heavy Stage', pids: [32] }],
            },
        ];
        const user = makeUser('student');
        await refreshProblemAcl(user, 'system');

        expect(containerFindCalls).to.have.length(4);
        expect(containerFindCalls[0].options?.projection).to.deep.equal({ pids: 1, docId: 1 });
        expect(containerFindCalls[1].options?.projection).to.deep.equal({
            docId: 1,
            'dag.pids': 1,
            'dag.sections.pids': 1,
            'dag.problemSetId': 1,
            'dag.stageIds': 1,
        });
        expect(containerFindCalls[2].options?.projection).to.deep.equal({
            docId: 1,
            owner: 1,
            kind: 1,
            'dag._id': 1,
            'dag.pids': 1,
            'dag.sections.pids': 1,
        });
        expect(containerFindCalls[3].options?.projection).to.deep.equal({
            docId: 1,
            owner: 1,
            kind: 1,
            'dag._id': 1,
            'dag.pids': 1,
            'dag.sections.pids': 1,
        });
    });

    it('skips managed container scans when includeManagedContainers is false and fails closed on hidden views', async () => {
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] }];
        const user = makeUser('student', { _managedContainerPids: new Set([100]), _managedContainerPidsLoaded: true });

        await refreshProblemAcl(user, 'system', { includeManagedContainers: false });

        expect(containerFindCalls).to.deep.equal([]);
        expect(user._managedContainerPidsLoaded).to.equal(false);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(canViewProblem(user, pdoc(100))).to.equal(false);
        expect(canViewProblem(user, pdoc(100, 7, false))).to.equal(true);
    });

    it('skips managed container queries on public reads, direct-grant hidden reads, and write/maintain/self-check stable reads', async () => {
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] }];
        const readLive = () => async (filter?: any) => (!filter || matchesGuardedFilter(liveProblem, filter) ? structuredClone(liveProblem) : null);

        // 1. Public problem view
        liveProblem = { ...pdoc(100, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        const publicRes = await readStableViewableProblem(
            'system',
            makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST, PERM.PERM_EDIT_COURSE] }),
            readLive(),
        );
        expect(publicRes?.docId).to.equal(100);
        expect(containerFindCalls).to.deep.equal([]);

        // 2. Hidden problem with direct permit grant
        liveProblem = { ...pdoc(100, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100] });
        const permitRes = await readStableViewableProblem(
            'system',
            makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST, PERM.PERM_EDIT_COURSE] }),
            readLive(),
        );
        expect(permitRes?.docId).to.equal(100);
        expect(containerFindCalls).to.deep.equal([]);

        // 3. Batch public read
        const batchDocs = [
            { ...pdoc(101, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
            { ...pdoc(102, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
        ];
        const batchRes = await readStableViewableProblems(
            'system',
            makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST, PERM.PERM_EDIT_COURSE] }),
            [101, 102],
            async (filter: any) =>
                filter.docId?.$in
                    ? structuredClone(batchDocs.filter((doc) => filter.docId.$in.includes(doc.docId)))
                    : structuredClone(batchDocs.filter((doc) => filter.$or.some((term: any) => matchesGuardedFilter(doc, term)))),
        );
        expect(batchRes.map((doc) => doc.docId)).to.deep.equal([101, 102]);
        expect(containerFindCalls).to.deep.equal([]);

        // 4. Maintain / capability / self-check / write-claim
        liveProblem = { ...pdoc(100, 42, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], maintained: [100] });
        const maintainerUser = makeUser('creator', { extraPerms: [PERM.PERM_EDIT_CONTEST, PERM.PERM_EDIT_COURSE] });
        expect((await readStableMaintainableProblem('system', maintainerUser, readLive()))?.docId).to.equal(100);
        expect((await readStableEditableProblem('system', maintainerUser, readLive()))?.docId).to.equal(100);
        expect((await access.readStableSelfCheckProblem('system', maintainerUser, readLive()))?.docId).to.equal(100);
        const claim = await access.acquireProblemWriteClaim(maintainerUser, structuredClone(liveProblem), 'req-no-containers', 'edit');
        expect(claim?.pid).to.equal(100);
        expect(containerFindCalls).to.deep.equal([]);
    });

    it('uses targeted point queries for single hidden problem managed-container checks including sections, live refs, and concurrent hiding', async () => {
        const readLive = () => async (filter?: any) => (!filter || matchesGuardedFilter(liveProblem, filter) ? structuredClone(liveProblem) : null);
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot();

        // Contest point query stops after Step 1 (contest + direct course chapter queries, both filtered by pid)
        containerDocs = [
            { domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] },
            { domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [200] },
        ];
        liveProblem = { ...pdoc(100, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 2, aclMutationLocks: [] };
        const contestTeacher = makeUser('student', { extraPerms: [PERM.PERM_EDIT_CONTEST] });
        const fromContest = await readStableViewableProblem('system', contestTeacher, readLive());
        expect(fromContest?.docId).to.equal(100);
        expect(containerFindCalls).to.have.length(2);
        expect(containerFindCalls[0].filter.pids).to.equal(100);
        expect(containerFindCalls[1].filter['dag.pids']).to.equal(100);

        // Live-ref problemSet stage filtering
        containerFindCalls.length = 0;
        containerDocs = [
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'course',
                owner: 42,
                docId: 'course-1',
                dag: [{ _id: 1, pids: [], sections: [{ _id: 1, pids: [105] }], problemSetId: 'set-1', stageIds: [2] }],
            },
            {
                domainId: 'system',
                docType: TYPE_TRAINING,
                kind: 'problem_set',
                docId: 'set-1',
                dag: [
                    { _id: 1, pids: [106] },
                    { _id: 2, pids: [107] },
                ],
            },
        ];
        liveProblem = { ...pdoc(105, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        expect((await readStableViewableProblem('system', makeUser('student'), readLive()))?.docId).to.equal(105);

        liveProblem = { ...pdoc(106, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        expect(await readStableViewableProblem('system', makeUser('student'), readLive())).to.equal(null);

        liveProblem = { ...pdoc(107, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        expect((await readStableViewableProblem('system', makeUser('student'), readLive()))?.docId).to.equal(107);

        // Public initial read flipping to hidden on stable read still enforces managed container check
        containerFindCalls.length = 0;
        let readCount = 0;
        const flippingRead = async (filter?: any) => {
            readCount++;
            if (!filter) return { ...pdoc(107, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
            return { ...pdoc(107, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        };
        const flippedAllowed = await readStableViewableProblem('system', makeUser('student'), flippingRead);
        expect(readCount).to.equal(2);
        expect(flippedAllowed?.docId).to.equal(107);

        const flippingDeniedRead = async (filter?: any) => {
            if (!filter) return { ...pdoc(106, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
            return { ...pdoc(106, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        };
        expect(await readStableViewableProblem('system', makeUser('student'), flippingDeniedRead)).to.equal(null);

        // Concurrent hidden managed-container read + public read on the same user keeps canViewProblem true on the hidden task
        const sharedUser = makeUser('student');
        const hidden105 = { ...pdoc(105, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        const public108 = { ...pdoc(108, 7, false), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        const [concurrentHidden, concurrentPublic] = await Promise.all([
            (async () => {
                const loaded = await readStableViewableProblem('system', sharedUser, async () => structuredClone(hidden105));
                expect(loaded?.docId).to.equal(105);
                expect(canViewProblem(sharedUser, loaded!)).to.equal(true);
                return loaded;
            })(),
            readStableViewableProblem('system', sharedUser, async () => structuredClone(public108)),
        ]);
        expect(concurrentHidden?.docId).to.equal(105);
        expect(concurrentPublic?.docId).to.equal(108);

        // Defect 1(a): Concurrent reads for the SAME hidden managed-container PID neither wipe sibling direct views nor bypass revocation
        const samePidUser = makeUser('student', { _managedContainerPidsLoaded: false });
        let releaseSecondRefresh!: () => void;
        const secondRefreshReady = new Promise<void>((done) => {
            releaseSecondRefresh = done;
        });
        let samePidLoads = 0;
        const prevLoadAcl = (global as any).Hydro.model.permits.loadAclForUser;
        try {
            (global as any).Hydro.model.permits.loadAclForUser = async () => {
                samePidLoads++;
                if (samePidLoads === 2) {
                    // Wait until task1 has authorized and published to ALS, then revoke container before task2 checks
                    await secondRefreshReady;
                }
                return aclSnapshot();
            };
            const [firstSamePid, secondSamePid] = await Promise.all([
                (async () => {
                    const loaded = await readStableViewableProblem('system', samePidUser, async () => structuredClone(hidden105));
                    expect(loaded?.docId).to.equal(105);
                    containerDocs = [];
                    releaseSecondRefresh();
                    // Allow task2 to proceed while task1 verifies canViewProblem on its already-returned doc
                    await Promise.resolve();
                    expect(canViewProblem(samePidUser, loaded!)).to.equal(true);
                    return loaded;
                })(),
                readStableViewableProblem('system', samePidUser, async () => structuredClone(hidden105)),
            ]);
            expect(firstSamePid?.docId).to.equal(105);
            expect(secondSamePid).to.equal(null);
        } finally {
            (global as any).Hydro.model.permits.loadAclForUser = prevLoadAcl;
        }

        // Defect 1(b): Batch retry with >=2 hidden managed-container problems keeps attempt-0 canViewProblem true and denies revoked attempt-1
        containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100, 101] }];
        const batchHiddenDocs = [
            { ...pdoc(100, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
            { ...pdoc(101, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 0, aclMutationLocks: [] },
        ];
        const batchUser = makeUser('student', { _managedContainerPidsLoaded: false });
        let batchFinalReads = 0;
        const batchRetryResult = await readStableViewableProblems('system', batchUser, [100, 101], async (filter: any) => {
            if (filter.docId?.$in) return structuredClone(batchHiddenDocs.filter((doc) => filter.docId.$in.includes(doc.docId)));
            if (batchFinalReads++ === 0) {
                batchHiddenDocs[1].aclMutationRevision = 1;
                containerDocs = [{ domainId: 'system', docType: TYPE_CONTEST, owner: 42, rule: 'acm', pids: [100] }];
            }
            return structuredClone(batchHiddenDocs.filter((doc) => filter.$or.some((term: any) => matchesGuardedFilter(doc, term))));
        });
        expect(batchRetryResult.map((doc) => doc.docId)).to.deep.equal([100]);
        expect(canViewProblem(batchUser, batchRetryResult[0])).to.equal(true);
        expect(canViewProblem(batchUser, pdoc(101))).to.equal(false);

        // Defect 1(c): Stable reads preserve preloaded _managedContainerPids for other hidden problems without container scans,
        // while live hidden stable reads still reject revoked stale preloaded container entries
        containerFindCalls.length = 0;
        containerDocs = [];
        liveProblem = { ...pdoc(100, 42, false), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot({ permits: [100], maintained: [100] });
        const preloadedTeacher = makeUser('creator', {
            extraPerms: [PERM.PERM_EDIT_CONTEST, PERM.PERM_EDIT_COURSE],
            _managedContainerPids: new Set([555]),
            _managedContainerPidsLoaded: true,
        });
        expect((await readStableViewableProblem('system', preloadedTeacher, readLive()))?.docId).to.equal(100);
        expect(preloadedTeacher._managedContainerPidsLoaded).to.equal(true);
        expect(canViewProblem(preloadedTeacher, pdoc(555))).to.equal(true);

        expect((await readStableMaintainableProblem('system', preloadedTeacher, readLive()))?.docId).to.equal(100);
        expect((await readStableEditableProblem('system', preloadedTeacher, readLive()))?.docId).to.equal(100);
        expect((await access.readStableSelfCheckProblem('system', preloadedTeacher, readLive()))?.docId).to.equal(100);
        expect((await access.acquireProblemWriteClaim(preloadedTeacher, structuredClone(liveProblem), 'req-keep-preloaded', 'edit'))?.pid).to.equal(
            100,
        );
        expect(containerFindCalls).to.deep.equal([]);
        expect(preloadedTeacher._managedContainerPidsLoaded).to.equal(true);
        expect(canViewProblem(preloadedTeacher, pdoc(555))).to.equal(true);

        // Live stable read for hidden 555 does NOT trust stale preloaded _managedContainerPids when container was revoked
        liveProblem = { ...pdoc(555, 7, true), docType: TYPE_PROBLEM, aclMutationRevision: 1, aclMutationLocks: [] };
        (global as any).Hydro.model.permits.loadAclForUser = async () => aclSnapshot();
        expect(await readStableViewableProblem('system', preloadedTeacher, readLive())).to.equal(null);
        expect(preloadedTeacher._managedContainerPids.has(555)).to.equal(false);
    });
});

describe('P2.11 problem selection assertion', () => {
    it('accepts only successfully loaded ACL state for the authoritative domain', () => {
        expect(() => assertProblemAclDomain(makeUser('creator'), 'system')).not.to.throw();
        expect(() => assertProblemAclDomain(makeUser('creator', { _problemAclLoaded: false }), 'system')).to.throw(/permission/i);
        expect(() => assertProblemAclDomain(makeUser('creator'), 'course-domain')).to.throw(/permission/i);
    });

    it('deduplicates new pids, skips grandfathered pids, and checks one scoped count', async () => {
        countResult = 1;
        const user = makeUser('creator', { _maintainedPids: new Set([20]) });
        await assertProblemBankSelection('system', [10, 20, 20], user, [10]);
        expect(selectionReadCalls).to.have.length(1);
        expect(selectionReadCalls[0].filter).to.deep.include({
            domainId: 'system',
            docType: TYPE_PROBLEM,
            docId: { $in: [10, 20] },
        });
        expect(countCalls).to.deep.equal([
            {
                domainId: 'system',
                docType: TYPE_PROBLEM,
                query: {
                    $and: [buildProblemContainerSelectionScope(user), { docId: { $in: [20] }, archivedAt: { $exists: false } }],
                },
            },
        ]);
    });

    it('lets contribution ranges browse a problem without granting container placement', async () => {
        const user = makeUser('student', { _dataContributionPids: new Set([20]), _tagContributionPids: new Set([21]) });
        expect(buildProblemBankScope(user)).to.deep.equal({
            $and: [{ docId: { $in: [20, 21] } }, { 'aclMutationLocks.uid': { $ne: 42 } }],
        });
        expect(buildProblemContainerSelectionScope(user)).to.deep.equal({ docId: { $in: [] } });

        const error = await captureFailure(() => assertProblemBankSelection('system', [20], user));
        expect(error?.name).to.equal('PermissionError');
        expect(countCalls).to.deep.equal([
            {
                domainId: 'system',
                docType: TYPE_PROBLEM,
                query: {
                    $and: [buildProblemContainerSelectionScope(user), { docId: { $in: [20] }, archivedAt: { $exists: false } }],
                },
            },
        ]);
    });

    it('allows an all-grandfathered ready selection without requiring current browse ability', async () => {
        await assertProblemBankSelection('system', [10, 10], makeUser('student'), [10]);
        expect(countCalls).to.deep.equal([]);
        expect(selectionReadCalls).to.have.length(1);
    });

    it('checks the authoritative ACL domain before an all-grandfathered early return', async () => {
        const error = await captureFailure(() => assertProblemBankSelection('course-domain', [10], makeUser('student'), [10]));
        expect(error?.name).to.equal('PermissionError');
        expect(countCalls).to.deep.equal([]);
        expect(selectionReadCalls).to.deep.equal([]);
    });

    it('rejects missing or out-of-scope selections with the same non-disclosing permission error', async () => {
        const user = makeUser('creator');
        countResult = 0;
        const missing = await captureFailure(() => assertProblemBankSelection('system', [10], user));
        const outOfScope = await captureFailure(() => assertProblemBankSelection('system', [99], user));
        expect(missing?.name).to.equal('PermissionError');
        expect(outOfScope?.name).to.equal('PermissionError');
        expect(missing?.params).to.deep.equal(outOfScope?.params);
        expect(String(missing)).not.to.include('10');
        expect(String(outOfScope)).not.to.include('99');
    });

    it('runs scoped document.count BEFORE querying ready-gate candidates so out-of-scope drafts do not leak pids', async () => {
        selectionNotReady = {
            domainId: 'system',
            docId: 99,
            pid: 'F99',
            problemKind: 'function',
            structureRevision: 1,
        };
        countResult = 0;
        const error = await captureFailure(() => assertProblemBankSelection('system', [99], makeUser('creator')));
        expect(error?.name).to.equal('PermissionError');
        expect(String(error)).not.to.include('F99');
        expect(selectionReadCalls).to.deep.equal([]);
        expect(countCalls).to.have.length(1);
    });

    it('rejects any newly added pid before Mongo when the user cannot browse', async () => {
        const error = await captureFailure(() => assertProblemBankSelection('system', [20], makeUser('student'), [10]));
        expect(error?.name).to.equal('PermissionError');
        expect(countCalls).to.deep.equal([]);
        expect(selectionReadCalls).to.deep.equal([]);
    });

    it('fails closed before Mongo when non-admin ACL state belongs to another domain', async () => {
        const error = await captureFailure(() => assertProblemBankSelection('course-domain', [20], makeUser('creator')));
        expect(error?.name).to.equal('PermissionError');
        expect(countCalls).to.deep.equal([]);
        expect(selectionReadCalls).to.deep.equal([]);
    });

    it('also rejects an administrator selection when its loaded ACL belongs to another domain', async () => {
        const error = await captureFailure(() => assertProblemBankSelection('course-domain', [20], makeUser('admin')));
        expect(error?.name).to.equal('PermissionError');
        expect(countCalls).to.deep.equal([]);
        expect(selectionReadCalls).to.deep.equal([]);
    });

    it('rejects a non-ready code evaluation problem even when it is grandfathered', async () => {
        selectionNotReady = {
            domainId: 'system',
            docId: 10,
            pid: 'F10',
            problemKind: 'function',
            structureRevision: 4,
        };

        const error = await captureFailure(() => assertProblemBankSelection('system', [10], makeUser('student'), [10]));
        const presented = presentSelectionError(error);

        expect(error?.name).to.equal('ValidationError');
        expect(presented.error.name).to.equal('ValidationError');
        expect(presented.error.message).to.include('F10');
        expect(presented.error.message).to.include('尚未就绪');
        expect(presented.error.message).to.include('代码评测题草稿尚未完成');
        expect(countCalls).to.deep.equal([]);
        expect(loggerWarnCalls).to.have.length(1);
        expect(loggerWarnCalls[0].slice(0, 7)).to.deep.equal([
            'Problem selection ready gate rejected domain=%s pid=%s docId=%d problemKind=%s actor=%d stage=container-reference structureRevision=%s result=not-ready error=%o',
            'system',
            'F10',
            10,
            'function',
            42,
            4,
        ]);
        expect(loggerWarnCalls[0][7]).to.be.instanceOf(Error);
    });

    it('loads structured programming statements into the container readiness gate', async () => {
        selectionNotReady = {
            domainId: 'system',
            docId: 10,
            pid: 'P10',
            problemKind: 'programming',
            structureRevision: 4,
            statementFormat: 'structured-v1',
            programmingStatement: {
                schemaVersion: 1,
                locale: 'zh-CN',
                background: { state: 'undecided', content: '' },
                description: { state: 'undecided', content: '' },
                input: { state: 'undecided', content: '' },
                output: { state: 'undecided', content: '' },
                examples: { state: 'undecided', items: [] },
                hints: { state: 'undecided', content: '' },
            },
            content: '',
            config: { type: 'default', time: '1s', memory: '256m', subtasks: [] },
            data: [],
        };

        const error = await captureFailure(() => assertProblemBankSelection('system', [10], makeUser('student'), [10]));
        const presented = presentSelectionError(error);

        expect(error?.name).to.equal('ValidationError');
        expect(presented.error.name).to.equal('ValidationError');
        expect(presented.error.message).to.include('P10');
        expect(presented.error.message).to.include('尚未就绪');
        expect(presented.error.message).to.include('仍有未确认的题面区块');
        expect(presented.error.message).to.include('背景');
        expect(presented.error.message).to.include('提示');
        expect(selectionReadCalls[0].filter.$or).to.deep.include({ statementFormat: 'structured-v1' });
        expect(loggerWarnCalls).to.have.length(1);
    });

    it('rejects invalid selected ids before any database query', async () => {
        const error = await captureFailure(() => assertProblemBankSelection('system', [Number.NaN], makeUser('creator')));
        expect(error?.name).to.equal('PermissionError');
        expect(selectionReadCalls).to.deep.equal([]);
        expect(countCalls).to.deep.equal([]);
    });
});

describe('P2.11 ProblemModel public surface', () => {
    const source = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem.ts'), 'utf8');

    it('exposes stable plugin wrappers and delegates concrete viewing to the ACL helper', () => {
        for (const method of [
            'assertProblemAclDomain',
            'isProblemBankAdmin',
            'canCreateAllProblemKinds',
            'canCreateManagedProgrammingDraft',
            'canImportProblems',
            'canAssignManagedAuthor',
            'canBrowseProblemBank',
            'buildProblemBankScope',
            'loadManagedContainerPids',
            'canMaintainProblem',
            'canSubmitProblem',
            'assertProblemBankSelection',
            'getMaintainableAuthorized',
            'getViewableAuthorized',
        ]) {
            expect(source).to.match(new RegExp(`static (?:async )?${method}\\(`));
        }
        expect(source).to.include('return canViewProblem(udoc, pdoc);');
        expect(readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem-access.ts'), 'utf8')).not.to.match(
            /hasPerm\(PERM\.PERM_VIEW_PROBLEM_HIDDEN\)/,
        );
        expect(readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem-access.ts'), 'utf8')).to.include(
            'user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK)',
        );
        expect(readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem-access.ts'), 'utf8')).to.include(
            'Problem {0} is not ready to hang in a course, contest, homework, or training. {1}',
        );
        expect(readFileSync(resolve(process.cwd(), 'packages/krypton-permits/src/preload.ts'), 'utf8')).to.include(
            'user._managedContainerPids = managedContainerPids;',
        );
        expect(readFileSync(resolve(process.cwd(), 'packages/krypton-permits/index.ts'), 'utf8')).to.include(
            'problem.loadManagedContainerPids(user, loadedDomainId)',
        );
        expect(source).to.include('readStableViewableProblem(domainId, user, read)');
        expect(source).to.include('readStableMaintainableProblem(domainId, user, read)');
        expect(source).to.include('PROBLEM_ACL_INTERNAL_FIELDS');
        expect(source).not.to.include('pdoc.maintainer?.includes(udoc._id)');
        expect(source).not.to.include('i.maintainer?.includes(canViewHidden as any)');
    });

    it('loads publication state before both stable editor and write-claim authorization checks', () => {
        const capabilityStart = source.indexOf('static async getCapabilityAuthorized(');
        const capabilityEnd = source.indexOf('\n    /** Sensitive editor read for managed authors', capabilityStart);
        const capabilitySource = source.slice(capabilityStart, capabilityEnd);
        for (const field of ["'authoringMode'", "'hidden'", "'pidNamespaceId'", "'managedAuthoring'"]) {
            expect(capabilitySource).to.include(field);
        }

        const editableStart = source.indexOf('static async getEditableAuthorized(');
        const editableEnd = source.indexOf('\n    static getMulti(', editableStart);
        const editableSource = source.slice(editableStart, editableEnd);
        expect(editableSource).to.include("getCapabilityAuthorized(domainId, pid, user, 'content', projection, rawConfig)");

        const claimStart = source.indexOf('static async beginAuthorizedWriteClaim(');
        const claimEnd = source.indexOf('\n    static async withAuthorizedWriteClaim(', claimStart);
        const claimSource = source.slice(claimStart, claimEnd);
        expect(claimSource).to.include("'authoringMode',");
        expect(claimSource).to.include("'hidden',");
        expect(claimSource).to.include("'managedAuthoring',");
    });
});

describe('P2.11 stable direct-read entry contracts', () => {
    const readSource = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');
    const recordSource = readSource('packages/hydrooj/src/handler/record.ts');
    const referenceSource = readSource('packages/hydrooj/src/handler/problem-reference.ts');
    const homeSource = readSource('packages/hydrooj/src/handler/home.ts');
    const userSource = readSource('packages/hydrooj/src/handler/user.ts');
    const discussionSource = readSource('packages/hydrooj/src/model/discussion.ts');
    const mediaSource = readSource('packages/ui-default/index.ts');
    const permitsSource = readSource('packages/krypton-permits/src/handler.ts');

    it('routes record, referenced-problem, starred, and permit-inbox reads through the stable helper', () => {
        expect(recordSource).not.to.include('problem.canViewBy(');
        expect(recordSource).to.include('problem.getListViewableAuthorized(');
        expect(recordSource).to.include('problem.getViewableAuthorized(');
        expect(recordSource).to.include("kind: 'record-detail'");
        expect(recordSource).to.include("kind: 'record-detail-connection'");
        expect(referenceSource).to.include("kind: 'referenced-card'");
        expect(referenceSource).to.include('readContextViewableProblems(');
        expect(referenceSource).to.include('problem.getList(');
        expect(referenceSource).not.to.include('problem.canViewBy(');
        expect(homeSource).to.include('ProblemModel.getListViewableAuthorized(');
        expect(userSource).to.include('problem.getListViewableAuthorized(');
        expect(discussionSource).to.include('problem.getViewableAuthorized(');
        expect(mediaSource).to.include('ProblemModel.getViewableAuthorized(');
        expect(permitsSource).to.include('ProblemModel.getListViewableAuthorized(');
    });
});

describe('P2.11 startup contracts', () => {
    const loaderSource = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/loader.ts'), 'utf8');
    const settingSource = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/setting.ts'), 'utf8');

    it('loads krypton-permits as a builtin before request-serving UI addons', () => {
        const permits = loaderSource.indexOf("path.resolve(__dirname, '..', '..', 'krypton-permits')");
        const ui = loaderSource.indexOf("path.resolve(__dirname, '..', '..', 'ui-next')");
        expect(permits).to.be.greaterThan(-1);
        expect(permits).to.be.lessThan(ui);
    });

    it('keeps problem.hideBank default-on only as a deprecated compatibility setting', () => {
        expect(settingSource).to.match(/Setting\(\s*'setting_basic',\s*'problem\.hideBank',\s*true/);
        expect(settingSource).to.match(/@deprecated[\s\S]{0,500}problem\.hideBank/);
        expect(settingSource).to.match(/not an authorization[\s\S]{0,700}problem\.hideBank/i);
    });
});
