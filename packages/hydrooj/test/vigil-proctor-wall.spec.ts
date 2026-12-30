import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { parseVigilWallRequest, parseVigilWallView, PRIV } from '@hydrooj/common';

const pageId = 'monitor1';
const tid = '66b800000000000000000901';
const pick = { machineId: 'machine', expectedSessionId: 'session', kind: 'screen', bindingEpoch: 2 };
const action = { pageId, action: 'replace', revision: 'r1', operationId: 'op', selection: [pick] };
const play = { path: '/api/vigil/wall/0123456789abcdef0123456789abcdef', grant: 'G'.repeat(32), streamGeneration: 5 };
const item = { ...pick, state: 'live', reason: null, dvr: 'pending', play };
const view = { revision: 'r2', projected: 1, used: 1, local: 1, remaining: 49, limit: 50, ttlMs: 45000, renewAfterMs: 15000, items: [item] };

it('accepts only scoped, unique tracks and a coherent grant per live stream', () => {
    assert.deepEqual(parseVigilWallRequest(action), action);
    for (const change of [
        { viewerUid: 9 }, { domainId: 'other' }, { action: 'renew' }, { revision: null }, { operationId: '' },
        { selection: [pick, pick] }, { selection: [{ ...pick, bindingEpoch: 0 }] },
        { selection: [{ ...pick, kind: 'both' }] }, { selection: [{ ...pick, expectedSessionId: '' }] },
        { selection: Array.from({ length: 51 }, (_, i) => ({ ...pick, machineId: String(i) })) },
    ]) assert.throws(() => parseVigilWallRequest({ ...action, ...change }));
    assert.deepEqual(parseVigilWallView(view), view);
    for (const change of [
        { remaining: 50 }, { revision: null }, { local: 0 }, { used: 51 }, { renewAfterMs: 45000 },
        { items: [{ ...item, state: 'failed' }] }, { items: [{ ...item, play: null }] },
        { items: [{ ...item, play: { ...play, path: '//other/path' } }] },
        { items: [{ ...item, play: { ...play, grant: 'bad\nheader' } }] },
    ]) assert.throws(() => parseVigilWallView({ ...view, ...change }));
});

it('binds mutations and periodic rechecks to the actual contest domain and current admin', async () => {
    const Module = require('module');
    const handler = require.resolve('../src/handler/vigil-proctor-runtime');
    const bridge = require.resolve('../src/service/vigil-bridge');
    const load = Module._load;
    const realFetch = global.fetch;
    const audit: unknown[] = [];
    const bodies: unknown[] = [];
    const scopes: unknown[] = [];
    let admin = true;
    let live = true;
    let saturated = false;
    const user = { _id: 7, hasPriv: (p: number) => admin && p === PRIV.PRIV_EDIT_SYSTEM };
    Module._load = function mocked(req: string, parent: NodeModule, main: boolean) {
        if (parent.filename === handler) {
            if (req === 'hydrooj') {
                return {
                    Handler: class {}, PermissionError: class extends Error {}, ValidationError: class extends Error {},
                    UserModel: { getById: async (domain: string, uid: number) => { scopes.push([domain, uid]); return user; } },
                    requireServiceToken: () => {}, OplogModel: { log: async (_h: unknown, _kind: string, data: unknown) => audit.push(data) },
                };
            }
            if (req === '../model/document') {
                return { TYPE_CONTEST: 30, coll: {
                    findOne: async (filter: { domainId?: string }) => (!filter.domainId || filter.domainId === 'lab'
                        ? { domainId: 'lab', vigilEnabled: true, liveEnabled: live } : null),
                } };
            }
        }
        if (parent.filename === bridge && req === '../model/system') {
            return {
                __esModule: true, default: { get: (key: string) => key === 'vigil.baseUrl' ? 'https://vigil.test' : 'token' },
            };
        }
        return load.call(this, req, parent, main);
    };
    global.fetch = async (url, init) => {
        if (String(url) === 'https://vigil.test/api/integrations/oj/proctor') {
            bodies.push(JSON.parse(String(init?.body)));
            return Response.json({ items: [], nextBefore: null });
        }
        assert.equal(String(url), 'https://vigil.test/api/integrations/oj/wall');
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(saturated ? { detail: { reason: 'wall_limit', remaining: 3 } } : view, { status: saturated ? 409 : 200 });
    };
    try {
        delete require.cache[handler];
        delete require.cache[bridge];
        const mod: typeof import('../src/handler/vigil-proctor-runtime') = require(handler);
        const response: { body?: unknown; status?: number; addHeader: (k: string, v: string) => void } = {
            addHeader: (k, v) => assert.deepEqual([k, v], ['Cache-Control', 'private, no-store']),
        };
        const page = { user, domain: { _id: 'system' }, request: { params: { tid }, body: action }, response };
        const post = () => Reflect.apply(mod.VigilWallHandler.prototype.post, page, []);
        await post();
        const subject = { tid, pageId, domainId: 'lab', viewerUid: 7 };
        assert.deepEqual(bodies, [{ ...action, ...subject }]);
        assert.deepEqual(response.body, view);
        assert.equal(audit.length, 1);
        assert.ok(!JSON.stringify(audit).includes(play.grant));
        await assert.rejects(Reflect.apply(mod.VigilWallHandler.prototype.post, {
            ...page, request: { params: { tid }, body: { ...action, viewerUid: 55 } },
        }, []));
        assert.equal(bodies.length, 1);
        saturated = true;
        await post();
        assert.equal(response.status, 409);
        assert.deepEqual(response.body, { reason: 'wall_limit', remaining: 3 });
        assert.deepEqual(await mod.authorizeWall(subject), { ...subject, allowed: true });
        assert.deepEqual(await mod.authorizeWall({ ...subject, domainId: 'wrong' }), { ...subject, domainId: 'wrong', allowed: false });
        live = false;
        assert.deepEqual(await mod.authorizeWall(subject), { ...subject, allowed: false });
        live = true;
        admin = false;
        assert.deepEqual(await mod.authorizeWall(subject), { ...subject, allowed: false });
        assert.ok(scopes.length >= 3);
        await assert.rejects(post());
        assert.equal(bodies.length, 2);
        const notify = (body: unknown) => Reflect.apply(mod.VigilProctorHandler.prototype.post, {
            ...page, request: { params: { tid }, body },
        }, []);
        const issuer = { actorUid: 7, domainId: 'lab', tid, noticeId: 'one' };
        await assert.rejects(notify({ action: 'notices' }));
        assert.deepEqual(await mod.authorizeProctor(issuer), { ...issuer, allowed: false });
        admin = true;
        await assert.rejects(notify({ action: 'notices', actorUid: 99 }));
        await notify({ action: 'notices' });
        assert.equal(bodies.length, 3);
        assert.deepEqual(bodies[2], { action: 'notices', tid, actorUid: 7, domainId: 'lab' });
        assert.deepEqual(response.body, { items: [], nextBefore: null });
        assert.deepEqual(await mod.authorizeProctor(issuer), { ...issuer, allowed: true });
        assert.equal((await mod.authorizeProctor({ ...issuer, domainId: 'other' })).allowed, false);
    } finally {
        global.fetch = realFetch;
        Module._load = load;
        delete require.cache[handler];
        delete require.cache[bridge];
    }
});
