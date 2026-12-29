import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { parseRecoveryRequest, validateRecoveryBody } from '../src/lib/exam-recovery-contract';

const template = { lang: 'cc', regions: [{ id: 'r_abcdefghijkl' }] };
const target = { roundId: 'round-1', mode: 'regular', paperRev: 'paper1', controlVersion: 0, sessionId: 'session', bindingEpoch: 2 };
const edit = {
    action: 'put', kind: 'answer', problemRev: 'v2', operationId: 'draft_save_1',
    expectedRev: 0, baseAnswerRev: 'a0', body: { q1: 'A' }, pid: 1,
};
const parse = (input: unknown) => parseRecoveryRequest({ ...target, items: [input] });

describe('recovery writes use only issued surfaces', () => {
    it('checks the actual objective, text and compiled region schema and ordinary program bounds', () => {
        const objective = { problemKind: 'single', config: { type: 'objective', answers: { q1: ['B', 100, { kind: 'single' }] } } };
        const fill = { problemKind: 'program_fill', config: { type: 'program_fill', mode: 'text', template } };
        const compiled = { problemKind: 'function', config: { type: 'function', template } };
        const text = { r_abcdefghijkl: 'i++;' };
        const code = { ...edit, kind: 'program', language: 'cc', body: JSON.stringify(text) };
        validateRecoveryBody(objective, parse(edit).items[0], 200);
        validateRecoveryBody(fill, parse({ ...edit, body: text }).items[0], 200);
        validateRecoveryBody(compiled, parse(code).items[0], 200);
        const program = { problemKind: 'programming', config: { type: 'default' } };
        validateRecoveryBody(program, parse({ ...code, body: 'main(){}' }).items[0], 8);
        assert.throws(() => validateRecoveryBody(program, parse(code).items[0], 3));
        assert.throws(() => validateRecoveryBody(compiled, parse({ ...code, body: '{"bogus":"A"}' }).items[0], 200));
        assert.throws(() => validateRecoveryBody(compiled, parse({ ...code, language: 'py' }).items[0], 200));
        assert.throws(() => validateRecoveryBody(fill, parse(code).items[0], 200));
        assert.throws(() => validateRecoveryBody(objective, parse({ ...edit, body: { invalid: 'X' } }).items[0], 200));
    });

    it('rejects ambiguous, oversized, impersonated and mixed operations before any writes', () => {
        for (const invalid of [
            { ...edit, uid: 9 }, { ...edit, kind: 'program' }, { ...edit, expectedRev: -1 },
            { ...edit, action: 'discard' }, { ...edit, body: { q1: 'a'.repeat(131073) } },
            { ...edit, language: 'cc' }, { ...edit, operationId: 'bad' }, { ...edit, pid: 1.5 },
            { ...edit, baseAnswerRev: '' }, { ...edit, expectedRev: '2' }, { ...edit, body: { q1: 2 } },
        ]) assert.throws(() => parse(invalid));
        assert.throws(() => parseRecoveryRequest({ ...target, uid: 2, items: [edit] }));
        assert.throws(() => parseRecoveryRequest({ ...target, items: [edit, edit] }));
        assert.throws(() => parseRecoveryRequest({ ...target, bindingEpoch: null, items: [edit] }));
        assert.throws(() => parseRecoveryRequest({ ...target, items: [] }));
    });
});
