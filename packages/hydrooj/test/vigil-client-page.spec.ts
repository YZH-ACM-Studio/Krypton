import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { ObjectId } from 'mongodb';
import { pendingVigilPage, pendingVigilSection, resolveVigilPage } from '../src/lib/vigil-page';

const tid = new ObjectId();
const row = {
    vigilSessionId: 'exam-test-42', machineId: 'pc', domainId: 'lab', uid: 42, contestId: tid, bindingEpoch: 1,
    active: true, expiresAt: new Date(Date.now() + 30000),
};
const identity = { sid: 'nonpublic', uid: 42, domainId: 'lab', vigilSessionId: row.vigilSessionId };
const workspace = { mode: 'client', tid: String(tid), window: { startAt: null }, locked: { reason: 'need_start' } };

it('only the latest visible, matching workspace can report and raw credentials stay off the page', () => {
    const page = pendingVigilPage(identity, workspace, row);
    assert.ok(page);
    assert.equal(page.stage, 'waitingVisible');
    assert.ok(!JSON.stringify(page).includes(identity.sid));
    assert.ok(!JSON.stringify(page).includes(identity.vigilSessionId));
    assert.ok(!JSON.stringify(page).includes(row.machineId));
    assert.equal(resolveVigilPage(page, identity, row)?.tid, String(tid));
    for (const wrong of [{ uid: 7 }, { sid: 'other' }, { domainId: 'elsewhere' }, { vigilSessionId: 'other' }]) {
        assert.equal(resolveVigilPage(page, { ...identity, ...wrong }, row), null);
    }
    for (const wrong of [{ active: false }, { uid: 7 }, { bindingEpoch: 3 }, { machineId: 'other' },
        { expiresAt: new Date(1) }, { contestId: new ObjectId() }]) {
        assert.equal(resolveVigilPage(page, identity, { ...row, ...wrong }), null);
    }
    assert.equal(resolveVigilPage({ ...page, stage: 'roundOpened' }, identity, row), null);
    const obscured = pendingVigilPage(identity, {
        ...workspace, locked: null, window: { startAt: new Date().toISOString() },
        examControl: { obscurePaper: true, readiness: { blocking: ['recording'] } },
    }, row);
    assert.equal(obscured?.stage, 'waitingVisible');
    const newer = pendingVigilPage(identity, { ...workspace, locked: null, window: { startAt: new Date().toISOString() } }, row);
    assert.equal(newer?.stage, 'roundOpened');
    assert.equal(resolveVigilPage(page, identity, row), null);
    assert.equal(resolveVigilPage(newer, identity, row)?.stage, 'roundOpened');
});

it('a selector cannot signal a directed waiting room and previews never report', () => {
    const page = pendingVigilPage(identity, null, row);
    assert.equal(page?.stage, 'selectorVisible');
    assert.equal(resolveVigilPage({ ...page, tid: String(tid), stage: 'waitingVisible' }, identity, row), null);
    assert.equal(pendingVigilPage(identity, { ...workspace, mode: 'preview' }, row), null);
    assert.equal(pendingVigilPage(identity, { ...workspace, tid: String(new ObjectId()) }, row), null);
    assert.equal(pendingVigilPage(identity, { ...workspace, locked: { reason: 'client_only' } }, row), null);
});

it('issues a new proof for a rendered bound exam section without opening a round', () => {
    const mode = { tid: String(tid), enabled: true, contentTemplate: 'contest_print.html', previewMode: false };
    const before = pendingVigilPage(identity, workspace, row);
    const print = pendingVigilSection(identity, mode, row);
    assert.ok(print && before && print.page > before.page);
    assert.equal(print.stage, 'waitingVisible');
    assert.equal(resolveVigilPage(before, identity, row), null);
    assert.ok(resolveVigilPage(print, identity, row));
    const opened = pendingVigilSection(identity, { ...mode, examControl: {
        tid: String(tid), roundState: 'open', obscurePaper: false, startedAt: new Date().toISOString(),
    } }, row);
    assert.equal(opened?.stage, 'roundOpened');
    assert.equal(pendingVigilSection(identity, { ...mode, tid: 'other' }, row), null);
    assert.equal(pendingVigilSection(identity, { ...mode, previewMode: true }, row), null);
    assert.equal(pendingVigilSection(identity, mode, { ...row, active: false }), null);
});
