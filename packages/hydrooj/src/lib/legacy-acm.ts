import { ObjectId } from 'mongodb';
import { isRecord, STATUS } from '@hydrooj/common';
import { sortContestJournal } from './contest-scoreboard-live';

interface Submission {
    rid: ObjectId;
    pid: number;
    status: number;
}

type Detail<T> = T & { naccept: number; real: number; penalty: number; time: number; npending?: number };
interface Paper {
    beginAt: Date;
    pids: readonly number[];
}

/** Frozen totals use visible submissions. The last hidden attempt can still replace the stored detail. */
export function scoreLegacyAcm<T extends Submission>(
    paper: Paper, journal: readonly T[], lockAt?: Date | null, submitAfterAccept = false,
) {
    const display: Record<number, Detail<T> | { npending: number; status?: never }> = {};
    const detail: Record<number, Detail<T>> = {};
    let accept = 0;
    let time = 0;
    for (const entry of journal) {
        const { pid, rid, status } = entry;
        if (!paper.pids.includes(pid) || status === STATUS.STATUS_CANCELED) continue;
        if (!submitAfterAccept && display[pid]?.status === STATUS.STATUS_ACCEPTED) continue;
        const wrong = ![STATUS.STATUS_ACCEPTED, STATUS.STATUS_COMPILE_ERROR, STATUS.STATUS_FORMAT_ERROR].includes(status);
        const naccept = (detail[pid]?.naccept ?? 0) + Number(wrong);
        const real = Math.floor((+rid.getTimestamp() - +paper.beginAt) / 1000);
        const penalty = 20 * 60 * naccept;
        detail[pid] = { ...entry, naccept, time: real + penalty, real, penalty };
        if (lockAt && rid.getTimestamp() > lockAt) {
            const visible = display[pid] ??= { npending: 0 };
            visible.npending = (visible.npending ?? 0) + 1;
        } else {
            display[pid] = detail[pid];
        }
    }
    for (const visible of Object.values(display)) {
        if (!('time' in visible) || visible.status !== STATUS.STATUS_ACCEPTED) continue;
        accept++;
        time += visible.time;
    }
    return { accept, time, detail, display };
}

interface StoredScore {
    accept?: unknown;
    time?: unknown;
    detail?: unknown;
    display?: unknown;
}

function matchesScore(stored: StoredScore, replay: ReturnType<typeof scoreLegacyAcm>) {
    if (stored.accept !== replay.accept || stored.time !== replay.time || !isRecord(stored.detail)
        || Object.keys(stored.detail).length !== Object.keys(replay.detail).length) return false;
    for (const [pid, expected] of Object.entries(replay.detail)) {
        const item = stored.detail[pid];
        if (!isRecord(item) || !(item.rid instanceof ObjectId) || !item.rid.equals(expected.rid)
            || item.pid !== expected.pid || item.status !== expected.status
            || item.real !== expected.real || item.penalty !== expected.penalty
            || (item.naccept !== undefined && item.naccept !== expected.naccept)) return false;
    }
    if (stored.display !== undefined) {
        if (!isRecord(stored.display) || Object.keys(stored.display).length !== Object.keys(replay.display).length) return false;
        for (const [pid, visible] of Object.entries(replay.display)) {
            const original = stored.display[pid];
            if (!isRecord(original) || original.npending !== visible.npending) return false;
            if ('rid' in visible && (!(original.rid instanceof ObjectId) || !original.rid.equals(visible.rid)
                || original.status !== visible.status)) return false;
        }
    }
    return true;
}

/** Recover a final score only if the journal reproduces the saved frozen or already revealed result. */
export function replayLegacyAcm(
    paper: Paper, journal: readonly unknown[] | undefined, stored: StoredScore, team: boolean, lockAt: Date, end: Date, cutoff?: Date,
) {
    if (!Array.isArray(journal) || !journal.length || !(lockAt instanceof Date) || !Number.isFinite(+lockAt)) return null;
    const entries: Submission[] = [];
    const seen = new Set<string>();
    for (const entry of journal) {
        if (!isRecord(entry) || !(entry.rid instanceof ObjectId) || typeof entry.pid !== 'number'
            || !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || typeof entry.status !== 'number'
            || !Number.isSafeInteger(entry.status) || STATUS[entry.status] === undefined
            || [STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED].includes(entry.status)) return null;
        const { rid, pid, status } = entry;
        if (seen.has(rid.toHexString()) || rid.getTimestamp() > end) return null;
        seen.add(rid.toHexString());
        entries.push({ rid, pid, status });
    }
    const ordered = sortContestJournal(entries, team ? 'team' : 'individual');
    const official = scoreLegacyAcm(paper, ordered);
    if (!matchesScore(stored, official) && !matchesScore(stored, scoreLegacyAcm(paper, ordered, lockAt))) return null;
    return cutoff ? scoreLegacyAcm(paper, ordered.filter((entry) => entry.rid.getTimestamp() <= cutoff)) : official;
}
