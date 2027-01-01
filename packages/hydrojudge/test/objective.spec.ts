import { expect } from 'chai';
import { describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { yaml } from '@hydrooj/utils';
import { judge } from '../src/judge/objective';

async function run(config: any, answers: Record<string, unknown>) {
    let result: any;
    const cases: any[] = [];
    await judge({
        config,
        code: { content: Buffer.from(yaml.dump(answers)) },
        next(payload: any) {
            cases.push(payload);
        },
        end(payload: any) {
            result = payload;
        },
    } as any);
    return { result, cases };
}

describe('objective judge integration', () => {
    const multiConfig = {
        answers: {
            main: [['A', 'C'], 100, { kind: 'multi', partialCreditPercent: 35 }],
        },
    };

    it('uses configured multi credit and rejects empty or wrong selections', async () => {
        expect((await run(multiConfig, { main: ['A'] })).result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 35 });
        expect((await run(multiConfig, { main: ['A', 'C'] })).result).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 100 });
        expect((await run(multiConfig, { main: ['A', 'B'] })).result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
        expect((await run(multiConfig, { main: [] })).result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
    });

    it('normalizes only blank CRLF and outer whitespace while preserving case', async () => {
        const config = { answers: { main: ['Answer\nLine', 100, { kind: 'blank' }] } };
        expect((await run(config, { main: '  Answer\r\nLine\n' })).result).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 100 });
        expect((await run(config, { main: 'answer\nLine' })).result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
    });

    it('uses the same one-line trim and case-sensitive rules for text program-fill', async () => {
        const config = { answers: { main: ['i++', 100, { kind: 'fill_program' }] } };
        expect((await run(config, { main: '  i++\r\n' })).result).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 100 });
        expect((await run(config, { main: 'I++' })).result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
    });

    it('rejects array-shaped submissions for scalar objective problems', async () => {
        const results = await Promise.all(
            [
                ['single', 'B'],
                ['true_false', 'A'],
                ['blank', 'Answer'],
            ].map(([kind, expected]) => {
                const config = { answers: { main: [expected, 100, { kind }] } };
                return run(config, { main: [expected, 'ignored'] });
            }),
        );
        for (const result of results) {
            expect(result.result).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
        }
    });

    it('accumulates numeric subtask keys accurately without double-counting the first question', async () => {
        const config = {
            answers: {
                '1-1': ['A', 10, { kind: 'single', choices: ['A', 'B'] }],
                '1-2': ['B', 20, { kind: 'single', choices: ['A', 'B'] }],
                '2-1': ['A', 15, { kind: 'single', choices: ['A', 'B'] }],
                '2-2': ['B', 25, { kind: 'single', choices: ['A', 'B'] }],
            },
        };
        const { result } = await run(config, {
            '1-1': 'A',
            '1-2': 'B',
            '2-1': 'B', // wrong (0)
            '2-2': 'B', // correct (25)
        });
        expect(result.score).to.equal(55);
        expect(result.judgeMaxScore).to.equal(70);
        expect(result.status).to.equal(STATUS.STATUS_WRONG_ANSWER);
        expect(result.subtasks).to.deep.equal({
            1: { score: 30, maxScore: 30, status: STATUS.STATUS_ACCEPTED },
            2: { score: 25, maxScore: 40, status: STATUS.STATUS_WRONG_ANSWER },
        });
    });

    it('accumulates numeric subtask keys starting at index 0 cleanly', async () => {
        const config = {
            answers: {
                '1-0': ['A', 10, { kind: 'single', choices: ['A', 'B'] }],
                '1-1': ['B', 15, { kind: 'single', choices: ['A', 'B'] }],
            },
        };
        const { result } = await run(config, { '1-0': 'A', '1-1': 'B' });
        expect(result.score).to.equal(25);
        expect(result.judgeMaxScore).to.equal(25);
        expect(result.status).to.equal(STATUS.STATUS_ACCEPTED);
        expect(result.subtasks).to.deep.equal({
            1: { score: 25, maxScore: 25, status: STATUS.STATUS_ACCEPTED },
        });
    });

    it('accumulates all non-numeric question keys into subtask 0 with combined status', async () => {
        const config = {
            answers: {
                q1: ['A', 10, { kind: 'single', choices: ['A', 'B'] }],
                q2: ['B', 20, { kind: 'single', choices: ['A', 'B'] }],
                q3: ['C', 30, { kind: 'single', choices: ['A', 'B', 'C'] }],
            },
        };
        const allCorrect = await run(config, { q1: 'A', q2: 'B', q3: 'C' });
        expect(allCorrect.result.score).to.equal(60);
        expect(allCorrect.result.judgeMaxScore).to.equal(60);
        expect(allCorrect.result.status).to.equal(STATUS.STATUS_ACCEPTED);
        expect(allCorrect.result.subtasks).to.deep.equal({
            0: { score: 60, maxScore: 60, status: STATUS.STATUS_ACCEPTED },
        });

        const laterWrong = await run(config, { q1: 'A', q2: 'B', q3: 'A' });
        expect(laterWrong.result.score).to.equal(30);
        expect(laterWrong.result.judgeMaxScore).to.equal(60);
        expect(laterWrong.result.status).to.equal(STATUS.STATUS_WRONG_ANSWER);
        expect(laterWrong.result.subtasks).to.deep.equal({
            0: { score: 30, maxScore: 60, status: STATUS.STATUS_WRONG_ANSWER },
        });
    });

    it('grades null, scalar, array, prototype-key, and non-primitive objective YAML payloads as wrong answer without throwing (#51:T04-A-06)', async () => {
        const runRaw = async (config: any, content: string) => {
            let result: any;
            await judge({
                config,
                code: { content: Buffer.from(content) },
                next() {},
                end(payload: any) {
                    result = payload;
                },
            } as any);
            return result;
        };

        const singleCfg = { answers: { main: ['A', 100, { kind: 'single' }] } };
        const legacyCfg = { answers: { main: { A: 100 } } };
        for (const payload of ['null', '~', '# comment only', '- A', '[A]', '42', 'main:\n  toString: 1', 'main:\n  - toString: 1']) {
            for (const cfg of [multiConfig, singleCfg, legacyCfg]) {
                const res = await runRaw(cfg, payload);
                expect(res).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0 });
            }
        }

        const protoCfg = { answers: { toString: ['A', 100, { kind: 'single' }] } };
        expect(await runRaw(protoCfg, 'main: A\n')).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0, judgeMaxScore: 100 });
        expect(await runRaw(singleCfg, 'null')).to.deep.include({ status: STATUS.STATUS_WRONG_ANSWER, score: 0, judgeMaxScore: 100 });
    });

    it('computes judgeMaxScore and subtask maxScore for legacy object-map answer configs', async () => {
        const legacyMapConfig = {
            answers: {
                '1-1': { A: 5, B: 15, C: 'invalid' as any },
                '1-2': { A: 10, B: -5 },
                '2-1': ['D', 20, { kind: 'single' }],
            },
        };
        const { result } = await run(legacyMapConfig, { '1-1': 'A', '1-2': 'A', '2-1': 'D' });
        expect(result.score).to.equal(35);
        expect(result.judgeMaxScore).to.equal(45);
        expect(result.subtasks).to.deep.equal({
            1: { score: 15, maxScore: 25, status: STATUS.STATUS_ACCEPTED },
            2: { score: 20, maxScore: 20, status: STATUS.STATUS_ACCEPTED },
        });

        const zeroConfig = { answers: { main: ['A', 0, { kind: 'single' }] } };
        const zeroResult = (await run(zeroConfig, { main: 'A' })).result;
        expect(zeroResult).to.deep.include({ status: STATUS.STATUS_ACCEPTED, score: 0 });
        expect(zeroResult).to.not.have.property('judgeMaxScore');
    });
});
