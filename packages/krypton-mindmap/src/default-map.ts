/** Product title of the default algorithm public mindmap. */
export const ALGORITHM_KNOWLEDGE_MAP_TITLE = '算法知识图谱';

export interface DefaultPublicMindmapCandidate {
    title: string;
}

/**
 * Choose the default public mindmap opened when `/mindmap` has no `?map=` query.
 * Prefers 「算法」 / 「算法知识图谱」, otherwise falls back to the first ordered public map.
 */
export function pickDefaultPublicMindmap<T extends DefaultPublicMindmapCandidate>(maps: readonly T[]): T | undefined {
    if (!maps.length) return undefined;
    return maps.find((map) => map.title === '算法' || map.title === ALGORITHM_KNOWLEDGE_MAP_TITLE) ?? maps[0];
}
