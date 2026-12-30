import { AsyncLocalStorage } from 'node:async_hooks';
import {
    assertVigilTarget, isRecord, parseVigilFact, parseVigilSitting, VIGIL_CHECKS,
    type VigilCheck, type VigilFact, type VigilSitting,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';

export interface ReadinessFrame {
    schema: 1;
    target: VigilSitting;
    bootId: string | null;
    processId: string | null;
    policyRev: number;
    sequence: number;
    observedAt: string;
    validUntil: string;
    items: VigilFact[];
}

export interface GatePolicy {
    revision: number;
    required: VigilCheck[];
}

export interface GateIntent {
    roundId: string | null;
    roundNo: number;
}

interface ApprovalInput {
    actorUid: number;
    operationId: string;
    confirmed: boolean;
    items: VigilCheck[];
    reason: string;
}

export interface GateApproval extends ApprovalInput {
    policyRev: number;
    controlVersion: number;
    target: VigilSitting;
    intent: GateIntent;
    approvedAt: string;
}

export interface Admission {
    target: VigilSitting;
    intent: GateIntent;
    bootId: string | null;
    processId: string | null;
    policyRev: number;
    approvals: string[];
}

export interface ReadinessInput {
    target: VigilSitting;
    policy: GatePolicy;
    admission: Admission | null;
    approvals: GateApproval[];
    frame: ReadinessFrame | null;
    controlVersion: number;
    intent: GateIntent;
    now: number;
    hardStop?: 'paused' | 'network' | 'deadline' | 'feedback' | 'identity';
}

function positive(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function identity(value: unknown): string | null {
    if (value === null) return null;
    if (typeof value !== 'string' || !/^[\w.:-]{1,128}$/.test(value)) throw new TypeError('invalid_machine_run');
    return value;
}

function utc(value: unknown) {
    if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
        throw new TypeError('invalid_readiness_time');
    }
    return value;
}

export function parseChecks(input: unknown, allowEmpty = false): VigilCheck[] {
    if (!Array.isArray(input) || (!allowEmpty && !input.length) || input.length > VIGIL_CHECKS.length
        || new Set(input).size !== input.length || input.some((value) => !VIGIL_CHECKS.includes(value))) throw new TypeError('invalid_checks');
    return VIGIL_CHECKS.filter((item) => input.includes(item));
}

export function readReadinessFrame(raw: unknown, expected: VigilSitting, policyRev: number): ReadinessFrame {
    if (!isRecord(raw) || Object.keys(raw).length !== 9 || raw.schema !== 1 || !positive(raw.sequence)
        || !positive(policyRev) || raw.policyRev !== policyRev || !Array.isArray(raw.items) || raw.items.length > VIGIL_CHECKS.length) {
        throw new TypeError('invalid_readiness');
    }
    const target = parseVigilSitting(raw.target);
    assertVigilTarget(expected, target);
    const items = raw.items.map(parseVigilFact);
    parseChecks(items.map((fact) => fact.item), true);
    const observedAt = utc(raw.observedAt);
    const validUntil = utc(raw.validUntil);
    const span = Date.parse(validUntil) - Date.parse(observedAt);
    if (span <= 0 || span > 15000 || items.some((fact) => fact.measuredAt > observedAt)) throw new TypeError('invalid_readiness_time');
    return {
        schema: 1, target, bootId: identity(raw.bootId), processId: identity(raw.processId),
        policyRev, sequence: raw.sequence, observedAt, validUntil, items,
    };
}

function sameSeat(a: VigilSitting, b: VigilSitting) {
    return a.domainId === b.domainId && a.eventId === b.eventId && a.tid === b.tid && a.uid === b.uid
        && a.machineId === b.machineId && a.bindingRev === b.bindingRev;
}

function sameSitting(a: VigilSitting, b: VigilSitting) {
    return sameSeat(a, b) && a.sessionId === b.sessionId && a.bindingEpoch === b.bindingEpoch;
}

function sameRound(a: GateIntent, b: GateIntent) {
    return a.roundNo === b.roundNo && a.roundId === b.roundId;
}

function currentFrame(input: ReadinessInput) {
    const { frame, now, target, policy } = input;
    return frame && sameSitting(frame.target, target) && frame.policyRev === policy.revision
        && frame.bootId && Date.parse(frame.observedAt) <= now && Date.parse(frame.validUntil) > now ? frame : null;
}

function gateAction(input: ReadinessInput, frame: ReadinessFrame | null) {
    const { admission, intent, target } = input;
    if (!intent.roundId) return 'start';
    if (!admission || !sameRound(intent, admission.intent) || !sameSeat(target, admission.target)
        || (target.sessionId === admission.target.sessionId && target.bindingEpoch !== admission.target.bindingEpoch)) return 'switch';
    if (!frame || !admission.bootId || admission.bootId !== frame.bootId) return 'reboot';
    if (admission.processId !== frame.processId || admission.target.sessionId !== target.sessionId) return 'restartGui';
    return 'reconnect';
}

function grants(input: ReadinessInput) {
    const { intent, target, admission, policy } = input;
    return input.approvals.filter((grant) => {
        if (grant.policyRev !== policy.revision || !sameSeat(grant.target, target)
            || (target.sessionId === grant.target.sessionId && target.bindingEpoch !== grant.target.bindingEpoch)) return false;
        if (sameSitting(grant.target, target) && sameRound(grant.intent, intent)) return true;
        return !!intent.roundId && !!admission && sameRound(intent, admission.intent)
            && sameSeat(admission.target, target) && admission.approvals.includes(grant.operationId);
    });
}

export function decideReadiness(input: ReadinessInput) {
    const frame = currentFrame(input);
    const action = gateAction(input, frame);
    const background = action === 'restartGui' || action === 'reconnect';
    const required = new Set(input.policy.required);
    const exceptions = new Set(grants(input).flatMap((x) => x.items));
    const blocking: VigilCheck[] = [];
    const warnings: VigilCheck[] = [];
    const excepted: VigilCheck[] = [];
    for (const check of VIGIL_CHECKS) {
        const fact = frame?.items.find((item) => item.item === check);
        if (fact && fact.state === 'passed' && Date.parse(fact.validUntil) > input.now && Date.parse(fact.measuredAt) <= input.now) continue;
        if (required.has(check) && exceptions.has(check)) excepted.push(check);
        else if (required.has(check) && !background) blocking.push(check);
        else if (required.has(check) || fact || (!frame && check === 'service')) warnings.push(check);
    }
    const allowed = !blocking.length && !input.hardStop;
    return { action, blocking, warnings, excepted, controlVersion: input.controlVersion, mayOpen: allowed, mayResume: allowed };
}

export function parseApproval(body: unknown, actorUid: number): Omit<GateApproval, 'approvedAt'> {
    try {
        if (!isRecord(body) || Object.keys(body).length !== 8 || !positive(actorUid)
            || body.confirmed !== true || typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 256
            || typeof body.operationId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(body.operationId)
            || !positive(body.policyRev) || (body.controlVersion !== 0 && !positive(body.controlVersion))
            || !isRecord(body.intent) || Object.keys(body.intent).length !== 2 || !positive(body.intent.roundNo)
            || (body.intent.roundId !== null && !identity(body.intent.roundId))) throw new TypeError('invalid_approval');
        return {
            target: parseVigilSitting(body.target), actorUid, operationId: body.operationId, confirmed: true,
            reason: body.reason.trim(), items: parseChecks(body.items), policyRev: body.policyRev, controlVersion: body.controlVersion,
            intent: { roundId: identity(body.intent.roundId), roundNo: body.intent.roundNo },
        };
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        throw new ValidationError('approval', null, localizedErrorText`请重新核对考试、检查项和批准原因，再确认例外开卷。`);
    }
}

export function approveChecks(input: ReadinessInput, request: ApprovalInput): GateApproval {
    if (request.confirmed !== true || !positive(request.actorUid) || typeof request.reason !== 'string'
        || !request.reason.trim() || request.reason.length > 256 || typeof request.operationId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,80}$/.test(request.operationId)) throw new TypeError('invalid_approval');
    const items = parseChecks(request.items);
    const decision = decideReadiness(input);
    if (items.some((item) => !decision.blocking.includes(item))) throw new TypeError('check_changed');
    return {
        ...request, items, reason: request.reason.trim(), target: input.target, intent: input.intent,
        controlVersion: input.controlVersion, policyRev: input.policy.revision, approvedAt: new Date(input.now).toISOString(),
    };
}

function denied(): never {
    throw new ValidationError('exam_control_readiness_wait', null, localizedErrorText`这台电脑还有必过项未通过，请等待复测或联系监考教师。`);
}

export function admissionFor(input: ReadinessInput, actual: GateIntent): Admission {
    if (!actual.roundId || actual.roundNo !== input.intent.roundNo
        || (input.intent.roundId && actual.roundId !== input.intent.roundId) || !decideReadiness(input).mayResume) denied();
    const frame = currentFrame(input);
    return {
        target: input.target, intent: actual, policyRev: input.policy.revision, bootId: frame?.bootId ?? null,
        processId: frame?.processId ?? null, approvals: grants(input).map((item) => item.operationId),
    };
}

export interface ReadinessContext {
    current: ReadinessInput;
    revalidate: () => Promise<boolean>;
    remember: (decision: Admission) => Promise<void>;
}

interface ReadinessRequest {
    scope: ReadinessContext | null;
    recheckUnmanaged?: (domain: string, tid: string, uid: number) => Promise<void>;
}

const active = new AsyncLocalStorage<ReadinessRequest>();

export function withReadiness<T>(
    scope: ReadinessContext | null, run: () => Promise<T>, recheckUnmanaged?: ReadinessRequest['recheckUnmanaged'],
) {
    return active.run({ scope, recheckUnmanaged }, run);
}

function matching(domainId: string, tid: string, uid: number) {
    const scope = active.getStore()?.scope;
    if (!scope) return null;
    const { target } = scope.current;
    if (target.domainId !== domainId || target.tid !== tid || target.uid !== uid) {
        throw new ValidationError('target_changed', null, localizedErrorText`考生或考试已变化，请重新进入。`);
    }
    return scope;
}

export function readinessForStudent(domainId: string, tid: string, uid: number, intent: GateIntent, controlVersion: number) {
    const scope = matching(domainId, tid, uid);
    if (!scope) return null;
    return decideReadiness({ ...scope.current, now: Date.now(), intent, controlVersion });
}

/** Called under the write boundary. Only local version and identity reads are allowed here. */
export async function requireReady(domainId: string, tid: string, uid: number, intent?: GateIntent, controlVersion?: number) {
    const scope = matching(domainId, tid, uid);
    if (!scope) {
        await active.getStore()?.recheckUnmanaged?.(domainId, tid, uid);
        return null;
    }
    if ((intent && !sameRound(scope.current.intent, intent)) || !await scope.revalidate()) throw new ValidationError('target_changed', null, localizedErrorText`考试设备或设置已更新，请确认后重试。`);
    const current = { ...scope.current, now: Date.now(), intent: intent ?? scope.current.intent };
    if (controlVersion !== undefined && current.controlVersion !== controlVersion) denied();
    if (!decideReadiness(current).mayResume) denied();
    return async (actual: GateIntent) => {
        const admission = admissionFor(current, actual);
        await scope.remember(admission);
        Object.assign(scope.current, { intent: actual, admission });
    };
}
