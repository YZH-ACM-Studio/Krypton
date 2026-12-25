import { isPlainObject, isTeachType, type TeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

export interface TeachSchoolShared {
    sharedBy: number;
    sharedAt: Date;
    schoolIds?: ObjectId[];
}

export interface TeachCopiedFrom {
    type: TeachType;
    id: ObjectId;
    title: string;
    ownerUid: number;
    copiedBy: number;
    copiedAt: Date;
}

export interface ProblemSchoolBank {
    sharedBy: number;
    sharedAt: Date;
}

declare module '../interface' {
    interface Tdoc {
        /** Missing means the container is not shared inside the school. */
        schoolShared?: TeachSchoolShared;
        copiedFrom?: TeachCopiedFrom;
    }
    interface TrainingDoc {
        /** Missing means the container is not shared inside the school. */
        schoolShared?: TeachSchoolShared;
        copiedFrom?: TeachCopiedFrom;
    }
}

// ProblemDoc lives on the problem model, not as a mergeable interface in ../interface.
declare module '../model/problem' {
    interface ProblemDoc {
        /** Missing means the problem is not in the school bank. */
        schoolBank?: ProblemSchoolBank;
    }
}

const SCHOOL_SHARE_KEYS = ['sharedBy', 'sharedAt'] as const;
const SCHOOL_SHARE_SCOPED_KEYS = ['sharedBy', 'sharedAt', 'schoolIds'] as const;
const COPIED_FROM_KEYS = ['copiedAt', 'copiedBy', 'id', 'ownerUid', 'title', 'type'] as const;

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    const names = Object.getOwnPropertyNames(value);
    return names.length === keys.length
        && Object.getOwnPropertySymbols(value).length === 0
        && keys.every((key) => Object.hasOwn(value, key));
}

function positiveSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validDate(value: unknown): value is Date {
    return value instanceof Date && !Number.isNaN(value.getTime());
}

function invalid(message: string): never {
    throw new TypeError(message);
}

function compareObjectIdHex(left: ObjectId, right: ObjectId): number {
    const leftHex = left.toHexString();
    const rightHex = right.toHexString();
    if (leftHex < rightHex) return -1;
    if (leftHex > rightHex) return 1;
    return 0;
}

export function normalizeSchoolShareIds(raw: unknown, message = 'teach_school_shared_invalid'): ObjectId[] {
    if (!Array.isArray(raw) || raw.length === 0) invalid(message);
    const seen = new Set<string>();
    const normalized: ObjectId[] = [];
    for (const item of raw) {
        if (!(item instanceof ObjectId)) invalid(message);
        const hex = item.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        normalized.push(item);
    }
    normalized.sort(compareObjectIdHex);
    return normalized;
}

function readShare(raw: unknown, message: string): ProblemSchoolBank | null {
    if (raw === undefined) return null;
    if (!isPlainObject(raw) || !hasExactKeys(raw, SCHOOL_SHARE_KEYS)) invalid(message);
    const { sharedBy, sharedAt } = raw;
    if (!positiveSafeInteger(sharedBy) || !validDate(sharedAt)) invalid(message);
    return { sharedBy, sharedAt };
}

/**
 * Missing field → null. Accepts exact keys `['sharedBy','sharedAt']` (legacy unscoped,
 * never backfilled) or `['sharedBy','sharedAt','schoolIds']`. Any other shape →
 * TypeError('teach_school_shared_invalid').
 */
export function parseTeachSchoolShared(raw: unknown): TeachSchoolShared | null {
    if (raw === undefined) return null;
    if (!isPlainObject(raw)) invalid('teach_school_shared_invalid');
    const isLegacyShape = hasExactKeys(raw, SCHOOL_SHARE_KEYS);
    const isScopedShape = !isLegacyShape && hasExactKeys(raw, SCHOOL_SHARE_SCOPED_KEYS);
    if (!isLegacyShape && !isScopedShape) invalid('teach_school_shared_invalid');
    const { sharedBy, sharedAt } = raw;
    if (!positiveSafeInteger(sharedBy) || !validDate(sharedAt)) invalid('teach_school_shared_invalid');
    if (!isScopedShape) return { sharedBy, sharedAt };
    return {
        sharedBy,
        sharedAt,
        schoolIds: normalizeSchoolShareIds(raw.schoolIds, 'teach_school_shared_invalid'),
    };
}

/** Missing field → null. Any other shape → TypeError('teach_school_shared_invalid'). */
export function readSchoolShared(raw: unknown): TeachSchoolShared | null {
    return parseTeachSchoolShared(raw);
}

/** Missing field → null. Any other shape → TypeError('problem_school_bank_invalid'). */
export function readProblemSchoolBank(raw: unknown): ProblemSchoolBank | null {
    return readShare(raw, 'problem_school_bank_invalid');
}

/** Missing field → null. Any other shape → TypeError('teach_copied_from_invalid'). */
export function readCopiedFrom(raw: unknown): TeachCopiedFrom | null {
    if (raw === undefined) return null;
    if (!isPlainObject(raw) || !hasExactKeys(raw, COPIED_FROM_KEYS)) invalid('teach_copied_from_invalid');
    const { type, id, title, ownerUid, copiedBy, copiedAt } = raw;
    if (!(id instanceof ObjectId) || typeof title !== 'string') invalid('teach_copied_from_invalid');
    if (!positiveSafeInteger(ownerUid) || !positiveSafeInteger(copiedBy) || !validDate(copiedAt)) invalid('teach_copied_from_invalid');
    if (!isTeachType(type)) invalid('teach_copied_from_invalid');
    return {
        type,
        id,
        title,
        ownerUid,
        copiedBy,
        copiedAt,
    };
}
