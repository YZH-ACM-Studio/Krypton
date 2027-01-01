import { addJudgeScores, isRecord, gradeObjectiveAnswer, type QuestionKind, STATUS } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import {
    gradeProgramFillTextSubmission,
    parseProblemConfigObject,
    parseStructuredRegionSubmission,
    questionKindMap,
} from './problem-config';
import { setProblemFact } from './set-problem-fact';

export interface SetAnswerGrade {
    rawScore: number;
    judgeMaxScore?: number;
    judgeResult: Record<string, 'correct' | 'wrong' | 'partial'>;
    manual: boolean;
    status: number;
}

const VALID_QUESTION_KINDS = new Set<string>(['single', 'multi', 'blank', 'subjective']);

function assertValidAnswerBody(body: unknown): asserts body is Record<string, string | string[]> {
    if (!isRecord(body) || Object.values(body).some((value) => typeof value !== 'string'
        && (!Array.isArray(value) || value.some((part) => typeof part !== 'string')))) {
        throw new ValidationError('answers', null, localizedErrorText`答案格式无效。`);
    }
}

function questionKindsFromConfig(config: any): Record<string, QuestionKind> | null {
    if (config?.type !== 'objective') return null;
    if (isRecord(config.answers)) {
        const answerKeys = Object.keys(config.answers);
        if (!answerKeys.length) return null;
        const kinds = questionKindMap(config.answers as Parameters<typeof questionKindMap>[0]);
        return Object.keys(kinds).length === answerKeys.length ? kinds : null;
    }
    if (Array.isArray(config.questions) && config.questions.length > 0) {
        const out: Record<string, QuestionKind> = {};
        for (const question of config.questions) {
            if (!isRecord(question) || typeof question.key !== 'string' || !question.key
                || typeof question.kind !== 'string' || !VALID_QUESTION_KINDS.has(question.kind)) {
                return null;
            }
            out[question.key] = question.kind as QuestionKind;
        }
        return Object.keys(out).length ? out : null;
    }
    return null;
}

function validateObjectiveAnswerBody(
    factKind: string,
    kinds: Record<string, QuestionKind>,
    body: Record<string, string | string[]>,
): boolean {
    if (Object.keys(body).some((key) => !Object.hasOwn(kinds, key))) {
        throw new ValidationError('answers', null, localizedErrorText`答案中包含未知题号。`);
    }
    const manual = Object.values(kinds).includes('subjective');
    if (manual) {
        if (factKind !== 'subjective' || Object.values(kinds).some((kind) => kind !== 'subjective')) {
            throw new ValidationError('answers', null, localizedErrorText`主观题与客观题需要分开设置。`);
        }
        if (Object.values(body).some((value) => typeof value !== 'string')) {
            throw new ValidationError('answers', null, localizedErrorText`主观题答案必须是文本。`);
        }
    }
    return manual;
}

/** Validate answer shape and problem keys against stripped list config or canonical config before locking. */
export function validateSetAnswerPrecheck(pdoc: { problemKind?: unknown; config?: unknown }, body: unknown): void {
    assertValidAnswerBody(body);
    const config = parseProblemConfigObject(pdoc);
    const fact = setProblemFact({ ...pdoc, config });
    if (fact.judged) throw new ValidationError('answers', null, localizedErrorText`代码题需要单独提交。`);
    if (fact.kind === 'program_fill') {
        const regions = Array.isArray(config?.template?.regions)
            ? config.template.regions
            : Array.isArray(config?.template?.surface)
                ? config.template.surface.filter(
                    (seg: unknown): seg is { type: 'region'; id: string } =>
                        isRecord(seg) && seg.type === 'region' && typeof seg.id === 'string',
                )
                : null;
        if (!regions?.length) {
            throw new ValidationError('answers', null, localizedErrorText`题目评分配置无效。`);
        }
        parseStructuredRegionSubmission('program_fill', { regions }, JSON.stringify(body));
        return;
    }
    const kinds = questionKindsFromConfig(config);
    if (!kinds) {
        throw new ValidationError('answers', null, localizedErrorText`题目评分配置无效。`);
    }
    validateObjectiveAnswerBody(fact.kind, kinds, body);
}

/** Use the same graders as submitted Records; no teacher answers leave this function. */
export function gradeSetAnswer(pdoc: { problemKind?: unknown; config?: unknown }, body: unknown): SetAnswerGrade {
    assertValidAnswerBody(body);
    const config = parseProblemConfigObject(pdoc);
    const fact = setProblemFact({ ...pdoc, config });
    if (fact.judged) throw new ValidationError('answers', null, localizedErrorText`代码题需要单独提交。`);
    if (fact.kind === 'program_fill') {
        const grade = gradeProgramFillTextSubmission(config, JSON.stringify(body));
        return {
            rawScore: grade.score,
            judgeMaxScore: 100,
            judgeResult: Object.fromEntries(grade.regions.map((region) => [region.id, region.correct ? 'correct' : 'wrong'])),
            manual: false,
            status: grade.correctCount === grade.regions.length ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
        };
    }
    if (config?.type !== 'objective' || !isRecord(config.answers) || Object.keys(config.answers).length === 0) {
        throw new ValidationError('answers', null, localizedErrorText`题目评分配置无效。`);
    }
    const answers = config.answers;
    if (Object.values(answers).some((entry) => !Array.isArray(entry) || entry.length < 2
        || typeof entry[1] !== 'number' || !Number.isFinite(entry[1]) || entry[1] < 0)) {
        throw new ValidationError('answers', null, localizedErrorText`题目评分配置无效。`);
    }
    const kinds = questionKindMap(answers as Parameters<typeof questionKindMap>[0]);
    if (Object.keys(kinds).length !== Object.keys(answers).length) {
        throw new ValidationError('answers', null, localizedErrorText`题目评分配置无效。`);
    }
    const manual = validateObjectiveAnswerBody(fact.kind, kinds, body);
    if (manual) {
        return { rawScore: 0, judgeMaxScore: 100, judgeResult: {}, manual: true, status: STATUS.STATUS_WAITING };
    }
    const judgeResult: SetAnswerGrade['judgeResult'] = {};
    let rawScore = 0;
    let judgeMaxScore = 0;
    for (const [key, spec] of Object.entries(answers)) {
        const grade = gradeObjectiveAnswer(spec, body[key]);
        rawScore += grade.score;
        judgeMaxScore = addJudgeScores(judgeMaxScore, spec[1]);
        judgeResult[key] = grade.outcome;
    }
    return {
        rawScore,
        ...(judgeMaxScore > 0 ? { judgeMaxScore } : {}),
        judgeResult,
        manual: false,
        status: Object.values(judgeResult).every((outcome) => outcome === 'correct') ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
    };
}
