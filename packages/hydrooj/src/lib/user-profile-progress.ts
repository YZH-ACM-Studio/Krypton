export interface ProfileCompletionItem {
    id: string;
    title: string;
    count: number;
    href?: string;
    subtitle?: string;
}

export interface PublicProfileMindmapNode {
    id: string;
    title: string;
    kind?: 'public' | 'teacher' | string;
    publicVisibility?: 'public' | 'teachers_only' | 'draft' | string;
    mapId?: string;
    href?: string;
    subtitle?: string;
}

export interface ProfileMindmapService {
    listPublicMindmaps?: (options?: {
        visibilities?: ReadonlyArray<'public' | 'teachers_only' | 'draft'>;
        internalUnfiltered?: boolean;
    }) => Promise<ReadonlyArray<{ _id: unknown; kind?: unknown; publicVisibility?: unknown; title?: unknown; rootNodeId?: unknown }>>;
    getPublicMindmapSnapshot?: (
        mapId: unknown,
        options?: { internalUnfiltered?: boolean },
    ) => Promise<{
        config?: { _id?: unknown; kind?: unknown; publicVisibility?: unknown; title?: unknown; rootNodeId?: unknown };
        nodes?: ReadonlyArray<{ _id?: unknown; parentId?: unknown; topic?: unknown }>;
    } | null>;
}

export function rankCompletionItems(items: readonly ProfileCompletionItem[], limit = 20): ProfileCompletionItem[] {
    return items
        .filter((item) => item.count > 0)
        .slice()
        .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'zh-CN') || a.id.localeCompare(b.id))
        .slice(0, limit);
}

export function problemSetCompletionCount(input: {
    setPids: readonly number[];
    visibleAcPids: ReadonlySet<number>;
    integrity: boolean;
    scopedDonePids: ReadonlySet<number>;
}): number {
    const pids = [...new Set(input.setPids)];
    if (input.integrity) {
        return pids.filter((pid) => input.scopedDonePids.has(pid) && input.visibleAcPids.has(pid)).length;
    }
    return pids.filter((pid) => input.visibleAcPids.has(pid)).length;
}

const POSITIVE_DOC_ID_TEXT = /^[1-9]\d*$/;

function normalizedNodeId(value: unknown, field: string, label: string): string {
    if (value == null) {
        throw new TypeError(`invalid ${field} for ${label}`);
    }
    const raw =
        typeof value === 'string'
            ? value.trim()
            : typeof (value as { toHexString?: unknown }).toHexString === 'function'
              ? String((value as { toHexString(): string }).toHexString()).trim()
              : String(value).trim();
    if (!raw) throw new TypeError(`empty ${field} for ${label}`);
    return raw;
}

function parseNodeIdArray(raw: unknown, field: string, label: string): string[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
        throw new TypeError(`invalid ${field} for ${label}`);
    }
    const ids: string[] = [];
    for (const [index, value] of raw.entries()) {
        const id = normalizedNodeId(value, `${field}[${index}]`, label);
        if (!ids.includes(id)) ids.push(id);
    }
    return ids;
}

function problemKnowledgeNodeIds(problem: {
    authoringMode?: unknown;
    knowledgeNodeIds?: unknown;
    managedAuthoring?: unknown;
    docId?: unknown;
}): string[] {
    const label = `problem ${String(problem.docId)}`;
    const topLevel = parseNodeIdArray(problem.knowledgeNodeIds, 'knowledgeNodeIds', label);
    let managed: string[] = [];
    if (problem.managedAuthoring !== undefined) {
        if (problem.managedAuthoring === null || typeof problem.managedAuthoring !== 'object' || Array.isArray(problem.managedAuthoring)) {
            throw new TypeError(`invalid managedAuthoring for ${label}`);
        }
        managed = parseNodeIdArray(
            (problem.managedAuthoring as { selectedMindmapNodeIds?: unknown }).selectedMindmapNodeIds,
            'managedAuthoring.selectedMindmapNodeIds',
            label,
        );
    }
    if (!managed.length) return topLevel;
    const union = [...topLevel];
    for (const id of managed) {
        if (!union.includes(id)) union.push(id);
    }
    return union;
}

function normalizedDocIdText(raw: unknown): string | null {
    if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : null;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!POSITIVE_DOC_ID_TEXT.test(trimmed)) return null;
        const parsed = Number(trimmed);
        return Number.isSafeInteger(parsed) ? String(parsed) : null;
    }
    return null;
}

function isEligiblePublicProfileNode(node: PublicProfileMindmapNode): boolean {
    if (node.kind !== undefined && node.kind !== 'public') return false;
    if (node.publicVisibility !== undefined && node.publicVisibility !== 'public') return false;
    return true;
}

/**
 * Load all non-root knowledge nodes strictly from site-wide public mindmaps
 * (`kind: 'public', publicVisibility: 'public'`). Never reads `draft`,
 * `teachers_only`, or teacher personal mindmaps, and never calls `getMergedMap`.
 */
export async function loadPublicProfileMindmapNodes(
    mindmapService?: ProfileMindmapService | null,
): Promise<PublicProfileMindmapNode[]> {
    const service = mindmapService ?? ((global as any).Hydro?.model?.mindmap as ProfileMindmapService | undefined);
    if (typeof service?.listPublicMindmaps !== 'function' || typeof service?.getPublicMindmapSnapshot !== 'function') {
        return [];
    }
    const rawMaps = await service.listPublicMindmaps({ visibilities: ['public'], internalUnfiltered: true });
    if (!Array.isArray(rawMaps) || !rawMaps.length) return [];
    const eligibleMaps = rawMaps.filter((map) => map?.kind === 'public' && map?.publicVisibility === 'public');
    if (!eligibleMaps.length) return [];

    const publicNodes: PublicProfileMindmapNode[] = [];
    for (const map of eligibleMaps) {
        const snapshot = await service.getPublicMindmapSnapshot(map._id, { internalUnfiltered: true });
        if (!snapshot?.config || snapshot.config.kind !== 'public' || snapshot.config.publicVisibility !== 'public') continue;
        const mapId = normalizedNodeId(snapshot.config._id ?? map._id, 'mapId', 'public mindmap');
        const mapTitle = String(snapshot.config.title || map.title || '').trim();
        const rootId = normalizedNodeId(snapshot.config.rootNodeId ?? map.rootNodeId, 'rootNodeId', `public mindmap ${mapId}`);
        const seenNodeIds = new Set<string>();
        for (const node of snapshot.nodes || []) {
            const nodeId = normalizedNodeId(node._id, 'nodeId', `public mindmap ${mapId}`);
            if (seenNodeIds.has(nodeId)) throw new TypeError(`mindmap node duplicated ${nodeId} map=${mapId}`);
            seenNodeIds.add(nodeId);
            if (nodeId === rootId || node.parentId === null) continue;
            const topic = String(node.topic || '').trim();
            if (!topic) throw new TypeError(`mindmap node ${nodeId} topic must be non-empty`);
            publicNodes.push({
                id: nodeId,
                title: topic,
                kind: 'public',
                publicVisibility: 'public',
                mapId,
                href: `/mindmap?map=${mapId}&node=${nodeId}`,
                ...(eligibleMaps.length > 1 && mapTitle && mapTitle !== topic ? { subtitle: mapTitle } : {}),
            });
        }
    }
    return publicNodes;
}

/**
 * Compute per-node AC completion counts strictly over publicly visible public mindmap nodes
 * (`kind: 'public', publicVisibility: 'public'`) using canonical `knowledgeNodeIds` and
 * `managedAuthoring.selectedMindmapNodeIds`. Multi-public-map mounts are all counted; legacy
 * `problemIds` and teacher `problemDocIds` pointers are never included.
 */
export function knowledgeNodeCompletionCounts(input: {
    problems: ReadonlyArray<{
        authoringMode?: unknown;
        knowledgeNodeIds?: unknown;
        knowledgeMapId?: unknown;
        managedAuthoring?: unknown;
        docId?: unknown;
    }>;
    publicNodes: ReadonlyArray<PublicProfileMindmapNode>;
}): ProfileCompletionItem[] {
    const nodes = new Map<string, PublicProfileMindmapNode>();
    for (const node of input.publicNodes) {
        if (!isEligiblePublicProfileNode(node)) continue;
        nodes.set(node.id, node);
    }
    const countedDocsByNode = new Map<string, Set<string>>();
    const recordHit = (nodeId: string, dedupProblemKey: string) => {
        let seen = countedDocsByNode.get(nodeId);
        if (!seen) {
            seen = new Set<string>();
            countedDocsByNode.set(nodeId, seen);
        }
        seen.add(dedupProblemKey);
    };
    for (const [problemIndex, problem] of input.problems.entries()) {
        const docIdText = normalizedDocIdText(problem.docId);
        const dedupProblemKey = docIdText !== null ? `doc:${docIdText}` : `idx:${problemIndex}`;
        for (const id of problemKnowledgeNodeIds(problem)) {
            if (!nodes.has(id)) continue;
            recordHit(id, dedupProblemKey);
        }
    }
    return rankCompletionItems(
        [...countedDocsByNode.entries()].map(([id, docs]) => {
            const node = nodes.get(id);
            if (!node) throw new TypeError(`knowledge node ${id} disappeared during tally`);
            return {
                id,
                title: node.title,
                count: docs.size,
                href: node.href,
                ...(node.subtitle ? { subtitle: node.subtitle } : {}),
            };
        }),
    );
}
