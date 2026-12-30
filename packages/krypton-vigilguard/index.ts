/**
 * @hydrooj/krypton-vigilguard — client-required contest enforcement
 *
 * Owns:
 *   - `vigil.client_sessions` collection (single-contest binding for Vigil
 *     sessions; consulted by handler/before lockout middleware)
 *   - normal-browser-login lazy lockout for students in eligible
 *     client_required contests' control windows
 *   - `/client-required-notice` info page (whitelisted target of the lockout)
 *   - contest-scope helpers + client-session helpers (shared by the
 *     contest handler, problem handler, submit handler, exam-mode, …)
 *
 * Loaded as a built-in addon via the loader's BUILTIN_ADDONS list. Depends
 * on krypton-userbind (StudentRecord lookup for the scope-hit check).
 *
 * See /Users/motricseven/Krypton/CLIENT_REQUIRED_CONTEST_DESIGN.md.
 */
import type { Context, ObjectId, Tdoc } from 'hydrooj';
import { withStudentReadiness } from 'hydrooj/src/handler/exam-readiness';
import { isUnscheduledDraft } from 'hydrooj/src/lib/set-publication';
import * as contestModel from 'hydrooj/src/model/contest';
import * as documentModel from 'hydrooj/src/model/document';
import domainModel from 'hydrooj/src/model/domain';
import { deleteExamFromVigilStrict } from 'hydrooj/src/service/vigil-bridge';
import { syncContestMirror } from './src/contest-sync';
import { ensureIndexes } from './src/db';
import { applyHandlers } from './src/handler';
import {
    assertActiveTeamSubmissionSession,
    assertActiveTeamVirtualPrintSession,
    clientSessionKeyFromSession,
    currentClientSession,
    deleteClientSessionByVigilSessionId,
    effectiveContestAccess,
    hitsParticipantScope,
    isValidClientSessionForContest,
    listActiveSessionsForContest,
    rebindVigilClientSessionContest,
    refreshActiveTeamSessionRoles,
    resolveSessionScopeOverrideContestIds,
    sessionHasScopeOverrideForContest,
} from './src/helpers';
import { bindStudentReadiness, enforceBoundClientHandler, getBrowserLockoutDecision } from './src/lockout';
import { getLockoutCacheGeneration, invalidateLockoutCache } from './src/lockout-cache';
import { migrationScripts } from './src/migration';

export * from './src/types';
export {
    assertActiveTeamSubmissionSession,
    assertActiveTeamVirtualPrintSession,
    clientSessionKeyFromSession,
    currentClientSession,
    deleteClientSessionByVigilSessionId,
    effectiveContestAccess,
    getBrowserLockoutDecision,
    getLockoutCacheGeneration,
    hitsParticipantScope,
    invalidateLockoutCache,
    isValidClientSessionForContest,
    listActiveSessionsForContest,
    rebindVigilClientSessionContest,
    refreshActiveTeamSessionRoles,
    resolveSessionScopeOverrideContestIds,
    sessionHasScopeOverrideForContest,
};

/**
 * Public face of the module — exposed on `global.Hydro.model.vigilguard`
 * so other hydrooj handlers (contest, problem, submit, exam-mode) can
 * gate on participant scope + client session without taking a hard
 * import dependency on this plugin.
 */
export const vigilGuardModel = {
    assertActiveTeamSubmissionSession,
    assertActiveTeamVirtualPrintSession,
    hitsParticipantScope,
    currentClientSession,
    clientSessionKeyFromSession,
    deleteClientSessionByVigilSessionId,
    isValidClientSessionForContest,
    listActiveSessionsForContest,
    rebindVigilClientSessionContest,
    refreshActiveTeamSessionRoles,
    resolveSessionScopeOverrideContestIds,
    sessionHasScopeOverrideForContest,
    effectiveContestAccess,
    getBrowserLockoutDecision,
    getLockoutCacheGeneration,
    invalidateLockoutCache,
};

export function apply(ctx: Context) {
    if ((global as any).Hydro?.model) (global as any).Hydro.model.vigilguard = vigilGuardModel;

    ensureIndexes().catch((e) => {
        console.error('[krypton-vigilguard] ensureIndexes failed:', e);
    });

    applyHandlers(ctx);

    // Install the lockout layer AFTER the `user` layer (which populates
    // `ctx.HydroContext.user`). The framework runs layers in registration
    // order; `user` is registered in `service/server.ts` during hydrooj
    // startup, so plugin `apply()` always runs after it.
    ctx.inject(['server'], ({ server }) => {
        server.addHandlerLayer('vigilguard:lockout', bindStudentReadiness(withStudentReadiness));
    });
    ctx.on('handler/before-prepare', enforceBoundClientHandler);

    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('vigilguard', migrationScripts);
    });

    // Bust the lockout cache when contests change. We can't be more
    // surgical than "per-domain flush" because the affected user set
    // depends on the contest's scope which the bus event doesn't carry.
    // Per-domain flush is cheap because the LRU eviction runs first.
    ctx.on('contest/add', async (data, docId) => {
        invalidateLockoutCache(data.domainId);
        if (data.vigilEnabled) await pushContestToVigilIfEnabled(data.domainId, docId);
    });
    ctx.on('contest/edit', async (tdoc, domainId, tid, _result, previousTdoc) => {
        invalidateLockoutCache(domainId);
        await pushContestToVigilFromTdoc(domainId, tid, tdoc, previousTdoc);
    });
    ctx.on('contest/del', async (domainId, tid, previousTdoc) => {
        invalidateLockoutCache(domainId);
        if (!previousTdoc?.vigilEnabled && !previousTdoc?.vigilDeletePending) return;
        try {
            await deleteExamFromVigilStrict(tid.toString());
        } catch (error) {
            throw syncFailure(domainId, tid, 'contest-delete', error);
        }
    });

    ctx.on('app/ready', () => {
        void syncEnabledContestsToVigil();
    });
}

export class ContestVigilSyncCommittedError extends Error {
    constructor(
        public readonly domainId: string,
        public readonly contestId: string,
        public readonly stage: string,
        cause: unknown,
    ) {
        const committedAction = stage === 'contest-delete' ? 'deleted' : 'saved';
        const recovery = stage === 'contest-delete' ? 'Retry removing its Vigil mirror after Vigil recovers.' : 'Open the saved contest and retry.';
        super(`Contest ${contestId} was ${committedAction} in domain ${domainId}, but Vigil synchronization failed at ${stage}. ${recovery}`, {
            cause,
        });
        this.name = 'ContestVigilSyncCommittedError';
    }
}

function syncFailure(domainId: string, tid: ObjectId, stage: string, error: unknown) {
    console.error('[krypton-vigilguard] Vigil sync failed', {
        domainId,
        tid: tid.toString(),
        stage,
        error: error instanceof Error ? error.message : String(error),
    });
    return new ContestVigilSyncCommittedError(domainId, tid.toString(), stage, error);
}

function deferUnscheduledDraft(tdoc: Tdoc): boolean {
    if (!isUnscheduledDraft(tdoc)) return false;
    console.info('[krypton-vigilguard] contest sync deferred until scheduling', { domainId: tdoc.domainId, tid: tdoc.docId });
    return true;
}

export async function pushContestToVigilIfEnabled(domainId: string, tid: ObjectId): Promise<void> {
    if (!domainId || !tid) return;
    try {
        const tdoc = await contestModel.get(domainId, tid);
        if (!tdoc.vigilEnabled || deferUnscheduledDraft(tdoc)) return;
        await syncContestMirror(domainId, tid, tdoc);
    } catch (error) {
        throw syncFailure(domainId, tid, 'contest-add', error);
    }
}

/**
 * Push enabled contests through the strict save boundary. A strict DELETE is
 * required only for an enabled → disabled transition; ordinary contests must
 * not depend on Vigil availability when they are saved.
 */
export async function pushContestToVigilFromTdoc(domainId: string, tid: ObjectId, tdoc: Tdoc, previousTdoc?: Tdoc): Promise<void> {
    if (!domainId || !tid || !tdoc) return;
    if (!tdoc.vigilEnabled && !previousTdoc?.vigilEnabled && !tdoc.vigilDeletePending) return;
    const stage = tdoc.vigilEnabled ? 'contest-edit-push' : 'contest-edit-delete';
    try {
        if (tdoc.vigilEnabled && deferUnscheduledDraft(tdoc)) return;
        await syncContestMirror(domainId, tid, tdoc);
        if (!tdoc.vigilEnabled || tdoc.vigilDeletePending) {
            await documentModel.set(domainId, documentModel.TYPE_CONTEST, tid, { vigilDeletePending: false });
        }
    } catch (error) {
        throw syncFailure(domainId, tid, stage, error);
    }
}

export const STARTUP_SYNC_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const STARTUP_SYNC_CONCURRENCY = 4;

export interface StartupVigilSyncDependencies {
    now(): Date;
    workerInstanceId(): string | undefined;
    listDomainIds(): Promise<string[]>;
    findContestsForDomain(domainId: string, recentCutoff: Date): Promise<Tdoc[]>;
    pushContest(domainId: string, tid: ObjectId, tdoc: Tdoc): Promise<void>;
    concurrency?: number;
    logger?: Pick<Console, 'log' | 'error'>;
}

export interface StartupVigilSyncSummary {
    skipped: boolean;
    checked: number;
    succeeded: number;
    failed: number;
}

function isPrimaryWorker(instanceId: string | undefined): boolean {
    return !instanceId || instanceId === '0';
}

const defaultStartupVigilSyncDependencies: StartupVigilSyncDependencies = {
    now: () => new Date(),
    workerInstanceId: () => process.env.NODE_APP_INSTANCE,
    listDomainIds: async () => {
        const domains = await domainModel.getMulti({}).project<{ _id: string }>({ _id: 1 }).toArray();
        return domains.map((domain) => domain._id).filter((id): id is string => typeof id === 'string' && id.length > 0);
    },
    findContestsForDomain: async (domainId, recentCutoff) => {
        const [activeOrRecent, deletePending] = await Promise.all([
            documentModel.coll
                .find({
                    domainId,
                    docType: documentModel.TYPE_CONTEST,
                    vigilEnabled: true,
                    $or: [
                        { endAt: { $gte: recentCutoff } },
                        { endAt: null },
                        { endAt: { $exists: false } },
                    ],
                })
                .toArray(),
            documentModel.coll
                .find({
                    domainId,
                    docType: documentModel.TYPE_CONTEST,
                    vigilDeletePending: true,
                })
                .toArray(),
        ]);
        return [...activeOrRecent, ...deletePending] as Tdoc[];
    },
    pushContest: (domainId, tid, tdoc) => pushContestToVigilFromTdoc(domainId, tid, tdoc),
    concurrency: STARTUP_SYNC_CONCURRENCY,
    logger: console,
};

export async function syncEnabledContestsToVigil(
    dependencies: Partial<StartupVigilSyncDependencies> = {},
): Promise<StartupVigilSyncSummary> {
    const deps: StartupVigilSyncDependencies = {
        ...defaultStartupVigilSyncDependencies,
        ...dependencies,
    };
    const log = deps.logger ?? console;
    if (!isPrimaryWorker(deps.workerInstanceId())) {
        return { skipped: true, checked: 0, succeeded: 0, failed: 0 };
    }

    try {
        const recentCutoff = new Date(deps.now().getTime() - STARTUP_SYNC_RECENT_WINDOW_MS);
        const domainIds = await deps.listDomainIds();
        const uniqueDocs: Array<{ domainId: string; tdoc: Tdoc }> = [];
        const seen = new Set<string>();

        for (const domainId of domainIds) {
            const docs = await deps.findContestsForDomain(domainId, recentCutoff);
            for (const tdoc of docs) {
                const effectiveDomainId = tdoc.domainId || domainId || 'system';
                const key = `${effectiveDomainId}:${String(tdoc.docId)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                uniqueDocs.push({ domainId: effectiveDomainId, tdoc });
            }
        }

        if (!uniqueDocs.length) {
            return { skipped: false, checked: 0, succeeded: 0, failed: 0 };
        }

        const concurrency = Math.min(Math.max(1, deps.concurrency ?? STARTUP_SYNC_CONCURRENCY), uniqueDocs.length);
        let cursor = 0;
        let succeeded = 0;
        let failed = 0;

        const runWorker = async () => {
            while (true) {
                const index = cursor;
                cursor += 1;
                if (index >= uniqueDocs.length) return;
                const { domainId, tdoc } = uniqueDocs[index];
                try {
                    await deps.pushContest(domainId, tdoc.docId, tdoc);
                    succeeded += 1;
                } catch (error) {
                    failed += 1;
                    log.error('[krypton-vigilguard] startup Vigil contest sync failed', {
                        domainId,
                        tid: String(tdoc.docId),
                        error: error instanceof Error ? error.message : String(error),
                    });
                }
            }
        };

        await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
        log.log(
            `[krypton-vigilguard] checked ${uniqueDocs.length} contest(s) for Vigil sync (succeeded=${succeeded}, failed=${failed})`,
        );
        return { skipped: false, checked: uniqueDocs.length, succeeded, failed };
    } catch (e: any) {
        log.error('[krypton-vigilguard] startup Vigil sync failed:', e?.message || e);
        return { skipped: false, checked: 0, succeeded: 0, failed: 1 };
    }
}
