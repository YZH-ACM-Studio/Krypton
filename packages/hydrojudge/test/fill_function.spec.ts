import { expect } from 'chai';
import { before, describe, it } from 'node:test';
import { STATUS, SubtaskType, templateSourceHash } from '@hydrooj/common';

const defaultPath = require.resolve('../src/judge/default.ts');
const runPath = require.resolve('../src/judge/run.ts');
const fillFunctionPath = require.resolve('../src/judge/fill_function.ts');
const previousDefault = require.cache[defaultPath];
const previousRun = require.cache[runPath];
const previousFillFunction = require.cache[fillFunctionPath];
let delegated: any;
const REGION_ID = 'r_abcdefghijkl';

require.cache[defaultPath] = {
    id: defaultPath,
    filename: defaultPath,
    loaded: true,
    exports: {
        async judge(ctx: any) {
            delegated = ctx;
        },
    },
} as NodeModule;
require.cache[runPath] = {
    id: runPath,
    filename: runPath,
    loaded: true,
    exports: {
        async judge(ctx: any) {
            delegated = ctx;
        },
    },
} as NodeModule;
delete require.cache[fillFunctionPath];

const { judge } = require(fillFunctionPath) as typeof import('../src/judge/fill_function');

before(() => {
    delegated = null;
});

function context(overrides: Record<string, unknown> = {}) {
    const ended: any[] = [];
    const events: any[] = [];
    return {
        ctx: {
            request: {},
            config: {
                type: 'function',
                template: {
                    lang: 'cc.cc17',
                    source: 'int main() {\nreturn 0;\n}',
                    sourceHash: templateSourceHash('int main() {\nreturn 0;\n}'),
                    publicRanges: [],
                    regions: [
                        {
                            id: REGION_ID,
                            startLine: 1,
                            endLine: 2,
                        },
                    ],
                },
                cases: [{ input: '1.in', output: '1.out' }],
            },
            lang: 'cc.cc17',
            code: { content: JSON.stringify({ [REGION_ID]: 'return 1;' }) },
            next(payload: any) {
                events.push(payload);
            },
            end(payload: any) {
                ended.push(payload);
            },
            ...overrides,
        } as any,
        ended,
        events,
    };
}

function textContext(answers: Record<string, string>) {
    const source = ['int total = 0;', 'total += value;', 'total *= 2;', 'std::cout << total;'].join('\n');
    const ids = ['r_abcdefghijkl', 'r_mnopqrstuvwx', 'r_yzABCDEFGHIJ'];
    return context({
        config: {
            type: 'program_fill',
            mode: 'text',
            template: {
                source,
                sourceHash: templateSourceHash(source),
                publicRanges: [],
                regions: ids.map((id, index) => ({ id, startLine: index + 1, endLine: index + 2 })),
            },
        },
        lang: '_',
        code: { content: JSON.stringify(answers) },
    });
}

describe('fill-function judge integration', () => {
    it('splices the private template and delegates to the default compile judge', async () => {
        const { ctx, ended } = context();
        await judge(ctx);
        expect(ended).to.deep.equal([]);
        expect(delegated).to.equal(ctx);
        expect(delegated.lang).to.equal('cc.cc17');
        expect(delegated.code.content).to.equal('int main() {\nreturn 1;\n}');
    });

    it('fails fast before compilation when the language does not match', async () => {
        delegated = null;
        const { ctx, ended } = context({
            lang: 'py.py3',
            config: {
                ...context().ctx.config,
                subtasks: [{ id: 1, score: 25, type: 'sum', cases: [] }],
            },
        });
        await judge(ctx);
        expect(delegated).to.equal(null);
        expect(ended[0]).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0, judgeMaxScore: 25 });
        expect(ended[0].message).to.include('language mismatch');
    });

    it('fails fast when a region is missing', async () => {
        delegated = null;
        const { ctx, ended } = context({ code: { content: '{}' } });
        await judge(ctx);
        expect(delegated).to.equal(null);
        expect(ended[0]).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0 });
        expect(ended[0].message).to.include('keys do not match');
    });

    it('omits judgeMaxScore when config validation fails', async () => {
        delegated = null;
        const { ctx, ended } = context({ config: { type: 'program_fill', mode: 'text', template: null } });
        await judge(ctx);
        expect(delegated).to.equal(null);
        expect(ended[0]).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0 });
        expect(ended[0]).to.not.have.property('judgeMaxScore');
    });
});

describe('program-fill text judge integration', () => {
    const ids = ['r_abcdefghijkl', 'r_mnopqrstuvwx', 'r_yzABCDEFGHIJ'];

    it('grades three regions independently with exact fractional scores and outer-whitespace normalization', async () => {
        delegated = null;
        const expectedRegionMax = 100 / 3;
        const full = textContext({
            [ids[0]]: '  total += value;  ',
            [ids[1]]: 'total *= 2;',
            [ids[2]]: 'std::cout << total;',
        });
        await judge(full.ctx);
        expect(delegated).to.equal(null);
        expect(full.ended[0]).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 100, judgeMaxScore: 100 });
        expect(full.ended[0].subtasks).to.deep.equal({
            1: { type: SubtaskType.sum, score: expectedRegionMax, maxScore: expectedRegionMax, status: STATUS.STATUS_ACCEPTED },
            2: { type: SubtaskType.sum, score: expectedRegionMax, maxScore: expectedRegionMax, status: STATUS.STATUS_ACCEPTED },
            3: { type: SubtaskType.sum, score: expectedRegionMax, maxScore: expectedRegionMax, status: STATUS.STATUS_ACCEPTED },
        });
        expect(full.ended[0].subtasks[1].score).to.equal(full.ended[0].subtasks[1].maxScore);

        const partial = textContext({
            [ids[0]]: 'total += value;',
            [ids[1]]: 'TOTAL *= 2;',
            [ids[2]]: 'std::cout << total;',
        });
        await judge(partial.ctx);
        expect(partial.ended[0]).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 200 / 3, judgeMaxScore: 100 });
        expect(partial.ended[0].subtasks[2]).to.deep.equal({
            type: SubtaskType.sum,
            score: 0,
            maxScore: expectedRegionMax,
            status: STATUS.STATUS_WRONG_ANSWER,
        });
        expect(partial.events.filter((event) => event.case).map((event) => event.case.status)).to.deep.equal([
            STATUS.STATUS_ACCEPTED,
            STATUS.STATUS_WRONG_ANSWER,
            STATUS.STATUS_ACCEPTED,
        ]);

        const none = textContext({
            [ids[0]]: 'TOTAL += VALUE;',
            [ids[1]]: 'TOTAL *= 3;',
            [ids[2]]: 'std::cout << 0;',
        });
        await judge(none.ctx);
        expect(none.ended[0]).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0, judgeMaxScore: 100 });
    });

    it('rejects missing, extra, and multi-line answers before grading', async () => {
        for (const answers of [
            { [ids[0]]: 'total += value;', [ids[1]]: 'total *= 2;' },
            { [ids[0]]: 'total += value;', [ids[1]]: 'total *= 2;', [ids[2]]: 'std::cout << total;', extra: 'x' },
            { [ids[0]]: 'total += value;\nreturn;', [ids[1]]: 'total *= 2;', [ids[2]]: 'std::cout << total;' },
        ]) {
            delegated = null;
            const current = textContext(answers);
            await judge(current.ctx);
            expect(delegated).to.equal(null);
            expect(current.ended[0]).to.deep.include({ status: STATUS.STATUS_FORMAT_ERROR, score: 0, judgeMaxScore: 100 });
        }
    });
});

process.on('exit', () => {
    if (previousDefault) require.cache[defaultPath] = previousDefault;
    else delete require.cache[defaultPath];
    if (previousRun) require.cache[runPath] = previousRun;
    else delete require.cache[runPath];
    if (previousFillFunction) require.cache[fillFunctionPath] = previousFillFunction;
    else delete require.cache[fillFunctionPath];
});
