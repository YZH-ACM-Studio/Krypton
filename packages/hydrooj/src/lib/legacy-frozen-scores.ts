import { ObjectId } from 'mongodb';
import { isPlainObject, STATUS } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import type { ContestRule, RecordDoc, Tdoc } from '../interface';
import { sortContestJournal } from './contest-scoreboard-live';
import { examStatusAcceptsJournalRid, isExamJournalPendingStatus, type ExamJournalEntry } from './exam-paper';

const logger = new Logger('legacy-frozen-scores');

type Result = Pick<ExamJournalEntry, 'pid' | 'rid' | 'status' | 'score' | 'setAcceptedAt'>;
type FrozenCell = Partial<Result> & { npending?: number };
type RecordFact = Pick<RecordDoc, '_id' | 'pid' | 'status' | 'score' | 'setAcceptedAt'>;
export interface FrozenPaperStatus {
    uid: number;
    examJournalAfter?: ObjectId;
    score?: number;
    journal?: (Omit<Result, 'score'> & { score?: number })[];
    detail?: Record<number, Result>;
    display?: Record<number, FrozenCell>;
}

export function usesLegacyPaperLock(tdoc: Tdoc) {
    return !tdoc.setConfig && tdoc.participationMode !== 'team' && ['oi', 'ioi', 'exam'].includes(tdoc.rule);
}

/** Verify the stored frozen view before replaying the personal journal for the teacher. */
export function replayFrozenScores(
    tdoc: Tdoc, rule: ContestRule, status: FrozenPaperStatus, attempts: readonly RecordFact[] = [],
): Required<Pick<FrozenPaperStatus, 'score' | 'detail' | 'display'>> & { journal: Result[] } {
    const invalid = (reason: string, pid?: number) => {
        logger.warn('domain=%s tid=%s uid=%d pid=%s stage=unfreeze reason=%s', tdoc.domainId, tdoc.docId, status.uid, pid, reason);
        if (pid !== undefined) {
            return new ValidationError('journal', null, localizedErrorText`用户 ${status.uid} 的题目 ${pid} 提交日志缺失或冲突，无法核实封榜后的成绩。`);
        }
        return new ValidationError('journal', null, localizedErrorText`用户 ${status.uid} 的提交日志缺失或冲突，无法核实封榜后的成绩。`);
    };
    if (status.journal !== undefined && !Array.isArray(status.journal)) throw invalid('invalid_journal');
    if ((status.detail !== undefined && !isPlainObject(status.detail)) || (status.display !== undefined && !isPlainObject(status.display))) {
        throw invalid('invalid_snapshot');
    }
    if (status.examJournalAfter !== undefined && !(status.examJournalAfter instanceof ObjectId)) throw invalid('invalid_floor');
    const records = new Map(attempts.map((item) => [item._id.toHexString(), item]));
    const entries = new Map<string, Result>();
    for (const item of status.journal ?? []) {
        if (!(item?.rid instanceof ObjectId) || !Number.isSafeInteger(item.pid) || !Number.isSafeInteger(item.status)
            || STATUS[item.status] === undefined) throw invalid('invalid_entry', item?.pid);
        const { pid, rid, score, setAcceptedAt } = item;
        if (!examStatusAcceptsJournalRid(status, rid) || item.status === STATUS.STATUS_CANCELED) continue;
        const key = rid.toHexString();
        const fact = records.get(key);
        if (tdoc.rule === 'exam' && pid === 0 && item.status === STATUS.STATUS_WAITING && isExamJournalPendingStatus(fact?.status)) continue;
        if (!tdoc.pids.includes(pid) || entries.has(key) || !Number.isFinite(score)
            || (setAcceptedAt !== undefined && (!(setAcceptedAt instanceof Date) || !Number.isFinite(+setAcceptedAt)))) {
            throw invalid('invalid_score_entry', pid);
        }
        if (fact) {
            const pending = isExamJournalPendingStatus(fact.status) && isExamJournalPendingStatus(item.status);
            if (fact.pid !== pid || (setAcceptedAt && fact.setAcceptedAt && +setAcceptedAt !== +fact.setAcceptedAt)
                || (!pending && (fact.status !== item.status || fact.score !== score))) throw invalid('record_conflict', pid);
        }
        entries.set(key, { pid, rid, status: item.status, score, setAcceptedAt });
    }
    // A newly queued submission may not have reached the journal yet.
    for (const fact of attempts) {
        if (!isExamJournalPendingStatus(fact.status) && !entries.has(fact._id.toHexString())) throw invalid('record_without_journal', fact.pid);
    }
    const ordered = sortContestJournal([...entries.values()], 'individual');
    const frozen = rule.stat(tdoc, ordered);
    for (const [key, display] of Object.entries(status.display ?? {})) {
        const pid = Number(key);
        const entry: FrozenCell | undefined = frozen.display[pid];
        if (!isPlainObject(display) || (display.npending !== undefined && display.npending !== (entry?.npending ?? 0))) {
            throw invalid('frozen_count_conflict', pid);
        }
        if ((display.rid !== undefined && !entry?.rid?.equals(display.rid))
            || (display.score !== undefined && display.score !== entry?.score)
            || (display.status !== undefined && display.status !== entry?.status)) throw invalid('frozen_display_conflict', pid);
    }
    for (const [key, detail] of Object.entries(status.detail ?? {})) {
        const entry: Result | undefined = frozen.detail[key];
        if (!entry || detail?.pid !== entry.pid || !entry.rid.equals(detail.rid)
            || entry.status !== detail.status || entry.score !== detail.score) throw invalid('frozen_detail_conflict', Number(key));
    }
    if (status.score !== undefined && status.score !== frozen.score) throw invalid('frozen_total_conflict');
    // Ignored entries can appear in historical pending counts, but have no official grade.
    const journal = ordered.filter((item) => item.status !== STATUS.STATUS_IGNORED);
    const { score, detail, display } = rule.stat({ ...tdoc, unlocked: true }, journal);
    return { journal, score, detail, display };
}
