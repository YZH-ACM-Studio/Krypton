/**
 * Helpers used by handlers / middleware to gate access to client-required
 * contests.
 *
 * Boundary discipline:
 *   - Pure tdoc predicates (e.g. `isClientRequired`) live in hydrooj's
 *     `model/contest.ts`. Import those from there.
 *   - Anything that needs to touch `userbind.students` or
 *     `vigil.client_sessions` lives here.
 */
import { ObjectId } from 'mongodb';
import type { Tdoc } from 'hydrooj';
import { ContestTeamConflictError } from 'hydrooj/src/error';
import type { ClientSessionDoc } from './types';

type ContestPredicateModule = Pick<typeof import('hydrooj/src/model/contest'), 'hasParticipantScope' | 'isClientRequired'>;

export interface ClientSessionWriteCollection {
    updateOne: (filter: any, update: any, options?: { upsert?: boolean }) => Promise<{ matchedCount?: number; modifiedCount?: number }>;
    updateMany: (filter: any, update: any) => Promise<{ modifiedCount?: number }>;
    deleteOne: (filter: any) => Promise<{ deletedCount?: number }>;
}

interface ClientSessionReadWriteCollection extends ClientSessionWriteCollection {
    findOne: (...args: any[]) => Promise<ClientSessionDoc | null>;
    find: (...args: any[]) => { toArray: () => Promise<ClientSessionDoc[]> };
}

function isUnbootedDbError(error: unknown): boolean {
    const hasBootedDb = Boolean((global as { app?: { get?: (key: string) => unknown } }).app?.get?.('db'));
    if (hasBootedDb) return false;
    return error instanceof ReferenceError || error instanceof TypeError;
}

let contestMod: ContestPredicateModule | null = null;
try {
    contestMod = require('hydrooj/src/model/contest') as ContestPredicateModule;
} catch (error) {
    if (!isUnbootedDbError(error)) throw error;
}

function getContestMod(): ContestPredicateModule {
    if (!contestMod) contestMod = require('hydrooj/src/model/contest') as ContestPredicateModule;
    return contestMod;
}

let defaultClientSessionsColl: ClientSessionReadWriteCollection | null = null;
try {
    defaultClientSessionsColl = (require('./db') as typeof import('./db')).clientSessionsColl as unknown as ClientSessionReadWriteCollection;
} catch (error) {
    if (!isUnbootedDbError(error)) throw error;
}

function getClientSessionsColl(): ClientSessionReadWriteCollection {
    if (!defaultClientSessionsColl) {
        defaultClientSessionsColl = (require('./db') as typeof import('./db')).clientSessionsColl as unknown as ClientSessionReadWriteCollection;
    }
    return defaultClientSessionsColl;
}

export interface PersistVigilClientSessionInput {
    bindingEpoch?: number;
    bindingRevision?: number | null;
    sid: string;
    vigilSessionId: string;
    domainId: string;
    contestId: ObjectId | string | null;
    uid: number;
    machineId: string;
    clientProtocolVersion?: number;
    clientVersion?: string;
    participationMode: 'individual' | 'team';
    isTemporary: boolean;
    scopeOverride: boolean;
    scopeOverrideContestId?: ObjectId | string | null;
    scopeOverrideContestIds?: ReadonlyArray<ObjectId | string | null | undefined> | null;
    now?: Date;
}

export interface ActivateVigilClientSessionInput {
    sessionId: string;
    domainId: string;
    contestId: ObjectId | string | null;
    uid: number;
    machineId: string;
    clientProtocolVersion: number;
    clientVersion: string;
    role: {
        participationMode: 'individual' | 'team';
        teamId?: string | null;
        role: 'captain' | 'member' | 'individual' | 'none';
        teamRevision?: number | null;
        capabilities?: ClientSessionDoc['capabilities'];
    };
    now?: Date;
}

export interface RebindVigilClientSessionRoleInput {
    participationMode: 'individual' | 'team';
    teamId?: ObjectId | string | null;
    role: 'captain' | 'member' | 'individual' | 'none';
    teamRevision?: number | null;
    capabilities?: ClientSessionDoc['capabilities'];
}

export interface RebindVigilClientSessionContestInput {
    bindingEpoch?: number;
    expectedBindingEpoch?: number;
    bindingRevision?: number | null;
    sid?: string;
    vigilSessionId?: string;
    domainId: string;
    uid: number;
    contestId: ObjectId | string | null;
    expectedContestId?: ObjectId | string | null;
    role?: RebindVigilClientSessionRoleInput | null;
    scopeOverride?: boolean;
    scopeOverrideContestId?: ObjectId | string | null;
    /** Explicit per-contest scopeOverride allowlist replacement (e.g. for exact rollback). */
    scopeOverrideContestIds?: ReadonlyArray<ObjectId | string | null | undefined> | null;
    /** Grant scopeOverride for one additional contest while preserving existing allowed contests. */
    grantScopeOverrideContestId?: ObjectId | string | null;
    now?: Date;
}

export interface RebindVigilClientSessionContestResult {
    rebound: boolean;
    session: ClientSessionDoc | null;
    previousContestId: ObjectId | null;
    displacedCount: number;
}

const CLIENT_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OBJECT_ID_HEX_RE = /^[0-9a-f]{24}$/i;

function normalizeOptionalContestId(value: ObjectId | string | null | undefined, label = 'contestId'): ObjectId | null {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof ObjectId) return value;
    if (typeof value === 'string') {
        if (!OBJECT_ID_HEX_RE.test(value)) {
            throw new TypeError(`Invalid ${label}: ${value}`);
        }
        return new ObjectId(value);
    }
    throw new TypeError(`Invalid ${label}: expected ObjectId, 24-hex string, or null.`);
}

function deduplicateObjectIds(
    values: ReadonlyArray<ObjectId | string | null | undefined>,
    label = 'scopeOverrideContestIds',
): ObjectId[] {
    const seen = new Set<string>();
    const result: ObjectId[] = [];
    for (const raw of values) {
        const oid = normalizeOptionalContestId(raw, label);
        if (!oid) continue;
        const hex = oid.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        result.push(oid);
    }
    return result;
}

function contestIdEquals(stored: ObjectId | null | undefined, expected: ObjectId | null | undefined): boolean {
    if (!stored || !expected) return false;
    return typeof (stored as { equals?: unknown }).equals === 'function' && stored.equals(expected);
}

function isDuplicateKeyError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const err = error as { code?: unknown; codeName?: unknown };
    return err.code === 11000 || err.codeName === 'DuplicateKey';
}

/**
 * Canonical per-contest allowlist of contests for which `session` carries an
 * approved `scopeOverride`. Supports modern `scopeOverrideContestIds`, single
 * `scopeOverrideContestId`, and legacy single-contest docs without bleeding
 * override across contests or honoring unscoped unbound rows.
 */
export function resolveSessionScopeOverrideContestIds(
    session: Pick<ClientSessionDoc, 'scopeOverride' | 'scopeOverrideContestId' | 'scopeOverrideContestIds' | 'contestId'> | null | undefined,
): ObjectId[] {
    if (!session || session.scopeOverride !== true) return [];
    if (Array.isArray(session.scopeOverrideContestIds)) {
        return deduplicateObjectIds(session.scopeOverrideContestIds);
    }
    if (session.scopeOverrideContestId !== undefined) {
        return session.scopeOverrideContestId ? deduplicateObjectIds([session.scopeOverrideContestId]) : [];
    }
    return session.contestId ? deduplicateObjectIds([session.contestId]) : [];
}

export function sessionHasScopeOverrideForContest(
    session: Pick<ClientSessionDoc, 'scopeOverride' | 'scopeOverrideContestId' | 'scopeOverrideContestIds' | 'contestId'> | null | undefined,
    contestId: ObjectId | null | undefined,
): boolean {
    if (!contestId) return false;
    return resolveSessionScopeOverrideContestIds(session).some((id) => contestIdEquals(id, contestId));
}

// ── Participant scope check ───────────────────────────────────────────────

/**
 * Does `uid` hit the Krypton participant scope of `tdoc`?
 *
 * Returns:
 *   - `true`  if scope-mode is `none` (no Krypton restriction)
 *   - `true`  if the user's StudentRecord matches the contest's school list /
 *             group list (depending on mode)
 *   - `false` if the user has no StudentRecord OR the record doesn't match
 *
 * NOTE: this is *not* the full access check. The handler still has to AND
 * this with the legacy Hydro access (`assign`, invite code, etc.) per
 * DESIGN §6.1. See `effectiveAccessAllowed` below.
 */
export async function hitsParticipantScope(domainId: string, tdoc: Tdoc, uid: number): Promise<boolean> {
    if (!getContestMod().hasParticipantScope(tdoc)) return true;
    // Admins / contest owner / maintainer should bypass — but that decision
    // belongs in the caller (it usually has the `Handler` and `User`),
    // not here.

    const userbind = (global as any).Hydro?.model?.userbind;
    if (!userbind?.findStudentsByUserIds) {
        // userbind plugin not loaded — fail safe (deny) so the scope is
        // not silently ignored.
        return false;
    }
    const studentDict = await userbind.findStudentsByUserIds(domainId, [uid]);
    const record = studentDict[String(uid)];
    if (!record) return false;

    if (tdoc.participantScopeMode === 'schools') {
        const wantIds = (tdoc.participantSchoolIds || []).map((o: ObjectId) => o.toString());
        const have = record.schoolId?.toString();
        return !!have && wantIds.includes(have);
    }
    if (tdoc.participantScopeMode === 'groups') {
        const wantIds = (tdoc.participantGroupIds || []).map((o: ObjectId) => o.toString());
        const have: ObjectId[] = record.groupIds || [];
        return have.some((g) => wantIds.includes(g.toString()));
    }
    // Defensive: unknown mode → treat as no restriction. The migration
    // ensures every contest has a valid mode, so we shouldn't hit this.
    return true;
}

// ── Client session lookup ─────────────────────────────────────────────────

/**
 * Stable key used to connect the Hydro session document with
 * `vigil.client_sessions`.
 *
 * Only Vigil-launched sessions carry an explicit Vigil session marker
 * (`session.sessionId`, `session.sid`, or `session.examSessionId`). Never fall
 * back to the ordinary Hydro cookie token `session._id`, which is never stored
 * in `vigil.client_sessions` and would otherwise trigger a pointless DB lookup
 * on every normal browser request.
 */
export function clientSessionKeyFromSession(session: any): string {
    if (!session || typeof session !== 'object') return '';
    if (typeof session.sessionId === 'string' && session.sessionId) return session.sessionId;
    if (typeof session.sid === 'string' && session.sid) return session.sid;
    if (typeof session.examSessionId === 'string' && session.examSessionId) return `vigil:${session.examSessionId}`;
    return '';
}

/**
 * Look up the active Vigil-bound client session for the given Hydro session key.
 * Returns `null` if no session exists, or if it's expired (caller decides
 * whether to honor scopeOverride).
 */
export async function currentClientSession(sid: string): Promise<ClientSessionDoc | null> {
    if (!sid) return null;
    const doc = await getClientSessionsColl().findOne({ sid });
    if (!doc) return null;
    if (doc.active === false) return null;
    if (doc.expiresAt && doc.expiresAt.getTime() < Date.now()) return null;
    return doc;
}

export async function assertActiveTeamSubmissionSession(
    sid: string,
    domainId: string,
    contestId: ObjectId,
    uid: number,
    teamId: ObjectId,
): Promise<ClientSessionDoc> {
    const session = await currentClientSession(sid);
    if (
        !session ||
        session.domainId !== domainId ||
        session.uid !== uid ||
        !contestIdEquals(session.contestId, contestId) ||
        session.participationMode !== 'team' ||
        session.teamRole !== 'captain' ||
        !session.teamId?.equals(teamId) ||
        session.capabilities?.canSubmit !== true
    ) {
        throw new ContestTeamConflictError('active_vigil_captain_session_required');
    }
    return session;
}

/**
 * Authoritative OJ-side gate for team virtual printing. The browser payload
 * cannot nominate a machine, client version, role or capability: all four are
 * read from the active Vigil-bound Hydro session.
 */
export async function assertActiveTeamVirtualPrintSession(
    sid: string,
    domainId: string,
    contestId: ObjectId,
    uid: number,
    teamId: ObjectId,
): Promise<ClientSessionDoc> {
    const session = await currentClientSession(sid);
    if (
        !session ||
        session.domainId !== domainId ||
        session.uid !== uid ||
        !contestIdEquals(session.contestId, contestId) ||
        session.participationMode !== 'team' ||
        session.teamRole !== 'captain' ||
        !session.teamId?.equals(teamId) ||
        session.capabilities?.canUseVirtualPrint !== true ||
        !session.clientVersion
    ) {
        throw new ContestTeamConflictError('active_vigil_captain_session_required');
    }
    return session;
}

export async function refreshActiveTeamSessionRoles(
    before: { domainId: string; contestId: ObjectId; teamId: ObjectId; memberUids: number[] },
    after: {
        teamId: ObjectId;
        memberUids: number[];
        captainUid: number;
        revision: number;
        active: boolean;
    },
): Promise<{ updated: number; invalidated: number }> {
    const now = new Date();
    const remaining = after.active ? new Set(after.memberUids) : new Set<number>();
    const removed = before.memberUids.filter((uid) => !remaining.has(uid));
    let invalidated = 0;
    if (removed.length) {
        const result = await getClientSessionsColl().updateMany(
            {
                domainId: before.domainId,
                contestId: before.contestId,
                teamId: before.teamId,
                participationMode: 'team',
                active: true,
                uid: { $in: removed },
            },
            {
                $set: {
                    active: false,
                    teamRole: 'none',
                    teamRevision: after.revision,
                    capabilities: null,
                    updatedAt: now,
                    expiresAt: now,
                },
            },
        );
        invalidated = result.modifiedCount || 0;
    }
    let updated = 0;
    for (const uid of remaining) {
        const captain = uid === after.captainUid;
        const result = await getClientSessionsColl().updateMany(
            {
                domainId: before.domainId,
                contestId: before.contestId,
                teamId: before.teamId,
                participationMode: 'team',
                active: true,
                uid,
            },
            {
                $set: {
                    teamRole: captain ? 'captain' : 'member',
                    teamRevision: after.revision,
                    capabilities: {
                        canBrowseProblems: true,
                        canViewTeamRecords: true,
                        canEditCode: captain,
                        canRun: captain,
                        canSubmit: captain,
                        canUseVirtualPrint: captain,
                        canMinimize: captain,
                    },
                    updatedAt: now,
                },
            },
        );
        updated += result.modifiedCount || 0;
    }
    return { updated, invalidated };
}

export async function persistVigilClientSession(
    input: PersistVigilClientSessionInput,
    coll: Pick<ClientSessionWriteCollection, 'updateOne'>
        & Partial<Pick<ClientSessionReadWriteCollection, 'findOne'>> = getClientSessionsColl(),
): Promise<void> {
    const contestId = normalizeOptionalContestId(input.contestId);
    if (contestId === null && input.participationMode === 'team') {
        throw new TypeError('Unbound Vigil client session cannot use team participationMode.');
    }
    let existingOverrideIds: ObjectId[] = [];
    if (typeof coll.findOne === 'function') {
        const existing = await coll.findOne({ vigilSessionId: input.vigilSessionId });
        if (existing && existing.domainId === input.domainId && existing.uid === input.uid) {
            existingOverrideIds = resolveSessionScopeOverrideContestIds(existing);
        }
    }
    const listOverrideIds = input.scopeOverrideContestIds !== undefined && input.scopeOverrideContestIds !== null
        ? deduplicateObjectIds(input.scopeOverrideContestIds, 'scopeOverrideContestIds')
        : [];
    const singleOverrideId = normalizeOptionalContestId(input.scopeOverrideContestId, 'scopeOverrideContestId');
    const currentContestOverrideIds =
        input.scopeOverride && listOverrideIds.length === 0 && !singleOverrideId && contestId
            ? [contestId]
            : [];
    const scopeOverrideContestIds = deduplicateObjectIds([
        ...existingOverrideIds,
        ...listOverrideIds,
        ...(singleOverrideId ? [singleOverrideId] : []),
        ...currentContestOverrideIds,
    ]);
    const effectiveScopeOverride = scopeOverrideContestIds.length > 0;
    const scopeOverrideContestId = scopeOverrideContestIds[0] ?? null;
    const now = input.now ?? new Date();
    const binding = {
        sid: input.sid,
        ...(input.bindingEpoch !== undefined ? { bindingEpoch: input.bindingEpoch, bindingRevision: input.bindingRevision ?? null } : {}),
        machineId: input.machineId,
        clientProtocolVersion: input.clientProtocolVersion,
        clientVersion: input.clientVersion,
        isTemporary: input.isTemporary,
        scopeOverride: effectiveScopeOverride,
        scopeOverrideContestId,
        scopeOverrideContestIds,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + CLIENT_SESSION_TTL_MS),
    };
    const identity = {
        vigilSessionId: input.vigilSessionId,
        domainId: input.domainId,
        contestId,
        uid: input.uid,
        active: true,
        participationMode: input.participationMode,
    };
    const version = input.bindingEpoch;
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
        throw new TypeError('Invalid Vigil binding epoch.');
    }
    if (input.participationMode === 'team' || (contestId && version !== undefined)) {
        // Only notify-session-opened can activate a bound session. Token exchange attaches the
        // browser to that exact machine without recreating a session displaced during attendance.
        const attached = await coll.updateOne({
            ...identity, machineId: input.machineId,
            ...(version !== undefined ? {
                $or: [{ bindingEpoch: { $exists: false } }, { bindingEpoch: { $lte: version } }],
            } : { bindingEpoch: { $exists: false } }),
        }, { $set: binding });
        if (attached.matchedCount !== 1) {
            throw new Error(`Vigil session was not activated before token exchange: ${input.vigilSessionId}`);
        }
        return;
    }
    const unboundReset = contestId === null
        ? { teamId: null, teamRole: 'none' as const, teamRevision: null, capabilities: null }
        : {};
    await coll.updateOne(
        {
            vigilSessionId: input.vigilSessionId, domainId: input.domainId, uid: input.uid,
            active: true, machineId: input.machineId,
            ...(version === undefined ? { bindingEpoch: { $exists: false } } : {
                $or: [{ bindingEpoch: { $exists: false } }, { bindingEpoch: { $lt: version } }, { bindingEpoch: version, contestId: null }],
            }),
        },
        {
            $set: {
                ...identity,
                ...binding,
                ...unboundReset,
            },
            $setOnInsert: { createdAt: now },
        },
        { upsert: true },
    );
}

export async function activateVigilClientSession(
    input: ActivateVigilClientSessionInput,
    coll: Pick<ClientSessionWriteCollection, 'updateOne' | 'updateMany'> = getClientSessionsColl(),
): Promise<void> {
    const tid = normalizeOptionalContestId(input.contestId);
    if (tid === null && input.role.participationMode === 'team') {
        throw new TypeError('Unbound Vigil client session cannot use team participationMode.');
    }
    const now = input.now ?? new Date();
    // Enforce single active session per (domain, contest, uid) across both
    // individual and team modes so a displaced machine loses OJ access immediately
    // even if it missed the WS close push while offline.
    if (tid !== null) {
        await coll.updateMany(
            {
                domainId: input.domainId,
                contestId: tid,
                uid: input.uid,
                active: true,
                vigilSessionId: { $ne: input.sessionId },
            },
            { $set: { active: false, updatedAt: now, expiresAt: now } },
        );
    }
    await coll.updateOne(
        { vigilSessionId: input.sessionId },
        {
            $set: {
                vigilSessionId: input.sessionId,
                domainId: input.domainId,
                contestId: tid,
                uid: input.uid,
                machineId: input.machineId,
                active: true,
                participationMode: tid === null ? 'individual' : input.role.participationMode,
                teamId: tid === null ? null : (input.role.teamId ? normalizeOptionalContestId(input.role.teamId, 'teamId') : null),
                teamRole: tid === null ? 'none' : input.role.role,
                teamRevision: tid === null ? null : (input.role.teamRevision ?? null),
                capabilities: tid === null ? null : (input.role.capabilities || null),
                clientProtocolVersion: input.clientProtocolVersion,
                clientVersion: input.clientVersion,
                updatedAt: now,
                expiresAt: new Date(now.getTime() + CLIENT_SESSION_TTL_MS),
            },
            $setOnInsert: {
                sid: `vigil:${input.sessionId}`,
                isTemporary: false,
                scopeOverride: false,
                scopeOverrideContestId: null,
                scopeOverrideContestIds: [],
                createdAt: now,
            },
        },
        { upsert: true },
    );
}

/**
 * Atomically bind, switch, or unbind (`contestId: null`) an active
 * `vigil.client_sessions` document in place without colliding with the unique
 * `{ sid: 1 }` or `{ vigilSessionId: 1 }` indexes.
 *
 * Non-team rebinds execute the atomic CAS `updateOne` BEFORE deactivating any
 * peer session on the target contest so a CAS miss can never evict another
 * machine. Team rebinds also attempt optimistic CAS first and only displace
 * conflicting peers upon a genuine `oneActiveTeamClientSession` duplicate-key
 * conflict, re-checking CAS beforehand and restoring snapshotted peers if the
 * follow-up CAS misses or throws.
 */
export async function rebindVigilClientSessionContest(
    input: RebindVigilClientSessionContestInput,
    coll: Pick<ClientSessionReadWriteCollection, 'findOne' | 'updateOne' | 'updateMany'>
        & Partial<Pick<ClientSessionReadWriteCollection, 'find'>> = getClientSessionsColl(),
): Promise<RebindVigilClientSessionContestResult> {
    const sid = typeof input.sid === 'string' ? input.sid.trim() : '';
    const vigilSessionId = typeof input.vigilSessionId === 'string' ? input.vigilSessionId.trim() : '';
    if (!sid && !vigilSessionId) {
        throw new TypeError('rebindVigilClientSessionContest requires sid or vigilSessionId.');
    }
    if (!input.domainId || typeof input.domainId !== 'string') {
        throw new TypeError('rebindVigilClientSessionContest requires a non-empty domainId.');
    }
    if (!Number.isSafeInteger(input.uid) || input.uid <= 0) {
        throw new TypeError('rebindVigilClientSessionContest requires a positive integer uid.');
    }

    const targetContestId = normalizeOptionalContestId(input.contestId);
    const hasExpectedContestId = Object.hasOwn(input, 'expectedContestId')
        && input.expectedContestId !== undefined;
    const expectedContestId = hasExpectedContestId
        ? normalizeOptionalContestId(input.expectedContestId, 'expectedContestId')
        : undefined;

    if (targetContestId === null && input.role?.participationMode === 'team') {
        throw new TypeError('Unbound Vigil client session cannot use team participationMode.');
    }

    const now = input.now ?? new Date();
    const lookupFilter: Record<string, unknown> = {};
    if (sid) lookupFilter.sid = sid;
    if (vigilSessionId) lookupFilter.vigilSessionId = vigilSessionId;

    const existing = await coll.findOne(lookupFilter);
    if (!existing) {
        return { rebound: false, session: null, previousContestId: null, displacedCount: 0 };
    }
    if (existing.domainId !== input.domainId || existing.uid !== input.uid) {
        return { rebound: false, session: null, previousContestId: null, displacedCount: 0 };
    }
    if (existing.active === false) {
        return { rebound: false, session: null, previousContestId: null, displacedCount: 0 };
    }
    if (existing.expiresAt && existing.expiresAt.getTime() <= now.getTime()) {
        return { rebound: false, session: null, previousContestId: null, displacedCount: 0 };
    }

    const previousContestId = existing.contestId ?? null;
    const sameTarget = !targetContestId ? previousContestId === null : contestIdEquals(previousContestId, targetContestId);
    if ((input.expectedBindingEpoch !== undefined && existing.bindingEpoch !== input.expectedBindingEpoch)
        || (input.bindingEpoch !== undefined && (
            !Number.isSafeInteger(input.bindingEpoch) || input.bindingEpoch < 1
            || input.bindingEpoch < (existing.bindingEpoch ?? 0)
            || (input.bindingEpoch === existing.bindingEpoch && !sameTarget)
        ))) {
        return { rebound: false, session: existing, previousContestId, displacedCount: 0 };
    }
    if (hasExpectedContestId) {
        const matchesExpected = expectedContestId === null
            ? previousContestId === null
            : contestIdEquals(previousContestId, expectedContestId);
        if (!matchesExpected) {
            return { rebound: false, session: existing, previousContestId, displacedCount: 0 };
        }
    }

    const participationMode: 'individual' | 'team' = targetContestId !== null && input.role?.participationMode === 'team'
        ? 'team'
        : 'individual';
    const teamId = participationMode === 'team'
        ? normalizeOptionalContestId(input.role?.teamId ?? null, 'teamId')
        : null;
    const teamRole: NonNullable<ClientSessionDoc['teamRole']> = targetContestId === null
        ? 'none'
        : (input.role ? input.role.role : 'individual');
    const teamRevision = participationMode === 'team' ? (input.role?.teamRevision ?? null) : null;
    const capabilities = targetContestId === null ? null : (input.role?.capabilities ?? null);

    const $set: Record<string, unknown> = {
        contestId: targetContestId,
        ...(input.bindingEpoch === undefined ? {} : { bindingEpoch: input.bindingEpoch }),
        ...(input.bindingRevision === undefined ? {} : { bindingRevision: input.bindingRevision }),
        active: true,
        participationMode,
        teamId,
        teamRole,
        teamRevision,
        capabilities,
        updatedAt: now,
        expiresAt: new Date(now.getTime() + CLIENT_SESSION_TTL_MS),
    };

    const existingOverrideIds = resolveSessionScopeOverrideContestIds(existing);
    let nextOverrideIds: ObjectId[] | null = null;
    if (input.scopeOverrideContestIds !== undefined) {
        nextOverrideIds = input.scopeOverrideContestIds === null
            ? []
            : deduplicateObjectIds(input.scopeOverrideContestIds, 'scopeOverrideContestIds');
        if (input.grantScopeOverrideContestId !== undefined) {
            const granted = normalizeOptionalContestId(input.grantScopeOverrideContestId, 'grantScopeOverrideContestId');
            if (granted) nextOverrideIds = deduplicateObjectIds([...nextOverrideIds, granted]);
        }
    } else if (input.grantScopeOverrideContestId !== undefined) {
        const granted = normalizeOptionalContestId(input.grantScopeOverrideContestId, 'grantScopeOverrideContestId');
        nextOverrideIds = granted
            ? deduplicateObjectIds([...existingOverrideIds, granted])
            : existingOverrideIds;
    } else if (input.scopeOverride !== undefined || input.scopeOverrideContestId !== undefined) {
        const explicitTarget = input.scopeOverrideContestId !== undefined
            ? normalizeOptionalContestId(input.scopeOverrideContestId, 'scopeOverrideContestId')
            : targetContestId;
        if (input.scopeOverride === false) {
            nextOverrideIds = explicitTarget
                ? existingOverrideIds.filter((id) => !contestIdEquals(id, explicitTarget))
                : existingOverrideIds;
        } else {
            nextOverrideIds = explicitTarget
                ? deduplicateObjectIds([...existingOverrideIds, explicitTarget])
                : existingOverrideIds;
        }
    } else if (
        existing.scopeOverride === true
        || existing.scopeOverrideContestIds !== undefined
        || existing.scopeOverrideContestId !== undefined
    ) {
        nextOverrideIds = existingOverrideIds;
    }

    if (nextOverrideIds !== null) {
        $set.scopeOverride = nextOverrideIds.length > 0;
        $set.scopeOverrideContestIds = nextOverrideIds;
        $set.scopeOverrideContestId = nextOverrideIds[0] ?? null;
    }

    const updateFilter: Record<string, unknown> = {
        domainId: input.domainId,
        uid: input.uid,
        active: { $ne: false },
        contestId: previousContestId,
    };
    if (existing.bindingEpoch !== undefined) updateFilter.bindingEpoch = existing.bindingEpoch;
    else if (input.bindingEpoch !== undefined) updateFilter.bindingEpoch = { $exists: false };
    if (existing.vigilSessionId) updateFilter.vigilSessionId = existing.vigilSessionId;
    if (existing.sid) updateFilter.sid = existing.sid;
    if (existing.expiresAt instanceof Date) updateFilter.expiresAt = { $gt: now };

    const displaceFilter: Record<string, unknown> | null = targetContestId !== null
        ? {
            domainId: input.domainId,
            contestId: targetContestId,
            uid: input.uid,
            active: { $ne: false },
            ...(existing.vigilSessionId
                ? { vigilSessionId: { $ne: existing.vigilSessionId } }
                : existing.sid
                    ? { sid: { $ne: existing.sid } }
                    : {}),
        }
        : null;

    let displacedCount = 0;
    let matched = false;
    let alreadyDisplaced = false;

    try {
        const result = await coll.updateOne(updateFilter, { $set });
        matched = result.matchedCount === 1;
    } catch (error) {
        if (participationMode !== 'team' || !displaceFilter || !isDuplicateKeyError(error)) {
            throw error;
        }
        // Genuine oneActiveTeamClientSession unique-index collision with another
        // active team session for (domainId, targetContestId, uid).
        const casProbe = await coll.updateOne(updateFilter, { $set: { updatedAt: now } });
        if (casProbe.matchedCount !== 1) {
            return { rebound: false, session: null, previousContestId, displacedCount: 0 };
        }
        const peerSnapshots: Array<{
            vigilSessionId?: string;
            sid?: string;
            expiresAt: Date;
            updatedAt?: Date;
        }> = [];
        if (typeof coll.find === 'function') {
            const peers = await coll.find(displaceFilter).toArray();
            for (const peer of peers) {
                if (!peer || peer.active === false) continue;
                peerSnapshots.push({
                    ...(peer.vigilSessionId ? { vigilSessionId: peer.vigilSessionId } : {}),
                    ...(peer.sid ? { sid: peer.sid } : {}),
                    expiresAt: peer.expiresAt instanceof Date
                        ? new Date(peer.expiresAt.getTime())
                        : new Date(now.getTime() + CLIENT_SESSION_TTL_MS),
                    ...(peer.updatedAt instanceof Date ? { updatedAt: new Date(peer.updatedAt.getTime()) } : {}),
                });
            }
        }
        const restorePeers = async () => {
            for (const peer of peerSnapshots) {
                const restoreFilter: Record<string, unknown> = {
                    domainId: input.domainId,
                    contestId: targetContestId,
                    uid: input.uid,
                    active: false,
                    updatedAt: now,
                };
                if (peer.vigilSessionId) restoreFilter.vigilSessionId = peer.vigilSessionId;
                else if (peer.sid) restoreFilter.sid = peer.sid;
                else continue;
                await coll.updateOne(restoreFilter, {
                    $set: {
                        active: true,
                        expiresAt: peer.expiresAt,
                        updatedAt: peer.updatedAt ?? now,
                    },
                });
            }
        };
        const displaced = await coll.updateMany(displaceFilter, {
            $set: { active: false, updatedAt: now, expiresAt: now },
        });
        displacedCount = displaced.modifiedCount || 0;
        alreadyDisplaced = true;
        try {
            const retryResult = await coll.updateOne(updateFilter, { $set });
            matched = retryResult.matchedCount === 1;
        } catch (retryError) {
            await restorePeers();
            throw retryError;
        }
        if (!matched) {
            await restorePeers();
            return { rebound: false, session: null, previousContestId, displacedCount: 0 };
        }
    }

    if (!matched) {
        return { rebound: false, session: null, previousContestId, displacedCount: 0 };
    }
    if (displaceFilter && !alreadyDisplaced) {
        const displaced = await coll.updateMany(displaceFilter, {
            $set: { active: false, updatedAt: now, expiresAt: now },
        });
        displacedCount = displaced.modifiedCount || 0;
    }
    return {
        rebound: true,
        session: { ...existing, ...($set as Partial<ClientSessionDoc>) } as ClientSessionDoc,
        previousContestId,
        displacedCount,
    };
}

export interface VigilClientSessionPriorSnapshot {
    vigilSessionId: string;
    active: boolean;
    expiresAt: Date;
    machineId?: string;
    updatedAt?: Date;
}

export async function rollbackActivatedVigilClientSession(
    input: {
        sessionId: string;
        domainId: string;
        contestId: ObjectId | string;
        uid: number;
        priorTargetSession?: VigilClientSessionPriorSnapshot | null;
        priorActiveSessions: readonly VigilClientSessionPriorSnapshot[];
        now?: Date;
    },
    coll: Pick<ClientSessionWriteCollection, 'updateOne' | 'deleteOne'> = getClientSessionsColl(),
): Promise<{ restoredPriorCount: number }> {
    const tid = input.contestId instanceof ObjectId ? input.contestId : new ObjectId(input.contestId);
    const now = input.now ?? new Date();
    // Remove or revert the failed new session first so restoring prior active
    // sessions never violates oneActiveTeamClientSession.
    if (input.priorTargetSession) {
        await coll.updateOne(
            { vigilSessionId: input.sessionId },
            {
                $set: {
                    active: input.priorTargetSession.active,
                    expiresAt: input.priorTargetSession.expiresAt,
                    ...(input.priorTargetSession.machineId ? { machineId: input.priorTargetSession.machineId } : {}),
                    updatedAt: input.priorTargetSession.updatedAt ?? now,
                },
            },
        );
    } else {
        await coll.deleteOne({ vigilSessionId: input.sessionId });
    }
    let restoredPriorCount = 0;
    for (const prior of input.priorActiveSessions) {
        if (!prior.vigilSessionId || prior.vigilSessionId === input.sessionId) continue;
        const result = await coll.updateOne(
            {
                vigilSessionId: prior.vigilSessionId,
                domainId: input.domainId,
                contestId: tid,
                uid: input.uid,
            },
            {
                $set: {
                    active: true,
                    expiresAt: prior.expiresAt,
                    updatedAt: now,
                },
            },
        );
        if ((result.matchedCount ?? 0) > 0) restoredPriorCount += 1;
    }
    return { restoredPriorCount };
}

export async function deleteClientSessionByVigilSessionId(
    vigilSessionId: string,
    coll: Pick<ClientSessionWriteCollection, 'deleteOne'> = getClientSessionsColl(),
): Promise<number> {
    if (!vigilSessionId) return 0;
    const result = await coll.deleteOne({ vigilSessionId });
    return result.deletedCount || 0;
}

/**
 * Is `sid` a valid client session for accessing `contestId`? A session is
 * "valid for contest X" iff (a) the session is not expired and (b) its
 * `contestId` is non-null and matches X (single-contest binding, DESIGN §8.1).
 * Unbound selector sessions (`contestId === null`) always fail closed.
 */
export async function isValidClientSessionForContest(sid: string, domainId: string, contestId: ObjectId, uid?: number): Promise<boolean> {
    if (!contestId) return false;
    const s = await currentClientSession(sid);
    if (!s) return false;
    if (s.domainId !== domainId) return false;
    if (uid != null && s.uid !== uid) return false;
    return contestIdEquals(s.contestId, contestId);
}

/**
 * Sessions that are active for (`domainId`, `contestId`). Used by the
 * delete-contest pre-check and admin overview pages.
 */
export async function listActiveSessionsForContest(domainId: string, contestId: ObjectId): Promise<ClientSessionDoc[]> {
    if (!contestId) return [];
    return await getClientSessionsColl()
        .find({
            domainId,
            contestId,
            active: { $ne: false },
            expiresAt: { $gt: new Date() },
        })
        .toArray();
}

// ── Effective contest access ──────────────────────────────────────────────

/**
 * Single source of truth for "may `uid` participate in `tdoc`?" given the
 * Krypton scope rules. Handlers that already passed the legacy Hydro
 * access check (assign / invite code / public) call this to add the
 * Krypton overlay.
 *
 * Returns:
 *   - `{ ok: true }`                — access granted
 *   - `{ ok: false, reason: ... }`  — denied; `reason` is one of
 *       'scope_miss'    user has no record / record doesn't match
 *       'client_only'   contest is client_required but caller has no
 *                       active client session for THIS contest
 *
 * The caller can choose to override either reason for admins / contest
 * owner / maintainer (those are not handled here — see the handler-side
 * `user.own(tdoc) || user.hasPerm(PERM_EDIT_CONTEST)` guard idiom).
 *
 * `sidForClientCheck` is optional — pass the request's sid when you want
 * the client_required gate to be enforced. Omit it (e.g., from a CLI or a
 * background job) and only the scope check applies.
 */
export async function effectiveContestAccess(
    domainId: string,
    tdoc: Tdoc,
    uid: number,
    sidForClientCheck?: string,
): Promise<{ ok: true } | { ok: false; reason: 'scope_miss' | 'client_only' }> {
    // (1) Scope hit (if scope is set)
    const scopeOk = await hitsParticipantScope(domainId, tdoc, uid);
    if (!scopeOk) {
        // Temporary accounts / approved overrides bypass scope only when the
        // session is actively bound to THIS contest AND authorized for it.
        if (sidForClientCheck) {
            const sess = await currentClientSession(sidForClientCheck);
            if (
                sess &&
                sess.uid === uid &&
                sess.domainId === domainId &&
                contestIdEquals(sess.contestId, tdoc.docId) &&
                sessionHasScopeOverrideForContest(sess, tdoc.docId)
            ) {
                // Scope override granted by Vigil approval for this contest.
            } else {
                return { ok: false, reason: 'scope_miss' };
            }
        } else {
            return { ok: false, reason: 'scope_miss' };
        }
    }

    // (2) client_required gate
    if (getContestMod().isClientRequired(tdoc) && sidForClientCheck !== undefined) {
        const ok = await isValidClientSessionForContest(sidForClientCheck, domainId, tdoc.docId, uid);
        if (!ok) return { ok: false, reason: 'client_only' };
    }
    return { ok: true };
}
