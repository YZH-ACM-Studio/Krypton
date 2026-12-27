import { isPlainObject, type SetProblemFact } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import type ProblemModel from '../model/problem';
import { setProblemFact } from './set-problem-fact';

type HintOverrides = NonNullable<Tdoc['hintOverrides']>;
type Paper = Pick<Tdoc, 'hintOverrides' | 'pids'>;

export interface HintProblemSource {
    getList(...args: Parameters<typeof ProblemModel.getList>): Promise<Record<number, { problemKind?: unknown; config?: unknown }>>;
}

function invalid(): never {
    throw new ValidationError('hintOverrides', null, localizedErrorText`测试点提示设置无效，请检查题号和开放方式。`);
}

export function hintOverrideFor(doc: Pick<Tdoc, 'hintOverrides'>, pid: number): HintOverrides[number] | undefined {
    const raw = doc.hintOverrides;
    if (raw === undefined) return undefined;
    if (!isPlainObject(raw)) invalid();
    if (!Object.hasOwn(raw, pid)) return undefined;
    const mode = raw[pid];
    if (mode !== 'on' && mode !== 'off') invalid();
    return mode;
}

function checked(raw: unknown, pids: readonly number[]): HintOverrides {
    if (!isPlainObject(raw)) invalid();
    const pool = new Set(pids);
    const next: HintOverrides = {};
    for (const [key, mode] of Object.entries(raw)) {
        const pid = Number(key);
        if (!Number.isSafeInteger(pid) || pid < 1 || key !== String(pid) || !pool.has(pid) || (mode !== 'on' && mode !== 'off')) invalid();
        next[pid] = mode;
    }
    return next;
}

function retained(source: HintOverrides, pids: readonly number[]): HintOverrides {
    const next: HintOverrides = {};
    for (const pid of pids) {
        if (Object.hasOwn(source, pid)) next[pid] = source[pid];
    }
    return next;
}

/** Only the problems actually copied into the new draft can take their text policy with them. */
export function copiedHintOverrides(source: Paper, pids: readonly number[]): Pick<Tdoc, 'hintOverrides'> {
    if (source.hintOverrides === undefined) return {};
    const next = retained(checked(source.hintOverrides, source.pids), pids);
    return Object.keys(next).length ? { hintOverrides: next } : {};
}

/** Omitted input preserves the policy of retained problems. An explicit empty object resets it. */
export function planHintOverrides(current: Paper, pids: readonly number[], purpose: string, raw: unknown,
    facts: ReadonlyMap<number, SetProblemFact>): HintOverrides | undefined {
    const previous = current.hintOverrides === undefined ? {} : checked(current.hintOverrides, current.pids);
    const eligible = purpose === 'homework' || purpose === 'exam';
    if (!eligible && raw !== undefined) invalid();
    const next = raw === undefined ? retained(previous, eligible ? pids : []) : checked(raw, pids);
    if (raw !== undefined) {
        for (const key of Object.keys(next)) {
            const fact = facts.get(Number(key));
            if (!fact?.judged || !['programming', 'function', 'program_fill'].includes(fact.kind)) {
                throw new ValidationError('hintOverrides', null, localizedErrorText`只有编程题、函数题和编译型程序填空题可以设置测试点提示。`);
            }
        }
    }
    if (Object.keys(previous).length === Object.keys(next).length
        && Object.keys(previous).every((pid) => previous[Number(pid)] === next[Number(pid)])) return undefined;
    return next;
}

/** Legacy forms and ACM-scored papers do not load the points editor's problem facts. */
export async function planFormHintOverrides(model: HintProblemSource, current: Paper & Pick<Tdoc, 'domainId'>,
    pids: number[], purpose: string, json?: string): Promise<HintOverrides | undefined> {
    if (json === undefined) return planHintOverrides(current, pids, purpose, undefined, new Map());
    let input: unknown;
    try {
        input = JSON.parse(json);
    } catch {
        invalid();
    }
    const next = checked(input, pids);
    const ids = Object.keys(next).map(Number);
    const facts = new Map<number, SetProblemFact>();
    if (ids.length) {
        const rows = await model.getList(current.domainId, ids, true, true, ['docId', 'problemKind', 'config'], true);
        for (const pid of ids) facts.set(pid, setProblemFact(rows[pid]));
    }
    return planHintOverrides(current, pids, purpose, next, facts);
}
