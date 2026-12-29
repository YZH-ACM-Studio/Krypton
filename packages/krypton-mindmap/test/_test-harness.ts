import { createRequire } from 'node:module';
import type { ObjectId as MongoObjectId } from 'mongodb';

const Module = require('node:module');
const framework = require('../../../framework/framework');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
export const { ObjectId } = requireFromFramework('mongodb') as { ObjectId: typeof MongoObjectId };

export type MindmapObjectId = MongoObjectId;

export const PRIV_EDIT_SYSTEM = 1;
export const PRIV_MANAGE_PUBLIC_MINDMAP = 1 << 26;
export const PERM_CREATE_PROBLEM = 1n << 4n;
export const PERM_VIEW_PROBLEM = 1n << 7n;
export const PERM_VIEW_PROBLEM_BANK = 1n << 74n;
export const PERM_CREATE_COURSE = 1n << 78n;
export const PERM_EDIT_COURSE = 1n << 79n;

export class PrivilegeError extends framework.ForbiddenError {
    name = 'PrivilegeError';
}

export class PermissionError extends framework.ForbiddenError {
    name = 'PermissionError';
}

function isId(value: unknown): value is MindmapObjectId {
    return value instanceof ObjectId;
}

function sameVal(left: unknown, right: unknown): boolean {
    if (isId(left) && isId(right)) return left.equals(right);
    if (isId(left) && typeof right === 'string') return left.toHexString() === right;
    if (typeof left === 'string' && isId(right)) return left === right.toHexString();
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    return left === right;
}

function isOp(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !isId(value) && !(value instanceof RegExp);
}

function getField(doc: Record<string, unknown>, key: string): unknown {
    if (!key.includes('.')) return doc[key];
    let current: unknown = doc;
    for (const part of key.split('.')) {
        if (!current || typeof current !== 'object') return undefined;
        current = (current as Record<string, unknown>)[part];
    }
    return current;
}

function setField(doc: Record<string, unknown>, key: string, value: unknown): void {
    if (!key.includes('.')) {
        doc[key] = value;
        return;
    }
    const parts = key.split('.');
    let current = doc;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const part = parts[i];
        if (!current[part] || typeof current[part] !== 'object') current[part] = {};
        current = current[part] as Record<string, unknown>;
    }
    current[parts[parts.length - 1]] = value;
}

function unsetField(doc: Record<string, unknown>, key: string): void {
    if (!key.includes('.')) {
        delete doc[key];
        return;
    }
    const parts = key.split('.');
    let current: unknown = doc;
    for (let i = 0; i < parts.length - 1; i += 1) {
        if (!current || typeof current !== 'object') return;
        current = (current as Record<string, unknown>)[parts[i]];
    }
    if (current && typeof current === 'object') delete (current as Record<string, unknown>)[parts[parts.length - 1]];
}

function fieldMatches(doc: Record<string, unknown>, key: string, expected: unknown): boolean {
    const actual = getField(doc, key);
    if (expected instanceof RegExp) {
        return typeof actual === 'string' && expected.test(actual);
    }
    if (!isOp(expected)) {
        if (Array.isArray(actual) && !Array.isArray(expected)) return actual.some((item) => sameVal(item, expected));
        return sameVal(actual, expected);
    }
    if ('$exists' in expected) {
        const exists = actual !== undefined;
        if (Boolean(expected.$exists) !== exists) return false;
    }
    if ('$in' in expected && Array.isArray(expected.$in)) {
        const list = expected.$in;
        if (Array.isArray(actual)) {
            if (!actual.some((item) => list.some((t: unknown) => sameVal(item, t)))) return false;
        } else if (!list.some((t: unknown) => sameVal(actual, t))) {
            return false;
        }
    }
    if ('$nin' in expected && Array.isArray(expected.$nin)) {
        const list = expected.$nin;
        if (Array.isArray(actual)) {
            if (actual.some((item) => list.some((t: unknown) => sameVal(item, t)))) return false;
        } else if (list.some((t: unknown) => sameVal(actual, t))) {
            return false;
        }
    }
    if ('$ne' in expected) {
        if (Array.isArray(actual)) {
            if (actual.some((item) => sameVal(item, expected.$ne))) return false;
        } else if (sameVal(actual, expected.$ne)) {
            return false;
        }
    }
    if ('$eq' in expected && !sameVal(actual, expected.$eq)) return false;
    return true;
}

export function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$and) && !filter.$and.every((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
    if (Array.isArray(filter.$or) && !filter.$or.some((part) => matchesFilter(doc, part as Record<string, unknown>))) return false;
    return Object.entries(filter).every(([key, value]) => key === '$and' || key === '$or' || fieldMatches(doc, key, value));
}

function compareValues(left: unknown, right: unknown): number {
    if (left === right) return 0;
    if (left === null || left === undefined) return -1;
    if (right === null || right === undefined) return 1;
    if (isId(left) && isId(right)) return left.toHexString().localeCompare(right.toHexString());
    if (left instanceof Date && right instanceof Date) return left.getTime() - right.getTime();
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return String(left).localeCompare(String(right));
}

function applyMongoUpdate(target: Record<string, unknown>, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }) {
    if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) setField(target, k, v);
    }
    if (update.$unset) {
        for (const k of Object.keys(update.$unset)) unsetField(target, k);
    }
}

export interface VirtualAccountFixture {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
    revision: number;
    createdAt: string;
    updatedAt: string;
    disabledAt: string | null;
}

export function makeActor(opts: {
    id: number;
    privs?: number[];
    perms?: bigint[];
    domainId?: string;
    aclLoaded?: boolean;
    shareGrantPids?: number[];
    maintainedPids?: number[];
    authoredPids?: number[];
    fencedPids?: number[];
}) {
    const privs = opts.privs ?? [];
    const perms = opts.perms ?? [];
    return {
        _id: opts.id,
        hasPriv: (...req: number[]) => req.every((p) => privs.includes(p)),
        hasPerm: (...req: bigint[]) => req.every((p) => perms.includes(p)),
        _problemAclLoaded: opts.aclLoaded !== false,
        _pidNamespaceAclLoaded: opts.aclLoaded !== false,
        _problemAclDomainId: opts.domainId ?? 'system',
        _pidNamespaceAclDomainId: opts.domainId ?? 'system',
        _shareGrantPids: new Set(opts.shareGrantPids ?? []),
        _maintainedPids: new Set(opts.maintainedPids ?? []),
        _authoredPids: new Set(opts.authoredPids ?? []),
        _aclFencedPids: new Set(opts.fencedPids ?? []),
    };
}

export function createMindmapHarness() {
    let maps: any[] = [];
    let nodes: any[] = [];
    let documents: any[] = [];
    const oplogs: any[] = [];
    const virtualAccounts = new Map<number, VirtualAccountFixture>();
    const opsLog: Array<{ coll: string; op: string; filter?: unknown }> = [];
    let beforeMapsUpdateOne: (() => Promise<void>) | null = null;
    let onNodesMutate: ((allNodes: any[]) => void) | null = null;
    let browseAllowed = true;
    let assertAclDomainFailure: Error | null = null;

    function makeColl(name: string, read: () => any[], write: (next: any[]) => void) {
        return {
            find(filter: Record<string, unknown> = {}, options?: { sort?: Record<string, number>; limit?: number }) {
                opsLog.push({ coll: name, op: 'find', filter });
                let rows = read().filter((row) => matchesFilter(row, filter));
                const chain = {
                    sort(spec: Record<string, number>) {
                        rows = rows.slice().sort((left, right) => {
                            for (const [key, dir] of Object.entries(spec)) {
                                const cmp = compareValues(getField(left, key), getField(right, key));
                                if (cmp !== 0) return cmp * (dir < 0 ? -1 : 1);
                            }
                            return 0;
                        });
                        return chain;
                    },
                    limit(count: number) {
                        rows = rows.slice(0, count);
                        return chain;
                    },
                    project() {
                        return chain;
                    },
                    async toArray() {
                        return rows.map((r) => ({ ...r }));
                    },
                };
                if (options?.sort) chain.sort(options.sort);
                if (typeof options?.limit === 'number') chain.limit(options.limit);
                return chain;
            },
            async findOne(filter: Record<string, unknown> = {}) {
                opsLog.push({ coll: name, op: 'findOne', filter });
                const found = read().find((row) => matchesFilter(row, filter));
                return found ? { ...found } : null;
            },
            async countDocuments(filter: Record<string, unknown> = {}) {
                opsLog.push({ coll: name, op: 'countDocuments', filter });
                return read().filter((row) => matchesFilter(row, filter)).length;
            },
            async estimatedDocumentCount() {
                return read().length;
            },
            async updateOne(filter: Record<string, unknown>, update: any) {
                if (name === 'mindmap.maps' && beforeMapsUpdateOne) {
                    const hook = beforeMapsUpdateOne;
                    await hook();
                }
                opsLog.push({ coll: name, op: 'updateOne', filter });
                const found = read().find((row) => matchesFilter(row, filter));
                if (!found) return { matchedCount: 0, modifiedCount: 0 };
                applyMongoUpdate(found, update);
                if (name === 'mindmap.nodes') onNodesMutate?.(read());
                return { matchedCount: 1, modifiedCount: 1 };
            },
            async findOneAndUpdate(filter: Record<string, unknown>, update: any, options?: { returnDocument?: string }) {
                opsLog.push({ coll: name, op: 'findOneAndUpdate', filter });
                const found = read().find((row) => matchesFilter(row, filter));
                if (!found) return null;
                const before = { ...found };
                applyMongoUpdate(found, update);
                if (name === 'mindmap.nodes') onNodesMutate?.(read());
                return options?.returnDocument === 'after' ? { ...found } : before;
            },
            async insertOne(doc: any) {
                opsLog.push({ coll: name, op: 'insertOne' });
                read().push({ ...doc });
                if (name === 'mindmap.nodes') onNodesMutate?.(read());
                return { insertedId: doc._id };
            },
            async insertMany(docs: any[]) {
                opsLog.push({ coll: name, op: 'insertMany' });
                for (const doc of docs) read().push({ ...doc });
                if (name === 'mindmap.nodes') onNodesMutate?.(read());
                return { insertedCount: docs.length };
            },
            async deleteOne(filter: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'deleteOne', filter });
                const list = read();
                const idx = list.findIndex((row) => matchesFilter(row, filter));
                if (idx < 0) return { deletedCount: 0 };
                list.splice(idx, 1);
                if (name === 'mindmap.nodes') onNodesMutate?.(list);
                return { deletedCount: 1 };
            },
            async deleteMany(filter: Record<string, unknown>) {
                opsLog.push({ coll: name, op: 'deleteMany', filter });
                const before = read();
                const remaining = before.filter((row) => !matchesFilter(row, filter));
                write(remaining);
                if (name === 'mindmap.nodes') onNodesMutate?.(remaining);
                return { deletedCount: before.length - remaining.length };
            },
            async createIndex() {
                return 'idx';
            },
        };
    }

    const mapsColl = makeColl('mindmap.maps', () => maps, (next) => { maps = next; });
    const nodesColl = makeColl('mindmap.nodes', () => nodes, (next) => { nodes = next; });
    const documentColl = makeColl('document', () => documents, (next) => { documents = next; });

    const dbStub = {
        collection(name: string) {
            if (name === 'mindmap.maps') return mapsColl;
            if (name === 'mindmap.nodes') return nodesColl;
            if (name === 'document') return documentColl;
            throw new Error(`unexpected collection ${name}`);
        },
    };

    const ProblemModel = {
        assertProblemAclDomain(user: any, domainId: string) {
            if (assertAclDomainFailure) throw assertAclDomainFailure;
            if (user?._problemAclLoaded !== true || user?._problemAclDomainId !== domainId) {
                throw new framework.ForbiddenError();
            }
        },
        canBrowseProblemBank() {
            return browseAllowed;
        },
    };

    const hydroojStub = {
        ...framework,
        Handler: framework.Handler,
        NotFoundError: framework.NotFoundError,
        ObjectId,
        param: framework.param,
        PermissionError,
        PrivilegeError,
        PRIV: { PRIV_EDIT_SYSTEM, PRIV_MANAGE_PUBLIC_MINDMAP },
        PERM: {
            PERM_CREATE_PROBLEM,
            PERM_VIEW_PROBLEM,
            PERM_VIEW_PROBLEM_BANK,
            PERM_CREATE_COURSE,
            PERM_EDIT_COURSE,
            PERM_CREATE_PROGRAMMING_DRAFT: 1n << 80n,
        },
        ProblemModel,
        Types: framework.Types,
        db: dbStub,
        oncePerSetting: async (_key: string, fn: () => Promise<void>) => fn(),
    };

    class Logger {
        info() {}
        warn() {}
        error() {}
    }

    const virtualAccountService = {
        async requireAssignableVirtualAccount(uid: unknown) {
            const parsed = Number(uid);
            const found = virtualAccounts.get(parsed);
            if (!found) throw new framework.ValidationError('ownerUid', null, '虚拟账号不存在');
            if (!found.active) throw new framework.ValidationError('ownerUid', null, '虚拟账号已停用');
            return found;
        },
        async getVirtualAccountByUid(uid: unknown) {
            return virtualAccounts.get(Number(uid)) ?? null;
        },
        async getVirtualAccountsByUids(uids: ReadonlyArray<number | string | null | undefined>) {
            const out = new Map<number, VirtualAccountFixture>();
            for (const raw of uids) {
                const found = virtualAccounts.get(Number(raw));
                if (found) out.set(found.uid, found);
            }
            return out;
        },
        async listVirtualAccounts(options?: { includeInactive?: boolean }) {
            const all = [...virtualAccounts.values()];
            return options?.includeInactive ? all : all.filter((v) => v.active);
        },
    };

    (globalThis as any).Hydro = {
        model: {
            virtualAccount: virtualAccountService,
            oplog: {
                async add(entry: any) {
                    oplogs.push(entry);
                    return new ObjectId();
                },
            },
        },
    };

    const files = [
        require.resolve('../src/error.ts'),
        require.resolve('../src/types.ts'),
        require.resolve('../src/access.ts'),
        require.resolve('../src/db.ts'),
        require.resolve('../src/default-map.ts'),
        require.resolve('../src/problem-scope.ts'),
        require.resolve('../src/model.ts'),
        require.resolve('../src/fork-sync.ts'),
        require.resolve('../src/teach-sources.ts'),
        require.resolve('../src/handler.ts'),
        require.resolve('../index.ts'),
    ];
    for (const file of files) delete require.cache[file];

    const originalLoad = Module._load;
    let modelMod!: typeof import('../src/model');
    let forkSyncMod!: typeof import('../src/fork-sync');
    let teachSourcesMod!: typeof import('../src/teach-sources');
    let handlerMod!: typeof import('../src/handler');
    let indexMod!: typeof import('../index');
    const routes = new Map<string, { path: string; Handler: any }>();

    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            const fromMindmap = typeof parent?.filename === 'string' && parent.filename.includes('/packages/krypton-mindmap/');
            if (fromMindmap && request === 'hydrooj') return hydroojStub;
            if (fromMindmap && request === 'hydrooj/src/lib/problem-access-scope') {
                throw new Error('force fallback scope in isolated harness');
            }
            if (fromMindmap && request === '@hydrooj/utils') return { Logger };
            return originalLoad.call(this, request, parent, isMain);
        };
        modelMod = require(files[6]);
        forkSyncMod = require(files[7]);
        teachSourcesMod = require(files[8]);
        handlerMod = require(files[9]);
        indexMod = require(files[10]);
        handlerMod.applyHandlers({
            Route(name: string, path: string, HandlerClass: any) {
                routes.set(name, { path, Handler: HandlerClass });
            },
        } as any);
    } finally {
        Module._load = originalLoad;
    }

    async function dispatchHttp(input: {
        route: string;
        method?: 'GET' | 'POST';
        path?: string;
        user: any;
        domainId?: string;
        query?: Record<string, string>;
        params?: Record<string, string>;
        body?: Record<string, unknown>;
        json?: boolean;
    }) {
        const entry = routes.get(input.route);
        if (!entry) throw new Error(`missing route ${input.route}`);
        const domainId = input.domainId ?? 'system';
        const query = input.query ?? {};
        const params = input.params ?? {};
        const body = input.body ?? {};
        const method = input.method ?? 'GET';
        const request = {
            method: method.toLowerCase(),
            host: 'example.test',
            hostname: 'example.test',
            ip: '127.0.0.1',
            headers: {},
            cookies: {},
            body,
            files: {},
            query,
            querystring: new URLSearchParams(query).toString(),
            path: input.path ?? entry.path,
            originalPath: input.path ?? entry.path,
            params,
            referer: '',
            json: input.json !== false,
            websocket: false,
        };
        const response: { body: any; status: number; template?: string; redirect?: string } = {
            body: undefined,
            status: 200,
        };
        const koaContext = {
            method,
            params,
            request,
            session: {},
            holdFiles: [],
            HydroContext: {
                args: { domainId, ...query, ...params, ...body },
                request,
                response,
                UiContext: {},
            },
        };
        const service = {
            activeHandlers: new Map(),
            ctx: {
                async parallel(event: string, handler: any) {
                    if (event !== 'handler/create') return;
                    handler.user = input.user;
                    handler.domain = { _id: domainId };
                    handler.onerror = async (error: any) => {
                        response.status = error.code || 500;
                        response.body = { error: { name: error.name, message: error.message, params: error.params } };
                    };
                },
                async serial() { return undefined; },
            },
        };
        const savedContext = {
            plugin() {
                return { ctx: { server: { renderers: {} } }, async dispose() { return undefined; } };
            },
        };
        await framework.WebService.prototype.handleHttp.call(service, koaContext, entry.Handler, () => {}, savedContext);
        return response;
    }

    return {
        get maps() { return maps; },
        set maps(val: any[]) { maps = val; },
        get nodes() { return nodes; },
        set nodes(val: any[]) { nodes = val; },
        get documents() { return documents; },
        set documents(val: any[]) { documents = val; },
        oplogs,
        virtualAccounts,
        opsLog,
        routes,
        setBeforeMapsUpdateOne(fn: (() => Promise<void>) | null) { beforeMapsUpdateOne = fn; },
        setOnNodesMutate(fn: ((allNodes: any[]) => void) | null) { onNodesMutate = fn; },
        setBrowseAllowed(val: boolean) { browseAllowed = val; },
        setAssertAclDomainFailure(err: Error | null) { assertAclDomainFailure = err; },
        model: modelMod,
        forkSync: forkSyncMod,
        teachSources: teachSourcesMod,
        index: indexMod,
        dispatchHttp,
        reset() {
            maps = [];
            nodes = [];
            documents = [];
            oplogs.length = 0;
            opsLog.length = 0;
            virtualAccounts.clear();
            beforeMapsUpdateOne = null;
            onNodesMutate = null;
            browseAllowed = true;
            assertAclDomainFailure = null;
        },
    };
}
