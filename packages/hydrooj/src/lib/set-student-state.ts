import {
    formalSetEnd, planRoundEntry, readStoredSetConfig, resolveRoundCloseReason, roundEffectiveEnd, scoreboardRoundMaximum, selectRound,
    type ContestAfterDeadlineEvaluation, type SetProblemFact,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import type { Tdoc } from '../interface';
import ProblemModel from '../model/problem';
import RecordModel from '../model/record';
import { getOfficialAnswers, participantKey, settleParticipantRounds, type RoundDoc } from '../model/set-round';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { loadPaperProblemFacts, loadSetProblemFacts } from './set-paper-facts';
import { getSetResultVisibility, isRoundActiveAt } from './set-result-visibility';
import type { DraftFacts, JournalFacts, SetWorkspaceInput } from './set-workspace';
import { createSetPermissionReader } from './set-permissions';
import { resolveContestAfterDeadline } from './contest-correction';

export interface SavedAnswerView {
    pid: number;
    answers: Record<string, string | string[]>;
    submittedAnswers: Record<string, string | string[]>;
    version: number;
    judgeResult?: Record<string, 'correct' | 'wrong' | 'partial'>;
    score?: number;
}

function answerBody(value: unknown): Record<string, string | string[]> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('set_answer_body_invalid');
    const out: Record<string, string | string[]> = {};
    for (const [key, answer] of Object.entries(value)) {
        if (typeof answer === 'string') out[key] = answer;
        else if (Array.isArray(answer) && answer.every((part) => typeof part === 'string')) out[key] = [...answer];
        else throw new TypeError('set_answer_body_invalid');
    }
    return out;
}

export interface LoadSetStudentStateOptions {
    includeJournalAndResult?: boolean;
    afterDeadline?: ContestAfterDeadlineEvaluation;
    latchAfterDeadline?: boolean;
}

/** Load formal answers once for both the workspace and the save/reload response. */
export async function loadSetStudentState(
    tdoc: Tdoc,
    uid: number,
    teamId?: ObjectId | null,
    now = new Date(),
    options: LoadSetStudentStateOptions = {},
) {
    const includeJournalAndResult = options.includeJournalAndResult ?? true;
    // Resolve and latch global after-deadline open state BEFORE acquiring participant boundary
    // so contest-edit-boundary -> participant-boundary lock order is never inverted.
    const afterDeadline = options.afterDeadline ?? await resolveContestAfterDeadline(tdoc.domainId, tdoc.docId, now, tdoc, {
        latch: options.latchAfterDeadline ?? true,
    });
    return withSetParticipantBoundary(tdoc.domainId, tdoc.docId, participantKey(uid, teamId), async () => {
        const config = readStoredSetConfig(tdoc);
        const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
        const permissionsFor = createSetPermissionReader(tdoc.domainId, uid);
        const permissions = await permissionsFor(config);
        const rounds = await settleParticipantRounds(tdoc.domainId, tdoc.docId, uid, teamId, now);
        const round = rounds.find((entry) => entry.state === 'open') ?? rounds[rounds.length - 1] ?? null;
        const selected = includeJournalAndResult ? selectRound(config.settings, rounds) : null;
        const pids = includeJournalAndResult
            ? [...new Set([...(round?.paperPids ?? []), ...(selected?.paperPids ?? [])])]
            : [...new Set(round?.paperPids ?? [])];
        const rawMaxByPid = new Map<number, number>();
        let problemFacts: Map<number, SetProblemFact>;
        if (typeof ProblemModel.getMulti === 'function') {
            problemFacts = await loadSetProblemFacts(ProblemModel, tdoc.domainId, pids);
        } else {
            const loaded = await loadPaperProblemFacts(ProblemModel, tdoc.domainId, pids);
            problemFacts = loaded;
            for (const [pid, fact] of loaded) rawMaxByPid.set(pid, fact.rawMax);
        }
        const visibility = (source: RoundDoc, pid: number) => {
            const fact = problemFacts.get(pid);
            if (!fact) throw new TypeError('set_round_problem_missing');
            return getSetResultVisibility(config.settings, fact, {
                now,
                endAt: tdoc.endAt,
                roundClosedAt: source.closedAt,
                afterDeadlineOpen: afterDeadline.open,
            });
        };
        const answers: SavedAnswerView[] = [];
        const drafts = new Map<number, DraftFacts>();
        const journal = new Map<number, JournalFacts>();
        if (round) {
            for (const answer of await getOfficialAnswers(tdoc.domainId, round)) {
                if (!round.paperPids.includes(answer.pid)) throw new TypeError('set_round_answer_scope');
                const body = answerBody(answer.body);
                const visible = visibility(round, answer.pid);
                const score = round.detail?.[answer.pid]?.score;
                const result: SavedAnswerView = {
                    pid: answer.pid, answers: body, submittedAnswers: body, version: answer.version,
                    ...(visible.details && answer.judgeResult && Object.keys(answer.judgeResult).length ? { judgeResult: answer.judgeResult } : {}),
                    ...(visible.score && typeof score === 'number' ? { score } : {}),
                };
                answers.push(result);
                drafts.set(answer.pid, { ...result, code: null, judgeResult: result.judgeResult ?? null });
            }
            if (includeJournalAndResult) {
                const records = await RecordModel.coll.find({ domainId: tdoc.domainId, setRoundId: round._id })
                    .project({ pid: 1, status: 1 }).toArray();
                for (const record of records) {
                    if (!round.paperPids.includes(record.pid)) throw new TypeError('set_round_record_scope');
                    const visible = visibility(round, record.pid);
                    const detail = round.detail?.[record.pid];
                    journal.set(record.pid, {
                        submits: (journal.get(record.pid)?.submits ?? 0) + 1,
                        lastStatus: visible.verdict ? detail?.status ?? null : null,
                        lastScore: visible.score ? detail?.score ?? null : null,
                    });
                }
            }
        }
        const canStart = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
        const studentHasActiveRound = round ? isRoundActiveAt(config.settings, formalEnd, round, now) : false;
        const inaccessible = permissions?.problems === 'hidden'
            || (permissions?.afterEnd === false && now >= tdoc.endAt && !studentHasActiveRound);
        const showScore = includeJournalAndResult
            && !inaccessible
            && !config.settings.experience?.hideTotalScore
            && selected !== null
            && selected.paperPids.every((pid) => (!selected.legacy?.scoreLocked && tdoc.setPoints?.[pid]?.excluded) || visibility(selected, pid).score);
        if (
            showScore
            && selected !== null
            && config.settings.codePolicy !== 'acm'
            && selected.maxPoints === undefined
            && (!tdoc.setPoints || selected.legacy?.scoreLocked)
        ) {
            const rawMaxCandidates = selected.legacy?.scoreLocked && selected.detail
                ? pids.filter((pid) => selected.paperPids.includes(pid) || Object.hasOwn(selected.detail, String(pid)))
                : selected.paperPids;
            const missingRawMaxPids = rawMaxCandidates.filter((pid) => rawMaxByPid.get(pid) === undefined && tdoc.setPoints?.[pid]?.rawMax === undefined);
            if (missingRawMaxPids.length) {
                const paperFacts = await loadPaperProblemFacts(ProblemModel, tdoc.domainId, missingRawMaxPids);
                for (const [pid, fact] of paperFacts) rawMaxByPid.set(pid, fact.rawMax);
            }
        }
        const hasPendingSupplement = Boolean(
            round
            && round.state === 'closed'
            && Array.isArray(round.supplementPids)
            && round.supplementPids.length > 0
            && resolveRoundCloseReason(round.closeReason) !== 'admin_force_hand_in',
        );
        const effectiveDeadlineAt = round?.effectiveDeadlineAt ? roundEffectiveEnd(config.settings, formalEnd, round) : undefined;
        const officialRound: SetWorkspaceInput['officialRound'] = round ? {
            id: round._id.toHexString(), roundNo: round.roundNo, startedAt: round.startedAt, closedAt: round.closedAt,
            ...(effectiveDeadlineAt ? { effectiveDeadlineAt } : {}),
            ...(hasPendingSupplement ? { hasPendingSupplement: true as const } : {}),
            ...(round.legacy?.scoreLocked ? { scoreLocked: true } : {}),
        } : null;
        return {
            permissions,
            round,
            rounds,
            pids: inaccessible ? [] : round?.paperPids ?? [],
            answers: inaccessible ? [] : answers,
            drafts,
            journal,
            officialRound,
            afterDeadlineOpen: afterDeadline.open,
            afterDeadlineAt: afterDeadline.latestBlockingDeadline ?? afterDeadline.bufferEndAt,
            canRetakeRound: !!round && round.state === 'closed' && canStart.action === 'open',
            officialResult: includeJournalAndResult ? {
                score: showScore ? selected.total : null,
                ...(showScore && config.settings.codePolicy !== 'acm'
                    ? { maxPoints: scoreboardRoundMaximum(tdoc, selected, (pid) => rawMaxByPid.get(pid)) ?? null } : {}),
                accepted: showScore ? selected.accept ?? 0 : null,
                showScore,
            } : { score: null, accepted: null, showScore: false },
        };
    });
}

export function setWorkspaceState(state: Awaited<ReturnType<typeof loadSetStudentState>> | null) {
    return {
        permissions: state?.permissions ?? null,
        drafts: state?.drafts ?? new Map<number, DraftFacts>(),
        journal: state?.journal ?? new Map<number, JournalFacts>(),
        officialRound: state?.officialRound ?? null,
        canRetakeRound: state?.canRetakeRound ?? false,
        officialResult: state?.officialResult ?? { score: null, accepted: null, showScore: false },
        ...(state ? { afterDeadlineOpen: state.afterDeadlineOpen, afterDeadlineAt: state.afterDeadlineAt } : {}),
    };
}

export function setAnswerResponse(state: Awaited<ReturnType<typeof loadSetStudentState>>) {
    return {
        roundId: state.officialRound?.id ?? null,
        roundNo: state.officialRound?.roundNo ?? null,
        closedAt: state.officialRound?.closedAt?.toISOString() ?? null,
        drafts: state.answers,
    };
}
