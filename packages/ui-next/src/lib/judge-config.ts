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

export type CheckerType = 'default' | 'strict' | 'float' | 'lemon' | 'syzoj' | 'testlib' | 'custom';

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
  /** Keep the YAML value unchanged. Only boolean true grants visibility. */
  hintPublic?: unknown;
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

/** Parse a hydro time string ('1s', '1500ms', '0.5s') → milliseconds, or null. */
export function parseTimeMS(input: string | number | undefined | null): number | null {
  if (input == null) return null;
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  // Allow bare numbers; default unit ms
  const m = s.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(ms|s|seconds?|secs?)?$/);
  if (!m) return null;
  const value = Number.parseFloat(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] || 'ms';
  if (unit === 'ms') return Math.round(value);
  return Math.round(value * 1000);
}

/** Parse a hydro memory string ('256m', '512k', '1g') → megabytes (float), or null. */
export function parseMemoryMB(input: string | number | undefined | null): number | null {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*([bkmg]|kb|mb|gb)?$/);
  if (!m) return null;
  const value = Number.parseFloat(m[1]);
  if (!Number.isFinite(value)) return null;
  const unit = m[2] || 'mb';
  if (unit === 'b') return value / (1024 * 1024);
  if (unit === 'k' || unit === 'kb') return value / 1024;
  if (unit === 'g' || unit === 'gb') return value * 1024;
  return value; // m / mb
}

/** Format milliseconds as a human-friendly Hydro time string. */
export function formatTime(ms: number | null | undefined, preferUnit?: 'ms' | 's'): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (preferUnit === 'ms') return `${Math.round(ms)}ms`;
  if (preferUnit === 's') return `${(ms / 1000).toString()}s`;
  if (ms < 1000 || ms % 1000 !== 0) return `${Math.round(ms)}ms`;
  return `${ms / 1000}s`;
}

/** Format megabytes as a Hydro memory string. */
export function formatMemory(mb: number | null | undefined, preferUnit?: 'k' | 'm' | 'g'): string {
  if (mb == null || !Number.isFinite(mb)) return '';
  if (preferUnit === 'k') return `${Math.round(mb * 1024)}k`;
  if (preferUnit === 'g') return `${(mb / 1024).toString()}g`;
  if (preferUnit === 'm') return `${Math.round(mb)}m`;
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024}g`;
  if (mb < 1 && mb > 0) return `${Math.round(mb * 1024)}k`;
  return `${Math.round(mb)}m`;
}

/**
 * Split a Hydro time string into `{ value: number, unit: 'ms' | 's' }`
 * for the dual-input picker. Empty/invalid → `{ value: '', unit: 's' }`.
 */
export function splitTime(input: string | number | undefined | null): { value: string; unit: 'ms' | 's' } {
  if (typeof input === 'number') return { value: String(input), unit: 'ms' };
  if (!input) return { value: '', unit: 's' };
  const s = String(input).trim().toLowerCase();
  const m = s.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*(ms|s)?$/);
  if (!m) return { value: '', unit: 's' };
  const unit = m[2] === 'ms' || (!m[2] && Number.isSafeInteger(Number(m[1]))) ? 'ms' : 's';
  return { value: m[1], unit };
}

/** Split a Hydro memory string into `{ value, unit: 'k'|'m'|'g' }`. */
export function splitMemory(input: string | number | undefined | null): { value: string; unit: 'k' | 'm' | 'g' } {
  if (typeof input === 'number') return { value: String(input), unit: 'm' };
  if (!input) return { value: '', unit: 'm' };
  const s = String(input).trim().toLowerCase();
  const m = s.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))\s*([bkmg]|kb|mb|gb)?$/);
  if (!m) return { value: '', unit: 'm' };
  const unit = m[2] === 'k' || m[2] === 'kb' ? 'k' : m[2] === 'g' || m[2] === 'gb' ? 'g' : 'm';
  return { value: m[1], unit };
}

export function joinTime(value: string, unit: 'ms' | 's'): string | undefined {
  if (!value.trim()) return undefined;
  return `${value}${unit}`;
}

export function joinMemory(value: string, unit: 'k' | 'm' | 'g'): string | undefined {
  if (!value.trim()) return undefined;
  return `${value}${unit}`;
}

/* ────────────────────────────────────────────────────────────────── */
/*  Parsing                                                           */
/* ────────────────────────────────────────────────────────────────── */

export function parseJudgeConfig(yaml: string): { config: JudgeConfig; error?: string } {
  if (!yaml.trim()) return { config: emptyConfig() };
  try {
    return { config: normalizeConfig(YAML.parse(yaml)) };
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

function normalizeCases(cases: unknown): JudgeCase[] {
  if (!Array.isArray(cases)) throw new TypeError('cases 必须是数组');
  return cases.map((raw: unknown, index) => {
    if (!isRecord(raw)) throw new TypeError(`第 ${index + 1} 个测试用例必须是对象`);
    const { input, output, in: src, out: dest, id, score, time, memory, hint, videoUrl, ...other } = raw;
    const c: JudgeCase = { ...other, input: String(input ?? src ?? ''), output: String(output ?? dest ?? '') };
    if (typeof id === 'number') c.id = id;
    if (score != null) {
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) throw new TypeError(`第 ${index + 1} 个测试用例的分值必须是非负数`);
      c.score = score;
    }
    if (time != null) c.time = readLimit(time);
    if (memory != null) c.memory = readLimit(memory);
    if (typeof hint === 'string' && hint) c.hint = hint;
    if (typeof videoUrl === 'string' && videoUrl) c.videoUrl = videoUrl;
    return c;
  });
}

function normalizeSubtask(raw: unknown, index: number): JudgeSubtask {
  if (!isRecord(raw)) throw new TypeError(`第 ${index + 1} 个子任务必须是对象`);
  const { id = index + 1, score, type, time, memory, if: deps, cases = [], ...other } = raw;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new TypeError(`第 ${index + 1} 个子任务的编号必须是安全整数`);
  const out: JudgeSubtask = { ...other, id, cases: normalizeCases(cases) };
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

function caseFields(c: JudgeCase) {
  const row = { ...c };
  if (row.time === '') delete row.time;
  if (row.memory === '') delete row.memory;
  if (!row.hint) delete row.hint;
  if (!row.videoUrl) delete row.videoUrl;
  return row;
}

function configFields(config: JudgeConfig): Record<string, unknown> {
  const { type, cases, subtasks, langs, time_limit_rate, memory_limit_rate, ...other } = config;
  const obj: Record<string, unknown> = { ...other };
  for (const key of Object.keys(obj)) if (obj[key] === undefined) delete obj[key];
  if (type !== 'default') obj.type = type;
  if (langs?.length) obj.langs = langs;
  if (time_limit_rate && Object.keys(time_limit_rate).length) obj.time_limit_rate = time_limit_rate;
  if (memory_limit_rate && Object.keys(memory_limit_rate).length) obj.memory_limit_rate = memory_limit_rate;
  if (cases?.length) obj.cases = cases.map(caseFields);
  if (subtasks?.length) obj.subtasks = assignSequentialIds(subtasks).map((s) => ({ ...s, cases: s.cases.map(caseFields) }));
  return obj;
}

export function serializeJudgeConfig(config: JudgeConfig, opts?: { preserveSource?: string }): string {
  const fields = configFields(config);
  if (!opts?.preserveSource?.trim()) {
    return YAML.stringify(Object.keys(fields).length ? fields : emptyConfig(), { lineWidth: 0 });
  }

  // Compare the form projections so implied defaults and untouched YAML nodes keep their original representation.
  const doc = YAML.parseDocument(opts.preserveSource);
  if (doc.errors.length) throw doc.errors[0];
  const before = configFields(normalizeConfig(doc.toJS()));
  for (const key of new Set([...Object.keys(before), ...Object.keys(fields)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(fields[key])) continue;
    if (Object.hasOwn(fields, key)) doc.set(key, fields[key]);
    else doc.delete(key);
  }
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
      totalScore = addJudgeScores(totalScore, maximum);
    }
    if (totalScore > 0 && totalScore !== 100) {
      issues.push({ level: 'warning', message: `总分为 ${totalScore}，不是 100` });
    }
  } else if (config.cases && config.cases.length > 0) {
    checkCases(config.cases);
    totalScore = assignCaseScores('sum', 100, config.cases).maximum;
  } else if (config.type === 'default' || !config.type) {
    issues.push({ level: 'warning', message: '尚未配置测试用例' });
  }

  if (config.checker_type === 'float' && config.float_relative == null && config.float_absolute == null) {
    issues.push({ level: 'warning', message: 'Float checker 未指定误差精度' });
  }
  if (config.type === 'interactive' && !config.interactor) {
    issues.push({ level: 'error', message: '交互题缺少 interactor 文件' });
  }
  if (config.type === 'communication' && (!config.user || !config.manager)) {
    issues.push({ level: 'error', message: '通信题需要 user 与 manager 文件' });
  }

  return { issues, totalScore };
}

/* ────────────────────────────────────────────────────────────────── */
/*  Manipulation helpers                                              */
/* ────────────────────────────────────────────────────────────────── */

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
