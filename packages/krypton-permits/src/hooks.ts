/** Lifecycle hooks. Every write delegates to the fenced ACL model. */
import type { Context, ProblemDoc } from 'hydrooj';
import { permitsModel } from './model';

export function isLegacyPublishTransition(
    pdoc: Pick<ProblemDoc, 'authoringMode' | 'hidden'> | null | undefined,
    previous?: { hidden?: boolean },
): boolean {
    return pdoc?.authoringMode !== 'managed' && previous?.hidden === true && pdoc?.hidden === false;
}

async function isVirtualAccountUid(uid: number): Promise<boolean> {
    if (!Number.isSafeInteger(uid) || uid <= 0) return false;
    const hydro = (globalThis as {
        Hydro?: {
            model?: {
                virtualAccount?: {
                    getVirtualAccountByUid?: (id: number) => Promise<unknown>;
                };
                user?: {
                    coll?: {
                        findOne?: (
                            filter: Record<string, unknown>,
                            options?: Record<string, unknown>,
                        ) => Promise<{ isVirtual?: unknown } | null>;
                    };
                };
            };
        };
    }).Hydro;
    const getVirtual = hydro?.model?.virtualAccount?.getVirtualAccountByUid;
    if (typeof getVirtual === 'function') {
        return Boolean(await getVirtual(uid));
    }
    const userColl = hydro?.model?.user?.coll;
    if (typeof userColl?.findOne === 'function') {
        const doc = await userColl.findOne({ _id: uid }, { projection: { isVirtual: 1 } });
        return doc?.isVirtual === true;
    }
    return false;
}

export async function resolveLegacyPublishActor(
    previous?: { hidden?: boolean; actor?: unknown },
    checkVirtualUid: (uid: number) => Promise<boolean> = isVirtualAccountUid,
): Promise<number> {
    const rawActor = previous?.actor;
    if (typeof rawActor !== 'number' || !Number.isSafeInteger(rawActor) || rawActor <= 0) {
        return 0;
    }
    if (await checkVirtualUid(rawActor)) {
        return 0;
    }
    return rawActor;
}

export function attachHooks(ctx: Context) {
    ctx.on('problem/edit', async (pdoc, writeClaimRequestId, previous) => {
        const prevState = previous as { hidden?: boolean; actor?: unknown } | undefined;
        if (!pdoc?.domainId || !isLegacyPublishTransition(pdoc, prevState)) return;
        // Managed publish clears verifiers before the visibility mutation so
        // audit persistence and ACL cleanup are fail-closed. This hook remains
        // only for unchanged legacy publish behavior.
        const actor = await resolveLegacyPublishActor(prevState);
        await permitsModel.clearVerifiersForProblem(pdoc.domainId, pdoc.docId, {
            requestId: `problem-publish:${pdoc.domainId}:${pdoc.docId}`,
            actor,
            writeClaimRequestId,
        });
    });

    // Run before destructive work starts. The downstream `problem/delete`
    // event is parallel with ProblemDoc deletion and is too late to verify the
    // legacy mirror deterministically.
    ctx.on('problem/before-del', async (domainId, docId, writeClaimRequestId, context) => {
        if (context?.kind === 'managed-draft-creation-cleanup') {
            await permitsModel.assertManagedDraftCreationCleanupComplete(
                domainId,
                docId,
                context.creator,
                {
                    documentId: context.documentId,
                    publicPid: context.publicPid,
                    owner: context.owner,
                },
                context.writeClaimRequestId,
            );
            return;
        }
        await permitsModel.clearForProblem(domainId, docId, {
            requestId: `problem-hard-delete:${domainId}:${docId}`,
            writeClaimRequestId,
        });
    });

    ctx.on('contest/edit', async (tdoc, _domainId, _tid, _result, previous) => {
        if (!tdoc?._id || !tdoc.domainId) return;
        // The invitation handler owns the grant, including its actor, role and note.
        // Changing the problem list still requires a full source reconciliation.
        // Unrelated edits on contests with no verifiers before or after skip sync completely.
        const prevPids = previous?.pids || [];
        const nextPids = tdoc.pids || [];
        const prevVerifiers = previous?.verifiers || [];
        const nextVerifiers = tdoc.verifiers || [];
        const teachCollab = (globalThis as {
            Hydro?: {
                model?: {
                    teachCollaborator?: {
                        listActiveSyncVerifyUids?: (
                            domainId: string,
                            docType: 30 | 40,
                            docId: typeof tdoc._id,
                        ) => Promise<{ activeUids: number[]; managedUids: number[] }>;
                    };
                };
            };
        }).Hydro?.model?.teachCollaborator;
        const collabSync =
            typeof teachCollab?.listActiveSyncVerifyUids === 'function'
                ? await teachCollab.listActiveSyncVerifyUids(tdoc.domainId, 30, tdoc._id)
                : { activeUids: [], managedUids: [] };
        const managedSet = new Set(collabSync.managedUids);
        const effectiveVerifiers = Array.from(
            new Set([
                ...nextVerifiers.filter((uid) => !managedSet.has(uid)),
                ...collabSync.activeUids,
            ]),
        );
        const samePids = prevPids.length === nextPids.length && prevPids.every((pid, i) => nextPids[i] === pid);
        const hasManagedOrActiveCollab = collabSync.managedUids.length > 0 || collabSync.activeUids.length > 0;
        if (
            previous &&
            samePids &&
            !hasManagedOrActiveCollab &&
            ((nextVerifiers.length === prevVerifiers.length + 1 && prevVerifiers.every((uid, i) => nextVerifiers[i] === uid)) ||
                (prevVerifiers.length === 0 && nextVerifiers.length === 0))
        ) {
            return;
        }
        if (previous && samePids && hasManagedOrActiveCollab && nextVerifiers.length === prevVerifiers.length && prevVerifiers.every((uid, i) => nextVerifiers[i] === uid)) {
            return;
        }
        await permitsModel.syncContestCurrentPids(tdoc.domainId, tdoc._id, nextPids, effectiveVerifiers, tdoc.owner || 0, {
            requestId: `contest-edit:${tdoc.domainId}:${tdoc._id.toHexString()}`,
        });
    });

    ctx.on('contest/del', async (domainId, tid) => {
        await permitsModel.revokeContestAll(domainId, tid, {
            requestId: `contest-delete:${domainId}:${tid.toHexString()}`,
        });
    });
}
