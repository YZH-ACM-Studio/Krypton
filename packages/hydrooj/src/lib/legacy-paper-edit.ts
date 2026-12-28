import { createHash, randomUUID } from 'node:crypto';
import {
    contestProblemScoreWeight, examPaperQuotasEqual, examScoresForPool, isPlainObject, parseContestProblemScores,
    parseExamPaperQuotas, readExamPaperQuotas, type ExamPaperQuotas,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { planFormHintOverrides, type HintProblemSource } from './set-hint-overrides';

type LegacyPaper = Pick<Tdoc, 'rule' | 'pids' | 'score' | 'examPaperQuotas' | 'hintOverrides'>;
const logger = new Logger('legacy-paper');

/** Legacy papers have no setConfig revision. Bind all fields editable in the composer, including their order. */
export function legacyPaperVersion(doc: LegacyPaper): string {
    const rows = doc.pids.map((pid) => [pid, contestProblemScoreWeight(doc, pid), doc.hintOverrides?.[pid]]);
    const quotas = Object.entries(doc.examPaperQuotas ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return createHash('sha256').update(JSON.stringify([doc.rule, rows, quotas])).digest('hex');
}

/** A full competition form can persist its paper before its visibility changes finish. */
export function competitionPaperRetryVersion(doc: Tdoc) {
    const versions = doc.statusRecalcToken?.match(/\.paper\.([a-f0-9]{64})\.([a-f0-9]{64})$/);
    if (!versions || doc.setConfig || versions[2] !== legacyPaperVersion(doc)) return undefined;
    return versions[1];
}

/** Score forms only carry a selection. Bind a retry to the original request and its entire saved paper. */
export function planLegacyScoreEdit(doc: Tdoc, expected: string | undefined, pids: number[], score: Record<number, number>) {
    const before = legacyPaperVersion(doc);
    const version = legacyPaperVersion({ ...doc, score });
    const changed = before !== version;
    const request = createHash('sha256').update(JSON.stringify([expected, pids, version])).digest('hex');
    const retry = !changed && doc.statusRecalcToken?.endsWith(`.${request}`);
    if (!expected || (expected !== before && !retry)) {
        throw new ValidationError('legacyPaperVersion', null, localizedErrorText`试卷已被修改，请刷新后再保存分值。`);
    }
    const patch = changed ? { score, statusRecalcToken: `${randomUUID()}.${request}` } : null;
    return { version, patch, recalcToken: patch?.statusRecalcToken ?? doc.statusRecalcToken };
}

/** Older settings forms may still save unrelated fields when they leave the current paper intact. */
export function assertLegacySettingsPaper(doc: Tdoc, expected: string | undefined, next: Omit<LegacyPaper, 'hintOverrides'>) {
    if (expected === undefined && (doc.setConfig || (doc.rule !== 'exam' && doc.rule !== 'homework'))) return;
    const version = expected ?? legacyPaperVersion({ ...next, hintOverrides: doc.hintOverrides });
    if (doc.setConfig || version !== legacyPaperVersion(doc)) {
        throw new ValidationError('legacyPaperVersion', null, localizedErrorText`试卷已被修改，请刷新后再保存设置。`);
    }
}

/** A failed removal leaves the old pid tracked even when there was nothing new to hide. */
function visibilityPending(doc: Tdoc) {
    if (doc.rule === 'homework') return false;
    if (doc.autoHidePendingPids?.length) return true;
    const pool = new Set(doc.pids);
    return doc.autoHideProblemPids?.some((pid) => !doc.autoHide || !pool.has(pid)) ?? false;
}

export function legacyPaperPending(doc: Tdoc) {
    return Boolean(doc.statusRecalcToken) || visibilityPending(doc);
}

/** Only acknowledge the recalculation that was scheduled by this specific save. */
export async function finishLegacyPaperRecalc(
    contest: Pick<typeof import('../model/contest'), 'recalcStatus'>,
    document: Pick<typeof import('../model/document'), 'coll' | 'TYPE_CONTEST'>,
    doc: Pick<Tdoc, 'domainId' | 'docId'>, actor: number, token: string,
) {
    const { domainId, docId } = doc;
    let stage = 'recalculate';
    try {
        await contest.recalcStatus(domainId, docId);
        stage = 'acknowledge';
        const cleared = await document.coll.findOneAndUpdate(
            { domainId, docType: document.TYPE_CONTEST, docId, statusRecalcToken: token },
            { $unset: { statusRecalcToken: '' } },
        );
        if (!cleared) throw new ValidationError('paperEdit', null, localizedErrorText`成绩重算状态已变化，请刷新后核对。`);
    } catch (error) {
        logger.error('Legacy paper recalculation failed domain=%s contest=%s actor=%d stage=%s error=%o', domainId, docId, actor, stage, error);
        throw error;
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
    if (typeof input.version !== 'string' || !/^[a-f0-9]{64}$/.test(input.version)) throw new ValidationError('paperEdit');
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
    const paperChanged = orderChanged || scoresChanged || quotasChanged;
    const hintOnly = hints !== undefined && !paperChanged;
    const pendingVisibility = visibilityPending(doc);
    const pending = Boolean(doc.statusRecalcToken) || pendingVisibility;
    // An old version can finish work for the exact paper already persisted. It can never change that paper.
    if (input.version !== legacyPaperVersion(doc) && (!pending || paperChanged || hints !== undefined)) {
        throw new ValidationError('paperEdit', null, localizedErrorText`试卷已被修改，请刷新后再保存。`);
    }
    const patch: Partial<Tdoc> = {
        ...(orderChanged ? { pids } : {}),
        ...(scoresChanged ? { score } : {}),
        ...(quotasChanged && quotas ? { examPaperQuotas: quotas } : {}),
        ...(hints !== undefined ? { hintOverrides: hints } : {}),
        ...(scoresChanged ? { statusRecalcToken: randomUUID() } : {}),
    };
    const unsetQuotas = quotasChanged && !quotas;
    const version = legacyPaperVersion({ ...doc, ...patch, ...(unsetQuotas ? { examPaperQuotas: undefined } : {}) });
    const recalcToken = hintOnly ? undefined : patch.statusRecalcToken ?? doc.statusRecalcToken;
    const updateVisibility = poolChanged || (!hintOnly && pendingVisibility);
    return { version, patch, poolChanged, quotas, quotasChanged, unsetQuotas, recalcToken, updateVisibility, pending: hintOnly && pending };
}
