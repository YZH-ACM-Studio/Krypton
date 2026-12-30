import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import Module from 'node:module';
import { it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig } from '@hydrooj/common';
import type { RecoveryTarget } from '../src/lib/exam-recovery-contract';

interface Endpoint {
    request: { headers: Record<string, string>; body: unknown; query: { pid?: string } };
    response: { body: RecoveryTarget & { items: Array<{ pid: number; problemRev: string; answerRev: string; lastOperationId?: string; body?: unknown; status: string }> } };
    get(): Promise<void>;
    post(): Promise<void>;
}

for (const variant of ['exam', 'acm', 'homework', 'configured']) {
    const legacy = variant !== 'configured';
    const plain = legacy && variant !== 'exam';
    it(`only the active student on the issued ${variant} paper can recover`, async () => {
        const tid = new ObjectId();
        const teamId = new ObjectId();
        let captain = false;
        const now = Date.now();
        const tdoc = {
            domainId: 'school', docId: tid, rule: plain ? variant : 'exam', pids: [1, 2], beginAt: new Date(now - 120000), endAt: new Date(now + 60000),
            ...legacy ? {} : { setConfig: { ...createDraftConfig('exam'), publication: 'published' } },
        };
        const examJournalAfter = new ObjectId();
        const status = { examJournalAfter, startAt: new Date(now - 1000), attend: 1 };
        const round = { _id: new ObjectId(), paperPids: [1, 2], state: 'open', startedAt: status.startAt };
        const machine = {
            domainId: 'school', contestId: tid, uid: 202, machineId: 'pc-1', vigilSessionId: 's1',
            active: true, expiresAt: tdoc.endAt, bindingEpoch: 1,
        };
        const restoreGlobal = Object.getOwnPropertyDescriptor(globalThis, 'Hydro');
        const loaded = Module as unknown as { _load: (request: string, parent: NodeModule, main: boolean) => unknown };
        const original = loaded._load;
        const path = require.resolve('../src/handler/exam-recovery-draft');
        let paused = false;
        const official: { pid: number; createdAt: Date; lockedKinds: string[] }[] = [];
        const submissions: { _id: number; rid: ObjectId }[] = [];
        let draft: Record<string, unknown> | undefined;
        const writes: string[] = [];
        let notify!: () => void;
        let release!: () => void;
        const saving = new Promise<void>((resolve) => { notify = resolve; });
        const finish = new Promise<void>((resolve) => { release = resolve; });
        const db = {
            collection(name: string) {
                assert.ok(['contest.rounds', 'contest.answers', 'contest.recoveryDrafts'].includes(name));
                return {
                    findOne: async (filter: Record<string, unknown>) => {
                        assert.equal(name, 'contest.rounds');
                        assert.equal(filter.participantKey, captain ? `t:${teamId}` : 'u:202');
                        return round;
                    },
                    find: (filter: Record<string, unknown>) => ({
                        toArray: async () => {
                            if (name !== 'contest.recoveryDrafts') return [];
                            assert.equal(filter.uid, 202);
                            return draft ? [draft] : [];
                        },
                    }),
                    insertOne: async (row: Record<string, unknown>) => {
                        notify();
                        await finish;
                        writes.push(name);
                        draft = row;
                    },
                };
            },
        };
        const modules: Record<string, unknown> = {
            '../service/server': { Handler: class {} },
            '../service/db': { __esModule: true, default: db },
            '../model/contest': { get: async () => tdoc, getStatus: async () => status, isClientFinished: () => false },
            '../model/contest-team': {},
            '../model/exam-control': { getParticipantControl: async () => ({ controlVersion: 8 }), assertParticipantCanWrite: async () => {
                if (paused) throw new Error('paused');
                return { control: { controlVersion: 4 } };
            } },
            '../model/paper-draft': { coll: { find: () => ({ toArray: async () => official }) } },
            '../model/problem': { getMulti: (_domain: string, match: { docId: { $in: number[] } }) => ({
                batchSize: () => match.docId.$in.map((docId) => ({ docId, problemKind: docId === 2 ? 'single' : docId === 3 ? 'true_false' : 'programming', config: { type: 'default' } })),
            }) },
            '../model/record': { coll: { aggregate: ([{ $match }]: { $match: Record<string, unknown> }[]) => ({
                toArray: async () => {
                    if (!legacy) return [];
                    assert.equal($match.uid, 202);
                    assert.equal($match.contest, tid);
                    assert.deepEqual($match._id, plain ? undefined : { $gt: examJournalAfter });
                    return submissions;
                },
            }) } },
            '../model/system': { get: () => 4096 },
            '../model/set-round': { isActiveSupplementRound: () => false },
            '../lib/set-participation-access': { assertSetAudience: async (_d: string, _t: unknown, _u: unknown, purpose: string) => {
                assert.equal(purpose, variant === 'acm' ? 'contest' : variant);
            }, assertSetParticipation: async () => ({ hasClient: true, status }) },
        };
        try {
            loaded._load = function inject(id, parent, main) {
                if (Object.hasOwn(modules, id) && parent.filename.includes('exam-recovery-draft')) return modules[id];
                return original.call(this, id, parent, main);
            };
            Object.defineProperty(globalThis, 'Hydro', { configurable: true, value: { model: { vigilguard: {
                clientSessionKeyFromSession: () => 'login',
                currentClientSession: async () => machine,
            } } } });
            delete require.cache[path];
            const endpoint = require(path) as typeof import('../src/handler/exam-recovery-draft');
            const routes = new Map<string, object>();
            await endpoint.apply({ Route: (_name, route, HandlerClass) => { routes.set(route, HandlerClass.prototype); } });
            assert.equal(routes.size, 2);
            const pageTag = createHash('sha256').update('vigil-page:s1').digest('hex');
            const handler: Endpoint = Object.assign(Object.create(routes.get('/paper/:tid/round/recovery-drafts')!), {
                checkPriv() {}, domain: { _id: 'school' }, user: { _id: 202 }, session: {},
                request: { params: { tid: tid.toHexString() }, query: {}, headers: { 'x-vigil-page': `${pageTag}.1` } },
                response: { addHeader(k: string, v: string) { assert.deepEqual([k, v], ['Cache-Control', 'private, no-store']); } },
            });
            if (!legacy) {
                captain = true;
                const paper = await Reflect.apply(endpoint.issuedFor, null, [handler, tdoc, teamId]);
                assert.equal(paper.controlVersion, 8);
                captain = false;
            }
            if (plain) {
                const start = status.startAt;
                Reflect.deleteProperty(status, 'startAt');
                await assert.rejects(handler.get());
                status.startAt = start;
                tdoc.endAt = new Date(now - 500);
                await assert.rejects(handler.get());
                tdoc.endAt = machine.expiresAt;
            }
            await handler.get();
            const { items, ...target } = handler.response.body;
            assert.deepEqual(items.map((row) => row.pid), [1, 2]);
            const put = {
                pid: 1, action: 'put', kind: 'program', language: 'cc', body: 'unsubmitted',
                operationId: 'first_edit', baseAnswerRev: items[0].answerRev, expectedRev: 0, problemRev: items[0].problemRev,
            };
            handler.request.body = { ...target, items: [put] };
            const writing = handler.post();
            await Promise.race([saving, writing]);
            const { withVigilIdentity } = require('../src/lib/set-participant-boundary') as typeof import('../src/lib/set-participant-boundary');
            const switched = withVigilIdentity('school', 202, async () => writes.push('switch'));
            await new Promise<void>((resolve) => setImmediate(resolve));
            release();
            await Promise.all([writing, switched]);
            handler.request.query.pid = '1';
            await handler.get();
            assert.equal(handler.response.body.items[0].lastOperationId, 'first_edit');
            assert.equal(handler.response.body.items[0].body, 'unsubmitted');
            handler.request.query.pid = '3';
            await assert.rejects(handler.get());
            handler.request.query.pid = '1';
            machine.vigilSessionId = 'reconnected';
            await assert.rejects(handler.get());
            machine.vigilSessionId = 's1';
            machine.bindingEpoch = 3;
            await assert.rejects(handler.get());
            handler.request.headers['x-vigil-page'] = `${pageTag}.3`;
            await assert.rejects(handler.post());
            machine.uid = 203;
            await assert.rejects(handler.get());
            machine.uid = 202;
            machine.active = false;
            await assert.rejects(handler.get());
            machine.active = true;
            paused = true;
            await assert.rejects(handler.get(), /paused/);
            if (plain) {
                assert.equal(target.roundId, `legacy.${status.startAt.getTime()}.0`);
                paused = false;
                submissions.push({ _id: 1, rid: new ObjectId() });
                await handler.get();
                assert.equal(handler.response.body.items[0].status, 'draft_conflict');
            } else if (legacy) {
                paused = false;
                tdoc.pids.push(3);
                official.push(...[1, 2].map((pid) => ({ pid, createdAt: new Date(), lockedKinds: ['single'] })));
                delete handler.request.query.pid;
                await handler.get();
                assert.deepEqual(handler.response.body.items.map((row) => row.pid), [1]);
                const { items: [program], ...current } = handler.response.body;
                for (const pid of [2, 3]) {
                    handler.request.query.pid = String(pid);
                    await assert.rejects(handler.get());
                    handler.request.body = { ...current, items: [{ ...put, pid }] };
                    await assert.rejects(handler.post());
                }
                handler.request.query.pid = '1';
                await handler.get();
                assert.equal(handler.response.body.items[0].body, 'unsubmitted');
                const previous = program.answerRev;
                submissions.push({ _id: 1, rid: new ObjectId() });
                await handler.get();
                assert.notEqual(handler.response.body.items[0].answerRev, previous);
                assert.equal(handler.response.body.items[0].status, 'draft_conflict');
            }
            assert.deepEqual(writes, ['contest.recoveryDrafts', 'switch']);
        } finally {
            loaded._load = original;
            delete require.cache[path];
            if (restoreGlobal) Object.defineProperty(globalThis, 'Hydro', restoreGlobal);
            else Reflect.deleteProperty(globalThis, 'Hydro');
        }
    });
}

it('recovers programming problems with absent/blank config or referenced source while rejecting corrupt YAML and missing reference targets (BUG-T09-B1)', async () => {
    const tid = new ObjectId();
    const now = Date.now();
    const tdoc = {
        domainId: 'school',
        docId: tid,
        rule: 'exam',
        pids: [11, 12, 13, 14, 15],
        beginAt: new Date(now - 120000),
        endAt: new Date(now + 60000),
        setConfig: { ...createDraftConfig('exam'), publication: 'published' },
    };
    const round = { _id: new ObjectId(), paperPids: [11, 12, 13, 14, 15], state: 'open', startedAt: new Date(now - 1000) };
    const machine = {
        domainId: 'school',
        contestId: tid,
        uid: 202,
        machineId: 'pc-1',
        vigilSessionId: 's1',
        active: true,
        expiresAt: tdoc.endAt,
        bindingEpoch: 1,
    };
    const problemDocs = new Map<number, Record<string, unknown>>([
        [11, { docId: 11, problemKind: 'programming' }], // config undefined
        [12, { docId: 12, problemKind: 'programming', config: '' }], // config blank
        [13, { docId: 13, problemKind: 'programming', reference: { domainId: 'bank', pid: 501 } }], // valid reference
        [14, { docId: 14, problemKind: 'programming', reference: { domainId: 'bank', pid: 999 } }], // missing reference target
        [15, { docId: 15, problemKind: 'programming', config: ':' }], // corrupt YAML
    ]);
    let draftStore: Record<string, unknown> | undefined;
    const db = {
        collection(name: string) {
            return {
                findOne: async () => (name === 'contest.rounds' ? round : null),
                find: () => ({ toArray: async () => (name === 'contest.recoveryDrafts' && draftStore ? [draftStore] : []) }),
                insertOne: async (row: Record<string, unknown>) => { draftStore = row; },
            };
        },
    };
    const restoreGlobal = Object.getOwnPropertyDescriptor(globalThis, 'Hydro');
    const loaded = Module as unknown as { _load: (request: string, parent: NodeModule, main: boolean) => unknown };
    const original = loaded._load;
    const path = require.resolve('../src/handler/exam-recovery-draft');
    const modules: Record<string, unknown> = {
        '../service/server': { Handler: class {} },
        '../service/db': { __esModule: true, default: db },
        '../model/contest': { get: async () => tdoc, getStatus: async () => ({ attend: 1 }), isClientFinished: () => false },
        '../model/contest-team': {},
        '../model/exam-control': {
            getParticipantControl: async () => ({ controlVersion: 4 }),
            assertParticipantCanWrite: async () => ({ control: { controlVersion: 4 } }),
        },
        '../model/paper-draft': { coll: { find: () => ({ toArray: async () => [] }) } },
        '../model/problem': {
            getMulti: (_domain: string, match: { docId: { $in: number[] } }, projection?: string[]) => ({
                batchSize: () => match.docId.$in.map((docId) => {
                    const row = problemDocs.get(docId)!;
                    if (!projection?.includes('reference') && row.reference) {
                        const { reference: _ignored, ...withoutRef } = row;
                        return withoutRef;
                    }
                    return row;
                }),
            }),
            get: async (domain: string, pid: number, _proj?: string[], rawConfig?: boolean) => {
                assert.equal(domain, 'bank');
                assert.equal(rawConfig, true);
                return pid === 501 ? { docId: 501, domainId: 'bank', config: 'langs:\n  - python3\n' } : null;
            },
        },
        '../model/record': { coll: { aggregate: () => ({ toArray: async () => [] }) } },
        '../model/system': { get: () => 4096 },
        '../model/set-round': { isActiveSupplementRound: () => false },
        '../lib/set-participation-access': {
            assertSetAudience: async () => undefined,
            assertSetParticipation: async () => ({ hasClient: true, status: { attend: 1 } }),
        },
    };
    try {
        loaded._load = function inject(id, parent, main) {
            if (Object.hasOwn(modules, id) && parent.filename.includes('exam-recovery-draft')) return modules[id];
            return original.call(this, id, parent, main);
        };
        Object.defineProperty(globalThis, 'Hydro', {
            configurable: true,
            value: { model: { vigilguard: { clientSessionKeyFromSession: () => 'login', currentClientSession: async () => machine } } },
        });
        delete require.cache[path];
        const endpoint = require(path) as typeof import('../src/handler/exam-recovery-draft');
        const routes = new Map<string, object>();
        await endpoint.apply({ Route: (_name, route, HandlerClass) => { routes.set(route, HandlerClass.prototype); } });
        const pageTag = createHash('sha256').update('vigil-page:s1').digest('hex');
        const handler: Endpoint = Object.assign(Object.create(routes.get('/paper/:tid/round/recovery-drafts')!), {
            checkPriv() {}, domain: { _id: 'school' }, user: { _id: 202 }, session: {},
            request: { params: { tid: tid.toHexString() }, query: {}, headers: { 'x-vigil-page': `${pageTag}.1` }, body: undefined as unknown },
            response: { addHeader() {} },
        });

        await handler.get();
        const { items, ...target } = handler.response.body;

        // 1. undefined config -> GET ?pid=11 and POST succeed
        handler.request.query = { pid: '11' };
        await handler.get();
        handler.request.query = {};
        handler.request.body = {
            ...target,
            items: [{
                pid: 11, action: 'put', kind: 'program', language: 'cc', body: 'int main(){}',
                operationId: 'op-undef', baseAnswerRev: items[0].answerRev, expectedRev: 0, problemRev: items[0].problemRev,
            }],
        };
        await handler.post();
        assert.equal((handler.response.body as { items: Array<{ status: string }> }).items[0].status, 'saved');

        // 2. blank '' config -> POST & GET ?pid=12 succeed
        handler.request.body = {
            ...target,
            items: [{
                pid: 12, action: 'put', kind: 'program', language: 'cc', body: 'print(1)',
                operationId: 'op-blank', baseAnswerRev: items[1].answerRev, expectedRev: 0, problemRev: items[1].problemRev,
            }],
        };
        await handler.post();
        handler.request.query = { pid: '12' };
        await handler.get();
        assert.equal(handler.response.body.items[0].pid, 12);

        // 3. cross-domain reference -> checks source config (rejects cc, accepts python3)
        handler.request.query = {};
        handler.request.body = {
            ...target,
            items: [{
                pid: 13, action: 'put', kind: 'program', language: 'cc', body: 'int main(){}',
                operationId: 'op-ref-bad-lang', baseAnswerRev: items[2].answerRev, expectedRev: 0, problemRev: items[2].problemRev,
            }],
        };
        await assert.rejects(handler.post(), (err: Error & { params?: unknown[] }) => err.name === 'ValidationError' && err.params?.[0] === 'lang');
        handler.request.body = {
            ...target,
            items: [{
                pid: 13, action: 'put', kind: 'program', language: 'python3', body: 'print(1)',
                operationId: 'op-ref-ok', baseAnswerRev: items[2].answerRev, expectedRev: 0, problemRev: items[2].problemRev,
            }],
        };
        await handler.post();

        // 4. missing reference target -> fail closed with ValidationError('config')
        handler.request.query = { pid: '14' };
        await assert.rejects(handler.get(), (err: Error & { params?: unknown[] }) => err.name === 'ValidationError' && err.params?.[0] === 'config');

        // 5. corrupt YAML config -> fail closed with ValidationError('config')
        handler.request.query = { pid: '15' };
        await assert.rejects(handler.get(), (err: Error & { params?: unknown[] }) => err.name === 'ValidationError' && err.params?.[0] === 'config');
    } finally {
        loaded._load = original;
        delete require.cache[path];
        if (restoreGlobal) Object.defineProperty(globalThis, 'Hydro', restoreGlobal);
        else Reflect.deleteProperty(globalThis, 'Hydro');
    }
});
