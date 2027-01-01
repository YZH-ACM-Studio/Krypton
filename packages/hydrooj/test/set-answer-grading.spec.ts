import { describe, it } from 'node:test';
import { expect } from 'chai';
import { createDraftConfig, roundTotal, STATUS } from '@hydrooj/common';
import { clientProblemConfig, gradeProgramFillTextSubmission, templateSourceHash } from '../src/lib/problem-config';
import { gradeSetAnswer, validateSetAnswerPrecheck } from '../src/lib/set-answer-grading';

describe('formal answer grading', () => {
    it('uses configured multi-select partial credit and preserves empty answers', () => {
        const pdoc = { problemKind: 'multi', config: { type: 'objective', answers: {
            main: [['A', 'C'], 100, { kind: 'multi', partialCreditPercent: 30 }],
        } } };
        expect(gradeSetAnswer(pdoc, { main: ['A'] })).to.deep.equal({
            rawScore: 30, judgeMaxScore: 100, judgeResult: { main: 'partial' }, manual: false, status: STATUS.STATUS_WRONG_ANSWER,
        });
        expect(gradeSetAnswer(pdoc, { main: [] }).rawScore).to.equal(0);
    });

    it('leaves subjective answers pending for human grading', () => {
        const pdoc = { problemKind: 'subjective', config: { type: 'objective', answers: {
            main: ['', 100, { kind: 'subjective' }],
        } } };
        expect(gradeSetAnswer(pdoc, { main: '我的推导' })).to.deep.equal({
            rawScore: 0, judgeMaxScore: 100, judgeResult: {}, manual: true, status: STATUS.STATUS_WAITING,
        });
        expect(() => gradeSetAnswer(pdoc, { main: ['a', 'b'] })).to.throw();
    });

    it('rejects forged answer keys, malformed scoring config and judged-code saves', () => {
        expect(() => gradeSetAnswer({ problemKind: 'single', config: {
            type: 'objective', answers: { main: ['A', 100] },
        } }, { unknown: 'A' })).to.throw();
        expect(() => gradeSetAnswer({ problemKind: 'single', config: {
            type: 'objective', answers: { main: ['A', '100'] },
        } }, { main: 'A' })).to.throw();
        expect(() => gradeSetAnswer({ problemKind: 'programming', config: { type: 'default' } }, { main: 'A' })).to.throw();
    });

    it('grades text program-fill with the exact existing judge and rejects malformed regions', () => {
        const first = 'r_abcdefghijkl';
        const second = 'r_mnopqrstuvwx';
        const source = ['int main() {', '  i++;', '  return 0;', '}'].join('\n');
        const config = { type: 'program_fill', mode: 'text', template: {
            source, sourceHash: templateSourceHash(source),
            publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 3, endLine: 4 }],
            regions: [{ id: first, startLine: 1, endLine: 2 }, { id: second, startLine: 2, endLine: 3 }],
        } };
        const body = { [first]: ' i++; ', [second]: '' };
        const result = gradeSetAnswer({ problemKind: 'program_fill', config }, body);
        expect(result.rawScore).to.equal(gradeProgramFillTextSubmission(config, JSON.stringify(body)).score).and.equal(50);
        expect(result.judgeResult).to.deep.equal({ [first]: 'correct', [second]: 'wrong' });
        expect(() => gradeSetAnswer({ problemKind: 'program_fill', config }, { [first]: 'i++;' })).to.throw();
        expect(() => gradeSetAnswer({ problemKind: 'program_fill', config }, { ...body, [first]: 'i++;\n' })).to.throw();
        expect(result).not.to.have.property('source');
    });

    it('prechecks stripped objective and text program-fill configs without needing teacher answers', () => {
        const strippedSingle = clientProblemConfig({ type: 'objective', answers: { q1: ['A', 100, { kind: 'single' }] } });
        validateSetAnswerPrecheck({ problemKind: 'single', config: strippedSingle }, { q1: 'A' });
        expect(() => validateSetAnswerPrecheck({ problemKind: 'single', config: strippedSingle }, { forged: 'A' })).to.throw();

        const first = 'r_abcdefghijkl';
        const source = ['int main() {', '  i++;', '}'].join('\n');
        const strippedFill = clientProblemConfig({
            type: 'program_fill',
            mode: 'text',
            template: {
                source,
                sourceHash: templateSourceHash(source),
                publicRanges: [{ startLine: 0, endLine: 1 }, { startLine: 2, endLine: 3 }],
                regions: [{ id: first, startLine: 1, endLine: 2 }],
            },
        });
        validateSetAnswerPrecheck({ problemKind: 'program_fill', config: strippedFill }, { [first]: 'i++;' });
        expect(() => validateSetAnswerPrecheck({ problemKind: 'program_fill', config: strippedFill }, { [first]: 'i++;\n' })).to.throw();
    });

    it('records judgeMaxScore on objective answers so roundTotal awards full 20 points despite stale rawMax=100', () => {
        const pdoc = {
            problemKind: 'blank',
            config: {
                type: 'objective',
                answers: {
                    q1: ['alpha', 8, { kind: 'blank' }],
                    q2: ['beta', 12, { kind: 'blank' }],
                },
            },
        };
        const grade = gradeSetAnswer(pdoc, { q1: 'alpha', q2: 'beta' });
        expect(grade).to.deep.equal({
            rawScore: 20,
            judgeMaxScore: 20,
            judgeResult: { q1: 'correct', q2: 'correct' },
            manual: false,
            status: STATUS.STATUS_ACCEPTED,
        });

        const settings = createDraftConfig('exam').settings;
        const result = roundTotal(
            settings,
            [1],
            [{
                pid: 1,
                rawScore: grade.rawScore,
                judgeMaxScore: grade.judgeMaxScore,
                status: grade.status,
                acceptedAt: new Date(1000),
            }],
            [],
            new Map([[1, 1]]),
            new Set<number>(),
            new Date(0),
            { 1: { rawMax: 100, points: 20 } },
        );
        expect(result.total).to.equal(20);
        expect(result.problems[0]?.score).to.equal(20);

        const zeroObjective = gradeSetAnswer({
            problemKind: 'single',
            config: { type: 'objective', answers: { main: ['A', 0, { kind: 'single' }] } },
        }, { main: 'A' });
        expect(zeroObjective).not.to.have.property('judgeMaxScore');
    });
});
