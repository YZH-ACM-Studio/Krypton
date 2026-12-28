import { expect } from 'chai';
import { describe, it } from 'node:test';
import type { ProblemKind } from '../problem-kind';
import {
    POST_END_ACCESS_MODES,
    SET_CONFIG_TEXT,
    assertCanCreateSetKind,
    assertSetCombination,
    assertSetPublishable,
    createDraftConfig,
    mapLegacyContest,
    feedbackSideForProblem,
    parseSetConfig,
    parseSetDrawPools,
    planPostEndAccessPatch,
    resolvePostEndAccess,
    resolvePostEndPracticeKind,
    setDrawShortages,
    formatSetDrawShortages,
    SetDrawShortageError,
    presetSettings,
    readStoredSetConfig,
    storedSetConfigOrNull,
    setConfigMessage,
    setCreateKindsAllowed,
    supportsVirtualContestOption,
    type SetConfig,
    type SetSettings,
} from '../set-config';

const begin = new Date('2026-11-10T00:00:00.000Z');
const end = new Date('2026-11-10T10:00:00.000Z');

function codeOf(run: () => void): string {
    try {
        run();
    } catch (error) {
        if (error instanceof TypeError) return error.message;
        throw error;
    }
    throw new Error('expected a TypeError');
}

function publishFacts(overrides: Record<string, unknown> = {}) {
    return {
        beginAt: begin,
        endAt: end,
        problemCount: 1,
        audienceConfirmed: true,
        participantScopeMode: 'groups' as const,
        participantGroupIds: ['64b000000000000000000001'],
        problems: [{ kind: 'programming' as ProblemKind, judged: true }],
        paperMax: 100,
        ...overrides,
    };
}

function drawConfig(settings: SetSettings): SetConfig {
    return parseSetConfig({
        schemaVersion: 1,
        purpose: 'exam',
        publication: 'draft',
        revision: 1,
        settings: {
            ...settings,
            draw: {
                enabled: true,
                quotas: { single: 1 },
                redrawEachRound: true,
                allowRepeatAcrossRounds: true,
            },
        },
    });
}

describe('problem set configuration', () => {
    it('distinguishes a saved named roster from per-kind quotas and validates unique membership', () => {
        const source = { id: 'a', name: '数组', kind: 'single', count: 1, pids: [2, 3] };
        const config = createDraftConfig('exam');
        const parse = (pools: unknown, overrides = {}) => parseSetConfig({ ...config, settings: {
            ...config.settings, draw: { ...config.settings.draw, enabled: true, pools, ...overrides },
        } });
        const saved = parse([source]);
        source.pids.push(5);
        expect(saved.settings.draw.pools?.[0].pids).to.deep.equal([2, 3]);
        expect(saved.settings.draw.quotas).to.equal(null);
        expect(() => parse([source], { enabled: false })).to.throw('set_config_draw_invalid');
        expect(() => parse([source], { quotas: { single: 1 } })).to.throw('set_config_draw_invalid');
        expect(() => parse([])).to.throw('set_config_draw_invalid');
        expect(() => parse([{ ...source, pids: [] }])).not.to.throw();
        for (const invalid of [
            { id: ' ' }, { name: '' }, { kind: 'other' }, { count: 0 }, { count: 1.5 }, { count: '2' }, { extra: true },
            { pids: null }, { pids: [0] }, { pids: [1, 1] }, { pids: [1.5] }, { pids: ['2'] },
        ]) expect(() => parseSetDrawPools([{ ...source, ...invalid }])).to.throw(TypeError);
        expect(() => parse([source, { ...source, id: ' a ', pids: [4] }])).to.throw('set_config_draw_invalid');
        expect(() => parse([source, { ...source, id: 'b', pids: [4, 2] }])).to.throw('set_config_draw_membership');
    });

    it('checks each pool against its own kind and points, and reports all cross-round deficits', () => {
        const config = createDraftConfig('exam');
        const draw = config.settings.draw;
        draw.enabled = true;
        draw.allowRepeatAcrossRounds = false;
        draw.pools = [
            { id: 'a', name: '数组', kind: 'single', count: 2, pids: [2, 3, 4, 5, 6, 7] },
            { id: 'b', name: '循环', kind: 'single', count: 1, pids: [8, 9, 10] },
        ];
        config.settings.retake.extra = 2;
        const active = [1, 2, 3, 4, 5, 6, 8, 9];
        const kinds = new Map<number, ProblemKind>(active.map((pid) => [pid, 'single']));
        const score = Object.fromEntries(active.map((pid) => [pid, pid === 1 ? 4 : pid < 8 ? 3 : 5]));
        const problems = active.map(() => ({ kind: 'single' as const, judged: false }));
        const facts = { ...publishFacts(), problems, problemCount: active.length, poolPids: active, poolKinds: kinds, score, excludedPids: [7, 10] };
        const deficits = setDrawShortages(config.settings, active, kinds);
        expect(deficits).to.deep.equal([
            { id: 'a', name: '数组', kind: 'single', required: 6, available: 5, missing: 1 },
            { id: 'b', name: '循环', kind: 'single', required: 3, available: 2, missing: 1 },
        ]);
        expect(formatSetDrawShortages(deficits)).to.match(/数组.*还缺 1 道题.*循环.*还缺 1 道题/);
        expect(() => assertSetPublishable(config, facts)).to.throw(SetDrawShortageError);
        expect(() => assertSetPublishable(config, { ...facts, excludedPids: [] })).to.throw('set_config_draw_membership');
        expect(() => assertSetPublishable(config, { ...facts, poolKinds: new Map(kinds).set(3, 'multi') })).to.throw('set_config_draw_membership');
        expect(() => assertSetPublishable(config, { ...facts, score: { ...score, 2: 4 } })).to.throw('set_config_draw_score_mixed');
        expect(() => assertSetPublishable(config, { ...facts, score: {} })).to.throw('set_config_draw_score_mixed');
        draw.allowRepeatAcrossRounds = true;
        expect(() => assertSetPublishable(config, facts)).not.to.throw();
        draw.allowRepeatAcrossRounds = false;
        draw.redrawEachRound = false;
        expect(() => assertSetPublishable(config, facts)).not.to.throw();
        config.settings.codePolicy = 'acm';
        expect(() => assertSetPublishable(config, facts)).to.throw('set_config_acm_draw');
    });

    it('gives teachers two create kinds and administrators four', () => {
        expect(setCreateKindsAllowed(false)).to.deep.equal(['homework', 'exam']);
        expect(setCreateKindsAllowed(true)).to.deep.equal(['practice', 'homework', 'exam', 'contest']);
        expect(assertCanCreateSetKind('homework', false)).to.equal('homework');
        expect(codeOf(() => assertCanCreateSetKind('contest', false))).to.equal('set_create_kind_forbidden');
        expect(codeOf(() => assertCanCreateSetKind('acm', true))).to.equal('set_create_kind_invalid');
        expect(assertCanCreateSetKind('practice', true)).to.equal('practice');
    });

    it('creates a complete draft from the purpose preset', () => {
        const homework = createDraftConfig('homework');
        const exam = createDraftConfig('exam');
        const contest = createDraftConfig('contest');
        expect(homework.publication).to.equal('draft');
        expect(homework.revision).to.equal(1);
        expect(homework.settings.codePolicy).to.equal('highest');
        expect(exam.settings.codePolicy).to.equal('highest');
        expect(contest.settings.codePolicy).to.equal('highest');
        expect(homework.settings.earlyHandIn).to.equal(false);
        expect(exam.settings.earlyHandIn).to.equal(true);
        expect(contest.settings.earlyHandIn).to.equal(false);
        expect(homework.settings.feedback.objective).to.deep.equal({ when: 'after_deadline', reveal: 'full' });
        expect(exam.settings.feedback.objective).to.deep.equal({ when: 'after_deadline', reveal: 'full' });
        expect(contest.settings.feedback.objective).to.deep.equal({ when: 'after_deadline', reveal: 'full' });
        expect(homework.settings.feedback.code).to.deep.equal({ when: 'immediate', reveal: 'full', afterDeadline: 'same' });
        expect(exam.settings.feedback.code).to.deep.equal({ when: 'immediate', reveal: 'full', afterDeadline: 'same' });
        expect(contest.settings.feedback.code).to.deep.equal({ when: 'immediate', reveal: 'full', afterDeadline: 'same' });
        expect(contest.settings.feedback.programFillChannel).to.equal('code');
        expect(homework.settings.scoreboard).to.equal('off');
        expect(exam.settings.scoreboard).to.equal('off');
        expect(contest.settings.scoreboard).to.equal('live');
        expect(homework.settings.retake).to.deep.equal({
            extra: 0,
            onlyAfterFail: false,
            requireFullWindow: false,
            passScore: null,
            pick: 'highest_total',
        });
        expect(exam.settings.retake.pick).to.equal('highest_total');
        expect(homework.settings.late).to.deep.equal({ enabled: false });
        expect(homework.settings.personalLimit).to.deep.equal({ hours: null, requireFullWindow: false });
        expect(homework.settings.draw.enabled).to.equal(false);
        expect(parseSetConfig(homework)).to.deep.equal(homework);
        expect(codeOf(() => createDraftConfig('practice' as 'homework'))).to.equal('set_config_purpose_invalid');
    });

    it('rejects unknown fields, partial settings, and illegal combinations', () => {
        const draft = createDraftConfig('homework');
        expect(codeOf(() => parseSetConfig({ ...draft, extra: true }))).to.equal('set_config_invalid');
        expect(codeOf(() => parseSetConfig({ ...draft, schemaVersion: 2 }))).to.equal('set_config_schema_invalid');
        expect(codeOf(() => parseSetConfig({ ...draft, settings: { ...draft.settings, codePolicy: 'oi' } }))).to.equal(
            'set_config_code_policy_invalid',
        );
        const { late, ...withoutLate } = draft.settings;
        expect(codeOf(() => parseSetConfig({ ...draft, settings: withoutLate }))).to.equal('set_config_late_invalid');
        expect(late).to.deep.equal({ enabled: false });
        expect(
            codeOf(() =>
                parseSetConfig({
                    ...draft,
                    settings: { ...draft.settings, personalLimit: { hours: null, requireFullWindow: true } },
                }),
            ),
        ).to.equal('set_config_limit_flag_invalid');
        expect(
            codeOf(() =>
                parseSetConfig({
                    ...draft,
                    settings: { ...draft.settings, late: { enabled: false, rules: { 1: 0.8 } } },
                }),
            ),
        ).to.equal('set_config_late_invalid');
        const acm = parseSetConfig({
            ...draft,
            settings: { ...draft.settings, codePolicy: 'acm' },
        });
        expect(codeOf(() => assertSetCombination(acm.settings, [{ kind: 'single', judged: false }]))).to.equal('set_config_acm_kind');
        const drawn = drawConfig(acm.settings);
        expect(codeOf(() => assertSetCombination(drawn.settings))).to.equal('set_config_acm_draw');
        const decay = parseSetConfig({
            ...draft,
            settings: { ...draft.settings, codePolicy: 'retry_decay' },
        });
        expect(codeOf(() => assertSetCombination(decay.settings, [{ kind: 'blank', judged: false }]))).to.equal(
            'set_config_code_policy_kind',
        );
        expect(setConfigMessage('set_config_acm_draw')).to.equal(SET_CONFIG_TEXT.set_config_acm_draw?.zh);
    });

    it('keeps published sets editable without requiring a new audience confirmation', () => {
        const published = parseSetConfig({ ...createDraftConfig('contest'), publication: 'published' });
        const facts = publishFacts({ audienceConfirmed: false });
        expect(() => assertSetPublishable(published, facts)).not.to.throw();
        expect(codeOf(() => assertSetPublishable(published, { ...facts, problemCount: 0 }))).to.equal('set_config_problems_required');
        expect(codeOf(() => assertSetPublishable(published, { ...facts, endAt: begin }))).to.equal('set_config_schedule_invalid');
        published.settings.retake.passScore = 101;
        expect(codeOf(() => assertSetPublishable(published, facts))).to.equal('set_config_pass_above_max');
    });

    it('requires problems, audience, time, and a consistent draw before publish', () => {
        const draft = createDraftConfig('homework');
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ problemCount: 0 })))).to.equal('set_config_problems_required');
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ audienceConfirmed: false })))).to.equal(
            'set_config_audience_required',
        );
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ participantScopeMode: 'none', participantGroupIds: [] })))).to.equal(
            'set_config_homework_groups_required',
        );
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ participantScopeMode: 'groups', participantGroupIds: [] })))).to.equal(
            'set_config_homework_groups_required',
        );
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ participantScopeMode: undefined, participantGroupIds: undefined })))).to.equal(
            'set_config_homework_groups_required',
        );
        expect(
            codeOf(() =>
                assertSetPublishable(
                    parseSetConfig({ ...draft, publication: 'published' }),
                    publishFacts({ participantScopeMode: 'none', participantGroupIds: [] }),
                ),
            ),
        ).to.equal('set_config_homework_groups_required');
        expect(() =>
            assertSetPublishable(
                createDraftConfig('exam'),
                publishFacts({ participantScopeMode: 'none', participantGroupIds: [] }),
            ),
        ).not.to.throw();
        expect(codeOf(() => assertSetPublishable(draft, publishFacts({ endAt: begin })))).to.equal('set_config_schedule_invalid');
        const passing = parseSetConfig({
            ...draft,
            settings: { ...draft.settings, retake: { ...draft.settings.retake, passScore: 101 } },
        });
        expect(codeOf(() => assertSetPublishable(passing, publishFacts()))).to.equal('set_config_pass_above_max');
        const scored = parseSetConfig({
            ...draft,
            settings: { ...draft.settings, retake: { ...draft.settings.retake, passScore: 60 } },
        });
        expect(codeOf(() => assertSetPublishable(scored, publishFacts({ paperMax: undefined })))).to.equal('set_config_pass_above_max');
        const acm = parseSetConfig({ ...draft, settings: { ...draft.settings, codePolicy: 'acm' } });
        expect(codeOf(() => assertSetPublishable(acm, publishFacts({ problems: undefined })))).to.equal('set_config_acm_kind');
        const late = parseSetConfig({
            ...draft,
            settings: {
                ...draft.settings,
                late: { enabled: true, onTimeAt: end.toISOString(), rules: { 12: 0.8 } },
            },
        });
        expect(codeOf(() => assertSetPublishable(late, publishFacts()))).to.equal('set_config_late_outside_window');
        const timed = parseSetConfig({
            ...draft,
            settings: { ...draft.settings, personalLimit: { hours: 11, requireFullWindow: false } },
        });
        expect(codeOf(() => assertSetPublishable(timed, publishFacts()))).to.equal('set_config_duration_outside_window');
        const drawn = drawConfig(draft.settings);
        const wrongKind = new Map<number, ProblemKind>([[1, 'programming']]);
        expect(codeOf(() => assertSetPublishable(drawn, publishFacts({ poolPids: [1], poolKinds: wrongKind })))).to.equal(
            'set_config_draw_pool',
        );
        const enough = new Map<number, ProblemKind>([
            [1, 'single'],
            [2, 'single'],
        ]);
        expect(
            codeOf(() =>
                assertSetPublishable(drawn, publishFacts({ poolPids: [1, 2], poolKinds: enough, score: { 1: 10, 2: 20 } })),
            ),
        ).to.equal('set_config_draw_score_mixed');
        expect(() =>
            assertSetPublishable(drawn, publishFacts({ poolPids: [1, 2], poolKinds: enough, score: { 1: 10, 2: 10 } })),
        ).not.to.throw();
    });

    it('keeps a stored configuration and does not invent one from the old rule', () => {
        const draft = createDraftConfig('contest');
        expect(readStoredSetConfig({ setConfig: draft, rule: 'acm' }).settings.codePolicy).to.equal('highest');
        expect(codeOf(() => readStoredSetConfig({ rule: 'acm' }))).to.equal('set_config_missing');
        expect(codeOf(() => readStoredSetConfig({ setConfig: { ...draft, settings: {} } }))).to.equal(
            'set_config_code_policy_invalid',
        );
    });

    it('selects legacy behavior only when the set has no configuration field', () => {
        const draft = createDraftConfig('exam');
        expect(storedSetConfigOrNull({ rule: 'exam' })).to.equal(null);
        expect(storedSetConfigOrNull({ setConfig: draft })).to.deep.equal(draft);
        for (const setConfig of [null, undefined, false, {}]) {
            expect(() => storedSetConfigOrNull({ rule: 'exam', setConfig })).to.throw(TypeError);
        }
        draft.settings.retake.extra = -1;
        expect(() => storedSetConfigOrNull({ setConfig: draft })).to.throw(TypeError, 'set_config_retake_invalid');
    });

    it('maps each legacy rule to its old behavior', () => {
        const onTime = new Date('2026-11-10T08:00:00.000Z');
        const homework = mapLegacyContest({
            rule: 'homework',
            beginAt: begin,
            endAt: end,
            penaltySince: onTime,
            penaltyRules: { 12: 0.8 },
            duration: 2,
            homeworkShowObjectiveVerdict: false,
        });
        expect(homework.purpose).to.equal('homework');
        expect(homework.publication).to.equal('published');
        expect(homework.settings.codePolicy).to.equal('last');
        expect(homework.settings.earlyHandIn).to.equal(false);
        expect(homework.settings.feedback.objective).to.deep.equal({ when: 'immediate', reveal: 'none' });
        expect(homework.settings.feedback.programFillChannel).to.equal('objective');
        expect(feedbackSideForProblem(homework.settings, { kind: 'program_fill', judged: true })).to.equal('objective');
        expect(feedbackSideForProblem(homework.settings, { kind: 'programming', judged: true })).to.equal('code');
        expect(homework.settings.scoreboard).to.equal('live');
        expect(homework.settings.personalLimit).to.deep.equal({ hours: 2, requireFullWindow: false });
        expect(homework.settings.late).to.deep.equal({ enabled: true, onTimeAt: onTime, rules: { 12: 0.8 } });
        expect(homework.settings.retake.extra).to.equal(0);

        const hiddenExam = mapLegacyContest({
            rule: 'exam',
            duration: 1,
            examShowVerdict: false,
            examPassScore: 60,
            examAttemptLimit: 2,
            examPaperQuotas: { single: 2, programming: 1 },
        });
        expect(hiddenExam.purpose).to.equal('exam');
        expect(hiddenExam.settings.codePolicy).to.equal('last');
        expect(hiddenExam.settings.earlyHandIn).to.equal(true);
        expect(hiddenExam.settings.feedback.objective).to.deep.equal({ when: 'after_deadline', reveal: 'full' });
        expect(feedbackSideForProblem(hiddenExam.settings, { kind: 'program_fill', judged: true })).to.equal('objective');
        expect(feedbackSideForProblem(hiddenExam.settings, { kind: 'function', judged: true })).to.equal('code');
        expect(hiddenExam.settings.personalLimit).to.deep.equal({ hours: 1, requireFullWindow: true });
        expect(hiddenExam.settings.retake).to.deep.equal({
            extra: 1,
            onlyAfterFail: true,
            requireFullWindow: true,
            passScore: 60,
            pick: 'last_round',
        });
        expect(hiddenExam.settings.draw.enabled).to.equal(true);
        expect(hiddenExam.settings.draw.quotas).to.deep.equal({ single: 2, programming: 1 });
        expect(hiddenExam.settings.draw.redrawEachRound).to.equal(true);

        const openExam = mapLegacyContest({ rule: 'exam', examPassScore: 0, examAttemptLimit: 1 });
        expect(openExam.settings.feedback.objective.when).to.equal('immediate');
        expect(openExam.settings.retake.passScore).to.equal(null);
        expect(openExam.settings.retake.extra).to.equal(0);
        expect(openExam.settings.scoreboard).to.equal('after_end');

        expect(codeOf(() => mapLegacyContest({ rule: 'oi', keepScoreboardHidden: true }))).to.equal('set_legacy_feedback_unmapped');
        expect(codeOf(() => mapLegacyContest({ rule: 'strictioi', keepScoreboardHidden: true }))).to.equal(
            'set_legacy_feedback_unmapped',
        );
        expect(mapLegacyContest({ rule: 'oi' }).settings.feedback.code.when).to.equal('after_deadline');
        expect(mapLegacyContest({ rule: 'exam', keepScoreboardHidden: true }).settings.scoreboard).to.equal('off');
        expect(feedbackSideForProblem(createDraftConfig('exam').settings, { kind: 'program_fill', judged: true })).to.equal('code');
        expect(feedbackSideForProblem(createDraftConfig('exam').settings, { kind: 'program_fill', judged: false })).to.equal(
            'objective',
        );
        expect(mapLegacyContest({ rule: 'ioi' }).settings).to.include({ codePolicy: 'highest', scoreboard: 'live' });
        expect(mapLegacyContest({ rule: 'ioi', keepScoreboardHidden: true }).settings.scoreboard).to.equal('during_only');
        expect(mapLegacyContest({ rule: 'strictioi' }).settings.codePolicy).to.equal('subtask_best');
        expect(mapLegacyContest({ rule: 'ledo' }).settings).to.include({ codePolicy: 'retry_decay', scoreboard: 'live' });
        const acm = mapLegacyContest({ rule: 'acm', duration: 5 });
        expect(acm.purpose).to.equal('contest');
        expect(acm.settings.codePolicy).to.equal('acm');
        expect(acm.settings.feedback.code).to.deep.equal({ when: 'immediate', reveal: 'verdict', afterDeadline: 'full' });
        expect(acm.settings.personalLimit).to.deep.equal({ hours: 5, requireFullWindow: false });
        expect(acm.settings.scoreboard).to.equal('live');
        expect(presetSettings('contest').codePolicy).to.not.equal(acm.settings.codePolicy);
    });

    it('stops when a legacy document is unknown or carries another rule\'s fields', () => {
        expect(codeOf(() => mapLegacyContest({ rule: 'codeforces' }))).to.equal('set_legacy_rule_unknown');
        expect(codeOf(() => mapLegacyContest({ rule: 'homework' }))).to.equal('set_legacy_field_invalid');
        expect(
            codeOf(() => mapLegacyContest({ rule: 'homework', penaltySince: end, endAt: begin, penaltyRules: { 1: 1 } })),
        ).to.equal('set_legacy_field_invalid');
        expect(codeOf(() => mapLegacyContest({ rule: 'homework', penaltySince: end, endAt: end, examPassScore: 60 }))).to.equal(
            'set_legacy_unexpected_exam_field',
        );
        expect(codeOf(() => mapLegacyContest({ rule: 'acm', homeworkShowObjectiveVerdict: false }))).to.equal(
            'set_legacy_unexpected_homework_field',
        );
        expect(codeOf(() => mapLegacyContest({ rule: 'exam', examPaperQuotas: {} }))).to.equal('set_legacy_field_invalid');
        const closed = mapLegacyContest({ rule: 'homework', penaltySince: end, endAt: end, penaltyRules: { 24: 0.5 } });
        expect(closed.settings.late).to.deep.equal({ enabled: false });
    });

    it('maps all 27 legacy post-end switch triples losslessly and never expands unsupported practice kinds (X05 / A78-A80)', () => {
        expect(POST_END_ACCESS_MODES).to.deep.equal(['hidden', 'view_only', 'practice']);

        expect(resolvePostEndPracticeKind({ purpose: 'homework', rule: 'homework', participationMode: 'individual' })).to.equal('set_practice');
        expect(resolvePostEndPracticeKind({ purpose: 'exam', rule: 'exam', participationMode: 'individual' })).to.equal('set_practice');
        expect(resolvePostEndPracticeKind({ purpose: 'exam', rule: 'exam', participationMode: 'team' })).to.equal('none');
        expect(resolvePostEndPracticeKind({ purpose: 'contest', rule: 'contest', participationMode: 'individual' })).to.equal('none');
        expect(resolvePostEndPracticeKind({ purpose: 'contest', rule: 'contest', participationMode: 'team' })).to.equal('none');
        for (const rule of ['acm', 'oi', 'ioi', 'strictioi', 'ledo']) {
            expect(resolvePostEndPracticeKind({ purpose: 'contest', rule, participationMode: 'individual' })).to.equal('contest_correction');
            expect(resolvePostEndPracticeKind({ rule, participationMode: 'individual' })).to.equal('contest_correction');
        }
        expect(resolvePostEndPracticeKind({ rule: 'homework', participationMode: 'individual' })).to.equal('set_practice');
        expect(resolvePostEndPracticeKind({ rule: 'exam', participationMode: 'individual' })).to.equal('set_practice');

        expect(supportsVirtualContestOption({ purpose: 'homework', rule: 'homework', participationMode: 'individual' })).to.equal(false);
        expect(supportsVirtualContestOption({ purpose: 'exam', rule: 'exam', participationMode: 'individual' })).to.equal(false);
        expect(supportsVirtualContestOption({ purpose: 'contest', rule: 'contest', participationMode: 'individual' })).to.equal(true);
        expect(supportsVirtualContestOption({ purpose: 'contest', rule: 'acm', participationMode: 'individual' })).to.equal(true);
        expect(supportsVirtualContestOption({ purpose: 'contest', rule: 'acm', participationMode: 'team' })).to.equal(false);
        expect(supportsVirtualContestOption({ rule: 'acm', participationMode: 'individual' })).to.equal(true);
        expect(supportsVirtualContestOption({ rule: 'acm', participationMode: 'team' })).to.equal(false);
        expect(supportsVirtualContestOption({ rule: 'exam', participationMode: 'individual' })).to.equal(false);

        const tri = [undefined, true, false] as const;
        const onTime = new Date('2026-11-10T08:00:00.000Z');
        for (const view of tri) {
            for (const practice of tri) {
                for (const submit of tri) {
                    const expectedContest = view === false
                        ? 'hidden'
                        : practice !== false && submit !== false
                            ? 'practice'
                            : 'view_only';
                    expect(resolvePostEndAccess({
                        practiceKind: 'contest_correction',
                        allowPostContestView: view,
                        allowPostContestPractice: practice,
                        allowPostContestSubmit: submit,
                    })).to.equal(expectedContest);

                    expect(resolvePostEndAccess({
                        practiceKind: 'set_practice',
                        allowPostContestView: view,
                        allowPostContestPractice: practice,
                        allowPostContestSubmit: submit,
                        late: { enabled: false },
                    })).to.equal(view === false ? 'hidden' : 'view_only');

                    expect(resolvePostEndAccess({
                        practiceKind: 'set_practice',
                        allowPostContestView: view,
                        allowPostContestPractice: practice,
                        allowPostContestSubmit: submit,
                        late: { enabled: false, practice: true },
                    })).to.equal(view === false ? 'hidden' : submit !== false ? 'practice' : 'view_only');

                    expect(resolvePostEndAccess({
                        practiceKind: 'set_practice',
                        allowPostContestView: view,
                        allowPostContestPractice: practice,
                        allowPostContestSubmit: submit,
                        late: { enabled: true, onTimeAt: onTime, rules: { 0: 0.8 } },
                    })).to.equal(view === false ? 'hidden' : 'view_only');

                    expect(resolvePostEndAccess({
                        practiceKind: 'none',
                        allowPostContestView: view,
                        allowPostContestPractice: practice,
                        allowPostContestSubmit: submit,
                    })).to.equal(view === false ? 'hidden' : 'view_only');
                }
            }
        }

        // Explicit write mapping keeps formal late intact when changing view_only/hidden and rejects mutually exclusive or unsupported practice.
        const formalLate = { enabled: true as const, onTimeAt: onTime, rules: { 0: 0.8 } };
        expect(codeOf(() => planPostEndAccessPatch('set_practice', 'practice', formalLate))).to.equal('set_config_late_invalid');
        expect(codeOf(() => planPostEndAccessPatch('none', 'practice', { enabled: false }))).to.equal('set_config_late_invalid');
        expect(planPostEndAccessPatch('set_practice', 'hidden', formalLate)).to.deep.equal({ allowPostContestView: false });
        expect(planPostEndAccessPatch('set_practice', 'view_only', formalLate)).to.deep.equal({ allowPostContestView: true });
        expect(planPostEndAccessPatch('set_practice', 'view_only', { enabled: false, practice: true })).to.deep.equal({
            allowPostContestView: true,
            late: { enabled: false },
        });
        expect(planPostEndAccessPatch('set_practice', 'practice', { enabled: false })).to.deep.equal({
            allowPostContestView: true,
            allowPostContestSubmit: true,
            late: { enabled: false, practice: true },
        });
        expect(planPostEndAccessPatch('contest_correction', 'hidden')).to.deep.equal({
            allowPostContestView: false,
            allowPostContestPractice: false,
            allowPostContestSubmit: false,
        });
        expect(planPostEndAccessPatch('contest_correction', 'view_only')).to.deep.equal({
            allowPostContestView: true,
            allowPostContestPractice: false,
            allowPostContestSubmit: false,
        });
        expect(planPostEndAccessPatch('contest_correction', 'practice')).to.deep.equal({
            allowPostContestView: true,
            allowPostContestPractice: true,
            allowPostContestSubmit: true,
        });
    });
});
