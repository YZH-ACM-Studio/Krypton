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
import type { ObjectId, Tdoc } from 'hydrooj';
import { ContestTeamConflictError } from 'hydrooj/src/error';
import * as contest from 'hydrooj/src/model/contest';
import { clientSessionsColl } from './db';
import type { ClientSessionDoc } from './types';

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
    if (!contest.hasParticipantScope(tdoc)) return true;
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
    const doc = await clientSessionsColl.findOne({ sid });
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
        !session.contestId.equals(contestId) ||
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
        !session.contestId.equals(contestId) ||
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
        const result = await clientSessionsColl.updateMany(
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
        const result = await clientSessionsColl.updateMany(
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

export async function deleteClientSessionByVigilSessionId(vigilSessionId: string): Promise<number> {
    if (!vigilSessionId) return 0;
    const result = await clientSessionsColl.deleteOne({ vigilSessionId });
    return result.deletedCount || 0;
}

/**
 * Is `sid` a valid client session for accessing `contestId`? A session is
 * "valid for contest X" iff (a) the session is not expired and (b) its
 * `contestId` matches X (single-contest binding, DESIGN §8.1).
 */
export async function isValidClientSessionForContest(sid: string, domainId: string, contestId: ObjectId, uid?: number): Promise<boolean> {
    const s = await currentClientSession(sid);
    if (!s) return false;
    if (s.domainId !== domainId) return false;
    if (uid != null && s.uid !== uid) return false;
    return s.contestId.equals(contestId);
}

/**
 * Sessions that are active for (`domainId`, `contestId`). Used by the
 * delete-contest pre-check and admin overview pages.
 */
export async function listActiveSessionsForContest(domainId: string, contestId: ObjectId): Promise<ClientSessionDoc[]> {
    return await clientSessionsColl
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
        // Temporary accounts with `scopeOverride` flag bypass scope —
        // check the client session first.
        if (sidForClientCheck) {
            const sess = await currentClientSession(sidForClientCheck);
            if (sess && sess.uid === uid && sess.domainId === domainId && sess.contestId.equals(tdoc.docId) && sess.scopeOverride) {
                // Scope override granted by Vigil approval (temp account).
            } else {
                return { ok: false, reason: 'scope_miss' };
            }
        } else {
            return { ok: false, reason: 'scope_miss' };
        }
    }

    // (2) client_required gate
    if (contest.isClientRequired(tdoc) && sidForClientCheck !== undefined) {
        const ok = await isValidClientSessionForContest(sidForClientCheck, domainId, tdoc.docId, uid);
        if (!ok) return { ok: false, reason: 'client_only' };
    }
    return { ok: true };
}
