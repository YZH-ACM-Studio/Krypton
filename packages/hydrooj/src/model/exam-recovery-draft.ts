import { MongoServerError } from 'mongodb';
import type { Context } from '../context';
import { ValidationError } from '../error';
import {
    assertRecoveryTarget, checkRecoveryTarget, revisionOf, targetOf, validateRecoveryBody,
    type RecoveryProblem, type RecoveryRequest, type RecoveryScope, type RecoveryTarget,
} from '../lib/exam-recovery-contract';

type RecoveryOwner = Pick<RecoveryScope, 'domainId' | 'tid' | 'uid' | 'roundId'>;
export interface RecoveryRow extends RecoveryOwner {
    pid: number;
    revision: number;
    updatedAt: Date;
    baseAnswerRev: string;
    problemRev: string;
    mode: RecoveryTarget['mode'];
    paperRev: string;
    operationId: string;
    requestHash: string;
    kind: 'answer' | 'program' | 'discarded';
    language?: string;
    bodyJson?: string;
}

export interface RecoveryStore {
    load(owner: RecoveryOwner, pids: number[], body: boolean): Promise<RecoveryRow[]>;
    save(row: RecoveryRow, expected: number): Promise<boolean>;
}

const identity = { domainId: 1, tid: 1, uid: 1, roundId: 1, pid: 1 } as const;
function collection() {
    const db = (require('../service/db') as typeof import('../service/db')).default;
    return db.collection<RecoveryRow>('contest.recoveryDrafts');
}

export async function ensureRecoveryIndexes(collisions: () => Promise<boolean>, create: () => Promise<void>) {
    if (await collisions()) throw new Error('recovery_identity_conflict');
    await create();
}

export async function apply(ctx: Context) {
    const drafts = collection();
    const existing = (await ctx.db.db.listCollections({ name: drafts.collectionName }, { nameOnly: true }).toArray()).length > 0;
    if (existing && await drafts.indexExists('recoveryOwnerProblem')) {
        const found = (await drafts.indexes()).find((index) => index.name === 'recoveryOwnerProblem');
        if (!found?.unique || found.partialFilterExpression || found.sparse || JSON.stringify(found.key) !== JSON.stringify(identity)) {
            throw new Error('recovery_index_mismatch');
        }
        return;
    }
    await ensureRecoveryIndexes(async () => {
        if (!existing) return false;
        const duplicate = await drafts.aggregate([
            { $group: { _id: Object.fromEntries(Object.keys(identity).map((k) => [k, `$${k}`])), n: { $sum: 1 } } },
            { $match: { n: { $gt: 1 } } }, { $limit: 1 }, { $project: { _id: 0, n: 1 } },
        ]).next();
        return duplicate !== null;
    }, async () => {
        await ctx.db.ensureIndexes(drafts, { name: 'recoveryOwnerProblem', key: identity, unique: true });
    });
}

function owner({ domainId, tid, uid, roundId }: RecoveryOwner): RecoveryOwner {
    return { domainId, tid, uid, roundId };
}

const storage: RecoveryStore = {
    load(filter, pids, body) {
        return collection().find({ ...filter, pid: { $in: pids } }, body ? {} : { projection: { bodyJson: 0 } }).toArray();
    },
    async save(row, expected) {
        const drafts = collection();
        if (!expected) {
            try {
                await drafts.insertOne(row);
                return true;
            } catch (error) {
                if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
                return false;
            }
        }
        const result = await drafts.replaceOne({ ...owner(row), pid: row.pid, revision: expected }, row);
        return result.matchedCount === 1;
    },
};

function problemFor(scope: RecoveryScope, pid: number) {
    const problem = scope.problems.get(pid);
    if (!problem) throw new ValidationError('pid');
    return problem;
}

function conflict(row: RecoveryRow, problem: RecoveryProblem, scope: RecoveryScope) {
    return row.kind !== 'discarded' && (row.problemRev !== problem.problemRev || row.mode !== scope.mode
        || row.baseAnswerRev !== problem.answerRev || row.paperRev !== scope.paperRev);
}

function state(pid: number, row: RecoveryRow | undefined, status: 'draft_conflict' | 'saved' | 'discarded' | 'empty') {
    return { pid, revision: row?.revision ?? 0, updatedAt: row?.updatedAt.toISOString() ?? null, status };
}

export async function readRecovery(scope: RecoveryScope, store = storage, pid?: number) {
    const ids = pid === undefined ? [...scope.problems.keys()] : [pid];
    if (pid !== undefined) problemFor(scope, pid);
    await checkRecoveryTarget(scope, scope);
    const rows = await store.load(owner(scope), ids, pid !== undefined);
    const byPid = new Map(rows.map((row) => [row.pid, row]));
    await checkRecoveryTarget(scope, scope);
    return {
        ...targetOf(scope),
        items: ids.map((id) => {
            const problem = problemFor(scope, id);
            const row = byPid.get(id);
            const meta = { problemRev: problem.problemRev, answerRev: problem.answerRev, lastOperationId: row?.operationId };
            if (!row || row.kind === 'discarded') {
                return { ...state(id, row, row ? 'discarded' : 'empty'), ...meta, body: undefined };
            }
            const stale = conflict(row, problem, scope);
            const sameSurface = row.problemRev === problem.problemRev && row.mode === scope.mode;
            if (pid !== undefined && typeof row.bodyJson !== 'string') throw new Error('recovery_body_missing');
            const body: unknown = pid !== undefined && sameSurface ? JSON.parse(row.bodyJson!) : undefined;
            return {
                ...state(id, row, stale ? 'draft_conflict' : 'saved'), ...meta,
                kind: row.kind, language: row.language, baseAnswerRev: row.baseAnswerRev, body,
            };
        }),
    };
}

export async function writeRecovery(scope: RecoveryScope, request: RecoveryRequest, store = storage) {
    await checkRecoveryTarget(scope, request);
    const ids = request.items.map(({ pid }) => pid);
    for (const item of request.items) validateRecoveryBody(problemFor(scope, item.pid), item, scope.maxCode);
    const before = await store.load(owner(scope), ids, false);
    // The caller holds the contest, participant and device identity boundaries for the whole batch.
    // Refresh after the read and during slow writes. Each problem still checks its own deadline and CAS.
    await checkRecoveryTarget(scope, request);
    let verifiedAt = performance.now();
    const byPid = new Map(before.map((row) => [row.pid, row]));
    const results: ReturnType<typeof state>[] = [];
    for (const item of request.items) {
        const { pid, problemRev, baseAnswerRev, operationId, expectedRev } = item;
        const current = byPid.get(pid);
        const surface = problemFor(scope, pid);
        const requestHash = revisionOf([targetOf(request), item]);
        if (problemRev !== surface.problemRev || baseAnswerRev !== surface.answerRev) {
            results.push(state(pid, current, 'draft_conflict'));
            continue;
        }
        if (current?.operationId === operationId) {
            results.push(state(pid, current, current.requestHash !== requestHash
                ? 'draft_conflict' : current.kind === 'discarded' ? 'discarded' : 'saved'));
            continue;
        }
        if ((current?.revision ?? 0) !== expectedRev) {
            results.push(state(pid, current, 'draft_conflict'));
            continue;
        }
        const row: RecoveryRow = {
            ...owner(scope), pid, problemRev, baseAnswerRev, mode: scope.mode, paperRev: scope.paperRev,
            operationId, requestHash, revision: expectedRev + 1, updatedAt: new Date(),
            ...item.action === 'discard' ? { kind: 'discarded' } : {
                kind: item.kind, bodyJson: JSON.stringify(item.body),
                ...item.kind === 'program' ? { language: item.language } : {},
            },
        };
        if (performance.now() - verifiedAt >= 1000) {
            await checkRecoveryTarget(scope, request);
            verifiedAt = performance.now();
        }
        assertRecoveryTarget(scope, request);
        if (await store.save(row, expectedRev)) {
            results.push(state(pid, row, row.kind === 'discarded' ? 'discarded' : 'saved'));
        } else {
            const [winner] = await store.load(owner(scope), [pid], false);
            if (!winner) throw new Error('recovery_compare_missing');
            results.push(state(pid, winner, winner.requestHash === requestHash
                ? winner.kind === 'discarded' ? 'discarded' : 'saved' : 'draft_conflict'));
        }
    }
    return results;
}
