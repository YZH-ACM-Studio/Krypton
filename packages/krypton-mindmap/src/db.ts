import { Logger } from '@hydrooj/utils';
import { db, ObjectId } from 'hydrooj';
import type { ClientSession } from 'mongodb';
import { MindmapMigrationRequiredError } from './error';
import type { MindmapDoc, MindmapKind, MindmapNodeDoc } from './types';

const logger = new Logger('mindmap.db');

export const nodesColl = db.collection<MindmapNodeDoc>('mindmap.nodes');
export const mapsColl = db.collection<MindmapDoc>('mindmap.maps');
export const MINDMAP_V3_MARKER_ID = 'mindmap.migration_v3_done';
const MINDMAP_V3_SCHEMA_VERSION = 3;

const LEGACY_MAP_FIELDS = ['isDefault', 'ownerDomainId', 'ownerCourseId', 'visibility', 'ownerUids', 'virtualAttributionId'] as const;
const LEGACY_NODE_FIELDS = ['courseVisibility', 'coursePins', 'ownerUids', 'virtualAttributionId', 'problemIds'] as const;
const PUBLIC_VISIBILITIES = new Set(['draft', 'teachers_only', 'public']);

let ensureIndexesPromise: Promise<void> | null = null;
let schemaVerified = false;

export function resetMindmapSchemaCheckCache(): void {
    schemaVerified = false;
}

interface WritableSystemCollection {
    findOne(filter: Record<string, unknown>, options?: Record<string, unknown>): Promise<Record<string, unknown> | null>;
    updateOne(
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: Record<string, unknown>,
    ): Promise<unknown>;
}

/**
 * Resolve the writable `system` collection when backed by MongoDB or a full mock.
 * Isolated unit-test harnesses that only mock `mindmap.maps`/`mindmap.nodes` return null
 * so they continue running full legacy-field checks without crashing or bypassing detection.
 */
function tryGetWritableSystemCollection(): WritableSystemCollection | null {
    let coll: unknown;
    try {
        coll = db.collection<Record<string, unknown>>('system');
    } catch (error) {
        if (error instanceof Error && /unexpected collection/i.test(error.message)) {
            return null;
        }
        throw error;
    }
    if (
        !coll ||
        typeof (coll as WritableSystemCollection).findOne !== 'function' ||
        typeof (coll as WritableSystemCollection).updateOne !== 'function'
    ) {
        return null;
    }
    return coll as WritableSystemCollection;
}

function isValidV3SchemaMarker(marker: Record<string, unknown> | null | undefined): boolean {
    if (!marker || typeof marker !== 'object') return false;
    const value = marker.value as Record<string, unknown> | undefined;
    return Boolean(value && typeof value === 'object' && value.schemaVersion === MINDMAP_V3_SCHEMA_VERSION);
}

async function persistFreshInstallV3Marker(
    systemColl: WritableSystemCollection,
    session?: ClientSession,
): Promise<void> {
    await systemColl.updateOne(
        { _id: MINDMAP_V3_MARKER_ID },
        {
            $setOnInsert: {
                value: {
                    schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
                    freshInstall: true,
                    initializedAt: new Date().toISOString(),
                },
            },
        },
        { upsert: true, ...sessionOpt(session) },
    );
}

export async function ensureIndexes(): Promise<void> {
    if (!ensureIndexesPromise) {
        const pending: Promise<void> = Promise.all([
            // mindmap.maps indexes (3)
            mapsColl.createIndex(
                { kind: 1, publicVisibility: 1, order: 1, _id: 1 },
                { name: 'mindmap_public_visibility_order' },
            ),
            mapsColl.createIndex(
                { kind: 1, domainId: 1, ownerUid: 1, updatedAt: -1 },
                { name: 'mindmap_teacher_domain_owner_updated' },
            ),
            mapsColl.createIndex(
                { kind: 1, ownerUid: 1 },
                { name: 'mindmap_kind_owner' },
            ),
            // mindmap.nodes indexes (5)
            nodesColl.createIndex(
                { mapId: 1, parentId: 1, order: 1, _id: 1 },
                { name: 'mindmap_nodes_tree_order' },
            ),
            nodesColl.createIndex(
                { mapId: 1, tags: 1 },
                { name: 'mindmap_nodes_map_tags' },
            ),
            nodesColl.createIndex(
                { mapId: 1, parentId: 1 },
                { unique: true, partialFilterExpression: { parentId: null }, name: 'mindmap_one_root_per_map' },
            ),
            nodesColl.createIndex(
                { mapId: 1, sourcePublicNodeId: 1 },
                {
                    unique: true,
                    partialFilterExpression: { sourcePublicNodeId: { $type: 'objectId' } },
                    name: 'mindmap_nodes_source_public',
                },
            ),
            nodesColl.createIndex(
                { mapId: 1, problemDocIds: 1 },
                { name: 'mindmap_nodes_problem_doc_ids' },
            ),
        ])
            .then(async () => {
                // On a brand-new empty DB, stamp the v3 marker so subsequent reads/writes cache cleanly
                // without ever stamping a half-migrated non-empty DB.
                const systemColl = tryGetWritableSystemCollection();
                if (
                    systemColl &&
                    typeof mapsColl.findOne === 'function' &&
                    typeof nodesColl.findOne === 'function'
                ) {
                    const [marker, anyMap, anyNode] = await Promise.all([
                        systemColl.findOne({ _id: MINDMAP_V3_MARKER_ID }, { projection: { _id: 1, value: 1 } }),
                        mapsColl.findOne({}, { projection: { _id: 1 } }),
                        nodesColl.findOne({}, { projection: { _id: 1 } }),
                    ]);
                    if (!isValidV3SchemaMarker(marker) && !anyMap && !anyNode) {
                        await persistFreshInstallV3Marker(systemColl);
                    }
                }
            })
            .catch((error) => {
                if (ensureIndexesPromise === pending) ensureIndexesPromise = null;
                throw error;
            });
        ensureIndexesPromise = pending;
    }
    return ensureIndexesPromise;
}

function sessionOpt(session?: ClientSession): { session?: ClientSession } {
    return session ? { session } : {};
}

function isObjectIdValue(value: unknown): value is ObjectId {
    return value instanceof ObjectId;
}

function isValidDate(value: unknown): value is Date {
    return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * Fail-closed check for any unmigrated or half-migrated legacy single-tree documents.
 * Never backfills on read/write paths; throws HTTP 503 MindmapMigrationRequiredError.
 * Caches positive verification once the persisted v3 marker is confirmed with zero legacy docs.
 */
export async function assertMindmapSchemaMigrated(session?: ClientSession): Promise<void> {
    if (schemaVerified) return;
    const opts = { projection: { _id: 1 }, ...sessionOpt(session) };
    const systemColl = tryGetWritableSystemCollection();
    const [legacyMap, legacyNode, anyMap, anyNode, marker] = await Promise.all([
        mapsColl.findOne(
            {
                $or: [
                    { kind: { $exists: false } },
                    { kind: { $nin: ['public', 'teacher'] } },
                    { isDefault: { $exists: true } },
                    { ownerDomainId: { $exists: true } },
                    { ownerCourseId: { $exists: true } },
                    { visibility: { $exists: true } },
                    { ownerUids: { $exists: true } },
                    { virtualAttributionId: { $exists: true } },
                ],
            } as any,
            opts,
        ),
        nodesColl.findOne(
            {
                $or: [
                    { courseVisibility: { $exists: true } },
                    { coursePins: { $exists: true } },
                    { ownerUids: { $exists: true } },
                    { virtualAttributionId: { $exists: true } },
                    { problemIds: { $exists: true } },
                ],
            } as any,
            opts,
        ),
        systemColl ? mapsColl.findOne({}, opts) : Promise.resolve(null),
        systemColl ? nodesColl.findOne({}, opts) : Promise.resolve(null),
        systemColl
            ? systemColl.findOne({ _id: MINDMAP_V3_MARKER_ID }, { projection: { _id: 1, value: 1 }, ...sessionOpt(session) })
            : Promise.resolve(null),
    ]);
    if (legacyMap || legacyNode) {
        throw new MindmapMigrationRequiredError();
    }
    if (systemColl) {
        const hasValidMarker = isValidV3SchemaMarker(marker);
        const hasAnyData = Boolean(anyMap || anyNode);
        if (hasAnyData && !hasValidMarker) {
            throw new MindmapMigrationRequiredError();
        }
        if (hasValidMarker) {
            schemaVerified = true;
        }
    }
}

/** Validate a loaded map document against the multi-map dual-track schema (fail closed). */
export function assertValidMindmapDoc(raw: unknown): MindmapDoc {
    if (!raw || typeof raw !== 'object') {
        throw new MindmapMigrationRequiredError();
    }
    const doc = raw as Record<string, unknown>;
    for (const legacyField of LEGACY_MAP_FIELDS) {
        if (Object.hasOwn(doc, legacyField)) {
            throw new MindmapMigrationRequiredError();
        }
    }
    if (doc.kind !== 'public' && doc.kind !== 'teacher') {
        throw new MindmapMigrationRequiredError();
    }
    if (
        !isObjectIdValue(doc._id) ||
        !isObjectIdValue(doc.rootNodeId) ||
        typeof doc.title !== 'string' ||
        !doc.title.trim() ||
        (doc.layoutDirection !== 'RIGHT' && doc.layoutDirection !== 'DOWN') ||
        typeof doc.order !== 'number' ||
        !Number.isFinite(doc.order) ||
        !isValidDate(doc.createdAt) ||
        !isValidDate(doc.updatedAt)
    ) {
        throw new Error(`mindmap document malformed id=${String(doc._id)}`);
    }
    if (doc.description !== undefined && typeof doc.description !== 'string') {
        throw new Error(`mindmap description malformed id=${doc._id.toHexString()}`);
    }
    if (doc.kind === 'public') {
        if (typeof doc.publicVisibility !== 'string' || !PUBLIC_VISIBILITIES.has(doc.publicVisibility)) {
            throw new Error(`public mindmap visibility malformed id=${doc._id.toHexString()}`);
        }
        if (Object.hasOwn(doc, 'domainId') && doc.domainId !== undefined) {
            throw new Error(`public mindmap must not carry domainId id=${doc._id.toHexString()}`);
        }
        if (doc.ownerUid !== undefined && doc.ownerUid !== null) {
            if (typeof doc.ownerUid !== 'number' || !Number.isSafeInteger(doc.ownerUid) || doc.ownerUid < 1) {
                throw new Error(`public mindmap ownerUid malformed id=${doc._id.toHexString()}`);
            }
        }
        return doc as unknown as MindmapDoc;
    }
    if (typeof doc.domainId !== 'string' || !doc.domainId.trim()) {
        throw new Error(`teacher mindmap domainId malformed id=${doc._id.toHexString()}`);
    }
    if (typeof doc.ownerUid !== 'number' || !Number.isSafeInteger(doc.ownerUid) || doc.ownerUid < 1) {
        throw new Error(`teacher mindmap ownerUid malformed id=${doc._id.toHexString()}`);
    }
    if (Object.hasOwn(doc, 'publicVisibility') && doc.publicVisibility !== undefined) {
        throw new Error(`teacher mindmap must not carry publicVisibility id=${doc._id.toHexString()}`);
    }
    if (doc.sourcePublicMapId !== undefined && doc.sourcePublicMapId !== null && !isObjectIdValue(doc.sourcePublicMapId)) {
        throw new Error(`teacher mindmap sourcePublicMapId malformed id=${doc._id.toHexString()}`);
    }
    if (doc.sourcePublicMapSyncedAt !== undefined && doc.sourcePublicMapSyncedAt !== null && !isValidDate(doc.sourcePublicMapSyncedAt)) {
        throw new Error(`teacher mindmap sourcePublicMapSyncedAt malformed id=${doc._id.toHexString()}`);
    }
    return doc as unknown as MindmapDoc;
}

/** Validate a loaded node document against its parent map kind (fail closed). */
export function assertValidMindmapNodeDoc(raw: unknown, mapKind: MindmapKind): MindmapNodeDoc {
    if (!raw || typeof raw !== 'object') {
        throw new MindmapMigrationRequiredError();
    }
    const node = raw as Record<string, unknown>;
    for (const legacyField of LEGACY_NODE_FIELDS) {
        if (Object.hasOwn(node, legacyField)) {
            throw new MindmapMigrationRequiredError();
        }
    }
    if (
        !isObjectIdValue(node._id) ||
        !isObjectIdValue(node.mapId) ||
        (node.parentId !== null && !isObjectIdValue(node.parentId)) ||
        typeof node.topic !== 'string' ||
        typeof node.order !== 'number' ||
        !Number.isFinite(node.order) ||
        !Array.isArray(node.tags) ||
        !isValidDate(node.createdAt) ||
        !isValidDate(node.updatedAt)
    ) {
        throw new Error(`mindmap node malformed id=${String(node._id)}`);
    }
    if (mapKind === 'public') {
        if (node.tags.some((tag) => typeof tag !== 'string')) {
            throw new TypeError(`public mindmap node tags malformed id=${node._id.toHexString()}`);
        }
        if (Object.hasOwn(node, 'problemDocIds') && node.problemDocIds !== undefined) {
            throw new Error(`public mindmap node must not carry problemDocIds id=${node._id.toHexString()}`);
        }
        if (Object.hasOwn(node, 'sourcePublicNodeId') && node.sourcePublicNodeId !== undefined) {
            throw new Error(`public mindmap node must not carry sourcePublicNodeId id=${node._id.toHexString()}`);
        }
    } else {
        if (node.tags.length > 0) {
            throw new Error(`teacher mindmap node must have empty tags id=${node._id.toHexString()}`);
        }
        if (!Array.isArray(node.problemDocIds)) {
            throw new TypeError(`teacher mindmap node problemDocIds missing id=${node._id.toHexString()}`);
        }
        for (const docId of node.problemDocIds) {
            if (typeof docId !== 'number' || !Number.isSafeInteger(docId) || docId < 1) {
                throw new Error(`teacher mindmap node problemDocIds malformed id=${node._id.toHexString()}`);
            }
        }
        if (node.sourcePublicNodeId !== undefined && node.sourcePublicNodeId !== null && !isObjectIdValue(node.sourcePublicNodeId)) {
            throw new Error(`teacher mindmap node sourcePublicNodeId malformed id=${node._id.toHexString()}`);
        }
    }
    return node as unknown as MindmapNodeDoc;
}

export async function rollbackMapCreation(mapId: ObjectId, cause: unknown, context: string): Promise<never> {
    const rollbackErrors: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            await nodesColl.deleteMany({ mapId });
        } catch (error) {
            rollbackErrors.push(error);
        }
        try {
            await mapsColl.deleteOne({ _id: mapId });
        } catch (error) {
            rollbackErrors.push(error);
        }
        try {
            const [remainingNodes, remainingMap] = await Promise.all([
                nodesColl.countDocuments({ mapId }),
                mapsColl.findOne({ _id: mapId }, { projection: { _id: 1 } }),
            ]);
            if (remainingNodes === 0 && !remainingMap) throw cause;
            rollbackErrors.push(
                new Error(`mindmap ${context} rollback incomplete map=${mapId} remainingNodes=${remainingNodes} remainingMap=${remainingMap ? 'yes' : 'no'}`),
            );
        } catch (error) {
            if (error === cause) throw error;
            rollbackErrors.push(error);
        }
    }
    throw new AggregateError([cause, ...rollbackErrors], `mindmap ${context} left an unverified partial write map=${mapId}`);
}

async function shouldStampFreshV3MarkerBeforeInsert(
    systemColl: WritableSystemCollection | null,
    session?: ClientSession,
): Promise<boolean> {
    if (schemaVerified || !systemColl) return false;
    const opts = { projection: { _id: 1 }, ...sessionOpt(session) };
    const [marker, anyMap, anyNode] = await Promise.all([
        systemColl.findOne({ _id: MINDMAP_V3_MARKER_ID }, { projection: { _id: 1, value: 1 }, ...sessionOpt(session) }),
        mapsColl.findOne({}, opts),
        nodesColl.findOne({}, opts),
    ]);
    return !isValidV3SchemaMarker(marker) && !anyMap && !anyNode;
}

/** Insert a fresh mindmap and its root node with standalone rollback compensation. */
export async function insertMapWithRoot(map: MindmapDoc, root: MindmapNodeDoc, session?: ClientSession): Promise<void> {
    if (!root.mapId.equals(map._id) || !root._id.equals(map.rootNodeId) || root.parentId !== null) {
        throw new Error(`mindmap map/root identity mismatch map=${map._id} root=${root._id}`);
    }
    const systemColl = tryGetWritableSystemCollection();
    const [existingMap, existingNodes, shouldWriteFreshMarker] = await Promise.all([
        mapsColl.findOne({ _id: map._id }, sessionOpt(session)),
        nodesColl.countDocuments({ mapId: map._id }, sessionOpt(session)),
        shouldStampFreshV3MarkerBeforeInsert(systemColl, session),
    ]);
    if (existingMap || existingNodes) throw new Error(`mindmap create id collision map=${map._id} nodes=${existingNodes}`);
    try {
        if (session) {
            await mapsColl.insertOne(map, { session });
            await nodesColl.insertOne(root, { session });
        } else {
            await mapsColl.insertOne(map);
            await nodesColl.insertOne(root);
        }
        if (shouldWriteFreshMarker && systemColl) {
            await persistFreshInstallV3Marker(systemColl, session);
        }
    } catch (error) {
        if (session) throw error;
        await rollbackMapCreation(map._id, error, 'create');
    }
}

/** Insert a fresh mindmap and all of its nodes (used by CoW fork and teacher clone). */
export async function insertMapWithNodes(map: MindmapDoc, nodes: MindmapNodeDoc[], session?: ClientSession): Promise<void> {
    if (!nodes.length) {
        throw new Error(`mindmap insert requires at least root node map=${map._id}`);
    }
    const rootNodes = nodes.filter((node) => node.parentId === null);
    if (rootNodes.length !== 1 || !rootNodes[0]._id.equals(map.rootNodeId)) {
        throw new Error(`mindmap map/root identity mismatch map=${map._id}`);
    }
    if (nodes.some((node) => !node.mapId.equals(map._id))) {
        throw new Error(`mindmap nodes belong to another map map=${map._id}`);
    }
    const systemColl = tryGetWritableSystemCollection();
    const [existingMap, existingNodes, shouldWriteFreshMarker] = await Promise.all([
        mapsColl.findOne({ _id: map._id }, sessionOpt(session)),
        nodesColl.countDocuments({ mapId: map._id }, sessionOpt(session)),
        shouldStampFreshV3MarkerBeforeInsert(systemColl, session),
    ]);
    if (existingMap || existingNodes) throw new Error(`mindmap create id collision map=${map._id} nodes=${existingNodes}`);
    try {
        if (session) {
            await mapsColl.insertOne(map, { session });
            await nodesColl.insertMany(nodes, { session });
        } else {
            await mapsColl.insertOne(map);
            await nodesColl.insertMany(nodes);
        }
        if (shouldWriteFreshMarker && systemColl) {
            await persistFreshInstallV3Marker(systemColl, session);
        }
    } catch (error) {
        if (session) throw error;
        await rollbackMapCreation(map._id, error, 'insertMany');
    }
}

/**
 * Verify fresh-install consistency without creating legacy single-tree artifacts.
 * An empty multi-map database is valid out of the box.
 */
export async function verifyEmptyOrMigratedOnInstall(): Promise<void> {
    const [nodeCount, mapCount] = await Promise.all([nodesColl.estimatedDocumentCount(), mapsColl.estimatedDocumentCount()]);
    if (nodeCount === 0 && mapCount === 0) {
        logger.info('mindmap collections empty and ready for multi-map dual-track model');
        return;
    }
    if (nodeCount === 0 || mapCount === 0) {
        throw new Error(`mindmap collections disagree nodes=${nodeCount} maps=${mapCount}; explicit migration is required`);
    }
    await assertMindmapSchemaMigrated();
}
