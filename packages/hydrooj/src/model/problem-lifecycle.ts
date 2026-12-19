import type { ProblemKind } from '@hydrooj/common';
import { isPlainObject, compareStructuredCodeRegions, parseProblemKind } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import { parseProblemConfigObject } from '../lib/problem-config';
import db from '../service/db';
import { normalizeStructuredCodeConfig } from './code-evaluation-lifecycle';
import * as document from './document';

const recordColl = db.collection('record');
const recordStatColl = db.collection('record.stat');

const FORBIDDEN_STATEMENT_FIELDS = new Set(['prompt', 'statement', 'description', 'instructions', 'introduction', 'preface']);

export const PROBLEM_STRUCTURAL_FIELDS = new Set([
    'content',
    'statementFormat',
    'programmingStatement',
    'antiAiMarkers',
    'config',
    'problemKind',
    'codeEvaluationStatus',
    'data',
    'additional_file',
    'reference',
    'managedAuthoring',
]);

/** Fields whose evaluation meaning becomes immutable after the first real submission. */
export const PROBLEM_SUBMISSION_LOCKED_FIELDS = new Set(['config', 'problemKind', 'codeEvaluationStatus', 'data', 'reference', 'managedAuthoring']);

export function shouldClaimSubmissionStructureLock(
    problem: {
        problemKind?: ProblemKind;
        structureLockedAt?: Date;
        authoringMode?: 'managed';
        hidden?: boolean;
        managedAuthoring?: { metadataStatus?: 'draft' | 'confirmed' };
    },
    lockStructure: boolean,
): boolean {
    if (!lockStructure || problem.problemKind === undefined || problem.structureLockedAt) return false;
    return problem.authoringMode !== 'managed' || problem.hidden !== true || problem.managedAuthoring?.metadataStatus !== 'draft';
}

export function problemCreateChangedFields(
    problemKind: ProblemKind,
    created: {
        pid?: string;
        difficulty?: number;
        reference?: unknown;
        authoringMode?: unknown;
        sourceMeta?: unknown;
        pidNamespaceId?: unknown;
        managedAuthoring?: unknown;
        knowledgeMapId?: unknown;
        knowledgeNodeIds?: unknown;
        codeEvaluationStatus?: unknown;
        batchImport?: unknown;
        statementFormat?: unknown;
        programmingStatement?: unknown;
    },
): string[] {
    return [
        'title',
        'content',
        'owner',
        'tag',
        'hidden',
        'problemKind',
        'structureRevision',
        'sort',
        'data',
        'additional_file',
        ...(created.pid ? ['pid'] : []),
        ...(created.difficulty ? ['difficulty'] : []),
        ...(created.reference ? ['reference'] : []),
        ...(created.authoringMode ? ['authoringMode'] : []),
        ...(created.sourceMeta ? ['sourceMeta'] : []),
        ...(created.pidNamespaceId ? ['pidNamespaceId'] : []),
        ...(created.managedAuthoring ? ['managedAuthoring'] : []),
        ...(created.knowledgeMapId ? ['knowledgeMapId'] : []),
        ...(created.knowledgeNodeIds ? ['knowledgeNodeIds'] : []),
        ...(created.codeEvaluationStatus ? ['codeEvaluationStatus'] : []),
        ...(created.batchImport ? ['batchImport', 'hasBatchImportIdentity'] : []),
        ...(created.statementFormat ? ['statementFormat'] : []),
        ...(created.programmingStatement ? ['programmingStatement'] : []),
        ...(problemKind !== 'programming' ? ['config'] : []),
    ];
}

/**
 * Preserve the exact inserted docId before either fallible post-create step.
 * Managed creation uses the callback to synchronously clean up failed drafts.
 */
export async function completePersistedProblemCreate(
    docId: number,
    onPersisted: ((docId: number) => void) | undefined,
    emitCreated: () => Promise<unknown>,
    writeAudit: () => Promise<unknown>,
): Promise<number> {
    onPersisted?.(docId);
    await emitCreated();
    await writeAudit();
    return docId;
}

export function problemEditAuditedFields($set: Record<string, unknown>): string[] {
    const fields = Object.keys($set);
    if (Object.hasOwn($set, 'pid')) fields.push('sort');
    return fields;
}

function assertNoSecondaryStatement(value: unknown, path = 'config'): void {
    if (Array.isArray(value)) {
        for (const [index, item] of value.entries()) {
            assertNoSecondaryStatement(item, `${path}[${index}]`);
        }
        return;
    }
    if (!isPlainObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
        const regionStudentText = ['title', 'prompt', 'description'].includes(key) && /\.regions\[\d+\]$/.test(path);
        if (FORBIDDEN_STATEMENT_FIELDS.has(key) && !regionStudentText) {
            throw new ValidationError('config', null, localizedErrorText`题面只能存放在 content，禁止字段 ${path}.${key}`);
        }
        assertNoSecondaryStatement(child, `${path}.${key}`);
    }
}

function normalizeOptions(value: unknown): string[] {
    if (!Array.isArray(value) || value.length < 2 || value.length > 26) {
        throw new ValidationError('config', null, localizedErrorText`选项数量必须为 2–26`);
    }
    const options = value.map((option) => {
        if (typeof option !== 'string' || !option.trim()) {
            throw new ValidationError('config', null, localizedErrorText`选项不能为空`);
        }
        return option.trim();
    });
    if (new Set(options).size !== options.length) {
        throw new ValidationError('config', null, localizedErrorText`选项内容不能重复`);
    }
    return options;
}

function optionKey(index: number): string {
    return String.fromCharCode(65 + index);
}

function normalizeBasicObjective(kind: ProblemKind, main: Record<string, unknown>): Record<string, unknown> {
    if (kind === 'single') {
        const options = normalizeOptions(main.options);
        if (!Number.isSafeInteger(main.answerIndex) || Number(main.answerIndex) < 0 || Number(main.answerIndex) >= options.length) {
            throw new ValidationError('config', null, localizedErrorText`单选题正确项必须属于选项`);
        }
        const answerIndex = Number(main.answerIndex);
        return {
            type: 'objective',
            score: 100,
            main: { options, answerIndex },
            answers: { main: [optionKey(answerIndex), 100, { kind: 'single', choices: options }] },
            options: { main: options },
        };
    }
    if (kind === 'true_false') {
        if (typeof main.answer !== 'boolean') {
            throw new ValidationError('config', null, localizedErrorText`判断题答案必须为正确或错误`);
        }
        const options = ['正确', '错误'];
        return {
            type: 'objective',
            score: 100,
            main: { answer: main.answer },
            answers: {
                main: [
                    main.answer ? 'A' : 'B',
                    100,
                    {
                        kind: 'single',
                        choices: options,
                        presentation: 'truefalse',
                    },
                ],
            },
            options: { main: options },
        };
    }
    if (kind === 'blank') {
        if (typeof main.answer !== 'string' || !main.answer.trim()) {
            throw new ValidationError('config', null, localizedErrorText`填空题可接受答案不能为空`);
        }
        return {
            type: 'objective',
            score: 100,
            main: { answer: main.answer },
            answers: { main: [main.answer, 100, { kind: 'blank' }] },
        };
    }
    if (kind === 'subjective') {
        if (main.gradingInstructions !== undefined && typeof main.gradingInstructions !== 'string') {
            throw new ValidationError('config', null, localizedErrorText`阅卷说明必须是文本`);
        }
        const gradingInstructions = String(main.gradingInstructions || '').trim();
        return {
            type: 'objective',
            score: 100,
            main: { ...(gradingInstructions ? { gradingInstructions } : {}) },
            answers: { main: ['', 100, { kind: 'subjective' }] },
        };
    }
    const options = normalizeOptions(main.options);
    if (
        !Array.isArray(main.answerIndexes) ||
        !main.answerIndexes.length ||
        main.answerIndexes.some((index) => !Number.isSafeInteger(index) || Number(index) < 0 || Number(index) >= options.length)
    ) {
        throw new ValidationError('config', null, localizedErrorText`多选题正确项必须是非空选项子集`);
    }
    const answerIndexes = Array.from(new Set(main.answerIndexes.map(Number))).sort((a, b) => a - b);
    if (answerIndexes.length !== main.answerIndexes.length) {
        throw new ValidationError('config', null, localizedErrorText`多选题正确项不能重复`);
    }
    const rawPartialCreditPercent = main.partialCreditPercent ?? 0;
    if (!Number.isSafeInteger(rawPartialCreditPercent) || Number(rawPartialCreditPercent) < 0 || Number(rawPartialCreditPercent) > 100) {
        throw new ValidationError('config', null, localizedErrorText`多选题部分分比例必须是 0–100 整数`);
    }
    const partialCreditPercent = Number(rawPartialCreditPercent);
    return {
        type: 'objective',
        score: 100,
        main: { options, answerIndexes, partialCreditPercent },
        answers: {
            main: [
                answerIndexes.map(optionKey),
                100,
                {
                    kind: 'multi',
                    choices: options,
                    partialCreditPercent,
                },
            ],
        },
        options: { main: options },
    };
}

export function normalizeStructuredProblemConfig(kind: ProblemKind, config: unknown, currentConfig?: unknown): Record<string, unknown> {
    parseProblemKind(kind);
    if (kind === 'programming') {
        throw new ValidationError('problemKind', null, localizedErrorText`编程题继续使用现有 config.yaml/testdata 编辑链路`);
    }
    if (!isPlainObject(config) || !Object.hasOwn(config, 'main')) {
        throw new ValidationError('config', null, localizedErrorText`结构化题配置必须是包含 main 的对象`);
    }
    if (Object.hasOwn(config, 'testdataSourcePid')) {
        throw new ValidationError('config', null, localizedErrorText`共享测试数据尚未实现`);
    }
    assertNoSecondaryStatement(config);
    if (['single', 'multi', 'true_false', 'blank', 'subjective'].includes(kind)) {
        if (!isPlainObject(config.main)) throw new ValidationError('config', null, localizedErrorText`main 必须是对象`);
        return normalizeBasicObjective(kind, config.main);
    }
    if (kind === 'program_fill' || kind === 'function') {
        if (!isPlainObject(config.main)) throw new ValidationError('config', null, localizedErrorText`main 必须是对象`);
        return normalizeStructuredCodeConfig(kind, { main: config.main }, currentConfig);
    }
    return { ...config, score: 100 };
}

export function structuredProblemUsesTestdata(kind: ProblemKind, config: any): boolean {
    return kind === 'function' || (kind === 'program_fill' && config?.type === 'program_fill' && config?.mode === 'compile');
}

export function structuredProblemConfigForEditor(kind: ProblemKind, configInput: unknown): Record<string, unknown> {
    const config = parseProblemConfigObject({ config: configInput });
    if (!config) throw new ValidationError('config', null, localizedErrorText`结构化题配置无法解析`);
    if (kind === 'function' || (kind === 'program_fill' && config.type === 'program_fill')) {
        const template = config.template || {};
        return {
            main: {
                mode: kind === 'function' ? 'function' : config.mode,
                lang: template.lang || config.langs?.[0] || '',
                source: template.source || '',
                sourceHash: template.sourceHash || '',
                publicRanges: Array.isArray(template.publicRanges) ? template.publicRanges : [],
                regions: Array.isArray(template.regions) ? [...template.regions].sort(compareStructuredCodeRegions) : [],
                ...(kind === 'function' || config.mode === 'compile' ? { cases: Array.isArray(config.cases) ? config.cases : [] } : {}),
            },
        };
    }
    if (kind === 'program_fill') throw new ValidationError('config', null, localizedErrorText`程序填空配置不是 canonical program_fill`);
    return { main: config.main };
}

export function cloneStructuredProblemForLanguage(kind: ProblemKind, config: unknown, language: string): Record<string, unknown> {
    if (!['program_fill', 'function'].includes(kind)) throw new ValidationError('cloneLang');
    const parsed = parseProblemConfigObject({ config });
    if (!parsed || !structuredProblemUsesTestdata(kind, parsed)) throw new ValidationError('cloneLang');
    const editorConfig = structuredProblemConfigForEditor(kind, parsed);
    if (!isPlainObject(editorConfig.main)) throw new ValidationError('cloneLang');
    if (editorConfig.main.lang === language) throw new ValidationError('cloneLang');
    return normalizeStructuredProblemConfig(kind, { main: { ...editorConfig.main, lang: language } }, parsed);
}

export function assertStructureRevision(value: unknown): asserts value is number {
    if (!Number.isSafeInteger(value) || Number(value) < 1) {
        throw new ValidationError('expectedStructureRevision');
    }
}

/**
 * Managed programming publication accepts only author-declared test points.
 * File-name inference remains useful while editing legacy Hydro problems, but
 * it must not make an otherwise unconfigured managed draft publishable.
 */
export function assertProgrammingTestcasesConfigured(configInput: unknown, data: Array<{ name: string }> | undefined): void {
    const config = parseProblemConfigObject({ config: configInput });
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new ValidationError('config', null, localizedErrorText`发布前必须保存有效评测配置`);
    }
    const cases: unknown[] = [];
    if (Array.isArray(config.cases)) cases.push(...config.cases);
    if (Array.isArray(config.subtasks)) {
        for (const subtask of config.subtasks) {
            if (!subtask || typeof subtask !== 'object' || Array.isArray(subtask) || !Array.isArray(subtask.cases)) {
                throw new ValidationError('cases', null, localizedErrorText`子任务必须包含显式测试点`);
            }
            cases.push(...subtask.cases);
        }
    }
    if (!cases.length) throw new ValidationError('cases', null, localizedErrorText`发布前至少需要一个显式测试点`);

    const files = new Set((data || []).map((file) => file?.name).filter((name): name is string => typeof name === 'string' && !!name));
    for (const [index, testcase] of cases.entries()) {
        if (!testcase || typeof testcase !== 'object' || Array.isArray(testcase)) {
            throw new ValidationError('cases', null, localizedErrorText`测试点 ${index + 1} 格式错误`);
        }
        const input = (testcase as { input?: unknown }).input;
        const output = (testcase as { output?: unknown }).output;
        if (typeof input !== 'string' || !input.trim() || typeof output !== 'string' || !output.trim()) {
            throw new ValidationError('cases', null, localizedErrorText`测试点 ${index + 1} 必须同时配置输入与输出`);
        }
        if (input !== '/dev/null' && !files.has(input)) {
            throw new ValidationError('cases', null, localizedErrorText`测试点 ${index + 1} 输入文件不存在：${input}`);
        }
        if (output !== '/dev/null' && !files.has(output)) {
            throw new ValidationError('cases', null, localizedErrorText`测试点 ${index + 1} 输出文件不存在：${output}`);
        }
    }
}

export async function hasStartedProblemContainer(domainId: string, pid: number): Promise<boolean> {
    return !!(await document.coll.findOne(
        {
            domainId,
            docType: document.TYPE_CONTEST,
            pids: pid,
            beginAt: { $lte: new Date() },
        },
        { projection: { _id: 1 } },
    ));
}

export interface ProblemReferenceTarget {
    domainId: string;
    pid: number;
    publicPid?: string;
    aliases: string[];
}

export const BUILTIN_PROBLEM_REFERENCE_BUCKETS = [
    'containers',
    'trainingCourses',
    'records',
    'statuses',
    'problemReferences',
    'solutionsDiscussions',
    'mindmap',
    'tasks',
    'paperDrafts',
    'contestRounds',
    'contestAnswers',
    'practiceContexts',
    'practiceCompletions',
    'permits',
    'contributions',
    'testdataSources',
] as const;

export type BuiltinProblemReferenceBucket = (typeof BUILTIN_PROBLEM_REFERENCE_BUCKETS)[number];

export type ProblemReferenceReport = Record<BuiltinProblemReferenceBucket, number> & Record<string, number>;

export interface ProblemReferenceChecker {
    id: string;
    bucket: string;
    count: (target: ProblemReferenceTarget) => Promise<number>;
}

interface MindmapNodeRefDoc {
    problemIds?: string[];
}

interface TaskRefDoc {
    domainId: string;
    graph?: { nodes?: Array<{ params?: { problemId?: unknown } }> };
}

interface DomainPidRefDoc {
    domainId: string;
    pid: number;
}

interface DomainActivePidRefDoc extends DomainPidRefDoc {
    active?: boolean | null;
}

interface ContestRoundRefDoc {
    domainId: string;
    paperPids: number[];
}

const DEFAULT_PROBLEM_REFERENCE_CHECKERS: readonly ProblemReferenceChecker[] = [
    {
        id: 'document.containers',
        bucket: 'containers',
        count: ({ domainId, pid }) => document.coll.countDocuments({ domainId, docType: document.TYPE_CONTEST, pids: pid }),
    },
    {
        id: 'document.trainingCourses',
        bucket: 'trainingCourses',
        count: ({ domainId, pid }) =>
            document.coll.countDocuments({
                domainId,
                docType: document.TYPE_TRAINING,
                $or: [{ 'dag.pids': pid }, { 'dag.sections.pids': pid }],
            }),
    },
    {
        id: 'record',
        bucket: 'records',
        count: ({ domainId, pid }) => recordColl.countDocuments({ domainId, pid }),
    },
    {
        id: 'record.stat',
        bucket: 'records',
        count: ({ domainId, pid }) => recordStatColl.countDocuments({ domainId, pid }),
    },
    {
        id: 'document.status',
        bucket: 'statuses',
        count: ({ domainId, pid }) => document.collStatus.countDocuments({ domainId, docType: document.TYPE_PROBLEM, docId: pid }),
    },
    {
        id: 'document.problemReferences',
        bucket: 'problemReferences',
        count: ({ domainId, pid }) =>
            document.coll.countDocuments({
                docType: document.TYPE_PROBLEM,
                'reference.domainId': domainId,
                'reference.pid': pid,
            }),
    },
    {
        id: 'document.solutions',
        bucket: 'solutionsDiscussions',
        count: ({ domainId, pid }) =>
            document.coll.countDocuments({
                domainId,
                docType: document.TYPE_PROBLEM_SOLUTION,
                parentType: document.TYPE_PROBLEM,
                parentId: pid,
            }),
    },
    {
        id: 'document.discussions',
        bucket: 'solutionsDiscussions',
        count: ({ domainId, pid }) =>
            document.coll.countDocuments({
                domainId,
                docType: document.TYPE_DISCUSSION,
                parentType: document.TYPE_PROBLEM,
                parentId: pid,
            }),
    },
    {
        id: 'mindmap.nodes',
        bucket: 'mindmap',
        count: ({ aliases }) => db.collection<MindmapNodeRefDoc>('mindmap.nodes').countDocuments({ problemIds: { $in: aliases } }),
    },
    {
        id: 'tasks.tasks',
        bucket: 'tasks',
        count: ({ domainId, pid, publicPid }) =>
            db.collection<TaskRefDoc>('tasks.tasks').countDocuments({
                domainId,
                'graph.nodes.params.problemId': { $in: [pid, String(pid), publicPid].filter(Boolean) },
            }),
    },
    {
        id: 'vigil.paper_draft',
        bucket: 'paperDrafts',
        count: ({ domainId, pid }) => db.collection<DomainPidRefDoc>('vigil.paper_draft').countDocuments({ domainId, pid }),
    },
    {
        id: 'contest.rounds',
        bucket: 'contestRounds',
        count: ({ domainId, pid }) => db.collection<ContestRoundRefDoc>('contest.rounds').countDocuments({ domainId, paperPids: pid }),
    },
    {
        id: 'contest.answers',
        bucket: 'contestAnswers',
        count: ({ domainId, pid }) => db.collection<DomainPidRefDoc>('contest.answers').countDocuments({ domainId, pid }),
    },
    {
        id: 'practice.contexts',
        bucket: 'practiceContexts',
        count: ({ domainId, pid }) => db.collection('practice.contexts').countDocuments({ domainId, pid }),
    },
    {
        id: 'practice.contextualCompletions',
        bucket: 'practiceCompletions',
        count: ({ domainId, pid }) => db.collection('practice.contextualCompletions').countDocuments({ domainId, pid }),
    },
    {
        id: 'problem.permits',
        bucket: 'permits',
        count: ({ domainId, pid }) =>
            db.collection<DomainActivePidRefDoc>('problem.permits').countDocuments({ domainId, pid, active: { $in: [true, null] } }),
    },
    {
        id: 'problem.permitSources',
        bucket: 'permits',
        count: ({ domainId, pid }) =>
            db.collection<DomainActivePidRefDoc>('problem.permitSources').countDocuments({ domainId, pid, active: { $in: [true, null] } }),
    },
    {
        id: 'problem.contributions',
        bucket: 'contributions',
        count: ({ domainId, pid }) =>
            db.collection<DomainActivePidRefDoc>('problem.contributions').countDocuments({ domainId, pid, active: { $in: [true, null] } }),
    },
    {
        id: 'document.testdataSources',
        bucket: 'testdataSources',
        count: ({ domainId, pid }) =>
            document.coll.countDocuments({
                domainId,
                docType: document.TYPE_PROBLEM,
                $or: [{ testdataSourcePid: pid }, { 'config.testdataSourcePid': pid }],
            }),
    },
];

const problemReferenceCheckers = new Map<string, ProblemReferenceChecker>(
    DEFAULT_PROBLEM_REFERENCE_CHECKERS.map((checker) => [checker.id, checker]),
);

/**
 * Register or replace a problem hard-delete reference checker.
 * Returns a disposer that restores the previous registration (if any).
 */
export function registerProblemReferenceChecker(checker: ProblemReferenceChecker): () => void {
    const id = typeof checker?.id === 'string' ? checker.id.trim() : '';
    const bucket = typeof checker?.bucket === 'string' ? checker.bucket.trim() : '';
    if (!id) throw new TypeError('problem reference checker id must be a non-empty string');
    if (!bucket) throw new TypeError('problem reference checker bucket must be a non-empty string');
    if (typeof checker?.count !== 'function') throw new TypeError('problem reference checker count must be a function');
    const normalized: ProblemReferenceChecker = { id, bucket, count: checker.count };
    const previous = problemReferenceCheckers.get(id);
    problemReferenceCheckers.set(id, normalized);
    return () => {
        if (problemReferenceCheckers.get(id) !== normalized) return;
        if (previous) problemReferenceCheckers.set(id, previous);
        else problemReferenceCheckers.delete(id);
    };
}

export function listProblemReferenceCheckers(): readonly ProblemReferenceChecker[] {
    return Array.from(problemReferenceCheckers.values());
}

export function problemReferenceCount(report: ProblemReferenceReport): number {
    return Object.values(report).reduce((total, count) => total + count, 0);
}

/**
 * Synchronous, registry-driven hard-delete guard. Every registered checker must
 * succeed and return a non-negative safe integer; errors propagate fail-closed
 * so a partial scan can never be mistaken for permission to delete.
 */
export async function findProblemReferences(domainId: string, pid: number, publicPid?: string): Promise<ProblemReferenceReport> {
    const aliases = Array.from(new Set([String(pid), publicPid].filter((value): value is string => Boolean(value))));
    const target: ProblemReferenceTarget = { domainId, pid, publicPid, aliases };
    const checkers = Array.from(problemReferenceCheckers.values());
    const entries = await Promise.all(
        checkers.map(async (checker) => {
            const count = await checker.count(target);
            if (!Number.isSafeInteger(count) || count < 0) {
                throw new RangeError(`problem reference checker "${checker.id}" returned invalid count: ${String(count)}`);
            }
            return { bucket: checker.bucket, count };
        }),
    );
    const report = Object.fromEntries(BUILTIN_PROBLEM_REFERENCE_BUCKETS.map((bucket) => [bucket, 0])) as ProblemReferenceReport;
    for (const { bucket, count } of entries) {
        report[bucket] = (report[bucket] ?? 0) + count;
    }
    return report;
}
