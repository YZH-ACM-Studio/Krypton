import { bool, choice, dictionary, distinct, fail, id, int, label, list, record, utc } from './vigil-wire';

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

export function parseVigilCandidates(raw: unknown) {
    const page = record(raw, 'items nextBefore');
    const items = list(page.items, (item) => {
        const row = record(item, 'uid machineId sessionId bindingEpoch');
        return { uid: int(row.uid), machineId: id(row.machineId), sessionId: id(row.sessionId), bindingEpoch: int(row.bindingEpoch) };
    }, 50, 0);
    distinct(items, (item) => item.sessionId);
    return { items, nextBefore: page.nextBefore === null ? null : id(page.nextBefore) };
}

export type VigilCandidate = ReturnType<typeof parseVigilCandidates>['items'][number];

export function parseVigilReadinessDetail(raw: unknown, candidate: VigilCandidate, tid: string, domainId?: string) {
    const row = record(raw, 'target policyRev controlVersion intent required items action blocking warnings excepted');
    const target = parseVigilSitting(row.target);
    if (target.tid !== tid || (domainId && target.domainId !== domainId) || target.uid !== candidate.uid
        || target.machineId !== candidate.machineId || target.sessionId !== candidate.sessionId || target.bindingEpoch !== candidate.bindingEpoch) {
        return fail('exam_target_changed');
    }
    const { blocking, warnings, excepted } = row;
    const checks = parseVigilReadinessView({ blocking, warnings, excepted });
    const required = list(row.required, (key) => choice(key, VIGIL_CHECKS), VIGIL_CHECKS.length, 0);
    const items = list(row.items, parseVigilFact, VIGIL_CHECKS.length, 0);
    distinct(required, (key) => key);
    distinct(items, (fact) => fact.item);
    if ([...checks.blocking, ...checks.excepted].some((key) => !required.includes(key))) return fail('invalid_required_checks');
    const intent = record(row.intent, 'roundNo roundId');
    return {
        target, ...checks, required, items, policyRev: int(row.policyRev), controlVersion: int(row.controlVersion, Number.MAX_SAFE_INTEGER, 0),
        intent: { roundId: intent.roundId === null ? null : id(intent.roundId), roundNo: int(intent.roundNo) },
        action: choice(row.action, ['start', 'switch', 'reboot', 'restartGui', 'reconnect']),
    };
}

export type VigilReadinessDetail = ReturnType<typeof parseVigilReadinessDetail>;

export const VIGIL_WALL_LIMIT = 50;

export interface VigilWallPick {
    machineId: string;
    expectedSessionId: string;
    bindingEpoch: number;
    kind: 'screen' | 'camera';
}

export interface VigilWallItem extends VigilWallPick {
    state: 'starting' | 'failed' | 'live';
    reason: string | null;
    dvr: string | null;
    play?: { path: string; grant: string; streamGeneration: number };
}

export interface VigilWallView {
    revision: string | null;
    limit: number;
    remaining: number;
    local: number;
    used: number;
    projected: number;
    ttlMs: number;
    renewAfterMs: number;
    items: VigilWallItem[];
}

export type VigilWallChange =
    | { action: 'current' }
    | { action: 'preview'; selection: VigilWallPick[] }
    | { action: 'replace'; selection: VigilWallPick[]; revision: string; operationId: string }
    | { action: 'renew' | 'release'; revision: string };

export function parseVigilWallScope(raw: unknown) {
    const data = record(raw, 'viewerUid pageId domainId tid');
    return { viewerUid: int(data.viewerUid), domainId: id(data.domainId), tid: id(data.tid), pageId: id(data.pageId) };
}

const wallFields = 'machineId expectedSessionId bindingEpoch kind';

function wallPick(data: Record<string, unknown>): VigilWallPick {
    return {
        machineId: id(data.machineId),
        expectedSessionId: id(data.expectedSessionId),
        bindingEpoch: int(data.bindingEpoch),
        kind: choice(data.kind, ['screen', 'camera']),
    };
}

function wallRows<T extends VigilWallPick>(raw: unknown, read: (entry: unknown) => T): T[] {
    if (!Array.isArray(raw) || raw.length > VIGIL_WALL_LIMIT) return fail();
    const parsed = raw.map(read);
    if (new Set(parsed.map((r) => `${r.machineId}/${r.kind}`)).size !== parsed.length) return fail();
    return parsed;
}

export function parseVigilWallRequest(raw: unknown): VigilWallChange & { pageId: string } {
    const data = record(raw, 'action pageId', 'selection operationId revision');
    const pageId = id(data.pageId);
    const action = choice(data.action, ['current', 'preview', 'replace', 'renew', 'release']);
    switch (action) {
        case 'current':
            record(raw, 'action pageId');
            return { action, pageId };
        case 'renew':
        case 'release':
            record(raw, 'action pageId revision');
            return { action, pageId, revision: id(data.revision) };
        case 'preview':
        case 'replace': {
            record(raw, action === 'preview' ? 'action pageId selection' : 'action pageId revision operationId selection');
            const selection = wallRows(data.selection, (item) => wallPick(record(item, wallFields)));
            return action === 'preview' ? { action, pageId, selection }
                : { action, pageId, selection, revision: id(data.revision), operationId: id(data.operationId) };
        }
        default: return fail();
    }
}

function readWallItem(raw: unknown): VigilWallItem {
    const item = record(raw, `${wallFields} state reason dvr`, 'play');
    const row: VigilWallItem = {
        ...wallPick(item),
        state: choice(item.state, ['starting', 'failed', 'live']),
        dvr: item.dvr === null ? null : choice(item.dvr, ['notRequired', 'pending', 'writing', 'failed', 'sealed']),
        reason: item.reason === null ? null : label(item.reason, 256),
    };
    if (row.state === 'live') {
        const play = record(item.play, 'path grant streamGeneration');
        if (typeof play.path !== 'string' || !/^\/api\/vigil\/wall\/[a-f0-9]{32}$/u.test(play.path)
            || typeof play.grant !== 'string' || !/^[A-Za-z0-9_-]{32}$/u.test(play.grant)) return fail();
        row.play = { path: play.path, grant: play.grant, streamGeneration: int(play.streamGeneration) };
    } else if (item.play !== undefined) return fail();
    return row;
}

export function parseVigilWallView(raw: unknown): VigilWallView {
    const data = record(raw, 'revision used remaining local projected limit items ttlMs renewAfterMs');
    const items = wallRows(data.items, readWallItem);
    const limit = int(data.limit, VIGIL_WALL_LIMIT);
    const used = int(data.used, limit, items.length);
    const ttlMs = int(data.ttlMs, 300000, 1000);
    if (limit !== VIGIL_WALL_LIMIT || data.local !== items.length || data.remaining !== limit - used
        || (items.length && data.revision === null)) return fail();
    return {
        revision: data.revision === null ? null : id(data.revision),
        used,
        items,
        limit,
        ttlMs,
        local: items.length,
        remaining: limit - used,
        projected: int(data.projected, limit, 0),
        renewAfterMs: int(data.renewAfterMs, ttlMs - 1, 250),
    };
}
