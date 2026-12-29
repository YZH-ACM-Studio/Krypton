import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import { localizeErrorParameter, LocalizedErrorText, localizedErrorText } from '@hydrooj/framework';

(global as any).Hydro ||= { model: {} };

class TestValidationError extends Error {
    name = 'ValidationError';
}

const counts = new Map<string, number>();
const collectionQueries: Array<{ name: string; query: any }> = [];
const documentQueries: any[] = [];
let failingCollection = '';

const dbStub = {
    collection(name: string) {
        return {
            async countDocuments(query: any) {
                collectionQueries.push({ name, query: structuredClone(query) });
                if (name === failingCollection) throw new Error(`query failed: ${name}`);
                return counts.get(name) || 0;
            },
        };
    },
};

const documentStub = {
    TYPE_PROBLEM: 10,
    TYPE_PROBLEM_SOLUTION: 11,
    TYPE_DISCUSSION: 21,
    TYPE_CONTEST: 30,
    TYPE_TRAINING: 40,
    coll: {
        async countDocuments(query: any) {
            documentQueries.push(structuredClone(query));
            return counts.get(`document:${query.docType}:${query.parentType || ''}`) || 0;
        },
        async findOne() {
            return null;
        },
    },
    collStatus: {
        async countDocuments(query: any) {
            documentQueries.push(structuredClone(query));
            return counts.get('document.status') || 0;
        },
    },
};

const dbPath = require.resolve('../src/service/db.ts');
const documentPath = require.resolve('../src/model/document.ts');
const errorPath = require.resolve('../src/error.ts');
const lifecyclePath = require.resolve('../src/model/problem-lifecycle.ts');
const previous = new Map<string, NodeModule | undefined>([
    [dbPath, require.cache[dbPath]],
    [documentPath, require.cache[documentPath]],
    [errorPath, require.cache[errorPath]],
    [lifecyclePath, require.cache[lifecyclePath]],
]);

require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { __esModule: true, default: dbStub },
} as NodeModule;
require.cache[documentPath] = {
    id: documentPath,
    filename: documentPath,
    loaded: true,
    exports: documentStub,
} as NodeModule;
require.cache[errorPath] = {
    id: errorPath,
    filename: errorPath,
    loaded: true,
    exports: { localizeErrorParameter, LocalizedErrorText, localizedErrorText, ValidationError: TestValidationError },
} as NodeModule;
delete require.cache[lifecyclePath];

const lifecycle = require(lifecyclePath) as typeof import('../src/model/problem-lifecycle');
const { templateSourceHash } = require('../src/lib/problem-config') as typeof import('../src/lib/problem-config');

beforeEach(() => {
    counts.clear();
    collectionQueries.length = 0;
    documentQueries.length = 0;
    failingCollection = '';
});

describe('P2.12 minimal problem lifecycle', () => {
    it('binds a copied question and its choices to the new paper even across domains and renumbering', () => {
        const { cloneStatement } = require('../src/lib/problem-clone') as typeof import('../src/lib/problem-clone');
        const { publicStatement } = require('../src/lib/teach-paper-statement') as typeof import('../src/lib/teach-paper-statement');
        const { clientQuestions } = require('../src/lib/problem-config') as typeof import('../src/lib/problem-config');
        const source = {
            domainId: 'library', docId: 17, displayPid: 'P5019', origins: ['https://course.test'],
            attachments: [{ name: 'a.png' }],
        };
        const body = JSON.stringify({
            'zh-CN': '![图](/d/library/p/P5019/file/a.png)',
            en: '![image](https://course.test/p/17/file/a.png) and `![sample](/p/17/file/a.png)`',
        });
        const original = lifecycle.normalizeStructuredProblemConfig('single', {
            main: { options: ['![A](/p/17/file/a.png)', '![B](/d/other/p/17/file/a.png)'], answerIndex: 1 },
        });
        const input = lifecycle.structuredProblemConfigForEditor('single', original);
        const copy = cloneStatement(source, body, input);
        const config = lifecycle.normalizeStructuredProblemConfig('single', copy.editor);
        const view = publicStatement(25, copy.content, { questions: clientQuestions(config) }, {
            domainId: 'class', id: 'final', type: 'exam', displayPid: 'P6000', attachments: source.attachments,
        });
        const path = '/teach/exam/final/paper/25/file/a.png';
        expect(JSON.parse(view.statement)).to.deep.equal({
            'zh-CN': `![图](${path})`,
            en: `![image](${path}) and \`![sample](/p/17/file/a.png)\``,
        });
        expect(view.options).to.deep.equal([`![A](${path})`, '![B](/d/other/p/17/file/a.png)']);
        expect(config.main).to.deep.include({ answerIndex: 1 });
        expect(clientQuestions(original)[0].choices[0]).to.equal('![A](/p/17/file/a.png)');
    });

    for (const failureStage of ['problem/add', 'problem.create audit'] as const) {
        it(`captures the exact inserted docId before a ${failureStage} failure`, async () => {
            let persistedDocId: number | null = null;
            let emitted = false;
            let audited = false;
            let caught: Error | null = null;
            try {
                await lifecycle.completePersistedProblemCreate(
                    3101,
                    (docId) => {
                        persistedDocId = docId;
                    },
                    async () => {
                        emitted = true;
                        if (failureStage === 'problem/add') throw new Error('injected problem/add failure');
                    },
                    async () => {
                        audited = true;
                        if (failureStage === 'problem.create audit') throw new Error('injected problem.create audit failure');
                    },
                );
            } catch (error) {
                caught = error as Error;
            }
            expect(caught?.message).to.include(`injected ${failureStage} failure`);
            expect(persistedDocId).to.equal(3101);
            expect(emitted).to.equal(true);
            expect(audited).to.equal(failureStage === 'problem.create audit');
        });
    }

    it('records every created problem field that varies by create input', () => {
        expect(lifecycle.problemCreateChangedFields('programming', {})).not.to.include('config');
        expect(
            lifecycle.problemCreateChangedFields('multi', {
                pid: 'M1',
                difficulty: 3,
                reference: { domainId: 'system', pid: 1 },
            }),
        ).to.include.members(['pid', 'difficulty', 'reference', 'config']);
        expect(lifecycle.problemCreateChangedFields('blank', {})).to.include('config');
        expect(
            lifecycle.problemCreateChangedFields('programming', {
                authoringMode: 'managed',
                sourceMeta: { template: 'self' },
                managedAuthoring: { metadataStatus: 'draft' },
            }),
        ).to.include.members(['authoringMode', 'sourceMeta', 'managedAuthoring']);
    });

    it('audits the sort key derived when a custom problem id is set or cleared', () => {
        expect(lifecycle.problemEditAuditedFields({ pid: 'NEW-ID' })).to.deep.equal(['pid', 'sort']);
        expect(lifecycle.problemEditAuditedFields({ pid: '' })).to.deep.equal(['pid', 'sort']);
        expect(lifecycle.problemEditAuditedFields({ title: 'Only metadata' })).to.deep.equal(['title']);
    });

    it('treats managed review metadata as revision-bound structure', () => {
        expect(lifecycle.PROBLEM_STRUCTURAL_FIELDS.has('managedAuthoring')).to.equal(true);
    });

    it('keeps editorial fields revision-bound without freezing them after historical submissions', () => {
        expect(lifecycle.PROBLEM_STRUCTURAL_FIELDS.has('content')).to.equal(true);
        expect(lifecycle.PROBLEM_STRUCTURAL_FIELDS.has('additional_file')).to.equal(true);
        expect(lifecycle.PROBLEM_SUBMISSION_LOCKED_FIELDS.has('content')).to.equal(false);
        expect(lifecycle.PROBLEM_SUBMISSION_LOCKED_FIELDS.has('additional_file')).to.equal(false);
        expect(lifecycle.PROBLEM_SUBMISSION_LOCKED_FIELDS.has('config')).to.equal(true);
        expect(lifecycle.PROBLEM_SUBMISSION_LOCKED_FIELDS.has('problemKind')).to.equal(true);
        expect(lifecycle.PROBLEM_SUBMISSION_LOCKED_FIELDS.has('managedAuthoring')).to.equal(true);
    });

    it('keeps an exact hidden managed draft editable while its author validates submissions', () => {
        const draft = {
            problemKind: 'programming' as const,
            hidden: true,
            authoringMode: 'managed' as const,
            managedAuthoring: { metadataStatus: 'draft' as const },
            structureRevision: 7,
        };

        expect(lifecycle.shouldClaimSubmissionStructureLock(draft, true)).to.equal(false);
        expect(lifecycle.shouldClaimSubmissionStructureLock({ ...draft, hidden: false }, true)).to.equal(true);
        expect(lifecycle.shouldClaimSubmissionStructureLock({ ...draft, managedAuthoring: { metadataStatus: 'confirmed' as const } }, true)).to.equal(
            true,
        );
        expect(lifecycle.shouldClaimSubmissionStructureLock({ ...draft, authoringMode: undefined }, true)).to.equal(true);
        expect(lifecycle.shouldClaimSubmissionStructureLock({ ...draft, managedAuthoring: undefined }, true)).to.equal(true);
        expect(lifecycle.shouldClaimSubmissionStructureLock({ ...draft, structureLockedAt: new Date() }, true)).to.equal(false);
        expect(lifecycle.shouldClaimSubmissionStructureLock(draft, false)).to.equal(false);
    });

    it('accepts explicit flat or subtask programming test points and verifies their files', () => {
        expect(() =>
            lifecycle.assertProgrammingTestcasesConfigured({ cases: [{ input: '1.in', output: '1.out' }] }, [{ name: '1.in' }, { name: '1.out' }]),
        ).not.to.throw();
        expect(() =>
            lifecycle.assertProgrammingTestcasesConfigured(
                {
                    subtasks: [
                        { id: 1, cases: [{ input: '1.in', output: '1.out' }] },
                        { id: 2, cases: [{ input: '2.in', output: '2.out' }] },
                    ],
                },
                [{ name: '1.in' }, { name: '1.out' }, { name: '2.in' }, { name: '2.out' }],
            ),
        ).not.to.throw();
    });

    it('does not infer publishable programming test points from uploaded files', () => {
        expect(() =>
            lifecycle.assertProgrammingTestcasesConfigured('time: 1s\nmemory: 256m\n', [
                { name: 'config.yaml' },
                { name: '1.in' },
                { name: '1.out' },
            ]),
        ).to.throw(TestValidationError);
        expect(() =>
            lifecycle.assertProgrammingTestcasesConfigured({ subtasks: [{ id: 1, cases: [{ input: 'missing.in', output: '1.out' }] }] }, [
                { name: '1.out' },
            ]),
        ).to.throw(TestValidationError);
    });

    it('keeps content as the only statement and fixes the structured score at 100', () => {
        expect(
            lifecycle.normalizeStructuredProblemConfig('single', {
                main: { options: ['Alpha', 'Beta'], answerIndex: 1 },
                score: 1,
            }),
        ).to.deep.equal({
            type: 'objective',
            score: 100,
            main: { options: ['Alpha', 'Beta'], answerIndex: 1 },
            answers: { main: ['B', 100, { kind: 'single', choices: ['Alpha', 'Beta'] }] },
            options: { main: ['Alpha', 'Beta'] },
        });
        for (const config of [{}, { main: {}, meta: { prompt: 'duplicate' } }, { main: {}, testdataSourcePid: 8 }]) {
            expect(() => lifecycle.normalizeStructuredProblemConfig('single', config)).to.throw(TestValidationError);
        }
    });

    it('normalizes all basic single-problem objective kinds and validates on the server', () => {
        expect(lifecycle.normalizeStructuredProblemConfig('true_false', { main: { answer: false } })).to.have.nested.property('answers.main[0]', 'B');
        expect(lifecycle.normalizeStructuredProblemConfig('blank', { main: { answer: 'CaseSensitive' } })).to.have.nested.property(
            'answers.main[0]',
            'CaseSensitive',
        );
        const multi = lifecycle.normalizeStructuredProblemConfig('multi', {
            main: { options: ['A1', 'B1', 'C1'], answerIndexes: [2, 0], partialCreditPercent: 35 },
        });
        expect(multi).to.have.nested.property('answers.main[2].partialCreditPercent', 35);
        expect(multi).to.have.nested.property('answers.main[0]').that.deep.equals(['A', 'C']);
        expect(
            lifecycle.normalizeStructuredProblemConfig('multi', {
                main: { options: ['A1', 'B1'], answerIndexes: [0] },
            }),
        ).to.have.nested.property('main.partialCreditPercent', 0);

        for (const [kind, config] of [
            ['single', { main: { options: ['same', 'same'], answerIndex: 0 } }],
            ['single', { main: { options: ['a', 'b'], answerIndex: 3 } }],
            ['multi', { main: { options: ['a', 'b'], answerIndexes: [], partialCreditPercent: 0 } }],
            ['multi', { main: { options: ['a', 'b'], answerIndexes: [0], partialCreditPercent: 1.5 } }],
            ['true_false', { main: { answer: 'true' } }],
            ['blank', { main: { answer: '   ' } }],
        ] as const) {
            expect(() => lifecycle.normalizeStructuredProblemConfig(kind, config)).to.throw(TestValidationError);
        }
    });

    it('normalizes a single subjective problem without an automatic answer', () => {
        expect(
            lifecycle.normalizeStructuredProblemConfig('subjective', {
                main: { gradingInstructions: 'Award for reasoning.' },
            }),
        ).to.deep.equal({
            type: 'objective',
            score: 100,
            main: { gradingInstructions: 'Award for reasoning.' },
            answers: { main: ['', 100, { kind: 'subjective' }] },
        });
        expect(() =>
            lifecycle.normalizeStructuredProblemConfig('subjective', {
                main: { gradingInstructions: 42 },
            }),
        ).to.throw(TestValidationError);
    });

    it('normalizes text and compile program-fill modes without sharing schemas', () => {
        const textSource = ['for (;;) {', 'i++;', 'j++;', '}'].join('\n');
        const text = lifecycle.normalizeStructuredProblemConfig('program_fill', {
            main: {
                mode: 'text',
                lang: '',
                source: textSource,
                sourceHash: templateSourceHash(textSource),
                publicRanges: [
                    { startLine: 0, endLine: 1 },
                    { startLine: 3, endLine: 4 },
                ],
                regions: [
                    { id: '', startLine: 1, endLine: 2 },
                    { id: '', startLine: 2, endLine: 3, prompt: '第二空' },
                ],
            },
        });
        expect(text).to.include({ type: 'program_fill', mode: 'text', score: 100 });
        expect(text).not.to.have.property('main');
        expect(text).not.to.have.property('answers');
        expect(text).not.to.have.property('cases');
        expect(text).to.have.nested.property('template.regions').with.length(2);
        expect(() =>
            lifecycle.normalizeStructuredProblemConfig('program_fill', {
                main: {
                    mode: 'text',
                    lang: '',
                    source: 'i++;\nj++;',
                    sourceHash: templateSourceHash('i++;\nj++;'),
                    publicRanges: [],
                    regions: [{ id: '', startLine: 0, endLine: 2 }],
                },
            }),
        ).to.throw(TestValidationError);

        const compiledSource = ['int main() {', 'i++;', '}'].join('\n');
        const compiled = lifecycle.normalizeStructuredProblemConfig('program_fill', {
            main: {
                mode: 'compile',
                lang: 'cc.cc17',
                source: compiledSource,
                sourceHash: templateSourceHash(compiledSource),
                publicRanges: [
                    { startLine: 0, endLine: 1 },
                    { startLine: 2, endLine: 3 },
                ],
                regions: [{ id: '', startLine: 1, endLine: 2, prompt: '填写一行' }],
                cases: [{ input: '1.in', output: '1.out' }],
            },
        });
        expect(compiled).to.include({
            type: 'program_fill',
            mode: 'compile',
            score: 100,
        });
        expect(compiled).to.have.nested.property('template.lang', 'cc.cc17');
        expect(compiled)
            .to.have.nested.property('template.regions[0].id')
            .that.matches(/^r_[A-Za-z0-9_-]{12,32}$/);
        expect(lifecycle.structuredProblemUsesTestdata('program_fill', compiled)).to.equal(true);
        expect(
            lifecycle.structuredProblemUsesTestdata('program_fill', {
                type: 'program_fill',
                mode: 'text',
            }),
        ).to.equal(false);
        expect(
            lifecycle.structuredProblemUsesTestdata('program_fill', {
                type: 'program_fill',
                mode: 'compile',
            }),
        ).to.equal(true);
    });

    it('normalizes function problems with multiple multi-line regions', () => {
        const functionSource = ['int first() {', '  return 1;', '}', 'int second() {', '  return 2;', '}'].join('\n');
        const compiled = lifecycle.normalizeStructuredProblemConfig('function', {
            main: {
                mode: 'function',
                lang: 'cc.cc17',
                source: functionSource,
                sourceHash: templateSourceHash(functionSource),
                publicRanges: [],
                regions: [
                    { id: '', startLine: 0, endLine: 3, title: 'first' },
                    { id: '', startLine: 3, endLine: 6, title: 'second', description: '第二个函数' },
                ],
                cases: [{ input: '1.in', output: '1.out' }],
            },
        });
        expect(compiled).to.include({ type: 'function', score: 100 });
        expect(compiled).to.have.nested.property('template.regions').with.length(2);
        expect(compiled).to.have.nested.property('template.regions[1].description', '第二个函数');
        expect(lifecycle.structuredProblemUsesTestdata('function', compiled)).to.equal(true);
    });

    it('creates an immutable different-language clone config with the same private source hash', () => {
        const source = lifecycle.normalizeStructuredProblemConfig('function', {
            main: {
                mode: 'function',
                lang: 'cc.cc17',
                source: 'int solve() { return 1; }',
                sourceHash: templateSourceHash('int solve() { return 1; }'),
                publicRanges: [],
                regions: [{ id: '', startLine: 0, endLine: 1, title: 'solve' }],
                cases: [{ input: '1.in', output: '1.out' }],
            },
        });
        const clone = lifecycle.cloneStructuredProblemForLanguage('function', source, 'py.py3');
        expect(clone).to.have.nested.property('template.lang', 'py.py3');
        expect(clone).to.have.nested.property('langs[0]', 'py.py3');
        expect(clone).to.have.nested.property('template.source', (source as any).template.source);
        expect(clone).to.have.nested.property('template.sourceHash', (source as any).template.sourceHash);
        expect(() => lifecycle.cloneStructuredProblemForLanguage('function', source, 'cc.cc17')).to.throw(TestValidationError);
    });

    it('runs the registry-driven reference scan and reports every reference class including the 5 added collections', async () => {
        counts.set('document:30:', 1);
        counts.set('document:40:', 2);
        counts.set('record', 3);
        counts.set('record.stat', 4);
        counts.set('document.status', 5);
        counts.set('document:10:', 6);
        counts.set('document:11:10', 7);
        counts.set('document:21:10', 8);
        counts.set('mindmap.nodes', 9);
        counts.set('tasks.tasks', 10);
        counts.set('vigil.paper_draft', 11);
        counts.set('problem.permits', 12);
        counts.set('problem.permitSources', 13);
        counts.set('problem.contributions', 14);
        counts.set('practice.contexts', 15);
        counts.set('practice.contextualCompletions', 16);
        counts.set('contest.rounds', 17);
        counts.set('contest.answers', 18);

        const report = await lifecycle.findProblemReferences('system', 42, 'P42');
        expect(report).to.deep.equal({
            containers: 1,
            trainingCourses: 2,
            records: 7,
            statuses: 5,
            problemReferences: 6,
            solutionsDiscussions: 15,
            mindmap: 0,
            tasks: 10,
            paperDrafts: 11,
            contestRounds: 17,
            contestAnswers: 18,
            practiceContexts: 15,
            practiceCompletions: 16,
            permits: 25,
            contributions: 14,
            testdataSources: 6,
        });
        expect(lifecycle.problemReferenceCount(report)).to.equal(168);
        expect(collectionQueries.map((item) => item.name)).to.not.include('mindmap.nodes');
        expect(collectionQueries.map((item) => item.name)).to.include.members([
            'record',
            'record.stat',
            'tasks.tasks',
            'vigil.paper_draft',
            'contest.rounds',
            'contest.answers',
            'practice.contexts',
            'practice.contextualCompletions',
            'problem.permits',
            'problem.permitSources',
            'problem.contributions',
        ]);
        const byCollection = new Map(collectionQueries.map((item) => [item.name, item.query]));
        expect(byCollection.get('problem.contributions')).to.deep.equal({
            domainId: 'system',
            pid: 42,
            active: { $in: [true, null] },
        });
        expect(byCollection.get('practice.contexts')).to.deep.equal({ domainId: 'system', pid: 42 });
        expect(byCollection.get('practice.contextualCompletions')).to.deep.equal({ domainId: 'system', pid: 42 });
        expect(byCollection.get('contest.rounds')).to.deep.equal({ domainId: 'system', paperPids: 42 });
        expect(byCollection.get('contest.answers')).to.deep.equal({ domainId: 'system', pid: 42 });
        const reverseReferenceQuery = documentQueries.find((query) => query['reference.domainId']);
        expect(reverseReferenceQuery).to.deep.equal({
            docType: 10,
            'reference.domainId': 'system',
            'reference.pid': 42,
        });
        const trainingQuery = documentQueries.find((query) => query.docType === 40);
        expect(trainingQuery).to.deep.equal({
            domainId: 'system',
            docType: 40,
            $or: [{ 'dag.pids': 42 }, { 'dag.sections.pids': 42 }],
        });
    });

    for (const [collectionName, bucket] of [
        ['problem.contributions', 'contributions'],
        ['practice.contexts', 'practiceContexts'],
        ['practice.contextualCompletions', 'practiceCompletions'],
        ['contest.rounds', 'contestRounds'],
        ['contest.answers', 'contestAnswers'],
    ] as const) {
        it(`blocks hard delete when only ${collectionName} references the problem`, async () => {
            counts.set(collectionName, 1);
            const report = await lifecycle.findProblemReferences('system', 2001, 'P2001');
            expect(report[bucket]).to.equal(1);
            expect(lifecycle.problemReferenceCount(report)).to.equal(1);
        });
    }

    it('fails closed when any registered reference query fails', async () => {
        for (const collectionName of ['tasks.tasks', 'problem.contributions', 'practice.contextualCompletions', 'contest.answers']) {
            failingCollection = collectionName;
            const error = await lifecycle.findProblemReferences('system', 42, 'P42').catch((caught) => caught);
            expect(error).to.be.instanceOf(Error);
            expect(error.message).to.equal(`query failed: ${collectionName}`);
        }
    });

    it('supports registering custom reference checkers and fails closed on invalid counts', async () => {
        const disposeCustom = lifecycle.registerProblemReferenceChecker({
            id: 'plugin.customRefs',
            bucket: 'customRefs',
            count: async ({ domainId, pid }) => (domainId === 'system' && pid === 42 ? 3 : 0),
        });
        try {
            const report = await lifecycle.findProblemReferences('system', 42, 'P42');
            expect(report.customRefs).to.equal(3);
            expect(lifecycle.problemReferenceCount(report)).to.equal(3);
        } finally {
            disposeCustom();
        }
        const afterDispose = await lifecycle.findProblemReferences('system', 42, 'P42');
        expect(afterDispose.customRefs).to.equal(undefined);
        expect(lifecycle.problemReferenceCount(afterDispose)).to.equal(0);

        const disposeBroken = lifecycle.registerProblemReferenceChecker({
            id: 'plugin.brokenCount',
            bucket: 'broken',
            count: async () => -1,
        });
        try {
            const error = await lifecycle.findProblemReferences('system', 42, 'P42').catch((caught) => caught);
            expect(error).to.be.instanceOf(RangeError);
        } finally {
            disposeBroken();
        }
    });
});

process.on('exit', () => {
    for (const [path, cached] of previous) {
        if (cached) require.cache[path] = cached;
        else delete require.cache[path];
    }
});
