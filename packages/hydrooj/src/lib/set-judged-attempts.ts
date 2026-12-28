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

/** Legacy contests sorted the journal by ObjectId timestamp, preserving insertion order within each second. */
export function legacyCodeScoreBreakdown(
    settings: Parameters<typeof codeScoreBreakdown>[0], attempts: readonly CodeAttempt[], journal?: readonly { rid: ObjectId }[],
) {
    if (!journal) return codeScoreBreakdown(settings, attempts);
    const position = new Map<string, number>();
    for (const [index, { rid }] of journal.entries()) {
        const key = rid.toHexString();
        if (!position.has(key)) position.set(key, index);
    }
    return codeScoreBreakdown(settings, attempts, (left, right) => {
        const delta = left.acceptedAt.getTime() - right.acceptedAt.getTime();
        if (delta) return delta;
        const a = position.get(left.recordId);
        const b = position.get(right.recordId);
        if (a === undefined || b === undefined) {
            throw new ValidationError('journal', null, localizedErrorText`题目 ${left.pid} 缺少同秒提交的原始计分顺序，无法生成完整答卷。`);
        }
        return a - b;
    });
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
        const subtasks: Record<string, { score: number; status: number }> = {};
        if (row.subtasks != null) {
            if (!isRecord(row.subtasks)) throw new TypeError('set_record_subtasks_invalid');
            for (const [key, subtask] of Object.entries(row.subtasks)) {
                if (!isRecord(subtask) || typeof subtask.score !== 'number' || !Number.isFinite(subtask.score)
                    || typeof subtask.status !== 'number' || !Number.isInteger(subtask.status)) {
                    throw new TypeError('set_record_subtasks_invalid');
                }
                subtasks[key] = { score: subtask.score, status: subtask.status };
            }
        }
        attempts.push({
            pid: row.pid, acceptedAt, score: row.score, status: row.status,
            recordId: row._id.toHexString(), ...(row.subtasks == null ? {} : { subtasks }),
        });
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
export function answersWithManualGrades<T extends Pick<OfficialAnswer, 'pid' | 'version' | 'rid' | 'rawScore' | 'status'>>(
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
        return { ...answer, rawScore: row.score, status: row.status };
    });
}
