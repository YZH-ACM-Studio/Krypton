import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import Module from 'node:module';
import { it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, type VigilFinishResult } from '@hydrooj/common';
import type { FinishRecord, MirrorRequest } from '../src/model/exam-finish-intent';

interface Endpoint {
    request: { body: object };
    response: { body: { preview: { operationId: string; revision: string; action: string; roundId?: string }; result: VigilFinishResult } };
    post(): Promise<void>;
}

async function setup(t: import('node:test').TestContext, mode: 'configured' | 'legacy' | 'selector' | 'member' | 'captain' | 'plain' = 'configured') {
    const tid = new ObjectId();
    const teamId = new ObjectId();
    const team = mode === 'member' || mode === 'captain';
    const config = { ...createDraftConfig('exam'), publication: 'published' };
    config.settings.earlyHandIn = true;
    config.settings.retake.extra = 0;
    const tdoc = {
        domainId: 'school', docId: tid, rule: mode === 'plain' ? 'acm' : 'exam', pids: [1],
        beginAt: new Date(Date.now() - 3600_000), endAt: new Date(Date.now() + 3600_000),
        ...mode === 'configured' || team ? { setConfig: config } : {},
    };
    const status: Record<string, unknown> = { attend: 1, startAt: new Date(Date.now() - 1000) };
    const round = {
        _id: new ObjectId(), roundNo: 2, paperPids: [1], state: 'open', startedAt: status.startAt, judgePending: false,
        closeReason: '', closedAt: null as Date | null, finishOperationId: '', supplementPids: [] as number[],
    };
    const client = {
        uid: 202, domainId: 'school', contestId: mode === 'selector' ? null : tid, bindingEpoch: 3,
        expiresAt: tdoc.endAt, machineId: 'machine', vigilSessionId: 'active', active: true,
        ...team ? { participationMode: 'team', teamRole: mode, teamId, teamRevision: 2, capabilities: { canSubmit: mode === 'captain' } } : {},
    };
    const changes = {
        beforeWrite: () => {}, afterFinalize: () => {}, brokenReply: false, answer: 1, control: 0, version: 7, started: true,
    };
    const rows = new Map<string, FinishRecord>();
    const writes: string[] = [];
    const calls: MirrorRequest[] = [];
    const restore = Object.getOwnPropertyDescriptor(globalThis, 'Hydro');
    const loaded = Module as unknown as { _load: (id: string, parent: NodeModule, main: boolean) => unknown };
    const original = loaded._load;
    const path = require.resolve('../src/handler/exam-finish-intent');
    const modules: Record<string, unknown> = {
        '../service/server': { Handler: class {
            user = { _id: 202 };
            domain = { _id: 'school' };
            session = { examSessionId: 'active' };
            request = {};
            response = {};
            checkPriv() {}
        } },
        '../model/builtin': { PRIV: { PRIV_USER_PROFILE: 1 } },
        '../model/contest': {
            get: async () => tdoc, getStatus: async () => status, isClientFinished: () => !!status.clientFinishedAt,
            markClientFinished: async (domain: string, id: ObjectId, uid: number, mark: { operationId: string }) => {
                assert.equal(domain, 'school');
                assert.ok(tid.equals(id));
                assert.equal(uid, 202);
                writes.push('mark');
                Object.assign(status, { clientFinishedAt: new Date(), clientFinishedOperationId: mark.operationId });
            },
        },
        '../model/contest-team': { getTeamByMember: async () => ({ teamId, captainUid: mode === 'captain' ? 202 : 204, revision: 2 }) },
        '../model/contest-participation': { getParticipationMode: () => team ? 'team' : 'individual', isTeamBatchFinalizationPending: () => false },
        '../model/exam-control': { getParticipantControl: async () => ({ controlVersion: changes.control }) },
        '../model/set-round': {
            isActiveSupplementRound: () => round.supplementPids.length > 0,
            listRounds: async () => changes.started ? [round] : [],
        },
        '../model/problem': { getMulti: () => ({ toArray: async () => [{ docId: 1, structureRevision: changes.version }] }) },
        '../service/db': { collection: (name: string) => {
            assert.equal(name, 'contest.finishIntents');
            return {
                findOne: async ({ _id }: FinishRecord) => rows.get(_id) ?? null,
                insertOne: async (row: FinishRecord) => { assert.ok(!rows.has(row._id)); rows.set(row._id, row); },
                replaceOne: async ({ _id, version }: FinishRecord, row: FinishRecord) => {
                    assert.equal(rows.get(_id)?.version, version);
                    rows.set(_id, row);
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            };
        } },
        '../service/vigil-bridge': { mirrorVigilFinish: async (msg: MirrorRequest) => {
            calls.push(msg);
            if (msg.phase === 'begin') {
                changes.beforeWrite();
                return { result: { operationId: msg.intent.operationId, state: 'pending' }, disposition: 'pending' };
            }
            if (msg.phase !== 'settle') throw new Error('unexpected status');
            return { result: msg.result, disposition: msg.result.state === 'rejected' ? 'rejected'
                : msg.result.next !== 'exit' ? 'continue' : msg.intent.action === 'leave' ? 'left' : 'ended' };
        } },
        './exam-recovery-draft': {
            issuedFor: async () => ({
                id: mode === 'legacy' ? `legacy.${Number(status.startAt)}.0` : round._id.toHexString(),
                pids: [1], deadline: tdoc.endAt, controlVersion: changes.control,
                mode: round.supplementPids.length ? 'supplement' : 'regular',
                answerRevs: new Map([[1, String(changes.answer)]]),
            }),
        },
        './paper': { finalizePaperForUser: async (_domain: string, id: ObjectId, uid: number,
            opts: { expectedControlVersion: number; finishOperationId: string }) => {
            assert.ok(tid.equals(id));
            assert.equal(uid, 202);
            assert.equal(opts.expectedControlVersion, changes.control);
            assert.ok(opts.finishOperationId);
            writes.push('finalize');
            if (mode === 'legacy') {
 Object.assign(status, {
                paperFinalizedAt: new Date(), examAttemptsUsed: 1, closeReason: 'student_hand_in', finishOperationId: opts.finishOperationId,
            });
} else {
 Object.assign(round, {
                state: 'closed', closedAt: new Date(), closeReason: 'student_hand_in', finishOperationId: opts.finishOperationId, supplementPids: [],
            });
}
            changes.afterFinalize();
            if (changes.brokenReply) throw new Error('post-write');
        } },
    };
    t.after(() => {
        loaded._load = original;
        delete require.cache[path];
        if (restore) Object.defineProperty(globalThis, 'Hydro', restore);
        else Reflect.deleteProperty(globalThis, 'Hydro');
    });
    loaded._load = function inject(id, parent, main) {
        if (parent.filename === path && Object.hasOwn(modules, id)) return modules[id];
        return original.call(this, id, parent, main);
    };
    Object.defineProperty(globalThis, 'Hydro', { configurable: true, value: { model: { vigilguard: {
        clientSessionKeyFromSession: () => 'login', currentClientSession: async () => client,
    } } } });
    delete require.cache[path];
    const { ClientFinishHandler, lookupClientFinishes } = require(path);
    const handler: Endpoint = new ClientFinishHandler();
    const post = async (request: object) => {
        handler.request.body = { sessionTag: createHash('sha256').update('vigil-page:active').digest('hex'), bindingEpoch: 3, ...request };
        await handler.post();
        return handler.response.body;
    };
    const preview = async () => (await post({ phase: 'preview', editRev: 'edit.1' })).preview;
    const confirm = async ({ operationId, revision }: { operationId: string; revision: string }) =>
        (await post({ phase: 'confirm', attempt: 0, revision, operationId, editRev: 'edit.1' })).result;
    return { preview, confirm, changes, calls, writes, round, config, client, lookupClientFinishes, status, tdoc };
}

for (const mode of ['legacy', 'configured'] as const) {
    it(`${mode} hand-in recovers the exact committed operation after a response failure`, async (t) => {
        const f = await setup(t, mode);
        f.changes.brokenReply = true;
        const preview = await f.preview();
        assert.equal(preview.action, 'handIn');
        const result = await f.confirm(preview);
        assert.deepEqual(result, { operationId: preview.operationId, state: 'accepted', next: 'exit' });
        assert.deepEqual(await f.confirm(preview), result);
        assert.deepEqual(f.writes, ['finalize', 'mark']);
        const { intent } = f.calls[0];
        const reply = await f.lookupClientFinishes({ intents: [intent, { ...intent, uid: 203 }] });
        assert.deepEqual(reply.items[0].result, result);
        assert.equal(reply.items[0].closure.closeReason, 'student_hand_in');
        assert.equal(reply.items[1].result.state, 'unknown');
        await assert.rejects(f.lookupClientFinishes({ intents: Array.from({ length: 65 }).fill(intent) }));
    });
}
for (const mode of ['selector', 'member', 'plain'] as const) {
    it(`${mode} exit never closes a paper or creates a round`, async (t) => {
        const f = await setup(t, mode);
        const preview = await f.preview();
        assert.equal(preview.action, mode === 'member' ? 'member' : mode === 'plain' ? 'end' : 'leave');
        assert.equal((await f.confirm(preview)).state, 'accepted');
        assert.deepEqual(f.writes, mode === 'selector' ? [] : ['mark']);
        assert.equal('roundNo' in f.calls[0].intent, false);
    });
}
it('a captain can submit the supplement at the revision that revoked the original finish', async (t) => {
    const f = await setup(t, 'captain');
    f.round.state = 'closed';
    f.round.supplementPids.push(1);
    f.changes.control = 3;
    const preview = await f.preview();
    assert.equal((await f.confirm(preview)).state, 'accepted');
    assert.equal(f.calls[0].intent.controlVersion, 3);
    assert.deepEqual(f.writes, ['finalize', 'mark']);
});

it('returns an explicit refusal if early hand-in stops being legal before a retry', async (t) => {
    const f = await setup(t);
    const preview = await f.preview();
    f.config.settings.earlyHandIn = false;
    assert.equal((await f.confirm(preview)).state, 'rejected');
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.writes, []);
});

it('a remaining retake goes to overview, then leave ends the login only', async (t) => {
    const f = await setup(t);
    f.config.settings.retake = { ...f.config.settings.retake, extra: 2, onlyAfterFail: true, passScore: 60 };
    f.round.judgePending = true;
    assert.deepEqual((await f.confirm(await f.preview())).next, 'overview');
    assert.equal((await f.preview()).action, 'leave');
    assert.equal((await f.confirm(await f.preview())).next, 'exit');
    assert.deepEqual(f.writes, ['finalize']);
});
it('unstarted students may leave, early hand-in requires permission, supplement targets only its own mode', async (t) => {
    const f = await setup(t);
    f.changes.started = false;
    assert.equal((await f.preview()).action, 'leave');
    f.changes.started = true;
    f.config.settings.earlyHandIn = false;
    await assert.rejects(f.preview());
    f.config.settings.earlyHandIn = true;
    f.round.state = 'closed';
    f.round.supplementPids.push(1);
    const preview = await f.preview();
    assert.equal((await f.confirm(preview)).state, 'accepted');
    assert.ok(f.calls[0].intent.action === 'handIn' && f.calls[0].intent.mode === 'supplement');
});
for (const change of ['answer', 'version', 'control', 'machine'] as const) {
    it(`rechecks ${change} after Vigil registration under the write boundary`, async (t) => {
        const f = await setup(t);
        f.changes.beforeWrite = () => {
            if (change === 'machine') f.client.bindingEpoch++;
            else f.changes[change]++;
        };
        assert.equal((await f.confirm(await f.preview())).state, 'rejected');
        assert.deepEqual(f.writes, []);
    });
}

for (const rule of ['acm', 'homework']) {
    it(`leaving a legacy ${rule} waiting room keeps future admission`, async (t) => {
        const f = await setup(t, 'plain');
        f.tdoc.rule = rule;
        delete f.status.startAt;
        const preview = await f.preview();
        assert.equal(preview.action, 'leave');
        assert.equal((await f.confirm(preview)).state, 'accepted');
        assert.deepEqual(f.writes, []);
        assert.equal(f.calls.at(-1)?.intent.action, 'leave');
        assert.equal(f.status.clientFinishedAt, undefined);
    });
}

for (const mode of ['legacy', 'configured'] as const) {
    it(`${mode} hand-in recovers after post-commit crash even if controlVersion advances before resolve`, async (t) => {
        const f = await setup(t, mode);
        f.changes.brokenReply = true;
        f.changes.afterFinalize = () => {
            f.changes.control += 1;
        };
        const preview = await f.preview();
        assert.equal(preview.action, 'handIn');
        const result = await f.confirm(preview);
        assert.deepEqual(result, { operationId: preview.operationId, state: 'accepted', next: 'exit' });
        const { intent } = f.calls[0];
        const reply = await f.lookupClientFinishes({ intents: [intent] });
        assert.deepEqual(reply.items[0].result, result);
    });
}

it('supplement hand-in remains allowed when earlyHandIn is disabled after initial round', async (t) => {
    const f = await setup(t, 'configured');
    f.config.settings.earlyHandIn = false;
    f.round.state = 'closed';
    f.round.supplementPids.push(1);
    const preview = await f.preview();
    assert.equal(preview.action, 'handIn');
    assert.equal((preview as { mode?: string }).mode, 'supplement');
    const result = await f.confirm(preview);
    assert.deepEqual(result, { operationId: preview.operationId, state: 'accepted', next: 'exit' });
    assert.ok(f.calls[0].intent.action === 'handIn' && f.calls[0].intent.mode === 'supplement');
});
