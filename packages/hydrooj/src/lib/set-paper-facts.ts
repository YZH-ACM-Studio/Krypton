import { judgePointMaximum, type SetProblemFact } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type ProblemModel from '../model/problem';
import { parseProblemConfigObject } from './problem-config';
import { setProblemFact } from './set-problem-fact';

/** Scoring and feedback use the local problem kind, including the raw program-fill mode. */
export async function loadSetProblemFacts(model: Pick<typeof ProblemModel, 'getMulti'>, domainId: string, pids: number[]) {
    const facts = new Map<number, SetProblemFact>();
    if (!pids.length) return facts;
    const docs = await model.getMulti(domainId, { docId: { $in: pids } }, ['docId', 'problemKind', 'config']).toArray();
    for (const doc of docs) {
        const config = doc.problemKind === 'program_fill' ? parseProblemConfigObject(doc) : undefined;
        facts.set(doc.docId, setProblemFact({ problemKind: doc.problemKind, config }));
    }
    for (const pid of pids) {
        if (!facts.has(pid)) throw new ValidationError('pid', null, localizedErrorText`题目不存在，不能计算这一轮成绩。`);
    }
    return facts;
}

export function judgedProblemIds(facts: ReadonlyMap<number, SetProblemFact>) {
    return new Set([...facts].filter(([, fact]) => fact.judged).map(([pid]) => pid));
}

export async function loadPaperProblemFacts(model: Pick<typeof ProblemModel, 'getList'>, domainId: string, pids: number[]) {
    const docs = await model.getList(domainId, pids, true, true, ['docId', 'config', 'problemKind'], true);
    return new Map(pids.map((pid) => {
        const doc = docs[pid];
        if (!doc) throw new TypeError(`set_paper_problem_missing:${domainId}/${pid}`);
        const fact = setProblemFact(doc);
        return [pid, { ...fact, rawMax: judgePointMaximum(fact.kind, doc.config) }];
    }));
}
