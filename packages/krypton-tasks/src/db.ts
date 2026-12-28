/**
 * MongoDB collection refs + index setup.
 *
 * Naming: `tasks.<entity>` (dot-separator = plugin namespace, matches
 * other Hydro plugins like `userbind.students` and `vjudge.account`).
 */
import { db } from 'hydrooj';
import type {
    AuditLogDoc,
    CaccScoreDoc,
    CspScoreDoc,
    DomainSettingsDoc,
    GpltScoreDoc,
    PatScoreDoc,
    StayEventDoc,
    StoredTask,
    TaskAssignGroupOpDoc,
    TaskAssignmentDoc,
} from './types';

export const tasksColl = db.collection<StoredTask>('tasks.tasks');
export const assignmentsColl = db.collection<TaskAssignmentDoc>('tasks.assignments');
export const assignGroupOpsColl = db.collection<TaskAssignGroupOpDoc>('tasks.assignGroupOps');
export const auditColl = db.collection<AuditLogDoc>('tasks.audit');
export const settingsColl = db.collection<DomainSettingsDoc>('tasks.settings');
export const patScoreColl = db.collection<PatScoreDoc>('tasks.score_pat');
export const gpltScoreColl = db.collection<GpltScoreDoc>('tasks.score_gplt');
export const cspScoreColl = db.collection<CspScoreDoc>('tasks.score_csp');
export const caccScoreColl = db.collection<CaccScoreDoc>('tasks.score_cacc');
export const stayEventsColl = db.collection<StayEventDoc>('tasks.stay_events');

let indexesEnsured = false;

// A distinct key order lets the new constraint coexist with the legacy non-unique index.
async function ensureActiveAssignmentIndex() {
    const name = 'unique_active_task_assignment';
    const filter = { status: { $in: ['pending', 'qualified', 'admitted', 'completed'] } };
    const exists = await assignmentsColl.indexExists(name).catch((error) => {
        if (error.code === 26) return false; // New installation, collection not created yet.
        throw error;
    });
    if (!exists) {
        const conflict = await assignmentsColl.aggregate([
            { $match: filter },
            { $group: { _id: { domainId: '$domainId', taskId: '$taskId', userId: '$userId' }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $limit: 1 },
        ]).next();
        if (conflict) {
            const { domainId, taskId, userId } = conflict._id;
            throw new Error(`Duplicate active task assignments domain=${domainId} task=${taskId} uid=${userId} count=${conflict.count}`);
        }
    }
    await assignmentsColl.createIndex({ domainId: 1, userId: 1, taskId: 1 }, { name, unique: true, partialFilterExpression: filter });
}

export async function ensureIndexes(): Promise<void> {
    if (indexesEnsured) return;
    await ensureActiveAssignmentIndex();

    // 2026-06-07: score collections were re-keyed userId → studentDocId. Drop
    // any surviving legacy index whose key includes `userId` — new docs carry no
    // `userId` field, so the old non-sparse unique index would treat them all as
    // `userId: null` and collide (E11000) on the 2nd row per (level, year)/round.
    // Name-independent + idempotent; no-op on fresh installs. See docs/PLAN-2026-06-07.
    await Promise.all(
        [patScoreColl, gpltScoreColl, cspScoreColl].map(async (coll) => {
            try {
                const existing = await coll.indexes();
                await Promise.all(
                    existing
                        .filter((i) => i.name !== '_id_' && i.key && Object.hasOwn(i.key, 'userId'))
                        .map((i) =>
                            coll.dropIndex(i.name as string).catch(() => {
                                /* concurrent drop / gone */
                            }),
                        ),
                );
            } catch {
                /* collection not created yet — nothing to drop */
            }
        }),
    );

    await Promise.all([
        tasksColl.createIndex({ domainId: 1, isActive: 1, _id: -1 }),
        tasksColl.createIndex({ domainId: 1, createdBy: 1 }),
        tasksColl.createIndex({ domainId: 1, tags: 1 }),
        tasksColl.createIndex({ domainId: 1, 'access.targetId': 1 }),

        assignmentsColl.createIndex({ domainId: 1, userId: 1, status: 1 }),
        assignmentsColl.createIndex({ domainId: 1, taskId: 1, status: 1 }),

        assignGroupOpsColl.createIndex({ domainId: 1, operationId: 1 }, { unique: true }),
        assignGroupOpsColl.createIndex({ domainId: 1, taskId: 1, createdAt: -1 }),

        auditColl.createIndex({ domainId: 1, assignmentId: 1, createdAt: -1 }),
        auditColl.createIndex({ domainId: 1, taskId: 1, createdAt: -1 }),

        settingsColl.createIndex({ domainId: 1 }, { unique: true }),

        patScoreColl.createIndex({ domainId: 1, studentDocId: 1, level: 1, year: 1, season: 1 }, { unique: true }),
        patScoreColl.createIndex({ domainId: 1, level: 1, year: 1 }),

        gpltScoreColl.createIndex({ domainId: 1, studentDocId: 1, level: 1, year: 1 }, { unique: true }),
        gpltScoreColl.createIndex({ domainId: 1, level: 1, year: 1 }),

        cspScoreColl.createIndex({ domainId: 1, studentDocId: 1, round: 1 }, { unique: true }),
        cspScoreColl.createIndex({ domainId: 1, round: 1 }),

        caccScoreColl.createIndex({ domainId: 1, studentDocId: 1, year: 1, stage: 1 }, { unique: true }),
        caccScoreColl.createIndex({ domainId: 1, year: 1, stage: 1 }),

        // The same source key is used on every retry of an award.
        stayEventsColl.createIndex({ domainId: 1, userId: 1, source: 1 }, { unique: true }),
        stayEventsColl.createIndex({ domainId: 1, userId: 1 }),
        stayEventsColl.createIndex({ domainId: 1, year: 1 }),
    ]);
    indexesEnsured = true;
}
