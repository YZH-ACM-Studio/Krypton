// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  distributePretestRecord,
  normalizePretestInput,
  parseRecordResponse,
  preferredPretestResultTab,
  pretestActualOutput,
  selfTestVerdict,
} from '../src/lib/pretest-results.ts';

describe('krypton IDE multi-case pretest results', () => {
  it('reads terminal records from direct, handler, and UINext bootstrap responses', () => {
    const rdoc = { status: 1, testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: '42\n' }] };

    expect(parseRecordResponse(rdoc)).to.deep.equal(rdoc);
    expect(parseRecordResponse({ rdoc })).to.deep.equal(rdoc);
    expect(parseRecordResponse({ page: { data: { rdoc } } })).to.deep.equal(rdoc);
    expect(() => parseRecordResponse({ page: { data: {} } })).to.throw('缺少有效状态');
  });

  it('binds parallel case results to tabs by the judge case id, not completion order', () => {
    const results = distributePretestRecord(
      {
        status: 1,
        testCases: [
          { id: 2, status: 1, time: 2, memory: 20, message: 'second\n' },
          { id: 1, status: 1, time: 1, memory: 10, message: 'first\n' },
        ],
      },
      ['sample-1', 'sample-2'],
    );

    expect(pretestActualOutput(results.get('sample-1'))).to.equal('first\n');
    expect(pretestActualOutput(results.get('sample-2'))).to.equal('second\n');
    expect(results.get('sample-1')?.testCases?.[0]?.id).to.equal(1);
    expect(results.get('sample-2')?.testCases?.[0]?.id).to.equal(2);
  });

  it('keeps an early out-of-order result on its own tab while other cases are pending', () => {
    const results = distributePretestRecord(
      {
        status: 21,
        testCases: [{ id: 2, status: 1, time: 2, memory: 20, message: 'second\n' }],
      },
      ['sample-1', 'sample-2'],
    );

    expect(results.get('sample-1')?.status).to.equal(21);
    expect(results.get('sample-1')?.testCases).to.equal(undefined);
    expect(pretestActualOutput(results.get('sample-2'))).to.equal('second\n');
  });

  it('shows AC only after a successful run whose output matches this tab expectation', () => {
    const accepted = { status: 1, testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: '42\n' }] };

    expect(selfTestVerdict(accepted, '42\n')).to.equal('ac');
    expect(selfTestVerdict(accepted, '41\n')).to.equal('wa');
    expect(selfTestVerdict(accepted, '')).to.equal('ran');
    expect(selfTestVerdict(accepted, '', true)).to.equal('wa');
    expect(selfTestVerdict({ status: 1, stdout: '' }, '', true)).to.equal('ac');
    expect(selfTestVerdict({ ...accepted, status: 7 }, '42\n')).to.equal('fail');
    expect(selfTestVerdict({ status: 31 }, '42\n')).to.equal('fail');
    expect(selfTestVerdict({ status: 21 }, '42\n')).to.equal('pending');
  });

  it('treats CRLF and LF as the same self-test output', () => {
    const accepted = {
      status: 1,
      testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: 'first\r\nsecond\r\n' }],
    };

    expect(selfTestVerdict(accepted, 'first\nsecond\n')).to.equal('ac');
  });

  it('normalizes non-empty pretest input with LF line endings and a trailing newline', () => {
    expect(normalizePretestInput('HELLO World!')).to.equal('HELLO World!\n');
    expect(normalizePretestInput('a\r\nb')).to.equal('a\nb\n');
    expect(normalizePretestInput('1\n')).to.equal('1\n');
    expect(normalizePretestInput('')).to.equal('');
  });

  it('opens compiler diagnostics when a self-test ends with a compile error', () => {
    const compilerText = "foo.cc:8:5: error: 'retrurn' was not declared in this scope";
    const record = { status: 7, compilerTexts: [compilerText], testCases: [] };
    const result = distributePretestRecord(record, ['sample-1']).get('sample-1');

    expect(result?.compilerTexts).to.deep.equal([compilerText]);
    expect(preferredPretestResultTab(record)).to.equal('compiler');
    expect(preferredPretestResultTab({ status: 1, testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: '42\n' }] })).to.equal('output');
  });

  it('rejects malformed or incomplete final case sets instead of reusing another output', () => {
    expect(() =>
      distributePretestRecord(
        {
          status: 21,
          testCases: [
            { id: 1, status: 1, time: 1, memory: 10, message: 'first\n' },
            { id: 1, status: 1, time: 2, memory: 20, message: 'duplicate\n' },
          ],
        },
        ['sample-1', 'sample-2'],
      ),
    ).to.throw('重复返回自测点 #1');

    expect(() =>
      distributePretestRecord(
        {
          status: 1,
          testCases: [{ id: 1, status: 1, time: 1, memory: 10, message: 'first\n' }],
        },
        ['sample-1', 'sample-2'],
      ),
    ).to.throw('缺少自测点结果：#2');
  });
});
