import { expect } from 'chai';
import { after, describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';

const configPath = require.resolve('../src/config.ts');
const hydroojPath = require.resolve('hydrooj');
const taskPath = require.resolve('../src/task.ts');
const previousConfig = require.cache[configPath];
const previousHydrooj = require.cache[hydroojPath];
const previousTask = require.cache[taskPath];

require.cache[configPath] = {
    id: configPath,
    filename: configPath,
    loaded: true,
    exports: { getConfig: (key: string) => (key === 'parallelism' || key === 'singleTaskParallelism' ? 1 : 0) },
} as NodeModule;
require.cache[hydroojPath] = {
    id: hydroojPath,
    filename: hydroojPath,
    loaded: true,
    exports: {},
} as NodeModule;
delete require.cache[taskPath];
const { JudgeTask, usesConfigOnlyJudgeData } = require(taskPath) as typeof import('../src/task');

describe('objective task dispatch', () => {
    it('treats objective configs as testdata-free', () => {
        expect(usesConfigOnlyJudgeData({ type: 'objective' })).to.equal(true);
        expect(usesConfigOnlyJudgeData({ type: 'default' })).to.equal(false);
        expect(usesConfigOnlyJudgeData({ type: 'program_fill', mode: 'text' })).to.equal(true);
        expect(usesConfigOnlyJudgeData({ type: 'program_fill', mode: 'compile' })).to.equal(false);
    });

    it('grades an empty-testdata objective submission without opening the testdata cache', async () => {
        let fetchedFiles = 0;
        let result: Record<string, unknown> | undefined;
        const session = {
            config: { detail: 'full' },
            getLang() {
                throw new Error('objective must not resolve a compiler language');
            },
            getReporter() {
                throw new Error('reporter is not used by this direct task test');
            },
            async fetchFile() {
                fetchedFiles++;
                throw new Error('objective must not fetch testdata');
            },
            async postFile() {
                return undefined;
            },
        } as any;
        const request = {
            config: {
                type: 'objective',
                answers: { main: ['C', 100, { kind: 'single', choices: ['A', 'B', 'C'] }] },
            },
            type: 'judge',
        } as any;
        const task = new JudgeTask(session, request);
        task.source = 'system/3272';
        task.data = [];
        task.files = {};
        task.lang = '_';
        task.code = { content: Buffer.from('main: C\n') };
        task.meta = { problemOwner: 2 } as any;
        task.input = [];
        task.next = () => undefined;
        task.end = (payload) => {
            result = payload as Record<string, unknown>;
        };

        try {
            await task.doSubmission();
        } finally {
            task.span.end();
        }

        expect(fetchedFiles).to.equal(0);
        expect(result).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 100, judgeMaxScore: 100 });
    });

    it('attaches judgeMaxScore on CE/FE/SE only when parsed config has a valid positive maximum', async () => {
        const { CompileError, FormatError } = require('../src/error') as typeof import('../src/error');
        const runHandle = async (config: any, err: Error) => {
            let ended: Record<string, unknown> | undefined;
            const session = {
                config: { detail: 'full', host: 'test' },
                getReporter() {
                    return {
                        next() {},
                        end(payload: Record<string, unknown>) {
                            ended = payload;
                        },
                    };
                },
            } as any;
            const request = {
                rid: '507f1f77bcf86cd799439011',
                domainId: 'system',
                lang: 'cc.cc17',
                code: 'int main() {}',
                data: [],
                source: 'system/1',
                meta: { problemOwner: 2 },
                files: {},
                config: {},
                type: 'judge',
            } as any;
            const task = new JudgeTask(session, request);
            task.doSubmission = async () => {
                if (config !== undefined) task.config = config;
                throw err;
            };
            await task.handle();
            return ended;
        };

        // CE with parsed subtasks (25 points) attaches judgeMaxScore: 25
        const ce = await runHandle(
            { type: 'default', subtasks: [{ id: 1, score: 10, cases: [] }, { id: 2, score: 15, cases: [] }] },
            new CompileError({ stdout: 'err', stderr: 'err' }),
        );
        expect(ce).to.deep.include({ status: STATUS.STATUS_COMPILE_ERROR, score: 0, judgeMaxScore: 25 });

        // FE before config is parsed omits judgeMaxScore (never fabricates a fake value)
        const feUnparsed = await runHandle(undefined, new FormatError('Problem data not found.'));
        expect(feUnparsed).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0 });
        expect(feUnparsed).to.not.have.property('judgeMaxScore');

        // SE with parsed objective config attaches objective max score
        const seObjective = await runHandle(
            { type: 'objective', answers: { '1-1': ['A', 12], '1-2': ['B', 18] }, subtasks: [] },
            new Error('sandbox boom'),
        );
        expect(seObjective).to.deep.include({ status: STATUS.STATUS_SYSTEM_ERROR, score: 0, judgeMaxScore: 30 });

        // FE with invalid text program_fill config omits judgeMaxScore
        const feBadText = await runHandle(
            { type: 'program_fill', mode: 'text', template: null, subtasks: [] },
            new FormatError('bad template'),
        );
        expect(feBadText).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0 });
        expect(feBadText).to.not.have.property('judgeMaxScore');
    });
});

after(() => {
    if (previousConfig) require.cache[configPath] = previousConfig;
    else delete require.cache[configPath];
    if (previousHydrooj) require.cache[hydroojPath] = previousHydrooj;
    else delete require.cache[hydroojPath];
    if (previousTask) require.cache[taskPath] = previousTask;
    else delete require.cache[taskPath];
});
