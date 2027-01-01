/**
 * Judge config (config.yaml) parsing, serializing, validation, and helpers
 * for the problem-config UI rewrite.
 *
 * Hydro's judge config supports both a flat `cases` list and grouped
 * `subtasks`, plus per-case time/memory overrides, dependency `if`,
 * checker/interactor configuration, and language whitelists. Preserve
 * fields the form does not edit, including data attached to a moved case.
 */

import {
  addJudgeScores,
  assignCaseScores,
  assignSubtaskScores,
  caseHintVisibilityIssue,
  isRecord,
  orderSubtasksByDependency,
  ProblemType as HydroProblemType,
  SubtaskDependencyError,
  SubtaskIdError,
} from '@hydrooj/common';
import * as YAML from 'yaml';

/* ────────────────────────────────────────────────────────────────── */
/*  Types                                                             */
/* ────────────────────────────────────────────────────────────────── */

export type ProblemType = `${HydroProblemType}`;

export type CheckerType = 'default' | 'strict' | 'hustoj' | 'lemon' | 'qduoj' | 'syzoj' | 'testlib' | 'kattis';

const SUPPORTED_CHECKER_TYPES = new Set<string>(['default', 'strict', 'hustoj', 'lemon', 'qduoj', 'syzoj', 'testlib', 'kattis']);
const FILE_CHECKER_TYPES = new Set<string>(['hustoj', 'lemon', 'qduoj', 'syzoj', 'testlib', 'kattis']);

function hasProgramFile(program: JudgeProgram | undefined): boolean {
  if (typeof program === 'string') return program.trim().length > 0;
  if (program && typeof program.file === 'string') return program.file.trim().length > 0;
  return false;
}

export type ScoreMode = 'sum' | 'min' | 'max';
export type JudgeProgram = string | { file: string; lang?: string };

export interface JudgeCase {
  id?: number;
  score?: number;
  input: string;
  output: string;
  time?: string | number;
  memory?: string | number;
  /** PTA-style hint shown next to this case in the record (judge) detail. */
  hint?: string;
  hintPublic?: boolean;
  hintTeacher?: boolean;
  /** Per-test-point explainer video link, shown next to the hint. */
  videoUrl?: string;
  /** Author intent for the video link; absent = follow hintPublic. */
  videoPublic?: unknown;
}

export interface JudgeSubtask {
  /** numeric id; we assign sequentially when serializing if absent */
  id?: number;
  score?: number;
  type?: ScoreMode;
  time?: string | number;
  memory?: string | number;
  /** dependency: ids of subtasks that must pass first */
  if?: number[];
  cases: JudgeCase[];
}

export interface JudgeConfig {
  type: ProblemType;
  time?: string | number;
  memory?: string | number;
  checker?: JudgeProgram;
  checker_type?: CheckerType | string;
  /** for checker_type='float' */
  float_relative?: number;
  float_absolute?: number;
  /** Preserve existing YAML. Only subtask.type selects a scoring mode. */
  score?: ScoreMode | number;
  /** allowed languages (empty = all) */
  langs?: string[];

  // Interactive / communication
  interactor?: JudgeProgram;
  user?: JudgeProgram;
  manager?: JudgeProgram;

  // Submit answer
  filename?: string;

  /**
   * Per-language multipliers Hydro actually consumes.
   * The UI shows ABSOLUTE values per language but persists rates here so
   * the upstream judge runtime doesn't have to change.
   */
  time_limit_rate?: Record<string, number>;
  memory_limit_rate?: Record<string, number>;

  // Both may be present while grouping cases. Save only one of the two forms.
  cases?: JudgeCase[];
  subtasks?: JudgeSubtask[];
}

/* ────────────────────────────────────────────────────────────────── */
/*  Time / memory parsing & formatting                                 */
/* ────────────────────────────────────────────────────────────────── */

export {
  formatMemory,
  formatTime,
  joinMemory,
  joinTime,
  parseMemoryMB,
  parseTimeMS,
  splitMemory,
  splitTime,
} from './judge-limits';

/* ────────────────────────────────────────────────────────────────── */
/*  Parsing                                                           */
/* ────────────────────────────────────────────────────────────────── */

export function parseJudgeConfig(yaml: string): { config: JudgeConfig; error?: string } {
  if (!yaml.trim()) return { config: emptyConfig() };
  try {
    return { config: normalizeConfig(editableJudgeConfig(yaml).toJS()) };
  } catch (error) {
    return { config: emptyConfig(), error: error instanceof Error ? error.message : String(error) };
  }
}

function readProgram(value: unknown, key: string): JudgeProgram | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.file === 'string' && (value.lang === undefined || typeof value.lang === 'string')) {
    return { ...value, file: value.file, lang: value.lang };
  }
  throw new TypeError(`${key} 必须是文件名或含 file 的配置对象`);
}

function rates(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).map(([key, v]) => [key, Number(v)] as const).filter(([, v]) => Number.isFinite(v) && v > 0);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function scoreMode(value: unknown): ScoreMode | undefined {
  return value === 'sum' || value === 'min' || value === 'max' ? value : undefined;
}

function readLimit(value: unknown): string | number {
  if (typeof value === 'string' || typeof value === 'number') return value;
  throw new TypeError('时间和内存限制必须是数值或带单位的字符串');
}

function normalizeConfig(raw: unknown): JudgeConfig {
  if (!isRecord(raw)) throw new TypeError('评测配置必须是 YAML 对象');
  const {
    type: rawType = HydroProblemType.Default, time, memory, checker, checker_type, score, langs, interactor, user, manager, filename,
    float_relative, float_absolute, time_limit_rate, memory_limit_rate, cases, subtasks, ...other
  } = raw;
  const type = Object.values(HydroProblemType).find((value) => value === rawType);
  if (!type) throw new TypeError('无法识别评测配置中的题目类型');
  const config: JudgeConfig = {
    ...other,
    type,
    time: time == null ? undefined : readLimit(time),
    memory: memory == null ? undefined : readLimit(memory),
    checker: readProgram(checker, 'checker'),
    checker_type: typeof checker_type === 'string' ? checker_type : undefined,
    score: typeof score === 'number' ? score : scoreMode(score),
    langs: Array.isArray(langs) ? langs.map(String) : undefined,
    interactor: readProgram(interactor, 'interactor'),
    user: readProgram(user, 'user'),
    manager: readProgram(manager, 'manager'),
    filename: typeof filename === 'string' ? filename : undefined,
  };
  if (typeof float_relative === 'number') config.float_relative = float_relative;
  if (typeof float_absolute === 'number') config.float_absolute = float_absolute;
  const timeRates = rates(time_limit_rate);
  const memoryRates = rates(memory_limit_rate);
  if (timeRates) config.time_limit_rate = timeRates;
  if (memoryRates) config.memory_limit_rate = memoryRates;
  if (cases !== undefined) config.cases = normalizeCases(cases);
  if (subtasks !== undefined) {
    if (!Array.isArray(subtasks)) throw new TypeError('subtasks 必须是数组');
    config.subtasks = subtasks.map(normalizeSubtask);
  }
  return config;
}

function normalizeCases(cases: unknown, subtaskId?: number): JudgeCase[] {
  if (!Array.isArray(cases)) throw new TypeError('cases 必须是数组');
  return cases.map((raw: unknown, index) => {
    if (!isRecord(raw)) throw new TypeError(`第 ${index + 1} 个测试用例必须是对象`);
    const { input, output, in: src, out: dest, id, score, time, memory, hint, videoUrl, ...other } = raw;
    const position = subtaskId === undefined ? index + 1 : `${subtaskId}-${index + 1}`;
    if (hint !== undefined && typeof hint !== 'string') throw new TypeError(`测试点 ${position} 的提示必须是文本`);
    const issue = caseHintVisibilityIssue(raw.hintPublic, raw.hintTeacher);
    if (issue === 'invalid_type') throw new TypeError(`测试点 ${position} 的提示公开标记必须是布尔值`);
    if (issue === 'conflict') throw new TypeError(`测试点 ${position} 的文字提示不能同时设为公开和允许组卷教师开放`);
    const c: JudgeCase = { ...other, input: String(input ?? src ?? ''), output: String(output ?? dest ?? '') };
    if (typeof id === 'number') c.id = id;
    if (score != null) {
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) throw new TypeError(`第 ${index + 1} 个测试用例的分值必须是非负数`);
      c.score = score;
    }
    if (time != null) c.time = readLimit(time);
    if (memory != null) c.memory = readLimit(memory);
    if (hint) c.hint = hint;
    if (typeof videoUrl === 'string' && videoUrl) c.videoUrl = videoUrl;
    return c;
  });
}

function normalizeSubtask(raw: unknown, index: number): JudgeSubtask {
  if (!isRecord(raw)) throw new TypeError(`第 ${index + 1} 个子任务必须是对象`);
  const { id = index + 1, score, type, time, memory, if: deps, cases = [], ...other } = raw;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new TypeError(`第 ${index + 1} 个子任务的编号必须是安全整数`);
  const out: JudgeSubtask = { ...other, id, cases: normalizeCases(cases, id) };
  if (typeof score === 'number') out.score = score;
  const mode = scoreMode(type);
  if (mode) out.type = mode;
  if (time != null) out.time = readLimit(time);
  if (memory != null) out.memory = readLimit(memory);
  if (deps !== undefined) {
    if (!Array.isArray(deps) || !deps.every(Number.isSafeInteger)) throw new TypeError(`子任务 ${id} 的依赖必须是整数编号列表`);
    out.if = deps;
  }
  return out;
}

export function emptyConfig(): JudgeConfig {
  return { type: 'default' };
}

/* ────────────────────────────────────────────────────────────────── */
/*  Serializing                                                       */
/* ────────────────────────────────────────────────────────────────── */

function quotedText(value: string) {
  const text = new YAML.Scalar(value);
  text.type = YAML.Scalar.QUOTE_DOUBLE;
  return text;
}

function filenameField(name: string) {
  return ambiguousText(name) ? quotedText(name) : name;
}

function caseFields(c: JudgeCase) {
  const { hint, input, output, ...row } = c;
  if (row.time === '') delete row.time;
  if (row.memory === '') delete row.memory;
  if (!row.videoUrl) delete row.videoUrl;
  return {
    ...row,
    input: filenameField(input),
    output: filenameField(output),
    ...(hint ? { hint: quotedText(hint) } : {}),
  };
}

function configFields(config: JudgeConfig): Record<string, unknown> {
  const { type, cases, subtasks, langs, time_limit_rate, memory_limit_rate, ...other } = config;
  const obj: Record<string, unknown> = { ...other };
  for (const key of Object.keys(obj)) if (obj[key] === undefined) delete obj[key];
  for (const key of ['filename', 'checker', 'interactor', 'user', 'manager'] as const) {
    const program = config[key];
    if (typeof program === 'string') obj[key] = filenameField(program);
    else if (program) obj[key] = { ...program, file: filenameField(program.file) };
  }
  if (type !== 'default') obj.type = type;
  if (langs?.length) obj.langs = langs;
  if (time_limit_rate && Object.keys(time_limit_rate).length) obj.time_limit_rate = time_limit_rate;
  if (memory_limit_rate && Object.keys(memory_limit_rate).length) obj.memory_limit_rate = memory_limit_rate;
  if (cases?.length) obj.cases = cases.map(caseFields);
  if (subtasks?.length) obj.subtasks = assignSequentialIds(subtasks).map((s) => ({ ...s, cases: s.cases.map(caseFields) }));
  return obj;
}

// js-yaml's default schema also resolves timestamps and numbers outside the editor's YAML 1.2 core schema.
const timestamp = /^\d{4}-(?:\d{2}-\d{2}|\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[+-]\d\d?(?::\d{2})?))?)$/;
const decimal = /^(?:[+-]?\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:[eE][+-]?\d+)?$/;
const baseInteger = /^[+-]?0(?:b[01_]+|o[0-7_]+|x[\da-fA-F_]+)$/;

function ambiguousText(text: string) {
  return timestamp.test(text) || (!text.endsWith('_') && (decimal.test(text) || baseInteger.test(text)));
}

function plainAliasValue(text: string) {
  if (timestamp.test(text)) return text;
  // Use a number both YAML readers accept, including signed binary and hex limits.
  const magnitude = Number(text.replace(/^[+-]/, '').replaceAll('_', ''));
  return Number.isFinite(magnitude) ? String(text.startsWith('-') ? -magnitude : magnitude) : text;
}

export class JudgeConfigAliasError extends Error {}

function aliasTargets(doc: YAML.Document, previous?: ReadonlyMap<YAML.Alias, YAML.Node>) {
  const anchors = new Map<string, YAML.Node>();
  const targets = new Map<YAML.Alias, YAML.Node>();
  // Bind references in document order. A later anchor can reuse an earlier name.
  YAML.visit(doc, {
    Node(_, node) {
      if (node.anchor) anchors.set(node.anchor, node);
      if (!YAML.isAlias(node)) return;
      const target = anchors.get(node.source);
      if (!target || (previous && previous.get(node) !== target)) {
        throw new JudgeConfigAliasError(`锚点 &${node.source} 缺失或指向发生变化，请在原始 YAML 中检查引用 *${node.source}。`);
      }
      targets.set(node, target);
    },
  });
  return targets;
}

function hintEdits(doc: YAML.Document, targets: ReadonlyMap<YAML.Alias, YAML.Node>) {
  const references = new Map<YAML.Node, YAML.Alias[]>();
  for (const [alias, target] of targets) {
    const aliases = references.get(target) ?? [];
    aliases.push(alias);
    references.set(target, aliases);
  }
  const resolve = (node: unknown) => YAML.isAlias(node) ? targets.get(node) : node;
  const edits = new Map<YAML.Node, string>();
  const containers = new Map<YAML.Node, string>();
  // Hydro reads YAML merge keys. Keep the path to an inherited field so
  // changing it cannot also change the source of a merge outside the cases.
  function field(map: YAML.YAMLMap, key: string, parents: unknown[], seen?: Set<YAML.YAMLMap>): unknown {
    if (map.has(key)) return map.get(key, true);
    if (seen?.has(map) || !map.has('<<')) return;
    const merge = map.items.find((item) => YAML.isScalar(item.key) && item.key.type === YAML.Scalar.PLAIN && item.key.value === '<<');
    if (!merge) return;
    const visited = seen ?? new Set<YAML.YAMLMap>();
    visited.add(map);
    const sources = resolve(merge.value);
    for (const entry of YAML.isSeq(sources) ? sources.items : [merge.value]) {
      const source = resolve(entry);
      if (!YAML.isMap(source)) continue;
      const value = field(source, key, parents, visited);
      if (value === undefined) continue;
      parents.push(merge.value, entry);
      return value;
    }
  }

  function collect(cases: unknown, path: string, parents: unknown[] = []) {
    const rows = resolve(cases);
    if (!YAML.isSeq(rows)) return;
    for (const [index, entry] of rows.items.entries()) {
      const row = resolve(entry);
      if (!YAML.isMap(row)) continue;
      const ancestry = [...parents, cases, entry];
      const hint = field(row, 'hint', ancestry);
      if (!YAML.isScalar(hint) && !YAML.isAlias(hint)) continue;
      const value = resolve(hint);
      if (!YAML.isScalar(value) || value.type !== YAML.Scalar.PLAIN || value.tag || typeof value.value !== 'string' || !ambiguousText(value.value)) continue;
      for (const parent of ancestry) {
        if (YAML.isAlias(parent) || (YAML.isNode(parent) && references.has(parent))) {
          containers.set(parent, `${path}[${index}].hint`);
        }
      }
      // A hint alias needs its own string. For a hint anchor, other consumers
      // must retain the original plain scalar and its server-side type.
      edits.set(hint, JSON.stringify(value.value));
      for (const alias of references.get(hint) ?? []) {
        if (!edits.has(alias)) edits.set(alias, plainAliasValue(value.value));
      }
    }
  }
  if (!YAML.isMap(doc.contents)) return edits;
  const flatParents: unknown[] = [];
  collect(field(doc.contents, 'cases', flatParents), 'cases', flatParents);
  const groupParents: unknown[] = [];
  const groups = field(doc.contents, 'subtasks', groupParents);
  const subtasks = resolve(groups);
  if (YAML.isSeq(subtasks)) {
    for (const [index, group] of subtasks.items.entries()) {
      const subtask = resolve(group);
      if (!YAML.isMap(subtask)) continue;
      const parents = [...groupParents, groups, group];
      collect(field(subtask, 'cases', parents), `subtasks[${index}].cases`, parents);
    }
  }
  // Reusing the same row inside cases is safe. A shared collection outside
  // cases would implicitly change an unrelated field when its hint is quoted.
  for (const [alias, target] of targets) {
    if (containers.has(alias) === containers.has(target)) continue;
    const path = containers.get(alias) ?? containers.get(target);
    throw new TypeError(`${path} 与 *${alias.source} 共用一组配置，请展开该别名或给提示单独加引号。`);
  }
  return edits;
}

function readDocument(source: string) {
  const doc = YAML.parseDocument(source);
  if (doc.errors.length) throw doc.errors[0];
  return doc;
}

export function prepareJudgeConfigUpload(source: string): string {
  return prepareSource(source, readDocument(source));
}

export async function prepareJudgeConfigFile(file: File): Promise<File> {
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('无法读取评测配置文件。'));
    };
    reader.readAsArrayBuffer(file);
  });
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const submitted = prepareJudgeConfigUpload(source);
  return submitted === source ? file : new File([submitted], file.name, { type: file.type, lastModified: file.lastModified });
}

function editableJudgeConfig(source: string) {
  const doc = readDocument(source);
  const prepared = prepareSource(source, doc);
  return source === prepared ? doc : readDocument(prepared);
}

function prepareSource(source: string, doc: YAML.Document) {
  // Raw YAML keeps its original spacing, comments, line endings and unedited fields.
  const targets = source.includes('*') ? aliasTargets(doc) : new Map<YAML.Alias, YAML.Node>();
  const edits = Array.from(hintEdits(doc, targets), ([node, text]) => {
    if (!node.range) throw new Error('无法定位测试点提示在评测配置中的位置。');
    const [start, end] = node.range;
    return { start, end, text };
  });
  let offset = 0;
  let result = '';
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start)) {
    result += source.slice(offset, start) + text;
    offset = end;
  }
  return result + source.slice(offset);
}

export function serializeJudgeConfig(config: JudgeConfig, opts?: { preserveSource?: string }): string {
  const fields = configFields(config);
  if (!opts?.preserveSource?.trim()) {
    return YAML.stringify(Object.keys(fields).length ? fields : emptyConfig(), { lineWidth: 0 });
  }

  // Compare the form projections so implied defaults and untouched YAML nodes keep their original representation.
  const doc = editableJudgeConfig(opts.preserveSource);
  const before = configFields(normalizeConfig(doc.toJS()));
  const aliases = opts.preserveSource.includes('*') ? aliasTargets(doc) : null;
  for (const key of new Set([...Object.keys(before), ...Object.keys(fields)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(fields[key])) continue;
    if (Object.hasOwn(fields, key)) doc.set(key, fields[key]);
    else doc.delete(key);
  }
  if (aliases?.size) aliasTargets(doc, aliases);
  return doc.toString();
}

/* ────────────────────────────────────────────────────────────────── */
/*  Auto-pair detection                                               */
/* ────────────────────────────────────────────────────────────────── */

export interface PairResult {
  pairs: JudgeCase[];
  unpairedInputs: string[];
  unpairedOutputs: string[];
  /** files that don't look like input/output at all (checker, interactor, …) */
  others: string[];
}

/**
 * Heuristic auto-pair: for each file, decide if it's an input or output,
 * then look up the matching pair.
 *
 * Rules:
 *   1.in    → 1.out / 1.ans
 *   test1.in → test1.out / test1.ans
 *   input01.txt → output01.txt
 *   data1.in → data1.out / data1.ans
 *   foo.in   → foo.out / foo.ans
 *
 * Files containing "checker", "interactor", "manager", "validator" in their
 * basename are excluded from the input/output pool.
 */
export function autoPair(filenames: string[]): PairResult {
  const others: string[] = [];
  const inputs = new Map<string, string>(); // stem -> filename
  const outputs = new Map<string, string>();

  for (const f of filenames) {
    const lower = f.toLowerCase();
    if (/(?:^|\/)(?:config\.yaml|config\.yml)$/i.test(f)) {
      others.push(f);
      continue;
    }
    if (/(?:checker|interactor|manager|validator|user)\./i.test(lower)) {
      others.push(f);
      continue;
    }
    const cls = classify(f);
    if (cls.kind === 'input') {
      // Don't overwrite if a more specific match already claimed this stem.
      if (!inputs.has(cls.stem)) inputs.set(cls.stem, f);
    } else if (cls.kind === 'output') {
      if (!outputs.has(cls.stem)) outputs.set(cls.stem, f);
    } else {
      others.push(f);
    }
  }

  const pairs: JudgeCase[] = [];
  const stems = new Set([...inputs.keys(), ...outputs.keys()]);
  const sortedStems = [...stems].sort(naturalStemCompare);
  const usedInputs = new Set<string>();
  const usedOutputs = new Set<string>();
  for (const stem of sortedStems) {
    const i = inputs.get(stem);
    const o = outputs.get(stem);
    if (i && o) {
      pairs.push({ input: i, output: o });
      usedInputs.add(i);
      usedOutputs.add(o);
    }
  }

  const unpairedInputs = [...inputs.values()].filter((f) => !usedInputs.has(f));
  const unpairedOutputs = [...outputs.values()].filter((f) => !usedOutputs.has(f));
  return { pairs, unpairedInputs, unpairedOutputs, others };
}

/** Classify a filename as input/output/other and return the stem for pairing. */
export function classify(filename: string): { kind: 'input' | 'output' | 'other'; stem: string } {
  const base = filename.replace(/^.*\//, '');
  const lower = base.toLowerCase();

  // Match common patterns
  // 1.in → stem=1
  const m1 = lower.match(/^(.*?)\.(in|input)$/);
  if (m1) return { kind: 'input', stem: normalizeStem(m1[1]) };
  const m2 = lower.match(/^(.*?)\.(out|ans|output)$/);
  if (m2) return { kind: 'output', stem: normalizeStem(m2[1]) };

  // input01.txt / output01.txt
  const m3 = lower.match(/^input(.*?)\.\w+$/);
  if (m3) return { kind: 'input', stem: normalizeStem(m3[1]) };
  const m4 = lower.match(/^output(.*?)\.\w+$/);
  if (m4) return { kind: 'output', stem: normalizeStem(m4[1]) };

  // data1.in / data1.out (covered by m1/m2)
  return { kind: 'other', stem: '' };
}

function normalizeStem(s: string): string {
  // Strip common prefixes like "data" / "test" / "case" before the number.
  return s.replace(/^(data|test|case)[-_]?/i, '').replace(/^[-_]+|[-_]+$/g, '');
}

/** Natural sort so "test10" comes after "test2". */
function naturalStemCompare(a: string, b: string): number {
  const re = /(\d+)/g;
  const aParts = a.split(re);
  const bParts = b.split(re);
  for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
    const pa = aParts[i] ?? '';
    const pb = bParts[i] ?? '';
    const na = Number(pa);
    const nb = Number(pb);
    if (Number.isFinite(na) && Number.isFinite(nb) && /^\d+$/.test(pa) && /^\d+$/.test(pb)) {
      if (na !== nb) return na - nb;
    } else if (pa !== pb) {
      return pa.localeCompare(pb);
    }
  }
  return 0;
}

/* ────────────────────────────────────────────────────────────────── */
/*  Validation                                                        */
/* ────────────────────────────────────────────────────────────────── */

export interface ValidationIssue {
  level: 'error' | 'warning' | 'info';
  message: string;
  requiresYaml?: boolean;
  /** which subtask id is affected (optional) */
  subtaskId?: number;
}

export function inspectJudgeConfig(config: JudgeConfig, fileSet: Set<string>): { issues: ValidationIssue[]; totalScore?: number } {
  const issues: ValidationIssue[] = [];
  let totalScore: number | undefined;

  const checkCases = (cases: JudgeCase[], stid?: number) => {
    for (const c of cases) {
      if (c.input && c.input !== '/dev/null' && !fileSet.has(c.input)) {
        issues.push({ level: 'error', message: `输入文件不存在: ${c.input}`, subtaskId: stid });
      }
      if (c.output && c.output !== '/dev/null' && !fileSet.has(c.output)) {
        issues.push({ level: 'error', message: `输出文件不存在: ${c.output}`, subtaskId: stid });
      }
    }
  };

  if (config.subtasks && config.subtasks.length > 0) {
    if (config.cases?.length) {
      issues.push({ level: 'error', message: '还有未分组的用例，请将它们加入子任务或移除后保存。' });
    }
    let subtasks;
    try {
      subtasks = orderSubtasksByDependency(assignSubtaskScores(config.subtasks.map((st) => ({ ...st, declaredScore: st.score }))));
    } catch (error) {
      if (error instanceof SubtaskDependencyError) {
        const { reason, subtaskId, requiredId } = error;
        const message = {
          cycle: `子任务 ${subtaskId} 存在循环依赖`,
          unknown: `子任务 ${subtaskId} 依赖的子任务 ${requiredId} 不存在`,
          invalid: `子任务 ${subtaskId} 的依赖必须是整数编号列表`,
        }[reason];
        return { issues: [{ level: 'error', message, subtaskId }] };
      }
      if (!(error instanceof SubtaskIdError)) throw error;
      const message = error.duplicateId === undefined
        ? `第 ${error.position} 个子任务的编号必须是安全整数`
        : `子任务编号 ${error.duplicateId} 重复，请在原始 YAML 中修改编号。`;
      return { issues: [{ level: 'error', message, requiresYaml: true }] };
    }
    totalScore = 0;
    for (const st of subtasks) {
      if (st.cases.length === 0) {
        issues.push({ level: 'warning', message: `Subtask ${st.id ?? '?'} 没有测试用例`, subtaskId: st.id });
      }
      checkCases(st.cases, st.id);
      const { maximum, matchesBudget } = assignCaseScores(st.type, st.score, st.cases);
      if (st.declaredScore && !matchesBudget) {
        issues.push({
          level: 'error',
          message: `${st.type === 'max' ? '最高测试点分值为' : '测试点合计'} ${maximum} 分，与设定的 ${st.score} 分不符。请修改分值或留空子任务分数。`,
          subtaskId: st.id,
        });
      }
      if (isDefaultOrMinSubtaskType(st.type)) {
        for (let j = 0; j < st.cases.length; j++) {
          const caseScore = st.cases[j]?.score;
          if (isInvalidMinCaseScore(caseScore, st.score)) {
            issues.push({
              level: 'error',
              message: `子任务 ${st.id ?? '?'} 使用捆绑计分（type: min），测试点 #${j + 1} 不能设置与子任务分值（${st.score}）不同的 score（当前为 ${String(caseScore)}）`,
              subtaskId: st.id,
            });
          }
        }
      }
      totalScore = addJudgeScores(totalScore, maximum);
    }
    if (totalScore > 0 && totalScore !== 100) {
      issues.push({
        level: 'warning',
        message: `总分为 ${totalScore}，不是 100（仅作本题内部权重；加入试卷后按比例折算为卷面分）`,
      });
    }
  } else if (config.cases && config.cases.length > 0) {
    checkCases(config.cases);
    totalScore = assignCaseScores('sum', 100, config.cases).maximum;
  } else if (config.type === 'default' || !config.type) {
    issues.push({ level: 'warning', message: '尚未配置测试用例' });
  }

  const checkerType = typeof config.checker_type === 'string' && config.checker_type ? config.checker_type : 'default';
  if (!SUPPORTED_CHECKER_TYPES.has(checkerType)) {
    issues.push({ level: 'error', message: `不支持的 Checker 类型: ${checkerType}` });
  } else if (FILE_CHECKER_TYPES.has(checkerType) && !hasProgramFile(config.checker)) {
    issues.push({ level: 'error', message: `${checkerType} checker 缺少 checker 文件` });
  }
  if (config.type === 'interactive' && !hasProgramFile(config.interactor)) {
    issues.push({ level: 'error', message: '交互题缺少 interactor 文件' });
  }
  if (config.type === 'communication' && !hasProgramFile(config.manager)) {
    issues.push({ level: 'error', message: '通信题缺少 manager 文件' });
  }

  return { issues, totalScore };
}

/* ────────────────────────────────────────────────────────────────── */
/*  Manipulation helpers                                              */
/* ────────────────────────────────────────────────────────────────── */

/** Treat omitted/empty subtask `type` as `'min'` to match Hydro backend scoring defaults. */
export function isDefaultOrMinSubtaskType(type: unknown): boolean {
  return type === undefined || type === null || type === '' || type === 'min';
}

/** Check whether an explicit `case.score` violates `min` subtask uniform-score validation. */
export function isInvalidMinCaseScore(caseScore: unknown, subtaskScore: number | undefined): boolean {
  if (caseScore === undefined || caseScore === null) return false;
  return typeof caseScore !== 'number' || !Number.isFinite(caseScore) || caseScore <= 0 || caseScore !== subtaskScore;
}

/** Resolve allocated scores per subtask ID via `assignSubtaskScores`, returning empty on structural errors. */
export function resolveAllocatedSubtaskScores(subtasks: readonly JudgeSubtask[]): Map<number, number> {
  try {
    const scored = assignSubtaskScores(subtasks);
    return new Map(scored.map((st) => [st.id, st.score]));
  } catch {
    return new Map();
  }
}

export function assignSequentialIds(subtasks: JudgeSubtask[]) {
  return subtasks.map((s, i) => ({ ...s, id: s.id ?? i + 1 }));
}

/**
 * Build a flat pool of all cases (across cases / subtasks). Used when
 *  switching between flat and grouped modes.
 */
export function flattenCases(config: JudgeConfig): JudgeCase[] {
  if (config.subtasks && config.subtasks.length > 0) {
    return config.subtasks.flatMap((s) => s.cases);
  }
  return config.cases || [];
}
