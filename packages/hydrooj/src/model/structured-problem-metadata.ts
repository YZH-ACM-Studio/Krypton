import { isDeepStrictEqual } from 'node:util';
import { parseProblemKind, type ProblemKind } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { LocalizedErrorText } from '../error';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import { assertProblemHasPublishedPublicMindmapNode, readProblemSchoolBank } from '../lib/teach-fields';
import type { ProblemDoc } from './problem';
import { isCanonicalManagedSourceTag } from './managed-problem-source';

const logger = new Logger('structured-problem-metadata');

export const DEDICATED_STRUCTURED_PROBLEM_KINDS = new Set<ProblemKind>([
    'single',
    'multi',
    'true_false',
    'blank',
    'subjective',
    'program_fill',
    'function',
]);

export interface StructuredProblemMutationContext {
    domainId: string;
    pid: number;
    actor?: number;
    operation: string;
}

function canonicalRoot(field: string): 'problemKind' | 'tag' | 'knowledgeMapId' | 'knowledgeNodeIds' | undefined {
    for (const root of ['problemKind', 'tag', 'knowledgeMapId', 'knowledgeNodeIds'] as const) {
        if (field === root || field.startsWith(`${root}.`)) return root;
    }
    return undefined;
}

export function touchesCanonicalProblemFields($set: Record<string, unknown>, $unset: Record<string, unknown> = {}): boolean {
    return [...Object.keys($set || {}), ...Object.keys($unset || {})].some((field) => canonicalRoot(field) !== undefined);
}

function deny(
    context: StructuredProblemMutationContext,
    problemKind: unknown,
    stage: string,
    fields: string[],
    result: string,
    field: string,
    message: LocalizedErrorText,
): never {
    logger.warn(
        'Structured metadata write denied domain=%s pid=%d kind=%s actor=%s operation=%s stage=%s fields=%o result=%s',
        context.domainId,
        context.pid,
        problemKind ?? 'legacy-programming',
        context.actor ?? '-',
        context.operation,
        stage,
        fields,
        result,
    );
    throw new ValidationError(field, null, message);
}

/**
 * Enforce immutable problem kind, multi-public-map knowledge-node/tag derivation,
 * private-authoring empty-node relaxation, publish hard gate, and reverse-removal
 * protection at every ProblemDoc metadata boundary.
 */
export async function canonicalizeStructuredKnowledgePatch(
    current: Pick<ProblemDoc, 'problemKind'> &
        Partial<
            Pick<
                ProblemDoc,
                'pid' | 'authoringMode' | 'codeEvaluationStatus' | 'knowledgeMapId' | 'knowledgeNodeIds' | 'managedAuthoring' | 'tag' | 'hidden' | 'schoolBank'
            >
        >,
    $set: Partial<ProblemDoc>,
    $unset: Record<string, unknown>,
    context: StructuredProblemMutationContext,
    stage: string,
    options: { requireKnowledgePair?: boolean; allowMapChange?: boolean; allowEmptyKnowledgeNodes?: boolean } = {},
): Promise<boolean> {
    const setFields = Object.keys($set || {});
    const unsetFields = Object.keys($unset || {});
    const fields = [...setFields, ...unsetFields];
    const dottedCanonicalFields = fields.filter((field) => field.includes('.') && canonicalRoot(field));
    if (dottedCanonicalFields.length) {
        const root = canonicalRoot(dottedCanonicalFields[0])!;
        deny(
            context,
            current.problemKind,
            stage,
            dottedCanonicalFields,
            'dotted-canonical-field',
            root,
            localizedErrorText`结构化题规范字段必须整体保存`,
        );
    }

    const setsKind = Object.hasOwn($set, 'problemKind');
    const unsetsKind = Object.hasOwn($unset, 'problemKind');
    if (unsetsKind || (setsKind && (current.problemKind === undefined || $set.problemKind !== current.problemKind))) {
        deny(
            context,
            current.problemKind,
            stage,
            ['problemKind'],
            'problem-kind-mutation',
            'problemKind',
            localizedErrorText`题型创建后不可原地修改`,
        );
    }

    const effectiveHidden = Object.hasOwn($set, 'hidden') ? $set.hidden : Object.hasOwn($unset, 'hidden') ? false : current.hidden;
    const effectiveSchoolBankRaw = Object.hasOwn($set, 'schoolBank')
        ? $set.schoolBank
        : Object.hasOwn($unset, 'schoolBank')
          ? undefined
          : current.schoolBank;
    const effectiveInSchoolBank = readProblemSchoolBank(effectiveSchoolBankRaw) !== null;
    const requiresPublishedPublicNode = effectiveHidden !== true || effectiveInSchoolBank;

    const problemKind = current.problemKind === undefined ? 'programming' : parseProblemKind(current.problemKind);
    const managedProgramming = problemKind === 'programming' && current.authoringMode === 'managed';
    const convertedProgramming =
        problemKind === 'programming' &&
        current.authoringMode !== 'managed' &&
        (Object.hasOwn(current, 'knowledgeMapId') || Array.isArray(current.knowledgeNodeIds));
    const startsProgrammingConversion =
        problemKind === 'programming' && current.authoringMode !== 'managed' && Object.hasOwn($set, 'knowledgeNodeIds');

    const setsTag = Object.hasOwn($set, 'tag');
    const setsKnowledge = Object.hasOwn($set, 'knowledgeNodeIds');
    const unsetsTag = Object.hasOwn($unset, 'tag');
    const unsetsKnowledge = Object.hasOwn($unset, 'knowledgeNodeIds');
    const touchesKnowledgePair = setsTag || setsKnowledge || unsetsTag || unsetsKnowledge;

    if (!DEDICATED_STRUCTURED_PROBLEM_KINDS.has(problemKind) && !managedProgramming && !convertedProgramming && !startsProgrammingConversion) {
        if (requiresPublishedPublicNode && (Object.hasOwn($set, 'hidden') || Object.hasOwn($unset, 'hidden') || setsKnowledge || unsetsKnowledge)) {
            const effectiveIds = setsKnowledge
                ? $set.knowledgeNodeIds
                : resolveProblemKnowledgeNodeIds(current, `problem ${context.domainId}/${context.pid}`);
            await assertProblemHasPublishedPublicMindmapNode(effectiveIds, {
                docId: context.pid,
                pid: current.pid,
            });
        }
        return false;
    }

    if (!touchesKnowledgePair && !options.requireKnowledgePair) {
        if (requiresPublishedPublicNode && (Object.hasOwn($set, 'hidden') || Object.hasOwn($unset, 'hidden'))) {
            const existingIds = resolveProblemKnowledgeNodeIds(current, `problem ${context.domainId}/${context.pid}`);
            await assertProblemHasPublishedPublicMindmapNode(existingIds, {
                docId: context.pid,
                pid: current.pid,
            });
        }
        return false;
    }

    if (
        managedProgramming &&
        current.managedAuthoring?.metadataStatus === 'draft' &&
        !requiresPublishedPublicNode &&
        setsKnowledge &&
        !unsetsKnowledge &&
        !setsTag &&
        !unsetsTag &&
        Object.hasOwn($set, 'managedAuthoring') &&
        $set.managedAuthoring?.metadataStatus === 'draft' &&
        Array.isArray($set.knowledgeNodeIds) &&
        Array.isArray($set.managedAuthoring.selectedMindmapNodeIds) &&
        $set.knowledgeNodeIds.length === $set.managedAuthoring.selectedMindmapNodeIds.length &&
        $set.knowledgeNodeIds.every((id, index) => String(id) === String($set.managedAuthoring!.selectedMindmapNodeIds[index]))
    ) {
        return false;
    }

    if (!setsTag || !setsKnowledge || unsetsTag || unsetsKnowledge) {
        deny(
            context,
            problemKind,
            stage,
            fields.filter((field) => ['tag', 'knowledgeNodeIds'].includes(canonicalRoot(field) || '')),
            'incomplete-knowledge-pair',
            'knowledgeNodeIds',
            localizedErrorText`结构化题知识节点与标签必须一起派生保存`,
        );
    }

    const knowledge = await (
        require('./managed-problem-authoring') as {
            materializeKnowledgeMindmapTags(
                input: unknown,
                options: { required: false; requirePublished?: boolean; field: 'knowledgeNodeIds' },
            ): Promise<{ mapId?: ObjectId; mapIds: ObjectId[]; nodeIds: ObjectId[]; tags: string[] }>;
        }
    ).materializeKnowledgeMindmapTags($set.knowledgeNodeIds, {
        required: false,
        requirePublished: requiresPublishedPublicNode,
        field: 'knowledgeNodeIds',
    });

    // Hard gate & reverse-removal protection:
    // - Hidden, non-managed, non-schoolBank problems may keep `knowledgeNodeIds: []`.
    // - Public (`hidden !== true`) or `schoolBank` problems MUST retain >= 1 published public mindmap node.
    if (requiresPublishedPublicNode) {
        const wasPublishedOrSchoolBank = current.hidden !== true || readProblemSchoolBank(current.schoolBank) !== null;
        await assertProblemHasPublishedPublicMindmapNode(knowledge.nodeIds, {
            docId: context.pid,
            pid: current.pid,
            message: wasPublishedOrSchoolBank
                ? localizedErrorText`已公开或已共享到学校题库的题目至少需要保留 1 个已发布公共知识导图节点`
                : localizedErrorText`公开到题库前至少需要挂载 1 个已发布公共知识导图节点`,
        });
    }

    const preservesEmptyProgrammingTags =
        problemKind === 'programming' && !knowledge.nodeIds.length && (options.allowEmptyKnowledgeNodes === true || !requiresPublishedPublicNode);
    const templates =
        problemKind === 'programming' && !preservesEmptyProgrammingTags
            ? await (require('./problem-source-template') as typeof import('./problem-source-template')).listManagedSourceTemplates(context.domainId)
            : [];
    const canonicalTags = preservesEmptyProgrammingTags
        ? Array.isArray($set.tag)
            ? [...$set.tag]
            : []
        : problemKind === 'programming'
          ? [
                ...new Set([
                    ...(Array.isArray(current.tag) ? current.tag.filter((tag) => isCanonicalManagedSourceTag(tag, templates)) : []),
                    ...knowledge.tags,
                ]),
            ]
          : knowledge.tags;
    if (!Array.isArray($set.tag) || !isDeepStrictEqual($set.tag, canonicalTags)) {
        deny(
            context,
            problemKind,
            stage,
            ['tag', 'knowledgeNodeIds'],
            'tag-mismatch',
            'tag',
            localizedErrorText`结构化题标签与知识导图派生结果不一致`,
        );
    }
    if (Object.hasOwn($set, 'knowledgeMapId') && !$set.knowledgeMapId) {
        delete $set.knowledgeMapId;
    }
    $set.knowledgeNodeIds = knowledge.nodeIds;
    $set.tag = canonicalTags;
    logger.info(
        'Structured knowledge write canonicalized domain=%s pid=%d kind=%s actor=%s operation=%s stage=%s maps=%d nodes=%d tags=%d result=allowed',
        context.domainId,
        context.pid,
        problemKind,
        context.actor ?? '-',
        context.operation,
        stage,
        knowledge.mapIds.length,
        knowledge.nodeIds.length,
        canonicalTags.length,
    );
    return true;
}

/** Generic array/numeric primitives must not mutate canonical fields piecemeal. */
export function assertNoCanonicalProblemPrimitiveMutation(
    field: string,
    context: StructuredProblemMutationContext,
    operation: 'push' | 'pull' | 'inc',
): void {
    const root = canonicalRoot(field);
    if (!root) return;
    deny(context, undefined, operation, [field], 'piecemeal-canonical-mutation', root, localizedErrorText`题目规范字段不能通过通用增量写入口修改`);
}
