import { createHash } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import { isRecord, parseStructuredRegionSubmission } from '@hydrooj/common';
import { ValidationError } from '../error';
import { validateSetAnswerPrecheck } from './set-answer-grading';
import { setProblemFact } from './set-problem-fact';

export interface RecoveryTarget {
    roundId: string;
    mode: 'regular' | 'supplement';
    paperRev: string;
    controlVersion: number;
    sessionId: string;
    bindingEpoch: number;
}

export interface RecoveryProblem {
    problemKind?: unknown;
    config: unknown;
    problemRev: string;
    answerRev: string;
}

export interface RecoveryScope extends RecoveryTarget {
    domainId: string;
    tid: ObjectId;
    uid: number;
    deadline: Date;
    maxCode: number;
    problems: Map<number, RecoveryProblem>;
    recheck(): Promise<void>;
}

interface Revision {
    pid: number;
    operationId: string;
    expectedRev: number;
    problemRev: string;
    baseAnswerRev: string;
}

export type RecoveryChange = Revision & (
    { action: 'discard' }
    | { action: 'put'; kind: 'answer'; body: Record<string, unknown> }
    | { action: 'put'; kind: 'program'; language: string; body: string }
);
export interface RecoveryRequest extends RecoveryTarget { items: RecoveryChange[] }

function invalid(field = 'draft'): never {
    throw new ValidationError(field);
}

export function revisionOf(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function version(value: unknown, min = 0) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value === Number.MAX_SAFE_INTEGER) invalid();
    return value;
}

function identifier(value: unknown) {
    if (typeof value !== 'string' || !/^[\w.:-]{1,128}$/.test(value)) invalid();
    return value;
}

function exact(obj: Record<string, unknown>, keys: string[]) {
    if (Object.keys(obj).length !== keys.length || !keys.every((key) => Object.hasOwn(obj, key))) invalid();
}

function change(raw: unknown): RecoveryChange {
    if (!isRecord(raw)) invalid();
    const common = {
        pid: version(raw.pid, 1),
        operationId: identifier(raw.operationId),
        expectedRev: version(raw.expectedRev),
        problemRev: identifier(raw.problemRev),
        baseAnswerRev: identifier(raw.baseAnswerRev),
    };
    if (!/^[\w-]{8,80}$/.test(common.operationId)) invalid('operationId');
    const keys = [...Object.keys(common), 'action'];
    if (raw.action === 'discard') {
        exact(raw, keys);
        return { ...common, action: 'discard' };
    }
    if (raw.action !== 'put') invalid();
    if (raw.kind === 'answer') {
        exact(raw, [...keys, 'kind', 'body']);
        if (!isRecord(raw.body) || Array.isArray(raw.body) || JSON.stringify(raw.body).length > 128 * 1024
            || Object.values(raw.body).some((v) => typeof v !== 'string'
                && (!Array.isArray(v) || v.some((part) => typeof part !== 'string')))) invalid('answers');
        return { ...common, action: 'put', kind: 'answer', body: raw.body };
    }
    exact(raw, [...keys, 'kind', 'language', 'body']);
    if (raw.kind !== 'program' || typeof raw.language !== 'string' || !/^[\w+.#-]{1,64}$/.test(raw.language)
        || typeof raw.body !== 'string') invalid('code');
    return { ...common, action: 'put', kind: 'program', language: raw.language, body: raw.body };
}

export function parseRecoveryRequest(raw: unknown): RecoveryRequest {
    if (!isRecord(raw)) invalid();
    exact(raw, ['roundId', 'mode', 'paperRev', 'controlVersion', 'sessionId', 'bindingEpoch', 'items']);
    if ((raw.mode !== 'regular' && raw.mode !== 'supplement')
        || !Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 32
        || Buffer.byteLength(JSON.stringify(raw)) > 1024 * 1024) invalid();
    const items = raw.items.map(change);
    if (new Set(items.map((item) => item.pid)).size !== items.length
        || new Set(items.map((item) => item.operationId)).size !== items.length) invalid();
    return {
        roundId: identifier(raw.roundId), mode: raw.mode, paperRev: identifier(raw.paperRev),
        controlVersion: version(raw.controlVersion), sessionId: identifier(raw.sessionId),
        bindingEpoch: version(raw.bindingEpoch, 1), items,
    };
}

export function validateRecoveryBody(problem: Pick<RecoveryProblem, 'problemKind' | 'config'>, item: RecoveryChange, maxCode: number) {
    if (item.action === 'discard') return;
    const fact = setProblemFact(problem);
    if (item.kind === 'answer') {
        validateSetAnswerPrecheck(problem, item.body);
        return;
    }
    if (!fact.judged || !Number.isSafeInteger(maxCode) || maxCode <= 0 || item.body.length > maxCode) invalid('code');
    const { config } = problem;
    if (!isRecord(config)) invalid('config');
    if (fact.kind === 'function' || fact.kind === 'program_fill') {
        const template = config.template;
        if (!isRecord(template) || template.lang !== item.language || !Array.isArray(template.regions)) invalid('lang');
        const regions = template.regions.map((entry: unknown) => {
            if (!isRecord(entry) || typeof entry.id !== 'string') invalid('regions');
            return { id: entry.id };
        });
        parseStructuredRegionSubmission(fact.kind, { regions }, item.body);
    } else if (Array.isArray(config.langs) && config.langs.length && !config.langs.includes(item.language)) invalid('lang');
}

export function targetOf(scope: RecoveryTarget): RecoveryTarget {
    const { roundId, paperRev, mode, sessionId, bindingEpoch, controlVersion } = scope;
    return { roundId, paperRev, mode, sessionId, bindingEpoch, controlVersion };
}

export function assertRecoveryTarget(scope: RecoveryScope, requested: RecoveryTarget) {
    if (JSON.stringify(targetOf(scope)) !== JSON.stringify(targetOf(requested))) invalid('target_changed');
    if (!(scope.deadline instanceof Date) || !(scope.deadline.getTime() > Date.now())) invalid('round');
}

export async function checkRecoveryTarget(scope: RecoveryScope, requested: RecoveryTarget) {
    assertRecoveryTarget(scope, requested);
    await scope.recheck();
    assertRecoveryTarget(scope, requested);
}
