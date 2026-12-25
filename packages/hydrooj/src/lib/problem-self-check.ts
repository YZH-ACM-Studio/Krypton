import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { ObjectId } from 'mongodb';
import {
    compareStructuredCodeRegions,
    effectiveProblemKind,
    extractSamples,
    isPlainObject,
    readSubtasksFromFiles,
    STATUS,
    type LangConfig,
    type ProblemKind,
    type SampleCase,
    type StructuredCodeRegion,
    type StructuredCodeTemplate,
} from '@hydrooj/common';
import { isProblemConfigFilename, sourceLanguageIds } from '@hydrooj/common/cases';
import { streamToBuffer } from '@hydrooj/utils/lib/utils';
import { nanoid } from 'nanoid';
import { ForbiddenError, localizedErrorText, type LocalizedErrorText, ValidationError } from '../error';
import type {
    DomainDoc,
    ProblemAuthorSelfCheck,
    ProblemAuthorSelfCheckFingerprints,
    ProblemAuthorSelfCheckSampleItemSnapshot,
    ProblemAuthorSelfCheckSamplesSnapshot,
    ProblemAuthorSelfCheckTestdataCaseSnapshot,
    ProblemAuthorSelfCheckTestdataSnapshot,
    ProblemDoc,
    ProblemReferenceSolution,
    RecordDoc,
    SelfCheckCheckerMode,
    SelfCheckOverallStatus,
    SelfCheckSamplesState,
    SelfCheckTestdataState,
} from '../interface';
import { Logger } from '../logger';
import type { ProblemAclUser } from '../model/problem-access';
import { parseProblemConfigObject } from './problem-config';
import { formatRecordJudgeMessages } from './record-judge-presentation';

function unwrapDefault<T>(mod: unknown): T {
    if (mod && (typeof mod === 'object' || typeof mod === 'function') && Object.hasOwn(mod, 'default')) {
        const unwrapped = (mod as { default?: T }).default;
        if (unwrapped !== undefined) return unwrapped;
    }
    return mod as T;
}

function createDeferredModel<T>(load: () => T): () => T {
    let cached: T | undefined;
    // Resolve while a test harness can still intercept require. Without an app
    // bus the real model throws ReferenceError; keep the module loadable and retry later.
    try {
        cached = load();
    } catch (error) {
        cached = undefined;
        if (!(error instanceof ReferenceError)) throw error;
    }
    return () => {
        cached ??= load();
        return cached;
    };
}

const documentModel = createDeferredModel(() => require('../model/document') as typeof import('../model/document'));
const problemAccessModel = createDeferredModel(() => require('../model/problem-access') as typeof import('../model/problem-access'));
const problemModel = createDeferredModel(() => unwrapDefault<typeof import('../model/problem').default>(require('../model/problem')));
const recordModel = createDeferredModel(() => unwrapDefault<typeof import('../model/record').default>(require('../model/record')));
const settingModel = createDeferredModel(() => require('../model/setting') as typeof import('../model/setting'));
const storageModel = createDeferredModel(() => unwrapDefault<typeof import('../model/storage').default>(require('../model/storage')));
const systemModel = createDeferredModel(() => unwrapDefault<typeof import('../model/system').default>(require('../model/system')));
const userModel = createDeferredModel(() => unwrapDefault<typeof import('../model/user').default>(require('../model/user')));

const logger = new Logger('problem-self-check');

export type SelfCheckDomainScope = DomainDoc | { langs?: string } | null | undefined;

export type SelfCheckScope = 'all' | 'testdata' | 'samples';
export type SelfCheckSolutionSource = 'reference_solution' | 'structured_template';

export const SELF_CHECK_STALE_REASON_LABELS = Object.freeze({
    solution: '标程',
    testdata: '测试数据',
    samples: '样例',
    limits: '时空限制与判题器',
} as const);

export const SELF_CHECK_DOC_PROJECTION = Object.freeze({
    domainId: 1,
    docId: 1,
    pid: 1,
    problemKind: 1,
    codeEvaluationStatus: 1,
    statementFormat: 1,
    programmingStatement: 1,
    content: 1,
    config: 1,
    data: 1,
    reference: 1,
    referenceSolution: 1,
    authorSelfCheck: 1,
} as const);

export interface ProblemSelfCheckSummaryView {
    status: SelfCheckOverallStatus;
    staleReasons: string[];
    lastRunAt?: string;
    lastRunBy?: number;
    lastRunByName?: string;
    hasReferenceSolution: boolean;
    hasTestdata: boolean;
    sampleCount: number;
    checkerMode: SelfCheckCheckerMode;
    testdataState?: SelfCheckTestdataState;
    samplesState?: SelfCheckSamplesState;
}

export interface ProblemSelfCheckTestdataDetailView {
    state: SelfCheckTestdataState;
    rid?: string;
    status?: number;
    score?: number;
    passedCount?: number;
    totalCount?: number;
    compilerTexts?: string[];
    cases?: ProblemAuthorSelfCheckTestdataCaseSnapshot[];
    message?: string;
}

export interface ProblemSelfCheckSampleItemView {
    id: number;
    input: string;
    expectedOutput: string;
    actualOutput?: string;
    stderr?: string;
    status?: number;
    timeMs?: number;
    memoryKb?: number;
    passed?: boolean;
    manualReview?: boolean;
}

export interface ProblemSelfCheckSamplesDetailView {
    state: SelfCheckSamplesState;
    rid?: string;
    status?: number;
    message?: string;
    compilerTexts?: string[];
    items: ProblemSelfCheckSampleItemView[];
}

export interface ProblemSelfCheckDetailView {
    testdata: ProblemSelfCheckTestdataDetailView;
    samples: ProblemSelfCheckSamplesDetailView;
}

export interface ProblemSelfCheckStructuredRegionView {
    id: string;
    title?: string;
    description?: string;
    prompt?: string;
    startLine: number;
    endLine: number;
    code: string;
}

export interface ProblemSelfCheckPageView {
    supported: boolean;
    unsupportedReason?: string;
    problemKind: ProblemKind;
    solutionSource: SelfCheckSolutionSource;
    langOptions: Array<{ id: string; display: string }>;
    referenceSolution: {
        lang: string;
        code: string;
        updatedAt?: string;
        updatedBy?: number;
        updatedByName?: string;
    } | null;
    structuredTemplate: {
        lang: string;
        regions: ProblemSelfCheckStructuredRegionView[];
    } | null;
    testdataCodeFiles: Array<{ name: string; size: number }>;
    currentSamples: SampleCase[];
    hasTestdata: boolean;
    testdataCount: number;
    checkerMode: SelfCheckCheckerMode;
    checkerType: string;
    summary: ProblemSelfCheckSummaryView;
    detail: ProblemSelfCheckDetailView;
}

export interface ProblemSelfCheckStatusView {
    ok: true;
    summary: ProblemSelfCheckSummaryView;
    detail: ProblemSelfCheckDetailView;
    hasTestdata: boolean;
    testdataCount: number;
    currentSamples: SampleCase[];
    checkerMode: SelfCheckCheckerMode;
    checkerType: string;
}

export interface ProblemSelfCheckSupportInfo {
    supported: boolean;
    unsupportedReason?: string;
    unsupportedReasonText?: LocalizedErrorText;
    problemKind: ProblemKind;
    solutionSource: SelfCheckSolutionSource;
}

export interface ExtractedStructuredTemplateSolution {
    lang: string;
    sourceHash: string;
    regions: ProblemSelfCheckStructuredRegionView[];
    regionMap: Record<string, string>;
    submitCode: string;
}

const CODE_FILE_EXTENSIONS = new Set([
    'c',
    'cc',
    'cpp',
    'cxx',
    'c++',
    'h',
    'hpp',
    'py',
    'py3',
    'java',
    'js',
    'mjs',
    'ts',
    'go',
    'rs',
    'pas',
    'cs',
    'rb',
    'kt',
    'php',
    'swift',
    'scala',
    'lua',
]);

const EXTENSION_LANG_PREFIXES: Record<string, string[]> = {
    cpp: ['cc.cc17o2', 'cc.cc14o2', 'cc.cc20o2', 'cc.cc17', 'cc.cc14', 'cc.cc20', 'cc.cc11', 'cc', 'cpp'],
    cc: ['cc.cc17o2', 'cc.cc14o2', 'cc.cc20o2', 'cc.cc17', 'cc.cc14', 'cc.cc20', 'cc.cc11', 'cc', 'cpp'],
    cxx: ['cc.cc17o2', 'cc.cc14o2', 'cc.cc20o2', 'cc.cc17', 'cc.cc14', 'cc', 'cpp'],
    'c++': ['cc.cc17o2', 'cc.cc14o2', 'cc.cc20o2', 'cc.cc17', 'cc.cc14', 'cc', 'cpp'],
    c: ['c.c11o2', 'c.c11', 'c.c99o2', 'c.c99', 'c'],
    py: ['py.py3', 'py.pypy3', 'py', 'python3', 'python'],
    py3: ['py.py3', 'py.pypy3', 'py', 'python3', 'python'],
    java: ['java', 'java.java17', 'java.java11', 'java.java8'],
    js: ['js', 'js.node', 'node'],
    mjs: ['js', 'js.node', 'node'],
    ts: ['ts', 'ts.node', 'js'],
    go: ['go'],
    rs: ['rs', 'rust'],
    pas: ['pas', 'pascal'],
    cs: ['cs', 'csharp'],
    rb: ['rb', 'ruby'],
    kt: ['kt', 'kotlin'],
    php: ['php'],
    swift: ['swift'],
    scala: ['scala'],
    lua: ['lua'],
};

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

function canonicalJson(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'boolean' || typeof value === 'number') return JSON.stringify(value);
    if (typeof value === 'string') return JSON.stringify(value);
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    if (value instanceof ObjectId) return JSON.stringify(value.toHexString());
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    if (typeof value === 'object') {
        const entries = Object.entries(value as Record<string, unknown>)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    return JSON.stringify(String(value));
}

function normalizeLF(value: string): string {
    return value.replace(/\r\n?/g, '\n');
}

export function isPendingJudgeStatus(status: number | undefined): boolean {
    return (
        status === STATUS.STATUS_WAITING ||
        status === STATUS.STATUS_FETCHED ||
        status === STATUS.STATUS_COMPILING ||
        status === STATUS.STATUS_JUDGING
    );
}

export function normalizePretestInput(value: string): string {
    const normalized = normalizeLF(value);
    if (normalized.length === 0 || normalized.endsWith('\n')) return normalized;
    return `${normalized}\n`;
}

export function normalizeDefaultCheckerOutput(value: string): string {
    const lines = normalizeLF(value)
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/g, ''));
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
}

export function normalizeStrictCheckerOutput(value: string): string {
    return normalizeLF(value).replace(/\n$/, '');
}

/**
 * `hydrojudge/src/judge/run.ts` joins `[stdout, stderr]` with `\n`, appending one
 * trailing `\n` whenever stderr is empty. Strip that single join separator before
 * comparing against sample output.
 */
export function extractPretestActualOutput(rawMessage: string): string {
    const normalized = normalizeLF(rawMessage || '');
    return normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
}

export function outputsMatchForChecker(actual: string, expected: string, checkerMode: SelfCheckCheckerMode): boolean {
    if (checkerMode === 'strict') {
        return normalizeStrictCheckerOutput(actual) === normalizeStrictCheckerOutput(expected);
    }
    return normalizeDefaultCheckerOutput(actual) === normalizeDefaultCheckerOutput(expected);
}

export function extractProblemSamples(
    pdoc: Pick<ProblemDoc, 'content' | 'statementFormat' | 'programmingStatement'>,
): SampleCase[] {
    if (pdoc.statementFormat === 'structured-v1' && pdoc.programmingStatement && isPlainObject(pdoc.programmingStatement)) {
        const examples = (pdoc.programmingStatement as { examples?: unknown }).examples;
        if (isPlainObject(examples) && examples.state === 'present' && Array.isArray(examples.items)) {
            return examples.items.map((item, index) => {
                const entry = isPlainObject(item) ? item : {};
                const input = entry.inputEmpty === true ? '' : typeof entry.input === 'string' ? entry.input : '';
                const output = entry.outputEmpty === true ? '' : typeof entry.output === 'string' ? entry.output : '';
                return { id: index + 1, input, output };
            });
        }
        return [];
    }
    return extractSamples(pdoc.content as string | Record<string, string> | null | undefined);
}

export function inspectProblemSelfCheckSupport(
    pdoc: Pick<ProblemDoc, 'problemKind' | 'config' | 'reference'>,
    rawConfig?: Record<string, unknown> | null,
): ProblemSelfCheckSupportInfo {
    const problemKind: ProblemKind = (() => {
        try {
            return effectiveProblemKind(pdoc);
        } catch {
            return 'programming';
        }
    })();

    if (pdoc.reference) {
        const text = localizedErrorText`引用题不支持标程与自检，请前往原题操作`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    const resolvedConfig = rawConfig !== undefined ? rawConfig : parseProblemConfigObject(pdoc);
    const configType = typeof resolvedConfig?.type === 'string' ? resolvedConfig.type : 'default';

    if (['single', 'multi', 'true_false', 'blank'].includes(problemKind) || configType === 'objective') {
        const text = localizedErrorText`客观题不支持标程与自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    if (problemKind === 'subjective') {
        const text = localizedErrorText`主观题不支持标程与自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    if (problemKind === 'program_fill' || configType === 'program_fill' || resolvedConfig?.subType === 'program_fill') {
        if (resolvedConfig?.mode === 'compile') {
            return {
                supported: true,
                problemKind: 'program_fill',
                solutionSource: 'structured_template',
            };
        }
        if (resolvedConfig?.mode === 'text') {
            const text = localizedErrorText`文本模式程序填空题不支持标程与自检`;
            return {
                supported: false,
                unsupportedReason: text.raw,
                unsupportedReasonText: text,
                problemKind: 'program_fill',
                solutionSource: 'structured_template',
            };
        }
        const text = localizedErrorText`程序填空题尚未配置有效的编译模式，暂不支持标程自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind: 'program_fill',
            solutionSource: 'structured_template',
        };
    }

    if (problemKind === 'function' || configType === 'function' || resolvedConfig?.subType === 'function') {
        return {
            supported: true,
            problemKind: 'function',
            solutionSource: 'structured_template',
        };
    }

    if (configType === 'submit_answer') {
        const text = localizedErrorText`提交答案题不支持标程与自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    if (configType === 'remote_judge') {
        const text = localizedErrorText`远端评测题不支持标程与自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    if (configType === 'interactive' || configType === 'communication') {
        const text = localizedErrorText`交互题或通信题暂不支持标程与自检`;
        return {
            supported: false,
            unsupportedReason: text.raw,
            unsupportedReasonText: text,
            problemKind,
            solutionSource: 'reference_solution',
        };
    }

    return {
        supported: true,
        problemKind: 'programming',
        solutionSource: 'reference_solution',
    };
}

export function resolveCheckerInfo(rawConfig: Record<string, any> | null): {
    checkerType: string;
    checkerMode: SelfCheckCheckerMode;
} {
    const checkerType =
        typeof rawConfig?.checker_type === 'string' && rawConfig.checker_type.trim()
            ? rawConfig.checker_type.trim()
            : 'default';
    const hasCustomCheckerFile = Boolean(rawConfig?.checker);
    if (checkerType === 'strict' && !hasCustomCheckerFile) {
        return { checkerType, checkerMode: 'strict' };
    }
    if (checkerType === 'default' && !hasCustomCheckerFile) {
        return { checkerType, checkerMode: 'default' };
    }
    return { checkerType, checkerMode: 'custom' };
}

export function extractStructuredTemplateSolution(rawConfig: Record<string, any> | null): ExtractedStructuredTemplateSolution | null {
    const template = rawConfig?.template as StructuredCodeTemplate | undefined;
    if (!template || typeof template !== 'object') return null;
    if (typeof template.source !== 'string' || !Array.isArray(template.regions)) return null;
    const lang = typeof template.lang === 'string' && template.lang.trim()
        ? template.lang.trim()
        : Array.isArray(rawConfig?.langs) && typeof rawConfig.langs[0] === 'string'
          ? rawConfig.langs[0]
          : '';
    const source = normalizeLF(template.source);
    const lines = source.split('\n');
    const orderedRegions = [...template.regions]
        .filter((r): r is StructuredCodeRegion => Boolean(r && typeof r === 'object' && typeof r.id === 'string'))
        .sort(compareStructuredCodeRegions);
    const regions: ProblemSelfCheckStructuredRegionView[] = [];
    const regionMap: Record<string, string> = {};
    for (const region of orderedRegions) {
        if (
            !Number.isSafeInteger(region.startLine) ||
            !Number.isSafeInteger(region.endLine) ||
            region.startLine < 0 ||
            region.endLine <= region.startLine ||
            region.endLine > lines.length
        ) {
            return null;
        }
        const code = lines.slice(region.startLine, region.endLine).join('\n');
        regions.push({
            id: region.id,
            ...(typeof region.title === 'string' && region.title ? { title: region.title } : {}),
            ...(typeof region.description === 'string' && region.description ? { description: region.description } : {}),
            ...(typeof region.prompt === 'string' && region.prompt ? { prompt: region.prompt } : {}),
            startLine: region.startLine,
            endLine: region.endLine,
            code,
        });
        regionMap[region.id] = code;
    }
    const sourceHash =
        typeof template.sourceHash === 'string' && template.sourceHash
            ? template.sourceHash
            : sha256Hex(source);
    return {
        lang,
        sourceHash,
        regions,
        regionMap,
        submitCode: JSON.stringify(regionMap),
    };
}

export function countProblemTestdata(
    pdoc: Pick<ProblemDoc, 'data' | 'problemKind' | 'config'>,
    rawConfig: Record<string, any> | null,
): { hasTestdata: boolean; testdataCount: number } {
    const fileNames = (pdoc.data || [])
        .map((file) => file?.name)
        .filter((name): name is string => typeof name === 'string' && Boolean(name));

    let explicitCount = 0;
    if (Array.isArray(rawConfig?.cases) && rawConfig.cases.length > 0) {
        explicitCount += rawConfig.cases.length;
    }
    if (Array.isArray(rawConfig?.subtasks) && rawConfig.subtasks.length > 0) {
        for (const subtask of rawConfig.subtasks) {
            if (Array.isArray(subtask?.cases)) explicitCount += subtask.cases.length;
        }
    }
    if (explicitCount > 0) {
        return { hasTestdata: true, testdataCount: explicitCount };
    }

    const kind = (() => {
        try {
            return effectiveProblemKind(pdoc);
        } catch {
            return 'programming';
        }
    })();
    if (kind === 'function' || kind === 'program_fill') {
        return { hasTestdata: false, testdataCount: 0 };
    }

    try {
        const inferred = readSubtasksFromFiles(fileNames, rawConfig || {});
        const inferredCount = inferred.reduce((acc, subtask) => acc + (subtask.cases?.length || 0), 0);
        return { hasTestdata: inferredCount > 0, testdataCount: inferredCount };
    } catch {
        return { hasTestdata: false, testdataCount: 0 };
    }
}

function normalizeCasesForTestdataFingerprint(cases: unknown): Array<{ input: unknown; output: unknown; score: unknown }> {
    if (!Array.isArray(cases)) return [];
    return cases.map((item) => {
        const c = isPlainObject(item) ? item : {};
        return {
            input: c.input ?? null,
            output: c.output ?? null,
            score: c.score ?? null,
        };
    });
}

function normalizeCaseLimitsForFingerprint(cases: unknown): Array<{ time: unknown; memory: unknown }> {
    if (!Array.isArray(cases)) return [];
    return cases.map((item) => {
        const c = isPlainObject(item) ? item : {};
        return {
            time: c.time ?? null,
            memory: c.memory ?? null,
        };
    });
}

function checkerFileRef(rawConfig: Record<string, any> | null, key: 'checker' | 'interactor' | 'validator' | 'manager'): string | null {
    const entry = rawConfig?.[key];
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (isPlainObject(entry) && typeof entry.file === 'string' && entry.file.trim()) return entry.file.trim();
    return null;
}

export function computeSelfCheckFingerprints(
    pdoc: Pick<
        ProblemDoc,
        'problemKind' | 'config' | 'data' | 'content' | 'statementFormat' | 'programmingStatement' | 'reference' | 'referenceSolution'
    >,
    override?: {
        referenceSolution?: Pick<ProblemReferenceSolution, 'lang' | 'code'> | null;
        rawConfig?: Record<string, any> | null;
        samples?: SampleCase[];
        support?: ProblemSelfCheckSupportInfo;
        extractedTemplate?: ExtractedStructuredTemplateSolution | null;
    },
): ProblemAuthorSelfCheckFingerprints {
    const rawConfig = override?.rawConfig !== undefined ? override.rawConfig : parseProblemConfigObject(pdoc);
    const support = override?.support ?? inspectProblemSelfCheckSupport(pdoc, rawConfig);
    const samples = override?.samples !== undefined ? override.samples : extractProblemSamples(pdoc);

    // 1. solution fingerprint
    let solutionPayload: unknown;
    if (support.solutionSource === 'structured_template') {
        const extracted =
            override?.extractedTemplate !== undefined ? override.extractedTemplate : extractStructuredTemplateSolution(rawConfig);
        solutionPayload = extracted
            ? {
                  source: 'structured_template',
                  lang: extracted.lang,
                  langs: Array.isArray(rawConfig?.langs) ? rawConfig.langs : [],
                  sourceHash: extracted.sourceHash,
                  regions: extracted.regions.map((r) => ({ id: r.id, startLine: r.startLine, endLine: r.endLine })),
              }
            : { source: 'structured_template', missing: true };
    } else {
        const ref = override?.referenceSolution !== undefined ? override.referenceSolution : pdoc.referenceSolution;
        solutionPayload = ref && typeof ref.code === 'string' && typeof ref.lang === 'string'
            ? {
                  source: 'reference_solution',
                  lang: ref.lang,
                  code: normalizeLF(ref.code),
              }
            : { source: 'reference_solution', missing: true };
    }

    // 2. testdata fingerprint (excludes config.y(a)ml so changing only time/memory/checker doesn't trip testdata)
    const dataFiles = (pdoc.data || [])
        .filter((file) => file && typeof file.name === 'string' && file.name && !isProblemConfigFilename(file.name))
        .map((file) => ({
            name: file.name,
            size: Number(file.size) || 0,
            etag: typeof file.etag === 'string' ? file.etag : '',
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const testdataConfigPayload = {
        cases: normalizeCasesForTestdataFingerprint(rawConfig?.cases),
        subtasks: Array.isArray(rawConfig?.subtasks)
            ? rawConfig.subtasks.map((subtask: unknown) => {
                  const s = isPlainObject(subtask) ? subtask : {};
                  return {
                      id: s.id ?? null,
                      type: s.type ?? null,
                      score: s.score ?? null,
                      if: Array.isArray(s.if) ? s.if : null,
                      cases: normalizeCasesForTestdataFingerprint(s.cases),
                  };
              })
            : [],
        filename: rawConfig?.filename ?? null,
        user_extra_files: Array.isArray(rawConfig?.user_extra_files) ? rawConfig.user_extra_files : null,
        judge_extra_files: Array.isArray(rawConfig?.judge_extra_files) ? rawConfig.judge_extra_files : null,
    };

    // 3. samples fingerprint (only sample pairs, never statement prose/title/tags)
    const normalizedSamples = [...samples]
        .sort((a, b) => a.id - b.id)
        .map((s) => ({
            id: s.id,
            input: normalizeLF(s.input),
            output: normalizeLF(s.output),
        }));

    // 4. limits & checker fingerprint
    const fileMetaByName = new Map(dataFiles.map((file) => [file.name, file]));
    const specialFiles = (['checker', 'interactor', 'validator', 'manager'] as const).map((key) => {
        const ref = checkerFileRef(rawConfig, key);
        return { key, ref, meta: ref ? fileMetaByName.get(ref) ?? null : null };
    });
    const limitsPayload = {
        type: rawConfig?.type ?? 'default',
        subType: rawConfig?.subType ?? null,
        mode: rawConfig?.mode ?? null,
        time: rawConfig?.time ?? null,
        memory: rawConfig?.memory ?? null,
        time_limit_rate: rawConfig?.time_limit_rate ?? null,
        memory_limit_rate: rawConfig?.memory_limit_rate ?? null,
        checker_type: rawConfig?.checker_type ?? 'default',
        checker: rawConfig?.checker ?? null,
        interactor: rawConfig?.interactor ?? null,
        validator: rawConfig?.validator ?? null,
        manager: rawConfig?.manager ?? null,
        num_processes: rawConfig?.num_processes ?? null,
        caseLimits: normalizeCaseLimitsForFingerprint(rawConfig?.cases),
        subtaskLimits: Array.isArray(rawConfig?.subtasks)
            ? rawConfig.subtasks.map((subtask: unknown) => {
                  const s = isPlainObject(subtask) ? subtask : {};
                  return {
                      time: s.time ?? null,
                      memory: s.memory ?? null,
                      cases: normalizeCaseLimitsForFingerprint(s.cases),
                  };
              })
            : [],
        specialFiles,
    };

    return {
        solution: sha256Hex(canonicalJson(solutionPayload)),
        testdata: sha256Hex(canonicalJson({ files: dataFiles, config: testdataConfigPayload })),
        samples: sha256Hex(canonicalJson(normalizedSamples)),
        limits: sha256Hex(canonicalJson(limitsPayload)),
    };
}

export function computeSelfCheckStaleReasons(
    saved: ProblemAuthorSelfCheckFingerprints | undefined,
    current: ProblemAuthorSelfCheckFingerprints,
): string[] {
    if (!saved) return [];
    const reasons: string[] = [];
    if (saved.solution !== current.solution) reasons.push(SELF_CHECK_STALE_REASON_LABELS.solution);
    if (saved.testdata !== current.testdata) reasons.push(SELF_CHECK_STALE_REASON_LABELS.testdata);
    if (saved.samples !== current.samples) reasons.push(SELF_CHECK_STALE_REASON_LABELS.samples);
    if (saved.limits !== current.limits) reasons.push(SELF_CHECK_STALE_REASON_LABELS.limits);
    return reasons;
}

export function computeOverallSelfCheckStatus(
    testdataState: SelfCheckTestdataState,
    samplesState: SelfCheckSamplesState,
): Exclude<SelfCheckOverallStatus, 'not_run' | 'stale'> {
    if (testdataState === 'running' || samplesState === 'running') return 'running';
    if (testdataState === 'failed' || samplesState === 'failed') return 'failed';
    if (testdataState === 'missing' || testdataState === 'skipped' || samplesState === 'skipped') return 'incomplete';
    return 'passed';
}

export function resolveSelfCheckLangOptions(
    pdoc: Pick<ProblemDoc, 'problemKind' | 'config' | 'reference'>,
    rawConfig: Record<string, any> | null,
    ddoc: SelfCheckDomainScope,
    langsConfig: Record<string, Partial<LangConfig> | undefined> = settingModel().langs,
    precomputed?: {
        support?: ProblemSelfCheckSupportInfo;
        extractedTemplate?: ExtractedStructuredTemplateSolution | null;
    },
): Array<{ id: string; display: string }> {
    const support = precomputed?.support ?? inspectProblemSelfCheckSupport(pdoc, rawConfig);
    if (!support.supported) return [];
    if (support.solutionSource === 'structured_template') {
        const extracted =
            precomputed?.extractedTemplate !== undefined ? precomputed.extractedTemplate : extractStructuredTemplateSolution(rawConfig);
        if (!extracted?.lang) return [];
        const runtime = langsConfig[extracted.lang];
        if (!runtime || runtime.disabled) return [];
        return [{ id: extracted.lang, display: runtime.display || extracted.lang }];
    }

    const restrictions: string[][] = [];
    if (Array.isArray(rawConfig?.langs) && rawConfig.langs.length > 0) {
        restrictions.push(rawConfig.langs.filter((item): item is string => typeof item === 'string' && Boolean(item)));
    }
    if (typeof ddoc?.langs === 'string' && ddoc.langs.trim()) {
        const domainAllowed = ddoc.langs
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean);
        if (domainAllowed.length > 0) restrictions.push(domainAllowed);
    }

    const keepHidden = restrictions.some((list) => list.length > 0);
    const candidates = Object.keys(langsConfig).filter((id) => {
        const runtime = langsConfig[id];
        if (!runtime || runtime.disabled || runtime.remote) return false;
        return keepHidden || !runtime.hidden;
    });

    const allowed = restrictions.reduce(
        (acc, list) => {
            const set = new Set(list);
            return acc.filter((id) => set.has(id));
        },
        candidates,
    );

    return allowed.map((id) => ({
        id,
        display: langsConfig[id]?.display || id,
    }));
}

export function listTestdataCodeFiles(pdoc: Pick<ProblemDoc, 'data'>): Array<{ name: string; size: number }> {
    const out: Array<{ name: string; size: number }> = [];
    for (const file of pdoc.data || []) {
        if (!file || typeof file.name !== 'string' || !file.name) continue;
        if (isProblemConfigFilename(file.name)) continue;
        const dot = file.name.lastIndexOf('.');
        if (dot <= 0 || dot === file.name.length - 1) continue;
        const ext = file.name.slice(dot + 1).toLowerCase();
        if (!CODE_FILE_EXTENSIONS.has(ext)) continue;
        out.push({ name: file.name, size: Number(file.size) || 0 });
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function validateSingleLevelTestdataFilename(value: unknown): string {
    if (typeof value !== 'string') {
        throw new ValidationError('filename', null, localizedErrorText`测试数据文件名无效`);
    }
    const filename = value.trim();
    const hasControlChar = [...filename].some((ch) => {
        const code = ch.charCodeAt(0);
        return code <= 31 || (code >= 128 && code <= 159);
    });
    if (
        !filename ||
        filename !== value ||
        filename === '.' ||
        filename === '..' ||
        filename.includes('/') ||
        filename.includes('\\') ||
        filename.includes('..') ||
        basename(filename) !== filename ||
        hasControlChar ||
        /[<>:"|?*]/.test(filename) ||
        isProblemConfigFilename(filename)
    ) {
        throw new ValidationError('filename', null, localizedErrorText`测试数据文件名无效`);
    }
    return filename;
}

export function inferLanguageForFilename(
    filename: string,
    langOptions: Array<{ id: string; display: string }>,
    langsConfig: Record<string, Partial<LangConfig> | undefined> = settingModel().langs,
): string {
    if (!langOptions.length) return '';
    const allowedSet = new Set(langOptions.map((item) => item.id));

    for (const candidate of sourceLanguageIds(filename)) {
        if (allowedSet.has(candidate)) return candidate;
    }

    const dot = filename.lastIndexOf('.');
    const ext = dot > 0 ? filename.slice(dot + 1).toLowerCase() : '';
    const preferred = EXTENSION_LANG_PREFIXES[ext] || [];
    for (const candidate of preferred) {
        if (allowedSet.has(candidate)) return candidate;
    }
    for (const candidate of preferred) {
        const prefixMatch = langOptions.find((opt) => opt.id === candidate || opt.id.startsWith(`${candidate}.`));
        if (prefixMatch) return prefixMatch.id;
    }
    if (ext) {
        const byCodeFile = langOptions.find((opt) => {
            const codeFile = langsConfig[opt.id]?.code_file;
            return typeof codeFile === 'string' && codeFile.toLowerCase().endsWith(`.${ext}`);
        });
        if (byCodeFile) return byCodeFile.id;
    }
    return langOptions[0].id;
}

function ridToHex(rid: ObjectId | string | undefined): string | undefined {
    if (!rid) return undefined;
    if (rid instanceof ObjectId) return rid.toHexString();
    return typeof rid === 'string' && rid ? rid : undefined;
}

function toObjectId(rid: ObjectId | string | undefined): ObjectId | null {
    if (!rid) return null;
    if (rid instanceof ObjectId) return rid;
    if (typeof rid === 'string' && ObjectId.isValid(rid)) return new ObjectId(rid);
    return null;
}

function safeFormatRecordMessages(rdoc: RecordDoc, translate: (msg: string) => string) {
    try {
        return formatRecordJudgeMessages(rdoc, translate);
    } catch {
        return {
            ...rdoc,
            compilerTexts: Array.isArray(rdoc.compilerTexts) ? rdoc.compilerTexts.map(String) : [],
            judgeTexts: Array.isArray(rdoc.judgeTexts) ? rdoc.judgeTexts.map(String) : [],
            testCases: Array.isArray(rdoc.testCases)
                ? rdoc.testCases.map((tc) => ({
                      ...tc,
                      message: typeof tc?.message === 'string' ? tc.message : tc?.message ? JSON.stringify(tc.message) : '',
                  }))
                : [],
        };
    }
}

function reconcileTestdataSnapshot(
    prev: ProblemAuthorSelfCheckTestdataSnapshot,
    rdoc: RecordDoc | undefined,
    translate: (msg: string) => string,
): { next: ProblemAuthorSelfCheckTestdataSnapshot; changed: boolean } {
    if (prev.state !== 'running') return { next: prev, changed: false };
    if (!prev.rid) {
        return {
            next: { ...prev, state: 'failed', message: '缺少关联的测试点自检评测记录编号', finishedAt: new Date() },
            changed: true,
        };
    }
    if (!rdoc) {
        return {
            next: { ...prev, state: 'failed', message: '未找到关联的测试点自检评测记录', finishedAt: new Date() },
            changed: true,
        };
    }
    const formatted = safeFormatRecordMessages(rdoc, translate);
    const compilerTexts = Array.isArray(formatted.compilerTexts) ? (formatted.compilerTexts as string[]) : [];
    const judgeTexts = Array.isArray(formatted.judgeTexts) ? (formatted.judgeTexts as string[]) : [];
    const rawCases = Array.isArray(formatted.testCases) ? formatted.testCases : [];
    const cases: ProblemAuthorSelfCheckTestdataCaseSnapshot[] = rawCases.map((tc: any, index: number) => ({
        id: Number.isSafeInteger(tc?.id) ? tc.id : index + 1,
        ...(Number.isSafeInteger(tc?.subtaskId) ? { subtaskId: tc.subtaskId } : {}),
        status: typeof tc?.status === 'number' ? tc.status : STATUS.STATUS_SYSTEM_ERROR,
        ...(typeof tc?.score === 'number' ? { score: tc.score } : {}),
        ...(typeof tc?.time === 'number' ? { time: tc.time } : {}),
        ...(typeof tc?.memory === 'number' ? { memory: tc.memory } : {}),
        ...(typeof tc?.message === 'string' && tc.message ? { message: tc.message } : {}),
    }));
    const passedCount = cases.filter((c) => c.status === STATUS.STATUS_ACCEPTED).length;
    const totalCount = cases.length > 0 ? cases.length : prev.totalCount;
    const message = judgeTexts.length ? judgeTexts.join('\n') : undefined;

    if (isPendingJudgeStatus(rdoc.status)) {
        const next: ProblemAuthorSelfCheckTestdataSnapshot = {
            ...prev,
            state: 'running',
            status: rdoc.status,
            score: typeof rdoc.score === 'number' ? rdoc.score : prev.score,
            passedCount,
            ...(totalCount !== undefined ? { totalCount } : {}),
            ...(compilerTexts.length ? { compilerTexts } : {}),
            ...(cases.length ? { cases } : {}),
            ...(message ? { message } : {}),
        };
        return { next, changed: false };
    }

    const state: SelfCheckTestdataState = rdoc.status === STATUS.STATUS_ACCEPTED ? 'passed' : 'failed';
    const next: ProblemAuthorSelfCheckTestdataSnapshot = {
        ...prev,
        state,
        status: rdoc.status,
        score: typeof rdoc.score === 'number' ? rdoc.score : 0,
        passedCount,
        ...(totalCount !== undefined ? { totalCount } : {}),
        compilerTexts,
        cases,
        ...(message ? { message } : {}),
        finishedAt: rdoc.judgeAt instanceof Date ? rdoc.judgeAt : new Date(),
    };
    return { next, changed: true };
}

function reconcileSamplesSnapshot(
    prev: ProblemAuthorSelfCheckSamplesSnapshot,
    rdoc: RecordDoc | undefined,
    checkerMode: SelfCheckCheckerMode,
    translate: (msg: string) => string,
): { next: ProblemAuthorSelfCheckSamplesSnapshot; changed: boolean } {
    if (prev.state !== 'running') return { next: prev, changed: false };
    if (!prev.rid) {
        return {
            next: { ...prev, state: 'failed', message: '缺少关联的样例自检评测记录编号', finishedAt: new Date() },
            changed: true,
        };
    }
    if (!rdoc) {
        return {
            next: { ...prev, state: 'failed', message: '未找到关联的样例自检评测记录', finishedAt: new Date() },
            changed: true,
        };
    }
    const formatted = safeFormatRecordMessages(rdoc, translate);
    const compilerTexts = Array.isArray(formatted.compilerTexts) ? (formatted.compilerTexts as string[]) : [];
    const judgeTexts = Array.isArray(formatted.judgeTexts) ? (formatted.judgeTexts as string[]) : [];
    const rawCases = Array.isArray(formatted.testCases) ? formatted.testCases : [];
    const message = judgeTexts.length ? judgeTexts.join('\n') : undefined;

    if (isPendingJudgeStatus(rdoc.status)) {
        return {
            next: {
                ...prev,
                state: 'running',
                status: rdoc.status,
                ...(compilerTexts.length ? { compilerTexts } : {}),
                ...(message ? { message } : {}),
            },
            changed: false,
        };
    }

    const tcById = new Map<number, any>();
    rawCases.forEach((tc: any, index: number) => {
        const key = Number.isSafeInteger(tc?.id) && tc.id >= 1 ? tc.id : index + 1;
        tcById.set(key, tc);
    });

    const recordAccepted = rdoc.status === STATUS.STATUS_ACCEPTED;
    let allRanOk = recordAccepted;
    let allMatched = recordAccepted;

    const items: ProblemAuthorSelfCheckSampleItemSnapshot[] = prev.items.map((item, index) => {
        const tc = tcById.get(index + 1);
        if (!tc) {
            allRanOk = false;
            allMatched = false;
            return {
                ...item,
                status: rdoc.status,
                passed: false,
            };
        }
        const tcStatus = typeof tc.status === 'number' ? tc.status : rdoc.status;
        const actualOutput = extractPretestActualOutput(typeof tc.message === 'string' ? tc.message : '');
        const stderr =
            typeof tc.stderr === 'string' && tc.stderr
                ? tc.stderr
                : typeof (rdoc as any).stderr === 'string' && (rdoc as any).stderr
                  ? String((rdoc as any).stderr)
                  : undefined;
        const timeMs = typeof tc.time === 'number' ? tc.time : undefined;
        const memoryKb = typeof tc.memory === 'number' ? tc.memory : undefined;

        if (tcStatus !== STATUS.STATUS_ACCEPTED) {
            allRanOk = false;
            allMatched = false;
            return {
                ...item,
                actualOutput,
                ...(stderr ? { stderr } : {}),
                status: tcStatus,
                ...(timeMs !== undefined ? { timeMs } : {}),
                ...(memoryKb !== undefined ? { memoryKb } : {}),
                passed: false,
            };
        }

        if (checkerMode === 'custom') {
            return {
                ...item,
                actualOutput,
                ...(stderr ? { stderr } : {}),
                status: tcStatus,
                ...(timeMs !== undefined ? { timeMs } : {}),
                ...(memoryKb !== undefined ? { memoryKb } : {}),
                manualReview: true,
            };
        }

        const matched = outputsMatchForChecker(actualOutput, item.expectedOutput, checkerMode);
        if (!matched) allMatched = false;
        return {
            ...item,
            actualOutput,
            ...(stderr ? { stderr } : {}),
            status: tcStatus,
            ...(timeMs !== undefined ? { timeMs } : {}),
            ...(memoryKb !== undefined ? { memoryKb } : {}),
            passed: matched,
        };
    });

    let state: SelfCheckSamplesState;
    if (!allRanOk) {
        state = 'failed';
    } else if (checkerMode === 'custom') {
        state = 'manual_review';
    } else if (allMatched) {
        state = 'passed';
    } else {
        state = 'failed';
    }

    const next: ProblemAuthorSelfCheckSamplesSnapshot = {
        ...prev,
        state,
        status: rdoc.status,
        compilerTexts,
        ...(message ? { message } : {}),
        items,
        finishedAt: rdoc.judgeAt instanceof Date ? rdoc.judgeAt : new Date(),
    };
    return { next, changed: true };
}

export function reconcileSelfCheckWithRecords(
    stored: ProblemAuthorSelfCheck,
    recordById: Map<string, RecordDoc>,
    options: { translate?: (msg: string) => string } = {},
): { reconciled: ProblemAuthorSelfCheck; changed: boolean } {
    const translate = options.translate || ((msg: string) => msg);
    const testdataRidHex = ridToHex(stored.testdata?.rid);
    const samplesRidHex = ridToHex(stored.samples?.rid);

    const testdataRes = reconcileTestdataSnapshot(
        stored.testdata,
        testdataRidHex ? recordById.get(testdataRidHex) : undefined,
        translate,
    );
    const samplesRes = reconcileSamplesSnapshot(
        stored.samples,
        samplesRidHex ? recordById.get(samplesRidHex) : undefined,
        stored.checkerMode,
        translate,
    );

    const overallStatus = computeOverallSelfCheckStatus(testdataRes.next.state, samplesRes.next.state);
    const changed = testdataRes.changed || samplesRes.changed || overallStatus !== stored.status;
    if (!changed) {
        return {
            reconciled: {
                ...stored,
                testdata: testdataRes.next,
                samples: samplesRes.next,
            },
            changed: false,
        };
    }

    return {
        reconciled: {
            ...stored,
            status: overallStatus,
            testdata: testdataRes.next,
            samples: samplesRes.next,
            updatedAt: new Date(),
        },
        changed: true,
    };
}

async function fetchPendingRecords(domainId: string, docs: Array<Pick<ProblemDoc, 'authorSelfCheck'>>): Promise<Map<string, RecordDoc>> {
    const ridMap = new Map<string, ObjectId>();
    for (const pdoc of docs) {
        const sc = pdoc.authorSelfCheck;
        if (!sc) continue;
        if (sc.testdata?.state === 'running') {
            const oid = toObjectId(sc.testdata.rid);
            if (oid) ridMap.set(oid.toHexString(), oid);
        }
        if (sc.samples?.state === 'running') {
            const oid = toObjectId(sc.samples.rid);
            if (oid) ridMap.set(oid.toHexString(), oid);
        }
    }
    const result = new Map<string, RecordDoc>();
    if (!ridMap.size) return result;
    const rdocs = await recordModel()
        .getMulti(domainId, { _id: { $in: Array.from(ridMap.values()) } })
        .toArray();
    for (const rdoc of rdocs) {
        if (rdoc?._id) result.set(ridToHex(rdoc._id)!, rdoc);
    }
    return result;
}

function buildReconciledSelfCheckUpdate(
    domainId: string,
    docType: number,
    docId: number,
    reconciled: ProblemAuthorSelfCheck,
) {
    return {
        filter: {
            domainId,
            docType,
            docId,
            'authorSelfCheck.runId': reconciled.runId,
        },
        update: {
            $set: {
                authorSelfCheck: reconciled,
            },
        },
    };
}

async function persistReconciledSelfCheck(domainId: string, docId: number, reconciled: ProblemAuthorSelfCheck): Promise<void> {
    const document = documentModel();
    if (typeof document.coll?.updateOne !== 'function') return;
    const { filter, update } = buildReconciledSelfCheckUpdate(domainId, document.TYPE_PROBLEM, docId, reconciled);
    await document.coll.updateOne(filter, update);
}

async function persistReconciledSelfChecksBatch(
    domainId: string,
    updates: Array<{ docId: number; reconciled: ProblemAuthorSelfCheck }>,
): Promise<void> {
    if (!updates.length) return;
    const document = documentModel();
    if (typeof document.coll?.bulkWrite === 'function') {
        await document.coll.bulkWrite(
            updates.map(({ docId, reconciled }) => ({
                updateOne: buildReconciledSelfCheckUpdate(domainId, document.TYPE_PROBLEM, docId, reconciled),
            })),
            { ordered: false },
        );
        return;
    }
    if (typeof document.coll?.updateOne !== 'function') return;
    await Promise.all(updates.map(({ docId, reconciled }) => persistReconciledSelfCheck(domainId, docId, reconciled)));
}

function projectDetailView(
    reconciled: ProblemAuthorSelfCheck | undefined,
    hasTestdata: boolean,
    testdataCount: number,
    currentSamples: SampleCase[],
): ProblemSelfCheckDetailView {
    if (!reconciled) {
        return {
            testdata: {
                state: hasTestdata ? 'skipped' : 'missing',
                totalCount: testdataCount,
            },
            samples: {
                state: currentSamples.length > 0 ? 'skipped' : 'no_samples',
                items: currentSamples.map((s) => ({
                    id: s.id,
                    input: s.input,
                    expectedOutput: s.output,
                })),
            },
        };
    }

    const td = reconciled.testdata;
    const sm = reconciled.samples;
    return {
        testdata: {
            state: td.state,
            ...(ridToHex(td.rid) ? { rid: ridToHex(td.rid) } : {}),
            ...(td.status !== undefined ? { status: td.status } : {}),
            ...(td.score !== undefined ? { score: td.score } : {}),
            ...(td.passedCount !== undefined ? { passedCount: td.passedCount } : {}),
            ...(td.totalCount !== undefined ? { totalCount: td.totalCount } : {}),
            ...(td.compilerTexts ? { compilerTexts: td.compilerTexts } : {}),
            ...(td.cases ? { cases: td.cases } : {}),
            ...(td.message ? { message: td.message } : {}),
        },
        samples: {
            state: sm.state,
            ...(ridToHex(sm.rid) ? { rid: ridToHex(sm.rid) } : {}),
            ...(sm.status !== undefined ? { status: sm.status } : {}),
            ...(sm.message ? { message: sm.message } : {}),
            ...(sm.compilerTexts ? { compilerTexts: sm.compilerTexts } : {}),
            items: Array.isArray(sm.items) && sm.items.length > 0
                ? sm.items.map((item) => ({ ...item }))
                : sm.state === 'skipped'
                  ? currentSamples.map((s) => ({ id: s.id, input: s.input, expectedOutput: s.output }))
                  : [],
        },
    };
}

function projectSummaryView(input: {
    pdoc: Pick<
        ProblemDoc,
        'problemKind' | 'config' | 'data' | 'content' | 'statementFormat' | 'programmingStatement' | 'reference' | 'referenceSolution'
    >;
    rawConfig: Record<string, any> | null;
    support?: ProblemSelfCheckSupportInfo;
    extractedTemplate?: ExtractedStructuredTemplateSolution | null;
    reconciled: ProblemAuthorSelfCheck | undefined;
    currentSamples: SampleCase[];
    hasTestdata: boolean;
    checkerMode: SelfCheckCheckerMode;
    userNamesById: Map<number, string>;
    currentFingerprints?: ProblemAuthorSelfCheckFingerprints;
}): ProblemSelfCheckSummaryView {
    const { pdoc, rawConfig, reconciled, currentSamples, hasTestdata, checkerMode, userNamesById } = input;
    const support = input.support ?? inspectProblemSelfCheckSupport(pdoc, rawConfig);
    const extractedTemplate =
        support.supported && support.solutionSource === 'structured_template'
            ? input.extractedTemplate !== undefined
                ? input.extractedTemplate
                : extractStructuredTemplateSolution(rawConfig)
            : null;
    const hasReferenceSolution = !support.supported
        ? false
        : support.solutionSource === 'structured_template'
          ? Boolean(extractedTemplate?.regions.length)
          : Boolean(pdoc.referenceSolution?.code && pdoc.referenceSolution?.lang);

    if (!support.supported || !reconciled) {
        return {
            status: 'not_run',
            staleReasons: [],
            hasReferenceSolution,
            hasTestdata: support.supported ? hasTestdata : false,
            sampleCount: support.supported ? currentSamples.length : 0,
            checkerMode,
        };
    }

    const currentFingerprints =
        input.currentFingerprints ??
        computeSelfCheckFingerprints(pdoc, {
            rawConfig,
            samples: currentSamples,
            support,
            extractedTemplate,
        });
    const staleReasons = computeSelfCheckStaleReasons(reconciled.fingerprints, currentFingerprints);
    const liveStatus: SelfCheckOverallStatus =
        reconciled.status === 'running'
            ? 'running'
            : staleReasons.length > 0
              ? 'stale'
              : reconciled.status;
    const lastRunByName = userNamesById.get(reconciled.runBy);

    return {
        status: liveStatus,
        staleReasons,
        lastRunAt: reconciled.runAt instanceof Date ? reconciled.runAt.toISOString() : String(reconciled.runAt),
        lastRunBy: reconciled.runBy,
        ...(lastRunByName ? { lastRunByName } : {}),
        hasReferenceSolution,
        hasTestdata,
        sampleCount: currentSamples.length,
        checkerMode,
        testdataState: reconciled.testdata.state,
        samplesState: reconciled.samples.state,
    };
}

async function resolveUserNames(domainId: string, uids: number[]): Promise<Map<number, string>> {
    const unique = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    const map = new Map<number, string>();
    if (!unique.length) return map;
    const udict = await userModel().getList(domainId, unique);
    for (const uid of unique) {
        const u = udict[uid];
        if (u && u._id === uid && typeof u.uname === 'string' && u.uname) {
            map.set(uid, u.uname);
        }
    }
    return map;
}

function projectReferenceSolutionView(
    support: ProblemSelfCheckSupportInfo,
    referenceSolution: ProblemReferenceSolution | undefined,
    userNamesById: Map<number, string>,
): ProblemSelfCheckPageView['referenceSolution'] {
    if (!support.supported || support.solutionSource !== 'reference_solution' || !referenceSolution) {
        return null;
    }
    const updatedByName = userNamesById.get(referenceSolution.updatedBy);
    return {
        lang: referenceSolution.lang,
        code: referenceSolution.code,
        updatedAt:
            referenceSolution.updatedAt instanceof Date
                ? referenceSolution.updatedAt.toISOString()
                : String(referenceSolution.updatedAt),
        updatedBy: referenceSolution.updatedBy,
        ...(updatedByName ? { updatedByName } : {}),
    };
}

export async function loadProblemSelfCheckSummariesByDocId(
    domainId: string,
    docIds: number[],
    options: { translate?: (msg: string) => string } = {},
): Promise<Record<string, ProblemSelfCheckSummaryView>> {
    const uniqueDocIds = [...new Set(docIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!uniqueDocIds.length) return {};

    const document = documentModel();
    const docs = (await document.coll
        .find(
            { domainId, docType: document.TYPE_PROBLEM, docId: { $in: uniqueDocIds } },
            { projection: SELF_CHECK_DOC_PROJECTION },
        )
        .toArray()) as ProblemDoc[];
    if (!docs.length) return {};

    const supportedEntries: Array<{
        pdoc: ProblemDoc;
        rawConfig: Record<string, any> | null;
        support: ProblemSelfCheckSupportInfo;
    }> = [];
    for (const pdoc of docs) {
        if (pdoc.reference) continue;
        const rawConfig = parseProblemConfigObject(pdoc);
        const support = inspectProblemSelfCheckSupport(pdoc, rawConfig);
        if (support.supported) {
            supportedEntries.push({ pdoc, rawConfig, support });
        }
    }
    if (!supportedEntries.length) return {};

    const recordById = await fetchPendingRecords(
        domainId,
        supportedEntries.map((entry) => entry.pdoc),
    );
    const reconciledByDocId = new Map<number, ProblemAuthorSelfCheck | undefined>();
    const pendingPersistUpdates: Array<{ docId: number; reconciled: ProblemAuthorSelfCheck }> = [];
    const uids: number[] = [];

    for (const { pdoc } of supportedEntries) {
        if (!pdoc.authorSelfCheck) {
            reconciledByDocId.set(pdoc.docId, undefined);
            continue;
        }
        const { reconciled, changed } = reconcileSelfCheckWithRecords(pdoc.authorSelfCheck, recordById, options);
        reconciledByDocId.set(pdoc.docId, reconciled);
        if (Number.isSafeInteger(reconciled.runBy)) uids.push(reconciled.runBy);
        if (changed) {
            pendingPersistUpdates.push({ docId: pdoc.docId, reconciled });
        }
    }

    const [, userNamesById] = await Promise.all([
        persistReconciledSelfChecksBatch(domainId, pendingPersistUpdates),
        resolveUserNames(domainId, uids),
    ]);
    const out: Record<string, ProblemSelfCheckSummaryView> = {};

    for (const { pdoc, rawConfig, support } of supportedEntries) {
        const currentSamples = extractProblemSamples(pdoc);
        const { hasTestdata } = countProblemTestdata(pdoc, rawConfig);
        const { checkerMode } = resolveCheckerInfo(rawConfig);
        const extractedTemplate =
            support.solutionSource === 'structured_template' ? extractStructuredTemplateSolution(rawConfig) : null;
        out[String(pdoc.docId)] = projectSummaryView({
            pdoc,
            rawConfig,
            support,
            extractedTemplate,
            reconciled: reconciledByDocId.get(pdoc.docId),
            currentSamples,
            hasTestdata,
            checkerMode,
            userNamesById,
        });
    }

    return out;
}

export async function loadProblemSelfCheckSummary(
    domainId: string,
    docId: number,
    options: { translate?: (msg: string) => string } = {},
): Promise<ProblemSelfCheckSummaryView | undefined> {
    const map = await loadProblemSelfCheckSummariesByDocId(domainId, [docId], options);
    return map[String(docId)];
}

export async function buildProblemSelfCheckPageView(
    pdoc: ProblemDoc,
    ddoc: SelfCheckDomainScope,
    options: {
        translate?: (msg: string) => string;
        langsConfig?: Record<string, Partial<LangConfig> | undefined>;
        skipReconcile?: boolean;
        rawConfig?: Record<string, any> | null;
        support?: ProblemSelfCheckSupportInfo;
        currentSamples?: SampleCase[];
        extractedTemplate?: ExtractedStructuredTemplateSolution | null;
        includeTestdataCodeFiles?: boolean;
    } = {},
): Promise<ProblemSelfCheckPageView> {
    const rawConfig = options.rawConfig !== undefined ? options.rawConfig : pdoc.reference ? null : parseProblemConfigObject(pdoc);
    const support = options.support ?? inspectProblemSelfCheckSupport(pdoc, rawConfig);
    const currentSamples = options.currentSamples !== undefined ? options.currentSamples : extractProblemSamples(pdoc);
    const { hasTestdata, testdataCount } = countProblemTestdata(pdoc, rawConfig);
    const { checkerMode, checkerType } = resolveCheckerInfo(rawConfig);
    const extractedTemplate =
        support.supported && support.solutionSource === 'structured_template'
            ? options.extractedTemplate !== undefined
                ? options.extractedTemplate
                : extractStructuredTemplateSolution(rawConfig)
            : null;
    const langOptions = resolveSelfCheckLangOptions(pdoc, rawConfig, ddoc, options.langsConfig, {
        support,
        extractedTemplate,
    });

    let reconciled = support.supported ? pdoc.authorSelfCheck : undefined;
    if (reconciled && !options.skipReconcile) {
        const recordById = await fetchPendingRecords(pdoc.domainId, [pdoc]);
        const res = reconcileSelfCheckWithRecords(reconciled, recordById, options);
        reconciled = res.reconciled;
        if (res.changed) {
            await persistReconciledSelfCheck(pdoc.domainId, pdoc.docId, reconciled);
        }
    }

    const uids: number[] = [];
    if (reconciled && Number.isSafeInteger(reconciled.runBy)) uids.push(reconciled.runBy);
    if (pdoc.referenceSolution && Number.isSafeInteger(pdoc.referenceSolution.updatedBy)) {
        uids.push(pdoc.referenceSolution.updatedBy);
    }
    const userNamesById = await resolveUserNames(pdoc.domainId, uids);

    const summary = projectSummaryView({
        pdoc,
        rawConfig,
        support,
        extractedTemplate,
        reconciled,
        currentSamples,
        hasTestdata,
        checkerMode,
        userNamesById,
    });
    const detail = projectDetailView(reconciled, hasTestdata, testdataCount, currentSamples);
    const referenceSolutionView = projectReferenceSolutionView(support, pdoc.referenceSolution, userNamesById);

    return {
        supported: support.supported,
        ...(support.unsupportedReason ? { unsupportedReason: support.unsupportedReason } : {}),
        problemKind: support.problemKind,
        solutionSource: support.solutionSource,
        langOptions,
        referenceSolution: referenceSolutionView,
        structuredTemplate: extractedTemplate
            ? {
                  lang: extractedTemplate.lang,
                  regions: extractedTemplate.regions,
              }
            : null,
        testdataCodeFiles:
            options.includeTestdataCodeFiles !== false && support.supported && support.solutionSource === 'reference_solution'
                ? listTestdataCodeFiles(pdoc)
                : [],
        currentSamples,
        hasTestdata: support.supported ? hasTestdata : false,
        testdataCount: support.supported ? testdataCount : 0,
        checkerMode,
        checkerType,
        summary,
        detail,
    };
}

export async function buildProblemSelfCheckStatusView(
    pdoc: ProblemDoc,
    _ddoc: SelfCheckDomainScope,
    options: { translate?: (msg: string) => string; langsConfig?: Record<string, Partial<LangConfig> | undefined> } = {},
): Promise<ProblemSelfCheckStatusView> {
    const rawConfig = pdoc.reference ? null : parseProblemConfigObject(pdoc);
    const support = inspectProblemSelfCheckSupport(pdoc, rawConfig);
    const currentSamples = extractProblemSamples(pdoc);
    const { hasTestdata, testdataCount } = countProblemTestdata(pdoc, rawConfig);
    const { checkerMode, checkerType } = resolveCheckerInfo(rawConfig);
    const extractedTemplate =
        support.supported && support.solutionSource === 'structured_template'
            ? extractStructuredTemplateSolution(rawConfig)
            : null;

    let reconciled = support.supported ? pdoc.authorSelfCheck : undefined;
    if (reconciled) {
        const recordById = await fetchPendingRecords(pdoc.domainId, [pdoc]);
        const res = reconcileSelfCheckWithRecords(reconciled, recordById, options);
        reconciled = res.reconciled;
        if (res.changed) {
            await persistReconciledSelfCheck(pdoc.domainId, pdoc.docId, reconciled);
        }
    }

    const uids: number[] = [];
    if (reconciled && Number.isSafeInteger(reconciled.runBy)) uids.push(reconciled.runBy);
    const userNamesById = await resolveUserNames(pdoc.domainId, uids);

    const summary = projectSummaryView({
        pdoc,
        rawConfig,
        support,
        extractedTemplate,
        reconciled,
        currentSamples,
        hasTestdata,
        checkerMode,
        userNamesById,
    });
    const detail = projectDetailView(reconciled, hasTestdata, testdataCount, currentSamples);

    return {
        ok: true,
        summary,
        detail,
        hasTestdata: support.supported ? hasTestdata : false,
        testdataCount: support.supported ? testdataCount : 0,
        currentSamples,
        checkerMode,
        checkerType,
    };
}

function throwLocalizedValidation(field: string, detail: LocalizedErrorText): never {
    throw new ValidationError(field, null, detail);
}

function assertSupported(support: ProblemSelfCheckSupportInfo): void {
    if (support.supported) return;
    throwLocalizedValidation('problemKind', support.unsupportedReasonText || localizedErrorText`当前题型不支持标程与自检`);
}

function validateReferenceLanguage(
    lang: unknown,
    langOptions: Array<{ id: string; display: string }>,
    langsConfig: Record<string, Partial<LangConfig> | undefined>,
): string {
    if (typeof lang !== 'string' || !lang.trim()) {
        throw new ValidationError('lang', null, localizedErrorText`请选择当前题目允许的评测语言`);
    }
    const normalized = lang.trim();
    const runtime = langsConfig[normalized];
    const allowed = langOptions.some((item) => item.id === normalized);
    if (!allowed || !runtime || runtime.disabled) {
        throw new ValidationError('lang', null, localizedErrorText`请选择当前题目允许的评测语言`);
    }
    return normalized;
}

function validateReferenceCode(code: unknown): string {
    if (typeof code !== 'string') {
        throw new ValidationError('code', null, localizedErrorText`标程代码不能为空`);
    }
    const normalized = normalizeLF(code);
    if (!normalized.trim()) {
        throw new ValidationError('code', null, localizedErrorText`标程代码不能为空`);
    }
    const limit = Number(systemModel().get('limit.codelength')) || 128 * 1024;
    if (normalized.length > limit) {
        throw new ValidationError('code', null, localizedErrorText`标程代码超过长度限制`);
    }
    return normalized;
}

export async function saveProblemReferenceSolution(input: {
    pdoc: ProblemDoc;
    ddoc: SelfCheckDomainScope;
    actor: ProblemAclUser;
    lang?: unknown;
    code?: unknown;
    clear?: boolean;
    translate?: (msg: string) => string;
    langsConfig?: Record<string, Partial<LangConfig> | undefined>;
}): Promise<{
    ok: true;
    cleared: boolean;
    referenceSolution: ProblemSelfCheckPageView['referenceSolution'];
    summary: ProblemSelfCheckSummaryView;
    detail: ProblemSelfCheckDetailView;
}> {
    const { pdoc, ddoc, actor, clear } = input;
    const langsConfig = input.langsConfig || settingModel().langs;
    const rawConfig = pdoc.reference ? null : parseProblemConfigObject(pdoc);
    const support = inspectProblemSelfCheckSupport(pdoc, rawConfig);
    assertSupported(support);

    if (support.solutionSource !== 'reference_solution') {
        throw new ValidationError('operation', null, localizedErrorText`当前题型不支持单独保存标程，请在评测配置中编辑完整代码模板`);
    }
    if (!problemAccessModel().canEditProblemReferenceSolution(actor, pdoc)) {
        logger.warn(
            'Self-check reference solution write rejected domain=%s pid=%d actor=%d stage=save result=denied',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
        );
        throw new ForbiddenError(localizedErrorText`当前角色无权修改标程`);
    }

    const wantsClear = clear === true || (typeof input.code === 'string' && input.code === '');
    const document = documentModel();
    let nextPdoc: ProblemDoc;

    const persistReferenceWithClaim = async (update: Record<string, unknown>): Promise<void> => {
        await problemModel().withAuthorizedWriteClaim(
            pdoc.domainId,
            pdoc.docId,
            actor,
            'self-check-reference-save',
            async (claim) => {
                const result = await document.coll.updateOne(
                    {
                        domainId: pdoc.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: pdoc.docId,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': 'reference',
                        'aclWriteClaim.state': 'active',
                    },
                    update,
                );
                if (result.matchedCount !== 1) {
                    throw new Error(`problem write claim ownership lost during reference solution save: ${claim.requestId}`);
                }
            },
            { capability: 'reference' },
        );
    };

    if (wantsClear) {
        await persistReferenceWithClaim({ $unset: { referenceSolution: '' } });
        nextPdoc = { ...pdoc };
        delete nextPdoc.referenceSolution;
        logger.info(
            'Self-check reference solution cleared domain=%s pid=%d actor=%d stage=save result=ok',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
        );
    } else {
        const langOptions = resolveSelfCheckLangOptions(pdoc, rawConfig, ddoc, langsConfig, { support });
        const lang = validateReferenceLanguage(input.lang, langOptions, langsConfig);
        const code = validateReferenceCode(input.code);
        const referenceSolution: ProblemReferenceSolution = {
            lang,
            code,
            updatedAt: new Date(),
            updatedBy: actor._id,
        };
        await persistReferenceWithClaim({ $set: { referenceSolution } });
        nextPdoc = { ...pdoc, referenceSolution };
        logger.info(
            'Self-check reference solution saved domain=%s pid=%d actor=%d lang=%s bytes=%d stage=save result=ok',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
            lang,
            code.length,
        );
    }

    const currentSamples = extractProblemSamples(nextPdoc);
    const { hasTestdata, testdataCount } = countProblemTestdata(nextPdoc, rawConfig);
    const { checkerMode } = resolveCheckerInfo(rawConfig);
    let reconciled = nextPdoc.authorSelfCheck;
    if (reconciled) {
        const recordById = await fetchPendingRecords(nextPdoc.domainId, [nextPdoc]);
        const res = reconcileSelfCheckWithRecords(reconciled, recordById, { translate: input.translate });
        reconciled = res.reconciled;
        if (res.changed) {
            await persistReconciledSelfCheck(nextPdoc.domainId, nextPdoc.docId, reconciled);
        }
    }
    const uids: number[] = [];
    if (reconciled && Number.isSafeInteger(reconciled.runBy)) uids.push(reconciled.runBy);
    if (nextPdoc.referenceSolution && Number.isSafeInteger(nextPdoc.referenceSolution.updatedBy)) {
        uids.push(nextPdoc.referenceSolution.updatedBy);
    }
    const userNamesById = await resolveUserNames(nextPdoc.domainId, uids);
    const summary = projectSummaryView({
        pdoc: nextPdoc,
        rawConfig,
        support,
        reconciled,
        currentSamples,
        hasTestdata,
        checkerMode,
        userNamesById,
    });
    const detail = projectDetailView(reconciled, hasTestdata, testdataCount, currentSamples);
    return {
        ok: true,
        cleared: wantsClear,
        referenceSolution: projectReferenceSolutionView(support, nextPdoc.referenceSolution, userNamesById),
        summary,
        detail,
    };
}

export async function loadReferenceSolutionFromTestdata(input: {
    pdoc: ProblemDoc;
    ddoc: SelfCheckDomainScope;
    actor: ProblemAclUser;
    filename: unknown;
    langsConfig?: Record<string, Partial<LangConfig> | undefined>;
}): Promise<{
    ok: true;
    filename: string;
    code: string;
    lang: string;
    suggestedLang: string;
}> {
    const { pdoc, ddoc, actor } = input;
    const langsConfig = input.langsConfig || settingModel().langs;
    const rawConfig = pdoc.reference ? null : parseProblemConfigObject(pdoc);
    const support = inspectProblemSelfCheckSupport(pdoc, rawConfig);
    assertSupported(support);

    if (support.solutionSource !== 'reference_solution') {
        throw new ValidationError('operation', null, localizedErrorText`当前题型不支持单独保存标程，请在评测配置中编辑完整代码模板`);
    }
    if (!problemAccessModel().canEditProblemReferenceSolution(actor, pdoc)) {
        logger.warn(
            'Self-check load-from-testdata rejected domain=%s pid=%d actor=%d stage=load-testdata result=denied',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
        );
        throw new ForbiddenError(localizedErrorText`当前角色无权修改标程`);
    }
    if (!problemAccessModel().canViewProblemData(actor, pdoc)) {
        logger.warn(
            'Self-check load-from-testdata rejected domain=%s pid=%d actor=%d stage=load-testdata reason=no-view-data result=denied',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
        );
        throw new ForbiddenError(localizedErrorText`当前角色无权读取测试数据文件`);
    }

    const filename = validateSingleLevelTestdataFilename(input.filename);
    const meta = (pdoc.data || []).find((file) => file?.name === filename);
    if (!meta) {
        throw new ValidationError('filename', null, localizedErrorText`测试数据中不存在文件：${filename}`);
    }

    const limit = Number(systemModel().get('limit.codelength')) || 128 * 1024;
    if (typeof meta.size === 'number' && meta.size > limit) {
        throw new ValidationError('filename', null, localizedErrorText`测试数据文件过大，超过标程代码长度限制`);
    }

    let buf: Buffer;
    try {
        const raw = await storageModel().get(`problem/${pdoc.domainId}/${pdoc.docId}/testdata/${filename}`);
        buf = Buffer.isBuffer(raw) ? raw : await streamToBuffer(raw);
    } catch (error) {
        logger.error(
            'Self-check load-from-testdata failed domain=%s pid=%d actor=%d filename=%s error=%o',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
            filename,
            error,
        );
        throw new ValidationError('filename', null, localizedErrorText`测试数据文件读取失败`);
    }

    if (buf.byteLength > limit) {
        throw new ValidationError('filename', null, localizedErrorText`测试数据文件过大，超过标程代码长度限制`);
    }
    if (buf.includes(0)) {
        throw new ValidationError('filename', null, localizedErrorText`所选测试数据文件包含二进制内容，不能作为标程载入`);
    }

    const code = normalizeLF(buf.toString('utf8'));
    const langOptions = resolveSelfCheckLangOptions(pdoc, rawConfig, ddoc, langsConfig, { support });
    const lang = inferLanguageForFilename(filename, langOptions, langsConfig);

    logger.info(
        'Self-check loaded code from testdata domain=%s pid=%d actor=%d filename=%s lang=%s bytes=%d stage=load-testdata result=ok',
        pdoc.domainId,
        pdoc.docId,
        actor._id,
        filename,
        lang || '-',
        code.length,
    );

    return {
        ok: true,
        filename,
        code,
        lang,
        suggestedLang: lang,
    };
}

export async function runProblemSelfCheck(input: {
    pdoc: ProblemDoc;
    ddoc: SelfCheckDomainScope;
    actor: ProblemAclUser;
    scope?: unknown;
    lang?: unknown;
    code?: unknown;
    translate?: (msg: string) => string;
    langsConfig?: Record<string, Partial<LangConfig> | undefined>;
}): Promise<
    ProblemSelfCheckStatusView & {
        runId: string;
        testdataRid?: string;
        samplesRid?: string;
        referenceSolution: ProblemSelfCheckPageView['referenceSolution'];
    }
> {
    const { pdoc, ddoc, actor } = input;
    const langsConfig = input.langsConfig || settingModel().langs;
    const rawConfig = pdoc.reference ? null : parseProblemConfigObject(pdoc);
    const support = inspectProblemSelfCheckSupport(pdoc, rawConfig);
    assertSupported(support);

    if (!problemAccessModel().canRunProblemSelfCheck(actor, pdoc)) {
        logger.warn(
            'Self-check run rejected domain=%s pid=%d actor=%d stage=run result=denied',
            pdoc.domainId,
            pdoc.docId,
            actor._id,
        );
        throw new ForbiddenError(localizedErrorText`当前角色无权查看或运行标程自检`);
    }

    const scopeRaw = input.scope === undefined || input.scope === '' ? 'all' : input.scope;
    if (scopeRaw !== 'all' && scopeRaw !== 'testdata' && scopeRaw !== 'samples') {
        throw new ValidationError('scope', null, localizedErrorText`自检范围无效`);
    }
    const scope: SelfCheckScope = scopeRaw;

    const extractedTemplate =
        support.solutionSource === 'structured_template' ? extractStructuredTemplateSolution(rawConfig) : null;
    const langOptions = resolveSelfCheckLangOptions(pdoc, rawConfig, ddoc, langsConfig, {
        support,
        extractedTemplate,
    });
    const currentSamples = extractProblemSamples(pdoc);
    const { hasTestdata, testdataCount } = countProblemTestdata(pdoc, rawConfig);
    const { checkerMode, checkerType } = resolveCheckerInfo(rawConfig);

    // Validate channel availability before persisting any reference solution changes
    if (scope === 'testdata' && !hasTestdata) {
        throw new ValidationError('scope', null, localizedErrorText`当前题目尚未配置测试数据，无法运行测试点自检`);
    }
    if (scope === 'samples' && currentSamples.length === 0) {
        throw new ValidationError('scope', null, localizedErrorText`当前题目尚未配置样例，无法运行样例自检`);
    }
    if (scope === 'all' && !hasTestdata && currentSamples.length === 0) {
        throw new ValidationError('scope', null, localizedErrorText`当前题目尚未配置测试数据和样例，请先配置后再运行自检`);
    }

    let workingPdoc: ProblemDoc = { ...pdoc };
    let submitLang: string;
    let submitCode: string;
    let pendingReferenceSolution: ProblemReferenceSolution | null = null;

    if (support.solutionSource === 'reference_solution') {
        const hasLangInput = input.lang !== undefined && input.lang !== '';
        const hasCodeInput = input.code !== undefined;
        const canEditRef = problemAccessModel().canEditProblemReferenceSolution(actor, pdoc);

        if (!canEditRef) {
            if (hasLangInput || hasCodeInput) {
                const stored = pdoc.referenceSolution;
                const incomingLang = typeof input.lang === 'string' ? input.lang.trim() : undefined;
                const incomingCode = typeof input.code === 'string' ? normalizeLF(input.code) : undefined;
                const langChanged = hasLangInput && (!stored || incomingLang !== stored.lang);
                const codeChanged = hasCodeInput && (!stored || incomingCode !== normalizeLF(stored.code));
                if (!stored || langChanged || codeChanged) {
                    logger.warn(
                        'Self-check run with modified reference solution rejected for read-only role domain=%s pid=%d actor=%d stage=run result=denied',
                        pdoc.domainId,
                        pdoc.docId,
                        actor._id,
                    );
                    throw new ForbiddenError(localizedErrorText`当前角色无权修改标程，仅可运行已保存的标程`);
                }
            }
            if (!pdoc.referenceSolution?.code || !pdoc.referenceSolution?.lang) {
                throw new ValidationError('code', null, localizedErrorText`尚未保存标程代码，无法运行自检`);
            }
            submitLang = validateReferenceLanguage(pdoc.referenceSolution.lang, langOptions, langsConfig);
            submitCode = validateReferenceCode(pdoc.referenceSolution.code);
        } else if (hasLangInput || hasCodeInput) {
            const candidateLang = hasLangInput ? input.lang : pdoc.referenceSolution?.lang;
            const candidateCode = hasCodeInput ? input.code : pdoc.referenceSolution?.code;
            submitLang = validateReferenceLanguage(candidateLang, langOptions, langsConfig);
            submitCode = validateReferenceCode(candidateCode);
            pendingReferenceSolution = {
                lang: submitLang,
                code: submitCode,
                updatedAt: new Date(),
                updatedBy: actor._id,
            };
        } else {
            if (!pdoc.referenceSolution?.code || !pdoc.referenceSolution?.lang) {
                throw new ValidationError('code', null, localizedErrorText`请先填写或保存标程代码后再运行自检`);
            }
            submitLang = validateReferenceLanguage(pdoc.referenceSolution.lang, langOptions, langsConfig);
            submitCode = validateReferenceCode(pdoc.referenceSolution.code);
        }
    } else {
        // function / compile program_fill: sole source of truth is config.template
        if (pdoc.codeEvaluationStatus !== 'ready') {
            throw new ValidationError(
                'codeEvaluationStatus',
                null,
                localizedErrorText`代码评测题草稿尚未完成，请先保存有效完整模板与测试数据后再运行自检`,
            );
        }
        if (!extractedTemplate || !extractedTemplate.lang || !extractedTemplate.regions.length) {
            throw new ValidationError('config', null, localizedErrorText`代码模板配置无效，无法提取作答区标程`);
        }
        submitLang = validateReferenceLanguage(extractedTemplate.lang, langOptions, langsConfig);
        submitCode = extractedTemplate.submitCode;
    }

    const document = documentModel();
    const record = recordModel();
    if (pendingReferenceSolution) {
        await problemModel().withAuthorizedWriteClaim(
            pdoc.domainId,
            pdoc.docId,
            actor,
            'self-check-reference-save',
            async (claim) => {
                const result = await document.coll.updateOne(
                    {
                        domainId: pdoc.domainId,
                        docType: document.TYPE_PROBLEM,
                        docId: pdoc.docId,
                        'aclWriteClaim.requestId': claim.requestId,
                        'aclWriteClaim.actor': claim.actor,
                        'aclWriteClaim.operation': claim.operation,
                        'aclWriteClaim.capability': 'reference',
                        'aclWriteClaim.state': 'active',
                    },
                    { $set: { referenceSolution: pendingReferenceSolution } },
                );
                if (result.matchedCount !== 1) {
                    throw new Error(`problem write claim ownership lost during self-check reference save: ${claim.requestId}`);
                }
            },
            { capability: 'reference' },
        );
        workingPdoc = { ...workingPdoc, referenceSolution: pendingReferenceSolution };
    }

    // Reconcile any existing run before checking single-channel preservation
    let prevSelfCheck = workingPdoc.authorSelfCheck;
    if (prevSelfCheck) {
        const prevRecords = await fetchPendingRecords(workingPdoc.domainId, [workingPdoc]);
        prevSelfCheck = reconcileSelfCheckWithRecords(prevSelfCheck, prevRecords, { translate: input.translate }).reconciled;
    }

    const fingerprints = computeSelfCheckFingerprints(workingPdoc, {
        rawConfig,
        samples: currentSamples,
        support,
        extractedTemplate,
    });

    const willRunTestdata = (scope === 'all' || scope === 'testdata') && hasTestdata;
    const willRunSamples = (scope === 'all' || scope === 'samples') && currentSamples.length > 0;

    let testdataSnapshot: ProblemAuthorSelfCheckTestdataSnapshot;
    let samplesSnapshot: ProblemAuthorSelfCheckSamplesSnapshot;
    let testdataRid: ObjectId | undefined;
    let samplesRid: ObjectId | undefined;

    if (willRunTestdata) {
        const rid = await record.add(workingPdoc.domainId, workingPdoc.docId, actor._id, submitLang, submitCode, true, {
            type: 'verify',
        });
        const oid = toObjectId(rid);
        if (!oid) {
            throw new ValidationError('rid', null, localizedErrorText`自检评测记录创建失败`);
        }
        testdataRid = oid;
        testdataSnapshot = {
            state: 'running',
            rid: oid,
            status: STATUS.STATUS_WAITING,
            totalCount: testdataCount,
        };
    } else if (scope === 'samples') {
        const canPreservePrevTestdata =
            Boolean(prevSelfCheck) &&
            prevSelfCheck!.fingerprints.solution === fingerprints.solution &&
            prevSelfCheck!.fingerprints.testdata === fingerprints.testdata &&
            prevSelfCheck!.fingerprints.limits === fingerprints.limits;
        if (canPreservePrevTestdata && prevSelfCheck!.testdata) {
            testdataSnapshot = { ...prevSelfCheck!.testdata };
        } else {
            testdataSnapshot = {
                state: hasTestdata ? 'skipped' : 'missing',
                totalCount: testdataCount,
            };
        }
    } else {
        testdataSnapshot = {
            state: 'missing',
            totalCount: 0,
        };
    }

    if (willRunSamples) {
        const normalizedInputs = currentSamples.map((s) => normalizePretestInput(s.input));
        const pretestLang =
            support.solutionSource === 'reference_solution' && typeof langsConfig[submitLang]?.pretest === 'string' && langsConfig[submitLang]?.pretest
                ? String(langsConfig[submitLang]!.pretest)
                : submitLang;
        const rid = await record.add(workingPdoc.domainId, workingPdoc.docId, actor._id, pretestLang, submitCode, true, {
            type: 'pretest',
            input: normalizedInputs,
        });
        const oid = toObjectId(rid);
        if (!oid) {
            throw new ValidationError('rid', null, localizedErrorText`自检评测记录创建失败`);
        }
        samplesRid = oid;
        samplesSnapshot = {
            state: 'running',
            rid: oid,
            status: STATUS.STATUS_WAITING,
            items: currentSamples.map((s) => ({
                id: s.id,
                input: s.input,
                expectedOutput: s.output,
            })),
        };
    } else if (scope === 'testdata') {
        const canPreservePrevSamples =
            Boolean(prevSelfCheck) &&
            prevSelfCheck!.fingerprints.solution === fingerprints.solution &&
            prevSelfCheck!.fingerprints.samples === fingerprints.samples &&
            prevSelfCheck!.fingerprints.limits === fingerprints.limits;
        if (canPreservePrevSamples && prevSelfCheck!.samples) {
            samplesSnapshot = {
                ...prevSelfCheck!.samples,
                items: prevSelfCheck!.samples.items.map((item) => ({ ...item })),
            };
        } else {
            samplesSnapshot = {
                state: currentSamples.length > 0 ? 'skipped' : 'no_samples',
                items: currentSamples.map((s) => ({
                    id: s.id,
                    input: s.input,
                    expectedOutput: s.output,
                })),
            };
        }
    } else {
        samplesSnapshot = {
            state: 'no_samples',
            items: [],
        };
    }

    const now = new Date();
    const runId = `sc_${nanoid(16)}`;
    const authorSelfCheck: ProblemAuthorSelfCheck = {
        status: computeOverallSelfCheckStatus(testdataSnapshot.state, samplesSnapshot.state),
        runId,
        runAt: now,
        runBy: actor._id,
        lang: submitLang,
        checkerMode,
        fingerprints,
        testdata: testdataSnapshot,
        samples: samplesSnapshot,
        updatedAt: now,
    };

    await document.coll.updateOne(
        { domainId: workingPdoc.domainId, docType: document.TYPE_PROBLEM, docId: workingPdoc.docId },
        { $set: { authorSelfCheck } },
    );
    workingPdoc = { ...workingPdoc, authorSelfCheck };

    logger.info(
        'Self-check run started domain=%s pid=%d actor=%d scope=%s runId=%s lang=%s testdataRid=%s samplesRid=%s status=%s stage=run result=ok',
        workingPdoc.domainId,
        workingPdoc.docId,
        actor._id,
        scope,
        runId,
        submitLang,
        testdataRid?.toHexString() || '-',
        samplesRid?.toHexString() || '-',
        authorSelfCheck.status,
    );

    const uids: number[] = [];
    if (Number.isSafeInteger(authorSelfCheck.runBy)) uids.push(authorSelfCheck.runBy);
    if (workingPdoc.referenceSolution && Number.isSafeInteger(workingPdoc.referenceSolution.updatedBy)) {
        uids.push(workingPdoc.referenceSolution.updatedBy);
    }
    const userNamesById = await resolveUserNames(workingPdoc.domainId, uids);
    const summary = projectSummaryView({
        pdoc: workingPdoc,
        rawConfig,
        support,
        extractedTemplate,
        reconciled: authorSelfCheck,
        currentSamples,
        hasTestdata,
        checkerMode,
        userNamesById,
        currentFingerprints: fingerprints,
    });
    const detail = projectDetailView(authorSelfCheck, hasTestdata, testdataCount, currentSamples);
    return {
        ok: true,
        runId,
        ...(testdataRid ? { testdataRid: testdataRid.toHexString() } : {}),
        ...(samplesRid ? { samplesRid: samplesRid.toHexString() } : {}),
        referenceSolution: projectReferenceSolutionView(support, workingPdoc.referenceSolution, userNamesById),
        summary,
        detail,
        hasTestdata: support.supported ? hasTestdata : false,
        testdataCount: support.supported ? testdataCount : 0,
        currentSamples,
        checkerMode,
        checkerType,
    };
}
