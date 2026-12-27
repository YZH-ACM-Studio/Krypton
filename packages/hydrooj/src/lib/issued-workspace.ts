import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type { IssuedViews } from './issued-paper';
import { hasIndividualPaper, readLegacyWorkspaceEdition } from './legacy-paper-start';
import { applyIssuedView } from './student-pdict';

type Status = { startAt?: Date | null } | undefined | null;
type Official = { issuedStatements?: Record<number, string>; paperPids: number[] } | null;

/** Restore only the subset authorized by the current access check. A retake owns a new edition. */
export async function workspaceEdition(
    tdoc: Tdoc, uid: number, status: Status, round: Official, visible: number[],
): Promise<{ pids: number[]; views?: IssuedViews }> {
    if (!visible.length) return { pids: visible };
    const source = tdoc.setConfig ? round
        : hasIndividualPaper(tdoc) && status?.startAt instanceof Date
            ? await readLegacyWorkspaceEdition(tdoc, uid, status.startAt) : null;
    if (source?.issuedStatements === undefined) return { pids: visible };
    const permitted = new Set(visible);
    const pids = source.paperPids.filter((pid) => permitted.has(pid));
    if (pids.length !== visible.length || new Set(pids).size !== visible.length) {
        throw new ValidationError('pids', null, localizedErrorText`试卷题单已变化，请重新进入。`);
    }
    const { loadIssuedViews } = require('./issued-paper') as typeof import('./issued-paper');
    return { pids, views: await loadIssuedViews(tdoc, source.issuedStatements, pids) };
}

export async function restoreWorkspaceQuestion(
    tdoc: Tdoc, uid: number, status: Status, pdoc: Record<string, unknown> & { docId: number },
) {
    let round: Official = null;
    if (tdoc.setConfig) {
        const { listRounds, participantKey } = require('../model/set-round') as typeof import('../model/set-round');
        const rounds = await listRounds(tdoc.domainId, tdoc.docId, participantKey(uid));
        round = rounds.find((entry) => entry.state === 'open') ?? rounds.at(-1) ?? null;
        if (round && !round.paperPids.includes(pdoc.docId)) throw new ValidationError('pid');
    }
    const { views } = await workspaceEdition(tdoc, uid, status, round, [pdoc.docId]);
    applyIssuedView(pdoc, views);
}
