/**
 * Normal-browser-login lockout for students inside the management window
 * of a client_required contest.
 *
 * Design ref: §7 of CLIENT_REQUIRED_CONTEST_DESIGN.md.
 *
 * Behavior (per-request, runs as a handler layer after `user`):
 *   1. A valid client session is marked as a contest-bound authority. A
 *      `handler/before-prepare` hook then confines it before route-specific
 *      preparation or business logic can run.
 *   2. Ordinary-browser recovery paths bypass the audience lockout.
 *   3. Anonymous (uid===0) ordinary-browser requests skip.
 *   4. Admin / PRIV_EDIT_SYSTEM bypass — ordinary operator sessions can
 *      always reach the site for diagnostics; a Vigil-bound operator session
 *      deliberately remains inside its exam workspace.
 *   5. Otherwise, compute the set of client_required contests whose
 *      lockout window contains `now` AND that this student is eligible
 *      for (legacy assign + Krypton scope). If non-empty, drop the
 *      session (`uid=0`) and redirect to `/client-required-notice`.
 *
 * Caching: step 5 is the expensive one — it reads the contest collection
 * plus only the canonical scope/status/team facts required by each contest.
 * Result is keyed by uid and lives for at most 120s in an in-process LRU
 * (`LOCKOUT_CACHE_TTL_MS`). An entry expires earlier at the next relevant lockout
 * window boundary, so a cached allow/deny never crosses blockStart/blockEnd.
 * Mutation paths (contest save, scope edit) call `invalidateLockoutCache()`
 * to bust affected entries and advance the cache generation.
 */
import type { KoaContext } from '@hydrooj/framework';
import { Logger } from '@hydrooj/utils';
import type { Tdoc } from 'hydrooj';
import {
    effectiveStudentLockoutWindow,
    resolvePersonalEffectiveDeadlineFromRecords,
    type LockoutRoundRecord,
} from 'hydrooj/src/lib/contest-lockout';
import { storedSetConfigOrNull } from 'hydrooj/src/lib/set-publication';
import { PERM, PRIV } from 'hydrooj/src/model/builtin';
import * as contest from 'hydrooj/src/model/contest';
import * as contestTeam from 'hydrooj/src/model/contest-team';
import * as document from 'hydrooj/src/model/document';
import userModel from 'hydrooj/src/model/user';
import { clientSessionKeyFromSession, currentClientSession, hitsParticipantScope } from './helpers';
import { isBrowserLockoutAudience } from './lockout-audience';
import {
    LOCKOUT_CACHE_TTL_MS,
    commitLockoutCache,
    getLockoutCacheGeneration,
    invalidateLockoutCache,
    readLockoutCache,
    type LockoutCacheEntry,
} from './lockout-cache';
import type { ClientSessionDoc } from './types';

export { getLockoutCacheGeneration, invalidateLockoutCache };

interface LockoutDbLike {
    collection(name: string): {
        find(filter: Record<string, unknown>): { toArray(): Promise<unknown[]> };
    };
}

let lockoutTestDb: LockoutDbLike | null = null;

export function setLockoutDbForTest(dbLike: LockoutDbLike | null): void {
    lockoutTestDb = dbLike;
}

function getOptionalRoundsColl(): {
    find(filter: Record<string, unknown>): { toArray(): Promise<LockoutRoundRecord[]> };
} | null {
    const dbLike = lockoutTestDb
        ?? ((globalThis as { app?: { get?: (name: string) => unknown } }).app?.get?.('db') as LockoutDbLike | undefined);
    if (dbLike && typeof dbLike.collection === 'function') {
        try {
            const coll = dbLike.collection('contest.rounds');
            if (coll && typeof coll.find === 'function') {
                return coll as { find(filter: Record<string, unknown>): { toArray(): Promise<LockoutRoundRecord[]> } };
            }
        } catch (error) {
            if (!(error instanceof ReferenceError)) throw error;
        }
    }
    try {
        const dbPath = require.resolve('hydrooj/src/service/db');
        const cached = require.cache[dbPath]?.exports as { default?: LockoutDbLike } | undefined;
        if (cached?.default && typeof cached.default.collection === 'function') {
            const coll = cached.default.collection('contest.rounds');
            if (coll && typeof coll.find === 'function') {
                return coll as { find(filter: Record<string, unknown>): { toArray(): Promise<LockoutRoundRecord[]> } };
            }
        }
    } catch (error) {
        if (!(error instanceof ReferenceError)) throw error;
    }
    return null;
}

export async function resolveStudentLockoutWindowForContest(
    domainId: string,
    tdoc: Tdoc,
    uid: number,
    preloadedStatus?: Record<string, unknown> | null,
): Promise<{ blockStart: Date; blockEnd: Date } | null> {
    const baseWindow = contest.effectiveLockoutWindow(tdoc);
    if (!baseWindow) return null;
    if (contest.getParticipationMode(tdoc) === 'team') return baseWindow;
    const config = storedSetConfigOrNull(tdoc);
    let rounds: LockoutRoundRecord[] | null = null;
    let legacyStatus: Record<string, unknown> | null = preloadedStatus ?? null;
    if (config) {
        const roundsColl = getOptionalRoundsColl();
        if (roundsColl) {
            rounds = await roundsColl.find({
                domainId,
                tid: tdoc.docId,
                participantKey: `u:${uid}`,
            }).toArray();
        }
    } else if (tdoc.rule === 'exam' && preloadedStatus === undefined) {
        legacyStatus = (await contest.getStatus(domainId, tdoc.docId, uid)) as Record<string, unknown> | null;
    }
    const personalDeadline = resolvePersonalEffectiveDeadlineFromRecords(tdoc, rounds, legacyStatus);
    if (!personalDeadline) return baseWindow;
    if (tdoc.beginAt instanceof Date && tdoc.endAt instanceof Date) {
        return effectiveStudentLockoutWindow(tdoc, personalDeadline) ?? baseWindow;
    }
    return baseWindow;
}

const logger = new Logger('vigilguard.lockout');
const BOUND_CLIENT_AUTHORITY = Symbol('krypton.vigilguard.bound-client-authority');
const BROWSER_LOCKOUT_REDIRECT = Symbol('krypton.vigilguard.browser-lockout-redirect');

type StudentReadiness = typeof import('hydrooj/src/handler/exam-readiness').withStudentReadiness;
interface BoundClientAuthority {
    client: ClientSessionDoc;
    sid: string;
    readinessFailure?: { error: unknown };
    contestId: string | null;
    domainId: string;
    uid: number;
}

export interface BrowserLockoutNotice {
    domainId?: string;
    contestId: string;
    blockEnd: number;
}

interface PendingBrowserLockout {
    notice: string;
    lockoutNotice?: BrowserLockoutNotice;
    applied: boolean;
}

export function applyBrowserLockoutResponse(
    session: any,
    response: any,
    notice: string,
    lockoutNotice?: BrowserLockoutNotice,
): void {
    if (session) {
        session.uid = 0;
        session.scope = PERM.PERM_ALL.toString();
        if (lockoutNotice && Number.isFinite(lockoutNotice.blockEnd)) {
            session.vigilLockoutNotice = {
                contestId: lockoutNotice.contestId,
                blockEnd: lockoutNotice.blockEnd,
                ...(lockoutNotice.domainId ? { domainId: lockoutNotice.domainId } : {}),
            };
        } else {
            session.vigilLockoutNotice = null;
        }
    }
    if (response) {
        response.status = 302;
        response.template = null;
        response.body = {};
        response.redirect = notice;
    }
}

export function readBrowserLockoutNotice(
    session: unknown,
    domainId: string,
    contestId: string,
): { blockEnd: Date } | null {
    if (!session || typeof session !== 'object') return null;
    const raw = (session as { vigilLockoutNotice?: unknown }).vigilLockoutNotice;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const candidate = raw as { domainId?: unknown; contestId?: unknown; blockEnd?: unknown };
    if (candidate.contestId !== contestId) return null;
    if (candidate.domainId !== undefined && candidate.domainId !== domainId) return null;
    if (typeof candidate.blockEnd !== 'number' || !Number.isFinite(candidate.blockEnd)) return null;
    if (candidate.blockEnd <= Date.now()) return null;
    return { blockEnd: new Date(candidate.blockEnd) };
}

// ── Whitelist ─────────────────────────────────────────────────────────────

/**
 * Paths that bypass the lockout. Anything not matching here gets the
 * full check.
 *
 * Pattern: each entry is either an exact path or a `path*` prefix match.
 * The check is path-only (no query string), case-sensitive.
 *
 * NOTE: static asset prefixes are excluded here because the static
 * server is configured *before* this layer in the chain (see
 * `server.addServerLayer(addon_public, ...)` in `service/server.ts`).
 * So static requests never reach us.
 */
const WHITELIST_PATHS = [
    '/client-required-notice',
    '/healthz',
    '/login',
    '/logout',
    '/register',
    '/lostpass',
    '/bind*',
    '/claim*',
    '/oauth*',
];

function hasDomainPrefix(path: string, domainId: string): boolean {
    const prefix = `/d/${encodeURIComponent(domainId)}`;
    return path === prefix || path.startsWith(`${prefix}/`);
}

function matchesWhitelist(path: string, domainId: string): boolean {
    const normalized = requestPathInsideDomain(path, domainId);
    for (const pat of WHITELIST_PATHS) {
        if (pat.endsWith('*')) {
            const prefix = pat.slice(0, -1);
            if (path.startsWith(prefix) || normalized.startsWith(prefix)) return true;
        } else if (path === pat || normalized === pat) return true;
    }
    return false;
}

function requestPathInsideDomain(path: string, domainId: string): string {
    const prefix = `/d/${encodeURIComponent(domainId)}`;
    if (path === prefix) return '/';
    if (path.startsWith(`${prefix}/`)) return path.slice(prefix.length);
    return path;
}

function isVigilSessionEntryPath(path: string, domainId: string): boolean {
    const normalized = requestPathInsideDomain(path, domainId);
    return normalized === '/vigil-launch' || normalized === '/api/vigil/exchange-access-token';
}

function requestQueryValue(ctx: KoaContext, key: string): string {
    const value = (ctx.query as Record<string, unknown> | undefined)?.[key] ?? (ctx.request?.query as Record<string, unknown> | undefined)?.[key];
    if (Array.isArray(value)) return value.length === 1 ? String(value[0]) : '';
    return value === undefined || value === null ? '' : String(value);
}

const EXAM_MODE_API_PATHS = new Set([
    '/api/exam-mode/select',
    '/api/exam-mode/select-status',
    '/api/exam-mode/visible',
    '/api/exam-mode/finish',
]);

function isExamModeSelectorPath(path: string): boolean {
    return path === '/exam-mode' || path === '/exam-mode/';
}

function isExamModeApiPath(path: string): boolean {
    return EXAM_MODE_API_PATHS.has(path);
}

function isCrossContestExamModeGet(ctx: KoaContext, domainId: string): boolean {
    const requestDomainId = String((ctx as any).HydroContext?.domain?._id || '');
    if (requestDomainId !== domainId) return false;
    const method = String(ctx.request?.method || 'GET').toUpperCase();
    if (method !== 'GET') return false;
    const path = requestPathInsideDomain(ctx.request?.path || '', domainId);
    return /^\/exam-mode\/[0-9a-f]{24}(?:\/.*)?$/i.test(path);
}

function isBoundClientWorkspacePath(path: string, contestId: string): boolean {
    const examPrefix = `/exam-mode/${contestId}`;
    const paperPrefix = `/paper/${contestId}`;
    return path === examPrefix || path.startsWith(`${examPrefix}/`) || path === paperPrefix || path.startsWith(`${paperPrefix}/`);
}

/**
 * A Vigil-bound Hydro session is authority for the exam shell selector and,
 * once selected, at most one active exam workspace — never a general OJ login.
 * Selector paths (`/exam-mode`, `/api/exam-mode/*`) and Vigil launch routes
 * are allowed for valid client sessions regardless of whether `contestId` is
 * `null` or bound, while NEVER being added to `WHITELIST_PATHS` so ordinary
 * browsers cannot bypass `client_required` lockout.
 */
function isBoundClientRequestAllowed(ctx: KoaContext, domainId: string, contestId: string | null): boolean {
    const requestDomainId = String((ctx as any).HydroContext?.domain?._id || '');
    const rawPath = ctx.request?.path || '';
    if (isVigilSessionEntryPath(rawPath, requestDomainId || domainId)) return true;
    if (requestDomainId !== domainId) return false;
    const path = requestPathInsideDomain(rawPath, domainId);
    if (isExamModeSelectorPath(path) || isExamModeApiPath(path)) return true;
    if (!contestId) return false;
    if (isBoundClientWorkspacePath(path, contestId)) return true;

    const method = String(ctx.request?.method || 'GET').toUpperCase();
    const requestedContestId = requestQueryValue(ctx, 'tid');
    if (requestedContestId !== contestId) return false;

    if (method === 'POST' && /^\/p\/[^/]+\/submit$/.test(path)) return true;
    if (method === 'GET' && /^\/p\/[^/]+\/file\/[^/]+$/.test(path)) return true;
    if (
        method === 'GET'
        && (ctx as any).HydroContext?.request?.json === true
        && (path === '/record' || /^\/record\/[0-9a-f]{24}$/i.test(path))
    ) return true;
    return false;
}

function domainPath(domainId: string, path: string): string {
    return `/d/${encodeURIComponent(domainId)}${path}`;
}

function examSelectorEntry(domainId: string): string {
    return domainPath(domainId, '/exam-mode');
}

function boundExamEntry(domainId: string, contestId: string | null): string {
    return contestId ? domainPath(domainId, `/exam-mode/${contestId}`) : examSelectorEntry(domainId);
}

function safeClientFormReturnPath(path: string, domainId: string, contestId: string | null): string {
    const normalized = requestPathInsideDomain(path, domainId);
    if (isExamModeSelectorPath(normalized)) return examSelectorEntry(domainId);
    if (contestId) {
        if (isBoundClientWorkspacePath(normalized, contestId)) return domainPath(domainId, normalized);
        const submit = /^\/p\/([^/]+)\/submit$/.exec(normalized);
        if (submit) return `${boundExamEntry(domainId, contestId)}/problem/${encodeURIComponent(submit[1])}`;
    }
    return boundExamEntry(domainId, contestId);
}

function clientAuthority(session: ClientSessionDoc, sid: string): BoundClientAuthority {
    if (!session.domainId || !Number.isSafeInteger(session.uid) || session.uid <= 0) {
        throw new TypeError('Active Vigil client session has an invalid authority binding.');
    }
    if (session.contestId === null || session.contestId === undefined) {
        return { client: session, sid, contestId: null, domainId: session.domainId, uid: session.uid };
    }
    const contestId = typeof session.contestId.toHexString === 'function' ? session.contestId.toHexString() : '';
    if (!contestId) {
        throw new TypeError('Active Vigil client session has an invalid contest binding.');
    }
    return { client: session, sid, contestId, domainId: session.domainId, uid: session.uid };
}

/**
 * Stop a bound Client request after Hydro has selected its handler but before
 * that handler can prepare data or run business logic. Returning `cleanup`
 * uses Hydro's supported short-circuit path and keeps response serialization
 * intact; returning directly from the earlier Koa layer would leave Hydro
 * without a handler and turn the intended redirect into a 500 response.
 */
export function enforceBoundClientHandler(handler: any): 'cleanup' | undefined {
    const context = handler?.context as (KoaContext & {
        [BOUND_CLIENT_AUTHORITY]?: BoundClientAuthority;
        [BROWSER_LOCKOUT_REDIRECT]?: PendingBrowserLockout;
    }) | undefined;
    const authority = context?.[BOUND_CLIENT_AUTHORITY];
    if (context && authority) {
        if (isBoundClientRequestAllowed(context, authority.domainId, authority.contestId)) {
            if (authority.readinessFailure) throw authority.readinessFailure.error;
            return undefined;
        }

        const target = authority.contestId && isCrossContestExamModeGet(context, authority.domainId)
            ? examSelectorEntry(authority.domainId)
            : boundExamEntry(authority.domainId, authority.contestId);
        logger.warn(
            'Client route confinement denied domain=%s contest=%s actor=%d method=%s path=%s result=redirected target=%s',
            authority.domainId,
            authority.contestId ?? 'unbound',
            authority.uid,
            context.request?.method || '-',
            context.request?.path || '-',
            target,
        );
        handler.response.status = 302;
        handler.response.template = null;
        handler.response.body = {};
        handler.response.redirect = target;
        return 'cleanup';
    }

    const pendingLockout = context?.[BROWSER_LOCKOUT_REDIRECT];
    if (context && pendingLockout) {
        applyBrowserLockoutResponse(
            handler.session || context.session,
            handler.response,
            pendingLockout.notice,
            pendingLockout.lockoutNotice,
        );
        pendingLockout.applied = true;
        return 'cleanup';
    }

    return undefined;
}

// ── Lockout decision ──────────────────────────────────────────────────────

const MAX_LOCKOUT_COMPUTE_ATTEMPTS = 3;

export async function getBrowserLockoutDecision(domainId: string, uid: number): Promise<LockoutCacheEntry['decision']> {
    let lastDecision: LockoutCacheEntry['decision'] = null;
    for (let attempt = 0; attempt < MAX_LOCKOUT_COMPUTE_ATTEMPTS; attempt += 1) {
        const entry = readLockoutCache(domainId, uid);
        if (entry) return entry.decision;
        const generation = getLockoutCacheGeneration();
        const computed = await computeLockoutDecision(domainId, uid);
        lastDecision = computed.decision;
        if (commitLockoutCache(domainId, uid, computed, generation)) return computed.decision;
    }
    logger.warn('Lockout cache commit contended after %d attempts domain=%s uid=%d', MAX_LOCKOUT_COMPUTE_ATTEMPTS, domainId, uid);
    return lastDecision;
}

async function resolveLegacyAssignMatch(
    tdoc: Tdoc,
    loadLegacyGroupNames: () => Promise<string[]>,
): Promise<boolean> {
    if ((tdoc as any).assign?.length) {
        const groupNames = await loadLegacyGroupNames();
        return (tdoc as any).assign.some((name: string) => groupNames.includes(name));
    }
    return true;
}

/**
 * Compute whether `uid` is currently locked out of normal-browser access
 * in `domainId`. Returns the picked contest (soonest blockEnd) when
 * locked, else `null`.
 */
async function computeLockoutDecision(domainId: string, uid: number): Promise<LockoutCacheEntry> {
    // Pull every client_required contest in the domain that's currently
    // in its lockout window. The condition is:
    //   tdoc.entryMode === 'client_required'
    //   tdoc.beginAt - beforeMin <= now <= tdoc.endAt + afterMin
    //
    // We can't directly express the beforeMin/afterMin offsets in the
    // query because they're per-contest fields, so we use a broad cut
    // (beginAt - 24h <= now <= endAt + 24h) and filter in JS.
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const cursor = document.coll.find({
        domainId,
        docType: document.TYPE_CONTEST,
        entryMode: 'client_required',
        beginAt: { $lte: new Date(now + dayMs) },
        endAt: { $gte: new Date(now - 7 * dayMs) },
    } as any);

    let best: LockoutCacheEntry['decision'] = null;
    let expiresAt = now + LOCKOUT_CACHE_TTL_MS;

    let studentRecordPromise: Promise<{ schoolId?: { toString(): string }; groupIds?: Array<{ toString(): string }> } | null> | null = null;
    const loadStudentRecord = () => {
        if (!studentRecordPromise) {
            const userbind = (global as any).Hydro?.model?.userbind;
            studentRecordPromise = userbind?.findStudentsByUserIds
                ? Promise.resolve(userbind.findStudentsByUserIds(domainId, [uid])).then((dict: Record<string, any>) => dict?.[String(uid)] || null)
                : Promise.resolve(null);
        }
        return studentRecordPromise;
    };

    const matchesParticipantScope = async (tdoc: Tdoc): Promise<boolean> => {
        if (!contest.hasParticipantScope(tdoc)) return true;
        const userbind = (global as any).Hydro?.model?.userbind;
        if (!userbind?.findStudentsByUserIds) {
            return hitsParticipantScope(domainId, tdoc, uid);
        }
        const record = await loadStudentRecord();
        if (!record) return false;
        if ((tdoc as any).participantScopeMode === 'schools') {
            const wantIds = ((tdoc as any).participantSchoolIds || []).map((o: { toString(): string }) => o.toString());
            const have = record.schoolId?.toString();
            return !!have && wantIds.includes(have);
        }
        if ((tdoc as any).participantScopeMode === 'groups') {
            const wantIds = ((tdoc as any).participantGroupIds || []).map((o: { toString(): string }) => o.toString());
            const have = record.groupIds || [];
            return have.some((g) => wantIds.includes(g.toString()));
        }
        return true;
    };

    let legacyGroupNamesPromise: Promise<string[]> | null = null;
    const loadLegacyGroupNames = () => {
        if (!legacyGroupNamesPromise) {
            legacyGroupNamesPromise = userModel.listGroup(domainId, uid).then((groups) => groups.map((g: any) => g.name));
        }
        return legacyGroupNamesPromise;
    };

    interface LockoutContestCandidate {
        tdoc: Tdoc;
        setConfig: ReturnType<typeof storedSetConfigOrNull>;
        participationMode: ReturnType<typeof contest.getParticipationMode>;
        supportsPersonalDeadline: boolean;
        blockStart: number;
        baseBlockEnd: number;
        afterBufferMs: number;
    }

    const teachCollab = (globalThis as {
        Hydro?: {
            model?: {
                teachCollaborator?: {
                    getCollaboratorStateForUser?: (
                        domainId: string,
                        docType: 30 | 40,
                        docId: Tdoc['docId'],
                        uid: number,
                    ) => Promise<'active' | 'revoked' | 'none'>;
                };
            };
        };
    }).Hydro?.model?.teachCollaborator;

    const evaluateCandidate = async (
        candidate: LockoutContestCandidate,
        preloadedStatusOverride?: Record<string, unknown> | null,
    ): Promise<void> => {
        const {
            tdoc,
            setConfig,
            participationMode,
            supportsPersonalDeadline,
            blockStart,
            baseBlockEnd,
        } = candidate;

        // Per-contest collaborator exemption ONLY inside this single-contest check.
        // Never bypass global lockout middleware for collaborators, so a student TA
        // helping on contest A is still locked out when taking client_required contest B.
        if (typeof teachCollab?.getCollaboratorStateForUser === 'function') {
            const state = await teachCollab.getCollaboratorStateForUser(domainId, 30, tdoc.docId, uid);
            if (state === 'active') return;
            if (state === 'none' && (tdoc.maintainer || []).includes(uid)) return;
        } else if ((tdoc.maintainer || []).includes(uid)) {
            return;
        }

        const teamFinalizationPending = participationMode === 'team' && contest.isTeamBatchFinalizationPending(tdoc);
        if (participationMode === 'team' && teamFinalizationPending) return;

        const team = participationMode === 'team' ? await contestTeam.getTeamByMember(domainId, tdoc.docId, uid) : null;
        if (participationMode === 'team' && !team) return;

        const hasExplicitParticipantScope = contest.hasParticipantScope(tdoc);
        const participantScopeMatches =
            participationMode === 'team' || !hasExplicitParticipantScope ? true : await matchesParticipantScope(tdoc);
        if (participationMode === 'individual' && hasExplicitParticipantScope && !participantScopeMatches) return;

        const hasLegacyAssign = !!(tdoc as any).assign?.length;
        const legacyAssignMatches =
            participationMode === 'team' || !hasLegacyAssign ? true : await resolveLegacyAssignMatch(tdoc, loadLegacyGroupNames);
        if (participationMode === 'individual' && hasLegacyAssign && !legacyAssignMatches) return;

        let statusPromise: Promise<Record<string, unknown> | null> | null = preloadedStatusOverride !== undefined
            ? Promise.resolve(preloadedStatusOverride)
            : null;
        const loadStatus = () => {
            if (!statusPromise) {
                statusPromise = Promise.resolve(contest.getStatus(domainId, tdoc.docId, uid)) as Promise<Record<string, unknown> | null>;
            }
            return statusPromise;
        };

        const hasInviteCode = !!(tdoc as any)._code;
        const needsAttendance = participationMode === 'individual' && (hasInviteCode || (!hasExplicitParticipantScope && !hasLegacyAssign));
        const attended = needsAttendance ? !!(await loadStatus())?.attend : false;

        if (
            !isBrowserLockoutAudience({
                participationMode,
                hasFinalizedTeamRoster: participationMode === 'team' && !teamFinalizationPending,
                isActiveTeamMember: !!team,
                hasExplicitParticipantScope,
                participantScopeMatches,
                hasLegacyAssign,
                legacyAssignMatches,
                hasInviteCode,
                attended,
            })
        ) {
            return;
        }

        if (now < blockStart) {
            expiresAt = Math.min(expiresAt, blockStart);
            return;
        }

        let blockEnd = baseBlockEnd;
        if (supportsPersonalDeadline) {
            let rounds: LockoutRoundRecord[] | null = null;
            let legacyStatus: Record<string, unknown> | null = null;
            if (setConfig) {
                const roundsColl = getOptionalRoundsColl();
                if (roundsColl) {
                    rounds = await roundsColl.find({
                        domainId,
                        tid: tdoc.docId,
                        participantKey: `u:${uid}`,
                    }).toArray();
                }
            } else if (tdoc.rule === 'exam') {
                legacyStatus = await loadStatus();
            }
            const personalDeadline = resolvePersonalEffectiveDeadlineFromRecords(tdoc, rounds, legacyStatus);
            if (personalDeadline) {
                if (tdoc.beginAt instanceof Date && tdoc.endAt instanceof Date) {
                    const personalWindow = effectiveStudentLockoutWindow(tdoc, personalDeadline);
                    if (personalWindow) blockEnd = personalWindow.blockEnd.getTime();
                } else if (tdoc.endAt instanceof Date && personalDeadline.getTime() > tdoc.endAt.getTime()) {
                    blockEnd = baseBlockEnd + (personalDeadline.getTime() - tdoc.endAt.getTime());
                }
            }
        }

        if (now >= blockEnd) return;

        expiresAt = Math.min(expiresAt, blockEnd);
        if (!best || blockEnd < best.blockEnd) {
            best = {
                contestId: (tdoc as any)._id?.toString() || tdoc.docId.toString(),
                blockEnd,
                title: tdoc.title,
            };
        }
    };

    const pastConfigCandidates: LockoutContestCandidate[] = [];
    const pastLegacyExamCandidates: LockoutContestCandidate[] = [];

    for await (const t of cursor) {
        const tdoc = t as any as Tdoc;
        if (tdoc.owner === uid) continue;
        const setConfig = storedSetConfigOrNull(tdoc);
        if (setConfig?.publication === 'draft') continue;

        const window = contest.effectiveLockoutWindow(tdoc);
        if (!window) continue;
        const blockStart = window.blockStart.getTime();
        const baseBlockEnd = window.blockEnd.getTime();
        if (blockStart >= baseBlockEnd) continue;
        // Personal extensions can extend blockEnd, never pull blockStart earlier,
        // so out-of-window future contests remain zero-query pruned (PERF-358).
        if (blockStart >= expiresAt) continue;

        const participationMode = contest.getParticipationMode(tdoc);
        const supportsPersonalDeadline =
            participationMode === 'individual' && (Boolean(setConfig) || tdoc.rule === 'exam');
        const afterBufferMs = tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime())
            ? Math.max(0, baseBlockEnd - tdoc.endAt.getTime())
            : 0;
        const candidate: LockoutContestCandidate = {
            tdoc,
            setConfig,
            participationMode,
            supportsPersonalDeadline,
            blockStart,
            baseBlockEnd,
            afterBufferMs,
        };

        // OJ-01: Keep the fast `now >= baseBlockEnd` early-exit out of the per-contest
        // loop. Past-base contests that support personal deadlines are probed in bulk
        // below with a single indexed `(domainId, uid, effectiveDeadlineAt > cutoff)`
        // lookup so ordinary browser users never trigger N+1 queries across 7 days of
        // ended exams when they hold no active extension.
        if (now >= baseBlockEnd) {
            if (!supportsPersonalDeadline) continue;
            if (setConfig) pastConfigCandidates.push(candidate);
            else if (tdoc.rule === 'exam') pastLegacyExamCandidates.push(candidate);
            continue;
        }

        // Because personalBlockEnd >= baseBlockEnd, any already-found active lock
        // ending at or before baseBlockEnd stays strictly sooner (and expires cache earlier).
        if (best && now >= blockStart && baseBlockEnd >= best.blockEnd) continue;

        await evaluateCandidate(candidate);
    }

    if (pastConfigCandidates.length > 0) {
        const roundsColl = getOptionalRoundsColl();
        if (roundsColl) {
            const minCutoff = new Date(
                Math.min(...pastConfigCandidates.map((cand) => now - cand.afterBufferMs)),
            );
            const probeCursor = roundsColl.find({
                domainId,
                tid: { $in: pastConfigCandidates.map((cand) => cand.tdoc.docId) },
                participantKey: `u:${uid}`,
                effectiveDeadlineAt: { $gt: minCutoff },
            }) as {
                project?: (spec: Record<string, 0 | 1>) => { toArray(): Promise<Array<{ tid?: unknown }>> };
                toArray(): Promise<Array<{ tid?: unknown }>>;
            };
            const hitRows = typeof probeCursor.project === 'function'
                ? await probeCursor.project({ _id: 0, tid: 1 }).toArray()
                : await probeCursor.toArray();
            if (hitRows.length > 0) {
                const hitTidHexes = new Set(
                    hitRows
                        .map((row) => (row?.tid !== undefined && row?.tid !== null ? String(row.tid) : ''))
                        .filter(Boolean),
                );
                for (const cand of pastConfigCandidates) {
                    if (!hitTidHexes.has(String(cand.tdoc.docId))) continue;
                    await evaluateCandidate(cand);
                }
            }
        }
    }

    if (pastLegacyExamCandidates.length > 0) {
        const statusColl = (document as unknown as {
            collStatus?: {
                find?: (filter: Record<string, unknown>) => {
                    toArray(): Promise<Array<Record<string, unknown>>>;
                };
            };
        }).collStatus;
        if (statusColl && typeof statusColl.find === 'function') {
            const minCutoff = new Date(
                Math.min(...pastLegacyExamCandidates.map((cand) => now - cand.afterBufferMs)),
            );
            const matchedStatuses = await statusColl.find({
                domainId,
                docType: document.TYPE_CONTEST,
                docId: { $in: pastLegacyExamCandidates.map((cand) => cand.tdoc.docId) },
                uid,
                effectiveDeadlineAt: { $gt: minCutoff },
            }).toArray();
            if (matchedStatuses.length > 0) {
                const statusByDocId = new Map<string, Record<string, unknown>>();
                for (const row of matchedStatuses) {
                    if (row?.docId !== undefined && row?.docId !== null) {
                        statusByDocId.set(String(row.docId), row);
                    }
                }
                for (const cand of pastLegacyExamCandidates) {
                    const preloaded = statusByDocId.get(String(cand.tdoc.docId));
                    if (!preloaded) continue;
                    await evaluateCandidate(cand, preloaded);
                }
            }
        } else {
            for (const cand of pastLegacyExamCandidates) {
                await evaluateCandidate(cand);
            }
        }
    }
    return { decision: best, expiresAt };
}

// ── Layer ─────────────────────────────────────────────────────────────────

function readinessMode(ctx: KoaContext, authority: BoundClientAuthority) {
    const { domainId, contestId } = authority;
    if (!contestId || !isBoundClientRequestAllowed(ctx, domainId, contestId)) return null;
    const path = requestPathInsideDomain(ctx.request.path, domainId).replace(/\/$/, '');
    const method = ctx.request.method.toUpperCase();
    if (path === '/api/exam-mode/finish') {
        const body = (ctx.request as { body?: unknown }).body;
        if (body && typeof body === 'object' && !Array.isArray(body) && (body as { phase?: unknown }).phase === 'status') {
            return null;
        }
        return 'finish';
    }
    if (isExamModeApiPath(path) || isExamModeSelectorPath(path) || isVigilSessionEntryPath(path, domainId)) return null;
    if (path === `/exam-mode/${contestId}` && method === 'POST') return null;
    if (method === 'POST' && /\/(?:round\/)?start$/.test(path) && isBoundClientWorkspacePath(path, contestId)) return 'open';
    if (method === 'GET' && ['paper', 'exam-mode'].some((prefix) => path === `/${prefix}/${contestId}/round/control-status`)) return 'status';
    if (method === 'GET' && ['paper', 'exam-mode'].some((prefix) => path === `/${prefix}/${contestId}`)) return 'workspace';
    return 'resource';
}

/** Prepare remote evidence before any participant lock. Hydro handles failures after selecting the route. */
export function bindStudentReadiness(prepare: StudentReadiness) {
    return (ctx: KoaContext, next: () => Promise<void>) => vigilGuardLockoutLayer(ctx, async () => {
        const authority = (ctx as KoaContext & { [BOUND_CLIENT_AUTHORITY]?: BoundClientAuthority })[BOUND_CLIENT_AUTHORITY];
        if (!authority?.client.contestId) return next();
        const mode = readinessMode(ctx, authority);
        if (!mode) return next();
        let entered = false;
        try {
            await prepare({
                domainId: authority.domainId, uid: authority.uid, sid: authority.sid,
                tid: authority.client.contestId, sessionId: authority.client.vigilSessionId,
            }, mode, async () => {
                entered = true;
                await next();
            });
        } catch (error) {
            if (entered) throw error;
            authority.readinessFailure = { error };
            await next();
        }
    });
}

export const vigilGuardLockoutLayer = async (ctx: KoaContext, next: () => Promise<void>) => {
    // Only check on plain HTTP routes — WebSocket has a different lifecycle
    // and admins close those independently. (We also skip if HydroContext
    // isn't ready yet — e.g., the setup wizard before db is online.)
    const path = ctx.request?.path || '';
    const hctx = (ctx as any).HydroContext;
    if (!hctx) {
        await next();
        return;
    }
    const { user, domain } = hctx;
    // Anonymous requests do not carry an exam authority to confine.
    if (!user || user._id === 0) {
        await next();
        return;
    }

    const domainId = domain?._id || 'system';
    const sid = clientSessionKeyFromSession((ctx as any).session);
    const clientSession = sid ? await currentClientSession(sid) : null;
    if (clientSession && clientSession.uid === user._id) {
        const authority = clientAuthority(clientSession, sid);
        (ctx as KoaContext & { [BOUND_CLIENT_AUTHORITY]?: BoundClientAuthority })[BOUND_CLIENT_AUTHORITY] = authority;

        await next();

        // Parameter validation for a plain HTML form used to replace the
        // exam shell with Hydro's generic error chrome. Keep user-facing POST
        // errors inside the bound workspace; JSON callers retain the original
        // structured error response.
        const request = (ctx as any).HydroContext?.request;
        const response = (ctx as any).HydroContext?.response;
        if (
            request?.method === 'post' &&
            request?.json !== true &&
            response?.template === 'error.html' &&
            Number(response?.status) >= 400 &&
            Number(response?.status) < 500
        ) {
            const target = safeClientFormReturnPath(ctx.request?.path || '', authority.domainId, authority.contestId);
            logger.warn(
                'Client form error contained domain=%s contest=%s actor=%d path=%s status=%d result=redirected target=%s',
                authority.domainId,
                authority.contestId ?? 'unbound',
                authority.uid,
                ctx.request?.path || '-',
                response.status,
                target,
            );
            response.status = 302;
            response.template = null;
            response.body = {};
            response.redirect = target;
        }
        return;
    }

    if (sid) {
        // A Vigil-bound HTTP cookie whose client_sessions record is missing,
        // expired, or deactivated (e.g., overtaken on another machine) must
        // be invalidated immediately on its next OJ request even for open
        // contests or operator accounts, while still letting fresh launches
        // and whitelisted recovery routes proceed cleanly.
        const rawSession = (ctx as any).session as Record<string, unknown> | undefined;
        const staleContestId = typeof rawSession?.examContestId === 'string' ? rawSession.examContestId : '';
        if (rawSession) {
            delete rawSession.sessionId;
            delete rawSession.sid;
            delete rawSession.examSessionId;
            delete rawSession.examContestId;
        }
        if (!matchesWhitelist(path, domainId) && !isVigilSessionEntryPath(path, domainId)) {
            const rawPath = (ctx as any).originalPath || hctx.request?.originalPath || path;
            const redirectBase = staleContestId ? '/client-required-notice' : '/login';
            const noticeBase = hasDomainPrefix(rawPath, domainId) ? domainPath(domainId, redirectBase) : redirectBase;
            const notice = staleContestId ? `${noticeBase}?tid=${encodeURIComponent(staleContestId)}` : noticeBase;
            logger.warn(
                'Stale or revoked Vigil client session rejected domain=%s actor=%d path=%s redirect=%s',
                domainId,
                user._id,
                path || '-',
                notice,
            );
            const pendingRevoke: PendingBrowserLockout = { notice, applied: false };
            (ctx as KoaContext & { [BROWSER_LOCKOUT_REDIRECT]?: PendingBrowserLockout })[BROWSER_LOCKOUT_REDIRECT] = pendingRevoke;
            await next();
            if (!pendingRevoke.applied) {
                applyBrowserLockoutResponse(ctx.session, (ctx as any).HydroContext?.response, pendingRevoke.notice);
                pendingRevoke.applied = true;
            }
            return;
        }
    }

    // Login/binding recovery routes bypass only the ordinary-browser
    // lockout. A live Client session must not turn `/logout`, `/bind`, or an
    // OAuth page into a route out of the bound exam workspace.
    if (matchesWhitelist(path, domainId)) {
        await next();
        return;
    }

    // Operator bypass applies only to ordinary browser sessions. Entering
    // through Vigil deliberately opts even an operator into the exam shell.
    if (user.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM)) {
        await next();
        return;
    }
    if (user.hasPerm?.(PERM.PERM_EDIT_CONTEST)) {
        await next();
        return;
    }

    const decision = await getBrowserLockoutDecision(domainId, user._id);
    if (!decision) {
        await next();
        return;
    }

    // Locked out: defer the short-circuit to handler/before-prepare so
    // Hydro instantiates ctx.handler and framework/base.ts emits a true
    // 302 redirect instead of falling into the !ctx.handler 200 {} path.
    const rawPath = (ctx as any).originalPath || hctx.request?.originalPath || path;
    const noticePath = hasDomainPrefix(rawPath, domainId)
        ? domainPath(domainId, '/client-required-notice')
        : '/client-required-notice';
    const notice = `${noticePath}?tid=${encodeURIComponent(decision.contestId)}`;
    const lockoutNotice: BrowserLockoutNotice = {
        domainId,
        contestId: decision.contestId,
        blockEnd: decision.blockEnd,
    };
    const pendingLockout: PendingBrowserLockout = { notice, lockoutNotice, applied: false };
    (ctx as KoaContext & { [BROWSER_LOCKOUT_REDIRECT]?: PendingBrowserLockout })[BROWSER_LOCKOUT_REDIRECT] = pendingLockout;
    await next();
    if (!pendingLockout.applied) {
        applyBrowserLockoutResponse(
            ctx.session,
            (ctx as any).HydroContext?.response,
            pendingLockout.notice,
            pendingLockout.lockoutNotice,
        );
        pendingLockout.applied = true;
    }
};
