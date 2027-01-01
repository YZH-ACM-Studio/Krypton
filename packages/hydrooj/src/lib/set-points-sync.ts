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
    listReferencingProblems?(domainId: string, pid: number): Promise<Array<{ domainId: string; pid: number }>>;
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

function dataFileNames(data: unknown): string[] {
    if (!Array.isArray(data)) return [];
    return data
        .map((item) => (item && typeof item === 'object' && 'name' in item && typeof (item as { name?: unknown }).name === 'string'
            ? (item as { name: string }).name
            : null))
        .filter((name): name is string => name !== null);
}

function validReferenceTarget(reference: unknown): { domainId: string; pid: number } | null {
    if (!reference || typeof reference !== 'object' || Array.isArray(reference)) return null;
    const ref = reference as { domainId?: unknown; pid?: unknown };
    if (typeof ref.domainId !== 'string' || !ref.domainId) return null;
    if (typeof ref.pid !== 'number' || !Number.isSafeInteger(ref.pid) || ref.pid <= 0) return null;
    return { domainId: ref.domainId, pid: ref.pid };
}

async function rawMaxFromResolvedDoc(
    pdoc: Document,
    source: Document,
): Promise<number> {
    const rawConfig = source.config;
    const parsed = typeof rawConfig === 'object' && rawConfig !== null && !Array.isArray(rawConfig) && 'maxScore' in rawConfig
        ? rawConfig
        : await parseConfig((rawConfig ?? {}) as string | Record<string, any>, dataFileNames(source.data));
    const fact = setProblemFact({ problemKind: pdoc.problemKind ?? source.problemKind, config: parsed });
    return judgePointMaximum(fact.kind, parsed);
}

async function defaultLoadProblemRawMax(domainId: string, pid: number): Promise<number | null> {
    const docs = loadDb().collection<Document>('document');
    const projection = { docId: 1, problemKind: 1, config: 1, data: 1, reference: 1 };
    const pdoc = await docs.findOne({ domainId, docType: 10, docId: pid }, { projection });
    if (!pdoc) return null;
    try {
        let source: Document = pdoc;
        const visited = new Set<string>([`${domainId}:${pid}`]);
        let ref = validReferenceTarget(source.reference);
        while (ref) {
            const key = `${ref.domainId}:${ref.pid}`;
            if (visited.has(key)) return null;
            visited.add(key);
            const next = await docs.findOne({ domainId: ref.domainId, docType: 10, docId: ref.pid }, { projection });
            if (!next) return null;
            source = next;
            ref = validReferenceTarget(source.reference);
        }
        return await rawMaxFromResolvedDoc(pdoc, source);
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

async function readProblemDocsByIds(domainId: string, pids: readonly number[]): Promise<Document[]> {
    const documentModel = require('../model/document') as typeof import('../model/document');
    const cursor = documentModel.getMulti(domainId, documentModel.TYPE_PROBLEM, { $and: [{ docId: { $in: [...pids] } }] }) as unknown as {
        project?: (fields: Record<string, number>) => { toArray(): Promise<Document[]> };
        toArray(): Promise<Document[]>;
    };
    const projected = typeof cursor.project === 'function'
        ? cursor.project({ docId: 1, problemKind: 1, config: 1, data: 1, reference: 1 })
        : cursor;
    return await projected.toArray();
}

export async function loadLiveProblemRawMaxMap(domainId: string, pids: readonly number[]): Promise<Map<number, number>> {
    const uniquePids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
    const out = new Map<number, number>();
    if (!uniquePids.length) return out;
    const docs = await readProblemDocsByIds(domainId, uniquePids);
    const byKey = new Map<string, Document>();
    for (const doc of docs) {
        if (typeof doc.docId === 'number') byKey.set(`${domainId}:${doc.docId}`, doc);
    }
    let frontier: Document[] = [...docs];
    for (let depth = 0; depth < 4 && frontier.length; depth++) {
        const missingByDomain = new Map<string, Set<number>>();
        for (const doc of frontier) {
            const ref = validReferenceTarget(doc.reference);
            if (!ref) continue;
            const key = `${ref.domainId}:${ref.pid}`;
            if (byKey.has(key)) continue;
            let set = missingByDomain.get(ref.domainId);
            if (!set) {
                set = new Set<number>();
                missingByDomain.set(ref.domainId, set);
            }
            set.add(ref.pid);
        }
        if (!missingByDomain.size) break;
        const nextFrontier: Document[] = [];
        await Promise.all(Array.from(missingByDomain.entries()).map(async ([refDomain, refPidSet]) => {
            const loaded = await readProblemDocsByIds(refDomain, [...refPidSet]);
            for (const item of loaded) {
                if (typeof item.docId === 'number') {
                    byKey.set(`${refDomain}:${item.docId}`, item);
                    nextFrontier.push(item);
                }
            }
        }));
        frontier = nextFrontier;
    }
    for (const pid of uniquePids) {
        const pdoc = byKey.get(`${domainId}:${pid}`);
        if (!pdoc) continue;
        let source: Document | undefined = pdoc;
        const visited = new Set<string>([`${domainId}:${pid}`]);
        let ref = validReferenceTarget(source.reference);
        while (ref) {
            const key = `${ref.domainId}:${ref.pid}`;
            if (visited.has(key)) {
                source = undefined;
                break;
            }
            visited.add(key);
            source = byKey.get(key);
            if (!source) break;
            ref = validReferenceTarget(source.reference);
        }
        if (!source) continue;
        try {
            const rawMax = await rawMaxFromResolvedDoc(pdoc, source);
            if (Number.isFinite(rawMax) && rawMax >= 0) out.set(pid, rawMax);
        } catch {
            // Leave invalid/unconfigured entries untouched so caller preserves existing snapshot or fails on publish.
        }
    }
    return out;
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
        async listReferencingProblems(domainId, pid) {
            const rows = await docs.find(
                { docType: 10, 'reference.domainId': domainId, 'reference.pid': pid },
                { projection: { domainId: 1, docId: 1 } },
            ).toArray();
            return rows.flatMap((row) =>
                typeof row.domainId === 'string' && row.domainId.length > 0
                && typeof row.docId === 'number' && Number.isSafeInteger(row.docId) && row.docId > 0
                    ? [{ domainId: row.domainId, pid: row.docId }]
                    : []);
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
    const log = deps.log ?? logger;
    const result: SetRawMaxSyncResult = { updatedSets: [], driftedActiveSets: [], skippedZeroSets: [] };
    const queue: Array<{ domainId: string; pid: number }> = [{ domainId, pid }];
    const visited = new Set<string>([`${domainId}:${pid}`]);

    while (queue.length > 0) {
        const target = queue.shift()!;
        if (typeof deps.listReferencingProblems === 'function') {
            const referencers = await deps.listReferencingProblems(target.domainId, target.pid);
            for (const ref of referencers) {
                const key = `${ref.domainId}:${ref.pid}`;
                if (visited.has(key)) continue;
                visited.add(key);
                queue.push(ref);
            }
        }
        const liveRawMax = await deps.loadProblemRawMax(target.domainId, target.pid);
        if (liveRawMax === null) continue;
        const sets = await deps.listSetsWithPointEntry(target.domainId, target.pid);
        if (!sets.length) continue;

        for (const candidate of sets) {
            const snapshotEntry = candidate.setPoints?.[target.pid];
            if (!snapshotEntry || snapshotEntry.rawMax === liveRawMax) continue;
            await deps.withBoundary(target.domainId, candidate.docId, async () => {
                const current = await deps.getSet(target.domainId, candidate.docId);
                const entry = current?.setPoints?.[target.pid];
                if (!current || !entry || entry.rawMax === liveRawMax) return;
                const tidHex = candidate.docId.toHexString();
                const title = current.title || tidHex;
                const roundCount = await deps.countRounds(target.domainId, candidate.docId);
                if (roundCount > 0) {
                    log.warn(
                        'Problem judge maxScore drifted from started set rawMax domain=%s tid=%s pid=%d setRawMax=%d currentRawMax=%d points=%d rounds=%d',
                        target.domainId,
                        tidHex,
                        target.pid,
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
                        target.domainId,
                        tidHex,
                        target.pid,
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
                    target.domainId,
                    candidate.docId,
                    target.pid,
                    entry.rawMax,
                    expectedRevision,
                    nextEntry,
                );
                if (!matched) {
                    log.warn(
                        'Skipped unstarted set rawMax sync due to concurrent update domain=%s tid=%s pid=%d expectedRawMax=%d nextRawMax=%d',
                        target.domainId,
                        tidHex,
                        target.pid,
                        entry.rawMax,
                        liveRawMax,
                    );
                    return;
                }
                log.info(
                    'Synced unstarted set rawMax domain=%s tid=%s pid=%d rawMax=%d->%d points=%d',
                    target.domainId,
                    tidHex,
                    target.pid,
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
    }
    return result;
}
