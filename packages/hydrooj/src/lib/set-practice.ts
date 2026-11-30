import { activePaperPids, asExamPaperDate, deadlineMode, pointsForIssuedRound, resolveExamPaperPids, type SetPaperPoints } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { ContestNotFoundError, ForbiddenError, NotAssignedError, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { createParticipantScoreReader, listRounds, participantKey } from '../model/set-round';
import type { Handler } from '../service/server';
import { allowsPostContestSubmit, allowsPostContestView } from './contest-correction';
import { effectiveLockoutWindow } from './contest-lockout';
import { decideContainerVisibility } from './container-visibility';
import { assertCourseExamWatchGate } from './course-exam-gate';
import { assertSetAudience } from './set-participation-access';
import { canUseSetCapability } from './set-permissions';
import { storedSetConfigOrNull } from './set-publication';
import { legacyDeadlineSettings } from './set-settings-edit';

const logger = new Logger('set-practice');
export interface PracticePaper { key: string; pids: number[]; points?: SetPaperPoints }
type Actor = Pick<Handler, 'domain' | 'user' | 'session'>;

export function practicePurpose(tdoc: Tdoc) {
    const config = storedSetConfigOrNull(tdoc);
    const purpose = config?.purpose ?? tdoc.rule;
    if (purpose !== 'homework' && purpose !== 'exam') return null;
    const late = config?.settings.late ?? (tdoc.legacyDeadline && legacyDeadlineSettings(tdoc).late);
    if (!late || deadlineMode(late) !== 'practice' || (config && config.publication !== 'published')) return null;
    return purpose;
}

type PracticeRound = { _id: ObjectId; paperPids: number[]; issuedWithPaperPoints?: true };
type PracticeStatus = Awaited<ReturnType<typeof contest.getStatus>>;
export function practicePaperFromRound(tdoc: Tdoc, status: PracticeStatus, round?: PracticeRound): PracticePaper | null {
    const config = storedSetConfigOrNull(tdoc);
    if (config) {
        if (round) {
            const points = pointsForIssuedRound(tdoc.setPoints, round);
            return { key: round._id.toHexString(), pids: activePaperPids(round.paperPids, tdoc.setPoints), ...(points && { points }) };
        }
        if (config.purpose !== 'homework' || config.settings.draw.enabled) return null;
    } else if (tdoc.rule === 'exam') {
        const started = asExamPaperDate(status?.startAt);
        if (!started) return null;
        return { key: `exam:${started.toISOString()}`, pids: activePaperPids(resolveExamPaperPids(tdoc, status), tdoc.setPoints), ...(tdoc.setPoints && { points: tdoc.setPoints }) };
    } else if (tdoc.rule !== 'homework') return null;
    return { key: 'fixed', pids: activePaperPids(tdoc.pids, tdoc.setPoints), ...(tdoc.setPoints && { points: tdoc.setPoints }) };
}

export async function scoringPracticePaper(tdoc: Tdoc, uid: number, status: PracticeStatus): Promise<PracticePaper | null> {
    const selected = tdoc.setConfig ? (await createParticipantScoreReader(tdoc)(uid)).setRoundId : null;
    if (!selected) return practicePaperFromRound(tdoc, status);
    const rounds = await listRounds(tdoc.domainId, tdoc.docId, participantKey(uid));
    const round = rounds.find((item) => item._id.equals(selected));
    if (!round) throw new Error('set_practice_scoring_round_missing');
    return practicePaperFromRound(tdoc, status, round);
}

export async function practicePaperFor(handler: Actor, tdoc: Tdoc, now = new Date()): Promise<PracticePaper | null> {
    const purpose = practicePurpose(tdoc);
    if (!purpose || !allowsPostContestView(tdoc) || !allowsPostContestSubmit(tdoc) || handler.domain._id !== tdoc.domainId) return null;
    const unlock = effectiveLockoutWindow(tdoc)?.blockEnd ?? tdoc.endAt;
    if (!(unlock instanceof Date) || !Number.isFinite(+unlock)) throw new TypeError('set_practice_invalid_end');
    if (now < unlock) return null;
    const { user } = handler;
    const homework = purpose === 'homework';
    if (user.own(tdoc) || user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || user.hasPerm(homework ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST)
        || !user.hasPriv(PRIV.PRIV_USER_PROFILE) || !user.hasPerm(PERM.PERM_SUBMIT_PROBLEM)
        || !user.hasPerm(homework ? PERM.PERM_VIEW_HOMEWORK : PERM.PERM_VIEW_CONTEST)
        || !user.hasPerm(homework ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST)) return null;
    const guard = (global.Hydro.model as unknown as { vigilguard?: { clientSessionKeyFromSession(session: unknown): string; currentClientSession(key: string): Promise<unknown> } }).vigilguard;
    const sessionKey = guard?.clientSessionKeyFromSession(handler.session);
    if (sessionKey && await guard.currentClientSession(sessionKey)) return null;
    if (!await canUseSetCapability(tdoc, user, 'answer', now)) return null;
    const status = await contest.getStatus(tdoc.domainId, tdoc.docId, user._id);
    if (tdoc._code && !status?.attend) return null;
    try {
        await decideContainerVisibility(tdoc.domainId, tdoc, user);
        await assertSetAudience(tdoc.domainId, tdoc, user, purpose, 'participant');
        await assertCourseExamWatchGate({ domainId: tdoc.domainId, user, contest: tdoc });
    } catch (err) {
        if (err instanceof ContestNotFoundError || err instanceof ForbiddenError || err instanceof NotAssignedError || err instanceof ValidationError) return null;
        throw err;
    }
    return scoringPracticePaper(tdoc, user._id, status);
}

export async function requirePracticePaper(handler: Actor, tdoc: Tdoc, pid?: number) {
    const paper = await practicePaperFor(handler, tdoc);
    if (paper && (pid === undefined || paper.pids.includes(pid))) return paper;
    logger.info('access denied domain=%s tid=%s uid=%d pid=%s reason=%s', tdoc.domainId, tdoc.docId, handler.user._id, String(pid ?? ''), paper ? 'outside_scoring_paper' : 'practice_unavailable');
    throw new ContestNotFoundError(tdoc.domainId, tdoc.docId);
}
