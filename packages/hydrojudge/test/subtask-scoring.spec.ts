import { strict as assert } from 'node:assert';
import { after, afterEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { trace } from '@opentelemetry/api';
import { JudgeResultBody, STATUS, SubtaskConfig, SubtaskType } from '@hydrooj/common';
import { FormatError } from '../src/error';
import type { Context } from '../src/judge/interface';

const configPath = require.resolve('../src/config.ts');
const previousConfig = require.cache[configPath];
let parallelism = 2;
require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: { getConfig: (key: string) => key === 'singleTaskParallelism' ? parallelism : 0 },
} as NodeModule;
const { default: readCases } = require('../src/cases') as typeof import('../src/cases');
const { runFlow } = require('../src/flow') as typeof import('../src/flow');
after(() => {
    if (previousConfig) require.cache[configPath] = previousConfig;
    else delete require.cache[configPath];
});

const testcase = { input: '/dev/null', output: '/dev/null' };
const load = (subtasks: SubtaskConfig[]) => readCases(__dirname, { subtasks }, {
    trusted: true, next() {}, isSelfSubmission: false, key: '', lang: 'cpp',
});

async function judge(subtasks: SubtaskConfig[], rejectCase?: number | ((id: number) => Promise<STATUS>), hackRejudge?: string) {
    let result: Partial<JudgeResultBody>;
    const ctx: Partial<Context> = {
        config: await load(subtasks),
        meta: { problemOwner: 1, hackRejudge },
        next() {},
        end(body: Partial<JudgeResultBody>) { result = body; },
        startChildSpan(name: string) {
            const span = trace.getTracer('test').startSpan(name);
            return Object.assign(span, { [Symbol.dispose]: () => span.end() });
        },
    };
    await runFlow(ctx as Context, {
        compile: async () => undefined,
        judgeCase: ({ id, score }) => async () => {
            const status = typeof rejectCase === 'function' ? await rejectCase(id)
                : id === rejectCase ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_ACCEPTED;
            return { id, time: 0, memory: 0, message: '', status, score: status === STATUS.STATUS_ACCEPTED ? score : 0 };
        },
    });
    return result;
}

describe('subtask scoring', () => {
    afterEach(() => { parallelism = 2; });

    const maxTasks = [
        { id: 1, score: 10, cases: [{ ...testcase, id: 1 }] },
        { id: 2, score: 40, type: SubtaskType.max, cases: [{ ...testcase, id: 2 }, { ...testcase, id: 3 }] },
        { id: 3, score: 50, if: [2], cases: [{ ...testcase, id: 4 }] },
    ];

    it('settles a max group and its dependants identically for skipped, early and late wrong answers', async () => {
        for (const [concurrency, slow] of [[1, 0], [2, 1], [2, 2], [2, 3]]) {
            parallelism = concurrency;
            const started: number[] = [];
            const result = await judge(maxTasks, async (id) => {
                started.push(id);
                if (id === slow || (slow === 3 && id === 2)) await setImmediate();
                return id === 3 ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_ACCEPTED;
            });
            assert.equal(started.includes(3), slow === 2 || slow === 3);
            assert.equal(result.status, STATUS.STATUS_ACCEPTED);
            assert.equal(result.subtasks[2].status, STATUS.STATUS_ACCEPTED);
            assert.equal(result.score, 100);
        }
    });

    it('keeps max groups failed when no case passes or an in-flight checker reports a system error', async () => {
        for (const failure of [STATUS.STATUS_WRONG_ANSWER, STATUS.STATUS_SYSTEM_ERROR]) {
            const result = await judge(maxTasks, async (id) => {
                if (id === 3) return failure;
                if (id === 2) {
                    await setImmediate();
                    if (failure === STATUS.STATUS_WRONG_ANSWER) return failure;
                }
                return STATUS.STATUS_ACCEPTED;
            });
            assert.equal(result.status, failure);
            assert.equal(result.subtasks[3], undefined);
        }
    });

    it('only short-circuits max groups at the highest achievable case score, even for legacy budgets', async () => {
        for (const [first, second, maximum] of [[40, 80, 80], [10, 20, 20], [20, undefined, 40], [undefined, 20, 40], [10, 40, 40]]) {
            const tasks = [maxTasks[0], {
                ...maxTasks[1], cases: [{ ...testcase, id: 2, score: first }, { ...testcase, id: 3, score: second }],
            }, maxTasks[2]];
            for (const slow of [1, 2]) {
                const result = await judge(tasks, async (id) => {
                    if (id === slow) await setImmediate();
                    return STATUS.STATUS_ACCEPTED;
                });
                assert.equal(result.status, STATUS.STATUS_ACCEPTED);
                assert.equal(result.subtasks[2].score, maximum);
                assert.equal(result.score, 60 + maximum);
            }
        }
        const tasks = [maxTasks[0], {
            ...maxTasks[1], cases: [{ ...testcase, id: 2, score: 20 }, { ...testcase, id: 3 }],
        }, maxTasks[2]];
        const partial = await judge(tasks, 3);
        assert.equal(partial.score, 30);
        assert.equal(partial.status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(partial.subtasks[3], undefined);
    });

    it('reports duplicate ids as a format error before judging, including positional ids', async () => {
        for (const ids of [[1, 1], [2, undefined]]) {
            const tasks = ids.map((id, i) => ({ id, score: i ? 70 : 30, cases: [testcase] }));
            const duplicate = (error: unknown) => error instanceof FormatError && /duplicate subtask id/i.test(error.message);
            await assert.rejects(load(tasks), duplicate);
            await assert.rejects(load(ids.map((id) => ({ id }))), duplicate);
        }
    });

    it('rejects an unmatched min subtask instead of awarding its full score without running a case', async () => {
        const tasks = [
            { id: 1, score: 30, cases: [testcase] },
            { id: 2, score: 70, type: SubtaskType.min, cases: [] },
        ];
        await assert.rejects(judge(tasks, 1), (error) => error instanceof FormatError && error.params[0] === 2);
    });

    it('propagates a failed prerequisite through the entire chain for every numbering', async () => {
        for (const [a, b, c] of [[1, 2, 3], [1, 3, 2], [2, 1, 3], [2, 3, 1], [3, 1, 2], [3, 2, 1]]) {
            const tasks = [
                { id: a, if: [b], score: 30, cases: [{ ...testcase, id: 1 }] },
                { id: b, if: [c], score: 30, cases: [{ ...testcase, id: 2 }] },
                { id: c, score: 40, cases: [{ ...testcase, id: 3, input: 'subtask-scoring.spec.ts' }] },
            ];
            const failed = await judge(tasks, 3);
            assert.equal(failed.score, 0);
            assert.deepEqual(Object.keys(failed.subtasks), [String(c)]);
            assert.equal((await judge(tasks, 2)).score, 40);
            assert.equal((await judge(tasks)).score, 100);
            assert.equal((await judge(tasks, 3, 'subtask-scoring.spec.ts')).score, 0);
        }
    });

    it('counts partial credit in the failed group and preserves unrelated groups', async () => {
        const tasks = [
            { id: 1, if: [2, 3], score: 40, cases: [{ ...testcase, id: 1 }] },
            { id: 2, score: 30, type: SubtaskType.sum, cases: [{ ...testcase, id: 2 }, { ...testcase, id: 3 }] },
            { id: 3, score: 30, cases: [{ ...testcase, id: 4 }] },
        ];
        const partial = await judge(tasks, 3);
        assert.equal(partial.score, 45);
        assert.equal(partial.subtasks[2].score, 15);
        assert.equal(partial.subtasks[3].score, 30);
        assert.equal(partial.subtasks[1], undefined);
    });

    it('treats cycles and unknown prerequisites as configuration errors', async () => {
        for (const deps of [[[1]], [[2], [1]], [[2], [3], [1]], [[7]]]) {
            const tasks = deps.map((required) => ({ if: required, cases: [testcase] }));
            await assert.rejects(load(tasks), FormatError);
        }
    });

    it('awards full credit across decimal subtasks with a default remainder', async () => {
        const result = await judge([1.1, 64.1, undefined].map((score) => ({ score, cases: [testcase] })));
        assert.equal(result.status, STATUS.STATUS_ACCEPTED);
        assert.equal(result.score, 100);
        assert.equal(result.subtasks[3].score, 34.8);
    });

    it('sums decimal cases within a single subtask, including partial results', async () => {
        const tasks = [{ type: SubtaskType.sum, cases: [1.1, 64.1, 34.8].map((score) => ({ ...testcase, score })) }];
        const result = await judge(tasks);
        assert.equal(result.subtasks[1].score, 100);
        assert.equal(result.score, 100);
        assert.equal((await judge(tasks, 3)).score, 65.2);
    });

    it('preserves legacy case points and uses their sum as the actual group maximum', async () => {
        for (const score of [undefined, 100]) {
            for (const points of [10, 60]) {
                const tasks = [{ type: SubtaskType.sum, score, cases: [1, 2].map((id) => ({ ...testcase, id, score: points })) }];
                const config = await load(tasks);
                assert.equal(config.subtasks[0].score, points * 2);
                assert.equal((await judge(tasks)).score, points * 2);
                assert.equal((await judge(tasks, 2)).score, points);
            }
        }
    });

    it('gates dependent subtasks until prerequisites settle and emits STATUS_CANCELED without starting dependent cases', async () => {
        for (const concurrency of [1, 2]) {
            parallelism = concurrency;
            const started: number[] = [];
            const pushedCases: Array<{ id: number | string; subtaskId: number; status: number }> = [];
            let result: Partial<JudgeResultBody>;
            const tasks = [
                { id: 1, score: 40, type: SubtaskType.max, cases: [{ ...testcase, id: 1 }, { ...testcase, id: 2 }] },
                { id: 2, score: 60, if: [1], cases: [{ ...testcase, id: 3 }, { ...testcase, id: 4 }] },
            ];
            const ctx: Partial<Context> = {
                config: await load(tasks),
                meta: { problemOwner: 1 },
                next(body: Partial<JudgeResultBody>) {
                    if (body.case) pushedCases.push({ id: body.case.id, subtaskId: body.case.subtaskId, status: body.case.status });
                },
                end(body: Partial<JudgeResultBody>) {
                    result = body;
                },
                startChildSpan(name: string) {
                    const span = trace.getTracer('test').startSpan(name);
                    return Object.assign(span, { [Symbol.dispose]: () => span.end() });
                },
            };
            await runFlow(ctx as Context, {
                compile: async () => undefined,
                judgeCase: ({ id }) => async () => {
                    started.push(id);
                    await setImmediate();
                    if (id === 1 || id === 2) {
                        return { id, time: 15, memory: 2048, message: '', status: STATUS.STATUS_WRONG_ANSWER, score: 0 };
                    }
                    // Dependent cases must never start; if they did, they would pollute time/memory.
                    return { id, time: 9999, memory: 999999, message: '', status: STATUS.STATUS_ACCEPTED, score: 60 };
                },
            });
            assert.deepEqual(started.filter((id) => id === 3 || id === 4), [], `parallelism=${concurrency}: dependent cases must never start`);
            assert.equal(result.score, 0);
            assert.equal(result.time, 30);
            assert.equal(result.memory, 2048);
            assert.equal(result.subtasks[2], undefined);
            const canceledIds = pushedCases
                .filter((item): item is { id: number; subtaskId: number; status: number } =>
                    typeof item.id === 'number' && item.subtaskId === 2 && item.status === STATUS.STATUS_CANCELED)
                .map((item) => item.id)
                .sort((a, b) => a - b);
            assert.deepEqual(canceledIds, [3, 4], `parallelism=${concurrency}: all dependent cases must emit STATUS_CANCELED`);
        }
    });

    it('executes 0-point min gate subtasks instead of pre-canceling cases and checks dependencies (#58:T04-B1)', async () => {
        const started: number[] = [];
        const pushed: Array<{ id: number | string; subtaskId: number; status: number }> = [];
        let result: Partial<JudgeResultBody>;
        const tasks = [
            { id: 1, type: SubtaskType.min, score: 0, cases: [{ ...testcase, id: 1 }, { ...testcase, id: 2 }] },
            { id: 2, type: SubtaskType.min, score: 100, if: [1], cases: [{ ...testcase, id: 3 }] },
        ];
        const ctx: Partial<Context> = {
            config: await load(tasks),
            meta: { problemOwner: 1 },
            next(body: Partial<JudgeResultBody>) {
                if (body.case) pushed.push({ id: body.case.id, subtaskId: body.case.subtaskId, status: body.case.status });
            },
            end(body: Partial<JudgeResultBody>) {
                result = body;
            },
            startChildSpan(name: string) {
                const span = trace.getTracer('test').startSpan(name);
                return Object.assign(span, { [Symbol.dispose]: () => span.end() });
            },
        };

        await runFlow(ctx as Context, {
            compile: async () => undefined,
            judgeCase: ({ id }) => async () => {
                started.push(id);
                return id === 1
                    ? { id, subtaskId: 1, time: 1, memory: 1, message: '', status: STATUS.STATUS_WRONG_ANSWER, score: 0 }
                    : { id, subtaskId: 2, time: 1, memory: 1, message: '', status: STATUS.STATUS_ACCEPTED, score: 100 };
            },
        });
        assert.equal(started.includes(1), true, 'case 1 in 0-point min subtask must execute');
        assert.equal(started.includes(3), false, 'dependent subtask 2 must not execute when subtask 1 fails');
        assert.equal(result.status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(result.score, 0);
        assert.equal(result.subtasks[1].status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(result.subtasks[2], undefined);

        // When all cases in 0-point min gate pass, every gate case runs and dependent subtask 2 awards 100
        const startedPassing: number[] = [];
        const passing = await judge(tasks, async (id) => {
            startedPassing.push(id);
            return STATUS.STATUS_ACCEPTED;
        });
        assert.deepEqual(startedPassing.sort((a, b) => a - b), [1, 2, 3]);
        assert.equal(passing.status, STATUS.STATUS_ACCEPTED);
        assert.equal(passing.score, 100);
        assert.equal(passing.subtasks[1].status, STATUS.STATUS_ACCEPTED);
        assert.equal(passing.subtasks[2].status, STATUS.STATUS_ACCEPTED);

        // If case 1 passes AC and case 2 fails WA on a 2-case 0-point min gate, case 2 still executes and blocks subtask 2
        const startedSecondFails: number[] = [];
        const secondFails = await judge(tasks, async (id) => {
            startedSecondFails.push(id);
            return id === 2 ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_ACCEPTED;
        });
        assert.deepEqual(startedSecondFails.sort((a, b) => a - b), [1, 2]);
        assert.equal(secondFails.status, STATUS.STATUS_WRONG_ANSWER);
        assert.equal(secondFails.score, 0);
        assert.equal(secondFails.subtasks[2], undefined);
    });

    it('omits progress: 0 on passing hackRejudge before sending end({ nop: true }) (#51:T04-A-04)', async () => {
        const nextPayloads: Partial<JudgeResultBody>[] = [];
        let endPayload: Partial<JudgeResultBody> | undefined;
        const tasks = [
            { id: 1, score: 100, cases: [{ ...testcase, id: 1, input: 'subtask-scoring.spec.ts' }] },
        ];
        const ctx: Partial<Context> = {
            config: await load(tasks),
            meta: { problemOwner: 1, hackRejudge: 'subtask-scoring.spec.ts' },
            next(body: Partial<JudgeResultBody>) {
                nextPayloads.push(body);
            },
            end(body: Partial<JudgeResultBody>) {
                endPayload = body;
            },
            startChildSpan(name: string) {
                const span = trace.getTracer('test').startSpan(name);
                return Object.assign(span, { [Symbol.dispose]: () => span.end() });
            },
        };
        await runFlow(ctx as Context, {
            compile: async () => undefined,
            judgeCase: ({ id, score }) => async () => ({
                id,
                subtaskId: 1,
                time: 1,
                memory: 1,
                message: '',
                status: STATUS.STATUS_ACCEPTED,
                score,
            }),
        });
        assert.equal(nextPayloads.some((p) => 'progress' in p), false, 'hackRejudge must not overwrite AC progress with progress: 0');
        assert.equal(nextPayloads.some((p) => p.case?.id === 1), true);
        assert.deepEqual(endPayload, { nop: true });
    });

    it('emits full judgeMaxScore and per-subtask maxScore even when dependent subtasks are skipped', async () => {
        const tasks = [
            { id: 1, score: 10, cases: [{ ...testcase, id: 1 }] },
            { id: 2, score: 15, if: [1], cases: [{ ...testcase, id: 2 }] },
        ];
        const passed = await judge(tasks);
        assert.equal(passed.score, 25);
        assert.equal(passed.judgeMaxScore, 25);
        assert.equal(passed.subtasks[1].maxScore, 10);
        assert.equal(passed.subtasks[2].maxScore, 15);

        const failedDep = await judge(tasks, 1);
        assert.equal(failedDep.score, 0);
        assert.equal(failedDep.judgeMaxScore, 25);
        assert.deepEqual(failedDep.subtasks[1], {
            type: SubtaskType.min,
            score: 0,
            maxScore: 10,
            status: STATUS.STATUS_WRONG_ANSWER,
        });
        assert.equal(failedDep.subtasks[2], undefined);
    });

    it('updates subtasks and emits judgeMaxScore on failing hackRejudge so stale AC subtasks are cleared', async () => {
        const tasks = [
            { id: 1, score: 10, cases: [{ ...testcase, id: 1 }] },
            { id: 2, score: 10, cases: [{ ...testcase, id: 2, input: 'subtask-scoring.spec.ts' }] },
            { id: 3, score: 5, if: [2], cases: [{ ...testcase, id: 3 }] },
        ];
        const hacked = await judge(tasks, 2, 'subtask-scoring.spec.ts');
        assert.equal(hacked.status, STATUS.STATUS_HACKED);
        assert.equal(hacked.score, 10);
        assert.equal(hacked.judgeMaxScore, 25);
        assert.deepEqual(hacked.subtasks, {
            1: { type: SubtaskType.min, score: 10, maxScore: 10, status: STATUS.STATUS_ACCEPTED },
            2: { type: SubtaskType.min, score: 0, maxScore: 10, status: STATUS.STATUS_HACKED },
        });
        assert.equal(hacked.subtasks[3], undefined);
    });

    it('omits judgeMaxScore when parsed subtasks total 0 points', async () => {
        let result: Partial<JudgeResultBody>;
        const ctx: Partial<Context> = {
            config: {
                count: 1,
                time: 1000,
                memory: 256,
                detail: 'full',
                subtasks: [
                    {
                        id: 1,
                        type: SubtaskType.min,
                        score: 0,
                        if: [],
                        time: 1000,
                        memory: 256,
                        cases: [{ id: 1, input: '/dev/null', output: '/dev/null', time: 1000, memory: 256, score: 0 }],
                    },
                ],
            },
            meta: { problemOwner: 1 },
            next() {},
            end(body: Partial<JudgeResultBody>) {
                result = body;
            },
            startChildSpan(name: string) {
                const span = trace.getTracer('test').startSpan(name);
                return Object.assign(span, { [Symbol.dispose]: () => span.end() });
            },
        };
        await runFlow(ctx as Context, {
            compile: async () => undefined,
            judgeCase: ({ id }) => async () => ({
                id,
                subtaskId: 1,
                time: 0,
                memory: 0,
                message: '',
                status: STATUS.STATUS_ACCEPTED,
                score: 0,
            }),
        });
        assert.equal(result.status, STATUS.STATUS_ACCEPTED);
        assert.equal(result.score, 0);
        assert.equal('judgeMaxScore' in result, false);
    });
});
