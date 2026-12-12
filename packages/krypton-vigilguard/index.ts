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
import { isUnscheduledDraft } from 'hydrooj/src/lib/set-publication';
import * as contestModel from 'hydrooj/src/model/contest';
import * as documentModel from 'hydrooj/src/model/document';
import { deleteExamFromVigilStrict } from '../hydrooj/src/service/vigil-bridge';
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
    refreshActiveTeamSessionRoles,
} from './src/helpers';
import { enforceBoundClientHandler, getBrowserLockoutDecision, vigilGuardLockoutLayer } from './src/lockout';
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
    refreshActiveTeamSessionRoles,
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
    refreshActiveTeamSessionRoles,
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
        server.addHandlerLayer('vigilguard:lockout', vigilGuardLockoutLayer);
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

    ctx.on('app/started', async () => {
        await syncEnabledContestsToVigil();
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

async function syncEnabledContestsToVigil(): Promise<void> {
    try {
        const docs = await documentModel.coll
            .find({
                docType: documentModel.TYPE_CONTEST,
                vigilEnabled: true,
            })
            .toArray();
        for (const tdoc of docs) {
            await pushContestToVigilFromTdoc(tdoc.domainId || 'system', tdoc.docId, tdoc);
        }
        if (docs.length) console.log(`[krypton-vigilguard] checked ${docs.length} enabled contest(s) for Vigil sync`);
    } catch (e: any) {
        console.error('[krypton-vigilguard] startup Vigil sync failed:', e?.message || e);
    }
}
