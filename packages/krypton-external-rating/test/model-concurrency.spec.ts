import { strict as assert } from 'node:assert';
import { after, before, beforeEach, it } from 'node:test';
import { MongoClient, type Collection, type Filter } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { serializeHistoryForViewer } from '../src/serialize';
import { emptyUserExternalRatingState, type UserExternalRatingState } from '../src/types';

interface TestUser {
    _id: number;
    externalRating?: UserExternalRatingState;
    codeforcesHandle?: string;
    codeforcesRatingPublic?: boolean;
}

const actor = { _id: 19, hasPerm: () => false, hasPriv: () => false };
const uid = actor._id;
const owner = { actor, domainId: 'system', targetUid: uid };
const originalHydro = global.Hydro;
const invalidated: number[] = [];
let server: MongoMemoryServer;
let client: MongoClient;
let users: Collection<TestUser>;
let model: typeof import('../src/model');
let history: typeof import('../src/history');
let storage: typeof import('../src/db');
let afterRead: () => Promise<unknown>;

before(async () => {
    server = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = await new MongoClient(server.getUri()).connect();
    users = client.db('external_rating_test').collection('user');
    const coll = {
        async findOne(filter: Filter<TestUser>) {
            const doc = await users.findOne(filter);
            const pause = afterRead;
            afterRead = undefined;
            if (pause) await pause();
            return doc;
        },
        async findOneAndUpdate(filter: Filter<TestUser>, update: { $set: Partial<TestUser> }) {
            return users.findOneAndUpdate(filter, update, { returnDocument: 'after' });
        },
    };
    const Module = require('node:module');
    const original = Module._load;
    try {
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj' && parent?.filename.includes('/krypton-external-rating/')) {
                return {
                    ...require('hydrooj/src/error'),
                    db: client.db('external_rating_test'),
                    UserModel: {
                        coll,
                        _deleteUserCache(user: TestUser) { invalidated.push(user._id); },
                    },
                };
            }
            return original.call(this, request, parent, isMain);
        };
        model = require('../src/model');
        history = require('../src/history');
        storage = require('../src/db');
        Object.assign(global, { Hydro: { model: { userbind: { findStudentByUserId: async () => ({ boundUserId: uid }) } } } });
    } finally {
        Module._load = original;
    }
});

beforeEach(async () => {
    await storage.historyColl.deleteMany({ uid });
    invalidated.length = 0;
    afterRead = undefined;
    const initial = emptyUserExternalRatingState();
    initial.codeforces.handle = 'alice';
    initial.codeforces.publicShow = true;
    await users.replaceOne({ _id: uid }, {
        externalRating: initial, codeforcesHandle: 'alice', codeforcesRatingPublic: true,
    }, { upsert: true });
});

after(async () => {
    global.Hydro = originalHydro;
    await client?.close();
    await server?.stop();
});

function incoming(rating: number, at: number) {
    const state = emptyUserExternalRatingState();
    state.codeforces = { handle: 'alice', publicShow: true, rating, fetchedAt: new Date(at), lastError: null };
    return state;
}

function hide() {
    return model.saveHandlesAndFlags({ ...owner, flags: { codeforces: { publicShow: false } } });
}

it('keeps the privacy change and the newer rating whichever write reaches Mongo first', async () => {
    afterRead = hide;
    const result = await model.saveSnapshot(uid, incoming(1700, 100));
    assert.equal(result.codeforces.publicShow, false);
    assert.equal(result.codeforces.rating, 1700);
    assert.equal((await users.findOne({ _id: uid })).codeforcesRatingPublic, false);
    assert.deepEqual(invalidated, [uid, uid]);

    afterRead = () => model.saveSnapshot(uid, incoming(1800, 200));
    const saved = await model.saveHandlesAndFlags({ ...owner, handles: { codeforces: 'alice' }, flags: { codeforces: { publicShow: true } } });
    assert.equal(saved.codeforces.rating, 1800);
    assert.equal(saved.codeforces.publicShow, true);
    assert.equal((await users.findOne({ _id: uid })).codeforcesRatingPublic, true);
});

it('never attaches an in-flight score to a replacement handle', async () => {
    afterRead = () => model.saveHandlesAndFlags({ ...owner, handles: { codeforces: 'charlie' } });
    const result = await model.saveSnapshot(uid, incoming(1900, 100));
    assert.equal(result.codeforces.handle, 'charlie');
    assert.equal(result.codeforces.rating, null);
    assert.equal((await users.findOne({ _id: uid })).codeforcesHandle, 'charlie');
    assert.deepEqual(invalidated, [uid]);
});

it('ignores late successes and errors, retaining the latest successful timestamp and score', async () => {
    const newest = incoming(2100, 200);
    const points = (rating: number) => ({
        codeforces: [{ handle: 'Alice', contestId: '1', ratedAt: new Date(20), rating }],
    });
    afterRead = () => model.saveSnapshot(uid, newest, ['codeforces'], points(2100));
    assert.deepEqual(await model.saveSnapshot(uid, incoming(1700, 100), ['codeforces'], points(1700)), newest);
    assert.deepEqual((await history.listHistory(uid, 'codeforces')).map((row) => row.rating), [2100]);
    assert.deepEqual(await model.saveSnapshot(uid, incoming(1600, 50)), newest);
    const failed = incoming(1700, 100);
    failed.codeforces.lastError = 'timeout';
    assert.deepEqual(await model.saveSnapshot(uid, failed), newest);
    assert.deepEqual(invalidated, [uid]);
    newest.codeforces.lastError = 'network_error';
    assert.deepEqual(await model.saveSnapshot(uid, newest), newest);
});

it('keeps site updates independent while a user clears an account', async () => {
    await model.saveHandlesAndFlags({ ...owner, handles: { nowcoder: 'beta' } });
    const results = incoming(1500, 100);
    results.nowcoder = { ...results.nowcoder, handle: 'beta', rating: 1600, fetchedAt: new Date(100) };
    afterRead = () => model.saveHandlesAndFlags({ ...owner, handles: { codeforces: '' } });
    const saved = await model.saveSnapshot(uid, results);
    assert.deepEqual(saved.codeforces, emptyUserExternalRatingState().codeforces);
    assert.deepEqual(saved.nowcoder, results.nowcoder);
    const doc = await users.findOne({ _id: uid });
    assert.equal(doc.codeforcesHandle, '');
    assert.equal(doc.codeforcesRatingPublic, false);
    results.nowcoder.rating = 1000;
    results.nowcoder.fetchedAt = new Date(200);
    assert.deepEqual(await model.saveSnapshot(uid, results, ['codeforces']), saved);
});

it('initializes both sites once and refuses a delayed privacy edit after an account switch', async () => {
    await users.updateOne({ _id: uid }, { $unset: { externalRating: '', codeforcesHandle: '', codeforcesRatingPublic: '' } });
    const saved = await model.saveHandlesAndFlags({ ...owner, handles: { codeforces: 'alpha' } });
    assert.deepEqual(saved.nowcoder, emptyUserExternalRatingState().nowcoder);
    afterRead = () => model.saveHandlesAndFlags({ ...owner, handles: { codeforces: 'bravo' } });
    await assert.rejects(
        model.saveHandlesAndFlags({ ...owner, flags: { codeforces: { publicShow: true } } }),
        { name: 'AccountStateConflictError' },
    );
    const doc = await users.findOne({ _id: uid });
    assert.equal(doc.externalRating.codeforces.handle, 'bravo');
    assert.equal(doc.externalRating.codeforces.publicShow, false);
    assert.equal(doc.codeforcesRatingPublic, false);
});

function changeToBravo() {
    return model.saveHandlesAndFlags({
        ...owner,
        handles: { codeforces: 'bravo' },
        flags: { codeforces: { publicShow: true } },
    });
}

it('discards a late private fetch after a public account wins the same contest row', { timeout: 10000 }, async (t) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        const url = new URL(input);
        const info = url.pathname.endsWith('user.info');
        const handle = url.searchParams.get(info ? 'handles' : 'handle');
        const rating = handle === 'alice' ? 1300 : 2100;
        if (info) return Response.json({ status: 'OK', result: [{ handle, rating }] });
        if (handle === 'alice') {
            started.resolve();
            await release.promise;
        }
        const result = (handle === 'alice' ? [1, 3] : [1]).map((contestId) => ({
            contestId, contestName: `Round ${contestId}`, handle, ratingUpdateTimeSeconds: 1000,
            oldRating: 1200, newRating: rating, rank: 5,
        }));
        return Response.json({ status: 'OK', result });
    });
    await hide();
    const old = await model.saveSnapshot(uid, incoming(1100, 10), ['codeforces'], {
        codeforces: [{ handle: 'alice', contestId: '2', ratedAt: new Date(20), rating: 1100, contestName: 'Private' }],
    });
    const late = model.refreshRatings(uid, old, new Date(100));
    await started.promise;
    try {
        const changed = await changeToBravo();
        await model.refreshRatings(uid, changed, new Date(200));
    } finally {
        release.resolve();
    }
    const current = await late;
    assert.equal(current.codeforces.handle, 'bravo');
    assert.equal(current.codeforces.publicShow, true);
    assert.equal(current.codeforces.rating, 2100);
    const stored = await history.listHistory(uid);
    assert.deepEqual(stored.codeforces.map(({ handle, contestId, rating }) => [handle, contestId, rating]), [
        ['alice', '2', 1100], ['bravo', '1', 2100],
    ]);
    assert.deepEqual(serializeHistoryForViewer(stored, current, { isSelf: false, isTeacherOrAdmin: false }), {
        codeforces: [{ rating: 2100, contestName: 'Round 1', ratedAt: new Date(1000000).toISOString() }],
    });
});

it('serializes an accepted history write with a concurrent account switch', { timeout: 10000 }, async (t) => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { historyColl } = storage;
    const bulkWrite = historyColl.bulkWrite.bind(historyColl);
    t.mock.method(historyColl, 'bulkWrite', async (...args: Parameters<typeof historyColl.bulkWrite>) => {
        writing.resolve();
        await release.promise;
        return bulkWrite(...args);
    });
    const old = model.saveSnapshot(uid, incoming(1300, 100), ['codeforces'], {
        codeforces: [{ handle: 'alice', contestId: '1', ratedAt: new Date(10), rating: 1300 }],
    });
    await writing.promise;
    const read = Promise.withResolvers<void>();
    afterRead = async () => read.resolve();
    const changing = changeToBravo();
    await read.promise;
    try {
        const during = await users.findOne({ _id: uid });
        assert.equal(during.externalRating.codeforces.handle, 'alice');
    } finally {
        release.resolve();
    }
    await old;
    const changed = await changing;
    const current = incoming(2100, 200);
    current.codeforces.handle = changed.codeforces.handle;
    await model.saveSnapshot(uid, current, ['codeforces'], {
        codeforces: [{ handle: 'bravo', contestId: '1', ratedAt: new Date(10), rating: 2100 }],
    });
    const stored = await history.listHistory(uid, 'codeforces');
    assert.deepEqual(stored.map(({ handle, rating }) => [handle, rating]), [['bravo', 2100]]);
});
