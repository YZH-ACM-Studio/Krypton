import { strict as assert } from 'node:assert';
import { after, describe, it } from 'node:test';
import { trace } from '@opentelemetry/api';
import { JudgeResultBody, STATUS, SubtaskConfig, SubtaskType } from '@hydrooj/common';
import { FormatError } from '../src/error';
import type { Context } from '../src/judge/interface';

const configPath = require.resolve('../src/config.ts');
const previousConfig = require.cache[configPath];
require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: { getConfig: (key: string) => key === 'singleTaskParallelism' ? 2 : 0 },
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

async function judge(subtasks: SubtaskConfig[], rejectCase?: number, hackRejudge?: string) {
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
        judgeCase: ({ id, score }) => async () => ({
            id, time: 0, memory: 0, message: '',
            status: id === rejectCase ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_ACCEPTED,
            score: id === rejectCase ? 0 : score,
        }),
    });
    return result;
}

describe('subtask scoring', () => {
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
});
