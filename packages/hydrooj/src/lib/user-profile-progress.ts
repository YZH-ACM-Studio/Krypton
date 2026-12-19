export interface ProfileCompletionItem {
    id: string;
    title: string;
    count: number;
    href?: string;
    subtitle?: string;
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

function nodeIncludedDocIds(node: { id: string; problemIds?: unknown }): string[] {
    const raw = node.problemIds;
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
        throw new TypeError(`invalid problemIds for node ${node.id}`);
    }
    const docIds: string[] = [];
    for (const [index, value] of raw.entries()) {
        if (typeof value !== 'string' || !POSITIVE_DOC_ID_TEXT.test(value)) {
            throw new TypeError(`invalid problemIds[${index}] for node ${node.id}`);
        }
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
            throw new TypeError(`invalid problemIds[${index}] for node ${node.id}`);
        }
        if (!docIds.includes(value)) docIds.push(value);
    }
    return docIds;
}

function knowledgeMapIdString(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof (value as { toHexString?: unknown }).toHexString === 'function') {
        const hex = String((value as { toHexString(): string }).toHexString()).trim();
        return hex || undefined;
    }
    const id = typeof value === 'string' ? value.trim() : String(value).trim();
    return id || undefined;
}

export function knowledgeNodeCompletionCounts(input: {
    problems: ReadonlyArray<{
        authoringMode?: unknown;
        knowledgeNodeIds?: unknown;
        knowledgeMapId?: unknown;
        managedAuthoring?: unknown;
        docId?: unknown;
    }>;
    publicNodes: ReadonlyArray<{
        id: string;
        title: string;
        href?: string;
        subtitle?: string;
        knowledgeMapId?: string;
        problemIds?: unknown;
    }>;
}): ProfileCompletionItem[] {
    const nodes = new Map(input.publicNodes.map((node) => [node.id, node]));
    const includedNodesByDocId = new Map<string, Set<string>>();
    for (const node of input.publicNodes) {
        for (const docId of nodeIncludedDocIds(node)) {
            let set = includedNodesByDocId.get(docId);
            if (!set) {
                set = new Set<string>();
                includedNodesByDocId.set(docId, set);
            }
            set.add(node.id);
        }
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
        const problemMapId = knowledgeMapIdString(problem.knowledgeMapId);
        for (const id of problemKnowledgeNodeIds(problem)) {
            const node = nodes.get(id);
            if (!node) continue;
            const nodeMapId = knowledgeMapIdString(node.knowledgeMapId);
            if (problemMapId && nodeMapId && problemMapId !== nodeMapId) continue;
            recordHit(id, dedupProblemKey);
        }
        if (docIdText !== null) {
            const includedNodes = includedNodesByDocId.get(docIdText);
            if (includedNodes) {
                for (const id of includedNodes) recordHit(id, dedupProblemKey);
            }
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
