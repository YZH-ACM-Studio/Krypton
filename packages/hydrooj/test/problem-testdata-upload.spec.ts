import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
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
});
