import { effectiveProblemKind, paperAwardForAttempt, paperPointEntry, scaleByContestProblemScore, type ProblemKind, type SetPaperPoints, type SetProblemFact } from '@hydrooj/common';

export function canSubmitSetPractice(kind: ProblemKind, config: unknown): kind is 'programming' | 'function' | 'program_fill' {
    if (kind !== 'programming' && kind !== 'function' && kind !== 'program_fill') return false;
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return false;
    const type = 'type' in config ? config.type : undefined;
    return type === undefined || type === 'default' || type === 'programming' || type === 'remote_judge'
        || (kind !== 'programming' && type === kind);
}

export function setPracticeAward(
    tdoc: { score?: unknown },
    points: SetPaperPoints | undefined,
    pid: number,
    raw: number,
    judgeMaxScore?: number | null,
): number {
    return points ? paperAwardForAttempt(paperPointEntry(points, pid), raw, judgeMaxScore) : scaleByContestProblemScore(tdoc, pid, raw);
}

function configMode(config: unknown): string | null {
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return null;
    const mode = (config as { mode?: unknown }).mode;
    return typeof mode === 'string' ? mode : null;
}

/** Text program-fill is an objective answer. Compile mode is judged code. Missing mode fails closed. */
export function setProblemFact(doc: { problemKind?: unknown; config?: unknown }): SetProblemFact {
    const kind: ProblemKind = effectiveProblemKind(doc);
    if (kind === 'programming' || kind === 'function') return { kind, judged: true };
    if (kind !== 'program_fill') return { kind, judged: false };
    const mode = configMode(doc.config);
    if (mode !== 'text' && mode !== 'compile') throw new TypeError('set_problem_mode_invalid');
    return { kind, judged: mode === 'compile' };
}
