import { projectSetDrawForStudent } from '@hydrooj/common';
import type { ProblemDict, Tdoc } from '../interface';
import { ValidationError } from '../error';
import { getParticipationMode, isTeamBatchFinalizationPending } from '../model/contest-participation';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import { storedSetConfigOrNull } from './set-publication';
import { projectStudentContestTdoc } from './exam-paper';
import { createSetPermissionReader } from './set-permissions';

/** Update only existing rows, including PID aliases used in record lists. */
export function projectIssuedTitles(pdict: ProblemDict, titles: ReadonlyMap<number, { title: string }>): ProblemDict {
    const result = { ...pdict };
    for (const [key, pdoc] of Object.entries(pdict)) {
        const issued = titles.get(pdoc.docId);
        if (issued) result[key] = { ...pdoc, title: issued.title };
    }
    return result;
}

export async function legacyProblemTitles(
    tdoc: Tdoc, paper: { issuedStatements?: Record<number, string> }, visible: number[], pdict: ProblemDict,
): Promise<ProblemDict> {
    const listed = visible.filter((pid) => pdict[pid]?.docId === pid);
    if (!listed.length || paper.issuedStatements === undefined) return pdict;
    const { loadIssuedTitles } = require('./issued-paper') as typeof import('./issued-paper');
    return projectIssuedTitles(pdict, await loadIssuedTitles(tdoc, paper.issuedStatements, listed));
}

/** The active/latest formal round owns its paper, including after hand-in and retries. */
export async function currentSetProblemPids(tdoc: Tdoc, uid: number, manager: boolean): Promise<number[] | null> {
    const config = storedSetConfigOrNull(tdoc);
    if (!config) return null;
    if (manager) return [...tdoc.pids];
    if (config.publication !== 'published') return [];
    const permissionsFor = createSetPermissionReader(tdoc.domainId, uid);
    const permissions = await permissionsFor(config);
    if (permissions && (permissions.problems === 'hidden' || (Date.now() >= tdoc.endAt.getTime() && !permissions.afterEnd))) return [];
    return withContestTeamReadBoundary(tdoc.domainId, tdoc.docId, async () => {
        let teamId;
        if (getParticipationMode(tdoc) === 'team') {
            if (isTeamBatchFinalizationPending(tdoc)) return [];
            const { getTeamByMember } = require('../model/contest-team') as typeof import('../model/contest-team');
            const team = await getTeamByMember(tdoc.domainId, tdoc.docId, uid);
            if (!team) return [];
            teamId = team.teamId;
        }
        const { readParticipantPaper } = require('../model/set-round') as typeof import('../model/set-round');
        const paper = await readParticipantPaper(tdoc.domainId, tdoc.docId, uid, teamId);
        if (!paper) return [];
        if (paper.some((pid) => !tdoc.pids.includes(pid))) throw new ValidationError('pids');
        return paper;
    });
}

export async function projectCurrentSetTdoc(tdoc: Tdoc, uid: number, manager: boolean,
    legacyStatus?: Parameters<typeof projectStudentContestTdoc>[1], authorizedPracticePids?: number[]): Promise<Tdoc> {
    const pids = tdoc.setConfig && authorizedPracticePids ? authorizedPracticePids : await currentSetProblemPids(tdoc, uid, manager);
    if (pids === null || manager) return projectStudentContestTdoc(tdoc, legacyStatus, manager);
    const visible = new Set(pids);
    const copy = { ...tdoc, pids };
    delete copy.hintOverrides;
    const config = storedSetConfigOrNull(tdoc)!;
    const { authorization: _authorization, ...settings } = config.settings;
    copy.setConfig = { ...config, settings: {
        ...settings, draw: projectSetDrawForStudent(settings.draw),
        ...(settings.experience ? { experience: { ...settings.experience, announcement: '' } } : {}),
    } };
    if (tdoc.setPoints) copy.setPoints = Object.fromEntries(Object.entries(tdoc.setPoints).filter(([pid]) => visible.has(Number(pid))));
    if (tdoc.score) copy.score = Object.fromEntries(Object.entries(tdoc.score).filter(([pid]) => visible.has(Number(pid))));
    if (tdoc.balloon) copy.balloon = Object.fromEntries(Object.entries(tdoc.balloon).filter(([pid]) => visible.has(Number(pid))));
    for (const field of ['autoHideProblemPids', 'autoHidePendingPids'] as const) {
        if (Array.isArray(tdoc[field])) copy[field] = tdoc[field].filter((pid) => visible.has(pid));
    }
    return copy;
}
