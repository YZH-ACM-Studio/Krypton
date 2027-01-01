// @vitest-environment node
import { createRequire } from 'node:module';
import { parseTimeMS as parseServerTimeMS } from '@hydrooj/utils/lib/common';
import { describe, expect, it } from 'vitest';
import * as YAML from 'yaml';
import type { JudgeCase, JudgeConfig } from '../src/lib/judge-config';
import {
  assignSequentialIds,
  autoPair,
  classify,
  emptyConfig,
  flattenCases,
  formatMemory,
  formatTime,
  inspectJudgeConfig,
  joinMemory,
  joinTime,
  parseJudgeConfig,
  parseMemoryMB,
  parseTimeMS,
  prepareJudgeConfigUpload,
  serializeJudgeConfig,
  splitMemory,
  splitTime,
} from '../src/lib/judge-config';

const CASE_1: JudgeCase = { input: '1.in', output: '1.out' };
const CASE_2: JudgeCase = { input: '2.in', output: '2.out' };
const serverYaml: { load(source: string): unknown } = createRequire(new URL('../../hydrooj/package.json', import.meta.url))('js-yaml');
const FILES_12 = new Set(['1.in', '1.out', '2.in', '2.out']);
const validateConfig = (config: JudgeConfig, files: Set<string>) => inspectJudgeConfig(config, files).issues;

describe('parseTimeMS', () => {
  it('returns null for nullish, empty, and whitespace-only input', () => {
    expect(parseTimeMS(null)).to.equal(null);
    expect(parseTimeMS(undefined)).to.equal(null);
    expect(parseTimeMS('')).to.equal(null);
    expect(parseTimeMS('   ')).to.equal(null);
  });

  it('parses seconds, milliseconds, and microseconds suffixes matching Hydro common.ts', () => {
    expect(parseTimeMS('1s')).to.equal(1000);
    expect(parseTimeMS('1500ms')).to.equal(1500);
    expect(parseTimeMS('0.5s')).to.equal(500);
    expect(parseTimeMS('500us')).to.equal(0);
    expect(parseTimeMS('1500us')).to.equal(1);
    expect(parseTimeMS(' 1S ')).to.equal(1000);
  });

  it('treats bare integers as milliseconds and bare decimals as seconds (common.ts parity)', () => {
    expect(parseTimeMS('500')).to.equal(500);
    expect(parseTimeMS('1500')).to.equal(1500);
    expect(parseTimeMS('0')).to.equal(0);
    expect(parseTimeMS('1.4')).to.equal(1400);
    expect(parseTimeMS('1.5')).to.equal(1500);
    expect(parseTimeMS('0.0015s')).to.equal(1);
  });

  it('rejects negative values, unsupported long units, and garbage', () => {
    expect(parseTimeMS('-1s')).to.equal(null);
    expect(parseTimeMS('-100')).to.equal(null);
    expect(parseTimeMS(-500)).to.equal(null);
    expect(parseTimeMS('2 seconds')).to.equal(null);
    expect(parseTimeMS('2sec')).to.equal(null);
    expect(parseTimeMS('2seconds')).to.equal(null);
    expect(parseTimeMS('3 sec')).to.equal(null);
    expect(parseTimeMS('.5s')).to.equal(null);
    expect(parseTimeMS('1h')).to.equal(null);
    expect(parseTimeMS('fast')).to.equal(null);
  });
});

describe('parseMemoryMB', () => {
  it('returns null for nullish and empty input', () => {
    expect(parseMemoryMB(null)).to.equal(null);
    expect(parseMemoryMB(undefined)).to.equal(null);
    expect(parseMemoryMB('  ')).to.equal(null);
  });

  it('parses every Hydro-supported unit into megabytes with ceiling rounding', () => {
    expect(parseMemoryMB('256m')).to.equal(256);
    expect(parseMemoryMB('256mb')).to.equal(256);
    expect(parseMemoryMB('512k')).to.equal(1);
    expect(parseMemoryMB('512kb')).to.equal(1);
    expect(parseMemoryMB('1g')).to.equal(1024);
    expect(parseMemoryMB('2gb')).to.equal(2048);
  });

  it('treats bare safe integers as megabytes and scales fractional gigabytes', () => {
    expect(parseMemoryMB('128')).to.equal(128);
    expect(parseMemoryMB('0.5g')).to.equal(512);
  });

  it('rejects negative values, bare bytes, unknown units, and garbage', () => {
    expect(parseMemoryMB('-1g')).to.equal(null);
    expect(parseMemoryMB('-128')).to.equal(null);
    expect(parseMemoryMB(-64)).to.equal(null);
    expect(parseMemoryMB('1048576b')).to.equal(null);
    expect(parseMemoryMB('256t')).to.equal(null);
    expect(parseMemoryMB('lots')).to.equal(null);
  });
});

describe('formatTime', () => {
  it('returns an empty string for nullish and non-finite input', () => {
    expect(formatTime(null)).to.equal('');
    expect(formatTime(undefined)).to.equal('');
    expect(formatTime(Number.NaN)).to.equal('');
    expect(formatTime(Number.POSITIVE_INFINITY)).to.equal('');
  });

  it('honors an explicit preferred unit', () => {
    expect(formatTime(1500, 'ms')).to.equal('1500ms');
    expect(formatTime(1234.6, 'ms')).to.equal('1235ms');
    expect(formatTime(1500, 's')).to.equal('1.5s');
    expect(formatTime(500, 's')).to.equal('0.5s');
  });

  it('auto-selects seconds only for whole-second values', () => {
    expect(formatTime(2000)).to.equal('2s');
    expect(formatTime(1000)).to.equal('1s');
    expect(formatTime(1500)).to.equal('1500ms');
    expect(formatTime(500)).to.equal('500ms');
    expect(formatTime(0)).to.equal('0ms');
  });
});

describe('formatMemory', () => {
  it('returns an empty string for nullish and non-finite input', () => {
    expect(formatMemory(null)).to.equal('');
    expect(formatMemory(undefined)).to.equal('');
    expect(formatMemory(Number.NaN)).to.equal('');
  });

  it('honors an explicit preferred unit', () => {
    expect(formatMemory(0.5, 'k')).to.equal('512k');
    expect(formatMemory(2048, 'g')).to.equal('2g');
    expect(formatMemory(512, 'g')).to.equal('0.5g');
    expect(formatMemory(256.4, 'm')).to.equal('256m');
  });

  it('auto-selects gigabytes only for whole-gigabyte values', () => {
    expect(formatMemory(1024)).to.equal('1g');
    expect(formatMemory(2048)).to.equal('2g');
    expect(formatMemory(1536)).to.equal('1536m');
  });

  it('auto-selects kilobytes for sub-megabyte values and megabytes otherwise', () => {
    expect(formatMemory(0.5)).to.equal('512k');
    expect(formatMemory(0.25)).to.equal('256k');
    expect(formatMemory(256)).to.equal('256m');
    expect(formatMemory(0)).to.equal('0m');
  });
});

describe('splitTime', () => {
  it('falls back to an empty value with seconds for missing or invalid input', () => {
    expect(splitTime(undefined)).to.deep.equal({ value: '', unit: 's' });
    expect(splitTime(null)).to.deep.equal({ value: '', unit: 's' });
    expect(splitTime('')).to.deep.equal({ value: '', unit: 's' });
    expect(splitTime('garbage')).to.deep.equal({ value: '', unit: 's' });
  });

  it('splits value and unit for the picker', () => {
    expect(splitTime('1500ms')).to.deep.equal({ value: '1500', unit: 'ms' });
    expect(splitTime('2s')).to.deep.equal({ value: '2', unit: 's' });
    expect(splitTime(' 0.5S ')).to.deep.equal({ value: '0.5', unit: 's' });
    expect(splitTime('2000us')).to.deep.equal({ value: '2', unit: 'ms' });
  });

  it('uses the same units as the judge for YAML numbers and unqualified strings', () => {
    expect(splitTime('250')).to.deep.equal({ value: '250', unit: 'ms' });
    expect(splitTime(10.5)).to.deep.equal({ value: '10.5', unit: 'ms' });
    expect(splitTime('10.5')).to.deep.equal({ value: '10.5', unit: 's' });
    expect(parseTimeMS(10.5)).toBe(10.5);
    expect(splitMemory(0)).toEqual({ value: '0', unit: 'm' });
  });

  it('rejects long-form units accepted by parseTimeMS', () => {
    expect(splitTime('2 seconds')).to.deep.equal({ value: '', unit: 's' });
  });
});

describe('splitMemory', () => {
  it('falls back to an empty value with megabytes for missing or invalid input', () => {
    expect(splitMemory(undefined)).to.deep.equal({ value: '', unit: 'm' });
    expect(splitMemory('')).to.deep.equal({ value: '', unit: 'm' });
    expect(splitMemory('huge')).to.deep.equal({ value: '', unit: 'm' });
  });

  it('splits value and unit, folding long unit forms', () => {
    expect(splitMemory('256m')).to.deep.equal({ value: '256', unit: 'm' });
    expect(splitMemory('512kb')).to.deep.equal({ value: '512', unit: 'k' });
    expect(splitMemory('2gb')).to.deep.equal({ value: '2', unit: 'g' });
    expect(splitMemory('64')).to.deep.equal({ value: '64', unit: 'm' });
  });

  it('rejects unsupported byte suffixes instead of reinterpreting them as megabytes', () => {
    expect(splitMemory('100b')).to.deep.equal({ value: '', unit: 'm' });
  });
});

describe('joinTime and joinMemory', () => {
  it('returns undefined for empty or whitespace-only values', () => {
    expect(joinTime('', 's')).to.equal(undefined);
    expect(joinTime('   ', 'ms')).to.equal(undefined);
    expect(joinMemory('', 'm')).to.equal(undefined);
    expect(joinMemory('  ', 'g')).to.equal(undefined);
  });

  it('concatenates value and unit', () => {
    expect(joinTime('2', 's')).to.equal('2s');
    expect(joinTime('1500', 'ms')).to.equal('1500ms');
    expect(joinMemory('256', 'm')).to.equal('256m');
    expect(joinMemory('1', 'g')).to.equal('1g');
  });
});

describe('emptyConfig', () => {
  it('returns a default-typed config as a fresh object each call', () => {
    expect(emptyConfig()).to.deep.equal({ type: 'default' });
    expect(emptyConfig()).to.not.equal(emptyConfig());
  });
});

describe('parseJudgeConfig', () => {
  it('returns an empty config without error for blank input', () => {
    const result = parseJudgeConfig('');
    expect(result.config).to.deep.equal({ type: 'default' });
    expect(result.error).to.equal(undefined);
    expect(parseJudgeConfig('   \n  ').config).to.deep.equal({ type: 'default' });
  });

  it.each(['null', 'just a string', '42', '[]'])('reports a non-object YAML document (%s)', (source) => {
    expect(parseJudgeConfig(source).error).toContain('YAML 对象');
  });

  it('reports a parse error and an empty config for malformed yaml', () => {
    const result = parseJudgeConfig('key: [1, 2');
    expect(result.config).to.deep.equal({ type: 'default' });
    expect(result.error).to.be.a('string');
    expect(result.error!.length).to.be.greaterThan(0);
  });

  it('preserves the type of numeric limits', () => {
    const { config } = parseJudgeConfig('time: 1000\nmemory: 256\nchecker: chk.cc\nchecker_type: testlib\n');
    expect(config.type).to.equal('default');
    expect(config.time).to.equal(1000);
    expect(config.memory).to.equal(256);
    expect(config.checker).to.equal('chk.cc');
    expect(config.checker_type).to.equal('testlib');
  });

  it('keeps only known score modes', () => {
    expect(parseJudgeConfig('score: max\n').config.score).to.equal('max');
    expect(parseJudgeConfig('score: avg\n').config.score).to.equal(undefined);
  });

  it('stringifies langs entries and drops non-array langs', () => {
    expect(parseJudgeConfig('langs:\n  - cc\n  - 42\n').config.langs).to.deep.equal(['cc', '42']);
    expect(parseJudgeConfig('langs: cc\n').config.langs).to.equal(undefined);
  });

  it('keeps float tolerances only when they are numbers', () => {
    const { config } = parseJudgeConfig('checker_type: float\nfloat_relative: 0.001\nfloat_absolute: "0.1"\n');
    expect(config.float_relative).to.equal(0.001);
    expect(config.float_absolute).to.equal(undefined);
  });

  it('filters limit-rate maps down to positive finite numbers', () => {
    const { config } = parseJudgeConfig(
      'time_limit_rate:\n  cc: 1\n  py: 3.5\n  zero: 0\n  neg: -2\n  bad: abc\n',
    );
    expect(config.time_limit_rate).to.deep.equal({ cc: 1, py: 3.5 });
  });

  it('omits a limit-rate map whose entries are all invalid', () => {
    const { config } = parseJudgeConfig('memory_limit_rate:\n  cc: 0\n  py: nope\n');
    expect(config.memory_limit_rate).to.equal(undefined);
  });

  it('normalizes case filenames while retaining numeric limits', () => {
    const { config } = parseJudgeConfig('cases:\n  - in: 1.in\n    out: 1.out\n  - input: 2\n    output: 2.out\n    time: 500\n');
    expect(config.cases).to.deep.equal([
      { input: '1.in', output: '1.out' },
      { input: '2', output: '2.out', time: 500 },
    ]);
  });

  it('keeps a case that has only an input, filling the output with an empty string', () => {
    const { config } = parseJudgeConfig('cases:\n  - input: a.in\n');
    expect(config.cases).to.deep.equal([{ input: 'a.in', output: '' }]);
  });

  it('reports a malformed case instead of silently deleting it', () => {
    const { error } = parseJudgeConfig('cases:\n  - loose string\n  - input: 1.in\n    output: 1.out\n');
    expect(error).toContain('第 1 个测试用例');
  });

  it('preserves independent visibility flags in configs without teacher delegation', () => {
    const { config } = parseJudgeConfig(
      'cases:\n  - input: 1.in\n    output: 1.out\n    hint: careful\n    hintPublic: true\n    videoUrl: https://v.example\n    videoPublic: false\n',
    );
    expect(config.cases).to.deep.equal([
      {
        input: '1.in',
        output: '1.out',
        hint: 'careful',
        hintPublic: true,
        videoUrl: 'https://v.example',
        videoPublic: false,
      },
    ]);
  });

  it('treats an empty string as no hint', () => {
    const { config } = parseJudgeConfig('cases:\n  - input: 1.in\n    output: 1.out\n    hint: ""\n');
    expect(config.cases![0].hint).to.equal(undefined);
  });

  it.each([
    [{ hint: 5 }, '提示必须是文本'],
    [{ hint: false }, '提示必须是文本'],
    [{ hint: null }, '提示必须是文本'],
    [{ hintPublic: 1 }, '提示公开标记必须是布尔值'],
    [{ hintPublic: 'false' }, '提示公开标记必须是布尔值'],
  ] as const)('reports invalid hint fields without hintTeacher (%j)', (patch, message) => {
    const cases = [CASE_1, { ...CASE_2, ...patch }];
    expect(parseJudgeConfig(YAML.stringify({ cases })).error).toContain(`测试点 2 的${message}`);
    const subtasks = [{ id: 4, cases }];
    expect(parseJudgeConfig(YAML.stringify({ subtasks })).error).toContain(`测试点 4-2 的${message}`);
  });

  it('parses subtasks with sequential fallback ids', () => {
    const { config } = parseJudgeConfig(
      'subtasks:\n  - cases:\n      - input: 1.in\n        output: 1.out\n  - id: 9\n    cases:\n      - input: 2.in\n        output: 2.out\n  - cases: []\n',
    );
    expect(config.subtasks!.map((s) => s.id)).to.deep.equal([1, 9, 3]);
  });

  it.each(['"7"', 'null', '1.2'])('rejects invalid explicit ids (%s) without assigning another id', (id) => {
    const { error } = parseJudgeConfig(`subtasks:\n  - id: ${id}\n    cases: []\n`);
    expect(error).toContain('编号');
  });

  it('keeps only known subtask score modes and numeric scores', () => {
    const { config } = parseJudgeConfig(
      'subtasks:\n  - score: 40\n    type: min\n    cases: []\n  - score: "60"\n    type: avg\n    cases: []\n',
    );
    expect(config.subtasks![0].score).to.equal(40);
    expect(config.subtasks![0].type).to.equal('min');
    expect(config.subtasks![1].score).to.equal(undefined);
    expect(config.subtasks![1].type).to.equal(undefined);
  });

  it.each(['[1, "2"]', '[1, bad]', '1', 'null'])('rejects malformed dependency lists (%s)', (value) => {
    expect(parseJudgeConfig(`subtasks:\n  - if: ${value}\n    cases: []\n`).error).toContain('依赖必须是整数编号列表');
  });

  it('defaults a subtask without a cases list to an empty array', () => {
    const { config } = parseJudgeConfig('subtasks:\n  - score: 100\n');
    expect(config.subtasks![0].cases).to.deep.equal([]);
  });
});

describe('prepareJudgeConfigUpload', () => {
  it('preserves a server numeric limit shared with an anchored hint through raw and visual edits', () => {
    const source = 'cases: [{input: 1.in, output: 1.out, hint: &n 1_000}]\ntime: *n # ms\n';
    const { config, error } = parseJudgeConfig(source);
    expect(error).toBeUndefined();
    expect(config.time).toBe(1000);
    for (const text of [
      prepareJudgeConfigUpload(source),
      serializeJudgeConfig({ ...config, memory: '64m' }, { preserveSource: source }),
    ]) {
      const parsed = serverYaml.load(text);
      if (!parsed || typeof parsed !== 'object' || !('time' in parsed) || (typeof parsed.time !== 'string' && typeof parsed.time !== 'number')) {
        throw new Error('缺少评测时限');
      }
      expect(parseServerTimeMS(parsed.time)).toBe(1000);
      expect(parsed).toMatchObject({ time: 1000, cases: [{ ...CASE_1, hint: '1_000' }] });
      expect(text).toContain('# ms');
      expect(prepareJudgeConfigUpload(text)).toBe(text);
    }
  });

  it('keeps aliases between cases and distinguishes two anchors with the same spelling', () => {
    const source = [
      'cases:',
      '  - &row {hint: &v 2026-12-27}',
      '  - *row',
      '  - {hint: *v}',
      '  - {hint: &v 1_000}',
      '  - {hint: *v}',
      'time: *v',
    ].join('\n');
    const text = prepareJudgeConfigUpload(source);
    expect(text).toContain('- *row');
    expect(serverYaml.load(text)).toEqual({
      cases: ['2026-12-27', '2026-12-27', '2026-12-27', '1_000', '1_000'].map((hint) => ({ hint })),
      time: 1000,
    });
  });

  it.each([
    'other: &row {hint: 2026-12-27}\nsubtasks: [{cases: [*row]}]',
    'subtasks: [{cases: [&row {hint: 2026-12-27}]}]\nother: *row',
    'other: &row {hint: 2026-12-27}\nsubtasks: [{cases: [{<<: *row}]}]',
  ])('locates an ambiguous hint in a collection shared outside the cases (%s)', (source) => {
    const location = /subtasks\[0\]\.cases\[0\]\.hint.*\*row/;
    expect(() => prepareJudgeConfigUpload(source)).toThrow(location);
    expect(parseJudgeConfig(source).error).toMatch(location);
    const quoted = source.replace('2026-12-27', '"2026-12-27"');
    expect(prepareJudgeConfigUpload(quoted)).toBe(quoted);
  });

  it('quotes an aliased subtask hint without changing its date source or other references', () => {
    const source = 'label: &h 2026-12-27\ncreated: *h\nsubtasks: [{id: 7, cases: [{hint: *h}]}]\n';
    const { config, error } = parseJudgeConfig(source);
    expect(error).toBeUndefined();
    for (const text of [
      prepareJudgeConfigUpload(source),
      serializeJudgeConfig({ ...config, time: '2s' }, { preserveSource: source }),
    ]) {
      const date = new Date('2026-12-27T00:00:00Z');
      expect(serverYaml.load(text)).toMatchObject({
        label: date, created: date, subtasks: [{ id: 7, cases: [{ hint: '2026-12-27' }] }],
      });
    }
  });

  it('preserves scalar styles, line endings and invalid types when quoting hand-written hints', () => {
    const raw = [
      'cases:',
      '  - hint: 2026-12-27T02:03:04+08:00 # time',
      '  - hint: !!str 1_000',
      '  - hint: |-',
      '      1_000',
      '  - hint: true',
      '  - hint: 1000',
    ].join('\r\n');
    const saved = prepareJudgeConfigUpload(raw);
    expect(saved).toBe(raw.replace('2026-12-27T02:03:04+08:00', '"2026-12-27T02:03:04+08:00"'));
    expect(prepareJudgeConfigUpload(saved)).toBe(saved);
    expect(serverYaml.load(saved)).toEqual(YAML.parse(raw));
    expect(parseJudgeConfig(saved).error).toContain('测试点 4 的提示必须是文本');
  });
});

describe('serializeJudgeConfig', () => {
  it('keeps quoted date and number-like filenames when a visual case edit rebuilds subtasks', () => {
    const row = { input: '2026-12-27', output: '1_000', hint: 'old' };
    const source = JSON.stringify({ subtasks: [{ id: 1, cases: [row] }] });
    const { config } = parseJudgeConfig(source);
    config.subtasks![0].cases[0].hint = 'new';
    for (const text of [serializeJudgeConfig(config, { preserveSource: source }), serializeJudgeConfig(config)]) {
      expect(serverYaml.load(text)).toEqual({ subtasks: [{ id: 1, cases: [{ ...row, hint: 'new' }] }] });
    }
  });

  it('quotes ambiguous program filenames when switching checker language or selecting a new file', () => {
    const source = 'checker: {file: "1_000", lang: cc}\n';
    const config = parseJudgeConfig(source).config;
    config.checker = { file: '1_000', lang: 'py' };
    config.filename = '2026-12-27';
    config.interactor = '0b101';
    expect(serverYaml.load(serializeJudgeConfig(config, { preserveSource: source }))).toEqual({
      checker: config.checker, filename: config.filename, interactor: config.interactor,
    });
  });

  it('keeps plain subtask hints as text for the server when only the global time changes', () => {
    const hints = ['2026-12-27', '2026-12-27T15:00:00.Z', '1_000', '-1_000.5', '0b101', '0xCA_FE', '0o7_7'];
    const source = [
      'time: 1s',
      'subtasks:',
      '  - type: sum',
      '    cases:',
      ...hints.map((hint) => `      - { input: 1.in, output: 1.out, hint: ${hint}, hintTeacher: true }`),
      "      - { input: 2.in, output: 2.out, hint: '1_000' } # keep",
      '      - { input: 2.in, output: 2.out, hint: 1_000 分 }',
    ].join('\n');
    const { config, error } = parseJudgeConfig(source);
    expect(error).toBeUndefined();
    const saved = serializeJudgeConfig({ ...config, time: '2s' }, { preserveSource: source });
    expect(serverYaml.load(saved)).toEqual({ ...YAML.parse(source), time: '2s' });
    expect(saved).toContain("hint: '1_000' } # keep");
    expect(saved).toContain('hint: 1_000 分 }');
  });

  it('keeps quoted legacy hints as text for the server when a case limit changes', () => {
    const source = '# limits\ntime: 1s\ncases:\n  - input: 1.in\n    output: 1.out\n    hint: "2026-12-27"\n    hintPublic: true\n';
    const { config } = parseJudgeConfig(source);
    config.cases![0].time = 10.5;
    const saved = serializeJudgeConfig(config, { preserveSource: source });
    expect(saved).toContain('# limits');
    expect(serverYaml.load(saved)).toEqual({
      time: '1s', cases: [{ ...CASE_1, hint: '2026-12-27', hintPublic: true, time: 10.5 }],
    });
  });

  it('keeps teacher hints and numeric-looking text limits intact for new and edited subtasks', () => {
    const hints = ['2026-12-27T15:00:00+08:00', '2026-12-27T15:00:00.Z', '1_000', 'false', 'null', '第一行\n第二行'];
    const cases = hints.map((hint, i) => ({
      input: `${i}.in`, output: `${i}.out`, hint, hintTeacher: true, time: '10.5',
    }));
    const subtasks = [{ id: 1, cases }];
    const config: JudgeConfig = { type: 'default', subtasks };
    expect(serverYaml.load(serializeJudgeConfig(config))).toEqual({ subtasks });
    const source = JSON.stringify({ subtasks });
    const edited = parseJudgeConfig(source).config;
    edited.subtasks![0].time = '1s';
    expect(serverYaml.load(serializeJudgeConfig(edited, { preserveSource: source }))).toEqual({
      subtasks: [{ id: 1, cases, time: '1s' }],
    });
  });

  it('emits only the type line for an empty config', () => {
    expect(serializeJudgeConfig(emptyConfig())).to.equal('type: default\n');
    expect(serializeJudgeConfig({ type: 'default', cases: [] })).to.equal('type: default\n');
  });

  it('omits the implicit default type when other fields are present', () => {
    const out = serializeJudgeConfig({ type: 'default', time: '1s' });
    expect(out).to.equal('time: 1s\n');
  });

  it('emits a non-default type', () => {
    expect(serializeJudgeConfig({ type: 'objective' })).to.equal('type: objective\n');
  });

  it('keeps ungrouped cases while grouping and blocks saving until they are assigned', () => {
    const config: JudgeConfig = {
      type: 'default',
      cases: [CASE_1],
      subtasks: [{ id: 1, cases: [CASE_2] }],
    };
    const { config: back } = parseJudgeConfig(serializeJudgeConfig(config));
    expect(back.subtasks).to.deep.equal([{ id: 1, cases: [{ input: '2.in', output: '2.out' }] }]);
    expect(back.cases).to.deep.equal([CASE_1]);
    expect(validateConfig(back, FILES_12)).toMatchObject([{ level: 'error', message: expect.stringContaining('未分组') }]);
  });

  it('fills missing subtask ids from the position, not the next free id', () => {
    const config: JudgeConfig = {
      type: 'default',
      subtasks: [{ id: 5, cases: [CASE_1] }, { cases: [CASE_2] }],
    };
    const { config: back } = parseJudgeConfig(serializeJudgeConfig(config));
    expect(back.subtasks!.map((s) => s.id)).to.deep.equal([5, 2]);
  });

  it('drops empty langs and empty limit-rate maps', () => {
    const out = serializeJudgeConfig({ type: 'default', langs: [], time_limit_rate: {}, memory_limit_rate: {} });
    expect(out).to.equal('type: default\n');
  });

  it('omits blank per-case strings but keeps explicit visibility flags', () => {
    const config: JudgeConfig = {
      type: 'default',
      cases: [{ input: '1.in', output: '1.out', time: '', hint: '', hintPublic: false, videoPublic: false }],
    };
    const { config: back } = parseJudgeConfig(serializeJudgeConfig(config));
    expect(back.cases).to.deep.equal([{ input: '1.in', output: '1.out', hintPublic: false, videoPublic: false }]);
  });

  it('retains case points, ids and judge dependencies across limit changes and edits to one case', () => {
    const input = {
      time: '1s',
      detail: 'case',
      judge_extra_files: ['helper.h'],
      user_extra_files: ['lib.h'],
      checker_type: 'testlib',
      checker: { lang: 'cc', file: 'checker.cpp' },
      subtasks: [{
        id: 1, type: 'sum', score: 100,
        cases: [{ ...CASE_1, id: 2, score: 90, hintPublic: false }, { ...CASE_2, id: 1, score: 10 }],
      }],
    };
    const source = `# original\n${YAML.stringify(input)}`;
    const { config } = parseJudgeConfig(source);
    expect(config.subtasks?.[0].cases.map((c) => c.score)).toEqual([90, 10]);
    expect(YAML.parse(serializeJudgeConfig(config))).toEqual(input);
    const limit = serializeJudgeConfig({ ...config, time: '2s' }, { preserveSource: source });
    expect(YAML.parse(limit)).toEqual({ ...input, time: '2s' });
    expect(limit).toContain('# original');
    const reloaded = parseJudgeConfig(limit).config;
    reloaded.subtasks![0].cases[1].hint = 'check boundaries';
    const edited = serializeJudgeConfig(reloaded, { preserveSource: limit });
    const expected = structuredClone(input);
    Object.assign(expected.subtasks[0].cases[1], { hint: 'check boundaries' });
    expect(YAML.parse(edited)).toEqual({ ...expected, time: '2s' });
    expect(parseJudgeConfig(edited).config).toEqual(reloaded);
  });

  it('keeps flat case scores attached to the right input after reordering', () => {
    const cases = [{ ...CASE_1, score: 90.5 }, { ...CASE_2, score: 9.5 }];
    const source = YAML.stringify({ cases, score: 100, validator: 'validate.cpp' });
    const config = parseJudgeConfig(source).config;
    config.cases!.reverse();
    expect(YAML.parse(serializeJudgeConfig(config, { preserveSource: source }))).toEqual({
      cases: [...cases].reverse(), score: 100, validator: 'validate.cpp',
    });
  });

  it('round-trips a full config through serialize and parse', () => {
    const config: JudgeConfig = {
      type: 'default',
      time: '1s',
      memory: '256m',
      checker: 'chk.cc',
      checker_type: 'testlib',
      score: 'min',
      langs: ['cc.cc14o', 'py.py3'],
      time_limit_rate: { 'py.py3': 3 },
      subtasks: [
        { id: 1, score: 40, type: 'min', cases: [CASE_1] },
        {
          id: 2,
          score: 60,
          type: 'sum',
          time: '2s',
          memory: '512m',
          if: [1],
          cases: [{ input: '2.in', output: '2.out', hint: 'watch overflow', hintPublic: true, videoUrl: 'https://v.example', videoPublic: false }],
        },
      ],
    };
    const { config: back, error } = parseJudgeConfig(serializeJudgeConfig(config));
    expect(error).to.equal(undefined);
    // parseJudgeConfig always materializes the program-file keys, so the
    // round-tripped object carries them as explicit undefined.
    expect(back).to.deep.equal({ ...config, interactor: undefined, user: undefined, manager: undefined, filename: undefined });
  });

  it('round-trips an interactive config', () => {
    const config: JudgeConfig = { type: 'interactive', interactor: 'interactor.cc', cases: [CASE_1] };
    const { config: back } = parseJudgeConfig(serializeJudgeConfig(config));
    expect(back.type).to.equal('interactive');
    expect(back.interactor).to.equal('interactor.cc');
    expect(back.cases).to.deep.equal([CASE_1]);
  });

  it('preserves comments when only scalar fields change', () => {
    const source = '# judge tuned by hand\ntime: 1s\nmemory: 256m\ncases:\n  - input: 1.in\n    output: 1.out\n';
    const { config } = parseJudgeConfig(source);
    const out = serializeJudgeConfig({ ...config, time: '2s' }, { preserveSource: source });
    expect(out).to.include('# judge tuned by hand');
    expect(out).to.include('time: 2s');
    expect(out).to.include('memory: 256m');
  });

  it('deletes removed scalar fields in the preserved document', () => {
    const source = '# judge tuned by hand\ntime: 1s\nmemory: 256m\ncases:\n  - input: 1.in\n    output: 1.out\n';
    const { config } = parseJudgeConfig(source);
    const out = serializeJudgeConfig({ ...config, memory: undefined }, { preserveSource: source });
    expect(out).to.include('# judge tuned by hand');
    expect(out).to.not.include('memory');
  });

  it('keeps top-level comments when the case structure changes', () => {
    const source = '# judge tuned by hand\ntime: 1s\ncases:\n  - input: 1.in\n    output: 1.out\n';
    const { config } = parseJudgeConfig(source);
    const out = serializeJudgeConfig({ ...config, cases: [...config.cases!, CASE_2] }, { preserveSource: source });
    expect(out).to.include('# judge tuned by hand');
    const { config: back } = parseJudgeConfig(out);
    expect(back.cases).to.deep.equal([CASE_1, CASE_2]);
  });

  it('reports invalid source documents instead of replacing their contents', () => {
    expect(() => serializeJudgeConfig({ type: 'default', time: '3s' }, { preserveSource: 'just a plain scalar' })).toThrow();
  });
});

describe('classify', () => {
  it('classifies extension-based inputs and outputs with their stems', () => {
    expect(classify('1.in')).to.deep.equal({ kind: 'input', stem: '1' });
    expect(classify('3.out')).to.deep.equal({ kind: 'output', stem: '3' });
    expect(classify('5.ans')).to.deep.equal({ kind: 'output', stem: '5' });
    expect(classify('7.input')).to.deep.equal({ kind: 'input', stem: '7' });
    expect(classify('7.output')).to.deep.equal({ kind: 'output', stem: '7' });
  });

  it('uses only the basename of a path', () => {
    expect(classify('testdata/deep/3.out')).to.deep.equal({ kind: 'output', stem: '3' });
  });

  it('strips data, test, and case prefixes from the stem', () => {
    expect(classify('test1.in')).to.deep.equal({ kind: 'input', stem: '1' });
    expect(classify('case_2.in')).to.deep.equal({ kind: 'input', stem: '2' });
    expect(classify('data-7.ans')).to.deep.equal({ kind: 'output', stem: '7' });
  });

  it('classifies input/output basename prefixes with any extension', () => {
    expect(classify('input01.txt')).to.deep.equal({ kind: 'input', stem: '01' });
    expect(classify('output01.txt')).to.deep.equal({ kind: 'output', stem: '01' });
  });

  it('classifies unrelated files as other with an empty stem', () => {
    expect(classify('readme.md')).to.deep.equal({ kind: 'other', stem: '' });
    expect(classify('checker.cpp')).to.deep.equal({ kind: 'other', stem: '' });
  });
});

describe('autoPair', () => {
  it('pairs matching stems and reports nothing else', () => {
    const result = autoPair(['1.in', '1.out', '2.in', '2.out']);
    expect(result.pairs).to.deep.equal([CASE_1, CASE_2]);
    expect(result.unpairedInputs).to.deep.equal([]);
    expect(result.unpairedOutputs).to.deep.equal([]);
    expect(result.others).to.deep.equal([]);
  });

  it('orders pairs by natural stem sort so 10 follows 2', () => {
    const result = autoPair(['test10.in', 'test10.out', 'test2.in', 'test2.out', 'test1.in', 'test1.out']);
    expect(result.pairs.map((p) => p.input)).to.deep.equal(['test1.in', 'test2.in', 'test10.in']);
  });

  it('pairs .in with .ans and mixed naming schemes', () => {
    const result = autoPair(['1.in', '1.ans', 'input02.txt', 'output02.txt']);
    expect(result.pairs).to.deep.equal([
      { input: '1.in', output: '1.ans' },
      { input: 'input02.txt', output: 'output02.txt' },
    ]);
  });

  it('keeps original filename casing in pairs', () => {
    const result = autoPair(['A.IN', 'a.out']);
    expect(result.pairs).to.deep.equal([{ input: 'A.IN', output: 'a.out' }]);
  });

  it('reports unpaired inputs and outputs separately', () => {
    const result = autoPair(['1.in', '2.in', '1.out', '3.out']);
    expect(result.pairs).to.deep.equal([CASE_1]);
    expect(result.unpairedInputs).to.deep.equal(['2.in']);
    expect(result.unpairedOutputs).to.deep.equal(['3.out']);
  });

  it('routes config files and judge programs to others', () => {
    const result = autoPair(['config.yaml', 'sub/config.yml', 'checker.cpp', 'interactor.py', 'validator.cc', 'user.cc', 'readme.md', '1.in', '1.out']);
    expect(result.pairs).to.deep.equal([CASE_1]);
    expect(result.others).to.deep.equal(['config.yaml', 'sub/config.yml', 'checker.cpp', 'interactor.py', 'validator.cc', 'user.cc', 'readme.md']);
  });

  it('silently drops a later file whose stem was already claimed', () => {
    // Documented quirk: '1.in' and 'test1.in' normalize to the same stem;
    // the second file is neither paired nor listed as unpaired or other.
    const result = autoPair(['1.in', 'test1.in', '1.out']);
    expect(result.pairs).to.deep.equal([CASE_1]);
    expect(result.unpairedInputs).to.deep.equal([]);
    expect(result.unpairedOutputs).to.deep.equal([]);
    expect(result.others).to.deep.equal([]);
  });

  it('returns all-empty results for an empty file list', () => {
    expect(autoPair([])).to.deep.equal({ pairs: [], unpairedInputs: [], unpairedOutputs: [], others: [] });
  });
});

describe('validateConfig', () => {
  it('keeps decimal case weights and allocates the remainder for the same total as the judge', () => {
    const cases = [{ ...CASE_1, score: 2.3 }, CASE_2];
    expect(inspectJudgeConfig({ type: 'default', cases }, FILES_12).totalScore).toBe(100);
    const subtasks = [{ type: 'sum' as const, score: 10.1, cases }, { score: 89.9, cases: [CASE_2] }];
    expect(inspectJudgeConfig({ type: 'default', subtasks }, FILES_12)).toEqual({ issues: [], totalScore: 100 });
    expect(parseJudgeConfig('cases: [{input: 1.in, output: 1.out, score: -1}]').error).toContain('非负数');
  });

  it('accepts a flat config whose files all exist', () => {
    expect(validateConfig({ type: 'default', cases: [CASE_1, CASE_2] }, FILES_12)).to.deep.equal([]);
  });

  it('accepts the judge placeholder for a case without an output file', () => {
    expect(validateConfig({ type: 'default', cases: [{ ...CASE_1, output: '/dev/null' }] }, FILES_12)).toEqual([]);
  });

  it('computes missing scores and fractional sums using the judge rules', () => {
    const subtasks = [{ id: 4, score: 1.1, cases: [CASE_1] }, { score: 64.1, cases: [CASE_2] }, { cases: [CASE_1] }];
    expect(validateConfig({ type: 'default', subtasks }, FILES_12)).toEqual([]);
    expect(subtasks[2]).toEqual({ cases: [CASE_1] });
  });

  it('flags missing input and output files as errors', () => {
    const issues = validateConfig({ type: 'default', cases: [{ input: 'a.in', output: 'a.out' }] }, new Set(['a.in']));
    expect(issues).to.deep.equal([{ level: 'error', message: '输出文件不存在: a.out', subtaskId: undefined }]);
  });

  it('warns when a default-typed config has no cases at all', () => {
    const issues = validateConfig(emptyConfig(), new Set());
    expect(issues).to.deep.equal([{ level: 'warning', message: '尚未配置测试用例' }]);
  });

  it('does not demand cases for non-default problem types', () => {
    expect(validateConfig({ type: 'objective' }, new Set())).to.deep.equal([]);
  });

  it('attaches the subtask id to case-file errors', () => {
    const issues = validateConfig({ type: 'default', subtasks: [{ id: 7, cases: [CASE_1] }] }, new Set());
    expect(issues.map((i) => i.subtaskId)).to.deep.equal([7, 7]);
    expect(issues.every((i) => i.level === 'error')).to.equal(true);
  });

  it.each([[1, 1], [2, undefined]])('rejects duplicate effective ids (%s, %s)', (first, second) => {
    const issues = validateConfig(
      { type: 'default', subtasks: [{ id: first, cases: [CASE_1] }, { id: second, cases: [CASE_2] }] },
      FILES_12,
    );
    expect(issues).toMatchObject([{ level: 'error', message: expect.stringContaining(`子任务编号 ${first} 重复`) }]);
  });

  it('warns about a subtask with no cases', () => {
    const issues = validateConfig({ type: 'default', subtasks: [{ id: 1, cases: [] }] }, new Set());
    expect(issues).to.deep.equal([{ level: 'warning', message: 'Subtask 1 没有测试用例', subtaskId: 1 }]);
  });

  it('warns when subtask scores do not sum to 100', () => {
    const issues = validateConfig(
      { type: 'default', subtasks: [{ id: 1, score: 40, cases: [CASE_1] }, { id: 2, score: 50, cases: [CASE_2] }] },
      FILES_12,
    );
    expect(issues).to.deep.equal([{
      level: 'warning',
      message: '总分为 90，不是 100（仅作本题内部权重；加入试卷后按比例折算为卷面分）',
    }]);
  });

  it('accepts scores summing to exactly 100 and skips the check when no scores are set', () => {
    expect(
      validateConfig(
        { type: 'default', subtasks: [{ id: 1, score: 40, cases: [CASE_1] }, { id: 2, score: 60, cases: [CASE_2] }] },
        FILES_12,
      ),
    ).to.deep.equal([]);
    expect(
      validateConfig({ type: 'default', subtasks: [{ id: 1, cases: [CASE_1] }] }, FILES_12),
    ).to.deep.equal([]);
  });

  it('flags dependencies on unknown subtasks', () => {
    const issues = validateConfig(
      { type: 'default', subtasks: [{ id: 1, if: [99], cases: [CASE_1] }] },
      FILES_12,
    );
    expect(issues).to.deep.equal([{ level: 'error', message: '子任务 1 依赖的子任务 99 不存在', subtaskId: 1 }]);
  });

  it('detects a self-dependency as a cycle', () => {
    const issues = validateConfig(
      { type: 'default', subtasks: [{ id: 1, if: [1], cases: [CASE_1] }] },
      FILES_12,
    );
    expect(issues).to.deep.equal([{ level: 'error', message: '子任务 1 存在循环依赖', subtaskId: 1 }]);
  });

  it('detects a two-node dependency cycle', () => {
    const issues = validateConfig(
      { type: 'default', subtasks: [{ id: 1, if: [2], cases: [CASE_1] }, { id: 2, if: [1], cases: [CASE_2] }] },
      FILES_12,
    );
    expect(issues).to.deep.equal([{ level: 'error', message: '子任务 1 存在循环依赖', subtaskId: 1 }]);
  });

  it('accepts an acyclic dependency chain', () => {
    expect(
      validateConfig(
        { type: 'default', subtasks: [{ id: 1, cases: [CASE_1] }, { id: 2, if: [1], cases: [CASE_2] }] },
        FILES_12,
      ),
    ).to.deep.equal([]);
  });

  it('rejects unsupported checker types such as float or custom', () => {
    for (const checker_type of ['float', 'custom']) {
      const issues = validateConfig({ type: 'default', checker_type, cases: [CASE_1] }, FILES_12);
      expect(issues.some((i) => i.level === 'error')).to.equal(true);
    }
  });

  it('requires a checker file for file-based checker types', () => {
    for (const checker_type of ['hustoj', 'lemon', 'qduoj', 'syzoj', 'testlib', 'kattis']) {
      const missing = validateConfig({ type: 'default', checker_type, cases: [CASE_1] }, FILES_12);
      expect(missing.some((i) => i.level === 'error')).to.equal(true);
      expect(validateConfig({ type: 'default', checker_type, checker: 'chk.cc', cases: [CASE_1] }, FILES_12)).to.deep.equal([]);
    }
  });

  it('requires an interactor for interactive problems', () => {
    expect(validateConfig({ type: 'interactive' }, new Set())).to.deep.equal([
      { level: 'error', message: '交互题缺少 interactor 文件' },
    ]);
    expect(validateConfig({ type: 'interactive', interactor: 'i.cc' }, new Set())).to.deep.equal([]);
  });

  it('requires only manager for communication problems', () => {
    expect(validateConfig({ type: 'communication', user: 'u.cc' }, new Set()).some((i) => i.level === 'error')).to.equal(true);
    expect(validateConfig({ type: 'communication', manager: 'm.cc' }, new Set())).to.deep.equal([]);
  });

  it('flags explicit case score mismatch inside type: min subtasks (#28:T04-D02)', () => {
    const issues = inspectJudgeConfig(
      {
        type: 'default',
        subtasks: [{ id: 1, type: 'min', score: 40, cases: [{ input: '1.in', output: '1.out', score: 20 }] }],
      },
      FILES_12,
    ).issues;
    expect(issues.some((i) => i.level === 'error' && i.subtaskId === 1)).to.equal(true);
  });

  it('flags explicit case score mismatch when subtask type is omitted (default min) (#28:T04-D02, W3-O-F1)', () => {
    const explicitScoreIssues = inspectJudgeConfig(
      {
        type: 'default',
        subtasks: [
          { id: 1, score: 40, cases: [{ input: '1.in', output: '1.out', score: 20 }] },
          { id: 2, score: 60, cases: [{ input: '2.in', output: '2.out' }] },
        ],
      },
      FILES_12,
    ).issues;
    expect(explicitScoreIssues.some((i) => i.level === 'error' && i.subtaskId === 1)).to.equal(true);

    const omittedScoreConflictIssues = inspectJudgeConfig(
      {
        type: 'default',
        subtasks: [
          { id: 1, cases: [{ input: '1.in', output: '1.out', score: 20 }] },
          { id: 2, cases: [{ input: '2.in', output: '2.out' }] },
        ],
      },
      FILES_12,
    ).issues;
    expect(omittedScoreConflictIssues.some((i) => i.level === 'error' && i.subtaskId === 1)).to.equal(true);

    const omittedScoreMatchingIssues = inspectJudgeConfig(
      {
        type: 'default',
        subtasks: [
          { id: 1, cases: [{ input: '1.in', output: '1.out', score: 50 }] },
          { id: 2, cases: [{ input: '2.in', output: '2.out' }] },
        ],
      },
      FILES_12,
    ).issues;
    expect(omittedScoreMatchingIssues.filter((i) => i.level === 'error')).to.deep.equal([]);
  });
});

describe('assignSequentialIds', () => {
  it('fills missing ids with the 1-based position and keeps explicit ids', () => {
    const input = [{ cases: [] }, { id: 5, cases: [] }, { cases: [] }];
    expect(assignSequentialIds(input).map((s) => s.id)).to.deep.equal([1, 5, 3]);
  });

  it('returns new objects without mutating the input', () => {
    const input = [{ cases: [] }];
    const result = assignSequentialIds(input);
    expect(result[0]).to.not.equal(input[0]);
    expect(input[0]).to.deep.equal({ cases: [] });
  });
});

describe('flattenCases', () => {
  it('concatenates cases across subtasks in order', () => {
    const config: JudgeConfig = {
      type: 'default',
      cases: [{ input: 'ignored.in', output: 'ignored.out' }],
      subtasks: [{ id: 1, cases: [CASE_1] }, { id: 2, cases: [CASE_2] }],
    };
    expect(flattenCases(config)).to.deep.equal([CASE_1, CASE_2]);
  });

  it('falls back to the flat cases list when subtasks are absent or empty', () => {
    expect(flattenCases({ type: 'default', cases: [CASE_1] })).to.deep.equal([CASE_1]);
    expect(flattenCases({ type: 'default', subtasks: [], cases: [CASE_1] })).to.deep.equal([CASE_1]);
  });

  it('returns an empty list when there is nothing to flatten', () => {
    expect(flattenCases(emptyConfig())).to.deep.equal([]);
  });
});
