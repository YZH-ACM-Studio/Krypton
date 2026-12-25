/**
 * Shared atomic capabilities, presets, and deterministic compatibility helpers
 * for per-problem collaboration across HydroOJ, krypton-permits, and ui-next.
 */

export const PROBLEM_CAPABILITIES = [
    'view_statement',
    'view_data',
    'submit_verify',
    'edit_statement',
    'edit_data',
    'edit_reference',
    'edit_metadata_tags',
    'manage_collaborators',
] as const;

export type ProblemCapability = (typeof PROBLEM_CAPABILITIES)[number];

export const PROBLEM_COLLAB_PRESETS = [
    'viewer',
    'verifier',
    'statement_editor',
    'data_contributor',
    'tag_contributor',
    'author',
    'maintainer',
    'custom',
] as const;

export type ProblemCollabPreset = (typeof PROBLEM_COLLAB_PRESETS)[number];
export type ProblemCollabNamedPreset = Exclude<ProblemCollabPreset, 'custom'>;
export type LegacyProblemPermitRole = 'verifier' | 'author' | 'maintainer';
export type ProblemContributionTaskScope = 'data' | 'tag';

export const PROBLEM_CAPABILITY_SET: ReadonlySet<string> = new Set<string>(PROBLEM_CAPABILITIES);
export const PROBLEM_COLLAB_PRESET_SET: ReadonlySet<string> = new Set<string>(PROBLEM_COLLAB_PRESETS);

export const PROBLEM_WRITE_OR_MANAGE_CAPABILITIES: readonly ProblemCapability[] = [
    'edit_statement',
    'edit_data',
    'edit_reference',
    'edit_metadata_tags',
    'manage_collaborators',
];

const PROBLEM_WRITE_OR_MANAGE_SET: ReadonlySet<ProblemCapability> = new Set(PROBLEM_WRITE_OR_MANAGE_CAPABILITIES);

export const PROBLEM_COLLAB_PRESET_CAPABILITIES: Record<ProblemCollabNamedPreset, readonly ProblemCapability[]> = {
    viewer: ['view_statement'],
    verifier: ['view_statement', 'view_data', 'submit_verify'],
    statement_editor: ['view_statement', 'edit_statement'],
    data_contributor: ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference'],
    tag_contributor: ['view_statement', 'edit_metadata_tags'],
    author: [
        'view_statement',
        'view_data',
        'submit_verify',
        'edit_statement',
        'edit_data',
        'edit_reference',
        'edit_metadata_tags',
    ],
    maintainer: [
        'view_statement',
        'view_data',
        'submit_verify',
        'edit_statement',
        'edit_data',
        'edit_reference',
        'edit_metadata_tags',
    ],
};

const CONTRIBUTION_SCOPE_CAPABILITIES: Record<ProblemContributionTaskScope, readonly ProblemCapability[]> = {
    data: ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference'],
    tag: ['view_statement', 'submit_verify', 'edit_metadata_tags'],
};

export function isProblemCapability(value: unknown): value is ProblemCapability {
    return typeof value === 'string' && PROBLEM_CAPABILITY_SET.has(value);
}

export function isProblemCollabPreset(value: unknown): value is ProblemCollabPreset {
    return typeof value === 'string' && PROBLEM_COLLAB_PRESET_SET.has(value);
}

/**
 * Validate, deduplicate, and canonically order a list of problem capabilities.
 * Fails fast on non-array input, empty input, or any unknown capability string.
 */
export function normalizeProblemCapabilities(
    input: unknown,
    options: { ensureViewStatement?: boolean; allowEmpty?: boolean } = {},
): ProblemCapability[] {
    if (!Array.isArray(input)) {
        throw new TypeError('problem capabilities must be an array');
    }
    const seen = new Set<ProblemCapability>();
    for (const entry of input) {
        if (!isProblemCapability(entry)) {
            throw new TypeError(`unknown problem capability: ${String(entry)}`);
        }
        seen.add(entry);
    }
    if (seen.size === 0) {
        if (options.allowEmpty) return [];
        throw new TypeError('problem capabilities must not be empty');
    }
    if (options.ensureViewStatement !== false) {
        seen.add('view_statement');
    }
    return PROBLEM_CAPABILITIES.filter((cap) => seen.has(cap));
}

export function sameProblemCapabilities(
    left: readonly ProblemCapability[] | undefined | null,
    right: readonly ProblemCapability[] | undefined | null,
): boolean {
    if (left == null && right == null) return true;
    if (left == null || right == null) return false;
    const normalizedLeft = normalizeProblemCapabilities(left, { ensureViewStatement: false, allowEmpty: true });
    const normalizedRight = normalizeProblemCapabilities(right, { ensureViewStatement: false, allowEmpty: true });
    return normalizedLeft.length === normalizedRight.length && normalizedLeft.every((cap, index) => cap === normalizedRight[index]);
}

export function unionProblemCapabilities(lists: ReadonlyArray<readonly ProblemCapability[]>): ProblemCapability[] {
    const merged = new Set<ProblemCapability>();
    for (const list of lists) {
        for (const cap of list) {
            if (!isProblemCapability(cap)) {
                throw new TypeError(`unknown problem capability: ${String(cap)}`);
            }
            merged.add(cap);
        }
    }
    if (!merged.size) return [];
    merged.add('view_statement');
    return PROBLEM_CAPABILITIES.filter((cap) => merged.has(cap));
}

/**
 * Deterministic capability projection for legacy `problem.permits` rows that
 * predate explicit `capabilities` storage. Never mutates or backfills storage.
 *
 * - `verifier`   -> view_statement + view_data + submit_verify
 * - `author`     -> all 8 capabilities (preserves existing managed author collaboration authority)
 * - `maintainer` -> all 8 capabilities (preserves existing legacy/managed maintainer authority)
 */
export function deriveLegacyRoleCapabilities(role: LegacyProblemPermitRole): ProblemCapability[] {
    if (role === 'verifier') return [...PROBLEM_COLLAB_PRESET_CAPABILITIES.verifier];
    if (role === 'author') return [...PROBLEM_CAPABILITIES];
    if (role === 'maintainer') return [...PROBLEM_CAPABILITIES];
    throw new TypeError(`unknown legacy problem permit role: ${String(role)}`);
}

export function resolveEffectiveProblemCapabilities(
    permit: { role: LegacyProblemPermitRole; capabilities?: readonly ProblemCapability[] | null } | null | undefined,
    contributionScopes?: ReadonlyArray<ProblemContributionTaskScope> | null,
): ProblemCapability[] {
    const lists: Array<readonly ProblemCapability[]> = [];
    if (permit) {
        if (Array.isArray(permit.capabilities) && permit.capabilities.length > 0) {
            lists.push(normalizeProblemCapabilities(permit.capabilities));
        } else {
            lists.push(deriveLegacyRoleCapabilities(permit.role));
        }
    }
    if (Array.isArray(contributionScopes)) {
        for (const rawScope of contributionScopes) {
            if (rawScope === 'data') {
                lists.push(CONTRIBUTION_SCOPE_CAPABILITIES.data);
            } else if (rawScope === 'tag') {
                lists.push(CONTRIBUTION_SCOPE_CAPABILITIES.tag);
            } else {
                throw new TypeError(`unknown problem contribution scope: ${String(rawScope)}`);
            }
        }
    }
    return unionProblemCapabilities(lists);
}

export function isPureVerifierCapabilities(capabilities: readonly ProblemCapability[]): boolean {
    const normalized = normalizeProblemCapabilities(capabilities, { ensureViewStatement: false, allowEmpty: true });
    return normalized.length > 0 && normalized.every((cap) => !PROBLEM_WRITE_OR_MANAGE_SET.has(cap));
}

export function isPureVerifierPermit(
    permit: { role: LegacyProblemPermitRole; capabilities?: readonly ProblemCapability[] | null } | null | undefined,
): boolean {
    if (!permit || permit.role !== 'verifier') return false;
    if (!Array.isArray(permit.capabilities) || permit.capabilities.length === 0) return true;
    return isPureVerifierCapabilities(permit.capabilities);
}

const NAMED_PRESET_ORDER: readonly ProblemCollabNamedPreset[] = [
    'viewer',
    'verifier',
    'statement_editor',
    'data_contributor',
    'tag_contributor',
    'author',
    'maintainer',
];

export function inferProblemCollabPreset(
    capabilities: readonly ProblemCapability[],
    role?: LegacyProblemPermitRole,
): ProblemCollabPreset {
    const normalized = normalizeProblemCapabilities(capabilities, { ensureViewStatement: false, allowEmpty: true });
    if (role === 'author') {
        if (
            sameProblemCapabilities(normalized, PROBLEM_COLLAB_PRESET_CAPABILITIES.author) ||
            sameProblemCapabilities(normalized, PROBLEM_CAPABILITIES)
        ) {
            return 'author';
        }
        return 'custom';
    }
    if (role === 'maintainer') {
        if (
            sameProblemCapabilities(normalized, PROBLEM_COLLAB_PRESET_CAPABILITIES.maintainer) ||
            sameProblemCapabilities(normalized, PROBLEM_CAPABILITIES)
        ) {
            return 'maintainer';
        }
        return 'custom';
    }
    for (const preset of NAMED_PRESET_ORDER) {
        if (preset === 'author' || preset === 'maintainer') continue;
        if (sameProblemCapabilities(normalized, PROBLEM_COLLAB_PRESET_CAPABILITIES[preset])) {
            return preset;
        }
    }
    return 'custom';
}

export function resolvePermitRoleForPreset(
    preset: ProblemCollabPreset | undefined,
    options: { managed?: boolean } = {},
): LegacyProblemPermitRole {
    if (preset === 'maintainer') return 'maintainer';
    if (preset === 'author' && options.managed) return 'author';
    return 'verifier';
}
