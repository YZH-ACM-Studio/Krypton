import { isRecord } from './object-guards';
import {
    isSubsetTeachCapabilities,
    normalizeTeachCollaboratorGrant,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
} from './teach-collaboration';

export const TEACH_SHARE_CODE_MODES = Object.freeze(['copy', 'collaborate'] as const);
export type TeachShareCodeMode = (typeof TEACH_SHARE_CODE_MODES)[number];

export const TEACH_SHARE_CODE_STATUSES = Object.freeze(['active', 'revoked'] as const);
export type TeachShareCodeStatus = (typeof TEACH_SHARE_CODE_STATUSES)[number];

export const TEACH_SHARE_CODE_PREFIX = 'KT' as const;
export const TEACH_SHARE_CODE_MIN_LENGTH = 8;
export const TEACH_SHARE_CODE_MAX_LENGTH = 64;
export const TEACH_SHARE_CODE_MIN_MAX_USES = 1;
export const TEACH_SHARE_CODE_MAX_MAX_USES = 1000;

const MODE_SET = new Set<string>(TEACH_SHARE_CODE_MODES);
const STATUS_SET = new Set<string>(TEACH_SHARE_CODE_STATUSES);
const RAW_CODE_PATTERN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const HINT_PATTERN = /^[0-9a-f]{8}$/;

export interface TeachShareCodeCollabConfig {
    preset: TeachCollaboratorPreset;
    capabilities: TeachCollaboratorCapability[];
    syncProblemVerify: boolean;
}

export interface TeachShareCodeActorCapabilities {
    isOwner: boolean;
    isAdmin: boolean;
    capabilities: readonly TeachCollaboratorCapability[];
}

function hasUnsafeControlChars(value: string): boolean {
    for (let index = 0; index < value.length; index += 1) {
        const code = value.charCodeAt(index);
        if (code <= 31 || code === 127) return true;
    }
    return false;
}

function chunkGroups(body: string, size = 4): string {
    const groups: string[] = [];
    for (let index = 0; index < body.length; index += size) {
        groups.push(body.slice(index, index + size));
    }
    return groups.join('-');
}

export function isTeachShareCodeMode(value: unknown): value is TeachShareCodeMode {
    return typeof value === 'string' && MODE_SET.has(value);
}

export function parseTeachShareCodeMode(value: unknown): TeachShareCodeMode {
    if (!isTeachShareCodeMode(value)) throw new TypeError('teach_share_code_mode_invalid');
    return value;
}

export function isTeachShareCodeStatus(value: unknown): value is TeachShareCodeStatus {
    return typeof value === 'string' && STATUS_SET.has(value);
}

export function parseTeachShareCodeStatus(value: unknown): TeachShareCodeStatus {
    if (!isTeachShareCodeStatus(value)) throw new TypeError('teach_share_code_status_invalid');
    return value;
}

/**
 * Normalizes a share code by trimming, rejecting control/unsafe chars, uppercasing,
 * and standardizing hyphen grouping (e.g. `kt-abcd-efgh-2345-6789` or
 * `KTABCDEFGH23456789` -> `KT-ABCD-EFGH-2345-6789`).
 */
export function normalizeTeachShareCode(value: unknown): string {
    if (typeof value !== 'string') throw new TypeError('teach_share_code_invalid');
    const trimmed = value.trim();
    if (!trimmed || hasUnsafeControlChars(trimmed) || !RAW_CODE_PATTERN.test(trimmed)) {
        throw new TypeError('teach_share_code_invalid');
    }
    const compact = trimmed.toUpperCase().replaceAll('-', '');
    if (compact.length < TEACH_SHARE_CODE_MIN_LENGTH || compact.length > TEACH_SHARE_CODE_MAX_LENGTH) {
        throw new TypeError('teach_share_code_invalid');
    }
    if (compact.startsWith(TEACH_SHARE_CODE_PREFIX) && compact.length > TEACH_SHARE_CODE_PREFIX.length) {
        return `${TEACH_SHARE_CODE_PREFIX}-${chunkGroups(compact.slice(TEACH_SHARE_CODE_PREFIX.length))}`;
    }
    return chunkGroups(compact);
}

export function isValidTeachShareCodeDigest(value: unknown): value is string {
    return typeof value === 'string' && DIGEST_PATTERN.test(value);
}

export function parseTeachShareCodeDigest(value: unknown): string {
    if (!isValidTeachShareCodeDigest(value)) throw new TypeError('teach_share_code_digest_invalid');
    return value;
}

export function isValidTeachShareCodeHint(value: unknown): value is string {
    return typeof value === 'string' && HINT_PATTERN.test(value);
}

export function parseTeachShareCodeHint(value: unknown): string {
    if (!isValidTeachShareCodeHint(value)) throw new TypeError('teach_share_code_hint_invalid');
    return value;
}

export function teachShareCodeHintFromDigest(digest: string): string {
    return parseTeachShareCodeDigest(digest).slice(-8);
}

export function parseTeachShareCodeMaxUses(value: unknown): number {
    if (
        typeof value !== 'number'
        || !Number.isSafeInteger(value)
        || value < TEACH_SHARE_CODE_MIN_MAX_USES
        || value > TEACH_SHARE_CODE_MAX_MAX_USES
    ) {
        throw new TypeError('teach_share_code_max_uses_invalid');
    }
    return value;
}

export function parseTeachShareCodeCollabConfig(value: unknown): TeachShareCodeCollabConfig {
    if (!isRecord(value)) throw new TypeError('teach_share_code_collab_config_invalid');
    const allowed = ['preset', 'capabilities', 'syncProblemVerify'];
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) throw new TypeError('teach_share_code_collab_config_invalid');
    }
    if (typeof value.syncProblemVerify !== 'boolean') {
        throw new TypeError('teach_share_code_collab_config_invalid');
    }
    const grant = normalizeTeachCollaboratorGrant({
        preset: value.preset,
        capabilities: value.capabilities,
    });
    return {
        preset: grant.preset,
        capabilities: grant.capabilities,
        syncProblemVerify: value.syncProblemVerify,
    };
}

export function canManageTeachShareCodeMode(
    actor: TeachShareCodeActorCapabilities,
    mode: TeachShareCodeMode,
): boolean {
    const parsed = parseTeachShareCodeMode(mode);
    if (actor.isOwner || actor.isAdmin) return true;
    if (parsed === 'copy') return actor.capabilities.includes('edit_content');
    return actor.capabilities.includes('manage_collaborators');
}

export function canGrantTeachShareCodeCapabilities(
    actor: TeachShareCodeActorCapabilities,
    requested: readonly TeachCollaboratorCapability[],
): boolean {
    if (!requested.includes('view_set')) return false;
    if (actor.isOwner || actor.isAdmin) return true;
    if (!actor.capabilities.includes('manage_collaborators')) return false;
    return isSubsetTeachCapabilities(requested, actor.capabilities);
}
