import { ObjectId } from 'mongodb';
import { localizedErrorText, NotFoundError, ValidationError } from '../error';
import * as OplogModel from '../model/oplog';
import type { Handler } from '../service/server';
import { assertCourseExamWatchGate } from './course-exam-gate';
import { startLegacyClock } from './legacy-paper-start';
import * as contestModel from '../model/contest';
import user from '../model/user';

export async function confirmVigilContestAttendance(
    handler: Handler, domainId: string, contestId: string, uid: number, autoAttended: boolean,
): Promise<void> {
    const invalidateLockoutCache = (global as any).Hydro?.model?.vigilguard?.invalidateLockoutCache;
    if (typeof invalidateLockoutCache !== 'function') {
        throw new TypeError('Vigil lockout cache invalidation service is unavailable after confirmed attendance.');
    }
    await invalidateLockoutCache(domainId, uid);
    if (autoAttended) {
        await OplogModel.log(handler as any, 'vigilguard.auto_attend', {
            contestId, uid, lockoutCacheKey: `${domainId}:${uid}`,
        });
    }
}

export async function ensureVigilContestParticipation(handler: Handler, domainId: string, contestId: string | undefined, uid: number): Promise<void> {
    if (!contestId || !ObjectId.isValid(contestId)) throw new ValidationError('contestId');
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new ValidationError('uid');
    const tid = new ObjectId(contestId);
    const tdoc = await contestModel.get(domainId, tid);
    if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`, contestId);
    contestModel.requirePublishedForStudent(tdoc, false);

    const actor = await user.getById(domainId, uid);
    if (!actor) throw new ValidationError('uid');
    await assertCourseExamWatchGate({ domainId, user: actor, contest: tdoc });

    let tsdoc = await contestModel.getStatus(domainId, tid, uid);
    let autoAttended = false;
    if (!tsdoc?.attend && !contestModel.isDone(tdoc, tsdoc)) {
        try {
            await contestModel.attend(domainId, tid, uid, { subscribe: 1 });
        } catch (error) {
            tsdoc = await contestModel.getStatus(domainId, tid, uid);
            if (!tsdoc?.attend) throw error;
        }
        tsdoc = await contestModel.getStatus(domainId, tid, uid);
        if (!tsdoc?.attend) throw new Error(`Vigil auto-attend did not persist for contest ${contestId} and user ${uid}.`);
        autoAttended = true;
    }
    if (tsdoc?.attend) {
        await confirmVigilContestAttendance(handler, domainId, contestId, uid, autoAttended);
    }
    if (!tdoc.setConfig && tsdoc?.attend && !tsdoc.startAt && tdoc.rule !== 'exam' && contestModel.isOngoing(tdoc, tsdoc)) {
        await startLegacyClock(domainId, tdoc, uid, contestModel.setStatus);
    }
}
