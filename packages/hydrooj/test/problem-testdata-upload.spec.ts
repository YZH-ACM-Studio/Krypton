import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { normalizeSubtasks } from '@hydrooj/common';
import { normalizeProblemTestdataUpload } from '../src/lib/problem-testdata-upload';

describe('P3.13 problem testdata config boundary', () => {
    const hasDetail = (detail: string) => (error: any) => {
        assert.match(String(error?.params?.[2] || ''), new RegExp(detail));
        return true;
    };

    it('keeps non-config testdata streams untouched', async () => {
        const source = Readable.from('sample');
        assert.equal(await normalizeProblemTestdataUpload('1.in', source), source);
    });

    it('buffers and accepts a normal programming config', async () => {
        const result = await normalizeProblemTestdataUpload('config.yaml', Readable.from('type: default\ntime: 1s\n'));
        assert.ok(Buffer.isBuffer(result));
        assert.equal(result.toString(), 'type: default\ntime: 1s\n');
    });

    it('checks hint text and publicity even when teacher delegation is absent', async () => {
        for (const grouped of [false, true]) {
            const position = grouped ? '7-2' : '2';
            const config = (fields: Record<string, unknown>) => {
                const cases = [{ input: '1.in', output: '1.out' }, { input: '2.in', output: '2.out', ...fields }];
                return Buffer.from(JSON.stringify(grouped ? { subtasks: [{ id: 7, cases }] } : { cases }));
            };
            const upload = (source: Buffer) => normalizeProblemTestdataUpload('Config.YML', source);
            for (const value of [null, 1, ['text']]) {
                await assert.rejects(upload(config({ hint: value })), hasDetail(`测试点 ${position} 提示必须是文本`));
            }
            for (const value of [null, 0, 'false', 'true']) {
                await assert.rejects(upload(config({ hintPublic: value })), hasDetail(`测试点 ${position} 提示公开标记必须是布尔值`));
            }
            for (const hintPublic of [true, false, undefined]) {
                const original = config({ hint: '检查边界', hintPublic, videoUrl: 'video' });
                const expected = Buffer.from(original);
                assert.deepEqual(await upload(original), expected);
            }
        }
    });

    for (const legacyType of ['objective', 'fill_function']) {
        it(`rejects legacy ${legacyType} before any model storage write`, async () => {
            await assert.rejects(
                normalizeProblemTestdataUpload('config.yaml', Buffer.from(`type: ${legacyType}\n`)),
                hasDetail('复合客观题与结构化代码题配置不能通过 config.yaml 创建'),
            );
        });
    }

    it('rejects a missing config upload before any storage write', async () => {
        await assert.rejects(
            normalizeProblemTestdataUpload('config.yaml', '/tmp/hydro/upload/0/iom56zio9lmt13zdkqpdppwbp.yaml'),
            (error: any) => {
                assert.equal(error?.name, 'ValidationError');
                assert.match(String(error?.params?.[2] || ''), /no longer available/);
                return true;
            },
        );
    });

    it('rejects malformed or non-object config instead of storing latent failures', async () => {
        await assert.rejects(normalizeProblemTestdataUpload('config.yaml', Buffer.from('type: [')), hasDetail('配置 YAML 无法解析'));
        await assert.rejects(normalizeProblemTestdataUpload('config.yaml', Buffer.from('default')), hasDetail('配置 YAML 必须是对象'));
    });

    it('validates unique effective subtask ids across explicit and positional numbers', async () => {
        const upload = (ids: unknown[]) => normalizeProblemTestdataUpload('config.yml', Buffer.from(JSON.stringify({
            subtasks: ids.map((id) => ({ id, type: 'sum', cases: [] })),
        })));
        await assert.rejects(upload([1, 1]), hasDetail('子任务 #2 的编号 1 重复'));
        await assert.rejects(upload([2, undefined]), hasDetail('子任务 #2 的编号 2 重复'));
        for (const id of [1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
            await assert.rejects(upload([id]), hasDetail('子任务 #1 的编号必须是安全整数'));
        }
        await upload([3, undefined, 1]);
    });

    it('checks the dependency graph using effective ids before storing a config', async () => {
        const upload = (deps: unknown[]) => normalizeProblemTestdataUpload('config.yaml', Buffer.from(JSON.stringify({
            subtasks: deps.map((required) => ({ if: required, cases: [] })),
        })));
        await assert.rejects(upload([[1]]), hasDetail('子任务 1 存在循环依赖'));
        await assert.rejects(upload([[2], [3], [1]]), hasDetail('循环依赖'));
        await assert.rejects(upload([[2]]), hasDetail('子任务 1 依赖未定义的子任务 2'));
        for (const value of [null, '2', [1.5], ['2']]) {
            await assert.rejects(upload([value, []]), hasDetail('子任务 1 的依赖必须是整数编号列表'));
        }
        await upload([[2], [3], []]);
    });

    it('checks explicit sum totals after allocating the missing points', async () => {
        const upload = (points: unknown[], score?: number) => normalizeProblemTestdataUpload('config.yaml', Buffer.from(JSON.stringify({
            subtasks: [{ id: 7, type: 'sum', score, cases: points.map((value) => ({ score: value })) }],
        })));
        await assert.rejects(upload([60, 60], 100), hasDetail('子任务 7 的测试点合计 120 分，与设定的 100 分不符'));
        await assert.rejects(upload([10, 10], 100), hasDetail('子任务 7 的测试点合计 20 分，与设定的 100 分不符'));
        await assert.rejects(upload([5.2, 5, undefined], 10.1), hasDetail('合计 10.2 分，与设定的 10.1 分不符'));
        for (const score of [-1, '10']) await assert.rejects(upload([score]), hasDetail('测试点 #1 分值必须是非负数'));
        await upload([2.3, undefined, undefined], 10.1);
        await upload([0.1, 0.2], 0.3);
        await upload([10, 10]);
        await upload([60, 60], 0);
    });

    it('checks max groups against their highest case, with missing cases inheriting the group score', async () => {
        const upload = (points: (number | undefined)[], score?: number) => normalizeProblemTestdataUpload('config.yaml', Buffer.from(JSON.stringify({
            subtasks: [{ id: 7, type: 'max', score, cases: points.map((value) => ({ score: value })) }],
        })));
        await assert.rejects(upload([40, 80], 40), hasDetail('子任务 7 的最高测试点分值为 80 分，与设定的 40 分不符'));
        await assert.rejects(upload([10, 20], 40), hasDetail('最高测试点分值为 20 分，与设定的 40 分不符'));
        await upload([20, 40], 40);
        await upload([20, undefined], 40);
        await upload([40, 80]);
        await upload([undefined, undefined]);
    });

    it('agrees with judge scoring for out-of-order bundled subtasks, including the remainder', async () => {
        const input = (scores: number[], fixed?: number) => [3, 1, 2].map((id, index) => ({
            id, type: 'min' as const, score: id === 1 ? fixed : undefined,
            cases: [{ input: `${id}.in`, output: `${id}.out`, score: scores[index] }],
        }));
        const upload = (subtasks: ReturnType<typeof input>) =>
            normalizeProblemTestdataUpload('config.yaml', Buffer.from(JSON.stringify({ subtasks })));
        await assert.rejects(upload(input([33, 33, 34])), hasDetail('子任务 2 .*子任务分值（33）'));
        await assert.rejects(upload(input([33, 33, 33])), hasDetail('子任务 3 .*子任务分值（34）'));
        await assert.rejects(upload(input([39.899, 21.1, 39], 21.1)), hasDetail('子任务 3 .*子任务分值（39.9）'));
        for (const tasks of [
            input([34, 33, 33]), input([]), input([40, 21, 39], 21), input([], 21.5), input([39.5, 21.5, 39], 21.5),
            input([39.9, 21.1, 39], 21.1), input([39.6, 21.4, 39], 21.4),
        ]) {
            await upload(tasks);
            const normalized = normalizeSubtasks(tasks, (name) => name);
            assert.deepEqual(normalized.map((task) => task.id), [1, 2, 3]);
            assert.equal(normalized.reduce((total, task) => total + Math.min(task.score, task.cases[0].score), 0), 100);
        }
    });

    it('rejects type: min (and default omitted-type) subtasks when any case specifies a score different from subtask.score', async () => {
        const brokenMin = [
            'type: default',
            'time: 1000ms',
            'memory: 512m',
            'subtasks:',
            '  - id: 1',
            '    score: 40',
            '    type: min',
            '    cases:',
            '      - input: 1.in',
            '        output: 1.out',
            '        score: 20',
            '      - input: 2.in',
            '        output: 2.out',
            '        score: 20',
            '',
        ].join('\n');
        await assert.rejects(
            normalizeProblemTestdataUpload('config.yaml', Buffer.from(brokenMin)),
            hasDetail('子任务 1 使用捆绑计分（type: min），测试点 #1 不能设置与子任务分值（40）不同的 score（当前为 20）'),
        );

        const brokenDefaultMin = [
            'subtasks:',
            '  - id: 2',
            '    score: 80',
            '    cases:',
            '      - input: 1.in',
            '        output: 1.out',
            '        score: 11',
            '',
        ].join('\n');
        await assert.rejects(
            normalizeProblemTestdataUpload('config.yaml', Buffer.from(brokenDefaultMin)),
            hasDetail('子任务 2 使用捆绑计分（type: min），测试点 #1 不能设置与子任务分值（80）不同的 score（当前为 11）'),
        );

        const brokenOverScore = [
            'subtasks:',
            '  - id: 1',
            '    score: 4',
            '    type: min',
            '    cases:',
            '      - input: 1.in',
            '        output: 1.out',
            '        score: 10',
            '',
        ].join('\n');
        await assert.rejects(
            normalizeProblemTestdataUpload('config.yaml', Buffer.from(brokenOverScore)),
            hasDetail('子任务 1 使用捆绑计分（type: min），测试点 #1 不能设置与子任务分值（4）不同的 score（当前为 10）'),
        );
    });

    it('accepts valid type: min without case.score, type: min with case.score === subtask.score, and type: sum with split case.score', async () => {
        const cleanMin = [
            'type: default',
            'subtasks:',
            '  - id: 1',
            '    score: 4',
            '    type: min',
            '    cases:',
            '      - input: 1.in',
            '        output: 1.out',
            '      - input: 2.in',
            '        output: 2.out',
            '',
        ].join('\n');
        assert.ok(Buffer.isBuffer(await normalizeProblemTestdataUpload('config.yaml', Buffer.from(cleanMin))));

        const matchingMin = [
            'type: default',
            'subtasks:',
            '  - id: 7',
            '    score: 1',
            '    type: min',
            '    cases:',
            '      - input: 7.in',
            '        output: 7.out',
            '        score: 1',
            '      - input: 8.in',
            '        output: 8.out',
            '        score: 1',
            '',
        ].join('\n');
        assert.ok(Buffer.isBuffer(await normalizeProblemTestdataUpload('config.yaml', Buffer.from(matchingMin))));

        const splitSum = [
            'type: default',
            'subtasks:',
            '  - id: 1',
            '    score: 40',
            '    type: sum',
            '    cases:',
            '      - input: 1.in',
            '        output: 1.out',
            '        score: 20',
            '      - input: 2.in',
            '        output: 2.out',
            '        score: 20',
            '',
        ].join('\n');
        assert.ok(Buffer.isBuffer(await normalizeProblemTestdataUpload('config.yaml', Buffer.from(splitSum))));
    });

    it('rejects config declaring both non-empty top-level cases and subtasks', async () => {
        const both = [
            'type: default',
            'cases:',
            '  - input: 1.in',
            '    output: 1.out',
            'subtasks:',
            '  - id: 1',
            '    score: 100',
            '    cases:',
            '      - input: 2.in',
            '        output: 2.out',
            '',
        ].join('\n');
        await assert.rejects(
            normalizeProblemTestdataUpload('config.yaml', Buffer.from(both)),
            hasDetail('配置不能同时包含非空的 cases 与 subtasks'),
        );

        const casesOnlyWithEmptySubtasks = [
            'type: default',
            'subtasks: []',
            'cases:',
            '  - input: 1.in',
            '    output: 1.out',
            '    score: 100',
            '',
        ].join('\n');
        assert.ok(Buffer.isBuffer(await normalizeProblemTestdataUpload('config.yaml', Buffer.from(casesOnlyWithEmptySubtasks))));
    });
});
