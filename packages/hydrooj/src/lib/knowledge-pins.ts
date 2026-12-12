export function readPinnedDocIds(value: unknown, field: string): number[] {
    if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
    return value.map((id, index) => {
        if (!Number.isSafeInteger(id) || id < 1) throw new TypeError(`${field}[${index}] is invalid`);
        return id;
    });
}

/** The course node has its own problem list and is not repeated in nodes. */
export function indexPinnedProblems(source: {
    rootNodeId: string;
    pinnedDocIds: number[];
    nodes: { id: string; pinnedDocIds: number[] }[];
}): Map<number, Set<string>> {
    const byDoc = new Map<number, Set<string>>();
    function add(nodeId: string, docIds: number[]) {
        for (const docId of docIds) {
            const ids = byDoc.get(docId);
            if (ids) ids.add(nodeId);
            else byDoc.set(docId, new Set([nodeId]));
        }
    }
    add(source.rootNodeId, source.pinnedDocIds);
    for (const node of source.nodes) add(node.id, node.pinnedDocIds);
    return byDoc;
}
