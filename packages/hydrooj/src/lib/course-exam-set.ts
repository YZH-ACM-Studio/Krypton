import {
    planRoundEntry, readStoredSetConfig, roundEffectiveEnd, roundPassed,
    type RoundCloseReason, type SetConfig,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import * as contest from '../model/contest';
import { getParticipationMode, isTeamBatchFinalizationPending } from '../model/contest-participation';
import { getTeamByMember } from '../model/contest-team';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import { handInRound, listRounds, participantKey, projectParticipantStatus, settleParticipant, type RoundDoc } from '../model/set-round';
import { courseRoundComplete } from './set-public-score';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { createSetPermissionReader } from './set-permissions';
import { canShowFormalSetScore } from './set-round-score-visible';

const logger = new Logger('course-set-round');

function currentRound(rounds: RoundDoc[]) {
    return rounds.find((round) => round.state === 'open') ?? rounds.at(-1) ?? null;
}

export function canShowFormalCourseScore(tdoc: Tdoc, config: SetConfig, round: RoundDoc | null, uid: number, now = new Date()) {
    return canShowFormalSetScore(tdoc, config, round, createSetPermissionReader(tdoc.domainId, uid), now);
}

/** Course gates and cards read the same whole-round result as the grade book. */
export async function loadFormalCourseExamState(domainId: string, tid: ObjectId, uid: number, now = new Date()) {
    const { tdoc, config, rounds, chosen, projection } = await settleParticipant(domainId, tid, uid, { now, requirePublished: true });
    const current = currentRound(rounds);
    const entry = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
    const fullWindowRequired = current ? config.settings.retake.requireFullWindow : config.settings.personalLimit.requireFullWindow;
    const startUntil = fullWindowRequired && config.settings.personalLimit.hours !== null
        ? new Date(tdoc.endAt.getTime() - config.settings.personalLimit.hours * 3_600_000) : tdoc.endAt;
    const hasOpenRound = current?.state === 'open';
    const windowClosed = current ? current.state === 'closed' : now >= tdoc.endAt;
    return {
        tdoc,
        config,
        current,
        chosen,
        projection,
        complete: courseRoundComplete(config, projection),
        canRetake: current?.state === 'closed' && entry.action === 'open',
        windowClosed,
        ended: !hasOpenRound && (now >= tdoc.endAt || (!current && entry.action === 'deny' && entry.code === 'set_round_window_short')),
        attemptsUsed: rounds.reduce((maximum, round) => Math.max(maximum, round.roundNo), 0),
        entry: {
            canEnter: entry.action !== 'deny',
            windowClosed: entry.action === 'deny' && (windowClosed || entry.code === 'set_round_window_short'),
            closesAt: current?.state === 'open' ? roundEffectiveEnd(config.settings, tdoc.endAt, current).toISOString() : null,
            nextStartUntil: entry.action === 'open' ? startUntil.toISOString() : null,
        },
    };
}

/** Old privileged and student finalizers close accepted work without reading drafts. */
export async function finalizeFormalSetForUser(
    domainId: string,
    tid: ObjectId,
    uid: number,
    forced = false,
    now = new Date(),
    markClientFinished?: () => Promise<void>,
    options: {
        closeReason?: Extract<RoundCloseReason, 'timeout' | 'student_hand_in' | 'admin_force_hand_in'>;
        expectedControlVersion?: number;
        finishOperationId?: string;
    } = {},
): Promise<void> {
    await withContestTeamReadBoundary(domainId, tid, async () => {
        const tdoc = await contest.get(domainId, tid);
        if (readStoredSetConfig(tdoc).publication !== 'published') throw new ValidationError('contest', null, localizedErrorText`请先发布题目集。`);
        if (isTeamBatchFinalizationPending(tdoc)) throw new ValidationError('contestTeamId');
        const isTeam = getParticipationMode(tdoc) === 'team';
        const team = isTeam ? await getTeamByMember(domainId, tid, uid) : null;
        if (isTeam && !team) throw new ValidationError('contestTeamId');
        const teamId = team?.teamId ?? null;
        const key = participantKey(uid, teamId);
        // The status can refer to the highest scoring round instead of the open one.
        const expected = currentRound(await listRounds(domainId, tid, key));
        await withSetParticipantBoundary(domainId, tid, key, async () => {
            const [live, rounds] = await Promise.all([contest.get(domainId, tid), listRounds(domainId, tid, key)]);
            const config = readStoredSetConfig(live);
            if (config.publication !== 'published') throw new ValidationError('contest', null, localizedErrorText`请先发布题目集。`);
            const current = currentRound(rounds);
            if (current?._id.toHexString() !== expected?._id.toHexString() || (current && current.startedAt > now)) {
                logger.warn('Formal finish rejected domain=%s tid=%s uid=%d expected=%s current=%s forced=%s',
                    domainId, tid, uid, expected?._id, current?._id, forced);
                throw new ValidationError('roundId', null, localizedErrorText`作答轮次已改变，请重新打开题目集。`);
            }
            if (!current) {
                if (!forced) throw new ValidationError('contest', null, localizedErrorText`请先开始作答。`);
                logger.info('formal round finalize skipped domain=%s tid=%s uid=%d stage=unstarted forced=true', domainId, tid.toHexString(), uid);
                return;
            }
            const effectiveCloseReason = options.closeReason ?? (forced ? 'admin_force_hand_in' : 'student_hand_in');
            await handInRound(current, forced ? { ...config.settings, earlyHandIn: true } : config.settings, now, live.endAt, {
                closeReason: effectiveCloseReason,
                ...(options.finishOperationId && { finishOperationId: options.finishOperationId }),
                bypassControlChecks: forced || effectiveCloseReason !== 'student_hand_in',
                ...(options.expectedControlVersion === undefined ? {} : { expectedControlVersion: options.expectedControlVersion }),
            });
            const projection = await projectParticipantStatus(domainId, tid, uid, teamId, undefined, now);
            await contest.persistSetParticipantStatus(domainId, tid, uid, teamId, projection);
            await markClientFinished?.();
            logger.info('formal round finalized domain=%s tid=%s uid=%d round=%s forced=%s passed=%s',
                domainId, tid.toHexString(), uid, current._id.toHexString(), forced,
                roundPassed(config.settings, projection.score));
        });
    });
}
