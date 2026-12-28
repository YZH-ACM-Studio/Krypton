import type { ObjectId } from 'mongodb';

export type CourseNodeVisibility = 'public' | 'hidden' | 'private';

export interface MindmapVirtualAttribution {
    id: string;
    name: string;
    active: boolean;
}

/** A node belongs to exactly one knowledge map. */
export interface MindmapNode {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    description?: string;
    /** Tailwind color name: gray, sky, blue, green, amber, rose, purple. */
    color?: string;
    /** Only meaningful for direct children of the configured root. */
    layoutSide?: 'left' | 'right';
    /** Hydro problem tags — used to auto-fetch problems for the node panel. */
    tags: string[];
    /** Shared included problems (docId decimal strings). Union with knowledge membership. */
    problemIds: string[];
    /** Course nodes only (direct children of the merged root). Required there. */
    courseVisibility?: CourseNodeVisibility;
    /** Course nodes only. Responsible teachers, ascending and deduped. Required there. */
    ownerUids?: number[];
    /** Course nodes only. Optional non-login display attribution id. */
    virtualAttributionId?: ObjectId;
    /** Sibling ordering within the same parent (smaller = first). */
    order: number;
    createdAt: Date;
    updatedAt: Date;
}

/** The single merged knowledge graph. */
export interface KnowledgeMapDoc {
    _id: ObjectId;
    title: string;
    rootNodeId: ObjectId;
    visibility: 'public';
    layoutDirection: 'RIGHT' | 'DOWN';
    createdAt: Date;
    updatedAt: Date;
}

export interface MindmapMaterializeOptions {
    required?: boolean;
    requirePublicMap?: boolean;
    field?: 'knowledgeNodeIds' | 'mindmapNodeIds';
    includePathVersion?: boolean;
    /** Optional caller for private course-node gating. Pass `null` for anonymous viewers. */
    actor?: { _id: number; hasPriv(...privileges: number[]): boolean } | null;
    /** Read-only projections (e.g. problem detail) omit unauthorized private nodes instead of throwing. */
    filterUnauthorizedPrivate?: boolean;
}

export interface MindmapPathVersion {
    id: string;
    parentId: string | null;
    topic: string;
    updatedAt: string;
}

export interface MindmapMaterializeResult {
    mapId: ObjectId;
    mapTitle: string;
    nodeIds: ObjectId[];
    nodePaths: Array<{ id: string; label: string }>;
    tags: string[];
    pathVersion?: MindmapPathVersion[];
}
