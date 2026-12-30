import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { AnnouncementDoc } from '../src/types';

let server: MongoMemoryServer;
let client: MongoClient;
let model: typeof import('../src/model');
const queries: string[] = [];
const routes = new Map<string, new () => { get: (...args: unknown[]) => Promise<void> }>();

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri(), { monitorCommands: true }).connect();
    const db = client.db('announcement_test');
    client.on('commandStarted', ({ commandName, command }) => {
        if (typeof command[commandName] === 'string') queries.push(`${commandName} ${command[commandName]}`);
    });
    const Module = require('node:module');
    const original = Module._load;
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj' && parent?.filename.includes('/krypton-announcement/')) {
                return {
                    db, ObjectId, Handler: class {}, Types: {}, param: () => () => undefined,
                    PERM: { PERM_EDIT_DOMAIN: 1n }, PRIV: { PRIV_EDIT_SYSTEM: 1 },
                    ...require('@hydrooj/framework/error'),
                    PrivilegeError: class PrivilegeError extends Error {
                        constructor(public priv?: number) {
                            super('PrivilegeError');
                            this.name = 'PrivilegeError';
                        }
                    },
                };
            }
            return original.call(this, request, parent, isMain);
        };
        model = require('../src/model');
        await require('../index').apply({
            Route: (name, _path, handler) => routes.set(name, handler),
            inject() {},
        });
    } finally {
        Module._load = original;
    }
    const now = Date.now();
    const sample = (title: string, extra: Partial<AnnouncementDoc> = {}) => ({
        _id: new ObjectId(), scope: 'domain', domainId: 'class-a', title, category: 'announcement',
        hidden: false, pin: false, publishAt: new Date(now - 10000), unpublishAt: null, ...extra,
    });
    await db.collection('announcement.docs').insertMany([
        ...Array.from({ length: 20 }, (_, i) => sample(`local-${i}`)),
        sample('global', { scope: 'global', domainId: 'class-b', pin: true }),
        sample('other', { domainId: 'class-b', pin: true }),
        sample('future', { publishAt: new Date(now + 86400000) }),
        sample('expired', { unpublishAt: new Date(now - 1) }),
        sample('hidden', { hidden: true }),
    ]);
});

after(async () => {
    await client?.close();
    await server?.stop();
});

async function unread(uid: number) {
    const Handler = routes.get('announce_api_unread')!;
    const response = {} as { body: { count: number; docs: AnnouncementDoc[] } };
    const handler = Object.assign(new Handler(), { response, user: { _id: uid }, domain: { _id: 'class-a' } });
    await handler.get({ domainId: 'class-b' });
    return response.body;
}

it('applies domain and publication windows together to public lists, homepage and counts', async () => {
    const list = await model.listAnnouncements('class-a');
    assert.equal(list.total, 21);
    assert.equal(list.docs[0].title, 'global');
    assert.deepEqual(await model.listForHomepage('class-a', 30).then((docs) => docs.map((d) => d.title).sort()),
        list.docs.map((d) => d.title).sort());
    assert.equal((await model.listAnnouncements('class-a', { includeHidden: true })).total, 24);
    assert.equal(await model.countUnreadForUser(22, 'class-b'), 2);
    const other = await client.db('announcement_test').collection('announcement.docs').findOne({ title: 'other' });
    assert.ok(other);
    assert.equal(await model.getAnnouncement('class-a', other._id), null);
    const [global, local] = list.docs;
    await model.reorderAnnouncements('class-a', false, [other._id, global._id, local._id]);
    assert.equal((await model.getAnnouncement('class-b', other._id))?.sortOrder, undefined);
    assert.equal((await model.getAnnouncement('class-a', global._id))?.sortOrder, undefined);
    assert.equal((await model.getAnnouncement('class-a', local._id))?.sortOrder, 3);
});

it('fetches read IDs once, with a shared total for the first 20 rows and no category writes on read', async () => {
    assert.equal(await client.db('announcement_test').collection('announcement.categories').countDocuments(), 4);
    queries.length = 0;
    assert.deepEqual(await unread(0), { count: 0, docs: [] });
    assert.deepEqual(queries, []);
    const first = await unread(11);
    assert.equal(queries.filter((q) => q.endsWith(' announcement.read')).length, 1);
    assert.deepEqual(queries.filter((q) => q.endsWith(' announcement.categories')), ['find announcement.categories']);
    assert.equal(first.count, 21);
    assert.equal(first.docs.length, 20);
    assert.equal(first.docs[0].title, 'global');
    await model.markRead(11, first.docs[0]._id);
    const next = await unread(11);
    assert.equal(next.count, 20);
    assert.ok(next.docs.every((d) => d.title.startsWith('local-')));
    assert.equal((await unread(12)).count, 21);
    assert.equal((await model.listUnreadForUser(11, 'class-b'))[0].title, 'other');
});

it('rejects domain admin GET on global announcement edit route with PrivilegeError (#25:T08-A8)', async () => {
    const EditHandler = routes.get('admin_announce_edit')!;
    const globalDoc = await client.db('announcement_test').collection('announcement.docs').findOne({ scope: 'global' });
    const localDoc = await client.db('announcement_test').collection('announcement.docs').findOne({ scope: 'domain', domainId: 'class-a' });
    assert.ok(globalDoc && localDoc);

    const domainAdmin = { _id: 99, hasPerm: () => true, hasPriv: () => false };
    const sysAdmin = { _id: 2, hasPerm: () => true, hasPriv: () => true };

    const denied = Object.assign(new EditHandler(), {
        response: {},
        user: domainAdmin,
        domain: { _id: 'class-a' },
    }) as { get: (ctx: unknown, aid: ObjectId) => Promise<void>; response: { body?: any } };
    await assert.rejects(() => denied.get({}, globalDoc._id), (err: any) => err?.name === 'PrivilegeError');

    const localOk = Object.assign(new EditHandler(), {
        response: {},
        user: domainAdmin,
        domain: { _id: 'class-a' },
    }) as { get: (ctx: unknown, aid: ObjectId) => Promise<void>; response: { body?: any } };
    await localOk.get({}, localDoc._id);
    assert.equal(localOk.response.body.doc._id, String(localDoc._id));

    const sysOk = Object.assign(new EditHandler(), {
        response: {},
        user: sysAdmin,
        domain: { _id: 'class-a' },
    }) as { get: (ctx: unknown, aid: ObjectId) => Promise<void>; response: { body?: any } };
    await sysOk.get({}, globalDoc._id);
    assert.equal(sysOk.response.body.doc._id, String(globalDoc._id));
});
