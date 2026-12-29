import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
    BSON,
    MongoClient,
    ObjectId,
    type Db,
    type Document,
    type IndexDescriptionInfo,
} from 'mongodb';
import mongoUri from 'mongodb-uri';
import { Logger } from '@hydrooj/utils';

import { load } from '../options';
import { courseKindClause } from './training-kind';

export const MINDMAP_V3_SCHEMA_VERSION = 3;
export const MINDMAP_V3_CONFIRM_PREFIX = 'APPLY:mindmap-migrate-v3:';
export const MINDMAP_V3_MARKER_ID = 'mindmap.migration_v3_done';
export const MAX_TEACHER_NODE_PROBLEMS = 500;
export const VIRTUAL_ATTRIBUTIONS_COLLECTION = 'krypton.virtualAttributions';

const TYPE_PROBLEM = 10;
const TYPE_TRAINING = 40;
const NAMESPACE_NOT_FOUND = 26;
const INDEX_NOT_FOUND = 27;
const DEFAULT_PRIVATE_DOMAIN = 'system';
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const POSITIVE_INT_STRING = /^[1-9]\d*$/;

const LEGACY_MAP_FIELDS = [
    'isDefault',
    'ownerDomainId',
    'ownerCourseId',
    'visibility',
    'ownerUids',
    'virtualAttributionId',
] as const;

const LEGACY_NODE_FIELDS = [
    'courseVisibility',
    'coursePins',
    'ownerUids',
    'virtualAttributionId',
    'problemIds',
] as const;

export interface MindmapV3IndexDefinition {
    collection: 'mindmap.maps' | 'mindmap.nodes';
    name: string;
    key: Record<string, 1 | -1>;
    unique?: boolean;
    partialFilterExpression?: Record<string, unknown>;
}

/** Exact 8 v3 indexes matching packages/krypton-mindmap/src/db.ts. */
export const MINDMAP_V3_INDEXES: readonly MindmapV3IndexDefinition[] = [
    // mindmap.maps (3)
    {
        collection: 'mindmap.maps',
        name: 'mindmap_public_visibility_order',
        key: { kind: 1, publicVisibility: 1, order: 1, _id: 1 },
    },
    {
        collection: 'mindmap.maps',
        name: 'mindmap_teacher_domain_owner_updated',
        key: { kind: 1, domainId: 1, ownerUid: 1, updatedAt: -1 },
    },
    {
        collection: 'mindmap.maps',
        name: 'mindmap_kind_owner',
        key: { kind: 1, ownerUid: 1 },
    },
    // mindmap.nodes (5)
    {
        collection: 'mindmap.nodes',
        name: 'mindmap_nodes_tree_order',
        key: { mapId: 1, parentId: 1, order: 1, _id: 1 },
    },
    {
        collection: 'mindmap.nodes',
        name: 'mindmap_nodes_map_tags',
        key: { mapId: 1, tags: 1 },
    },
    {
        collection: 'mindmap.nodes',
        name: 'mindmap_one_root_per_map',
        key: { mapId: 1, parentId: 1 },
        unique: true,
        partialFilterExpression: { parentId: null },
    },
    {
        collection: 'mindmap.nodes',
        name: 'mindmap_nodes_source_public',
        key: { mapId: 1, sourcePublicNodeId: 1 },
        unique: true,
        partialFilterExpression: { sourcePublicNodeId: { $type: 'objectId' } },
    },
    {
        collection: 'mindmap.nodes',
        name: 'mindmap_nodes_problem_doc_ids',
        key: { mapId: 1, problemDocIds: 1 },
    },
] as const;

export const MINDMAP_V3_RETIRED_INDEXES: Readonly<Record<'mindmap.maps' | 'mindmap.nodes', readonly string[]>> = {
    'mindmap.maps': [
        'visibility_1_title_1__id_1',
        'mindmap_one_default_map',
        'mindmap_one_map_per_course',
    ],
    'mindmap.nodes': [
        'mindmap_legacy_course_pins',
        'mapId_1_parentId_1_order_1__id_1',
        'mapId_1_tags_1',
    ],
};

const logger = new Logger('mindmap-v3-migration');

export class MindmapV3MigrationError extends Error {
    readonly code: string;

    readonly issues: readonly string[];

    readonly details?: unknown;

    constructor(message: string, code = 'MINDMAP_V3_MIGRATION_FAILED', issues: readonly string[] = [], details?: unknown) {
        super(issues.length > 0 ? `${message}\n${issues.join('\n')}` : message);
        this.name = 'MindmapV3MigrationError';
        this.code = code;
        this.issues = issues;
        this.details = details;
    }
}

export interface MindmapV3IndexSpec {
    name: string;
    key: Record<string, number>;
    unique?: boolean;
    partialFilterExpression?: Record<string, unknown>;
}

export interface MindmapV3SchemaMarker {
    _id: string;
    value: Record<string, unknown>;
}

export interface MindmapV3RawMap {
    _id: ObjectId;
    kind?: string;
    title?: string;
    description?: string;
    rootNodeId?: ObjectId;
    layoutDirection?: 'RIGHT' | 'DOWN';
    order?: number;
    publicVisibility?: string;
    domainId?: string;
    ownerUid?: number | null;
    sourcePublicMapId?: ObjectId | null;
    sourcePublicMapSyncedAt?: Date | null;
    visibility?: string;
    isDefault?: boolean;
    ownerDomainId?: string;
    ownerCourseId?: ObjectId;
    ownerUids?: number[];
    virtualAttributionId?: ObjectId;
    createdAt?: Date;
    updatedAt?: Date;
    [key: string]: unknown;
}

export interface MindmapV3RawNode {
    _id: ObjectId;
    mapId?: ObjectId;
    parentId?: ObjectId | null;
    topic?: string;
    description?: string;
    color?: string;
    layoutSide?: 'left' | 'right';
    order?: number;
    tags?: string[];
    problemIds?: string[];
    problemDocIds?: number[];
    sourcePublicNodeId?: ObjectId | null;
    courseVisibility?: string;
    ownerUids?: number[];
    coursePins?: unknown[];
    virtualAttributionId?: ObjectId;
    createdAt?: Date;
    updatedAt?: Date;
    [key: string]: unknown;
}

export interface MindmapV3SourceProblem {
    _id: ObjectId;
    domainId: string;
    docId: number;
    pid?: string | number;
    title?: string;
    owner?: number;
    hidden?: boolean;
    archivedAt?: Date;
    schoolBank?: unknown;
    tag?: unknown[];
    knowledgeNodeIds?: unknown[];
    knowledgeMapId?: ObjectId;
    authoringMode?: string;
    managedAuthoring?: {
        selectedMindmapNodeIds?: unknown[];
        [key: string]: unknown;
    };
    virtualAttributionId?: ObjectId;
}

export interface MindmapV3SourceCourse {
    _id: ObjectId;
    domainId: string;
    docId: ObjectId;
    title?: string;
    owner: number;
    maintainer?: number[];
    knowledgeCourseNodeId?: ObjectId;
    mindmapId?: ObjectId;
    dag?: unknown[];
    virtualAttributionId?: ObjectId;
}

export interface MindmapV3Snapshot {
    maps: MindmapV3RawMap[];
    nodes: MindmapV3RawNode[];
    problems: MindmapV3SourceProblem[];
    courses: MindmapV3SourceCourse[];
    virtualUserUids: number[];
    virtualAttributionsCollection: {
        exists: boolean;
        count: number;
    };
    v3Marker: MindmapV3SchemaMarker | null;
    mapIndexes: MindmapV3IndexSpec[];
    nodeIndexes: MindmapV3IndexSpec[];
}

export interface MindmapV3TargetPublicMap {
    _id: ObjectId;
    kind: 'public';
    title: string;
    description?: string;
    rootNodeId: ObjectId;
    layoutDirection: 'RIGHT' | 'DOWN';
    order: number;
    publicVisibility: 'public' | 'teachers_only';
    ownerUid: null;
    createdAt: Date;
    updatedAt: Date;
}

export interface MindmapV3TargetTeacherMap {
    _id: ObjectId;
    kind: 'teacher';
    domainId: string;
    ownerUid: number;
    title: string;
    description?: string;
    rootNodeId: ObjectId;
    layoutDirection: 'RIGHT' | 'DOWN';
    order: number;
    sourcePublicMapId: null;
    sourcePublicMapSyncedAt: null;
    createdAt: Date;
    updatedAt: Date;
}

export type MindmapV3TargetMap = MindmapV3TargetPublicMap | MindmapV3TargetTeacherMap;

export interface MindmapV3TargetNode {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    color?: string;
    layoutSide?: 'left' | 'right';
    order: number;
    tags: string[];
    sourcePublicNodeId?: null;
    problemDocIds?: number[];
    createdAt: Date;
    updatedAt: Date;
}

export interface MindmapV3NodeWrite {
    mode: 'update' | 'insert';
    sourceNodeId: ObjectId | null;
    expectedMapId: ObjectId | null;
    expectedUpdatedAt: Date | null;
    target: MindmapV3TargetNode;
}

export interface MindmapV3ProblemUpdate {
    _id: ObjectId;
    domainId: string;
    docId: number;
    expected: {
        hasKnowledgeMapId: boolean;
        knowledgeMapId?: ObjectId;
        hasVirtualAttributionId: boolean;
        hasSchoolBank: boolean;
        schoolBank?: unknown;
        hasKnowledgeNodeIds: boolean;
        knowledgeNodeIds?: unknown[];
    };
    set: Record<string, unknown>;
    unset: string[];
    unsetOrphanSchoolBank: boolean;
}

export interface MindmapV3CourseUpdate {
    _id: ObjectId;
    domainId: string;
    docId: ObjectId;
    expectedKnowledgeCourseNodeId?: ObjectId;
    expectedHasVirtualAttributionId: boolean;
    set: Record<string, unknown>;
    unset: string[];
    remappedDagNodes: number;
}

export interface MindmapV3OrphanSchoolBankProblem {
    domainId: string;
    docId: number;
    pid: string;
    title: string;
    owner: number | null;
    hidden: boolean;
    sharedBy: number | null;
    sharedAt: string | null;
    previousKnowledgeNodeIds: string[];
    reason: 'no_published_public_node' | 'only_private_nodes' | 'archived_problem';
}

export interface MindmapV3UnmappedPublicProblem {
    domainId: string;
    docId: number;
    pid: string;
    title: string;
    owner: number | null;
    previousKnowledgeNodeIds: string[];
}

export interface MindmapV3DroppedLegacyProblemId {
    nodeId: string;
    topic: string;
    rawProblemId: string;
    domainId?: string;
    docId?: number;
    reason: 'invalid_doc_id' | 'problem_not_found' | 'problem_archived' | 'not_in_teacher_domain';
}

export interface MindmapV3RootLevelProblemId {
    nodeId: string;
    topic: string;
    rawProblemId: string;
    domainId: string;
    docId: number;
    pid: string;
    title: string;
}

export interface MindmapV3PrivateNodeResolution {
    sourceNodeId: string;
    topic: string;
    domainId: string;
    targetMapId: string;
    targetRootNodeId: string;
    sourceOwnerUids: number[];
    boundCourseOwners: number[];
    resolvedOwnerUid: number | null;
    resolution: 'override' | 'single_owner_uid' | 'bound_course_owner' | 'multi_owner_course_tiebreak' | 'conflict';
    droppedOwnerUids: number[];
    clonedForCrossDomain: boolean;
}

export interface MindmapV3Blocker {
    code: string;
    message: string;
    nodeId?: string;
    domainId?: string;
    details?: Record<string, unknown>;
}

export interface MindmapV3Warning {
    code: string;
    message: string;
    nodeId?: string;
    domainId?: string;
    details?: Record<string, unknown>;
}

export interface MindmapV3PlanOptions {
    privateOwnerOverrides?: Record<string, number>;
}

export interface MindmapV3LegacyCleanupReport {
    virtualAttributionsCollection: {
        exists: boolean;
        count: number;
        dropOnApply: boolean;
    };
    virtualAttributionFieldCounts: {
        maps: number;
        nodes: number;
        problems: number;
        courses: number;
    };
    knowledgeMapIdProblemCount: number;
    legacyNodeProblemIdsCount: number;
    legacyCourseBindingCount: number;
    retiredMapIndexesPresent: string[];
    retiredNodeIndexesPresent: string[];
}

export interface MindmapV3MigrationPlan {
    schemaVersion: number;
    fingerprint: string;
    options: {
        privateOwnerOverrides: Record<string, number>;
    };
    blockers: MindmapV3Blocker[];
    warnings: MindmapV3Warning[];
    sourceSummary: {
        legacyMapId: string | null;
        legacyRootNodeId: string | null;
        sourceMapCount: number;
        sourceNodeCount: number;
        sourceProblemCount: number;
        sourceCourseCount: number;
        publicCourseNodes: number;
        hiddenCourseNodes: number;
        privateCourseNodes: number;
    };
    privateNodeResolutions: MindmapV3PrivateNodeResolution[];
    deletedLegacyMapId: ObjectId | null;
    deletedLegacyRootNodeId: ObjectId | null;
    targetMaps: MindmapV3TargetMap[];
    nodeWrites: MindmapV3NodeWrite[];
    problemUpdates: MindmapV3ProblemUpdate[];
    courseUpdates: MindmapV3CourseUpdate[];
    orphanSchoolBankProblems: MindmapV3OrphanSchoolBankProblem[];
    unmappedLegacyPublicProblems: MindmapV3UnmappedPublicProblem[];
    droppedLegacyProblemIds: MindmapV3DroppedLegacyProblemId[];
    rootLevelProblemIds: MindmapV3RootLevelProblemId[];
    legacyCleanup: MindmapV3LegacyCleanupReport;
    sourceDigest: string;
}

export interface MindmapV3ApplyGates {
    actor: number;
    fingerprint: string;
    confirm: string;
    backupConfirmed: boolean;
    serviceStopped: boolean;
    backupMetadata?: Record<string, unknown>;
}

export interface MindmapV3ApplyReport {
    schemaVersion: number;
    fingerprint: string;
    actor: number;
    appliedAt: string;
    counts: {
        publicMapsInserted: number;
        teacherMapsInserted: number;
        nodesUpdated: number;
        nodesInserted: number;
        legacyRootDeleted: number;
        legacyMapDeleted: number;
        problemsUpdated: number;
        orphanSchoolBankUnset: number;
        coursesUpdated: number;
        coursesDagRemapped: number;
        retiredIndexesDropped: number;
        v3IndexesEnsured: number;
        virtualAttributionsDropped: boolean;
    };
    orphanSchoolBankProblems: MindmapV3OrphanSchoolBankProblem[];
}

export interface MindmapV3VerifyReport {
    ok: true;
    schemaVersion: number;
    fingerprint: string | null;
    checks: {
        schemaMigratedGate: true;
        zeroLegacyFields: true;
        treeIntegrity: true;
        zeroOrphanCourseBindings: true;
        zeroOrphanSchoolBank: true;
        publicOnlyKnowledgeNodeRefs: true;
        allEightV3IndexesPresent: true;
        virtualAttributionsCleaned: true;
        schemaMarkerPresent: true;
    };
    counts: {
        publicMaps: number;
        teacherMaps: number;
        nodes: number;
        problemsChecked: number;
        schoolBankProblems: number;
        boundCourses: number;
        v3IndexesVerified: number;
    };
}

export interface MindmapV3MigrationRepository {
    snapshot(): Promise<MindmapV3Snapshot>;
    dropIndex(collection: 'mindmap.maps' | 'mindmap.nodes', name: string): Promise<'dropped' | 'absent'>;
    ensureIndex(spec: MindmapV3IndexDefinition): Promise<void>;
    insertMap(doc: MindmapV3TargetMap): Promise<void>;
    updateNodeCas(
        id: ObjectId,
        expectedMapId: ObjectId,
        expectedUpdatedAt: Date,
        replacement: MindmapV3TargetNode,
    ): Promise<void>;
    insertNode(doc: MindmapV3TargetNode): Promise<void>;
    deleteLegacyRootNode(id: ObjectId, expectedMapId: ObjectId): Promise<number>;
    deleteLegacyMap(id: ObjectId, expectedRootNodeId: ObjectId): Promise<number>;
    updateProblemCas(update: MindmapV3ProblemUpdate): Promise<void>;
    updateCourseCas(update: MindmapV3CourseUpdate): Promise<void>;
    dropVirtualAttributionsCollection(): Promise<boolean>;
    writeSchemaMarker(marker: MindmapV3SchemaMarker): Promise<void>;
    writeAudit(record: Record<string, unknown>): Promise<void>;
    close?: () => Promise<void>;
}

/* ─── Deterministic canonical JSON, hashing, and atomic I/O ─── */

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => canonicalize(item));
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            const entry = (value as Record<string, unknown>)[key];
            if (entry !== undefined) sorted[key] = canonicalize(entry);
        }
        return sorted;
    }
    return value;
}

export function canonicalJson(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

export function sha256(value: string | Buffer): string {
    return createHash('sha256').update(value).digest('hex');
}

export async function writeFileAtomic(filename: string, content: string): Promise<void> {
    const resolved = path.resolve(filename);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const temporary = `${resolved}.tmp-${process.pid}-${Date.now()}`;
    await fs.writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, resolved);
}

export async function writeJsonAtomic(filename: string, value: unknown): Promise<void> {
    await writeFileAtomic(filename, `${JSON.stringify(value, null, 2)}\n`);
}

/* ─── Value helpers ─── */

function hex(id: ObjectId): string {
    return id.toHexString();
}

function compareText(left: string, right: string): number {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
}

function compareHex(left: ObjectId, right: ObjectId): number {
    return compareText(hex(left), hex(right));
}

function isObjectId(value: unknown): value is ObjectId {
    return value instanceof ObjectId;
}

function isValidDate(value: unknown): value is Date {
    return value instanceof Date && !Number.isNaN(value.getTime());
}

function isPositiveSafeInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function idHex(value: unknown): string | null {
    if (value instanceof ObjectId) return value.toHexString();
    if (typeof value === 'string' && ObjectId.isValid(value)) return new ObjectId(value).toHexString();
    return null;
}

function cloneValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
    if (value && typeof value === 'object') {
        const copy: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
            if (entry !== undefined) copy[key] = cloneValue(entry);
        }
        return copy as T;
    }
    return value;
}

function sameValue(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) {
        return left instanceof ObjectId && right instanceof ObjectId && left.equals(right);
    }
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right)
            && left.length === right.length
            && left.every((item, index) => sameValue(item, right[index]));
    }
    if (left && right && typeof left === 'object' && typeof right === 'object') {
        const lRec = left as Record<string, unknown>;
        const rRec = right as Record<string, unknown>;
        const lKeys = Object.keys(lRec).filter((key) => lRec[key] !== undefined).sort();
        const rKeys = Object.keys(rRec).filter((key) => rRec[key] !== undefined).sort();
        return lKeys.length === rKeys.length
            && lKeys.every((key, index) => key === rKeys[index] && sameValue(lRec[key], rRec[key]));
    }
    return Object.is(left, right);
}

function problemKey(problem: Pick<MindmapV3SourceProblem, 'domainId' | 'docId'>): string {
    return `${problem.domainId}/${problem.docId}`;
}

function courseKey(course: Pick<MindmapV3SourceCourse, 'domainId' | 'docId'>): string {
    return `${course.domainId}/${isObjectId(course.docId) ? hex(course.docId) : String(course.docId)}`;
}

function deterministicObjectId(seed: string, usedIds: Set<string>): ObjectId {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
        const digest = sha256(attempt === 0 ? seed : `${seed}#${attempt}`).slice(0, 24);
        if (!usedIds.has(digest)) {
            usedIds.add(digest);
            return new ObjectId(digest);
        }
    }
    throw new MindmapV3MigrationError(`unable to derive unique ObjectId for seed ${seed}`, 'MINDMAP_V3_ID_GENERATION_FAILED');
}

function normalizeTrimmedTags(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    }
    return out;
}

export function isActiveSchoolBank(value: unknown): boolean {
    if (value === true) return true;
    if (!value || typeof value !== 'object') return false;
    const rec = value as Record<string, unknown>;
    return isValidDate(rec.sharedAt) || typeof rec.sharedAt === 'string' || isPositiveSafeInt(rec.sharedBy);
}

function extractSchoolBankMeta(value: unknown): { sharedBy: number | null; sharedAt: string | null } {
    if (!value || typeof value !== 'object') return { sharedBy: null, sharedAt: null };
    const rec = value as Record<string, unknown>;
    const sharedBy = isPositiveSafeInt(rec.sharedBy) ? rec.sharedBy : null;
    let sharedAt: string | null = null;
    if (isValidDate(rec.sharedAt)) sharedAt = rec.sharedAt.toISOString();
    else if (typeof rec.sharedAt === 'string' && rec.sharedAt.trim()) sharedAt = rec.sharedAt.trim();
    return { sharedBy, sharedAt };
}

function normalizeOverrides(input?: Record<string, number>): Record<string, number> {
    if (!input) return {};
    if (typeof input !== 'object' || Array.isArray(input)) {
        throw new MindmapV3MigrationError('privateOwnerOverrides must be an object mapping nodeId -> ownerUid', 'MINDMAP_V3_INVALID_OPTIONS');
    }
    const normalized: Record<string, number> = {};
    for (const key of Object.keys(input).sort()) {
        const value = input[key];
        if (!isPositiveSafeInt(value)) {
            throw new MindmapV3MigrationError(
                `privateOwnerOverrides[${key}] must be a positive safe integer`,
                'MINDMAP_V3_INVALID_OPTIONS',
            );
        }
        normalized[key] = value;
    }
    return normalized;
}

function hasAnyLegacyMapField(doc: Record<string, unknown>): boolean {
    return LEGACY_MAP_FIELDS.some((field) => Object.hasOwn(doc, field));
}

function hasAnyLegacyNodeField(doc: Record<string, unknown>): boolean {
    return LEGACY_NODE_FIELDS.some((field) => Object.hasOwn(doc, field));
}

function assertSnapshotShape(snapshot: MindmapV3Snapshot): void {
    if (!snapshot || typeof snapshot !== 'object') {
        throw new MindmapV3MigrationError('mindmap v3 snapshot is malformed', 'SNAPSHOT_MALFORMED');
    }
    if (
        !Array.isArray(snapshot.maps)
        || !Array.isArray(snapshot.nodes)
        || !Array.isArray(snapshot.problems)
        || !Array.isArray(snapshot.courses)
        || !Array.isArray(snapshot.virtualUserUids)
        || !Array.isArray(snapshot.mapIndexes)
        || !Array.isArray(snapshot.nodeIndexes)
        || !snapshot.virtualAttributionsCollection
    ) {
        throw new MindmapV3MigrationError('mindmap v3 snapshot is missing required arrays', 'SNAPSHOT_MALFORMED');
    }
}

/**
 * Returns true when the database is already on the v3 multi-map schema
 * (either via explicit schema marker or clean v3 collections with zero legacy state).
 */
export function isAlreadyMigratedV3Snapshot(snapshot: MindmapV3Snapshot): boolean {
    assertSnapshotShape(snapshot);
    if (snapshot.v3Marker && snapshot.v3Marker.value) return true;
    if (snapshot.maps.length === 0 && snapshot.nodes.length === 0) {
        const hasLegacyRefs = snapshot.courses.some((course) => Object.hasOwn(course, 'knowledgeCourseNodeId'))
            || snapshot.problems.some((problem) => Object.hasOwn(problem, 'knowledgeMapId') || Object.hasOwn(problem, 'virtualAttributionId'))
            || snapshot.virtualAttributionsCollection.exists;
        return !hasLegacyRefs;
    }
    const allMapsCleanV3 = snapshot.maps.every(
        (map) => (map.kind === 'public' || map.kind === 'teacher') && !hasAnyLegacyMapField(map),
    );
    const allNodesCleanV3 = snapshot.nodes.every((node) => !hasAnyLegacyNodeField(node));
    const noLegacyCourses = snapshot.courses.every(
        (course) => !Object.hasOwn(course, 'knowledgeCourseNodeId') && !Object.hasOwn(course, 'virtualAttributionId'),
    );
    const noLegacyProblems = snapshot.problems.every(
        (problem) => !Object.hasOwn(problem, 'knowledgeMapId') && !Object.hasOwn(problem, 'virtualAttributionId'),
    );
    return allMapsCleanV3 && allNodesCleanV3 && noLegacyCourses && noLegacyProblems && !snapshot.virtualAttributionsCollection.exists;
}

function computeSourceDigest(snapshot: MindmapV3Snapshot): string {
    const canonical = {
        maps: cloneValue(snapshot.maps).sort((left, right) => compareHex(left._id, right._id)),
        nodes: cloneValue(snapshot.nodes).sort((left, right) => compareHex(left._id, right._id)),
        problems: cloneValue(snapshot.problems).sort((left, right) => compareText(problemKey(left), problemKey(right))),
        courses: cloneValue(snapshot.courses).sort((left, right) => compareText(courseKey(left), courseKey(right))),
        virtualUserUids: [...new Set(snapshot.virtualUserUids)].sort((a, b) => a - b),
        virtualAttributionsCollection: {
            exists: Boolean(snapshot.virtualAttributionsCollection.exists),
            count: Number(snapshot.virtualAttributionsCollection.count || 0),
        },
        mapIndexes: cloneValue(snapshot.mapIndexes).sort((a, b) => compareText(a.name, b.name)),
        nodeIndexes: cloneValue(snapshot.nodeIndexes).sort((a, b) => compareText(a.name, b.name)),
    };
    return sha256(canonicalJson(BSON.EJSON.serialize(canonical, { relaxed: false })));
}

export function mindmapV3PlanFingerprint(
    plan: Pick<
        MindmapV3MigrationPlan,
        | 'schemaVersion'
        | 'options'
        | 'sourceDigest'
        | 'blockers'
        | 'deletedLegacyMapId'
        | 'deletedLegacyRootNodeId'
        | 'targetMaps'
        | 'nodeWrites'
        | 'problemUpdates'
        | 'courseUpdates'
        | 'orphanSchoolBankProblems'
        | 'legacyCleanup'
    >,
): string {
    return sha256(
        canonicalJson(
            BSON.EJSON.serialize(
                {
                    schemaVersion: plan.schemaVersion,
                    options: plan.options,
                    sourceDigest: plan.sourceDigest,
                    blockers: plan.blockers,
                    deletedLegacyMapId: plan.deletedLegacyMapId,
                    deletedLegacyRootNodeId: plan.deletedLegacyRootNodeId,
                    targetMaps: plan.targetMaps,
                    nodeWrites: plan.nodeWrites,
                    problemUpdates: plan.problemUpdates,
                    courseUpdates: plan.courseUpdates,
                    orphanSchoolBankProblems: plan.orphanSchoolBankProblems,
                    legacyCleanup: plan.legacyCleanup,
                },
                { relaxed: false },
            ),
        ),
    );
}

function maxDate(dates: readonly Date[]): Date {
    let best = dates[0];
    for (let i = 1; i < dates.length; i += 1) {
        if (dates[i].getTime() > best.getTime()) best = dates[i];
    }
    return new Date(best.getTime());
}

function remapDagSourceNodeIds(
    dag: unknown,
    nodeIdMap: ReadonlyMap<string, ObjectId>,
): { dag: unknown[]; remappedCount: number } {
    if (!Array.isArray(dag)) return { dag: [], remappedCount: 0 };
    let remappedCount = 0;
    const remapEntry = (entry: Record<string, unknown>): Record<string, unknown> => {
        const next = cloneValue(entry);
        if (typeof next.sourceMindmapNodeId === 'string' && next.sourceMindmapNodeId) {
            const mapped = nodeIdMap.get(next.sourceMindmapNodeId);
            if (mapped && mapped.toHexString() !== next.sourceMindmapNodeId) {
                next.sourceMindmapNodeId = mapped.toHexString();
                remappedCount += 1;
            }
        }
        return next;
    };
    const nextDag = dag.map((chapter) => {
        if (!chapter || typeof chapter !== 'object') return cloneValue(chapter);
        const mappedChapter = remapEntry(chapter as Record<string, unknown>);
        if (Array.isArray(mappedChapter.sections)) {
            mappedChapter.sections = mappedChapter.sections.map((section) =>
                section && typeof section === 'object' ? remapEntry(section as Record<string, unknown>) : cloneValue(section),
            );
        }
        return mappedChapter;
    });
    return { dag: nextDag, remappedCount };
}

function computePathTags(nodeIdHex: string, byId: ReadonlyMap<string, { parentId: ObjectId | null; tags: string[] }>): string[] {
    const chain: Array<{ parentId: ObjectId | null; tags: string[] }> = [];
    const seen = new Set<string>();
    let currentHex: string | null = nodeIdHex;
    while (currentHex) {
        if (seen.has(currentHex)) break;
        seen.add(currentHex);
        const node = byId.get(currentHex);
        if (!node) break;
        chain.push(node);
        currentHex = node.parentId ? hex(node.parentId) : null;
    }
    chain.reverse();
    const tags: string[] = [];
    for (const part of chain) {
        for (const tag of part.tags) {
            if (tag && !tags.includes(tag)) tags.push(tag);
        }
    }
    return tags;
}

function mergeTagsPreservingNonMindmap(
    existingTagsRaw: unknown,
    oldMindmapTags: ReadonlySet<string>,
    newMindmapTags: readonly string[],
): string[] {
    const result: string[] = [];
    for (const tag of newMindmapTags) {
        if (tag && !result.includes(tag)) result.push(tag);
    }
    if (Array.isArray(existingTagsRaw)) {
        for (const raw of existingTagsRaw) {
            if (typeof raw !== 'string') continue;
            const trimmed = raw.trim();
            if (!trimmed || oldMindmapTags.has(trimmed)) continue;
            if (!result.includes(trimmed)) result.push(trimmed);
        }
    }
    return result;
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) return false;
    const rightSet = new Set(right);
    return left.every((item) => rightSet.has(item));
}

function extractStoredObjectIdHexes(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const item of raw) {
        const parsed = idHex(item);
        if (parsed && !out.includes(parsed)) out.push(parsed);
    }
    return out;
}

/* ─── Plan Builder (100% pure & read-only) ─── */

export function buildMindmapV3MigrationPlan(
    snapshot: MindmapV3Snapshot,
    options: MindmapV3PlanOptions = {},
): MindmapV3MigrationPlan {
    assertSnapshotShape(snapshot);
    if (isAlreadyMigratedV3Snapshot(snapshot)) {
        throw new MindmapV3MigrationError(
            'Database is already migrated to mindmap v3; refusing to plan legacy migration',
            'ALREADY_MIGRATED',
        );
    }

    const privateOwnerOverrides = normalizeOverrides(options.privateOwnerOverrides);
    const virtualUidSet = new Set(snapshot.virtualUserUids);
    const blockers: MindmapV3Blocker[] = [];
    const warnings: MindmapV3Warning[] = [];

    const retiredMapIndexSet = new Set(MINDMAP_V3_RETIRED_INDEXES['mindmap.maps']);
    const retiredNodeIndexSet = new Set(MINDMAP_V3_RETIRED_INDEXES['mindmap.nodes']);
    const legacyCleanup: MindmapV3LegacyCleanupReport = {
        virtualAttributionsCollection: {
            exists: Boolean(snapshot.virtualAttributionsCollection.exists),
            count: Number(snapshot.virtualAttributionsCollection.count || 0),
            dropOnApply: Boolean(snapshot.virtualAttributionsCollection.exists),
        },
        virtualAttributionFieldCounts: {
            maps: snapshot.maps.filter((m) => Object.hasOwn(m, 'virtualAttributionId')).length,
            nodes: snapshot.nodes.filter((n) => Object.hasOwn(n, 'virtualAttributionId')).length,
            problems: snapshot.problems.filter((p) => Object.hasOwn(p, 'virtualAttributionId')).length,
            courses: snapshot.courses.filter((c) => Object.hasOwn(c, 'virtualAttributionId')).length,
        },
        knowledgeMapIdProblemCount: snapshot.problems.filter((p) => Object.hasOwn(p, 'knowledgeMapId')).length,
        legacyNodeProblemIdsCount: snapshot.nodes.filter((n) => Array.isArray(n.problemIds) && n.problemIds.length > 0).length,
        legacyCourseBindingCount: snapshot.courses.filter((c) => Object.hasOwn(c, 'knowledgeCourseNodeId')).length,
        retiredMapIndexesPresent: snapshot.mapIndexes.map((i) => i.name).filter((name) => retiredMapIndexSet.has(name)).sort(),
        retiredNodeIndexesPresent: snapshot.nodeIndexes.map((i) => i.name).filter((name) => retiredNodeIndexSet.has(name)).sort(),
    };

    const sourceDigest = computeSourceDigest(snapshot);

    // 1. Validate single legacy map document
    if (snapshot.maps.length !== 1) {
        blockers.push({
            code: 'LEGACY_MAP_COUNT_INVALID',
            message: `expected exactly 1 legacy single-tree map in mindmap.maps, found ${snapshot.maps.length}`,
            details: { mapCount: snapshot.maps.length },
        });
    }

    const legacyMap = snapshot.maps.length === 1 ? snapshot.maps[0] : null;
    if (legacyMap) {
        if (Object.hasOwn(legacyMap, 'kind')) {
            blockers.push({
                code: 'MIXED_SCHEMA_STATE',
                message: `legacy map ${hex(legacyMap._id)} already has kind="${String(legacyMap.kind)}" alongside legacy state`,
            });
        }
        if (!isObjectId(legacyMap._id)) {
            blockers.push({ code: 'LEGACY_MAP_INVALID', message: 'legacy map is missing ObjectId _id' });
        }
        if (!isObjectId(legacyMap.rootNodeId)) {
            blockers.push({ code: 'LEGACY_MAP_INVALID', message: 'legacy map is missing ObjectId rootNodeId' });
        }
        if (legacyMap.layoutDirection !== 'RIGHT' && legacyMap.layoutDirection !== 'DOWN') {
            blockers.push({
                code: 'LEGACY_MAP_INVALID',
                message: `legacy map layoutDirection is invalid: ${String(legacyMap.layoutDirection)}`,
            });
        }
        if (!isValidDate(legacyMap.createdAt) || !isValidDate(legacyMap.updatedAt)) {
            blockers.push({ code: 'LEGACY_MAP_INVALID', message: 'legacy map createdAt/updatedAt must be valid Dates' });
        }
    }

    // 2. Validate legacy nodes & tree structure
    const nodeById = new Map<string, MindmapV3RawNode>();
    const usedObjectIds = new Set<string>();
    for (const map of snapshot.maps) {
        if (isObjectId(map._id)) usedObjectIds.add(hex(map._id));
    }
    for (const node of snapshot.nodes) {
        if (!isObjectId(node._id)) {
            blockers.push({ code: 'NODE_INVALID', message: 'mindmap node is missing ObjectId _id' });
            continue;
        }
        const id = hex(node._id);
        usedObjectIds.add(id);
        if (nodeById.has(id)) {
            blockers.push({ code: 'NODE_DUPLICATE', message: `duplicate mindmap node ${id}`, nodeId: id });
            continue;
        }
        nodeById.set(id, node);
        if (legacyMap && (!isObjectId(node.mapId) || !node.mapId.equals(legacyMap._id))) {
            blockers.push({
                code: 'NODE_MAP_MISMATCH',
                message: `node ${id} belongs to unexpected mapId ${String(node.mapId)}`,
                nodeId: id,
            });
        }
        if (typeof node.topic !== 'string' || !node.topic.trim()) {
            blockers.push({ code: 'NODE_INVALID', message: `node ${id} has empty or invalid topic`, nodeId: id });
        }
        if (typeof node.order !== 'number' || !Number.isFinite(node.order)) {
            blockers.push({ code: 'NODE_INVALID', message: `node ${id} has invalid order`, nodeId: id });
        }
        if (!isValidDate(node.createdAt) || !isValidDate(node.updatedAt)) {
            blockers.push({ code: 'NODE_INVALID', message: `node ${id} has invalid createdAt/updatedAt`, nodeId: id });
        }
        if (node.tags !== undefined && (!Array.isArray(node.tags) || node.tags.some((t) => typeof t !== 'string'))) {
            blockers.push({ code: 'NODE_INVALID', message: `node ${id} has malformed tags`, nodeId: id });
        }
        if (node.problemIds !== undefined && (!Array.isArray(node.problemIds) || node.problemIds.some((p) => typeof p !== 'string'))) {
            blockers.push({ code: 'NODE_INVALID', message: `node ${id} has malformed problemIds`, nodeId: id });
        }
        if (Array.isArray(node.coursePins) && node.coursePins.length > 0) {
            blockers.push({
                code: 'LEGACY_COURSE_PINS_PRESENT',
                message: `node ${id} still has non-empty legacy coursePins (${node.coursePins.length}); merge before v3 migration`,
                nodeId: id,
            });
        }
    }

    const roots = [...nodeById.values()].filter((node) => node.parentId === null);
    let legacyRoot: MindmapV3RawNode | null = null;
    if (legacyMap && isObjectId(legacyMap.rootNodeId)) {
        if (roots.length !== 1 || !roots[0]._id.equals(legacyMap.rootNodeId)) {
            blockers.push({
                code: 'LEGACY_ROOT_INVALID',
                message: `expected exactly 1 root node matching map.rootNodeId ${hex(legacyMap.rootNodeId)}, found ${roots.length}`,
            });
        } else {
            legacyRoot = roots[0];
        }
    }

    const childrenByParent = new Map<string, MindmapV3RawNode[]>();
    for (const node of nodeById.values()) {
        const id = hex(node._id);
        if (node.parentId === null) continue;
        if (!isObjectId(node.parentId)) {
            blockers.push({ code: 'NODE_PARENT_INVALID', message: `node ${id} has invalid parentId`, nodeId: id });
            continue;
        }
        const parentHex = hex(node.parentId);
        if (!nodeById.has(parentHex)) {
            blockers.push({
                code: 'NODE_PARENT_MISSING',
                message: `node ${id} parentId ${parentHex} does not exist`,
                nodeId: id,
            });
            continue;
        }
        const list = childrenByParent.get(parentHex) || [];
        list.push(node);
        childrenByParent.set(parentHex, list);
    }

    // Cycle & reachability checks
    for (const node of nodeById.values()) {
        const seen = new Set<string>();
        let current: MindmapV3RawNode | undefined = node;
        while (current && current.parentId !== null && isObjectId(current.parentId)) {
            const curHex = hex(current._id);
            if (seen.has(curHex)) {
                blockers.push({
                    code: 'NODE_CYCLE',
                    message: `node ${hex(node._id)} is part of a parent cycle`,
                    nodeId: hex(node._id),
                });
                break;
            }
            seen.add(curHex);
            current = nodeById.get(hex(current.parentId));
        }
    }

    const reachable = new Set<string>();
    if (legacyRoot) {
        const queue = [hex(legacyRoot._id)];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            if (reachable.has(cur)) continue;
            reachable.add(cur);
            for (const child of childrenByParent.get(cur) || []) {
                queue.push(hex(child._id));
            }
        }
        for (const id of [...nodeById.keys()].sort()) {
            if (!reachable.has(id)) {
                blockers.push({
                    code: 'NODE_UNREACHABLE',
                    message: `node ${id} is unreachable from legacy root ${hex(legacyRoot._id)}`,
                    nodeId: id,
                });
            }
        }
    }

    // 3. Check legacy root has zero direct problems / course bindings
    const legacyRootHex = legacyRoot ? hex(legacyRoot._id) : null;
    if (legacyRoot && Array.isArray(legacyRoot.problemIds) && legacyRoot.problemIds.length > 0) {
        blockers.push({
            code: 'GLOBAL_ROOT_HAS_PROBLEMS',
            message: `legacy global root ${legacyRootHex} has ${legacyRoot.problemIds.length} direct problemIds`,
            nodeId: legacyRootHex!,
        });
    }
    if (legacyRootHex) {
        for (const problem of snapshot.problems) {
            const refs = [
                ...extractStoredObjectIdHexes(problem.knowledgeNodeIds),
                ...extractStoredObjectIdHexes(problem.managedAuthoring?.selectedMindmapNodeIds),
            ];
            if (refs.includes(legacyRootHex)) {
                blockers.push({
                    code: 'PROBLEM_REFERENCES_GLOBAL_ROOT',
                    message: `problem ${problemKey(problem)} directly references legacy global root ${legacyRootHex}`,
                    nodeId: legacyRootHex,
                    domainId: problem.domainId,
                });
            }
        }
        for (const course of snapshot.courses) {
            if (isObjectId(course.knowledgeCourseNodeId) && hex(course.knowledgeCourseNodeId) === legacyRootHex) {
                blockers.push({
                    code: 'COURSE_BINDS_GLOBAL_ROOT',
                    message: `course ${courseKey(course)} binds legacy global root ${legacyRootHex}`,
                    nodeId: legacyRootHex,
                    domainId: course.domainId,
                });
            }
        }
    }

    // 4. Identify depth-1 course nodes and validate courseVisibility/ownerUids placement
    const depth1Nodes = legacyRoot
        ? (childrenByParent.get(hex(legacyRoot._id)) || [])
              .slice()
              .sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || compareHex(a._id, b._id))
        : [];
    const depth1Set = new Set(depth1Nodes.map((n) => hex(n._id)));

    for (const node of nodeById.values()) {
        const id = hex(node._id);
        if (id === legacyRootHex) continue;
        if (depth1Set.has(id)) {
            if (node.courseVisibility !== 'public' && node.courseVisibility !== 'hidden' && node.courseVisibility !== 'private') {
                blockers.push({
                    code: 'COURSE_NODE_VISIBILITY_INVALID',
                    message: `depth-1 course node ${id} ("${String(node.topic || '')}") has invalid courseVisibility=${String(node.courseVisibility)}`,
                    nodeId: id,
                });
            }
            if (!Array.isArray(node.ownerUids) || node.ownerUids.some((u) => !isPositiveSafeInt(u))) {
                blockers.push({
                    code: 'COURSE_NODE_OWNERS_INVALID',
                    message: `depth-1 course node ${id} ("${String(node.topic || '')}") has invalid ownerUids`,
                    nodeId: id,
                });
            }
        } else {
            if (Object.hasOwn(node, 'courseVisibility') && node.courseVisibility !== undefined) {
                blockers.push({
                    code: 'NON_COURSE_NODE_HAS_VISIBILITY',
                    message: `non-depth-1 node ${id} must not carry courseVisibility`,
                    nodeId: id,
                });
            }
            if (Object.hasOwn(node, 'ownerUids') && node.ownerUids !== undefined) {
                blockers.push({
                    code: 'NON_COURSE_NODE_HAS_OWNERS',
                    message: `non-depth-1 node ${id} must not carry ownerUids`,
                    nodeId: id,
                });
            }
        }
    }

    // Validate courses
    const coursesByCourseNode = new Map<string, MindmapV3SourceCourse[]>();
    for (const course of snapshot.courses) {
        const key = courseKey(course);
        const hasLegacy = Object.hasOwn(course, 'knowledgeCourseNodeId') && course.knowledgeCourseNodeId !== undefined;
        const hasV3 = Object.hasOwn(course, 'mindmapId') && course.mindmapId !== undefined;
        if (hasLegacy && hasV3) {
            blockers.push({
                code: 'COURSE_DUAL_BINDING',
                message: `course ${key} has both knowledgeCourseNodeId and mindmapId`,
                domainId: course.domainId,
            });
            continue;
        }
        if (hasV3 && !hasLegacy) {
            blockers.push({
                code: 'COURSE_UNEXPECTED_V3_BINDING',
                message: `course ${key} already has mindmapId in an unmigrated database`,
                domainId: course.domainId,
            });
            continue;
        }
        if (!hasLegacy) continue;
        if (!isObjectId(course.knowledgeCourseNodeId)) {
            blockers.push({
                code: 'COURSE_BINDING_INVALID',
                message: `course ${key} knowledgeCourseNodeId is not an ObjectId`,
                domainId: course.domainId,
            });
            continue;
        }
        const boundHex = hex(course.knowledgeCourseNodeId);
        if (!depth1Set.has(boundHex)) {
            blockers.push({
                code: 'COURSE_BINDING_TARGET_INVALID',
                message: `course ${key} knowledgeCourseNodeId ${boundHex} is not an existing depth-1 course node`,
                nodeId: boundHex,
                domainId: course.domainId,
            });
            continue;
        }
        const list = coursesByCourseNode.get(boundHex) || [];
        list.push(course);
        coursesByCourseNode.set(boundHex, list);
    }

    // Count course node visibilities
    const publicCourseNodes = depth1Nodes.filter((n) => n.courseVisibility === 'public').length;
    const hiddenCourseNodes = depth1Nodes.filter((n) => n.courseVisibility === 'hidden').length;
    const privateCourseNodes = depth1Nodes.filter((n) => n.courseVisibility === 'private').length;

    const collectSubtree = (rootNode: MindmapV3RawNode): MindmapV3RawNode[] => {
        const result: MindmapV3RawNode[] = [];
        const visited = new Set<string>();
        const queue: MindmapV3RawNode[] = [rootNode];
        while (queue.length > 0) {
            const current = queue.shift()!;
            const curHex = hex(current._id);
            if (visited.has(curHex)) continue;
            visited.add(curHex);
            result.push(current);
            const children = (childrenByParent.get(curHex) || [])
                .slice()
                .sort((a, b) => Number(a.order || 0) - Number(b.order || 0) || compareHex(a._id, b._id));
            queue.push(...children);
        }
        return result;
    };

    // Index problems by docId and by domainId+docId
    const problemsByDocId = new Map<number, MindmapV3SourceProblem[]>();
    const problemsByDomainAndDocId = new Map<string, MindmapV3SourceProblem>();
    const sortedProblems = snapshot.problems
        .slice()
        .sort((left, right) => compareText(problemKey(left), problemKey(right)));
    for (const problem of sortedProblems) {
        const list = problemsByDocId.get(problem.docId) || [];
        list.push(problem);
        problemsByDocId.set(problem.docId, list);
        problemsByDomainAndDocId.set(problemKey(problem), problem);
    }

    // Build old tree tag lookup for accurate diffing of legacy derived tags vs non-mindmap source tags
    const oldTreeMetaById = new Map<string, { parentId: ObjectId | null; tags: string[] }>();
    for (const node of nodeById.values()) {
        oldTreeMetaById.set(hex(node._id), {
            parentId: isObjectId(node.parentId) ? node.parentId : null,
            tags: normalizeTrimmedTags(node.tags),
        });
    }

    // 5. Plan target maps & nodes
    const targetMaps: MindmapV3TargetMap[] = [];
    const nodeWrites: MindmapV3NodeWrite[] = [];
    const privateNodeResolutions: MindmapV3PrivateNodeResolution[] = [];
    const droppedLegacyProblemIds: MindmapV3DroppedLegacyProblemId[] = [];
    const rootLevelProblemIds: MindmapV3RootLevelProblemId[] = [];

    // Maps from legacy depth-1 course node hex -> target mapId (per domain for private)
    const publicMapIdByCourseNode = new Map<string, ObjectId>();
    const teacherTargetByCourseNodeAndDomain = new Map<
        string,
        { mapId: ObjectId; nodeIdMap: Map<string, ObjectId>; cloned: boolean }
    >();
    const publicNodeKindById = new Map<string, { mapId: ObjectId; publicVisibility: 'public' | 'teachers_only'; isRoot: boolean }>();
    const privateNodeSet = new Set<string>();
    const newPublicTreeMetaById = new Map<string, { parentId: ObjectId | null; tags: string[] }>();
    // Additional knowledgeNodeIds merged from legacy public/hidden node.problemIds -> problemKey -> Set<nodeIdHex>
    const addedPublicNodesByProblem = new Map<string, Set<string>>();

    // Pre-index problems referencing private nodes per domain so teacher nodes can absorb them as problemDocIds
    const privateRefProblemsByNodeAndDomain = new Map<string, number[]>();
    const privateRefDomainsByNode = new Map<string, Set<string>>();
    for (const problem of sortedProblems) {
        if (problem.archivedAt != null) continue;
        const refs = new Set<string>([
            ...extractStoredObjectIdHexes(problem.knowledgeNodeIds),
            ...extractStoredObjectIdHexes(problem.managedAuthoring?.selectedMindmapNodeIds),
        ]);
        for (const refHex of refs) {
            const key = `${problem.domainId}:${refHex}`;
            const list = privateRefProblemsByNodeAndDomain.get(key) || [];
            if (!list.includes(problem.docId)) list.push(problem.docId);
            privateRefProblemsByNodeAndDomain.set(key, list);

            let domains = privateRefDomainsByNode.get(refHex);
            if (!domains) {
                domains = new Set();
                privateRefDomainsByNode.set(refHex, domains);
            }
            domains.add(problem.domainId);
        }
    }

    const legacyMapHex = legacyMap && isObjectId(legacyMap._id) ? hex(legacyMap._id) : 'missing';

    if (legacyMap && legacyRoot && isObjectId(legacyMap._id) && (legacyMap.layoutDirection === 'RIGHT' || legacyMap.layoutDirection === 'DOWN')) {
        for (const courseNode of depth1Nodes) {
            const courseHex = hex(courseNode._id);
            const subtree = collectSubtree(courseNode);
            const subtreeUpdatedDates: Date[] = [legacyMap.updatedAt!];
            for (const n of subtree) {
                if (isValidDate(n.updatedAt)) subtreeUpdatedDates.push(n.updatedAt);
            }
            const mapUpdatedAt = maxDate(subtreeUpdatedDates);
            const mapCreatedAt = isValidDate(courseNode.createdAt) ? new Date(courseNode.createdAt.getTime()) : new Date(legacyMap.createdAt!.getTime());
            const trimmedTitle = typeof courseNode.topic === 'string' ? courseNode.topic.trim() : '';
            const trimmedDesc = typeof courseNode.description === 'string' && courseNode.description.trim()
                ? courseNode.description.trim()
                : undefined;

            if (courseNode.courseVisibility === 'public' || courseNode.courseVisibility === 'hidden') {
                const publicVisibility: 'public' | 'teachers_only' =
                    courseNode.courseVisibility === 'public' ? 'public' : 'teachers_only';
                const targetMapId = deterministicObjectId(`v3:public-map:${legacyMapHex}:${courseHex}`, usedObjectIds);
                publicMapIdByCourseNode.set(courseHex, targetMapId);

                const publicMap: MindmapV3TargetPublicMap = {
                    _id: targetMapId,
                    kind: 'public',
                    title: trimmedTitle,
                    ...(trimmedDesc ? { description: trimmedDesc } : {}),
                    rootNodeId: new ObjectId(courseNode._id),
                    layoutDirection: legacyMap.layoutDirection,
                    order: Number(courseNode.order || 0),
                    publicVisibility,
                    ownerUid: null,
                    createdAt: mapCreatedAt,
                    updatedAt: mapUpdatedAt,
                };
                targetMaps.push(publicMap);

                const oldRootTags = normalizeTrimmedTags(courseNode.tags);
                if (oldRootTags.length > 0) {
                    warnings.push({
                        code: 'PUBLIC_ROOT_TAGS_CLEARED',
                        message: `promoted public map root ${courseHex} ("${trimmedTitle}") had non-empty tags [${oldRootTags.join(', ')}]; cleared to [] per v3 invariant`,
                        nodeId: courseHex,
                        details: { clearedTags: oldRootTags },
                    });
                }

                for (const node of subtree) {
                    const nodeHex = hex(node._id);
                    const isRoot = nodeHex === courseHex;
                    const isDirectChildOfRoot = !isRoot && isObjectId(node.parentId) && hex(node.parentId) === courseHex;
                    const nodeTags = isRoot ? [] : normalizeTrimmedTags(node.tags);
                    const nodeDesc = typeof node.description === 'string' && node.description.trim()
                        ? node.description.trim()
                        : undefined;
                    const nodeColor = typeof node.color === 'string' && node.color.trim()
                        ? node.color.trim()
                        : undefined;
                    const layoutSide = isDirectChildOfRoot && (node.layoutSide === 'left' || node.layoutSide === 'right')
                        ? node.layoutSide
                        : undefined;

                    const targetNode: MindmapV3TargetNode = {
                        _id: new ObjectId(node._id),
                        mapId: new ObjectId(targetMapId),
                        parentId: isRoot ? null : new ObjectId(node.parentId!),
                        topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                        ...(nodeDesc ? { description: nodeDesc } : {}),
                        ...(nodeColor ? { color: nodeColor } : {}),
                        ...(layoutSide ? { layoutSide } : {}),
                        order: isRoot ? 0 : Number(node.order || 0),
                        tags: nodeTags,
                        createdAt: new Date(node.createdAt!.getTime()),
                        updatedAt: new Date(node.updatedAt!.getTime()),
                    };

                    nodeWrites.push({
                        mode: 'update',
                        sourceNodeId: new ObjectId(node._id),
                        expectedMapId: new ObjectId(legacyMap._id),
                        expectedUpdatedAt: new Date(node.updatedAt!.getTime()),
                        target: targetNode,
                    });

                    publicNodeKindById.set(nodeHex, { mapId: targetMapId, publicVisibility, isRoot });
                    newPublicTreeMetaById.set(nodeHex, {
                        parentId: targetNode.parentId,
                        tags: targetNode.tags,
                    });

                    // Migrate legacy problemIds on public/hidden nodes
                    for (const rawPid of Array.isArray(node.problemIds) ? node.problemIds : []) {
                        const trimmedPid = String(rawPid).trim();
                        if (!POSITIVE_INT_STRING.test(trimmedPid)) {
                            droppedLegacyProblemIds.push({
                                nodeId: nodeHex,
                                topic: targetNode.topic,
                                rawProblemId: rawPid,
                                reason: 'invalid_doc_id',
                            });
                            continue;
                        }
                        const numericDocId = Number(trimmedPid);
                        if (!Number.isSafeInteger(numericDocId) || numericDocId < 1) {
                            droppedLegacyProblemIds.push({
                                nodeId: nodeHex,
                                topic: targetNode.topic,
                                rawProblemId: rawPid,
                                reason: 'invalid_doc_id',
                            });
                            continue;
                        }
                        const matches = problemsByDocId.get(numericDocId) || [];
                        if (matches.length === 0) {
                            droppedLegacyProblemIds.push({
                                nodeId: nodeHex,
                                topic: targetNode.topic,
                                rawProblemId: rawPid,
                                docId: numericDocId,
                                reason: 'problem_not_found',
                            });
                            continue;
                        }
                        for (const problem of matches) {
                            if (problem.archivedAt != null) {
                                droppedLegacyProblemIds.push({
                                    nodeId: nodeHex,
                                    topic: targetNode.topic,
                                    rawProblemId: rawPid,
                                    domainId: problem.domainId,
                                    docId: problem.docId,
                                    reason: 'problem_archived',
                                });
                                continue;
                            }
                            if (isRoot) {
                                rootLevelProblemIds.push({
                                    nodeId: nodeHex,
                                    topic: targetNode.topic,
                                    rawProblemId: rawPid,
                                    domainId: problem.domainId,
                                    docId: problem.docId,
                                    pid: String(problem.pid || problem.docId),
                                    title: problem.title || '(无标题)',
                                });
                                warnings.push({
                                    code: 'ROOT_LEVEL_LEGACY_PROBLEM_ID',
                                    message: `legacy root course node ${nodeHex} ("${targetNode.topic}") had problemId ${rawPid} (${problemKey(problem)}); not auto-mounted onto public root`,
                                    nodeId: nodeHex,
                                    domainId: problem.domainId,
                                });
                                continue;
                            }
                            const pKey = problemKey(problem);
                            let set = addedPublicNodesByProblem.get(pKey);
                            if (!set) {
                                set = new Set();
                                addedPublicNodesByProblem.set(pKey, set);
                            }
                            set.add(nodeHex);
                        }
                    }
                }
            } else if (courseNode.courseVisibility === 'private') {
                for (const node of subtree) privateNodeSet.add(hex(node._id));

                const boundCourses = (coursesByCourseNode.get(courseHex) || [])
                    .slice()
                    .sort((a, b) => compareText(courseKey(a), courseKey(b)));
                const coursesByDomain = new Map<string, MindmapV3SourceCourse[]>();
                for (const course of boundCourses) {
                    const list = coursesByDomain.get(course.domainId) || [];
                    list.push(course);
                    coursesByDomain.set(course.domainId, list);
                }

                // Collect domains of unarchived problems mounted anywhere in this private subtree
                // (via ProblemDoc.knowledgeNodeIds/selectedMindmapNodeIds or legacy node.problemIds).
                const boundCourseDomains = [...coursesByDomain.keys()].sort();
                const boundCourseDomainSet = new Set(boundCourseDomains);
                const problemDomainSet = new Set<string>();
                const ambiguousLegacyPidMatches: Array<{ nodeId: string; docId: number; domains: string[] }> = [];
                for (const node of subtree) {
                    const nodeHex = hex(node._id);
                    for (const dom of privateRefDomainsByNode.get(nodeHex) || []) {
                        problemDomainSet.add(dom);
                    }
                    for (const rawPid of Array.isArray(node.problemIds) ? node.problemIds : []) {
                        const trimmedPid = String(rawPid).trim();
                        if (!POSITIVE_INT_STRING.test(trimmedPid)) continue;
                        const numericDocId = Number(trimmedPid);
                        if (!isPositiveSafeInt(numericDocId)) continue;
                        const activeMatches = (problemsByDocId.get(numericDocId) || []).filter((p) => p.archivedAt == null);
                        const matchDomains = [...new Set(activeMatches.map((p) => p.domainId))].sort();
                        if (matchDomains.length === 1) {
                            problemDomainSet.add(matchDomains[0]);
                        } else if (matchDomains.length > 1) {
                            ambiguousLegacyPidMatches.push({ nodeId: nodeHex, docId: numericDocId, domains: matchDomains });
                        }
                    }
                }
                const sortedProblemDomains = [...problemDomainSet].sort();

                let targetDomains: string[];
                if (boundCourseDomains.length > 0) {
                    targetDomains = boundCourseDomains;
                    const extraProblemDomains = sortedProblemDomains.filter((d) => !boundCourseDomainSet.has(d));
                    const unresolvedAmbiguousPids = ambiguousLegacyPidMatches.filter(
                        (match) => !match.domains.some((d) => boundCourseDomainSet.has(d)),
                    );
                    if (extraProblemDomains.length > 0 || unresolvedAmbiguousPids.length > 0) {
                        blockers.push({
                            code: 'PRIVATE_NODE_DOMAIN_CONFLICT',
                            message: `private course node ${courseHex} ("${trimmedTitle}") has mounted problems outside its bound course domain(s) [${boundCourseDomains.join(', ')}]: problem domains [${sortedProblemDomains.join(', ')}]; reconcile cross-domain problem mounts before applying migration`,
                            nodeId: courseHex,
                            details: {
                                boundCourseDomains,
                                problemDomains: sortedProblemDomains,
                                extraProblemDomains,
                                ...(unresolvedAmbiguousPids.length ? { unresolvedAmbiguousPids } : {}),
                            },
                        });
                    }
                } else if (sortedProblemDomains.length === 0 && ambiguousLegacyPidMatches.length === 0) {
                    targetDomains = [DEFAULT_PRIVATE_DOMAIN];
                    warnings.push({
                        code: 'PRIVATE_NODE_UNBOUND_DEFAULT_DOMAIN',
                        message: `private course node ${courseHex} ("${trimmedTitle}") has no bound course; assigning teacher map to domain "${DEFAULT_PRIVATE_DOMAIN}"`,
                        nodeId: courseHex,
                        domainId: DEFAULT_PRIVATE_DOMAIN,
                    });
                } else if (sortedProblemDomains.length === 1) {
                    const inferredDomain = sortedProblemDomains[0];
                    const conflictAmbiguous = ambiguousLegacyPidMatches.filter(
                        (match) => !match.domains.includes(inferredDomain),
                    );
                    if (conflictAmbiguous.length > 0) {
                        const candidateDomains = [
                            ...new Set([inferredDomain, ...conflictAmbiguous.flatMap((m) => m.domains)]),
                        ].sort();
                        blockers.push({
                            code: 'PRIVATE_NODE_DOMAIN_AMBIGUOUS',
                            message: `private course node ${courseHex} ("${trimmedTitle}") has no bound course and legacy problemIds matching domains outside "${inferredDomain}" ([${candidateDomains.join(', ')}]); cannot uniquely assign domain`,
                            nodeId: courseHex,
                            details: {
                                inferredDomain,
                                candidateDomains,
                                conflictAmbiguous,
                            },
                        });
                    }
                    targetDomains = [inferredDomain];
                    if (inferredDomain === DEFAULT_PRIVATE_DOMAIN) {
                        warnings.push({
                            code: 'PRIVATE_NODE_UNBOUND_DEFAULT_DOMAIN',
                            message: `private course node ${courseHex} ("${trimmedTitle}") has no bound course; assigning teacher map to domain "${DEFAULT_PRIVATE_DOMAIN}"`,
                            nodeId: courseHex,
                            domainId: DEFAULT_PRIVATE_DOMAIN,
                        });
                    } else {
                        warnings.push({
                            code: 'PRIVATE_NODE_DOMAIN_INFERRED_FROM_PROBLEMS',
                            message: `private course node ${courseHex} ("${trimmedTitle}") has no bound course; inferred teacher map domain "${inferredDomain}" from mounted problems`,
                            nodeId: courseHex,
                            domainId: inferredDomain,
                        });
                    }
                } else {
                    const candidateDomains = [
                        ...new Set([...sortedProblemDomains, ...ambiguousLegacyPidMatches.flatMap((m) => m.domains)]),
                    ].sort();
                    blockers.push({
                        code: 'PRIVATE_NODE_DOMAIN_AMBIGUOUS',
                        message: `private course node ${courseHex} ("${trimmedTitle}") has no bound course and references problems across multiple domains [${candidateDomains.join(', ')}]; cannot uniquely assign a single teacher domain`,
                        nodeId: courseHex,
                        details: {
                            problemDomains: sortedProblemDomains,
                            candidateDomains,
                            ...(ambiguousLegacyPidMatches.length ? { ambiguousLegacyPidMatches } : {}),
                        },
                    });
                    targetDomains = sortedProblemDomains.length > 0 ? sortedProblemDomains : [DEFAULT_PRIVATE_DOMAIN];
                }

                const sourceOwnerUids = Array.isArray(courseNode.ownerUids)
                    ? [...new Set(courseNode.ownerUids.filter((u): u is number => isPositiveSafeInt(u)))].sort((a, b) => a - b)
                    : [];

                for (let domainIdx = 0; domainIdx < targetDomains.length; domainIdx += 1) {
                    const domainId = targetDomains[domainIdx];
                    const clonedForCrossDomain = domainIdx > 0;
                    const domainCourses = coursesByDomain.get(domainId) || [];
                    const boundCourseOwners = [...new Set(domainCourses.map((c) => c.owner).filter((u) => isPositiveSafeInt(u)))].sort(
                        (a, b) => a - b,
                    );

                    const scopedOverrideKey = `${domainId}:${courseHex}`;
                    const overrideUid = privateOwnerOverrides[scopedOverrideKey] ?? privateOwnerOverrides[courseHex];

                    let resolvedOwnerUid: number | null = null;
                    let resolution: MindmapV3PrivateNodeResolution['resolution'] = 'conflict';
                    let droppedOwnerUids: number[] = [];

                    if (overrideUid !== undefined) {
                        resolvedOwnerUid = overrideUid;
                        resolution = 'override';
                        droppedOwnerUids = sourceOwnerUids.filter((uid) => uid !== overrideUid);
                    } else if (sourceOwnerUids.length === 1) {
                        resolvedOwnerUid = sourceOwnerUids[0];
                        resolution = 'single_owner_uid';
                        if (boundCourseOwners.length > 0 && !boundCourseOwners.includes(resolvedOwnerUid)) {
                            warnings.push({
                                code: 'PRIVATE_OWNER_DIFFERS_FROM_COURSE_OWNER',
                                message: `private course node ${courseHex} ("${trimmedTitle}") ownerUid=${resolvedOwnerUid} differs from bound course owner(s) [${boundCourseOwners.join(', ')}] in domain "${domainId}"`,
                                nodeId: courseHex,
                                domainId,
                            });
                        }
                    } else if (sourceOwnerUids.length === 0) {
                        if (boundCourseOwners.length === 1) {
                            resolvedOwnerUid = boundCourseOwners[0];
                            resolution = 'bound_course_owner';
                            warnings.push({
                                code: 'PRIVATE_EMPTY_OWNERS_INFERRED_FROM_COURSE',
                                message: `private course node ${courseHex} ("${trimmedTitle}") had empty ownerUids; inferred ownerUid=${resolvedOwnerUid} from bound course in domain "${domainId}"`,
                                nodeId: courseHex,
                                domainId,
                            });
                        } else {
                            blockers.push({
                                code: 'PRIVATE_OWNER_UNRESOLVABLE',
                                message:
                                    boundCourseOwners.length === 0
                                        ? `private course node ${courseHex} ("${trimmedTitle}") has empty ownerUids and no bound course to determine ownerUid; provide --private-owner-map`
                                        : `private course node ${courseHex} ("${trimmedTitle}") has empty ownerUids and conflicting bound course owners [${boundCourseOwners.join(', ')}] in domain "${domainId}"; provide --private-owner-map`,
                                nodeId: courseHex,
                                domainId,
                                details: { sourceOwnerUids, boundCourseOwners },
                            });
                        }
                    } else {
                        // Multiple ownerUids (> 1)
                        const matchingCourseOwners = boundCourseOwners.filter((uid) => sourceOwnerUids.includes(uid));
                        if (matchingCourseOwners.length === 1 && boundCourseOwners.length === 1) {
                            resolvedOwnerUid = matchingCourseOwners[0];
                            resolution = 'multi_owner_course_tiebreak';
                            droppedOwnerUids = sourceOwnerUids.filter((uid) => uid !== resolvedOwnerUid);
                            warnings.push({
                                code: 'PRIVATE_MULTI_OWNER_TIEBROKEN_BY_COURSE',
                                message: `private course node ${courseHex} ("${trimmedTitle}") had multiple ownerUids [${sourceOwnerUids.join(', ')}]; selected course owner ${resolvedOwnerUid} in domain "${domainId}" (dropped [${droppedOwnerUids.join(', ')}]); override via --private-owner-map if needed`,
                                nodeId: courseHex,
                                domainId,
                                details: { sourceOwnerUids, resolvedOwnerUid, droppedOwnerUids },
                            });
                        } else {
                            blockers.push({
                                code: 'PRIVATE_MULTI_OWNER_CONFLICT',
                                message: `private course node ${courseHex} ("${trimmedTitle}") has conflicting multiple ownerUids [${sourceOwnerUids.join(', ')}] in domain "${domainId}" (bound course owners: [${boundCourseOwners.join(', ')}]); specify exact owner via --private-owner-map`,
                                nodeId: courseHex,
                                domainId,
                                details: { sourceOwnerUids, boundCourseOwners },
                            });
                        }
                    }

                    if (resolvedOwnerUid !== null && virtualUidSet.has(resolvedOwnerUid)) {
                        blockers.push({
                            code: 'TEACHER_MAP_VIRTUAL_OWNER_FORBIDDEN',
                            message: `private course node ${courseHex} ("${trimmedTitle}") resolved to virtual account uid=${resolvedOwnerUid}; teacher mindmaps must be owned by a real teacher account`,
                            nodeId: courseHex,
                            domainId,
                            details: { resolvedOwnerUid },
                        });
                    }

                    const targetMapId = deterministicObjectId(
                        `v3:teacher-map:${legacyMapHex}:${courseHex}:${domainId}`,
                        usedObjectIds,
                    );
                    const nodeIdMap = new Map<string, ObjectId>();
                    for (const node of subtree) {
                        const origHex = hex(node._id);
                        if (!clonedForCrossDomain) {
                            nodeIdMap.set(origHex, new ObjectId(node._id));
                        } else {
                            nodeIdMap.set(
                                origHex,
                                deterministicObjectId(`v3:teacher-split-node:${courseHex}:${domainId}:${origHex}`, usedObjectIds),
                            );
                        }
                    }
                    const targetRootNodeId = nodeIdMap.get(courseHex)!;

                    privateNodeResolutions.push({
                        sourceNodeId: courseHex,
                        topic: trimmedTitle,
                        domainId,
                        targetMapId: hex(targetMapId),
                        targetRootNodeId: hex(targetRootNodeId),
                        sourceOwnerUids,
                        boundCourseOwners,
                        resolvedOwnerUid,
                        resolution,
                        droppedOwnerUids,
                        clonedForCrossDomain,
                    });

                    teacherTargetByCourseNodeAndDomain.set(`${domainId}:${courseHex}`, {
                        mapId: targetMapId,
                        nodeIdMap,
                        cloned: clonedForCrossDomain,
                    });

                    if (resolvedOwnerUid === null) continue;

                    const teacherMap: MindmapV3TargetTeacherMap = {
                        _id: targetMapId,
                        kind: 'teacher',
                        domainId,
                        ownerUid: resolvedOwnerUid,
                        title: trimmedTitle,
                        ...(trimmedDesc ? { description: trimmedDesc } : {}),
                        rootNodeId: new ObjectId(targetRootNodeId),
                        layoutDirection: legacyMap.layoutDirection,
                        order: Number(courseNode.order || 0),
                        sourcePublicMapId: null,
                        sourcePublicMapSyncedAt: null,
                        createdAt: mapCreatedAt,
                        updatedAt: mapUpdatedAt,
                    };
                    targetMaps.push(teacherMap);

                    for (const node of subtree) {
                        const origHex = hex(node._id);
                        const isRoot = origHex === courseHex;
                        const mappedId = nodeIdMap.get(origHex)!;
                        const mappedParentId = isRoot ? null : nodeIdMap.get(hex(node.parentId!))!;
                        const isDirectChildOfRoot = !isRoot && isObjectId(node.parentId) && hex(node.parentId) === courseHex;
                        const nodeDesc = typeof node.description === 'string' && node.description.trim()
                            ? node.description.trim()
                            : undefined;
                        const nodeColor = typeof node.color === 'string' && node.color.trim()
                            ? node.color.trim()
                            : undefined;
                        const layoutSide = isDirectChildOfRoot && (node.layoutSide === 'left' || node.layoutSide === 'right')
                            ? node.layoutSide
                            : undefined;

                        // Convert legacy problemIds + domain problems previously mounted on this private node -> problemDocIds
                        const problemDocIds: number[] = [];
                        const seenDocIds = new Set<number>();
                        for (const rawPid of Array.isArray(node.problemIds) ? node.problemIds : []) {
                            const trimmedPid = String(rawPid).trim();
                            if (!POSITIVE_INT_STRING.test(trimmedPid)) {
                                if (!clonedForCrossDomain) {
                                    droppedLegacyProblemIds.push({
                                        nodeId: origHex,
                                        topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                                        rawProblemId: rawPid,
                                        domainId,
                                        reason: 'invalid_doc_id',
                                    });
                                }
                                continue;
                            }
                            const numericDocId = Number(trimmedPid);
                            if (!Number.isSafeInteger(numericDocId) || numericDocId < 1) {
                                if (!clonedForCrossDomain) {
                                    droppedLegacyProblemIds.push({
                                        nodeId: origHex,
                                        topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                                        rawProblemId: rawPid,
                                        domainId,
                                        reason: 'invalid_doc_id',
                                    });
                                }
                                continue;
                            }
                            const inDomain = problemsByDomainAndDocId.get(`${domainId}/${numericDocId}`);
                            if (!inDomain) {
                                const existsAnywhere = (problemsByDocId.get(numericDocId) || []).length > 0;
                                droppedLegacyProblemIds.push({
                                    nodeId: origHex,
                                    topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                                    rawProblemId: rawPid,
                                    domainId,
                                    docId: numericDocId,
                                    reason: existsAnywhere ? 'not_in_teacher_domain' : 'problem_not_found',
                                });
                                continue;
                            }
                            if (inDomain.archivedAt != null) {
                                droppedLegacyProblemIds.push({
                                    nodeId: origHex,
                                    topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                                    rawProblemId: rawPid,
                                    domainId,
                                    docId: numericDocId,
                                    reason: 'problem_archived',
                                });
                                continue;
                            }
                            if (!seenDocIds.has(numericDocId)) {
                                seenDocIds.add(numericDocId);
                                problemDocIds.push(numericDocId);
                            }
                        }

                        const referencedDocIds = (privateRefProblemsByNodeAndDomain.get(`${domainId}:${origHex}`) || [])
                            .slice()
                            .sort((a, b) => a - b);
                        for (const docId of referencedDocIds) {
                            if (!seenDocIds.has(docId)) {
                                seenDocIds.add(docId);
                                problemDocIds.push(docId);
                            }
                        }

                        if (problemDocIds.length > MAX_TEACHER_NODE_PROBLEMS) {
                            warnings.push({
                                code: 'TEACHER_NODE_PROBLEMS_TRUNCATED',
                                message: `teacher node ${hex(mappedId)} ("${String(node.topic || '')}") exceeded ${MAX_TEACHER_NODE_PROBLEMS} problems (${problemDocIds.length}); truncated to ${MAX_TEACHER_NODE_PROBLEMS}`,
                                nodeId: hex(mappedId),
                                domainId,
                                details: { totalCount: problemDocIds.length, keptCount: MAX_TEACHER_NODE_PROBLEMS },
                            });
                            problemDocIds.length = MAX_TEACHER_NODE_PROBLEMS;
                        }

                        const targetNode: MindmapV3TargetNode = {
                            _id: new ObjectId(mappedId),
                            mapId: new ObjectId(targetMapId),
                            parentId: mappedParentId ? new ObjectId(mappedParentId) : null,
                            topic: typeof node.topic === 'string' ? node.topic.trim() : '',
                            ...(nodeDesc ? { description: nodeDesc } : {}),
                            ...(nodeColor ? { color: nodeColor } : {}),
                            ...(layoutSide ? { layoutSide } : {}),
                            order: isRoot ? 0 : Number(node.order || 0),
                            tags: [],
                            sourcePublicNodeId: null,
                            problemDocIds,
                            createdAt: new Date(node.createdAt!.getTime()),
                            updatedAt: new Date(node.updatedAt!.getTime()),
                        };

                        nodeWrites.push({
                            mode: clonedForCrossDomain ? 'insert' : 'update',
                            sourceNodeId: clonedForCrossDomain ? null : new ObjectId(node._id),
                            expectedMapId: clonedForCrossDomain ? null : new ObjectId(legacyMap._id),
                            expectedUpdatedAt: clonedForCrossDomain ? null : new Date(node.updatedAt!.getTime()),
                            target: targetNode,
                        });
                    }
                }
            }
        }
    }

    // 6. Plan ProblemDoc updates, orphan schoolBank detection, and unmapped public problem audit
    const problemUpdates: MindmapV3ProblemUpdate[] = [];
    const orphanSchoolBankProblems: MindmapV3OrphanSchoolBankProblem[] = [];
    const unmappedLegacyPublicProblems: MindmapV3UnmappedPublicProblem[] = [];

    for (const problem of sortedProblems) {
        const pKey = problemKey(problem);
        const beforeTopHexes = extractStoredObjectIdHexes(problem.knowledgeNodeIds);
        const hasManagedSelected = Array.isArray(problem.managedAuthoring?.selectedMindmapNodeIds);
        const beforeManagedHexes = hasManagedSelected
            ? extractStoredObjectIdHexes(problem.managedAuthoring!.selectedMindmapNodeIds)
            : [];
        const beforeEffectiveHexes = problem.authoringMode === 'managed'
            ? [...new Set([...beforeTopHexes, ...beforeManagedHexes])]
            : beforeTopHexes;

        const mergedCandidateHexes = new Set<string>(beforeEffectiveHexes);
        for (const addedHex of addedPublicNodesByProblem.get(pKey) || []) {
            mergedCandidateHexes.add(addedHex);
        }

        // Keep ONLY valid non-root public/hidden nodes in knowledgeNodeIds
        const afterPublicHexes: string[] = [];
        for (const candidateHex of [...mergedCandidateHexes].sort()) {
            const pubInfo = publicNodeKindById.get(candidateHex);
            if (!pubInfo) {
                if (!privateNodeSet.has(candidateHex)) {
                    warnings.push({
                        code: 'DANGLING_PROBLEM_NODE_REF_STRIPPED',
                        message: `problem ${pKey} referenced non-existent mindmap node ${candidateHex}; stripped from knowledgeNodeIds`,
                        nodeId: candidateHex,
                        domainId: problem.domainId,
                    });
                }
                continue;
            }
            if (pubInfo.isRoot) {
                warnings.push({
                    code: 'PROBLEM_ROOT_NODE_REF_STRIPPED',
                    message: `problem ${pKey} referenced promoted public root node ${candidateHex}; stripped from knowledgeNodeIds`,
                    nodeId: candidateHex,
                    domainId: problem.domainId,
                });
                continue;
            }
            afterPublicHexes.push(candidateHex);
        }

        const hasPublishedPublicNode = afterPublicHexes.some((nodeHex) => {
            const info = publicNodeKindById.get(nodeHex);
            return Boolean(info && !info.isRoot && (info.publicVisibility === 'public' || info.publicVisibility === 'teachers_only'));
        });

        // Compute old vs new mindmap-derived tags while preserving non-mindmap source tags
        const oldMindmapTags = new Set<string>();
        for (const nodeHex of beforeEffectiveHexes) {
            for (const tag of computePathTags(nodeHex, oldTreeMetaById)) oldMindmapTags.add(tag);
        }
        const newMindmapTags: string[] = [];
        for (const nodeHex of afterPublicHexes) {
            for (const tag of computePathTags(nodeHex, newPublicTreeMetaById)) {
                if (!newMindmapTags.includes(tag)) newMindmapTags.push(tag);
            }
        }

        const existingTags = Array.isArray(problem.tag)
            ? problem.tag.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean)
            : [];
        const knowledgeChanged = !sameStringSet(beforeTopHexes, afterPublicHexes);
        const managedSelectedChanged = hasManagedSelected && !sameStringSet(beforeManagedHexes, afterPublicHexes);
        const mindmapTagSetChanged = !sameStringSet([...oldMindmapTags], newMindmapTags);
        const missingDerivedTag = newMindmapTags.some((tag) => !existingTags.includes(tag));
        const needsTagRecompute = knowledgeChanged || mindmapTagSetChanged || missingDerivedTag;
        const nextTags = needsTagRecompute
            ? mergeTagsPreservingNonMindmap(problem.tag, oldMindmapTags, newMindmapTags)
            : existingTags;
        const tagsActuallyChanged = needsTagRecompute && !sameValue(problem.tag ?? [], nextTags);

        // Q19#1 / Q19#2=B: Orphan schoolBank detection & auto-unset
        const activeSchoolBank = isActiveSchoolBank(problem.schoolBank);
        const isOrphanSchoolBank = activeSchoolBank && (problem.archivedAt != null || !hasPublishedPublicNode);
        if (isOrphanSchoolBank) {
            const hadOnlyPrivateNodes = beforeEffectiveHexes.length > 0
                && beforeEffectiveHexes.every((nodeHex) => privateNodeSet.has(nodeHex));
            const reason: MindmapV3OrphanSchoolBankProblem['reason'] = problem.archivedAt != null
                ? 'archived_problem'
                : (hadOnlyPrivateNodes ? 'only_private_nodes' : 'no_published_public_node');
            const sbMeta = extractSchoolBankMeta(problem.schoolBank);
            orphanSchoolBankProblems.push({
                domainId: problem.domainId,
                docId: problem.docId,
                pid: String(problem.pid || problem.docId),
                title: problem.title || '(无标题)',
                owner: isPositiveSafeInt(problem.owner) ? problem.owner : null,
                hidden: problem.hidden === true,
                sharedBy: sbMeta.sharedBy,
                sharedAt: sbMeta.sharedAt,
                previousKnowledgeNodeIds: beforeEffectiveHexes.slice().sort(),
                reason,
            });
        }

        // Audit historical public problems without published public node (NOT auto-hidden)
        if (problem.hidden !== true && problem.archivedAt == null && !hasPublishedPublicNode) {
            unmappedLegacyPublicProblems.push({
                domainId: problem.domainId,
                docId: problem.docId,
                pid: String(problem.pid || problem.docId),
                title: problem.title || '(无标题)',
                owner: isPositiveSafeInt(problem.owner) ? problem.owner : null,
                previousKnowledgeNodeIds: beforeEffectiveHexes.slice().sort(),
            });
        }

        const set: Record<string, unknown> = {};
        const unset: string[] = [];
        const hasKnowledgeMapId = Object.hasOwn(problem, 'knowledgeMapId');
        const hasVirtualAttributionId = Object.hasOwn(problem, 'virtualAttributionId');
        const hasSchoolBankField = Object.hasOwn(problem, 'schoolBank');

        if (knowledgeChanged || (afterPublicHexes.length > 0 && !Object.hasOwn(problem, 'knowledgeNodeIds'))) {
            set.knowledgeNodeIds = afterPublicHexes.map((id) => new ObjectId(id));
        }
        if (managedSelectedChanged) {
            set['managedAuthoring.selectedMindmapNodeIds'] = afterPublicHexes.map((id) => new ObjectId(id));
        }
        if (tagsActuallyChanged) {
            set.tag = nextTags;
        }
        if (hasKnowledgeMapId) unset.push('knowledgeMapId');
        if (hasVirtualAttributionId) unset.push('virtualAttributionId');
        if (isOrphanSchoolBank) unset.push('schoolBank');

        if (Object.keys(set).length > 0 || unset.length > 0) {
            unset.sort();
            problemUpdates.push({
                _id: new ObjectId(problem._id),
                domainId: problem.domainId,
                docId: problem.docId,
                expected: {
                    hasKnowledgeMapId,
                    ...(hasKnowledgeMapId && isObjectId(problem.knowledgeMapId) ? { knowledgeMapId: new ObjectId(problem.knowledgeMapId) } : {}),
                    hasVirtualAttributionId,
                    hasSchoolBank: hasSchoolBankField,
                    ...(hasSchoolBankField ? { schoolBank: cloneValue(problem.schoolBank) } : {}),
                    hasKnowledgeNodeIds: Object.hasOwn(problem, 'knowledgeNodeIds'),
                    ...(Object.hasOwn(problem, 'knowledgeNodeIds') ? { knowledgeNodeIds: cloneValue(problem.knowledgeNodeIds) } : {}),
                },
                set,
                unset,
                unsetOrphanSchoolBank: isOrphanSchoolBank,
            });
        }
    }

    // 7. Plan TrainingDoc course updates
    const courseUpdates: MindmapV3CourseUpdate[] = [];
    const sortedCourses = snapshot.courses
        .slice()
        .sort((left, right) => compareText(courseKey(left), courseKey(right)));
    for (const course of sortedCourses) {
        const hasLegacyBinding = isObjectId(course.knowledgeCourseNodeId);
        const hasVirtualAttributionId = Object.hasOwn(course, 'virtualAttributionId');
        if (!hasLegacyBinding && !hasVirtualAttributionId) continue;

        const set: Record<string, unknown> = {};
        const unset: string[] = [];
        let remappedDagNodes = 0;

        if (hasLegacyBinding) {
            const boundHex = hex(course.knowledgeCourseNodeId!);
            const pubMapId = publicMapIdByCourseNode.get(boundHex);
            const teacherTarget = teacherTargetByCourseNodeAndDomain.get(`${course.domainId}:${boundHex}`);
            if (pubMapId) {
                set.mindmapId = new ObjectId(pubMapId);
                unset.push('knowledgeCourseNodeId');
            } else if (teacherTarget) {
                set.mindmapId = new ObjectId(teacherTarget.mapId);
                unset.push('knowledgeCourseNodeId');
                if (teacherTarget.cloned && Array.isArray(course.dag)) {
                    const remapped = remapDagSourceNodeIds(course.dag, teacherTarget.nodeIdMap);
                    if (remapped.remappedCount > 0) {
                        set.dag = remapped.dag;
                        remappedDagNodes = remapped.remappedCount;
                    }
                }
            }
        }
        if (hasVirtualAttributionId) unset.push('virtualAttributionId');

        if (Object.keys(set).length > 0 || unset.length > 0) {
            unset.sort();
            courseUpdates.push({
                _id: new ObjectId(course._id),
                domainId: course.domainId,
                docId: new ObjectId(course.docId),
                ...(hasLegacyBinding ? { expectedKnowledgeCourseNodeId: new ObjectId(course.knowledgeCourseNodeId!) } : {}),
                expectedHasVirtualAttributionId: hasVirtualAttributionId,
                set,
                unset,
                remappedDagNodes,
            });
        }
    }

    // Validate every --private-owner-map override key refers to an existing private course node (fail-fast against typos)
    const knownPrivateOverrideKeys = new Set<string>();
    for (const entry of privateNodeResolutions) {
        knownPrivateOverrideKeys.add(entry.sourceNodeId);
        knownPrivateOverrideKeys.add(`${entry.domainId}:${entry.sourceNodeId}`);
    }
    for (const overrideKey of Object.keys(privateOwnerOverrides)) {
        if (!knownPrivateOverrideKeys.has(overrideKey)) {
            blockers.push({
                code: 'UNKNOWN_PRIVATE_OWNER_OVERRIDE',
                message: `privateOwnerOverrides key "${overrideKey}" does not match any private course node in this snapshot`,
                details: { overrideKey },
            });
        }
    }

    // Deterministic ordering of output arrays
    targetMaps.sort((left, right) => compareHex(left._id, right._id));
    nodeWrites.sort((left, right) => compareHex(left.target._id, right.target._id));
    privateNodeResolutions.sort(
        (left, right) => compareText(left.sourceNodeId, right.sourceNodeId) || compareText(left.domainId, right.domainId),
    );
    orphanSchoolBankProblems.sort(
        (left, right) => compareText(left.domainId, right.domainId) || left.docId - right.docId,
    );
    unmappedLegacyPublicProblems.sort(
        (left, right) => compareText(left.domainId, right.domainId) || left.docId - right.docId,
    );
    droppedLegacyProblemIds.sort(
        (left, right) => compareText(left.nodeId, right.nodeId) || compareText(left.rawProblemId, right.rawProblemId) || compareText(left.domainId || '', right.domainId || ''),
    );
    rootLevelProblemIds.sort(
        (left, right) => compareText(left.nodeId, right.nodeId) || compareText(left.domainId, right.domainId) || left.docId - right.docId,
    );
    blockers.sort(
        (left, right) => compareText(left.code, right.code) || compareText(left.nodeId || '', right.nodeId || '') || compareText(left.message, right.message),
    );
    warnings.sort(
        (left, right) => compareText(left.code, right.code) || compareText(left.nodeId || '', right.nodeId || '') || compareText(left.message, right.message),
    );

    const plan: MindmapV3MigrationPlan = {
        schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
        fingerprint: '',
        options: {
            privateOwnerOverrides,
        },
        blockers,
        warnings,
        sourceSummary: {
            legacyMapId: legacyMap && isObjectId(legacyMap._id) ? hex(legacyMap._id) : null,
            legacyRootNodeId: legacyRootHex,
            sourceMapCount: snapshot.maps.length,
            sourceNodeCount: snapshot.nodes.length,
            sourceProblemCount: snapshot.problems.length,
            sourceCourseCount: snapshot.courses.length,
            publicCourseNodes,
            hiddenCourseNodes,
            privateCourseNodes,
        },
        privateNodeResolutions,
        deletedLegacyMapId: legacyMap && isObjectId(legacyMap._id) ? new ObjectId(legacyMap._id) : null,
        deletedLegacyRootNodeId: legacyRoot ? new ObjectId(legacyRoot._id) : null,
        targetMaps,
        nodeWrites,
        problemUpdates,
        courseUpdates,
        orphanSchoolBankProblems,
        unmappedLegacyPublicProblems,
        droppedLegacyProblemIds,
        rootLevelProblemIds,
        legacyCleanup,
        sourceDigest,
    };

    plan.fingerprint = mindmapV3PlanFingerprint(plan);
    return plan;
}

/* ─── Serialization & Orphan CSV Export ─── */

export function serializeMindmapV3Plan(plan: MindmapV3MigrationPlan): unknown {
    return BSON.EJSON.serialize(plan, { relaxed: false });
}

export function deserializeMindmapV3Plan(raw: unknown): MindmapV3MigrationPlan {
    let parsed: unknown;
    try {
        parsed = BSON.EJSON.deserialize(raw as Document);
    } catch (error) {
        throw new MindmapV3MigrationError('mindmap v3 plan report is not valid EJSON', 'MINDMAP_V3_PLAN_INVALID', [], error);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new MindmapV3MigrationError('mindmap v3 plan report is malformed', 'MINDMAP_V3_PLAN_INVALID');
    }
    const plan = parsed as MindmapV3MigrationPlan;
    if (plan.schemaVersion !== MINDMAP_V3_SCHEMA_VERSION) {
        throw new MindmapV3MigrationError(
            `mindmap v3 plan schemaVersion=${String(plan.schemaVersion)} is unsupported (expected ${MINDMAP_V3_SCHEMA_VERSION})`,
            'MINDMAP_V3_PLAN_INVALID',
        );
    }
    if (typeof plan.fingerprint !== 'string' || !SHA256_HEX.test(plan.fingerprint)) {
        throw new MindmapV3MigrationError('mindmap v3 plan fingerprint is malformed', 'MINDMAP_V3_PLAN_INVALID');
    }
    const recomputed = mindmapV3PlanFingerprint(plan);
    if (recomputed !== plan.fingerprint) {
        throw new MindmapV3MigrationError(
            `mindmap v3 plan fingerprint integrity check failed (stored=${plan.fingerprint}, computed=${recomputed})`,
            'MINDMAP_V3_PLAN_TAMPERED',
        );
    }
    return plan;
}

function escapeCsvCell(value: unknown): string {
    const text = value === null || value === undefined ? '' : String(value);
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
}

export function formatOrphanSchoolBankCsv(orphans: readonly MindmapV3OrphanSchoolBankProblem[]): string {
    const header = ['domainId', 'docId', 'pid', 'title', 'owner', 'hidden', 'sharedBy', 'sharedAt', 'previousKnowledgeNodeIds', 'reason'];
    const lines = [header.join(',')];
    for (const item of orphans) {
        lines.push(
            [
                item.domainId,
                item.docId,
                item.pid,
                item.title,
                item.owner ?? '',
                item.hidden ? 'true' : 'false',
                item.sharedBy ?? '',
                item.sharedAt ?? '',
                item.previousKnowledgeNodeIds.join(';'),
                item.reason,
            ]
                .map(escapeCsvCell)
                .join(','),
        );
    }
    return `${lines.join('\n')}\n`;
}

export function summarizeMindmapV3Plan(plan: MindmapV3MigrationPlan) {
    return {
        schemaVersion: plan.schemaVersion,
        fingerprint: plan.fingerprint,
        sourceDigest: plan.sourceDigest,
        blockerCount: plan.blockers.length,
        warningCount: plan.warnings.length,
        blockers: plan.blockers,
        warnings: plan.warnings,
        sourceSummary: plan.sourceSummary,
        targetSummary: {
            publicMaps: plan.targetMaps.filter((m) => m.kind === 'public' && m.publicVisibility === 'public').length,
            teachersOnlyMaps: plan.targetMaps.filter((m) => m.kind === 'public' && m.publicVisibility === 'teachers_only').length,
            teacherMaps: plan.targetMaps.filter((m) => m.kind === 'teacher').length,
            nodeWrites: plan.nodeWrites.length,
            problemUpdates: plan.problemUpdates.length,
            courseUpdates: plan.courseUpdates.length,
            orphanSchoolBankCount: plan.orphanSchoolBankProblems.length,
            unmappedLegacyPublicCount: plan.unmappedLegacyPublicProblems.length,
            droppedLegacyProblemIdCount: plan.droppedLegacyProblemIds.length,
            rootLevelProblemIdCount: plan.rootLevelProblemIds.length,
        },
        legacyCleanup: plan.legacyCleanup,
    };
}

/* ─── Apply Engine (Gate-Enforced, Live Fingerprint Re-Verified, CAS) ─── */

function assertApplyGates(plan: MindmapV3MigrationPlan, gates: MindmapV3ApplyGates): void {
    if (!plan || typeof plan !== 'object' || plan.schemaVersion !== MINDMAP_V3_SCHEMA_VERSION) {
        throw new MindmapV3MigrationError('mindmap v3 plan is malformed', 'MINDMAP_V3_PLAN_INVALID');
    }
    if (gates.serviceStopped !== true) {
        throw new MindmapV3MigrationError(
            'serviceStopped=true is required; stop Hydro before applying mindmap:migrate-v3',
            'MINDMAP_V3_SERVICE_RUNNING',
        );
    }
    if (gates.backupConfirmed !== true) {
        throw new MindmapV3MigrationError(
            'backupConfirmed=true is required after completing full and collection backups',
            'MINDMAP_V3_BACKUP_REQUIRED',
        );
    }
    if (!isPositiveSafeInt(gates.actor)) {
        throw new MindmapV3MigrationError('actor must be a positive integer uid', 'MINDMAP_V3_CONFIRMATION_REQUIRED');
    }
    if (!SHA256_HEX.test(gates.fingerprint || '')) {
        throw new MindmapV3MigrationError('fingerprint must be a 64-character hex SHA-256 digest', 'MINDMAP_V3_FINGERPRINT_INVALID');
    }
    if (plan.fingerprint !== mindmapV3PlanFingerprint(plan)) {
        throw new MindmapV3MigrationError('plan fingerprint does not match plan contents', 'MINDMAP_V3_PLAN_TAMPERED');
    }
    if (gates.fingerprint !== plan.fingerprint) {
        throw new MindmapV3MigrationError(
            `provided fingerprint ${gates.fingerprint} does not match plan fingerprint ${plan.fingerprint}`,
            'MINDMAP_V3_FINGERPRINT_MISMATCH',
        );
    }
    const expectedConfirm = `${MINDMAP_V3_CONFIRM_PREFIX}${plan.fingerprint}`;
    if (gates.confirm !== expectedConfirm) {
        throw new MindmapV3MigrationError(
            `confirmation token mismatch; expected ${expectedConfirm}`,
            'MINDMAP_V3_CONFIRMATION_REQUIRED',
        );
    }
    if (plan.blockers.length > 0) {
        throw new MindmapV3MigrationError(
            `cannot apply plan with ${plan.blockers.length} unresolved blocker(s)`,
            'MINDMAP_V3_PLAN_BLOCKED',
            plan.blockers.map((b) => `[${b.code}] ${b.message}`),
            plan.blockers,
        );
    }
    if (!plan.deletedLegacyMapId || !plan.deletedLegacyRootNodeId) {
        throw new MindmapV3MigrationError('plan is missing legacy map/root ids to retire', 'MINDMAP_V3_PLAN_INVALID');
    }
}

export async function applyMindmapV3MigrationPlan(
    repo: MindmapV3MigrationRepository,
    plan: MindmapV3MigrationPlan,
    gates: MindmapV3ApplyGates,
): Promise<MindmapV3ApplyReport> {
    assertApplyGates(plan, gates);

    // 1. Live snapshot check: fail closed on already-migrated DB OR any live drift
    const liveSnapshot = await repo.snapshot();
    if (isAlreadyMigratedV3Snapshot(liveSnapshot)) {
        throw new MindmapV3MigrationError(
            'mindmap v3 migration has already been applied; refusing destructive repeat execution',
            'ALREADY_MIGRATED',
        );
    }

    const livePlan = buildMindmapV3MigrationPlan(liveSnapshot, plan.options);
    if (livePlan.blockers.length > 0) {
        throw new MindmapV3MigrationError(
            `live database now has ${livePlan.blockers.length} unresolved blocker(s)`,
            'MINDMAP_V3_PLAN_BLOCKED',
            livePlan.blockers.map((b) => `[${b.code}] ${b.message}`),
            livePlan.blockers,
        );
    }
    if (livePlan.fingerprint !== gates.fingerprint || livePlan.fingerprint !== plan.fingerprint) {
        throw new MindmapV3MigrationError(
            `live database fingerprint (${livePlan.fingerprint}) does not match expected plan fingerprint (${gates.fingerprint}); re-run plan and review changes`,
            'MINDMAP_V3_FINGERPRINT_MISMATCH',
            [],
            { expected: gates.fingerprint, live: livePlan.fingerprint },
        );
    }

    const appliedAt = new Date();
    const counts: MindmapV3ApplyReport['counts'] = {
        publicMapsInserted: 0,
        teacherMapsInserted: 0,
        nodesUpdated: 0,
        nodesInserted: 0,
        legacyRootDeleted: 0,
        legacyMapDeleted: 0,
        problemsUpdated: 0,
        orphanSchoolBankUnset: 0,
        coursesUpdated: 0,
        coursesDagRemapped: 0,
        retiredIndexesDropped: 0,
        v3IndexesEnsured: 0,
        virtualAttributionsDropped: false,
    };

    // 2. Drop retired legacy indexes first so rebuilding the 8 v3 indexes never hits IndexOptionsConflict (code 85)
    for (const collection of ['mindmap.maps', 'mindmap.nodes'] as const) {
        for (const indexName of MINDMAP_V3_RETIRED_INDEXES[collection]) {
            const res = await repo.dropIndex(collection, indexName);
            if (res === 'dropped') counts.retiredIndexesDropped += 1;
        }
    }

    // 3. Insert new multi-map documents
    for (const targetMap of livePlan.targetMaps) {
        await repo.insertMap(cloneValue(targetMap));
        if (targetMap.kind === 'public') counts.publicMapsInserted += 1;
        else counts.teacherMapsInserted += 1;
    }

    // 4. CAS-update preserved nodes & insert cross-domain split teacher clones
    for (const write of livePlan.nodeWrites) {
        if (write.mode === 'update') {
            await repo.updateNodeCas(
                write.sourceNodeId!,
                write.expectedMapId!,
                write.expectedUpdatedAt!,
                cloneValue(write.target),
            );
            counts.nodesUpdated += 1;
        } else {
            await repo.insertNode(cloneValue(write.target));
            counts.nodesInserted += 1;
        }
    }

    // 5. Retire legacy global root placeholder & legacy single-tree map
    counts.legacyRootDeleted = await repo.deleteLegacyRootNode(
        livePlan.deletedLegacyRootNodeId!,
        livePlan.deletedLegacyMapId!,
    );
    if (counts.legacyRootDeleted !== 1) {
        throw new MindmapV3MigrationError(
            `expected to delete 1 legacy global root node ${hex(livePlan.deletedLegacyRootNodeId!)}, deleted ${counts.legacyRootDeleted}`,
            'MINDMAP_V3_CAS_CONFLICT',
        );
    }
    counts.legacyMapDeleted = await repo.deleteLegacyMap(
        livePlan.deletedLegacyMapId!,
        livePlan.deletedLegacyRootNodeId!,
    );
    if (counts.legacyMapDeleted !== 1) {
        throw new MindmapV3MigrationError(
            `expected to delete 1 legacy map ${hex(livePlan.deletedLegacyMapId!)}, deleted ${counts.legacyMapDeleted}`,
            'MINDMAP_V3_CAS_CONFLICT',
        );
    }

    // 6. CAS-update problems (knowledgeNodeIds, managedAuthoring.selectedMindmapNodeIds, tag, unset knowledgeMapId/virtualAttributionId/orphan schoolBank)
    for (const problemUpdate of livePlan.problemUpdates) {
        await repo.updateProblemCas(problemUpdate);
        counts.problemsUpdated += 1;
        if (problemUpdate.unsetOrphanSchoolBank) counts.orphanSchoolBankUnset += 1;
    }

    if (livePlan.orphanSchoolBankProblems.length > 0) {
        await repo.writeAudit({
            type: 'migration.mindmap_v3.unset_orphan_school_bank',
            domainId: 'system',
            operator: gates.actor,
            actor: gates.actor,
            fingerprint: livePlan.fingerprint,
            count: livePlan.orphanSchoolBankProblems.length,
            problems: livePlan.orphanSchoolBankProblems.map((item) => ({
                domainId: item.domainId,
                docId: item.docId,
                pid: item.pid,
                title: item.title,
                owner: item.owner,
                reason: item.reason,
            })),
            time: appliedAt,
        });
    }

    // 7. CAS-update courses (knowledgeCourseNodeId -> mindmapId, plus remapped dag if cross-domain private split)
    for (const courseUpdate of livePlan.courseUpdates) {
        await repo.updateCourseCas(courseUpdate);
        counts.coursesUpdated += 1;
        if (courseUpdate.remappedDagNodes > 0) counts.coursesDagRemapped += 1;
    }

    // 8. Drop undeployed krypton.virtualAttributions collection if present
    if (livePlan.legacyCleanup.virtualAttributionsCollection.exists) {
        counts.virtualAttributionsDropped = await repo.dropVirtualAttributionsCollection();
    }

    // 9. Rebuild all 8 exact v3 indexes
    for (const indexSpec of MINDMAP_V3_INDEXES) {
        await repo.ensureIndex(indexSpec);
        counts.v3IndexesEnsured += 1;
    }

    // 10. Persist v3 schema marker in system collection
    await repo.writeSchemaMarker({
        _id: MINDMAP_V3_MARKER_ID,
        value: {
            schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
            fingerprint: livePlan.fingerprint,
            actor: gates.actor,
            appliedAt: appliedAt.toISOString(),
            orphanSchoolBankCount: livePlan.orphanSchoolBankProblems.length,
            ...(gates.backupMetadata ? { backupMetadata: gates.backupMetadata } : {}),
        },
    });

    // 11. Write master migration audit log
    await repo.writeAudit({
        type: 'migration.mindmap_v3.apply',
        domainId: 'system',
        operator: gates.actor,
        actor: gates.actor,
        schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
        fingerprint: livePlan.fingerprint,
        counts,
        orphanSchoolBankCount: livePlan.orphanSchoolBankProblems.length,
        unmappedLegacyPublicCount: livePlan.unmappedLegacyPublicProblems.length,
        ...(gates.backupMetadata ? { backupMetadata: gates.backupMetadata } : {}),
        time: appliedAt,
    });

    logger.info(
        'mindmap:migrate-v3 applied actor=%d fingerprint=%s publicMaps=%d teacherMaps=%d nodesUpdated=%d nodesInserted=%d problemsUpdated=%d orphanSchoolBankUnset=%d coursesUpdated=%d',
        gates.actor,
        livePlan.fingerprint,
        counts.publicMapsInserted,
        counts.teacherMapsInserted,
        counts.nodesUpdated,
        counts.nodesInserted,
        counts.problemsUpdated,
        counts.orphanSchoolBankUnset,
        counts.coursesUpdated,
    );

    return {
        schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
        fingerprint: livePlan.fingerprint,
        actor: gates.actor,
        appliedAt: appliedAt.toISOString(),
        counts,
        orphanSchoolBankProblems: livePlan.orphanSchoolBankProblems,
    };
}

/* ─── Verify Engine (Standalone OR Plan-Cross-Checked) ─── */

function verifyIndexMatch(actual: MindmapV3IndexSpec | undefined, expected: MindmapV3IndexDefinition, diffs: string[]): void {
    if (!actual) {
        diffs.push(`missing v3 index ${expected.collection}.${expected.name}`);
        return;
    }
    if (!sameValue(actual.key, expected.key)) {
        diffs.push(`index ${expected.collection}.${expected.name} key mismatch`);
    }
    if (Boolean(actual.unique) !== Boolean(expected.unique)) {
        diffs.push(`index ${expected.collection}.${expected.name} unique mismatch`);
    }
    if (expected.partialFilterExpression !== undefined && !sameValue(actual.partialFilterExpression, expected.partialFilterExpression)) {
        diffs.push(`index ${expected.collection}.${expected.name} partialFilterExpression mismatch`);
    }
}

export async function verifyMindmapV3Migration(
    repo: MindmapV3MigrationRepository,
    plan?: MindmapV3MigrationPlan,
): Promise<MindmapV3VerifyReport> {
    if (plan && mindmapV3PlanFingerprint(plan) !== plan.fingerprint) {
        throw new MindmapV3MigrationError('mindmap v3 plan fingerprint is invalid', 'MINDMAP_V3_PLAN_TAMPERED');
    }

    const live = await repo.snapshot();
    assertSnapshotShape(live);
    const diffs: string[] = [];

    // 1. Schema marker
    if (!live.v3Marker || !live.v3Marker.value || live.v3Marker.value.schemaVersion !== MINDMAP_V3_SCHEMA_VERSION) {
        diffs.push(`missing or invalid system schema marker ${MINDMAP_V3_MARKER_ID}`);
    } else if (plan && live.v3Marker.value.fingerprint !== plan.fingerprint) {
        diffs.push(
            `system schema marker fingerprint (${String(live.v3Marker.value.fingerprint)}) does not match plan fingerprint (${plan.fingerprint})`,
        );
    }

    // 2. Virtual attributions collection & legacy fields
    if (live.virtualAttributionsCollection.exists) {
        diffs.push(`undeployed collection ${VIRTUAL_ATTRIBUTIONS_COLLECTION} still exists`);
    }

    const mapById = new Map<string, MindmapV3RawMap>();
    let publicMapCount = 0;
    let teacherMapCount = 0;
    for (const map of live.maps) {
        if (!isObjectId(map._id)) {
            diffs.push('map document missing ObjectId _id');
            continue;
        }
        const mapHex = hex(map._id);
        mapById.set(mapHex, map);
        for (const legacyField of LEGACY_MAP_FIELDS) {
            if (Object.hasOwn(map, legacyField)) {
                diffs.push(`map ${mapHex} still has legacy field ${legacyField}`);
            }
        }
        if (map.kind !== 'public' && map.kind !== 'teacher') {
            diffs.push(`map ${mapHex} has invalid kind=${String(map.kind)}`);
            continue;
        }
        if (!isObjectId(map.rootNodeId) || typeof map.title !== 'string' || !map.title.trim()) {
            diffs.push(`map ${mapHex} is missing valid rootNodeId or title`);
        }
        if (map.layoutDirection !== 'RIGHT' && map.layoutDirection !== 'DOWN') {
            diffs.push(`map ${mapHex} has invalid layoutDirection`);
        }
        if (typeof map.order !== 'number' || !Number.isFinite(map.order) || !isValidDate(map.createdAt) || !isValidDate(map.updatedAt)) {
            diffs.push(`map ${mapHex} has invalid order or timestamps`);
        }
        if (map.kind === 'public') {
            publicMapCount += 1;
            if (map.publicVisibility !== 'draft' && map.publicVisibility !== 'teachers_only' && map.publicVisibility !== 'public') {
                diffs.push(`public map ${mapHex} has invalid publicVisibility=${String(map.publicVisibility)}`);
            }
            if (Object.hasOwn(map, 'domainId') && map.domainId !== undefined) {
                diffs.push(`public map ${mapHex} must not carry domainId`);
            }
            if (map.ownerUid !== null && map.ownerUid !== undefined && !isPositiveSafeInt(map.ownerUid)) {
                diffs.push(`public map ${mapHex} has invalid ownerUid`);
            }
        } else {
            teacherMapCount += 1;
            if (typeof map.domainId !== 'string' || !map.domainId.trim()) {
                diffs.push(`teacher map ${mapHex} missing domainId`);
            }
            if (!isPositiveSafeInt(map.ownerUid)) {
                diffs.push(`teacher map ${mapHex} has invalid ownerUid`);
            }
            if (Object.hasOwn(map, 'publicVisibility') && map.publicVisibility !== undefined) {
                diffs.push(`teacher map ${mapHex} must not carry publicVisibility`);
            }
        }
    }

    // 3. Validate all nodes & tree integrity
    const nodeById = new Map<string, MindmapV3RawNode>();
    const nodesByMap = new Map<string, MindmapV3RawNode[]>();
    for (const node of live.nodes) {
        if (!isObjectId(node._id)) {
            diffs.push('node document missing ObjectId _id');
            continue;
        }
        const nodeHex = hex(node._id);
        nodeById.set(nodeHex, node);
        for (const legacyField of LEGACY_NODE_FIELDS) {
            if (Object.hasOwn(node, legacyField)) {
                diffs.push(`node ${nodeHex} still has legacy field ${legacyField}`);
            }
        }
        if (!isObjectId(node.mapId)) {
            diffs.push(`node ${nodeHex} missing ObjectId mapId`);
            continue;
        }
        const mapHex = hex(node.mapId);
        const ownerMap = mapById.get(mapHex);
        if (!ownerMap) {
            diffs.push(`node ${nodeHex} references non-existent mapId ${mapHex}`);
            continue;
        }
        const list = nodesByMap.get(mapHex) || [];
        list.push(node);
        nodesByMap.set(mapHex, list);

        if (node.parentId !== null && !isObjectId(node.parentId)) {
            diffs.push(`node ${nodeHex} has invalid parentId`);
        }
        if (typeof node.topic !== 'string' || !node.topic.trim() || !Array.isArray(node.tags)) {
            diffs.push(`node ${nodeHex} has invalid topic or tags`);
        }
        if (ownerMap.kind === 'public') {
            if (Object.hasOwn(node, 'problemDocIds') && node.problemDocIds !== undefined) {
                diffs.push(`public node ${nodeHex} must not carry problemDocIds`);
            }
            if (Object.hasOwn(node, 'sourcePublicNodeId') && node.sourcePublicNodeId !== undefined) {
                diffs.push(`public node ${nodeHex} must not carry sourcePublicNodeId`);
            }
            if (node.parentId === null && Array.isArray(node.tags) && node.tags.length > 0) {
                diffs.push(`public root node ${nodeHex} must have empty tags`);
            }
        } else if (ownerMap.kind === 'teacher') {
            if (Array.isArray(node.tags) && node.tags.length > 0) {
                diffs.push(`teacher node ${nodeHex} must have empty tags`);
            }
            if (!Array.isArray(node.problemDocIds)) {
                diffs.push(`teacher node ${nodeHex} is missing problemDocIds array`);
            } else {
                if (node.problemDocIds.length > MAX_TEACHER_NODE_PROBLEMS) {
                    diffs.push(`teacher node ${nodeHex} exceeds ${MAX_TEACHER_NODE_PROBLEMS} problemDocIds`);
                }
                const seen = new Set<number>();
                for (const docId of node.problemDocIds) {
                    if (!isPositiveSafeInt(docId) || seen.has(docId)) {
                        diffs.push(`teacher node ${nodeHex} has invalid or duplicate problemDocId ${String(docId)}`);
                    }
                    seen.add(docId);
                }
            }
        }
    }

    // Per-map root, parent, cycle, reachability checks
    const publicTreeMeta = new Map<string, { parentId: ObjectId | null; tags: string[] }>();
    for (const [mapHex, map] of mapById) {
        const nodes = nodesByMap.get(mapHex) || [];
        const localById = new Map(nodes.map((n) => [hex(n._id), n]));
        const roots = nodes.filter((n) => n.parentId === null);
        if (roots.length !== 1 || !isObjectId(map.rootNodeId) || !roots[0]._id.equals(map.rootNodeId)) {
            diffs.push(`map ${mapHex} root invariant failed (roots=${roots.length})`);
            continue;
        }
        const childrenByParent = new Map<string, string[]>();
        for (const node of nodes) {
            const nodeHex = hex(node._id);
            if (map.kind === 'public') {
                publicTreeMeta.set(nodeHex, {
                    parentId: isObjectId(node.parentId) ? node.parentId : null,
                    tags: normalizeTrimmedTags(node.tags),
                });
            }
            if (node.parentId === null) continue;
            const parentHex = hex(node.parentId!);
            if (!localById.has(parentHex)) {
                diffs.push(`node ${nodeHex} parent ${parentHex} missing in map ${mapHex}`);
                continue;
            }
            const list = childrenByParent.get(parentHex) || [];
            list.push(nodeHex);
            childrenByParent.set(parentHex, list);
        }
        // BFS from root checks both cycles and reachability
        const visited = new Set<string>();
        const queue = [hex(map.rootNodeId)];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            if (visited.has(cur)) {
                diffs.push(`cycle detected in map ${mapHex} at node ${cur}`);
                break;
            }
            visited.add(cur);
            for (const childHex of childrenByParent.get(cur) || []) {
                queue.push(childHex);
            }
        }
        if (visited.size !== nodes.length) {
            diffs.push(`map ${mapHex} has unreachable/cyclic nodes (reachable=${visited.size}, total=${nodes.length})`);
        }
    }

    // 4. Verify all ProblemDoc invariants
    let schoolBankCount = 0;
    for (const problem of live.problems) {
        const key = problemKey(problem);
        if (Object.hasOwn(problem, 'knowledgeMapId')) {
            diffs.push(`problem ${key} still has legacy field knowledgeMapId`);
        }
        if (Object.hasOwn(problem, 'virtualAttributionId')) {
            diffs.push(`problem ${key} still has legacy field virtualAttributionId`);
        }

        const topHexes = extractStoredObjectIdHexes(problem.knowledgeNodeIds);
        const hasManaged = Array.isArray(problem.managedAuthoring?.selectedMindmapNodeIds);
        const managedHexes = hasManaged ? extractStoredObjectIdHexes(problem.managedAuthoring!.selectedMindmapNodeIds) : [];

        if (problem.authoringMode === 'managed' && hasManaged && topHexes.length > 0 && !sameStringSet(topHexes, managedHexes)) {
            diffs.push(`managed problem ${key} has mismatched knowledgeNodeIds and managedAuthoring.selectedMindmapNodeIds`);
        }

        let hasPublishedPublicNode = false;
        const derivedPublicTags = new Set<string>();
        for (const nodeHex of new Set([...topHexes, ...managedHexes])) {
            const node = nodeById.get(nodeHex);
            if (!node || !isObjectId(node.mapId)) {
                diffs.push(`problem ${key} references missing node ${nodeHex}`);
                continue;
            }
            const ownerMap = mapById.get(hex(node.mapId));
            if (!ownerMap || ownerMap.kind !== 'public') {
                diffs.push(`problem ${key} references non-public node ${nodeHex}`);
                continue;
            }
            if (node.parentId === null) {
                diffs.push(`problem ${key} references public root node ${nodeHex}`);
                continue;
            }
            if (ownerMap.publicVisibility === 'public' || ownerMap.publicVisibility === 'teachers_only') {
                hasPublishedPublicNode = true;
            }
            for (const tag of computePathTags(nodeHex, publicTreeMeta)) {
                derivedPublicTags.add(tag);
            }
        }

        const storedTags = new Set(
            (Array.isArray(problem.tag) ? problem.tag : [])
                .filter((t): t is string => typeof t === 'string')
                .map((t) => t.trim())
                .filter(Boolean),
        );
        for (const expectedTag of derivedPublicTags) {
            if (!storedTags.has(expectedTag)) {
                diffs.push(`problem ${key} is missing derived public mindmap tag "${expectedTag}"`);
            }
        }

        if (isActiveSchoolBank(problem.schoolBank)) {
            schoolBankCount += 1;
            if (problem.archivedAt != null) {
                diffs.push(`archived problem ${key} still has active schoolBank`);
            } else if (!hasPublishedPublicNode) {
                diffs.push(`schoolBank problem ${key} has no published public mindmap node`);
            }
        }
    }

    // 5. Verify all TrainingDoc course bindings
    let boundCourseCount = 0;
    for (const course of live.courses) {
        const key = courseKey(course);
        if (Object.hasOwn(course, 'knowledgeCourseNodeId')) {
            diffs.push(`course ${key} still has legacy field knowledgeCourseNodeId`);
        }
        if (Object.hasOwn(course, 'virtualAttributionId')) {
            diffs.push(`course ${key} still has legacy field virtualAttributionId`);
        }
        if (Object.hasOwn(course, 'mindmapId') && course.mindmapId !== undefined && course.mindmapId !== null) {
            boundCourseCount += 1;
            if (!isObjectId(course.mindmapId)) {
                diffs.push(`course ${key} mindmapId is not an ObjectId`);
                continue;
            }
            const targetMap = mapById.get(hex(course.mindmapId));
            if (!targetMap) {
                diffs.push(`course ${key} mindmapId ${hex(course.mindmapId)} does not exist`);
                continue;
            }
            if (targetMap.kind === 'public' && targetMap.publicVisibility === 'draft') {
                diffs.push(`course ${key} binds draft public mindmap ${hex(course.mindmapId)}`);
            }
            if (targetMap.kind === 'teacher' && targetMap.domainId !== course.domainId) {
                diffs.push(`course ${key} binds teacher mindmap from another domain (${String(targetMap.domainId)})`);
            }
        }
    }

    // 6. Verify all 8 v3 indexes exist & retired legacy indexes are gone
    const mapIndexByName = new Map(live.mapIndexes.map((idx) => [idx.name, idx]));
    const nodeIndexByName = new Map(live.nodeIndexes.map((idx) => [idx.name, idx]));
    for (const expectedIndex of MINDMAP_V3_INDEXES) {
        const lookup = expectedIndex.collection === 'mindmap.maps' ? mapIndexByName : nodeIndexByName;
        verifyIndexMatch(lookup.get(expectedIndex.name), expectedIndex, diffs);
    }
    for (const retired of MINDMAP_V3_RETIRED_INDEXES['mindmap.maps']) {
        if (mapIndexByName.has(retired)) diffs.push(`retired index mindmap.maps.${retired} still exists`);
    }
    for (const retired of MINDMAP_V3_RETIRED_INDEXES['mindmap.nodes']) {
        if (nodeIndexByName.has(retired)) diffs.push(`retired index mindmap.nodes.${retired} still exists`);
    }

    // 7. Optional plan exact cross-check
    if (plan) {
        if (live.maps.length !== plan.targetMaps.length) {
            diffs.push(`expected ${plan.targetMaps.length} migrated maps, found ${live.maps.length}`);
        }
        if (live.nodes.length !== plan.nodeWrites.length) {
            diffs.push(`expected ${plan.nodeWrites.length} migrated nodes, found ${live.nodes.length}`);
        }
        if (plan.deletedLegacyMapId && mapById.has(hex(plan.deletedLegacyMapId))) {
            diffs.push(`legacy single-tree map ${hex(plan.deletedLegacyMapId)} still exists`);
        }
        if (plan.deletedLegacyRootNodeId && nodeById.has(hex(plan.deletedLegacyRootNodeId))) {
            diffs.push(`legacy global root node ${hex(plan.deletedLegacyRootNodeId)} still exists`);
        }
        for (const orphan of plan.orphanSchoolBankProblems) {
            const p = live.problems.find((item) => item.domainId === orphan.domainId && item.docId === orphan.docId);
            if (p && isActiveSchoolBank(p.schoolBank)) {
                diffs.push(`planned orphan schoolBank problem ${orphan.domainId}/${orphan.docId} still has schoolBank`);
            }
        }
    }

    if (diffs.length > 0) {
        throw new MindmapV3MigrationError(
            `mindmap v3 verification failed with ${diffs.length} issue(s)`,
            'MINDMAP_V3_VERIFY_FAILED',
            diffs,
            { diffs },
        );
    }

    return {
        ok: true,
        schemaVersion: MINDMAP_V3_SCHEMA_VERSION,
        fingerprint: plan?.fingerprint ?? (typeof live.v3Marker?.value?.fingerprint === 'string' ? live.v3Marker.value.fingerprint : null),
        checks: {
            schemaMigratedGate: true,
            zeroLegacyFields: true,
            treeIntegrity: true,
            zeroOrphanCourseBindings: true,
            zeroOrphanSchoolBank: true,
            publicOnlyKnowledgeNodeRefs: true,
            allEightV3IndexesPresent: true,
            virtualAttributionsCleaned: true,
            schemaMarkerPresent: true,
        },
        counts: {
            publicMaps: publicMapCount,
            teacherMaps: teacherMapCount,
            nodes: live.nodes.length,
            problemsChecked: live.problems.length,
            schoolBankProblems: schoolBankCount,
            boundCourses: boundCourseCount,
            v3IndexesVerified: MINDMAP_V3_INDEXES.length,
        },
    };
}

/* ─── Real MongoDB Repository Implementation ─── */

export interface HydroMongoConnectionOptions {
    protocol?: string;
    username?: string;
    password?: string;
    host?: string;
    port?: string;
    name?: string;
    url?: string;
    uri?: string;
    prefix?: string;
    collectionMap?: Record<string, string>;
}

function collectionName(options: HydroMongoConnectionOptions, logicalName: string): string {
    const prefixed = options.prefix ? `${options.prefix}.${logicalName}` : logicalName;
    return options.collectionMap?.[prefixed] || prefixed;
}

function mongoUrl(options: HydroMongoConnectionOptions): string {
    if (options.url || options.uri) return options.url || options.uri!;
    if (!options.host || !options.port || !options.name) {
        throw new MindmapV3MigrationError('MongoDB configuration is unavailable for mindmap:migrate-v3', 'MINDMAP_V3_DB_CONFIG_MISSING');
    }
    let url = `${options.protocol || 'mongodb'}://`;
    if (options.username) url += `${options.username}:${encodeURIComponent(options.password || '')}@`;
    return `${url}${options.host}:${options.port}/${options.name}`;
}

function isMongoCode(error: unknown, code: number): boolean {
    if (!error || typeof error !== 'object' || !('code' in error)) return false;
    return (error as { code: unknown }).code === code;
}

function normalizeIndexInfo(specs: readonly IndexDescriptionInfo[]): MindmapV3IndexSpec[] {
    return specs
        .filter((spec) => typeof spec.name === 'string')
        .map((spec) => ({
            name: spec.name!,
            key: { ...(spec.key as Record<string, number>) },
            ...(spec.unique ? { unique: true } : {}),
            ...(spec.partialFilterExpression ? { partialFilterExpression: cloneValue(spec.partialFilterExpression as Record<string, unknown>) } : {}),
        }))
        .sort((left, right) => compareText(left.name, right.name));
}

export class MongoMindmapV3MigrationRepository implements MindmapV3MigrationRepository {
    constructor(
        private readonly db: Db,
        private readonly options: HydroMongoConnectionOptions = {},
        private readonly closeConnection: () => Promise<void> = async () => undefined,
    ) {}

    private collection(logicalName: string) {
        return this.db.collection(collectionName(this.options, logicalName));
    }

    private async loadIndexes(logicalName: string): Promise<MindmapV3IndexSpec[]> {
        try {
            const specs = await this.collection(logicalName).indexes();
            return normalizeIndexInfo(specs);
        } catch (error) {
            if (isMongoCode(error, NAMESPACE_NOT_FOUND)) return [];
            throw error;
        }
    }

    private async inspectVirtualAttributionsCollection(): Promise<{ exists: boolean; count: number }> {
        const physicalName = collectionName(this.options, VIRTUAL_ATTRIBUTIONS_COLLECTION);
        const list = await this.db.listCollections({ name: physicalName }, { nameOnly: true }).toArray();
        if (list.length === 0) return { exists: false, count: 0 };
        const count = await this.db.collection(physicalName).countDocuments({});
        return { exists: true, count };
    }

    async snapshot(): Promise<MindmapV3Snapshot> {
        const documents = this.collection('document');
        const [
            maps,
            nodes,
            problems,
            courses,
            virtualUsers,
            virtualAttributionsCollection,
            markerDoc,
            mapIndexes,
            nodeIndexes,
        ] = await Promise.all([
            this.collection('mindmap.maps').find({}).toArray(),
            this.collection('mindmap.nodes').find({}).toArray(),
            documents
                .find(
                    { docType: TYPE_PROBLEM },
                    {
                        projection: {
                            _id: 1,
                            domainId: 1,
                            docId: 1,
                            pid: 1,
                            title: 1,
                            owner: 1,
                            hidden: 1,
                            archivedAt: 1,
                            schoolBank: 1,
                            tag: 1,
                            knowledgeNodeIds: 1,
                            knowledgeMapId: 1,
                            authoringMode: 1,
                            'managedAuthoring.selectedMindmapNodeIds': 1,
                            virtualAttributionId: 1,
                        },
                    },
                )
                .toArray(),
            documents
                .find(
                    { docType: TYPE_TRAINING, ...courseKindClause() },
                    {
                        projection: {
                            _id: 1,
                            domainId: 1,
                            docId: 1,
                            title: 1,
                            owner: 1,
                            maintainer: 1,
                            knowledgeCourseNodeId: 1,
                            mindmapId: 1,
                            dag: 1,
                            virtualAttributionId: 1,
                        },
                    },
                )
                .toArray(),
            this.collection('user')
                .find({ isVirtual: true }, { projection: { _id: 1 } })
                .toArray(),
            this.inspectVirtualAttributionsCollection(),
            this.collection('system').findOne({ _id: MINDMAP_V3_MARKER_ID as unknown as ObjectId }),
            this.loadIndexes('mindmap.maps'),
            this.loadIndexes('mindmap.nodes'),
        ]);

        const virtualUserUids = virtualUsers
            .map((row) => row._id as unknown)
            .filter((uid): uid is number => isPositiveSafeInt(uid))
            .sort((a, b) => a - b);

        const v3Marker = markerDoc && typeof markerDoc.value === 'object' && markerDoc.value !== null
            ? { _id: String(markerDoc._id), value: cloneValue(markerDoc.value as Record<string, unknown>) }
            : null;

        return {
            maps: maps as MindmapV3RawMap[],
            nodes: nodes as MindmapV3RawNode[],
            problems: problems as unknown as MindmapV3SourceProblem[],
            courses: courses as unknown as MindmapV3SourceCourse[],
            virtualUserUids,
            virtualAttributionsCollection,
            v3Marker,
            mapIndexes,
            nodeIndexes,
        };
    }

    async dropIndex(collection: 'mindmap.maps' | 'mindmap.nodes', name: string): Promise<'dropped' | 'absent'> {
        if (!name || name === '_id_') {
            throw new MindmapV3MigrationError(`cannot drop reserved index ${name || '(empty)'}`, 'MINDMAP_V3_INDEX_ERROR');
        }
        try {
            await this.collection(collection).dropIndex(name);
            return 'dropped';
        } catch (error) {
            if (isMongoCode(error, INDEX_NOT_FOUND) || isMongoCode(error, NAMESPACE_NOT_FOUND)) return 'absent';
            throw error;
        }
    }

    async ensureIndex(spec: MindmapV3IndexDefinition): Promise<void> {
        const opts: Record<string, unknown> = { name: spec.name };
        if (spec.unique) opts.unique = true;
        if (spec.partialFilterExpression) opts.partialFilterExpression = spec.partialFilterExpression;
        await this.collection(spec.collection).createIndex(spec.key, opts);
    }

    async insertMap(doc: MindmapV3TargetMap): Promise<void> {
        await this.collection('mindmap.maps').insertOne(cloneValue(doc) as unknown as Document);
    }

    async updateNodeCas(
        id: ObjectId,
        expectedMapId: ObjectId,
        expectedUpdatedAt: Date,
        replacement: MindmapV3TargetNode,
    ): Promise<void> {
        const result = await this.collection('mindmap.nodes').replaceOne(
            { _id: id, mapId: expectedMapId, updatedAt: expectedUpdatedAt },
            cloneValue(replacement) as unknown as Document,
            { upsert: false },
        );
        if (result.matchedCount !== 1) {
            throw new MindmapV3MigrationError(
                `CAS conflict updating node ${hex(id)} (expected mapId=${hex(expectedMapId)})`,
                'MINDMAP_V3_CAS_CONFLICT',
            );
        }
    }

    async insertNode(doc: MindmapV3TargetNode): Promise<void> {
        await this.collection('mindmap.nodes').insertOne(cloneValue(doc) as unknown as Document);
    }

    async deleteLegacyRootNode(id: ObjectId, expectedMapId: ObjectId): Promise<number> {
        const res = await this.collection('mindmap.nodes').deleteOne({ _id: id, mapId: expectedMapId, parentId: null });
        return res.deletedCount;
    }

    async deleteLegacyMap(id: ObjectId, expectedRootNodeId: ObjectId): Promise<number> {
        const res = await this.collection('mindmap.maps').deleteOne({ _id: id, rootNodeId: expectedRootNodeId, kind: { $exists: false } });
        return res.deletedCount;
    }

    async updateProblemCas(update: MindmapV3ProblemUpdate): Promise<void> {
        const filter: Record<string, unknown> = {
            _id: update._id,
            domainId: update.domainId,
            docType: TYPE_PROBLEM,
            docId: update.docId,
        };
        if (update.expected.hasKnowledgeMapId) {
            filter.knowledgeMapId = update.expected.knowledgeMapId ?? { $exists: true };
        } else {
            filter.knowledgeMapId = { $exists: false };
        }
        if (update.expected.hasVirtualAttributionId) {
            filter.virtualAttributionId = { $exists: true };
        }
        if (update.expected.hasSchoolBank) {
            const expectedSb = update.expected.schoolBank;
            if (expectedSb && typeof expectedSb === 'object' && !Array.isArray(expectedSb)) {
                const entries = Object.entries(expectedSb as Record<string, unknown>);
                if (entries.length === 0) {
                    filter.schoolBank = expectedSb;
                } else {
                    for (const [sbKey, sbVal] of entries) {
                        filter[`schoolBank.${sbKey}`] = sbVal;
                    }
                }
            } else {
                filter.schoolBank = expectedSb;
            }
        } else {
            filter.schoolBank = { $exists: false };
        }
        if (update.expected.hasKnowledgeNodeIds) {
            filter.knowledgeNodeIds = update.expected.knowledgeNodeIds;
        } else {
            filter.knowledgeNodeIds = { $exists: false };
        }

        const mongoUpdate: Record<string, unknown> = {};
        if (Object.keys(update.set).length > 0) mongoUpdate.$set = cloneValue(update.set);
        if (update.unset.length > 0) mongoUpdate.$unset = Object.fromEntries(update.unset.map((field) => [field, '']));

        const res = await this.collection('document').updateOne(filter, mongoUpdate);
        if (res.matchedCount !== 1) {
            throw new MindmapV3MigrationError(
                `CAS conflict updating problem ${update.domainId}/${update.docId}`,
                'MINDMAP_V3_CAS_CONFLICT',
            );
        }
    }

    async updateCourseCas(update: MindmapV3CourseUpdate): Promise<void> {
        const filter: Record<string, unknown> = {
            _id: update._id,
            domainId: update.domainId,
            docType: TYPE_TRAINING,
            docId: update.docId,
            ...courseKindClause(),
        };
        if (update.expectedKnowledgeCourseNodeId) {
            filter.knowledgeCourseNodeId = update.expectedKnowledgeCourseNodeId;
        }
        if (update.expectedHasVirtualAttributionId) {
            filter.virtualAttributionId = { $exists: true };
        }

        const mongoUpdate: Record<string, unknown> = {};
        if (Object.keys(update.set).length > 0) mongoUpdate.$set = cloneValue(update.set);
        if (update.unset.length > 0) mongoUpdate.$unset = Object.fromEntries(update.unset.map((field) => [field, '']));

        const res = await this.collection('document').updateOne(filter, mongoUpdate);
        if (res.matchedCount !== 1) {
            throw new MindmapV3MigrationError(
                `CAS conflict updating course ${update.domainId}/${hex(update.docId)}`,
                'MINDMAP_V3_CAS_CONFLICT',
            );
        }
    }

    async dropVirtualAttributionsCollection(): Promise<boolean> {
        const physicalName = collectionName(this.options, VIRTUAL_ATTRIBUTIONS_COLLECTION);
        try {
            return await this.db.dropCollection(physicalName);
        } catch (error) {
            if (isMongoCode(error, NAMESPACE_NOT_FOUND)) return false;
            throw error;
        }
    }

    async writeSchemaMarker(marker: MindmapV3SchemaMarker): Promise<void> {
        await this.collection('system').updateOne(
            { _id: marker._id as unknown as ObjectId },
            { $set: { value: cloneValue(marker.value) } },
            { upsert: true },
        );
    }

    async writeAudit(record: Record<string, unknown>): Promise<void> {
        const stored = cloneValue(record);
        delete stored._id;
        await this.collection('oplog').insertOne({ _id: new ObjectId(), ...stored });
    }

    close(): Promise<void> {
        return this.closeConnection();
    }
}

export async function createMongoMindmapV3MigrationRepository(): Promise<MongoMindmapV3MigrationRepository> {
    const options = load() as HydroMongoConnectionOptions | null;
    if (!options) {
        throw new MindmapV3MigrationError('Hydro configuration is unavailable for mindmap:migrate-v3', 'MINDMAP_V3_DB_CONFIG_MISSING');
    }
    const url = mongoUrl(options);
    const parsed = mongoUri.parse(url);
    const client = await MongoClient.connect(url, { readPreference: 'primary' });
    return new MongoMindmapV3MigrationRepository(
        client.db(parsed.database || options.name || 'hydro'),
        options,
        () => client.close(),
    );
}
