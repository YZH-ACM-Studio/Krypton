import { ObjectId, type Document } from 'mongodb';
import {
    paperMaximum, pointsForIssuedRound, roundPassed, roundTotal,
    type CodeAttempt, type OfficialAnswer, type SetConfig, type SetPaperPoints, type StoredRound,
} from '@hydrooj/common';
import { answersWithManualGrades, hasPendingSetAttempts, judgedSetAttempts } from './set-judged-attempts';

export interface SetScoreDetail {
    pid: number;
    score: number;
    status: number;
    acceptedAt?: Date | null;
    rid?: ObjectId;
    penalty?: number;
    real?: number;
    naccept?: number;
}

export interface ScoredSetRound extends StoredRound {
    _id: ObjectId;
    detail?: Record<number, SetScoreDetail>;
    scoreStartedAt?: Date;
    scoreRevision?: number;
    scoreDirty?: boolean;
    statusDirty?: boolean;
}

export function setRoundDetail(scored: ReturnType<typeof roundTotal>): Record<number, SetScoreDetail> {
    return Object.fromEntries(scored.problems.map((problem) => [problem.pid, {
        pid: problem.pid,
        score: problem.score,
        status: problem.status,
        acceptedAt: problem.acceptedAt,
        ...(problem.recordId === undefined ? {} : { rid: new ObjectId(problem.recordId) }),
        ...(problem.penaltySeconds === undefined ? {} : { penalty: problem.penaltySeconds }),
        ...(problem.elapsedSeconds === undefined ? {} : { real: problem.elapsedSeconds }),
        ...(problem.wrongAttempts === undefined ? {} : { naccept: problem.wrongAttempts }),
    }]));
}

export type ScoreAnswer = Pick<OfficialAnswer, 'pid' | 'version' | 'acceptedAt' | 'rawScore' | 'judgeMaxScore' | 'status' | 'rid'>;

interface PaperScoring {
    weights: ReadonlyMap<number, number>;
    codePids: ReadonlySet<number>;
    points?: SetPaperPoints;
}

export function roundScoreProjection(round: ScoredSetRound, { settings, revision }: Pick<SetConfig, 'settings' | 'revision'>,
    { weights, codePids, points }: PaperScoring, answers: readonly ScoreAnswer[], attempts: readonly CodeAttempt[], judgePending: boolean) {
    const scored = roundTotal(settings, round.paperPids, answers, attempts, weights, codePids,
        round.scoreStartedAt ?? round.startedAt, pointsForIssuedRound(points, round));
    return {
        total: scored.total,
        ...(points && settings.codePolicy !== 'acm' ? { maxPoints: paperMaximum(points, round.paperPids) } : {}),
        passed: roundPassed(settings, scored.total),
        accept: scored.accept,
        penaltySeconds: scored.penaltySeconds,
        detail: setRoundDetail(scored),
        scoreRevision: revision,
        judgePending,
        scoreDirty: false,
        statusDirty: true,
    };
}

export interface ScoreSource {
    find(filter: Document, options?: { projection: Document }): { toArray(): Promise<unknown[]> };
}

/** Only read the rounds being refreshed, while the caller holds this participant's write boundary. */
export async function scoreParticipantRounds<R extends ScoredSetRound>(domainId: string, rounds: readonly R[],
    config: SetConfig, paper: PaperScoring, sources: { answers: ScoreSource; records: ScoreSource }) {
    if (!rounds.length) return [];
    const ids = rounds.map((round) => round._id);
    const saved = await sources.answers.find({ domainId, roundId: { $in: ids } }, {
        projection: { roundId: 1, pid: 1, version: 1, acceptedAt: 1, rawScore: 1, judgeMaxScore: 1, status: 1, rid: 1 },
    }).toArray() as (ScoreAnswer & { roundId: ObjectId })[];
    const submissions = await sources.records.find({ domainId, setRoundId: { $in: ids } }, {
        projection: { _id: 1, setRoundId: 1, pid: 1, status: 1, score: 1, judgeMaxScore: 1, judgeAt: 1, setAcceptedAt: 1, setLegacyAcmOrder: 1,
            setAnswerVersion: 1, manualGrade: 1, subtasks: 1 },
    }).toArray() as { setRoundId: ObjectId; pid: number }[];
    const byRound = Map.groupBy(saved, (answer) => answer.roundId.toHexString());
    const recordsByRound = Map.groupBy(submissions, (row) => row.setRoundId.toHexString());
    return rounds.map((round) => {
        const id = round._id.toHexString();
        const current = byRound.get(id) ?? [];
        const records = recordsByRound.get(id) ?? [];
        const graded = answersWithManualGrades(current, records);
        const changed = graded.filter((answer, i) => answer.rawScore !== current[i].rawScore || answer.status !== current[i].status);
        const attempts = judgedSetAttempts(records);
        const pending = hasPendingSetAttempts(records, graded, paper.points);
        return { round, changed, projection: roundScoreProjection(round, config, paper, graded, attempts, pending) };
    });
}

export function setParticipantProjection(round: ScoredSetRound | null, revision: number) {
    const detail = round?.detail ?? {};
    return {
        score: round?.total ?? 0,
        ...(round?.maxPoints != null ? { maxPoints: round.maxPoints } : {}),
        accept: round?.accept ?? 0,
        time: round?.penaltySeconds ?? 0,
        detail,
        display: { ...detail },
        setRoundId: round?._id ?? null,
        setRoundNo: round?.roundNo ?? null,
        setRoundClosedAt: round?.closedAt ?? null,
        setScoreRevision: round?.scoreRevision ?? revision,
        setJudgePending: round?.judgePending === true,
    };
}

export type SetParticipantProjection = ReturnType<typeof setParticipantProjection>;
