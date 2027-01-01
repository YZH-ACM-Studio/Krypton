import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
    canGrantTeachShareCodeCapabilities,
    canManageTeachShareCodeMode,
    detectTeachCollaboratorPreset,
    effectiveProblemKind,
    isRecord,
    isTeachCollaboratorCapability,
    legacyRuleCreateKind,
    mergeTeachCollaboratorCapabilities,
    normalizeSetTitle,
    normalizeTeachShareCode,
    parseTeachShareCodeCollabConfig,
    parseTeachShareCodeMaxUses,
    parseTeachShareCodeMode,
    storedSetConfigOrNull,
    TEACH_COLLABORATOR_CAPABILITIES,
    TEACH_SHARE_CODE_PREFIX,
    teachPath,
    teachShareCodeHintFromDigest,
    teachTypeOfContestRule,
    type ProblemKind,
    type SetPurpose,
    type TeachCollaboratorCapability,
    type TeachCollaboratorPreset,
    type TeachShareCodeActorCapabilities,
    type TeachShareCodeCollabConfig,
    type TeachShareCodeMode,
    type TeachShareCodeStatus,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { type Collection, ObjectId } from 'mongodb';
import type { Context } from '../context';
import {
    ContestNotFoundError,
    localizeError,
    localizedErrorText,
    NotFoundError,
    PermissionError,
    TrainingNotFoundError,
    ValidationError,
} from '../error';
import type { Tdoc, TrainingDoc, TrainingNode } from '../interface';
import { withCodeGate } from '../lib/code-gate';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import { rejectSetConfigError } from '../lib/set-config-error';
import { copiedHintOverrides } from '../lib/set-hint-overrides';
import { loadLiveProblemRawMaxMap } from '../lib/set-points-sync';
import {
    copiedDraftUpdate,
    isExcludedPointEntry,
    sanitizeCopiedSetDraw,
    sanitizeCopiedSetPoints,
    selectCopiedDraftFields,
} from '../lib/set-publication';
import {
    canCreateTeachType,
    loadTeachContainer,
    resolveTeachCapabilities,
    type TeachActor,
    type TeachDoc,
} from '../lib/teach-access';
import { isProblemReadyForCopy, loadUsableDocIds } from '../lib/teach-copy';
import { isProblemSetKind } from '../lib/training-kind';
import { PERM, PRIV } from './builtin';
import * as contest from './contest';
import * as document from './document';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';
import type { ProblemDoc } from './problem';
import {
    assertProblemBankSelection,
    refreshProblemAcl,
    type ProblemAclUser,
} from './problem-access';
import * as problemShareGrant from './problem-share-grant';
import system from './system';
import * as teachCollaborator from './teach-collaborator';
import type { TeachCollaboratorDocType } from './teach-collaborator';
import { classifyShareCodeProblems } from './teach-share';
import * as training from './training';
import user from './user';

const logger = new Logger('teach-share-code');
const HMAC_SETTING = 'teach.shareCodeHmacKeys';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_BODY_LENGTH = 20; // 20 * 5 = 100 bits of entropy (>= 80 bits)
const MAX_NOTE_LENGTH = 200;
const DELETED_USER_NAME = '已删除的用户';
const DELETED_PROBLEM_TITLE = '（题目已删除）';

export const SHARE_CODE_INVALID_MESSAGE = '分享码无效或已失效';

export interface TeachShareCodeDoc {
    _id: ObjectId;
    domainId: string;
    docType: TeachCollaboratorDocType;
    docId: ObjectId;
    mode: TeachShareCodeMode;
    keyVersion: number;
    digest: string;
    hint: string;
    sealedCode?: { version: 1; iv: string; tag: string; ciphertext: string };
    status: TeachShareCodeStatus;
    maxUses: number;
    usedCount: number;
    claimedByUids: number[];
    expiresAt: Date | null;
    note?: string;
    grantOwnHiddenPids?: number[];
    collabConfig?: TeachShareCodeCollabConfig;
    createdBy: number;
    createdAt: Date;
    revokedBy?: number;
    revokedAt?: Date;
}

export interface TeachShareCodeClaimDoc {
    _id: ObjectId;
    domainId: string;
    codeId: ObjectId;
    docType: TeachCollaboratorDocType;
    docId: ObjectId;
    mode: TeachShareCodeMode;
    claimedBy: number;
    claimedAt: Date;
    resultDocId?: ObjectId;
    grantedPids?: number[];
}

export interface HmacKeyRing {
    current: number;
    keys: Record<string, string>;
}

export type TeachShareCodeEffectiveStatus = 'active' | 'revoked' | 'expired' | 'exhausted';

export interface SerializedTeachShareCodeClaim {
    claimedBy: number;
    claimedByName: string;
    claimedAt: string;
    resultDocId?: string;
    grantedPids?: number[];
}

export interface SerializedTeachShareCode {
    _id: string;
    mode: TeachShareCodeMode;
    hint: string;
    status: TeachShareCodeStatus;
    effectiveStatus: TeachShareCodeEffectiveStatus;
    maxUses: number;
    usedCount: number;
    expiresAt: string | null;
    note: string;
    grantOwnHiddenPids: number[];
    collabConfig: TeachShareCodeCollabConfig | null;
    createdBy: number;
    createdByName: string;
    createdAt: string;
    revokedBy: number | null;
    revokedByName: string | null;
    revokedAt: string | null;
    canRevoke: boolean;
    canReveal: boolean;
    legacyDigestOnly: boolean;
    claims: SerializedTeachShareCodeClaim[];
}

export interface TeachShareCodesListResponse {
    type: TeachType;
    id: string;
    title: string;
    canGenerateCopy: boolean;
    canGenerateCollaborate: boolean;
    grantableCapabilities: TeachCollaboratorCapability[];
    canGrantSyncProblemVerify: boolean;
    ownGrantableHiddenProblems: Array<{ docId: number; pid: string; title: string }>;
    unshareableHiddenProblems: Array<{
        docId: number;
        pid: string;
        title: string;
        reason: 'managed' | 'other_owner' | 'archived';
        ownerName: string;
    }>;
    codes: SerializedTeachShareCode[];
}

export interface TeachShareCodeCreateInput {
    domainId: string;
    actor: TeachActor;
    type: TeachType;
    id: ObjectId;
    mode: unknown;
    maxUses: unknown;
    expiresAt?: unknown;
    note?: unknown;
    grantOwnHidden?: unknown;
    grantOwnHiddenPids?: unknown;
    expectedOwnDocIds?: unknown;
    collabConfig?: unknown;
}

export interface TeachShareCodeCreateResult {
    code: string;
    sharePath: string;
    item: SerializedTeachShareCode;
    audit: {
        codeId: string;
        hint: string;
        mode: TeachShareCodeMode;
        docType: TeachCollaboratorDocType;
        docId: string;
        maxUses: number;
        expiresAt: string | null;
        grantOwnHiddenPids: number[];
        collabConfig: TeachShareCodeCollabConfig | null;
    };
}

export interface TeachShareCodeCopyPreviewProblem {
    docId: number;
    pid: string;
    title: string;
    kind: ProblemKind;
    hidden: boolean;
    willGrant: boolean;
    unusable: boolean;
}

export type TeachShareCodePreviewResponse =
    | {
          mode: 'copy';
          hint: string;
          type: TeachType;
          rule: string;
          setPurpose: SetPurpose | null;
          title: string;
          ownerName: string;
          createdByName: string;
          note: string;
          expiresAt: string | null;
          remainingUses: number;
          alreadyClaimed: boolean;
          canCreate: boolean;
          problemCount: number;
          problems: TeachShareCodeCopyPreviewProblem[];
          willGrantHiddenPids: number[];
          unusablePids: number[];
      }
    | {
          mode: 'collaborate';
          hint: string;
          type: TeachType;
          rule: string;
          setPurpose: SetPurpose | null;
          title: string;
          ownerName: string;
          createdByName: string;
          note: string;
          expiresAt: string | null;
          remainingUses: number;
          alreadyClaimed: boolean;
          isOwner: boolean;
          isExistingCollaborator: boolean;
          existingCapabilities: TeachCollaboratorCapability[];
          collabConfig: TeachShareCodeCollabConfig;
          resultingPreset: TeachCollaboratorPreset;
          resultingCapabilities: TeachCollaboratorCapability[];
          resultingSyncProblemVerify: boolean;
      };

export type TeachShareCodeClaimResponse =
    | {
          ok: true;
          mode: 'copy';
          type: TeachType;
          id: string;
          title: string;
          redirectUrl: string;
          grantedPids: number[];
          skippedPids: number[];
          audit: {
              codeId: string;
              hint: string;
              mode: 'copy';
              docType: TeachCollaboratorDocType;
              docId: string;
              resultDocId: string;
              grantedPids: number[];
          };
      }
    | {
          ok: true;
          mode: 'collaborate';
          type: TeachType;
          id: string;
          title: string;
          redirectUrl: string;
          preset: TeachCollaboratorPreset;
          capabilities: TeachCollaboratorCapability[];
          syncProblemVerify: boolean;
          upgraded: boolean;
          audit: {
              codeId: string;
              hint: string;
              mode: 'collaborate';
              docType: TeachCollaboratorDocType;
              docId: string;
              preset: TeachCollaboratorPreset;
              capabilities: TeachCollaboratorCapability[];
              syncProblemVerify: boolean;
          };
      };

type CodeCollection = Collection<TeachShareCodeDoc>;
type ClaimCollection = Collection<TeachShareCodeClaimDoc>;

interface BoundShareCodeDb {
    collection(name: 'teach.shareCodes'): CodeCollection;
    collection(name: 'teach.shareCodeClaims'): ClaimCollection;
}

let overrideCodesColl: CodeCollection | null = null;
let overrideClaimsColl: ClaimCollection | null = null;
let overrideHmacKeys: (() => Promise<HmacKeyRing>) | null = null;
let overrideNow: (() => Date) | null = null;
let overrideRandomCode: (() => string) | null = null;
let boundDb: BoundShareCodeDb | null = null;

export function setTeachShareCodeTestOverrides(overrides: {
    codes?: CodeCollection | null;
    claims?: ClaimCollection | null;
    hmacKeys?: (() => Promise<HmacKeyRing>) | null;
    now?: (() => Date) | null;
    randomCode?: (() => string) | null;
} | null): void {
    if (!overrides) {
        overrideCodesColl = null;
        overrideClaimsColl = null;
        overrideHmacKeys = null;
        overrideNow = null;
        overrideRandomCode = null;
        return;
    }
    if ('codes' in overrides) overrideCodesColl = overrides.codes ?? null;
    if ('claims' in overrides) overrideClaimsColl = overrides.claims ?? null;
    if ('hmacKeys' in overrides) overrideHmacKeys = overrides.hmacKeys ?? null;
    if ('now' in overrides) overrideNow = overrides.now ?? null;
    if ('randomCode' in overrides) overrideRandomCode = overrides.randomCode ?? null;
}

function nowDate(): Date {
    return overrideNow ? overrideNow() : new Date();
}

function getRuntimeDb(): BoundShareCodeDb | null {
    if (boundDb) return boundDb;
    const globalApp = (globalThis as {
        app?: {
            get?: (name: string) => { collection?: (collName: string) => unknown } | undefined;
        };
    }).app;
    const dbService = globalApp?.get?.('db');
    if (dbService && typeof dbService.collection === 'function') {
        return dbService as unknown as BoundShareCodeDb;
    }
    return null;
}

export function requireCodesColl(): CodeCollection {
    if (overrideCodesColl) return overrideCodesColl;
    const dbService = getRuntimeDb();
    if (!dbService) throw new Error('teach.shareCodes collection is unavailable because db service is not booted');
    return dbService.collection('teach.shareCodes');
}

export function requireClaimsColl(): ClaimCollection {
    if (overrideClaimsColl) return overrideClaimsColl;
    const dbService = getRuntimeDb();
    if (!dbService) throw new Error('teach.shareCodeClaims collection is unavailable because db service is not booted');
    return dbService.collection('teach.shareCodeClaims');
}

function getOptionalCodesColl(): CodeCollection | null {
    if (overrideCodesColl) return overrideCodesColl;
    const dbService = getRuntimeDb();
    if (!dbService) return null;
    try {
        return dbService.collection('teach.shareCodes');
    } catch (error) {
        if (error instanceof ReferenceError) return null;
        throw error;
    }
}

function getOptionalClaimsColl(): ClaimCollection | null {
    if (overrideClaimsColl) return overrideClaimsColl;
    const dbService = getRuntimeDb();
    if (!dbService) return null;
    try {
        return dbService.collection('teach.shareCodeClaims');
    } catch (error) {
        if (error instanceof ReferenceError) return null;
        throw error;
    }
}

export async function ensureIndexes(): Promise<void> {
    const codes = requireCodesColl();
    const claims = requireClaimsColl();
    await Promise.all([
        codes.createIndex(
            { domainId: 1, digest: 1 },
            { unique: true, name: 'teach_share_code_domain_digest_unique' },
        ),
        codes.createIndex(
            { domainId: 1, docType: 1, docId: 1, createdAt: -1 },
            { name: 'teach_share_code_domain_doc_created' },
        ),
        codes.createIndex(
            { domainId: 1, status: 1, expiresAt: 1 },
            { name: 'teach_share_code_domain_status_expires' },
        ),
        claims.createIndex(
            { domainId: 1, codeId: 1, claimedAt: -1 },
            { name: 'teach_share_code_claim_domain_code_claimed' },
        ),
    ]);
}

async function loadHmacKeys(): Promise<HmacKeyRing> {
    if (overrideHmacKeys) return overrideHmacKeys();
    const stored: unknown = system.get(HMAC_SETTING);
    if (stored !== undefined) return validateKeyRing(stored);
    // Two teachers creating the first codes concurrently must use the same key.
    return withCodeGate(HMAC_SETTING, async () => {
        const existing: unknown = system.get(HMAC_SETTING);
        if (existing !== undefined) return validateKeyRing(existing);
        if (await requireCodesColl().findOne({})) {
            throw new Error('Teach share code key ring missing while codes already exist');
        }
        const generated: HmacKeyRing = {
            current: 1,
            keys: { 1: randomBytes(32).toString('hex') },
        };
        await system.set(HMAC_SETTING, generated);
        logger.info('Teach share code HMAC key created version=1 stage=hmac result=generated');
        return generated;
    });
}

function validateKeyRing(value: unknown): HmacKeyRing {
    if (!isRecord(value) || !positiveId(value.current) || !isRecord(value.keys)
        || !Object.hasOwn(value.keys, String(value.current))
        || !Object.values(value.keys).every((key) => typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key))) {
        throw new Error('Invalid teach share code key ring');
    }
    return { current: value.current, keys: value.keys as Record<string, string> };
}

// Use a dedicated per-record encryption key, separate from the lookup HMAC.
function sealParameters(record: TeachShareCodeDoc, keyHex: string) {
    const key = hkdfSync('sha256', Buffer.from(keyHex, 'hex'), record._id.toHexString(), 'teach.share-code.reveal.v1', 32);
    const aad = Buffer.from(JSON.stringify([
        record.domainId, record.docType, record.docId.toHexString(), record.mode,
        record.createdBy, record.keyVersion, record.digest,
    ]));
    return { key: Buffer.from(key), aad };
}

function sealShareCode(record: TeachShareCodeDoc, keyHex: string, code: string): NonNullable<TeachShareCodeDoc['sealedCode']> {
    const { key, aad } = sealParameters(record, keyHex);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
    return { version: 1, iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex') };
}

function unsealShareCode(record: TeachShareCodeDoc, keys: HmacKeyRing): string {
    const sealed = record.sealedCode;
    const keyHex = keys.keys[String(record.keyVersion)];
    if (!keyHex || sealed?.version !== 1 || !/^[0-9a-f]{24}$/.test(sealed.iv)
        || !/^[0-9a-f]{32}$/.test(sealed.tag) || !/^(?:[0-9a-f]{2})+$/.test(sealed.ciphertext)) {
        throw new Error(`Invalid sealed share code id=${record._id.toHexString()} keyVersion=${record.keyVersion}`);
    }
    const { key, aad } = sealParameters(record, keyHex);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'hex'), { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(sealed.tag, 'hex'));
    const code = Buffer.concat([decipher.update(sealed.ciphertext, 'hex'), decipher.final()]).toString('utf8');
    if (computeShareCodeDigest(keyHex, record.domainId, code) !== record.digest) {
        throw new Error(`Share code digest mismatch id=${record._id.toHexString()}`);
    }
    return code;
}

export function generatePlaintextShareCode(): string {
    if (overrideRandomCode) return normalizeTeachShareCode(overrideRandomCode());
    const bytes = randomBytes(CODE_BODY_LENGTH);
    let body = '';
    for (let index = 0; index < CODE_BODY_LENGTH; index += 1) {
        body += CODE_ALPHABET[bytes[index]! & 31]!;
    }
    return normalizeTeachShareCode(`${TEACH_SHARE_CODE_PREFIX}${body}`);
}

export function computeShareCodeDigest(keyHex: string, domainId: string, normalizedCode: string): string {
    return createHmac('sha256', Buffer.from(keyHex, 'hex'))
        .update(`${domainId}\0${normalizedCode}`, 'utf8')
        .digest('hex');
}

export function genericInvalidShareCodeError(): Error {
    return localizeError(new NotFoundError(), SHARE_CODE_INVALID_MESSAGE);
}

function actorShareCapabilitiesOf(access: Awaited<ReturnType<typeof resolveTeachCapabilities>>): TeachShareCodeActorCapabilities {
    return {
        isOwner: access.role === 'owner',
        isAdmin: access.role === 'admin',
        capabilities: [...access.capabilities],
    };
}

function canStillIssue(actor: TeachShareCodeActorCapabilities, code: TeachShareCodeDoc): boolean {
    if (!canManageTeachShareCodeMode(actor, code.mode)) return false;
    if (code.mode === 'copy') return true;
    const config = code.collabConfig;
    if (!config || !Array.isArray(config.capabilities) || !config.capabilities.every(isTeachCollaboratorCapability)) {
        return false;
    }
    return canGrantTeachShareCodeCapabilities(actor, config.capabilities)
        && (!config.syncProblemVerify || config.capabilities.includes('verify_set'));
}

async function assertCurrentIssuer(
    code: TeachShareCodeDoc,
    type: TeachType,
    doc: TeachDoc,
    stage: 'preview' | 'reveal' | 'claim' | 'grant',
): Promise<void> {
    const issuer = await user.getById(code.domainId, code.createdBy);
    // The HTTP domain gate only checked the current caller, who may be the recipient.
    const canViewDomain = issuer?.hasPerm(PERM.PERM_VIEW) || issuer?.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN);
    if (issuer && issuer._id === code.createdBy && issuer.hasPriv(PRIV.PRIV_USER_PROFILE) && canViewDomain) {
        const access = await resolveTeachCapabilities(code.domainId, issuer, type, doc);
        if (canStillIssue(actorShareCapabilitiesOf(access), code)) return;
    }
    logger.warn(
        'Teach share code denied domain=%s docId=%s codeId=%s creator=%d stage=%s reason=%s',
        code.domainId, code.docId.toHexString(), code._id.toHexString(), code.createdBy, stage,
        issuer && !canViewDomain ? 'issuer_domain' : 'issuer_access',
    );
    throw genericInvalidShareCodeError();
}

function positiveId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parsePositiveIdList(raw: unknown, field: string): number[] {
    if (!Array.isArray(raw)) {
        throw new ValidationError(field, null, localizedErrorText`题目列表参数无效。`);
    }
    const seen = new Set<number>();
    const ids: number[] = [];
    for (const item of raw) {
        if (!positiveId(item)) {
            throw new ValidationError(field, null, localizedErrorText`题目编号参数无效。`);
        }
        if (seen.has(item)) continue;
        seen.add(item);
        ids.push(item);
    }
    return ids.sort((left, right) => left - right);
}

function sameIdSet(left: readonly number[], right: readonly number[]): boolean {
    if (left.length !== right.length) return false;
    const a = [...left].sort((x, y) => x - y);
    const b = [...right].sort((x, y) => x - y);
    return a.every((value, index) => value === b[index]);
}

function parseOptionalExpiresAt(raw: unknown, now: Date): Date | null {
    if (raw === undefined || raw === null || raw === '') return null;
    let parsed: Date;
    if (raw instanceof Date) {
        parsed = raw;
    } else if (typeof raw === 'string') {
        parsed = new Date(raw);
    } else {
        throw new ValidationError('expiresAt', null, localizedErrorText`有效期格式无效。`);
    }
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= now.getTime()) {
        throw new ValidationError('expiresAt', null, localizedErrorText`有效期必须晚于当前时间。`);
    }
    return parsed;
}

function parseOptionalNote(raw: unknown): string {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') throw new ValidationError('note', null, localizedErrorText`备注必须为文本。`);
    return raw.trim().slice(0, MAX_NOTE_LENGTH);
}

function effectiveStatusOf(code: TeachShareCodeDoc, now: Date): TeachShareCodeEffectiveStatus {
    if (code.status === 'revoked') return 'revoked';
    if (code.expiresAt && code.expiresAt.getTime() <= now.getTime()) return 'expired';
    if (code.usedCount >= code.maxUses) return 'exhausted';
    return 'active';
}

function isCodeUsableNow(code: TeachShareCodeDoc | null | undefined, now: Date): code is TeachShareCodeDoc {
    if (!code || code.status !== 'active') return false;
    return effectiveStatusOf(code, now) === 'active';
}

async function resolveUserNames(domainId: string, uids: readonly number[]): Promise<Map<number, string>> {
    const unique = [...new Set(uids.filter((uid) => positiveId(uid)))];
    const map = new Map<number, string>();
    if (!unique.length) return map;
    const listed: unknown = await user.getList(domainId, unique);
    for (const uid of unique) {
        const row = isRecord(listed) ? listed[uid] : undefined;
        if (isRecord(row) && row._id === uid && typeof row.uname === 'string' && row.uname) {
            map.set(uid, row.uname);
        } else {
            map.set(uid, DELETED_USER_NAME);
        }
    }
    return map;
}

function serializeCodeRow(
    code: TeachShareCodeDoc,
    claims: readonly TeachShareCodeClaimDoc[],
    names: ReadonlyMap<number, string>,
    actorCaps: TeachShareCodeActorCapabilities,
    actorUid: number,
    now: Date,
): SerializedTeachShareCode {
    const canManageMode = canManageTeachShareCodeMode(actorCaps, code.mode);
    return {
        _id: code._id.toHexString(),
        mode: code.mode,
        hint: code.hint,
        status: code.status,
        effectiveStatus: effectiveStatusOf(code, now),
        maxUses: code.maxUses,
        usedCount: code.usedCount,
        expiresAt: code.expiresAt ? code.expiresAt.toISOString() : null,
        note: code.note || '',
        grantOwnHiddenPids: Array.isArray(code.grantOwnHiddenPids) ? [...code.grantOwnHiddenPids] : [],
        collabConfig: code.collabConfig
            ? {
                  preset: code.collabConfig.preset,
                  capabilities: [...code.collabConfig.capabilities],
                  syncProblemVerify: code.collabConfig.syncProblemVerify,
              }
            : null,
        createdBy: code.createdBy,
        createdByName: names.get(code.createdBy) ?? DELETED_USER_NAME,
        createdAt: code.createdAt.toISOString(),
        revokedBy: positiveId(code.revokedBy) ? code.revokedBy : null,
        revokedByName: positiveId(code.revokedBy) ? (names.get(code.revokedBy) ?? DELETED_USER_NAME) : null,
        revokedAt: code.revokedAt ? code.revokedAt.toISOString() : null,
        canRevoke: code.status === 'active' && canManageMode,
        canReveal: actorUid === code.createdBy && code.sealedCode !== undefined
            && isCodeUsableNow(code, now) && canStillIssue(actorCaps, code),
        legacyDigestOnly: code.sealedCode === undefined,
        claims: claims.map((claim) => ({
            claimedBy: claim.claimedBy,
            claimedByName: names.get(claim.claimedBy) ?? DELETED_USER_NAME,
            claimedAt: claim.claimedAt.toISOString(),
            ...(claim.resultDocId ? { resultDocId: claim.resultDocId.toHexString() } : {}),
            ...(Array.isArray(claim.grantedPids) ? { grantedPids: [...claim.grantedPids] } : {}),
        })),
    };
}

function teachTypeOfDoc(docType: TeachCollaboratorDocType, doc: TeachDoc): TeachType {
    if (docType === teachCollaborator.TEACH_COLLAB_DOC_TYPE_TRAINING) return 'practice';
    const rule = (doc as Tdoc).rule;
    try {
        return teachTypeOfContestRule(rule);
    } catch {
        throw genericInvalidShareCodeError();
    }
}

async function loadTargetContainerForCode(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
): Promise<{ type: TeachType; doc: TeachDoc }> {
    if (docType === teachCollaborator.TEACH_COLLAB_DOC_TYPE_TRAINING) {
        let doc: TrainingDoc;
        try {
            doc = await training.get(domainId, docId);
        } catch (error) {
            if (error instanceof TrainingNotFoundError || (error instanceof Error && error.name === 'TrainingNotFoundError')) {
                throw genericInvalidShareCodeError();
            }
            throw error;
        }
        if (!doc || !isProblemSetKind(doc.kind)) throw genericInvalidShareCodeError();
        return { type: 'practice', doc };
    }
    let doc: Tdoc;
    try {
        doc = await contest.get(domainId, docId);
    } catch (error) {
        if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
            throw genericInvalidShareCodeError();
        }
        throw error;
    }
    if (!doc) throw genericInvalidShareCodeError();
    const type = teachTypeOfDoc(docType, doc);
    if (doc.rule === 'contest' && storedSetConfigOrNull(doc)?.purpose !== 'contest') {
        throw genericInvalidShareCodeError();
    }
    return { type, doc };
}

async function findCodeByPlaintext(domainId: string, rawCode: unknown): Promise<TeachShareCodeDoc> {
    let normalized: string;
    try {
        normalized = normalizeTeachShareCode(rawCode);
    } catch {
        throw genericInvalidShareCodeError();
    }
    const keys = await loadHmacKeys();
    const codes = requireCodesColl();
    const versions = Object.keys(keys.keys).sort((a, b) => {
        if (Number(a) === keys.current) return -1;
        if (Number(b) === keys.current) return 1;
        return Number(b) - Number(a);
    });
    for (const version of versions) {
        const keyHex = keys.keys[version];
        if (typeof keyHex !== 'string' || !keyHex) continue;
        const digest = computeShareCodeDigest(keyHex, domainId, normalized);
        const found = await codes.findOne({ domainId, digest, keyVersion: Number(version) });
        if (found) return found;
    }
    throw genericInvalidShareCodeError();
}

function containerPidsOfDoc(type: TeachType, doc: TeachDoc): number[] {
    if (type === 'practice') {
        return training.getPids((doc as TrainingDoc).dag || []);
    }
    const pids = (doc as Tdoc).pids;
    if (!Array.isArray(pids)) return [];
    const seen = new Set<number>();
    const result: number[] = [];
    for (const pid of pids) {
        if (!positiveId(pid) || seen.has(pid)) continue;
        seen.add(pid);
        result.push(pid);
    }
    return result;
}

function canActorSelectShareGranted(actor: TeachActor & ProblemAclUser): boolean {
    return (
        actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || (actor.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) && actor.hasPerm(PERM.PERM_CREATE_PROBLEM))
    );
}

async function syncEffectiveContainerVerifiers(
    domainId: string,
    type: TeachType,
    doc: TeachDoc,
    id: ObjectId,
    actorUid: number,
    requestId: string,
): Promise<void> {
    const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
    const { activeUids, managedUids } = await teachCollaborator.listActiveSyncVerifyUids(domainId, docType, id);
    const managedSet = new Set(managedUids);
    const legacyVerifiers = type === 'practice' ? [] : Array.isArray((doc as Tdoc).verifiers) ? (doc as Tdoc).verifiers! : [];
    const effectiveUids = Array.from(
        new Set([...legacyVerifiers.filter((uid) => !managedSet.has(uid)), ...activeUids]),
    );
    const pids = containerPidsOfDoc(type, doc);
    await teachCollaborator.syncContainerProblemVerifiers(domainId, id, pids, effectiveUids, actorUid, requestId);
}

function defaultCopiedTitle(rawTitle: unknown, sourceTitle: string): string {
    if (rawTitle !== undefined && rawTitle !== null && rawTitle !== '') {
        try {
            return normalizeSetTitle(rawTitle);
        } catch {
            throw new ValidationError('title', null, localizedErrorText`标题需要 1 到 64 个字符。`);
        }
    }
    const trimmed = String(sourceTitle || '').trim();
    if (!trimmed) return '复制的题目集';
    return trimmed.slice(0, 64);
}

function sanitizePracticeDagForCopy(dag: readonly TrainingNode[], usable: ReadonlySet<number>): TrainingNode[] {
    return dag.map((node) => ({
        _id: node._id,
        title: node.title,
        requireNids: Array.isArray(node.requireNids) ? [...node.requireNids] : [],
        pids: Array.isArray(node.pids) ? node.pids.filter((pid) => positiveId(pid) && usable.has(pid)) : [],
    }));
}

function resultTeachTypeForCopiedContest(purpose: SetPurpose): TeachType {
    if (purpose === 'homework') return 'homework';
    return 'exam';
}

export async function listShareCodesForContainer(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
): Promise<TeachShareCodesListResponse> {
    const doc = await loadTeachContainer(domainId, type, id);
    const access = await resolveTeachCapabilities(domainId, actor, type, doc);
    const actorCaps = actorShareCapabilitiesOf(access);
    const canGenerateCopy = canManageTeachShareCodeMode(actorCaps, 'copy');
    const canGenerateCollaborate = canManageTeachShareCodeMode(actorCaps, 'collaborate');
    if (!canGenerateCopy && !canGenerateCollaborate) {
        throw localizeError(new PermissionError(), '你没有管理此题目集分享码的权限。');
    }

    const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
    const codesColl = requireCodesColl();
    const claimsColl = requireClaimsColl();
    const allCodes = await codesColl.find({ domainId, docType, docId: id }).sort({ createdAt: -1 }).toArray();
    const visibleCodes = canGenerateCollaborate
        ? allCodes
        : allCodes.filter((row) => row.mode !== 'collaborate');

    const visibleCodeIds = visibleCodes.map((row) => row._id);
    const claimRows = visibleCodeIds.length
        ? await claimsColl.find({ domainId, codeId: { $in: visibleCodeIds } }).sort({ claimedAt: -1 }).toArray()
        : [];

    const claimsByCode = new Map<string, TeachShareCodeClaimDoc[]>();
    for (const claim of claimRows) {
        const key = claim.codeId.toHexString();
        const list = claimsByCode.get(key) ?? [];
        list.push(claim);
        claimsByCode.set(key, list);
    }

    const classified = canGenerateCopy
        ? await classifyShareCodeProblems(domainId, actor, type, doc)
        : { pids: [], found: new Map(), ownGrantable: [], unshareable: [], missing: [] };

    const uidsToResolve = [
        ...visibleCodes.flatMap((row) => [row.createdBy, ...(positiveId(row.revokedBy) ? [row.revokedBy] : [])]),
        ...claimRows.map((row) => row.claimedBy),
        ...classified.unshareable.map((problem) => problem.owner),
    ];
    const names = await resolveUserNames(domainId, uidsToResolve);
    const now = nowDate();
    const isOwnerOrAdmin = access.role === 'owner' || access.role === 'admin';
    const grantableCapabilities: TeachCollaboratorCapability[] = isOwnerOrAdmin
        ? [...TEACH_COLLABORATOR_CAPABILITIES]
        : canGenerateCollaborate
            ? [...access.capabilities]
            : [];

    return {
        type,
        id: id.toHexString(),
        title: typeof doc.title === 'string' ? doc.title : '',
        canGenerateCopy,
        canGenerateCollaborate,
        grantableCapabilities,
        canGrantSyncProblemVerify: isOwnerOrAdmin || (canGenerateCollaborate && access.canVerify),
        ownGrantableHiddenProblems: classified.ownGrantable.map((problem) => ({
            docId: problem.docId,
            pid: problem.pid,
            title: problem.title,
        })),
        unshareableHiddenProblems: classified.unshareable.map((problem) => ({
            docId: problem.docId,
            pid: problem.pid,
            title: problem.title,
            reason: problem.reason,
            ownerName: names.get(problem.owner) ?? DELETED_USER_NAME,
        })),
        codes: visibleCodes.map((row) =>
            serializeCodeRow(row, claimsByCode.get(row._id.toHexString()) ?? [], names, actorCaps, actor._id, now),
        ),
    };
}

export async function createShareCode(input: TeachShareCodeCreateInput): Promise<TeachShareCodeCreateResult> {
    const doc = await loadTeachContainer(input.domainId, input.type, input.id);
    const access = await resolveTeachCapabilities(input.domainId, input.actor, input.type, doc);
    const actorCaps = actorShareCapabilitiesOf(access);

    let mode: TeachShareCodeMode;
    try {
        mode = parseTeachShareCodeMode(input.mode);
    } catch {
        throw new ValidationError('mode', null, localizedErrorText`分享码模式无效。`);
    }

    if (!canManageTeachShareCodeMode(actorCaps, mode)) {
        throw localizeError(
            new PermissionError(),
            mode === 'copy' ? '你没有生成复制分享码的权限。' : '你没有生成邀请协作分享码的权限。',
        );
    }

    let maxUses: number;
    try {
        maxUses = parseTeachShareCodeMaxUses(input.maxUses);
    } catch {
        throw new ValidationError('maxUses', null, localizedErrorText`可使用次数须为 1 到 1000 的整数。`);
    }

    const now = nowDate();
    const expiresAt = parseOptionalExpiresAt(input.expiresAt, now);
    const note = parseOptionalNote(input.note);

    let grantOwnHiddenPids: number[] | undefined;
    let collabConfig: TeachShareCodeCollabConfig | undefined;

    if (mode === 'copy') {
        const classified = await classifyShareCodeProblems(input.domainId, input.actor, input.type, doc);
        const ownGrantableIds = classified.ownGrantable.map((problem) => problem.docId).sort((a, b) => a - b);
        const ownGrantableSet = new Set(ownGrantableIds);

        const wantsGrantFlag = input.grantOwnHidden === true;
        const hasRequestedGrantPids =
            input.grantOwnHiddenPids !== undefined && input.grantOwnHiddenPids !== null;
        const requestedGrantPids = hasRequestedGrantPids
            ? parsePositiveIdList(input.grantOwnHiddenPids, 'grantOwnHiddenPids')
            : [];

        if (input.grantOwnHidden !== undefined && typeof input.grantOwnHidden !== 'boolean') {
            throw new ValidationError('grantOwnHidden', null, localizedErrorText`隐藏题授权开关参数无效。`);
        }
        if (input.grantOwnHidden === false && requestedGrantPids.length > 0) {
            throw new ValidationError('grantOwnHiddenPids', null, localizedErrorText`未开启隐藏题定向授权时不能指定授权题目。`);
        }

        if (wantsGrantFlag || requestedGrantPids.length > 0) {
            if (input.expectedOwnDocIds === undefined) {
                throw new ValidationError('expectedOwnDocIds', null, localizedErrorText`题目集里的隐藏题刚刚有变化，请重新确认后再生成分享码。`);
            }
            const expectedIds = parsePositiveIdList(input.expectedOwnDocIds, 'expectedOwnDocIds');
            if (!sameIdSet(expectedIds, ownGrantableIds)) {
                throw new ValidationError('expectedOwnDocIds', null, localizedErrorText`题目集里的隐藏题刚刚有变化，请重新确认后再生成分享码。`);
            }
            if (hasRequestedGrantPids) {
                for (const pid of requestedGrantPids) {
                    if (!ownGrantableSet.has(pid)) {
                        throw new ValidationError('grantOwnHiddenPids', null, localizedErrorText`只能定向授权本人名下的非托管隐藏题。`);
                    }
                }
                grantOwnHiddenPids = requestedGrantPids;
            } else {
                grantOwnHiddenPids = ownGrantableIds;
            }
        } else {
            grantOwnHiddenPids = [];
        }
    } else {
        try {
            collabConfig = parseTeachShareCodeCollabConfig(input.collabConfig);
        } catch {
            throw new ValidationError('collabConfig', null, localizedErrorText`协作分享码的权限配置无效。`);
        }
        if (collabConfig.syncProblemVerify && !collabConfig.capabilities.includes('verify_set')) {
            throw new ValidationError('collabConfig', null, localizedErrorText`同步授予赛内题目验题权需要同时勾选「题目集内验题试跑」。`);
        }
        if (!canGrantTeachShareCodeCapabilities(actorCaps, collabConfig.capabilities)) {
            throw localizeError(new PermissionError(), '只能配置自身持有的协作权限子集，不能通过分享码越权提权。');
        }
        if (access.role === 'collaborator' && collabConfig.syncProblemVerify && !access.canVerify) {
            throw localizeError(new PermissionError(), '你没有题目集验题能力，无法通过分享码同步授予赛内题目验题权。');
        }
    }

    const docType = teachCollaborator.teachCollaboratorDocTypeFor(input.type);
    const keys = await loadHmacKeys();
    const keyHex = keys.keys[String(keys.current)];
    if (typeof keyHex !== 'string' || !keyHex) {
        throw new Error(`teach share code HMAC key missing for version=${keys.current}`);
    }

    const codesColl = requireCodesColl();
    let insertedDoc: TeachShareCodeDoc | null = null;
    let plaintextCode = '';

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const candidate = generatePlaintextShareCode();
        const digest = computeShareCodeDigest(keyHex, input.domainId, candidate);
        const hint = teachShareCodeHintFromDigest(digest);
        const record: TeachShareCodeDoc = {
            _id: new ObjectId(),
            domainId: input.domainId,
            docType,
            docId: input.id,
            mode,
            keyVersion: keys.current,
            digest,
            hint,
            status: 'active',
            maxUses,
            usedCount: 0,
            claimedByUids: [],
            expiresAt,
            ...(note ? { note } : {}),
            ...(mode === 'copy' ? { grantOwnHiddenPids: grantOwnHiddenPids ?? [] } : {}),
            ...(mode === 'collaborate' && collabConfig ? { collabConfig } : {}),
            createdBy: input.actor._id,
            createdAt: now,
        };
        record.sealedCode = sealShareCode(record, keyHex, candidate);
        try {
            await codesColl.insertOne(record);
            insertedDoc = record;
            plaintextCode = candidate;
            break;
        } catch (error: unknown) {
            if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000 && !overrideRandomCode) {
                continue;
            }
            throw error;
        }
    }

    if (!insertedDoc) {
        throw new Error('teach share code generation failed due to repeated digest collisions');
    }

    logger.info(
        'Teach share code created domain=%s docType=%d docId=%s codeId=%s mode=%s hint=%s maxUses=%d actor=%d',
        input.domainId,
        docType,
        input.id.toHexString(),
        insertedDoc._id.toHexString(),
        mode,
        insertedDoc.hint,
        maxUses,
        input.actor._id,
    );

    const names = await resolveUserNames(input.domainId, [input.actor._id]);
    return {
        code: plaintextCode,
        sharePath: `/teach/share/${plaintextCode}`,
        item: serializeCodeRow(insertedDoc, [], names, actorCaps, input.actor._id, now),
        audit: {
            codeId: insertedDoc._id.toHexString(),
            hint: insertedDoc.hint,
            mode,
            docType,
            docId: input.id.toHexString(),
            maxUses,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
            grantOwnHiddenPids: insertedDoc.grantOwnHiddenPids ? [...insertedDoc.grantOwnHiddenPids] : [],
            collabConfig: insertedDoc.collabConfig ? { ...insertedDoc.collabConfig, capabilities: [...insertedDoc.collabConfig.capabilities] } : null,
        },
    };
}

export async function revealShareCode(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    codeId: ObjectId,
) {
    return withCodeGate(codeId, () => withContestEditBoundary(domainId, id, async () => {
        const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
        const record = await requireCodesColl().findOne({ _id: codeId, domainId, docType, docId: id, createdBy: actor._id });
        if (!isCodeUsableNow(record, nowDate()) || record.sealedCode === undefined) {
            throw genericInvalidShareCodeError();
        }
        const doc = await loadTeachContainer(domainId, type, id);
        const access = await resolveTeachCapabilities(domainId, actor, type, doc);
        if (!canStillIssue(actorShareCapabilitiesOf(access), record)) throw genericInvalidShareCodeError();
        const keys = await loadHmacKeys();
        await assertCurrentIssuer(record, type, doc, 'reveal');
        if (!isCodeUsableNow(record, nowDate())) throw genericInvalidShareCodeError();
        const code = unsealShareCode(record, keys);
        return {
            code,
            sharePath: `/teach/share/${code}`,
            audit: { codeId: codeId.toHexString(), mode: record.mode, docType, docId: id.toHexString() },
        };
    }, 'read'));
}

export async function revokeShareCode(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    codeId: ObjectId,
) {
    return withCodeGate(codeId, () => revokeShareCodeInGate(domainId, actor, type, id, codeId));
}

async function revokeShareCodeInGate(
    domainId: string,
    actor: TeachActor,
    type: TeachType,
    id: ObjectId,
    codeId: ObjectId,
): Promise<{
    item: SerializedTeachShareCode;
    audit: { codeId: string; hint: string; mode: TeachShareCodeMode; docType: TeachCollaboratorDocType; docId: string };
}> {
    const doc = await loadTeachContainer(domainId, type, id);
    const access = await resolveTeachCapabilities(domainId, actor, type, doc);
    const actorCaps = actorShareCapabilitiesOf(access);
    const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);

    const codesColl = requireCodesColl();
    const existing = await codesColl.findOne({ _id: codeId, domainId, docType, docId: id });
    if (!existing) throw localizeError(new NotFoundError(), '分享码不存在。');

    if (!canManageTeachShareCodeMode(actorCaps, existing.mode)) {
        throw localizeError(new PermissionError(), '你没有撤销该分享码的权限。');
    }

    const now = nowDate();
    let latest = existing;
    if (existing.status === 'active') {
        const updated = await codesColl.findOneAndUpdate(
            { _id: codeId, domainId, docType, docId: id, status: 'active' },
            { $set: { status: 'revoked', revokedBy: actor._id, revokedAt: now } },
            { returnDocument: 'after' },
        );
        latest = updated ?? (await codesColl.findOne({ _id: codeId, domainId, docType, docId: id })) ?? existing;
        logger.info(
            'Teach share code revoked domain=%s docType=%d docId=%s codeId=%s mode=%s hint=%s actor=%d',
            domainId,
            docType,
            id.toHexString(),
            codeId.toHexString(),
            latest.mode,
            latest.hint,
            actor._id,
        );
    }

    const claims = await requireClaimsColl().find({ domainId, codeId }).sort({ claimedAt: -1 }).toArray();
    const names = await resolveUserNames(domainId, [
        latest.createdBy,
        ...(positiveId(latest.revokedBy) ? [latest.revokedBy] : []),
        ...claims.map((claim) => claim.claimedBy),
    ]);
    return {
        item: serializeCodeRow(latest, claims, names, actorCaps, actor._id, now),
        audit: {
            codeId: latest._id.toHexString(),
            hint: latest.hint,
            mode: latest.mode,
            docType,
            docId: id.toHexString(),
        },
    };
}

function planSharedDraft(source: Tdoc) {
    try {
        const purpose = storedSetConfigOrNull(source)?.purpose ?? legacyRuleCreateKind(source.rule);
        return copiedDraftUpdate(source, purpose);
    } catch (error) {
        rejectSetConfigError('set', error);
    }
}

async function planCopyShareCodeProblems(
    domainId: string,
    actor: TeachActor & ProblemAclUser,
    type: TeachType,
    doc: TeachDoc,
    codeDoc: TeachShareCodeDoc,
): Promise<{
    pids: number[];
    problems: TeachShareCodeCopyPreviewProblem[];
    willGrantHiddenPids: number[];
    unusablePids: number[];
}> {
    const pids = containerPidsOfDoc(type, doc);
    const rows = pids.length
        ? await document.getMulti(domainId, document.TYPE_PROBLEM, { docId: { $in: pids } }).toArray()
        : [];
    const byId = new Map<number, ProblemDoc>();
    for (const raw of rows) {
        if (isRecord(raw) && positiveId(raw.docId)) {
            byId.set(raw.docId, raw as unknown as ProblemDoc);
        }
    }
    const currentlyUsable = await loadUsableDocIds(domainId, actor, pids);
    const grantSnapshot = new Set<number>(Array.isArray(codeDoc.grantOwnHiddenPids) ? codeDoc.grantOwnHiddenPids : []);
    const actorCanUseShareGrants = canActorSelectShareGranted(actor);
    const setPoints = type === 'practice' ? undefined : (doc as Tdoc).setPoints;

    const willGrantHiddenPids: number[] = [];
    const unusablePids: number[] = [];
    const problems: TeachShareCodeCopyPreviewProblem[] = [];

    for (const docId of pids) {
        const pdoc = byId.get(docId);
        const excluded = isExcludedPointEntry(setPoints, docId);
        const eligibleGrant =
            grantSnapshot.has(docId)
            && problemShareGrant.isEligibleForShareGrant(pdoc, domainId, codeDoc.createdBy, actor._id);
        const ready = pdoc != null && isProblemReadyForCopy(pdoc as unknown as Record<string, unknown>, actor._id);
        const notFenced = actor._aclFencedPids?.has(docId) !== true;
        const willGrant =
            actorCanUseShareGrants
            && !excluded
            && ready
            && notFenced
            && eligibleGrant
            && !currentlyUsable.has(docId);
        const usableAfterGrant =
            !excluded
            && ready
            && notFenced
            && (currentlyUsable.has(docId) || (eligibleGrant && actorCanUseShareGrants));

        if (willGrant) {
            willGrantHiddenPids.push(docId);
        }
        if (!usableAfterGrant) {
            unusablePids.push(docId);
        }

        let kind: ProblemKind = 'programming';
        if (pdoc) {
            try {
                kind = effectiveProblemKind(pdoc);
            } catch {
                kind = 'programming';
            }
        }
        problems.push({
            docId,
            pid: pdoc ? (typeof pdoc.pid === 'string' && pdoc.pid ? pdoc.pid : `P${docId}`) : '',
            title: pdoc && typeof pdoc.title === 'string' ? pdoc.title : DELETED_PROBLEM_TITLE,
            kind,
            hidden: pdoc ? pdoc.hidden === true : true,
            willGrant,
            unusable: !usableAfterGrant,
        });
    }

    return {
        pids,
        problems,
        willGrantHiddenPids,
        unusablePids,
    };
}

export async function previewShareCode(
    domainId: string,
    actor: TeachActor & ProblemAclUser,
    rawCode: unknown,
): Promise<TeachShareCodePreviewResponse> {
    const now = nowDate();
    const codeDoc = await findCodeByPlaintext(domainId, rawCode);
    if (!isCodeUsableNow(codeDoc, now)) {
        throw genericInvalidShareCodeError();
    }
    const { type, doc } = await loadTargetContainerForCode(domainId, codeDoc.docType, codeDoc.docId);
    await assertCurrentIssuer(codeDoc, type, doc, 'preview');
    const names = await resolveUserNames(domainId, [doc.owner, codeDoc.createdBy]);
    const ownerName = names.get(doc.owner) ?? DELETED_USER_NAME;
    const createdByName = names.get(codeDoc.createdBy) ?? DELETED_USER_NAME;
    const alreadyClaimed = Array.isArray(codeDoc.claimedByUids) && codeDoc.claimedByUids.includes(actor._id);
    const remainingUses = Math.max(0, codeDoc.maxUses - codeDoc.usedCount);
    const rule = type === 'practice' ? 'problem_set' : String((doc as Tdoc).rule || '');
    const setPurpose = type === 'practice'
        ? null
        : (storedSetConfigOrNull(doc as Tdoc)?.purpose ?? legacyRuleCreateKind(rule));

    if (codeDoc.mode === 'copy') {
        if (type !== 'practice') planSharedDraft(doc as Tdoc);
        const plan = await planCopyShareCodeProblems(domainId, actor, type, doc, codeDoc);

        return {
            mode: 'copy',
            hint: codeDoc.hint,
            type,
            rule,
            setPurpose,
            title: typeof doc.title === 'string' ? doc.title : '',
            ownerName,
            createdByName,
            note: codeDoc.note || '',
            expiresAt: codeDoc.expiresAt ? codeDoc.expiresAt.toISOString() : null,
            remainingUses,
            alreadyClaimed,
            canCreate: canCreateTeachType(actor, type) && (setPurpose !== 'contest' || canCreateTeachType(actor, 'acm')),
            problemCount: plan.pids.length,
            problems: plan.problems,
            willGrantHiddenPids: plan.willGrantHiddenPids,
            unusablePids: plan.unusablePids,
        };
    }

    if (!codeDoc.collabConfig) throw genericInvalidShareCodeError();
    const parsedConfig = parseTeachShareCodeCollabConfig(codeDoc.collabConfig);
    const existing = await teachCollaborator.getForUser(domainId, codeDoc.docType, codeDoc.docId, actor._id);
    const resultingCapabilities = existing
        ? mergeTeachCollaboratorCapabilities(existing.capabilities, parsedConfig.capabilities)
        : [...parsedConfig.capabilities];
    const resultingSyncProblemVerify = (existing?.syncProblemVerify === true) || parsedConfig.syncProblemVerify;
    const resultingPreset = detectTeachCollaboratorPreset(resultingCapabilities);

    return {
        mode: 'collaborate',
        hint: codeDoc.hint,
        type,
        rule,
        setPurpose,
        title: typeof doc.title === 'string' ? doc.title : '',
        ownerName,
        createdByName,
        note: codeDoc.note || '',
        expiresAt: codeDoc.expiresAt ? codeDoc.expiresAt.toISOString() : null,
        remainingUses,
        alreadyClaimed,
        isOwner: doc.owner === actor._id,
        isExistingCollaborator: existing !== null,
        existingCapabilities: existing ? [...existing.capabilities] : [],
        collabConfig: parsedConfig,
        resultingPreset,
        resultingCapabilities,
        resultingSyncProblemVerify,
    };
}

export async function claimShareCode(
    domainId: string,
    actor: TeachActor & ProblemAclUser,
    rawCode: unknown,
    options: { title?: unknown } = {},
): Promise<TeachShareCodeClaimResponse> {
    const initialCode = await findCodeByPlaintext(domainId, rawCode);

    // Serialize with direct collaborator edits as well as other uses of this code.
    return withCodeGate(initialCode._id, () => withContestEditBoundary(domainId, initialCode.docId, async (): Promise<TeachShareCodeClaimResponse> => {
        const codesColl = requireCodesColl();
        const current = await codesColl.findOne({
            _id: initialCode._id, domainId, docType: initialCode.docType, docId: initialCode.docId,
            mode: initialCode.mode, digest: initialCode.digest, keyVersion: initialCode.keyVersion,
        });
        if (!isCodeUsableNow(current, nowDate())) {
            throw genericInvalidShareCodeError();
        }
        if (Array.isArray(current.claimedByUids) && current.claimedByUids.includes(actor._id)) {
            throw genericInvalidShareCodeError();
        }

        const { type: targetType, doc } = await loadTargetContainerForCode(domainId, current.docType, current.docId);

        await assertCurrentIssuer(current, targetType, doc, 'claim');
        // Pre-decrement business gate checks so unauthorized callers never burn quota.
        let copiedTitle = '';
        let copied: ReturnType<typeof copiedDraftUpdate> | undefined;
        let collabConfig: TeachShareCodeCollabConfig | null = null;
        if (current.mode === 'copy') {
            if (!canCreateTeachType(actor, targetType)) {
                throw localizeError(new PermissionError(), '你没有创建此类型题目集的权限，无法复制。');
            }
            copiedTitle = defaultCopiedTitle(options.title, typeof doc.title === 'string' ? doc.title : '');
            if (targetType !== 'practice') {
                copied = planSharedDraft(doc as Tdoc);
                if (copied.setConfig.purpose === 'contest' && !canCreateTeachType(actor, 'acm')) {
                    throw localizeError(new PermissionError(), '你没有创建此类型题目集的权限，无法复制。');
                }
            }
        } else {
            if (doc.owner === actor._id) {
                throw new ValidationError('code', null, localizedErrorText`你是该题目集的所有者，无需通过协作分享码加入。`);
            }
            if (!current.collabConfig) throw genericInvalidShareCodeError();
            collabConfig = parseTeachShareCodeCollabConfig(current.collabConfig);
        }

        const now = nowDate();
        const claimed = await codesColl.findOneAndUpdate(
            {
                _id: current._id,
                domainId,
                status: 'active',
                usedCount: { $lt: current.maxUses },
                claimedByUids: { $nin: [actor._id] },
                $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
            },
            {
                $inc: { usedCount: 1 },
                $addToSet: { claimedByUids: actor._id },
            },
            { returnDocument: 'after' },
        );
        if (!claimed) {
            throw genericInvalidShareCodeError();
        }

        const assertGrant = async () => {
            const live = await loadTargetContainerForCode(domainId, current.docType, current.docId);
            if (live.type !== targetType || live.doc.owner !== doc.owner) throw genericInvalidShareCodeError();
            await assertCurrentIssuer(current, live.type, live.doc, 'grant');
            if (current.expiresAt && current.expiresAt <= nowDate()) throw genericInvalidShareCodeError();
        };
        try {
            if (current.mode === 'copy') {
                const copyPlan = await planCopyShareCodeProblems(domainId, actor, targetType, doc, current);
                let grantedPids: number[] = [];
                let skippedGrantPids: number[] = [];
                if (copyPlan.willGrantHiddenPids.length > 0) {
                    await assertGrant();
                    const grantResult = await problemShareGrant.grantProblemsFromShareCode({
                        domainId,
                        pids: copyPlan.willGrantHiddenPids,
                        granteeUid: actor._id,
                        expectedOwnerUid: current.createdBy,
                        sourceShareCodeId: current._id,
                        sourceSetDocType: current.docType,
                        sourceSetId: current.docId,
                        grantedBy: current.createdBy,
                        now,
                    });
                    grantedPids = grantResult.grantedPids;
                    skippedGrantPids = grantResult.skippedPids;
                    await refreshProblemAcl(actor, domainId);
                }

                let resultDocId: ObjectId;
                let resultType: TeachType;
                let skippedPids: number[];

                if (targetType === 'practice') {
                    const source = doc as TrainingDoc;
                    const allPids = training.getPids(source.dag || []);
                    const usable = await loadUsableDocIds(domainId, actor, allPids);
                    const sanitizedDag = sanitizePracticeDagForCopy(source.dag || [], usable);
                    const keptPids = training.getPids(sanitizedDag);
                    skippedPids = allPids.filter((pid) => !usable.has(pid));
                    if (keptPids.length > 0) {
                        await assertProblemBankSelection(domainId, keptPids, actor, []);
                    }
                    if (!copyPlan.willGrantHiddenPids.length) await assertGrant();
                    resultDocId = await training.add(
                        domainId,
                        copiedTitle,
                        typeof source.content === 'string' ? source.content : '',
                        actor._id,
                        sanitizedDag,
                        typeof source.description === 'string' ? source.description : '',
                        0,
                        {
                            kind: 'problem_set',
                            problemSetAudience: { public: false, groupIds: [] },
                            copiedFrom: {
                                type: 'practice',
                                id: current.docId,
                                title: source.title,
                                ownerUid: source.owner,
                                copiedBy: actor._id,
                                copiedAt: now,
                            },
                        },
                    );
                    resultType = 'practice';
                } else {
                    const source = doc as Tdoc;
                    if (!copied) throw new Error('share_copy_draft_missing');
                    const purpose = copied.setConfig.purpose;
                    const usable = await loadUsableDocIds(domainId, actor, copied.pids);
                    const unusable = new Set<number>(
                        copied.pids.filter((pid) => !usable.has(pid) || isExcludedPointEntry(source.setPoints, pid)),
                    );
                    skippedPids = copied.pids.filter((pid) => unusable.has(pid));
                    const fields = selectCopiedDraftFields({
                        pids: copied.pids,
                        score: copied.score,
                        unusable,
                        statement: typeof source.content === 'string' ? source.content : '',
                        sourceType: targetType,
                        sourceId: current.docId,
                        sourceTitle: source.title,
                        ownerUid: source.owner,
                        copiedBy: actor._id,
                        copiedAt: now,
                    });
                    if (fields.pids.length > 0) {
                        await assertProblemBankSelection(domainId, fields.pids, actor, []);
                    }
                    const liveRawMax = source.setPoints && fields.pids.length > 0
                        ? await loadLiveProblemRawMaxMap(domainId, fields.pids)
                        : undefined;
                    const cleanedSetPoints = sanitizeCopiedSetPoints(source.setPoints, fields.pids, liveRawMax);
                    const copiedHints = copiedHintOverrides(source, fields.pids);
                    if (!copyPlan.willGrantHiddenPids.length) await assertGrant();
                    resultDocId = await contest.addDraft(domainId, actor._id, purpose, copiedTitle);
                    await contest.edit(domainId, resultDocId, {
                        pids: fields.pids,
                        ...copiedHints,
                        setConfig: sanitizeCopiedSetDraw(copied.setConfig, fields.pids),
                        ...(cleanedSetPoints ? { setPoints: cleanedSetPoints } : {}),
                        ...(source.setTargetScore != null && (cleanedSetPoints !== undefined || !source.setPoints)
                            ? { setTargetScore: source.setTargetScore }
                            : {}),
                        content: fields.content,
                        copiedFrom: fields.copiedFrom as Tdoc['copiedFrom'],
                        ...(fields.score ? { score: fields.score } : {}),
                    });
                    resultType = resultTeachTypeForCopiedContest(purpose);
                }

                const claimDoc: TeachShareCodeClaimDoc = {
                    _id: new ObjectId(),
                    domainId,
                    codeId: current._id,
                    docType: current.docType,
                    docId: current.docId,
                    mode: 'copy',
                    claimedBy: actor._id,
                    claimedAt: now,
                    resultDocId,
                    grantedPids,
                };
                await requireClaimsColl().insertOne(claimDoc);

                logger.info(
                    'Teach share code claimed domain=%s mode=copy codeId=%s hint=%s uid=%d resultDocId=%s granted=%d skippedGrants=%d skippedPids=%d',
                    domainId,
                    current._id.toHexString(),
                    current.hint,
                    actor._id,
                    resultDocId.toHexString(),
                    grantedPids.length,
                    skippedGrantPids.length,
                    skippedPids.length,
                );

                return {
                    ok: true,
                    mode: 'copy',
                    type: resultType,
                    id: resultDocId.toHexString(),
                    title: copiedTitle,
                    redirectUrl: teachPath(resultType, resultDocId.toHexString()),
                    grantedPids,
                    skippedPids,
                    audit: {
                        codeId: current._id.toHexString(),
                        hint: current.hint,
                        mode: 'copy',
                        docType: current.docType,
                        docId: current.docId.toHexString(),
                        resultDocId: resultDocId.toHexString(),
                        grantedPids,
                    },
                };
            }

            // mode === 'collaborate'
            if (!collabConfig) throw genericInvalidShareCodeError();
            const existing = await teachCollaborator.getForUser(domainId, current.docType, current.docId, actor._id);
            const mergedCapabilities = existing
                ? mergeTeachCollaboratorCapabilities(existing.capabilities, collabConfig.capabilities)
                : [...collabConfig.capabilities];
            const mergedSyncProblemVerify = (existing?.syncProblemVerify === true) || collabConfig.syncProblemVerify;
            const mergedPreset = detectTeachCollaboratorPreset(mergedCapabilities);

            await assertGrant();
            const { doc: savedRow } = await teachCollaborator.upsertCollaborator({
                domainId,
                docType: current.docType,
                docId: current.docId,
                uid: actor._id,
                preset: mergedPreset,
                capabilities: mergedCapabilities,
                syncProblemVerify: mergedSyncProblemVerify,
                source: 'share_code',
                sourceShareCodeId: current._id,
                note: existing?.note || current.note || '',
                actorUid: current.createdBy,
            });

            if (mergedSyncProblemVerify) {
                await syncEffectiveContainerVerifiers(
                    domainId,
                    targetType,
                    doc,
                    current.docId,
                    current.createdBy,
                    `teach-share-code-claim:${domainId}:${current.docType}:${current.docId.toHexString()}:${actor._id}:${now.getTime()}`,
                );
            }

            teachCollaborator.invalidateVigilLockoutCacheForUsers(domainId, [actor._id]);
            const upgraded = existing !== null;
            const title = typeof doc.title === 'string' ? doc.title : '';

            const claimDoc: TeachShareCodeClaimDoc = {
                _id: new ObjectId(),
                domainId,
                codeId: current._id,
                docType: current.docType,
                docId: current.docId,
                mode: 'collaborate',
                claimedBy: actor._id,
                claimedAt: now,
            };
            await requireClaimsColl().insertOne(claimDoc);

            logger.info(
                'Teach share code claimed domain=%s mode=collaborate codeId=%s hint=%s uid=%d docId=%s preset=%s syncVerify=%s upgraded=%s',
                domainId,
                current._id.toHexString(),
                current.hint,
                actor._id,
                current.docId.toHexString(),
                savedRow.preset,
                String(savedRow.syncProblemVerify),
                String(upgraded),
            );

            return {
                ok: true,
                mode: 'collaborate',
                type: targetType,
                id: current.docId.toHexString(),
                title,
                redirectUrl: teachPath(targetType, current.docId.toHexString()),
                preset: savedRow.preset,
                capabilities: [...savedRow.capabilities],
                syncProblemVerify: savedRow.syncProblemVerify,
                upgraded,
                audit: {
                    codeId: current._id.toHexString(),
                    hint: current.hint,
                    mode: 'collaborate',
                    docType: current.docType,
                    docId: current.docId.toHexString(),
                    preset: savedRow.preset,
                    capabilities: [...savedRow.capabilities],
                    syncProblemVerify: savedRow.syncProblemVerify,
                },
            };
        } catch (error) {
            try {
                await codesColl.updateOne(
                    { _id: current._id, domainId, claimedByUids: actor._id, usedCount: { $gt: 0 } },
                    { $inc: { usedCount: -1 }, $pull: { claimedByUids: actor._id } },
                );
            } catch (rollbackError) {
                logger.error(
                    'Teach share code quota rollback failed domain=%s codeId=%s uid=%d error=%o',
                    domainId,
                    current._id.toHexString(),
                    actor._id,
                    rollbackError,
                );
            }
            throw error;
        }
    }, initialCode.mode === 'copy' ? 'read' : 'write'));
}

export async function deleteForContainer(
    domainId: string,
    docType: TeachCollaboratorDocType,
    docId: ObjectId,
): Promise<{ deletedCodes: number; deletedClaims: number }> {
    const codes = getOptionalCodesColl();
    const claims = getOptionalClaimsColl();
    const [codesRes, claimsRes] = await Promise.all([
        codes ? codes.deleteMany({ domainId, docType, docId }) : Promise.resolve({ deletedCount: 0 }),
        claims ? claims.deleteMany({ domainId, docType, docId }) : Promise.resolve({ deletedCount: 0 }),
    ]);
    return {
        deletedCodes: codesRes.deletedCount ?? 0,
        deletedClaims: claimsRes.deletedCount ?? 0,
    };
}

export async function deleteForDomain(domainId: string): Promise<{ deletedCodes: number; deletedClaims: number }> {
    const codes = requireCodesColl();
    const claims = requireClaimsColl();
    const [codesRes, claimsRes] = await Promise.all([
        codes.deleteMany({ domainId }),
        claims.deleteMany({ domainId }),
    ]);
    return {
        deletedCodes: codesRes.deletedCount ?? 0,
        deletedClaims: claimsRes.deletedCount ?? 0,
    };
}

const teachShareCodeModel = {
    SHARE_CODE_INVALID_MESSAGE,
    setTeachShareCodeTestOverrides,
    requireCodesColl,
    requireClaimsColl,
    ensureIndexes,
    generatePlaintextShareCode,
    computeShareCodeDigest,
    genericInvalidShareCodeError,
    listShareCodesForContainer,
    createShareCode,
    revealShareCode,
    revokeShareCode,
    previewShareCode,
    claimShareCode,
    deleteForContainer,
    deleteForDomain,
};

export async function apply(ctx: Context): Promise<void> {
    boundDb = ctx.db as unknown as BoundShareCodeDb;
    await ensureIndexes();
    if (global.Hydro?.model) {
        global.Hydro.model.teachShareCode = teachShareCodeModel;
    }

    ctx.on('contest/del', async (domainId, tid) => {
        await deleteForContainer(domainId, teachCollaborator.TEACH_COLLAB_DOC_TYPE_CONTEST, tid);
    });

    ctx.on('domain/delete', async (domainId: string) => {
        await settleDomainCleanupOperations(domainId, [
            async () => {
                await deleteForDomain(domainId);
            },
        ]);
    });
}

export default teachShareCodeModel;
