import { parseMemoryMB, parseTimeMS, sortFiles } from '@hydrooj/utils/lib/common';
import type { TestCaseConfig } from './types';

export function convertIniConfig(ini: string) {
    const f = ini.split('\n');
    const count = Number.parseInt(f[0], 10);
    const res: {
        subtasks: Array<{
            cases: Array<{ input: string; output: string }>;
            score: number;
            time: string;
            memory: string;
        }>;
    } = { subtasks: [] };
    for (let i = 1; i <= count; i++) {
        if (!f[i]?.trim()) throw new Error('Testdata count incorrect.');
        const [input, output, time, score, memory] = f[i].split('|');
        const cur = {
            cases: [{ input, output }],
            score: Number.parseInt(score, 10),
            time: `${time}s`,
            memory: '256m',
        };
        if (!Number.isNaN(Number.parseInt(memory, 10))) cur.memory = `${Math.floor(Number.parseInt(memory, 10) / 1024)}m`;
        res.subtasks.push(cur);
    }
    return res;
}

interface MatchRule {
    regex: RegExp;
    output: (a: RegExpExecArray) => Array<string | null>;
    id: (a: RegExpExecArray) => number;
    subtask: (a: RegExpExecArray) => number;
    preferredScorerType: (a: RegExpExecArray) => 'min' | 'max' | 'sum';
}

const SubtaskMatcher: MatchRule[] = [
    {
        // eslint-disable-next-line regexp/no-super-linear-backtracking
        regex: /^(([\w.-]*?)(?:(\d*)[-_])?(\d+))\.(in|IN|txt|TXT|in\.txt|IN\.TXT)$/,
        output: (a) =>
            (
                ['out', 'ans']
                    .flatMap((i) => [i, i.toUpperCase(), `${i}.txt`, `${i.toUpperCase()}.TXT`])
                    .flatMap((i) => [`${a[1]}.${i}`, `${a[1]}.${i}`.replace(/input/g, 'output').replace(/INPUT/g, 'OUTPUT')]) as Array<string | null>
            ).concat(a[1].includes('input') ? `${a[1]}.txt`.replace(/input/g, 'output') : null),
        id: (a) => +a[4],
        subtask: (a) => +(a[3] || 1),
        preferredScorerType: (a) => (a[3] ? 'min' : 'sum'),
    },
    {
        regex: /^(\D*)\.(in|IN)(\d+)$/,
        output: (a) =>
            [`${a[1]}.${a[2] === 'in' ? 'ou' : 'OU'}${a[3]}`, `${a[1]}.${a[2] === 'in' ? 'out' : 'OUT'}${a[3]}`].flatMap((i) => [
                i,
                i.replace(/input/g, 'output').replace(/INPUT/g, 'OUTPUT'),
            ]),
        id: (a) => +a[3],
        subtask: () => 1,
        preferredScorerType: () => 'sum',
    },
    {
        regex: /^(\D*)([0-9]+)([-_])([0-9]+)\.(in|IN)$/,
        output: (a) => ['out', 'ans', 'OUT', 'ANS'].flatMap((i) => `${a[1]}${a[2]}${a[3]}${a[4]}.${i}`),
        id: (a) => +a[4],
        subtask: (a) => +a[2],
        preferredScorerType: () => 'min',
    },
    {
        regex: /^(([0-9]+)[-_].*)\.(in|IN)$/,
        output: (a) => ['out', 'ans', 'OUT', 'ANS'].flatMap((i) => `${a[1]}.${i}`),
        id: (a) => +a[2],
        subtask: () => 1,
        preferredScorerType: () => 'sum',
    },
];

// Keep 13 decimal places for 100 points. Larger scores need a smaller
// multiplier to keep scaled values within 15 significant decimal digits.
function scoreScale(total: number) {
    let scale = 1e13;
    while (scale > 100 && Math.abs(total) * scale > 1e15) scale /= 10;
    return scale;
}

export function addJudgeScores(a: number, b: number) {
    const scale = scoreScale(a + b);
    return (Math.round(a * scale) + Math.round(b * scale)) / scale;
}

export function truncateJudgeScore(score: number) {
    const scale = scoreScale(score);
    return Math.floor(Math.round(score * scale) / (scale / 100)) / 100;
}

function* getScore(total: number, items: readonly { score?: number }[]) {
    const scale = scoreScale(total);
    let remaining = Math.round(total * scale);
    let count = 0;
    for (const { score } of items) {
        if (score) remaining -= Math.round(score * scale);
        else count++;
    }
    remaining = Math.max(0, remaining);
    for (let left = count; left > 1; left--) {
        const score = Math.floor(remaining / scale / left);
        remaining -= score * scale;
        yield score;
    }
    yield remaining / scale;
}

interface ParsedCase {
    id?: number;
    time?: number | string;
    memory?: number | string;
    score?: number;
    input?: string;
    output?: string;
}
interface ParsedSubtask {
    cases: ParsedCase[];
    type: 'min' | 'max' | 'sum';
    time?: number | string;
    memory?: number | string;
    score?: number;
    id?: number;
    if?: number[];
}

interface ParsedSubtaskInput extends Omit<ParsedSubtask, 'cases' | 'type'> {
    cases?: ParsedCase[];
    type?: string;
}

interface ReadSubtasksConfig {
    memory?: number | string;
    noOutputFile?: boolean;
    subtasks?: ParsedSubtaskInput[];
    time?: number | string;
}

export class SubtaskIdError extends TypeError {
    constructor(public position: number, public duplicateId?: number) {
        super(duplicateId === undefined
            ? `Invalid subtask id at position ${position}, expected an integer.`
            : `Duplicate subtask id ${duplicateId} at position ${position}.`);
    }
}

export class SubtaskDependencyError extends TypeError {
    constructor(public subtaskId: number, public reason: 'invalid' | 'unknown' | 'cycle', public requiredId?: number) {
        super({
            invalid: `Subtask ${subtaskId} dependencies must be a list of integer ids.`,
            unknown: `Subtask ${subtaskId} depends on unknown subtask ${requiredId}.`,
            cycle: `Cyclic dependency at subtask ${subtaskId}.`,
        }[reason]);
    }
}

/** Allocate scores in id order first, then settle every prerequisite before its dependants. */
export function orderSubtasksByDependency<T extends { id: number; if?: unknown }>(tasks: readonly T[]): T[] {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const visiting = new Set<number>();
    const done = new Set<number>();
    const ordered: T[] = [];
    function visit(task: T) {
        if (done.has(task.id)) return;
        if (visiting.has(task.id)) throw new SubtaskDependencyError(task.id, 'cycle');
        visiting.add(task.id);
        const required = task.if === undefined ? [] : task.if;
        if (!Array.isArray(required) || !required.every(Number.isSafeInteger)) throw new SubtaskDependencyError(task.id, 'invalid');
        for (const id of required) {
            const dependency = byId.get(id);
            if (!dependency) throw new SubtaskDependencyError(task.id, 'unknown', id);
            visit(dependency);
        }
        visiting.delete(task.id);
        done.add(task.id);
        ordered.push(task);
    }
    for (const task of tasks) visit(task);
    return ordered;
}

function numberSubtasks<T extends { id?: unknown }>(subtasks: readonly T[]) {
    const seen = new Set<number>();
    return subtasks.map((task, index) => {
        const position = index + 1;
        const id = task.id === undefined ? position : task.id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new SubtaskIdError(position);
        if (seen.has(id)) throw new SubtaskIdError(position, id);
        seen.add(id);
        return { ...task, id };
    });
}

export function readSubtasksFromFiles(files: string[], config: ReadSubtasksConfig) {
    const subtask: Record<number, ParsedSubtaskInput> = {};
    for (const s of numberSubtasks(config.subtasks || [])) subtask[s.id] = s;
    for (const file of files) {
        let match = false;
        for (const rule of SubtaskMatcher) {
            const data = rule.regex.exec(file);
            if (!data) continue;
            const sid = rule.subtask(data);
            const c = { input: file, output: '', id: rule.id(data) };
            const type = rule.preferredScorerType(data);
            const outputs = (config.noOutputFile ? ['/dev/null'] : rule.output(data)).filter((i): i is string => Boolean(i));
            for (const output of outputs) {
                if (output === file) continue;
                if (output === '/dev/null' || files.includes(output)) {
                    match = true;
                    c.output = output;
                    if (!subtask[sid]) {
                        subtask[sid] = {
                            time: config.time,
                            memory: config.memory,
                            type,
                            cases: [c],
                            id: sid,
                        };
                    } else if (!subtask[sid].cases) subtask[sid].cases = [c];
                    else if (!subtask[sid].cases.find((i) => i.input === c.input && i.output === c.output)) {
                        subtask[sid].cases.push(c);
                    }
                    break;
                }
            }
            if (match) break;
        }
    }
    for (const id in subtask) subtask[id].cases = sortFiles(subtask[id].cases!, 'input');
    return Object.values(subtask) as ParsedSubtask[];
}

export function caseHintVisibilityIssue(hintPublic: unknown, hintTeacher: unknown) {
    if ((hintPublic !== undefined && typeof hintPublic !== 'boolean') || (hintTeacher !== undefined && typeof hintTeacher !== 'boolean')) {
        return 'invalid_type';
    }
    if (hintPublic === true && hintTeacher === true) return 'conflict';
    return null;
}

export interface NormalizedCase extends Required<ParsedCase>, Pick<TestCaseConfig, 'hint' | 'hintPublic' | 'hintTeacher' | 'videoUrl' | 'videoPublic'> {
    time: number;
    memory: number;
}
export interface NormalizedSubtask extends Required<ParsedSubtask> {
    cases: NormalizedCase[];
    time: number;
    memory: number;
}

/** Assign the remainder in judge order without changing the source manifest's case order. */
export function assignSubtaskScores<T extends { id?: unknown; score?: number }>(subtasks: readonly T[]) {
    const ordered = numberSubtasks(subtasks).sort((a, b) => a.id - b.id);
    const defaults = getScore(100, ordered);
    return ordered.map((task) => ({ ...task, score: task.score || (defaults.next().value as number) }));
}

/** Grade existing case weights. Only a missing case weight uses the assigned group budget. */
export function assignCaseScores(type: string | undefined, score: number, cases: readonly { score?: number }[]) {
    const defaults = getScore(score, cases);
    const scores = cases.map((item) => item.score || (type === 'sum' ? (defaults.next().value as number) : score));
    let maximum = score;
    if (type === 'sum' && cases.length) maximum = scores.reduce(addJudgeScores, 0);
    if (type === 'max' && cases.length) maximum = scores.reduce((a, b) => Math.max(a, b));
    return { scores, maximum, matchesBudget: addJudgeScores(0, maximum) === addJudgeScores(0, score) };
}

export function normalizeSubtasks(
    subtasks: ParsedSubtask[],
    checkFile: (name: string, errMsg: string) => string,
    time: number | string = '1000ms',
    memory: number | string = '256m',
    ignoreParseError = false,
    timeRate = 1,
    memoryRate = 1,
): NormalizedSubtask[] {
    return orderSubtasksByDependency(assignSubtaskScores(subtasks)).map((s) => {
        const cases = s.cases
            .map((c, index) => ({ c, index }))
            .sort((a, b) => {
                const aFinite = typeof a.c.id === 'number' && Number.isFinite(a.c.id);
                const bFinite = typeof b.c.id === 'number' && Number.isFinite(b.c.id);
                if (aFinite && bFinite && a.c.id !== b.c.id) return a.c.id! - b.c.id!;
                return a.index - b.index;
            })
            .map(({ c }) => c);
        const { scores, maximum } = assignCaseScores(s.type, s.score, cases);
        return {
            if: [],
            ...s,
            score: maximum,
            type: Object.hasOwn(s, 'type') ? s.type : 'min',
            time: parseTimeMS(s.time || time, !ignoreParseError) * timeRate,
            memory: parseMemoryMB(s.memory || memory, !ignoreParseError) * memoryRate,
            cases: cases.map((c, index) => ({
                ...c,
                id: typeof c.id === 'number' && Number.isFinite(c.id) ? c.id : index + 1,
                score: scores[index],
                time: parseTimeMS(c.time || s.time || time, !ignoreParseError) * timeRate,
                memory: parseMemoryMB(c.memory || s.memory || memory, !ignoreParseError) * memoryRate,
                input: c.input ? checkFile(c.input, 'Cannot find input file {0}.') : '/dev/null',
                output: c.output ? checkFile(c.output, 'Cannot find output file {0}.') : '/dev/null',
            })) as NormalizedCase[],
        };
    });
}
