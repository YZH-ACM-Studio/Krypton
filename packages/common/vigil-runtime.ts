import { isPlainObject } from './object-guards';

export const VIGIL_CHECKS = ['build', 'service', 'network', 'display', 'disk', 'ffmpeg', 'cameraFrame', 'microphone', 'recording'] as const;
export type VigilCheck = typeof VIGIL_CHECKS[number];
export type VigilPlane = 'gui' | 'service';
export interface VigilTarget { domainId: string; eventId: string; machineId: string; bindingRev: number }
export interface VigilSitting extends VigilTarget { tid: string; uid: number; sessionId: string; bindingEpoch: number }
export interface VigilCapability {
    name: string;
    version: number;
    available: boolean;
    actions: string[];
    limits: Record<string, number | string[]>;
}
export interface VigilPackageFacts {
    plane: VigilPlane;
    buildId: string;
    bootId: string;
    processId: string;
    connectionGen: number;
    capabilities: VigilCapability[];
    applied: Record<string, number>;
}
export interface VigilAction {
    operationId: string;
    stepId: string;
    commandId: string;
    target: VigilTarget | VigilSitting;
    plane: VigilPlane;
    capability: string;
    version: number;
    action: string;
    revision: number;
    deadlineAt: string;
}
export interface VigilReceipt {
    commandId: string;
    bindingEpoch?: number;
    revision: number;
    stage: 'queued' | 'sent' | 'accepted' | 'applied' | 'verified' | 'rejected' | 'unknown';
    reason?: string;
    at: string;
    actualRevision?: number;
}
export interface VigilPrepareStep {
    id: string;
    kind: 'check' | 'prompt' | 'retry';
    item: Exclude<VigilCheck, 'recording'>;
    when: 'always' | 'failed' | 'passed';
    attempts: number;
    timeoutMs: number;
    text?: string;
}
export interface VigilPrepareTask {
    taskId: string;
    target: VigilTarget;
    revision: number;
    policyRev: number;
    expiresAt: string;
    steps: VigilPrepareStep[];
}
export interface VigilNotice {
    noticeId: string;
    tid: string;
    kind: 'info' | 'confirm' | 'choice';
    message: string;
    options?: { id: string; label: string }[];
    audience: 'one' | 'all' | 'online' | 'abnormal';
    expiresAt?: string;
    includeLater: boolean;
}
export interface VigilFinishResult {
    operationId: string;
    state: 'notDelivered' | 'pending' | 'accepted' | 'rejected' | 'unknown';
    next?: 'exit' | 'overview' | 'supplement';
    reason?: string;
}

// Runtime v1 is negotiated separately from the existing endpoint command schema.
// A catalog entry permits negotiation. Only an available, authenticated module permits dispatch.
const catalog: Record<VigilPlane, Record<string, readonly string[]>> = {
    service: {
        'vigil.prepare': ['run_preflight', 'cancel_preflight'],
        'vigil.evidence': ['flush_evidence'],
        'vigil.transfer': ['configure_transfer'],
        'vigil.serviceDiagnostics': ['collect_service_diagnostics'],
    },
    gui: {
        'vigil.entry': ['show_entry'],
        'vigil.notice': ['deliver_notice'],
        'vigil.performance': ['configure_capture', 'configure_stream'],
        'vigil.diagnostics': ['collect_diagnostics', 'configure_diagnostics'],
        'vigil.monitor': ['configure_monitor'],
    },
};

function fail(reason = 'invalid_vigil_payload'): never {
    throw new TypeError(reason);
}

function record(value: unknown, required: string, optional = '') {
    if (!isPlainObject(value)) return fail();
    const fields = required.split(' ');
    const allowed = new Set([...fields, ...optional.split(' ').filter(Boolean)]);
    if (fields.some((key) => !Object.hasOwn(value, key))
        || Object.keys(value).some((key) => !allowed.has(key) || value[key] === undefined)) return fail();
    return value;
}

function choice<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
    if (typeof value !== 'string' || !allowed.includes(value)) return fail();
    return value;
}

function int(value: unknown, max = Number.MAX_SAFE_INTEGER, min = 1) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fail();
}

function bool(value: unknown) {
    return typeof value === 'boolean' ? value : fail();
}

function id(value: unknown) {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value) ? value : fail();
}

function label(value: unknown, max: number) {
    return typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0') ? value : fail();
}

function utc(value: unknown, now?: number) {
    if (typeof value !== 'string' || value.length !== 24 || !Number.isFinite(Date.parse(value))
        || new Date(value).toISOString() !== value) return fail();
    if (now !== undefined && (!Number.isFinite(now) || Date.parse(value) <= now)) return fail('expired');
    return value;
}

function list<T>(value: unknown, map: (v: unknown) => T, max: number, min = 1) {
    if (!Array.isArray(value) || value.length < min || value.length > max) return fail();
    return Array.from(value, map);
}

function distinct<T>(items: T[], key: (item: T) => string): T[] {
    if (new Set(items.map(key)).size !== items.length) return fail('duplicate_vigil_item');
    return items;
}

function dictionary<T>(value: unknown, parse: (raw: unknown) => T): Record<string, T> {
    if (!isPlainObject(value) || Object.keys(value).length > 32) return fail();
    return Object.fromEntries(Object.entries(value).map(([key, raw]) => {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)) return fail();
        return [key, parse(raw)];
    }));
}

const machineFields = 'domainId eventId machineId bindingRev';
export function parseVigilTarget(value: unknown): VigilTarget {
    const row = record(value, machineFields);
    return {
        domainId: id(row.domainId), eventId: id(row.eventId), machineId: id(row.machineId), bindingRev: int(row.bindingRev),
    };
}

export function parseVigilSitting(value: unknown): VigilSitting {
    const row = record(value, `${machineFields} tid uid sessionId bindingEpoch`);
    const { domainId, eventId, machineId, bindingRev } = row;
    return {
        ...parseVigilTarget({ domainId, eventId, machineId, bindingRev }),
        tid: id(row.tid), uid: int(row.uid), sessionId: id(row.sessionId), bindingEpoch: int(row.bindingEpoch),
    };
}

export function assertVigilTarget(expected: VigilTarget | VigilSitting, current: VigilTarget | VigilSitting) {
    const normalized = (value: VigilTarget | VigilSitting) => ('sessionId' in value ? parseVigilSitting(value) : parseVigilTarget(value));
    if (JSON.stringify(normalized(expected)) !== JSON.stringify(normalized(current))) fail('target_changed');
}

function actionNames(plane: VigilPlane, name: string, version: number) {
    if (version !== 1 || !Object.hasOwn(catalog[plane], name)) return fail('unsupported_capability');
    return catalog[plane][name];
}

export function parseVigilFacts(value: unknown): VigilPackageFacts {
    const row = record(value, 'plane buildId bootId processId connectionGen capabilities applied');
    const plane = choice(row.plane, ['gui', 'service']);
    const capabilities = distinct(list(row.capabilities, (v): VigilCapability => {
        const item = record(v, 'name version available actions limits');
        const name = id(item.name);
        const version = int(item.version);
        const allowed = actionNames(plane, name, version);
        const actions = distinct<string>(list(item.actions, (raw) => choice(raw, allowed), 32), id).sort();
        const limits = dictionary(item.limits, (raw) => (Array.isArray(raw)
            ? distinct<string>(list(raw, id, 32), id).sort() : int(raw, Number.MAX_SAFE_INTEGER, 0)));
        return { name, version, actions, limits, available: bool(item.available) };
    }, 32, 0), (v) => v.name);
    capabilities.sort((a, b) => (a.name < b.name ? -1 : 1));
    return {
        plane, buildId: id(row.buildId), processId: id(row.processId), bootId: id(row.bootId),
        connectionGen: int(row.connectionGen), capabilities, applied: dictionary(row.applied, (v) => int(v, Number.MAX_SAFE_INTEGER, 0)),
    };
}

export function supportsVigilAction(facts: VigilPackageFacts, ref: VigilAction) {
    return facts.plane === ref.plane && facts.capabilities.some((c) => c.available && c.name === ref.capability
        && c.version === ref.version && c.actions.includes(ref.action));
}

export function parseVigilAction(value: unknown, now: number): VigilAction {
    const row = record(value, 'operationId stepId commandId target plane capability version action revision deadlineAt');
    const plane = choice(row.plane, ['gui', 'service']);
    const capability = id(row.capability);
    const version = int(row.version);
    return {
        plane, capability, version, action: choice(row.action, actionNames(plane, capability, version)),
        operationId: id(row.operationId), stepId: id(row.stepId), commandId: id(row.commandId),
        target: plane === 'gui' ? parseVigilSitting(row.target) : parseVigilTarget(row.target),
        revision: int(row.revision), deadlineAt: utc(row.deadlineAt, now),
    };
}

export function parseVigilReceipt(value: unknown): VigilReceipt {
    const row = record(value, 'commandId revision stage at', 'reason bindingEpoch actualRevision');
    return {
        commandId: id(row.commandId), revision: int(row.revision), at: utc(row.at),
        stage: choice(row.stage, ['queued', 'sent', 'accepted', 'applied', 'verified', 'rejected', 'unknown']),
        ...('reason' in row && { reason: label(row.reason, 256) }),
        ...('bindingEpoch' in row && { bindingEpoch: int(row.bindingEpoch) }),
        ...('actualRevision' in row && { actualRevision: int(row.actualRevision) }),
    };
}

export function parseVigilTask(value: unknown, now: number, previous?: VigilPrepareTask): VigilPrepareTask {
    const row = record(value, 'taskId target revision policyRev expiresAt steps');
    const expiresAt = utc(row.expiresAt, now);
    const counts = new Map<VigilCheck, number>();
    let elapsed = 0;
    const steps = distinct(list(row.steps, (raw): VigilPrepareStep => {
        const entry = record(raw, 'id kind item when attempts timeoutMs', 'text');
        const kind = choice(entry.kind, ['check', 'prompt', 'retry']);
        const item = choice(entry.item, VIGIL_CHECKS);
        if (item === 'recording') return fail();
        const when = choice(entry.when, ['always', 'failed', 'passed']);
        const attempts = int(entry.attempts, kind === 'retry' ? 3 : 1);
        const timeoutMs = int(entry.timeoutMs, 600000);
        const before = counts.get(item) ?? 0;
        if ((kind === 'check' && (before || when !== 'always')) || (kind !== 'check' && !before)
            || (kind === 'retry' && when !== 'failed') || (kind === 'prompt') !== ('text' in entry)) return fail();
        if (kind !== 'prompt') counts.set(item, int(before + attempts, 3));
        elapsed += timeoutMs * attempts;
        if (elapsed > 600000) return fail('preflight_budget_exceeded');
        return {
            id: id(entry.id), item, kind, attempts, timeoutMs, when,
            ...(kind === 'prompt' && { text: label(entry.text, 512) }),
        };
    }, 32), (step) => step.id);
    const task = {
        taskId: id(row.taskId), target: parseVigilTarget(row.target), revision: int(row.revision),
        policyRev: int(row.policyRev), expiresAt, steps,
    };
    if (previous?.taskId === task.taskId && JSON.stringify(task) !== JSON.stringify(parseVigilTask(previous, now))) {
        return fail('preflight_conflict');
    }
    return task;
}

export function parseVigilNotice(value: unknown, now: number): VigilNotice {
    const row = record(value, 'noticeId tid kind message audience includeLater', 'options expiresAt');
    const kind = choice(row.kind, ['info', 'confirm', 'choice']);
    const audience = choice(row.audience, ['one', 'all', 'online', 'abnormal']);
    const includeLater = bool(row.includeLater);
    if (includeLater && (audience !== 'all' || !('expiresAt' in row))) return fail();
    if ((kind === 'choice') !== ('options' in row)) return fail();
    return {
        noticeId: id(row.noticeId), tid: id(row.tid), kind, message: label(row.message, 2048), audience, includeLater,
        ...('expiresAt' in row && { expiresAt: utc(row.expiresAt, now) }),
        ...(kind === 'choice' && { options: distinct(list(row.options, (raw) => {
            const option = record(raw, 'id label');
            return { id: id(option.id), label: label(option.label, 128) };
        }, 8, 2), (option) => option.id) }),
    };
}

export function parseVigilFinishResult(value: unknown): VigilFinishResult {
    const row = record(value, 'operationId state', 'next reason');
    const state = choice(row.state, ['pending', 'accepted', 'rejected', 'notDelivered', 'unknown']);
    if ((state === 'accepted') !== ('next' in row)) return fail();
    return {
        operationId: id(row.operationId), state,
        ...(state === 'accepted' && { next: choice(row.next, ['exit', 'overview', 'supplement']) }),
        ...('reason' in row && { reason: label(row.reason, 256) }),
    };
}

export interface VigilFact {
    item: VigilCheck;
    state: 'waiting' | 'passed' | 'failed' | 'unknown' | 'expired';
    measuredAt: string;
    validUntil: string;
    sourceRev: number;
    reason?: string;
}

export function parseVigilFact(value: unknown): VigilFact {
    const row = record(value, 'item state measuredAt validUntil sourceRev', 'reason');
    const measuredAt = utc(row.measuredAt);
    const validUntil = utc(row.validUntil);
    if (validUntil <= measuredAt) return fail('invalid_validity_window');
    return {
        item: choice(row.item, VIGIL_CHECKS),
        state: choice(row.state, ['waiting', 'passed', 'failed', 'unknown', 'expired']),
        measuredAt, validUntil, sourceRev: int(row.sourceRev),
        ...('reason' in row && { reason: label(row.reason, 256) }),
    };
}

export const VIGIL_CHECK_LABEL: Readonly<Record<VigilCheck, string>> = {
    build: '客户端版本', service: '常驻服务', network: '网络连通性', display: '屏幕采集', disk: '磁盘空间',
    ffmpeg: '录制组件', cameraFrame: '摄像头取帧', microphone: '麦克风', recording: '录像就绪',
};

export interface VigilReadinessView {
    blocking: VigilCheck[];
    warnings: VigilCheck[];
    excepted: VigilCheck[];
}

export function parseVigilReadinessView(raw: unknown): VigilReadinessView {
    const row = record(raw, 'blocking warnings excepted');
    const items = (value: unknown) => list(value, (item) => choice(item, VIGIL_CHECKS), VIGIL_CHECKS.length, 0);
    const result = { blocking: items(row.blocking), warnings: items(row.warnings), excepted: items(row.excepted) };
    distinct([...result.blocking, ...result.warnings, ...result.excepted], (item) => item);
    return result;
}
