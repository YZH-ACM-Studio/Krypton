/**
 * Helpers for inspecting / normalizing `Pdoc.config` — in particular the
 * question-kind metadata on `Objective` problems and the region splicing
 * for `FillFunction` problems.
 */
import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import {
    buildClientStructuredCodeSurface,
    caseHintVisibilityIssue,
    getStructuredCodeErrorTextParts,
    validateStructuredCodeJudgeConfig,
    type AnswerEntry,
    type QuestionKind,
    type StructuredCodeTemplate,
} from '@hydrooj/common';
import { localizedErrorText, LocalizedErrorText, ValidationError } from '../error';

export {
    gradeProgramFillTextSubmission,
    parseStructuredRegionSubmission,
    type ProgramFillTextGrade,
    spliceStructuredCodeTemplate,
    STRUCTURED_CODE_REGION_ID,
    templateSourceHash,
    validateStructuredCodeJudgeConfig,
    validateStructuredCodeTemplate,
} from '@hydrooj/common';
export { isProblemConfigFilename } from '@hydrooj/common/cases';

export function assertCaseHintFields(item: Record<string, unknown>, position: string | number, field: 'cases' | 'config'): void {
    if (item.hint !== undefined && typeof item.hint !== 'string') {
        throw new ValidationError(field, null, localizedErrorText`测试点 ${position} 提示必须是文本`);
    }
    const issue = caseHintVisibilityIssue(item.hintPublic, item.hintTeacher);
    if (issue === 'invalid_type') {
        throw new ValidationError(field, null, localizedErrorText`测试点 ${position} 提示公开标记必须是布尔值`);
    }
    if (issue === 'conflict') {
        throw new ValidationError(field, null, localizedErrorText`测试点 ${position} 的文字提示不能同时设为公开和允许组卷教师开放`);
    }
}

const localizedProblemConfigErrors = new WeakMap<Error, LocalizedErrorText>();

function problemConfigError(message: LocalizedErrorText, options?: ErrorOptions): Error {
    const error = new Error(message.raw, options);
    localizedProblemConfigErrors.set(error, message);
    return error;
}

export function getProblemConfigErrorText(error: unknown): LocalizedErrorText | undefined {
    if (!(error instanceof Error)) return undefined;
    const local = localizedProblemConfigErrors.get(error);
    if (local) return local;
    const parts = getStructuredCodeErrorTextParts(error);
    if (!parts) return undefined;
    const text = new LocalizedErrorText(parts.strings, parts.params);
    localizedProblemConfigErrors.set(error, text);
    return text;
}

/**
 * pdoc.config 在库里是 YAML 字符串（与 testdata config.yaml 镜像）。
 * 服务端需要完整 config 对象（含标准答案）时统一走这里解析；
 * 发给客户端一律经 `clientProblemConfig` 净化，绝不直发。
 */
export function parseProblemConfigObject(pdoc: { config?: unknown } | null | undefined): any {
    if (!pdoc) return null;
    if (pdoc.config && typeof pdoc.config === 'object') return pdoc.config;
    if (typeof pdoc.config === 'string' && pdoc.config.trim()) {
        try {
            const cfg = yaml.load(pdoc.config);
            return cfg && typeof cfg === 'object' ? cfg : null;
        } catch {
            return null;
        }
    }
    return null;
}

/**
 * Parse config for fail-closed practice gating: absent/blank config defaults
 * to an empty object (`{}`), whereas corrupt YAML or non-object configs return `null`.
 */
export function parsePracticeConfigObject(pdoc: { config?: unknown } | null | undefined): Record<string, any> | null {
    if (!pdoc) return null;
    const parsed = parseProblemConfigObject(pdoc);
    if (parsed && !Array.isArray(parsed)) return parsed;
    if (pdoc.config == null || (typeof pdoc.config === 'string' && !pdoc.config.trim())) return {};
    return null;
}

/** Pull `(stdAns, score, meta?)` out of an AnswerEntry regardless of arity. */
export function unpackAnswerEntry(entry: AnswerEntry): {
    stdAns: string | string[];
    score: number;
    meta: {
        kind?: QuestionKind;
        prompt?: string;
        type?: QuestionKind;
        choices?: string[];
        presentation?: string;
        partialCreditPercent?: number;
    };
} {
    const stdAns = entry[0];
    const score = entry[1];
    const meta = (entry.length >= 3 ? entry[2] : undefined) || {};
    return { stdAns, score, meta };
}

/**
 * Infer the kind of an answer entry when not explicitly tagged. See PRD §1.3.2:
 *   - array → 'multi'
 *   - single string, no whitespace → 'single'
 *   - single string with whitespace → 'blank'
 *
 * `meta.type` 是早期 problem-type-editor 的 legacy 键名（PLAN P3.2 归一为
 * `kind`），读取端永久兜底。
 */
export function inferQuestionKind(entry: AnswerEntry): QuestionKind {
    const { stdAns, meta } = unpackAnswerEntry(entry);
    if (meta.kind) return meta.kind;
    if (meta.type) return meta.type;
    if (Array.isArray(stdAns)) return 'multi';
    if (typeof stdAns === 'string' && /\s/.test(stdAns)) return 'blank';
    return 'single';
}

/**
 * Return `{ key -> kind }` for all entries in an objective problem's `answers`.
 * Useful for the paper UI tab aggregation.
 */
export function questionKindMap(answers: Record<string, AnswerEntry> | undefined): Record<string, QuestionKind> {
    const out: Record<string, QuestionKind> = {};
    if (!answers || typeof answers !== 'object') return out;
    for (const [key, entry] of Object.entries(answers)) {
        // answers 结构不受控（config.yaml 可原样上传）：entry 为 null/
        // 非数组时跳过，单条畸形不许炸掉考试 paper 页 / finalize 收卷。
        if (!Array.isArray(entry)) continue;
        try {
            out[key] = inferQuestionKind(entry);
        } catch {
            continue;
        }
    }
    return out;
}

// ─── Client-safe question descriptors（PLAN 2026-07 P3.2 / Rev.11）─────────

export interface ClientQuestion {
    key: string;
    kind: QuestionKind;
    prompt?: string;
    /** 选项文本（A/B/C… 按下标映射）；来源 meta.choices ?? config.options[key] */
    choices?: string[];
    score: number;
    presentation?: string;
}

/** 自然序：'2' < '10'，'1-2' 按段比较。 */
function compareQuestionKeys(a: string, b: string): number {
    const as = a.split('-');
    const bs = b.split('-');
    for (let i = 0; i < Math.max(as.length, bs.length); i++) {
        if (as[i] === undefined) return -1;
        if (bs[i] === undefined) return 1;
        const an = Number(as[i]);
        const bn = Number(bs[i]);
        if (Number.isFinite(an) && Number.isFinite(bn)) {
            if (an !== bn) return an - bn;
        } else if (as[i] !== bs[i]) {
            return as[i] < bs[i] ? -1 : 1;
        }
    }
    return 0;
}

/**
 * 从客观题 config 提取**不含标准答案**的题目描述符列表（客户端渲染用）。
 * 任何把 config 相关数据发给学生端的路径都必须走这里或
 * `clientProblemConfig`，绝不直接下发 answers。
 */
export function clientQuestions(
    config: { answers?: Record<string, AnswerEntry>; options?: Record<string, string[]> } | null | undefined,
): ClientQuestion[] {
    if (!config?.answers || typeof config.answers !== 'object') return [];
    const out: ClientQuestion[] = [];
    for (const [key, entry] of Object.entries(config.answers)) {
        if (!Array.isArray(entry)) continue;
        let meta: ReturnType<typeof unpackAnswerEntry>['meta'];
        let kind: QuestionKind;
        try {
            meta = unpackAnswerEntry(entry).meta;
            kind = inferQuestionKind(entry);
        } catch {
            continue;
        }
        const choices =
            (Array.isArray(meta.choices) && meta.choices.length ? meta.choices : undefined) ??
            (Array.isArray(config.options?.[key]) && config.options[key].length ? config.options[key] : undefined);
        const q: ClientQuestion = { key, kind, score: Number(entry[1]) || 0 };
        if (typeof meta.prompt === 'string' && meta.prompt) q.prompt = meta.prompt;
        if (meta.presentation === 'truefalse') q.presentation = 'truefalse';
        if (choices) q.choices = choices.map((c) => String(c ?? ''));
        out.push(q);
    }
    return out.sort((a, b) => compareQuestionKeys(a.key, b.key));
}

/**
 * 学生端可见的 config 子集。paper 考试 pdict、题目详情等一切
 * 面向学生的响应都用它替换原始 config —— 原始 config 含 answers
 * （标准答案）/cases/checker，一个字段都不许漏出去。
 */
export function clientProblemConfig(config: any): any {
    if (!config || typeof config !== 'object') return { type: 'default' };
    const out: any = { type: config.type || 'default' };
    if (Array.isArray(config.langs) && config.langs.length) out.langs = config.langs;
    if (config.type === 'objective') {
        out.questions = clientQuestions(config);
        // 兼容既有考试页消费点 pdoc.config.options[questionKey]。
        const options: Record<string, string[]> = {};
        for (const q of out.questions) if (q.choices) options[q.key] = q.choices;
        if (Object.keys(options).length) out.options = options;
    }
    if (['program_fill', 'function'].includes(config.type) && config.template) {
        const kind = config.type as 'program_fill' | 'function';
        validateStructuredCodeJudgeConfig(config, kind);
        out.template = {
            ...(config.template.lang ? { lang: config.template.lang } : {}),
            surface: buildClientStructuredCodeSurface(config.template),
        };
        if (config.type === 'program_fill') out.mode = config.mode;
    }
    if (config.subType) out.subType = config.subType;
    return out;
}

// ─── Structured-code whole-line regions ───────────────────────────────────

export function validateCompiledStructuredConfig(kind: string, config: any): void {
    if (!['program_fill', 'function'].includes(kind)) return;
    const expectedType = kind === 'function' ? 'function' : 'program_fill';
    if (config?.type !== expectedType) throw problemConfigError(localizedErrorText`${kind}: invalid structured configuration`);
    validateStructuredCodeJudgeConfig(config, kind as 'program_fill' | 'function');
    if (kind === 'program_fill' && config.mode === 'text') return;
    const template = config.template as StructuredCodeTemplate;
    if (!template.lang) throw problemConfigError(localizedErrorText`${kind}: template language is required`);
    if (!Array.isArray(config.langs) || config.langs.length !== 1 || config.langs[0] !== template.lang) {
        throw problemConfigError(localizedErrorText`${kind}: language mismatch`);
    }
}

export function validateStructuredCodeTestdataFiles(config: any, files: Array<{ name: string }>, kindInput?: 'program_fill' | 'function'): void {
    validateStructuredCodeJudgeConfig(config, kindInput);
    if ((kindInput === 'program_fill' || config.type === 'program_fill') && config.mode !== 'compile') {
        throw problemConfigError(localizedErrorText`program_fill: text mode does not use testdata files`);
    }
    const kind = kindInput || config.type;
    for (const [index, item] of (config.cases || []).entries()) {
        if (typeof item?.input !== 'string' || !item.input) {
            throw problemConfigError(localizedErrorText`${kind}: ${`testdata case ${index + 1} input`} is invalid`);
        }
        if (typeof item?.output !== 'string' || !item.output) {
            throw problemConfigError(localizedErrorText`${kind}: ${`testdata case ${index + 1} output`} is invalid`);
        }
    }
    const available = new Set((files || []).map((item) => item.name));
    const missing = (config.cases || []).flatMap((item) => [item.input, item.output]).find((name) => !available.has(name));
    if (missing) throw problemConfigError(localizedErrorText`${kind}: missing testdata file ${missing}`);
}

/**
 * Compute a fingerprint of the judging-affecting fields of a problem config,
 * used to detect when a `paper_draft` was made against a now-changed problem.
 */
export function problemFingerprint(config: any): string {
    const subset = {
        type: config?.type,
        answers: config?.answers,
        template: config?.template,
        cases: config?.cases,
        subtasks: config?.subtasks,
        checker: config?.checker,
    };
    return createHash('sha256').update(JSON.stringify(subset)).digest('hex');
}
