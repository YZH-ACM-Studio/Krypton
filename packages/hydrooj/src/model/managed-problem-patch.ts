import { isEqual } from 'lodash';
import type { ProblemDoc } from '../interface';
import type { ProblemWriteCapability } from './problem-access';

export interface ManagedProblemPatchGuard {
    capability: ProblemWriteCapability;
    requestedFields: string[];
    changedFields: string[];
    immutableFields: string[];
    publishes: boolean;
}

export function managedProblemPatchStateFilter(current: ProblemDoc) {
    return {
        authoringMode: 'managed' as const,
        hidden: current.hidden,
        managedAuthoring: current.managedAuthoring,
    };
}

const MANAGED_CONTENT_FIELDS = new Set([
    'content',
    'statementFormat',
    'programmingStatement',
    'antiAiMarkers',
    'additional_file',
    'html',
]);
const MANAGED_DATA_FIELDS = new Set(['config', 'data', 'additional_file']);
const MANAGED_DRAFT_METADATA_FIELDS = new Set(['title', 'difficulty', 'managedAuthoring', 'pidNamespaceReview', 'knowledgeNodeIds']);
/** Editor fields that may accompany a direct formal-title correction. */
const MANAGED_FORMAL_TITLE_PATCH_FIELDS = new Set(['title', 'difficulty', 'hidden', 'lockHidden']);
const MANAGED_ARCHIVE_FIELDS = new Set(['archivedAt', 'archivedBy', 'archiveReason']);
const MANAGED_CANONICAL_FIELDS = new Set([
    'authoringMode',
    'problemKind',
    'pid',
    'pidNamespaceId',
    'sort',
    'tag',
    'sourceMeta',
    'batchImport',
    'hasBatchImportIdentity',
]);

/** Classify one generic managed-problem patch before any role capability is considered. */
export function managedProblemPatchCapability(
    current: ProblemDoc,
    $set: Partial<ProblemDoc>,
    $unset: Record<string, unknown>,
): ManagedProblemPatchGuard {
    const requestedFields = [...new Set([...Object.keys($set), ...Object.keys($unset)])];
    const changedFields = [
        ...Object.entries($set)
            .filter(([field, value]) => field.includes('.') || !isEqual((current as any)[field], value))
            .map(([field]) => field),
        ...Object.keys($unset).filter((field) => field.includes('.') || (current as any)[field] !== undefined),
    ];
    const publishes = current.hidden === true && ((Object.hasOwn($set, 'hidden') && $set.hidden !== true) || Object.hasOwn($unset, 'hidden'));
    const hasManagedAuthoring = Object.hasOwn($set, 'managedAuthoring');
    const titleRequested = requestedFields.includes('title');
    const proposedAuthoring = $set.managedAuthoring;
    const workingTitleChanged = hasManagedAuthoring && proposedAuthoring?.workingTitle !== current.managedAuthoring?.workingTitle;
    const managedDraftAuthoringPatch =
        !Object.hasOwn($unset, 'managedAuthoring') &&
        (!hasManagedAuthoring ||
            (current.managedAuthoring?.metadataStatus === 'draft' &&
                proposedAuthoring?.metadataStatus === 'draft' &&
                typeof proposedAuthoring.workingTitle === 'string' &&
                !!proposedAuthoring.workingTitle.trim() &&
                Array.isArray(proposedAuthoring.selectedMindmapNodeIds) &&
                isEqual(
                    {
                        ...proposedAuthoring,
                        workingTitle: current.managedAuthoring.workingTitle,
                        selectedMindmapNodeIds: current.managedAuthoring.selectedMindmapNodeIds,
                    },
                    current.managedAuthoring,
                )));
    const titleCoupled =
        (!titleRequested && !workingTitleChanged) ||
        (titleRequested &&
            hasManagedAuthoring &&
            Object.hasOwn($set, 'title') &&
            !Object.hasOwn($unset, 'title') &&
            typeof proposedAuthoring?.workingTitle === 'string' &&
            $set.title === `待审核 · ${proposedAuthoring.workingTitle.trim()}`);
    const hasKnowledgeNodeIds = Object.hasOwn($set, 'knowledgeNodeIds');
    const knowledgeNodeIdsCoupled =
        !Object.hasOwn($unset, 'knowledgeNodeIds') &&
        (!hasKnowledgeNodeIds ||
            (hasManagedAuthoring &&
                current.managedAuthoring?.metadataStatus === 'draft' &&
                proposedAuthoring?.metadataStatus === 'draft' &&
                Array.isArray($set.knowledgeNodeIds) &&
                Array.isArray(proposedAuthoring?.selectedMindmapNodeIds) &&
                isEqual($set.knowledgeNodeIds.map(String), proposedAuthoring.selectedMindmapNodeIds.map(String))));
    const managedDraftPatch = managedDraftAuthoringPatch && titleCoupled && knowledgeNodeIdsCoupled;
    // A reviewed problem's formal title is corrected in place only by an
    // ordinary editor save under the administrator-only formal-title capability.
    const formalTitleCorrection =
        titleRequested &&
        current.managedAuthoring?.metadataStatus === 'confirmed' &&
        typeof $set.title === 'string' &&
        !!$set.title.trim() &&
        !Object.hasOwn($unset, 'title') &&
        requestedFields.every((field) => MANAGED_CONTENT_FIELDS.has(field) || MANAGED_FORMAL_TITLE_PATCH_FIELDS.has(field));
    // Generic managed writes never need Mongo dotted paths. Reject every one
    // before capability evaluation so canonical subfields cannot be forged.
    const immutableFields = requestedFields.filter((field) => field.includes('.') || MANAGED_CANONICAL_FIELDS.has(field));
    if (!managedDraftPatch) {
        if (requestedFields.includes('title') && !formalTitleCorrection) immutableFields.push('title');
        if (requestedFields.includes('managedAuthoring')) immutableFields.push('managedAuthoring');
        if (requestedFields.includes('knowledgeNodeIds')) immutableFields.push('knowledgeNodeIds');
    }
    if (formalTitleCorrection) {
        return { capability: 'formal-title', requestedFields, changedFields, immutableFields, publishes };
    }
    const contentPatch = !requestedFields.length || requestedFields.every((field) => MANAGED_CONTENT_FIELDS.has(field));
    if (contentPatch) {
        return { capability: 'content', requestedFields, changedFields, immutableFields, publishes };
    }
    const dataPatch = requestedFields.every((field) => MANAGED_DATA_FIELDS.has(field));
    if (dataPatch) {
        return { capability: 'data', requestedFields, changedFields, immutableFields, publishes };
    }
    const confirmedOperationalMetadata =
        current.managedAuthoring?.metadataStatus === 'confirmed' &&
        !publishes &&
        requestedFields.every((field) => MANAGED_CONTENT_FIELDS.has(field) || field === 'difficulty');
    if (confirmedOperationalMetadata) {
        return { capability: 'metadata', requestedFields, changedFields, immutableFields, publishes };
    }
    if (managedDraftPatch && requestedFields.every((field) => MANAGED_CONTENT_FIELDS.has(field) || MANAGED_DRAFT_METADATA_FIELDS.has(field))) {
        return { capability: 'metadata', requestedFields, changedFields, immutableFields, publishes };
    }
    if (requestedFields.every((field) => MANAGED_CONTENT_FIELDS.has(field) || field === 'hidden' || MANAGED_ARCHIVE_FIELDS.has(field))) {
        const hasArchiveField = requestedFields.some((field) => MANAGED_ARCHIVE_FIELDS.has(field));
        return { capability: hasArchiveField ? 'archive' : 'publish', requestedFields, changedFields, immutableFields, publishes };
    }
    // Unified publication owns canonical metadata. Unknown top-level fields
    // still require publish capability, while immutableFields remains final.
    return { capability: 'publish', requestedFields, changedFields, immutableFields, publishes };
}
