import { describe, it } from 'node:test';
import { expect } from 'chai';
import { copyConfigAsDraft, createDraftConfig, currentDeadlineTerms, deadlineMode, effectiveScore, formalSetEnd, parseSetConfig, planRoundEntry, roundTotal, STATUS } from '@hydrooj/common';

import {
    deadlineAfterSwitch,
    legacyDeadlineSettings,
    MAX_POST_EXAM_BUFFER_MINUTES,
    planLegacyDeadline,
    planSetSettingsUpdate,
    postedSetBufferOptions,
    postedSetContestOptions,
    setContestOptions,
    setPostExamBufferOptions,
} from '../src/lib/set-settings-edit';

describe('planSetSettingsUpdate', () => {
    const current = createDraftConfig('homework');

    it('rejects a code policy change after someone has started', () => {
        const nextSettings = { ...current.settings, codePolicy: 'acm' as const };
        expect(() => planSetSettingsUpdate(current, nextSettings, 1)).to.throw(TypeError, 'set_structure_locked');
    });

    it('keeps a feedback-only change after someone has started', () => {
        const nextSettings = {
            ...current.settings,
            feedback: {
                ...current.settings.feedback,
                objective: { ...current.settings.feedback.objective, when: 'after_deadline' as const },
            },
        };
        const result = planSetSettingsUpdate(current, nextSettings, 1);
        expect(result.setConfig.settings.feedback.objective.when).to.equal('after_deadline');
    });

    it('rejects a settings object that is not the settings schema', () => {
        expect(() => planSetSettingsUpdate(current, { nope: true }, 0)).to.throw();
    });

    it('advances the persisted revision and rejects an older editor', () => {
        const result = planSetSettingsUpdate(current, current.settings, 0, current.revision);
        expect(result.setConfig.revision).to.equal(current.revision + 1);
        expect(() => planSetSettingsUpdate(result.setConfig, current.settings, 0, current.revision))
            .to.throw('set_config_revision_conflict');
    });
});

describe('post-deadline grading', () => {
    const beginAt = new Date('2026-11-23T00:00Z');
    const onTimeAt = new Date('2026-11-27T00:00Z');
    const acceptedAt = new Date('2026-11-27T01:00Z');
    const switched = new Date('2026-11-28T00:00Z');
    const endAt = new Date('2026-11-29T00:00Z');
    const late = { enabled: true as const, onTimeAt, rules: { 0: 0.8 } };
    const practice = { enabled: false as const, practice: true as const };
    const old = createDraftConfig('homework');
    const config = parseSetConfig({ ...old, publication: 'published', settings: { ...old.settings, late } });

    it('requires an explicit practice setting for either preset and either legacy format', () => {
        for (const purpose of ['homework', 'exam'] as const) {
            expect(deadlineMode(createDraftConfig(purpose).settings.late)).to.equal('off');
            const oldDoc = { rule: purpose, penaltySince: endAt, endAt, allowPostContestPractice: true, allowPostContestSubmit: true };
            expect(deadlineMode(legacyDeadlineSettings(oldDoc).late)).to.equal('off');
        }
    });

    it('opens the historical submit switch only when the teacher selects free practice', () => {
        for (const purpose of ['homework', 'exam'] as const) {
            const draft = createDraftConfig(purpose);
            const historic = { rule: purpose, allowPostContestSubmit: false, allowPostContestView: false, beginAt, endAt, penaltySince: endAt };
            for (const [terms, expected] of [[{ enabled: false }, false], [practice, true]] as const) {
                const unified = { ...historic, ...planSetSettingsUpdate(draft, { ...draft.settings, late: terms }, 0, draft.revision) };
                const legacy = { ...historic, ...planLegacyDeadline(historic, terms, 1, beginAt) };
                for (const doc of [unified, legacy]) {
                    expect(setContestOptions(doc).allowPostContestSubmit).to.equal(expected);
                    expect(setContestOptions(doc).allowPostContestView).to.equal(false);
                }
            }
        }
    });

    it('retains the accepted-time discount across late judge results, recounts, and later manual grading', () => {
        const next = planSetSettingsUpdate(config, { ...config.settings, late: practice }, 1, 1, { beginAt, endAt }, switched).setConfig;
        const stored = parseSetConfig(JSON.parse(JSON.stringify(next)));
        for (const policy of [config.settings, stored.settings]) {
            const score = (raw: number) => roundTotal(policy, [1], [], [
                { pid: 1, score: raw, status: STATUS.STATUS_ACCEPTED, recordId: 'record', acceptedAt },
            ], new Map(), new Set([1]), beginAt).total;
            expect(score(100)).to.equal(80);
            expect(score(50)).to.equal(40);
            expect(effectiveScore(policy, 100, beginAt)).to.equal(100);
        }
        expect(deadlineAfterSwitch(late, practice, endAt, switched)).to.deep.equal(switched);
        expect(deadlineAfterSwitch(late, practice, endAt, beginAt)).to.deep.equal(onTimeAt);
        expect(stored.settings.late.history?.[0]).to.deep.equal({ revision: 1, until: switched, endAt, terms: late });
        expect(copyConfigAsDraft(stored).settings.late).to.deep.equal(practice);
        expect(() => planSetSettingsUpdate(stored, config.settings, 1, 1)).to.throw('set_config_revision_conflict');
        const edited = planSetSettingsUpdate(stored, { ...stored.settings, late: practice }, 1, stored.revision, { beginAt, endAt });
        expect(edited.setConfig.settings.late.history).to.deep.equal(stored.settings.late.history);
        expect(() => planSetSettingsUpdate(stored, { ...stored.settings, late: { ...late, practice: true } }, 1)).to.throw('set_config_late_invalid');
    });

    it('keeps the invigilated end while closing formal submissions in an exam', () => {
        const next = planLegacyDeadline({ rule: 'exam', beginAt, endAt, entryMode: 'client_required', legacyDeadline: { revision: 2, late } },
            practice, 2, switched);
        expect(next.endAt).to.deep.equal(endAt);
        expect(formalSetEnd(next.legacyDeadline.late, endAt)).to.deep.equal(switched);
        const settings = { ...config.settings, late: next.legacyDeadline.late };
        expect(planRoundEntry(settings, { beginAt, endAt, now: switched }, [])).to.deep.equal({ action: 'deny', code: 'set_round_closed' });
        const off = planLegacyDeadline({ rule: 'exam', beginAt, ...next, entryMode: 'client_required' }, { enabled: false }, 3, new Date(+switched + 1));
        const back = planLegacyDeadline({ rule: 'exam', beginAt, ...off, entryMode: 'client_required' }, practice, 4, new Date(+switched + 2));
        for (const changed of [off, back]) expect(formalSetEnd(changed.legacyDeadline.late, endAt)).to.deep.equal(switched);
    });

    it('retains contest recalculation and preserves legacy noncanonical hour-key grades', () => {
        const contest = parseSetConfig({ ...config, purpose: 'contest' });
        const closed = planSetSettingsUpdate(contest, { ...contest.settings, late: { enabled: false } }, 1, 1, { beginAt, endAt }, switched);
        expect(effectiveScore(closed.setConfig.settings, 100, acceptedAt)).to.equal(100);
        const original = { ...config, settings: { ...config.settings, late: { ...late, rules: { '0.0': 0.8 } } } };
        const updated = planSetSettingsUpdate(original, { ...original.settings, late: practice }, 1, 1, { beginAt, endAt }, switched);
        expect(effectiveScore(updated.setConfig.settings, 100, acceptedAt)).to.equal(100);
    });

    it('changes a published legacy homework without creating official rounds or dropping its terms', () => {
        const doc = { rule: 'homework', beginAt, endAt, penaltySince: onTimeAt, penaltyRules: late.rules };
        const update = planLegacyDeadline(doc, practice, 1, switched);
        expect(update).not.to.have.property('setConfig');
        expect(update.endAt).to.deep.equal(switched);
        const saved = legacyDeadlineSettings({ ...doc, ...update });
        expect(currentDeadlineTerms(saved.late)).to.deep.equal(practice);
        expect(effectiveScore(saved, 100, acceptedAt)).to.equal(80);
        expect(() => planLegacyDeadline({ ...doc, ...update }, late, 1, endAt)).to.throw('set_config_revision_conflict');
    });

    it('rejects post-deadline practice on team sets and preserves explicit legacy requestedEnd edits', () => {
        expect(() => planSetSettingsUpdate(config, { ...config.settings, late: practice }, 0, config.revision,
            { beginAt, endAt, participationMode: 'team' })).to.throw('set_config_late_invalid');
        const doc = { rule: 'homework', beginAt, endAt, penaltySince: onTimeAt, penaltyRules: late.rules };
        const explicitEnd = new Date('2026-11-30T00:00Z');
        const kept = planLegacyDeadline(doc, practice, 1, switched, explicitEnd);
        expect(kept.endAt).to.deep.equal(explicitEnd);
    });
});

describe('set contest options', () => {
    it('projects the existing runtime defaults and preserves explicit booleans', () => {
        expect(setContestOptions({})).to.deep.equal({
            allowVirtual: true, allowPostContestView: true, allowPostContestPractice: true, allowPostContestSubmit: true,
            allowViewCode: false, allowPrint: false,
        });
        expect(setContestOptions({ allowVirtual: false, allowPrint: true }).allowVirtual).to.equal(false);
        expect(setContestOptions({ allowVirtual: false, allowPrint: true }).allowPrint).to.equal(true);
    });

    it('accepts optional boolean edits and never forwards unknown settings', () => {
        expect(postedSetContestOptions({ allowPrint: true, unknown: true })).to.deep.equal({ allowPrint: true });
        expect(postedSetContestOptions({})).to.deep.equal({});
        expect(() => postedSetContestOptions({ allowPrint: 'true' })).to.throw(TypeError);
        expect(() => postedSetContestOptions({ allowVirtual: null })).to.throw(TypeError);
    });

    it('preserves untouched allowPostContestSubmit when already in practice mode during unrelated saves (X05)', () => {
        const draft = createDraftConfig('homework');
        const inPractice = parseSetConfig({ ...draft, settings: { ...draft.settings, late: { enabled: false, practice: true } } });
        const result = planSetSettingsUpdate(inPractice, { ...inPractice.settings, earlyHandIn: true }, 0, inPractice.revision);
        expect(Object.hasOwn(result, 'allowPostContestSubmit')).to.equal(false);

        const beginAt = new Date('2026-11-23T00:00Z');
        const endAt = new Date('2026-11-29T00:00Z');
        const legacyDoc = {
            rule: 'exam',
            beginAt,
            endAt,
            legacyDeadline: { revision: 2, late: { enabled: false as const, practice: true as const } },
        };
        const legacyResult = planLegacyDeadline(legacyDoc, { enabled: false, practice: true }, 2, beginAt);
        expect(Object.hasOwn(legacyResult, 'allowPostContestSubmit')).to.equal(false);
    });
});

describe('post-exam buffer options (Q14-Q16)', () => {
    it('projects client default 30 and web default 0 while preserving explicit 0', () => {
        expect(setPostExamBufferOptions({})).to.deep.equal({
            entryMode: 'open',
            postExamBufferMinutes: 0,
            clientLoginBlockAfterMinutes: 30,
        });
        expect(setPostExamBufferOptions({ entryMode: 'client_required' })).to.deep.equal({
            entryMode: 'client_required',
            postExamBufferMinutes: 0,
            clientLoginBlockAfterMinutes: 30,
        });
        expect(setPostExamBufferOptions({ entryMode: 'client_required', clientLoginBlockAfterMinutes: 0 })).to.deep.equal({
            entryMode: 'client_required',
            postExamBufferMinutes: 0,
            clientLoginBlockAfterMinutes: 0,
        });
        expect(setPostExamBufferOptions({ entryMode: 'open', postExamBufferMinutes: 15 })).to.deep.equal({
            entryMode: 'open',
            postExamBufferMinutes: 15,
            clientLoginBlockAfterMinutes: 30,
        });
    });

    it('validates buffer minutes strictly and rejects mismatched entryMode fields', () => {
        expect(postedSetBufferOptions({}, 'open')).to.deep.equal({});
        expect(postedSetBufferOptions({ postExamBufferMinutes: 0 }, 'open')).to.deep.equal({ postExamBufferMinutes: 0 });
        expect(postedSetBufferOptions({ postExamBufferMinutes: 10 }, 'open')).to.deep.equal({ postExamBufferMinutes: 10 });
        expect(postedSetBufferOptions({ clientLoginBlockAfterMinutes: 0 }, 'client_required')).to.deep.equal({ clientLoginBlockAfterMinutes: 0 });
        expect(postedSetBufferOptions({ clientLoginBlockAfterMinutes: 25 }, 'client_required')).to.deep.equal({ clientLoginBlockAfterMinutes: 25 });

        expect(postedSetBufferOptions({ postExamBufferMinutes: MAX_POST_EXAM_BUFFER_MINUTES }, 'open')).to.deep.equal({
            postExamBufferMinutes: MAX_POST_EXAM_BUFFER_MINUTES,
        });
        expect(postedSetBufferOptions({ clientLoginBlockAfterMinutes: MAX_POST_EXAM_BUFFER_MINUTES }, 'client_required')).to.deep.equal({
            clientLoginBlockAfterMinutes: MAX_POST_EXAM_BUFFER_MINUTES,
        });
        for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_POST_EXAM_BUFFER_MINUTES + 1, Number.MAX_SAFE_INTEGER, '10', null, undefined, true]) {
            expect(() => postedSetBufferOptions({ postExamBufferMinutes: bad }, 'open')).to.throw(TypeError);
            expect(() => postedSetBufferOptions({ clientLoginBlockAfterMinutes: bad }, 'client_required')).to.throw(TypeError);
        }
        expect(() => postedSetBufferOptions({ postExamBufferMinutes: 5 }, 'client_required')).to.throw();
        expect(() => postedSetBufferOptions({ clientLoginBlockAfterMinutes: 15 }, 'open')).to.throw();
    });
});
