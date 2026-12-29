import { isRecord } from './object-guards';

export const TEACH_COLLABORATOR_CAPABILITIES = Object.freeze([
    'view_set',
    'view_grades',
    'view_roster',
    'view_code',
    'export_answers',
    'export_student_papers',
    'verify_set',
    'grade_manual',
    'rejudge_records',
    'operate_runtime',
    'manage_exam_answers',
    'adjust_client_performance',
    'approve_open_exception',
    'edit_content',
    'manage_collaborators',
] as const);

export type TeachCollaboratorCapability = (typeof TEACH_COLLABORATOR_CAPABILITIES)[number];

export const TEACH_COLLABORATOR_PRESET_NAMES = Object.freeze([
    'viewer',
    'ta',
    'verifier',
    'manager',
    'custom',
] as const);

export type TeachCollaboratorPreset = (typeof TEACH_COLLABORATOR_PRESET_NAMES)[number];
export type TeachCollaboratorNamedPreset = Exclude<TeachCollaboratorPreset, 'custom'>;

export const TEACH_COLLABORATOR_SOURCES = Object.freeze([
    'direct',
    'share_code',
    'migrated_maintainer',
    'migrated_verifier',
] as const);

export type TeachCollaboratorSource = (typeof TEACH_COLLABORATOR_SOURCES)[number];

export const TEACH_COLLABORATOR_PRESETS: Readonly<Record<
    TeachCollaboratorNamedPreset,
    readonly TeachCollaboratorCapability[]
>> = Object.freeze({
    viewer: Object.freeze(['view_set', 'view_grades', 'view_roster'] as const),
    verifier: Object.freeze(['view_set', 'verify_set'] as const),
    ta: Object.freeze([
        'view_set',
        'view_grades',
        'view_roster',
        'view_code',
        'grade_manual',
        'operate_runtime',
    ] as const),
    manager: Object.freeze([
        'view_set',
        'view_grades',
        'view_roster',
        'view_code',
        'export_answers',
        'verify_set',
        'grade_manual',
        'rejudge_records',
        'operate_runtime',
        'edit_content',
    ] as const),
});

const CAPABILITY_SET = new Set<string>(TEACH_COLLABORATOR_CAPABILITIES);
const PRESET_SET = new Set<string>(TEACH_COLLABORATOR_PRESET_NAMES);
const NAMED_PRESETS = Object.freeze(['viewer', 'verifier', 'ta', 'manager'] as const);

export function isTeachCollaboratorCapability(value: unknown): value is TeachCollaboratorCapability {
    return typeof value === 'string' && CAPABILITY_SET.has(value);
}

export function parseTeachCollaboratorCapability(value: unknown): TeachCollaboratorCapability {
    if (!isTeachCollaboratorCapability(value)) throw new TypeError('teach_collaborator_capability_invalid');
    return value;
}

export function isTeachCollaboratorPreset(value: unknown): value is TeachCollaboratorPreset {
    return typeof value === 'string' && PRESET_SET.has(value);
}

export function isTeachCollaboratorNamedPreset(value: unknown): value is TeachCollaboratorNamedPreset {
    return typeof value === 'string' && (NAMED_PRESETS as readonly string[]).includes(value);
}

export function parseTeachCollaboratorPreset(value: unknown): TeachCollaboratorPreset {
    if (!isTeachCollaboratorPreset(value)) throw new TypeError('teach_collaborator_preset_invalid');
    return value;
}

export function capabilitiesForTeachPreset(preset: TeachCollaboratorNamedPreset): TeachCollaboratorCapability[] {
    if (!isTeachCollaboratorNamedPreset(preset)) throw new TypeError('teach_collaborator_preset_invalid');
    return [...TEACH_COLLABORATOR_PRESETS[preset]];
}

export function normalizeTeachCollaboratorCapabilities(
    input: unknown,
    options?: { ensureViewSet?: boolean },
): TeachCollaboratorCapability[] {
    if (!Array.isArray(input)) throw new TypeError('teach_collaborator_capabilities_invalid');
    const seen = new Set<TeachCollaboratorCapability>();
    for (const item of input) {
        seen.add(parseTeachCollaboratorCapability(item));
    }
    if (options?.ensureViewSet === true) seen.add('view_set');
    if (!seen.has('view_set')) throw new TypeError('teach_collaborator_view_set_required');
    return TEACH_COLLABORATOR_CAPABILITIES.filter((cap) => seen.has(cap));
}

export function detectTeachCollaboratorPreset(
    capabilities: readonly TeachCollaboratorCapability[],
): TeachCollaboratorPreset {
    const normalized = normalizeTeachCollaboratorCapabilities(capabilities);
    for (const preset of NAMED_PRESETS) {
        const expected = TEACH_COLLABORATOR_PRESETS[preset];
        if (expected.length === normalized.length && expected.every((cap, index) => normalized[index] === cap)) {
            return preset;
        }
    }
    return 'custom';
}

export function normalizeTeachCollaboratorGrant(input: unknown): {
    preset: TeachCollaboratorPreset;
    capabilities: TeachCollaboratorCapability[];
} {
    if (!isRecord(input)) throw new TypeError('teach_collaborator_grant_invalid');
    const hasPreset = Object.hasOwn(input, 'preset') && input.preset !== undefined;
    const hasCapabilities = Object.hasOwn(input, 'capabilities') && input.capabilities !== undefined;
    const preset = hasPreset ? parseTeachCollaboratorPreset(input.preset) : undefined;
    if (!hasCapabilities) {
        if (!preset || preset === 'custom') throw new TypeError('teach_collaborator_capabilities_invalid');
        return {
            preset,
            capabilities: capabilitiesForTeachPreset(preset),
        };
    }
    const capabilities = normalizeTeachCollaboratorCapabilities(input.capabilities);
    return {
        preset: detectTeachCollaboratorPreset(capabilities),
        capabilities,
    };
}

export function mergeTeachCollaboratorCapabilities(
    left: readonly TeachCollaboratorCapability[],
    right: readonly TeachCollaboratorCapability[],
): TeachCollaboratorCapability[] {
    return normalizeTeachCollaboratorCapabilities([...left, ...right]);
}

export function isSubsetTeachCapabilities(
    subset: readonly TeachCollaboratorCapability[],
    superset: readonly TeachCollaboratorCapability[],
): boolean {
    const allowed = new Set<TeachCollaboratorCapability>(superset);
    return subset.every((cap) => allowed.has(cap));
}
