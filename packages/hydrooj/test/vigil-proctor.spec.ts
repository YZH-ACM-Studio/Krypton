import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import {
    parseVigilDiagnosticView, parseVigilNoticeSummary, parseVigilNoticeList, parseVigilProctorRequest,
} from '@hydrooj/common';

const tid = '66b800000000000000000901';
const notice = {
    tid, noticeId: 'notice1', audience: 'all', includeLater: true,
    kind: 'choice', message: '需要草稿纸吗？', options: [{ id: 'one', label: '需要' }, { id: 'two', label: '不用' }],
    expiresAt: '2026-12-30T08:10:00.000Z',
};
const target = { machineId: 'seat1', expectedSessionId: 's1', bindingEpoch: 2 };
const action = { action: 'send', notice, reason: '现场统计' };
const now = Date.parse(notice.expiresAt) - 10000;
const row = {
    uid: 8, machineId: 'seat1', sessionId: 's1', transport: 'sent', retryable: false, displayed: true, closed: false, state: 'answered', optionId: 'one',
};
const counts = {
    targets: 1, sent: 1, displayed: 1, answered: 1, expired: 0, failed: 0, unsupported: 0, offline: 0,
    unknown: 0, queued: 0, unread: 0, acknowledged: 0, closed: 0,
};
const response = { notice, students: [row], counts, options: { one: 1, two: 0 } };
const at = '2026-12-30T08:00:09.300012Z';
const summary = {
    buildId: 'test', policyRev: 2, trigger: 'manual', stage: 'screen', errorCode: 'encoder_failed',
    durationMs: 3400, queued: 4, queuedAt: at, memoryMiB: 123, firstAt: at, lastAt: at, occurrences: 1,
};

it('binds proctor writes to the authenticated teacher and displayed machine generation', () => {
    assert.deepEqual(parseVigilProctorRequest(action, tid, now), action);
    const single = { ...action, ...target, notice: { ...notice, audience: 'one', includeLater: false } };
    assert.deepEqual(parseVigilProctorRequest(single, tid, now), single);
    for (const invalid of [
        { ...action, actorUid: 7 }, { ...action, eventId: 'event' }, { ...action, ...target }, { ...single, bindingEpoch: 0 },
        { ...single, expectedSessionId: '' }, { ...action, notice: { ...notice, tid: 'other' } },
        { ...action, notice: { ...notice, audience: 'online' } }, { ...action, notice: { ...notice, kind: 'confirm' } },
        { ...action, notice: { ...notice, options: [notice.options[0], notice.options[0]] } },
        { action: 'collect', ...target, reason: '  ' }, { action: 'collect', ...target, reason: '查设备', raw: true },
    ]) assert.throws(() => parseVigilProctorRequest(invalid, tid, now));
    assert.throws(() => parseVigilProctorRequest(action, tid, now + 10001));
});

it('can read expired notices but rejects duplicates, foreign replies and inconsistent totals', () => {
    assert.deepEqual(parseVigilNoticeSummary(response, tid, 'notice1'), response);
    const list = { items: [{ notice, createdAt: at }], nextBefore: null };
    assert.deepEqual(parseVigilNoticeList(list, tid), list);
    assert.throws(() => parseVigilNoticeList(list, 'other'));
    for (const invalid of [
        { students: [row, row] }, { students: [{ ...row, optionId: 'extra' }] }, { counts: { ...counts, targets: 0 } },
        { students: [{ ...row, state: 'closed' }] }, { counts: { ...counts, acknowledged: 1 } },
        { options: { one: 0, two: 1 } }, { students: [{ ...row, uid: 0 }] },
    ]) assert.throws(() => parseVigilNoticeSummary({ ...response, ...invalid }, tid, 'notice1'));
    assert.throws(() => parseVigilNoticeSummary(response, tid, 'other'));
});

it('accepts only bounded diagnostic fields and distinguishes acceptance from a real report', () => {
    const view = { state: 'received', summary, faults: [{ ...summary, trigger: 'stream_failures' }] };
    assert.deepEqual(parseVigilDiagnosticView(view), view);
    for (const invalid of [
        { state: 'received', faults: [] }, { ...view, summary: {} }, { ...view, state: 'sent' },
        { ...view, faults: [summary] }, { ...view, summary: { ...summary, trace: 'sensitive' } },
        { ...view, summary: { ...summary, queuedAt: null } }, { ...view, summary: { ...summary, queued: null } },
        { ...view, summary: { ...summary, memoryMiB: -1 } }, { ...view, summary: { ...summary, stage: 'unknown' } },
    ]) assert.throws(() => parseVigilDiagnosticView(invalid));
});
