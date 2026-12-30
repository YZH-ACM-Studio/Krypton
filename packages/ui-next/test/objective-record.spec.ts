// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildObjectiveAnswerRows, isObjectiveRecordProblem, parseObjectiveSubmission } from '../src/lib/objective-record';

describe('objective record view', () => {
  it('recognizes basic objective kinds and objective configs', () => {
    expect(isObjectiveRecordProblem({ problemKind: 'single' })).to.equal(true);
    expect(isObjectiveRecordProblem({ problemKind: 'true_false' })).to.equal(true);
    expect(isObjectiveRecordProblem({ config: { type: 'objective' } })).to.equal(true);
    expect(isObjectiveRecordProblem({ problemKind: 'programming' })).to.equal(false);
  });

  it('parses yaml answers and maps letters onto choices', () => {
    expect(parseObjectiveSubmission('main: C\n')).to.deep.equal({ main: 'C' });
    const rows = buildObjectiveAnswerRows({
      pdoc: {
        title: '烟头的中心温度大概是（ ）',
        config: {
          type: 'objective',
          questions: [
            {
              key: 'main',
              kind: 'single',
              score: 100,
              choices: ['200—300℃', '400—500℃', '700—800℃', '900—1000℃'],
            },
          ],
        },
      },
      code: 'main: C\n',
      cases: [{ id: 'main', status: 1, score: 100 }],
    });
    expect(rows).to.have.length(1);
    expect(rows[0].selectedLabel).to.equal('C. 700—800℃');
    expect(rows[0].correct).to.equal(true);
  });

  it('labels true/false tokens without leaking a standard answer', () => {
    const rows = buildObjectiveAnswerRows({
      pdoc: {
        title: '判断',
        config: { questions: [{ key: 'main', kind: 'true_false', presentation: 'truefalse', choices: ['正确', '错误'], score: 100 }] },
      },
      code: 'main: B\n',
      cases: [{ id: 'main', status: 2, score: 0 }],
    });
    expect(rows[0].selectedLabel).to.equal('错误');
    expect(rows[0].correct).to.equal(false);
  });

  it('preserves commas in blank/subjective answers and matches naturally sorted S-C keys by subtaskId-id (#28:T04-D07)', () => {
    const rows = buildObjectiveAnswerRows({
      pdoc: {
        title: '复合题',
        config: {
          type: 'objective',
          questions: [
            { key: '1-2', kind: 'blank', prompt: '填空1', score: 10 },
            { key: '1-10', kind: 'subjective', prompt: '简答2', score: 50 },
            { key: '2-1', kind: 'blank', prompt: '填空3', score: 5 },
            { key: '1-1', kind: 'blank', prompt: '填空4', score: 5 },
          ],
        },
      },
      code: "'1-2': '1, 2'\n'1-10': \"a\\nb\"\n'2-1': ','\n'1-1': 'ok'\n",
      cases: [
        { subtaskId: 1, id: 10, status: 1, score: 50 },
        { subtaskId: 1, id: 2, status: 2, score: 0 },
        { subtaskId: 1, id: 1, status: 2, score: 0 },
        { subtaskId: 2, id: 1, status: 1, score: 5 },
      ],
    });
    expect(rows.map((r) => ({ key: r.key, selectedLabel: r.selectedLabel, unanswered: r.unanswered, correct: r.correct, score: r.score }))).to.deep.equal([
      { key: '1-2', selectedLabel: '1, 2', unanswered: false, correct: false, score: 0 },
      { key: '1-10', selectedLabel: 'a\nb', unanswered: false, correct: true, score: 50 },
      { key: '2-1', selectedLabel: ',', unanswered: false, correct: true, score: 5 },
      { key: '1-1', selectedLabel: 'ok', unanswered: false, correct: false, score: 0 },
    ]);
  });
});
