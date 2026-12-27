import { isPlainObject, normalizeExamPaperPids, TEACH_SCORED_CONTEST_RULES } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';

function hasIndividualPaper(tdoc: Tdoc) {
    return !tdoc.setConfig && tdoc.participationMode !== 'team'
        && (tdoc.rule === 'homework' || tdoc.rule === 'ledo' || TEACH_SCORED_CONTEST_RULES.includes(tdoc.rule));
}

export async function captureLegacyPaper(domainId: string, tdoc: Tdoc, pids: number[]) {
    if (tdoc.domainId !== domainId || !hasIndividualPaper(tdoc)) throw new ValidationError('contest');
    const issuedPaperPids = normalizeExamPaperPids(pids);
    if (issuedPaperPids.length !== pids.length) throw new ValidationError('pids');
    const { captureIssuedStatements } = require('./issued-paper') as typeof import('./issued-paper');
    const issuedStatements = await captureIssuedStatements(tdoc, issuedPaperPids);
    return { issuedPaperPids, issuedStatements };
}

/** The container can reorder a fixed paper. A drawn paper already has an independent frozen order. */
export function resolveLegacyIssuedPids(
    expected: number[], status: { issuedPaperPids?: unknown; issuedStatements?: unknown }, drawn: boolean,
): number[] {
    const { issuedPaperPids, issuedStatements } = status;
    if (issuedPaperPids === undefined && issuedStatements === undefined) return expected;
    if (!Array.isArray(issuedPaperPids) || !isPlainObject(issuedStatements)) throw new TypeError('legacy_paper_edition_incomplete');
    const issued = normalizeExamPaperPids(issuedPaperPids);
    const allowed = new Set(expected);
    if (issued.length !== issuedPaperPids.length || issued.length !== expected.length || issued.length !== Object.keys(issuedStatements).length
        || issued.some((pid, index) => !allowed.has(pid) || (drawn && expected[index] !== pid)
            || typeof issuedStatements[pid] !== 'string' || !issuedStatements[pid])) {
        throw new TypeError('legacy_paper_edition_conflict');
    }
    return issued;
}

/** Two entry points can open the same homework or contest concurrently. Only the first write owns the paper. */
export async function startLegacyClock(
    domainId: string, tdoc: Tdoc, uid: number, setStatus: typeof import('../model/contest').setStatus,
) {
    if (!hasIndividualPaper(tdoc)) {
        const startAt = new Date();
        await setStatus(domainId, tdoc.docId, uid, { startAt });
        return { startAt, wroteStart: true };
    }
    if (tdoc.rule === 'exam') throw new ValidationError('contest');
    const document = require('../model/document') as typeof import('../model/document');
    const issued = await captureLegacyPaper(domainId, tdoc, tdoc.pids);
    const startAt = new Date();
    const scope = { domainId, docType: document.TYPE_CONTEST, docId: tdoc.docId, uid, attend: 1 };
    const unstarted = { ...scope, startAt: null, issuedStatements: { $exists: false }, issuedPaperPids: { $exists: false } };
    const result = await document.collStatus.updateOne(
        { ...unstarted, 'journal.0': { $exists: false } },
        { $set: { startAt, ...issued } },
    );
    if (result.matchedCount === 1) return { startAt, wroteStart: true };
    // Some untimed attempts already have submissions before the first list visit. Their original edition is unknown.
    const resumed = await document.collStatus.updateOne(
        { ...unstarted, 'journal.0': { $exists: true } }, { $set: { startAt } },
    );
    if (resumed.matchedCount === 1) return { startAt, wroteStart: true };
    const current = await document.collStatus.findOne(scope, { projection: { startAt: 1 } });
    if (!(current?.startAt instanceof Date)) {
        throw new ValidationError('startAt', null, localizedErrorText`开卷状态已变化，请刷新后重新进入。`);
    }
    return { startAt: current.startAt, wroteStart: false };
}
