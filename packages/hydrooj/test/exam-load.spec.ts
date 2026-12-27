import { strict as assert } from 'node:assert';
import { after, before, beforeEach, describe, it } from 'node:test';
import { format } from 'node:util';
import type { Handler, KoaContext } from '@hydrooj/framework';

const diagnostics = require.resolve('../src/lib/exam-load.ts');
const layer = require.resolve('../src/service/layers/base.ts');
const lines: string[] = [];
const failure = new Error('private-error');
const sid = 'private-client-session';
const tokens = {
    async get(id: string) { return { _id: id }; },
    async update(id: string) { return { _id: id }; },
    async add() { return ['private-cookie']; },
};
let timing: typeof import('../src/lib/exam-load');
let base: typeof import('../src/service/layers/base').default;

before(() => {
    const Module = require('node:module');
    const original = Module._load;
    Module._load = function load(request: string, parent: NodeModule, main: boolean) {
        if (parent?.filename === diagnostics && request === '@hydrooj/utils') {
            return { Logger: class { info(...values: unknown[]) { lines.push(format(...values)); } } };
        }
        if (parent?.filename === layer) {
            if (request === '../../model/token') return { __esModule: true, default: tokens };
            if (request === '../../model/builtin') return { PERM: { PERM_ALL: 1n } };
            if (request === '../../model/system') {
                return { __esModule: true, default: { get: (key: string) => key.endsWith('expire_seconds') ? 60 : '' } };
            }
        }
        return original.call(this, request, parent, main);
    };
    try {
        timing = require(diagnostics);
        base = require(layer).default;
    } finally {
        Module._load = original;
    }
});
after(() => {
    delete require.cache[diagnostics];
    delete require.cache[layer];
});
beforeEach(() => { lines.length = 0; });

function fixture<T>(fields: Partial<T>): T {
    return fields as T;
}

async function writeSession(launch: boolean, onCookie: () => void, existing = false) {
    const ctx = fixture<KoaContext>({
        domainId: 'private-domain',
        query: {},
        request: fixture<KoaContext['request']>({ headers: {}, body: {}, secure: false }),
        cookies: fixture<KoaContext['cookies']>({
            get: () => existing ? 'private-cookie' : undefined,
            set(this: KoaContext['cookies']) {
                onCookie();
                return this;
            },
        }),
        HydroContext: fixture<KoaContext['HydroContext']>({
            request: fixture<Handler['request']>({ headers: {}, ip: '127.0.0.1', host: 'private-host' }),
        }),
    });
    await base(ctx, async () => {
        ctx.session.uid = 42;
        if (launch) timing.logExamLaunch(ctx.session, sid, '0.8.4', { bind: 15 });
        assert.deepEqual(Object.keys(ctx.session), ['uid']);
    });
}

describe('exam landing server timings', () => {
    it('times session persistence through cookie creation, propagates failures and ignores ordinary sessions', async (t) => {
        await writeSession(false, () => {});
        assert.equal(lines.length, 0);
        await writeSession(true, () => { assert.equal(lines.length, 1); });
        assert.match(lines[1], /page=launch stage=session result=ok persistMs=\d+ cookieMs=\d+/);
        await assert.rejects(writeSession(true, () => { throw failure; }), failure);
        assert.match(lines[3], /result=cookie_failed/);
        t.mock.method(tokens, 'add', async () => { throw failure; });
        await assert.rejects(writeSession(true, () => assert.fail('unexpected cookie')), failure);
        assert.match(lines[5], /result=session_failed persistMs=\d+ cookieMs=none/);
        for (const line of lines) {
            assert.ok(line.startsWith(`trace=${timing.examLoadTrace(sid)} `));
            assert.doesNotMatch(line, /private/);
        }
    });

    it('reports a missing session update and never refreshes its cookie after concurrent removal', async (t) => {
        let cookies = 0;
        const setCookie = () => { cookies++; };
        await writeSession(true, setCookie, true);
        assert.match(lines[1], /stage=session result=ok/);
        assert.equal(cookies, 1);
        t.mock.method(tokens, 'update', async () => null);
        await assert.rejects(writeSession(true, setCookie, true), /exam_session_update_missing/);
        assert.match(lines[3], /stage=session result=session_failed persistMs=\d+ cookieMs=none/);
        assert.equal(cookies, 1);
        assert.doesNotMatch(lines.join(' '), /private/);
    });

    it('closes a separate template timing after asynchronous render, including failed renders', async () => {
        const page = Date.now() - 100;
        const marker = timing.logExamWorkspace(fixture<Handler>({
            session: { sessionId: sid, examContestId: 'private-contest' },
            request: fixture<Handler['request']>({ method: 'get', params: { tid: 'private-contest' } }),
            args: { __start: page, __prepare: page + 1, __prepareDone: page + 2, __method: page + 3, __methodDone: page + 5 },
            response: fixture<Handler['response']>({ body: { workspace: { mode: 'client' } } }),
        }), 'paper');
        assert.ok(marker);
        const rendered = marker.measureRender(async () => 'private-html');
        assert.equal(lines.length, 1);
        assert.equal(await rendered, 'private-html');
        assert.match(lines[1], /stage=render result=ok renderMs=\d+ totalMs=\d+/);
        await assert.rejects(marker.measureRender(async () => { throw failure; }), failure);
        assert.match(lines[2], /stage=render result=failed/);
        for (const line of lines) {
            assert.ok(line.startsWith(`trace=${timing.examLoadTrace(sid)} page=${page} `));
            assert.doesNotMatch(line, /private/);
        }
    });
});
