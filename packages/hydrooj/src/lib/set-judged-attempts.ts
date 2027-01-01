import { ObjectId } from 'mongodb';
import { codeScoreBreakdown, isRecord, STATUS, type CodeAttempt, type OfficialAnswer, type SetPaperPoints } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';

const pending = new Set<number>([
    STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED,
]);
const excluded = new Set<number>([STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED]);

export function isJudgedSetStatus(status: number): boolean {
    return !pending.has(status) && !excluded.has(status);
}

function date(value: unknown): value is Date {
    return value instanceof Date && Number.isFinite(value.getTime());
}

export function setRecordAcceptedAt(rid: unknown, value: unknown): Date {
    if (!(rid instanceof ObjectId)) throw new TypeError('set_record_invalid');
    const acceptedAt = value === undefined ? rid.getTimestamp() : value;
    if (!date(acceptedAt)) throw new TypeError('set_record_accepted_at_invalid');
    return acceptedAt;
}

interface Receipt {
    _id: ObjectId;
    setAcceptedAt?: Date;
}

export function compareAccepted(a: Receipt, b: Receipt) {
    return +setRecordAcceptedAt(a._id, a.setAcceptedAt) - +setRecordAcceptedAt(b._id, b.setAcceptedAt)
        || a._id.toHexString().localeCompare(b._id.toHexString());
}

/** An ObjectId supplies only a second. An exact receipt in that second cannot order the two submissions. */
export function overlapsAcceptance(a: Receipt, b: Receipt) {
    if ((a.setAcceptedAt === undefined) === (b.setAcceptedAt === undefined)) return false;
    return Math.floor(+setRecordAcceptedAt(a._id, a.setAcceptedAt) / 1000)
        === Math.floor(+setRecordAcceptedAt(b._id, b.setAcceptedAt) / 1000);
}

type JournalReceipt = (Receipt & { pid: number }) | Pick<CodeAttempt, 'acceptedAt' | 'recordId' | 'pid'>;

/** Legacy contests sorted by submission time, preserving journal order within each second. */
export function legacyJournalOrder(journal?: readonly { rid: ObjectId }[], repeated: 'reject' | 'first' = 'reject') {
    const position = new Map<string, number>();
    for (const [index, { rid }] of (journal ?? []).entries()) {
        const key = rid.toHexString();
        if (!position.has(key)) position.set(key, index);
        else if (repeated === 'reject') position.set(key, -1);
    }
    const time = (row: JournalReceipt) => '_id' in row ? setRecordAcceptedAt(row._id, row.setAcceptedAt) : row.acceptedAt;
    const index = (row: JournalReceipt) => position.get('_id' in row ? row._id.toHexString() : row.recordId);
    return (left: JournalReceipt, right: JournalReceipt) => {
        const delta = +time(left) - +time(right);
        if (delta) return delta;
        const a = index(left);
        const b = index(right);
        if (a === undefined || b === undefined || a < 0 || b < 0) {
            throw new ValidationError('journal', null, localizedErrorText`题目 ${left.pid} 无法核实同秒提交的原始顺序，无法生成完整答卷。`);
        }
        return a - b;
    };
}

export function legacyCodeScoreBreakdown(
    settings: Parameters<typeof codeScoreBreakdown>[0],
    attempts: readonly CodeAttempt[],
    journal?: readonly { rid: ObjectId }[],
    pointEntry?: Parameters<typeof codeScoreBreakdown>[3],
) {
    return codeScoreBreakdown(settings, attempts, journal ? legacyJournalOrder(journal, 'first') : undefined, pointEntry);
}

/** Judge completion controls eligibility; the accepted submission controls ordering and lateness. */
export function judgedSetAttempts(rows: readonly unknown[]): CodeAttempt[] {
    const attempts: CodeAttempt[] = [];
    for (const row of rows) {
        if (!isRecord(row)) throw new TypeError('set_record_invalid');
        if (row.setAnswerVersion !== undefined) continue;
        if (typeof row.status !== 'number' || !Number.isInteger(row.status)) throw new TypeError('set_record_status_invalid');
        if (!isJudgedSetStatus(row.status) || row.judgeAt == null) continue;
        if (!date(row.judgeAt) || !(row._id instanceof ObjectId)) throw new TypeError('set_record_invalid');
        if (typeof row.pid !== 'number' || !Number.isSafeInteger(row.pid) || row.pid <= 0) throw new TypeError('set_record_pid_invalid');
        const acceptedAt = setRecordAcceptedAt(row._id, row.setAcceptedAt);
        if (typeof row.score !== 'number' || !Number.isFinite(row.score)) throw new TypeError('set_record_score_invalid');
        const judgeMaxScore = typeof row.judgeMaxScore === 'number' && Number.isFinite(row.judgeMaxScore) && row.judgeMaxScore > 0
            ? row.judgeMaxScore
            : undefined;
        const subtasks: Record<string, { score: number; maxScore?: number; status: number }> = {};
        if (row.subtasks != null) {
            if (!isRecord(row.subtasks)) throw new TypeError('set_record_subtasks_invalid');
            for (const [key, subtask] of Object.entries(row.subtasks)) {
                if (!isRecord(subtask) || typeof subtask.score !== 'number' || !Number.isFinite(subtask.score)
                    || typeof subtask.status !== 'number' || !Number.isInteger(subtask.status)) {
                    throw new TypeError('set_record_subtasks_invalid');
                }
                const entry: { score: number; maxScore?: number; status: number } = { score: subtask.score, status: subtask.status };
                if (typeof subtask.maxScore === 'number' && Number.isFinite(subtask.maxScore) && subtask.maxScore >= 0) {
                    entry.maxScore = subtask.maxScore;
                }
                subtasks[key] = entry;
            }
        }
        const attempt: CodeAttempt = {
            pid: row.pid, acceptedAt, score: row.score,
            ...(judgeMaxScore !== undefined ? { judgeMaxScore } : {}),
            status: row.status,
            recordId: row._id.toHexString(), ...(row.subtasks == null ? {} : { subtasks }),
        };
        const order = row.setLegacyAcmOrder;
        if (order !== undefined) {
            if (typeof order !== 'number' || !Number.isSafeInteger(order) || order < 0) throw new TypeError('set_record_legacy_acm_order_invalid');
            attempt.legacyAcmOrder = order;
        }
        attempts.push(attempt);
    }
    return attempts;
}

export function hasPendingSetAttempts(rows: readonly unknown[], answers: readonly Pick<OfficialAnswer, 'rid' | 'version'>[] = [], points?: SetPaperPoints): boolean {
    return rows.some((row) => {
        if (!isRecord(row) || typeof row.status !== 'number' || !pending.has(row.status)) return false;
        if (typeof row.pid === 'number' && points?.[row.pid]?.excluded) return false;
        if (row.setAnswerVersion === undefined) return true;
        const rid = row._id instanceof ObjectId ? row._id.toHexString() : null;
        return rid !== null && answers.some((answer) => answer.rid === rid
            && answer.version === row.setAnswerVersion);
    });
}

/** The grading Record survives interruptions between its CAS and the answer projection. */
export function answersWithManualGrades<T extends Pick<OfficialAnswer, 'pid' | 'version' | 'rid' | 'rawScore' | 'judgeMaxScore' | 'status'>>(
    saved: readonly T[], records: readonly unknown[],
): T[] {
    const byRid = new Map<string, Record<string, unknown>>();
    for (const row of records) if (isRecord(row) && row._id instanceof ObjectId) byRid.set(row._id.toHexString(), row);
    return saved.map((answer) => {
        if (!answer.rid) return answer;
        const row = byRid.get(answer.rid);
        if (!row || row.setAnswerVersion !== answer.version || row.pid !== answer.pid) throw new Error('set_answer_record_mismatch');
        if (typeof row.status !== 'number' || !Number.isInteger(row.status)) throw new TypeError('set_answer_grade_invalid');
        if (pending.has(row.status)) return answer;
        if (!date(row.judgeAt) || typeof row.score !== 'number' || !Number.isFinite(row.score)
            || row.score < 0 || (row.manualGrade != null && row.score > 100)) throw new TypeError('set_answer_grade_invalid');
        const judgeMaxScore = typeof row.judgeMaxScore === 'number' && Number.isFinite(row.judgeMaxScore) && row.judgeMaxScore > 0
            ? row.judgeMaxScore
            : undefined;
        return { ...answer, rawScore: row.score, status: row.status, ...(judgeMaxScore !== undefined ? { judgeMaxScore } : {}) };
    });
}
