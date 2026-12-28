import { createHash } from 'node:crypto';
import { hasTeachPaperScores } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type { IssuedViews } from './issued-paper';
import { hasIndividualPaper, readLegacyWorkspaceEdition } from './legacy-paper-start';
import { applyIssuedView } from './student-pdict';

type Status = { startAt?: Date | null } | undefined | null;
type Official = { _id?: ObjectId; issuedStatements?: Record<number, string>; paperPids: number[] } | null;
const logger = new Logger('issued-workspace');

export interface WorkspaceEdition {
    pids: number[];
    views?: IssuedViews;
    paperVersion?: string;
}

/** Only papers without a statement archive may read a current attachment without a version. */
export async function workspaceFileEdition(
    tdoc: Tdoc, uid: number, status: Status, pid: number, filename: string, expectedVersion?: string,
) {
    const { views, paperVersion } = await rawWorkspaceQuestion(tdoc, uid, status, pid);
    if (!views && expectedVersion === undefined) return undefined;
    const edition = views?.get(pid)?.fileEditions?.get(filename);
    if (expectedVersion !== paperVersion || (views && (!edition || edition === 'unverified'))) {
        logger.warn('attachment rejected domain=%s tid=%s uid=%d pid=%d reason=%s', tdoc.domainId, tdoc.docId, uid, pid,
            expectedVersion !== paperVersion ? 'paper_changed' : 'missing_file_version');
        const { attachmentVersionConflict } = require('./problem-attachment') as typeof import('./problem-attachment');
        throw attachmentVersionConflict(pid);
    }
    return edition;
}

export async function legacyWorkspacePaper(tdoc: Tdoc, uid: number, status: Status) {
    if (!hasIndividualPaper(tdoc) || !(status?.startAt instanceof Date)) return null;
    return readLegacyWorkspaceEdition(tdoc, uid, status.startAt);
}

/** Preserve the order of the issued paper without adding any questions to the authorized subset. */
export function issuedProblemOrder(source: Official, visible: number[]): number[] {
    if (source?.issuedStatements === undefined) return visible;
    const permitted = new Set(visible);
    const pids = source.paperPids.filter((pid) => permitted.has(pid));
    if (pids.length !== visible.length || new Set(pids).size !== visible.length) {
        throw new ValidationError('pids', null, localizedErrorText`试卷题单已变化，请重新进入。`);
    }
    return pids;
}

async function readEdition(tdoc: Tdoc, uid: number, status: Status, source: Official, visible: number[]): Promise<WorkspaceEdition> {
    const attempt = tdoc.setConfig ? source?._id : status?.startAt;
    if (source?.issuedStatements === undefined && (!attempt || tdoc.participationMode === 'team'
        || !hasTeachPaperScores(tdoc.rule, tdoc.setConfig?.settings.codePolicy))) return { pids: visible };
    // Bind the whole paper, even on single-question reads. Keep the internal archive keys off student URLs.
    const paperVersion = createHash('sha256').update(JSON.stringify([
        tdoc.domainId, tdoc.docId, uid, attempt, source?.issuedStatements,
    ])).digest('hex');
    if (source?.issuedStatements === undefined) return { pids: visible, paperVersion };
    const pids = issuedProblemOrder(source, visible);
    const { loadIssuedViews } = require('./issued-paper') as typeof import('./issued-paper');
    return { pids, paperVersion, views: await loadIssuedViews(tdoc, source.issuedStatements, pids) };
}

export async function workspaceEdition(
    tdoc: Tdoc, uid: number, status: Status, round: Official, visible: number[],
): Promise<WorkspaceEdition> {
    if (!visible.length) return { pids: visible };
    return readEdition(tdoc, uid, status, tdoc.setConfig ? round : await legacyWorkspacePaper(tdoc, uid, status), visible);
}

export async function rawWorkspaceQuestion(
    tdoc: Tdoc, uid: number, status: Status, pid: number, navigation?: Pick<Tdoc, 'pids'>,
) {
    let source: Official;
    if (tdoc.setConfig) {
        const { listRounds, participantKey } = require('../model/set-round') as typeof import('../model/set-round');
        const rounds = await listRounds(tdoc.domainId, tdoc.docId, participantKey(uid));
        source = rounds.find((entry) => entry.state === 'open') ?? rounds.at(-1) ?? null;
        if (source && !source.paperPids.includes(pid)) throw new ValidationError('pid');
    } else source = await legacyWorkspacePaper(tdoc, uid, status);
    const edition = await readEdition(tdoc, uid, status, source, [pid]);
    if (navigation && !tdoc.setConfig) navigation.pids = issuedProblemOrder(source, navigation.pids);
    return edition;
}

export async function restoreWorkspaceQuestion(
    tdoc: Tdoc, uid: number, status: Status, pdoc: Record<string, unknown> & { docId: number }, navigation?: Pick<Tdoc, 'pids'>,
) {
    const edition = await rawWorkspaceQuestion(tdoc, uid, status, pdoc.docId, navigation);
    applyIssuedView(pdoc, edition.views);
    return edition;
}
