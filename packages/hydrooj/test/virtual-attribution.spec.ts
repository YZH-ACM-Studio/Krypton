import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PRIV } from '@hydrooj/common/permission';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

interface StoredAttribution {
    _id: ObjectId;
    name: string;
    nameKey: string;
    active: boolean;
    revision: number;
    createdBy: number;
    createdAt: Date;
    updatedBy: number;
    updatedAt: Date;
    disabledBy?: number;
    disabledAt?: Date;
}

const storedAttributions = new Map<string, StoredAttribution>();
const oplogRows: Record<string, unknown>[] = [];
const indexCalls: Array<{ spec: unknown; options: unknown }> = [];

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        const actual = doc[key];
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
            continue;
        }
        if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
            const expr = expected as Record<string, unknown>;
            if ('$in' in expr && Array.isArray(expr.$in)) {
                const matched = expr.$in.some((candidate) =>
                    candidate instanceof ObjectId && actual instanceof ObjectId ? actual.equals(candidate) : actual === candidate,
                );
                if (!matched) return false;
                continue;
            }
            if ('$ne' in expr) {
                const candidate = expr.$ne;
                const same = candidate instanceof ObjectId && actual instanceof ObjectId ? actual.equals(candidate) : actual === candidate;
                if (same) return false;
                continue;
            }
            if ('$exists' in expr) {
                if (Boolean(expr.$exists) !== (actual !== undefined)) return false;
                continue;
            }
        }
        if (actual !== expected) return false;
    }
    return true;
}

function makeCursor<T extends Record<string, unknown>>(rows: T[]) {
    let items = [...rows];
    const cursor = {
        sort(spec: Record<string, number>) {
            const entries = Object.entries(spec);
            items.sort((left, right) => {
                for (const [field, dir] of entries) {
                    const a = left[field];
                    const b = right[field];
                    if (a === b) continue;
                    if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : -1) * dir;
                    if (a instanceof ObjectId && b instanceof ObjectId) {
                        return a.toHexString().localeCompare(b.toHexString()) * dir;
                    }
                    if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b) * dir;
                    if (typeof a === 'number' && typeof b === 'number') return (a - b) * dir;
                }
                return 0;
            });
            return cursor;
        },
        toArray: async () => items.map((row) => ({ ...row })),
    };
    return cursor;
}

const fakeAttributionColl = {
    createIndex: async (spec: unknown, options?: unknown) => {
        indexCalls.push({ spec, options });
        return 'ok';
    },
    findOne: async (filter: Record<string, unknown>) => {
        for (const row of storedAttributions.values()) {
            if (matchesFilter(row as unknown as Record<string, unknown>, filter)) return { ...row };
        }
        return null;
    },
    find: (filter: Record<string, unknown> = {}) => {
        const rows = [...storedAttributions.values()].filter((row) => matchesFilter(row as unknown as Record<string, unknown>, filter));
        return makeCursor(rows as unknown as Record<string, unknown>[]);
    },
    insertOne: async (doc: StoredAttribution) => {
        for (const existing of storedAttributions.values()) {
            if (existing.nameKey === doc.nameKey) {
                const err = new Error('E11000 duplicate key error') as Error & { code: number };
                err.code = 11000;
                throw err;
            }
        }
        storedAttributions.set(doc._id.toHexString(), { ...doc });
        return { insertedId: doc._id };
    },
    findOneAndUpdate: async (
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $inc?: Record<string, number> },
        _options?: Record<string, unknown>,
    ) => {
        for (const [key, row] of storedAttributions.entries()) {
            if (!matchesFilter(row as unknown as Record<string, unknown>, filter)) continue;
            const next = { ...row } as unknown as Record<string, unknown>;
            if (update.$set) Object.assign(next, update.$set);
            if (update.$inc) {
                for (const [field, delta] of Object.entries(update.$inc)) {
                    next[field] = Number(next[field] || 0) + delta;
                }
            }
            if (typeof next.nameKey === 'string') {
                for (const [otherKey, otherRow] of storedAttributions.entries()) {
                    if (otherKey !== key && otherRow.nameKey === next.nameKey) {
                        const err = new Error('E11000 duplicate key error') as Error & { code: number };
                        err.code = 11000;
                        throw err;
                    }
                }
            }
            const stored = next as unknown as StoredAttribution;
            storedAttributions.set(key, stored);
            return { ...stored };
        }
        return null;
    },
};

function makeActor(uid: number, isAdmin = false) {
    return {
        _id: uid,
        hasPriv: (...privs: number[]) =>
            privs.some((priv) => priv === PRIV.PRIV_USER_PROFILE || (isAdmin && priv === PRIV.PRIV_EDIT_SYSTEM)),
    };
}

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

(global as any).Hydro = { ...(savedHydro || {}), model: { ...(savedHydro?.model || {}) } };

stubModule(requireFromTest.resolve('../src/service/db'), {
    __esModule: true,
    default: {
        collection: (name: string) => {
            if (name === 'krypton.virtualAttributions') return fakeAttributionColl;
            throw new Error(`unexpected collection access in virtual-attribution.spec: ${name}`);
        },
    },
});
stubModule(requireFromTest.resolve('../src/model/oplog'), {
    __esModule: true,
    add: async (row: Record<string, unknown>) => {
        oplogRows.push({ ...row });
        return new ObjectId();
    },
});
stubModule(requireFromTest.resolve('../src/service/server'), {
    __esModule: true,
    Handler: class FakeHandler {
        domain: any = { _id: 'system' };
        user: any = makeActor(2, true);
        request: any = { body: {}, query: {} };
        response: any = { body: {} };
        checkPriv(priv: number) {
            if (!this.user?.hasPriv?.(priv)) {
                const { PrivilegeError } = requireFromTest('../src/error');
                throw new PrivilegeError(priv);
            }
        }
    },
    param: () => () => undefined,
    post: () => () => undefined,
    Types: {
        String: 'String',
        Boolean: 'Boolean',
        PositiveInt: 'PositiveInt',
        ObjectId: 'ObjectId',
    },
});

after(() => {
    for (const [key, previous] of savedCache.entries()) {
        if (previous) requireFromTest.cache[key] = previous;
        else delete requireFromTest.cache[key];
    }
    if (savedHydro === undefined) delete (global as any).Hydro;
    else (global as any).Hydro = savedHydro;
});

describe('MAP.2 virtual attribution catalog and HTTP boundary (Q35-Q37 / A71-A73 / X10)', () => {
    beforeEach(() => {
        storedAttributions.clear();
        oplogRows.length = 0;
        indexCalls.length = 0;
    });

    it('creates, renames, disables virtual attributions with admin gate, CAS, uniqueness, and real operator oplog (A71/X10)', async () => {
        const mod = requireFromTest('../src/model/virtual-attribution') as typeof import('../src/model/virtual-attribution');
        const admin = makeActor(2, true);
        const teacher = makeActor(42, false);

        await mod.ensureVirtualAttributionIndexes();
        expect(indexCalls.some((entry) => JSON.stringify(entry.spec).includes('nameKey'))).to.equal(true);

        // Non-admin cannot create
        let err: Error | null = null;
        try {
            await mod.createVirtualAttribution({ domainId: 'system', actor: teacher, name: '计算机学院教研室' });
        } catch (caught) {
            err = caught as Error;
        }
        expect(err?.name).to.equal('PrivilegeError');

        // Admin creates (no user/vuser collection touched — fake db throws on any other collection!)
        const created = await mod.createVirtualAttribution({
            domainId: 'system',
            actor: admin,
            name: '  计算机学院教研室  ',
        });
        expect(created.name).to.equal('计算机学院教研室');
        expect(created.active).to.equal(true);
        expect(created.revision).to.equal(1);
        expect(oplogRows.at(-1)?.type).to.equal('virtual_attribution.create');
        expect(oplogRows.at(-1)?.operator).to.equal(2);

        // Duplicate name rejected (trimmed / case-insensitive)
        let dupErr: Error | null = null;
        try {
            await mod.createVirtualAttribution({ domainId: 'system', actor: admin, name: '计算机学院教研室' });
        } catch (caught) {
            dupErr = caught as Error;
        }
        expect(dupErr?.name).to.equal('ValidationError');

        // Control chars / empty rejected
        for (const badName of ['', '   ', '非法\n换行', 'a'.repeat(61)]) {
            let badErr: Error | null = null;
            try {
                await mod.createVirtualAttribution({ domainId: 'system', actor: admin, name: badName });
            } catch (caught) {
                badErr = caught as Error;
            }
            expect(badErr?.name, `name=${JSON.stringify(badName)}`).to.equal('ValidationError');
        }

        // Active attribution is assignable
        const assignable = await mod.requireAssignableVirtualAttribution(created.id);
        expect(assignable.name).to.equal('计算机学院教研室');

        // Stale revision rejected on rename
        let staleErr: Error | null = null;
        try {
            await mod.renameVirtualAttribution({
                domainId: 'system',
                actor: admin,
                id: created.id,
                name: '计算机学院算法教研组',
                expectedRevision: 99,
            });
        } catch (caught) {
            staleErr = caught as Error;
        }
        expect(staleErr?.name).to.equal('ValidationError');

        // Valid rename updates name & revision and records real operator
        const renamed = await mod.renameVirtualAttribution({
            domainId: 'system',
            actor: admin,
            id: created.id,
            name: '计算机学院算法教研组',
            expectedRevision: 1,
        });
        expect(renamed.name).to.equal('计算机学院算法教研组');
        expect(renamed.revision).to.equal(2);
        expect(oplogRows.at(-1)?.type).to.equal('virtual_attribution.rename');
        expect(oplogRows.at(-1)?.operator).to.equal(2);

        // Live lookup reflects renamed title
        const resolved = await mod.getVirtualAttributionsByIds([created.id]);
        expect(resolved.get(created.id)?.name).to.equal('计算机学院算法教研组');

        // Disable preserves historical lookup but blocks new assignment
        const disabled = await mod.disableVirtualAttribution({
            domainId: 'system',
            actor: admin,
            id: created.id,
            expectedRevision: 2,
        });
        expect(disabled.active).to.equal(false);
        expect(disabled.revision).to.equal(3);
        expect(disabled.disabledAt).to.be.a('string');
        expect(oplogRows.at(-1)?.type).to.equal('virtual_attribution.disable');
        expect(oplogRows.at(-1)?.operator).to.equal(2);

        // Double disable rejected
        let doubleDisableErr: Error | null = null;
        try {
            await mod.disableVirtualAttribution({
                domainId: 'system',
                actor: admin,
                id: created.id,
                expectedRevision: 3,
            });
        } catch (caught) {
            doubleDisableErr = caught as Error;
        }
        expect(doubleDisableErr?.name).to.equal('ValidationError');

        // Disabled attribution cannot be assigned to new objects
        let disabledAssignErr: Error | null = null;
        try {
            await mod.requireAssignableVirtualAttribution(created.id);
        } catch (caught) {
            disabledAssignErr = caught as Error;
        }
        expect(disabledAssignErr?.name).to.equal('ValidationError');

        // Historical list keeps disabled; activeOnly excludes disabled
        expect((await mod.listVirtualAttributions()).map((item) => item.id)).to.deep.equal([created.id]);
        expect(await mod.listVirtualAttributions({ activeOnly: true })).to.deep.equal([]);
    });

    it('gates /api/virtual-attributions writes to PRIV_EDIT_SYSTEM and exposes clean catalog reads', async () => {
        const handlerMod = requireFromTest('../src/handler/virtual-attribution') as typeof import('../src/handler/virtual-attribution');
        const routes: Record<string, any> = {};
        await handlerMod.apply({
            Route: (name: string, _path: string, HandlerClass: any) => {
                routes[name] = HandlerClass;
            },
            on: () => undefined,
        } as any);
        const HandlerClass = routes.virtual_attribution_api;
        expect(HandlerClass).to.be.a('function');

        const makeHandler = (uid: number, isAdmin: boolean) => {
            const h = new HandlerClass();
            h.domain = { _id: 'system' };
            h.user = makeActor(uid, isAdmin);
            h.request = { body: {}, query: {} };
            h.response = { body: {} };
            return h;
        };

        // Admin creates via HTTP handler
        const adminH = makeHandler(2, true);
        await adminH.postCreate('system', '数据结构教研组');
        expect(adminH.response.body.ok).to.equal(true);
        expect(adminH.response.body.item.name).to.equal('数据结构教研组');
        const createdId = adminH.response.body.item.id;

        // Teacher cannot mutate catalog
        const teacherH = makeHandler(42, false);
        let denied: Error | null = null;
        try {
            await teacherH.postCreate('system', '非法新增');
        } catch (caught) {
            denied = caught as Error;
        }
        expect(denied?.name).to.equal('PrivilegeError');

        // Teacher can list catalog with canManage: false and no operator metadata leaked
        await teacherH.get('system', false);
        expect(teacherH.response.body.canManage).to.equal(false);
        expect(teacherH.response.body.items).to.have.lengthOf(1);
        expect(teacherH.response.body.items[0]).not.to.have.property('createdBy');

        // Admin renames and disables
        await adminH.postRename('system', createdId, '数据结构与算法教研组', 1);
        expect(adminH.response.body.item.name).to.equal('数据结构与算法教研组');
        await adminH.postDisable('system', createdId, 2);
        expect(adminH.response.body.item.active).to.equal(false);

        // activeOnly query omits disabled
        await teacherH.get('system', true);
        expect(teacherH.response.body.items).to.deep.equal([]);

        // Registered on global.Hydro.model.virtualAttribution
        expect(typeof (global as any).Hydro.model.virtualAttribution?.requireAssignableVirtualAttribution).to.equal('function');
    });

    it('dispatches POST /api/virtual-attributions through Hydro framework post -> post${Operation} lifecycle without intercepting valid operations', async () => {
        const handlerMod = requireFromTest('../src/handler/virtual-attribution') as typeof import('../src/handler/virtual-attribution');
        const routes: Record<string, any> = {};
        await handlerMod.apply({
            Route: (name: string, _path: string, HandlerClass: any) => {
                routes[name] = HandlerClass;
            },
        } as any);
        const HandlerClass = routes.virtual_attribution_api;

        // Mirror @hydrooj/framework/server.ts dispatch: execute post() before post${Operation}() if defined.
        async function dispatchFrameworkPost(user: ReturnType<typeof makeActor>, operation: string, args: unknown[]) {
            const h = new HandlerClass();
            h.domain = { _id: 'system' };
            h.user = user;
            h.request = { body: { operation }, query: {} };
            h.response = { body: {} };
            const opMethod = `post${operation ? operation[0].toUpperCase() + operation.slice(1) : ''}`;
            const hasOpMethod = typeof h[opMethod] === 'function';
            const hasPost = typeof h.post === 'function';
            if (!hasOpMethod && !hasPost) {
                throw new Error(`MethodNotAllowed:${operation || 'missing'}`);
            }
            if (hasPost) await h.post('system');
            if (hasOpMethod) await h[opMethod]('system', ...args);
            return h.response.body;
        }

        const admin = makeActor(2, true);
        const created = await dispatchFrameworkPost(admin, 'create', ['框架派发教研室']);
        expect(created.ok).to.equal(true);
        expect(created.item.name).to.equal('框架派发教研室');

        const renamed = await dispatchFrameworkPost(admin, 'rename', [created.item.id, '框架派发算法组', 1]);
        expect(renamed.ok).to.equal(true);
        expect(renamed.item.name).to.equal('框架派发算法组');

        const disabled = await dispatchFrameworkPost(admin, 'disable', [created.item.id, 2]);
        expect(disabled.ok).to.equal(true);
        expect(disabled.item.active).to.equal(false);

        // Missing or unknown operation must be rejected by framework (no catch-all post() swallowing it)
        for (const badOp of ['', 'unknown']) {
            let err: Error | null = null;
            try {
                await dispatchFrameworkPost(admin, badOp, []);
            } catch (caught) {
                err = caught as Error;
            }
            expect(err?.message).to.equal(`MethodNotAllowed:${badOp || 'missing'}`);
        }
    });
});
