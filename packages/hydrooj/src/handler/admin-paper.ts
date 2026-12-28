/**
 * Admin endpoints for paper / exam contest moderation.
 *
 *   POST /api/admin/paper/:tid/force-unlock/:pid
 *     Drops the lock-on-begin invariant for one problem inside one contest,
 *     allowing edits. Triggers a rejudge of every record for this problem
 *     within this contest's window (and any other locking exam contests).
 *
 *   POST /api/admin/paper/:tid/force-submit/:uid
 *     Privileged "force this student to submit now" — internally same path
 *     as VigilForceFinalizeHandler but driven by an OJ admin (no Vigil
 *     session required).
 */
import { ObjectId } from 'mongodb';
import { localizedErrorText, Context, Handler, NotFoundError, OplogModel, param, PRIV, Types, ValidationError } from 'hydrooj';
import { filterRejudgeRecords, type RejudgeRecordCandidate } from '../lib/rejudge-eligibility';
import { Logger } from '../logger';
import { STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import record from '../model/record';
import { finalizePaperForUser } from './paper';

const logger = new Logger('handler/admin-paper');

class AdminPaperHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }
}

export class ForceUnlockHandler extends AdminPaperHandler {
    @param('tid', Types.ObjectId)
    @param('pid', Types.UnsignedInt)
    @param('confirm', Types.String, true)
    async post({ domainId }: { domainId: string }, tid: ObjectId, pid: number, confirm?: string) {
        if (confirm !== 'YES') {
            throw new ValidationError(
                'confirm',
                null,
                localizedErrorText`Force-unlock is destructive: it will re-grade existing records. Pass confirm=YES to proceed.`,
            );
        }
        if ([record.RECORD_GENERATE, record.RECORD_PRETEST, record.RECORD_VERIFY].some((sentinel) => sentinel?.equals?.(tid))) {
            throw new ValidationError('tid');
        }

        // Snapshot rejudge candidates for this (tid, pid), excluding canceled,
        // virtual-contest, hack, and manual-grading records before applying
        // locked-round / unbound-set eligibility filtering.
        const candidates = await record
            .getMulti(domainId, {
                contest: tid,
                pid,
                virtualAttemptId: { $exists: false },
                status: { $ne: STATUS.STATUS_CANCELED },
                'files.hack': { $exists: false },
                manualPending: { $ne: true },
                manualGrade: { $exists: false },
            })
            .project<RejudgeRecordCandidate>({ _id: 1, contest: 1, setRoundId: 1 })
            .toArray();
        const { eligible: rdocs, skippedLockedLegacy } = await filterRejudgeRecords(
            domainId,
            candidates,
            { skipEndedContests: false },
        );
        const ids = rdocs.map((rdoc) => rdoc._id);
        await OplogModel.log(this, 'paper.force_unlock_snapshot', {
            tid,
            pid,
            recordCount: candidates.length,
            eligibleCount: ids.length,
            skippedLockedLegacy,
        });

        if (ids.length) {
            const priority = await record.submissionPriority(this.user._id, -10000 - ids.length * 5 - 50);
            try {
                await record.reset(domainId, ids, true);
            } catch (error) {
                logger.error(
                    'Force-unlock record reset failed domain=%s tid=%s pid=%d actor=%d count=%d error=%o',
                    domainId,
                    tid.toHexString(),
                    pid,
                    this.user._id,
                    ids.length,
                    error,
                );
                throw error;
            }
            try {
                const queued = await record.judge(domainId, ids, priority, { detail: false }, { rejudge: true });
                const queuedCount = queued ? Object.keys(queued).length : 0;
                if (queuedCount !== ids.length) {
                    throw new Error(`Force-unlock rejudge enqueue incomplete: expected ${ids.length}, queued ${queuedCount}`);
                }
            } catch (error) {
                logger.error(
                    'Force-unlock record.judge enqueue failed after reset domain=%s tid=%s pid=%d actor=%d count=%d error=%o',
                    domainId,
                    tid.toHexString(),
                    pid,
                    this.user._id,
                    ids.length,
                    error,
                );
                throw error;
            }
        }

        await OplogModel.log(this, 'paper.force_unlock', {
            tid,
            pid,
            rejudgedCount: ids.length,
            skippedLockedLegacy,
        });
        this.response.body = {
            ok: true,
            rejudgedCount: ids.length,
            ...(skippedLockedLegacy > 0 ? { skippedLockedLegacy } : {}),
            note: 'Edit the problem now; records will reflect new grading after rejudge completes.',
        };
    }
}

class ForceSubmitHandler extends AdminPaperHandler {
    @param('tid', Types.ObjectId)
    @param('uid', Types.Int)
    async post({ domainId }: { domainId: string }, tid: ObjectId, uid: number) {
        const requestedAt = new Date();
        const tdoc = await contest.get(domainId, tid);
        if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
        // 复用 finalize 主路径（PLAN P3.2）：此前这里是它的复制品，且
        // config 用 `typeof === 'object'` 老判断（对字符串 config 恒 false，
        // objective/structured-code 分流失效）。finalizePaperForUser 已统一
        // raw+parse、附带 objective draft 判分与 contest.updateStatus。
        const rids = await finalizePaperForUser(domainId, tid, uid, {
            tdoc,
            requestedAt,
            closeReason: 'admin_force_hand_in',
            source: 'admin_paper_force_submit',
            meta: { proctorForced: true, forcedBy: this.user._id },
        });
        await OplogModel.log(this, 'paper.force_submit', { tid, uid, count: rids.length });
        this.response.body = { ok: true, rids, count: rids.length };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('admin_paper_force_unlock', '/api/admin/paper/:tid/force-unlock/:pid', ForceUnlockHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_paper_force_submit', '/api/admin/paper/:tid/force-submit/:uid', ForceSubmitHandler, PRIV.PRIV_EDIT_SYSTEM);
}
