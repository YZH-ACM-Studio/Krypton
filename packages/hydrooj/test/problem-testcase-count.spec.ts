import { expect } from 'chai';
import { describe, it } from 'node:test';
import { paperAward } from '@hydrooj/common';
import { parseConfig } from '../src/lib/testdataConfig';

describe('problem detail testcase count', () => {
    it('stays zero when files exist but no testcase can be resolved', async () => {
        const config = 'time: 1s\nmemory: 256m\n';

        expect((await parseConfig(config, [])).count).to.equal(0);
        expect((await parseConfig(config, ['config.yaml'])).count).to.equal(0);
        expect((await parseConfig(config, ['config.yaml', 'checker.cc', 'generator.cc'])).count).to.equal(0);
    });

    it('counts explicit and conventionally paired testcases', async () => {
        const explicit = 'cases:\n  - input: 1.in\n    output: 1.out\n';

        expect((await parseConfig(explicit, ['config.yaml', '1.in', '1.out'])).count).to.equal(1);
        expect((await parseConfig({}, ['1.in', '1.out'])).count).to.equal(1);
    });

    it('keeps remote-judge type distinct from local testcase availability', async () => {
        const parsed = await parseConfig('type: remote_judge\nsubType: luogu\n', []);

        expect(parsed.type).to.equal('remote_judge');
        expect(parsed.count).to.equal(0);
    });

    it('reports the actual configured maximum score', async () => {
        const parsed = await parseConfig(
            [
                'subtasks:',
                '  - score: 5',
                '    cases:',
                '      - input: 1.in',
                '        output: 1.out',
                '  - score: 10',
                '    cases:',
                '      - input: 2.in',
                '        output: 2.out',
            ].join('\n'),
            ['1.in', '1.out', '2.in', '2.out'],
        );

        expect(parsed.maxScore).to.equal(15);
    });

    it('reports a decimal maximum in the same units as the judge', async () => {
        const subtasks = [1.1, 64.1, undefined].map((score) => ({ score, cases: [{ input: '1.in', output: '1.out' }] }));
        expect((await parseConfig({ subtasks }, [])).maxScore).to.equal(100);
    });

    it('uses the achievable maximum for flat, implicit and legacy mismatched sum groups', async () => {
        for (const [points, expected] of [[[10, 10], 20], [[60, 60], 120], [[0.1, 0.2], 0.3]] as const) {
            const cases = points.map((score, i) => ({ score, input: `${i}.in`, output: `${i}.out` }));
            for (const config of [{ cases }, ...[undefined, 100].map((score) => ({ subtasks: [{ type: 'sum', score, cases }] }))]) {
                const parsed = await parseConfig(JSON.stringify(config), []);
                expect(parsed.maxScore).to.equal(expected);
                expect(paperAward({ rawMax: parsed.maxScore, points: 20 }, expected)).to.equal(20);
            }
        }
    });

    it('keeps subtask scores when the input/output files are automatically paired', async () => {
        const config = { subtasks: [{ id: 2, score: 11 }, { id: 1, score: 6 }] };
        const parsed = await parseConfig(config, ['1_1.in', '1_1.out', '2_1.in', '2_1.out']);
        expect(parsed.count).to.equal(2);
        expect(parsed.maxScore).to.equal(17);
    });
});
