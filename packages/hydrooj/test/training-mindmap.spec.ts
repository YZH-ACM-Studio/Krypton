import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
import { createRequire } from 'node:module';

const requireFromTest = createRequire(__filename);
const hydroGlobal = global as unknown as { Hydro?: { model: Record<string, unknown>; ui?: Record<string, unknown> } };
if (!hydroGlobal.Hydro) hydroGlobal.Hydro = { model: {}, ui: {} };
if (!hydroGlobal.Hydro.ui) hydroGlobal.Hydro.ui = {};

interface StoredDoc {
    _id: ObjectId;
    domainId: string;
    docType: number;
    docId: ObjectId;
    kind?: string;
    title?: string;
    owner?: number;
    dag?: unknown[];
    mindmapId?: ObjectId;
    knowledgeCourseNodeId?: ObjectId;
    [key: string]: unknown;
}

const docs: StoredDoc[] = [];
const ensuredIndexes: Array<{ name: string; key: Record<string, unknown>; partialFilterExpression?: Record<string, unknown> }> = [];
const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

function matchesFilter(doc: StoredDoc, filter: Record<string, unknown>): boolean {
    if (Array.isArray(filter.$or)) {
        if (!filter.$or.some((clause) => matchesFilter(doc, clause as Record<string, unknown>))) return false;
    }
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$or') continue;
        const actual = doc[key];
        if (expected && typeof expected === 'object' && !(expected instanceof ObjectId) && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            if ('$exists' in ops) {
                const exists = Object.hasOwn(doc, key) && actual !== undefined;
                if (exists !== Boolean(ops.$exists)) return false;
            }
            continue;
        }
        if (expected instanceof ObjectId || actual instanceof ObjectId) {
            if (!(expected instanceof ObjectId) || !(actual instanceof ObjectId) || !expected.equals(actual)) return false;
            continue;
        }
        if (expected === null) {
            if (actual !== null && actual !== undefined) return false;
            continue;
        }
        if (actual !== expected) return false;
    }
    return true;
}

function applyUpdate(doc: StoredDoc, update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }): void {
    if (update.$set) {
        for (const [key, value] of Object.entries(update.$set)) {
            doc[key] = value;
        }
    }
    if (update.$unset) {
        for (const key of Object.keys(update.$unset)) {
            delete doc[key];
        }
    }
}

const fakeColl = {
    async insertOne(doc: StoredDoc) {
        docs.push({ ...doc });
        return { insertedId: doc._id };
    },
    find(filter: Record<string, unknown>) {
        let limitNum: number | null = null;
        return {
            limit(n: number) {
                limitNum = n;
                return this;
            },
            project() {
                return this;
            },
            sort() {
                return this;
            },
            async toArray() {
                const matched = docs.filter((doc) => matchesFilter(doc, filter));
                return limitNum === null ? matched : matched.slice(0, limitNum);
            },
        };
    },
    async findOne(filter: Record<string, unknown>) {
        return docs.find((doc) => matchesFilter(doc, filter)) ?? null;
    },
    async findOneAndUpdate(
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> },
        options?: { upsert?: boolean },
    ) {
        const found = docs.find((doc) => matchesFilter(doc, filter));
        if (!found) {
            if (options?.upsert) {
                const created = { _id: new ObjectId(), ...filter } as StoredDoc;
                applyUpdate(created, update);
                docs.push(created);
                return created;
            }
            return null;
        }
        applyUpdate(found, update);
        return found;
    },
};

const fakeDb = {
    collection(name: string) {
        if (name === 'document') return fakeColl;
        return {
            findOne: async () => null,
            find: () => ({ toArray: async () => [] }),
            deleteMany: async () => ({ deletedCount: 0 }),
        };
    },
    async clearIndexes() {
        return undefined;
    },
    async ensureIndexes(_coll: unknown, ...defs: Array<{ name: string; key: Record<string, unknown>; partialFilterExpression?: Record<string, unknown> }>) {
        for (const def of defs) ensuredIndexes.push(def);
    },
};

const fakeBus = {
    async parallel() {
        return undefined;
    },
};

function stubModule(relativePath: string, exportsValue: unknown) {
    const resolved = requireFromTest.resolve(relativePath);
    replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
    requireFromTest.cache[resolved] = {
        id: resolved,
        filename: resolved,
        loaded: true,
        exports: exportsValue,
        children: [],
        paths: [],
    } as NodeModule;
}

stubModule('../src/service/db.ts', { __esModule: true, default: fakeDb });
stubModule('../src/service/bus.ts', { __esModule: true, default: fakeBus });
stubModule('../src/model/teach-collaborator.ts', {
    __esModule: true,
    TEACH_COLLAB_DOC_TYPE_TRAINING: 'training',
    listActiveSyncVerifyUids: async () => ({ activeUids: [] }),
    syncContainerProblemVerifiers: async () => undefined,
    deleteForContainer: async () => undefined,
});

const documentPath = requireFromTest.resolve('../src/model/document.ts');
delete requireFromTest.cache[documentPath];
const documentModel = requireFromTest(documentPath) as typeof import('../src/model/document');

const trainingPath = requireFromTest.resolve('../src/model/training.ts');
delete requireFromTest.cache[trainingPath];
const trainingModel = requireFromTest(trainingPath) as typeof import('../src/model/training') & {
    casCourseMindmap?: (
        domainId: string,
        tid: ObjectId,
        expected: ObjectId | null,
        next: ObjectId | null,
        extra?: { dag?: unknown[] },
    ) => Promise<boolean>;
};

after(() => {
    delete requireFromTest.cache[documentPath];
    delete requireFromTest.cache[trainingPath];
    for (const item of replaced) {
        if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
        else delete requireFromTest.cache[item.resolved];
    }
});

beforeEach(() => {
    docs.length = 0;
    ensuredIndexes.length = 0;
});

describe('document indexes and training mindmapId model contracts', () => {
    it('registers trainingMindmap, trainingGlobalMindmap, and problemDomainOwner partial indexes', async () => {
        const listeners: Record<string, unknown> = {};
        await documentModel.apply({
            on(event: string, fn: unknown) {
                listeners[event] = fn;
            },
            db: fakeDb,
        } as any);
        const byName = new Map(ensuredIndexes.map((def) => [def.name, def]));

        expect(byName.get('trainingMindmap')).to.deep.equal({
            key: { domainId: 1, docType: 1, mindmapId: 1 },
            name: 'trainingMindmap',
            partialFilterExpression: { docType: documentModel.TYPE_TRAINING },
        });
        expect(byName.get('trainingGlobalMindmap')).to.deep.equal({
            key: { docType: 1, mindmapId: 1 },
            name: 'trainingGlobalMindmap',
            partialFilterExpression: { docType: documentModel.TYPE_TRAINING },
        });
        expect(byName.get('problemDomainOwner')).to.deep.equal({
            key: { domainId: 1, docType: 1, owner: 1, hidden: 1 },
            name: 'problemDomainOwner',
            partialFilterExpression: { docType: documentModel.TYPE_PROBLEM },
        });
        // Preserve legacy indexes for pre-migration compatibility
        expect(byName.has('trainingKnowledgeCourseNode')).to.equal(true);
        expect(byName.has('trainingGlobalKnowledgeCourseNode')).to.equal(true);
    });

    it('supports mindmapId on training.add and training.edit and rejects writing deprecated knowledgeCourseNodeId', async () => {
        const mapA = new ObjectId();
        const mapB = new ObjectId();

        const tid = await trainingModel.add('system', '数据结构', '', 42, [], '', 0, {
            kind: 'course',
            mindmapId: mapA,
        });
        const created = await trainingModel.get('system', tid);
        expect(created.mindmapId?.equals(mapA)).to.equal(true);
        expect(Object.hasOwn(created, 'knowledgeCourseNodeId')).to.equal(false);

        // Editing mindmapId to a new ObjectId succeeds
        await trainingModel.edit('system', tid, { mindmapId: mapB });
        const afterEdit = await trainingModel.get('system', tid);
        expect(afterEdit.mindmapId?.equals(mapB)).to.equal(true);

        // Editing mindmapId to null unsets mindmapId cleanly
        await trainingModel.edit('system', tid, { mindmapId: null as unknown as ObjectId });
        const afterClear = await trainingModel.get('system', tid);
        expect(afterClear.mindmapId).to.equal(undefined);

        // Writing deprecated knowledgeCourseNodeId on add or edit fails fast
        let addErr: unknown = null;
        try {
            await trainingModel.add('system', '旧字段', '', 42, [], '', 0, {
                kind: 'course',
                knowledgeCourseNodeId: new ObjectId(),
            });
        } catch (err) {
            addErr = err;
        }
        expect(addErr).to.be.instanceOf(TypeError);

        let editErr: unknown = null;
        try {
            await trainingModel.edit('system', tid, { knowledgeCourseNodeId: new ObjectId() });
        } catch (err) {
            editErr = err;
        }
        expect(editErr).to.be.instanceOf(TypeError);

        // Unsetting legacy knowledgeCourseNodeId during edit remains allowed for cleanup
        await trainingModel.edit('system', tid, { title: '数据结构 2' }, { knowledgeCourseNodeId: 1 });
        expect((await trainingModel.get('system', tid)).title).to.equal('数据结构 2');
    });

    it('performs compare-and-set on course mindmapId via casCourseMindmap without upserting', async () => {
        expect(typeof trainingModel.casCourseMindmap).to.equal('function');
        const mapA = new ObjectId();
        const mapB = new ObjectId();
        const missingTid = new ObjectId();

        // Missing course never upserts
        expect(await trainingModel.casCourseMindmap!('system', missingTid, null, mapA)).to.equal(false);
        expect(docs.length).to.equal(0);

        const tid = await trainingModel.add('system', '算法课', '', 42, [{ _id: 1, title: '第一章', requireNids: [], pids: [] }], '', 0, {
            kind: 'course',
        });

        // Wrong expected value fails CAS
        expect(await trainingModel.casCourseMindmap!('system', tid, mapA, mapB)).to.equal(false);
        expect((await trainingModel.get('system', tid)).mindmapId).to.equal(undefined);

        // Binding from null -> mapA succeeds
        expect(await trainingModel.casCourseMindmap!('system', tid, null, mapA)).to.equal(true);
        expect((await trainingModel.get('system', tid)).mindmapId?.equals(mapA)).to.equal(true);

        // Switching mapA -> mapB with optional dag update succeeds atomically
        const updatedDag = [{ _id: 1, title: '更新后章节', requireNids: [], pids: [] }];
        expect(await trainingModel.casCourseMindmap!('system', tid, mapA, mapB, { dag: updatedDag })).to.equal(true);
        const afterSwitch = await trainingModel.get('system', tid);
        expect(afterSwitch.mindmapId?.equals(mapB)).to.equal(true);
        expect(afterSwitch.dag[0]?.title).to.equal('更新后章节');

        // Unbinding mapB -> null succeeds and removes mindmapId
        expect(await trainingModel.casCourseMindmap!('system', tid, mapB, null)).to.equal(true);
        const afterUnbind = await trainingModel.get('system', tid);
        expect(afterUnbind.mindmapId).to.equal(undefined);
    });

    it('validates course bind eligibility through Hydro.model.mindmap.canBindMindmapToCourse', async () => {
        const pubMap = { _id: new ObjectId(), kind: 'public', publicVisibility: 'public' };
        const draftMap = { _id: new ObjectId(), kind: 'public', publicVisibility: 'draft' };
        const ownMap = { _id: new ObjectId(), kind: 'teacher', domainId: 'system', ownerUid: 42 };
        const otherMap = { _id: new ObjectId(), kind: 'teacher', domainId: 'system', ownerUid: 7 };
        const all = new Map([pubMap, draftMap, ownMap, otherMap].map((m) => [m._id.toHexString(), m]));

        const prevMindmap = hydroGlobal.Hydro!.model.mindmap;
        hydroGlobal.Hydro!.model.mindmap = {
            async getMindmapById(id: ObjectId) {
                return all.get(id.toHexString()) ?? null;
            },
            canBindMindmapToCourse(
                actor: { _id: number },
                map: { _id: ObjectId; kind: string; publicVisibility?: string; domainId?: string; ownerUid?: number },
                domainId: string,
                opts?: { currentBoundMapId?: string | null },
            ) {
                if (opts?.currentBoundMapId === map._id.toHexString()) return true;
                if (map.kind === 'public') return map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only';
                return map.domainId === domainId && map.ownerUid === actor._id;
            },
        };
        try {
            const actor = { _id: 42, hasPriv: () => false, hasPerm: () => true };
            expect(await trainingModel.assertCanBindMindmapToCourse('system', actor, pubMap._id)).to.equal(pubMap);
            expect(await trainingModel.assertCanBindMindmapToCourse('system', actor, ownMap._id)).to.equal(ownMap);
            expect(
                await trainingModel.assertCanBindMindmapToCourse('system', actor, otherMap._id, {
                    currentBoundMapId: otherMap._id.toHexString(),
                }),
            ).to.equal(otherMap);

            for (const rejected of [draftMap._id, otherMap._id, new ObjectId()]) {
                let err: unknown = null;
                try {
                    await trainingModel.assertCanBindMindmapToCourse('system', actor, rejected);
                } catch (e) {
                    err = e;
                }
                expect((err as Error)?.name).to.equal('ValidationError');
            }
        } finally {
            hydroGlobal.Hydro!.model.mindmap = prevMindmap;
        }
    });
});
