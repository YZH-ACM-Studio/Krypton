import { activePaperPids, asExamPaperDate, pointsForIssuedRound, resolveExamPaperPids, type ContestAfterDeadlineEvaluation, type SetPaperPoints } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { ContestNotFoundError, ForbiddenError, NotAssignedError, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { createParticipantScoreReader, listRounds, participantKey, type RoundDoc } from '../model/set-round';
import type { Handler } from '../service/server';
import { allowsPostContestSubmit, allowsPostContestView } from './contest-correction';
import { decideContainerVisibility } from './container-visibility';
import { assertCourseExamWatchGate } from './course-exam-gate';
import { assertSetAudience } from './set-participation-access';
import { canUseSetCapability } from './set-permissions';
import { practicePurpose, storedSetConfigOrNull } from './set-publication';
import { canManageTeachContainer, isActiveTeachCollaboratorForContestDoc } from './teach-permissions';

const logger = new Logger('set-practice');
export interface PracticePaper { key: string; pids: number[]; points?: SetPaperPoints }
type Actor = Pick<Handler, 'domain' | 'user' | 'session'>;

type PracticeRound = Pick<RoundDoc, '_id' | 'paperPids' | 'issuedWithPaperPoints'>;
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

export interface PracticeAccessOptions {
    latch?: boolean;
    afterDeadline?: ContestAfterDeadlineEvaluation;
}

export async function practicePaperFor(
    handler: Actor,
    tdoc: Tdoc,
    now = new Date(),
    denied?: (reason: string) => void,
    options: PracticeAccessOptions = {},
): Promise<PracticePaper | null> {
    const reject = (reason: string): null => {
        denied?.(reason);
        return null;
    };
    const purpose = practicePurpose(tdoc);
    if (!purpose || !allowsPostContestView(tdoc) || !allowsPostContestSubmit(tdoc)) return reject('practice_closed');
    if (handler.domain._id !== tdoc.domainId) return reject('wrong_domain');
    if (!(tdoc.endAt instanceof Date) || !Number.isFinite(+tdoc.endAt)) throw new TypeError('set_practice_invalid_end');
    const afterDeadline = options.afterDeadline
        ?? await (require('../model/exam-control') as typeof import('../model/exam-control')).resolveContestAfterDeadlineState(
            tdoc.domainId, tdoc.docId, now, tdoc, { latch: options.latch ?? true },
        );
    if (!afterDeadline.open) return reject('before_unlock');
    const { user } = handler;
    const homework = purpose === 'homework';
    if (canManageTeachContainer(user, homework ? 'homework' : 'exam', tdoc)) return reject('manager');
    if (await isActiveTeachCollaboratorForContestDoc(tdoc.domainId, user._id, tdoc)) return reject('collaborator');
    if (!user.hasPriv(PRIV.PRIV_USER_PROFILE) || !user.hasPerm(PERM.PERM_SUBMIT_PROBLEM)
        || !user.hasPerm(homework ? PERM.PERM_VIEW_HOMEWORK : PERM.PERM_VIEW_CONTEST)
        || !user.hasPerm(homework ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST)) return reject('participant_permission');
    const guard = (global.Hydro.model as unknown as { vigilguard?: { clientSessionKeyFromSession(session: unknown): string; currentClientSession(key: string): Promise<unknown> } }).vigilguard;
    const sessionKey = guard?.clientSessionKeyFromSession(handler.session);
    if (sessionKey && await guard.currentClientSession(sessionKey)) return reject('client_session');
    if (!await canUseSetCapability(tdoc, user, 'answer', now)) return reject('answer_permission');
    const status = await contest.getStatus(tdoc.domainId, tdoc.docId, user._id);
    if (tdoc._code && !status?.attend) return reject('invite_unused');
    try {
        await decideContainerVisibility(tdoc.domainId, tdoc, user);
        await assertSetAudience(tdoc.domainId, tdoc, user, purpose, 'participant');
        await assertCourseExamWatchGate({ domainId: tdoc.domainId, user, contest: tdoc });
    } catch (err) {
        if (err instanceof ContestNotFoundError || err instanceof ForbiddenError || err instanceof NotAssignedError || err instanceof ValidationError) return reject(err.name);
        throw err;
    }
    return (await scoringPracticePaper(tdoc, user._id, status)) ?? reject('no_scoring_paper');
}

export async function requirePracticePaper(
    handler: Actor,
    tdoc: Tdoc,
    pid?: number,
    options: PracticeAccessOptions = {},
) {
    let reason = 'outside_scoring_paper';
    const paper = await practicePaperFor(handler, tdoc, new Date(), (value) => { reason = value; }, options);
    if (paper && (pid === undefined || paper.pids.includes(pid))) return paper;
    logger.info('access denied domain=%s tid=%s uid=%d pid=%s reason=%s', tdoc.domainId, tdoc.docId, handler.user._id, String(pid ?? ''), reason);
    throw new ContestNotFoundError(tdoc.domainId, tdoc.docId);
}
