import { ObjectId, type Document } from 'mongodb';
import { formalSetEnd, type SetLatePolicy } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import { storedSetConfigOrNull } from './set-publication';

export interface RejudgeRecordCandidate {
    _id: ObjectId;
    contest?: ObjectId | null;
    setRoundId?: ObjectId | null;
}

export interface RejudgeContestInfo {
    docId: ObjectId;
    rule?: string;
    endAt?: Date | null;
    setConfig?: unknown;
    legacyDeadline?: { late?: SetLatePolicy } | null;
}

export interface RejudgeRoundInfo {
    _id: ObjectId;
    legacy?: { scoreLocked?: boolean };
}

export interface RejudgeFilterDeps {
    loadContests(domainId: string, tids: ObjectId[]): Promise<Map<string, RejudgeContestInfo>>;
    loadRounds(domainId: string, roundIds: ObjectId[]): Promise<Map<string, RejudgeRoundInfo>>;
}

export interface RejudgeFilterResult<T extends RejudgeRecordCandidate> {
    eligible: T[];
    skippedEndedContest: number;
    skippedLockedLegacy: number;
}

function loadDb() {
    return (require('../service/db') as typeof import('../service/db')).default;
}

function contestKey(id: ObjectId | string): string {
    return id instanceof ObjectId ? id.toHexString() : String(id);
}

function defaultDeps(): RejudgeFilterDeps {
    const db = loadDb();
    return {
        async loadContests(domainId, tids) {
            if (!tids.length) return new Map();
            const rows = await db.collection<Document>('document').find(
                { domainId, docType: 30, docId: { $in: tids } },
                { projection: { docId: 1, rule: 1, endAt: 1, setConfig: 1, legacyDeadline: 1 } },
            ).toArray();
            return new Map(rows.map((row) => [contestKey(row.docId), row as unknown as RejudgeContestInfo]));
        },
        async loadRounds(domainId, roundIds) {
            if (!roundIds.length) return new Map();
            const rows = await db.collection<Document>('contest.rounds').find(
                { domainId, _id: { $in: roundIds } },
                { projection: { _id: 1, legacy: 1 } },
            ).toArray();
            return new Map(rows.map((row) => [contestKey(row._id), row as unknown as RejudgeRoundInfo]));
        },
    };
}

export function effectiveContestEnd(tdoc: RejudgeContestInfo): Date | null {
    if (!(tdoc.endAt instanceof Date) || !Number.isFinite(tdoc.endAt.getTime())) return null;
    const config = storedSetConfigOrNull(tdoc as any);
    if (config) return formalSetEnd(config.settings.late, tdoc.endAt);
    if (tdoc.legacyDeadline?.late) return formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt);
    return tdoc.endAt;
}

export function isContestRecordLocked(
    tdoc: RejudgeContestInfo | undefined,
    round: RejudgeRoundInfo | undefined,
    rdoc: RejudgeRecordCandidate,
): boolean {
    if (!rdoc.contest) return false;
    if (!tdoc) return true;
    if (round?.legacy?.scoreLocked === true) return true;
    if (storedSetConfigOrNull(tdoc as any) !== null) {
        if (!rdoc.setRoundId) return true;
        if (!round) return true;
    }
    return false;
}

/**
 * Filter candidate records before resetting/rejudging.
 * Always skips locked legacy rounds and unbound records inside migrated problem sets
 * (whose judge callback cannot legally project scores). When `skipEndedContests` is
 * true (whole-problem rejudge), also skips records belonging to ended contests/sets
 * so rescaling or updating bank testdata never silently rewrites historical scoreboards.
 */
export async function filterRejudgeRecords<T extends RejudgeRecordCandidate>(
    domainId: string,
    rdocs: readonly T[],
    options: { skipEndedContests: boolean; now?: Date },
    deps: RejudgeFilterDeps = defaultDeps(),
): Promise<RejudgeFilterResult<T>> {
    const contestIds = new Map<string, ObjectId>();
    const roundIds = new Map<string, ObjectId>();
    for (const rdoc of rdocs) {
        if (rdoc.contest) contestIds.set(contestKey(rdoc.contest), rdoc.contest);
        if (rdoc.setRoundId) roundIds.set(contestKey(rdoc.setRoundId), rdoc.setRoundId);
    }
    if (!contestIds.size) {
        return { eligible: [...rdocs], skippedEndedContest: 0, skippedLockedLegacy: 0 };
    }
    const [contests, rounds] = await Promise.all([
        deps.loadContests(domainId, [...contestIds.values()]),
        deps.loadRounds(domainId, [...roundIds.values()]),
    ]);
    const now = options.now ?? new Date();
    const eligible: T[] = [];
    let skippedEndedContest = 0;
    let skippedLockedLegacy = 0;
    for (const rdoc of rdocs) {
        if (!rdoc.contest) {
            eligible.push(rdoc);
            continue;
        }
        const tdoc = contests.get(contestKey(rdoc.contest));
        const round = rdoc.setRoundId ? rounds.get(contestKey(rdoc.setRoundId)) : undefined;
        if (isContestRecordLocked(tdoc, round, rdoc)) {
            skippedLockedLegacy += 1;
            continue;
        }
        if (options.skipEndedContests && tdoc) {
            const deadline = effectiveContestEnd(tdoc);
            if (deadline && deadline.getTime() <= now.getTime()) {
                skippedEndedContest += 1;
                continue;
            }
        }
        eligible.push(rdoc);
    }
    return { eligible, skippedEndedContest, skippedLockedLegacy };
}

export async function assertSingleRecordRejudgeAllowed(
    domainId: string,
    rdoc: RejudgeRecordCandidate,
    deps: RejudgeFilterDeps = defaultDeps(),
): Promise<void> {
    if (!rdoc.contest) return;
    const result = await filterRejudgeRecords(domainId, [rdoc], { skipEndedContests: false }, deps);
    if (result.skippedLockedLegacy > 0) {
        throw new ValidationError('rid', null, localizedErrorText`该提交属于已锁定的历史轮次，不能直接重测`);
    }
}
