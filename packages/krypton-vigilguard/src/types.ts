/**
 * Types for krypton-vigilguard.
 *
 * @see /Users/motricseven/Krypton/CLIENT_REQUIRED_CONTEST_DESIGN.md §8 (client
 * session) and §7 (login lockout).
 */
import type { ObjectId } from 'hydrooj';

/**
 * One row in `vigil.client_sessions`. Created by `/vigil-launch` after
 * Vigil approval, rebound in-place when selecting or switching contests
 * inside the exam shell, and deleted by Vigil notify-session-closed or
 * by the TTL sweep (24h after `expiresAt`).
 *
 * A session may start unbound (`contestId: null`) inside the exam shell
 * selector, or be bound to at most one `(domainId, contestId)` at a time.
 */
export interface ClientSessionDoc {
    bindingEpoch?: number;
    bindingRevision?: number | null;
    _id: ObjectId;
    /** Stable Hydro-session key, usually `session.sessionId` for Qt-launched sessions. */
    sid: string;
    /** Vigil-issued session id, used for force-finalize and reverse lookups. */
    vigilSessionId: string;
    domainId: string;
    /**
     * Owning contest. Stored as an ObjectId when bound to a specific contest,
     * or `null` when authenticated in the exam shell selector before choosing
     * a contest (or after unbinding back to the selector). Contest gates fail
     * closed whenever `contestId === null`.
     */
    contestId: ObjectId | null;
    uid: number;
    machineId: string;
    /** False once another device takes authority for the same team user. */
    active?: boolean;
    participationMode?: 'individual' | 'team';
    teamId?: ObjectId | null;
    teamRole?: 'captain' | 'member' | 'individual' | 'none';
    teamRevision?: number | null;
    capabilities?: {
        canBrowseProblems: boolean;
        canViewTeamRecords: boolean;
        canEditCode: boolean;
        canRun: boolean;
        canSubmit: boolean;
        canUseVirtualPrint: boolean;
        canMinimize: boolean;
    } | null;
    clientProtocolVersion?: number;
    clientVersion?: string;
    /** True if this session is bound to a temporary user account. */
    isTemporary: boolean;
    /**
     * True if Vigil approval explicitly granted scope-override (temp account
     * or human-decided override). When true the scope-hit check at the
     * contest-access layer is skipped for THIS session and its authorized
     * contest only (`scopeOverrideContestId` / bound `contestId`).
     */
    scopeOverride: boolean;
    /**
     * Single contest authorized for `scopeOverride` (compat mirror of
     * `scopeOverrideContestIds[0]`).
     */
    scopeOverrideContestId?: ObjectId | null;
    /**
     * Authoritative per-contest allowlist for `scopeOverride`. Switching away
     * to another contest preserves these ids without bleeding override into
     * non-listed contests or losing access when switching back.
     */
    scopeOverrideContestIds?: ObjectId[];
    createdAt: Date;
    /** Wall-clock expiry; TTL index drops the doc 24h after this. */
    expiresAt: Date;
    updatedAt?: Date;
}
