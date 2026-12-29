import type { ObjectId } from 'mongodb';

export type MindmapKind = 'public' | 'teacher';
export type PublicMindmapVisibility = 'draft' | 'teachers_only' | 'public';
export type MindmapLayoutDirection = 'RIGHT' | 'DOWN';
export type MindmapLayoutSide = 'left' | 'right';

export interface MindmapVirtualAccountSummary {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
}

export interface MindmapVirtualAccountView extends MindmapVirtualAccountSummary {
    revision: number;
    createdAt: string;
    updatedAt: string;
    disabledAt: string | null;
}

export interface MindmapActor {
    _id: number;
    hasPriv(...privileges: number[]): boolean;
    hasPerm?(...permissions: bigint[]): boolean;
    _problemAclLoaded?: boolean;
    _pidNamespaceAclLoaded?: boolean;
    _problemAclDomainId?: string;
    _pidNamespaceAclDomainId?: string;
    _ownsLegacyProblems?: boolean;
    _authoredPids?: Set<number>;
    _maintainedPids?: Set<number>;
    _dataContributionPids?: Set<number>;
    _tagContributionPids?: Set<number>;
    _shareGrantPids?: Set<number>;
    _aclFencedPids?: Set<number>;
    _pidNamespaceManagerIds?: Set<string>;
    _pidNamespaceEditAllIds?: Set<string>;
    _permitPids?: Set<number>;
    _managedContainerPids?: Set<number>;
    _managedContainerPidsLoaded?: boolean;
}

export interface MindmapBaseDoc {
    _id: ObjectId;
    kind: MindmapKind;
    title: string;
    description?: string;
    rootNodeId: ObjectId;
    layoutDirection: MindmapLayoutDirection;
    order: number;
    createdAt: Date;
    updatedAt: Date;
}

/** Site-wide public knowledge map (no domainId). */
export interface PublicMindmapDoc extends MindmapBaseDoc {
    kind: 'public';
    publicVisibility: PublicMindmapVisibility;
    /** Virtual account UID, or null for platform public space. */
    ownerUid?: number | null;
}

/** Domain-scoped teacher personal knowledge map. */
export interface TeacherMindmapDoc extends MindmapBaseDoc {
    kind: 'teacher';
    domainId: string;
    ownerUid: number;
    sourcePublicMapId?: ObjectId | null;
    sourcePublicMapSyncedAt?: Date | null;
}

export type MindmapDoc = PublicMindmapDoc | TeacherMindmapDoc;
/** Compatibility alias for MindmapDoc. */
export type KnowledgeMapDoc = MindmapDoc;

/** A node belongs to exactly one mindmap (public or teacher). */
export interface MindmapNodeDoc {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    /** Tailwind color name: gray, sky, blue, green, amber, rose, purple. */
    color?: string;
    /** Only meaningful for direct children of the map root. */
    layoutSide?: MindmapLayoutSide;
    /** Sibling ordering within the same parent (smaller = first). */
    order: number;
    /** Public map nodes only (<=30); always [] on teacher map nodes. */
    tags: string[];
    /** Teacher map nodes only: upstream public node id for incremental Pull Diff. */
    sourcePublicNodeId?: ObjectId | null;
    /** Teacher map nodes only: ordered unique positive integer docIds in map.domainId (max 500). */
    problemDocIds?: number[];
    createdAt: Date;
    updatedAt: Date;
}

/** Compatibility alias for MindmapNodeDoc. */
export type MindmapNode = MindmapNodeDoc;

export interface MindmapPathVersion {
    id: string;
    mapId: string;
    parentId: string | null;
    topic: string;
    updatedAt: string;
}

export interface MindmapMaterializeOptions {
    required?: boolean;
    /** Require every selected node to belong to a published (`public` or `teachers_only`) public map. */
    requirePublished?: boolean;
    /** Require every selected node itself to carry at least one non-empty tag. */
    requireOwnTags?: boolean;
    field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
    includePathVersion?: boolean;
    /** Optional caller for visibility gating (`draft`/`teachers_only`). Pass `null` for anonymous viewers. */
    actor?: MindmapActor | null;
    /** Read-only projections omit unauthorized non-public nodes instead of throwing. */
    filterUnauthorized?: boolean;
}

export interface MindmapMaterializeResult {
    nodeIds: ObjectId[];
    mapIds: ObjectId[];
    nodePaths: Array<{ id: string; mapId: string; mapTitle: string; label: string }>;
    tags: string[];
    pathVersion?: MindmapPathVersion[];
}

export interface PublishedPublicNodeOption {
    id: string;
    mapId: string;
    mapTitle: string;
    publicVisibility: PublicMindmapVisibility;
    ownerUid: number | null;
    parentId: string | null;
    topic: string;
    label: string;
    tags: string[];
    inheritedTags: string[];
    depth: number;
    order: number;
}

export interface PublicMindmapProfileSummary {
    id: string;
    title: string;
    description?: string;
    order: number;
    updatedAt: string;
}

export type TeacherNodeProblemPointerStatus = 'ok' | 'unshared' | 'archived' | 'deleted';

export interface TeacherNodeProblemItem {
    docId: number;
    status: TeacherNodeProblemPointerStatus;
    domainId?: string;
    pid?: string;
    title?: string;
    hidden?: boolean;
    inSchoolBank?: boolean;
    hasPublishedPublicNode?: boolean;
    canToggleSchoolBank?: boolean;
    owner?: number;
    nSubmit?: number;
    nAccept?: number;
    difficulty?: number;
}

export interface UpstreamPullDiffNewNode {
    publicNodeId: string;
    parentPublicNodeId: string;
    attachParentTeacherNodeId: string | null;
    topic: string;
    description?: string;
    color?: string;
    order: number;
    depth: number;
    availableProblemDocIds: number[];
}

export interface UpstreamPullDiffProblemEntry {
    docId: number;
    pid: string;
    title: string;
    hidden: boolean;
    inSchoolBank: boolean;
}

export interface UpstreamPullDiffNodeProblems {
    teacherNodeId: string;
    teacherNodeTopic: string;
    sourcePublicNodeId: string;
    currentCount: number;
    remainingCapacity: number;
    newProblems: UpstreamPullDiffProblemEntry[];
}

export interface UpstreamPullDiffDeletedNode {
    teacherNodeId: string;
    teacherNodeTopic: string;
    sourcePublicNodeId: string;
}

export interface UpstreamPullDiffPreview {
    teacherMapId: string;
    teacherMapUpdatedAt: string;
    hasUpstream: boolean;
    upstreamUnavailableReason?: 'no_source_map' | 'source_map_deleted' | 'source_map_unpublished';
    sourcePublicMapId: string | null;
    sourcePublicMapTitle?: string;
    sourcePublicMapUpdatedAt?: string;
    sourcePublicMapSyncedAt: string | null;
    newNodes: UpstreamPullDiffNewNode[];
    newProblemsByNode: UpstreamPullDiffNodeProblems[];
    deletedUpstreamNodes: UpstreamPullDiffDeletedNode[];
}

export function isPublicMindmap(doc: Pick<MindmapDoc, 'kind'> | null | undefined): doc is PublicMindmapDoc {
    return Boolean(doc && doc.kind === 'public');
}

export function isTeacherMindmap(doc: Pick<MindmapDoc, 'kind'> | null | undefined): doc is TeacherMindmapDoc {
    return Boolean(doc && doc.kind === 'teacher');
}
