import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Db, MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
(globalThis as any).Hydro ||= { model: {}, ui: {}, module: { hash: {} } };
(globalThis as any).Hydro.model ||= {};
(globalThis as any).Hydro.ui ||= {};
const Module = requireFromTest('module') as {
    _load: (request: string, parent: NodeModule | undefined, isMain: boolean) => unknown;
};

describe('discussion.react un-react integrity (#59:T08-B5)', () => {
    let mongo: MongoMemoryServer;
    let client: MongoClient;
    let database: Db;
    let discussion: typeof import('../src/model/discussion');
    let documentModel: typeof import('../src/model/document');

    const discussionPath = requireFromTest.resolve('../src/model/discussion.ts');
    const documentPath = requireFromTest.resolve('../src/model/document.ts');
    const beforeKeys = new Set(Object.keys(requireFromTest.cache));
    const savedCache = new Map<string, NodeModule | undefined>();

    before(async () => {
        mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        client = new MongoClient(mongo.getUri());
        await client.connect();
        database = client.db('discussion_react_test');

        for (const key of [discussionPath, documentPath]) {
            savedCache.set(key, requireFromTest.cache[key]);
            delete requireFromTest.cache[key];
        }

        const originalLoad = Module._load;
        Module._load = function patchedLoad(request: string, parent: NodeModule | undefined, isMain: boolean) {
            if (parent?.filename === discussionPath || parent?.filename === documentPath) {
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => database.collection(name),
                        },
                    };
                }
                if (request === '../service/bus') {
                    return {
                        __esModule: true,
                        default: {
                            on: () => () => undefined,
                            emit: () => undefined,
                            parallel: async () => undefined,
                        },
                    };
                }
                if (request === './system') return { __esModule: true, default: { get: () => 10 } };
                if (request === '../context') return {};
                if (request === '../lib/training-kind') return { isProblemSetKind: () => false };
                if (request === './contest') return {};
                if (request === '../lib/set-permissions') return {};
                if (request === '../lib/set-problem-access') return {};
                if (request === '../lib/container-visibility') return {};
                if (request === './domain-lifecycle-boundary') return { settleDomainCleanupOperations: async () => undefined };
                if (request === './problem') return { __esModule: true, default: {} };
                if (request === './homework-access') return {};
                if (request === './problem-set-access') return {};
                if (request === './training') return {};
                if (request === './user') return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            documentModel = requireFromTest(documentPath) as typeof import('../src/model/document');
            discussion = requireFromTest(discussionPath) as typeof import('../src/model/discussion');
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        for (const key of Object.keys(requireFromTest.cache)) {
            if (!beforeKeys.has(key)) delete requireFromTest.cache[key];
        }
        for (const [key, snap] of savedCache) {
            if (snap) requireFromTest.cache[key] = snap;
            else delete requireFromTest.cache[key];
        }
        await client?.close();
        await mongo?.stop();
    });

    it('never decrements counts or creates status docs when un-reacting without an active reaction', async () => {
        const domainId = 'system';
        const did = new ObjectId();
        const uidReactor = 101;
        const uidViewOnly = 102;
        const uidNoStatus = 103;
        const docType = documentModel.TYPE_DISCUSSION;

        await database.collection('document').insertOne({
            _id: did,
            domainId,
            docType,
            docId: did,
            react: { thumbsup: 1 },
        } as any);
        await database.collection('document.status').insertMany([
            { domainId, docType, docId: did, uid: uidReactor, react: { thumbsup: 1 } },
            { domainId, docType, docId: did, uid: uidViewOnly, view: true },
        ] as any);

        const [afterViewOnly, sdocViewOnly] = await discussion.react(domainId, docType, did, 'thumbsup', uidViewOnly, true);
        assert.equal(Boolean(sdocViewOnly), false);
        assert.equal(afterViewOnly?.react?.thumbsup, 1);

        const [afterNoStatus, sdocNoStatus] = await discussion.react(domainId, docType, did, 'thumbsup', uidNoStatus, true);
        assert.equal(Boolean(sdocNoStatus), false);
        assert.equal(afterNoStatus?.react?.thumbsup, 1);
        const createdNoStatus = await database.collection('document.status').findOne({ domainId, docType, docId: did, uid: uidNoStatus });
        assert.equal(createdNoStatus, null);

        // Legitimate react + un-react toggles +1 -> -1 and ignores repeat un-react.
        const [afterAdd, sdocAdd] = await discussion.react(domainId, docType, did, 'thumbsup', uidViewOnly, false);
        assert.ok(sdocAdd);
        assert.equal(afterAdd?.react?.thumbsup, 2);

        const [afterRemove, sdocRemove] = await discussion.react(domainId, docType, did, 'thumbsup', uidViewOnly, true);
        assert.ok(sdocRemove);
        assert.equal(afterRemove?.react?.thumbsup, 1);

        const [afterRepeatRemove, sdocRepeatRemove] = await discussion.react(domainId, docType, did, 'thumbsup', uidViewOnly, true);
        assert.equal(Boolean(sdocRepeatRemove), false);
        assert.equal(afterRepeatRemove?.react?.thumbsup, 1);
    });
});
