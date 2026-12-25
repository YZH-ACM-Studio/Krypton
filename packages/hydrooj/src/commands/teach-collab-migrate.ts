import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CAC } from 'cac';
import {
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
    type TeachCollaboratorSource,
} from '@hydrooj/common';
import { BSON, MongoClient, ObjectId, type Db } from 'mongodb';
import type { TeachCollaboratorDoc, TeachCollaboratorDocType } from '../model/teach-collaborator';

export interface TeachCollabMigrationEntry {
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: string;
    ownerUid: number;
    uid: number;
    preset: TeachCollaboratorPreset;
    capabilities: TeachCollaboratorCapability[];
    syncProblemVerify: boolean;
    source: TeachCollaboratorSource;
}

export interface TeachCollabMigrationAnomaly {
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: string;
    uid: unknown;
    field: 'maintainer' | 'verifiers';
    reason: 'owner_in_legacy_list' | 'invalid_uid' | 'missing_user';
}

export interface TeachCollabMigrationDiagnostics {
    legacyAssignContests: Array<{
        domainId: string;
        docId: string;
        title: string;
        assign: string[];
    }>;
    emptyGroupHomeworks: Array<{
        domainId: string;
        docId: string;
        title: string;
        participantScopeMode: string;
    }>;
}

export interface TeachCollabMigrationPlan {
    version: 1;
    databaseName: string;
    domainFilter: string | null;
    generatedAt: string;
    counts: {
        scannedDocuments: number;
        targetDocuments: number;
        entries: number;
        fromMaintainer: number;
        fromVerifier: number;
        mergedMaintainerAndVerifier: number;
        anomalies: number;
        legacyAssignContests: number;
        emptyGroupHomeworks: number;
    };
    nonTargetHash: string;
    entries: TeachCollabMigrationEntry[];
    anomalies: TeachCollabMigrationAnomaly[];
    diagnostics: TeachCollabMigrationDiagnostics;
    planFingerprint: string;
}

export interface TeachCollabMigrateRawDocument {
    _id: ObjectId;
    domainId: string;
    docType: number;
    docId: ObjectId | number;
    kind?: string;
    rule?: string;
    title?: string;
    owner?: number;
    maintainer?: unknown[];
    verifiers?: unknown[];
    assign?: unknown[];
    participantScopeMode?: string;
    participantGroupIds?: unknown[];
    setConfig?: { purpose?: string } | null;
    [key: string]: unknown;
}

export interface TeachCollabMigrateStore {
    databaseName: string;
    listDocuments(domainId?: string): Promise<TeachCollabMigrateRawDocument[]>;
    listExistingUserIds(uids: readonly number[]): Promise<Set<number>>;
    listCollaborators(domainId?: string): Promise<TeachCollaboratorDoc[]>;
    ensureCollaboratorIndexes(): Promise<void>;
    upsertCollaboratorEntry(entry: TeachCollabMigrationEntry, actorUid: number, now: Date): Promise<'inserted' | 'updated' | 'unchanged'>;
    verifyProblemPermitIndexes?(): Promise<{ ok: boolean; issues: string[] }>;
    close(): Promise<void>;
}

export interface TeachCollabMigrateOptions {
    uri?: string;
    database?: string;
    domain?: string;
    fingerprint?: string;
    backupConfirmed?: boolean | string;
    actor?: string;
}

export interface TeachCollabMigrateDependencies {
    connect(uri: string, database: string): Promise<TeachCollabMigrateStore>;
    now(): Date;
}

function sha256Hex(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isPositiveSafeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isProblemSetTraining(doc: TeachCollabMigrateRawDocument): boolean {
    return doc.docType === 40 && doc.kind !== 'course';
}

function isMigrationTargetContainer(doc: TeachCollabMigrateRawDocument): boolean {
    return doc.docType === 30 || isProblemSetTraining(doc);
}

function docIdHexOf(doc: TeachCollabMigrateRawDocument): string | null {
    if (doc.docId instanceof ObjectId) return doc.docId.toHexString();
    if (doc._id instanceof ObjectId) return doc._id.toHexString();
    return null;
}

function nonTargetDigestRecord(doc: TeachCollabMigrateRawDocument): Record<string, unknown> {
    return {
        _id: doc._id instanceof ObjectId ? doc._id.toHexString() : String(doc._id),
        domainId: doc.domainId,
        docType: doc.docType,
        docId: doc.docId instanceof ObjectId ? doc.docId.toHexString() : String(doc.docId),
        kind: doc.kind ?? null,
        owner: doc.owner ?? null,
        maintainer: Array.isArray(doc.maintainer) ? doc.maintainer : null,
        verifiers: Array.isArray(doc.verifiers) ? doc.verifiers : null,
    };
}

function nonEmptyStrings(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

function isHomeworkDoc(doc: TeachCollabMigrateRawDocument): boolean {
    if (doc.docType !== 30) return false;
    return doc.rule === 'homework' || doc.setConfig?.purpose === 'homework';
}

export async function planTeachCollabMigration(
    store: TeachCollabMigrateStore,
    options: { domainId?: string; now?: Date } = {},
): Promise<TeachCollabMigrationPlan> {
    const domainFilter = options.domainId?.trim() || null;
    const docs = await store.listDocuments(domainFilter ?? undefined);
    const sortedDocs = [...docs].sort((left, right) => {
        const lk = `${left.domainId}:${left.docType}:${docIdHexOf(left) ?? String(left.docId)}`;
        const rk = `${right.domainId}:${right.docType}:${docIdHexOf(right) ?? String(right.docId)}`;
        return lk < rk ? -1 : lk > rk ? 1 : 0;
    });

    const nonTargetHasher = createHash('sha256');
    const anomalies: TeachCollabMigrationAnomaly[] = [];
    const entryMap = new Map<string, {
        domainId: string;
        docType: TeachCollaboratorDocType;
        docId: string;
        ownerUid: number;
        uid: number;
        hasMaintainer: boolean;
        hasVerifier: boolean;
    }>();
    const legacyAssignContests: TeachCollabMigrationDiagnostics['legacyAssignContests'] = [];
    const emptyGroupHomeworks: TeachCollabMigrationDiagnostics['emptyGroupHomeworks'] = [];
    let targetDocuments = 0;

    for (const doc of sortedDocs) {
        const docIdHex = docIdHexOf(doc);
        if (!isMigrationTargetContainer(doc) || !docIdHex) {
            nonTargetHasher.update(`${JSON.stringify(nonTargetDigestRecord(doc))}\n`);
            continue;
        }
        const docType: TeachCollaboratorDocType = doc.docType === 40 ? 40 : 30;
        const rawMaintainers = Array.isArray(doc.maintainer) ? doc.maintainer : [];
        const rawVerifiers = docType === 30 && Array.isArray(doc.verifiers) ? doc.verifiers : [];

        if (docType === 30) {
            const legacyAssign = nonEmptyStrings(doc.assign);
            if (legacyAssign.length > 0) {
                legacyAssignContests.push({
                    domainId: doc.domainId,
                    docId: docIdHex,
                    title: typeof doc.title === 'string' ? doc.title : '',
                    assign: legacyAssign,
                });
            }
            if (
                isHomeworkDoc(doc) &&
                (doc.participantScopeMode !== 'groups' || !Array.isArray(doc.participantGroupIds) || doc.participantGroupIds.length === 0)
            ) {
                emptyGroupHomeworks.push({
                    domainId: doc.domainId,
                    docId: docIdHex,
                    title: typeof doc.title === 'string' ? doc.title : '',
                    participantScopeMode: typeof doc.participantScopeMode === 'string' ? doc.participantScopeMode : 'none',
                });
            }
        }

        if (rawMaintainers.length === 0 && rawVerifiers.length === 0) {
            nonTargetHasher.update(`${JSON.stringify(nonTargetDigestRecord(doc))}\n`);
            continue;
        }

        targetDocuments += 1;
        const ownerUid = isPositiveSafeInt(doc.owner) ? doc.owner : 0;

        const recordUid = (rawUid: unknown, field: 'maintainer' | 'verifiers') => {
            if (!isPositiveSafeInt(rawUid)) {
                anomalies.push({ domainId: doc.domainId, docType, docId: docIdHex, uid: rawUid, field, reason: 'invalid_uid' });
                return;
            }
            if (rawUid === ownerUid) {
                anomalies.push({ domainId: doc.domainId, docType, docId: docIdHex, uid: rawUid, field, reason: 'owner_in_legacy_list' });
                return;
            }
            const key = `${doc.domainId}:${docType}:${docIdHex}:${rawUid}`;
            const current = entryMap.get(key) ?? {
                domainId: doc.domainId,
                docType,
                docId: docIdHex,
                ownerUid,
                uid: rawUid,
                hasMaintainer: false,
                hasVerifier: false,
            };
            if (field === 'maintainer') current.hasMaintainer = true;
            else current.hasVerifier = true;
            entryMap.set(key, current);
        };

        for (const rawUid of rawMaintainers) recordUid(rawUid, 'maintainer');
        for (const rawUid of rawVerifiers) recordUid(rawUid, 'verifiers');
    }

    const candidateUids = Array.from(new Set([...entryMap.values()].map((item) => item.uid))).sort((a, b) => a - b);
    const existingUids = await store.listExistingUserIds(candidateUids);

    const entries: TeachCollabMigrationEntry[] = [];
    let fromMaintainer = 0;
    let fromVerifier = 0;
    let mergedMaintainerAndVerifier = 0;

    const sortedItems = [...entryMap.values()].sort((left, right) => {
        const lk = `${left.domainId}:${left.docType}:${left.docId}:${String(left.uid).padStart(12, '0')}`;
        const rk = `${right.domainId}:${right.docType}:${right.docId}:${String(right.uid).padStart(12, '0')}`;
        return lk < rk ? -1 : lk > rk ? 1 : 0;
    });

    for (const item of sortedItems) {
        if (!existingUids.has(item.uid)) {
            anomalies.push({
                domainId: item.domainId,
                docType: item.docType,
                docId: item.docId,
                uid: item.uid,
                field: item.hasMaintainer ? 'maintainer' : 'verifiers',
                reason: 'missing_user',
            });
            continue;
        }
        if (item.hasMaintainer && item.hasVerifier) {
            mergedMaintainerAndVerifier += 1;
            // Manager preset explicitly excludes manage_collaborators (PLAN §2.1 / §5)
            entries.push({
                domainId: item.domainId,
                docType: item.docType,
                docId: item.docId,
                ownerUid: item.ownerUid,
                uid: item.uid,
                preset: 'manager',
                capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
                syncProblemVerify: true,
                source: 'migrated_maintainer',
            });
        } else if (item.hasMaintainer) {
            fromMaintainer += 1;
            entries.push({
                domainId: item.domainId,
                docType: item.docType,
                docId: item.docId,
                ownerUid: item.ownerUid,
                uid: item.uid,
                preset: 'manager',
                capabilities: [...TEACH_COLLABORATOR_PRESETS.manager],
                syncProblemVerify: false,
                source: 'migrated_maintainer',
            });
        } else {
            fromVerifier += 1;
            entries.push({
                domainId: item.domainId,
                docType: item.docType,
                docId: item.docId,
                ownerUid: item.ownerUid,
                uid: item.uid,
                preset: 'verifier',
                capabilities: [...TEACH_COLLABORATOR_PRESETS.verifier],
                syncProblemVerify: true,
                source: 'migrated_verifier',
            });
        }
    }

    const nonTargetHash = nonTargetHasher.digest('hex');
    const diagnostics: TeachCollabMigrationDiagnostics = {
        legacyAssignContests,
        emptyGroupHomeworks,
    };
    const planFingerprint = sha256Hex({
        version: 1,
        databaseName: store.databaseName,
        domainFilter,
        nonTargetHash,
        entries,
        anomalies,
        diagnostics,
    });

    return {
        version: 1,
        databaseName: store.databaseName,
        domainFilter,
        generatedAt: (options.now ?? new Date()).toISOString(),
        counts: {
            scannedDocuments: sortedDocs.length,
            targetDocuments,
            entries: entries.length,
            fromMaintainer,
            fromVerifier,
            mergedMaintainerAndVerifier,
            anomalies: anomalies.length,
            legacyAssignContests: legacyAssignContests.length,
            emptyGroupHomeworks: emptyGroupHomeworks.length,
        },
        nonTargetHash,
        entries,
        anomalies,
        diagnostics,
        planFingerprint,
    };
}

export function assertTeachCollabPlan(raw: unknown): asserts raw is TeachCollabMigrationPlan {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('teach_collab_migrate_plan_invalid');
    }
    const plan = raw as Partial<TeachCollabMigrationPlan>;
    if (
        plan.version !== 1 ||
        typeof plan.databaseName !== 'string' ||
        typeof plan.nonTargetHash !== 'string' ||
        typeof plan.planFingerprint !== 'string' ||
        !Array.isArray(plan.entries) ||
        !Array.isArray(plan.anomalies) ||
        !plan.diagnostics
    ) {
        throw new Error('teach_collab_migrate_plan_invalid');
    }
    const expected = sha256Hex({
        version: plan.version,
        databaseName: plan.databaseName,
        domainFilter: plan.domainFilter ?? null,
        nonTargetHash: plan.nonTargetHash,
        entries: plan.entries,
        anomalies: plan.anomalies,
        diagnostics: plan.diagnostics,
    });
    if (expected !== plan.planFingerprint) {
        throw new Error('teach_collab_migrate_plan_fingerprint_tampered');
    }
}

export async function applyTeachCollabMigration(
    store: TeachCollabMigrateStore,
    plan: TeachCollabMigrationPlan,
    options: {
        backupConfirmed: boolean | string | undefined;
        fingerprint: string;
        actorUid: number;
        now?: Date;
    },
): Promise<{
    inserted: number;
    updated: number;
    unchanged: number;
    total: number;
}> {
    assertTeachCollabPlan(plan);
    const confirmed =
        options.backupConfirmed === true ||
        options.backupConfirmed === 'true' ||
        options.backupConfirmed === plan.planFingerprint;
    if (!confirmed) {
        throw new Error('teach_collab_migrate_backup_confirmation_required');
    }
    if (!options.fingerprint || options.fingerprint !== plan.planFingerprint) {
        throw new Error('teach_collab_migrate_fingerprint_mismatch');
    }
    if (!isPositiveSafeInt(options.actorUid)) {
        throw new Error('teach_collab_migrate_actor_required');
    }
    if (store.databaseName !== plan.databaseName) {
        throw new Error('teach_collab_migrate_database_mismatch');
    }

    // Re-plan live before writing to guarantee stop-the-world consistency.
    const livePlan = await planTeachCollabMigration(store, {
        domainId: plan.domainFilter ?? undefined,
        now: options.now,
    });
    if (livePlan.planFingerprint !== plan.planFingerprint) {
        throw new Error('teach_collab_migrate_source_drifted_before_apply');
    }

    await store.ensureCollaboratorIndexes();

    const now = options.now ?? new Date();
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    for (const entry of plan.entries) {
        const outcome = await store.upsertCollaboratorEntry(entry, options.actorUid, now);
        if (outcome === 'inserted') inserted += 1;
        else if (outcome === 'updated') updated += 1;
        else unchanged += 1;
    }

    return { inserted, updated, unchanged, total: plan.entries.length };
}

export interface TeachCollabVerifyResult {
    ok: boolean;
    checkedEntries: number;
    missingEntries: string[];
    driftedEntries: string[];
    danglingRows: string[];
    nonTargetHashMatched: boolean;
    problemPermitIndexesOk: boolean;
    problemPermitIndexIssues: string[];
}

export async function verifyTeachCollabMigration(
    store: TeachCollabMigrateStore,
    plan: TeachCollabMigrationPlan,
): Promise<TeachCollabVerifyResult> {
    assertTeachCollabPlan(plan);
    if (store.databaseName !== plan.databaseName) {
        throw new Error('teach_collab_migrate_database_mismatch');
    }

    const [livePlan, collaborators, docs, permitIdxCheck] = await Promise.all([
        planTeachCollabMigration(store, { domainId: plan.domainFilter ?? undefined }),
        store.listCollaborators(plan.domainFilter ?? undefined),
        store.listDocuments(plan.domainFilter ?? undefined),
        typeof store.verifyProblemPermitIndexes === 'function'
            ? store.verifyProblemPermitIndexes()
            : Promise.resolve({ ok: true, issues: [] as string[] }),
    ]);

    const nonTargetHashMatched = livePlan.nonTargetHash === plan.nonTargetHash;

    const existingContainerKeys = new Set<string>();
    for (const doc of docs) {
        const hex = docIdHexOf(doc);
        if (hex && isMigrationTargetContainer(doc)) {
            existingContainerKeys.add(`${doc.domainId}:${doc.docType}:${hex}`);
        }
    }

    const byKey = new Map<string, TeachCollaboratorDoc>();
    const danglingRows: string[] = [];
    for (const row of collaborators) {
        const docIdHex = row.docId instanceof ObjectId ? row.docId.toHexString() : String(row.docId);
        const containerKey = `${row.domainId}:${row.docType}:${docIdHex}`;
        if (!existingContainerKeys.has(containerKey)) {
            danglingRows.push(`${containerKey}:${row.uid}`);
        }
        byKey.set(`${containerKey}:${row.uid}`, row);
    }

    const missingEntries: string[] = [];
    const driftedEntries: string[] = [];
    for (const entry of plan.entries) {
        const key = `${entry.domainId}:${entry.docType}:${entry.docId}:${entry.uid}`;
        const actual = byKey.get(key);
        if (!actual || actual.active !== true) {
            missingEntries.push(key);
            continue;
        }
        const capsMatch =
            Array.isArray(actual.capabilities) &&
            actual.capabilities.length === entry.capabilities.length &&
            actual.capabilities.every((cap, idx) => cap === entry.capabilities[idx]);
        if (
            actual.preset !== entry.preset ||
            !capsMatch ||
            actual.syncProblemVerify !== entry.syncProblemVerify ||
            actual.source !== entry.source ||
            actual.capabilities.includes('manage_collaborators')
        ) {
            driftedEntries.push(key);
        }
    }

    const ok =
        nonTargetHashMatched &&
        missingEntries.length === 0 &&
        driftedEntries.length === 0 &&
        danglingRows.length === 0 &&
        permitIdxCheck.ok;

    return {
        ok,
        checkedEntries: plan.entries.length,
        missingEntries,
        driftedEntries,
        danglingRows,
        nonTargetHashMatched,
        problemPermitIndexesOk: permitIdxCheck.ok,
        problemPermitIndexIssues: permitIdxCheck.issues,
    };
}

function assertExplicitConnection(uri: string, database: string): void {
    if (!uri || !database) {
        throw new Error('teach_collab_migrate_connection_required');
    }
    let parsed: URL;
    try {
        parsed = new URL(uri);
    } catch {
        throw new Error('teach_collab_migrate_uri_invalid');
    }
    const dbPath = parsed.pathname.replace(/^\/+/, '');
    if (dbPath !== database) {
        throw new Error('teach_collab_migrate_database_mismatch');
    }
}

export async function connectTeachCollabMigrateStore(uri: string, database: string): Promise<TeachCollabMigrateStore> {
    assertExplicitConnection(uri, database);
    const client = new MongoClient(uri);
    await client.connect();
    const db: Db = client.db(database);
    const docColl = db.collection<TeachCollabMigrateRawDocument>('document');
    const userColl = db.collection<{ _id: number }>('user');
    const collabColl = db.collection<TeachCollaboratorDoc>('teach.collaborators');

    return {
        databaseName: database,
        async listDocuments(domainId?: string) {
            const filter: Record<string, unknown> = domainId ? { domainId } : {};
            return docColl.find(filter).toArray();
        },
        async listExistingUserIds(uids: readonly number[]) {
            if (!uids.length) return new Set<number>();
            const rows = await userColl.find({ _id: { $in: [...uids] } }, { projection: { _id: 1 } }).toArray();
            return new Set(rows.map((row) => row._id));
        },
        async listCollaborators(domainId?: string) {
            const filter: Record<string, unknown> = domainId ? { domainId } : {};
            return collabColl.find(filter).toArray();
        },
        async ensureCollaboratorIndexes() {
            await Promise.all([
                collabColl.createIndex(
                    { domainId: 1, docType: 1, docId: 1, uid: 1 },
                    { unique: true, name: 'teach_collab_domain_doc_uid_unique' },
                ),
                collabColl.createIndex(
                    { domainId: 1, uid: 1, active: 1, docType: 1 },
                    { name: 'teach_collab_domain_uid_active_type' },
                ),
                collabColl.createIndex(
                    { domainId: 1, docType: 1, docId: 1, active: 1 },
                    { name: 'teach_collab_domain_doc_active' },
                ),
            ]);
        },
        async upsertCollaboratorEntry(entry, actorUid, now) {
            const docId = new ObjectId(entry.docId);
            const filter = {
                domainId: entry.domainId,
                docType: entry.docType,
                docId,
                uid: entry.uid,
            };
            const existing = await collabColl.findOne(filter);
            if (!existing) {
                await collabColl.insertOne({
                    _id: new ObjectId(),
                    domainId: entry.domainId,
                    docType: entry.docType,
                    docId,
                    uid: entry.uid,
                    active: true,
                    preset: entry.preset,
                    capabilities: [...entry.capabilities],
                    syncProblemVerify: entry.syncProblemVerify,
                    source: entry.source,
                    revision: 1,
                    grantedBy: entry.ownerUid || actorUid,
                    grantedAt: now,
                    updatedBy: actorUid,
                    updatedAt: now,
                });
                return 'inserted';
            }
            const capsSame =
                Array.isArray(existing.capabilities) &&
                existing.capabilities.length === entry.capabilities.length &&
                existing.capabilities.every((cap, idx) => cap === entry.capabilities[idx]);
            if (
                existing.active === true &&
                existing.preset === entry.preset &&
                capsSame &&
                existing.syncProblemVerify === entry.syncProblemVerify &&
                existing.source === entry.source
            ) {
                return 'unchanged';
            }
            const updated = await collabColl.findOneAndUpdate(
                { _id: existing._id, revision: existing.revision },
                {
                    $set: {
                        active: true,
                        preset: entry.preset,
                        capabilities: [...entry.capabilities],
                        syncProblemVerify: entry.syncProblemVerify,
                        source: entry.source,
                        updatedBy: actorUid,
                        updatedAt: now,
                    },
                    $unset: { revokedBy: 1, revokedAt: 1 },
                    $inc: { revision: 1 },
                },
                { returnDocument: 'after' },
            );
            if (!updated) throw new Error(`teach_collab_migrate_cas_conflict:${entry.domainId}:${entry.docId}:${entry.uid}`);
            return 'updated';
        },
        async verifyProblemPermitIndexes() {
            const issues: string[] = [];
            const collections = await db.listCollections({ name: 'problem.permits' }).toArray();
            if (!collections.length) return { ok: true, issues };
            const indexes = await db.collection('problem.permits').indexes();
            const hasActiveUnique = indexes.some(
                (idx) =>
                    idx.unique === true &&
                    idx.key?.domainId === 1 &&
                    idx.key?.pid === 1 &&
                    idx.key?.uid === 1,
            );
            if (!hasActiveUnique) {
                issues.push('problem.permits missing unique (domainId, pid, uid) index');
            }
            return { ok: issues.length === 0, issues };
        },
        async close() {
            await client.close();
        },
    };
}

const defaults: TeachCollabMigrateDependencies = {
    connect: connectTeachCollabMigrateStore,
    now: () => new Date(),
};

export async function runTeachCollabMigrateCommand(
    stage: string,
    reportInput: string,
    options: TeachCollabMigrateOptions,
    dependencies = defaults,
) {
    if (!['plan', 'apply', 'verify'].includes(stage)) {
        throw new Error('teach_collab_migrate_stage_invalid');
    }
    const uri = options.uri ?? '';
    const database = options.database ?? '';
    assertExplicitConnection(uri, database);
    const reportPath = path.resolve(reportInput);

    let plan: TeachCollabMigrationPlan | undefined;
    if (stage !== 'plan') {
        const raw = BSON.EJSON.parse(await fs.readFile(reportPath, 'utf8'), { relaxed: false });
        assertTeachCollabPlan(raw);
        if (raw.databaseName !== database) throw new Error('teach_collab_migrate_database_mismatch');
        plan = raw;
    }

    const store = await dependencies.connect(uri, database);
    try {
        if (stage === 'plan') {
            const now = dependencies.now();
            const first = await planTeachCollabMigration(store, { domainId: options.domain, now });
            const second = await planTeachCollabMigration(store, { domainId: options.domain, now });
            if (first.planFingerprint !== second.planFingerprint) {
                throw new Error('teach_collab_migrate_source_changed_during_plan');
            }
            await fs.writeFile(reportPath, BSON.EJSON.stringify(second, { relaxed: false }), { mode: 0o600, flag: 'wx' });
            return {
                stage,
                ok: true,
                reportPath,
                planFingerprint: second.planFingerprint,
                nonTargetHash: second.nonTargetHash,
                counts: second.counts,
                diagnostics: second.diagnostics,
            };
        }

        if (!plan) throw new Error('teach_collab_migrate_plan_missing');
        if (stage === 'apply') {
            const actorUid = Number(options.actor ?? 1);
            const result = await applyTeachCollabMigration(store, plan, {
                backupConfirmed: options.backupConfirmed,
                fingerprint: options.fingerprint ?? '',
                actorUid,
                now: dependencies.now(),
            });
            return {
                stage,
                ok: true,
                reportPath,
                planFingerprint: plan.planFingerprint,
                result,
            };
        }

        const verification = await verifyTeachCollabMigration(store, plan);
        return {
            stage,
            ok: verification.ok,
            reportPath,
            planFingerprint: plan.planFingerprint,
            verification,
        };
    } finally {
        await store.close();
    }
}

export function register(cli: CAC, dependencies = defaults): void {
    cli.command('teach:collab-migrate <stage> <report>')
        .option('--uri <uri>', 'Explicit MongoDB URI including the database path')
        .option('--database <name>', 'Exact database name; must match URI and report')
        .option('--domain <id>', 'Optional domain filter for scoped migration')
        .option('--fingerprint <sha256>', 'Exact plan SHA-256 fingerprint required by apply')
        .option('--backup-confirmed [value]', 'Explicit confirmation that database backups are completed')
        .option('--actor <uid>', 'Operator uid recorded in apply audit (defaults to 1)')
        .action(async (stage: string, report: string, options: TeachCollabMigrateOptions) => {
            const result = await runTeachCollabMigrateCommand(stage, report, options, dependencies);
            process.stdout.write(`${JSON.stringify(result)}\n`);
            if (!result.ok) throw new Error(`teach_collab_migrate_${stage}_failed`);
        });
}
