import { expect } from 'chai';
import { describe, it } from 'node:test';
import { createDraftConfig, parseSetConfig } from '../set-config';
import { buildDraftFields, copyConfigAsDraft, normalizeSetTitle, publishedSetConfig } from '../set-lifecycle';

function codeOf(run: () => void): string {
    try {
        run();
    } catch (error) {
        if (error instanceof TypeError) return error.message;
        throw error;
    }
    throw new Error('expected a TypeError');
}

describe('problem set lifecycle', () => {
    it('creates a draft from a title and purpose only', () => {
        const fields = buildDraftFields('exam', '  期中考试  ');
        expect(fields.title).to.equal('期中考试');
        expect(fields.rule).to.equal('exam');
        expect(fields.pids).to.deep.equal([]);
        expect(fields.setConfig.publication).to.equal('draft');
        expect(fields.setConfig.settings.earlyHandIn).to.equal(true);
        expect(fields).to.not.have.property('beginAt');
        expect(fields).to.not.have.property('endAt');
        expect(buildDraftFields('contest', '校赛').rule).to.equal('contest');
        expect(buildDraftFields('contest', '校赛').setConfig.settings.codePolicy).to.equal('highest');
        expect(codeOf(() => normalizeSetTitle('   '))).to.equal('set_title_invalid');
        expect(codeOf(() => normalizeSetTitle('x'.repeat(65)))).to.equal('set_title_invalid');
    });

    it('hides drafts from students and does not invent a configuration', () => {
        const draft = buildDraftFields('homework', '作业一');
        expect(publishedSetConfig(draft)).to.equal(null);
        const published = parseSetConfig({ ...draft.setConfig, publication: 'published' });
        expect(publishedSetConfig({ setConfig: published })?.publication).to.equal('published');
        expect(codeOf(() => publishedSetConfig({ rule: 'homework', title: '作业一' }))).to.equal('set_config_missing');
    });

    it('copies settings into a new draft without keeping the published state', () => {
        const source = parseSetConfig({
            ...createDraftConfig('homework'),
            publication: 'published',
            revision: 4,
            settings: { ...createDraftConfig('homework').settings, codePolicy: 'acm' },
        });
        const copy = copyConfigAsDraft(source);
        expect(copy.publication).to.equal('draft');
        expect(copy.revision).to.equal(1);
        expect(copy.purpose).to.equal('homework');
        expect(copy.settings.codePolicy).to.equal('acm');
        expect(copy.settings).to.not.equal(source.settings);
    });

    it('sanitizes authorization, gradesReleased, late deadline terms, and experience announcement when copying', () => {
        const base = createDraftConfig('homework');
        const source = parseSetConfig({
            ...base,
            publication: 'published',
            revision: 7,
            settings: {
                ...base.settings,
                authorization: {
                    defaults: { problems: 'answer', records: 'self', scoreboard: true, afterEnd: true },
                    groups: [
                        {
                            groupId: '64b0000000000000000000aa',
                            problems: 'view',
                            records: 'details',
                            scoreboard: false,
                            afterEnd: false,
                        },
                    ],
                },
                experience: {
                    announcement: '旧班级的内部通知',
                    discussion: false,
                    allowSelfTest: false,
                    autoSaveBeforeEnd: true,
                    prohibitCodePaste: true,
                    showDisplayName: true,
                    showDifficulty: true,
                    hideTestCases: true,
                    hideTotalScore: true,
                },
                feedback: {
                    ...base.settings.feedback,
                    gradesReleased: true,
                },
                late: {
                    enabled: true,
                    onTimeAt: new Date('2026-10-15T12:00:00.000Z'),
                    rules: { 24: 0.8, 48: 0.5 },
                    history: [
                        {
                            until: new Date('2026-10-10T12:00:00.000Z'),
                            endAt: new Date('2026-10-20T12:00:00.000Z'),
                            revision: 2,
                            terms: { enabled: false },
                        },
                    ],
                },
            },
        });

        const copy = copyConfigAsDraft(source);
        expect(Object.hasOwn(copy.settings, 'authorization')).to.equal(false);
        expect(copy.settings.authorization).to.equal(undefined);
        expect(copy.settings.feedback.gradesReleased).to.equal(false);
        expect(copy.settings.late).to.deep.equal({ enabled: false });
        expect(Object.hasOwn(copy.settings.late, 'onTimeAt')).to.equal(false);
        expect(Object.hasOwn(copy.settings.late, 'rules')).to.equal(false);
        expect(Object.hasOwn(copy.settings.late, 'history')).to.equal(false);
        expect(copy.settings.experience).to.deep.equal({
            announcement: '',
            discussion: false,
            allowSelfTest: false,
            autoSaveBeforeEnd: true,
            prohibitCodePaste: true,
            showDisplayName: true,
            showDifficulty: true,
            hideTestCases: true,
            hideTotalScore: true,
        });
        // Source remains untouched.
        expect(source.settings.authorization?.groups.length).to.equal(1);
        expect(source.settings.feedback.gradesReleased).to.equal(true);
        expect(source.settings.experience?.announcement).to.equal('旧班级的内部通知');
    });

    it('preserves practice mode flag on late while clearing history and keeps absent experience absent', () => {
        const base = createDraftConfig('exam');
        const source = parseSetConfig({
            ...base,
            publication: 'published',
            revision: 3,
            settings: {
                ...base.settings,
                late: {
                    enabled: false,
                    practice: true,
                    history: [
                        {
                            until: new Date('2026-10-10T12:00:00.000Z'),
                            endAt: new Date('2026-10-20T12:00:00.000Z'),
                            revision: 2,
                            terms: { enabled: false },
                        },
                    ],
                },
            },
        });

        const copy = copyConfigAsDraft(source);
        expect(copy.settings.late).to.deep.equal({ enabled: false, practice: true });
        expect(Object.hasOwn(copy.settings.late, 'history')).to.equal(false);
        expect(Object.hasOwn(copy.settings, 'experience')).to.equal(false);
    });

    it('defaults new homework, exam, and contest drafts to after_deadline objective feedback while copies preserve immediate feedback (A77)', () => {
        for (const purpose of ['homework', 'exam', 'contest'] as const) {
            const draft = buildDraftFields(purpose, `新建-${purpose}`);
            expect(draft.setConfig.settings.feedback.objective).to.deep.equal({ when: 'after_deadline', reveal: 'full' });
            expect(draft.setConfig.settings.feedback.code).to.deep.equal({ when: 'immediate', reveal: 'full', afterDeadline: 'same' });
            expect(draft.setConfig.settings.feedback.programFillChannel).to.equal('code');
            expect(draft.setConfig.settings.feedback.gradesReleased).to.equal(false);
        }

        const base = createDraftConfig('contest');
        const immediateContest = parseSetConfig({
            ...base,
            publication: 'published',
            revision: 3,
            settings: {
                ...base.settings,
                feedback: {
                    ...base.settings.feedback,
                    objective: { when: 'immediate', reveal: 'full' },
                    gradesReleased: true,
                },
            },
        });
        const copied = copyConfigAsDraft(immediateContest);
        expect(copied.settings.feedback.objective).to.deep.equal({ when: 'immediate', reveal: 'full' });
        expect(copied.settings.feedback.gradesReleased).to.equal(false);
        expect(immediateContest.settings.feedback.objective).to.deep.equal({ when: 'immediate', reveal: 'full' });
        expect(immediateContest.settings.feedback.gradesReleased).to.equal(true);
    });
});
