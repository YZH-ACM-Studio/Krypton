import Queue from 'p-queue';
import { addJudgeScores, JudgeResultBody, NormalizedCase, NormalizedSubtask, STATUS } from '@hydrooj/common';
import { getConfig } from './config';
import { FormatError } from './error';
import { Context, ContextSubTask } from './judge/interface';

interface Task {
    compile: () => Promise<void>;
    judgeCase: (c: NormalizedCase) => (ctx: Context, ctxSubtask: ContextSubTask) => Promise<JudgeResultBody['case']>;
}

const Score = {
    sum: addJudgeScores,
    max: Math.max,
    min: Math.min,
};

// Normalization puts prerequisites first. A failed group keeps its own
// partial credit, while every group that depends on it is excluded.
function propagateDependencyFailure(ctx: Context, subtask: NormalizedSubtask) {
    if (!subtask.if?.some((id) => ctx.failed[id])) return false;
    ctx.failed[subtask.id] = true;
    return true;
}

function cancelSubtaskCases(ctx: Context, subtask: NormalizedSubtask) {
    if (ctx.errored || ctx.config.detail === 'none') return;
    for (const c of subtask.cases) {
        ctx.next({
            case: {
                id: c.id,
                status: STATUS.STATUS_CANCELED,
                subtaskId: subtask.id,
                score: 0,
                time: 0,
                memory: 0,
                message: '',
            },
            addProgress: 100 / ctx.config.count,
        });
    }
}

function judgeSubtask(subtask: NormalizedSubtask, judgeCase: Task['judgeCase']) {
    return async (ctx: Context) => {
        subtask.type ||= 'min';
        const ctxSubtask = {
            subtask,
            status: 0,
            score: subtask.type === 'min' ? subtask.score : 0,
            maxAccepted: false,
        };
        const errorState: { hasError: boolean; firstError: unknown } = { hasError: false, firstError: undefined };
        const cases: Promise<void>[] = [];
        for (const cid in subtask.cases) {
            const runner = judgeCase(subtask.cases[cid]);
            cases.push(
                ctx.queue.add(async () => {
                    if (ctx.errored) return;
                    const res =
                        (subtask.type === 'min' && ctxSubtask.score === 0 && ctxSubtask.status > STATUS.STATUS_ACCEPTED) ||
                        ctxSubtask.maxAccepted ||
                        subtask.if?.some((id) => ctx.failed[id])
                            ? {
                                  id: subtask.cases[cid].id,
                                  status: STATUS.STATUS_CANCELED,
                                  subtaskId: subtask.id,
                                  score: 0,
                                  time: 0,
                                  memory: 0,
                                  message: '',
                              }
                            : await (async () => {
                                  try {
                                      using span = ctx.startChildSpan('judge.case', { id: subtask.cases[cid].id, subtaskId: subtask.id });
                                      const r = await runner(ctx, ctxSubtask);
                                      span.setAttributes({ status: r?.status, time: r?.time, memory: r?.memory });
                                      return r;
                                  } catch (e) {
                                      ctx.errored = true;
                                      if (!errorState.hasError) {
                                          errorState.firstError = e;
                                          errorState.hasError = true;
                                      }
                                      throw e;
                                  }
                              })();
                    if (ctx.errored) return;
                    if (res?.status !== STATUS.STATUS_CANCELED) {
                        ctxSubtask.score = Score[ctxSubtask.subtask.type](ctxSubtask.score, res.score);
                        ctxSubtask.status = Math.max(ctxSubtask.status, res.status);
                        if (subtask.type === 'max') {
                            ctxSubtask.maxAccepted ||= res.status === STATUS.STATUS_ACCEPTED && res.score === subtask.score;
                        } else if (ctxSubtask.status > STATUS.STATUS_ACCEPTED) ctx.failed[subtask.id] = true;
                        ctx.total_time += res.time;
                        ctx.total_memory = Math.max(ctx.total_memory, res.memory);
                    }
                    if (!ctx.errored && ctx.config.detail !== 'none') {
                        ctx.next({ ...(res ? { case: res } : {}), addProgress: 100 / ctx.config.count });
                    }
                }),
            );
        }
        const settledCases = await Promise.allSettled(cases);
        for (const item of settledCases) {
            if (item.status === 'rejected') {
                ctx.errored = true;
                if (!errorState.hasError) {
                    errorState.firstError = item.reason;
                    errorState.hasError = true;
                }
            }
        }
        if (errorState.hasError) throw errorState.firstError;
        if (subtask.type === 'max') {
            // Only settle dependency failure once all in-flight cases have finished.
            // A full pass supersedes a contestant error, never a judge or checker error.
            if (ctxSubtask.maxAccepted && ctxSubtask.status <= STATUS.STATUS_RUNTIME_ERROR) ctxSubtask.status = STATUS.STATUS_ACCEPTED;
            if (ctxSubtask.status > STATUS.STATUS_ACCEPTED) ctx.failed[subtask.id] = true;
        }
        return {
            type: ctxSubtask.subtask.type,
            score: ctxSubtask.score,
            status: ctxSubtask.status,
        };
    };
}

export const runFlow = async (ctx: Context, task: Task) => {
    if (!ctx.config.subtasks.length) throw new FormatError('Problem data not found.');
    const empty = ctx.config.subtasks.find((subtask) => !subtask.cases.length);
    if (empty) throw new FormatError('Subtask {0} has no test cases.', [empty.id]);
    ctx.next({ status: STATUS.STATUS_COMPILING });
    await task.compile();
    ctx.next(ctx.meta.hackRejudge ? { status: STATUS.STATUS_JUDGING } : { status: STATUS.STATUS_JUDGING, progress: 0 });
    ctx.total_status = 0;
    ctx.total_score = 0;
    ctx.total_memory = 0;
    ctx.total_time = 0;
    ctx.rerun = getConfig('rerun') || 0;
    ctx.queue = new Queue({ concurrency: getConfig('singleTaskParallelism') });
    ctx.failed = {};
    if (ctx.meta.hackRejudge) {
        const subtask = ctx.config.subtasks.find((i) => i.cases.find((j) => j.input.endsWith(ctx.meta.hackRejudge)));
        const ctxSubtask = {
            subtask,
            status: STATUS.STATUS_ACCEPTED,
            score: subtask.type === 'min' ? subtask.score : 0,
        };
        const runner = task.judgeCase(subtask.cases.find((i) => i.input.endsWith(ctx.meta.hackRejudge)));
        const res = await runner(ctx, ctxSubtask);
        if (res) ctx.next({ case: res });
        if (res?.status !== STATUS.STATUS_ACCEPTED) {
            ctx.failed[subtask.id] = true;
            for (const item of ctx.config.subtasks) {
                if (item === subtask || propagateDependencyFailure(ctx, item)) continue;
                ctx.total_score = addJudgeScores(ctx.total_score, item.score);
            }
            ctx.end({ status: STATUS.STATUS_HACKED, score: ctx.total_score });
        } else {
            ctx.next({ status: STATUS.STATUS_ACCEPTED });
            ctx.end({ nop: true });
        }
    } else {
        const settled = new Map<number, { promise: Promise<void>; resolve: () => void }>();
        for (const subtask of ctx.config.subtasks) {
            let resolve!: () => void;
            const promise = new Promise<void>((r) => {
                resolve = r;
            });
            settled.set(subtask.id, { promise, resolve });
        }
        let firstError: unknown;
        let hasError = false;
        let subtaskOutcomes: PromiseSettledResult<{ type: string; score: number; status: number }>[];
        try {
            subtaskOutcomes = await Promise.allSettled(
                ctx.config.subtasks.map(async (value) => {
                    const deps = (value.if || [])
                        .map((id) => settled.get(id)?.promise)
                        .filter((p): p is Promise<void> => Boolean(p));
                    try {
                        if (deps.length) await Promise.all(deps);
                        if (ctx.errored || propagateDependencyFailure(ctx, value)) {
                            cancelSubtaskCases(ctx, value);
                            return {
                                type: value.type || 'min',
                                score: 0,
                                status: STATUS.STATUS_CANCELED,
                            };
                        }
                        return await judgeSubtask(value, task.judgeCase)(ctx);
                    } catch (e) {
                        ctx.errored = true;
                        if (!hasError) {
                            firstError = e;
                            hasError = true;
                        }
                        throw e;
                    } finally {
                        settled.get(value.id)?.resolve();
                    }
                }),
            );
            for (const outcome of subtaskOutcomes) {
                if (outcome.status === 'rejected') {
                    ctx.errored = true;
                    if (!hasError) {
                        firstError = outcome.reason;
                        hasError = true;
                    }
                }
            }
        } finally {
            await ctx.queue.onIdle();
        }
        if (hasError) throw firstError;
        const results = subtaskOutcomes.map(
            (outcome) => (outcome as PromiseFulfilledResult<{ type: string; score: number; status: number }>).value,
        );
        const infos = {};
        for (const [index, value] of ctx.config.subtasks.entries()) {
            if (propagateDependencyFailure(ctx, value)) continue;
            const result = results[index];
            infos[value.id] = result;
            ctx.total_score = addJudgeScores(ctx.total_score, result.score);
            ctx.total_status = Math.max(ctx.total_status, result.status);
        }
        ctx.end({
            status: ctx.total_status,
            score: ctx.total_score,
            time: Math.floor(ctx.total_time * 1000000) / 1000000,
            memory: ctx.total_memory,
            subtasks: infos,
        });
    }
};
