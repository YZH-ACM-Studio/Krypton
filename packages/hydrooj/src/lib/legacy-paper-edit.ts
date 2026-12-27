import { createHash, randomUUID } from 'node:crypto';
import {
    contestProblemScoreWeight, examPaperQuotasEqual, examScoresForPool, isPlainObject, parseContestProblemScores,
    parseExamPaperQuotas, readExamPaperQuotas, type ExamPaperQuotas,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { planFormHintOverrides, type HintProblemSource } from './set-hint-overrides';

type LegacyPaper = Pick<Tdoc, 'rule' | 'pids' | 'score' | 'examPaperQuotas' | 'hintOverrides'>;

/** Legacy papers have no setConfig revision. Bind all fields editable in the composer, including their order. */
export function legacyPaperVersion(doc: LegacyPaper): string {
    const rows = doc.pids.map((pid) => [pid, contestProblemScoreWeight(doc, pid), doc.hintOverrides?.[pid]]);
    const quotas = Object.entries(doc.examPaperQuotas ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return createHash('sha256').update(JSON.stringify([doc.rule, rows, quotas])).digest('hex');
}

/** Older settings forms may still save unrelated fields when they leave the current paper intact. */
export function assertLegacySettingsPaper(doc: Tdoc, expected: string | undefined, next: Omit<LegacyPaper, 'hintOverrides'>) {
    if (expected === undefined && (doc.setConfig || (doc.rule !== 'exam' && doc.rule !== 'homework'))) return;
    const version = expected ?? legacyPaperVersion({ ...next, hintOverrides: doc.hintOverrides });
    if (doc.setConfig || version !== legacyPaperVersion(doc)) {
        throw new ValidationError('legacyPaperVersion', null, localizedErrorText`试卷已被修改，请刷新后再保存设置。`);
    }
}

/** Called inside the same contest write boundary as the legacy settings form. */
export async function planLegacyPaperEdit(model: HintProblemSource, doc: Tdoc, rule: 'exam' | 'homework', pids: number[],
    paperEdit?: string, hintOverrides?: string, problemScores?: string, hintRevision?: number) {
    if (doc.rule !== rule || doc.setConfig || !paperEdit || hintOverrides === undefined || problemScores !== undefined
        || hintRevision !== undefined || new Set(pids).size !== pids.length) throw new ValidationError('paperEdit');
    let input: unknown;
    try {
        input = JSON.parse(paperEdit);
    } catch {
        throw new ValidationError('paperEdit');
    }
    if (!isPlainObject(input) || Object.keys(input).some((key) => !['version', 'scores', 'quotas'].includes(key))) {
        throw new ValidationError('paperEdit');
    }
    if (input.version !== legacyPaperVersion(doc)) {
        throw new ValidationError('paperEdit', null, localizedErrorText`试卷已被修改，请刷新后再保存。`);
    }
    let score: Record<number, number>;
    try {
        const posted = parseContestProblemScores(input.scores);
        if (Object.keys(posted).length !== pids.length) throw new TypeError('contest_score_pids');
        score = examScoresForPool(posted, pids);
    } catch {
        throw new ValidationError('problemScores', null, localizedErrorText`题目分数无效`);
    }
    let quotas: ExamPaperQuotas | null = null;
    if (input.quotas !== null) {
        if (rule !== 'exam') throw new ValidationError('examPaperQuotas');
        try {
            quotas = parseExamPaperQuotas(input.quotas);
        } catch {
            throw new ValidationError('examPaperQuotas', null, localizedErrorText`抽题配额无效`);
        }
    }
    const hints = await planFormHintOverrides(model, doc, pids, rule, hintOverrides);
    const previous = new Set(doc.pids);
    const poolChanged = pids.length !== previous.size || pids.some((pid) => !previous.has(pid));
    const orderChanged = pids.join(',') !== doc.pids.join(',');
    const scoresChanged = poolChanged || pids.some((pid) => contestProblemScoreWeight(doc, pid) !== score[pid]);
    const quotasChanged = rule === 'exam' && !examPaperQuotasEqual(readExamPaperQuotas(doc.examPaperQuotas), quotas);
    const patch: Partial<Tdoc> = {
        ...(orderChanged ? { pids } : {}),
        ...(scoresChanged ? { score } : {}),
        ...(quotasChanged && quotas ? { examPaperQuotas: quotas } : {}),
        ...(hints !== undefined ? { hintOverrides: hints } : {}),
        ...(scoresChanged || (doc.statusRecalcToken && hints === undefined) ? { statusRecalcToken: randomUUID() } : {}),
    };
    const unsetQuotas = quotasChanged && !quotas;
    const version = legacyPaperVersion({ ...doc, ...patch, ...(unsetQuotas ? { examPaperQuotas: undefined } : {}) });
    return { version, patch, poolChanged, quotas, quotasChanged, unsetQuotas };
}
