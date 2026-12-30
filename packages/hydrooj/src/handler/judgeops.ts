/**
 * Judge Ops — service-token-gated (channel `judge`) evaluation-queue monitor,
 * stuck-record detection, and batch rejudge. Powers the desktop "评测救火台"
 * (ecosystems/KryptonTagger). Auth is a per-worker service token on channel
 * `judge` (NOT a Hydro login), same mechanism as the `tagger` channel.
 *
 * Blast radius: read-only queue/stuck queries + a rejudge that mirrors the
 * built-in `postRejudge` (reset + low-priority re-enqueue) and is gated by
 * PERM_REJUDGE_PROBLEM. It NEVER deletes records or mutates problems/testdata.
 *
 * Endpoints (all require X-Service-Token, channel `judge`, fixed domain):
 *   GET  /api/judge/queue   → { domainId, pending:{...}, totalPending, oldestPendingAgeSec, pulse:{...} }
 *   GET  /api/judge/stuck   → { domainId, thresholdMin, records:[{rid,pid,uid,status,lang,ageSec}] }
 *   POST /api/judge/rejudge { rids?|pid?|uid?|status?|stuckOnly?, dryRun? } → { count, dryRun }
 */
import { ObjectId } from 'mongodb';
import { Context, Handler, OplogModel, param, Types } from 'hydrooj';
import { requireAuthToken } from '../lib/auth-token';
import { filterRejudgeRecords, type RejudgeRecordCandidate } from '../lib/rejudge-eligibility';
import { PERM, STATUS } from '../model/builtin';
import record from '../model/record';
import system from '../model/system';

const CHANNEL = 'judge';
/**
 * 真·排队等待判题的 WAITING 过滤（Rev.12）：含主观题的记录判完后停在
 * STATUS_WAITING「待人工评分」，但它已判完（judgeAt 非空）——不属于判题
 * 队列，更不能进 stuck 清单（否则管理员按"卡死"批量重判会冲掉人工分）。
 * 真排队记录的 judgeAt 为 null/缺失（record.add 不设、record.reset 置 null）。
 */
const QUEUED_WAITING = { status: STATUS.STATUS_WAITING, judgeAt: null, manualPending: { $ne: true } };
const PENDING_STATUSES = [
    STATUS.STATUS_WAITING,
    STATUS.STATUS_JUDGING,
    STATUS.STATUS_COMPILING,
    STATUS.STATUS_FETCHED,
];
const PENDING_QUERY = {
    status: { $in: PENDING_STATUSES },
    manualPending: { $ne: true },
    $or: [{ status: { $in: [STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED] } }, QUEUED_WAITING],
};

function baseRejudgeExclusions(): Record<string, any> {
    return {
        contest: { $nin: [record.RECORD_GENERATE, record.RECORD_PRETEST, record.RECORD_VERIFY] },
        virtualAttemptId: { $exists: false },
        status: { $ne: STATUS.STATUS_CANCELED },
        'files.hack': { $exists: false },
        manualPending: { $ne: true },
        manualGrade: { $exists: false },
    };
}
/** A pending record older than this (minutes) is considered stuck. */
const STUCK_MIN = 10;
/** Safety cap on one rejudge batch. */
const MAX_REJUDGE = 5000;
/** Stuck list page size. */
const STUCK_LIMIT = 200;

function judgeDomain(): string {
    const d = system.get(`serviceToken.${CHANNEL}.domain`);
    return typeof d === 'string' && d ? d : 'system';
}

/**
 * ObjectId whose embedded timestamp is `minutesAgo` in the past (zero low bytes),
 * for `_id < cutoff` "submitted before" comparisons.
 */
function cutoffOid(minutesAgo: number): ObjectId {
    return ObjectId.createFromTime(Math.floor(Date.now() / 1000) - minutesAgo * 60);
}

function ageSec(oid: ObjectId): number {
    return Math.max(0, Math.round((Date.now() - oid.getTimestamp().getTime()) / 1000));
}

class JudgeApiHandler extends Handler {
    noCheckPermView = true;
    workerLabel = 'unknown';

    async prepare() {
        await requireAuthToken(this, CHANNEL);
        this.workerLabel = this.user.uname || `uid:${this.user._id}`;
    }
}

// ─── GET /api/judge/queue ────────────────────────────────────────────────────

export class JudgeQueueHandler extends JudgeApiHandler {
    async get() {
        this.checkPerm(PERM.PERM_REJUDGE_PROBLEM);
        const domainId = judgeDomain();
        const [pendingRows, d5min, d1h, day] = await Promise.all([
            record.coll
                .aggregate<{ _id: number; count: number; oldestId: ObjectId }>([
                    { $match: { domainId, ...PENDING_QUERY } },
                    {
                        $group: {
                            _id: '$status',
                            count: { $sum: 1 },
                            oldestId: { $min: '$_id' },
                        },
                    },
                ])
                .toArray(),
            record.count(domainId, { _id: { $gte: cutoffOid(5) } }),
            record.count(domainId, { _id: { $gte: cutoffOid(60) } }),
            record.count(domainId, { _id: { $gte: cutoffOid(24 * 60) } }),
        ]);
        let waiting = 0;
        let judging = 0;
        let compiling = 0;
        let fetched = 0;
        let oldestId: ObjectId | null = null;
        for (const row of pendingRows) {
            if (row._id === STATUS.STATUS_WAITING) waiting = row.count;
            else if (row._id === STATUS.STATUS_JUDGING) judging = row.count;
            else if (row._id === STATUS.STATUS_COMPILING) compiling = row.count;
            else if (row._id === STATUS.STATUS_FETCHED) fetched = row.count;
            if (row.oldestId && (!oldestId || row.oldestId.toHexString() < oldestId.toHexString())) {
                oldestId = row.oldestId;
            }
        }
        const totalPending = waiting + judging + compiling + fetched;
        this.response.body = {
            domainId,
            pending: { waiting, judging, compiling, fetched },
            totalPending,
            oldestPendingAgeSec: oldestId ? ageSec(oldestId) : 0,
            pulse: { d5min, d1h, day },
        };
    }
}

// ─── GET /api/judge/stuck ────────────────────────────────────────────────────

export class JudgeStuckHandler extends JudgeApiHandler {
    async get() {
        this.checkPerm(PERM.PERM_REJUDGE_PROBLEM);
        const domainId = judgeDomain();
        const cutoff = cutoffOid(STUCK_MIN);
        const rdocs = await record
            .getMulti(domainId, {
                ...baseRejudgeExclusions(),
                ...PENDING_QUERY,
                _id: { $lt: cutoff },
            })
            .project({ _id: 1, pid: 1, uid: 1, status: 1, lang: 1 })
            .sort({ _id: 1 })
            .limit(STUCK_LIMIT)
            .toArray();
        this.response.body = {
            domainId,
            thresholdMin: STUCK_MIN,
            records: rdocs.map((r) => ({
                rid: r._id.toHexString(),
                pid: r.pid,
                uid: r.uid,
                status: r.status,
                lang: (r as any).lang || '',
                ageSec: ageSec(r._id),
            })),
        };
    }
}

// ─── POST /api/judge/rejudge ─────────────────────────────────────────────────

export class JudgeRejudgeHandler extends JudgeApiHandler {
    @param('rids', Types.Any, true)
    @param('pid', Types.Int, true)
    @param('uid', Types.Int, true)
    @param('status', Types.Int, true)
    @param('stuckOnly', Types.Boolean, true)
    @param('dryRun', Types.Boolean, true)
    async post(_args: any, rids: any, pid: number, uid: number, status: number, stuckOnly: boolean, dryRun: boolean) {
        this.checkPerm(PERM.PERM_REJUDGE_PROBLEM);
        const domainId = judgeDomain();

        // Build the selector. At least one narrowing selector is REQUIRED so a
        // misfired request can never rejudge the whole library.
        const baseExclusions = baseRejudgeExclusions();
        const selector: Record<string, any> = {};
        let hasSelector = false;
        if (Array.isArray(rids) && rids.length) {
            const oids: ObjectId[] = [];
            for (const r of rids) {
                if (ObjectId.isValid(String(r))) oids.push(new ObjectId(String(r)));
            }
            if (!oids.length) {
                this.response.status = 400;
                this.response.body = { error: 'no_valid_rids' };
                return;
            }
            selector._id = { $in: oids };
            hasSelector = true;
        }
        if (Number.isSafeInteger(pid)) {
            selector.pid = pid;
            hasSelector = true;
        }
        if (Number.isSafeInteger(uid)) {
            selector.uid = uid;
            hasSelector = true;
        }
        if (Number.isSafeInteger(status)) {
            if (status === STATUS.STATUS_CANCELED) {
                this.response.status = 400;
                this.response.body = { error: 'canceled_status_not_rejudgeable' };
                return;
            }
            selector.status = status;
            hasSelector = true;
        }
        if (stuckOnly === true) {
            // 与 stuck 清单同口径：已判完的「待人工评分」记录（WAITING 且
            // judgeAt 非空）绝不进批量重判，否则人工分被冲掉（Rev.12）。
            selector.status = { $in: PENDING_STATUSES };
            selector.$or = PENDING_QUERY.$or;
            selector._id = { ...(selector._id || {}), $lt: cutoffOid(STUCK_MIN) };
            hasSelector = true;
        }
        if (!hasSelector) {
            this.response.status = 400;
            this.response.body = { error: 'selector_required' };
            return;
        }

        const query = { $and: [baseExclusions, selector] };

        const candidates = await record
            .getMulti(domainId, query)
            .project<RejudgeRecordCandidate>({ _id: 1, contest: 1, setRoundId: 1 })
            .limit(MAX_REJUDGE)
            .toArray();
        // execute caps at MAX_REJUDGE; tell the client if more matched so it can
        // re-run for the remainder instead of assuming everything was rejudged.
        const capped = candidates.length >= MAX_REJUDGE;
        const { eligible: rdocs, skippedLockedLegacy } = candidates.length
            ? await filterRejudgeRecords(domainId, candidates, { skipEndedContests: false })
            : { eligible: [] as RejudgeRecordCandidate[], skippedLockedLegacy: 0 };

        if (dryRun === true) {
            this.response.body = {
                dryRun: true,
                count: rdocs.length,
                capped,
                matched: capped ? await record.count(domainId, query) : candidates.length,
                ...(skippedLockedLegacy > 0 ? { skippedLockedLegacy } : {}),
            };
            return;
        }

        if (!candidates.length) {
            this.response.body = { dryRun: false, count: 0, capped: false, matched: 0 };
            return;
        }
        const ids = rdocs.map((r) => r._id);
        // Low priority so a big rejudge never crowds out live submissions.
        if (rdocs.length) {
            const priority = await record.submissionPriority(this.user._id, -10000 - rdocs.length * 5 - 50);
            await record.reset(domainId, ids, true);
            await Promise.all([
                record.judge(
                    domainId,
                    rdocs.filter((i) => i.contest).map((i) => i._id),
                    priority,
                    { detail: false },
                    { rejudge: true },
                ),
                record.judge(
                    domainId,
                    rdocs.filter((i) => !i.contest).map((i) => i._id),
                    priority,
                    {},
                    { rejudge: true },
                ),
            ]);
        }
        await OplogModel.log(this as any, 'judge.rejudge', {
            worker: this.workerLabel,
            domainId,
            count: ids.length,
            skippedLockedLegacy,
            stuckOnly: stuckOnly === true,
        });
        this.response.body = {
            dryRun: false,
            count: ids.length,
            capped,
            matched: capped ? await record.count(domainId, query) : candidates.length,
            ...(skippedLockedLegacy > 0 ? { skippedLockedLegacy } : {}),
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('judge_queue', '/api/judge/queue', JudgeQueueHandler);
    ctx.Route('judge_stuck', '/api/judge/stuck', JudgeStuckHandler);
    ctx.Route('judge_rejudge', '/api/judge/rejudge', JudgeRejudgeHandler);
}
