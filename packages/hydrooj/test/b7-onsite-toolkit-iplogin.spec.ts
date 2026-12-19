import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Schema from 'schemastery';

const Module = require('node:module');

describe('PERF-191 onsite-toolkit IP login cache sentinel, session throttle preservation, and user.private()', () => {
    function loadOnsiteToolkit(options: {
        ipDocs: Map<string, { _id: string; uid: number }>;
        users: Map<number, { _id: number; uname: string; privateCalled?: boolean }>;
    }) {
        const toolkitPath = require.resolve('../../onsite-toolkit/index.ts');
        const originalLoad = Module._load;
        const prevToolkit = require.cache[toolkitPath];
        const findOneCalls: string[] = [];
        const privateCalls: number[] = [];

        const coll = {
            async findOne(query: { _id: string }) {
                findOneCalls.push(query._id);
                return options.ipDocs.get(query._id) ?? null;
            },
            async updateOne(query: { _id: string }, update: { $set: { uid: number } }) {
                options.ipDocs.set(query._id, { _id: query._id, uid: update.$set.uid });
            },
        };

        class ForbiddenError extends Error {
            name = 'ForbiddenError';
        }

        const makeUser = (uid: number) => {
            const raw = options.users.get(uid);
            if (!raw) return null;
            return {
                ...raw,
                _isPrivate: false,
                async private() {
                    privateCalls.push(uid);
                    return { ...raw, _isPrivate: true };
                },
            };
        };

        const hydroojStub = {
            localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) =>
                strings.reduce((acc, s, idx) => acc + s + (idx < vals.length ? String(vals[idx]) : ''), ''),
            _: {},
            avatar: () => '',
            ContestModel: {},
            ContestNotEndedError: Error,
            Context: class {},
            db: { collection: () => coll },
            findFileSync: () => '',
            ForbiddenError,
            fs: {},
            Handler: class {},
            InvalidTokenError: Error,
            ObjectId: class {},
            param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
            parseTimeMS: () => 0,
            PERM: {},
            ProblemModel: {},
            randomstring: () => 'rnd',
            Schema,
            SettingModel: {},
            STATUS: {},
            STATUS_SHORT_TEXTS: {},
            STATUS_TEXTS: {},
            SystemModel: {},
            TokenModel: {},
            Types: { ObjectId: {}, String: {} },
            UserModel: {
                async getById(_domainId: string, uid: number) {
                    return makeUser(uid);
                },
                coll: {},
            },
            Zip: {},
        };

        const prevHydro = (global as any).Hydro;
        (global as any).Hydro = { model: { system: {} } };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === toolkitPath && request === 'hydrooj') return hydroojStub;
            return originalLoad.call(this, request, parent, isMain);
        };

        let initHandler: ((that: any) => Promise<void>) | null = null;
        try {
            delete require.cache[toolkitPath];
            const mod = require(toolkitPath) as {
                apply: (
                    ctx: unknown,
                    config: { ipLogin: boolean; extraFields: boolean; submit: boolean; contestMode: boolean },
                ) => void;
            };
            mod.apply(
                {
                    on(event: string, fn: any) {
                        if (event === 'handler/init') initHandler = fn;
                    },
                    Route() {},
                    inject() {},
                    plugin() {},
                } as any,
                { ipLogin: true, extraFields: false, submit: false, contestMode: false },
            );
        } finally {
            Module._load = originalLoad;
            if (prevToolkit) require.cache[toolkitPath] = prevToolkit;
            else delete require.cache[toolkitPath];
            if (prevHydro === undefined) delete (global as any).Hydro;
            else (global as any).Hydro = prevHydro;
        }

        assert.ok(initHandler, 'handler/init hook must be registered when config.ipLogin is true');
        return { initHandler: initHandler!, findOneCalls, privateCalls, ForbiddenError };
    }

    it('caches negative sentinel for unmapped IPs so MongoDB is queried only once', async () => {
        const { initHandler, findOneCalls } = loadOnsiteToolkit({
            ipDocs: new Map(),
            users: new Map([[0, { _id: 0, uname: 'Guest' }]]),
        });

        const makeReq = (ip: string) => ({
            request: { ip },
            domain: { _id: 'system' },
            session: Object.create({ uid: 0 }),
            user: { _id: 0, _isPrivate: true },
        });

        const req1 = makeReq('::ffff:10.0.0.99');
        const req2 = makeReq('10.0.0.99');
        await initHandler(req1);
        await initHandler(req2);

        assert.deepEqual(findOneCalls, ['10.0.0.99'], 'second unmapped request must hit negative cache sentinel');
        assert.deepEqual(Object.getOwnPropertyNames(req1.session), []);
        assert.deepEqual(Object.getOwnPropertyNames(req2.session), []);
        assert.equal('user' in req1.session, false);
    });

    it('normalizes IP in session.ipLoggedIn, calls user.private(), never sets session.user, and preserves 5-minute write throttle', async () => {
        const { initHandler, findOneCalls, privateCalls } = loadOnsiteToolkit({
            ipDocs: new Map([['10.0.0.10', { _id: '10.0.0.10', uid: 42 }]]),
            users: new Map([
                [0, { _id: 0, uname: 'Guest' }],
                [42, { _id: 42, uname: 'team-42' }],
            ]),
        });

        // First request: session prototype has uid=0, no ipLoggedIn -> writes normalized ipLoggedIn and uid only
        const first: any = {
            request: { ip: '::ffff:10.0.0.10' },
            domain: { _id: 'system' },
            session: Object.create({ uid: 0 }),
            user: null,
        };
        await initHandler(first);
        assert.deepEqual(findOneCalls, ['10.0.0.10']);
        assert.deepEqual(privateCalls, [42]);
        assert.equal(first.user._id, 42);
        assert.equal(first.user._isPrivate, true);
        assert.equal(first.session.ipLoggedIn, '10.0.0.10');
        assert.equal(first.session.uid, 42);
        assert.equal('user' in first.session, false, 'that.session.user must never be set');
        assert.deepEqual(Object.getOwnPropertyNames(first.session).sort(), ['ipLoggedIn', 'uid']);

        // Second request from same IP (even with ::ffff: prefix) with matching prototype values -> 0 own session props!
        const second: any = {
            request: { ip: '::ffff:10.0.0.10' },
            domain: { _id: 'system' },
            session: Object.create({ _id: 'sid-1', uid: 42, ipLoggedIn: '10.0.0.10', updateAt: new Date() }),
            user: null,
        };
        await initHandler(second);
        assert.deepEqual(findOneCalls, ['10.0.0.10'], 'positive cache hit skips MongoDB');
        assert.deepEqual(privateCalls, [42, 42]);
        assert.equal(second.user._isPrivate, true);
        assert.equal('user' in second.session, false);
        assert.deepEqual(
            Object.getOwnPropertyNames(second.session),
            [],
            'must not assign own session properties when prototype already matches (preserves 5-min write throttle)',
        );
    });

    it('clears session and loads private guest without setting session.user when IP changes to unmapped address or mapped user is missing', async () => {
        const { initHandler, privateCalls, ForbiddenError } = loadOnsiteToolkit({
            ipDocs: new Map([['10.0.0.20', { _id: '10.0.0.20', uid: 999 }]]),
            users: new Map([[0, { _id: 0, uname: 'Guest' }]]),
        });

        const moved: any = {
            request: { ip: '::ffff:10.0.0.55' },
            domain: { _id: 'system' },
            session: Object.create({ uid: 42, ipLoggedIn: '10.0.0.10' }),
            user: { _id: 42, _isPrivate: true },
        };
        await initHandler(moved);
        assert.equal(moved.session.uid, 0);
        assert.equal(moved.session.ipLoggedIn, '');
        assert.equal('user' in moved.session, false);
        assert.equal(moved.user._id, 0);
        assert.equal(moved.user._isPrivate, true);

        const missingUser: any = {
            request: { ip: '10.0.0.20' },
            domain: { _id: 'system' },
            session: Object.create({ uid: 0 }),
            user: null,
        };
        await assert.rejects(initHandler(missingUser), ForbiddenError);
        assert.equal(missingUser.user._id, 0);
        assert.equal(missingUser.user._isPrivate, true);
        assert.equal('user' in missingUser.session, false);
        assert.deepEqual(privateCalls, [0, 0]);
    });
});
