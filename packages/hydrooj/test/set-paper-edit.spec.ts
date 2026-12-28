import assert from 'node:assert/strict';
import { beforeEach, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, projectStudentContestTdoc, setDrawRounds, setDrawShortages } from '@hydrooj/common';
import { ValidationError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { copiedHintOverrides, hintOverrideFor, planFormHintOverrides, planHintOverrides } from '../src/lib/set-hint-overrides';
import { sanitizeCopiedSetDraw } from '../src/lib/set-publication';
import { planSetSettingsUpdate } from '../src/lib/set-settings-edit';

const Module = require('module');
const originalLoad = Module._load;
let issued: { participantKey: string; paperPids: number[]; roundNo?: number; legacy?: { scoreLocked: boolean } }[];
const bank = { getList: async (_domain: string, pids: number[]) => Object.fromEntries(pids.map((pid) => [
    pid, { docId: pid, problemKind: 'programming', config: { type: 'default', maxScore: pid === 1 ? 10 : 100 } },
])) };
Module._load = function load(request: string, parent: NodeModule, main: boolean) {
    if (/\/set-paper-edit\.ts$|\/set-publish-facts\.ts$/.test(parent.filename)) {
        if (request === '../model/problem') return { __esModule: true, default: bank };
        if (request === '../service/db') return { __esModule: true, default: { collection: () => ({ find: () => ({ toArray: async () => issued }) }) } };
    }
    return originalLoad.call(this, request, parent, main);
};
let plan: typeof import('../src/lib/set-paper-edit').planPaperPointsEdit;
let planForm: typeof import('../src/lib/set-basic-edit').planSetPaperEdit;
try {
    ({ planPaperPointsEdit: plan } = require('../src/lib/set-paper-edit'));
    ({ planSetPaperEdit: planForm } = require('../src/lib/set-basic-edit'));
} finally {
    Module._load = originalLoad;
}

let doc: Tdoc;
let edit: { revision: number; target: number | null; points: Record<number, number>; excluded: number[]; quotas: { programming: number } | null };
const save = (fields: object = {}, pids = doc.pids) => plan(doc, pids, JSON.stringify({ ...edit, ...fields }), 17);
beforeEach(() => {
    const config = createDraftConfig('homework');
    config.publication = 'published';
    doc = { _id: new ObjectId(), docType: 30, title: '配分验证', content: '', owner: 17, attend: 0, rule: 'homework', duration: 0, domainId: 'test', docId: new ObjectId(), beginAt: new Date('2026-11-01'), endAt: new Date('2026-11-30'),
        pids: [1, 2, 3], score: { 1: 20, 2: 60, 3: 30 }, setConfig: config };
    edit = { revision: config.revision, target: null, points: { 1: 2, 2: 60, 3: 30 }, excluded: [], quotas: null };
    issued = [];
});

it('saves an advisory target without converting legacy marks, then adopts local marks after an explicit change', async () => {
    const hint = await save({ target: 100 });
    assert.equal(hint.patch?.setTargetScore, 100);
    assert.equal(hint.patch?.setPoints, undefined);
    assert.equal(hint.needsRecalc, false);
    const converted = await save({ points: { ...edit.points, 1: 20.05 } });
    assert.deepEqual(converted.patch?.setPoints?.[1], { rawMax: 10, points: 20.05 });
    assert.deepEqual(converted.patch?.setPoints?.[2], { rawMax: 100, points: 60, fromLegacyWeight: true });
    assert.deepEqual(doc.score, { 1: 20, 2: 60, 3: 30 });
    assert.deepEqual(converted.changedPids, [1]);
    await assert.rejects(save({ points: { ...edit.points, 1: 2.555 } }));
    await assert.rejects(save({ revision: 999, target: 100 }));
});

it('deduplicates impacted students, preserves locked grades and binds the reason to the current impact', async () => {
    issued = [{ participantKey: 'u:1', paperPids: [1, 2] }, { participantKey: 'u:1', paperPids: [1, 2] },
        { participantKey: 'u:2', paperPids: [2, 3] }, { participantKey: 'u:3', paperPids: [1, 3], legacy: { scoreLocked: true } }];
    edit.excluded = [1];
    const { confirmation } = await save();
    assert.ok(confirmation);
    assert.equal(confirmation.participants, 1);
    assert.equal(confirmation.locked, 1);
    assert.deepEqual(confirmation.changes, ['62 → 60']);
    await assert.rejects(save({ confirm: confirmation.fingerprint, reason: '  ' }));
    issued.push({ participantKey: 'u:4', paperPids: [1, 3] });
    const refreshed = await save({ confirm: confirmation.fingerprint, reason: '题意冲突' });
    assert.ok(refreshed.confirmation);
    assert.equal(refreshed.confirmation.participants, 2);
    const saved = await save({ confirm: refreshed.confirmation.fingerprint, reason: '题意冲突' });
    assert.equal(saved.audit?.reason, '题意冲突');
    assert.equal(saved.patch?.setConfig?.publication, 'published');
    assert.ok(saved.patch?.statusRecalcToken);
    assert.deepEqual(saved.patch.setPoints?.[1], { rawMax: 10, points: 2, excluded: true });
    assert.deepEqual(issued[0].paperPids, [1, 2]);
    assert.ok(saved.revision);
    doc = { ...doc, ...saved.patch };
    edit.revision = saved.revision;
    edit.excluded = [];
    const undo = await save();
    assert.deepEqual(undo.confirmation?.changes, ['30 → 32', '60 → 62']);
});

it('refuses a zero-point issued paper, an unreachable pass mark and physical removal of issued questions', async () => {
    issued = [{ participantKey: 'u:1', paperPids: [1] }];
    await assert.rejects(save({ excluded: [1] }));
    await assert.rejects(save({ points: { 2: 60, 3: 30 } }, [2, 3]));
    issued[0].paperPids = [1, 3];
    doc.setConfig.settings.retake.passScore = 32;
    await assert.rejects(save({ excluded: [1] }));
    doc.setConfig.settings.retake.passScore = 30;
    assert.ok((await save({ excluded: [1] })).confirmation);
});

it('allows a withdrawal and replacement or lower draw quota in the same edit', async () => {
    doc.setConfig.settings.draw = { ...doc.setConfig.settings.draw, enabled: true, redrawEachRound: false, quotas: { programming: 3 } };
    issued = [{ participantKey: 'u:1', paperPids: [1, 2, 3] }];
    edit.excluded = [1];
    edit.quotas = { programming: 3 };
    await assert.rejects(save());
    assert.ok((await save({ quotas: { programming: 2 } })).confirmation);
    assert.ok((await save({ points: { ...edit.points, 4: 15 } }, [1, 2, 3, 4])).confirmation);
    edit.excluded = [];
    await assert.rejects(save({ quotas: { programming: 2 } }));
    doc.setConfig.settings.codePolicy = 'acm';
    await assert.rejects(save());
});

const arrayPool = { id: 'arrays', name: '数组', kind: 'programming' as const, pids: [2, 3], count: 1 };

it('refuses to acknowledge a stale paper after settings alone change the draw shortage', async () => {
    doc.setConfig.publication = 'draft';
    doc.setConfig.settings.draw = { ...doc.setConfig.settings.draw, enabled: true, pools: [arrayPool], allowRepeatAcrossRounds: false };
    const settings = doc.setConfig.settings;
    const request = { ...edit, points: { ...edit.points, 3: 60 }, pools: [arrayPool] };
    doc.setPoints = { 1: { rawMax: 10, points: 2 }, 2: { rawMax: 100, points: 60 }, 3: { rawMax: 100, points: 60 } };
    const kinds = new Map(doc.pids.map((pid) => [pid, 'programming' as const]));
    assert.deepEqual(setDrawShortages(settings, doc.pids, kinds), []);
    doc.setConfig = planSetSettingsUpdate(doc.setConfig, { ...settings, retake: { ...settings.retake, extra: 2 } }, 0, edit.revision).setConfig;
    assert.equal(setDrawShortages(doc.setConfig.settings, doc.pids, kinds)[0]?.missing, 1);
    const submit = (fields: object) => planForm(doc, doc.pids, undefined, JSON.stringify({ ...request, ...fields }), 17);
    const stale = (error: unknown) => error instanceof ValidationError && /试卷已被修改/.test(error.params[2]);
    await assert.rejects(submit({}), stale);
    await assert.rejects(submit({ drawRounds: setDrawRounds(doc.setConfig.settings) }), stale);
    doc.statusRecalcToken = 'settings-recalc';
    await assert.rejects(submit({ drawRounds: setDrawRounds(settings) }), stale);
    await assert.rejects(submit({}), stale);
    const fresh = await submit({ revision: doc.setConfig.revision, drawRounds: setDrawRounds(doc.setConfig.settings) });
    assert.equal(fresh.revision, doc.setConfig.revision);
});

it('allows only the exact preceding paper to retry unfinished recalculation at the same draw count', async () => {
    doc = { ...doc, rule: 'contest', setConfig: { ...createDraftConfig('exam'), revision: 5 } };
    edit.revision = doc.setConfig.revision;
    doc.setConfig.settings.draw = { ...doc.setConfig.settings.draw, enabled: true, pools: [arrayPool], allowRepeatAcrossRounds: false };
    doc.setConfig.settings.retake.extra = 2;
    const request = { ...edit, points: { ...edit.points, 3: 60 }, pools: [arrayPool], drawRounds: setDrawRounds(doc.setConfig.settings) };
    const submit = (fields: object = {}) => planForm(doc, doc.pids, undefined, JSON.stringify({ ...request, ...fields }), 17);
    const committed = await submit();
    assert.ok(committed.patch?.statusRecalcToken);
    doc = { ...doc, ...committed.patch };
    const retry = await submit();
    assert.equal(retry.revision, edit.revision + 1);
    assert.deepEqual(retry.changedPids, doc.pids);
    assert.equal(retry.needsRecalc, true);
    await assert.rejects(submit({ target: 100 }), ValidationError);
    await assert.rejects(submit({ revision: edit.revision - 1 }), ValidationError);
    await assert.rejects(submit({ drawRounds: 1 }), ValidationError);
    delete doc.statusRecalcToken;
    await assert.rejects(submit(), ValidationError);
    doc.autoHidePendingPids = [2];
    const visibility = await submit();
    assert.equal(visibility.revision, retry.revision);
    assert.equal(visibility.needsRecalc, false);
});

it('lets the composer repair a mixed-score draft after a historical policy change removed its marks', async () => {
    doc.setConfig.publication = 'draft';
    doc.setConfig.settings.draw = { ...doc.setConfig.settings.draw, enabled: true, pools: [{ ...arrayPool, pids: [2, 3, 4] }] };
    const repair = { pools: [arrayPool], points: { 1: 2, 2: 10, 3: 10 } };
    await assert.rejects(save({ pools: [arrayPool] }), ValidationError);
    await assert.rejects(save({ ...repair, revision: edit.revision - 1 }), ValidationError);
    const { patch } = await save(repair);
    assert.deepEqual(patch?.setConfig?.settings.draw.pools, [arrayPool]);
    assert.equal(patch?.setConfig?.revision, edit.revision + 1);
    assert.equal(patch?.setPoints?.[2]?.points, 10);
    assert.equal(patch?.setPoints?.[3]?.points, 10);
});

it('requires explicit draw removal to repair an old ACM draft and rejects edits to hidden pools', async () => {
    const config = createDraftConfig('exam');
    const disabled = config.settings.draw;
    config.settings.draw = { ...disabled, enabled: true, pools: [arrayPool] };
    const acm = { ...config.settings, codePolicy: 'acm' as const };
    assert.throws(() => planSetSettingsUpdate(config, acm, 0), /set_config_acm_draw/);
    assert.throws(() => planSetSettingsUpdate(config, { ...acm, draw: disabled }, 0), ValidationError);
    doc.setConfig = { ...config, settings: acm };
    await assert.rejects(planForm(doc, [1, 2]), ValidationError);
    assert.throws(() => planSetSettingsUpdate(doc.setConfig, config.settings, 0), ValidationError);
    const repair = { ...acm, draw: disabled };
    assert.throws(() => planSetSettingsUpdate(doc.setConfig, repair, 1), /set_structure_locked/);
    const result = planSetSettingsUpdate(doc.setConfig, repair, 0, config.revision);
    assert.deepEqual(result.setConfig.settings, repair);
    assert.deepEqual(doc.setConfig.settings.draw.pools, [arrayPool]);
});

it('lets a published quota paper change hints while rechecking capacity on withdrawal', async () => {
    doc.setConfig.settings.draw = { enabled: true, quotas: { programming: 2 }, redrawEachRound: true, allowRepeatAcrossRounds: false };
    doc.setConfig.settings.retake.extra = 1;
    edit.quotas = { programming: 2 };
    const hints = await save({ hintOverrides: { 1: 'off' } });
    assert.deepEqual(hints.patch?.hintOverrides, { 1: 'off' });
    assert.equal(hints.needsRecalc, false);
    await assert.rejects(save({ excluded: [1] }), (e: unknown) => e instanceof ValidationError && /还缺 2 道题/.test(e.params[2]));
});

it('accepts named pools only in the composer, protects revisions and preserves the other draw settings', async () => {
    const points = { 1: 2, 2: 5, 3: 5 };
    await assert.rejects(save({ points, pools: [arrayPool], revision: 0 }));
    const update = await save({ points, pools: [arrayPool] });
    assert.ok(update.patch?.setConfig);
    doc = { ...doc, ...update.patch };
    const config = doc.setConfig;
    assert.equal(config.revision, edit.revision + 1);
    assert.deepEqual(config.settings.draw, { enabled: true, quotas: null, pools: [arrayPool], redrawEachRound: true, allowRepeatAcrossRounds: true });
    edit.revision = config.revision;
    edit.points = points;
    await assert.rejects(save(), 'an old client cannot silently disable existing pools');
    await assert.rejects(save({ pools: [arrayPool], quotas: { programming: 1 } }));
    assert.throws(() => planSetSettingsUpdate(config, { ...config.settings,
        draw: { ...config.settings.draw, pools: [{ ...arrayPool, count: 2 }] } }, 0), ValidationError);
    const changed = planSetSettingsUpdate(config, { ...config.settings,
        draw: { ...config.settings.draw, allowRepeatAcrossRounds: false } }, 0);
    assert.equal(changed.setConfig.settings.draw.allowRepeatAcrossRounds, false);
    assert.deepEqual(changed.setConfig.settings.draw.pools, [arrayPool]);
    const disabled = await save({ pools: null });
    assert.equal(disabled.patch?.setConfig?.settings.draw.enabled, false);
    assert.equal(disabled.patch?.setConfig?.settings.draw.pools, undefined);
});

it('rejects duplicate membership, foreign ids, mixed kinds or mixed scores, even on a draft', async () => {
    doc.setConfig.publication = 'draft';
    const points = { 1: 2, 2: 5, 3: 5 };
    await assert.rejects(save({ pools: [arrayPool] }), ValidationError);
    await assert.rejects(save({ points, pools: [arrayPool, { ...arrayPool, id: 'loops' }] }), ValidationError);
    await assert.rejects(save({ points, pools: [{ ...arrayPool, pids: [2, 4] }] }), ValidationError);
    await assert.rejects(save({ points, pools: [{ ...arrayPool, kind: 'single' }] }), ValidationError);
    const saved = await save({ points, pools: [{ ...arrayPool, count: 4 }] });
    assert.ok(saved.patch?.setConfig);
    const copy = sanitizeCopiedSetDraw(saved.patch.setConfig, [1]);
    assert.deepEqual(copy.settings.draw.pools, [{ ...arrayPool, count: 4, pids: [] }]);
    assert.deepEqual(saved.patch.setConfig.settings.draw.pools?.[0].pids, [2, 3]);
});

it('checks remaining attempts against each issued paper and binds pool corrections to the confirmation', async () => {
    // Three active candidates suffice for a newcomer. This participant drew two before the quota was reduced.
    doc.pids = [1, 2, 3, 4, 5];
    const points = { 1: 2, 2: 5, 3: 5, 4: 5, 5: 5 };
    doc.setPoints = Object.fromEntries(doc.pids.map((pid) => [pid, { points: pid === 1 ? 2 : 5, rawMax: pid === 1 ? 10 : 100 }]));
    doc.setConfig.settings.retake.extra = 2;
    const pool = { ...arrayPool, pids: [2, 3, 4, 5] };
    doc.setConfig.settings.draw = { enabled: true, quotas: null, pools: [{ ...pool, count: 2 }],
        redrawEachRound: true, allowRepeatAcrossRounds: false };
    issued = [{ participantKey: 'u:1', roundNo: 1, paperPids: [1, 2, 3] }];
    const input = { points, pools: [pool], excluded: [5] };
    await assert.rejects(save(input), (e: unknown) => e instanceof ValidationError && /数组.*还缺 1 道题/.test(e.params[2]));
    await assert.rejects(save({ ...input, excluded: [] }), ValidationError);
    await assert.rejects(save({ ...input, pools: [{ ...pool, pids: [3, 4, 5] }] }), ValidationError);
    const withdrawal = { ...input, excluded: [3] };
    const preview = await save(withdrawal);
    assert.ok(preview.confirmation);
    const confirmation = { ...withdrawal, confirm: preview.confirmation.fingerprint, reason: '剔题并下调每轮题数' };
    assert.ok((await save({ ...confirmation, pools: [{ ...pool, name: '排序' }] })).confirmation);
    const result = await save(confirmation);
    assert.deepEqual(result.patch?.setConfig?.settings.draw.pools, [pool]);
    assert.deepEqual(issued[0].paperPids, [1, 2, 3]);
});

it('auto-refreshes stale rawMax when unstarted and requires explicit syncRawMax with confirmation after rounds exist', async () => {
    doc.setPoints = {
        1: { rawMax: 25, points: 20 },
        2: { rawMax: 20, points: 25 },
        3: { rawMax: 100, points: 30 },
    };
    edit.points = { 1: 20, 2: 25, 3: 30 };

    // Unstarted (0 rounds): bank maxScore for pid 1 is 10 and pid 2 is 100 -> automatically synced on save.
    const unstarted = await save();
    assert.equal(unstarted.confirmation, undefined);
    assert.deepEqual(unstarted.patch?.setPoints?.[1], { rawMax: 10, points: 20 });
    assert.deepEqual(unstarted.patch?.setPoints?.[2], { rawMax: 100, points: 25 });
    assert.deepEqual(unstarted.changedPids?.sort((a, b) => a - b), [1, 2]);
    assert.equal(unstarted.needsRecalc, true);

    // Started (>0 rounds): editing pid 3 points without syncRawMax must NOT silently overwrite stale rawMax of pid 1 or 2.
    issued = [{ participantKey: 'u:1', paperPids: [1, 2, 3] }];
    const editOther = await save({ points: { 1: 20, 2: 25, 3: 40 } });
    assert.ok(editOther.confirmation);
    const savedOther = await save({ points: { 1: 20, 2: 25, 3: 40 }, confirm: editOther.confirmation.fingerprint, reason: '调整第 3 题分值' });
    assert.deepEqual(savedOther.patch?.setPoints?.[1], { rawMax: 25, points: 20 });
    assert.deepEqual(savedOther.patch?.setPoints?.[2], { rawMax: 20, points: 25 });
    assert.deepEqual(savedOther.patch?.setPoints?.[3], { rawMax: 100, points: 40 });

    // Explicit syncRawMax on started set requires confirmation + reason, updates rawMax, omits no-op total change.
    const syncPreview = await save({ syncRawMax: [1, 2] });
    assert.ok(syncPreview.confirmation);
    assert.equal(syncPreview.confirmation.participants, 1);
    assert.deepEqual(syncPreview.confirmation.changes, []);
    const synced = await save({ syncRawMax: [1, 2], confirm: syncPreview.confirmation.fingerprint, reason: '测试数据改分后同步评测满分' });
    assert.deepEqual(synced.patch?.setPoints?.[1], { rawMax: 10, points: 20 });
    assert.deepEqual(synced.patch?.setPoints?.[2], { rawMax: 100, points: 25 });
    assert.deepEqual(synced.changedPids?.sort((a, b) => a - b), [1, 2]);
    assert.equal(synced.audit?.changed.length, 2);

    // Rejects invalid syncRawMax entries (outside pool or duplicate).
    await assert.rejects(save({ syncRawMax: [999] }));
    await assert.rejects(save({ syncRawMax: [1, 1] }));
});

it('changes only test-point visibility under the paper revision and keeps issued grades intact', async () => {
    issued = [{ participantKey: 'u:1', paperPids: [1, 2, 3] }];
    const changed = await save({ hintOverrides: { 1: 'on', 3: 'off' } });
    assert.ok(changed.patch);
    assert.equal(changed.revision, edit.revision + 1);
    assert.equal(changed.needsRecalc, false);
    assert.deepEqual(changed.changedPids, []);
    assert.equal(changed.patch.setPoints, undefined);
    assert.equal(doc.hintOverrides, undefined);
    doc = { ...doc, ...changed.patch };
    assert.equal(hintOverrideFor(doc, 1), 'on');
    assert.equal(hintOverrideFor(doc, 2), undefined);
    assert.equal(hintOverrideFor(doc, 3), 'off');
    assert.equal(projectStudentContestTdoc(doc).hintOverrides, undefined);
    assert.deepEqual(projectStudentContestTdoc(doc, undefined, true).hintOverrides, { 1: 'on', 3: 'off' });
    await assert.rejects(save({ hintOverrides: {} }), ValidationError);
    edit.revision = changed.revision;
    assert.equal((await save()).patch?.hintOverrides, undefined);
    assert.deepEqual((await save({ hintOverrides: {} })).patch?.hintOverrides, {});
    const change = { points: { ...edit.points, 1: 3 }, hintOverrides: { 1: 'on' } };
    const { confirmation } = await save(change);
    assert.ok(confirmation);
    const altered = await save({ ...change, confirm: confirmation.fingerprint, reason: '改分', hintOverrides: { 1: 'off' } });
    assert.ok(altered.confirmation);
    assert.notEqual(altered.confirmation.fingerprint, confirmation.fingerprint);
});

it('only accepts current paper code problems and keeps each copied policy independent', async () => {
    for (const raw of [null, [], { 4: 'on' }, { '01': 'off' }, { 1: true }, { 2: 'inherit' }, { 2: { mode: 'on' } }]) {
        await assert.rejects(save({ hintOverrides: raw }), ValidationError);
    }
    const facts = new Map<number, import('@hydrooj/common').SetProblemFact>([
        [1, { kind: 'function', judged: true }],
        [2, { kind: 'program_fill', judged: false }],
        [3, { kind: 'program_fill', judged: true }],
    ]);
    assert.throws(() => planHintOverrides(doc, doc.pids, 'exam', { 2: 'on' }, facts), ValidationError);
    assert.throws(() => planHintOverrides(doc, doc.pids, 'contest', { 1: 'on' }, facts), ValidationError);
    doc.hintOverrides = planHintOverrides(doc, doc.pids, 'exam', { 1: 'on', 3: 'off' }, facts);
    const copy = copiedHintOverrides(doc, [2, 3]);
    assert.deepEqual(copy, { hintOverrides: { 3: 'off' } });
    assert.deepEqual(copiedHintOverrides(doc, [2]), {});
    assert.deepEqual(planHintOverrides(doc, [1, 2], 'exam', undefined, facts), { 1: 'on' });
    copy.hintOverrides![3] = 'on';
    assert.equal(hintOverrideFor(doc, 3), 'off');
    assert.deepEqual(await planFormHintOverrides(bank, doc, doc.pids, 'homework', '{"2":"off"}'), { 2: 'off' });
    await assert.rejects(planFormHintOverrides(bank, doc, doc.pids, 'homework', '{'), ValidationError);
});

it('checks the paper revision for an ACM-scored exam without requiring a score change', async () => {
    doc.setConfig = createDraftConfig('exam');
    doc.setConfig.settings.codePolicy = 'acm';
    const form = { model: bank, hintOverrides: '{"2":"on"}', hintRevision: doc.setConfig.revision };
    const changed = await planForm(doc, doc.pids, undefined, undefined, 17, form);
    assert.ok(changed.patch);
    assert.deepEqual(changed.patch.hintOverrides, { 2: 'on' });
    assert.equal(changed.revision, form.hintRevision + 1);
    assert.equal(changed.needsRecalc, false);
    await assert.rejects(planForm({ ...doc, ...changed.patch }, doc.pids, undefined, undefined, 17, form), ValidationError);
});
