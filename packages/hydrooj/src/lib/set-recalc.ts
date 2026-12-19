import { randomUUID } from 'node:crypto';
import { ObjectId, type Document } from 'mongodb';
import { RECALC_CONCURRENCY, readStoredSetConfig, selectRound, type SetPaperPoints } from '@hydrooj/common';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { scoreParticipantRounds, setParticipantProjection, type ScoredSetRound, type ScoreSource } from './set-score-projection';

export interface RecalcCollection extends ScoreSource {
    updateOne(filter: Document, update: Document): Promise<{ matchedCount: number }>;
}

interface Round extends ScoredSetRound {
    participantKey: string;
    legacy?: { scoreLocked?: boolean };
}

export interface SetRecalcInput {
    domainId: string;
    tid: ObjectId;
    changedPids: readonly number[];
    score: Readonly<Record<number, number>>;
    points?: SetPaperPoints;
    codePids: ReadonlySet<number> | (() => Promise<ReadonlySet<number>>);
    collections: {
        contests: RecalcCollection;
        statuses: RecalcCollection;
        rounds: RecalcCollection;
        answers: RecalcCollection;
        records: RecalcCollection;
        teamStatuses?: RecalcCollection;
    };
    logger: { info(message: string): void; error(message: string): void };
    now?: Date;
    expectedRevision?: number;
}

function statusTarget(key: string, { domainId, tid, collections }: SetRecalcInput) {
    const user = /^u:([1-9]\d*)$/.exec(key);
    if (user) {
        const uid = Number(user[1]);
        if (!Number.isSafeInteger(uid)) throw new Error('set_recalc_participant_invalid');
        return { key, statuses: collections.statuses, filter: { domainId, docType: 30, docId: tid, uid } };
    }
    if (!/^t:[0-9a-fA-F]{24}$/.test(key)) throw new Error('set_recalc_participant_invalid');
    if (!collections.teamStatuses) throw new Error('set_recalc_team_status_missing');
    return { key, statuses: collections.teamStatuses, filter: { domainId, contestId: tid, teamId: new ObjectId(key.slice(2)) } };
}

export async function recalcSetScores(input: SetRecalcInput): Promise<void> {
    const started = Date.now();
    const token = randomUUID();
    const { domainId, tid, collections: c } = input;
    const scope = { domainId, tid };
    const contestFilter = { domainId, docType: 30, docId: tid };
    let roundCount = 0;
    const progress = { failed: false, lockedRounds: 0 };
    const summary = () => `lockedRounds=${progress.lockedRounds} domain=${domainId} tid=${tid.toHexString()} changedPids=${input.changedPids.length} rounds=${roundCount} durationMs=${Date.now() - started}`;
    const revisionFilter = input.expectedRevision === undefined ? {} : { 'setConfig.revision': input.expectedRevision };
    const claimFilter = { ...contestFilter, ...revisionFilter };
    const currentTask = { ...claimFilter, statusRecalcToken: token };
    const checkCurrent = async (projection: Document = { _id: 1 }) => {
        const [current] = await c.contests.find(currentTask, { projection }).toArray();
        if (!current) throw new Error('set_recalc_superseded');
        return current;
    };
    try {
        const marked = await c.contests.updateOne(claimFilter, { $set: { statusRecalcToken: token } });
        if (marked.matchedCount !== 1) {
            if (input.expectedRevision !== undefined) {
                const [exists] = await c.contests.find(contestFilter, { projection: { _id: 1 } }).toArray();
                if (exists) throw new Error('set_recalc_superseded');
            }
            throw new Error('set_recalc_contest_missing');
        }
        const affected = await c.rounds.find({ ...scope, paperPids: { $in: input.changedPids } },
            { projection: { participantKey: 1 } }).toArray() as Pick<Round, 'participantKey'>[];
        roundCount = affected.length;
        const participants = [...new Set(affected.map((round) => round.participantKey))].map((key) => statusTarget(key, input));
        if (participants.length) {
            const codePids = typeof input.codePids === 'function' ? await input.codePids() : input.codePids;
            const weights = new Map(Object.entries(input.score).map(([pid, weight]) => [Number(pid), weight]));
            const changedPids = new Set(input.changedPids);
            const recalculate = async ({ key, statuses, filter }: ReturnType<typeof statusTarget>) => {
                const config = readStoredSetConfig(await checkCurrent({ setConfig: 1 }));
                const rounds = await c.rounds.find({ ...scope, participantKey: key }).toArray() as Round[];
                const refresh = rounds.filter((round) => {
                    if (!round.scoreDirty && round.scoreRevision === config.revision && !round.paperPids.some((pid) => changedPids.has(pid))) return false;
                    if (!round.legacy?.scoreLocked) return true;
                    progress.lockedRounds++;
                    return false;
                });
                const scores = await scoreParticipantRounds(domainId, refresh, config, { weights, codePids, points: input.points }, c);
                for (const { round, changed, projection } of scores) {
                    for (const answer of changed) {
                        await checkCurrent();
                        const synced = await c.answers.updateOne({ domainId, roundId: round._id, pid: answer.pid,
                            rid: answer.rid, version: answer.version }, { $set: { rawScore: answer.rawScore, status: answer.status } });
                        if (synced.matchedCount !== 1) throw new Error('set_recalc_answer_conflict');
                    }
                    await checkCurrent();
                    if (progress.failed) return;
                    const updated = await c.rounds.updateOne({ ...scope, _id: round._id, participantKey: key }, { $set: projection });
                    if (updated.matchedCount !== 1) throw new Error('set_recalc_round_missing');
                    Object.assign(round, projection);
                }
                const chosen = selectRound(config.settings, rounds);
                if (!chosen) throw new Error('set_recalc_round_missing');
                await checkCurrent();
                if (progress.failed) return;
                const updated = await statuses.updateOne(filter, { $set: setParticipantProjection(chosen, config.revision) });
                if (updated.matchedCount !== 1) throw new Error('set_recalc_status_missing');
                for (const round of rounds) {
                    if (!round.statusDirty) continue;
                    await checkCurrent();
                    const acknowledged = await c.rounds.updateOne({ ...scope, _id: round._id, participantKey: key },
                        { $set: { statusDirty: false } });
                    if (acknowledged.matchedCount !== 1) throw new Error('set_recalc_round_missing');
                }
            };
            let cursor = 0;
            const worker = async () => {
                try {
                    while (!progress.failed && cursor < participants.length) {
                        const participant = participants[cursor++];
                        await withSetParticipantBoundary(domainId, tid, participant.key, () => recalculate(participant));
                    }
                } catch (error) {
                    progress.failed = true;
                    throw error;
                }
            };
            const results = await Promise.allSettled(Array.from({ length: Math.min(RECALC_CONCURRENCY, participants.length) }, worker));
            for (const result of results) if (result.status === 'rejected') throw result.reason;
        }
        const cleared = await c.contests.updateOne(currentTask, { $unset: { statusRecalcToken: '' } });
        if (cleared.matchedCount !== 1) throw new Error('set_recalc_superseded');
        input.logger.info(`set score recalc complete ${summary()}`);
    } catch (error) {
        input.logger.error(`set score recalc failed ${summary()} error=${error instanceof Error ? error.message : String(error)}`);
        throw error;
    }
}
