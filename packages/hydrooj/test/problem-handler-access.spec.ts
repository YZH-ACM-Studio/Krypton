import { createDraftConfig, INITIAL_SOURCE_TEMPLATES, isRecord, paperLinkAt, templateSourceHash } from '@hydrooj/common';
import { isProblemConfigFilename } from '@hydrooj/common/cases';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { localizeError, localizeErrorParameter, localizedErrorText, param as realParam, Types as realTypes } from '@hydrooj/framework';
import { after as afterAll, before as beforeAll, beforeEach, describe, it } from 'node:test';
import type { TokenDoc } from '../src/interface';
import { selectPracticeIssueTargets, type PracticeIssueIdentity } from '../src/lib/practice-issue-targets';
import { getParticipationMode } from '../src/model/contest-participation';
import { managedProblemPatchCapability } from '../src/model/managed-problem-patch';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: { hash: {} }, ui: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.model.mindmap = {
    async hasPublishedPublicMindmapNode(ids: unknown) {
        return Array.isArray(ids) && ids.length > 0;
    },
};
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.module.hash ||= {};
(global as any).Hydro.ui ||= {};

const PERM = {
    PERM_CREATE_PROBLEM: 1n,
    PERM_VIEW_PROBLEM: 2n,
    PERM_VIEW_PROBLEM_HIDDEN: 4n,
    PERM_EDIT_PROBLEM_SELF: 8n,
    PERM_EDIT_PROBLEM: 16n,
    PERM_READ_PROBLEM_DATA: 32n,
    PERM_CREATE_PROGRAMMING_DRAFT: 64n,
    PERM_SUBMIT_PROBLEM: 128n,
    PERM_REJUDGE_PROBLEM: 256n,
};
const PRIV = {
    PRIV_EDIT_SYSTEM: 1,
    PRIV_USER_PROFILE: 2,
    PRIV_READ_PROBLEM_DATA: 4,
};

class TestPermissionError extends Error {
    name = 'PermissionError';
    params: unknown[];

    constructor(...params: unknown[]) {
        super('permission denied');
        this.params = params;
    }
}

class GenericError extends Error {}

const errors = new Proxy(
    { localizeError, localizeErrorParameter, localizedErrorText, PermissionError: TestPermissionError },
    {
        get(target, key: string) {
            return target[key] || GenericError;
        },
    },
);

const calls = {
    add: [] as any[],
    archive: [] as any[],
    count: [] as any[],
    claims: [] as any[],
    copy: [] as any[],
    edit: [] as any[],
    get: [] as any[],
    getCapabilityAuthorized: [] as any[],
    getEditableAuthorized: [] as any[],
    getMaintainableAuthorized: [] as any[],
    getViewableAuthorized: [] as any[],
    getMulti: [] as any[],
    inc: [] as any[],
    knowledgeMaterializations: [] as any[],
    maintain: [] as any[],
    manualStatus: [] as any[],
    oplog: [] as any[],
    provider: [] as any[],
    permits: [] as any[],
    publish: [] as any[],
    random: [] as any[],
    refresh: [] as any[],
    recordAdd: [] as any[],
    recordGetMulti: [] as any[],
    recordJudge: [] as any[],
    recordReset: [] as any[],
    renameFile: [] as any[],
    status: [] as any[],
    statementSaves: [] as any[],
    structuredMetadataSaves: [] as any[],
    structuredSaves: [] as any[],
    tagNormalizations: [] as any[],
    tagUnlocks: [] as any[],
    contestUpdates: [] as any[],
    storageGet: [] as any[],
    storageGetMeta: [] as any[],
    storagePut: [] as any[],
    storageSign: [] as any[],
    storageSignLinks: [] as any[],
    pidNamespaceMembers: [] as any[],
    practiceContextAssertions: [] as any[],
    practiceContextAccess: [] as any[],
    practiceContextIssues: [] as any[],
    practicePolicyReads: [] as any[],
    practiceTargetAccess: [] as any[],
    virtualOwnerSets: [] as any[],
};
let virtualAccountCatalog: Array<{ uid: number; uname: string; active: boolean; bio?: string }> = [];
const virtualUserIds = new Set<number>();
const schoolBankMap = new Map<number, { sharedBy: number; sharedAt: Date }>();
let getMultiResults: any[][] = [];
let recordGetMultiResults: any[][] = [];
let getResults: any[] = [];
let maintainableResults: any[] = [];
let countResult = 0;
let maintainResult = false;
let claimAllowed = true;
let permitResults: any[] = [];
let completedDataContributorUids: number[] = [];
let missingUserIds = new Set<number>();
let managedTrainingPlacementResults: any[] = [];
let knowledgeMapResults: any[] = [];
let managedPublishResult: any = null;
let managedPublicationPreviewError: Error | null = null;
let activeDataWriteContainers: any[] = [];
const statementTokens = new Map<string, TokenDoc>();
let pendingContributionRows: any[] = [];
let practiceContextResult: any;
let practiceLatestRevision: any;
let practiceContainer: any;
const createKinds: string[] = [];
const knowledgeMapId = '64a000000000000000000001';
const knowledgeMapTitle = '算法知识图谱';

function cursor(docs: any[] = []) {
    const state: { skip: number; limit: number; sort: Record<string, 1 | -1> | null } = {
        skip: 0,
        limit: Infinity,
        sort: null,
    };
    const value: any = {
        hint() {
            return value;
        },
        limit(limit: number) {
            state.limit = limit;
            return value;
        },
        project() {
            return value;
        },
        skip(skip: number) {
            state.skip = skip;
            return value;
        },
        sort(sort: Record<string, 1 | -1>) {
            state.sort = sort;
            return value;
        },
        async count() {
            return countResult;
        },
        async toArray() {
            const sorted = state.sort
                ? [...docs].sort((left, right) => {
                      for (const [key, direction] of Object.entries(state.sort)) {
                          if (left[key] < right[key]) return -direction;
                          if (left[key] > right[key]) return direction;
                      }
                      return 0;
                  })
                : docs;
            return sorted.slice(state.skip, state.skip + state.limit);
        },
    };
    return value;
}

const problemStub = {
    PROJECTION_PUBLIC: ['domainId', 'docId', 'pid'],
    PROJECTION_MANAGED_BANK: ['domainId', 'docId', 'pid', 'sourceMeta', 'managedAuthoring'],
    PROJECTION_MANAGED_EDITOR: ['domainId', 'docId', 'pid', 'sourceMeta', 'managedAuthoring'],
    assertProblemAclDomain(user: any, domainId: string) {
        if (user._problemAclDomainId !== domainId) throw new TestPermissionError(PERM.PERM_CREATE_PROBLEM);
    },
    assertProblemBankSelection: async () => undefined,
    buildProblemBankScope: (user: any) => user.scope || { docId: { $in: [] } },
    canBrowseProblemBank: (user: any) => user.canBrowse === true,
    canCreateAllProblemKinds: (user: any) =>
        user.admin === true || user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || user.hasPerm?.(PERM.PERM_CREATE_PROBLEM) === true,
    canCreateManagedProgrammingDraft: (user: any) =>
        user.admin === true ||
        user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true ||
        user.hasPerm?.(PERM.PERM_CREATE_PROBLEM) === true ||
        user.hasPerm?.(PERM.PERM_CREATE_PROGRAMMING_DRAFT) === true,
    canImportProblems: (user: any) =>
        user.admin === true || user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || user.hasPerm?.(PERM.PERM_CREATE_PROBLEM) === true,
    canAssignManagedAuthor: (user: any) => user.admin === true || user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true,
    canMaintainProblem(user: any, pdoc: any) {
        calls.maintain.push({ user, pdoc });
        return maintainResult;
    },
    canEditProblemContent(user: any, pdoc: any) {
        calls.maintain.push({ user, pdoc, capability: 'content' });
        return user.canEditContent ?? maintainResult;
    },
    canEditProblemData: (user: any) => user.canEditData ?? user.canEditContent ?? maintainResult,
    canEditProblemTags: (user: any, _pdoc?: any) => user.canEditTags ?? user.canEditContent ?? maintainResult,
    canOpenProblemWorkspace(user: any) {
        return (
            (user.canEditContent ?? maintainResult) ||
            (user.canEditData ?? user.canEditContent ?? maintainResult) ||
            (user.canEditTags ?? user.canEditContent ?? maintainResult) ||
            (user.canManageContributions ?? maintainResult)
        );
    },
    canEditProblemMetadata: (user: any, _pdoc?: any) => user.canEditMetadata ?? maintainResult,
    async setVirtualOwner(domainId: string, docId: number, input: any) {
        calls.virtualOwnerSets.push({ domainId, docId, ...input });
        const raw = typeof input.targetUid === 'string' ? Number(input.targetUid.trim()) : Number(input.targetUid);
        const matched = virtualAccountCatalog.find((item) => item.uid === raw);
        return {
            pdoc: { domainId, docId, owner: raw },
            owner: raw,
            ownerName: matched ? matched.uname : `user-${raw}`,
            virtualOwner: matched ? { uid: matched.uid, uname: matched.uname, active: matched.active } : null,
            structureRevision: typeof input.expectedRevision === 'number' ? input.expectedRevision + 1 : 2,
        };
    },
    canSubmitProblem: (user: any) =>
        user.hasPerm?.(PERM.PERM_SUBMIT_PROBLEM) === true || user.canSubmitManagedDraft === true || user.canSubmitContribution === true,
    canManageProblemCollaborators: (user: any) => user.canManageCollaborators ?? maintainResult,
    canManageProblemContributions: (user: any) => user.canManageContributions ?? maintainResult,
    pendingProblemContributionFingerprint: () => 'pending-fingerprint',
    canManageProblemMaintainers: (user: any) => user.canManageMaintainers ?? maintainResult,
    canPublishProblem: (user: any) => user.canPublish ?? maintainResult,
    canEditManagedFormalTitle: (user: any, pdoc: any) => user.canEditFormalTitle === true && pdoc?.managedAuthoring?.metadataStatus === 'confirmed',
    canArchiveProblem: (user: any) => user.canArchive ?? maintainResult,
    canDeleteProblem: (user: any) => user.canDelete ?? maintainResult,
    canCloneProblem: (user: any) => user.canClone ?? maintainResult,
    count: async (domainId: string, query: unknown) => {
        calls.count.push({ domainId, query });
        return countResult;
    },
    async add(...args: any[]) {
        calls.add.push(args);
        return 7;
    },
    async createProblemByKind(_kind: string, ...args: any[]) {
        createKinds.push(_kind);
        calls.add.push(args);
        return 7;
    },
    async createManagedProgrammingDraft(...args: any[]) {
        createKinds.push('managed-programming');
        calls.add.push(args);
        return { docId: 7, pid: 'P3101' };
    },
    async assertProgrammingTagNormalizationUnlocked(...args: any[]) {
        calls.tagUnlocks.push(args);
    },
    async applyProgrammingTagNormalization(input: any) {
        calls.tagNormalizations.push(input);
        return {
            pdoc: { domainId: input.domainId, docId: input.pid, pid: 'P7', structureRevision: 5 },
            preview: {
                knowledgeMapId: input.targetKnowledgeMapId,
                knowledgeMapTitle,
                sourceTags: ['PAT乙级'],
                selectedNodeIds: input.selectedNodeIds,
            },
        };
    },
    async addAdditionalFile(...args: any[]) {
        calls.renameFile.push(args);
    },
    async addTestdata(...args: any[]) {
        calls.renameFile.push(args);
    },
    async addTestdataWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
    async copy(...args: any[]) {
        calls.copy.push(args);
        return 8;
    },
    async archiveProblem(...args: any[]) {
        calls.archive.push(args);
        return { domainId: args[0], docId: args[1], archivedAt: new Date() };
    },
    async publishManagedProgrammingProblem(input: any) {
        if (input.user?.admin !== true && input.user?.canReviewNamespaces !== true) {
            throw new TestPermissionError(PERM.PERM_EDIT_PROBLEM);
        }
        calls.publish.push(input);
        return (
            managedPublishResult || {
                state: 'published',
                pdoc: { domainId: input.domainId, docId: input.docId, pid: `P${input.docId}`, hidden: false },
                requestId: 'publish-test',
                incompleteStages: [],
            }
        );
    },
    async addAdditionalFileWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
    canViewBy: () => true,
    async edit(...args: any[]) {
        calls.edit.push(args);
        return { domainId: args[0], docId: args[1] };
    },
    async editAuthorized(...args: any[]) {
        calls.edit.push(args);
        const patch = args[2] || {};
        const options = args[5] || {};
        return {
            domainId: args[0],
            docId: args[1],
            pid: `P${args[1]}`,
            title: patch.title ?? 'Formal title',
            difficulty: patch.difficulty ?? 3,
            hidden: Object.hasOwn(patch, 'hidden') ? patch.hidden : true,
            authoringMode: 'managed',
            structureRevision: options.expectedStructureRevision,
            ...(patch.managedAuthoring ? { managedAuthoring: patch.managedAuthoring } : {}),
        };
    },
    async saveProgrammingStatement(input: any) {
        calls.statementSaves.push(input);
        return {
            domainId: input.domainId,
            docId: input.pid,
            pid: `P${input.pid}`,
            statementFormat: 'structured-v1',
            structureRevision: input.expectedStructureRevision + 1,
        };
    },
    async get(...args: any[]) {
        calls.get.push(args);
        return getResults.shift() || null;
    },
    async getMaintainableAuthorized(...args: any[]) {
        calls.getMaintainableAuthorized.push(args);
        return maintainableResults.shift() || null;
    },
    async getEditableAuthorized(...args: any[]) {
        calls.getEditableAuthorized.push(args);
        return maintainableResults.shift() || null;
    },
    async getCapabilityAuthorized(...args: any[]) {
        calls.getCapabilityAuthorized.push(args);
        const result = maintainableResults.shift() || null;
        if (result && Array.isArray(args[4]) && !args[4].includes('antiAiMarkers')) delete result.antiAiMarkers;
        return result;
    },
    async getViewableAuthorized(...args: any[]) {
        calls.getViewableAuthorized.push(args);
        return getResults.shift() || null;
    },
    async getStatus(...args: any[]) {
        calls.status.push(args);
        return null;
    },
    async withAuthorizedWriteClaim(
        domainId: string,
        pid: number,
        user: any,
        operation: string,
        work: (claim: any) => Promise<any>,
        options: any = {},
    ) {
        calls.claims.push({ domainId, pid, user, operation, options });
        if (!claimAllowed) throw new TestPermissionError(PERM.PERM_EDIT_PROBLEM_SELF);
        return work({ domainId, pid, operation, requestId: 'test-claim' });
    },
    async withAuthorizedStructuralWriteClaim(
        domainId: string,
        pid: number,
        user: any,
        operation: string,
        work: (claim: any) => Promise<any>,
        options: any = {},
    ) {
        return problemStub.withAuthorizedWriteClaim(domainId, pid, user, operation, work, options);
    },
    async withAuthorizedDataWriteClaim(
        domainId: string,
        pid: number,
        user: any,
        operation: string,
        work: (claim: any) => Promise<any>,
        options: any = {},
    ) {
        return problemStub.withAuthorizedWriteClaim(domainId, pid, user, operation, work, { ...options, capability: 'data' });
    },
    async inc(...args: any[]) {
        calls.inc.push(args);
    },
    getListStatus: async () => ({}),
    getMulti(domainId: string, query: unknown, projection?: unknown) {
        calls.getMulti.push({ domainId, query, querySnapshot: structuredClone(query), projection });
        return cursor(getMultiResults.shift() || []);
    },
    isProblemBankAdmin: (user: any) => user.admin === true,
    PROBLEM_DATA_WRITE_CONFIRMATION_TTL_MS: 10 * 60 * 1000,
    activeDataWriteContainerFacts: (items: any[]) =>
        items.map((item) => ({
            id: String(item.docId),
            title: item.title,
            rule: item.rule,
            beginAt: item.beginAt,
            endAt: item.endAt,
        })),
    activeDataWriteContainerFingerprint: (_domainId: string, _pid: number, facts: any[]) => `fingerprint:${facts.map((item) => item.id).join(',')}`,
    listActiveDataWriteContainers: async () => activeDataWriteContainers,
    async random(domainId: string, query: unknown) {
        calls.random.push({ domainId, query });
        return 123;
    },
    async refreshProblemAcl(user: any, domainId: string, options?: unknown) {
        calls.refresh.push({ user, domainId, options });
    },
    async saveStructuredProblem(input: any) {
        calls.structuredSaves.push(input);
        return { domainId: input.domainId, docId: input.pid, structureRevision: input.expectedStructureRevision + 1 };
    },
    async saveStructuredProblemMetadata(input: any) {
        calls.structuredMetadataSaves.push(input);
        return { domainId: input.domainId, docId: input.pid, structureRevision: 5 };
    },
    async updateManualStatusLatest(...args: any[]) {
        calls.manualStatus.push(args);
        return true;
    },
    async renameAdditionalFile(...args: any[]) {
        calls.renameFile.push(args);
    },
    async renameTestdataWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
    async renameAdditionalFileWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
    async delTestdataWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
    async delAdditionalFileWithClaim(claim: any, ...args: any[]) {
        calls.renameFile.push([claim.domainId, claim.pid, ...args]);
    },
};

function noopDecorator() {
    return (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor;
}

class HandlerStub {}
const serverStub = {
    Handler: HandlerStub,
    param: realParam,
    post: noopDecorator,
    query: noopDecorator,
    route: noopDecorator,
    Query: (_schema: unknown, resolver: unknown) => resolver,
    Types: realTypes,
};

const systemStub = { get: () => false };
const builtinStub = {
    PERM,
    PRIV,
    STATUS: {
        STATUS_CANCELED: -2,
    },
};
const contestHandlerStub = { ContestDetailBaseHandler: class {}, canBrowseAssignRestrictedContests: () => false };
let contestOngoing = true;
const emptyModel = {
    getParticipationMode,
    parentSchoolIdsFromUser: () => [],
    resolveContestListParticipantScope: async () => ({}),
    getRelated: async () => [],
    async get() { return null; },
    async getStatus() { return null; },
    homeworkStartRequired(tdoc: { rule?: string; duration?: number }, tsdoc?: { startAt?: Date }) {
        return tdoc.rule === 'homework' && typeof tdoc.duration === 'number' && tdoc.duration > 0 && !tsdoc?.startAt;
    },
    async updateStatus(...args: any[]) {
        calls.contestUpdates.push(args);
    },
    async canShowSelfRecordForUser() {
        return true;
    },
    isDone() {
        return false;
    },
    isNotStarted() {
        return false;
    },
    isOngoing() {
        return contestOngoing;
    },
};
const discussionStub = { count: async () => 0 };
const domainStub = {
    async get() {
        return { _id: 'system' };
    },
    async incUserInDomain() {
        return undefined;
    },
};
const recordStub = {
    STAT_QUERY: { time: [{}, {}] },
    RECORD_GENERATE: 'generate',
    RECORD_VERIFY: 'verify',
    RECORD_PRETEST: 'pretest',
    async add(...args: any[]) {
        calls.recordAdd.push(args);
        return 'rid';
    },
    getMulti(...args: any[]) {
        calls.recordGetMulti.push(args);
        return cursor(recordGetMultiResults.shift() || []);
    },
    getMultiStat(...args: any[]) {
        calls.recordGetMulti.push(args);
        return cursor(recordGetMultiResults.shift() || []);
    },
    async judge(...args: any[]) {
        calls.recordJudge.push(args);
    },
    async reset(...args: any[]) {
        calls.recordReset.push(args);
    },
    async submissionPriority() {
        return -100;
    },
};
const settingStub = { langs: { cpp: { disabled: false } }, SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } } };
const solutionStub = {
    count: async () => 0,
    getMulti: () => cursor([]),
    getListStatus: async () => ({}),
};
const storageStub = {
    async get(...args: any[]) {
        calls.storageGet.push(args);
        return Buffer.from('secret');
    },
    async getMeta(...args: any[]) {
        calls.storageGetMeta.push(args);
        return { size: 6 };
    },
    async put(...args: any[]) {
        calls.storagePut.push(args);
        return undefined;
    },
    async signDownloadLink(...args: any[]) {
        calls.storageSign.push(args);
        return '/signed-secret';
    },
    async signDownloadLinks(
        targets: Array<{ path: string; filename?: string }>,
        noExpire = false,
        useAlternativeEndpointFor?: 'user' | 'judge',
    ) {
        calls.storageSignLinks.push({ targets, noExpire, useAlternativeEndpointFor });
        return targets.map(() => '/signed-secret');
    },
    encodeRFC5987ValueChars(value: string) {
        return encodeURIComponent(value)
            .replace(/['()]/g, escape)
            .replace(/\*/g, '%2A')
            .replace(/%(?:7C|60|5E)/g, unescape);
    },
};
const oplogStub = {
    async log(...args: any[]) {
        calls.oplog.push(args);
        return undefined;
    },
};
const userStub = {
    async getById(_domainId: string, uid: number) {
        return { _id: uid, ...(virtualUserIds.has(uid) ? { isVirtual: true } : {}) };
    },
    async getList(_domainId: string, ownerIds: number[]) {
        return Object.fromEntries(
            ownerIds.map((ownerId) => [
                ownerId,
                missingUserIds.has(ownerId) ? { _id: 0, uname: 'Unknown User' } : { _id: ownerId, uname: `user-${ownerId}` },
            ]),
        );
    },
    async getListForRender(_domainId: string, uids: number[]) {
        return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `user-${uid}` }]));
    },
    async setById() {
        return undefined;
    },
};

const handlerPath = require.resolve('../src/handler/problem.ts');
const statementTokenCollection = {
    async insertOne(doc: TokenDoc) {
        expect(statementTokens.has(doc._id)).to.equal(false);
        statementTokens.set(doc._id, structuredClone(doc));
    },
    async findOneAndDelete(query: Record<string, any>) {
        const doc = statementTokens.get(query._id);
        if (
            !doc ||
            doc.tokenType !== query.tokenType ||
            doc.uid !== query.uid ||
            doc.sessionId !== query.sessionId ||
            doc.confirmation.domainId !== query['confirmation.domainId'] ||
            doc.confirmation.pid !== query['confirmation.pid'] ||
            doc.expireAt <= query.expireAt.$gt
        ) return null;
        statementTokens.delete(doc._id);
        return doc;
    },
};
const originalLoad = Module._load;
let sourceTemplateFixture = INITIAL_SOURCE_TEMPLATES.filter((template) => ['self', 'pat_basic'].includes(template.id));
const sourceTemplateWrites: unknown[] = [];
const managedAuthoringStub = {
    MANAGED_SOURCE_TEMPLATES: [
        { id: 'pat_basic', label: 'PAT 乙级', fields: ['year', 'season'] },
        { id: 'self', label: '自命题', fields: ['year'] },
    ],
    listKnowledgeMapsForProblemSelection: async () => knowledgeMapResults,
    listKnowledgeMindmapOptions: async () => [
        { id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / 线段树', tags: ['线段树'] },
    ],
    listManagedMindmapOptions: async () => [
        { id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / 线段树', tags: ['线段树'] },
    ],
    listManagedProblemTrainingPlacements: async () => managedTrainingPlacementResults,
    listManagedTrainingOptions: async () => [],
    classifyLegacyProgrammingTags: (tags: string[]) => ({
        sourceTags: tags.filter((tag) => tag === 'PAT乙级'),
        suggestions: tags.includes('二分') ? [{ tag: '二分', nodeId: 'node-1', label: '数据结构 / 线段树' }] : [],
        suggestedNodeIds: tags.includes('二分') ? ['node-1'] : [],
        ambiguousTags: [],
        unknownTags: tags.filter((tag) => !['PAT乙级', '二分'].includes(tag)),
    }),
    partitionKnowledgeNodeIdsForActor: async (
        _knowledgeMapId: unknown,
        nodeIds: Array<string | ObjectId>,
        actor?: { _id?: number; hasPriv?: (...privs: number[]) => boolean } | null,
    ) => {
        const ids = (nodeIds || []).map(String);
        const canSeePrivate = actor?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || actor?._id === 7;
        if (canSeePrivate) return { visibleNodeIds: ids, preservedPrivateNodeIds: [] };
        return {
            visibleNodeIds: ids.filter((id) => !id.startsWith('private-')),
            preservedPrivateNodeIds: ids.filter((id) => id.startsWith('private-')),
        };
    },
    materializeKnowledgeMindmapTags: async (
        nodeIds: string[],
        options: {
            required?: boolean;
            knowledgeMapId?: string;
            requireMap?: boolean;
            actor?: { _id?: number; hasPriv?: (...privs: number[]) => boolean } | null;
            filterUnauthorized?: boolean;
            filterUnauthorizedPrivate?: boolean;
            preserveUnauthorizedPrivateFrom?: Array<string | ObjectId>;
        } = {},
    ) => {
        calls.knowledgeMaterializations.push([...nodeIds]);
        if (options.requireMap && options.knowledgeMapId !== knowledgeMapId) throw new GenericError('knowledge map required');
        const canSeePrivate = options.actor?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || options.actor?._id === 7;
        const preservedPrivate = !canSeePrivate && Array.isArray(options.preserveUnauthorizedPrivateFrom)
            ? options.preserveUnauthorizedPrivateFrom.map(String).filter((id) => id.startsWith('private-'))
            : [];
        if (options.required && !nodeIds.length && !preservedPrivate.length) throw new GenericError('knowledge node required');
        if (nodeIds.includes('stale-node')) throw new GenericError('stale knowledge node');
        const filterUnauth = Boolean(options.filterUnauthorized || options.filterUnauthorizedPrivate);
        if (filterUnauth && !knowledgeMapResults.length) {
            return { mapIds: [], mapTitle: '', nodeIds: [], nodePaths: [], tags: [] };
        }
        const visibleIds =
            filterUnauth && !canSeePrivate
                ? nodeIds.filter((nodeId) => !nodeId.startsWith('private-'))
                : [...new Set([...nodeIds, ...preservedPrivate])];
        return {
            ...(visibleIds.length ? { mapId: knowledgeMapId } : {}),
            mapIds: visibleIds.length ? [knowledgeMapId] : [],
            mapTitle: visibleIds.length ? knowledgeMapTitle : '',
            nodeIds: visibleIds,
            nodePaths: visibleIds.map((nodeId) => ({
                id: nodeId,
                mapId: knowledgeMapId,
                mapTitle: knowledgeMapTitle,
                label: `数据结构 / ${nodeId}`,
            })),
            tags: visibleIds.map((nodeId) => `derived:${nodeId}`),
        };
    },
    prepareManagedProblemPublication: async (_domainId: string, pdoc: any) => {
        if (managedPublicationPreviewError) throw managedPublicationPreviewError;
        return {
            sourceMeta: pdoc.sourceMeta,
            selectedMindmapNodeIds: pdoc.managedAuthoring.selectedMindmapNodeIds,
            tags: ['自命题', 'derived:node-1'],
        };
    },
    previewProgrammingTagNormalization: async (input: any) => ({
        currentKnowledgeMapId: input.currentKnowledgeMapId,
        knowledgeMapId: input.targetKnowledgeMapId,
        knowledgeMapTitle,
        sourceTags: (input.currentTags || []).filter((tag: string) => tag === 'PAT乙级'),
        selectedNodeIds: [...input.selectedNodeIds],
        nextTags: ['PAT乙级', ...input.selectedNodeIds.map((nodeId: string) => `derived:${nodeId}`)],
        retainedTags: ['PAT乙级'],
        addedTags: input.selectedNodeIds.map((nodeId: string) => `derived:${nodeId}`),
        removedTags: (input.currentTags || []).filter((tag: string) => tag !== 'PAT乙级'),
        fingerprint: 'preview-fingerprint',
    }),
};
const pidNamespaceStub = {
    DEFAULT_PID_NAMESPACE_ID: 'builtin:self',
    canReviewPidNamespaceProblems: (user: any) =>
        user.admin === true || user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || user.canReviewNamespaces === true,
    canManagePidNamespaces: (user: any) => user.admin === true || user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) === true || user.canManageNamespaces === true,
    listPidNamespaces: async () => [
        {
            namespaceId: 'builtin:self',
            kind: 'builtin',
            name: '自命题',
            enabled: true,
            revision: 0,
            members: [],
            sourceTemplates: ['self'],
            pidPattern: 'P5xxx',
            counter: 5043,
            allocated: true,
            counterEntries: [{ scope: 'self', value: 5043 }],
        },
    ],
    listCreatablePidNamespaces: async (_domainId: string, user: any) => {
        const self = {
            namespaceId: 'builtin:self',
            kind: 'builtin',
            name: '自命题',
            enabled: true,
            revision: 0,
            members: [],
            sourceTemplates: ['self'],
            pidPattern: 'P5xxx',
            counter: 5043,
            allocated: true,
            counterEntries: [{ scope: 'self', value: 5043 }],
        };
        if (user.admin !== true && user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM) !== true) return [self];
        return [
            {
                namespaceId: 'builtin:pat-basic',
                kind: 'builtin',
                name: 'PAT 乙级',
                enabled: true,
                revision: 0,
                members: [],
                sourceTemplates: ['pat_basic'],
                pidPattern: 'P3xxx',
                counter: 3100,
                allocated: true,
                counterEntries: [{ scope: 'pat_basic', value: 3100 }],
            },
            self,
        ];
    },
    listManageablePidNamespaces: async () => [],
    managedPidNamespaceIds: (user: any) => user.managedNamespaceIds || [],
    createCustomPidNamespace: async () => ({}),
    updatePidNamespaceConfig: async () => ({}),
    setPidNamespaceMember: async (...args: any[]) => {
        calls.pidNamespaceMembers.push(args);
        return {};
    },
    deleteCustomPidNamespace: async () => undefined,
};
class TestPracticeIntegrityContextError extends Error {
    constructor(public readonly reason: string) {
        super(reason);
    }
}
const practiceIntegrityStub = {
    PracticeIntegrityContextError: TestPracticeIntegrityContextError,
    practiceIntegrityService: {
        async assertSubmissionContext(input: any) {
            calls.practiceContextAssertions.push(input);
            return practiceContextResult;
        },
        async getLatestPublished(...args: any[]) {
            calls.practicePolicyReads.push(args);
            return practiceLatestRevision;
        },
        async issueContext(input: any) {
            calls.practiceContextIssues.push(input);
            return {
                _id: new ObjectId('66b800000000000000000029'),
                mode: input.mode,
                policy: input.targets[0].revision.policy,
                expiresAt: new Date('2026-08-09T13:15:00Z'),
                revisions: input.targets.map((target: any) => ({
                    containerKind: target.revision.containerKind,
                    containerId: target.revision.containerId,
                    scopeKind: target.scopeKind,
                    scopeId: target.scopeId,
                    revision: target.revision.revision,
                })),
            };
        },
    },
    trustedPracticeContextReference(context: any) {
        return {
            contextId: context._id,
            domainId: 'system',
            uid: 42,
            pid: 7,
            containerKind: 'course',
            containerId: context.revisions[0].containerId,
            scopeKind: 'chapter',
            scopeId: 2,
            targets: context.revisions,
            trusted: true,
        };
    },
};
const practiceIntegrityAccessStub = {
    async assertPracticeContextAccess(input: any) {
        calls.practiceContextAccess.push(input);
    },
    async assertPracticeTargetAccess(input: any) {
        calls.practiceTargetAccess.push(input);
        input.setRejectionReason?.('ok');
        return practiceContainer;
    },
    async loadPracticeContainer() {
        return practiceContainer;
    },
    // Mirrors PreparedPracticeIssue: the course→set chain may add an `extra` target.
    async preparePracticeIssue(input: any): Promise<{ primaryContainer: any; extra?: PracticeIssueIdentity<unknown> }> {
        const tdoc = await practiceIntegrityAccessStub.assertPracticeTargetAccess(input);
        return { primaryContainer: tdoc };
    },
    async issuePracticeContext(input: any) {
        const prepared = await practiceIntegrityAccessStub.preparePracticeIssue(input);
        input.setRejectionReason?.('policy-read-failed');
        const published = await practiceIntegrityStub.practiceIntegrityService.getLatestPublished(
            input.domainId,
            input.target.containerKind,
            input.target.containerId,
        );
        const extraPublished = prepared.extra
            ? await practiceIntegrityStub.practiceIntegrityService.getLatestPublished(
                  input.domainId,
                  prepared.extra.containerKind,
                  prepared.extra.containerId,
              )
            : null;
        const selected = selectPracticeIssueTargets({
            primary: input.target,
            extra: prepared.extra,
            primaryPublished: published,
            extraPublished,
        });
        if (!selected.controlled) return { controlled: false, prepared, selected };
        input.setRejectionReason?.('published-revision-invalid');
        const expectedIdentities = [selected.identity, ...(prepared.extra && selected.targets.length > 1 ? [prepared.extra] : [])];
        selected.targets.forEach((target: any, index: number) => {
            const expected = expectedIdentities[index];
            const revision = target.revision;
            if (
                !expected ||
                revision.domainId !== input.domainId ||
                revision.containerKind !== expected.containerKind ||
                !revision.containerId.equals(expected.containerId) ||
                revision.state !== 'published'
            ) {
                throw new TypeError(`practice integrity published revision identity mismatch: ${revision._id}`);
            }
        });
        input.setRejectionReason?.('context-issue-failed');
        const context = await practiceIntegrityStub.practiceIntegrityService.issueContext({
            domainId: input.domainId,
            uid: input.user._id,
            containerKind: selected.identity.containerKind,
            containerId: selected.identity.containerId,
            scopeKind: selected.identity.scopeKind,
            scopeId: selected.identity.scopeId,
            pid: input.pid,
            mode: input.mode,
            targets: selected.targets,
        });
        return { controlled: true, prepared, selected, context };
    },
    canManagePracticeContainer(user: any) {
        return user.canManagePractice === true;
    },
    canPreviewPracticeIntegrity(user: any) {
        return user.canPreviewPractice === true || user.canManagePractice === true;
    },
    async resolveInheritedPracticeEnforcement() {
        return { prohibitExternalCodeInjection: false, removeIndependentSubmitForm: false };
    },
};
let rejudgeFilterOverride: ((domainId: string, rdocs: any[], options: any) => Promise<any>) | null = null;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../error') return errors;
    if (request === '../lib/rejudge-eligibility') {
        return {
            async filterRejudgeRecords(domainId: string, rdocs: any[], options: any) {
                if (rejudgeFilterOverride) return await rejudgeFilterOverride(domainId, rdocs, options);
                return { eligible: [...rdocs], skippedEndedContest: 0, skippedLockedLegacy: 0 };
            },
        };
    }
    if (request === '../lib/problem-config') {
        return {
            getProblemConfigErrorText: () => undefined,
            isProblemConfigFilename,
            parseProblemConfigObject: (pdoc: any) => (pdoc?.config && typeof pdoc.config === 'object' ? pdoc.config : null),
            parseStructuredRegionSubmission: (kind: string, template: any, rawCode: string) => {
                const parsed = JSON.parse(rawCode);
                const expected = (template?.regions || []).map((region: any) => region.id).sort();
                const actual = Object.keys(parsed).sort();
                if (
                    !expected.length ||
                    expected.join('\0') !== actual.join('\0') ||
                    actual.some((id) => typeof parsed[id] !== 'string') ||
                    (kind === 'program_fill' && actual.some((id) => /[\r\n]/.test(parsed[id])))
                ) {
                    throw new Error('invalid regions');
                }
                return parsed;
            },
            validateCompiledStructuredConfig: () => undefined,
        };
    }
    if (request === '../model/builtin') return builtinStub;
    if (request === '../model/problem') return problemStub;
    if (request === '../model/problem-lifecycle') {
        return {
            structuredProblemConfigForEditor: (kind: string, config: any) =>
                kind === 'function' || config?.type === 'program_fill'
                    ? {
                          main: {
                              mode: kind === 'function' ? 'function' : config.mode,
                              lang: config.template.lang,
                              source: config.template.source,
                              sourceHash: config.template.sourceHash,
                              publicRanges: config.template.publicRanges,
                              regions: config.template.regions,
                              ...(config.mode === 'compile' || kind === 'function' ? { cases: config.cases } : {}),
                          },
                      }
                    : { main: config.main },
            structuredProblemUsesTestdata: (kind: string, config: any) =>
                kind === 'function' || (kind === 'program_fill' && config?.type === 'program_fill' && config?.mode === 'compile'),
        };
    }
    if (request === '../model/system') return systemStub;
    if (request === '../service/server') return serverStub;
    if (request === './contest') return contestHandlerStub;
    if (request === '../model/contest') return emptyModel;
    if (request === '../model/virtual-contest') {
        return {
            virtualContestService: {
                async getOfficialAttempt() {
                    return null;
                },
                async assertActiveForUser() {
                    return null;
                },
                async markFirstRecord() {
                    return null;
                },
                async updateStatus() {
                    return null;
                },
            },
        };
    }
    if (request === '../model/oplog') return oplogStub;
    if (request === '../model/managed-problem-authoring') return managedAuthoringStub;
    if (request === '../model/problem-source-template') {
        return {
            listManagedSourceTemplates: async () => sourceTemplateFixture,
            listSourceTemplateViews: async () => sourceTemplateFixture.map((template) => ({ ...template, references: 2, revision: 1 })),
            mutateSourceTemplate: async (input: unknown) => { sourceTemplateWrites.push(input); },
        };
    }
    if (request === '../model/problem-pid-namespace') return pidNamespaceStub;
    if (request === '../model/problem-school-bank') {
        return {
            canToggleProblemSchoolBank: (actor: any, pdoc: any) =>
                Boolean(actor?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM)) || (pdoc?.owner === actor?._id && pdoc?.authoringMode !== 'managed'),
            getProblemSchoolBank: async (_domainId: string, docId: number) => schoolBankMap.get(docId) || null,
            listSchoolBankDocIds: async (_domainId: string, docIds: number[]) => docIds.filter((id) => schoolBankMap.has(id)),
        };
    }
    if (request === '../model/virtual-account') {
        return {
            parseVirtualAccountUid: (raw: unknown) => {
                if (raw === undefined || raw === null || raw === '') return null;
                if (typeof raw === 'number') {
                    if (!Number.isSafeInteger(raw) || raw < 2) throw new GenericError('invalid virtualOwnerUid');
                    return raw;
                }
                if (typeof raw !== 'string') throw new GenericError('invalid virtualOwnerUid');
                const trimmed = raw.trim();
                if (!trimmed) return null;
                if (!/^[1-9]\d*$/.test(trimmed)) throw new GenericError('invalid virtualOwnerUid');
                const num = Number(trimmed);
                if (!Number.isSafeInteger(num) || num < 2) throw new GenericError('invalid virtualOwnerUid');
                return num;
            },
            listVirtualAccounts: async (options?: { includeInactive?: boolean }) =>
                virtualAccountCatalog.filter((item) => options?.includeInactive || item.active),
            getVirtualAccountByUid: async (uid: number) => virtualAccountCatalog.find((item) => item.uid === uid) || null,
            getVirtualAccountsByUids: async (uids: number[]) => {
                const wanted = new Set(uids);
                return new Map(
                    virtualAccountCatalog
                        .filter((item) => wanted.has(item.uid))
                        .map((item) => [item.uid, { uid: item.uid, uname: item.uname, active: item.active }]),
                );
            },
            isVirtualAccountDoc: (doc: any) => Boolean(doc?.isVirtual === true),
            toVirtualAccountSummary: (item: { uid: number; uname: string; active: boolean }) => ({
                uid: item.uid,
                uname: item.uname,
                active: item.active,
            }),
        };
    }
    if (request === '../model/practice-integrity') return practiceIntegrityStub;
    if (request === '../model/practice-integrity-access') return practiceIntegrityAccessStub;
    if (request === '../model/discussion') return discussionStub;
    if (request === '../model/domain') return domainStub;
    if (request === '../model/manual-grade') {
        return {
            async markManualPending(input: any) {
                calls.manualStatus.push(input);
                calls.contestUpdates.push(input);
            },
        };
    }
    if (request === '../model/record') return recordStub;
    if (request === '../model/setting') return settingStub;
    if (request === '../model/solution') return solutionStub;
    if (request === '../model/storage') return storageStub;
    if (request === '../model/user') return userStub;
    if (request === '../service/bus' || request === './bus') {
        return {
            __esModule: true,
            default: { parallel() {}, on() {}, emit() {} },
            parallelAllSettled: async (items: unknown[]) => items,
        };
    }
    if (request === '../service/db' || request === './db') {
        const collection = (name: string) => name === 'token' ? statementTokenCollection : ({
            createIndex() {},
            find() {
                return { toArray: async () => [] };
            },
        });
        return { __esModule: true, default: { collection } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let handlerModule: typeof import('../src/handler/problem');
try {
    delete require.cache[handlerPath];
    handlerModule = require(handlerPath);
} finally {
    Module._load = originalLoad;
}

const examControlPath = require.resolve('../src/model/exam-control.ts');
let previousExamControlModule: NodeModule | undefined;
beforeAll(() => {
    previousExamControlModule = require.cache[examControlPath];
    require.cache[examControlPath] = {
        id: examControlPath,
        filename: examControlPath,
        loaded: true,
        exports: {
            __esModule: true,
            async assertParticipantCanWrite() { return undefined; },
            async hasActiveExtendedRoundForUser() { return false; },
            async resolveContestAfterDeadlineState(_domainId: string, _tid: unknown, now = new Date(), preloadedTdoc?: { endAt?: Date }) {
                const endAt = preloadedTdoc?.endAt instanceof Date ? preloadedTdoc.endAt : now;
                return { open: now.getTime() >= endAt.getTime(), bufferEndAt: endAt, blockingCount: 0, latestBlockingDeadline: null };
            },
            async getParticipantControl() { return null; },
            computeEffectiveNetworkWait() {
                return { waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null };
            },
            async recordExamParticipantEntry() { return undefined; },
        },
    } as unknown as NodeModule;
});
afterAll(() => {
    if (previousExamControlModule) require.cache[examControlPath] = previousExamControlModule;
    else delete require.cache[examControlPath];
});

const {
    ProblemApi,
    ProblemCreateHubHandler,
    ProblemCreateProgrammingHandler,
    ProblemCreateFunctionHandler,
    ProblemCreateProgramFillHandler,
    ProblemCreateSingleHandler,
    ProblemCreateSubjectiveHandler,
    ProblemDetailHandler,
    ProblemEditHandler,
    ProblemProgrammingTagApplyHandler,
    ProblemProgrammingTagPreviewHandler,
    ProblemConfigHandler,
    ProblemFileDownloadHandler,
    ProblemFilesHandler,
    ProblemHackHandler,
    ProblemMainHandler,
    ProblemManageHandler,
    ProblemMineHandler,
    ProblemPidNamespaceHandler,
    ProblemRandomHandler,
    ProblemReviewHandler,
    ProblemSolutionHandler,
    ProblemSourceTemplateHandler,
    ProblemStatisticsHandler,
    ProblemSubmitHandler,
    ProblemVirtualOwnerHandler,
    apply: applyProblemHandlers,
} = handlerModule as any;

function makeHandler(HandlerClass: any, user: Record<string, unknown>) {
    const instance = new HandlerClass();
    Object.assign(instance, {
        user: {
            _files: [],
            _id: 42,
            _problemAclDomainId: 'system',
            hasPerm: () => false,
            hasPriv: () => false,
            own: () => false,
            ...user,
        },
        response: { body: {} },
        request: { json: false },
        session: {},
        domain: { _id: 'system', namespaces: {} },
        UiContext: {},
        args: {},
        ctx: {
            i18n: { langs: () => [] },
            setting: { get: () => 20 },
            parallel: async () => undefined,
        },
        url: (name: string) => (name === 'training_main' ? '/problem-sets' : `/${name}`),
        paginate: async (source: any, page: number, limit: number) => [
            await source
                .skip((page - 1) * limit)
                .limit(limit)
                .toArray(),
            Math.ceil(countResult / limit),
            countResult,
        ],
        back: () => undefined,
        progress: () => undefined,
        limitRate: async () => undefined,
        checkPerm: (permission: bigint) => {
            throw new TestPermissionError(permission);
        },
    });
    return instance as any;
}

const broadProblemCreator = () => ({ hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM });

async function captureFailure(run: () => Promise<unknown>) {
    try {
        await run();
        return null;
    } catch (error) {
        return error as any;
    }
}

beforeEach(() => {
    sourceTemplateFixture = INITIAL_SOURCE_TEMPLATES.filter((template) => ['self', 'pat_basic'].includes(template.id));
    sourceTemplateWrites.length = 0;
    virtualAccountCatalog = [];
    virtualUserIds.clear();
    schoolBankMap.clear();
    for (const values of Object.values(calls)) values.length = 0;
    getMultiResults = [];
    recordGetMultiResults = [];
    getResults = [];
    maintainableResults = [];
    countResult = 0;
    maintainResult = false;
    claimAllowed = true;
    permitResults = [];
    completedDataContributorUids = [];
    missingUserIds = new Set();
    managedTrainingPlacementResults = [];
    knowledgeMapResults = [{ id: knowledgeMapId, title: knowledgeMapTitle, visibility: 'public' }];
    managedPublishResult = null;
    managedPublicationPreviewError = null;
    activeDataWriteContainers = [];
    statementTokens.clear();
    pendingContributionRows = [];
    practiceContextResult = {
        _id: new ObjectId('66b800000000000000000020'),
        mode: 'student',
        revisions: [],
    };
    practiceContainer = { docId: new ObjectId('66b800000000000000000026'), kind: 'course', owner: 7 };
    practiceLatestRevision = {
        _id: new ObjectId('66b800000000000000000027'),
        domainId: 'system',
        containerKind: 'course',
        containerId: practiceContainer.docId,
        revision: 3,
        state: 'published',
        policy: {
            prohibitExternalCodeInjection: true,
            removeIndependentSubmitForm: true,
            antiAiCopyInjection: false,
        },
        publishedAt: new Date('2026-08-09T13:00:00Z'),
    };
    contestOngoing = true;
    createKinds.length = 0;
    (global as any).Hydro.module.problemSearch = {};
    (global as any).Hydro.model.permits = {
        listForProblem: async (...args: any[]) => {
            calls.permits.push(args);
            return permitResults;
        },
        listCompletedDataContributorUids: async () => completedDataContributorUids,
        listPendingContributionsForProblems: async () => pendingContributionRows,
    };
});

describe('P2.11 enumeration entry gates', () => {
    it('redirects the page before any query when the user cannot browse', async () => {
        const handler = makeHandler(ProblemMainHandler, { canBrowse: false });
        await handler.get('system', 1, '', 20, false, false);
        expect(handler.response.redirect).to.equal('/problem-sets');
        expect(calls.getMulti).to.deep.equal([]);
        expect(calls.count).to.deep.equal([]);
    });

    it('returns 403 for quick mode before rendering counts or tags', async () => {
        const handler = makeHandler(ProblemMainHandler, { canBrowse: false });
        const error = await captureFailure(() => handler.get('system', 1, '', 20, false, true));
        expect(error).to.be.instanceOf(TestPermissionError);
        expect(error.params).to.deep.equal([PERM.PERM_CREATE_PROBLEM]);
        expect(calls.getMulti).to.deep.equal([]);
    });

    it('redirects random and mine before either endpoint can enumerate', async () => {
        const random = makeHandler(ProblemRandomHandler, { canBrowse: false });
        const mine = makeHandler(ProblemMineHandler, { canBrowse: false });
        await random.get('system', '');
        await mine.get('system', 1);
        expect(random.response.redirect).to.equal('/problem-sets');
        expect(mine.response.redirect).to.equal('/problem-sets');
        expect(calls.random).to.deep.equal([]);
        expect(calls.getMulti).to.deep.equal([]);
    });

    it('passes the same canonical scope to main find and mine find/count', async () => {
        const scope = { $or: [{ owner: 42 }, { docId: { $in: [7] } }] };
        const user = {
            canBrowse: true,
            scope,
            hasPriv: () => false,
            hasPerm: () => false,
            _id: 42,
        };
        getMultiResults = [[], [], []];
        const main = makeHandler(ProblemMainHandler, user);
        await main.get('system', 1, '', 20, false, false);
        const mine = makeHandler(ProblemMineHandler, user);
        await mine.get('system', 1);
        expect(calls.getMulti[0].query.$and).to.deep.equal([scope, { archivedAt: { $exists: false } }]);
        expect(calls.getMulti[1].query).to.deep.equal(scope);
        expect(calls.getMulti[2].query).to.deep.equal(scope);
        expect(calls.refresh.map(({ domainId }) => domainId)).to.deep.equal(['system', 'system']);
    });

    it('shows the create entry only when the unified managed-create route will accept the user', async () => {
        for (const [user, expected] of [
            [
                {
                    canBrowse: true,
                    scope: {},
                    hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
                },
                true,
            ],
            [
                {
                    canBrowse: true,
                    scope: {},
                    hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
                },
                true,
            ],
            [{ canBrowse: true, scope: {}, admin: true, hasPerm: () => false }, true],
        ] as const) {
            getMultiResults = [[], []];
            const handler = makeHandler(ProblemMineHandler, user);
            await handler.get('system', 1);
            expect(handler.response.body.canCreate).to.equal(expected);
            expect(handler.response.body).not.to.have.property('canCreateProgrammingDraft');
        }
    });

    it('publishes canonical problem-bank create and import capabilities', async () => {
        for (const [user, expected] of [
            [
                { canBrowse: true, scope: {}, hasPerm: () => false },
                { canCreateAny: false, canImport: false },
            ],
            [
                {
                    canBrowse: true,
                    scope: {},
                    hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
                },
                { canCreateAny: true, canImport: false },
            ],
            [
                {
                    canBrowse: true,
                    scope: {},
                    hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
                },
                { canCreateAny: true, canImport: true },
            ],
            [
                { canBrowse: true, scope: {}, admin: true, hasPerm: () => false },
                { canCreateAny: true, canImport: true },
            ],
        ] as const) {
            getMultiResults = [[]];
            const handler = makeHandler(ProblemMainHandler, user);
            await handler.get('system', 1, '', 20, false, false);
            expect(handler.response.body.problemCreationCapabilities).to.deep.equal(expected);
        }
    });

    it('combines every unified-bank filter before find and count', async () => {
        const scope = { docId: { $nin: [99] } };
        const handler = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            admin: true,
            scope,
            hasPriv: () => false,
        });
        getMultiResults = [[]];
        await handler.get('system', 1, '', 20, false, false, 'title', 'multi', 'arrays', 7, 'hidden', 'archived');
        expect(calls.getMulti[0].query).to.deep.equal({
            $and: [scope, { problemKind: 'multi' }, { tag: 'arrays' }, { owner: 7 }, { hidden: true }, { archivedAt: { $exists: true } }],
        });
    });

    it('treats missing kind as programming and rejects owner filtering for teachers', async () => {
        const admin = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            admin: true,
            scope: {},
            hasPriv: () => false,
        });
        getMultiResults = [[]];
        await admin.get('system', 1, '', 20, false, false, 'default', 'programming', '', 0, 'all', 'all');
        expect(calls.getMulti[0].query.$and[1]).to.deep.equal({
            $or: [{ problemKind: 'programming' }, { problemKind: { $exists: false } }],
        });

        calls.getMulti.length = 0;
        const teacher = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            admin: false,
            scope: { owner: 42 },
            hasPriv: () => false,
        });
        const error = await captureFailure(() => teacher.get('system', 1, '', 20, false, false, 'default', '', '', 7, 'all', 'active'));
        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.getMulti).to.deep.equal([]);
    });

    it('gates row clone and archive through canonical maintenance', async () => {
        maintainResult = true;
        const clone = makeHandler(ProblemMainHandler, { canBrowse: true });
        getResults = [{ domainId: 'system', docId: 7, owner: 42 }];
        await clone.postClone('forged', 7);
        expect(calls.copy).to.have.lengthOf(1);
        expect(calls.copy[0].slice(0, 6)).to.deep.equal(['system', 7, 'system', undefined, true, undefined]);
        expect(calls.copy[0][6]).to.deep.include({ owner: 42, actor: 42 });
        expect(calls.copy[0][6].claim).to.deep.include({ domainId: 'system', pid: 7, operation: 'clone-revision' });
        expect(calls.claims[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            operation: 'clone-revision',
        });

        const archive = makeHandler(ProblemMainHandler, { canBrowse: true });
        getResults = [{ domainId: 'system', docId: 7, owner: 42 }];
        await archive.postArchive('forged', 7, 'retired');
        expect(calls.archive[0].slice(0, 4)).to.deep.equal(['system', 7, 42, 'retired']);
    });

    it('keeps published author editing separate from the administrator-only archive action', async () => {
        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 7,
                    owner: 1,
                    authoringMode: 'managed',
                    hidden: false,
                    managedAuthoring: { metadataStatus: 'confirmed' },
                },
            ],
        ];
        countResult = 1;
        const author = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canEditContent: true,
            canArchive: false,
            hasPriv: () => false,
        });

        await author.get('system', 1, '', 20, false, false);

        expect(author.response.body.canManageByDocId[7]).to.equal(true);
        expect(author.response.body.canArchiveByDocId[7]).to.equal(false);
    });

    it('shows managed metadata review scope to administrators and namespace managers', async () => {
        pendingContributionRows = [
            {
                domainId: 'system',
                pid: 7,
                uid: 88,
                scope: 'data',
                active: true,
                status: 'pending',
                lastRequestId: 'assign-88',
            },
        ];
        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 7,
                    owner: 42,
                    authoringMode: 'managed',
                    hidden: true,
                    structureRevision: 1,
                    managedAuthoring: { metadataStatus: 'draft' },
                },
            ],
        ];
        countResult = 1;
        const admin = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canPublish: true,
            admin: true,
            hasPriv: () => false,
        });
        await admin.get('system', 1, '', 20, false, false, 'default', '', '', 0, 'all', 'active', 'pending');
        expect(calls.getMulti[0].querySnapshot.$and).to.deep.include({
            authoringMode: 'managed',
            hidden: true,
            'managedAuthoring.metadataStatus': 'draft',
        });
        expect(admin.response.body.canReviewManaged).to.equal(true);
        expect(admin.response.body.managedReviewableByDocId[7]).to.equal(true);
        expect(admin.response.body.pendingContributionsByDocId[7]).to.deep.equal([{ uid: 88, scope: 'data' }]);
        expect(admin.response.body.pendingContributionFingerprintByDocId[7]).to.equal('pending-fingerprint');
        expect(admin.response.body.contributionUdict[88].uname).to.equal('user-88');

        calls.getMulti.length = 0;
        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 7,
                    owner: 42,
                    authoringMode: 'managed',
                    hidden: true,
                    structureRevision: 1,
                    pidNamespaceId: 'custom:os',
                    managedAuthoring: { metadataStatus: 'draft' },
                },
            ],
        ];
        const manager = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canPublish: true,
            canReviewNamespaces: true,
            managedNamespaceIds: ['custom:os'],
            hasPriv: () => false,
        });
        await manager.get('system', 1, '', 20, false, false, 'default', '', '', 0, 'all', 'active', 'pending');
        expect(manager.response.body.canReviewManaged).to.equal(true);
        expect(manager.response.body.managedReviewableByDocId[7]).to.equal(true);

        calls.getMulti.length = 0;
        const author = makeHandler(ProblemMainHandler, { canBrowse: true, admin: false, hasPriv: () => false });
        const error = await captureFailure(() => author.get('system', 1, '', 20, false, false, 'default', '', '', 0, 'all', 'active', 'pending'));
        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.getMulti).to.deep.equal([]);
    });

    it('does not expose managed publication controls for legacy or already-public problems', async () => {
        getMultiResults = [
            [
                { domainId: 'system', docId: 7, owner: 42, hidden: true },
                {
                    domainId: 'system',
                    docId: 8,
                    owner: 42,
                    authoringMode: 'managed',
                    hidden: false,
                    structureRevision: 3,
                    managedAuthoring: { metadataStatus: 'confirmed' },
                },
            ],
        ];
        countResult = 2;
        const admin = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canPublish: true,
            admin: true,
            hasPriv: () => false,
        });

        await admin.get('system', 1, '', 20, false, false);

        expect(admin.response.body.managedReviewableByDocId).to.deep.equal({ 7: false, 8: false });

        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 9,
                    owner: 42,
                    authoringMode: 'managed',
                    hidden: true,
                    managedAuthoring: { metadataStatus: 'draft' },
                },
            ],
        ];
        const invalid = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canPublish: true,
            admin: true,
            hasPriv: () => false,
        });
        await invalid.get('system', 1, '', 20, false, false);
        expect(invalid.response.body.managedReviewableByDocId).to.deep.equal({ 9: false });
    });

    it('publishes managed drafts only through an administrator or namespace-manager review service', async () => {
        const admin = makeHandler(ProblemMainHandler, { canBrowse: true, admin: true });
        await admin.postManagedPublish('forged', 7, '正式标题', 4, 9, false, true, 'pending-fingerprint');
        expect(calls.publish).to.have.lengthOf(1);
        expect(calls.publish[0]).to.deep.include({
            domainId: 'system',
            docId: 7,
            formalTitle: '正式标题',
            difficulty: 4,
            expectedStructureRevision: 9,
            actor: 42,
            pendingContributionsConfirmed: true,
            pendingContributionFingerprint: 'pending-fingerprint',
        });
        expect(admin.response.redirect).to.equal('/problem_review');

        const manager = makeHandler(ProblemMainHandler, { canBrowse: true, canReviewNamespaces: true });
        await manager.postManagedPublish('forged', 8, '命名空间题目', 3, 2);
        expect(calls.publish).to.have.lengthOf(2);
        expect(calls.publish[1]).to.deep.include({
            domainId: 'system',
            docId: 8,
            actor: 42,
        });

        const author = makeHandler(ProblemMainHandler, { canBrowse: true, admin: false });
        const denied = await captureFailure(() => author.postManagedPublish('forged', 7, '正式标题', 4, 9));
        expect(denied).to.be.instanceOf(TestPermissionError);
        expect(calls.publish).to.have.lengthOf(2);

        getResults = [
            {
                domainId: 'system',
                docId: 7,
                authoringMode: 'managed',
                hidden: true,
                managedAuthoring: { metadataStatus: 'draft' },
            },
        ];
        const bypass = await captureFailure(() => admin.postUnhide('forged', [7]));
        expect(bypass).to.be.instanceOf(GenericError);
        expect(calls.publish).to.have.lengthOf(2);

        getResults = [
            {
                domainId: 'system',
                docId: 11,
                title: '已审核标题',
                difficulty: 4,
                authoringMode: 'managed',
                hidden: true,
                structureRevision: 6,
                managedAuthoring: { metadataStatus: 'confirmed' },
            },
        ];
        const reveal = makeHandler(ProblemMainHandler, { canBrowse: true, admin: true, canPublish: true });
        await reveal.postUnhide('forged', [11]);
        expect(calls.publish).to.have.lengthOf(3);
        expect(calls.publish[2]).to.deep.include({
            domainId: 'system',
            docId: 11,
            formalTitle: '已审核标题',
            difficulty: 4,
            expectedStructureRevision: 6,
            actor: 42,
            finalHidden: false,
        });
    });

    it('does not let a namespace manager hide an already-public managed problem', async () => {
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                pid: 'OS1001',
                authoringMode: 'managed',
                pidNamespaceId: 'custom:os',
                hidden: false,
                managedAuthoring: { metadataStatus: 'confirmed' },
            },
        ];
        const manager = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            canPublish: false,
            canReviewNamespaces: true,
            managedNamespaceIds: ['custom:os'],
            hasPriv: () => false,
        });

        const denied = await captureFailure(() => manager.postHide('forged', [7]));

        expect(denied).to.be.instanceOf(TestPermissionError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.managed.write.denied');
    });

    it('reports the actual committed state instead of redirecting when publication finalization is incomplete', async () => {
        managedPublishResult = {
            state: 'committed_with_error',
            pdoc: { domainId: 'system', docId: 7, pid: 'P3107', hidden: false },
            requestId: 'publish-partial-test',
            incompleteStages: ['verifier-cleanup', 'edit-observers'],
        };
        const admin = makeHandler(ProblemMainHandler, { canBrowse: true, admin: true });

        await admin.postManagedPublish('forged', 7, '正式标题', 4, 9);

        expect(admin.response.status).to.equal(500);
        expect(admin.response.redirect).to.equal(undefined);
        expect(admin.response.body).to.deep.include({
            publicationState: 'committed_with_error',
            requestId: 'publish-partial-test',
            incompleteStages: ['verifier-cleanup', 'edit-observers'],
        });
        expect(admin.response.body.error.message).to.include('题目已经公开');
        expect(admin.response.body.error.message).to.include('验题人权限清理、发布事件通知');
        expect(admin.response.body.url).to.equal('/problem_detail');
    });

    it('ignores a forged method domainId and queries only the authoritative handler domain', async () => {
        const scope = { owner: 42 };
        const user = {
            canBrowse: true,
            scope,
            hasPriv: () => false,
            hasPerm: () => false,
            _id: 42,
        };
        getMultiResults = [[], [], []];
        await makeHandler(ProblemMainHandler, user).get('forged', 1, '', 20, false, false);
        await makeHandler(ProblemMineHandler, user).get('forged', 1);
        await makeHandler(ProblemRandomHandler, user).get('forged', '');
        expect(calls.getMulti.every((call) => call.domainId === 'system')).to.equal(true);
        expect(calls.random).to.deep.equal([
            {
                domainId: 'system',
                query: { $and: [scope, { archivedAt: { $exists: false } }] },
            },
        ]);
    });
});

describe('P2.37 managed problem review queue', () => {
    it('rejects users without namespace review scope after refreshing the canonical ACL', async () => {
        const handler = makeHandler(ProblemReviewHandler, {
            canBrowse: true,
            admin: false,
            scope: { owner: 42 },
        });

        const error = await captureFailure(() => handler.get('forged', 1, '', 20, 'all'));

        expect(error).to.be.instanceOf(TestPermissionError);
        expect(error.params).to.deep.equal([PERM.PERM_EDIT_PROBLEM]);
        expect(calls.refresh).to.have.lengthOf(1);
        expect(calls.refresh[0]).to.deep.include({ domainId: 'system' });
        expect(calls.getMulti).to.deep.equal([]);
        expect(calls.permits).to.deep.equal([]);
    });

    it('queries only active hidden managed review states inside the canonical bank scope', async () => {
        const scope = { docId: { $nin: [99] } };
        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 7,
                    pid: 'P3107',
                    title: '正式标题',
                    authoringMode: 'managed',
                    hidden: true,
                    managedAuthoring: { metadataStatus: 'confirmed', workingTitle: '工作标题' },
                },
            ],
        ];
        countResult = 1;
        permitResults = [{ uid: 88, role: 'author' }];
        pendingContributionRows = [
            {
                domainId: 'system',
                pid: 7,
                uid: 89,
                scope: 'tag',
                active: true,
                status: 'pending',
                lastRequestId: 'assign-89',
            },
        ];
        const handler = makeHandler(ProblemReviewHandler, {
            canBrowse: true,
            admin: true,
            scope,
        });

        await handler.get('forged', 1, 'P3107', 20, 'all');

        expect(handler.response.template).to.equal('problem_review.html');
        expect(calls.refresh.map(({ domainId }) => domainId)).to.deep.equal(['system']);
        expect(calls.getMulti).to.have.lengthOf(1);
        expect(calls.getMulti[0]).to.deep.include({
            domainId: 'system',
            projection: problemStub.PROJECTION_MANAGED_BANK,
        });
        expect(calls.getMulti[0].querySnapshot.$and[0]).to.deep.equal(scope);
        expect(calls.getMulti[0].querySnapshot.$and[1]).to.deep.equal({
            authoringMode: 'managed',
            hidden: true,
            archivedAt: { $exists: false },
            'managedAuthoring.metadataStatus': { $in: ['draft', 'confirmed'] },
        });
        expect(calls.getMulti[0].querySnapshot.$and[2]).to.have.property('$or');
        expect(calls.getMulti[0].querySnapshot.$and[2].$or.some((alternative: any) => alternative.tag)).to.equal(false);
        expect(handler.response.body).to.deep.include({
            page: 1,
            ppcount: 1,
            pcount: 1,
            qs: 'P3107',
            status: 'all',
            problemReviewUrl: '/problem_review',
        });
        expect(handler.response.body.managedAuthorsByDocId[7]).to.deep.equal([{ _id: 88, uname: 'user-88' }]);
        expect(handler.response.body.pendingContributionsByDocId[7]).to.deep.equal([{ uid: 89, scope: 'tag' }]);
        expect(handler.response.body.pendingContributionFingerprintByDocId[7]).to.equal('pending-fingerprint');
        expect(handler.response.body.contributionUdict[89].uname).to.equal('user-89');
    });

    it('splits draft and confirmed queues and preserves server pagination boundaries', async () => {
        const docs = Array.from({ length: 25 }, (_, index) => ({
            domainId: 'system',
            docId: index + 1,
            pid: `P${index + 1}`,
            title: `Title ${index + 1}`,
            authoringMode: 'managed',
            hidden: true,
            managedAuthoring: { metadataStatus: 'draft', workingTitle: `Work ${index + 1}` },
        }));
        getMultiResults = [docs, docs];
        countResult = 25;
        permitResults = [{ uid: 88, role: 'author' }];
        const handler = makeHandler(ProblemReviewHandler, {
            canBrowse: true,
            admin: true,
            scope: {},
        });

        await handler.get('forged', 2, '', 50, 'draft');
        expect(calls.getMulti[0].querySnapshot.$and[1]['managedAuthoring.metadataStatus']).to.equal('draft');
        expect(handler.response.body.pdocs.map((pdoc: any) => pdoc.docId)).to.deep.equal([21, 22, 23, 24, 25]);
        expect(handler.response.body.ppcount).to.equal(2);

        const confirmed = makeHandler(ProblemReviewHandler, {
            canBrowse: true,
            admin: true,
            scope: {},
        });
        await confirmed.get('forged', 1, '', 20, 'confirmed');
        expect(calls.getMulti[1].querySnapshot.$and[1]['managedAuthoring.metadataStatus']).to.equal('confirmed');
    });
});

describe('P2.11 authoritative problem route domain', () => {
    it('resolves copied Markdown and single-quoted HTML images on the standalone question page', async () => {
        const { cloneStatement } = require('../src/lib/problem-clone') as typeof import('../src/lib/problem-clone');
        const { clientProblemConfig } = require('../src/lib/problem-config') as typeof import('../src/lib/problem-config');
        const source = {
            domainId: 'library', docId: 19, displayPid: 'P5019', origins: ['https://oj.test'],
            attachments: [{ name: 'a(1).png' }, { name: 'b.png' }],
        };
        const outside = '![外部](https://outside.test/p/19/file/b.png)';
        const literal = '`file://b.png`';
        const target = cloneStatement(source, JSON.stringify({
            zh: `![图](https://oj.test/d/library/p/P5019/file/a(1).png?width=20&tid=old&issued=1&paperVersion=old&examAttempt=old#chart "题图")\n${literal}`,
            en: `<img src='/p/19/file/b.png' alt='chart'>\n${outside}`,
        }), { main: { options: ['![选项](/p/19/file/a(1).png)', '其他'] } });
        if (!isRecord(target.editor.main)) throw new TypeError('missing copied question');
        const copied = clientProblemConfig({ type: 'objective', answers: { main: ['A', 100, { choices: target.editor.main.options }] } });
        const handler = makeHandler(ProblemDetailHandler, {});
        getResults = [{
            domainId: 'system', docId: 7, owner: 42, hidden: false, title: 'P7', tag: [], problemKind: 'single',
            content: target.content, additional_file: source.attachments,
            config: copied,
        }];
        await handler._prepare('system', 7);
        const marker = { path: 'content.zh', offset: JSON.parse(target.content).zh.indexOf('\n') };
        handler.response.body.antiAiMarkerView = { markers: [marker] };
        await handler.get('system');
        const { content, config } = handler.response.body.pdoc;
        expect(JSON.parse(content)).to.deep.equal({
            zh: `![图](./7/file/a%281%29.png?width=20#chart "题图")\n${literal}`,
            en: `<img src='./7/file/b.png' alt='chart'>\n${outside}`,
        });
        expect(marker.offset).to.equal(JSON.parse(content).zh.indexOf('\n'));
        expect(config.questions[0].choices).to.deep.equal(['![选项](./7/file/a%281%29.png)', '其他']);
        expect(config.options.main).to.deep.equal(config.questions[0].choices);
        expect(copied.questions[0].choices[0]).to.equal('![选项](file://a(1).png)');
    });

    it('uses the paper route for same-site absolute images without an archive on detail and submit', async (t) => {
        const tid = new ObjectId();
        const startAt = new Date();
        t.mock.method(Module, '_load', (request: string, parent: NodeModule, isMain: boolean) => {
            if (request === '../model/system') return { default: { get: () => 'https://oj.test/' } };
            if (request === '../model/domain') return { default: domainStub };
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30, collStatus: { async findOne(query: { docId: ObjectId; uid: number; startAt: Date }) {
                        expect(query).to.include({ docId: tid, uid: 42, startAt });
                        return { startAt };
                    } },
                };
            }
            return originalLoad.call(Module, request, parent, isMain);
        });
        const outside = '![外站](https://outside.test/p/7/file/b.png)';
        const versions = new Set<string>();
        for (const HandlerClass of [ProblemDetailHandler, ProblemSubmitHandler]) {
            const handler = makeHandler(HandlerClass, {});
            handler.tdoc = {
                domainId: 'system', docId: tid, owner: 99, pids: [7], rule: 'oi',
                beginAt: new Date(+startAt - 60_000), endAt: new Date(+startAt + 60_000),
            };
            handler.tsdoc = { attend: 1, startAt };
            handler.request = { method: 'get', json: true, query: { tid: String(tid) } };
            getResults = [{
                domainId: 'system', docId: 7, owner: 99, title: 'P7', content: `![图](https://oj.test/d/system/p/7/file/b.png)\n${outside}`,
                config: { type: 'default' }, additional_file: [{ name: 'b.png' }],
            }];
            handler.url = (_name: string, params: { pid: number; filename: string }) => `/d/system/p/${params.pid}/file/${params.filename}`;
            await handler._prepare('system', 7, tid);
            await handler.get('system', tid);
            const { content } = handler.response.body.pdoc;
            const image = paperLinkAt(content, 0);
            if (!image?.image) throw new Error('missing legacy image');
            expect(image.url).to.match(/^\/d\/system\/p\/7\/file\/b\.png\?/);
            const { searchParams } = new URL(image.url, 'https://oj.test');
            expect(searchParams.get('tid')).to.equal(String(tid));
            expect(searchParams.has('issued')).to.equal(false);
            const version = searchParams.get('paperVersion');
            expect(version).to.match(/^[0-9a-f]{64}$/);
            if (version) versions.add(version);
            expect(content.slice(image.next)).to.equal(`\n${outside}`);
        }
        expect(versions.size).to.equal(1);
    });

    it('loads a public detail and all dependent data from the handler domain, not an injected argument', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
            },
        ];
        await handler._prepare('forged', 7);
        expect(calls.getViewableAuthorized[0][0]).to.equal('system');
        expect(calls.get).to.deep.equal([]);
        expect(calls.status[0][0]).to.equal('system');
        expect(handler.response.body.authorUdocs).to.deep.equal([{ _id: 42 }]);
        expect(handler.response.body.canEditProblem).to.equal(false);
        expect(handler.response.body.canSubmitProblem).to.equal(false);
        expect(handler.response.body.canRejudgeProblem).to.equal(false);
    });

    it('redacts a hidden knowledge map from an ordinary problem-detail response', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        knowledgeMapResults = [];
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeMapId,
                knowledgeNodeIds: ['node-1'],
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.pdoc.knowledgeMapId).to.equal(knowledgeMapId);
        expect(handler.response.body.pdoc).not.to.have.keys('knowledgeMapId', 'knowledgeNodeIds');
        expect(handler.response.body.knowledgeMapView).to.equal(null);
    });

    it('computes the managed draft edit entry from internal state without exposing that state', async () => {
        const handler = makeHandler(ProblemDetailHandler, { canEditContent: true, canSubmitManagedDraft: true });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Managed draft',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
                managedAuthoring: { workingTitle: 'Managed draft', metadataStatus: 'draft' },
            },
        ];

        await handler._prepare('forged', 7);

        expect(calls.getViewableAuthorized[0][3]).to.include('managedAuthoring');
        expect(handler.response.body.canEditProblem).to.equal(true);
        expect(handler.response.body.canSubmitProblem).to.equal(true);
        expect(handler.response.body.pdoc).not.to.have.property('managedAuthoring');
        expect(handler.pdoc).not.to.have.property('managedAuthoring');
    });

    it('publishes the whole-problem rejudge capability only to an authorized direct viewer', async () => {
        const handler = makeHandler(ProblemDetailHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_REJUDGE_PROBLEM,
        });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: {},
                additional_file: [],
                tag: [],
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.response.body.canRejudgeProblem).to.equal(true);
    });

    it('materializes a legacy managed problem detail from its private canonical node selection', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        permitResults = [{ uid: 77, role: 'author' }];
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Legacy managed',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
                managedAuthoring: { selectedMindmapNodeIds: ['node-1'], metadataStatus: 'confirmed' },
                knowledgeMapId,
            },
        ];

        await handler._prepare('forged', 7);

        expect(calls.knowledgeMaterializations).to.deep.equal([['node-1']]);
        expect(handler.response.body.knowledgeMapView).to.deep.equal({
            id: knowledgeMapId,
            title: knowledgeMapTitle,
            maps: [{ id: knowledgeMapId, title: knowledgeMapTitle }],
            nodes: [{ id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / node-1' }],
        });
        expect(handler.response.body.pdoc).not.to.have.property('managedAuthoring');
    });

    it('preserves independent problem access while redacting unauthorized private mindmap nodes on detail (X06)', async () => {
        // Mixed public + private nodes: unrelated user keeps problem access and sees only public node
        const mixedHandler = makeHandler(ProblemDetailHandler, { _id: 99 });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeMapId,
                knowledgeNodeIds: ['node-1', 'private-1'],
            },
        ];
        await mixedHandler._prepare('forged', 7);
        expect(mixedHandler.response.body.pdoc.title).to.equal('P7');
        expect(mixedHandler.response.body.pdoc.knowledgeNodeIds).to.deep.equal(['node-1']);
        expect(mixedHandler.response.body.knowledgeMapView).to.deep.equal({
            id: knowledgeMapId,
            title: knowledgeMapTitle,
            maps: [{ id: knowledgeMapId, title: knowledgeMapTitle }],
            nodes: [{ id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / node-1' }],
        });

        // Private-only node: unrelated user keeps problem access, knowledgeMapView is null and affiliation redacted
        const privateOnlyHandler = makeHandler(ProblemDetailHandler, { _id: 99 });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeMapId,
                knowledgeNodeIds: ['private-1'],
            },
        ];
        await privateOnlyHandler._prepare('forged', 7);
        expect(privateOnlyHandler.response.body.pdoc.title).to.equal('P7');
        expect(privateOnlyHandler.response.body.pdoc).not.to.have.keys('knowledgeMapId', 'knowledgeNodeIds');
        expect(privateOnlyHandler.response.body.knowledgeMapView).to.equal(null);

        // Authorized owner (_id 7) sees both public and private nodes
        const ownerHandler = makeHandler(ProblemDetailHandler, { _id: 7 });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeMapId,
                knowledgeNodeIds: ['node-1', 'private-1'],
            },
        ];
        await ownerHandler._prepare('forged', 7);
        expect(ownerHandler.response.body.pdoc.knowledgeNodeIds).to.deep.equal(['node-1', 'private-1']);
        expect(ownerHandler.response.body.knowledgeMapView).to.deep.equal({
            id: knowledgeMapId,
            title: knowledgeMapTitle,
            maps: [{ id: knowledgeMapId, title: knowledgeMapTitle }],
            nodes: [
                { id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / node-1' },
                { id: 'private-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / private-1' },
            ],
        });
    });

    it('carries the stable managed draft content capability into the files preflight', async () => {
        const handler = makeHandler(ProblemFilesHandler, { canEditContent: true });
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: true,
                title: 'Managed draft',
                content: 'statement',
                config: '',
                data: [],
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
                managedAuthoring: { workingTitle: 'Managed draft', metadataStatus: 'draft' },
            },
        ];
        handler.args = { operation: 'upload_file' };
        handler.request.body = { operation: 'upload_file', filename: '1.in', type: 'testdata' };

        await handler._prepare('forged', 7);
        maintainableResults = [{ ...handler.pdoc }];
        await handler.post();

        expect(handler.response.body.canEditProblem).to.equal(true);
    });

    it('exposes the canonical managed author instead of presenting the storage owner as the author', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        permitResults = [{ uid: 77, role: 'author' }];
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Managed problem',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.response.body.udoc).to.deep.equal({ _id: 42 });
        expect(handler.response.body.authorUdocs).to.deep.equal([{ _id: 77, uname: 'user-77' }]);
    });

    it('preserves the storage owner in contest and exam problem DOM without querying managed permits', async () => {
        const handler = makeHandler(ProblemDetailHandler, { canSubmitManagedDraft: true });
        handler.tdoc = {
            docId: 'contest',
            owner: 99,
            pids: [7],
            rule: 'acm',
            entryMode: 'open',
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 60_000),
        };
        handler.tsdoc = { attend: 1, startAt: new Date() };
        permitResults = [{ uid: 77, role: 'author' }];
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Managed contest problem',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
            },
        ];

        await handler._prepare('forged', 7, 'contest');

        expect(handler.response.body.udoc).to.equal(null);
        expect(handler.response.body.authorUdocs).to.deep.equal([]);
        expect(handler.response.body.virtualOwner).to.equal(null);
        expect(handler.response.body.canSubmitProblem).to.equal(false);
        expect(handler.response.body.canRejudgeProblem).to.equal(false);
        expect(calls.permits).to.deep.equal([]);
    });

    it('does not fall back to owner when a managed author profile is missing', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        permitResults = [{ uid: 77, role: 'author' }];
        missingUserIds.add(77);
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Managed problem',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.response.body.authorUdocs).to.deep.equal([]);
    });

    it('reports an unset managed author without substituting the storage owner', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Managed problem',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.response.body.authorUdocs).to.deep.equal([]);
    });

    it('publishes only resolved completed data contributors on the problem detail', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        completedDataContributorUids = [77, 88];
        missingUserIds.add(88);
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: 42,
                hidden: false,
                title: 'Contributed problem',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
            },
        ];

        await handler._prepare('forged', 7);

        expect(handler.response.body.dataContributorUdocs).to.deep.equal([{ _id: 77, uname: 'user-77' }]);
    });

    it('derives creation-hub kinds from the canonical upper and narrow capabilities', async () => {
        const trusted = makeHandler(ProblemCreateHubHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        await trusted.get();
        expect(trusted.response.body.problemKinds).to.deep.equal([{ kind: 'programming', slug: 'programming' }]);

        const admin = makeHandler(ProblemCreateHubHandler, { admin: true });
        await admin.get();
        expect(admin.response.body.problemKinds).to.have.length.greaterThan(1);

        const broadCreator = makeHandler(ProblemCreateHubHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        await broadCreator.get();
        expect(broadCreator.response.body.problemKinds).to.have.length.greaterThan(1);

        const denied = await captureFailure(() => makeHandler(ProblemCreateHubHandler, {}).get());
        expect(denied).to.be.instanceOf(TestPermissionError);
    });

    it('creates a problem only in the authoritative handler domain', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        handler.request.body = {
            title: 'Title',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '2',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
        };
        await handler.post('forged', 'Title', 'Statement', '', false, 2, [], true, 'self', 'builtin:self', 2026, '', '', 0, knowledgeMapId, [
            'node-1',
        ]);
        expect(calls.add[0][0]).to.equal('system');
        expect(createKinds).to.deep.equal(['managed-programming']);
    });

    it('creates a field-restricted managed draft and assigns the trusted creator path', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        handler.request.body = {
            title: 'Working title',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '4',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
        };

        await handler.post('forged', 'Working title', 'Statement', '', false, 4, [], true, 'self', 'builtin:self', 2026, '', '', 0, knowledgeMapId, [
            'node-1',
        ]);

        expect(createKinds).to.deep.equal(['managed-programming']);
        expect(calls.add[0]).to.deep.equal([
            'system',
            {
                workingTitle: 'Working title',
                difficulty: 4,
                sourceMeta: { template: 'self', year: 2026 },
                pidNamespaceId: 'builtin:self',
                knowledgeMapId,
                mindmapNodeIds: ['node-1'],
                authorUid: 42,
            },
            42,
            handler.user,
        ]);
        expect(handler.response.body).to.include({ docId: 7, authoringMode: 'managed', hidden: true });

        const validBody = { ...handler.request.body };
        for (const [field, value] of [
            ['pid', 'P9999'],
            ['tag', 'forged'],
            ['sourceMeta', '{"template":"self"}'],
            ['hidden', 'false'],
        ]) {
            handler.request.body = { ...validBody, [field]: value };
            const forged = await captureFailure(() =>
                handler.post(
                    'forged',
                    'Working title',
                    'Statement',
                    'P9999',
                    false,
                    4,
                    [],
                    true,
                    'self',
                    'builtin:self',
                    2026,
                    '',
                    '',
                    0,
                    knowledgeMapId,
                    ['node-1'],
                ),
            );
            expect(forged).to.be.instanceOf(GenericError);
        }

        for (const [body, args] of [
            [{ ...validBody, authorUid: '77' }, { authorUid: 77 }],
            [
                { ...validBody, trainingId: '64b000000000000000000010', chapterId: '1' },
                { trainingId: '64b000000000000000000010', chapterId: 1 },
            ],
        ] as const) {
            handler.request.body = body;
            const forged = await captureFailure(() =>
                handler.post(
                    'forged',
                    'Working title',
                    'Statement',
                    '',
                    false,
                    4,
                    [],
                    true,
                    'self',
                    'builtin:self',
                    2026,
                    '',
                    '',
                    0,
                    knowledgeMapId,
                    ['node-1'],
                    args.trainingId || '',
                    args.chapterId || '',
                    args.authorUid || 0,
                ),
            );
            expect(forged).to.be.instanceOf(TestPermissionError);
        }
        expect(calls.add).to.have.lengthOf(1);
    });

    it('lets an original broad creator use the same restricted self-managed programming path', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        handler.request.body = {
            title: 'Broad creator draft',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '3',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
        };

        await handler.post(
            'forged',
            'Broad creator draft',
            'Statement',
            '',
            false,
            3,
            [],
            true,
            'self',
            'builtin:self',
            2026,
            '',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
        );

        expect(createKinds).to.deep.equal(['managed-programming']);
        expect(calls.add[0][1]).to.deep.include({ authorUid: 42, workingTitle: 'Broad creator draft' });
        expect(handler.response.body).to.include({ authoringMode: 'managed', hidden: true });
    });

    it('delegates managed source, mindmap, and training semantics to the observable model boundary', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        const commonBody = {
            title: 'Working title',
            managed: 'true',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '4',
            knowledgeMapId,
        };
        const trainingId = '64b000000000000000000010';
        const cases = [
            {
                body: { ...commonBody, template: 'unknown', mindmapNodeIds: 'node-1' },
                args: ['unknown', 2026, ['node-1'], '', ''],
            },
            {
                body: { ...commonBody, template: 'self' },
                args: ['self', 2026, [], '', ''],
            },
        ] as const;

        const admin = makeHandler(ProblemCreateProgrammingHandler, { admin: true });
        for (const testCase of cases) {
            calls.add.length = 0;
            admin.request.body = testCase.body;
            await admin.post(
                'forged',
                'Working title',
                'Statement',
                '',
                false,
                4,
                [],
                true,
                testCase.args[0],
                'builtin:self',
                testCase.args[1],
                '',
                '',
                '',
                knowledgeMapId,
                [...testCase.args[2]],
                testCase.args[3],
                testCase.args[4],
            );

            expect(calls.add).to.have.lengthOf(1);
        }

        handler.request.body = { ...commonBody, template: 'self', mindmapNodeIds: 'node-1', trainingId };
        const deniedTraining = await captureFailure(() =>
            handler.post(
                'forged',
                'Working title',
                'Statement',
                '',
                false,
                4,
                [],
                true,
                'self',
                'builtin:self',
                2026,
                '',
                '',
                '',
                knowledgeMapId,
                ['node-1'],
                trainingId,
                '',
            ),
        );
        expect(deniedTraining).to.be.instanceOf(TestPermissionError);

        const source = readFileSync(resolve(__dirname, '../src/handler/problem.ts'), 'utf8');
        const start = source.indexOf('export class ProblemCreateProgrammingHandler');
        const end = source.indexOf('export const ProblemApi', start);
        const create = source.slice(start, end);
        expect(create).to.include("@post('template', Types.String, true)");
        expect(create).to.include("@post('pidNamespaceId', Types.String)");
        expect(create).to.include("@post('trainingId', Types.String, true)");
        expect(create).to.include("@post('chapterId', Types.String, true)");
        expect(create).not.to.include('Types.Range(MANAGED_SOURCE_TEMPLATES.map');
    });

    it('lets only a bank administrator pre-create a managed draft for one explicit author', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            admin: true,
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        handler.request.body = {
            title: 'Admin draft',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '3',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
            authorUid: '77',
        };
        await handler.post(
            'forged',
            'Admin draft',
            'Statement',
            '',
            false,
            3,
            [],
            true,
            'self',
            'builtin:self',
            2026,
            '',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
            undefined,
            0,
            77,
        );
        expect(calls.add.at(-1)?.[1]).to.deep.include({
            workingTitle: 'Admin draft',
            difficulty: 3,
            authorUid: 77,
        });
        expect(calls.add.at(-1)?.[2]).to.equal(42);
        expect(calls.add.at(-1)?.[3]).to.equal(handler.user);

        const teacher = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        teacher.request.body = { ...handler.request.body };
        const denied = await captureFailure(() =>
            teacher.post(
                'forged',
                'Admin draft',
                'Statement',
                '',
                false,
                3,
                [],
                true,
                'self',
                'builtin:self',
                2026,
                '',
                '',
                0,
                knowledgeMapId,
                ['node-1'],
                undefined,
                0,
                77,
            ),
        );
        expect(denied).to.be.instanceOf(TestPermissionError);
    });

    it('defaults an administrator-created managed draft to the current administrator author', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            admin: true,
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        handler.request.body = {
            title: 'Own admin draft',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '3',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
        };

        await handler.post(
            'forged',
            'Own admin draft',
            'Statement',
            '',
            false,
            3,
            [],
            true,
            'self',
            'builtin:self',
            2026,
            '',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
        );

        expect(calls.add.at(-1)?.[1]).to.deep.include({
            workingTitle: 'Own admin draft',
            authorUid: 42,
        });
        expect(calls.add.at(-1)?.[2]).to.equal(42);
        expect(calls.add.at(-1)?.[3]).to.equal(handler.user);
    });

    it('defaults an omitted managed draft difficulty to level one at the HTTP boundary', async () => {
        const handler = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        handler.request.body = {
            title: 'Difficulty default',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
        };

        await handler.post(
            'forged',
            'Difficulty default',
            'Statement',
            '',
            false,
            0,
            [],
            true,
            'self',
            'builtin:self',
            2026,
            '',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
        );

        expect(calls.add.at(-1)?.[1]?.difficulty).to.equal(1);
    });

    it('submits and hacks against the loaded problem domain', async () => {
        const submit = makeHandler(ProblemSubmitHandler, {});
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };
        await submit.post('forged', 'cpp', 'code', false, [], undefined);
        expect(calls.recordAdd[0][0]).to.equal('system');
        expect(calls.inc[0][0]).to.equal('system');

        calls.recordAdd.length = 0;
        const hack = makeHandler(ProblemHackHandler, {});
        hack.pdoc = { domainId: 'system', docId: 7 };
        hack.rdoc = { _id: 'target', lang: 'cpp', code: 'code' };
        await hack.post('forged', '1 2', false, undefined);
        expect(calls.recordAdd[0][0]).to.equal('system');
    });

    it('validates an opaque practice context at the final submit entry and passes only the trusted snapshot to Record', async () => {
        practiceContextResult = {
            _id: new ObjectId('66b800000000000000000020'),
            mode: 'student',
            revisions: [
                {
                    containerKind: 'course',
                    containerId: new ObjectId('66b800000000000000000021'),
                    scopeKind: 'chapter',
                    scopeId: 2,
                    revision: 1,
                },
            ],
        };
        const submit = makeHandler(ProblemSubmitHandler, {});
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };
        await submit.post('forged', 'cpp', 'code', false, [], undefined, practiceContextResult._id.toHexString());

        expect(calls.practiceContextAssertions).to.deep.equal([
            { contextId: practiceContextResult._id.toHexString(), domainId: 'system', uid: 42, pid: 7 },
        ]);
        expect(calls.practiceContextAccess[0]).to.include({ domainId: 'system', pid: 7, mode: 'student' });
        expect(calls.recordAdd[0][6].practiceContext).to.include({ contextId: practiceContextResult._id, trusted: true });
    });

    it('validates a controlled pretest context without persisting it on the pretest Record', async () => {
        practiceContextResult = {
            _id: new ObjectId('66b800000000000000000024'),
            mode: 'student',
            revisions: [
                {
                    containerKind: 'course',
                    containerId: new ObjectId('66b800000000000000000025'),
                    scopeKind: 'chapter',
                    scopeId: 2,
                    revision: 1,
                },
            ],
        };
        const submit = makeHandler(ProblemSubmitHandler, {});
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };

        await submit.post('forged', 'cpp', 'code', true, ['1 2\n'], undefined, practiceContextResult._id.toHexString());

        expect(calls.practiceContextAssertions).to.have.length(1);
        expect(calls.recordAdd[0][6]).to.deep.include({ type: 'pretest', input: ['1 2\n'] });
        expect(calls.recordAdd[0][6]).not.to.have.property('practiceContext');
    });

    it('issues a student context only after the canonical problem-entry access gate succeeds', async () => {
        const detail = makeHandler(ProblemDetailHandler, {});
        detail.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        detail.checkPriv = () => undefined;

        const context = await detail.resolvePracticePageContext('course', practiceContainer.docId, 'chapter', 2, false);

        expect(calls.practiceTargetAccess).to.have.length(1);
        expect(calls.practiceTargetAccess[0]).to.include({ domainId: 'system', pid: 7, mode: 'student' });
        expect(calls.practicePolicyReads).to.deep.equal([['system', 'course', practiceContainer.docId]]);
        expect(calls.practiceContextIssues[0]).to.include({ domainId: 'system', uid: 42, pid: 7, scopeId: 2, mode: 'student' });
        expect(context).to.deep.include({ controlled: true, bypassed: false, contextId: '66b800000000000000000029', mode: 'student' });
        expect(context.policy).to.deep.equal(practiceLatestRevision.policy);
    });

    it('keeps collaborators unrestricted unless they explicitly request student preview', async () => {
        const detail = makeHandler(ProblemDetailHandler, { canPreviewPractice: true });
        detail.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        detail.checkPriv = () => undefined;

        const bypass = await detail.resolvePracticePageContext('course', practiceContainer.docId, 'chapter', 2, false);
        expect(bypass).to.deep.include({ controlled: false, bypassed: true, previewAvailable: true });
        expect(calls.practiceContextIssues).to.have.length(0);

        const preview = await detail.resolvePracticePageContext('course', practiceContainer.docId, 'chapter', 2, true);
        expect(preview).to.deep.include({ controlled: true, bypassed: false, previewAvailable: true, mode: 'preview' });
        expect(calls.practiceContextIssues.at(-1)?.mode).to.equal('preview');
    });

    it('leaves ordinary problem pages untouched and refuses practice entry inside Contest or VP', async () => {
        const detail = makeHandler(ProblemDetailHandler, {});
        detail.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        detail.checkPriv = () => undefined;

        expect(await detail.resolvePracticePageContext('', undefined, '', undefined, false)).to.equal(undefined);
        expect(calls.practiceTargetAccess).to.have.length(0);
        expect(calls.practicePolicyReads).to.have.length(0);

        detail.tdoc = { docId: new ObjectId('66b800000000000000000028'), pids: [7] };
        const error = await captureFailure(() => detail.resolvePracticePageContext('course', practiceContainer.docId, 'chapter', 2, false));
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.practiceTargetAccess).to.have.length(0);
    });

    it('removes only the independent programming submit page for a controlled IDE-only policy', async () => {
        const submit = makeHandler(ProblemSubmitHandler, {});
        submit.practicePageContext = {
            controlled: true,
            policy: { prohibitExternalCodeInjection: true, removeIndependentSubmitForm: true, antiAiCopyInjection: false },
        };
        submit.pdoc = { domainId: 'system', docId: 7, problemKind: 'programming', config: { type: 'default' } };
        expect(await captureFailure(() => submit.get())).to.be.instanceOf(GenericError);

        submit.pdoc = { domainId: 'system', docId: 8, problemKind: 'function', config: { type: 'function', langs: ['cpp'] } };
        await submit.get();
        expect(submit.response.template).to.equal('problem_submit.html');
        expect(submit.response.body.practiceIntegrity).to.equal(submit.practicePageContext);
    });

    it('rejects a Contest or VP submission carrying a practice context before context lookup or Record creation', async () => {
        const submit = makeHandler(ProblemSubmitHandler, {});
        const tid = new ObjectId('66b800000000000000000022');
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };
        submit.tdoc = { docId: tid, pids: [7] };
        const error = await captureFailure(() => submit.post('forged', 'cpp', 'code', false, [], tid, new ObjectId().toHexString()));
        expect(error).to.be.instanceOf(Error);
        expect(calls.practiceContextAssertions).to.deep.equal([]);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('does not let an empty body tid downgrade a query-loaded Contest submission into ordinary practice', async () => {
        const submit = makeHandler(ProblemSubmitHandler, {});
        const tid = new ObjectId('66b800000000000000000023');
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };
        submit.tdoc = { docId: tid, rule: 'acm', pids: [7] };

        const error = await captureFailure(() => submit.post('forged', 'cpp', 'code', false, [], undefined, new ObjectId().toHexString()));

        expect(error).to.be.instanceOf(Error);
        expect(calls.practiceContextAssertions).to.deep.equal([]);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('rejects a non-canonical practice context id before lookup or Record creation', async () => {
        const submit = makeHandler(ProblemSubmitHandler, {});
        submit.pdoc = { domainId: 'system', docId: 7, config: { type: 'default' } };

        const error = await captureFailure(() => submit.post('forged', 'cpp', 'code', false, [], undefined, 'bad\ncontext'));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.practiceContextAssertions).to.deep.equal([]);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('moves the submit route permission into the problem-aware handler without weakening hacks', async () => {
        const routes: any[][] = [];
        await applyProblemHandlers({
            Route: (...args: any[]) => routes.push(args),
            inject: async (_deps: string[], callback: (services: any) => unknown) => callback({ api: { provide: () => undefined } }),
        });

        const submitRoute = routes.find(([name]) => name === 'problem_submit');
        const hackRoute = routes.find(([name]) => name === 'problem_hack');
        expect(submitRoute).to.have.length(3);
        expect(hackRoute?.[3]).to.equal(PERM.PERM_SUBMIT_PROBLEM);
    });

    it('allows only a problem-aware direct draft author through submit prepare', async () => {
        const denied = makeHandler(ProblemSubmitHandler, {});
        denied.pdoc = { domainId: 'system', docId: 7, problemKind: 'programming', config: { type: 'default' } };
        denied.canSubmitLoadedProblem = false;
        const error = await captureFailure(() => denied.prepare('forged', undefined));
        expect(error).to.be.instanceOf(TestPermissionError);
        expect(error.params).to.deep.equal([PERM.PERM_SUBMIT_PROBLEM]);

        const author = makeHandler(ProblemSubmitHandler, {});
        author.pdoc = { domainId: 'system', docId: 7, problemKind: 'programming', config: { type: 'default' } };
        author.canSubmitLoadedProblem = true;
        await author.prepare('forged', undefined);
    });

    it('returns and audits the exact number of records queued by whole-problem rejudge', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        handler.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        handler.checkPerm = (permission: bigint) => {
            expect(permission).to.equal(PERM.PERM_REJUDGE_PROBLEM);
        };
        handler.back = (body: unknown) => {
            handler.response.body = body;
        };
        recordGetMultiResults = [
            [
                { _id: 'rid-1', contest: null },
                { _id: 'rid-2', contest: 'contest-1' },
            ],
        ];

        await handler.postRejudge('forged', 7);

        expect(calls.recordGetMulti).to.deep.equal([
            [
                'system',
                {
                    pid: 7,
                    contest: { $nin: ['generate', 'pretest', 'verify'] },
                    virtualAttemptId: { $exists: false },
                    status: { $ne: -2 },
                    'files.hack': { $exists: false },
                    manualPending: { $ne: true },
                    manualGrade: { $exists: false },
                },
            ],
        ]);
        expect(calls.recordReset).to.deep.equal([['system', ['rid-1', 'rid-2'], true]]);
        expect(calls.recordJudge).to.deep.equal([
            ['system', ['rid-2'], -100, { detail: false }, { rejudge: true }],
            ['system', ['rid-1'], -100, {}, { rejudge: true }],
        ]);
        expect(handler.response.body).to.deep.equal({ ok: true, rejudged: 2 });
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.rejudge.all');
        expect(calls.oplog.at(-1)?.[2]).to.deep.include({ pid: 7, count: 2, skippedEndedContest: 0, skippedLockedLegacy: 0 });
    });

    it('reports and audits skipped ended-contest and locked-legacy records during whole-problem rejudge', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        handler.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        handler.checkPerm = () => undefined;
        handler.back = (body: unknown) => {
            handler.response.body = body;
        };
        recordGetMultiResults = [
            [
                { _id: 'rid-1', contest: null },
                { _id: 'rid-2', contest: 'ended-contest' },
                { _id: 'rid-3', contest: 'locked-contest', setRoundId: 'locked-round' },
            ],
        ];
        rejudgeFilterOverride = async (_domainId, rdocs, options) => {
            expect(options).to.deep.equal({ skipEndedContests: true });
            return { eligible: [rdocs[0]], skippedEndedContest: 1, skippedLockedLegacy: 1 };
        };
        try {
            await handler.postRejudge('system', 7);
        } finally {
            rejudgeFilterOverride = null;
        }
        expect(calls.recordReset).to.deep.equal([['system', ['rid-1'], true]]);
        expect(handler.response.body).to.deep.equal({
            ok: true,
            rejudged: 1,
            skippedEndedContest: 1,
            skippedLockedLegacy: 1,
        });
        expect(calls.oplog.at(-1)?.[2]).to.deep.include({
            pid: 7,
            count: 1,
            skippedEndedContest: 1,
            skippedLockedLegacy: 1,
        });
    });

    it('accepts an external alphanumeric PID when dispatching whole-problem rejudge', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        handler.pdoc = { domainId: 'system', docId: 2752, pid: 'HDU1139', config: { type: 'default' } };
        handler.checkPerm = () => undefined;
        handler.back = (body: unknown) => {
            handler.response.body = body;
        };
        recordGetMultiResults = [[]];

        await handler.postRejudge({ domainId: 'system', pid: 'HDU1139' });

        expect(handler.response.body).to.deep.equal({ ok: true, rejudged: 0 });
        expect(calls.recordGetMulti[0]?.[1]).to.deep.include({ pid: 2752 });
    });

    it('rejects forged contest context before whole-problem rejudge reads any records', async () => {
        const handler = makeHandler(ProblemDetailHandler, {});
        handler.pdoc = { domainId: 'system', docId: 7, pid: 'P7', config: { type: 'default' } };
        handler.tdoc = { docId: 'contest-1' };
        handler.checkPerm = () => undefined;

        const error = await captureFailure(() => handler.postRejudge('forged', 7));

        expect(error).to.be.instanceOf(GenericError);
        expect(error.message).to.equal('tid');
        expect(calls.recordGetMulti).to.deep.equal([]);
        expect(calls.recordReset).to.deep.equal([]);
        expect(calls.recordJudge).to.deep.equal([]);
    });

    it('edits problem metadata and config/files only in the loaded problem domain', async () => {
        const edit = makeHandler(ProblemEditHandler, {});
        edit.pdoc = { domainId: 'system', docId: 7, pid: 'P7' };
        edit.canEditLoadedProblem = true;
        await edit.post('forged', 'P7', 'Title', 'Statement', 'P7', false, [], undefined, [], 0, false);
        expect(calls.edit[0][0]).to.equal('system');
        expect(calls.edit[0][3]).to.equal(edit.user);

        const files = makeHandler(ProblemFilesHandler, {});
        files.pdoc = { domainId: 'system', docId: 7, data: [], additional_file: [] };
        files.request.files = {
            file: { filepath: '/tmp/config.yaml', originalFilename: 'config.yaml', size: 1 },
        };
        getResults.push({ domainId: 'system', docId: 7, structureRevision: 2, data: [{ name: 'config.yaml', size: 1 }] });
        await files.postUploadFile('forged', 'config.yaml', 'testdata');
        expect(calls.renameFile[0][0]).to.equal('system');
    });

    it('returns the post-upload revision without test files for statement images', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = { domainId: 'system', docId: 7, problemKind: 'programming', structureRevision: 4 };
        handler.request.files = { file: { filepath: '/tmp/image.png', originalFilename: 'image.png', size: 1 } };
        let receipt: unknown;
        handler.back = (body: unknown) => { receipt = body; };
        getResults.push({ domainId: 'system', docId: 7, structureRevision: 6, data: [{ name: 'hidden.in' }] });
        await handler.postUploadFile('forged', 'image.png', 'additional_file');
        expect(calls.get.at(-1)).to.deep.equal(['system', 7, ['structureRevision'], true]);
        expect(receipt).to.deep.equal({ ok: true, operation: 'upload_file', type: 'additional_file', filename: 'image.png', structureRevision: 6 });
    });

    it('routes the complete legacy owner file mutation matrix through canonical content claims', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = { domainId: 'system', docId: 7, owner: 42, data: [], additional_file: [] };
        handler.request.files = {
            file: { filepath: '/tmp/file.txt', originalFilename: 'file.txt', size: 1 },
        };

        getResults.push({ domainId: 'system', docId: 7, structureRevision: 2, data: [{ name: 'config.yaml', size: 1 }] });
        await handler.postUploadFile('forged', 'config.yaml', 'testdata');
        await handler.postUploadFile('forged', 'notes.txt', 'additional_file');
        await handler.postRenameFiles('forged', ['config.yaml'], ['config.yml'], 'testdata');
        await handler.postRenameFiles('forged', ['notes.txt'], ['readme.txt'], 'additional_file');
        await handler.postDeleteFiles('forged', ['config.yml'], 'testdata');
        await handler.postDeleteFiles('forged', ['readme.txt'], 'additional_file');

        expect(calls.claims.map(({ operation, options }) => ({ operation, capability: options.capability }))).to.deep.equal([
            { operation: 'files-upload', capability: 'data' },
            { operation: 'files-upload', capability: 'data' },
            { operation: 'files-rename', capability: 'data' },
            { operation: 'files-rename', capability: 'data' },
            { operation: 'files-delete', capability: 'data' },
            { operation: 'files-delete', capability: 'data' },
        ]);
        expect(calls.renameFile).to.have.length(6);
        expect(calls.renameFile.every((args) => args[0] === 'system' && args[1] === 7)).to.equal(true);
    });
});

describe('P2.13 managed programming edit boundary', () => {
    const structuredStatement = {
        schemaVersion: 1,
        locale: 'zh-CN',
        background: { state: 'absent', content: '' },
        description: { state: 'present', content: 'New statement' },
        input: { state: 'absent', content: '' },
        output: { state: 'absent', content: '' },
        examples: { state: 'absent', items: [] },
        hints: { state: 'absent', content: '' },
    };

    function managedHandler() {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Formal title',
            content: 'Old statement',
            hidden: true,
            tag: ['system-tag'],
            difficulty: 3,
            lockHidden: true,
            problemKind: 'programming',
            structureRevision: 2,
            authoringMode: 'managed',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            managedAuthoring: { workingTitle: 'Working title', selectedMindmapNodeIds: ['node-1'], metadataStatus: 'draft' },
        };
        handler.canEditLoadedProblem = true;
        handler.user.canEditContent = true;
        return handler;
    }

    it('sends only the canonical statement to the structured save boundary', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = { programmingStatement, expectedStructureRevision: '2' };

        await handler.post(
            'forged',
            'P7',
            undefined,
            undefined,
            undefined,
            false,
            [],
            undefined,
            [],
            undefined,
            undefined,
            2,
            '',
            '',
            false,
            false,
            undefined,
            programmingStatement,
        );

        expect(calls.edit).to.deep.equal([]);
        expect(calls.statementSaves).to.have.lengthOf(1);
        expect(calls.statementSaves[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            expectedStructureRevision: 2,
            programmingStatement: structuredStatement,
            metadata: {},
        });
    });

    it('forwards expectedStructureRevision 0 to the structured save boundary instead of treating it as missing', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = { programmingStatement, expectedStructureRevision: '0' };

        await handler.post(
            'forged',
            'P7',
            undefined,
            undefined,
            undefined,
            false,
            [],
            undefined,
            [],
            undefined,
            undefined,
            0,
            '',
            '',
            false,
            false,
            undefined,
            programmingStatement,
        );

        expect(calls.edit).to.deep.equal([]);
        expect(calls.statementSaves).to.have.lengthOf(1);
        expect(calls.statementSaves[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            expectedStructureRevision: 0,
            programmingStatement: structuredStatement,
        });
    });

    it('still rejects a structured save when expectedStructureRevision is omitted', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = { programmingStatement };

        const error = await captureFailure(() =>
            handler.post(
                'forged',
                'P7',
                undefined,
                undefined,
                undefined,
                false,
                [],
                undefined,
                [],
                undefined,
                undefined,
                undefined,
                '',
                '',
                false,
                false,
                undefined,
                programmingStatement,
            ),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.statementSaves).to.deep.equal([]);
    });

    it('forwards the explicit cleared-unclassified confirmation for legacy statement conversion', async () => {
        const handler = managedHandler();
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = {
            programmingStatement,
            expectedStructureRevision: '2',
            conversionFingerprint: 'legacy-fingerprint',
            conversionUnclassified: '',
        };

        await handler.post(
            'forged',
            'P7',
            undefined,
            undefined,
            undefined,
            false,
            [],
            undefined,
            [],
            undefined,
            undefined,
            2,
            '',
            '',
            false,
            false,
            undefined,
            programmingStatement,
            undefined,
            'legacy-fingerprint',
            undefined,
        );

        expect(calls.statementSaves).to.have.lengthOf(1);
        expect(calls.statementSaves[0]).to.deep.include({
            conversionFingerprint: 'legacy-fingerprint',
            conversionUnclassified: '',
        });
    });

    it('lets the managed draft author update the working title, difficulty, and knowledge nodes together', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        handler.user.canEditMetadata = true;
        handler.user.canEditTags = true;
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = {
            title: 'Corrected working title',
            programmingStatement,
            difficulty: '5',
            knowledgeNodeIds: 'node-1',
            expectedStructureRevision: '2',
        };

        await handler.post(
            'forged',
            'P7',
            'Corrected working title',
            undefined,
            undefined,
            false,
            [],
            undefined,
            ['node-1'],
            5,
            undefined,
            2,
            '',
            '',
            false,
            false,
            undefined,
            programmingStatement,
        );

        expect(calls.edit).to.deep.equal([]);
        expect(calls.statementSaves[0].metadata).to.deep.equal({
            title: '待审核 · Corrected working title',
            difficulty: 5,
            managedAuthoring: {
                workingTitle: 'Corrected working title',
                selectedMindmapNodeIds: ['node-1'],
                metadataStatus: 'draft',
            },
        });
    });

    it('accepts a managed author knowledge-node suggestion only while the problem is a draft', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        handler.user.canEditContent = true;
        const programmingStatement = JSON.stringify(structuredStatement);
        handler.request.body = { programmingStatement, knowledgeNodeIds: 'node-1', expectedStructureRevision: '2' };

        await handler.post(
            'forged',
            'P7',
            undefined,
            undefined,
            undefined,
            false,
            [],
            undefined,
            ['node-1'],
            undefined,
            undefined,
            2,
            '',
            '',
            false,
            false,
            undefined,
            programmingStatement,
        );

        expect(calls.knowledgeMaterializations.at(-1)).to.deep.equal(['node-1']);
        expect(calls.statementSaves[0].metadata).to.deep.equal({
            managedAuthoring: {
                workingTitle: 'Working title',
                selectedMindmapNodeIds: ['node-1'],
                metadataStatus: 'draft',
            },
        });

        calls.edit.length = 0;
        handler.request.body = { programmingStatement, knowledgeNodeIds: '', expectedStructureRevision: '2' };
        const empty = await captureFailure(() =>
            handler.post(
                'forged',
                'P7',
                undefined,
                undefined,
                undefined,
                false,
                [],
                undefined,
                [],
                undefined,
                undefined,
                2,
                '',
                '',
                false,
                false,
                undefined,
                programmingStatement,
            ),
        );
        expect(empty).to.be.instanceOf(GenericError);
        expect(calls.knowledgeMaterializations.at(-1)).to.deep.equal([]);
        expect(calls.edit).to.deep.equal([]);

        calls.edit.length = 0;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        const denied = await captureFailure(() =>
            handler.post(
                'forged',
                'P7',
                undefined,
                undefined,
                undefined,
                false,
                [],
                undefined,
                ['node-1'],
                undefined,
                undefined,
                2,
                '',
                '',
                false,
                false,
                undefined,
                programmingStatement,
            ),
        );
        expect(denied).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
    });

    it('serves persisted training memberships for a confirmed managed problem', async () => {
        const handler = managedHandler();
        handler.pdoc.hidden = false;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        handler.pdoc.data = [];
        handler.pdoc.additional_file = [];
        managedTrainingPlacementResults = [
            { trainingId: 'training-1', trainingTitle: '牛客暑期多校训练集', chapterId: 40, chapterTitle: '2026年牛客-第1场' },
            { trainingId: 'training-2', trainingTitle: '数据结构训练', chapterId: 3, chapterTitle: '并查集' },
        ];
        maintainableResults = [{ config: 'type: default\n' }];

        await handler.get();

        expect(handler.response.body.managedTrainingPlacements).to.deep.equal(managedTrainingPlacementResults);
    });

    it('rejects a missing chapter before saving and retries the same structured draft revision once', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'structured-v1';
        handler.user.admin = true;
        const programmingStatement = JSON.stringify(structuredStatement);
        const trainingId = '64b000000000000000000010';
        const save = (chapterId: string) => {
            handler.request.body = { programmingStatement, trainingId, chapterId, expectedStructureRevision: '2' };
            return handler.post(
                'system', 'P7', undefined, undefined, undefined, true, [], undefined, [], undefined, undefined,
                2, '', '', false, false, undefined, programmingStatement, undefined, undefined, undefined, undefined, trainingId, chapterId,
            );
        };
        expect(await captureFailure(() => save(''))).to.be.instanceOf(GenericError);
        expect(calls.statementSaves).to.deep.equal([]);
        expect(calls.edit).to.deep.equal([]);
        await save('40');
        expect(calls.statementSaves).to.have.lengthOf(1);
        expect(calls.statementSaves[0]).to.deep.include({
            expectedStructureRevision: 2,
            draftPlacement: { trainingId, chapterId: 40 },
            programmingStatement: structuredStatement,
        });
        expect(handler.response.body.structureRevision).to.equal(3);
    });

    it('lets a bank administrator bind pending training on an existing hidden draft', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'legacy-import-v1';
        handler.user.admin = true;
        handler.request.body = {
            content: 'New statement',
            trainingId: 'training-1',
            chapterId: '40',
            expectedStructureRevision: '2',
        };

        await handler.post(
            'forged',
            'P7',
            undefined,
            'New statement',
            undefined,
            true,
            [],
            undefined,
            [],
            undefined,
            undefined,
            2,
            '',
            '',
            false,
            false,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'training-1',
            '40',
        );

        expect(calls.edit[0][2]).to.deep.equal({ content: 'New statement', html: false });
        expect(calls.edit).to.have.lengthOf(1);
        expect(calls.edit[0][5]).to.deep.include({
            expectedStructureRevision: 2,
            draftPlacement: { trainingId: 'training-1', chapterId: 40 },
        });
        expect(calls.publish).to.deep.equal([]);
    });

    it('does not bind training on a confirmed managed problem from the editor', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'legacy-import-v1';
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        handler.user.admin = true;
        handler.request.body = {
            content: 'New statement',
            trainingId: 'training-1',
            chapterId: '40',
            expectedStructureRevision: '2',
        };

        const error = await captureFailure(() =>
            handler.post(
                'forged',
                'P7',
                undefined,
                'New statement',
                undefined,
                true,
                [],
                undefined,
                [],
                undefined,
                undefined,
                2,
                '',
                '',
                false,
                false,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'training-1',
                '40',
            ),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.publish).to.deep.equal([]);
    });

    it('refuses training fields from a non-admin before any draft save', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'legacy-import-v1';
        handler.request.body = {
            content: 'New statement',
            trainingId: 'training-1',
            expectedStructureRevision: '2',
        };

        const error = await captureFailure(() =>
            handler.post('forged', 'P7', undefined, 'New statement', undefined, true, [], undefined, [], undefined, undefined, 2),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
    });

    it('does not unhide an ordinary hidden problem when hidden is omitted', async () => {
        const handler = makeHandler(ProblemEditHandler, { canPublish: true, canEditContent: true });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Ordinary',
            content: 'Old statement',
            hidden: true,
            difficulty: 5,
            lockHidden: true,
            problemKind: 'programming',
            statementFormat: 'legacy-import-v1',
            structureRevision: 2,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = { title: 'Ordinary', content: 'New statement', expectedStructureRevision: '2' };

        await handler.post('forged', 'P7', 'Ordinary', 'New statement', undefined, false, [], undefined, [], undefined, undefined, 2);

        expect(calls.edit[0][2]).to.deep.equal({
            content: 'New statement',
            html: false,
            title: 'Ordinary',
            pid: 'P7',
        });
    });

    it('publishes a confirmed hidden managed problem from the editor instead of a raw unhide', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'legacy-import-v1';
        handler.user.admin = true;
        handler.user.canPublish = true;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        handler.request.body = { content: 'New statement', hidden: 'false', expectedStructureRevision: '2' };

        await handler.post('forged', 'P7', undefined, 'New statement', undefined, false, [], undefined, [], undefined, undefined, 2);

        expect(calls.edit[0][2]).to.deep.equal({ content: 'New statement', html: false });
        expect(calls.edit[0][5]).to.include({ expectedStructureRevision: 2 });
        expect(calls.publish).to.have.lengthOf(1);
        expect(calls.publish[0]).to.deep.include({
            domainId: 'system',
            docId: 7,
            formalTitle: 'Formal title',
            difficulty: 3,
            expectedStructureRevision: calls.edit[0][5].expectedStructureRevision,
            actor: 42,
            finalHidden: false,
        });
    });

    it('still refuses to unhide a managed draft from the editor', async () => {
        const handler = managedHandler();
        handler.pdoc.statementFormat = 'legacy-import-v1';
        handler.user.admin = true;
        handler.user.canPublish = true;
        handler.request.body = { content: 'New statement', hidden: 'false', expectedStructureRevision: '2' };

        const error = await captureFailure(() =>
            handler.post('forged', 'P7', undefined, 'New statement', undefined, false, [], undefined, [], undefined, undefined, 2),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.publish).to.deep.equal([]);
    });

    it('exposes draft training and namespace-correction capabilities on the editor page', async () => {
        const handler = makeHandler(ProblemEditHandler, { admin: true, canEditContent: true, canPublish: true });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'programming',
            authoringMode: 'managed',
            hidden: true,
            structureRevision: 2,
            managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [] },
        };

        await handler.get();

        expect(handler.response.body.canAssignManagedTraining).to.equal(true);
        expect(handler.response.body.canCorrectManagedPidNamespace).to.equal(true);
        expect(handler.response.body.pidNamespaces.length).to.be.greaterThan(1);

        const confirmed = makeHandler(ProblemEditHandler, { admin: true, canEditContent: true, canPublish: true });
        confirmed.pdoc = {
            ...handler.pdoc,
            hidden: true,
            managedAuthoring: { metadataStatus: 'confirmed', selectedMindmapNodeIds: [] },
        };
        await confirmed.get();
        expect(confirmed.response.body.canAssignManagedTraining).to.equal(false);
        expect(confirmed.response.body.canCorrectManagedPidNamespace).to.equal(false);
        expect(confirmed.response.body.pidNamespaces).to.equal(undefined);

        const published = makeHandler(ProblemEditHandler, { admin: true, canEditContent: true, canPublish: true });
        published.pdoc = {
            ...handler.pdoc,
            hidden: false,
            managedAuthoring: { metadataStatus: 'confirmed', selectedMindmapNodeIds: [] },
        };
        await published.get();
        expect(published.response.body.canAssignManagedTraining).to.equal(false);
        expect(published.response.body.canCorrectManagedPidNamespace).to.equal(false);
        expect(published.response.body.pidNamespaces).to.equal(undefined);

        const author = makeHandler(ProblemEditHandler, { canEditContent: true });
        author.pdoc = handler.pdoc;
        await author.get();
        expect(author.response.body.canAssignManagedTraining).to.equal(false);
        expect(author.response.body.canCorrectManagedPidNamespace).to.equal(false);
        expect(author.response.body.pidNamespaces).to.equal(undefined);
    });

    it('lets the published author update content and difficulty while keeping the confirmed formal title locked', async () => {
        const handler = managedHandler();
        handler.user.canEditMetadata = true;
        handler.user.canEditTags = true;
        handler.pdoc.hidden = false;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        handler.request.body = { content: 'New statement', difficulty: '5', expectedStructureRevision: '2' };

        await handler.post('forged', 'P7', undefined, 'New statement', undefined, false, [], undefined, [], 5, undefined, 2);
        expect(calls.edit[0][2]).to.deep.equal({ content: 'New statement', html: false, difficulty: 5 });

        calls.edit.length = 0;
        handler.request.body = { content: 'Newer statement', title: 'Working title', expectedStructureRevision: '2' };
        const error = await captureFailure(() =>
            handler.post('forged', 'P7', 'Working title', 'Newer statement', undefined, false, [], undefined, [], undefined, undefined, 2),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.oplog.at(-1)?.[2]?.fields).to.deep.equal(['title']);
    });

    it('accepts a reviewed formal title only in its own administrator field and never from a draft-page title', async () => {
        const formalArgs = (formalTitle: string, content: string) =>
            ['forged', 'P7', undefined, content, undefined, false, [], undefined, [], undefined, undefined, 2, '', '', false, false, undefined, undefined, undefined, undefined, undefined, formalTitle] as const;
        const handler = managedHandler();
        handler.user.canEditMetadata = true;
        handler.user.canEditFormalTitle = true;
        handler.pdoc.hidden = false;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';

        handler.request.body = { content: 'New statement', formalTitle: '  Corrected title  ', expectedStructureRevision: '2' };
        await handler.post(...formalArgs('  Corrected title  ', 'New statement'));
        expect(calls.edit[0][2]).to.deep.equal({ content: 'New statement', html: false, title: 'Corrected title' });

        calls.edit.length = 0;
        handler.request.body = { content: 'Newer statement', formalTitle: 'Formal title', expectedStructureRevision: '2' };
        await handler.post(...formalArgs('Formal title', 'Newer statement'));
        expect(calls.edit[0][2]).to.deep.equal({ content: 'Newer statement', html: false });

        calls.edit.length = 0;
        handler.request.body = { content: 'Blank title', formalTitle: '   ', expectedStructureRevision: '2' };
        const blank = await captureFailure(() => handler.post(...formalArgs('   ', 'Blank title')));
        expect(blank).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);

        // A page loaded while the problem was still a draft posts its working title; the reviewed problem rejects it.
        handler.request.body = { content: 'Stale draft save', title: 'Old working title', expectedStructureRevision: '2' };
        const staleDraftPage = await captureFailure(() =>
            handler.post('forged', 'P7', 'Old working title', 'Stale draft save', undefined, false, [], undefined, [], undefined, undefined, 2),
        );
        expect(staleDraftPage).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.oplog.at(-1)?.[2]?.fields).to.deep.equal(['title']);

        const author = managedHandler();
        author.user.canEditMetadata = true;
        author.pdoc.hidden = false;
        author.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        author.request.body = { content: 'Author statement', formalTitle: 'Author title', expectedStructureRevision: '2' };
        const authorDenied = await captureFailure(() => author.post(...formalArgs('Author title', 'Author statement')));
        expect(authorDenied).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.oplog.at(-1)?.[2]?.fields).to.deep.equal(['formalTitle']);
    });

    it('keeps the coupled working title on an administrator draft and forwards a corrected formal title on structured saves', async () => {
        const programmingStatement = JSON.stringify(structuredStatement);
        const structuredArgs = (title: string | undefined, formalTitle?: string) =>
            [
                'forged',
                'P7',
                title,
                undefined,
                undefined,
                false,
                [],
                undefined,
                [],
                undefined,
                undefined,
                2,
                '',
                '',
                false,
                false,
                undefined,
                programmingStatement,
                undefined,
                undefined,
                undefined,
                formalTitle,
            ] as const;

        const draftHandler = managedHandler();
        draftHandler.pdoc.statementFormat = 'structured-v1';
        draftHandler.pdoc.programmingStatement = structuredStatement;
        draftHandler.user.canEditMetadata = true;
        draftHandler.user.canEditFormalTitle = true;
        draftHandler.request.body = { title: 'Renamed draft', programmingStatement, expectedStructureRevision: '2' };
        await draftHandler.post(...structuredArgs('Renamed draft'));
        expect(calls.statementSaves.at(-1).metadata).to.deep.equal({
            title: '待审核 · Renamed draft',
            managedAuthoring: { workingTitle: 'Renamed draft', selectedMindmapNodeIds: ['node-1'], metadataStatus: 'draft' },
        });
        const savesBeforePremature = calls.statementSaves.length;
        draftHandler.request.body = { formalTitle: 'Premature formal title', programmingStatement, expectedStructureRevision: '2' };
        const premature = await captureFailure(() => draftHandler.post(...structuredArgs(undefined, 'Premature formal title')));
        expect(premature).to.be.instanceOf(GenericError);
        expect(calls.statementSaves).to.have.lengthOf(savesBeforePremature);

        const handler = managedHandler();
        handler.pdoc.hidden = false;
        handler.pdoc.statementFormat = 'structured-v1';
        handler.pdoc.programmingStatement = structuredStatement;
        handler.pdoc.managedAuthoring.metadataStatus = 'confirmed';
        handler.user.canEditMetadata = true;
        handler.user.canEditFormalTitle = true;
        handler.request.body = { formalTitle: 'Corrected formal title', programmingStatement, expectedStructureRevision: '2' };
        await handler.post(...structuredArgs(undefined, 'Corrected formal title'));
        expect(calls.edit).to.deep.equal([]);
        expect(calls.statementSaves.at(-1).metadata).to.deep.equal({ title: 'Corrected formal title' });
    });

    it('rejects forbidden managed fields as one audited request even when the value is unchanged', async () => {
        const handler = managedHandler();
        handler.request.body = { content: 'New statement', title: 'Formal title', pid: 'P7' };

        const error = await captureFailure(() =>
            handler.post('forged', 'P7', 'Formal title', 'New statement', 'P7', false, [], undefined, [], undefined, undefined, 2),
        );

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.oplog.at(-1)?.[1]).to.equal('problem.managed.write.denied');
        expect(calls.oplog.at(-1)?.[2]?.fields).to.deep.equal(['pid']);
    });

    it('rejects administrator-forged managed PID and system tags before generic model entrypoint', async () => {
        maintainResult = true;
        const handler = managedHandler();

        const forgedFields: Array<{ field: 'pid' | 'tag'; value: string | string[] }> = [
            { field: 'pid', value: 'P9999' },
            { field: 'tag', value: ['forged'] },
        ];
        for (const { field, value } of forgedFields) {
            calls.edit.length = 0;
            handler.request.body = { content: 'New statement', expectedStructureRevision: '2', [field]: value };

            const error = await captureFailure(() =>
                handler.post(
                    'forged',
                    'P7',
                    undefined,
                    'New statement',
                    field === 'pid' ? String(value) : undefined,
                    false,
                    field === 'tag' ? (value as string[]) : [],
                    undefined,
                    undefined,
                    2,
                ),
            );

            expect(error).to.be.instanceOf(GenericError);
            expect(calls.edit).to.deep.equal([]);
            expect(calls.oplog.at(-1)?.[1]).to.equal('problem.managed.write.denied');
            expect(calls.oplog.at(-1)?.[2]?.fields).to.deep.equal([field]);
        }
    });

    it('rejects a mixed managed file request before acquiring a storage write claim', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            authoringMode: 'managed',
            data: [],
            additional_file: [],
        };
        handler.args = { operation: 'delete_files' };
        handler.request.body = { operation: 'delete_files', files: ['input.txt'], hidden: 'false' };

        const error = await captureFailure(() => handler.post());

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.claims).to.have.lengthOf(0);
        expect(calls.renameFile).to.have.lengthOf(0);
        expect(calls.oplog).to.deep.equal([]);
    });
});

describe('P2.17 programming tag HTTP boundaries', () => {
    it('serves only self creation to trusted creators and every fixed template to bank administrators', async () => {
        for (const user of [{ hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT }, { admin: true }]) {
            const handler = makeHandler(ProblemCreateProgrammingHandler, user);
            await handler.get();
            expect(handler.response.body.pdoc.authoringMode).to.equal('managed');
            expect(handler.response.body.managedCreateDefault).to.equal(true);
            expect(handler.response.body.managedMindmapOptions).to.have.length(1);
            expect(handler.response.body.canAssignManagedAuthor).to.equal(user.admin === true);
            expect(handler.response.body.canAssignManagedTraining).to.equal(user.admin === true);
            expect(handler.response.body.managedSourceTemplates.map((template: any) => template.id)).to.deep.equal(
                user.admin === true ? ['pat_basic', 'self'] : ['self'],
            );
        }

        const broadOnly = makeHandler(ProblemCreateProgrammingHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROBLEM,
        });
        await broadOnly.get();
        expect(broadOnly.response.body.canAssignManagedAuthor).to.equal(false);
        expect(broadOnly.response.body.canAssignManagedTraining).to.equal(false);
        expect(broadOnly.response.body.managedSourceTemplates.map((template: any) => template.id)).to.deep.equal(['self']);
    });

    it('serves the administrator a revision-bound review preview derived from live catalog data', async () => {
        pendingContributionRows = [
            {
                domainId: 'system',
                pid: 7,
                uid: 88,
                scope: 'tag',
                active: true,
                status: 'pending',
                lastRequestId: 'assign-88',
            },
        ];
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3107',
            title: '工作标题',
            tag: ['stale-tag'],
            problemKind: 'programming',
            authoringMode: 'managed',
            hidden: true,
            sourceMeta: { template: 'self', year: 2026 },
            managedAuthoring: {
                workingTitle: '工作标题',
                selectedMindmapNodeIds: ['node-1'],
                metadataStatus: 'draft',
            },
            config: { cases: [{ input: '1.in', output: '1.out' }] },
            data: [{ name: '1.in' }, { name: '1.out' }],
            additional_file: [],
            structureRevision: 9,
        };
        const handler = makeHandler(ProblemEditHandler, { canPublish: true });
        handler.pdoc = pdoc;
        maintainableResults = [pdoc];

        await handler.get();

        expect(handler.response.body.managedReviewPreview).to.deep.equal({
            state: 'ready',
            structureRevision: 9,
            tags: ['自命题', 'derived:node-1'],
            selectedMindmapNodeIds: ['node-1'],
        });
        expect(handler.response.body.managedReviewPreview.tags).not.to.include('stale-tag');
        expect(handler.response.body.managedPendingContributions).to.deep.equal([{ uid: 88, scope: 'tag' }]);
        expect(handler.response.body.managedPendingContributionFingerprint).to.equal('pending-fingerprint');
        expect(handler.response.body.managedContributionUdict[88].uname).to.equal('user-88');
    });

    it('keeps an invalid managed review preview visible and non-publishable', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3107',
            tag: ['stale-tag'],
            problemKind: 'programming',
            authoringMode: 'managed',
            hidden: true,
            sourceMeta: { template: 'self', year: 2026 },
            managedAuthoring: { workingTitle: '工作标题', selectedMindmapNodeIds: ['node-1'], metadataStatus: 'draft' },
            config: {},
            data: [],
            additional_file: [],
            structureRevision: 9,
        };
        managedPublicationPreviewError = new Error('知识节点已失效');
        const handler = makeHandler(ProblemEditHandler, { canPublish: true });
        handler.pdoc = pdoc;
        maintainableResults = [pdoc];

        await handler.get();

        expect(handler.response.body.managedReviewPreview).to.deep.include({
            state: 'invalid',
            structureRevision: 9,
            tags: [],
            message: '知识节点已失效',
        });
    });

    it('keeps a migrated map-only programming problem in first-classification mode', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Legacy map-only problem',
            tag: ['PAT乙级'],
            problemKind: 'programming',
            knowledgeMapId,
            structureRevision: 4,
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemEditHandler, { canEditTags: true });
        handler.pdoc = pdoc;
        handler.canEditLoadedProblem = false;

        await handler.get();

        expect(handler.response.body.programmingTagState).to.deep.equal({
            mode: 'unconverted',
            knowledgeMapId,
            knowledgeMapTitle,
            sourceTags: ['PAT乙级'],
            suggestions: [],
            suggestedNodeIds: [],
            ambiguousTags: [],
            unknownTags: [],
            selectedNodeIds: [],
        });
    });

    it('preserves the current map through the stable tag-only workspace reload', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Tag contribution',
            tag: ['PAT乙级', '二分'],
            problemKind: 'programming',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 4,
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemEditHandler, { canEditContent: false, canEditData: false, canEditTags: true });
        handler.pdoc = pdoc;
        handler.canEditLoadedProblem = false;
        maintainableResults = [{ ...pdoc }];

        await handler.prepare();
        await handler.get();

        expect(calls.getCapabilityAuthorized[0].slice(0, 4)).to.deep.equal(['system', 7, handler.user, 'tag']);
        expect(calls.getCapabilityAuthorized[0][4]).to.include.members(['knowledgeMapId', 'knowledgeNodeIds']);
        expect(handler.response.body.programmingTagState).to.deep.include({
            mode: 'converted',
            knowledgeMapId,
            knowledgeMapTitle,
            selectedNodeIds: ['node-1'],
        });
    });

    it('preserves an unconverted legacy tag array exactly during an ordinary edit save', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Old',
            tag: ['PAT乙级', 'Dijksrta', '二分'],
            problemKind: 'programming',
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = {
            title: 'New',
            content: 'Statement',
            pid: 'P7',
            hidden: 'false',
            difficulty: '2',
            lockHidden: 'false',
            expectedStructureRevision: '4',
        };

        await handler.post('forged', 'P7', 'New', 'Statement', 'P7', false, [], undefined, [], 2, false, 4);

        expect(calls.edit).to.have.length(1);
        expect(calls.edit[0][2]).not.to.have.keys('tag', 'knowledgeNodeIds');
        expect(handler.pdoc.tag).to.deep.equal(['PAT乙级', 'Dijksrta', '二分']);
    });

    it('rejects raw tag writes and a free PID after conversion before the model write boundary', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            tag: ['PAT乙级', '二分'],
            problemKind: 'programming',
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = { title: 'Title', content: 'Statement', tag: 'forged' };
        const rawTag = await captureFailure(() =>
            handler.post('forged', 'P7', 'Title', 'Statement', undefined, false, ['forged'], undefined, [], 2, false, 4),
        );
        expect(rawTag).to.be.instanceOf(GenericError);

        handler.pdoc.knowledgeNodeIds = ['node-1'];
        handler.request.body = { title: 'Title', content: 'Statement', pid: 'CUSTOM' };
        const freePid = await captureFailure(() =>
            handler.post('forged', 'P7', 'Title', 'Statement', 'CUSTOM', false, [], undefined, [], 2, false, 4),
        );
        expect(freePid).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
    });

    it('keeps the PID editable until a map-only programming problem receives a canonical node', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            tag: ['PAT乙级'],
            problemKind: 'programming',
            knowledgeMapId,
            knowledgeNodeIds: [],
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = { title: 'Title', content: 'Statement', pid: 'CUSTOM' };

        await handler.post('forged', 'P7', 'Title', 'Statement', 'CUSTOM', false, [], undefined, [], 2, false, 4);

        expect(calls.edit).to.have.length(1);
        expect(calls.edit[0][2]).to.deep.include({ pid: 'CUSTOM' });
    });

    it('rejects free PID edits for every migrated namespace problem even without knowledge nodes', async () => {
        for (const user of [{}, { admin: true }, { canEditContent: true, namespaceEditAll: true }]) {
            const handler = makeHandler(ProblemEditHandler, user);
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                pid: 'OS1072',
                pidNamespaceId: 'custom:os',
                tag: [],
                problemKind: 'programming',
                knowledgeNodeIds: [],
                structureRevision: 4,
            };
            handler.canEditLoadedProblem = true;
            handler.request.body = { title: 'Title', content: 'Statement', pid: 'OS9999' };

            const failure = await captureFailure(() =>
                handler.post('forged', 'OS1072', 'Title', 'Statement', 'OS9999', false, [], undefined, [], 2, false, 4),
            );

            expect(failure).to.be.instanceOf(GenericError);
        }
        expect(calls.edit).to.deep.equal([]);
    });

    it('rejects an ordinary programming map change before the model write boundary', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            tag: ['PAT乙级'],
            problemKind: 'programming',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = { title: 'Title', content: 'Statement', knowledgeMapId: '64a000000000000000000002' };

        const failure = await captureFailure(() =>
            handler.post('forged', 'P7', 'Title', 'Statement', undefined, false, [], '64a000000000000000000002', [], 2, false, 4),
        );

        expect(failure).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
    });

    it('returns a server-computed preview and requires explicit confirmation for the atomic write', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            tag: ['PAT乙级', 'Dijksrta'],
            problemKind: 'programming',
            structureRevision: 4,
        };
        const preview = makeHandler(ProblemProgrammingTagPreviewHandler, {});
        preview.pdoc = pdoc;
        preview.request.body = { knowledgeMapId, knowledgeNodeIds: 'node-1' };
        maintainableResults = [{ ...pdoc }];
        await preview.post('forged', 'P7', knowledgeMapId, ['node-1']);
        expect(calls.tagUnlocks).to.deep.equal([['system', 7]]);
        expect(preview.response.body.preview).to.deep.include({
            selectedNodeIds: ['node-1'],
            removedTags: ['Dijksrta'],
            fingerprint: 'preview-fingerprint',
        });

        const apply = makeHandler(ProblemProgrammingTagApplyHandler, {});
        apply.pdoc = pdoc;
        apply.request.body = {
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            intent: 'normalize',
            confirmed: 'true',
            previewFingerprint: 'preview-fingerprint',
        };
        await apply.post('forged', 'P7', knowledgeMapId, ['node-1'], 'normalize', true, 'preview-fingerprint');
        expect(calls.tagNormalizations).to.have.length(1);
        expect(calls.tagNormalizations[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            targetKnowledgeMapId: knowledgeMapId,
            selectedNodeIds: ['node-1'],
            previewFingerprint: 'preview-fingerprint',
        });
        expect(apply.response.body).to.deep.include({ ok: true, structureRevision: 5 });

        calls.tagNormalizations.length = 0;
        const unconfirmed = await captureFailure(() =>
            apply.post('forged', 'P7', knowledgeMapId, ['node-1'], 'normalize', false, 'preview-fingerprint'),
        );
        expect(unconfirmed).to.be.instanceOf(GenericError);
        expect(calls.tagNormalizations).to.deep.equal([]);
    });

    it('lets a confirmed managed author preview and apply a canonical knowledge-node change', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Published managed problem',
            tag: ['PAT乙级', 'old-derived-tag'],
            problemKind: 'programming',
            authoringMode: 'managed',
            hidden: false,
            knowledgeMapId,
            knowledgeNodeIds: ['node-old'],
            structureRevision: 4,
            managedAuthoring: {
                workingTitle: 'Published managed problem',
                selectedMindmapNodeIds: ['node-old'],
                metadataStatus: 'confirmed',
            },
        };
        const author = { canEditContent: true, canEditTags: true };
        const preview = makeHandler(ProblemProgrammingTagPreviewHandler, author);
        preview.pdoc = pdoc;
        preview.request.body = { knowledgeMapId, knowledgeNodeIds: 'node-1' };
        maintainableResults = [{ ...pdoc }];

        await preview.post('forged', 'P7', knowledgeMapId, ['node-1']);

        expect(calls.getCapabilityAuthorized.at(-1)?.slice(0, 4)).to.deep.equal(['system', 7, preview.user, 'tag']);
        expect(preview.response.body.structureRevision).to.equal(4);
        expect(preview.response.body.preview).to.deep.include({
            selectedNodeIds: ['node-1'],
            fingerprint: 'preview-fingerprint',
        });

        const apply = makeHandler(ProblemProgrammingTagApplyHandler, author);
        apply.pdoc = pdoc;
        apply.request.body = {
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            intent: 'normalize',
            confirmed: 'true',
            previewFingerprint: 'preview-fingerprint',
        };

        await apply.post('forged', 'P7', knowledgeMapId, ['node-1'], 'normalize', true, 'preview-fingerprint');

        expect(calls.tagNormalizations.at(-1)).to.deep.include({
            domainId: 'system',
            pid: 7,
            user: apply.user,
            targetKnowledgeMapId: knowledgeMapId,
            selectedNodeIds: ['node-1'],
            previewFingerprint: 'preview-fingerprint',
        });
        expect(apply.response.body).to.deep.include({ ok: true, structureRevision: 5 });
    });
});

describe('P3.15 files workspace capability contract', () => {
    it('reads the only config spelling, rejects ambiguous files and propagates storage failures', async (t) => {
        const handler = makeHandler(ProblemConfigHandler, { canEditData: true });
        const pdoc = { domainId: 'system', docId: 7, owner: 42, data: [{ name: 'Config.YML' }], additional_file: [] };
        handler.pdoc = pdoc;
        maintainableResults = [pdoc, { ...pdoc, data: [...pdoc.data, { name: 'config.yaml' }] }, pdoc];
        const read = t.mock.method(storageStub, 'get', async () => Readable.from([Buffer.from('time: 2s\n')]));
        await handler.get();
        expect(handler.response.body.config).to.equal('time: 2s\n');
        expect(read.mock.calls[0].arguments[0]).to.equal('problem/system/7/testdata/Config.YML');
        expect(await captureFailure(() => handler.get())).to.be.instanceOf(GenericError);
        expect(read.mock.callCount()).to.equal(1);
        const failure = new Error('storage unavailable');
        read.mock.mockImplementation(async () => { throw failure; });
        expect(await captureFailure(() => handler.get())).to.equal(failure);
    });

    it('rejects conflicting config names and flattened targets before writing any ZIP or rename entry', async (t) => {
        const handler = makeHandler(ProblemFilesHandler, { hasPriv: () => true });
        handler.pdoc = { domainId: 'system', docId: 7, owner: 42, data: [], additional_file: [] };
        const directory = await mkdtemp(resolve(tmpdir(), 'krypton-testdata-zip-'));
        t.after(() => rm(directory, { recursive: true, force: true }));
        const filepath = resolve(directory, 'data.zip');
        const prepareZip = async (names: string[]) => {
            const zip = new ZipWriter(new BlobWriter('application/zip'));
            for (const name of names) await zip.add(name, new TextReader('time: 2s\n'));
            const content = await zip.close();
            await writeFile(filepath, Buffer.from(await content.arrayBuffer()));
            handler.request.files = { file: { filepath, originalFilename: 'data.zip', size: content.size } };
        };
        for (const names of [['1.in', 'config.yml', 'data/Config.YAML'], ['sample/1.in', 'secret/1.in']]) {
            await prepareZip(names);
            expect(await captureFailure(() => handler.postUploadFile('system', 'data.zip', 'testdata'))).to.be.instanceOf(GenericError);
        }
        expect(await captureFailure(() => handler.postRenameFiles('system', ['a', 'b'], ['config.yml', 'Config.YAML'], 'testdata')))
            .to.be.instanceOf(GenericError);
        for (const type of ['testdata', 'additional_file']) {
            expect(await captureFailure(() => handler.postRenameFiles('system', ['config.yaml', 'old.txt'], ['old.txt', 'older.txt'], type)))
                .to.be.instanceOf(GenericError);
        }
        await prepareZip(['tests/1.in', 'tests/Config.YML']);
        handler.pdoc.data = [{ name: 'config.yaml' }, { name: 'config.yml' }];
        expect(await captureFailure(() => handler.postUploadFile('system', 'data.zip', 'testdata'))).to.be.instanceOf(GenericError);
        expect(calls.renameFile).to.deep.equal([]);
        expect(calls.claims).to.deep.equal([]);
        handler.pdoc.data = [];
        const uploads: string[] = [];
        t.mock.method(problemStub, 'addTestdataWithClaim', async (_claim, name: string, source: Readable) => {
            let body = '';
            for await (const chunk of source) body += chunk;
            expect(body).to.equal('time: 2s\n');
            uploads.push(name);
        });
        getResults.push({ domainId: 'system', docId: 7, structureRevision: 2, data: [{ name: '1.in', size: 1 }, { name: 'Config.YML', size: 10 }] });
        await handler.postUploadFile('system', 'data.zip', 'testdata');
        expect(uploads).to.deep.equal(['Config.YML', '1.in']);
    });

    it('does not expose raw anti-AI marker anchors to a data-only contributor', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            data: [],
            additional_file: [],
            antiAiMarkers: {
                schemaVersion: 1,
                markers: [
                    {
                        id: 'marker_0001',
                        anchor: { path: 'content', offset: 1, affinity: 'after', before: 'a', after: 'b' },
                        injectionText: 'hidden instruction',
                        revision: 1,
                    },
                ],
            },
        };
        const handler = makeHandler(ProblemConfigHandler, { canEditContent: false, canEditData: true });
        handler.pdoc = pdoc;
        maintainableResults = [{ ...pdoc }];

        await handler.get();

        expect(calls.getCapabilityAuthorized.at(-1)?.[4]).not.to.include('antiAiMarkers');
        expect(handler.response.body.pdoc).not.to.have.property('antiAiMarkers');
    });

    it('lets a data-only contributor pass the POST preflight through a fresh data-capability read', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { canEditContent: false, canEditData: true });
        handler.pdoc = pdoc;
        handler.args = { operation: 'upload_file' };
        handler.request.body = { operation: 'upload_file', filename: '1.in', type: 'testdata' };
        maintainableResults = [{ ...pdoc }];

        await handler.post();

        expect(calls.getCapabilityAuthorized[0].slice(0, 4)).to.deep.equal(['system', 7, handler.user, 'data']);
        expect(handler.canEditLoadedProblem).to.equal(true);
    });

    it('binds an administrator override challenge to the current problem, operation, and active containers', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            data: [{ name: '1.in', size: 1 }],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { admin: true, canEditData: true });
        handler.pdoc = pdoc;
        maintainableResults = [{ ...pdoc }];
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];

        await handler.get({}, ['testdata', 'additional_file'], false);

        expect(handler.response.body.dataWriteGuard).to.deep.equal({
            active: [{ id: 'contest-1', title: '期中考试', rule: 'exam', endAt: undefined }],
            canOverride: true,
        });
        await handler.postPrepareDataWrite('forged', 'files-delete');
        const deleteConfirmation = handler.response.body.confirmationRequestId;
        await handler.postDeleteFiles('forged', ['1.in'], 'testdata', deleteConfirmation);
        expect(calls.claims.at(-1).options.activeContainerConfirmation).to.deep.include({
            requestId: deleteConfirmation,
            domainId: 'system',
            pid: 7,
            actor: 42,
            operation: 'files-delete',
            containerFingerprint: 'fingerprint:contest-1',
        });
        await handler.postDeleteFiles('forged', ['1.in'], 'testdata', deleteConfirmation);
        expect(calls.claims.at(-1).options.activeContainerConfirmation.requestId).to.equal(deleteConfirmation);

        await handler.postPrepareDataWrite('forged', 'files-upload');
        const uploadConfirmation = handler.response.body.confirmationRequestId;
        const claimCount = calls.claims.length;
        const wrongOperation = await captureFailure(() => handler.postDeleteFiles('forged', ['1.in'], 'testdata', uploadConfirmation));
        expect(wrongOperation).to.be.instanceOf(GenericError);
        expect(calls.claims).to.have.length(claimCount);
    });

    it('issues a fresh upload challenge when a contest starts after the files page was loaded', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { admin: true, canEditData: true });
        handler.pdoc = pdoc;
        maintainableResults = [{ ...pdoc }];

        await handler.get({}, ['testdata', 'additional_file'], false);
        expect(handler.response.body.dataWriteGuard.active).to.deep.equal([]);

        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        handler.request.body = { operation: 'prepare_data_write', writeOperation: 'files-upload' };
        handler.args = { ...handler.request.body };
        maintainableResults = [{ ...pdoc }];
        await handler.post();
        await handler.postPrepareDataWrite('forged', 'files-upload');

        const prepared = handler.response.body;
        expect(prepared).to.deep.include({ ok: true, canOverride: true });
        expect(prepared.active).to.deep.equal([{ id: 'contest-1', title: '期中考试', rule: 'exam', endAt: undefined }]);
        expect(prepared.confirmationRequestId).to.be.a('string').and.not.equal('');

        handler.request.files = {
            file: { filepath: '/tmp/1.in', originalFilename: '1.in', size: 1 },
        };
        getResults.push({ domainId: 'system', docId: 7, structureRevision: 2, data: [{ name: '1.in', size: 1 }] });
        await handler.postUploadFile('forged', '1.in', 'testdata', prepared.confirmationRequestId);
        expect(calls.claims.at(-1).options.activeContainerConfirmation).to.deep.include({
            requestId: prepared.confirmationRequestId,
            domainId: 'system',
            pid: 7,
            actor: 42,
            operation: 'files-upload',
            containerFingerprint: 'fingerprint:contest-1',
        });
    });

    it('does not present the contribution-only contest guard to an existing content editor', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Legacy problem',
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { canEditContent: true, canEditData: true });
        handler.pdoc = pdoc;
        maintainableResults = [{ ...pdoc }];
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];

        await handler.get({}, ['testdata', 'additional_file'], false);

        expect(handler.response.body.dataWriteGuard).to.deep.equal({ active: [], canOverride: false });
    });

    function statementEditor(user: Record<string, boolean>) {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Statement correction',
            content: 'old statement',
            problemKind: 'programming',
            structureRevision: 4,
            hidden: true,
            data: [],
            additional_file: [],
        };
        const handler = makeHandler(ProblemEditHandler, { canEditContent: true, canEditData: false, canEditTags: false, ...user });
        handler.session = Object.create({ _id: 'statement-session' });
        handler.pdoc = pdoc;
        handler.canEditLoadedProblem = handler.user.canEditContent;
        return handler;
    }

    async function prepareStatement(handler: ReturnType<typeof makeHandler>, writeOperation = 'statement-edit') {
        handler.request.body = { operation: 'prepare_data_write', writeOperation };
        maintainableResults.push({ ...handler.pdoc });
        await handler.prepare();
        await handler.post('forged', 'P7');
        await handler.postPrepareDataWrite();
        return handler.response.body;
    }

    function saveStatement(handler: ReturnType<typeof makeHandler>, requestId: string, newPid?: string) {
        const { title } = handler.pdoc;
        const content = 'corrected statement';
        handler.request.body = { title, content, hidden: 'true', expectedStructureRevision: '4', activeContainerConfirmation: requestId };
        return handler.post('forged', 'P7', title, content, newPid, true, [], undefined, [], 1, undefined, 4, '', '', false, false, requestId);
    }

    it('only issues the statement challenge on save and consumes it once after input validation', async (t) => {
        const handler = statementEditor({ admin: true });
        const { pdoc } = handler;
        const openedAt = Date.now();
        maintainableResults = [{ ...pdoc, config: '' }];
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        await handler.get();
        expect(handler.response.body.statementWriteGuard).to.deep.equal({
            active: [{ id: 'contest-1', title: '期中考试', rule: 'exam', endAt: undefined }],
            canOverride: true,
        });
        expect(handler.session).not.to.have.property('problemDataWriteConfirmations');
        expect(statementTokens.size).to.equal(0);

        const savingAt = openedAt + 30 * 60 * 1000;
        t.mock.method(Date, 'now', () => savingAt);
        activeDataWriteContainers = [{ docId: 'contest-2', title: '另一次考试', rule: 'exam' }];
        const prepared = await prepareStatement(handler);
        expect(calls.getCapabilityAuthorized.at(-1).slice(0, 4)).to.deep.equal(['system', 7, handler.user, 'content']);
        expect(prepared.active.map((item: { id: string }) => item.id)).to.deep.equal(['contest-2']);
        const requestId = prepared.confirmationRequestId;
        expect(requestId).to.be.a('string').and.not.equal('');
        expect(statementTokens.get(requestId)?.confirmation).to.deep.include({
            domainId: 'system', pid: 7, actor: 42, operation: 'statement-edit', containerFingerprint: 'fingerprint:contest-2', issuedAt: savingAt,
        });
        getResults = [{ docId: 8, pid: 'P8' }];
        expect(await captureFailure(() => saveStatement(handler, requestId, 'P8'))).to.be.instanceOf(GenericError);
        expect(calls.edit).to.have.length(0);
        expect(statementTokens.has(requestId)).to.equal(true);
        await saveStatement(handler, requestId);
        expect(calls.edit).to.have.length(1);
        expect(calls.edit[0][5].activeContainerConfirmation.requestId).to.equal(requestId);
        const replay = await captureFailure(() => saveStatement(handler, requestId));
        expect(replay).to.be.instanceOf(GenericError);
        expect(calls.edit).to.have.length(1);
        expect(statementTokens.has(requestId)).to.equal(false);
    });

    it('keeps concurrent preparations and consumes a shared statement challenge exactly once', async () => {
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        const [a, b] = await Promise.all([prepareStatement(statementEditor({ admin: true })), prepareStatement(statementEditor({ admin: true }))]);
        expect(a.confirmationRequestId).not.to.equal(b.confirmationRequestId);
        const results = await Promise.all(
            [a, a, b].map(({ confirmationRequestId }) => captureFailure(() => saveStatement(statementEditor({ admin: true }), confirmationRequestId))),
        );
        expect(results.filter(Boolean)).to.have.length(1);
        expect(results[2]).to.equal(null);
        const consumed = calls.edit.map((args) => args[5].activeContainerConfirmation.requestId);
        expect(consumed).to.have.members([a.confirmationRequestId, b.confirmationRequestId]);
    });

    it('cannot restore a spent statement challenge when a later response flushes an older session snapshot', async () => {
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        const first = statementEditor({ admin: true });
        const a = await prepareStatement(first);
        const session = { _id: first.session._id, ...first.session };
        const openRequest = () => {
            const handler = statementEditor({ admin: true });
            handler.session = Object.create(structuredClone(session));
            return handler;
        };
        const saving = openRequest();
        const preparing = openRequest();
        const [, b] = await Promise.all([saveStatement(saving, a.confirmationRequestId), prepareStatement(preparing)]);
        Object.assign(session, saving.session, preparing.session);
        expect(await captureFailure(() => saveStatement(openRequest(), a.confirmationRequestId))).to.be.instanceOf(GenericError);
        await saveStatement(openRequest(), b.confirmationRequestId);
        expect(calls.edit).to.have.length(2);
    });

    it('binds statement confirmations to the session, actor and problem and enforces expiry before TTL removal', async () => {
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        const handler = statementEditor({ admin: true });
        const { confirmationRequestId } = await prepareStatement(handler);
        const otherSession = statementEditor({ admin: true });
        otherSession.session._id = 'different-session';
        const otherActor = statementEditor({ admin: true });
        otherActor.user._id = 100;
        const otherProblem = statementEditor({ admin: true });
        otherProblem.pdoc.docId = 12;
        for (const wrong of [otherSession, otherActor, otherProblem]) {
            expect(await captureFailure(() => saveStatement(wrong, confirmationRequestId))).to.be.instanceOf(GenericError);
        }
        statementTokens.get(confirmationRequestId)!.expireAt = new Date(0);
        expect(await captureFailure(() => saveStatement(handler, confirmationRequestId))).to.be.instanceOf(GenericError);
        expect(calls.edit).to.have.length(0);
    });

    it('rechecks active contests for content editors without file permissions', async () => {
        const handler = statementEditor({ admin: false });
        activeDataWriteContainers = [{ docId: 'contest-1', title: '现场赛', rule: 'acm' }];
        const during = await prepareStatement(handler);
        expect(during.active).to.have.length(1);
        expect(during).to.deep.include({ ok: true, canOverride: false, confirmationRequestId: null });
        activeDataWriteContainers = [];
        expect(await prepareStatement(handler)).to.deep.equal({ ok: true, active: [], canOverride: false, confirmationRequestId: null });
        expect(handler.session).not.to.have.property('problemDataWriteConfirmations');
        expect(calls.edit).to.have.length(0);
    });

    it('does not issue statement confirmations to data-only editors or file challenges at the editor endpoint', async () => {
        activeDataWriteContainers = [{ docId: 'contest-1', title: '期中考试', rule: 'exam' }];
        const contributor = statementEditor({ canEditContent: false, canEditData: true });
        expect(await captureFailure(() => prepareStatement(contributor))).to.be.instanceOf(TestPermissionError);
        const admin = statementEditor({ admin: true });
        expect(await captureFailure(() => prepareStatement(admin, 'files-upload'))).to.be.instanceOf(GenericError);
        expect(admin.session).not.to.have.property('problemDataWriteConfirmations');
        expect(calls.edit).to.have.length(0);
    });

    it('publishes the canonical managed capabilities for authors, maintainers, and administrators', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            managedAuthoring: { workingTitle: 'Draft title', metadataStatus: 'confirmed' },
            data: [],
            additional_file: [],
        };
        const scenarios = [
            {
                role: 'author',
                user: {
                    canEditContent: true,
                    canEditMetadata: true,
                    canEditTags: true,
                    canManageCollaborators: false,
                    canManageMaintainers: false,
                    canPublish: false,
                    canArchive: false,
                    canDelete: false,
                    canClone: false,
                },
                expected: {
                    canEditContent: true,
                    canEditTags: true,
                    canEditDraftMetadata: true,
                    canEditFormalTitle: false,
                    canManageCollaborators: false,
                    canPublish: false,
                },
            },
            {
                role: 'maintainer',
                user: {
                    canEditContent: true,
                    canEditMetadata: true,
                    canManageCollaborators: true,
                    canManageMaintainers: false,
                    canPublish: false,
                    canArchive: false,
                    canDelete: false,
                    canClone: false,
                },
                expected: { canEditContent: true, canEditFormalTitle: false, canManageCollaborators: true, canPublish: false },
            },
            {
                role: 'administrator',
                user: {
                    canEditContent: true,
                    canEditMetadata: true,
                    canEditFormalTitle: true,
                    canManageCollaborators: true,
                    canManageMaintainers: true,
                    canPublish: true,
                    canArchive: true,
                    canDelete: true,
                    canClone: true,
                },
                expected: { canEditContent: true, canEditFormalTitle: true, canManageCollaborators: true, canPublish: true },
            },
        ];

        for (const scenario of scenarios) {
            const handler = makeHandler(ProblemFilesHandler, scenario.user);
            handler.pdoc = pdoc;
            maintainableResults = [{ ...pdoc }];

            await handler.get({}, undefined, false);

            expect(handler.response.body.problemAuthoringCapabilities, scenario.role).to.deep.include({
                managed: true,
                ...scenario.expected,
            });
            expect(handler.response.body.pdoc.managedAuthoring?.metadataStatus, scenario.role).to.equal('confirmed');
            expect(calls.getCapabilityAuthorized.at(-1)?.[3], scenario.role).to.equal('data');
            expect(calls.getCapabilityAuthorized.at(-1)?.[4], scenario.role).to.equal(problemStub.PROJECTION_MANAGED_EDITOR);
        }
    });

    it('publishes submit capability for data and tag testers', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P3101',
            title: 'Managed problem',
            authoringMode: 'managed',
            managedAuthoring: { workingTitle: 'Draft title', metadataStatus: 'confirmed' },
            data: [],
            additional_file: [],
        };
        for (const role of ['data', 'tag'] as const) {
            const handler = makeHandler(ProblemFilesHandler, {
                canEditData: role === 'data',
                canEditTags: role === 'tag',
                canSubmitContribution: true,
            });
            handler.pdoc = pdoc;
            maintainableResults = [{ ...pdoc }];
            await handler.get({}, undefined, false);
            expect(handler.response.body.problemAuthoringCapabilities.canSubmitProblem, role).to.equal(true);
        }
    });
});

describe('P3.9 basic objective HTTP boundaries', () => {
    it('keeps structured routes signed-in and lets the canonical capability authorize broad creators and administrators', async () => {
        const signedInOnly = makeHandler(ProblemCreateSingleHandler, {});
        const narrowCreator = makeHandler(ProblemCreateSingleHandler, {
            hasPerm: (permission: bigint) => permission === PERM.PERM_CREATE_PROGRAMMING_DRAFT,
        });
        const administrator = makeHandler(ProblemCreateSingleHandler, {
            hasPriv: (privilege: number) => privilege === PRIV.PRIV_EDIT_SYSTEM,
        });

        expect(await captureFailure(() => signedInOnly.get())).to.be.instanceOf(TestPermissionError);
        expect(await captureFailure(() => narrowCreator.get())).to.be.instanceOf(TestPermissionError);
        expect(await captureFailure(() => signedInOnly.post('system', '', undefined))).to.be.instanceOf(TestPermissionError);

        await administrator.get();
        expect(administrator.response.template).to.equal('problem_edit_single.html');

        const source = readFileSync(resolve(__dirname, '../src/handler/problem.ts'), 'utf8');
        for (const route of [
            'problem_create_single',
            'problem_create_multi',
            'problem_create_true_false',
            'problem_create_blank',
            'problem_create_subjective',
            'problem_create_program_fill',
            'problem_create_function',
        ]) {
            expect(source).to.match(new RegExp(`'${route}',[\\s\\S]{0,240}PRIV\\.PRIV_USER_PROFILE`));
        }
    });

    it('creates a hidden single problem in the authoritative domain with a fixed URL kind', async () => {
        const handler = makeHandler(ProblemCreateSingleHandler, broadProblemCreator());
        handler.request.body = {
            title: 'Single',
            content: 'Statement',
            difficulty: '3',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            editorProblemKind: 'single',
            structuredConfig: JSON.stringify({ main: { options: ['A text', 'B text'], answerIndex: 1 } }),
        };
        await handler.post(
            'forged',
            'Single',
            'Statement',
            '',
            3,
            knowledgeMapId,
            ['node-1'],
            'single',
            JSON.stringify({ main: { options: ['A text', 'B text'], answerIndex: 1 } }),
        );
        expect(createKinds).to.deep.equal(['single']);
        expect(calls.add[0][0]).to.equal('system');
        expect(calls.add[0][6].structuredConfig).to.deep.equal({
            main: { options: ['A text', 'B text'], answerIndex: 1 },
        });
        expect(calls.add[0][5]).to.deep.equal(['derived:node-1']);
        expect(calls.add[0][6].knowledgeNodeIds).to.deep.equal(['node-1']);
        expect(handler.response.body.ok).to.equal(true);
        expect(handler.response.body.hidden).to.equal(true);
    });

    it('rejects a create-route kind mismatch before creating anything', async () => {
        const handler = makeHandler(ProblemCreateSingleHandler, broadProblemCreator());
        handler.request.body = {
            title: 'Single',
            content: 'Statement',
            difficulty: '0',
            knowledgeMapId,
            knowledgeNodeIds: '',
            editorProblemKind: 'multi',
            structuredConfig: JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
        };
        const error = await captureFailure(() =>
            handler.post(
                'forged',
                'Single',
                'Statement',
                '',
                0,
                knowledgeMapId,
                [],
                'multi',
                JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
            ),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.add).to.deep.equal([]);
    });

    it('rejects raw tags, non-admin custom PIDs, and stale knowledge nodes before creation', async () => {
        for (const forged of [{ tag: 'free-text' }, { pid: 'FORGED1' }]) {
            const handler = makeHandler(ProblemCreateSingleHandler, broadProblemCreator());
            handler.request.body = {
                title: 'Single',
                content: 'Statement',
                difficulty: '1',
                knowledgeMapId,
                knowledgeNodeIds: 'node-1',
                editorProblemKind: 'single',
                structuredConfig: JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
                ...forged,
            };
            const error = await captureFailure(() =>
                handler.post(
                    'forged',
                    'Single',
                    'Statement',
                    forged.pid || '',
                    1,
                    knowledgeMapId,
                    ['node-1'],
                    'single',
                    JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
                ),
            );
            expect(error).to.be.instanceOf(GenericError);
        }

        const stale = makeHandler(ProblemCreateSingleHandler, broadProblemCreator());
        stale.request.body = {
            title: 'Single',
            content: 'Statement',
            difficulty: '1',
            knowledgeMapId,
            knowledgeNodeIds: 'stale-node',
            editorProblemKind: 'single',
            structuredConfig: JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
        };
        const staleError = await captureFailure(() =>
            stale.post(
                'forged',
                'Single',
                'Statement',
                '',
                1,
                knowledgeMapId,
                ['stale-node'],
                'single',
                JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
            ),
        );
        expect(staleError).to.be.instanceOf(GenericError);
        expect(calls.add).to.deep.equal([]);
    });

    it('allows only a site administrator to submit an explicit structured PID', async () => {
        const handler = makeHandler(ProblemCreateSingleHandler, {
            hasPriv: (privilege: number) => privilege === PRIV.PRIV_EDIT_SYSTEM,
        });
        handler.request.body = {
            title: 'Admin PID',
            content: 'Statement',
            pid: 'CUSTOM1',
            difficulty: '1',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            editorProblemKind: 'single',
            structuredConfig: JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
        };
        getResults = [null];
        await handler.post(
            'forged',
            'Admin PID',
            'Statement',
            'CUSTOM1',
            1,
            knowledgeMapId,
            ['node-1'],
            'single',
            JSON.stringify({ main: { options: ['A', 'B'], answerIndex: 0 } }),
        );
        expect(calls.add[0][1]).to.equal('CUSTOM1');
    });

    it('saves metadata, content, and config through one revision-checked structured write', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = {
            title: 'Multi',
            content: 'Statement',
            hidden: 'false',
            difficulty: '2',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            expectedStructureRevision: '4',
            editorProblemKind: 'multi',
            structuredConfig: JSON.stringify({
                main: { options: ['A', 'B'], answerIndexes: [0], partialCreditPercent: 25 },
            }),
        };
        await handler.post(
            'forged',
            'P7',
            'Multi',
            'Statement',
            undefined,
            false,
            [],
            knowledgeMapId,
            ['node-1'],
            2,
            false,
            4,
            'multi',
            JSON.stringify({
                main: { options: ['A', 'B'], answerIndexes: [0], partialCreditPercent: 25 },
            }),
        );
        expect(calls.structuredSaves).to.have.length(1);
        expect(calls.structuredSaves[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            problemKind: 'multi',
            expectedStructureRevision: 4,
        });
        expect(calls.structuredSaves[0].metadata).to.deep.include({
            title: 'Multi',
            hidden: false,
            tag: ['derived:node-1'],
            knowledgeNodeIds: ['node-1'],
        });
        expect(handler.response.body).to.deep.include({ ok: true, pid: 'P7', problemKind: 'multi' });
        expect(calls.edit).to.deep.equal([]);
    });

    it('does not run the ordinary edit pipeline before the delete operation', async () => {
        const handler = makeHandler(ProblemEditHandler, { canDelete: true });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'function',
        };
        handler.canEditLoadedProblem = false;
        handler.request.body = { operation: 'delete' };

        await handler.post('forged', 'P7');

        expect(calls.structuredSaves).to.deep.equal([]);
        expect(calls.edit).to.deep.equal([]);
    });

    it('keeps a migrated map-only structured problem maintainable until tags are explicitly edited', async () => {
        const config = JSON.stringify({ main: { options: ['A', 'B'], answerIndexes: [0], partialCreditPercent: 25 } });
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: [],
            structureRevision: 4,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = {
            title: 'Map-only legacy',
            content: 'Corrected statement',
            hidden: 'false',
            difficulty: '2',
            expectedStructureRevision: '4',
            editorProblemKind: 'multi',
            structuredConfig: config,
        };

        await handler.post(
            'forged',
            'P7',
            'Map-only legacy',
            'Corrected statement',
            undefined,
            false,
            [],
            undefined,
            [],
            2,
            false,
            4,
            'multi',
            config,
        );

        expect(calls.structuredSaves).to.have.length(1);
        expect(calls.structuredSaves[0].metadata).not.to.have.keys('tag', 'knowledgeMapId', 'knowledgeNodeIds');
    });

    it('preserves map-only legacy tags during a locked structured metadata save', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            title: 'Legacy',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: [],
            structureRevision: 5,
            structureLockedAt: new Date(),
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = { title: 'Renamed legacy', hidden: 'true', difficulty: '3', metadataOnly: 'true' };

        await handler.post('forged', 'P7', 'Renamed legacy', undefined, undefined, true, [], undefined, [], 3, undefined, undefined, '', '', true);

        expect(calls.structuredMetadataSaves).to.have.length(1);
        expect(calls.structuredMetadataSaves[0].metadata).to.deep.equal({ title: 'Renamed legacy', hidden: true, difficulty: 3 });
    });

    it('rejects forged raw tags, non-admin PID edits, and stale knowledge nodes before a structured save', async () => {
        const config = JSON.stringify({
            main: { options: ['A', 'B'], answerIndexes: [0], partialCreditPercent: 25 },
        });
        const baseBody = {
            title: 'Multi',
            content: 'Statement',
            hidden: 'false',
            difficulty: '2',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            expectedStructureRevision: '4',
            editorProblemKind: 'multi',
            structuredConfig: config,
        };
        for (const forged of [{ tag: 'free-text' }, { pid: 'FORGED2' }]) {
            const handler = makeHandler(ProblemEditHandler, {});
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                pid: 'P7',
                problemKind: 'multi',
                knowledgeMapId,
                knowledgeNodeIds: ['node-1'],
                structureRevision: 4,
            };
            handler.canEditLoadedProblem = true;
            handler.request.body = { ...baseBody, ...forged };
            const error = await captureFailure(() =>
                handler.post(
                    'forged',
                    'P7',
                    'Multi',
                    'Statement',
                    forged.pid,
                    false,
                    forged.tag ? [forged.tag] : [],
                    knowledgeMapId,
                    ['node-1'],
                    2,
                    false,
                    4,
                    'multi',
                    config,
                ),
            );
            expect(error).to.be.instanceOf(GenericError);
        }

        const stale = makeHandler(ProblemEditHandler, {});
        stale.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 4,
        };
        stale.canEditLoadedProblem = true;
        stale.request.body = { ...baseBody, knowledgeNodeIds: 'stale-node' };
        const staleError = await captureFailure(() =>
            stale.post('forged', 'P7', 'Multi', 'Statement', undefined, false, [], knowledgeMapId, ['stale-node'], 2, false, 4, 'multi', config),
        );
        expect(staleError).to.be.instanceOf(GenericError);
        expect(calls.structuredSaves).to.deep.equal([]);
    });

    it('updates only mutable metadata after an objective problem is structurally locked', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 5,
            structureLockedAt: new Date(),
            content: 'Original statement',
            difficulty: 2,
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = {
            title: 'Renamed',
            hidden: 'true',
            difficulty: '4',
            knowledgeMapId,
            knowledgeNodeIds: 'node-2',
            metadataOnly: 'true',
        };
        await handler.post(
            'forged',
            'P7',
            'Renamed',
            undefined,
            undefined,
            true,
            [],
            knowledgeMapId,
            ['node-2'],
            4,
            undefined,
            undefined,
            '',
            '',
            true,
        );
        expect(calls.structuredMetadataSaves).to.have.length(1);
        expect(calls.structuredMetadataSaves[0]).to.deep.include({
            domainId: 'system',
            pid: 7,
            actor: 42,
            problemKind: 'multi',
            metadata: {
                title: 'Renamed',
                hidden: true,
                tag: ['derived:node-2'],
                difficulty: 4,
                knowledgeNodeIds: ['node-2'],
            },
        });
        expect(handler.response.body).to.deep.include({ ok: true, pid: 'P7', problemKind: 'multi' });
        expect(calls.edit).to.deep.equal([]);
        expect(calls.structuredSaves).to.deep.equal([]);
    });

    it('rejects structural fields smuggled into an objective metadata-only save', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            problemKind: 'multi',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            structureRevision: 5,
            structureLockedAt: new Date(),
            content: 'Original statement',
        };
        handler.canEditLoadedProblem = true;
        handler.request.body = {
            title: 'Renamed',
            content: 'Changed statement',
            hidden: 'true',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            metadataOnly: 'true',
        };
        const error = await captureFailure(() =>
            handler.post(
                'forged',
                'P7',
                'Renamed',
                'Changed statement',
                undefined,
                true,
                [],
                knowledgeMapId,
                ['node-1'],
                undefined,
                undefined,
                undefined,
                '',
                '',
                true,
            ),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.edit).to.deep.equal([]);
        expect(calls.structuredMetadataSaves).to.deep.equal([]);
        expect(calls.structuredSaves).to.deep.equal([]);
    });

    it('serves the dedicated editor from stable raw config without returning derived answers', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            owner: 42,
            problemKind: 'blank',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            data: [],
            additional_file: [],
            tag: [],
            content: '',
        };
        handler.canEditLoadedProblem = true;
        maintainableResults = [
            {
                config: {
                    type: 'objective',
                    main: { answer: 'Case' },
                    answers: { main: ['Case', 100, { kind: 'blank' }] },
                },
            },
        ];
        await handler.get();
        expect(handler.response.template).to.equal('problem_edit_blank.html');
        expect(handler.response.body.structuredConfig).to.deep.equal({ main: { answer: 'Case' } });
        expect(handler.response.body.structuredConfig).not.to.have.property('answers');
        expect(handler.response.body.knowledgeMindmapOptions).to.deep.equal([
            { id: 'node-1', mapId: knowledgeMapId, mapTitle: knowledgeMapTitle, label: '数据结构 / 线段树', tags: ['线段树'] },
        ]);
        expect(handler.response.body.canUseCustomPid).to.equal(false);
    });

    it('serves a canonical function config that has no legacy main field', async () => {
        const handler = makeHandler(ProblemEditHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            owner: 42,
            problemKind: 'function',
            knowledgeMapId,
            knowledgeNodeIds: ['node-1'],
            data: [],
            additional_file: [],
            tag: [],
            content: '',
        };
        handler.canEditLoadedProblem = true;
        const region = { id: 'r_abcdefghijkl', startLine: 0, endLine: 1, title: 'solve' };
        maintainableResults = [
            {
                config: {
                    type: 'function',
                    template: { lang: 'cc.cc17', source: 'int solve();', sourceHash: 'hash', publicRanges: [], regions: [region] },
                    cases: [{ input: '1.in', output: '1.out' }],
                },
            },
        ];

        await handler.get();

        expect(handler.response.template).to.equal('problem_edit_function.html');
        expect(handler.response.body.structuredConfig).to.deep.equal({
            main: {
                mode: 'function',
                lang: 'cc.cc17',
                source: 'int solve();',
                sourceHash: 'hash',
                publicRanges: [],
                regions: [region],
                cases: [{ input: '1.in', output: '1.out' }],
            },
        });
    });
});

describe('P3.10 subjective problem HTTP boundaries', () => {
    it('creates a hidden subjective problem through its fixed-kind route', async () => {
        const handler = makeHandler(ProblemCreateSubjectiveHandler, broadProblemCreator());
        handler.request.body = {
            title: 'Essay',
            content: 'Explain why.',
            difficulty: '0',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            editorProblemKind: 'subjective',
            structuredConfig: JSON.stringify({ main: { gradingInstructions: 'Look for invariants.' } }),
        };
        await handler.post(
            'forged',
            'Essay',
            'Explain why.',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
            'subjective',
            JSON.stringify({ main: { gradingInstructions: 'Look for invariants.' } }),
        );
        expect(createKinds.at(-1)).to.equal('subjective');
        expect(calls.add.at(-1)[6].structuredConfig).to.deep.equal({
            main: { gradingInstructions: 'Look for invariants.' },
        });
        expect(handler.response.body.hidden).to.equal(true);
    });

    it('rejects subjective submission outside an allowed scoring container', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'subjective',
            config: { type: 'objective' },
        };
        handler.tdoc = { docId: 'contest', rule: 'acm' };
        const error = await captureFailure(() => handler.post('forged', '_', 'answer', false, [], 'contest' as any));
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('stores the raw answer as a manual pending record in homework', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'subjective',
            config: { type: 'objective' },
        };
        handler.tdoc = { docId: 'homework', rule: 'homework', pids: [7] };
        handler.tsdoc = { attend: 1, startAt: new Date() };
        await handler.post('forged', '_', 'line one\r\nline two', false, [], 'homework' as any);
        expect(calls.recordAdd.at(-1)[4]).to.equal('line one\r\nline two');
        expect(calls.recordAdd.at(-1)[6]).to.deep.include({ contest: 'homework', type: 'manual' });
        expect(calls.manualStatus).to.have.length(1);
        expect(calls.contestUpdates).to.have.length(1);
    });
});

function queuePrivateStructuredConfig(pdoc: any) {
    const template = pdoc.config?.template || {};
    const regions = Array.isArray(template.regions)
        ? template.regions.map((region: any) => ({ id: region.id }))
        : Array.isArray(template.surface)
          ? template.surface.filter((segment: any) => segment.type === 'region').map((segment: any) => ({ id: segment.id }))
          : [];
    getResults.push({
        domainId: pdoc.domainId,
        docId: pdoc.docId,
        config: {
            type: pdoc.config.type,
            ...(pdoc.config.mode ? { mode: pdoc.config.mode } : {}),
            ...(pdoc.config.langs ? { langs: pdoc.config.langs } : {}),
            template: {
                ...(template.lang ? { lang: template.lang } : {}),
                regions,
            },
        },
    });
}

describe('P3.19 program-fill and function HTTP boundaries', () => {
    it('creates each kind through a fixed dedicated route', async () => {
        const programFill = makeHandler(ProblemCreateProgramFillHandler, broadProblemCreator());
        programFill.request.body = {
            title: 'Program fill',
            content: 'Statement',
            difficulty: '0',
            knowledgeMapId,
            knowledgeNodeIds: 'node-1',
            editorProblemKind: 'program_fill',
            structuredConfig: JSON.stringify({
                main: {
                    mode: 'text',
                    lang: '',
                    source: 'i++;\nj++;',
                    sourceHash: '76415f90b91e424dfdba1668d49484c225c431e8e6431158ce78c2ea8640ba8e',
                    publicRanges: [{ startLine: 1, endLine: 2 }],
                    regions: [{ id: '', startLine: 0, endLine: 1 }],
                },
            }),
        };
        await programFill.post(
            'forged',
            'Program fill',
            'Statement',
            '',
            0,
            knowledgeMapId,
            ['node-1'],
            'program_fill',
            JSON.stringify({
                main: {
                    mode: 'text',
                    lang: '',
                    source: 'i++;\nj++;',
                    sourceHash: '76415f90b91e424dfdba1668d49484c225c431e8e6431158ce78c2ea8640ba8e',
                    publicRanges: [{ startLine: 1, endLine: 2 }],
                    regions: [{ id: '', startLine: 0, endLine: 1 }],
                },
            }),
        );
        const fn = makeHandler(ProblemCreateFunctionHandler, broadProblemCreator());
        fn.request.body = {
            title: 'Function',
            difficulty: '0',
            knowledgeMapId,
            knowledgeNodeIds: '',
            editorProblemKind: 'function',
            structuredConfig: JSON.stringify({
                main: {
                    mode: 'function',
                    lang: 'cpp',
                },
            }),
            codeEvaluationDraft: 'true',
        };
        await fn.post(
            'forged',
            'Function',
            undefined,
            '',
            0,
            knowledgeMapId,
            [],
            'function',
            JSON.stringify({
                main: {
                    mode: 'function',
                    lang: 'cpp',
                },
            }),
            true,
        );
        expect(createKinds.slice(-2)).to.deep.equal(['program_fill', 'function']);
        expect(calls.add.at(-2)[6].structuredConfig).to.have.nested.property('main.mode', 'text');
        expect(calls.add.at(-1)[6]).to.deep.include({
            structuredConfig: { main: { mode: 'function', lang: 'cpp' } },
            codeEvaluationStatus: 'draft',
        });
        expect(fn.response.body).to.deep.include({ hidden: true, problemKind: 'function', codeEvaluationStatus: 'draft' });
    });

    it('forces the immutable template language and requires the exact function region map', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'function',
            config: {
                type: 'function',
                langs: ['cpp'],
                template: {
                    lang: 'cpp',
                    surface: [
                        { type: 'region', id: 'r_abcdefghijkl' },
                        { type: 'region', id: 'r_mnopqrstuvwx' },
                    ],
                },
            },
        };
        queuePrivateStructuredConfig(handler.pdoc);
        await handler.post('forged', 'forged-lang', JSON.stringify({ r_abcdefghijkl: 'body', r_mnopqrstuvwx: 'body' }), false, [], undefined);
        expect(calls.recordAdd.at(-1)[3]).to.equal('cpp');
        expect(calls.get.at(-1)).to.deep.equal(['system', 7, undefined, true]);
        expect(handler.pdoc.config.template).to.have.property('surface');
        expect(handler.pdoc.config.template).not.to.have.property('source');

        queuePrivateStructuredConfig(handler.pdoc);
        const error = await captureFailure(() =>
            handler.post('forged', 'cpp', JSON.stringify({ r_abcdefghijkl: 'body', extra: 'body' }), false, [], undefined),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.recordAdd).to.have.length(1);
    });

    it('runs compiled structured pretests with the immutable template language and custom input', async () => {
        (settingStub.langs.cpp as any).pretest = 'cpp.pretest';
        (settingStub.langs as any)['cpp.pretest'] = { disabled: false };
        try {
            const handler = makeHandler(ProblemSubmitHandler, {});
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                problemKind: 'function',
                config: {
                    type: 'function',
                    langs: ['cpp'],
                    template: {
                        lang: 'cpp',
                        surface: [
                            { type: 'region', id: 'r_abcdefghijkl' },
                            { type: 'region', id: 'r_mnopqrstuvwx' },
                        ],
                    },
                },
            };
            const code = JSON.stringify({ r_abcdefghijkl: 'first()', r_mnopqrstuvwx: 'second()' });

            queuePrivateStructuredConfig(handler.pdoc);
            await handler.post('forged', 'forged-lang', code, true, ['7 8\n'], undefined);

            expect(calls.get.at(-1)).to.deep.equal(['system', 7, undefined, true]);
            expect(calls.recordAdd).to.have.length(1);
            expect(calls.recordAdd[0][3]).to.equal('cpp');
            expect(calls.recordAdd[0][4]).to.equal(code);
            expect(calls.recordAdd[0][6]).to.deep.include({ type: 'pretest', input: ['7 8\n'] });
        } finally {
            delete (settingStub.langs.cpp as any).pretest;
            delete (settingStub.langs as any)['cpp.pretest'];
        }
    });

    it('rejects compiled structured pretests when the raw template has only a student surface', async () => {
        (settingStub.langs.cpp as any).pretest = 'cpp.pretest';
        (settingStub.langs as any)['cpp.pretest'] = { disabled: false };
        try {
            const handler = makeHandler(ProblemSubmitHandler, {});
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                problemKind: 'function',
                config: {
                    type: 'function',
                    langs: ['cpp'],
                    template: {
                        lang: 'cpp',
                        surface: [
                            { type: 'region', id: 'r_abcdefghijkl' },
                            { type: 'region', id: 'r_mnopqrstuvwx' },
                        ],
                    },
                },
            };
            getResults.push({
                domainId: 'system',
                docId: 7,
                config: {
                    type: 'function',
                    langs: ['cpp'],
                    template: {
                        lang: 'cpp',
                        surface: [
                            { type: 'region', id: 'r_abcdefghijkl' },
                            { type: 'region', id: 'r_mnopqrstuvwx' },
                        ],
                    },
                },
            });
            const error = await captureFailure(() =>
                handler.post(
                    'forged',
                    'forged-lang',
                    JSON.stringify({ r_abcdefghijkl: 'first()', r_mnopqrstuvwx: 'second()' }),
                    true,
                    ['7 8\n'],
                    undefined,
                ),
            );
            expect(error).to.be.instanceOf(GenericError);
            expect(calls.get.at(-1)).to.deep.equal(['system', 7, undefined, true]);
            expect(calls.recordAdd).to.deep.equal([]);
        } finally {
            delete (settingStub.langs.cpp as any).pretest;
            delete (settingStub.langs as any)['cpp.pretest'];
        }
    });

    it('rejects text program-fill pretests before creating a record', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'text',
                template: { surface: [{ type: 'region', id: 'r_abcdefghijkl' }] },
            },
        };

        const error = await captureFailure(() => handler.post('forged', '_', JSON.stringify({ r_abcdefghijkl: 'i++;' }), true, [''], undefined));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('rejects a multi-line compile program-fill submission', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'compile',
                langs: ['cpp'],
                template: { lang: 'cpp', surface: [{ type: 'region', id: 'r_abcdefghijkl' }] },
            },
        };
        queuePrivateStructuredConfig(handler.pdoc);
        const error = await captureFailure(() => handler.post('forged', 'cpp', JSON.stringify({ r_abcdefghijkl: 'i++\nj++' }), false, [], undefined));
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('rejects multi-line and extra-key text program-fill submissions before Record insertion', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'text',
                template: {
                    surface: [
                        { type: 'region', id: 'r_abcdefghijkl' },
                        { type: 'region', id: 'r_mnopqrstuvwx' },
                    ],
                },
            },
        };
        for (const code of [
            JSON.stringify({ r_abcdefghijkl: 'i++\nj++', r_mnopqrstuvwx: 'j++' }),
            JSON.stringify({ r_abcdefghijkl: 'i++', extra: 'hidden' }),
        ]) {
            queuePrivateStructuredConfig(handler.pdoc);
            const error = await captureFailure(() => handler.post('forged', '_', code, false, [], undefined));
            expect(error).to.be.instanceOf(GenericError);
        }
        expect(calls.recordAdd).to.deep.equal([]);

        queuePrivateStructuredConfig(handler.pdoc);
        await handler.post('forged', 'forged-lang', JSON.stringify({ r_abcdefghijkl: 'i++', r_mnopqrstuvwx: 'j++' }), false, [], undefined);
        expect(calls.recordAdd).to.have.length(1);
        expect(calls.recordAdd[0][3]).to.equal('_');
    });

    it('uses the same exact inline region payload for direct, contest, exam, OI, and homework submissions', async (t) => {
        const regionIds = ['r_abcdefghijkl', 'r_mnopqrstuvwx', 'r_yzABCDEFGHIJ'];
        const code = JSON.stringify({
            [regionIds[0]]: 'first();',
            [regionIds[1]]: 'second();',
            [regionIds[2]]: 'third();',
        });
        const contexts = [
            { name: 'direct' },
            { name: 'contest', rule: 'acm', tid: 'contest' },
            { name: 'exam', rule: 'exam', tid: new ObjectId() },
            { name: 'OI', rule: 'oi', tid: 'oi' },
            { name: 'homework', rule: 'homework', tid: 'homework' },
        ];

        for (const context of contexts) {
            const handler = makeHandler(ProblemSubmitHandler, {});
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                problemKind: 'program_fill',
                config: {
                    type: 'program_fill',
                    mode: 'text',
                    template: { surface: regionIds.map((id) => ({ type: 'region', id })) },
                },
            };
            if (context.tid) {
                handler.tdoc = {
                    docId: context.tid,
                    rule: context.rule,
                    pids: [7],
                    beginAt: new Date(Date.now() - 60_000),
                    endAt: new Date(Date.now() + 60_000),
                };
                handler.tsdoc = { attend: 1, startAt: new Date() };
                if (context.rule === 'exam') {
                    t.mock.method(emptyModel, 'get', async () => handler.tdoc);
                    t.mock.method(emptyModel, 'getStatus', async () => handler.tsdoc);
                }
            }
            const before = calls.recordAdd.length;
            queuePrivateStructuredConfig(handler.pdoc);
            await handler.post('forged', 'forged-lang', code, false, [], context.tid as any);
            expect(calls.recordAdd, context.name).to.have.length(before + 1);
            expect(calls.recordAdd.at(-1)[3], context.name).to.equal('_');
            expect(calls.recordAdd.at(-1)[4], context.name).to.equal(code);
            expect(calls.recordAdd.at(-1)[6], context.name).to.deep.include({ contest: context.tid, type: 'judge' });
        }
    });

    it('rechecks contest liveness in post before inserting a contest record', async () => {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'text',
                template: { surface: [{ type: 'region', id: 'r_abcdefghijkl' }] },
            },
        };
        handler.tdoc = {
            docId: 'contest',
            rule: 'acm',
            entryMode: 'open',
            pids: [7],
            beginAt: new Date(Date.now() - 120_000),
            endAt: new Date(Date.now() + 60_000),
        };
        handler.tsdoc = { attend: 1 };
        contestOngoing = false;

        const error = await captureFailure(() =>
            handler.post('forged', '_', JSON.stringify({ r_abcdefghijkl: 'return 0;' }), false, [], 'contest' as any),
        );
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.recordAdd).to.deep.equal([]);
        expect(calls.contestUpdates).to.deep.equal([]);
    });

    async function checkPostContestSubmission(pretest: boolean) {
        const handler = makeHandler(ProblemSubmitHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            problemKind: 'programming',
            config: { type: 'default' },
        };
        handler.tdoc = {
            docId: 'contest',
            rule: 'acm',
            entryMode: 'open',
            pids: [7],
            beginAt: new Date(Date.now() - 120_000),
            endAt: new Date(Date.now() - 60_000),
        };
        handler.tsdoc = { attend: 1 };
        contestOngoing = false;

        await handler.post('forged', 'cpp', 'int main() { return 0; }', pretest, pretest ? ['42'] : [], 'contest' as any);

        expect(calls.recordAdd).to.have.length(1);
        const options = calls.recordAdd[0][6];
        expect(options.type).to.equal(pretest ? 'pretest' : 'judge');
        expect(options.contest).to.equal(undefined);
        expect(options.contestContext).to.equal(undefined);
        if (pretest) expect(options.input).to.deep.equal(['42']);
        expect(calls.contestUpdates).to.deep.equal([]);
        expect(handler.response.body).to.deep.equal({ rid: 'rid' });
    }

    it('stores a post-contest judged submission outside formal contest records', () => checkPostContestSubmission(false));
    it('stores a post-contest pretest outside formal contest records', () => checkPostContestSubmission(true));
});

describe('P2.11 scoped Mongo search', () => {
    it('sorts the full scoped text result before taking a later page', async () => {
        const scope = { $or: [{ owner: 42 }, { docId: { $in: [7] } }] };
        getMultiResults = [
            Array.from({ length: 25 }, (_, index) => ({
                domainId: 'system',
                docId: index + 1,
                owner: 42,
                pid: `P${index + 1}`,
                title: `Title ${String(24 - index).padStart(2, '0')}`,
            })),
        ];
        countResult = 25;
        const handler = makeHandler(ProblemMainHandler, {
            _id: 42,
            canBrowse: true,
            admin: false,
            scope,
            hasPriv: () => false,
        });
        await handler.get('system', 2, 'alpha', 20, false, false, 'title');
        expect(calls.getMulti).to.have.lengthOf(1);
        expect(calls.getMulti[0].query.$and[0]).to.deep.equal(scope);
        expect(calls.getMulti[0].query.$and[2]).to.have.property('$or');
        expect(handler.response.body.pdocs.map((pdoc: any) => pdoc.title)).to.deep.equal([
            'Title 20',
            'Title 21',
            'Title 22',
            'Title 23',
            'Title 24',
        ]);
        expect(handler.response.body.pcount).to.equal(25);
    });

    it('includes exact pid lookup in the same scoped Mongo query', async () => {
        const scope = { owner: 42 };
        getMultiResults = [[{ domainId: 'system', docId: 42, pid: 'P42' }]];
        countResult = 1;
        const handler = makeHandler(ProblemMainHandler, {
            _id: 42,
            canBrowse: true,
            admin: false,
            scope,
            hasPriv: () => false,
        });
        await handler.get('system', 1, 'P42', 20, false, false);
        expect(calls.getMulti).to.have.lengthOf(1);
        expect(calls.getMulti[0].query.$and[0]).to.equal(scope);
        expect(calls.getMulti[0].query.$and[2].$or[0]).to.deep.equal({ docId: 42 });
        expect(calls.get).to.deep.equal([]);
        expect(handler.response.body.pdocs.map((pdoc: any) => pdoc.docId)).to.deep.equal([42]);
        expect(handler.response.body.pcount).to.equal(1);
    });

    it('matches a single-character prefix in both pid and title search', async () => {
        getMultiResults = [[]];
        const handler = makeHandler(ProblemMainHandler, {
            _id: 42,
            canBrowse: true,
            admin: false,
            scope: { owner: 42 },
            hasPriv: () => false,
        });
        await handler.get('system', 1, 'P', 20, false, false);
        const alternatives = calls.getMulti[0].query.$and[2].$or;
        const pidPattern = alternatives.find((item: any) => item.pid).pid.$regex;
        const titlePattern = alternatives.find((item: any) => item.title).title.$regex;
        expect(pidPattern.test('P42')).to.equal(true);
        expect(titlePattern.test('Problem title')).to.equal(true);
        expect(pidPattern.flags).to.equal('i');
    });

    it('forces non-admin text search to Mongo even when a global provider is registered', async () => {
        (global as any).Hydro.module.problemSearch = {
            elastic: async (...args: any[]) => {
                calls.provider.push(args);
                return { hits: [], total: 0, countRelation: 'eq' };
            },
        };
        getMultiResults = [[]];
        const handler = makeHandler(ProblemMainHandler, {
            _id: 42,
            canBrowse: true,
            admin: false,
            scope: { owner: 42 },
            hasPriv: () => false,
        });
        await handler.get('system', 1, 'alpha', 20, false, false);
        expect(calls.provider).to.deep.equal([]);
        expect(calls.getMulti.length).to.be.greaterThan(0);
    });

    it('uses scoped Mongo for an administrator so every filter shares one count query', async () => {
        (global as any).Hydro.module.problemSearch = {
            elastic: async (...args: any[]) => {
                calls.provider.push(args);
                return { hits: [], total: 0, countRelation: 'eq' };
            },
        };
        const handler = makeHandler(ProblemMainHandler, {
            _id: 1,
            canBrowse: true,
            admin: true,
            scope: {},
            hasPriv: () => false,
        });
        await handler.get('system', 1, 'alpha', 20, false, false);
        expect(calls.provider).to.deep.equal([]);
        expect(calls.getMulti.length).to.be.greaterThan(0);
    });

    it('falls back to scoped Mongo when an administrator has a fenced exclusion', async () => {
        (global as any).Hydro.module.problemSearch = {
            elastic: async (...args: any[]) => {
                calls.provider.push(args);
                return { hits: [], total: 0, countRelation: 'eq' };
            },
        };
        getMultiResults = [[]];
        const handler = makeHandler(ProblemMainHandler, {
            _id: 1,
            canBrowse: true,
            admin: true,
            scope: { docId: { $nin: [7] } },
            hasPriv: () => false,
        });
        await handler.get('system', 1, 'alpha', 20, false, false);
        expect(calls.provider).to.deep.equal([]);
        expect(calls.getMulti[0].querySnapshot.$and[0]).to.deep.equal({ docId: { $nin: [7] } });
    });
});

describe('P2.11 Problem API gates', () => {
    it('returns 403 before exact or batch API queries for users without browse ability', async () => {
        const ctx = {
            args: { domainId: 'system' },
            domain: { _id: 'system' },
            user: { _problemAclDomainId: 'system', canBrowse: false },
        } as any;
        const exact = await captureFailure(() => ProblemApi.problem(ctx, { domainId: 'system', id: 7 }));
        const batch = await captureFailure(() => ProblemApi.problems(ctx, { domainId: 'system', ids: [7] }));
        expect(exact).to.be.instanceOf(TestPermissionError);
        expect(batch).to.be.instanceOf(TestPermissionError);
        expect(calls.getMulti).to.deep.equal([]);
        expect(calls.get).to.deep.equal([]);
    });

    it('pushes canonical scope into exact and batch API Mongo queries', async () => {
        const scope = { owner: 42 };
        const ctx = {
            args: { domainId: 'system' },
            domain: { _id: 'system' },
            user: { _problemAclDomainId: 'system', canBrowse: true, scope },
        } as any;
        getMultiResults = [[{ domainId: 'system', docId: 7, pid: 'P7' }], [{ domainId: 'system', docId: 7, pid: 'P7' }]];
        expect(await ProblemApi.problem(ctx, { domainId: 'system', id: 7 })).to.have.property('docId', 7);
        expect(await ProblemApi.problems(ctx, { domainId: 'system', ids: [7] })).to.have.lengthOf(1);
        expect(calls.getMulti).to.have.lengthOf(2);
        expect(calls.getMulti.every((call) => call.query.$and[0] === scope)).to.equal(true);
    });

    it('rejects a forged args domain that agrees with the API payload but not the authoritative domain', async () => {
        const ctx = {
            args: { domainId: 'other' },
            domain: { _id: 'system' },
            user: {
                _problemAclDomainId: 'system',
                canBrowse: true,
                scope: { docId: { $in: [7] } },
            },
        } as any;
        const exact = await captureFailure(() => ProblemApi.problem(ctx, { domainId: 'other', id: 7 }));
        const batch = await captureFailure(() => ProblemApi.problems(ctx, { domainId: 'other', ids: [7] }));
        expect(exact).to.be.instanceOf(TestPermissionError);
        expect(batch).to.be.instanceOf(TestPermissionError);
        expect(calls.getMulti).to.deep.equal([]);
    });

    it('uses the authoritative domain even when merged args contains a different forged value', async () => {
        const scope = { owner: 42 };
        const ctx = {
            args: { domainId: 'forged' },
            domain: { _id: 'other' },
            user: { _problemAclDomainId: 'other', canBrowse: true, scope },
        } as any;
        getMultiResults = [[{ domainId: 'other', docId: 7, pid: 'P7' }], [{ domainId: 'other', docId: 7, pid: 'P7' }]];
        expect(await ProblemApi.problem(ctx, { domainId: 'other', id: 7 })).to.have.property('docId', 7);
        expect(await ProblemApi.problems(ctx, { domainId: 'other', ids: [7] })).to.have.lengthOf(1);
    });

    it('rejects when preload state belongs to a different domain than the authoritative request', async () => {
        const ctx = {
            args: { domainId: 'other' },
            domain: { _id: 'other' },
            user: {
                _problemAclDomainId: 'system',
                canBrowse: true,
                scope: { docId: { $in: [7] } },
            },
        } as any;
        const exact = await captureFailure(() => ProblemApi.problem(ctx, { domainId: 'other', id: 7 }));
        const batch = await captureFailure(() => ProblemApi.problems(ctx, { domainId: 'other', ids: [7] }));
        expect(exact).to.be.instanceOf(TestPermissionError);
        expect(batch).to.be.instanceOf(TestPermissionError);
        expect(calls.getMulti).to.deep.equal([]);
    });
});

describe('P2.11 canonical ProblemDoc maintenance gate', () => {
    it('uses a stable maintainer read for manage preparation and the canonical gate for file mutations', async () => {
        const pdoc = { domainId: 'system', docId: 7, owner: 42 };
        const manage = makeHandler(ProblemManageHandler, { _id: 42 });
        manage.pdoc = pdoc;
        manage.canEditLoadedProblem = true;
        maintainableResults = [null];
        const manageError = await captureFailure(() => manage.prepare());
        expect(manageError).to.be.instanceOf(TestPermissionError);
        expect(calls.getCapabilityAuthorized[0].slice(0, 4)).to.deep.equal(['system', 7, manage.user, 'content']);

        const files = makeHandler(ProblemFilesHandler, { _id: 42 });
        files.pdoc = pdoc;
        files.args = { operation: 'upload_file' };
        maintainResult = false;
        maintainableResults = [null];
        const filesError = await captureFailure(() => files.post());
        expect(filesError).to.be.instanceOf(TestPermissionError);
        expect(calls.renameFile).to.deep.equal([]);
    });

    it('loads canonical raw config before applying structured testdata policy', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 7,
            owner: 42,
            problemKind: 'program_fill',
            config: {
                type: 'program_fill',
                mode: 'compile',
                template: { lang: 'cc.cc17o2', source: '', sourceHash: '', publicRanges: [], regions: [] },
                cases: [],
            },
        };
        const handler = makeHandler(ProblemFilesHandler, { _id: 42, canEditData: true });
        handler.pdoc = pdoc;
        handler.args = { operation: 'upload_file' };
        handler.request.body = { operation: 'upload_file', filename: '1.in', type: 'testdata' };
        maintainableResults = [pdoc];

        await handler.post();

        expect(calls.getCapabilityAuthorized.at(-1)?.slice(0, 4)).to.deep.equal(['system', 7, handler.user, 'data']);
        expect(calls.getCapabilityAuthorized.at(-1)?.[5]).to.equal(true);
        expect(handler.pdoc.config).to.equal(pdoc.config);
    });

    it('contains no legacy ProblemDoc own-or-wide-edit fallback in this handler', () => {
        const source = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/handler/problem.ts'), 'utf8');
        expect(source).not.to.match(/\.own\((?:this\.)?pdoc\b/);
        expect(source).not.to.match(/\.own\(this\.pdoc\b/);
        expect(source).not.to.match(/checkPerm\(PERM\.PERM_EDIT_PROBLEM\)/);
        expect(source).to.include('problem.getCapabilityAuthorized(');
        expect(source).to.include('problem.canEditProblemContent(udoc, pdoc)');
    });

    it('never resolves referenced-problem testdata links through wrapper-domain maintenance', async () => {
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            owner: 42,
            reference: { domainId: 'source-domain', pid: 7 },
        };
        maintainResult = true;
        const error = await captureFailure(() => handler.postGetLinks('system', new Set(['config.yaml']), 'testdata'));
        expect(error).to.be.instanceOf(GenericError);
        expect(calls.get).to.deep.equal([]);
    });

    it('does not let a contest tid turn stale preload state into maintenance authority', async () => {
        const handler = makeHandler(ProblemManageHandler, { _id: 42 });
        handler.pdoc = { domainId: 'system', docId: 7, owner: 9, config: { type: 'default' } };
        handler.tdoc = { docId: 'contest' };
        handler.response.body.pdoc = handler.pdoc;
        maintainResult = true; // request preload still says maintainer
        handler.canEditLoadedProblem = true;
        maintainableResults = [null]; // stable final read sees completed downgrade

        const error = await captureFailure(() => handler.prepare());

        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.getCapabilityAuthorized).to.have.length(1);
        expect(calls.getCapabilityAuthorized[0].slice(0, 4)).to.deep.equal(['system', 7, handler.user, 'content']);
    });

    it('loads editor raw config only through the stable maintainer read', async () => {
        const handler = makeHandler(ProblemEditHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            owner: 42,
            data: [],
            additional_file: [],
            tag: [],
            content: '',
        };
        handler.canEditLoadedProblem = true;
        maintainableResults = [{ config: 'type: default\n' }];

        await handler.get();

        expect(handler.response.body.configRaw).to.equal('type: default\n');
        expect(calls.get).to.deep.equal([]);
        expect(calls.getCapabilityAuthorized[0][0]).to.equal('system');
        expect(calls.getCapabilityAuthorized[0][1]).to.equal(7);
        expect(calls.getCapabilityAuthorized[0][3]).to.equal('content');
        expect(calls.getCapabilityAuthorized[0][4]).to.deep.equal([
            'domainId',
            'docId',
            'pid',
            'sourceMeta',
            'managedAuthoring',
            'config',
            'antiAiMarkers',
        ]);
        expect(calls.getCapabilityAuthorized[0][5]).to.equal(true);
    });

    it('performs no raw config storage read after the stable maintainer read rejects', async () => {
        const handler = makeHandler(ProblemConfigHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            owner: 9,
            data: [{ name: 'config.yaml' }],
            additional_file: [],
        };
        maintainResult = true;
        maintainableResults = [null];

        const error = await captureFailure(() => handler.get());

        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.storageGet).to.deep.equal([]);
    });

    it('signs every validated file in a bulk selection larger than the form parser array limit', async () => {
        const names = Array.from({ length: 34 }, (_, index) => `${String(index + 1).padStart(2, '0')}.in`);
        const pdoc = {
            domainId: 'system',
            docId: 2860,
            owner: 42,
            data: names.map((name, index) => ({ name, size: index + 1 })),
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = pdoc;
        maintainableResults = [pdoc];

        await handler.postGetLinks('forged', new Set(names), 'testdata');

        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageSignLinks).to.have.length(1);
        expect(calls.storageSignLinks[0].targets).to.deep.equal(
            names.map((name) => ({ path: `problem/system/2860/testdata/${name}`, filename: name })),
        );
        expect(Object.keys(handler.response.body.links)).to.deep.equal(names);
        expect(calls.oplog).to.have.length(1);
    });

    it('rejects a qs overflow object before signing an [object Object] file path', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 2860,
            owner: 42,
            data: [{ name: '01.in', size: 1 }],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = pdoc;
        maintainableResults = [pdoc];

        const error = await captureFailure(() => handler.postGetLinks('forged', new Set([{ 0: '01.in', 1: '01.out' }] as any[]), 'testdata'));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageSignLinks).to.deep.equal([]);
        expect(calls.oplog).to.deep.equal([]);
    });

    it('rejects unknown bulk file names before signing any partial response', async () => {
        const pdoc = {
            domainId: 'system',
            docId: 2860,
            owner: 42,
            data: [{ name: '01.in', size: 1 }],
            additional_file: [],
        };
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = pdoc;
        maintainableResults = [pdoc];

        const error = await captureFailure(() => handler.postGetLinks('forged', new Set(['01.in', 'missing.out']), 'testdata'));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageSignLinks).to.deep.equal([]);
        expect(calls.oplog).to.deep.equal([]);
    });

    it('rejects a file removed by the stable metadata read before signing or logging', async () => {
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 2860,
            owner: 42,
            data: [{ name: 'removed.in', size: 1 }],
            additional_file: [],
        };
        const stable = {
            domainId: 'system',
            docId: 2860,
            owner: 42,
            data: [],
            additional_file: [],
        };
        maintainableResults = [stable];

        const error = await captureFailure(() => handler.postGetLinks('forged', new Set(['removed.in']), 'testdata'));

        expect(error).to.be.instanceOf(GenericError);
        expect(handler.pdoc).to.equal(stable);
        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageSignLinks).to.deep.equal([]);
        expect(calls.oplog).to.deep.equal([]);
    });

    it('signs no bulk testdata links after downgrade wins the stable final read', async () => {
        const handler = makeHandler(ProblemFilesHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            owner: 9,
            data: [{ name: 'config.yaml', size: 6 }],
            additional_file: [],
        };
        maintainResult = true;
        maintainableResults = [null];

        const error = await captureFailure(() => handler.postGetLinks('forged', new Set(['config.yaml']), 'testdata'));

        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageSignLinks).to.deep.equal([]);
    });

    it('keeps issued reference images tied to the original source, storage version and personal round on single-question reads', async (t) => {
        const tid = new ObjectId();
        const startAt = new Date();
        const tdoc = {
            domainId: 'system', docId: tid, owner: 99, pids: [7], rule: 'oi',
            beginAt: new Date(+startAt - 60_000), endAt: new Date(+startAt + 60_000),
        };
        const file = { name: 'plot.png', etag: 'registered-image' };
        const source = { domainId: 'library', docId: 12, additional_file: [file], config: { type: 'default' } };
        const shell = {
            domainId: 'system', docId: 7, owner: 99, pid: 'P5019', problemKind: 'programming', title: '原题',
            content: '![图](/p/P5019/file/plot.png)', config: { type: 'default', maxScore: 100 },
            reference: { domainId: 'library', pid: 12 },
        };
        const status = { attend: 1, startAt, issuedPaperPids: [7], issuedStatements: {} as Record<number, string> };
        let etag = 'stored-image';
        const archive = new Map<string, object>();
        const target = 'problem/library/12/additional_file/plot.png';
        const storageReads: string[] = [];
        let currentPids = [7];
        let roundId = new ObjectId();
        const currentRound = () => ({ _id: roundId, state: 'open', paperPids: currentPids, issuedStatements: status.issuedStatements });
        t.mock.method(Module, '_load', (request: string, parent: NodeModule, isMain: boolean) => {
            if (request === '../model/set-round') {
                return {
                    participantKey: (uid: number) => `u:${uid}`,
                    readParticipantPaper: async () => currentPids,
                    async listRounds(domainId: string, id: ObjectId, participant: string) {
                        expect([domainId, id, participant]).to.deep.equal(['system', tid, 'u:42']);
                        return [{ state: 'closed', paperPids: [9] }, currentRound()];
                    },
                };
            }
            if (request === '../model/document') {
                return { TYPE_CONTEST: 30, collStatus: {
                    async findOne(query: { uid: number; docId: ObjectId; startAt: Date }) {
                        expect(query).to.include({ uid: 42, docId: tid, startAt: status.startAt });
                        return status;
                    },
                } };
            }
            if (request === '../model/problem') return { getList: async (domain: string) => domain === 'system' ? { 7: shell } : { 12: source } };
            if (request === '../service/db') {
                return { collection: (name: string) => ({
                    find(query: { _id: { $in: string[] }; docId: number; tid: ObjectId }) {
                        if (name === 'storage') return { toArray: async () => [{ path: target, etag }] };
                        expect(name).to.equal('contest.issuedStatements');
                        expect(query.tid).to.equal(tid);
                        return { toArray: async () => query._id.$in.map((id) => archive.get(id)).filter(Boolean) };
                    },
                    async bulkWrite(rows: { updateOne: { filter: { _id: string }; update: { $setOnInsert: object } } }[]) {
                        for (const { updateOne: { filter, update } } of rows) archive.set(filter._id, { ...filter, ...update.$setOnInsert });
                        return { upsertedCount: rows.length, matchedCount: 0 };
                    },
                }) };
            }
            return originalLoad.call(Module, request, parent, isMain);
        });
        t.mock.method(storageStub, 'getMeta', async () => ({ etag, size: 6 }));
        const storage = Object.assign(storageStub, {
            async getByEtag(path: string, expected: string) {
                expect(path).to.equal(target);
                if (etag !== expected) return null;
                storageReads.push(expected);
                const body = Buffer.from(expected === 'stored-image' ? 'original' : 'replacement');
                return { body, size: body.length };
            },
        });
        t.after(() => { Reflect.deleteProperty(storage, 'getByEtag'); });
        const freshPaths = [
            require.resolve('../src/lib/issued-paper'),
            require.resolve('../src/lib/issued-paper-files'),
            require.resolve('../src/lib/teach-student-export-content'),
            require.resolve('../src/lib/issued-workspace'),
        ];
        const savedCache = freshPaths.map((modPath) => [modPath, require.cache[modPath]] as const);
        for (const modPath of freshPaths) delete require.cache[modPath];
        t.after(() => {
            for (const [modPath, entry] of savedCache) {
                if (entry) require.cache[modPath] = entry;
                else delete require.cache[modPath];
            }
        });
        const { captureIssuedStatements } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
        const { workspaceEdition } = require('../src/lib/issued-workspace') as typeof import('../src/lib/issued-workspace');
        const { projectAndAbsolutizeStudentPdict } = require('../src/lib/workspace-files') as typeof import('../src/lib/workspace-files');
        const host = {
            domain: { _id: 'system' },
            url: (_name: string, params: Record<string, unknown>) => `/d/system/p/${params.pid}/file/${params.filename}`,
        };
        const liveQuestion = () => ({ ...shell, pid: 'P5020', content: status.issuedStatements ? '已修改' : '![图](file://plot.png)' });
        status.issuedStatements = await captureIssuedStatements(tdoc as import('../src/interface').Tdoc, [7]);
        const entry = async (download: boolean, issued = false, filename = 'plot.png', downloadTid = tid, paperVersion?: string) => {
            const handler = makeHandler(download ? ProblemFileDownloadHandler : ProblemDetailHandler, { _id: 42 });
            handler.tdoc = tdoc;
            handler.tsdoc = { attend: 1, startAt: status.startAt };
            handler.request = { method: 'get', json: true, query: {
                tid: String(downloadTid), ...(issued ? { issued: '1' } : {}), ...(paperVersion ? { paperVersion } : {}),
            } };
            handler.url = host.url;
            const headers = new Map<string, string>();
            handler.response.addHeader = (name: string, value: string) => headers.set(name, value);
            getResults = [liveQuestion(), source, source];
            await handler._prepare('system', 7, tid);
            if (download) await handler.get({}, 'additional_file', filename, false, downloadTid, issued, paperVersion);
            else await handler.get('system', tid);
            return { body: handler.response.body, headers };
        };
        const download = (version?: string, filename = 'plot.png', id = tid) => entry(true, true, filename, id, version);
        const pageImage = async (archived = true) => {
            const { body } = await entry(false);
            if (archived) expect(JSON.stringify(body)).not.to.match(/library|registered-image|stored-image|issuedStatements|\/edition\//);
            const edition = await workspaceEdition(tdoc as import('../src/interface').Tdoc, 42, status, currentRound(), [7]);
            const workspace = await projectAndAbsolutizeStudentPdict(host, { 7: liveQuestion() }, tid, false, edition);
            expect(workspace[7].content, 'workspace and single-question links must match').to.equal(body.pdoc.content);
            const link = paperLinkAt(body.pdoc.content, 0);
            if (!link?.image) throw new Error('missing statement image');
            const url = new URL(link.url, 'https://school.example');
            expect(url.pathname).to.equal('/d/system/p/7/file/plot.png');
            expect(url.searchParams.get('tid')).to.equal(String(tid));
            expect(url.searchParams.get('issued')).to.equal(archived ? '1' : null);
            const version = url.searchParams.get('paperVersion');
            if (!version) throw new Error('statement image lacks its paper version');
            return version;
        };
        const original = await pageImage();
        etag = 'overwritten';
        const conflict = await captureFailure(() => download(original));
        expect(conflict, 'same-name replacement must never be served').to.be.instanceOf(GenericError);
        const endAt = tdoc.endAt;
        tdoc.endAt = new Date(Date.now() - 1);
        expect(await captureFailure(() => download(original)), 'the original paper is still versioned during correction')
            .to.be.instanceOf(GenericError);
        tdoc.endAt = endAt;
        expect(calls.storageGet).to.deep.equal([]);
        etag = 'stored-image';
        const image = await download(original);
        expect(image.body).to.deep.equal(Buffer.from('original'));
        expect(image.headers.get('Cache-Control')).to.equal('private, no-store');
        file.etag = 'new-registration';
        expect(await captureFailure(() => download(original))).to.be.instanceOf(GenericError);
        file.etag = 'registered-image';
        source.docId = shell.reference.pid = 13;
        expect(await captureFailure(() => download(original))).to.be.instanceOf(GenericError);
        expect(storageReads).to.deep.equal(['stored-image']);
        source.docId = shell.reference.pid = 12;
        Object.assign(tdoc, { rule: 'contest', setConfig: { ...createDraftConfig('contest'), publication: 'published' } });
        status.issuedStatements = await captureIssuedStatements(tdoc as import('../src/interface').Tdoc, [7]);
        const firstRound = await pageImage();
        expect((await download(firstRound)).body).to.deep.equal(Buffer.from('original'));
        roundId = new ObjectId();
        etag = 'second-round-image';
        status.issuedStatements = await captureIssuedStatements(tdoc as import('../src/interface').Tdoc, [7]);
        expect(await captureFailure(() => download(firstRound)),
            'a delayed request from the first tab must not open the replacement with the same name').to.be.instanceOf(GenericError);
        expect(storageReads).to.deep.equal(['stored-image', 'stored-image']);
        const secondRound = await pageImage();
        expect(secondRound).not.to.equal(firstRound);
        expect(secondRound).not.to.equal(status.issuedStatements[7]);
        expect(await captureFailure(() => download()), 'an unbound issued URL cannot select a later round').to.be.instanceOf(GenericError);
        expect((await download(secondRound)).body).to.deep.equal(Buffer.from('replacement'));
        source.additional_file.push({ name: 'later.png', etag: 'stored-image' });
        expect(await captureFailure(() => download(secondRound, 'later.png'))).to.be.instanceOf(GenericError);
        expect(await captureFailure(() => download(secondRound, 'plot.png', new ObjectId()))).to.be.instanceOf(GenericError);
        currentPids = [9];
        expect(await captureFailure(() => download(secondRound))).to.be.instanceOf(GenericError);
        expect(storageReads).to.deep.equal(['stored-image', 'stored-image', 'second-round-image']);
        expect(calls.storageGet).to.deep.equal([]);
        currentPids = [7];
        Reflect.deleteProperty(tdoc, 'setConfig');
        tdoc.rule = 'oi';
        status.startAt = new Date(+startAt + 1);
        expect(await captureFailure(() => download(original)),
            'legacy pages must stay bound to their personal start').to.be.instanceOf(GenericError);
        Reflect.deleteProperty(status, 'issuedStatements');
        Reflect.deleteProperty(status, 'issuedPaperPids');
        expect(await captureFailure(() => download())).to.be.instanceOf(GenericError);
        const withoutArchive = await pageImage(false);
        expect(withoutArchive).to.match(/^[a-f0-9]{64}$/);
        expect((await entry(true, false, 'plot.png', tid, withoutArchive)).body).to.deep.equal(Buffer.from('secret'));
        status.startAt = new Date(+startAt + 2);
        expect(await captureFailure(() => entry(true, false, 'plot.png', tid, withoutArchive))).to.be.instanceOf(GenericError);
        expect((await entry(true)).body).to.deep.equal(Buffer.from('secret'));
    });

    it('serves a listed statement image inline instead of redirecting to storage', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 1784,
            owner: 9,
            additional_file: [{ name: 'diagram.png', size: 6 }],
        };
        handler.response.addHeader = () => undefined;

        await handler.get({}, 'additional_file', 'diagram.png', false, {} as any);

        expect(calls.storageSign).to.deep.equal([]);
        expect(calls.storageGetMeta).to.deep.equal([['problem/system/1784/additional_file/diagram.png']]);
        expect(calls.storageGet).to.deep.equal([['problem/system/1784/additional_file/diagram.png']]);
        expect(handler.response.redirect).to.equal(undefined);
        expect(handler.response.body).to.deep.equal(Buffer.from('secret'));
        expect(handler.response.type).to.equal('image/png');
        expect(handler.response.disposition).to.equal(undefined);
    });

    it('downloads a non-image statement attachment without a storage redirect', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 1784,
            owner: 9,
            additional_file: [{ name: 'notes.zip', size: 6 }],
        };
        handler.response.addHeader = () => undefined;

        await handler.get({}, 'additional_file', 'notes.zip', false, {} as any);

        expect(calls.storageSign).to.deep.equal([]);
        expect(handler.response.type).to.equal('application/zip');
        expect(handler.response.disposition).to.equal('attachment; filename="notes.zip"');
    });

    it('reports a missing statement attachment instead of an unexpected server error', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 1784,
            owner: 9,
            additional_file: [{ name: 'diagram.png', size: 6 }],
        };
        const originalGet = storageStub.get;
        storageStub.get = async () => {
            throw new Error('File not found: /tmp/missing.png');
        };
        try {
            const error = await captureFailure(() => handler.get({}, 'additional_file', 'diagram.png', false, {} as any));
            expect(String(error?.message || '')).to.include('diagram.png');
            expect(String(error?.message || '')).to.not.include('/tmp/missing.png');
            expect(calls.storageSign).to.deep.equal([]);
            expect(handler.response.redirect).to.equal(undefined);
        } finally {
            storageStub.get = originalGet;
        }
    });

    it('does not read storage for an attachment the problem does not list', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42 });
        handler.pdoc = {
            domainId: 'system',
            docId: 1784,
            owner: 9,
            additional_file: [],
        };

        const error = await captureFailure(() => handler.get({}, 'additional_file', 'diagram.png', false, {} as any));

        expect(error).to.be.instanceOf(GenericError);
        expect(error.message).to.equal('diagram.png');
        expect(calls.storageGetMeta).to.deep.equal([]);
        expect(calls.storageSign).to.deep.equal([]);
    });

    it('lets a data-only contributor preview or download one testdata file', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42, canEditData: true, canEditContent: false });
        const stable = {
            domainId: 'system',
            docId: 7,
            owner: 9,
            data: [{ name: 'config.yaml', size: 6 }],
            additional_file: [],
        };
        handler.pdoc = stable;
        handler.tdoc = { domainId: 'system', docId: 'contest' };
        maintainableResults = [stable];

        await handler.get({}, 'testdata', 'config.yaml', true, {} as any);

        expect(calls.getCapabilityAuthorized.at(-1)).to.deep.equal(['system', 7, handler.user, 'data']);
        expect(calls.storageGetMeta).to.deep.equal([['problem/system/7/testdata/config.yaml']]);
        expect(calls.storageSign).to.have.length(1);
    });

    it('signs no single testdata link after a data contribution is revoked', async () => {
        const handler = makeHandler(ProblemFileDownloadHandler, { _id: 42 });
        handler.pdoc = { domainId: 'system', docId: 7, owner: 9, data: [], additional_file: [] };
        handler.tdoc = { domainId: 'system', docId: 'contest' };
        maintainResult = true;
        maintainableResults = [null];

        const error = await captureFailure(() => handler.get({}, 'testdata', 'config.yaml', false, {} as any));

        expect(error).to.be.instanceOf(TestPermissionError);
        expect(calls.getCapabilityAuthorized.at(-1)).to.deep.equal(['system', 7, handler.user, 'data']);
        expect(calls.storageGetMeta).to.deep.equal([]);
        expect(calls.storageSign).to.deep.equal([]);
    });
});

describe('P2.11 generated-testdata request authorization', () => {
    it('takes a fresh write claim before enqueueing generation and writes no record if revoke won', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            data: [{ name: 'std.cpp' }, { name: 'gen.cpp' }],
        };

        claimAllowed = false;
        const denied = await captureFailure(() => handler.postGenerateTestdata('forged', 'std.cpp', 'gen.cpp'));
        expect(denied).to.be.instanceOf(TestPermissionError);
        expect(calls.recordAdd).to.deep.equal([]);

        claimAllowed = true;
        getResults = [handler.pdoc];
        await handler.postGenerateTestdata('forged', 'std.cpp', 'gen.cpp');
        expect(calls.claims.at(-1)).to.deep.include({
            domainId: 'system',
            pid: 7,
            operation: 'generate-testdata-request',
        });
        expect(calls.recordAdd).to.have.length(1);
        expect(calls.recordAdd[0][0]).to.equal('system');
    });

    it('rechecks std and generator files inside the claim and enqueues nothing after a concurrent delete', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            reference: null,
            data: [{ name: 'std.cpp' }, { name: 'gen.cpp' }],
        };
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                reference: null,
                data: [{ name: 'std.cpp' }],
            },
        ];

        const error = await captureFailure(() => handler.postGenerateTestdata('forged', 'std.cpp', 'gen.cpp'));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.claims.at(-1)).to.deep.include({
            domainId: 'system',
            pid: 7,
            operation: 'generate-testdata-request',
        });
        expect(calls.get).to.deep.equal([['system', 7]]);
        expect(calls.recordAdd).to.deep.equal([]);
    });

    it('rechecks reference state inside the claim and enqueues nothing after a concurrent conversion', async () => {
        const handler = makeHandler(ProblemFilesHandler, {});
        handler.pdoc = {
            domainId: 'system',
            docId: 7,
            reference: null,
            data: [{ name: 'std.cpp' }, { name: 'gen.cpp' }],
        };
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                reference: { domainId: 'source', pid: 9 },
                data: [{ name: 'std.cpp' }, { name: 'gen.cpp' }],
            },
        ];

        const error = await captureFailure(() => handler.postGenerateTestdata('forged', 'std.cpp', 'gen.cpp'));

        expect(error).to.be.instanceOf(GenericError);
        expect(calls.get).to.deep.equal([['system', 7]]);
        expect(calls.recordAdd).to.deep.equal([]);
    });
});

describe('source template administration handlers', () => {
    it('requires system administration even when the caller can create and manage problems', async () => {
        const handler = makeHandler(ProblemSourceTemplateHandler, { hasPerm: () => true });
        handler.checkPriv = (priv: number) => {
            expect(priv).to.equal(PRIV.PRIV_EDIT_SYSTEM);
            if (!handler.user.hasPriv(priv)) throw new TestPermissionError(priv);
        };
        expect(await captureFailure(() => handler.prepare())).to.be.instanceOf(TestPermissionError);
        expect(sourceTemplateWrites).to.have.length(0);
    });

    it('loads persisted source definitions and binds mutations to the handler domain', async () => {
        const handler = makeHandler(ProblemSourceTemplateHandler, { hasPriv: () => true });
        handler.checkPriv = (priv: number) => expect(priv).to.equal(PRIV.PRIV_EDIT_SYSTEM);
        await handler.prepare();
        await handler.get();
        expect(handler.response.template).to.equal('problem_source_template.html');
        expect(handler.response.body.templates[0]).to.deep.include({ id: 'pat_basic', references: 2 });
        const definition = { label: '改名', enabled: false };
        await handler.postUpdate('forged', 'self', 7, JSON.stringify(definition));
        expect(sourceTemplateWrites[0]).to.deep.include({ domainId: 'system', operation: 'update', id: 'self', expectedRevision: 7 });
        expect(sourceTemplateWrites[0]).to.have.property('definition').deep.equal(definition);
        expect(await captureFailure(() => handler.postCreate('forged', '{'))).to.be.instanceOf(GenericError);
        expect(sourceTemplateWrites).to.have.length(1);
    });

    it('renders an empty source choice when all creatable templates are disabled', async () => {
        sourceTemplateFixture = sourceTemplateFixture.map((template) => ({ ...template, enabled: false }));
        const handler = makeHandler(ProblemCreateProgrammingHandler, broadProblemCreator());
        await handler.get();
        expect(handler.response.body.managedSourceTemplates).to.deep.equal([]);
        expect(handler.response.body.sourceTemplateUrl).to.equal('');
    });
});

describe('Mindmap v3 real virtual-account ownership filtering, display, and transfer boundary', () => {
    const activeVirtualUid = 1001;
    const disabledVirtualUid = 1002;

    beforeEach(() => {
        virtualAccountCatalog = [
            { uid: activeVirtualUid, uname: '计算机学院教研室', active: true, bio: '官方公开题库' },
            { uid: disabledVirtualUid, uname: '历史教研组', active: false },
        ];
    });

    it('filters /p by virtualOwnerUid AFTER problemBankScope and rejects non-virtual / invalid UIDs', async () => {
        const bankScope = { $or: [{ hidden: { $ne: true } }, { owner: 42 }] };
        getMultiResults = [
            [
                {
                    domainId: 'system',
                    docId: 101,
                    pid: 'P101',
                    owner: activeVirtualUid,
                    title: '虚拟账号公开题',
                    hidden: false,
                },
            ],
        ];
        countResult = 1;
        const teacher = makeHandler(ProblemMainHandler, {
            canBrowse: true,
            scope: bankScope,
            hasPriv: () => false,
        });
        await teacher.get(
            'system',
            1,
            '',
            20,
            false,
            false,
            'default',
            '',
            '',
            0,
            'all',
            'active',
            'all',
            '',
            null,
            String(activeVirtualUid),
        );

        const lastQuery = calls.getMulti.at(-1)?.query;
        expect(lastQuery).to.have.property('$and');
        expect(lastQuery.$and[0]).to.deep.equal(bankScope);
        expect(lastQuery.$and.some((part: any) => part?.owner === activeVirtualUid)).to.equal(true);
        expect(teacher.response.body.filters.virtualOwnerUid).to.equal(String(activeVirtualUid));
        expect(teacher.response.body.virtualOwnersByUid[activeVirtualUid]).to.deep.equal({
            uid: activeVirtualUid,
            uname: '计算机学院教研室',
            active: true,
        });
        expect(teacher.response.body.virtualOwnerOptions).to.have.lengthOf(2);
        expect(teacher.response.body.canManageVirtualAccounts).to.equal(false);

        // Non-virtual (real user) UID or invalid syntax fails closed
        const badSyntax = makeHandler(ProblemMainHandler, { canBrowse: true, scope: bankScope });
        expect(
            await captureFailure(() =>
                badSyntax.get('system', 1, '', 20, false, false, 'default', '', '', 0, 'all', 'active', 'all', '', null, 'not-a-uid'),
            ),
        ).to.be.instanceOf(GenericError);
        const realUserProbe = makeHandler(ProblemMainHandler, { canBrowse: true, scope: bankScope });
        expect(
            await captureFailure(() =>
                realUserProbe.get('system', 1, '', 20, false, false, 'default', '', '', 0, 'all', 'active', 'all', '', null, '42'),
            ),
        ).to.be.instanceOf(GenericError);
    });

    it('displays virtualOwner on ProblemDetailHandler in normal mode and strips owner/virtualOwner/knowledgeMapView in contest mode', async () => {
        const normal = makeHandler(ProblemDetailHandler, {});
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: activeVirtualUid,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
            },
        ];
        await normal._prepare('system', 7);
        await normal.get('system');
        expect(normal.response.body.virtualOwner).to.deep.equal({
            uid: activeVirtualUid,
            uname: '计算机学院教研室',
            active: true,
        });
        expect(normal.response.body.udoc._id).to.equal(activeVirtualUid);

        // In contest mode, contestant (non-manager) strips pdoc.owner as well as udoc/virtualOwner/knowledgeMapView
        const contestTid = new ObjectId();
        const contestantHandler = makeHandler(ProblemDetailHandler, {
            _id: 99,
            hasPerm: (perm: bigint) => perm === PERM.PERM_SUBMIT_PROBLEM,
            hasPriv: () => false,
            own: () => false,
        });
        contestantHandler.tdoc = {
            docId: contestTid,
            domainId: 'system',
            owner: 42,
            rule: 'acm',
            pids: [7],
            beginAt: new Date(Date.now() - 60000),
            endAt: new Date(Date.now() + 60000),
        };
        contestantHandler.tsdoc = { attend: 1 };
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: activeVirtualUid,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeNodeIds: [new ObjectId()],
            },
        ];
        await contestantHandler._prepare('system', 7, contestTid);
        await contestantHandler.get('system', contestTid);
        expect(contestantHandler.response.body.virtualOwner).to.equal(null);
        expect(contestantHandler.response.body.udoc).to.equal(null);
        expect(contestantHandler.response.body.authorUdocs).to.deep.equal([]);
        expect(contestantHandler.response.body.knowledgeMapView).to.equal(null);
        expect(contestantHandler.response.body.pdoc.knowledgeNodeIds).to.equal(undefined);
        expect(Object.hasOwn(contestantHandler.response.body.pdoc, 'owner')).to.equal(false);

        // Contest manager retains pdoc.owner while still suppressing public sidebar virtualOwner/udoc
        const managerContestHandler = makeHandler(ProblemDetailHandler, {
            _id: 42,
            hasPerm: () => true,
            own: () => true,
        });
        managerContestHandler.tdoc = {
            docId: contestTid,
            domainId: 'system',
            owner: 42,
            rule: 'acm',
            pids: [7],
            beginAt: new Date(Date.now() - 60000),
            endAt: new Date(Date.now() + 60000),
        };
        managerContestHandler.tsdoc = { attend: 1 };
        getResults = [
            {
                domainId: 'system',
                docId: 7,
                owner: activeVirtualUid,
                hidden: false,
                title: 'P7',
                content: 'statement',
                config: '',
                additional_file: [],
                tag: [],
                knowledgeNodeIds: [new ObjectId()],
            },
        ];
        await managerContestHandler._prepare('system', 7, contestTid);
        await managerContestHandler.get('system', contestTid);
        expect(managerContestHandler.response.body.pdoc.owner).to.equal(activeVirtualUid);
    });

    it('exposes virtualOwner transfer + schoolBank metadata on ProblemEditHandler and gates POST /p/:pid/virtual-owner strictly to PRIV_EDIT_SYSTEM', async () => {
        const editor = makeHandler(ProblemEditHandler, {
            canEditContent: true,
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        editor.pdoc = {
            domainId: 'system',
            docId: 7,
            owner: disabledVirtualUid,
            hidden: false,
            title: 'P7',
            content: 'statement',
            config: '',
            additional_file: [],
            data: [],
            tag: [],
            knowledgeNodeIds: [new ObjectId()],
        };
        await editor.get();
        expect(editor.response.body.canTransferVirtualOwner).to.equal(true);
        expect(editor.response.body.canToggleSchoolBank).to.equal(true);
        expect(editor.response.body.hasPublishedPublicNode).to.equal(true);
        expect(editor.response.body.virtualOwner?.uid).to.equal(disabledVirtualUid);
        expect(editor.response.body.virtualOwnerOptions.map((o: any) => o.uid)).to.deep.equal([
            activeVirtualUid,
            disabledVirtualUid,
        ]);

        // PRIV_EDIT_SYSTEM admin can transfer via POST /p/:pid/virtual-owner
        const adminWriter = makeHandler(ProblemVirtualOwnerHandler, {
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        adminWriter.pdoc = { domainId: 'system', docId: 7, owner: 42 };
        adminWriter.request = { json: true, body: { targetUid: String(activeVirtualUid), expectedRevision: 1 } };
        await adminWriter.post('system', 7, String(activeVirtualUid), 1);
        expect(calls.virtualOwnerSets).to.have.lengthOf(1);
        expect(calls.virtualOwnerSets[0]).to.deep.include({
            domainId: 'system',
            docId: 7,
            targetUid: String(activeVirtualUid),
            expectedRevision: 1,
        });
        expect(adminWriter.response.body.ok).to.equal(true);
        expect(adminWriter.response.body.owner).to.equal(activeVirtualUid);
        expect(adminWriter.response.body.virtualOwner?.uname).to.equal('计算机学院教研室');

        // Non-admin (even problem owner/maintainer) is rejected before calling setVirtualOwner
        const denied = makeHandler(ProblemVirtualOwnerHandler, {
            canEditContent: true,
            hasPriv: () => false,
        });
        denied.pdoc = { domainId: 'system', docId: 7, owner: 42 };
        denied.request = { json: true, body: { targetUid: String(activeVirtualUid) } };
        const err = await captureFailure(() => denied.post('system', 7, String(activeVirtualUid)));
        expect(err).to.be.instanceOf(GenericError);
        expect(calls.virtualOwnerSets).to.have.lengthOf(1);

        // Admin in sudo impersonation mode is also rejected before calling setVirtualOwner
        const sudoAdmin = makeHandler(ProblemVirtualOwnerHandler, {
            hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
        });
        sudoAdmin.session = { sudoUid: 1 };
        sudoAdmin.pdoc = { domainId: 'system', docId: 7, owner: 42 };
        sudoAdmin.request = { json: true, body: { targetUid: String(activeVirtualUid), expectedRevision: 1 } };
        const sudoErr = await captureFailure(() => sudoAdmin.post('system', 7, String(activeVirtualUid), 1));
        expect(sudoErr).to.be.instanceOf(GenericError);
        expect(calls.virtualOwnerSets).to.have.lengthOf(1);
    });

    it('emits canToggleSchoolBankDocIds on ProblemMineHandler aligned with ProblemEditHandler and uses batch public node check', async () => {
        const nodeId = new ObjectId();
        const teacherPdocs = [
            { docId: 101, owner: 42, hidden: true, knowledgeNodeIds: [nodeId] },
            { docId: 102, owner: 42, hidden: true, authoringMode: 'managed', managedAuthoring: { metadataStatus: 'confirmed', selectedMindmapNodeIds: [nodeId] }, knowledgeNodeIds: [nodeId] },
            { docId: 103, owner: 99, hidden: true, knowledgeNodeIds: [nodeId] },
            { docId: 104, owner: 42, hidden: true, archivedAt: new Date(), knowledgeNodeIds: [nodeId] },
            { docId: 105, owner: 42, hidden: true, codeEvaluationStatus: 'draft', knowledgeNodeIds: [nodeId] },
            { docId: 106, owner: 42, hidden: true, knowledgeNodeIds: [] },
        ];
        getMultiResults = [teacherPdocs, teacherPdocs];
        let batchCalls = 0;
        let singleCalls = 0;
        const prevMindmap = (global as any).Hydro.model.mindmap;
        (global as any).Hydro.model.mindmap = {
            async hasPublishedPublicMindmapNode() {
                singleCalls += 1;
                return true;
            },
            async filterHasPublishedPublicMindmapNodes(entries: ReadonlyArray<{ id: string }>) {
                batchCalls += 1;
                return new Set(entries.map((entry) => entry.id));
            },
        };
        try {
            const mine = makeHandler(ProblemMineHandler, {
                _id: 42,
                canBrowse: true,
                scope: {},
                hasPriv: () => false,
                hasPerm: (perm: bigint) => perm === PERM.PERM_CREATE_PROBLEM,
            });
            await mine.get('system', 1);
            expect(mine.response.body.canToggleSchoolBankDocIds).to.deep.equal([106, 101]);
            expect(mine.response.body.publishedPublicNodeDocIds).to.deep.equal([105, 104, 103, 102, 101]);
            expect(batchCalls).to.equal(1);
            expect(singleCalls).to.equal(0);

            // Legacy problem owner lacking PERM_CREATE_PROBLEM and PRIV_EDIT_SYSTEM cannot toggle school bank on Mine or Edit
            getMultiResults = [teacherPdocs, teacherPdocs];
            const noCreateMine = makeHandler(ProblemMineHandler, {
                _id: 42,
                canBrowse: true,
                scope: {},
                hasPriv: () => false,
                hasPerm: () => false,
            });
            await noCreateMine.get('system', 1);
            expect(noCreateMine.response.body.canToggleSchoolBankDocIds).to.deep.equal([]);

            const noCreateEdit = makeHandler(ProblemEditHandler, {
                _id: 42,
                canEditContent: true,
                hasPriv: () => false,
                hasPerm: () => false,
            });
            noCreateEdit.pdoc = {
                domainId: 'system',
                docId: 101,
                owner: 42,
                hidden: true,
                title: 'P101',
                content: 'statement',
                config: '',
                additional_file: [],
                data: [],
                tag: [],
                knowledgeNodeIds: [nodeId],
            };
            await noCreateEdit.get();
            expect(noCreateEdit.response.body.canToggleSchoolBank).to.equal(false);

            // Site admin can toggle own, colleague, and confirmed managed problems, still excluding archived & drafts
            getMultiResults = [teacherPdocs, teacherPdocs];
            const adminMine = makeHandler(ProblemMineHandler, {
                _id: 1,
                admin: true,
                canBrowse: true,
                scope: {},
                hasPriv: (priv: number) => priv === PRIV.PRIV_EDIT_SYSTEM,
                hasPerm: () => false,
            });
            await adminMine.get('system', 1);
            expect(adminMine.response.body.canToggleSchoolBankDocIds).to.deep.equal([106, 103, 102, 101]);
        } finally {
            (global as any).Hydro.model.mindmap = prevMindmap;
        }
    });
});

describe('W1-07 Problem API, handler sanitization, rewrite, structured edit, managed ACL, and virtual guards', () => {
    it('CB-01: ProblemApi.problem and ProblemApi.problems sanitize config, strip private fields, filter unauthorized knowledge nodes, and bound ids length', async () => {
        const ctx = {
            args: { domainId: 'system' },
            domain: { _id: 'system' },
            user: { _id: 99, _problemAclDomainId: 'system', canBrowse: true, scope: {}, hasPriv: () => false },
        } as any;

        const objectiveDoc = {
            domainId: 'system',
            docId: 11,
            pid: 'P11',
            title: 'Objective',
            problemKind: 'single',
            config: {
                type: 'objective',
                answers: { q1: ['B', 100, { kind: 'single', choices: ['A', 'B'] }] },
            },
            antiAiMarkers: { schemaVersion: 1, markers: [{ id: 'm1' }] },
            referenceSolution: { lang: 'cpp', code: 'secret' },
            authorSelfCheck: { status: 'passed' },
            managedAuthoring: { workingTitle: 'internal' },
        };
        const fnSource = 'int secret_impl() { return 42; }\n';
        const fnDoc = {
            domainId: 'system',
            docId: 12,
            pid: 'P12',
            title: 'Function',
            problemKind: 'function',
            config: {
                type: 'function',
                langs: ['cpp'],
                template: {
                    lang: 'cpp',
                    source: fnSource,
                    sourceHash: templateSourceHash(fnSource),
                    publicRanges: [],
                    regions: [{ id: 'r_abcdefghijkl', startLine: 0, endLine: 1 }],
                },
                cases: [{ input: '1.in', output: '1.out', hint: 'private case hint' }],
            },
        };
        const progDoc = {
            domainId: 'system',
            docId: 13,
            pid: 'P13',
            title: 'Structured Programming',
            problemKind: 'programming',
            statementFormat: 'structured-v1',
            programmingStatement: {
                schemaVersion: 1,
                locale: 'zh-CN',
                background: { state: 'absent', content: '' },
                description: { state: 'present', content: 'Solve A+B' },
                input: { state: 'present', content: 'Two ints' },
                output: { state: 'present', content: 'Sum' },
                examples: { state: 'absent', items: [] },
                hints: { state: 'absent', content: '' },
            },
            content: '## 题目描述\nSolve A+B',
            config: 'type: default\ntime: 1000ms\nmemory: 256m\nsubtasks:\n  - cases:\n      - input: 1.in\n        output: 1.out\n        hint: hidden-hint\n',
            data: [{ name: '1.in', size: 3 }, { name: '1.out', size: 2 }],
            knowledgeMapId,
            knowledgeNodeIds: ['node-1', 'private-1'],
            antiAiMarkers: { schemaVersion: 1, markers: [{ id: 'm2' }] },
            referenceSolution: { lang: 'cpp', code: 'secret' },
            authorSelfCheck: { status: 'passed' },
            managedAuthoring: { workingTitle: 'internal' },
        };

        getMultiResults = [[structuredClone(objectiveDoc)], [structuredClone(fnDoc)], [structuredClone(progDoc)]];
        const objRes = await ProblemApi.problem(ctx, { domainId: 'system', id: 11 });
        expect(objRes.config.type).to.equal('objective');
        expect(objRes.config).not.to.have.property('answers');
        expect(objRes.config.questions?.[0]?.choices).to.deep.equal(['A', 'B']);
        expect(objRes).not.to.have.keys('antiAiMarkers', 'referenceSolution', 'authorSelfCheck', 'managedAuthoring');

        const fnRes = await ProblemApi.problem(ctx, { domainId: 'system', id: 12 });
        expect(fnRes.config.type).to.equal('function');
        expect(fnRes.config).not.to.have.property('cases');
        expect(fnRes.config.template).not.to.have.property('source');
        expect(fnRes.config.template).not.to.have.property('sourceHash');
        expect(fnRes.config.template).not.to.have.property('regions');

        const progRes = await ProblemApi.problem(ctx, { domainId: 'system', id: 13 });
        expect(progRes).not.to.have.keys('programmingStatement', 'antiAiMarkers', 'referenceSolution', 'authorSelfCheck', 'managedAuthoring');
        expect(progRes.programmingStatementView?.description?.content).to.equal('Solve A+B');
        expect(progRes.config).not.to.have.property('subtasks');
        expect(progRes.config).not.to.have.property('cases');
        expect(JSON.stringify(progRes)).not.to.include('hidden-hint');
        expect(progRes.knowledgeNodeIds).to.deep.equal(['node-1']);
        expect(progRes.programmingStatementView?.limits).to.deep.equal({
            complete: true,
            time: 1000,
            memory: 256,
        });

        const progSubtaskDoc = {
            ...structuredClone(progDoc),
            docId: 14,
            pid: 'P14',
            config: 'subtasks:\n  - time: 2s\n    memory: 512m\n    cases:\n      - input: 1.in\n        output: 1.out\n',
        };
        getMultiResults = [[progSubtaskDoc]];
        const progSubtaskRes = await ProblemApi.problem(ctx, { domainId: 'system', id: 14 });
        expect(progSubtaskRes.programmingStatementView?.limits).to.deep.equal({
            complete: true,
            time: 2000,
            memory: 512,
        });

        getMultiResults = [[structuredClone(objectiveDoc), structuredClone(fnDoc), structuredClone(progDoc)]];
        const batchRes = await ProblemApi.problems(ctx, { domainId: 'system', ids: [11, 12, 13] });
        expect(batchRes).to.have.lengthOf(3);
        expect(batchRes[0].config).not.to.have.property('answers');
        expect(batchRes[1].config.template).not.to.have.property('source');
        expect(batchRes[2]).not.to.have.property('programmingStatement');
        expect(batchRes[2].knowledgeNodeIds).to.deep.equal(['node-1']);

        const tooMany = Array.from({ length: 101 }, (_, idx) => idx + 1);
        const boundedErr = await captureFailure(() => ProblemApi.problems(ctx, { domainId: 'system', ids: tooMany }));
        expect(boundedErr).to.be.instanceOf(Error);
    });

    it('T03-4-03 / CB-04: ProblemHackHandler.get, ProblemSolutionHandler.get, and ProblemStatisticsHandler.get emit sanitized pdoc', async () => {
        const structuredStatement = {
            schemaVersion: 1,
            locale: 'zh-CN',
            background: { state: 'absent', content: '' },
            description: { state: 'present', content: 'Safe statement' },
            input: { state: 'absent', content: '' },
            output: { state: 'absent', content: '' },
            examples: { state: 'absent', items: [] },
            hints: { state: 'absent', content: '' },
        };
        const { compileProgrammingStatement } = require('../src/lib/programming-statement') as typeof import('../src/lib/programming-statement');
        const compiled = compileProgrammingStatement(structuredStatement);
        const baseDoc = () => ({
            domainId: 'system',
            docId: 7,
            pid: 'P7',
            owner: 42,
            hidden: false,
            title: 'Structured',
            problemKind: 'programming',
            statementFormat: 'structured-v1',
            programmingStatement: structuredStatement,
            content: compiled,
            config: { type: 'default', hackable: true },
            additional_file: [],
            tag: [],
            knowledgeMapId,
            knowledgeNodeIds: ['node-1', 'private-1'],
            antiAiMarkers: { schemaVersion: 1, markers: [{ id: 'm1' }] },
            referenceSolution: { lang: 'cpp', code: 'secret' },
            authorSelfCheck: { status: 'passed' },
            managedAuthoring: { workingTitle: 'secret-working' },
            reactions: { invalid_key: 1 } as Record<string, number>,
        });

        // 1. Contest ProblemHackHandler strips owner, programmingStatement, knowledgeNodeIds, private fields, reactions
        const contestTid = new ObjectId();
        const hackHandler = makeHandler(ProblemHackHandler, {
            _id: 99,
            hasPerm: (perm: bigint) => perm === PERM.PERM_SUBMIT_PROBLEM,
        });
        hackHandler.tdoc = {
            docId: contestTid,
            domainId: 'system',
            owner: 42,
            rule: 'codeforces',
            pids: [7],
            beginAt: new Date(Date.now() - 60_000),
            endAt: new Date(Date.now() + 60_000),
        };
        hackHandler.tsdoc = { attend: 1 };
        hackHandler.rdoc = { _id: new ObjectId(), pid: 7, uid: 88, contest: contestTid, status: 1 };
        getResults = [baseDoc()];
        await hackHandler._prepare('system', 7, contestTid);
        await hackHandler.get();
        expect(hackHandler.response.body.pdoc).not.to.have.keys(
            'programmingStatement',
            'antiAiMarkers',
            'referenceSolution',
            'authorSelfCheck',
            'managedAuthoring',
            'knowledgeNodeIds',
            'owner',
            'reactions',
        );
        expect(hackHandler.response.body.pdoc.programmingStatementView?.description?.content).to.equal('Safe statement');

        // 2. ProblemSolutionHandler omits programmingStatement & private-1 node
        const solDoc = baseDoc();
        solDoc.reactions = {};
        const solHandler = makeHandler(ProblemSolutionHandler, {
            _id: 99,
            hasPerm: () => true,
        });
        getResults = [solDoc];
        await solHandler._prepare('system', 7);
        await solHandler.get('system', 1);
        expect(solHandler.response.body.pdoc).not.to.have.keys(
            'programmingStatement',
            'antiAiMarkers',
            'referenceSolution',
            'authorSelfCheck',
            'managedAuthoring',
        );
        expect(solHandler.response.body.pdoc.programmingStatementView?.description?.content).to.equal('Safe statement');
        expect(solHandler.response.body.pdoc.knowledgeNodeIds).to.deep.equal(['node-1']);

        // 3. ProblemStatisticsHandler omits programmingStatement & private-1 node
        const statDoc = baseDoc();
        statDoc.reactions = {};
        const statHandler = makeHandler(ProblemStatisticsHandler, {
            _id: 99,
            hasPerm: () => true,
        });
        getResults = [statDoc];
        await statHandler._prepare('system', 7);
        await statHandler.get('system', 'time', 1, undefined, 1);
        expect(statHandler.response.body.pdoc).not.to.have.keys(
            'programmingStatement',
            'antiAiMarkers',
            'referenceSolution',
            'authorSelfCheck',
            'managedAuthoring',
        );
        expect(statHandler.response.body.pdoc.programmingStatementView?.description?.content).to.equal('Safe statement');
        expect(statHandler.response.body.pdoc.knowledgeNodeIds).to.deep.equal(['node-1']);
    });

    it('T03B-08: ProblemHackHandler.post rejects empty input and 0-byte uploaded file before limitRate/storage/record.add', async () => {
        for (const req of [{ files: {} }, { files: { file: { size: 0, filepath: '/tmp/empty' } } }]) {
            let rateLimitCalls = 0;
            const hack = makeHandler(ProblemHackHandler, {});
            hack.pdoc = { domainId: 'system', docId: 7 };
            hack.rdoc = { _id: 'target', lang: 'cpp', code: 'code' };
            hack.request = req;
            hack.limitRate = async () => {
                rateLimitCalls += 1;
            };
            const err = await captureFailure(() => hack.post('system', '', false, undefined));
            expect(err).to.be.instanceOf(GenericError);
            expect(err.message).to.equal('input');
            expect(rateLimitCalls).to.equal(0);
            expect(calls.storagePut).to.deep.equal([]);
            expect(calls.recordAdd).to.deep.equal([]);
        }
    });

    it('CB-08: rewriteStandaloneFiles skips content antiAiMarker remap when JSON response does not rewrite pdoc.content', async () => {
        const content = '![fig](file://a.png)\nHello';
        const markerOffset = content.indexOf('Hello');
        const problemDoc = {
            domainId: 'system',
            docId: 7,
            owner: 42,
            hidden: false,
            title: 'P7',
            tag: [],
            content,
            additional_file: [{ name: 'a.png' }],
            config: { type: 'default' },
        };

        // JSON response without pjax: pdoc.content keeps file://a.png so content marker offset must NOT shift
        const jsonHandler = makeHandler(ProblemDetailHandler, {});
        jsonHandler.request = { json: true, method: 'get', query: {} };
        getResults = [structuredClone(problemDoc)];
        await jsonHandler._prepare('system', 7);
        jsonHandler.response.body.antiAiMarkerView = {
            schemaVersion: 1,
            markers: [{ id: 'm1', path: 'content', offset: markerOffset, injectionText: 'x' }],
        };
        await jsonHandler.get('system', undefined, false);
        expect(jsonHandler.response.body.pdoc.content).to.equal(content);
        expect(jsonHandler.response.body.antiAiMarkerView.markers[0].offset).to.equal(markerOffset);

        // Non-JSON (or pjax=true) response: pdoc.content IS rewritten so content marker offset MUST shift
        const htmlHandler = makeHandler(ProblemDetailHandler, {});
        htmlHandler.request = { json: false, method: 'get', query: {} };
        getResults = [structuredClone(problemDoc)];
        await htmlHandler._prepare('system', 7);
        htmlHandler.response.body.antiAiMarkerView = {
            schemaVersion: 1,
            markers: [{ id: 'm1', path: 'content', offset: markerOffset, injectionText: 'x' }],
        };
        await htmlHandler.get('system', undefined, false);
        expect(htmlHandler.response.body.pdoc.content).to.include('./7/file/a.png');
        expect(htmlHandler.response.body.antiAiMarkerView.markers[0].offset).to.equal(
            htmlHandler.response.body.pdoc.content.indexOf('Hello'),
        );

        // Empty additional_file: skip all marker remaps
        const noFilesHandler = makeHandler(ProblemDetailHandler, {});
        noFilesHandler.request = { json: false, method: 'get', query: {} };
        getResults = [{ ...structuredClone(problemDoc), additional_file: [] }];
        await noFilesHandler._prepare('system', 7);
        noFilesHandler.response.body.antiAiMarkerView = {
            schemaVersion: 1,
            markers: [{ id: 'm1', path: 'content', offset: markerOffset, injectionText: 'x' }],
        };
        await noFilesHandler.get('system', undefined, false);
        expect(noFilesHandler.response.body.antiAiMarkerView.markers[0].offset).to.equal(markerOffset);
    });

    it('T02-C-05: ProblemEditHandler.get loads knowledgeMaps and mindmapOptions only once for dedicated structured problems', async () => {
        const origListMaps = managedAuthoringStub.listKnowledgeMapsForProblemSelection;
        const origListOptions = managedAuthoringStub.listKnowledgeMindmapOptions;
        let mapCalls = 0;
        let optionCalls = 0;
        managedAuthoringStub.listKnowledgeMapsForProblemSelection = async () => {
            mapCalls += 1;
            return origListMaps();
        };
        managedAuthoringStub.listKnowledgeMindmapOptions = async () => {
            optionCalls += 1;
            return origListOptions();
        };
        try {
            const handler = makeHandler(ProblemEditHandler, { canEditContent: true, canEditTags: true });
            handler.pdoc = {
                domainId: 'system',
                docId: 7,
                pid: 'P7',
                owner: 42,
                problemKind: 'blank',
                knowledgeMapId,
                knowledgeNodeIds: ['node-1'],
                data: [],
                additional_file: [],
                tag: [],
                content: '',
            };
            handler.canEditLoadedProblem = true;
            maintainableResults = [
                {
                    config: {
                        type: 'objective',
                        main: { answer: 'Case' },
                        answers: { main: ['Case', 100, { kind: 'blank' }] },
                    },
                },
            ];
            await handler.get();
            expect(mapCalls).to.equal(1);
            expect(optionCalls).to.equal(1);
        } finally {
            managedAuthoringStub.listKnowledgeMapsForProblemSelection = origListMaps;
            managedAuthoringStub.listKnowledgeMindmapOptions = origListOptions;
        }
    });

    it('T02-A-03: snapshots tag/metadata capabilities before deleting managedAuthoring so tag_contributor & statement_editor authorize cleanly', async () => {
        const origCanEditContent = problemStub.canEditProblemContent;
        const origCanEditTags = problemStub.canEditProblemTags;
        const origCanEditMetadata = problemStub.canEditProblemMetadata;
        // Mirror real problem-access.ts behavior where managed problems require pdoc.managedAuthoring
        problemStub.canEditProblemContent = (user: any, pdoc: any) =>
            Boolean(user.canEditContent && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));
        problemStub.canEditProblemTags = (user: any, pdoc: any) =>
            Boolean(user.canEditTags && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));
        problemStub.canEditProblemMetadata = (user: any, pdoc: any) =>
            Boolean(user.canEditMetadata && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));

        try {
            const managedDoc = () => ({
                domainId: 'system',
                docId: 7,
                pid: 'P7',
                owner: 1,
                hidden: true,
                title: 'Managed Problem',
                content: 'statement',
                config: '',
                data: [],
                additional_file: [],
                tag: [],
                authoringMode: 'managed',
                managedAuthoring: { workingTitle: 'Managed', metadataStatus: 'confirmed', selectedMindmapNodeIds: ['node-1'] },
            });

            // 1. tag_contributor: ProblemDetailHandler._prepare exposes canEditProblem while stripping managedAuthoring,
            //    and ProblemManageHandler.prepare still resolves capability 'tag' after _prepare deletes managedAuthoring
            const tagDetail = makeHandler(ProblemDetailHandler, {
                _id: 77,
                canEditTags: true,
                canEditMetadata: true,
            });
            getResults = [managedDoc()];
            await tagDetail._prepare('system', 7);
            expect(tagDetail.pdoc).not.to.have.property('managedAuthoring');
            expect(tagDetail.response.body.canEditProblem).to.equal(true);

            const tagManage = makeHandler(ProblemManageHandler, {
                _id: 77,
                canEditTags: true,
                canEditMetadata: true,
            });
            getResults = [managedDoc()];
            await tagManage._prepare('system', 7);
            expect(tagManage.pdoc).not.to.have.property('managedAuthoring');
            maintainableResults = [managedDoc()];
            await tagManage.prepare();
            expect(calls.getCapabilityAuthorized.at(-1)?.[3]).to.equal('tag');

            // 2. statement_editor: _prepare -> ProblemFilesHandler.get & post(additional_file)
            const stmtFilesGet = makeHandler(ProblemFilesHandler, {
                _id: 78,
                canEditContent: true,
            });
            getResults = [managedDoc()];
            await stmtFilesGet._prepare('system', 7);
            expect(stmtFilesGet.pdoc).not.to.have.property('managedAuthoring');
            maintainableResults = [managedDoc()];
            await stmtFilesGet.get({}, ['additional_file'], false);
            expect(stmtFilesGet.response.body.problemAuthoringCapabilities.canEditContent).to.equal(true);

            const stmtFilesPost = makeHandler(ProblemFilesHandler, {
                _id: 78,
                canEditContent: true,
            });
            getResults = [managedDoc()];
            await stmtFilesPost._prepare('system', 7);
            stmtFilesPost.args = { operation: 'upload_file' };
            stmtFilesPost.request = { body: { operation: 'upload_file', type: 'additional_file', filename: 'fig.png' } };
            maintainableResults = [managedDoc()];
            await stmtFilesPost.post();
            expect(stmtFilesPost.canEditLoadedProblem).to.equal(true);
        } finally {
            problemStub.canEditProblemContent = origCanEditContent;
            problemStub.canEditProblemTags = origCanEditTags;
            problemStub.canEditProblemMetadata = origCanEditMetadata;
        }
    });

    it('CR-O1-02: reloads full managedAuthoring so isProgrammingMetadataOnly edits preserve pendingTrainingPlacement', async () => {
        const origCanEditContent = problemStub.canEditProblemContent;
        const origCanEditTags = problemStub.canEditProblemTags;
        const origCanEditMetadata = problemStub.canEditProblemMetadata;
        const origEditAuthorized = problemStub.editAuthorized;
        problemStub.canEditProblemContent = (user: any, pdoc: any) =>
            Boolean(user.canEditContent && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));
        problemStub.canEditProblemTags = (user: any, pdoc: any) =>
            Boolean(user.canEditTags && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));
        problemStub.canEditProblemMetadata = (user: any, pdoc: any) =>
            Boolean(user.canEditMetadata && (pdoc.authoringMode !== 'managed' || pdoc.managedAuthoring));

        try {
            const pendingTrainingPlacement = {
                trainingId: 'training-1',
                chapterId: 3,
                assignedBy: 1,
                assignedAt: new Date('2026-01-01T00:00:00.000Z'),
            };
            const truncatedWorkspaceDoc = () => ({
                domainId: 'system',
                docId: 7,
                pid: 'P7',
                owner: 1,
                hidden: true,
                title: '待审核 · Working title',
                content: 'statement',
                config: '',
                data: [],
                additional_file: [],
                tag: [],
                problemKind: 'programming',
                authoringMode: 'managed',
                structureRevision: 2,
                managedAuthoring: {
                    metadataStatus: 'draft' as const,
                    workingTitle: 'Working title',
                    selectedMindmapNodeIds: ['node-1'],
                },
            });
            const fullDbDoc = () => ({
                ...truncatedWorkspaceDoc(),
                managedAuthoring: {
                    ...truncatedWorkspaceDoc().managedAuthoring,
                    pendingTrainingPlacement,
                },
            });

            problemStub.editAuthorized = async (...args: any[]) => {
                const patch = (args[2] || {}) as Record<string, any>;
                const guard = managedProblemPatchCapability(fullDbDoc() as any, patch, {});
                expect(guard.immutableFields, `immutable managed fields: ${guard.immutableFields.join(', ')}`).to.deep.equal([]);
                expect(guard.capability).to.equal('metadata');
                return origEditAuthorized.apply(problemStub, args);
            };

            // 1. Metadata-capable collaborator updates working title under isProgrammingMetadataOnly
            const metaHandler = makeHandler(ProblemEditHandler, {
                _id: 77,
                canEditMetadata: true,
                canEditTags: true,
                canEditContent: false,
                canEditData: false,
            });
            getResults = [fullDbDoc()];
            await metaHandler._prepare('system', 7);
            maintainableResults = [truncatedWorkspaceDoc(), fullDbDoc()];
            await metaHandler.prepare();
            expect(metaHandler.canEditLoadedProblem).to.equal(false);
            expect(metaHandler.pdoc.managedAuthoring.pendingTrainingPlacement).to.equal(undefined);

            metaHandler.request.body = { title: 'Updated working title', expectedStructureRevision: '2' };
            await metaHandler.post('forged', 'P7', 'Updated working title', undefined, undefined, false, [], undefined, [], undefined, undefined, 2);

            expect(calls.getCapabilityAuthorized).to.have.lengthOf(2);
            expect(calls.getCapabilityAuthorized[1]).to.deep.equal(['system', 7, metaHandler.user, 'metadata', ['managedAuthoring'], false]);
            expect(calls.edit[0][2]).to.deep.equal({
                title: '待审核 · Updated working title',
                managedAuthoring: {
                    metadataStatus: 'draft',
                    workingTitle: 'Updated working title',
                    selectedMindmapNodeIds: ['node-1'],
                    pendingTrainingPlacement,
                },
            });
            expect(calls.edit[0][5]).to.deep.equal({ expectedStructureRevision: 2 });
            expect(metaHandler.response.body).to.deep.equal({ ok: true, pid: 'P7', problemKind: 'programming' });

            // 2. Tag-only collaborator updates knowledgeNodeIds under isProgrammingMetadataOnly
            calls.edit.length = 0;
            calls.getCapabilityAuthorized.length = 0;
            const tagHandler = makeHandler(ProblemEditHandler, {
                _id: 78,
                canEditTags: true,
                canEditMetadata: false,
                canEditContent: false,
                canEditData: false,
            });
            getResults = [fullDbDoc()];
            await tagHandler._prepare('system', 7);
            maintainableResults = [truncatedWorkspaceDoc(), fullDbDoc()];
            await tagHandler.prepare();

            tagHandler.request.body = { knowledgeNodeIds: 'node-2', expectedStructureRevision: '2' };
            await tagHandler.post('forged', 'P7', undefined, undefined, undefined, false, [], undefined, ['node-2'], undefined, undefined, 2);

            expect(calls.getCapabilityAuthorized).to.have.lengthOf(2);
            expect(calls.getCapabilityAuthorized[1]).to.deep.equal(['system', 7, tagHandler.user, 'tag', ['managedAuthoring'], false]);
            expect(calls.edit[0][2]).to.deep.equal({
                managedAuthoring: {
                    metadataStatus: 'draft',
                    workingTitle: 'Working title',
                    selectedMindmapNodeIds: ['node-2'],
                    pendingTrainingPlacement,
                },
            });
            expect(tagHandler.response.body).to.deep.equal({ ok: true, pid: 'P7', problemKind: 'programming' });
        } finally {
            problemStub.canEditProblemContent = origCanEditContent;
            problemStub.canEditProblemTags = origCanEditTags;
            problemStub.canEditProblemMetadata = origCanEditMetadata;
            problemStub.editAuthorized = origEditAuthorized;
        }
    });

    it('T02-C-03: passes includeManagedContainers:false & preserveLoadedManagedContainers:true in bank/review/namespace/random/mine handlers', async () => {
        getMultiResults = [[], [], [], []];
        await makeHandler(ProblemMainHandler, { canBrowse: true, scope: {} }).get('system', 1, '', 20, false, false);
        await makeHandler(ProblemReviewHandler, { canBrowse: true, admin: true, scope: {} }).get('system', 1, '', 20, 'all');
        const ns = makeHandler(ProblemPidNamespaceHandler, { admin: true });
        await ns.postSetMember('system', 'builtin:self', 0, 77, 'author', false);
        await makeHandler(ProblemRandomHandler, { canBrowse: true, scope: {} }).get('system', '');
        await makeHandler(ProblemMineHandler, { canBrowse: true, scope: {} }).get('system', 1);

        expect(calls.refresh).to.have.lengthOf(5);
        for (const call of calls.refresh) {
            expect(call.options).to.deep.equal({
                includeManagedContainers: false,
                preserveLoadedManagedContainers: true,
            });
        }
    });

    it('T02-A-04: rejects virtual accounts in ProblemPidNamespaceHandler.postSetMember and ProblemCreateProgrammingHandler.post', async () => {
        const virtualUid = 9001;
        virtualUserIds.add(virtualUid);

        const nsHandler = makeHandler(ProblemPidNamespaceHandler, { admin: true });
        const nsErr = await captureFailure(() => nsHandler.postSetMember('system', 'builtin:self', 0, virtualUid, 'author', false));
        expect(nsErr).to.be.instanceOf(GenericError);
        expect(nsErr.message).to.equal('targetUid');
        expect(calls.pidNamespaceMembers).to.deep.equal([]);

        const createHandler = makeHandler(ProblemCreateProgrammingHandler, { admin: true });
        createHandler.request.body = {
            title: 'Managed',
            managed: 'true',
            template: 'self',
            pidNamespaceId: 'builtin:self',
            year: '2026',
            difficulty: '2',
            knowledgeMapId,
            mindmapNodeIds: 'node-1',
            authorUid: String(virtualUid),
        };
        const createErr = await captureFailure(() =>
            createHandler.post(
                'system',
                'Managed',
                undefined,
                '',
                false,
                2,
                [],
                true,
                'self',
                'builtin:self',
                2026,
                '',
                '',
                0,
                knowledgeMapId,
                ['node-1'],
                '',
                '',
                virtualUid,
            ),
        );
        expect(createErr).to.be.instanceOf(GenericError);
        expect(createErr.message).to.equal('authorUid');
        expect(calls.add).to.deep.equal([]);
    });

    it('F-OP2: applies issuedProblemOrder on post-contest practice GET submit navigation and skips GET bootstrap on POST submit', async (t) => {
        const tid = new ObjectId();
        const startAt = new Date(Date.now() - 90_000);
        const beginAt = new Date(Date.now() - 120_000);
        const endAt = new Date(Date.now() - 60_000);
        const origIsDone = emptyModel.isDone;
        const origContestOngoing = contestOngoing;
        let collStatusLookups = 0;

        emptyModel.isDone = () => true;
        contestOngoing = false;
        t.mock.method(Module, '_load', (request: string, parent: NodeModule, isMain: boolean) => {
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30,
                    collStatus: {
                        async findOne() {
                            collStatusLookups += 1;
                            return { issuedPaperPids: [8, 7], issuedStatements: { 7: '{}', 8: '{}' } };
                        },
                    },
                };
            }
            return originalLoad.call(Module, request, parent, isMain);
        });

        try {
            const makePracticeDoc = () => ({
                domainId: 'system',
                docId: 7,
                pid: 'P7',
                owner: 99,
                title: 'Practice Problem',
                content: 'statement body',
                config: { type: 'default' },
                data: [],
                additional_file: [],
            });
            const makeContestDoc = () => ({
                domainId: 'system',
                docId: tid,
                owner: 99,
                pids: [7, 8],
                rule: 'oi',
                beginAt,
                endAt,
                postExamBufferMinutes: 0,
            });
            const studentUser = {
                _id: 42,
                hasPerm: (perm: bigint) => perm === PERM.PERM_SUBMIT_PROBLEM,
            };

            // 1. ProblemDetailHandler GET remaps navigation pids to issued order
            const detail = makeHandler(ProblemDetailHandler, studentUser);
            detail.tdoc = makeContestDoc();
            detail.tsdoc = { attend: 1, startAt };
            detail.request = { method: 'get', json: false, query: { tid: String(tid) } };
            getResults = [makePracticeDoc()];
            await detail._prepare('system', 7, tid);
            expect(detail.response.body.postContestPracticeActive).to.equal(true);
            expect(detail.response.body.tdoc.pids).to.deep.equal([8, 7]);
            expect(collStatusLookups).to.equal(1);

            // 2. ProblemSubmitHandler GET also remaps navigation pids to issued order
            const submitGet = makeHandler(ProblemSubmitHandler, studentUser);
            submitGet.tdoc = makeContestDoc();
            submitGet.tsdoc = { attend: 1, startAt };
            submitGet.request = { method: 'get', json: false, query: { tid: String(tid) } };
            getResults = [makePracticeDoc()];
            await submitGet._prepare('system', 7, tid);
            expect(submitGet.response.body.tdoc.pids).to.deep.equal([8, 7]);
            expect(collStatusLookups).to.equal(2);

            // 3. ProblemSubmitHandler POST skips GET workspace bootstrap/navigation side effects
            const submitPost = makeHandler(ProblemSubmitHandler, studentUser);
            submitPost.tdoc = makeContestDoc();
            submitPost.tsdoc = { attend: 1, startAt };
            submitPost.request = { method: 'post', json: false, query: { tid: String(tid) } };
            getResults = [makePracticeDoc()];
            await submitPost._prepare('system', 7, tid);
            expect(submitPost.response.body).to.deep.equal({});
            expect(submitPost.UiContext.extraTitleContent).to.equal(undefined);
            expect(collStatusLookups).to.equal(2);
        } finally {
            emptyModel.isDone = origIsDone;
            contestOngoing = origContestOngoing;
        }
    });
});
