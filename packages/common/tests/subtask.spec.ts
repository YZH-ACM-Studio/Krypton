import { expect } from 'chai';
import { describe, it } from 'node:test';
import { addJudgeScores, normalizeSubtasks, readSubtasksFromFiles, truncateJudgeScore } from '../subtask';

interface Info {
    subtask: number;
    id: number;
}

function shouldFindTestcase(files: string[], info?: Info) {
    const subtasks = readSubtasksFromFiles(files, {});
    if (files.includes('a2_1.in')) console.log(subtasks);
    expect(subtasks).to.be.lengthOf(1);
    if (info?.subtask) expect(subtasks[0].id).to.equal(info.subtask);
    const cases = subtasks.map((i) => i.cases).flat();
    expect(cases).to.be.lengthOf(1);
    if (info?.id) expect(cases[0].id).to.deep.equal(info.id);
}

describe('single case', () => {
    it('1.in/1.out', () => {
        shouldFindTestcase(['1.in', '1.out']);
    });
    it('1.in/2.ans', () => {
        shouldFindTestcase(['1.in', '1.ans']);
    });
    it('file1.in/file1.out', () => {
        shouldFindTestcase(['file1.in', 'file1.out']);
    });
    it('file.in1/file.ou1', () => {
        shouldFindTestcase(['file.in1', 'file.ou1']);
    });
    it('input1.txt/output1.txt', () => {
        shouldFindTestcase(['input1.txt', 'output1.txt']);
    });
    it('data.1.in/data.1.out', () => {
        shouldFindTestcase(['data.1.in', 'data.1.out']);
    });
});
describe('subtask', () => {
    it('assigns missing ids from the original position before sorting and distributing scores', () => {
        const tasks = [3, undefined, 1].map((id) => ({ id, type: 'min' as const, cases: [] }));
        const parts = normalizeSubtasks(tasks, (name) => name);
        expect(parts.map(({ id, score }) => [id, score])).to.deep.equal([[1, 33], [2, 33], [3, 34]]);
        expect(tasks.map(({ id }) => id)).to.deep.equal([3, undefined, 1]);
    });

    it('allocates the remainder by id before ordering groups for dependency settlement', () => {
        const tasks = [[2], [3], []].map((required) => ({ type: 'min' as const, if: required, cases: [] }));
        const parts = normalizeSubtasks(tasks, (name) => name);
        expect(parts.map(({ id, score }) => [id, score])).to.deep.equal([[3, 34], [2, 33], [1, 33]]);
    });

    it('rejects duplicate ids before they can overwrite a subtask in the automatic file mapping', () => {
        const subtasks = [{ id: 2 }, {}];
        expect(() => readSubtasksFromFiles(['2_1.in', '2_1.out'], { subtasks })).to.throw(/duplicate subtask id 2/i);
    });

    it('truncates in decimal units without rounding a true sub-cent score up', () => {
        expect([0.29, 0.299, 0.2899999999999, 99.99999999999999].map(truncateJudgeScore)).to.deep.equal([0.29, 0.29, 0.28, 100]);
    });

    it('keeps exact cents when the configured maximum exceeds 100', () => {
        expect(addJudgeScores(256.16, 0)).to.equal(256.16);
        expect(truncateJudgeScore(512.06)).to.equal(512.06);
        expect(truncateJudgeScore(512.069)).to.equal(512.06);
    });

    it('keeps the full sum when an explicit case leaves a fractional remainder', () => {
        const [task] = normalizeSubtasks([{ type: 'sum', score: 10, cases: [{ score: 2.5 }, {}, {}] }], (name) => name);
        expect(task.cases.map((testcase) => testcase.score)).to.deep.equal([2.5, 3, 4.5]);
    });

    it('assigns decimal remainders at the precision of the configured scores', () => {
        const [task] = normalizeSubtasks([{ type: 'sum', score: 10.1, cases: [{ score: 2.3 }, {}, {}] }], (name) => name);
        expect(task.cases.map((testcase) => testcase.score)).to.deep.equal([2.3, 3, 4.8]);
        const parts = normalizeSubtasks([21.1, undefined, undefined].map((score) => ({ type: 'min', score, cases: [] })), (name) => name);
        expect(parts.map((part) => part.score)).to.deep.equal([21.1, 39, 39.9]);
    });

    it('1_1.in/1_1.out', () => {
        shouldFindTestcase(['1_1.in', '1_1.out'], { subtask: 1, id: 1 });
    });
    it('a1_1.in/a1_1.out', () => {
        shouldFindTestcase(['a1_1.in', 'a1_1.out'], { subtask: 1, id: 1 });
    });
    it('a01_01.in/a01_01.out', () => {
        shouldFindTestcase(['a01_01.in', 'a01_01.out'], { subtask: 1, id: 1 });
    });
    it('1-1.in/1-1.out', () => {
        shouldFindTestcase(['1-1.in', '1-1.out'], { subtask: 1, id: 1 });
    });
    it('a1-1.in/a1-1.out', () => {
        shouldFindTestcase(['a1-1.in', 'a1-1.out'], { subtask: 1, id: 1 });
    });
    it('subtask_1_1.in/subtask_1_1.out', () => {
        shouldFindTestcase(['subtask_1_1.in', 'subtask_1_1.out'], { subtask: 1, id: 1 });
    });
    it('01sample-01.in/01sample-01.out', () => {
        shouldFindTestcase(['01sample-01.in', '01sample-01.out'], { subtask: 1, id: 1 });
    });

    it('parses numeric ids for .in1..in10 and preserves case order in normalizeSubtasks', () => {
        const files: string[] = [];
        for (let i = 1; i <= 10; i++) {
            files.push(`data.in${i}`, `data.ou${i}`);
        }
        const subtasks = readSubtasksFromFiles(files, {});
        expect(subtasks).to.have.lengthOf(1);
        expect(subtasks[0].cases.map((c) => c.id)).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

        const normalized = normalizeSubtasks(subtasks, (name) => name);
        expect(normalized[0].cases.map((c) => [c.id, c.input])).to.deep.equal(
            Array.from({ length: 10 }, (_, idx) => [idx + 1, `data.in${idx + 1}`]),
        );

        const explicit = [{ type: 'sum' as const, score: 100, cases: [{ input: 'z.in', output: 'z.out' }, { input: 'a.in', output: 'a.out' }] }];
        const normExplicit = normalizeSubtasks(explicit, (name) => name);
        expect(normExplicit[0].cases.map((c) => [c.id, c.input])).to.deep.equal([
            [1, 'z.in'],
            [2, 'a.in'],
        ]);

        const rule4 = readSubtasksFromFiles(['2-sample.in', '2-sample.out', '1-sample.in', '1-sample.out'], {});
        expect(rule4).to.have.lengthOf(1);
        expect(rule4[0].cases.map((c) => c.id)).to.deep.equal([1, 2]);
        expect(rule4[0].cases.map((c) => c.input)).to.deep.equal(['1-sample.in', '2-sample.in']);
    });
});
