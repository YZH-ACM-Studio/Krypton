import { ObjectId, type Document } from 'mongodb';
import { judgePointMaximum, type SetPaperPoints } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Tdoc } from '../interface';
import { withContestEditBoundary } from './contest-edit-boundary';
import { setProblemFact } from './set-problem-fact';
import { parseConfig } from './testdataConfig';

const logger = new Logger('set-points-sync');

function loadDb() {
    // Lazy require avoids loading service/db and global.Hydro bootstrap when unit tests inject deps.
    return (require('../service/db') as typeof import('../service/db')).default;
}

export interface UpdatedSetRawMax {
    tid: string;
    title: string;
    previousRawMax: number;
    nextRawMax: number;
    points: number;
}

export interface DriftedActiveSetRawMax {
    tid: string;
    title: string;
    setRawMax: number;
    currentRawMax: number;
    points: number;
    rounds: number;
}

export interface SkippedZeroSetRawMax {
    tid: string;
    title: string;
    setRawMax: number;
    points: number;
}

export interface SetRawMaxSyncResult {
    updatedSets: UpdatedSetRawMax[];
    driftedActiveSets: DriftedActiveSetRawMax[];
    skippedZeroSets: SkippedZeroSetRawMax[];
}

export interface SetRawMaxSyncDeps {
    loadProblemRawMax(domainId: string, pid: number): Promise<number | null>;
    listSetsWithPointEntry(domainId: string, pid: number): Promise<Array<Pick<Tdoc, 'docId' | 'domainId' | 'title' | 'setPoints' | 'setConfig'>>>;
    getSet(domainId: string, tid: ObjectId): Promise<Pick<Tdoc, 'docId' | 'domainId' | 'title' | 'setPoints' | 'setConfig'> | null>;
    countRounds(domainId: string, tid: ObjectId): Promise<number>;
    updateSetPointEntry(
        domainId: string,
        tid: ObjectId,
        pid: number,
        expectedRawMax: number,
        expectedRevision: number | undefined,
        nextEntry: SetPaperPoints[number],
    ): Promise<boolean>;
    withBoundary<T>(domainId: string, tid: ObjectId, work: () => Promise<T>): Promise<T>;
    log?: Pick<Logger, 'info' | 'warn'>;
}

async function defaultLoadProblemRawMax(domainId: string, pid: number): Promise<number | null> {
    const pdoc = await loadDb().collection<Document>('document').findOne(
        { domainId, docType: 10, docId: pid },
        { projection: { docId: 1, problemKind: 1, config: 1 } },
    );
    if (!pdoc) return null;
    try {
        const parsed = typeof pdoc.config === 'object' && pdoc.config !== null && !Array.isArray(pdoc.config) && 'maxScore' in pdoc.config
            ? pdoc.config
            : await parseConfig((pdoc.config ?? {}) as string | Record<string, any>, []);
        const fact = setProblemFact({ problemKind: pdoc.problemKind, config: parsed });
        return judgePointMaximum(fact.kind, parsed);
    } catch (error) {
        logger.warn(
            'Skipped unstarted set rawMax sync due to invalid problem config domain=%s pid=%d error=%s',
            domainId,
            pid,
            error instanceof Error ? error.message : String(error),
        );
        return null;
    }
}

function defaultDeps(): SetRawMaxSyncDeps {
    const db = loadDb();
    const docs = db.collection<Document>('document');
    const rounds = db.collection<Document>('contest.rounds');
    return {
        loadProblemRawMax: defaultLoadProblemRawMax,
        async listSetsWithPointEntry(domainId, pid) {
            return await docs.find(
                { domainId, docType: 30, pids: pid, [`setPoints.${pid}`]: { $exists: true } },
                { projection: { docId: 1, domainId: 1, title: 1, setPoints: 1, setConfig: 1 } },
            ).toArray() as unknown as Array<Pick<Tdoc, 'docId' | 'domainId' | 'title' | 'setPoints' | 'setConfig'>>;
        },
        async getSet(domainId, tid) {
            return await docs.findOne(
                { domainId, docType: 30, docId: tid },
                { projection: { docId: 1, domainId: 1, title: 1, setPoints: 1, setConfig: 1 } },
            ) as unknown as Pick<Tdoc, 'docId' | 'domainId' | 'title' | 'setPoints' | 'setConfig'> | null;
        },
        async countRounds(domainId, tid) {
            return await rounds.countDocuments({ domainId, tid }, { limit: 1 });
        },
        async updateSetPointEntry(domainId, tid, pid, expectedRawMax, expectedRevision, nextEntry) {
            const filter: Document = {
                domainId,
                docType: 30,
                docId: tid,
                [`setPoints.${pid}.rawMax`]: expectedRawMax,
                ...(expectedRevision === undefined ? {} : { 'setConfig.revision': expectedRevision }),
            };
            const $set: Document = {
                [`setPoints.${pid}`]: nextEntry,
                ...(expectedRevision === undefined ? {} : { 'setConfig.revision': expectedRevision + 1 }),
            };
            const result = await docs.updateOne(filter, { $set });
            return result.matchedCount === 1;
        },
        withBoundary: (domainId, tid, work) => withContestEditBoundary(domainId, tid, work),
        log: logger,
    };
}

/**
 * When a problem's judge config changes its `maxScore`, keep `setPoints[pid].rawMax`
 * synchronized on unstarted sets (0 rounds) and emit structured warnings for
 * already-started/ended sets so historical records are never silently rescaled.
 */
export async function syncUnstartedSetRawMaxForProblem(
    domainId: string,
    pid: number,
    deps: SetRawMaxSyncDeps = defaultDeps(),
): Promise<SetRawMaxSyncResult> {
    const empty: SetRawMaxSyncResult = { updatedSets: [], driftedActiveSets: [], skippedZeroSets: [] };
    const log = deps.log ?? logger;
    const liveRawMax = await deps.loadProblemRawMax(domainId, pid);
    if (liveRawMax === null) return empty;
    const sets = await deps.listSetsWithPointEntry(domainId, pid);
    if (!sets.length) return empty;

    const result: SetRawMaxSyncResult = { updatedSets: [], driftedActiveSets: [], skippedZeroSets: [] };
    for (const candidate of sets) {
        const snapshotEntry = candidate.setPoints?.[pid];
        if (!snapshotEntry || snapshotEntry.rawMax === liveRawMax) continue;
        await deps.withBoundary(domainId, candidate.docId, async () => {
            const current = await deps.getSet(domainId, candidate.docId);
            const entry = current?.setPoints?.[pid];
            if (!current || !entry || entry.rawMax === liveRawMax) return;
            const tidHex = candidate.docId.toHexString();
            const title = current.title || tidHex;
            const roundCount = await deps.countRounds(domainId, candidate.docId);
            if (roundCount > 0) {
                log.warn(
                    'Problem judge maxScore drifted from started set rawMax domain=%s tid=%s pid=%d setRawMax=%d currentRawMax=%d points=%d rounds=%d',
                    domainId,
                    tidHex,
                    pid,
                    entry.rawMax,
                    liveRawMax,
                    entry.points,
                    roundCount,
                );
                result.driftedActiveSets.push({
                    tid: tidHex,
                    title,
                    setRawMax: entry.rawMax,
                    currentRawMax: liveRawMax,
                    points: entry.points,
                    rounds: roundCount,
                });
                return;
            }
            if (liveRawMax === 0 && entry.points !== 0) {
                log.warn(
                    'Skipped unstarted set rawMax sync because problem maxScore became 0 domain=%s tid=%s pid=%d setRawMax=%d points=%d',
                    domainId,
                    tidHex,
                    pid,
                    entry.rawMax,
                    entry.points,
                );
                result.skippedZeroSets.push({
                    tid: tidHex,
                    title,
                    setRawMax: entry.rawMax,
                    points: entry.points,
                });
                return;
            }
            const nextEntry: SetPaperPoints[number] = {
                rawMax: liveRawMax,
                points: entry.points,
                ...(entry.excluded ? { excluded: true } : {}),
            };
            const expectedRevision = typeof current.setConfig?.revision === 'number' ? current.setConfig.revision : undefined;
            const matched = await deps.updateSetPointEntry(
                domainId,
                candidate.docId,
                pid,
                entry.rawMax,
                expectedRevision,
                nextEntry,
            );
            if (!matched) {
                log.warn(
                    'Skipped unstarted set rawMax sync due to concurrent update domain=%s tid=%s pid=%d expectedRawMax=%d nextRawMax=%d',
                    domainId,
                    tidHex,
                    pid,
                    entry.rawMax,
                    liveRawMax,
                );
                return;
            }
            log.info(
                'Synced unstarted set rawMax domain=%s tid=%s pid=%d rawMax=%d->%d points=%d',
                domainId,
                tidHex,
                pid,
                entry.rawMax,
                liveRawMax,
                entry.points,
            );
            result.updatedSets.push({
                tid: tidHex,
                title,
                previousRawMax: entry.rawMax,
                nextRawMax: liveRawMax,
                points: entry.points,
            });
        });
    }
    return result;
}
