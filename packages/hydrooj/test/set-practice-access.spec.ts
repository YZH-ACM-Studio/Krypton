import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { createDraftConfig, evaluateContestAfterDeadline, type ParticipantAfterDeadlineFact } from '@hydrooj/common';

global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
const { PERM, PRIV } = require('../src/model/builtin');
const { NotAssignedError } = require('../src/error');
const Module = require('module');
const original = Module._load;
let doc: any, actor: any, status: any, selected: ObjectId | null, accepted: boolean, member: boolean;
let blockingParticipants: ParticipantAfterDeadlineFact[] = [];
const first = new ObjectId(); const last = new ObjectId();
let reads: string[];
const examControlId = require.resolve('../src/model/exam-control.ts');
const prevExamControl = require.cache[examControlId];
require.cache[examControlId] = {
    id: examControlId,
    filename: examControlId,
    loaded: true,
    exports: {
        resolveContestAfterDeadlineState: async (_d: string, _tid: ObjectId, now: Date, tdoc: any) =>
            evaluateContestAfterDeadline({
                contestEndAt: tdoc.endAt,
                bufferConfig: {
                    entryMode: tdoc.entryMode,
                    clientLoginBlockAfterMinutes: tdoc.clientLoginBlockAfterMinutes,
                    postExamBufferMinutes: tdoc.postExamBufferMinutes,
                },
                now,
                participants: blockingParticipants,
            }),
    },
} as NodeModule;
after(() => {
    if (prevExamControl) require.cache[examControlId] = prevExamControl;
    else delete require.cache[examControlId];
});
Module._load = function (name, parent, ...args) {
    if (parent?.filename.endsWith('/lib/set-practice.ts')) {
        if (name === '../model/contest') return { getStatus: async () => status };
        if (name === '../model/set-round') {
 return {
            createParticipantScoreReader: () => async (uid) => { reads.push(`score:${uid}`); return { setRoundId: selected }; },
            participantKey: (uid) => `u:${uid}`,
            listRounds: async () => [{ _id: first, paperPids: [1] }, { _id: last, paperPids: [2] }],
        };
}
        if (name === './container-visibility') return { decideContainerVisibility: async () => 'student' };
        if (name === './course-exam-gate') return { assertCourseExamWatchGate: async () => {} };
        if (name === './set-participation-access') {
            return {
                assertSetAudience: async (_domain, _doc, _user, _purpose, audience) => {
                    assert.equal(audience, 'participant');
                    if (!member) throw new NotAssignedError();
                },
            };
        }
        if (name === './set-permissions') return { canUseSetCapability: async () => accepted };
    }
    return original.call(this, name, parent, ...args);
};
const { practicePaperFor, requirePracticePaper } = require('../src/lib/set-practice') as typeof import('../src/lib/set-practice');
Module._load = original;
const end = new Date('2026-11-01T10:00Z');
beforeEach(() => {
    const cfg = createDraftConfig('homework');
    doc = { domainId: 'd', docId: new ObjectId(), pids: [1, 2], rule: 'homework', beginAt: new Date(+end - 3600000),
        endAt: end, setConfig: { ...cfg, publication: 'published', settings: { ...cfg.settings, late: { enabled: false, practice: true } } } };
    actor = { domain: { _id: 'd' }, session: {}, user: { _id: 7, group: [], own: () => false,
        hasPriv: (p) => p === PRIV.PRIV_USER_PROFILE, hasPerm: (p) => ![PERM.PERM_EDIT_HOMEWORK, PERM.PERM_EDIT_CONTEST].includes(p) } };
    status = null;
    selected = null;
    accepted = true;
    member = true;
    reads = [];
    blockingParticipants = [];
    (global.Hydro.model as any).vigilguard = { clientSessionKeyFromSession: (s) => s.key || 'normal', currentClientSession: async (key) => key === 'bound' ? { active: true } : null };
});
describe('post-deadline practice access', () => {
    it('admits a missed fixed assignment exactly at the shared deadline without issuing a paper', async () => {
        assert.equal(await practicePaperFor(actor, doc, new Date(+end - 1)), null);
        assert.deepEqual(await practicePaperFor(actor, doc, end), { key: 'fixed', pids: [1, 2] });
        assert.deepEqual(reads, ['score:7']); assert.equal(status, null);
    });
    it('denies a draft, a closed setting, a read-only role, an outsider and an unused invite', async () => {
        doc.setConfig.publication = 'draft'; assert.equal(await practicePaperFor(actor, doc, end), null);
        doc.setConfig.publication = 'published'; doc.setConfig.settings.late = { enabled: false };
        assert.equal(await practicePaperFor(actor, doc, end), null);
        doc.setConfig.settings.late.practice = true;
        accepted = false;
        assert.equal(await practicePaperFor(actor, doc, end), null);
        accepted = true;
        member = false;
        assert.equal(await practicePaperFor(actor, doc, end), null);
        member = true;
        doc._code = 'invite';
        assert.equal(await practicePaperFor(actor, doc, end), null);
        assert.deepEqual(reads, []);
    });
    it('restricts all problem reads to the currently scoring official paper', async () => {
        doc.setConfig.purpose = 'exam';
        assert.equal(await practicePaperFor(actor, doc, end), null);
        selected = first;
        assert.deepEqual(await requirePracticePaper(actor, doc, 1), { key: first.toHexString(), pids: [1] });
        await assert.rejects(requirePracticePaper(actor, doc, 2));
        selected = last; await assert.rejects(requirePracticePaper(actor, doc, 1));
        assert.deepEqual((await requirePracticePaper(actor, doc, 2)).pids, [2]);
    });
    it('waits for proctor release and only opens in an ordinary browser', async () => {
        doc.entryMode = 'client_required';
        doc.clientLoginBlockAfterMinutes = 30;
        selected = first;
        assert.equal(await practicePaperFor(actor, doc, new Date(+end + 1799999)), null);
        assert.deepEqual((await practicePaperFor(actor, doc, new Date(+end + 1800000)))?.pids, [1]);
        actor.session.key = 'bound'; assert.equal(await practicePaperFor(actor, doc, new Date(+end + 1800000)), null);
    });
    it('never derives a legacy grant from historical contest flags', async () => {
        delete doc.setConfig; doc.allowPostContestPractice = true;
        assert.equal(await practicePaperFor(actor, doc, end), null);
        doc.legacyDeadline = { revision: 2, late: { enabled: false, practice: true } };
        assert.equal((await practicePaperFor(actor, doc, end))?.key, 'fixed');
        doc.rule = 'exam'; assert.equal(await practicePaperFor(actor, doc, end), null);
        status = { startAt: doc.beginAt.toISOString() }; assert.deepEqual((await practicePaperFor(actor, doc, end))?.pids, [1, 2]);
    });
    it('waits for web postExamBufferMinutes and active extended participants before opening practice', async () => {
        doc.entryMode = 'open';
        doc.postExamBufferMinutes = 10;
        assert.equal(await practicePaperFor(actor, doc, end), null);
        assert.equal(await practicePaperFor(actor, doc, new Date(+end + 10 * 60_000 - 1)), null);
        assert.deepEqual(await practicePaperFor(actor, doc, new Date(+end + 10 * 60_000)), { key: 'fixed', pids: [1, 2] });

        // Active extended student blocks everyone until their deadline passes (A04/A06)
        blockingParticipants = [{ roundState: 'open', effectiveDeadline: new Date(+end + 20 * 60_000) }];
        assert.equal(await practicePaperFor(actor, doc, new Date(+end + 10 * 60_000)), null);
        assert.equal(await practicePaperFor(actor, doc, new Date(+end + 20 * 60_000 - 1)), null);
        assert.deepEqual(await practicePaperFor(actor, doc, new Date(+end + 20 * 60_000)), { key: 'fixed', pids: [1, 2] });
    });
    it('fails closed when participationMode is team even if practice flags are present', async () => {
        doc.participationMode = 'team';
        assert.equal(await practicePaperFor(actor, doc, end), null);
        delete doc.setConfig;
        doc.legacyDeadline = { revision: 2, late: { enabled: false, practice: true } };
        assert.equal(await practicePaperFor(actor, doc, end), null);
    });
});
