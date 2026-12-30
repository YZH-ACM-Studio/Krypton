import type { SourceTemplateDefinition } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalManagedSourceTag, normalizeSourceTemplateDefinition } from '../model/managed-problem-source';
import type { MindmapPathVersion, ProgrammingTagNormalizationPreview } from '../model/managed-problem-authoring';
import { canonicalJson, sha256 } from './problem-batch-import';
import type { KnowledgeMindmapOption } from './problem-tag-canonical';
import type { ProblemTagBackfillProblemSnapshot } from './problem-tag-backfill';

const OBJECT_ID = /^[a-f0-9]{24}$/i;

export interface ProblemTagBackfillMindmapFact {
    id: string;
    mapId: string;
    mapTitle: string;
    mapRootNodeId: string;
    mapVisibility: 'public' | 'hidden';
    parentId: string | null;
    topic: string;
    tags: string[];
    updatedAt: string;
}

export interface ComputeProgrammingTagNormalizationPreviewInput {
    domainId: string;
    docId: number;
    problemKind?: unknown;
    structureRevision?: number | null;
    currentTags: readonly string[];
    currentKnowledgeMapId?: ObjectId | string;
    currentKnowledgeNodeIds: readonly string[];
    targetKnowledgeMapId?: ObjectId | string;
    targetKnowledgeMapIds?: readonly (ObjectId | string)[];
    knowledgeMapTitle: string;
    selectedNodeIds: readonly (ObjectId | string)[];
    knowledgeTags: readonly string[];
    mindmapPathVersion: readonly MindmapPathVersion[];
    sourceTemplates: readonly SourceTemplateDefinition[];
}

/** Single pure normalization preview & fingerprint calculation shared by authoring and tag backfill. */
export function computeProgrammingTagNormalizationPreview(
    input: ComputeProgrammingTagNormalizationPreviewInput,
): ProgrammingTagNormalizationPreview {
    const currentTags = [...input.currentTags];
    const selectedNodeObjectIds = input.selectedNodeIds.map((id) => (id instanceof ObjectId ? id : new ObjectId(String(id))));
    const selectedNodeIds = selectedNodeObjectIds.map((id) => id.toHexString());
    const currentKnowledgeNodeIds = [...input.currentKnowledgeNodeIds];
    const sourceTags =
        input.problemKind === undefined || input.problemKind === 'programming'
            ? currentTags.filter((tag) => isCanonicalManagedSourceTag(tag, input.sourceTemplates))
            : [];
    const nextTags = [...new Set([...sourceTags, ...input.knowledgeTags])];
    const currentSet = new Set(currentTags);
    const nextSet = new Set(nextTags);
    const retainedTags = currentTags.filter((tag) => nextSet.has(tag));
    const addedTags = nextTags.filter((tag) => !currentSet.has(tag));
    const removedTags = currentTags.filter((tag) => !nextSet.has(tag));

    if (input.targetKnowledgeMapIds !== undefined) {
        const targetMapObjectIds = input.targetKnowledgeMapIds.map((id) => (id instanceof ObjectId ? id : new ObjectId(String(id))));
        const targetKnowledgeMapIds = targetMapObjectIds.map((id) => id.toHexString());
        const mindmapPathVersion = input.mindmapPathVersion.map(({ id, mapId, parentId, topic, updatedAt }) => ({
            id,
            ...(mapId ? { mapId } : {}),
            parentId,
            topic,
            updatedAt,
        }));
        const fingerprint = sha256(
            JSON.stringify({
                domainId: input.domainId,
                docId: input.docId,
                problemKind: input.problemKind ?? 'programming',
                structureRevision: input.structureRevision ?? null,
                currentTags,
                currentKnowledgeNodeIds,
                targetKnowledgeMapIds,
                selectedNodeIds,
                nextTags,
                mindmapPathVersion,
            }),
        );
        return {
            ...(targetMapObjectIds.length === 1 ? { knowledgeMapId: targetMapObjectIds[0] } : {}),
            knowledgeMapIds: targetMapObjectIds,
            knowledgeMapTitle: input.knowledgeMapTitle,
            sourceTags,
            selectedNodeIds: selectedNodeObjectIds,
            nextTags,
            retainedTags,
            addedTags,
            removedTags,
            fingerprint,
            mindmapPathVersion,
        };
    }

    const currentKnowledgeMapId =
        input.currentKnowledgeMapId instanceof ObjectId
            ? input.currentKnowledgeMapId.toHexString()
            : new ObjectId(String(input.currentKnowledgeMapId)).toHexString();
    const targetKnowledgeMapObjectId =
        input.targetKnowledgeMapId instanceof ObjectId
            ? input.targetKnowledgeMapId
            : new ObjectId(String(input.targetKnowledgeMapId));
    const targetKnowledgeMapId = targetKnowledgeMapObjectId.toHexString();
    const mindmapPathVersion = input.mindmapPathVersion.map(({ id, parentId, topic, updatedAt }) => ({
        id,
        parentId,
        topic,
        updatedAt,
    }));
    const fingerprint = sha256(
        JSON.stringify({
            domainId: input.domainId,
            docId: input.docId,
            problemKind: input.problemKind ?? 'programming',
            structureRevision: input.structureRevision ?? null,
            currentTags,
            currentKnowledgeMapId,
            currentKnowledgeNodeIds,
            targetKnowledgeMapId,
            selectedNodeIds,
            nextTags,
            mindmapPathVersion,
        }),
    );
    return {
        knowledgeMapId: targetKnowledgeMapObjectId,
        knowledgeMapTitle: input.knowledgeMapTitle,
        sourceTags,
        selectedNodeIds: selectedNodeObjectIds,
        nextTags,
        retainedTags,
        addedTags,
        removedTags,
        fingerprint,
        mindmapPathVersion,
    };
}

function nodePath(node: ProblemTagBackfillMindmapFact, byId: Map<string, ProblemTagBackfillMindmapFact>) {
    const path: ProblemTagBackfillMindmapFact[] = [];
    const visited = new Set<string>();
    let current: ProblemTagBackfillMindmapFact | undefined = node;
    while (current) {
        if (visited.has(current.id)) throw new Error(`mindmap contains a cycle at ${current.id}`);
        visited.add(current.id);
        path.push(current);
        if (!current.parentId) break;
        current = byId.get(current.parentId);
        if (!current) throw new Error(`mindmap ancestor is missing for ${node.id}`);
    }
    path.reverse();
    if (!path[0] || path[0].id !== node.mapRootNodeId || path[0].parentId !== null) {
        throw new Error(`mindmap node does not belong to map root ${node.mapRootNodeId}: ${node.id}`);
    }
    return path;
}

export function normalizeProblemTagBackfillMindmapRows(
    rows: Array<Record<string, any>>,
    maps: Array<Record<string, any>>,
): ProblemTagBackfillMindmapFact[] {
    const mapById = new Map<string, { title: string; rootNodeId: string; visibility: 'public' | 'hidden' }>();
    const teacherMapIds = new Set<string>();
    for (const map of maps) {
        const id = String(map._id ?? map.id ?? '').toLowerCase();
        if (!OBJECT_ID.test(id)) throw new Error(`mindmap identity is malformed: ${id}`);
        if (mapById.has(id) || teacherMapIds.has(id)) throw new Error(`mindmap contains duplicate map ids: ${id}`);
        if (map.kind === 'teacher') {
            teacherMapIds.add(id);
            continue;
        }
        if (map.kind !== 'public') {
            throw new Error(`mindmap kind is malformed: ${id}`);
        }
        const rootNodeId = String(map.rootNodeId ?? '').toLowerCase();
        if (typeof map.title !== 'string' || !map.title.trim()) throw new Error(`mindmap title is malformed: ${id}`);
        if (!OBJECT_ID.test(rootNodeId)) throw new Error(`mindmap rootNodeId is malformed: ${id}`);
        if (map.publicVisibility !== 'public' && map.publicVisibility !== 'teachers_only' && map.publicVisibility !== 'draft') {
            throw new Error(`mindmap visibility is malformed: ${id}`);
        }
        const visibility: 'public' | 'hidden' = map.publicVisibility === 'draft' ? 'hidden' : 'public';
        mapById.set(id, { title: map.title.trim(), rootNodeId, visibility });
    }
    return normalizeProblemTagBackfillMindmapFacts(
        rows
            .filter((row) => !teacherMapIds.has(String(row.mapId ?? '').toLowerCase()))
            .map((row) => {
                const map = mapById.get(String(row.mapId ?? '').toLowerCase());
                return {
                    ...row,
                    mapTitle: map?.title,
                    mapRootNodeId: map?.rootNodeId,
                    mapVisibility: map?.visibility,
                };
            }),
    );
}

export function normalizeProblemTagBackfillMindmapFacts(rows: Array<Record<string, any>>): ProblemTagBackfillMindmapFact[] {
    const facts = rows.map((row) => {
        const id = String(row._id ?? row.id ?? '').toLowerCase();
        const mapId = String(row.mapId ?? '').toLowerCase();
        const parentId = row.parentId == null ? null : String(row.parentId).toLowerCase();
        const mapRootNodeId = String(row.mapRootNodeId ?? '').toLowerCase();
        const rawUpdatedAt = row.updatedAt instanceof Date ? row.updatedAt.toISOString() : typeof row.updatedAt === 'string' ? row.updatedAt : '';
        if (
            !OBJECT_ID.test(id) ||
            !OBJECT_ID.test(mapId) ||
            (parentId !== null && !OBJECT_ID.test(parentId)) ||
            !OBJECT_ID.test(mapRootNodeId)
        ) {
            throw new Error(`mindmap node identity is malformed: ${id}`);
        }
        if (row.mapVisibility !== 'public' && row.mapVisibility !== 'hidden') {
            throw new Error(`mindmap node visibility is malformed: ${id}`);
        }
        if (
            typeof row.mapTitle !== 'string' ||
            !row.mapTitle.trim() ||
            typeof row.topic !== 'string' ||
            !row.topic ||
            !Array.isArray(row.tags) ||
            row.tags.some((tag: unknown) => typeof tag !== 'string')
        ) {
            throw new Error(`mindmap node fields are malformed: ${id}`);
        }
        const updatedAtMs = Date.parse(rawUpdatedAt);
        if (!rawUpdatedAt || Number.isNaN(updatedAtMs)) throw new Error(`mindmap node updatedAt is malformed: ${id}`);
        const updatedAt = new Date(updatedAtMs).toISOString();
        return {
            id,
            mapId,
            mapTitle: row.mapTitle.trim(),
            mapRootNodeId,
            mapVisibility: row.mapVisibility as 'public' | 'hidden',
            parentId,
            topic: row.topic,
            tags: [...row.tags],
            updatedAt,
        };
    });
    facts.sort((left, right) => left.id.localeCompare(right.id));
    if (new Set(facts.map((fact) => fact.id)).size !== facts.length) throw new Error('mindmap contains duplicate node ids');
    return facts;
}

export function normalizeProblemTagBackfillSourceTemplateCatalog(
    domainId: string,
    catalog: Record<string, any> | null | undefined,
): SourceTemplateDefinition[] {
    if (!catalog) {
        throw new Error(`source template catalog is not initialized for domain ${domainId}`);
    }
    if (
        catalog._id !== domainId ||
        !Number.isSafeInteger(catalog.revision) ||
        catalog.revision < 1 ||
        !Array.isArray(catalog.templates) ||
        new Set(catalog.templates.map((template: any) => template?.id)).size !== catalog.templates.length
    ) {
        throw new TypeError(`Invalid source template catalog: ${domainId}`);
    }
    const normalized: SourceTemplateDefinition[] = [];
    for (const entry of catalog.templates) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new TypeError(`Invalid source template entry: ${domainId}`);
        }
        const { id, revision, ...definition } = entry as Record<string, any>;
        if (typeof id !== 'string' || !id || !Number.isSafeInteger(revision) || revision < 1) {
            throw new TypeError(`Invalid source template revision: ${domainId}/${String(id)}`);
        }
        const canonical = normalizeSourceTemplateDefinition(id, definition);
        if (!isDeepStrictEqual({ id, ...definition }, canonical)) {
            throw new TypeError(`Noncanonical source template: ${domainId}/${id}`);
        }
        normalized.push(canonical);
    }
    return normalized;
}

export function problemTagBackfillMindmapFingerprint(facts: ProblemTagBackfillMindmapFact[]): string {
    return sha256(canonicalJson(facts));
}

export function knowledgeMindmapOptionsFromFacts(facts: ProblemTagBackfillMindmapFact[]): KnowledgeMindmapOption[] {
    const byId = new Map(facts.map((fact) => [fact.id, fact]));
    return facts
        .filter((fact) => fact.mapVisibility === 'public' && fact.parentId !== null && fact.id !== fact.mapRootNodeId && fact.tags.some((tag) => tag.trim()))
        .map((fact) => {
            let label: string;
            let pathError: string | undefined;
            try {
                label = nodePath(fact, byId)
                    .map((part, index) => (index === 0 ? fact.mapTitle : part.topic))
                    .join(' / ');
            } catch (error) {
                // Keep exact tag matching available so the per-problem preview can
                // classify the affected entry as an invalid path instead of aborting
                // an otherwise useful read-only report.
                label = `[invalid path ${fact.id}] ${fact.topic}`;
                pathError = error instanceof Error ? error.message : String(error);
            }
            return {
                id: fact.id,
                mapId: fact.mapId,
                mapTitle: fact.mapTitle,
                label,
                tags: [...new Set(fact.tags.map((tag) => tag.trim()).filter(Boolean))],
                ...(pathError ? { pathError } : {}),
            };
        })
        .sort((left, right) => left.label.localeCompare(right.label, 'zh-CN'));
}

export function previewProblemTagNormalizationFromFacts(
    snapshot: ProblemTagBackfillProblemSnapshot,
    selectedNodeIdsInput: string[],
    facts: ProblemTagBackfillMindmapFact[],
    sourceTemplates: readonly SourceTemplateDefinition[],
): ProgrammingTagNormalizationPreview {
    if (!Array.isArray(snapshot.tag) || snapshot.tag.some((tag) => typeof tag !== 'string')) {
        throw new TypeError('stored problem tags must be a string array');
    }
    if (!Array.isArray(sourceTemplates)) {
        throw new TypeError('domain source templates are required for tag normalization preview');
    }
    if (
        snapshot.structureRevisionPresent &&
        (!Number.isSafeInteger(snapshot.structureRevision) || Number(snapshot.structureRevision) < 1)
    ) {
        throw new TypeError('programming problem structureRevision must be a positive integer');
    }
    const selectedNodeIds = [...new Set(selectedNodeIdsInput.map((id) => String(id).trim().toLowerCase()))].sort();
    if (!selectedNodeIds.length || selectedNodeIds.some((id) => !OBJECT_ID.test(id))) {
        throw new Error('knowledgeNodeIds is required');
    }
    const currentKnowledgeNodeIds = snapshot.knowledgeNodeIdsPresent
        ? Array.isArray(snapshot.knowledgeNodeIds)
            ? [...new Set(snapshot.knowledgeNodeIds.map((id) => String(id).trim().toLowerCase()))].sort()
            : null
        : [];
    if (!currentKnowledgeNodeIds || currentKnowledgeNodeIds.some((id) => !OBJECT_ID.test(id))) {
        throw new Error('stored problem knowledgeNodeIds is malformed');
    }
    const byId = new Map(facts.map((fact) => [fact.id, fact]));
    const tags: string[] = [];
    const targetMapIds = new Set<string>();
    let firstMapTitle = '';
    const pathVersion = new Map<string, ProblemTagBackfillMindmapFact>();
    for (const id of selectedNodeIds) {
        const node = byId.get(id);
        if (!node || node.parentId === null || node.id === node.mapRootNodeId) {
            throw new Error(`mindmap node is missing or not selectable: ${id}`);
        }
        if (node.mapVisibility !== 'public') {
            throw new Error(`problem knowledge map is not public: ${node.mapId}`);
        }
        const mapFacts = facts.filter((fact) => fact.mapId === node.mapId);
        const mapMeta = mapFacts[0];
        if (
            !mapMeta ||
            mapFacts.some(
                (fact) =>
                    fact.mapTitle !== mapMeta.mapTitle ||
                    fact.mapRootNodeId !== mapMeta.mapRootNodeId ||
                    fact.mapVisibility !== mapMeta.mapVisibility,
            )
        ) {
            throw new Error('problem knowledge map is missing or malformed');
        }
        targetMapIds.add(node.mapId);
        if (!firstMapTitle) firstMapTitle = mapMeta.mapTitle;
        for (const part of nodePath(node, byId)) {
            if (part.mapId !== node.mapId) throw new Error(`mindmap path crosses maps: ${id}`);
            pathVersion.set(part.id, part);
            for (const rawTag of part.tags) {
                const tag = rawTag.trim();
                if (tag && !tags.includes(tag)) tags.push(tag);
            }
        }
    }
    const mindmapPathVersion = [...pathVersion.values()]
        .map(({ id, mapId, parentId, topic, updatedAt }) => ({ id, mapId, parentId, topic, updatedAt }))
        .sort((left, right) => left.id.localeCompare(right.id));
    return computeProgrammingTagNormalizationPreview({
        domainId: snapshot.domainId,
        docId: snapshot.docId,
        problemKind: snapshot.nonTagFacts?.problemKindPresent ? snapshot.nonTagFacts.problemKind : undefined,
        structureRevision: snapshot.structureRevisionPresent ? Number(snapshot.structureRevision) : null,
        currentTags: snapshot.tag,
        currentKnowledgeNodeIds,
        targetKnowledgeMapIds: [...targetMapIds].sort(),
        knowledgeMapTitle: firstMapTitle,
        selectedNodeIds,
        knowledgeTags: tags,
        mindmapPathVersion,
        sourceTemplates,
    });
}
