import type { Filter } from 'mongodb';
import type { ProblemDict, ProblemDoc, User } from '../interface';
import { PERM, PRIV, STATUS } from '@hydrooj/common';
import type { ProblemAclUser } from '../model/problem-access';

export interface UserSolutionSummary {
    _id: unknown;
    docId: unknown;
    parentId: number;
    owner: number;
    vote: number;
}

export interface UserSolutionsViewer {
    _id: number;
    hasPriv(priv: number): boolean;
    hasPerm(...perms: bigint[]): boolean;
}

export function userSolutionViewMode(actor: UserSolutionsViewer): 'all' | 'accepted_only' | 'none' {
    if (
        actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || actor.hasPerm(PERM.PERM_EDIT_PROBLEM)
        || actor.hasPerm(PERM.PERM_VIEW_PROBLEM_SOLUTION)
    ) {
        return 'all';
    }
    if (actor.hasPerm(PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT)) {
        return 'accepted_only';
    }
    return 'none';
}

export function projectUserSolutionSummary(doc: {
    _id?: unknown;
    docId?: unknown;
    parentId?: unknown;
    owner?: unknown;
    vote?: unknown;
}): UserSolutionSummary {
    if (typeof doc.parentId !== 'number' || !Number.isSafeInteger(doc.parentId) || doc.parentId <= 0) {
        throw new TypeError('user_solution_parent_id_invalid');
    }
    if (typeof doc.owner !== 'number' || !Number.isSafeInteger(doc.owner)) {
        throw new TypeError('user_solution_owner_invalid');
    }
    const vote = typeof doc.vote === 'number' && Number.isFinite(doc.vote) ? doc.vote : 0;
    return {
        _id: doc._id,
        docId: doc.docId ?? doc._id,
        parentId: doc.parentId,
        owner: doc.owner,
        vote,
    };
}

export interface ViewableUserSolutionsDeps {
    listSolutionParentIds: (domainId: string, uid: number) => Promise<number[]>;
    getViewableProblems: (
        domainId: string,
        pids: number[],
        viewer: User & ProblemAclUser,
        projection: readonly (keyof ProblemDoc)[],
    ) => Promise<ProblemDict>;
    getAcceptedProblemIds: (domainId: string, viewerUid: number, pids: number[]) => Promise<number[]>;
    projection: readonly (keyof ProblemDoc)[];
}

export async function resolveViewableUserSolutionProblems(
    deps: ViewableUserSolutionsDeps,
    domainId: string,
    targetUid: number,
    viewer: User & ProblemAclUser,
): Promise<{ mode: 'all' | 'accepted_only' | 'none'; viewablePids: number[]; pdict: ProblemDict }> {
    const mode = userSolutionViewMode(viewer);
    if (mode === 'none') return { mode, viewablePids: [], pdict: {} };
    const rawParentIds = await deps.listSolutionParentIds(domainId, targetUid);
    const uniqueParentIds = Array.from(
        new Set(rawParentIds.filter((pid): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0)),
    );
    if (!uniqueParentIds.length) return { mode, viewablePids: [], pdict: {} };

    const viewableDict = await deps.getViewableProblems(domainId, uniqueParentIds, viewer, deps.projection);
    let allowedPids = uniqueParentIds.filter((pid) => Object.hasOwn(viewableDict, String(pid)));
    if (mode === 'accepted_only' && allowedPids.length) {
        const accepted = new Set(await deps.getAcceptedProblemIds(domainId, viewer._id, allowedPids));
        allowedPids = allowedPids.filter((pid) => accepted.has(pid));
    }
    if (!allowedPids.length) return { mode, viewablePids: [], pdict: {} };

    const pdict: ProblemDict = {};
    for (const pid of allowedPids) {
        if (viewableDict[pid]) pdict[pid] = viewableDict[pid];
    }
    return { mode, viewablePids: allowedPids, pdict };
}

export function pickProblemDictForSolutions(pdict: ProblemDict, psdocs: readonly { parentId: number }[]): ProblemDict {
    const result: ProblemDict = {};
    for (const ps of psdocs) {
        const pdoc = pdict[ps.parentId];
        if (pdoc) result[ps.parentId] = pdoc;
    }
    return result;
}

export function viewableSolutionFilter(viewablePids: readonly number[]): Filter<any> {
    return { parentId: { $in: [...viewablePids] } };
}

export const USER_SOLUTION_SUMMARY_PROJECTION = {
    _id: 1,
    docId: 1,
    parentId: 1,
    owner: 1,
    vote: 1,
} as const;

export const ACCEPTED_SOLUTION_STATUS = STATUS.STATUS_ACCEPTED;
