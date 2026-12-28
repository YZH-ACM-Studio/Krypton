import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PERM, PRIV } from '@hydrooj/common/permission';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { PermissionError, ProblemStructureConflictError, ValidationError } from '../src/error';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

const DOMAIN = 'system';
const TYPE_PROBLEM = 10;

interface StoredProblem {
    _id: ObjectId;
    domainId: string;
    docType: number;
    docId: number;
    pid: string;
    owner: number;
    maintainer: number[];
    title: string;
    content: string;
    tag: string[];
    hidden: boolean;
    authoringMode?: 'managed';
    pidNamespaceId?: string;
    sourceMeta?: { template: string; year?: number };
    managedAuthoring?: { metadataStatus: 'draft' | 'confirmed'; authorUids?: number[] };
    structureRevision?: number;
    archivedAt?: Date;
    virtualAttributionId?: ObjectId;
    aclWriteClaim?: Record<string, unknown>;
}

interface AttrRecord {
    id: string;
    name: string;
    active: boolean;
    revision: number;
}

let storedProblem: StoredProblem;
let attrCatalog = new Map<string, AttrRecord>();
let oplogRows: Record<string, unknown>[] = [];
let busEvents: Array<{ event: string; args: unknown[] }> = [];
let refreshAclHook: ((user: any, domainId: string) => void) | null = null;
let findOneAndUpdateCalls: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];

function getByPath(doc: Record<string, unknown>, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    return key.split('.').reduce<unknown>((cur, part) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined), doc);
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and' && Array.isArray(expected)) {
            if (!expected.every((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
            continue;
        }
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
            continue;
        }
        const actual = getByPath(doc, key);
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            const expr = expected as Record<string, unknown>;
            if ('$exists' in expr) {
                if (Boolean(expr.$exists) !== (actual !== undefined)) return false;
            }
            if ('$eq' in expr) {
                const eqVal = expr.$eq;
                const same = eqVal instanceof ObjectId && actual instanceof ObjectId ? actual.equals(eqVal) : actual === eqVal;
                if (!same) return false;
            }
            if ('$ne' in expr) {
                const neVal = expr.$ne;
                const same = neVal instanceof ObjectId && actual instanceof ObjectId ? actual.equals(neVal) : actual === neVal;
                if (same) return false;
            }
            if ('$in' in expr && Array.isArray(expr.$in)) {
                const matched = expr.$in.some((item) => {
                    if (item === null && actual === undefined) return true;
                    return item instanceof ObjectId && actual instanceof ObjectId ? actual.equals(item) : actual === item;
                });
                if (!matched) return false;
            }
            if ('$nin' in expr && Array.isArray(expr.$nin)) {
                const matched = expr.$nin.some((item) =>
                    item instanceof ObjectId && actual instanceof ObjectId ? actual.equals(item) : actual === item,
                );
                if (matched) return false;
            }
            continue;
        }
        if (Array.isArray(actual)) {
            if (!actual.includes(expected)) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): void {
    const $set = update.$set as Record<string, unknown> | undefined;
    if ($set) {
        for (const [key, val] of Object.entries($set)) {
            doc[key] = val;
        }
    }
    const $inc = update.$inc as Record<string, number> | undefined;
    if ($inc) {
        for (const [key, delta] of Object.entries($inc)) {
            doc[key] = Number(doc[key] || 0) + delta;
        }
    }
    const $unset = update.$unset as Record<string, unknown> | undefined;
    if ($unset) {
        for (const key of Object.keys($unset)) {
            delete doc[key];
        }
    }
}

class FakeUser {
    _id: number;
    role: string;
    _problemAclDomainId = DOMAIN;
    _problemAclLoaded = true;
    _pidNamespaceAclDomainId = DOMAIN;
    _pidNamespaceAclLoaded = true;
    _permitPids = new Set<number>();
    _authoredPids = new Set<number>();
    _maintainedPids = new Set<number>();
    _dataContributionPids = new Set<number>();
    _tagContributionPids = new Set<number>();
    _aclFencedPids = new Set<number>();
    _ownsLegacyProblems = false;
    _managedContainerPids = new Set<number>();
    _pidNamespaceAuthorIds = new Set<string>();
    _pidNamespaceManagerIds = new Set<string>();
    _pidNamespaceEditAllIds = new Set<string>();
    private readonly admin: boolean;
    private readonly perms: Set<bigint>;

    constructor(uid: number, options: {
        admin?: boolean;
        perms?: bigint[];
        authoredPids?: number[];
        maintainedPids?: number[];
        dataContributionPids?: number[];
        tagContributionPids?: number[];
        editAllNamespaces?: string[];
    } = {}) {
        this._id = uid;
        this.role = options.admin ? 'root' : 'default';
        this.admin = Boolean(options.admin);
        this.perms = new Set(options.perms || []);
        for (const pid of options.authoredPids || []) this._authoredPids.add(pid);
        for (const pid of options.maintainedPids || []) this._maintainedPids.add(pid);
        for (const pid of options.dataContributionPids || []) this._dataContributionPids.add(pid);
        for (const pid of options.tagContributionPids || []) this._tagContributionPids.add(pid);
        for (const ns of options.editAllNamespaces || []) this._pidNamespaceEditAllIds.add(ns);
    }

    hasPriv(...privs: number[]): boolean {
        return privs.some((priv) => priv === PRIV.PRIV_USER_PROFILE || (this.admin && priv === PRIV.PRIV_EDIT_SYSTEM));
    }

    hasPerm(...perms: bigint[]): boolean {
        return perms.some((perm) => this.admin || this.perms.has(perm));
    }

    own(doc: { owner: number; maintainer?: number[] }): boolean {
        return doc.owner === this._id || (doc.maintainer || []).includes(this._id);
    }
}

const fakeDocColl = {
    find() {
        return {
            project() {
                return { toArray: async () => [] };
            },
            toArray: async () => [],
        };
    },
    async findOne(filter: Record<string, unknown>) {
        if (!matchesFilter(storedProblem as unknown as Record<string, unknown>, filter)) return null;
        return { ...storedProblem };
    },
    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
        findOneAndUpdateCalls.push({ filter: { ...filter }, update: { ...update } });
        if (!matchesFilter(storedProblem as unknown as Record<string, unknown>, filter)) return null;
        applyUpdate(storedProblem as unknown as Record<string, unknown>, update);
        return { ...storedProblem };
    },
    async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
        if (!matchesFilter(storedProblem as unknown as Record<string, unknown>, filter)) return { matchedCount: 0, modifiedCount: 0 };
        applyUpdate(storedProblem as unknown as Record<string, unknown>, update);
        return { matchedCount: 1, modifiedCount: 1 };
    },
    createIndex: async () => 'ok',
};

const savedHydro = (global as any).Hydro;
const savedCache = new Map<string, NodeModule | undefined>();

function stubModule(resolvedPath: string, exportsValue: unknown) {
    if (!savedCache.has(resolvedPath)) savedCache.set(resolvedPath, requireFromTest.cache[resolvedPath]);
    requireFromTest.cache[resolvedPath] = {
        id: resolvedPath,
        filename: resolvedPath,
        loaded: true,
        exports: exportsValue,
    } as NodeModule;
}

let aclStateByUid = new Map<number, {
    permitPids: Set<number>;
    authoredPids: Set<number>;
    maintainedPids: Set<number>;
    dataContributionPids: Set<number>;
    tagContributionPids: Set<number>;
    fencedPids: Set<number>;
    ownsLegacyProblems: boolean;
}>();

function registerUserAcl(user: FakeUser) {
    aclStateByUid.set(user._id, {
        permitPids: new Set(user._permitPids),
        authoredPids: new Set(user._authoredPids),
        maintainedPids: new Set(user._maintainedPids),
        dataContributionPids: new Set(user._dataContributionPids),
        tagContributionPids: new Set(user._tagContributionPids),
        fencedPids: new Set(user._aclFencedPids),
        ownsLegacyProblems: user._ownsLegacyProblems,
    });
    return user;
}

(global as any).Hydro = {
    ...(savedHydro || {}),
    model: {
        ...(savedHydro?.model || {}),
        permits: {
            prepareProblemWriteClaim: async () => undefined,
            loadAclForUser: async (_domainId: string, uid: number) => {
                refreshAclHook?.({ _id: uid }, _domainId);
                const snapshot = aclStateByUid.get(uid);
                return snapshot || {
                    permitPids: new Set<number>(),
                    authoredPids: new Set<number>(),
                    maintainedPids: new Set<number>(),
                    dataContributionPids: new Set<number>(),
                    tagContributionPids: new Set<number>(),
                    fencedPids: new Set<number>(),
                    ownsLegacyProblems: false,
                };
            },
        },
        pidNamespaces: {
            loadAclForUser: async () => ({
                authorNamespaceIds: new Set<string>(),
                managerNamespaceIds: new Set<string>(),
                editAllNamespaceIds: new Set<string>(),
            }),
        },
        problemShareGrant: {
            loadActiveGrantedPidsForUser: async () => new Set<number>(),
        },
    },
    ui: { ...(savedHydro?.ui || {}) },
    script: { ...(savedHydro?.script || {}) },
    error: { ...(savedHydro?.error || {}) },
    locales: { ...(savedHydro?.locales || {}) },
};

const dbPath = requireFromTest.resolve('../src/service/db');
const sourceTemplatePath = requireFromTest.resolve('../src/model/problem-source-template');
const pidNamespacePath = requireFromTest.resolve('../src/model/problem-pid-namespace');
const managedAuthoringPath = requireFromTest.resolve('../src/model/managed-problem-authoring');
const domainPath = requireFromTest.resolve('../src/model/domain');
const storagePath = requireFromTest.resolve('../src/model/storage');
const userPath = requireFromTest.resolve('../src/model/user');
const documentPath = requireFromTest.resolve('../src/model/document');
const oplogPath = requireFromTest.resolve('../src/model/oplog');
const busPath = requireFromTest.resolve('../src/service/bus');
const virtualAttrPath = requireFromTest.resolve('../src/model/virtual-attribution');
const problemPath = requireFromTest.resolve('../src/model/problem');

stubModule(dbPath, {
    __esModule: true,
    default: {
        collection: () => ({
            createIndex: async () => 'ok',
            findOne: async () => null,
            find: () => ({ toArray: async () => [] }),
        }),
    },
});
stubModule(sourceTemplatePath, {
    __esModule: true,
    getManagedSourceTemplate: async () => null,
    listManagedSourceTemplates: async () => [],
});
stubModule(pidNamespacePath, {
    __esModule: true,
    DEFAULT_PID_NAMESPACE_ID: 'builtin:self',
    async loadPidNamespaceAclForUser() {
        return {
            authorNamespaceIds: new Set<string>(),
            managerNamespaceIds: new Set<string>(),
            editAllNamespaceIds: new Set<string>(),
        };
    },
    pidNamespaceCapabilityForProblem(user: any, pdoc: any, capability: string) {
        if (user._pidNamespaceEditAllIds?.has(pdoc.pidNamespaceId ?? '') && ['content', 'metadata', 'data', 'tag'].includes(capability)) {
            return 'editAll';
        }
        return null;
    },
    withPidNamespaceBoundary: async (_d: string, _n: string, work: () => Promise<unknown>) => work(),
    ensurePidNamespaceIndexes: async () => undefined,
    reservePidForNamespace: async () => 'P5001',
    withLivePidNamespaceGrant: async (_i: unknown, work: () => Promise<unknown>) => work(),
    refreshUserPidNamespaceAcl: async () => undefined,
});
stubModule(managedAuthoringPath, {
    __esModule: true,
    canonicalizeManagedDraftMindmapPatch: async () => null,
    ensureManagedProblemAuthoringIndexes: async () => undefined,
    listKnowledgeMapsForProblemSelection: async () => [],
    materializeKnowledgeMindmapTags: async () => ({ mapId: '', nodeIds: [], tags: [] }),
});
stubModule(domainPath, { __esModule: true, default: { get: async () => ({ _id: DOMAIN }) } });
stubModule(storagePath, { __esModule: true, default: {} });
stubModule(userPath, { __esModule: true, default: {} });
stubModule(documentPath, {
    __esModule: true,
    TYPE_PROBLEM,
    coll: fakeDocColl,
    async get(domainId: string, docType: number, docId: number) {
        if (storedProblem.domainId !== domainId || storedProblem.docType !== docType || storedProblem.docId !== docId) return null;
        return { ...storedProblem };
    },
});
stubModule(oplogPath, {
    __esModule: true,
    add: async (row: Record<string, unknown>) => {
        oplogRows.push({ ...row });
        return new ObjectId();
    },
});
stubModule(busPath, {
    __esModule: true,
    default: {
        on() {},
        emit(event: string, ...args: unknown[]) {
            busEvents.push({ event, args });
        },
        parallel: async () => undefined,
    },
    parallelAllSettled: async (items: unknown[]) => items,
});
stubModule(virtualAttrPath, {
    __esModule: true,
    parseVirtualAttributionId(raw: unknown, field = 'virtualAttributionId') {
        if (raw === undefined || raw === null) return null;
        if (typeof raw !== 'string') throw new ValidationError(field);
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (!ObjectId.isValid(trimmed)) throw new ValidationError(field);
        return new ObjectId(trimmed);
    },
    async getVirtualAttributionById(raw: unknown) {
        const hex = raw instanceof ObjectId ? raw.toHexString() : typeof raw === 'string' ? raw.trim() : '';
        return attrCatalog.get(hex) || null;
    },
    async requireAssignableVirtualAttribution(raw: unknown) {
        const hex = raw instanceof ObjectId ? raw.toHexString() : typeof raw === 'string' ? raw.trim() : '';
        const found = attrCatalog.get(hex);
        if (!found) throw new ValidationError('virtualAttributionId');
        if (!found.active) throw new ValidationError('virtualAttributionId');
        return found;
    },
    toVirtualAttributionDisplay(item: AttrRecord) {
        return { id: item.id, name: item.name, active: item.active };
    },
});

if (!savedCache.has(problemPath)) savedCache.set(problemPath, requireFromTest.cache[problemPath]);
delete requireFromTest.cache[problemPath];
const ProblemModel = (requireFromTest(problemPath) as { default: typeof import('../src/model/problem').default }).default;

after(() => {
    for (const [key, previous] of savedCache.entries()) {
        if (previous) requireFromTest.cache[key] = previous;
        else delete requireFromTest.cache[key];
    }
    if (savedHydro === undefined) delete (global as any).Hydro;
    else (global as any).Hydro = savedHydro;
});

async function captureError(fn: () => Promise<unknown>): Promise<Error | null> {
    try {
        await fn();
        return null;
    } catch (error) {
        return error as Error;
    }
}

describe('MAP.2 ProblemModel virtual attribution permission & atomic CAS write (A71-A73 / X10)', () => {
    const activeAttrId = new ObjectId('67b000000000000000000001');
    const disabledAttrId = new ObjectId('67b000000000000000000002');
    const missingAttrId = new ObjectId('67b000000000000000000099');

    beforeEach(() => {
        oplogRows = [];
        busEvents = [];
        refreshAclHook = null;
        findOneAndUpdateCalls = [];
        aclStateByUid = new Map();
        attrCatalog = new Map([
            [activeAttrId.toHexString(), { id: activeAttrId.toHexString(), name: '计算机学院教研室', active: true, revision: 1 }],
            [disabledAttrId.toHexString(), { id: disabledAttrId.toHexString(), name: '已停用教研组', active: false, revision: 2 }],
        ]);
        storedProblem = {
            _id: new ObjectId(),
            domainId: DOMAIN,
            docType: TYPE_PROBLEM,
            docId: 501,
            pid: 'P5001',
            owner: 42,
            maintainer: [43],
            title: '原始题目标题',
            content: '原始题面内容',
            tag: ['模拟'],
            hidden: true,
            pidNamespaceId: 'builtin:self',
            sourceMeta: { template: 'self', year: 2026 },
            structureRevision: 3,
        };
    });

    it('gates canEditProblemVirtualAttribution to real metadata maintainers while excluding tag-only & data-only contributors', () => {
        const admin = new FakeUser(2, { admin: true });
        const adminWithTagContribution = new FakeUser(2, { admin: true, tagContributionPids: [501] });
        const owner = new FakeUser(42);
        const maintainer = new FakeUser(43, { maintainedPids: [501] });
        const tagOnly = new FakeUser(50, { tagContributionPids: [501] });
        const dataOnly = new FakeUser(51, { dataContributionPids: [501] });
        const stranger = new FakeUser(99, { perms: [PERM.PERM_CREATE_PROBLEM] });

        expect(ProblemModel.canEditProblemVirtualAttribution(admin as any, storedProblem as any)).to.equal(true);
        // Prototype method hasPriv MUST survive when user also has _tagContributionPids
        expect(ProblemModel.canEditProblemVirtualAttribution(adminWithTagContribution as any, storedProblem as any)).to.equal(true);
        expect(ProblemModel.canEditProblemVirtualAttribution(owner as any, storedProblem as any)).to.equal(true);
        expect(ProblemModel.canEditProblemVirtualAttribution(maintainer as any, storedProblem as any)).to.equal(true);
        expect(ProblemModel.canEditProblemVirtualAttribution(tagOnly as any, storedProblem as any)).to.equal(false);
        expect(ProblemModel.canEditProblemVirtualAttribution(dataOnly as any, storedProblem as any)).to.equal(false);
        expect(ProblemModel.canEditProblemVirtualAttribution(stranger as any, storedProblem as any)).to.equal(false);
    });

    it('attaches and clears virtualAttributionId atomically inside write claim without mutating ownership or metadata', async () => {
        const owner = new FakeUser(42);
        const attached = await ProblemModel.setVirtualAttribution({
            domainId: DOMAIN,
            pid: 501,
            user: owner as any,
            virtualAttributionId: activeAttrId.toHexString(),
            expectedVirtualAttributionId: '',
            expectedStructureRevision: 3,
        });

        expect(attached.virtualAttribution).to.deep.equal({
            id: activeAttrId.toHexString(),
            name: '计算机学院教研室',
            active: true,
        });
        expect(storedProblem.virtualAttributionId?.equals(activeAttrId)).to.equal(true);
        // Ownership, maintainer, namespace, sourceMeta, tags, title, content, hidden remain untouched!
        expect(storedProblem.owner).to.equal(42);
        expect(storedProblem.maintainer).to.deep.equal([43]);
        expect(storedProblem.pidNamespaceId).to.equal('builtin:self');
        expect(storedProblem.sourceMeta).to.deep.equal({ template: 'self', year: 2026 });
        expect(storedProblem.tag).to.deep.equal(['模拟']);
        expect(storedProblem.title).to.equal('原始题目标题');
        expect(storedProblem.content).to.equal('原始题面内容');
        expect(storedProblem.hidden).to.equal(true);
        // Write claim cleared after commit
        expect(storedProblem.aclWriteClaim).to.equal(undefined);
        // Oplog logs real operator
        const log = oplogRows.at(-1);
        expect(log?.type).to.equal('problem.virtual-attribution.set');
        expect(log?.operator).to.equal(42);
        expect(log?.before).to.equal(null);
        expect(log?.after).to.equal(activeAttrId.toHexString());
        expect(busEvents.some((e) => e.event === 'problem/edit')).to.equal(true);

        // Stale expectedVirtualAttributionId fails closed
        const staleAttrErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: owner as any,
                virtualAttributionId: '',
                expectedVirtualAttributionId: '',
            }),
        );
        expect(staleAttrErr).to.be.instanceOf(ValidationError);

        // Stale expectedStructureRevision fails closed
        const staleRevErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: owner as any,
                virtualAttributionId: '',
                expectedStructureRevision: 2,
            }),
        );
        expect(staleRevErr).to.be.instanceOf(ProblemStructureConflictError);

        // Clear back to unattributed succeeds
        const cleared = await ProblemModel.setVirtualAttribution({
            domainId: DOMAIN,
            pid: 501,
            user: owner as any,
            virtualAttributionId: '',
            expectedVirtualAttributionId: activeAttrId.toHexString(),
        });
        expect(cleared.virtualAttribution).to.equal(null);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);
    });

    it('rejects disabled/missing attribution on new attach, allows keeping/clearing existing disabled, rejects archived & tag-only & revoked users', async () => {
        const owner = new FakeUser(42);

        // Disabled attribution rejected on new attach
        const disabledErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: owner as any,
                virtualAttributionId: disabledAttrId.toHexString(),
            }),
        );
        expect(disabledErr).to.be.instanceOf(ValidationError);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);

        // Missing attribution rejected
        const missingErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: owner as any,
                virtualAttributionId: missingAttrId.toHexString(),
            }),
        );
        expect(missingErr).to.be.instanceOf(ValidationError);

        // Existing disabled attribution can be kept (no-op) or cleared to empty
        storedProblem.virtualAttributionId = disabledAttrId;
        const kept = await ProblemModel.setVirtualAttribution({
            domainId: DOMAIN,
            pid: 501,
            user: owner as any,
            virtualAttributionId: disabledAttrId.toHexString(),
        });
        expect(kept.virtualAttribution).to.deep.equal({
            id: disabledAttrId.toHexString(),
            name: '已停用教研组',
            active: false,
        });
        const cleared = await ProblemModel.setVirtualAttribution({
            domainId: DOMAIN,
            pid: 501,
            user: owner as any,
            virtualAttributionId: '',
        });
        expect(cleared.virtualAttribution).to.equal(null);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);

        // Tag-only contributor rejected inside write claim and leaves claim cleanly released
        const tagOnly = registerUserAcl(new FakeUser(50, { tagContributionPids: [501] }));
        const tagOnlyErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: tagOnly as any,
                virtualAttributionId: activeAttrId.toHexString(),
            }),
        );
        expect(tagOnlyErr).to.be.instanceOf(PermissionError);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);
        expect(storedProblem.aclWriteClaim).to.equal(undefined);

        // Live ACL revocation takes effect before write
        const maintainer = registerUserAcl(new FakeUser(43, { maintainedPids: [501] }));
        refreshAclHook = () => {
            aclStateByUid.get(43)?.maintainedPids.delete(501);
        };
        const revokedErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: maintainer as any,
                virtualAttributionId: activeAttrId.toHexString(),
            }),
        );
        expect(revokedErr).to.be.instanceOf(PermissionError);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);
        refreshAclHook = null;

        // Archived problem rejected
        storedProblem.archivedAt = new Date();
        const archivedErr = await captureError(() =>
            ProblemModel.setVirtualAttribution({
                domainId: DOMAIN,
                pid: 501,
                user: owner as any,
                virtualAttributionId: activeAttrId.toHexString(),
            }),
        );
        expect(archivedErr).to.be.instanceOf(ValidationError);
        expect(storedProblem.virtualAttributionId).to.equal(undefined);
    });
});
