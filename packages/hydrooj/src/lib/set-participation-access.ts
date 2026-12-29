import { formalSetEnd, readStoredSetConfig } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { ContestClientFinishedError, ContestNotFoundError, localizedErrorText, PermissionError, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { PERM } from '../model/builtin';
import * as contest from '../model/contest';
import { assertHomeworkAccess } from '../model/homework-access';
import type { Handler } from '../service/server';
import { decideContainerVisibility } from './container-visibility';
import { assertCourseExamWatchGate } from './course-exam-gate';
import { allowsPostContestView } from './contest-correction';
import { assertSetCapability, isSetManager } from './set-permissions';
import { isActiveTeachCollaboratorForContestDoc } from './teach-permissions';

const logger = new Logger('set-access');

export type ActiveClientSessionState = 'none' | 'bound' | 'unselected' | 'switched';

interface ClientSessionSnapshot {
    active?: unknown;
    expiresAt?: unknown;
    domainId?: unknown;
    uid?: unknown;
    contestId?: ObjectId | null;
}

interface ClientGate {
    clientSessionKeyFromSession(session: unknown): string;
    isValidClientSessionForContest(key: string, domainId: string, tid: ObjectId, uid: number): Promise<boolean>;
    currentClientSession?(key: string): Promise<ClientSessionSnapshot | null>;
}

export function clientSessionMatchesContest(contestId: unknown, tid: ObjectId): boolean {
    if (!contestId || typeof contestId !== 'object') return false;
    const candidate = contestId as { equals?: (other: unknown) => boolean };
    return typeof candidate.equals === 'function' && candidate.equals(tid) === true;
}

export function resolveActiveClientSessionState(
    rawSession: unknown,
    domainId: string,
    uid: number,
    tid: ObjectId,
): ActiveClientSessionState {
    if (!rawSession || typeof rawSession !== 'object') return 'none';
    const doc = rawSession as ClientSessionSnapshot;
    if (doc.active === false) return 'none';
    if (doc.expiresAt instanceof Date && doc.expiresAt.getTime() < Date.now()) return 'none';
    if (doc.domainId === domainId && doc.uid === uid && clientSessionMatchesContest(doc.contestId, tid)) {
        return 'bound';
    }
    return doc.contestId == null ? 'unselected' : 'switched';
}

/** Title-only drafts stay editable; their student workspace needs an explicit time window. */
export function assertSetPreviewWindow(tdoc: Tdoc, manager: boolean) {
    if (!manager || tdoc.setConfig === undefined) return;
    if (readStoredSetConfig(tdoc).publication !== 'draft') return;
    if (tdoc.beginAt == null || tdoc.endAt == null) {
        throw new ValidationError('beginAt', null, localizedErrorText`请先设置开放时间，再预览学生作答页面。`);
    }
}

export async function assertSetAudience(domainId: string, tdoc: Tdoc, user: Handler['user'], purpose: string, audience: 'viewer' | 'participant' = 'viewer') {
    const uid = user._id;
    if (purpose === 'homework') await assertHomeworkAccess(domainId, tdoc, user, audience);
    else {
        if (tdoc.assign?.length && !tdoc.assign.some((group) => user.group.includes(group))) {
            throw new ContestNotFoundError(domainId, tdoc.docId);
        }
        if (!await contest.studentRecordHitsContestScope(domainId, uid, tdoc)) {
            logger.info('round access denied domain=%s tid=%s uid=%d reason=participant_scope', domainId, tdoc.docId, uid);
            throw new ContestNotFoundError(domainId, tdoc.docId);
        }
    }
}

/** Every formal-round route has the same entry checks as the original submission routes. */
export async function assertSetParticipation(handler: Pick<Handler, 'domain' | 'user' | 'session'>, tdoc: Tdoc, writing: boolean, allowClientOnlyView = false, starting = false) {
    const config = readStoredSetConfig(tdoc);
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    if (tdoc.domainId !== domainId) throw new ContestNotFoundError(domainId, tdoc.docId);
    const manager = isSetManager(tdoc, handler.user);
    const activeCollaborator = !manager && await isActiveTeachCollaboratorForContestDoc(domainId, uid, tdoc);
    const staffOrCollaborator = manager || activeCollaborator;
    contest.requirePublishedForStudent(tdoc, staffOrCollaborator);
    if (!writing) assertSetPreviewWindow(tdoc, staffOrCollaborator);
    if (config.publication !== 'published' && (writing || !staffOrCollaborator)) throw new ValidationError('round', null, localizedErrorText`请先发布题目集。`);
    if (writing && staffOrCollaborator) {
        if (activeCollaborator) {
            throw new ValidationError(
                'round',
                null,
                localizedErrorText`你是本场题目集的协作者，不能以正式学生身份报名或作答本场，请使用验题通道试跑。`,
            );
        }
        throw new ValidationError('round', null, localizedErrorText`请使用验题预览，管理者不能在预览中创建正式作答。`);
    }
    const now = new Date();
    const formalEnd = tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime())
        ? formalSetEnd(config.settings.late, tdoc.endAt)
        : null;
    const beforeFormalEnd = formalEnd !== null && now.getTime() < formalEnd.getTime();
    let activeExtendedPromise: Promise<boolean> | undefined;
    const hasActiveExtended = () => {
        if (activeExtendedPromise === undefined) {
            const { hasActiveExtendedRoundForUser } = require('../model/exam-control') as typeof import('../model/exam-control');
            activeExtendedPromise = hasActiveExtendedRoundForUser(tdoc, uid, now);
        }
        return activeExtendedPromise;
    };
    const inActiveWindow = async () => beforeFormalEnd || await hasActiveExtended();
    if (!writing && !staffOrCollaborator && !allowClientOnlyView && !allowsPostContestView(tdoc) && !(await inActiveWindow())) {
        throw new ContestNotFoundError(domainId, tdoc.docId);
    }
    await decideContainerVisibility(domainId, tdoc, handler.user);
    await assertSetCapability(tdoc, handler.user, writing ? starting ? 'view' : 'answer' : 'selfRecords');
    const status = await contest.getStatus(domainId, tdoc.docId, uid);
    const guard = (global.Hydro.model as unknown as { vigilguard?: ClientGate }).vigilguard;
    const sessionKey = guard?.clientSessionKeyFromSession(handler.session) ?? '';
    const rawClientSession = sessionKey && guard?.currentClientSession
        ? await guard.currentClientSession(sessionKey)
        : null;
    const clientSessionState = resolveActiveClientSessionState(rawClientSession, domainId, uid, tdoc.docId);
    const hasActiveClientSession = clientSessionState !== 'none';
    const sessionCanMatchContest = !hasActiveClientSession || clientSessionState === 'bound';
    const needsClientForContest = !staffOrCollaborator && contest.isClientRequired(tdoc) && (writing || await inActiveWindow());
    const hasClient = !!sessionKey && !!guard && sessionCanMatchContest
        && await guard.isValidClientSessionForContest(sessionKey, domainId, tdoc.docId, uid);
    const unmatchedClientSession = !staffOrCollaborator && hasActiveClientSession && !hasClient;
    const requiresBoundClient = needsClientForContest || unmatchedClientSession;
    const perm = config.purpose === 'homework' ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST;
    const clientOnlyView = requiresBoundClient && !hasClient && !writing && allowClientOnlyView;
    if ((!staffOrCollaborator && !handler.user.hasPerm(perm) && !hasClient) || (requiresBoundClient && !hasClient && !clientOnlyView)) {
        const reason = unmatchedClientSession
            ? (clientSessionState === 'unselected' ? 'client_session_unselected' : 'client_session_switched')
            : needsClientForContest
                ? 'client_required'
                : 'attend_permission';
        logger.info('round access denied domain=%s tid=%s uid=%d reason=%s', domainId, tdoc.docId, uid, reason);
        throw new PermissionError(perm);
    }
    if (needsClientForContest && contest.isClientFinished(status)) throw new ContestClientFinishedError();
    if (!staffOrCollaborator) {
        await assertSetAudience(domainId, tdoc, handler.user, config.purpose);
        if (writing && tdoc._code && !status?.attend) {
            throw new ValidationError('attend', null, localizedErrorText`请先在题目集入口使用邀请码参加。`);
        }
    }
    await assertCourseExamWatchGate({ domainId, user: handler.user, contest: tdoc });
    return { status, sessionKey, hasClient, clientOnlyView, clientSessionState };
}
