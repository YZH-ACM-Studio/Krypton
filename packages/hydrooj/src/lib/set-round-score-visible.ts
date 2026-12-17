import type { SetConfig } from '@hydrooj/common';
import type { Tdoc } from '../interface';
import ProblemModel from '../model/problem';
import type { RoundDoc } from '../model/set-round';
import { parseProblemConfigObject } from './problem-config';
import type { SetPermissionReader } from './set-permissions';
import { setProblemFact } from './set-problem-fact';
import { getSetResultVisibility } from './set-result-visibility';

/** A personal total is visible only if every active problem on the selected paper can reveal its score. */
export async function canShowFormalSetScore(tdoc: Tdoc, config: SetConfig, round: RoundDoc | null, permissionsFor: SetPermissionReader, now: Date): Promise<boolean> {
    if (!round?.paperPids.length || config.settings.experience?.hideTotalScore) return false;
    const permissions = await permissionsFor(config);
    if (permissions && (permissions.problems === 'hidden' || (!permissions.afterEnd && now >= tdoc.endAt))) return false;
    const activePids = round.paperPids.filter((pid) => !(!round.legacy?.scoreLocked && tdoc.setPoints?.[pid]?.excluded));
    if (!activePids.length) return true;
    const clock = { now, endAt: tdoc.endAt, roundClosedAt: round.closedAt };
    const visible = (fact: ReturnType<typeof setProblemFact>) => getSetResultVisibility(config.settings, fact, clock).score;
    const objective = visible({ kind: 'single', judged: false });
    if (objective === visible({ kind: 'programming', judged: true })) return objective;
    const problems = await ProblemModel.getMulti(tdoc.domainId, { docId: { $in: activePids } }, ['docId', 'problemKind', 'config']).toArray();
    if (problems.length !== activePids.length) throw new Error(`set_round_problem_missing: ${tdoc.domainId}/${tdoc.docId}/${round.roundNo}`);
    return problems.every((problem) => visible(setProblemFact({ ...problem, config: parseProblemConfigObject(problem) })));
}
