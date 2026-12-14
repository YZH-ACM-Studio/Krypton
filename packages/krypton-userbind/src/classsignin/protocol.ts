import { createHash } from 'node:crypto';
import type { ClassSigninMirrorKind } from '../types';

export const SCHEMA_VERSION = 1;
export const DEFAULT_CHANGE_LIMIT = 200;
export const MAX_CHANGE_LIMIT = 500;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export const CONSUMED_ENTITY_KINDS = ['student', 'group', 'course', 'roster'] as const;
export const IGNORED_ENTITY_KINDS = [
    'school',
    'teacher',
    'attendance_session',
    'attendance_record',
    'leave',
] as const;
export const ALL_ENTITY_KINDS = [...CONSUMED_ENTITY_KINDS, ...IGNORED_ENTITY_KINDS] as const;

export type ConsumedEntityKind = (typeof CONSUMED_ENTITY_KINDS)[number];
export type IgnoredEntityKind = (typeof IGNORED_ENTITY_KINDS)[number];
export type WireEntityKind = (typeof ALL_ENTITY_KINDS)[number];

export type AccountState = 'active' | 'disabled';

export interface ClassSigninStudentEntity {
    kind: 'student';
    id: string;
    schoolId: string;
    revision: string;
    updatedAt: string;
    externalUserId: string | null;
    studentNumber: string;
    realName: string;
    departmentName: string | null;
    className: string | null;
    grade: string | null;
    state: AccountState;
}

export interface ClassSigninGroupEntity {
    kind: 'group';
    id: string;
    schoolId: string;
    revision: string;
    updatedAt: string;
    name: string;
    ownerTeacherId: string;
    managerTeacherIds: string[];
    studentIds: string[];
    archived: boolean;
}

export interface ClassSigninCourseEntity {
    kind: 'course';
    id: string;
    schoolId: string;
    revision: string;
    updatedAt: string;
    name: string;
    semester: string;
    teacherIds: string[];
    archived: boolean;
}

export interface ClassSigninRosterEntity {
    kind: 'roster';
    id: string;
    schoolId: string;
    revision: string;
    updatedAt: string;
    courseId: string;
    studentIds: string[];
}

export type ClassSigninParsedEntity =
    | ClassSigninStudentEntity
    | ClassSigninGroupEntity
    | ClassSigninCourseEntity
    | ClassSigninRosterEntity;

export type ClassSigninChange =
    | { op: 'upsert'; kind: ClassSigninMirrorKind; entity: ClassSigninParsedEntity; payloadHash: string }
    | {
          op: 'archive';
          kind: ClassSigninMirrorKind;
          id: string;
          schoolId: string;
          revision: string;
          updatedAt: string;
          payloadHash: string;
      }
    | { op: 'ignored'; kind: string; rawOp: 'upsert' | 'archive' };

export interface ClassSigninSnapshotPageRef {
    index: number;
    sha256: string;
    count: number;
}

export interface ClassSigninSnapshotManifest {
    schemaVersion: 1;
    sourceInstanceId: string;
    epoch: string;
    snapshotId: string;
    scopeSchoolIds: string[];
    createdAt: string;
    expiresAt: string;
    resumeCursor: string;
    pages: ClassSigninSnapshotPageRef[];
    counts: Record<string, number>;
}

export interface ClassSigninFeedPage {
    schemaVersion: 1;
    sourceInstanceId: string;
    epoch: string;
    previousCursor: string;
    nextCursor: string;
    highWatermark: string;
    changes: ClassSigninChange[];
    hasMore: boolean;
}

export type SyncErrorCode =
    | 'unauthorized'
    | 'scope_mismatch'
    | 'unsupported_schema'
    | 'invalid_cursor'
    | 'source_generation_changed'
    | 'snapshot_expired'
    | 'source_identity_conflict'
    | 'projection_conflict'
    | 'upstream_unavailable';

export interface ClassSigninOjGroupPushRequest {
    schemaVersion: 1;
    externalSourceInstance: string;
    externalGroupId: string;
    schoolId: string;
    name: string;
    archived: boolean;
    revision: number;
    memberSourceStudentIds: string[];
    skippedLocalCount: number;
}

export interface ClassSigninOjGroupPushResponse {
    groupId: string | null;
    externalGroupId: string;
    revision: number;
    stale: boolean;
    archived: boolean;
    appliedCount: number;
    unresolvedStudentIds: string[];
}

export class ClassSigninProtocolError extends Error {
    readonly code: SyncErrorCode;
    readonly reason: string;
    readonly retryable: boolean;

    constructor(code: SyncErrorCode, reason: string, retryable?: boolean) {
        super(`${code}: ${reason}`);
        this.name = 'ClassSigninProtocolError';
        this.code = code;
        this.reason = reason;
        this.retryable = retryable ?? code === 'upstream_unavailable';
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REVISION_RE = /^(?:0|[1-9]\d*)$/;
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/;
const ACCOUNT_STATES = new Set<AccountState>(['active', 'disabled']);
const CONSUMED_SET = new Set<string>(CONSUMED_ENTITY_KINDS);
const IGNORED_SET = new Set<string>(IGNORED_ENTITY_KINDS);

const CONSUMED_KIND_KEYS: Record<ConsumedEntityKind, readonly string[]> = {
    student: [
        'className',
        'departmentName',
        'externalUserId',
        'grade',
        'id',
        'kind',
        'realName',
        'revision',
        'schoolId',
        'state',
        'studentNumber',
        'updatedAt',
    ],
    group: [
        'archived',
        'id',
        'kind',
        'managerTeacherIds',
        'name',
        'ownerTeacherId',
        'revision',
        'schoolId',
        'studentIds',
        'updatedAt',
    ],
    course: ['archived', 'id', 'kind', 'name', 'revision', 'schoolId', 'semester', 'teacherIds', 'updatedAt'],
    roster: ['courseId', 'id', 'kind', 'revision', 'schoolId', 'studentIds', 'updatedAt'],
};

const SECRET_KEYS = new Set([
    'password',
    'passwordhash',
    'password_hash',
    'token',
    'accesstoken',
    'access_token',
    'refreshtoken',
    'refresh_token',
    'idtoken',
    'id_token',
    'wechatopenid',
    'wechat_openid',
    'wechatunionid',
    'wechat_unionid',
    'reason',
    'imagebase64list',
    'image_base64_list',
]);

function fail(code: SyncErrorCode, reason: string): never {
    throw new ClassSigninProtocolError(code, reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function assertByteLimit(body: string, maxBytes = MAX_RESPONSE_BYTES): void {
    if (Buffer.byteLength(body, 'utf8') > maxBytes) {
        throw new ClassSigninProtocolError('upstream_unavailable', 'response_too_large', false);
    }
}

export function parseUuid(value: unknown, reason = 'id_invalid'): string {
    if (typeof value !== 'string' || !UUID_RE.test(value)) fail('unsupported_schema', reason);
    return value;
}

export function parseRevision(value: unknown): string {
    if (typeof value !== 'string' || !REVISION_RE.test(value)) {
        fail('unsupported_schema', 'revision_invalid');
    }
    return value;
}

export function compareRevision(left: string, right: string): -1 | 0 | 1 {
    const a = BigInt(parseRevision(left));
    const b = BigInt(parseRevision(right));
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
}

export function parseIsoTime(value: unknown): string {
    if (typeof value !== 'string' || !ISO_RE.test(value)) fail('unsupported_schema', 'time_invalid');
    const match = ISO_RE.exec(value);
    if (!match) fail('unsupported_schema', 'time_invalid');
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const date = new Date(value);
    if (
        Number.isNaN(date.getTime()) ||
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() + 1 !== month ||
        date.getUTCDate() !== day ||
        date.getUTCHours() !== hour ||
        date.getUTCMinutes() !== minute ||
        date.getUTCSeconds() !== second
    ) {
        fail('unsupported_schema', 'time_invalid');
    }
    return value;
}

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], reason: string): void {
    const keys = Object.keys(value);
    if (keys.length !== allowed.length) fail('unsupported_schema', reason);
    const allowedSet = new Set(allowed);
    for (const key of keys) {
        if (!allowedSet.has(key)) fail('unsupported_schema', reason);
    }
}

function parseBoolean(value: unknown): boolean {
    if (typeof value !== 'boolean') fail('unsupported_schema', 'boolean_invalid');
    return value;
}

function parseRequiredText(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) fail('unsupported_schema', 'text_invalid');
    return value;
}

function parseNullableText(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== 'string') fail('unsupported_schema', 'text_invalid');
    return value;
}

function parseIdList(value: unknown): string[] {
    if (!Array.isArray(value)) fail('unsupported_schema', 'id_list_invalid');
    const ids = value.map((item) => parseUuid(item));
    const sorted = [...new Set(ids)].sort();
    if (sorted.length !== ids.length || sorted.some((id, idx) => id !== ids[idx])) {
        fail('unsupported_schema', 'id_list_unsorted');
    }
    return ids;
}

export function assertNoSecretFields(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        for (const item of value) assertNoSecretFields(item);
        return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (SECRET_KEYS.has(key.toLowerCase())) {
            fail('unsupported_schema', 'secret_field');
        }
        assertNoSecretFields(child);
    }
}

export function canonicalJson(value: unknown): string {
    assertNoSecretFields(value);
    return encodeCanonical(value);
}

function encodeCanonical(value: unknown): string {
    if (value === undefined) fail('unsupported_schema', 'canonical_type_invalid');
    if (value === null) return 'null';
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
        if (!Number.isInteger(value) || !Number.isFinite(value)) {
            fail('unsupported_schema', 'canonical_number_invalid');
        }
        return String(value);
    }
    if (Array.isArray(value)) return `[${value.map((item) => encodeCanonical(item)).join(',')}]`;
    if (typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record).sort();
        return `{${keys
            .map((key) => {
                if (record[key] === undefined) fail('unsupported_schema', 'canonical_type_invalid');
                return `${JSON.stringify(key)}:${encodeCanonical(record[key])}`;
            })
            .join(',')}}`;
    }
    fail('unsupported_schema', 'canonical_type_invalid');
}

export function payloadHash(value: unknown): string {
    return sha256Hex(canonicalJson(value));
}

export function parseExactJson(text: string): unknown {
    assertUniqueKeys(text);
    try {
        return JSON.parse(text) as unknown;
    } catch {
        fail('unsupported_schema', 'json_invalid');
    }
}

function assertUniqueKeys(text: string): void {
    let index = 0;
    const length = text.length;

    const skipWs = () => {
        while (index < length) {
            const ch = text[index];
            if (ch !== ' ' && ch !== '\n' && ch !== '\r' && ch !== '\t') break;
            index += 1;
        }
    };

    const parseString = () => {
        if (text[index] !== '"') fail('unsupported_schema', 'json_invalid');
        index += 1;
        let out = '';
        while (index < length) {
            const ch = text[index];
            if (ch === undefined) break;
            if (ch === '"') {
                index += 1;
                return out;
            }
            if (ch === '\\') {
                index += 1;
                const esc = text[index];
                if (esc === undefined) fail('unsupported_schema', 'json_invalid');
                if (esc === 'u') {
                    const hex = text.slice(index + 1, index + 5);
                    if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('unsupported_schema', 'json_invalid');
                    out += String.fromCharCode(Number.parseInt(hex, 16));
                    index += 5;
                    continue;
                }
                const map: Record<string, string> = {
                    '"': '"',
                    '\\': '\\',
                    '/': '/',
                    b: '\b',
                    f: '\f',
                    n: '\n',
                    r: '\r',
                    t: '\t',
                };
                if (!(esc in map)) fail('unsupported_schema', 'json_invalid');
                out += map[esc];
                index += 1;
                continue;
            }
            if (ch < ' ') fail('unsupported_schema', 'json_invalid');
            out += ch;
            index += 1;
        }
        fail('unsupported_schema', 'json_invalid');
    };

    const parseNumber = () => {
        const start = index;
        if (text[index] === '-') index += 1;
        if (text[index] === '0') index += 1;
        else if (text[index] !== undefined && text[index]! >= '1' && text[index]! <= '9') {
            while (text[index] !== undefined && text[index]! >= '0' && text[index]! <= '9') index += 1;
        } else fail('unsupported_schema', 'json_invalid');
        if (text[index] === '.') {
            index += 1;
            if (text[index] === undefined || text[index]! < '0' || text[index]! > '9') {
                fail('unsupported_schema', 'json_invalid');
            }
            while (text[index] !== undefined && text[index]! >= '0' && text[index]! <= '9') index += 1;
        }
        if (text[index] === 'e' || text[index] === 'E') {
            index += 1;
            if (text[index] === '+' || text[index] === '-') index += 1;
            if (text[index] === undefined || text[index]! < '0' || text[index]! > '9') {
                fail('unsupported_schema', 'json_invalid');
            }
            while (text[index] !== undefined && text[index]! >= '0' && text[index]! <= '9') index += 1;
        }
        if (index === start) fail('unsupported_schema', 'json_invalid');
    };

    const parseValue = () => {
        skipWs();
        const ch = text[index];
        if (ch === '{') {
            parseObject();
            return;
        }
        if (ch === '[') {
            parseArray();
            return;
        }
        if (ch === '"') {
            parseString();
            return;
        }
        if (text.startsWith('true', index)) {
            index += 4;
            return;
        }
        if (text.startsWith('false', index)) {
            index += 5;
            return;
        }
        if (text.startsWith('null', index)) {
            index += 4;
            return;
        }
        parseNumber();
    };

    const parseObject = () => {
        index += 1;
        const keys = new Set<string>();
        skipWs();
        if (text[index] === '}') {
            index += 1;
            return;
        }
        for (;;) {
            skipWs();
            const key = parseString();
            if (keys.has(key)) fail('unsupported_schema', 'duplicate_key');
            keys.add(key);
            skipWs();
            if (text[index] !== ':') fail('unsupported_schema', 'json_invalid');
            index += 1;
            parseValue();
            skipWs();
            if (text[index] === ',') {
                index += 1;
                continue;
            }
            if (text[index] === '}') {
                index += 1;
                return;
            }
            fail('unsupported_schema', 'json_invalid');
        }
    };

    const parseArray = () => {
        index += 1;
        skipWs();
        if (text[index] === ']') {
            index += 1;
            return;
        }
        for (;;) {
            parseValue();
            skipWs();
            if (text[index] === ',') {
                index += 1;
                continue;
            }
            if (text[index] === ']') {
                index += 1;
                return;
            }
            fail('unsupported_schema', 'json_invalid');
        }
    };

    if (text.charCodeAt(0) === 0xfeff) fail('unsupported_schema', 'json_invalid');
    parseValue();
    skipWs();
    if (index !== length) fail('unsupported_schema', 'json_invalid');
}

export function isConsumedEntityKind(kind: string): kind is ConsumedEntityKind {
    return CONSUMED_SET.has(kind);
}

export function isIgnoredEntityKind(kind: string): kind is IgnoredEntityKind {
    return IGNORED_SET.has(kind);
}

export function parseConsumedEntity(value: unknown): ClassSigninParsedEntity {
    if (!isRecord(value) || typeof value.kind !== 'string' || !isConsumedEntityKind(value.kind)) {
        fail('unsupported_schema', 'kind_invalid');
    }
    assertExactKeys(value, CONSUMED_KIND_KEYS[value.kind], 'entity_keys');
    assertNoSecretFields(value);
    const id = parseUuid(value.id);
    const schoolId = parseUuid(value.schoolId);
    const revision = parseRevision(value.revision);
    const updatedAt = parseIsoTime(value.updatedAt);
    const base = { id, schoolId, revision, updatedAt };

    switch (value.kind) {
        case 'student': {
            if (typeof value.state !== 'string' || !ACCOUNT_STATES.has(value.state as AccountState)) {
                fail('unsupported_schema', 'status_unmapped');
            }
            return {
                ...base,
                kind: 'student',
                externalUserId: value.externalUserId === null ? null : parseUuid(value.externalUserId),
                studentNumber: parseRequiredText(value.studentNumber),
                realName: parseRequiredText(value.realName),
                departmentName: parseNullableText(value.departmentName),
                className: parseNullableText(value.className),
                grade: parseNullableText(value.grade),
                state: value.state as AccountState,
            };
        }
        case 'group':
            return {
                ...base,
                kind: 'group',
                name: parseRequiredText(value.name),
                ownerTeacherId: parseUuid(value.ownerTeacherId),
                managerTeacherIds: parseIdList(value.managerTeacherIds),
                studentIds: parseIdList(value.studentIds),
                archived: parseBoolean(value.archived),
            };
        case 'course':
            return {
                ...base,
                kind: 'course',
                name: parseRequiredText(value.name),
                semester: parseRequiredText(value.semester),
                teacherIds: parseIdList(value.teacherIds),
                archived: parseBoolean(value.archived),
            };
        case 'roster':
            if (parseUuid(value.courseId) !== id) fail('unsupported_schema', 'roster_id_mismatch');
            return {
                ...base,
                kind: 'roster',
                courseId: id,
                studentIds: parseIdList(value.studentIds),
            };
    }
}

export function parseScope(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0) fail('scope_mismatch', 'scope_empty');
    const ids = value.map((item) => parseUuid(item));
    const sorted = [...new Set(ids)].sort();
    if (sorted.length !== ids.length || sorted.some((id, idx) => id !== ids[idx])) {
        fail('scope_mismatch', 'scope_unsorted');
    }
    return ids;
}

export function parseManifest(value: unknown): ClassSigninSnapshotManifest {
    if (!isRecord(value)) fail('unsupported_schema', 'manifest_keys');
    assertExactKeys(
        value,
        [
            'counts',
            'createdAt',
            'epoch',
            'expiresAt',
            'pages',
            'resumeCursor',
            'schemaVersion',
            'scopeSchoolIds',
            'snapshotId',
            'sourceInstanceId',
        ],
        'manifest_keys',
    );
    if (value.schemaVersion !== SCHEMA_VERSION) fail('unsupported_schema', 'schema_version');
    if (!Array.isArray(value.pages)) fail('unsupported_schema', 'manifest_pages');
    const pages: ClassSigninSnapshotPageRef[] = value.pages.map((raw, expectedIndex) => {
        if (!isRecord(raw)) fail('unsupported_schema', 'page_ref_keys');
        assertExactKeys(raw, ['count', 'index', 'sha256'], 'page_ref_keys');
        if (typeof raw.index !== 'number' || !Number.isInteger(raw.index) || raw.index !== expectedIndex) {
            fail('invalid_cursor', 'page_index');
        }
        if (typeof raw.count !== 'number' || !Number.isInteger(raw.count) || raw.count < 0) {
            fail('unsupported_schema', 'page_count');
        }
        if (typeof raw.sha256 !== 'string' || !SHA256_RE.test(raw.sha256)) {
            fail('unsupported_schema', 'page_hash');
        }
        return { index: raw.index, sha256: raw.sha256, count: raw.count };
    });
    if (!isRecord(value.counts)) fail('unsupported_schema', 'counts_invalid');
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(value.counts)) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
            fail('unsupported_schema', 'counts_invalid');
        }
        counts[k] = v;
    }
    if (typeof value.resumeCursor !== 'string') fail('invalid_cursor', 'cursor_invalid');
    return {
        schemaVersion: 1,
        sourceInstanceId: parseUuid(value.sourceInstanceId),
        epoch: parseUuid(value.epoch),
        snapshotId: parseUuid(value.snapshotId),
        scopeSchoolIds: parseScope(value.scopeSchoolIds),
        createdAt: parseIsoTime(value.createdAt),
        expiresAt: parseIsoTime(value.expiresAt),
        resumeCursor: value.resumeCursor,
        pages,
        counts,
    };
}

export interface ParsedSnapshotPage {
    entities: Array<{ entity: ClassSigninParsedEntity; payloadHash: string }>;
    countsByKind: Record<string, number>;
    ignoredCount: number;
}

export function parseSnapshotPage(rawBody: string, pageRef: ClassSigninSnapshotPageRef): ParsedSnapshotPage {
    assertByteLimit(rawBody);
    if (sha256Hex(rawBody) !== pageRef.sha256) {
        fail('invalid_cursor', 'snapshot_page_hash_mismatch');
    }
    const parsed = parseExactJson(rawBody);
    if (!Array.isArray(parsed)) fail('unsupported_schema', 'page_body');
    if (parsed.length !== pageRef.count) fail('unsupported_schema', 'page_count');

    const entities: Array<{ entity: ClassSigninParsedEntity; payloadHash: string }> = [];
    const countsByKind: Record<string, number> = {};
    let ignoredCount = 0;

    for (const item of parsed) {
        if (!isRecord(item) || typeof item.kind !== 'string') {
            fail('unsupported_schema', 'kind_invalid');
        }
        countsByKind[item.kind] = (countsByKind[item.kind] || 0) + 1;
        if (isConsumedEntityKind(item.kind)) {
            const entity = parseConsumedEntity(item);
            entities.push({ entity, payloadHash: payloadHash(entity) });
        } else if (isIgnoredEntityKind(item.kind)) {
            ignoredCount += 1;
        } else {
            fail('unsupported_schema', 'kind_invalid');
        }
    }

    return { entities, countsByKind, ignoredCount };
}

export function parseChange(value: unknown): ClassSigninChange {
    if (!isRecord(value) || (value.op !== 'upsert' && value.op !== 'archive')) {
        fail('unsupported_schema', 'change_op_invalid');
    }
    if (value.op === 'upsert') {
        assertExactKeys(value, ['entity', 'op'], 'change_keys');
        if (!isRecord(value.entity) || typeof value.entity.kind !== 'string') {
            fail('unsupported_schema', 'kind_invalid');
        }
        if (isIgnoredEntityKind(value.entity.kind)) {
            return { op: 'ignored', kind: value.entity.kind, rawOp: 'upsert' };
        }
        if (!isConsumedEntityKind(value.entity.kind)) {
            fail('unsupported_schema', 'kind_invalid');
        }
        const entity = parseConsumedEntity(value.entity);
        return {
            op: 'upsert',
            kind: entity.kind,
            entity,
            payloadHash: payloadHash(entity),
        };
    }

    assertExactKeys(value, ['id', 'kind', 'op', 'revision', 'schoolId', 'updatedAt'], 'change_keys');
    if (typeof value.kind !== 'string') fail('unsupported_schema', 'kind_invalid');
    if (isIgnoredEntityKind(value.kind)) {
        return { op: 'ignored', kind: value.kind, rawOp: 'archive' };
    }
    if (!isConsumedEntityKind(value.kind)) {
        fail('unsupported_schema', 'kind_invalid');
    }
    const id = parseUuid(value.id);
    const schoolId = parseUuid(value.schoolId);
    const revision = parseRevision(value.revision);
    const updatedAt = parseIsoTime(value.updatedAt);
    return {
        op: 'archive',
        kind: value.kind,
        id,
        schoolId,
        revision,
        updatedAt,
        payloadHash: payloadHash({ id, kind: value.kind, revision, schoolId, updatedAt }),
    };
}

export function parseFeedPage(value: unknown): ClassSigninFeedPage {
    if (!isRecord(value)) fail('unsupported_schema', 'feed_keys');
    assertExactKeys(
        value,
        ['changes', 'epoch', 'hasMore', 'highWatermark', 'nextCursor', 'previousCursor', 'schemaVersion', 'sourceInstanceId'],
        'feed_keys',
    );
    if (value.schemaVersion !== SCHEMA_VERSION) fail('unsupported_schema', 'schema_version');
    if (!Array.isArray(value.changes)) fail('unsupported_schema', 'feed_changes');
    if (typeof value.previousCursor !== 'string' || typeof value.nextCursor !== 'string') {
        fail('invalid_cursor', 'cursor_invalid');
    }
    if (typeof value.highWatermark !== 'string') fail('invalid_cursor', 'cursor_invalid');
    return {
        schemaVersion: 1,
        sourceInstanceId: parseUuid(value.sourceInstanceId),
        epoch: parseUuid(value.epoch),
        previousCursor: value.previousCursor,
        nextCursor: value.nextCursor,
        highWatermark: value.highWatermark,
        changes: value.changes.map((c) => parseChange(c)),
        hasMore: parseBoolean(value.hasMore),
    };
}

export function parseSyncErrorResponse(value: unknown): { code: SyncErrorCode; requestId: string; retryable: boolean } | null {
    if (!isRecord(value) || !isRecord(value.error)) return null;
    const { code, requestId, retryable } = value.error;
    if (typeof code !== 'string' || typeof requestId !== 'string' || typeof retryable !== 'boolean') {
        return null;
    }
    return { code: code as SyncErrorCode, requestId, retryable };
}

export function parseOjGroupPushResponse(value: unknown): ClassSigninOjGroupPushResponse {
    if (!isRecord(value)) fail('unsupported_schema', 'push_response_invalid');
    const groupId: string | null =
        value.groupId === null
            ? null
            : typeof value.groupId === 'string'
              ? value.groupId
              : fail('unsupported_schema', 'push_response_group_id');
    if (typeof value.externalGroupId !== 'string') fail('unsupported_schema', 'push_response_external_group_id');
    if (typeof value.revision !== 'number' || !Number.isInteger(value.revision) || value.revision < 0) {
        fail('unsupported_schema', 'push_response_revision');
    }
    if (typeof value.stale !== 'boolean' || typeof value.archived !== 'boolean') {
        fail('unsupported_schema', 'push_response_flags');
    }
    if (typeof value.appliedCount !== 'number' || !Number.isInteger(value.appliedCount) || value.appliedCount < 0) {
        fail('unsupported_schema', 'push_response_applied_count');
    }
    if (!Array.isArray(value.unresolvedStudentIds) || value.unresolvedStudentIds.some((id) => typeof id !== 'string')) {
        fail('unsupported_schema', 'push_response_unresolved');
    }
    return {
        groupId,
        externalGroupId: value.externalGroupId,
        revision: value.revision,
        stale: value.stale,
        archived: value.archived,
        appliedCount: value.appliedCount,
        unresolvedStudentIds: value.unresolvedStudentIds as string[],
    };
}
