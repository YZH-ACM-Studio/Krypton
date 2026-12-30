/**
 * Outbound HTTP client for OJ → Vigil server calls.
 *
 * Reads `vigil.baseUrl` + `serviceToken.oj.outbound` from system settings.
 * Retries with exponential backoff up to 3 times for non-2xx responses.
 *
 * See docs/service-tokens.md for token rotation. See PRD §2.7 for the
 * full Vigil-side endpoint surface.
 */
import { LocalizedErrorText } from '@hydrooj/framework';
import { Logger } from '@hydrooj/utils';
import type {
    ExamPreloginDispatchPayload,
    ExamPreloginProjection,
    ExamPreloginProjectionItem,
    ExamPreloginRetryPayload,
} from '../model/exam-prelogin';
import type { ExamPreloginEndpointReadiness, ExamPreloginEndpointSubject } from '../model/exam-prelogin-resolver';
import type { VigilTeamCapabilities } from '../model/vigil-contest-role';
import system from '../model/system';

const logger = new Logger('vigil-bridge');

interface FetchOptions {
    method?: 'GET' | 'POST' | 'DELETE' | 'PATCH';
    body?: unknown;
    timeout?: number;
    retries?: number;
}

export class VigilHttpError extends Error {
    constructor(
        readonly status: number,
        readonly retryable: boolean,
        readonly detail?: string | null,
        readonly detailReason?: string | null,
        readonly detailMessage?: string | null,
        readonly remaining?: number,
    ) {
        super(`Vigil request failed with HTTP ${status}`);
        this.name = 'VigilHttpError';
    }
}

function nonEmptyErrorString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed || null;
}

function extractVigilHttpErrorDetail(errBody: unknown): {
    detail: string | null;
    detailReason: string | null;
    detailMessage: string | null;
} {
    if (!errBody || typeof errBody !== 'object' || Array.isArray(errBody)) {
        return { detail: null, detailReason: null, detailMessage: null };
    }
    const rec = errBody as Record<string, unknown>;
    const rawDetail = rec.detail;
    if (typeof rawDetail === 'string') {
        const trimmed = rawDetail.trim() || null;
        return { detail: trimmed, detailReason: trimmed, detailMessage: nonEmptyErrorString(rec.message) };
    }
    if (rawDetail && typeof rawDetail === 'object' && !Array.isArray(rawDetail)) {
        const detailObj = rawDetail as Record<string, unknown>;
        const detailReason = nonEmptyErrorString(detailObj.reason) ?? nonEmptyErrorString(detailObj.error);
        const detailMessage = nonEmptyErrorString(detailObj.message);
        return {
            detail: detailReason ?? detailMessage ?? null,
            detailReason,
            detailMessage,
        };
    }
    if (Array.isArray(rawDetail) && rawDetail.length > 0) {
        const first = rawDetail[0] as Record<string, unknown> | undefined;
        const detailMessage = first && typeof first === 'object' ? nonEmptyErrorString(first.msg) : null;
        return {
            detail: detailMessage ?? 'validation_error',
            detailReason: 'validation_error',
            detailMessage,
        };
    }
    const detailReason = nonEmptyErrorString(rec.reason) ?? nonEmptyErrorString(rec.error);
    const detailMessage = nonEmptyErrorString(rec.message);
    return {
        detail: detailReason ?? detailMessage ?? null,
        detailReason,
        detailMessage,
    };
}

function localizedErrorTextFromMessage(message: string): LocalizedErrorText {
    // `{` in producer text is literal, not a catalog placeholder.
    if (message && !message.includes('{') && !message.includes('}')) {
        const strings = [message] as unknown as TemplateStringsArray;
        Object.defineProperty(strings, 'raw', { value: [message] });
        return new LocalizedErrorText(strings, []);
    }
    const strings = ['', ''] as unknown as TemplateStringsArray;
    Object.defineProperty(strings, 'raw', { value: ['', ''] });
    return new LocalizedErrorText(strings, [message]);
}

class VigilProtocolError extends Error {
    readonly localizedMessage: LocalizedErrorText;

    constructor(message: string) {
        super(message);
        this.name = 'VigilProtocolError';
        this.localizedMessage = localizedErrorTextFromMessage(message);
    }
}

export function vigilProtocolLocalizedMessage(error: unknown): LocalizedErrorText | undefined {
    if (!(error instanceof VigilProtocolError)) return undefined;
    return error.localizedMessage;
}

class VigilConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'VigilConfigurationError';
    }
}

export interface VigilBridgeFailure {
    deliveryUnknown: boolean;
    reason: 'vigil_configuration_invalid' | 'vigil_delivery_unknown' | 'vigil_http_rejected' | 'vigil_protocol_invalid';
    errorName: string;
    httpStatus?: number;
    detail?: string | null;
    detailReason?: string | null;
    detailMessage?: string | null;
}

export function classifyVigilBridgeFailure(error: unknown): VigilBridgeFailure {
    if (error instanceof VigilHttpError) {
        return {
            deliveryUnknown: error.retryable,
            reason: error.retryable ? 'vigil_delivery_unknown' : 'vigil_http_rejected',
            errorName: error.name,
            httpStatus: error.status,
            ...(error.detail ? { detail: error.detail } : {}),
            ...(error.detailReason ? { detailReason: error.detailReason } : {}),
            ...(error.detailMessage ? { detailMessage: error.detailMessage } : {}),
        };
    }
    if (error instanceof VigilProtocolError) {
        return { deliveryUnknown: true, reason: 'vigil_protocol_invalid', errorName: error.name };
    }
    if (error instanceof VigilConfigurationError) {
        return { deliveryUnknown: false, reason: 'vigil_configuration_invalid', errorName: error.name };
    }
    return {
        deliveryUnknown: true,
        reason: 'vigil_delivery_unknown',
        errorName: error instanceof Error ? error.name : 'Error',
    };
}

async function cancelResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // Ignore stream cancellation failures when discarding an unused or errored response body.
    }
}

function createAbortError(signal: AbortSignal): Error {
    const reason = signal.reason;
    if (reason instanceof Error) return reason;
    const error = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
    error.name = 'AbortError';
    return error;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    return (
        typeof error === 'object' &&
        error !== null &&
        'name' in error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError')
    );
}

async function withAbortSignal<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw createAbortError(signal);
    return await new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(createAbortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
        work().then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(error);
            },
        );
    });
}

async function discardResponseBody(response: Response, signal: AbortSignal): Promise<void> {
    const cancelPromise = cancelResponseBody(response);
    if (signal.aborted) return;
    await withAbortSignal(signal, () => cancelPromise).catch(() => {});
}

async function fetchWithRetry<T>(
    url: string,
    options: FetchOptions,
    consume: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
    const { method = 'GET', body, timeout = 5000, retries = 3 } = options;
    if (!Number.isSafeInteger(retries) || retries < 1) throw new TypeError('Vigil bridge retries must be a positive integer');
    const token = system.get('serviceToken.oj.outbound');
    if (!token) {
        throw new VigilConfigurationError('Vigil bridge: serviceToken.oj.outbound not configured');
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < retries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let receivedSuccessHeaders = false;
        try {
            const res = await fetch(url, {
                method,
                headers: {
                    'X-Service-Token': token,
                    'Content-Type': 'application/json',
                },
                body: body ? JSON.stringify(body) : undefined,
                signal: controller.signal,
            });
            if (res.status >= 200 && res.status < 300) {
                receivedSuccessHeaders = true;
                return await consume(res, controller.signal);
            }
            let detail: string | null = null;
            let detailReason: string | null = null;
            let detailMessage: string | null = null;
            let remaining: number | undefined;
            if (String(res.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
                try {
                    const errBody = await readVigilJson(res, controller.signal);
                    ({ detail, detailReason, detailMessage } = extractVigilHttpErrorDetail(errBody));
                    if (detailReason === 'wall_limit' && errBody && typeof errBody === 'object'
                        && 'detail' in errBody && errBody.detail && typeof errBody.detail === 'object'
                        && 'remaining' in errBody.detail && typeof errBody.detail.remaining === 'number'
                        && Number.isSafeInteger(errBody.detail.remaining) && errBody.detail.remaining >= 0) {
                        remaining = errBody.detail.remaining;
                    }
                } catch {
                    await discardResponseBody(res, controller.signal);
                }
            } else {
                // Cancel non-2xx bodies while still within the timeout so Undici releases the stream/socket.
                await discardResponseBody(res, controller.signal);
            }
            if (res.status >= 400 && res.status < 500) {
                // Don't retry client errors.
                throw new VigilHttpError(res.status, false, detail, detailReason, detailMessage, remaining);
            }
            lastError = new VigilHttpError(res.status, true, detail, detailReason, detailMessage);
        } catch (error: unknown) {
            const concrete = error instanceof Error ? error : new Error(String(error));
            if (concrete instanceof VigilHttpError && !concrete.retryable) throw concrete;
            if (concrete instanceof VigilProtocolError) throw concrete;
            // Never retry a mutating request after 2xx headers were already received (e.g. body timeout)
            // to avoid duplicating side effects on Vigil.
            if (receivedSuccessHeaders && method !== 'GET') throw concrete;
            lastError = concrete;
        } finally {
            clearTimeout(timer);
        }
        if (attempt < retries - 1) {
            const backoff = 2 ** attempt * 500;
            await new Promise((r) => setTimeout(r, backoff));
        }
    }
    throw lastError || new Error(`Vigil ${method} ${url} failed without an error`);
}

function baseUrl(): string {
    const base = system.get('vigil.baseUrl');
    if (!base || typeof base !== 'string') {
        throw new VigilConfigurationError('Vigil bridge: vigil.baseUrl not configured');
    }
    return base.replace(/\/+$/, '');
}

async function readVigilJson(response: Response, signal?: AbortSignal): Promise<unknown> {
    try {
        return await (signal ? withAbortSignal(signal, () => response.json()) : response.json());
    } catch (error: unknown) {
        if (isAbortError(error, signal)) {
            void cancelResponseBody(response);
            if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
                throw error;
            }
            throw signal ? createAbortError(signal) : new Error(String(error));
        }
        throw new VigilProtocolError('Vigil response was not valid JSON.');
    }
}

async function fetchVigilJson(url: string, options: FetchOptions = {}): Promise<unknown> {
    return await fetchWithRetry(url, options, (res, signal) => readVigilJson(res, signal));
}

async function fetchVigilVoid(url: string, options: FetchOptions = {}): Promise<void> {
    await fetchWithRetry(url, options, (res, signal) => discardResponseBody(res, signal));
}

export interface ContestNetworkSyncPayload {
    networkLockdownMode: boolean;
    networkLockdownFailurePolicy: 'strict' | 'report_only' | 'off';
    networkWhitelistHosts: string[];
    networkWhitelistIps: string[];
    networkWhitelistPorts: number[];
}

function parseContestSyncList(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value.map((item) => String(item).trim()).filter(Boolean);
    }
    return String(value || '')
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function parseContestSyncPorts(value: unknown): number[] {
    return parseContestSyncList(value)
        .map((item) => Number(item))
        .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

export function buildContestNetworkSyncPayload(tdoc: {
    networkLockdownMode?: boolean;
    networkLockdownFailurePolicy?: 'strict' | 'report_only' | 'off';
    networkWhitelistHosts?: string[];
    networkWhitelistIps?: string[];
    networkWhitelistPorts?: number[];
}): ContestNetworkSyncPayload {
    const defaultPolicy = (system.get('vigil.networkLockFailurePolicy') || 'strict') as 'strict' | 'report_only' | 'off';
    const networkLockdownMode = !!tdoc.networkLockdownMode;
    return {
        networkLockdownMode,
        networkLockdownFailurePolicy: tdoc.networkLockdownFailurePolicy || (networkLockdownMode ? defaultPolicy : 'off'),
        networkWhitelistHosts: [
            ...new Set([
                ...parseContestSyncList(system.get('vigil.networkLockDefaultHosts')),
                ...parseContestSyncList(tdoc.networkWhitelistHosts || []),
            ]),
        ],
        networkWhitelistIps: [
            ...new Set([
                ...parseContestSyncList(system.get('vigil.networkLockDefaultIps')),
                ...parseContestSyncList(tdoc.networkWhitelistIps || []),
            ]),
        ],
        networkWhitelistPorts: [
            ...new Set([
                ...parseContestSyncPorts(system.get('vigil.networkLockDefaultPorts')),
                ...parseContestSyncPorts(tdoc.networkWhitelistPorts || []),
            ]),
        ],
    };
}

export interface OjContestPayload {
    ojContestId: string;
    ojDomainId: string;
    title: string;
    rule?: string;
    beginAt: string;
    endAt: string;
    entryMode?: 'open' | 'client_required';
    approvalMode: 'strict' | 'auto';
    lockdownMode: boolean;
    networkLockdownMode?: boolean;
    networkLockdownFailurePolicy?: 'strict' | 'report_only' | 'off';
    networkWhitelistHosts?: string[];
    networkWhitelistIps?: string[];
    networkWhitelistPorts?: number[];
    pauseOnDisconnect: boolean;
    screenshotIntervalMs: number;
    exclusive?: boolean;
    clientLoginBlockBeforeMinutes?: number;
    clientLoginBlockAfterMinutes?: number;
    // Krypton: live media + 8-class event detection
    liveEnabled?: boolean;
    recordEnabled?: boolean;
    cameraEnabled?: boolean;
    screenshotJitterMs?: number;
    processWhitelist?: string[];
    reviewProcessStarts?: boolean;
}

export async function pushExamToVigilStrict(payload: OjContestPayload): Promise<void> {
    await fetchVigilVoid(`${baseUrl()}/api/integrations/oj/exam`, {
        method: 'POST',
        body: {
            ...payload,
            exclusive: false,
        },
    });
    logger.info('pushed exam %s to Vigil', payload.ojContestId);
}

export async function deleteExamFromVigilStrict(ojContestId: string): Promise<void> {
    await fetchVigilVoid(`${baseUrl()}/api/integrations/oj/exam/${ojContestId}`, {
        method: 'DELETE',
    });
    logger.info('deleted exam %s from Vigil', ojContestId);
}

export interface CloseSessionOnVigilOptions {
    ojDomainId?: string;
    throwOnError?: boolean;
}

export async function closeSessionOnVigil(
    ojContestId: string,
    sessionId: string,
    closeReason: string,
    options: CloseSessionOnVigilOptions = {},
): Promise<void> {
    const normalizedContestId = typeof ojContestId === 'string' ? ojContestId.trim() : '';
    const normalizedDomainId = typeof options.ojDomainId === 'string' ? options.ojDomainId.trim() : '';
    const url = normalizedContestId
        ? `${baseUrl()}/api/integrations/oj/exam/${encodeURIComponent(normalizedContestId)}/close-session`
        : `${baseUrl()}/api/integrations/oj/close-session`;
    const body: Record<string, unknown> = {
        sessionId,
        closeReason,
        ...(!normalizedContestId ? { ojContestId: '' } : {}),
        ...(normalizedDomainId ? { ojDomainId: normalizedDomainId } : {}),
    };
    try {
        await fetchVigilVoid(url, {
            method: 'POST',
            body,
        });
        logger.info('closed Vigil session %s (contest=%s reason=%s)', sessionId, normalizedContestId || 'unbound', closeReason);
    } catch (e: unknown) {
        logger.error('failed to close Vigil session %s: %s', sessionId, e instanceof Error ? e.message : String(e));
        if (options.throwOnError) throw e;
    }
}

export interface VigilTeamRoleChangePayload {
    domainId: string;
    contestId: string;
    teamId: string;
    teamRevision: number;
    affectedUids: number[];
    actorUid: number;
}

/**
 * Refresh active Vigil clients after the OJ roster has already committed.
 * Unlike background contest sync, this call intentionally throws so the
 * administrator sees a post-commit warning. Submission authority remains
 * governed by the newly committed OJ roster regardless of push outcome.
 */
export async function notifyTeamRoleChangeOnVigil(payload: VigilTeamRoleChangePayload): Promise<void> {
    await fetchVigilVoid(`${baseUrl()}/api/integrations/oj/team-role-change`, {
        method: 'POST',
        body: payload,
        retries: 1,
    });
    logger.info(
        'refreshed Vigil team roles contest=%s team=%s revision=%d affected=%d',
        payload.contestId,
        payload.teamId,
        payload.teamRevision,
        payload.affectedUids.length,
    );
}

export interface VigilEndpointCapability {
    name: string;
    version: number;
    commands: string[];
}

export interface VigilEndpointPreflightItem {
    endpointId: string;
    ready: boolean;
    reason: string;
    credentialStatus: string | null;
    online: boolean;
    compatible: boolean | null;
    serviceVersion: string | null;
    protocolVersion: number | null;
    capabilities: VigilEndpointCapability[];
}

export type VigilMonitoringWarningKind =
    | 'detector_degraded'
    | 'detector_failed'
    | 'detector_unsupported'
    | 'forbidden_process_detected'
    | 'forbidden_window_detected'
    | 'monitoring_failed'
    | 'monitoring_unavailable'
    | 'usb_storage_detected';

export interface VigilMonitoringWarning {
    kind: VigilMonitoringWarningKind;
    detector: 'foreground' | 'process' | 'usb' | null;
    reason: string | null;
}

const PREFLIGHT_EXPECTED_DETECTOR_REASONS = new Set([
    'process:process_path_partial_access_denied',
    'process:process_path_partial_query_failed',
    'foreground:foreground_interactive_session_required',
]);

export function isExpectedExamPreflightDetectorWarning(warning: Pick<VigilMonitoringWarning, 'detector' | 'reason'>): boolean {
    return warning.detector !== null && warning.reason !== null && PREFLIGHT_EXPECTED_DETECTOR_REASONS.has(`${warning.detector}:${warning.reason}`);
}

export interface VigilMonitoringPreflightItem extends VigilEndpointPreflightItem {
    warnings: VigilMonitoringWarning[];
}

export interface VigilExamNetworkRevisionRef {
    id: string;
    revision: number;
    fingerprint: string;
}

export interface VigilExamNetworkRequestPayload {
    requestId: string;
    idempotencyKey: string;
    domainId: string;
    eventId: string;
    executionId: string;
    executionRevision: number;
    operation: 'apply' | 'stop';
    activityId: string;
    networkPolicyRevision: number;
    policyRef: VigilExamNetworkRevisionRef;
    targetRef: VigilExamNetworkRevisionRef;
    endpointIds: string[];
    startAt: string;
    hardEndAt: string;
    policy?: { hosts: string[]; ips: string[]; ports: number[] };
}

export type VigilEndpointCommandStatus = 'applied' | 'expired' | 'failed' | 'offline' | 'queued' | 'rejected' | 'sent';

export interface VigilExamNetworkProjectionItem {
    commandId: string | null;
    endpointId: string;
    executionSessionId: string | null;
    commandRevision: number | null;
    command: 'apply_network_policy' | 'stop_network_policy';
    previousPolicyRevision: number | null;
    expectedPolicyRevision: number | null;
    appliedPolicyRevision: number | null;
    status: VigilEndpointCommandStatus;
    failureReason: string | null;
    online: boolean;
    networkPolicyState: {
        state: string;
        reason?: string;
        activityId?: string;
        policyRevision?: number;
        windowRevision?: number;
        baseHardEndAt?: string;
        permitRuleCount?: number;
        acknowledgedActivityId?: string;
        acknowledgedPolicyRevision?: number;
        acknowledgedWindowRevision?: number;
        acknowledgedCommandId?: string;
        acknowledgedCommandRevision?: number;
    } | null;
}

export interface VigilExamNetworkProjection {
    requestId: string;
    idempotencyKey: string;
    domainId: string;
    eventId: string;
    executionId: string;
    executionRevision: number;
    operation: 'apply' | 'stop';
    activityId: string;
    networkPolicyRevision: number;
    policyRef: VigilExamNetworkRevisionRef;
    targetRef: VigilExamNetworkRevisionRef;
    hardEndAt: string;
    projectionRevision: number;
    dispatchStatus: 'complete' | 'dispatching';
    summary: Record<string, number>;
    items: VigilExamNetworkProjectionItem[];
}

function bridgeRecord(value: unknown, reason: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new VigilProtocolError(reason);
    return value as Record<string, unknown>;
}

function exactBridgeRecord(value: unknown, keys: readonly string[], reason: string): Record<string, unknown> {
    const record = bridgeRecord(value, reason);
    const actual = Object.keys(record).sort();
    const expected = [...keys].sort();
    if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new VigilProtocolError(reason);
    return record;
}

const SENSITIVE_PREFLIGHT_KEY_TOKENS = new Set([
    'apikey',
    'authorization',
    'bearer',
    'cookie',
    'cookies',
    'credential',
    'credentials',
    'nonce',
    'passwd',
    'passphrase',
    'password',
    'private',
    'secret',
    'secrets',
    'signature',
    'signing',
    'ticket',
    'tickets',
    'token',
    'tokens',
]);

function isSensitivePreflightKey(key: string): boolean {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    if (normalized.includes('api_key') || normalized.includes('apikey')) return true;
    const tokens = normalized.split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.some((token) => SENSITIVE_PREFLIGHT_KEY_TOKENS.has(token));
}

function assertNoSensitiveNestedKeys(value: unknown, reason: string, depth = 0): void {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        for (const item of value) assertNoSensitiveNestedKeys(item, reason, depth + 1);
        return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        if (isSensitivePreflightKey(key)) throw new VigilProtocolError(reason);
        assertNoSensitiveNestedKeys(nested, reason, depth + 1);
    }
}

/**
 * Read-only preflight envelope validation: requires every documented field and
 * fails closed if any additive extra key carries a sensitive token/secret/ticket
 * name, while allowing benign additive metadata from newer Vigil releases.
 */
function preflightBridgeRecord(value: unknown, requiredKeys: readonly string[], reason: string): Record<string, unknown> {
    const record = bridgeRecord(value, reason);
    const requiredSet = new Set(requiredKeys);
    for (const key of requiredKeys) {
        if (!Object.hasOwn(record, key)) throw new VigilProtocolError(reason);
    }
    for (const [key, nested] of Object.entries(record)) {
        if (requiredSet.has(key)) continue;
        if (isSensitivePreflightKey(key)) throw new VigilProtocolError(reason);
        assertNoSensitiveNestedKeys(nested, reason);
    }
    return record;
}

function bridgeString(value: unknown, reason: string, nullable = false): string | null {
    if (nullable && value === null) return null;
    if (typeof value !== 'string' || !value) throw new VigilProtocolError(reason);
    return value;
}

function bridgeInteger(value: unknown, reason: string, nullable = false): number | null {
    if (nullable && value === null) return null;
    if (!Number.isSafeInteger(value) || Number(value) < 0) throw new VigilProtocolError(reason);
    return Number(value);
}

function parseEndpointCapability(value: unknown): VigilEndpointCapability {
    const record = preflightBridgeRecord(value, ['commands', 'name', 'version'], 'Vigil endpoint capability was malformed.');
    if (!Array.isArray(record.commands) || record.commands.some((command) => typeof command !== 'string' || !command)) {
        throw new VigilProtocolError('Vigil endpoint capability was malformed.');
    }
    const name = bridgeString(record.name, 'Vigil endpoint capability was malformed.')!;
    const version = bridgeInteger(record.version, 'Vigil endpoint capability was malformed.')!;
    return { name, version, commands: [...record.commands] as string[] };
}

export async function preflightExamNetworkOnVigil(endpointIds: string[]): Promise<VigilEndpointPreflightItem[]> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/network-lock/preflight`, {
        method: 'POST',
        body: { endpointIds },
        retries: 1,
    });
    const payload = preflightBridgeRecord(raw, ['items', 'ready'], 'Vigil endpoint preflight was malformed.');
    if (typeof payload.ready !== 'boolean' || !Array.isArray(payload.items) || payload.items.length !== endpointIds.length) {
        throw new VigilProtocolError('Vigil endpoint preflight was malformed.');
    }
    const items = payload.items.map((value) => {
        const item = preflightBridgeRecord(
            value,
            [
                'capabilities',
                'compatible',
                'credentialStatus',
                'endpointId',
                'networkPolicyState',
                'online',
                'protocolVersion',
                'ready',
                'reason',
                'serviceVersion',
            ],
            'Vigil endpoint preflight item was malformed.',
        );
        const { compatible, online, ready } = item;
        if (
            typeof ready !== 'boolean' ||
            typeof online !== 'boolean' ||
            (compatible !== null && typeof compatible !== 'boolean') ||
            !Array.isArray(item.capabilities)
        ) {
            throw new VigilProtocolError('Vigil endpoint preflight item was malformed.');
        }
        const compatibleValue = typeof compatible === 'boolean' ? compatible : null;
        return {
            endpointId: bridgeString(item.endpointId, 'Vigil endpoint preflight item was malformed.')!,
            ready,
            reason: bridgeString(item.reason, 'Vigil endpoint preflight item was malformed.')!,
            credentialStatus: bridgeString(item.credentialStatus, 'Vigil endpoint preflight item was malformed.', true),
            online,
            compatible: compatibleValue,
            serviceVersion: bridgeString(item.serviceVersion, 'Vigil endpoint preflight item was malformed.', true),
            protocolVersion: bridgeInteger(item.protocolVersion, 'Vigil endpoint preflight item was malformed.', true),
            capabilities: item.capabilities.map(parseEndpointCapability),
        } satisfies VigilEndpointPreflightItem;
    });
    if (new Set(items.map((item) => item.endpointId)).size !== items.length || items.some((item) => !endpointIds.includes(item.endpointId))) {
        throw new VigilProtocolError('Vigil endpoint preflight did not match the requested endpoints.');
    }
    return items;
}

function parseMonitoringWarning(value: unknown): VigilMonitoringWarning {
    const base = bridgeRecord(value, 'Vigil monitoring warning was malformed.');
    const kind = bridgeString(base.kind, 'Vigil monitoring warning was malformed.') as VigilMonitoringWarningKind;
    if (kind === 'monitoring_failed' || kind === 'monitoring_unavailable') {
        const warning = exactBridgeRecord(value, ['kind', 'reason'], 'Vigil monitoring warning was malformed.');
        return { kind, detector: null, reason: bridgeString(warning.reason, 'Vigil monitoring warning was malformed.', true) };
    }
    if (kind === 'detector_degraded' || kind === 'detector_failed' || kind === 'detector_unsupported') {
        const warning = exactBridgeRecord(value, ['detector', 'kind', 'reason'], 'Vigil monitoring warning was malformed.');
        const detector = bridgeString(warning.detector, 'Vigil monitoring warning was malformed.');
        if (detector !== 'foreground' && detector !== 'process' && detector !== 'usb') {
            throw new VigilProtocolError('Vigil monitoring warning was malformed.');
        }
        return { kind, detector, reason: bridgeString(warning.reason, 'Vigil monitoring warning was malformed.', true) };
    }
    const evidenceKey =
        kind === 'usb_storage_detected'
            ? 'storage'
            : kind === 'forbidden_process_detected'
              ? 'process'
              : kind === 'forbidden_window_detected'
                ? 'window'
                : null;
    if (!evidenceKey) throw new VigilProtocolError('Vigil monitoring warning was malformed.');
    const warning = exactBridgeRecord(value, ['kind', evidenceKey], 'Vigil monitoring warning was malformed.');
    bridgeRecord(warning[evidenceKey], 'Vigil monitoring warning was malformed.');
    return { kind, detector: null, reason: null };
}

export async function preflightExamMonitoringOnVigil(endpointIds: string[]): Promise<VigilMonitoringPreflightItem[]> {
    if (
        !Array.isArray(endpointIds) ||
        !endpointIds.length ||
        endpointIds.length > 500 ||
        new Set(endpointIds).size !== endpointIds.length ||
        endpointIds.some((endpointId) => typeof endpointId !== 'string' || !endpointId || endpointId !== endpointId.trim() || endpointId.length > 128)
    ) {
        throw new TypeError('Monitoring endpoint identities were invalid.');
    }
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/monitoring/preflight`, {
        method: 'POST',
        body: { endpointIds },
        timeout: 15_000,
        retries: 1,
    });
    const payload = preflightBridgeRecord(raw, ['items', 'ready'], 'Vigil monitoring preflight was malformed.');
    if (typeof payload.ready !== 'boolean' || !Array.isArray(payload.items) || payload.items.length !== endpointIds.length) {
        throw new VigilProtocolError('Vigil monitoring preflight was malformed.');
    }
    const requiredCommands = new Set(['get_monitoring_status', 'start_monitoring', 'stop_monitoring']);
    const items = payload.items.map((value) => {
        const item = preflightBridgeRecord(
            value,
            [
                'capabilities',
                'compatible',
                'credentialStatus',
                'endpointId',
                'monitoringState',
                'online',
                'protocolVersion',
                'ready',
                'reason',
                'serviceVersion',
                'warnings',
            ],
            'Vigil monitoring preflight item was malformed.',
        );
        if (
            typeof item.ready !== 'boolean' ||
            typeof item.online !== 'boolean' ||
            (item.compatible !== null && typeof item.compatible !== 'boolean') ||
            !Array.isArray(item.capabilities) ||
            !Array.isArray(item.warnings) ||
            (item.monitoringState !== null &&
                (!item.monitoringState || typeof item.monitoringState !== 'object' || Array.isArray(item.monitoringState)))
        ) {
            throw new VigilProtocolError('Vigil monitoring preflight item was malformed.');
        }
        const parsed = {
            endpointId: bridgeString(item.endpointId, 'Vigil monitoring preflight item was malformed.')!,
            ready: item.ready,
            reason: bridgeString(item.reason, 'Vigil monitoring preflight item was malformed.')!,
            credentialStatus: bridgeString(item.credentialStatus, 'Vigil monitoring preflight item was malformed.', true),
            online: item.online,
            compatible: item.compatible as boolean | null,
            serviceVersion: bridgeString(item.serviceVersion, 'Vigil monitoring preflight item was malformed.', true),
            protocolVersion: bridgeInteger(item.protocolVersion, 'Vigil monitoring preflight item was malformed.', true),
            capabilities: item.capabilities.map(parseEndpointCapability),
            warnings: item.warnings.map(parseMonitoringWarning).filter((warning) => !isExpectedExamPreflightDetectorWarning(warning)),
        } satisfies VigilMonitoringPreflightItem;
        const capabilityNames = parsed.capabilities.map((capability) => capability.name);
        if (new Set(capabilityNames).size !== capabilityNames.length) {
            throw new VigilProtocolError('Vigil monitoring preflight item was malformed.');
        }
        const monitoringCapability = parsed.capabilities.find((capability) => capability.name === 'exam.monitoring');
        const capabilityReady =
            monitoringCapability?.version === 1 &&
            [...requiredCommands].every((command) => monitoringCapability.commands.includes(command));
        const monitoringState =
            item.monitoringState === null ? null : bridgeRecord(item.monitoringState, 'Vigil monitoring preflight item was malformed.');
        const monitoringStateValue = monitoringState ? bridgeString(monitoringState.state, 'Vigil monitoring preflight item was malformed.') : null;
        if (
            monitoringStateValue !== null &&
            !['active', 'apply_pending', 'failed', 'inactive', 'scheduled', 'stop_pending'].includes(monitoringStateValue)
        ) {
            throw new VigilProtocolError('Vigil monitoring preflight item was malformed.');
        }
        const derivedReady =
            parsed.credentialStatus === 'active' &&
            parsed.online &&
            parsed.compatible === true &&
            parsed.serviceVersion !== null &&
            parsed.protocolVersion !== null &&
            parsed.protocolVersion >= 2 &&
            capabilityReady &&
            monitoringStateValue !== null &&
            monitoringStateValue !== 'failed';
        if (parsed.ready !== derivedReady || (derivedReady ? parsed.reason !== 'ready' : parsed.reason === 'ready')) {
            throw new VigilProtocolError('Vigil monitoring preflight readiness was inconsistent.');
        }
        return parsed;
    });
    const byEndpoint = new Map(items.map((item) => [item.endpointId, item]));
    if (byEndpoint.size !== endpointIds.length || endpointIds.some((endpointId) => !byEndpoint.has(endpointId))) {
        throw new VigilProtocolError('Vigil monitoring preflight did not match the requested endpoints.');
    }
    const ordered = endpointIds.map((endpointId) => byEndpoint.get(endpointId)!);
    if (payload.ready !== ordered.every((item) => item.ready)) {
        throw new VigilProtocolError('Vigil monitoring preflight summary was malformed.');
    }
    return ordered;
}

export async function getExamNetworkControlPlaneOnVigil(): Promise<{ host: string; port: number }> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-network/control-plane`, { retries: 1 });
    const payload = exactBridgeRecord(raw, ['host', 'port'], 'Vigil control plane was malformed.');
    const host = bridgeString(payload.host, 'Vigil control plane was malformed.')!;
    const port = bridgeInteger(payload.port, 'Vigil control plane was malformed.')!;
    if (port < 1 || port > 65535) throw new VigilProtocolError('Vigil control plane was malformed.');
    return { host, port };
}

function parseRevisionRef(value: unknown): VigilExamNetworkRevisionRef {
    const record = exactBridgeRecord(value, ['fingerprint', 'id', 'revision'], 'Vigil execution revision reference was malformed.');
    const id = bridgeString(record.id, 'Vigil execution revision reference was malformed.')!;
    const revision = bridgeInteger(record.revision, 'Vigil execution revision reference was malformed.')!;
    const fingerprint = bridgeString(record.fingerprint, 'Vigil execution revision reference was malformed.')!;
    if (!/^[a-f0-9]{24}$/.test(id) || revision < 1 || !/^[a-f0-9]{64}$/.test(fingerprint)) {
        throw new VigilProtocolError('Vigil execution revision reference was malformed.');
    }
    return { id, revision, fingerprint };
}

function parseIsoUtcTimestamp(value: unknown, message: string): string {
    const raw = bridgeString(value, message)!;
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(?:Z|\+00:00)$/.exec(raw);
    if (!match) throw new VigilProtocolError(message);
    const parsed = new Date(raw);
    if (!Number.isFinite(parsed.getTime())) throw new VigilProtocolError(message);
    const canonical = parsed.toISOString();
    if (canonical.slice(0, 19) !== match[1]) throw new VigilProtocolError(message);
    if (match[2] !== undefined && canonical.slice(20, 23) !== match[2].padEnd(3, '0').slice(0, 3)) {
        throw new VigilProtocolError(message);
    }
    return canonical;
}

function parseNetworkState(value: unknown): VigilExamNetworkProjectionItem['networkPolicyState'] {
    if (value === null) return null;
    const state = bridgeRecord(value, 'Vigil network policy state was malformed.');
    const allowed = new Set([
        'acknowledgedActivityId',
        'acknowledgedCommandId',
        'acknowledgedCommandRevision',
        'acknowledgedPolicyRevision',
        'acknowledgedWindowRevision',
        'activityId',
        'baseHardEndAt',
        'endpointId',
        'permitRuleCount',
        'policyRevision',
        'reason',
        'state',
        'windowRevision',
    ]);
    if (Object.keys(state).some((key) => !allowed.has(key))) throw new VigilProtocolError('Vigil network policy state was malformed.');
    const parsed: NonNullable<VigilExamNetworkProjectionItem['networkPolicyState']> = {
        state: bridgeString(state.state, 'Vigil network policy state was malformed.')!,
    };
    for (const key of ['reason', 'activityId', 'acknowledgedActivityId', 'acknowledgedCommandId'] as const) {
        if (state[key] !== undefined) parsed[key] = bridgeString(state[key], 'Vigil network policy state was malformed.')!;
    }
    for (
        const key of [
            'policyRevision',
            'windowRevision',
            'permitRuleCount',
            'acknowledgedPolicyRevision',
            'acknowledgedWindowRevision',
            'acknowledgedCommandRevision',
        ] as const
    ) {
        if (state[key] !== undefined) parsed[key] = bridgeInteger(state[key], 'Vigil network policy state was malformed.')!;
    }
    if (state.baseHardEndAt !== undefined) {
        parsed.baseHardEndAt = parseIsoUtcTimestamp(state.baseHardEndAt, 'Vigil network policy state was malformed.');
    }
    return parsed;
}

function parseExamNetworkProjectionItem(value: unknown): VigilExamNetworkProjectionItem {
    const record = exactBridgeRecord(
        value,
        [
            'appliedAt',
            'appliedPolicyRevision',
            'command',
            'commandId',
            'commandRevision',
            'createdAt',
            'endpointId',
            'executionSessionId',
            'expectedPolicyRevision',
            'expiresAt',
            'failedAt',
            'failureReason',
            'networkPolicyState',
            'online',
            'previousPolicyRevision',
            'sentAt',
            'status',
            'updatedAt',
        ],
        'Vigil exam network projection item was malformed.',
    );
    const command = bridgeString(record.command, 'Vigil exam network projection item was malformed.');
    const status = bridgeString(record.status, 'Vigil exam network projection item was malformed.');
    if (
        (command !== 'apply_network_policy' && command !== 'stop_network_policy') ||
        !['applied', 'expired', 'failed', 'offline', 'queued', 'rejected', 'sent'].includes(status || '') ||
        typeof record.online !== 'boolean'
    ) {
        throw new VigilProtocolError('Vigil exam network projection item was malformed.');
    }
    return {
        commandId: bridgeString(record.commandId, 'Vigil exam network projection item was malformed.', true),
        endpointId: bridgeString(record.endpointId, 'Vigil exam network projection item was malformed.')!,
        executionSessionId: bridgeString(record.executionSessionId, 'Vigil exam network projection item was malformed.', true),
        commandRevision: bridgeInteger(record.commandRevision, 'Vigil exam network projection item was malformed.', true),
        command,
        previousPolicyRevision: bridgeInteger(record.previousPolicyRevision, 'Vigil exam network projection item was malformed.', true),
        expectedPolicyRevision: bridgeInteger(record.expectedPolicyRevision, 'Vigil exam network projection item was malformed.', true),
        appliedPolicyRevision: bridgeInteger(record.appliedPolicyRevision, 'Vigil exam network projection item was malformed.', true),
        status: status as VigilEndpointCommandStatus,
        failureReason: bridgeString(record.failureReason, 'Vigil exam network projection item was malformed.', true),
        online: record.online,
        networkPolicyState: parseNetworkState(record.networkPolicyState),
    };
}

export function parseVigilExamNetworkProjection(value: unknown): VigilExamNetworkProjection {
    const record = exactBridgeRecord(
        value,
        [
            'activityId',
            'dispatchStatus',
            'domainId',
            'eventId',
            'executionId',
            'executionRevision',
            'hardEndAt',
            'idempotencyKey',
            'items',
            'networkPolicyRevision',
            'operation',
            'policyRef',
            'projectionRevision',
            'requestId',
            'summary',
            'targetRef',
        ],
        'Vigil exam network projection was malformed.',
    );
    const operation = bridgeString(record.operation, 'Vigil exam network projection was malformed.');
    const dispatchStatus = bridgeString(record.dispatchStatus, 'Vigil exam network projection was malformed.');
    if (
        (operation !== 'apply' && operation !== 'stop') ||
        (dispatchStatus !== 'complete' && dispatchStatus !== 'dispatching') ||
        !Array.isArray(record.items)
    ) {
        throw new VigilProtocolError('Vigil exam network projection was malformed.');
    }
    const summaryRecord = bridgeRecord(record.summary, 'Vigil exam network projection was malformed.');
    const summary: Record<string, number> = {};
    for (const [key, count] of Object.entries(summaryRecord)) {
        if (!key || !Number.isSafeInteger(count) || Number(count) < 0) {
            throw new VigilProtocolError('Vigil exam network projection was malformed.');
        }
        summary[key] = Number(count);
    }
    const eventId = bridgeString(record.eventId, 'Vigil exam network projection was malformed.')!;
    const executionId = bridgeString(record.executionId, 'Vigil exam network projection was malformed.')!;
    const executionRevision = bridgeInteger(record.executionRevision, 'Vigil exam network projection was malformed.')!;
    const networkPolicyRevision = bridgeInteger(record.networkPolicyRevision, 'Vigil exam network projection was malformed.')!;
    const projectionRevision = bridgeInteger(record.projectionRevision, 'Vigil exam network projection was malformed.')!;
    const hardEndAt = bridgeString(record.hardEndAt, 'Vigil exam network projection was malformed.')!;
    const parsedHardEndAt = new Date(hardEndAt);
    const items = record.items.map(parseExamNetworkProjectionItem);
    const expectedCommand = operation === 'apply' ? 'apply_network_policy' : 'stop_network_policy';
    const observedSummary = new Map<string, number>();
    for (const item of items) observedSummary.set(item.status, (observedSummary.get(item.status) || 0) + 1);
    if (
        !/^[a-f0-9]{24}$/.test(eventId) ||
        !/^[a-f0-9]{24}$/.test(executionId) ||
        executionRevision < 1 ||
        networkPolicyRevision < 1 ||
        !Number.isFinite(parsedHardEndAt.getTime()) ||
        parsedHardEndAt.toISOString() !== hardEndAt ||
        items.some(
            (item) =>
                item.command !== expectedCommand ||
                (item.status === 'rejected'
                    ? item.commandId !== null || item.commandRevision !== null || item.expectedPolicyRevision !== networkPolicyRevision
                    : item.commandId === null || item.commandRevision === null || item.expectedPolicyRevision !== networkPolicyRevision) ||
                (item.previousPolicyRevision !== null && (item.previousPolicyRevision < 1 || item.previousPolicyRevision > networkPolicyRevision)) ||
                (item.appliedPolicyRevision !== null && item.appliedPolicyRevision !== networkPolicyRevision),
        ) ||
        new Set(items.map((item) => item.endpointId)).size !== items.length ||
        Object.keys(summary).length !== observedSummary.size ||
        Object.entries(summary).some(([status, count]) => observedSummary.get(status) !== count) ||
        (dispatchStatus === 'complete' && items.length === 0)
    ) {
        throw new VigilProtocolError('Vigil exam network projection was malformed.');
    }
    return {
        requestId: bridgeString(record.requestId, 'Vigil exam network projection was malformed.')!,
        idempotencyKey: bridgeString(record.idempotencyKey, 'Vigil exam network projection was malformed.')!,
        domainId: bridgeString(record.domainId, 'Vigil exam network projection was malformed.')!,
        eventId,
        executionId,
        executionRevision,
        operation,
        activityId: bridgeString(record.activityId, 'Vigil exam network projection was malformed.')!,
        networkPolicyRevision,
        policyRef: parseRevisionRef(record.policyRef),
        targetRef: parseRevisionRef(record.targetRef),
        hardEndAt,
        projectionRevision,
        dispatchStatus,
        summary,
        items,
    };
}

function assertExamNetworkProjectionIdentity(projection: VigilExamNetworkProjection, expected: VigilExamNetworkRequestPayload): void {
    if (
        projection.requestId !== expected.requestId ||
        projection.idempotencyKey !== expected.idempotencyKey ||
        projection.domainId !== expected.domainId ||
        projection.eventId !== expected.eventId ||
        projection.executionId !== expected.executionId ||
        projection.executionRevision !== expected.executionRevision ||
        projection.operation !== expected.operation ||
        projection.activityId !== expected.activityId ||
        projection.networkPolicyRevision !== expected.networkPolicyRevision ||
        projection.policyRef.id !== expected.policyRef.id ||
        projection.policyRef.revision !== expected.policyRef.revision ||
        projection.policyRef.fingerprint !== expected.policyRef.fingerprint ||
        projection.targetRef.id !== expected.targetRef.id ||
        projection.targetRef.revision !== expected.targetRef.revision ||
        projection.targetRef.fingerprint !== expected.targetRef.fingerprint ||
        projection.hardEndAt !== expected.hardEndAt
    ) {
        throw new VigilProtocolError('Vigil exam network projection identity did not match the request.');
    }
    const expectedEndpointIds = [...expected.endpointIds].sort();
    const projectedEndpointIds = projection.items.map((item) => item.endpointId).sort();
    if (
        projectedEndpointIds.some((endpointId) => !expectedEndpointIds.includes(endpointId)) ||
        (projection.dispatchStatus === 'complete' &&
            (expectedEndpointIds.length !== projectedEndpointIds.length ||
                expectedEndpointIds.some((endpointId, index) => endpointId !== projectedEndpointIds[index])))
    ) {
        throw new VigilProtocolError('Vigil exam network projection target did not match the request.');
    }
}

export async function dispatchExamNetworkOnVigil(payload: VigilExamNetworkRequestPayload): Promise<VigilExamNetworkProjection> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-network/requests`, {
        method: 'POST',
        body: payload,
        retries: 1,
        timeout: 10_000,
    });
    const projection = parseVigilExamNetworkProjection(raw);
    assertExamNetworkProjectionIdentity(projection, payload);
    return projection;
}

export async function getExamNetworkRequestOnVigil(expected: VigilExamNetworkRequestPayload): Promise<VigilExamNetworkProjection> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-network/requests/${encodeURIComponent(expected.idempotencyKey)}`, {
        retries: 1,
    });
    const projection = parseVigilExamNetworkProjection(raw);
    assertExamNetworkProjectionIdentity(projection, expected);
    return projection;
}

export const VIGIL_SINGLE_MACHINE_WINDOW_STATUSES = Object.freeze([
    'not_sent',
    'sent',
    'unknown',
    'failed',
    'applied',
    'awaiting_release',
    'released',
    'capability_not_supported',
] as const);

export type VigilSingleMachineWindowExecutionStatus =
    (typeof VIGIL_SINGLE_MACHINE_WINDOW_STATUSES)[number];

export interface VigilSingleMachineWindowRequestPayload {
    requestId: string;
    idempotencyKey: string;
    domainId: string;
    contestId: string;
    eventId: string;
    executionId: string;
    activityId: string;
    networkPolicyRevision: number;
    endpointId: string;
    ojUserId: number;
    controlVersion: number;
    operation: 'adjust' | 'release';
    startAt: string;
    baseHardEndAt: string;
    targetHardEndAt?: string | null;
    policy: {
        hosts: string[];
        ips: string[];
        ports: number[];
    };
    expectedSessionId?: string | null;
}

export interface VigilSingleMachineWindowProjection {
    domainId: string;
    contestId: string;
    eventId: string;
    executionId: string;
    activityId: string;
    endpointId: string;
    networkPolicyRevision: number;
    desiredOperation: 'adjust' | 'release';
    desiredWindowRevision: number;
    confirmedWindowRevision: number;
    baseHardEndAt: string;
    desiredHardEndAt: string;
    confirmedLockUntil: string | null;
    executionStatus: VigilSingleMachineWindowExecutionStatus;
    clientConfirmed: boolean;
    lastCommandId: string | null;
    failureReason: string | null;
    retryCount: number;
    alertSuppressedCount: number;
    projectionRevision: number;
    online: boolean;
    updatedAt: string;
    affectedUids: number[];
}

function parseStrictIsoTimestamp(value: unknown, message: string, nullable = false): string | null {
    const raw = bridgeString(value, message, nullable);
    if (raw === null) return null;
    const parsed = new Date(raw);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== raw) {
        throw new VigilProtocolError(message);
    }
    return raw;
}

export function parseVigilSingleMachineWindowProjection(value: unknown): VigilSingleMachineWindowProjection {
    const malformed = 'Vigil single-machine network window projection was malformed.';
    const record = exactBridgeRecord(
        value,
        [
            'activityId',
            'affectedUids',
            'alertSuppressedCount',
            'baseHardEndAt',
            'clientConfirmed',
            'confirmedLockUntil',
            'confirmedWindowRevision',
            'contestId',
            'desiredHardEndAt',
            'desiredOperation',
            'desiredWindowRevision',
            'domainId',
            'endpointId',
            'eventId',
            'executionId',
            'executionStatus',
            'failureReason',
            'lastCommandId',
            'networkPolicyRevision',
            'online',
            'projectionRevision',
            'retryCount',
            'updatedAt',
        ],
        malformed,
    );
    const domainId = bridgeString(record.domainId, malformed)!;
    const contestId = bridgeString(record.contestId, malformed)!;
    const eventId = bridgeString(record.eventId, malformed)!;
    const executionId = bridgeString(record.executionId, malformed)!;
    const activityId = bridgeString(record.activityId, malformed)!;
    const endpointId = bridgeString(record.endpointId, malformed)!;
    const networkPolicyRevision = bridgeInteger(record.networkPolicyRevision, malformed)!;
    const desiredOperation = bridgeString(record.desiredOperation, malformed);
    const desiredWindowRevision = bridgeInteger(record.desiredWindowRevision, malformed)!;
    const confirmedWindowRevision = bridgeInteger(record.confirmedWindowRevision, malformed)!;
    const baseHardEndAt = parseStrictIsoTimestamp(record.baseHardEndAt, malformed)!;
    const desiredHardEndAt = parseStrictIsoTimestamp(record.desiredHardEndAt, malformed)!;
    const confirmedLockUntil = parseStrictIsoTimestamp(record.confirmedLockUntil, malformed, true);
    const executionStatus = bridgeString(record.executionStatus, malformed);
    const lastCommandId = bridgeString(record.lastCommandId, malformed, true);
    const failureReason = bridgeString(record.failureReason, malformed, true);
    const retryCount = bridgeInteger(record.retryCount, malformed)!;
    const alertSuppressedCount = bridgeInteger(record.alertSuppressedCount, malformed)!;
    const projectionRevision = bridgeInteger(record.projectionRevision, malformed)!;
    const updatedAt = parseStrictIsoTimestamp(record.updatedAt, malformed)!;
    if (
        !/^[a-f0-9]{24}$/.test(contestId) ||
        !/^[a-f0-9]{24}$/.test(eventId) ||
        !/^[a-f0-9]{24}$/.test(executionId) ||
        networkPolicyRevision < 1 ||
        (desiredOperation !== 'adjust' && desiredOperation !== 'release') ||
        desiredWindowRevision < 0 ||
        confirmedWindowRevision < 0 ||
        retryCount < 0 ||
        alertSuppressedCount < 0 ||
        projectionRevision < 1 ||
        typeof record.clientConfirmed !== 'boolean' ||
        typeof record.online !== 'boolean' ||
        !executionStatus ||
        !(VIGIL_SINGLE_MACHINE_WINDOW_STATUSES as readonly string[]).includes(executionStatus) ||
        !Array.isArray(record.affectedUids)
    ) {
        throw new VigilProtocolError(malformed);
    }
    const affectedUids = record.affectedUids.map((item) => {
        const uid = bridgeInteger(item, malformed)!;
        if (uid < 1) throw new VigilProtocolError(malformed);
        return uid;
    });
    // Fail closed against forged clientConfirmed=true without terminal applied/released confirmation.
    if (record.clientConfirmed) {
        if (
            (executionStatus !== 'applied' && executionStatus !== 'released') ||
            confirmedWindowRevision < desiredWindowRevision ||
            confirmedLockUntil === null
        ) {
            throw new VigilProtocolError('Vigil single-machine network window confirmation was inconsistent.');
        }
    }
    return {
        domainId,
        contestId,
        eventId,
        executionId,
        activityId,
        endpointId,
        networkPolicyRevision,
        desiredOperation,
        desiredWindowRevision,
        confirmedWindowRevision,
        baseHardEndAt,
        desiredHardEndAt,
        confirmedLockUntil,
        executionStatus: executionStatus as VigilSingleMachineWindowExecutionStatus,
        clientConfirmed: record.clientConfirmed,
        lastCommandId,
        failureReason,
        retryCount,
        alertSuppressedCount,
        projectionRevision,
        online: record.online,
        updatedAt,
        affectedUids: Array.from(new Set(affectedUids)).sort((a, b) => a - b),
    };
}

export async function dispatchSingleMachineNetworkWindowOnVigil(
    payload: VigilSingleMachineWindowRequestPayload,
): Promise<VigilSingleMachineWindowProjection> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-network/window-adjust`, {
        method: 'POST',
        body: payload,
        retries: 1,
        timeout: 10_000,
    });
    const projection = parseVigilSingleMachineWindowProjection(raw);
    if (
        projection.domainId !== payload.domainId ||
        projection.contestId !== payload.contestId ||
        projection.eventId !== payload.eventId ||
        projection.executionId !== payload.executionId ||
        projection.activityId !== payload.activityId ||
        projection.endpointId !== payload.endpointId
    ) {
        throw new VigilProtocolError('Vigil single-machine network window response identity mismatch.');
    }
    return projection;
}

export async function querySingleMachineNetworkWindowOnVigil(input: {
    activityId: string;
    endpointId: string;
    refresh?: boolean;
}): Promise<VigilSingleMachineWindowProjection> {
    if (!input.activityId || !input.endpointId) {
        throw new TypeError('activityId and endpointId are required.');
    }
    const query = input.refresh ? '?refresh=true' : '';
    const raw = await fetchVigilJson(
        `${baseUrl()}/api/integrations/oj/exam-network/window-status/${encodeURIComponent(input.activityId)}/${encodeURIComponent(input.endpointId)}${query}`,
        { retries: 1, timeout: 10_000 },
    );
    const projection = parseVigilSingleMachineWindowProjection(raw);
    if (projection.activityId !== input.activityId || projection.endpointId !== input.endpointId) {
        throw new VigilProtocolError('Vigil single-machine network window status identity mismatch.');
    }
    return projection;
}

export async function revokeEndpointOnVigilStrict(endpointId: string, actorUid: number, reason: string): Promise<void> {
    await fetchVigilVoid(`${baseUrl()}/api/integrations/oj/endpoints/${encodeURIComponent(endpointId)}/revoke`, {
        method: 'POST',
        body: { actorUid, reason },
        retries: 1,
    });
    logger.info('revoked Endpoint credential endpoint=%s actor=%d', endpointId, actorUid);
}

export interface VigilTeamCodePresence {
    uid: number;
    online: boolean;
}

/** Resolve current WebSocket presence on demand; no lease or presence cache. */
export async function getTeamCodePresenceOnVigil(ojContestId: string, targetUids: number[]): Promise<VigilTeamCodePresence[]> {
    const payload: any = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/team-code-presence`, {
        method: 'POST',
        body: { contestId: ojContestId, targetUids },
        retries: 1,
    });
    if (!Array.isArray(payload?.targets)) throw new Error('Vigil team-code presence returned malformed targets.');
    const targets = payload.targets.map((target: any) => ({ uid: Number(target?.uid), online: target?.online === true }));
    if (
        targets.length !== targetUids.length ||
        targets.some((target: VigilTeamCodePresence) => !Number.isSafeInteger(target.uid) || !targetUids.includes(target.uid)) ||
        new Set(targets.map((target: VigilTeamCodePresence) => target.uid)).size !== targets.length
    ) {
        throw new Error('Vigil team-code presence did not match the requested recipients.');
    }
    return targets;
}

export interface RecordingDeleteScope {
    cid: string;
    ojUserId?: number;
    examSessionId?: string;
    recordingId?: string;
}

export async function previewRecordingDelete(scope: RecordingDeleteScope, actor: { uid: number; uname: string }): Promise<any> {
    const query = new URLSearchParams({
        cid: scope.cid,
        actorUid: String(actor.uid),
        actorUname: actor.uname,
    });
    if (scope.ojUserId != null) query.set('ojUserId', String(scope.ojUserId));
    if (scope.examSessionId) query.set('examSessionId', scope.examSessionId);
    if (scope.recordingId) query.set('recordingId', scope.recordingId);
    return await fetchVigilJson(`${baseUrl()}/api/integrations/oj/recordings/delete-preview?${query}`, { retries: 1 });
}

export async function executeRecordingDelete(
    scope: RecordingDeleteScope,
    actor: { uid: number; uname: string },
    intent: string,
    confirmTitle?: string,
): Promise<any> {
    return await fetchVigilJson(`${baseUrl()}/api/integrations/oj/recordings/delete`, {
        method: 'POST',
        retries: 1,
        timeout: 30_000,
        body: { ...scope, actor, intent, confirmTitle },
    });
}

export function proctorOnVigil(path: 'wall' | 'proctor', body: Record<string, unknown>) {
    return fetchVigilJson(`${baseUrl()}/api/integrations/oj/${path}`, {
        method: 'POST', body, timeout: path === 'proctor' ? 15000 : 6000, retries: 1,
    });
}

export function runtimeOnVigil(path: import('../model/vigil-runtime-settings').RuntimeCall, body: Record<string, unknown>) {
    return fetchVigilJson(`${baseUrl()}/api/integrations/oj/${path}`, {
        method: 'POST', body, timeout: 12000, retries: 1,
    });
}

export function readinessOnVigil(target: import('@hydrooj/common').VigilSitting, policyRev: number) {
    return fetchVigilJson(`${baseUrl()}/api/integrations/oj/readiness`, {
        method: 'POST', body: { target, policyRev }, retries: 1, timeout: 2000,
    });
}

export async function readinessPollOnVigil(items: { target: import('@hydrooj/common').VigilSitting; policyRev: number }[]) {
    const result = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/readiness-batch`, {
        method: 'POST', body: { items }, retries: 1, timeout: 2000,
    });
    const { frames } = bridgeRecord(result, 'Vigil readiness poll response missing.');
    if (!Array.isArray(frames) || frames.length !== items.length) throw new TypeError('invalid_readiness_count');
    return frames;
}

export async function mirrorVigilFinish(message: import('../model/exam-finish-intent').MirrorRequest) {
    const { parseMirror } = require('../model/exam-finish-intent') as typeof import('../model/exam-finish-intent');
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-sessions/finish-intents`, {
        method: 'POST', body: message, timeout: 4000, retries: 1,
    });
    return parseMirror(raw, message.intent.operationId);
}

export async function confirmVisiblePageOnVigil(page: NonNullable<ReturnType<typeof import('../lib/vigil-page').resolveVigilPage>>) {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/client-page`, {
        method: 'POST', body: page, timeout: 4000, retries: 1,
    });
    if (bridgeRecord(raw, 'Vigil page confirmation missing.').confirmed !== true) {
        throw new VigilProtocolError('Vigil page confirmation rejected.');
    }
}

export type EntryCommand = 'redeem' | 'login' | 'confirm' | 'status';
export type EntryResult =
    | { status: 'ready'; domainId: string; context: string; pending: boolean }
    | { status: 'ready' | 'opening' | 'pending_approval' | 'pending_switch' | 'takeover_required' }
    | { status: 'too_early'; waitUntil: string; upcoming: { title: string; waitUntil: string }[] }
    | { status: 'rejected' | 'error'; reason: string };

export async function clientEntryOnVigil(
    machineId: string, key: string, action: EntryCommand, fields: Record<string, string>,
): Promise<EntryResult> {
    const error = 'Vigil entry response was malformed.';
    const data = bridgeRecord(await fetchVigilJson(`${baseUrl()}/api/integrations/oj/client-entry`, {
        method: 'POST', body: { machineId, key, action, fields }, retries: 1, timeout: action === 'login' || action === 'confirm' ? 20000 : 5000,
    }), error);
    const { status, domainId, context, pending, reason, waitUntil } = data;
    if (status === 'rejected' || status === 'error') {
        if (typeof reason !== 'string' || !/^[a-z0-9_]{1,96}$/.test(reason)) throw new VigilProtocolError(error);
        return { status, reason };
    }
    if (action === 'redeem') {
        if (status !== 'ready' || typeof domainId !== 'string' || !domainId || domainId.length > 64
            || typeof context !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(context) || typeof pending !== 'boolean') {
            throw new VigilProtocolError(error);
        }
        return { status, domainId, context, pending };
    }
    if (status === 'too_early' && typeof waitUntil === 'string' && Number.isFinite(Date.parse(waitUntil))
        && Array.isArray(data.upcoming) && data.upcoming.length) {
        const upcoming = data.upcoming.map((item) => {
            const row = bridgeRecord(item, error);
            if (typeof row.title !== 'string' || typeof row.waitUntil !== 'string'
                || !Number.isFinite(Date.parse(row.waitUntil))) throw new VigilProtocolError(error);
            return { title: row.title, waitUntil: row.waitUntil };
        });
        return { status, waitUntil, upcoming };
    }
    if (status === 'ready' || status === 'opening' || status === 'pending_approval' || status === 'pending_switch'
        || status === 'takeover_required') return { status };
    throw new VigilProtocolError(error);
}

export interface ConfirmedControl {
    controlVersion: number;
    paused: boolean;
    roundNo: number | null;
    closeReason: string | null;
    baseDeadlineAt: string | null;
    effectiveDeadlineAt: string | null;
    seatLabel: string | null;
}

const CONTROL_KEYS = [
    'controlVersion', 'paused', 'roundNo', 'closeReason', 'baseDeadlineAt', 'effectiveDeadlineAt', 'seatLabel',
] as const;

function parseControlSnapshot(value: unknown, error: string): ConfirmedControl {
    const { controlVersion, paused, roundNo, closeReason, baseDeadlineAt, effectiveDeadlineAt, seatLabel } = exactBridgeRecord(value, CONTROL_KEYS, error);
    const time = (v: unknown): v is string | null => v === null
        || (typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v);
    if (typeof controlVersion !== 'number' || !Number.isSafeInteger(controlVersion) || controlVersion < 0 || typeof paused !== 'boolean'
        || (roundNo !== null && (typeof roundNo !== 'number' || !Number.isSafeInteger(roundNo) || roundNo <= 0))
        || (closeReason !== null && typeof closeReason !== 'string')
        || (seatLabel !== null && typeof seatLabel !== 'string') || !time(baseDeadlineAt) || !time(effectiveDeadlineAt)) {
        throw new VigilProtocolError(error);
    }
    return {
        controlVersion, paused, baseDeadlineAt, effectiveDeadlineAt,
        roundNo: typeof roundNo === 'number' ? roundNo : null,
        closeReason: typeof closeReason === 'string' ? closeReason : null,
        seatLabel: typeof seatLabel === 'string' ? seatLabel : null,
    };
}

export function sameConfirmedControl(prior: ConfirmedControl | undefined, current: ConfirmedControl) {
    return prior !== undefined && CONTROL_KEYS.every((key) => prior[key] === current[key]);
}

function parseBindingVersion(data: Record<string, unknown>, error: string): { bindingEpoch?: number; bindingRevision?: number | null } {
    const { bindingEpoch, bindingRevision } = data;
    if (bindingEpoch === undefined && bindingRevision === undefined) return {};
    if (typeof bindingEpoch !== 'number' || !Number.isSafeInteger(bindingEpoch) || bindingEpoch <= 0
        || (bindingRevision != null && (typeof bindingRevision !== 'number' || !Number.isSafeInteger(bindingRevision) || bindingRevision <= 0))) {
        throw new VigilProtocolError(error);
    }
    return { bindingEpoch, ...(bindingRevision !== undefined ? { bindingRevision: typeof bindingRevision === 'number' ? bindingRevision : null } : {}) };
}

export interface VerifiedVigilSession {
    bindingEpoch?: number;
    bindingRevision?: number | null;
    directedContestId?: string;
    controlSnapshot?: ConfirmedControl;
    valid: true;
    ojUserId: number;
    ojDomainId: string;
    ojContestId: string | null;
    machineId: string;
    clientProtocolVersion: number;
    clientVersion: string;
    isTemporary: boolean;
    scopeOverride: boolean;
    scopeOverrideContestIds?: string[];
}

export type VigilAccessVerification = { valid: false } | VerifiedVigilSession;

export async function verifyAccessTokenWithVigil(sessionId: string, accessToken: string): Promise<VigilAccessVerification> {
    const malformed = 'Vigil token verification response was malformed.';
    const verify = async () => bridgeRecord(await fetchVigilJson(`${baseUrl()}/api/integrations/oj/verify-access-token`, {
        method: 'POST', body: { sessionId, accessToken }, retries: 1,
    }), malformed);
    // Only this explicit pre-activation result guarantees the one-use credential is unconsumed.
    let raw = await verify();
    const started = Date.now();
    for (let retry = 0; retry < 19 && Date.now() - started < 30000; retry++) {
        const delay = Math.min(2000, 100 * 2 ** retry);
        if (raw.valid !== false || raw.reason !== 'activation_pending') break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        raw = await verify();
    }
    const {
        valid, ojUserId, ojContestId = null, ojDomainId = 'system', machineId = '', clientProtocolVersion = 0,
        clientVersion = '', isTemporary = false, scopeOverride = false, scopeOverrideContestIds,
    } = bridgeRecord(raw, malformed);
    if (valid === false) return { valid: false };
    let normalizedContestId: string | null;
    if (ojContestId === null || ojContestId === '') {
        normalizedContestId = null;
    } else if (typeof ojContestId === 'string' && /^[a-f0-9]{24}$/i.test(ojContestId)) {
        normalizedContestId = ojContestId;
    } else {
        throw new VigilProtocolError(malformed);
    }
    const { directedContestId, controlSnapshot } = raw;
    if (directedContestId !== undefined && (!normalizedContestId || directedContestId !== normalizedContestId)) throw new VigilProtocolError(malformed);
    if (controlSnapshot !== undefined && !normalizedContestId) throw new VigilProtocolError(malformed);
    let normalizedOverrideContestIds: string[] | undefined;
    if (scopeOverrideContestIds !== undefined) {
        if (!Array.isArray(scopeOverrideContestIds)) throw new VigilProtocolError(malformed);
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const item of scopeOverrideContestIds) {
            if (typeof item !== 'string' || !/^[a-f0-9]{24}$/i.test(item)) {
                throw new VigilProtocolError(malformed);
            }
            const lower = item.toLowerCase();
            if (!seen.has(lower)) {
                seen.add(lower);
                deduped.push(item);
            }
        }
        normalizedOverrideContestIds = deduped;
    }
    if (
        valid !== true || typeof ojUserId !== 'number' || !Number.isSafeInteger(ojUserId) || ojUserId <= 0
        || typeof ojDomainId !== 'string' || !ojDomainId
        || typeof clientProtocolVersion !== 'number' || !Number.isSafeInteger(clientProtocolVersion) || clientProtocolVersion < 0
        || typeof machineId !== 'string' || typeof clientVersion !== 'string'
        || typeof isTemporary !== 'boolean' || typeof scopeOverride !== 'boolean'
    ) throw new VigilProtocolError(malformed);
    return {
        valid,
        ojUserId,
        ojDomainId,
        ojContestId: normalizedContestId,
        ...parseBindingVersion(raw, malformed),
        ...(typeof directedContestId === 'string' ? { directedContestId } : {}),
        ...(controlSnapshot !== undefined ? { controlSnapshot: parseControlSnapshot(controlSnapshot, malformed) } : {}),
        machineId,
        clientProtocolVersion,
        clientVersion,
        isTemporary,
        scopeOverride,
        ...(normalizedOverrideContestIds !== undefined ? { scopeOverrideContestIds: normalizedOverrideContestIds } : {}),
    };
}

export interface VigilSelectContestPayload {
    sessionId: string;
    ojContestId: string;
    ojUserId: number;
    domainId: string;
    machineId: string;
    takeoverSessionId?: string | null;
}

export interface VigilSelectStatusQuery {
    requestId: string;
    sessionId: string;
}

export type VigilSelectTeamRole = 'captain' | 'member' | 'individual' | 'none';

export type VigilSelectContestResult =
    | {
        status: 'bound';
        bindingEpoch?: number;
        bindingRevision?: number | null;
        sessionId: string;
        ojContestId: string;
        teamRole: VigilSelectTeamRole | null;
        teamCapabilities: VigilTeamCapabilities | null;
        participationMode?: 'individual' | 'team';
        teamId?: string | null;
        teamRevision?: number | null;
        scopeOverride?: boolean;
        message?: string | null;
    }
    | {
        status: 'pending_approval';
        requestId: string;
        ojContestId?: string | null;
        message?: string | null;
    }
    | {
        status: 'takeover_required';
        takeoverSessionId: string;
        previousMachineId: string | null;
        reason?: string | null;
        ojContestId?: string | null;
        message?: string | null;
    }
    | {
        status: 'rejected';
        reason: string;
        message?: string | null;
        requestId?: string | null;
        waitUntil?: string | null;
        ojContestId?: string | null;
        httpStatus?: number;
    };

export interface VigilUnbindContestPayload {
    sessionId: string;
    ojDomainId: string;
    expectedContestId: string;
    ojUserId: number;
    remainingContestIds?: string[];
    allowEmptyRemaining?: boolean;
}

export type VigilUnbindContestResult =
    | {
        status: 'unbound';
        bindingEpoch?: number;
        bindingRevision?: number | null;
        sessionId: string;
        previousContestId?: string | null;
        message?: string | null;
    }
    | {
        status: 'rejected';
        reason: string;
        message?: string | null;
        sessionId?: string | null;
        httpStatus?: number;
    };

const VIGIL_TEAM_CAPABILITY_KEYS = [
    'canBrowseProblems',
    'canViewTeamRecords',
    'canEditCode',
    'canRun',
    'canSubmit',
    'canUseVirtualPrint',
    'canMinimize',
] as const;

function parseOptionalNullableText(value: unknown, malformed: string): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== 'string') throw new VigilProtocolError(malformed);
    return value || null;
}

function parseOptionalContestHexId(value: unknown, malformed: string): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/i.test(value)) throw new VigilProtocolError(malformed);
    return value;
}

function parseOptionalTeamCapabilities(value: unknown, malformed: string): VigilTeamCapabilities | null {
    if (value === undefined || value === null) return null;
    const rec = bridgeRecord(value, malformed);
    const keys = Object.keys(rec);
    if (keys.length === 0) return null;
    if (keys.length !== VIGIL_TEAM_CAPABILITY_KEYS.length) throw new VigilProtocolError(malformed);
    for (const key of VIGIL_TEAM_CAPABILITY_KEYS) {
        if (typeof rec[key] !== 'boolean') throw new VigilProtocolError(malformed);
    }
    return {
        canBrowseProblems: rec.canBrowseProblems as boolean,
        canViewTeamRecords: rec.canViewTeamRecords as boolean,
        canEditCode: rec.canEditCode as boolean,
        canRun: rec.canRun as boolean,
        canSubmit: rec.canSubmit as boolean,
        canUseVirtualPrint: rec.canUseVirtualPrint as boolean,
        canMinimize: rec.canMinimize as boolean,
    };
}

function parseVigilSelectContestResult(
    raw: unknown,
    expected: {
        expectedSessionId?: string;
        expectedContestId?: string;
        expectedRequestId?: string;
    } = {},
): VigilSelectContestResult {
    const malformed = 'Vigil contest selection response was malformed.';
    const rec = bridgeRecord(raw, malformed);
    const status = bridgeString(rec.status, malformed);
    if (status === 'bound') {
        const sessionId = bridgeString(rec.sessionId, malformed)!;
        const ojContestId = bridgeString(rec.ojContestId, malformed)!;
        if (!/^[a-f0-9]{24}$/i.test(ojContestId)) throw new VigilProtocolError(malformed);
        if (expected.expectedSessionId && sessionId !== expected.expectedSessionId) {
            throw new VigilProtocolError('Vigil contest selection session identity mismatch.');
        }
        if (expected.expectedContestId && ojContestId !== expected.expectedContestId) {
            throw new VigilProtocolError('Vigil contest selection contest identity mismatch.');
        }
        let teamRole: VigilSelectTeamRole | null = null;
        if (rec.teamRole !== undefined && rec.teamRole !== null && rec.teamRole !== '') {
            if (
                rec.teamRole !== 'captain'
                && rec.teamRole !== 'member'
                && rec.teamRole !== 'individual'
                && rec.teamRole !== 'none'
            ) {
                throw new VigilProtocolError(malformed);
            }
            teamRole = rec.teamRole;
        }
        const teamCapabilities = parseOptionalTeamCapabilities(rec.teamCapabilities, malformed);
        const result: Extract<VigilSelectContestResult, { status: 'bound' }> = {
            status: 'bound',
            ...parseBindingVersion(rec, malformed),
            sessionId,
            ojContestId,
            teamRole,
            teamCapabilities,
        };
        if (rec.participationMode !== undefined) {
            if (rec.participationMode !== 'individual' && rec.participationMode !== 'team') {
                throw new VigilProtocolError(malformed);
            }
            result.participationMode = rec.participationMode;
        }
        const teamId = parseOptionalContestHexId(rec.teamId, malformed);
        if (teamId !== undefined) result.teamId = teamId;
        if (rec.teamRevision !== undefined) {
            if (rec.teamRevision === null) {
                result.teamRevision = null;
            } else {
                const rev = bridgeInteger(rec.teamRevision, malformed)!;
                if (rev < 1) throw new VigilProtocolError(malformed);
                result.teamRevision = rev;
            }
        }
        if (rec.scopeOverride !== undefined) {
            if (typeof rec.scopeOverride !== 'boolean') throw new VigilProtocolError(malformed);
            result.scopeOverride = rec.scopeOverride;
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        if (message !== undefined) result.message = message;
        return result;
    }
    if (status === 'pending_switch' || status === 'pending_approval') {
        const transition = status === 'pending_switch';
        const requestId = bridgeString(transition ? rec.operationId : rec.requestId, malformed)!;
        if (transition && (!BIND_OPERATION.test(requestId) || rec.sessionId !== expected.expectedSessionId || !rec.ojContestId)) {
            throw new VigilProtocolError(malformed);
        }
        if (!transition && requestId.startsWith('bind_')) throw new VigilProtocolError(malformed);
        if (expected.expectedRequestId && requestId !== expected.expectedRequestId) {
            throw new VigilProtocolError('Vigil contest selection request identity mismatch.');
        }
        const ojContestId = parseOptionalContestHexId(rec.ojContestId, malformed);
        if (expected.expectedContestId && ojContestId && ojContestId !== expected.expectedContestId) {
            throw new VigilProtocolError('Vigil contest selection contest identity mismatch.');
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        return {
            status: 'pending_approval',
            requestId,
            ...(ojContestId !== undefined ? { ojContestId } : {}),
            ...(message !== undefined ? { message } : {}),
        };
    }
    if (status === 'takeover_required') {
        const takeoverSessionId = bridgeString(rec.takeoverSessionId, malformed)!;
        const previousMachineId = parseOptionalNullableText(rec.previousMachineId, malformed) ?? null;
        const reason = parseOptionalNullableText(rec.reason, malformed);
        const ojContestId = parseOptionalContestHexId(rec.ojContestId, malformed);
        if (expected.expectedContestId && ojContestId && ojContestId !== expected.expectedContestId) {
            throw new VigilProtocolError('Vigil contest selection contest identity mismatch.');
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        return {
            status: 'takeover_required',
            takeoverSessionId,
            previousMachineId,
            ...(reason !== undefined ? { reason } : {}),
            ...(ojContestId !== undefined ? { ojContestId } : {}),
            ...(message !== undefined ? { message } : {}),
        };
    }
    if (status === 'rejected') {
        const reason = bridgeString(rec.reason, malformed)!;
        const requestId = parseOptionalNullableText(rec.requestId, malformed);
        if (expected.expectedRequestId && requestId && requestId !== expected.expectedRequestId) {
            throw new VigilProtocolError('Vigil contest selection request identity mismatch.');
        }
        const ojContestId = parseOptionalContestHexId(rec.ojContestId, malformed);
        if (expected.expectedContestId && ojContestId && ojContestId !== expected.expectedContestId) {
            throw new VigilProtocolError('Vigil contest selection contest identity mismatch.');
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        const waitUntil = parseOptionalNullableText(rec.waitUntil, malformed);
        return {
            status: 'rejected',
            reason,
            ...(message !== undefined ? { message } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
            ...(waitUntil !== undefined ? { waitUntil } : {}),
            ...(ojContestId !== undefined ? { ojContestId } : {}),
        };
    }
    throw new VigilProtocolError(malformed);
}

function parseVigilUnbindContestResult(
    raw: unknown,
    expected: {
        expectedSessionId: string;
        expectedContestId: string;
    },
): VigilUnbindContestResult {
    const malformed = 'Vigil contest unbind response was malformed.';
    const rec = bridgeRecord(raw, malformed);
    const status = bridgeString(rec.status, malformed);
    if (status === 'unbound') {
        const sessionId = bridgeString(rec.sessionId, malformed)!;
        if (sessionId !== expected.expectedSessionId) {
            throw new VigilProtocolError('Vigil contest unbind session identity mismatch.');
        }
        const previousContestId = parseOptionalContestHexId(rec.previousContestId, malformed);
        if (previousContestId && previousContestId !== expected.expectedContestId) {
            throw new VigilProtocolError('Vigil contest unbind contest identity mismatch.');
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        return {
            status: 'unbound',
            ...parseBindingVersion(rec, malformed),
            sessionId,
            ...(previousContestId !== undefined ? { previousContestId } : {}),
            ...(message !== undefined ? { message } : {}),
        };
    }
    if (status === 'rejected') {
        const reason = bridgeString(rec.reason, malformed)!;
        const sessionId = parseOptionalNullableText(rec.sessionId, malformed);
        if (sessionId && sessionId !== expected.expectedSessionId) {
            throw new VigilProtocolError('Vigil contest unbind session identity mismatch.');
        }
        const message = parseOptionalNullableText(rec.message, malformed);
        return {
            status: 'rejected',
            reason,
            ...(message !== undefined ? { message } : {}),
            ...(sessionId !== undefined ? { sessionId } : {}),
        };
    }
    throw new VigilProtocolError(malformed);
}

function rejectedFromVigilClientHttpError(error: unknown): {
    status: 'rejected';
    reason: string;
    message?: string | null;
    httpStatus: number;
} | null {
    if (!(error instanceof VigilHttpError)) return null;
    if (error.status < 400 || error.status >= 500 || !error.detailReason) return null;
    return {
        status: 'rejected',
        reason: error.detailReason,
        ...(error.detailMessage ? { message: error.detailMessage } : {}),
        httpStatus: error.status,
    };
}

export async function selectContestOnVigil(payload: VigilSelectContestPayload): Promise<VigilSelectContestResult> {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    const domainId = typeof payload.domainId === 'string' ? payload.domainId.trim() : '';
    const machineId = typeof payload.machineId === 'string' ? payload.machineId.trim() : '';
    if (
        !sessionId
        || !/^[a-f0-9]{24}$/i.test(payload.ojContestId)
        || !Number.isSafeInteger(payload.ojUserId)
        || payload.ojUserId <= 0
        || !domainId
        || !machineId
        || (
            payload.takeoverSessionId !== undefined
            && payload.takeoverSessionId !== null
            && (typeof payload.takeoverSessionId !== 'string' || !payload.takeoverSessionId.trim())
        )
    ) {
        throw new TypeError('Invalid Vigil contest selection payload.');
    }
    let raw: unknown;
    try {
        raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/select-contest`, {
            method: 'POST',
            body: {
                sessionId,
                ojContestId: payload.ojContestId,
                ojUserId: payload.ojUserId,
                domainId,
                machineId,
                ...(payload.takeoverSessionId ? { takeoverSessionId: payload.takeoverSessionId.trim() } : {}),
            },
            retries: 1,
            timeout: 15_000,
        });
    } catch (error) {
        const rejected = rejectedFromVigilClientHttpError(error);
        if (rejected) return rejected;
        throw error;
    }
    return parseVigilSelectContestResult(raw, {
        expectedSessionId: sessionId,
        expectedContestId: payload.ojContestId,
    });
}

const BIND_OPERATION = /^bind_[a-f0-9]{32}$/;

async function observeTransition(sessionId: string, operationId: string) {
    if (!BIND_OPERATION.test(operationId)) throw new VigilProtocolError('Invalid Vigil transition id.');
    return await fetchVigilJson(`${baseUrl()}/api/integrations/oj/transition-status`, {
        method: 'POST', body: { sessionId, operationId }, retries: 1, timeout: 10_000,
    });
}

export async function getSelectStatusOnVigil(query: VigilSelectStatusQuery): Promise<VigilSelectContestResult> {
    const requestId = typeof query.requestId === 'string' ? query.requestId.trim() : '';
    const sessionId = typeof query.sessionId === 'string' ? query.sessionId.trim() : '';
    if (!requestId || !sessionId) {
        throw new TypeError('Invalid Vigil contest selection status query.');
    }
    const params = new URLSearchParams({
        requestId,
        sessionId,
    });
    let raw: unknown;
    try {
        raw = requestId.startsWith('bind_') ? await observeTransition(sessionId, requestId)
            : await fetchVigilJson(`${baseUrl()}/api/integrations/oj/select-status?${params.toString()}`, {
            retries: 1,
            timeout: 10_000,
        });
    } catch (error) {
        const rejected = rejectedFromVigilClientHttpError(error);
        if (rejected) return { ...rejected, requestId };
        throw error;
    }
    return parseVigilSelectContestResult(raw, {
        expectedSessionId: sessionId,
        expectedRequestId: requestId,
    });
}

export async function unbindContestOnVigil(payload: VigilUnbindContestPayload): Promise<VigilUnbindContestResult> {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    const ojDomainId = typeof payload.ojDomainId === 'string' ? payload.ojDomainId.trim() : '';
    let remainingContestIds: string[] | undefined;
    if (payload.remainingContestIds !== undefined) {
        if (!Array.isArray(payload.remainingContestIds)) {
            throw new TypeError('Invalid Vigil contest unbind payload.');
        }
        const deduped: string[] = [];
        const seen = new Set<string>();
        for (const item of payload.remainingContestIds) {
            if (typeof item !== 'string' || !/^[a-f0-9]{24}$/i.test(item)) {
                throw new TypeError('Invalid Vigil contest unbind payload.');
            }
            const lower = item.toLowerCase();
            if (!seen.has(lower)) {
                seen.add(lower);
                deduped.push(item);
            }
        }
        remainingContestIds = deduped;
    }
    if (payload.allowEmptyRemaining !== undefined && typeof payload.allowEmptyRemaining !== 'boolean') {
        throw new TypeError('Invalid Vigil contest unbind payload.');
    }
    if (
        !sessionId
        || !ojDomainId
        || !/^[a-f0-9]{24}$/i.test(payload.expectedContestId)
        || !Number.isSafeInteger(payload.ojUserId)
        || payload.ojUserId <= 0
    ) {
        throw new TypeError('Invalid Vigil contest unbind payload.');
    }
    let raw: unknown;
    try {
        raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/unbind-contest`, {
            method: 'POST',
            body: {
                sessionId,
                ojDomainId,
                expectedContestId: payload.expectedContestId,
                ojUserId: payload.ojUserId,
                ...(remainingContestIds !== undefined ? { remainingContestIds } : {}),
                ...(payload.allowEmptyRemaining !== undefined ? { allowEmptyRemaining: payload.allowEmptyRemaining } : {}),
            },
            retries: 1,
            timeout: 15_000,
        });
    } catch (error) {
        const rejected = rejectedFromVigilClientHttpError(error);
        if (rejected) return { ...rejected, sessionId };
        throw error;
    }
    let operationId: string | undefined;
    for (const delay of [150, 350, 800, 1500, 0]) {
        const rec = bridgeRecord(raw, 'Invalid Vigil unbind response.');
        if (rec.status !== 'pending_switch') break;
        if (rec.sessionId !== sessionId || typeof rec.operationId !== 'string' || !BIND_OPERATION.test(rec.operationId)
            || (operationId && rec.operationId !== operationId) || (rec.ojContestId != null && rec.ojContestId !== '')) {
            throw new VigilProtocolError('Vigil unbind transition mismatch.');
        }
        if (!delay) return { status: 'rejected', reason: 'pending_switch', sessionId };
        operationId = rec.operationId;
        await new Promise((resolve) => setTimeout(resolve, delay));
        raw = await observeTransition(sessionId, operationId);
    }
    return parseVigilUnbindContestResult(raw, {
        expectedSessionId: sessionId,
        expectedContestId: payload.expectedContestId,
    });
}

export async function preflightExamPreloginOnVigil(subjects: ExamPreloginEndpointSubject[]): Promise<ExamPreloginEndpointReadiness[]> {
    const endpointIds = subjects.map((subject) => subject.endpointId);
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/prelogin/preflight`, {
        method: 'POST',
        body: { items: subjects },
        timeout: 15_000,
        retries: 1,
    });
    const payload = preflightBridgeRecord(raw, ['items', 'ready'], 'Vigil prelogin preflight was malformed.');
    if (typeof payload.ready !== 'boolean' || !Array.isArray(payload.items) || payload.items.length !== endpointIds.length) {
        throw new VigilProtocolError('Vigil prelogin preflight was malformed.');
    }
    const items = payload.items.map((value) => {
        const item = preflightBridgeRecord(
            value,
            [
                'activeSessionId',
                'capabilities',
                'compatible',
                'endpointId',
                'online',
                'protocolVersion',
                'reason',
                'resumableSessionId',
                'serviceVersion',
            ],
            'Vigil prelogin preflight item was malformed.',
        );
        if (
            typeof item.online !== 'boolean' ||
            (item.compatible !== null && typeof item.compatible !== 'boolean') ||
            !Array.isArray(item.capabilities)
        ) {
            throw new VigilProtocolError('Vigil prelogin preflight item was malformed.');
        }
        bridgeString(item.reason, 'Vigil prelogin preflight item was malformed.');
        return {
            endpointId: bridgeString(item.endpointId, 'Vigil prelogin preflight item was malformed.')!,
            online: item.online,
            compatible: item.compatible as boolean | null,
            serviceVersion: bridgeString(item.serviceVersion, 'Vigil prelogin preflight item was malformed.', true),
            protocolVersion: bridgeInteger(item.protocolVersion, 'Vigil prelogin preflight item was malformed.', true),
            capabilities: item.capabilities.map(parseEndpointCapability),
            activeSessionId: bridgeString(item.activeSessionId, 'Vigil prelogin preflight item was malformed.', true),
            resumableSessionId: bridgeString(item.resumableSessionId, 'Vigil prelogin preflight item was malformed.', true),
        } satisfies ExamPreloginEndpointReadiness;
    });
    if (new Set(items.map((item) => item.endpointId)).size !== items.length || items.some((item) => !endpointIds.includes(item.endpointId))) {
        throw new VigilProtocolError('Vigil prelogin preflight did not match the requested endpoints.');
    }
    return items;
}

function parseVigilExamPreloginProjectionItem(value: unknown): ExamPreloginProjectionItem {
    const item = exactBridgeRecord(
        value,
        ['commandId', 'endpointId', 'failureReason', 'stage', 'status', 'ticketId'],
        'Vigil prelogin projection item was malformed.',
    );
    const ticketId = bridgeString(item.ticketId, 'Vigil prelogin projection item was malformed.')!;
    const status = bridgeString(item.status, 'Vigil prelogin projection item was malformed.')!;
    const stage = bridgeString(item.stage, 'Vigil prelogin projection item was malformed.')!;
    if (
        !/^[a-f0-9]{24}$/.test(ticketId) ||
        !['applied', 'expired', 'failed', 'offline', 'queued', 'rejected', 'sent'].includes(status) ||
        !['dispatch', 'launch', 'page_ready', 'process_ready', 'redeemed'].includes(stage)
    ) {
        throw new VigilProtocolError('Vigil prelogin projection item was malformed.');
    }
    return {
        ticketId,
        endpointId: bridgeString(item.endpointId, 'Vigil prelogin projection item was malformed.')!,
        commandId: bridgeString(item.commandId, 'Vigil prelogin projection item was malformed.', true),
        status: status as ExamPreloginProjectionItem['status'],
        stage: stage as ExamPreloginProjectionItem['stage'],
        failureReason: bridgeString(item.failureReason, 'Vigil prelogin projection item was malformed.', true),
    };
}

export function parseVigilExamPreloginProjection(value: unknown): ExamPreloginProjection {
    const projection = exactBridgeRecord(
        value,
        ['batchId', 'dispatchStatus', 'items', 'projectionRevision', 'requestId', 'summary'],
        'Vigil prelogin projection was malformed.',
    );
    const requestId = bridgeString(projection.requestId, 'Vigil prelogin projection was malformed.')!;
    const batchId = bridgeString(projection.batchId, 'Vigil prelogin projection was malformed.')!;
    const dispatchStatus = bridgeString(projection.dispatchStatus, 'Vigil prelogin projection was malformed.')!;
    const projectionRevision = bridgeInteger(projection.projectionRevision, 'Vigil prelogin projection was malformed.')!;
    if (
        !/^[a-f0-9]{24}$/.test(batchId) ||
        (dispatchStatus !== 'complete' && dispatchStatus !== 'dispatching') ||
        projectionRevision < 1 ||
        !Array.isArray(projection.items) ||
        !projection.summary ||
        typeof projection.summary !== 'object' ||
        Array.isArray(projection.summary)
    ) {
        throw new VigilProtocolError('Vigil prelogin projection was malformed.');
    }
    const summary: Record<string, number> = {};
    for (const [status, count] of Object.entries(projection.summary)) {
        if (!/^[a-z][a-z_]{0,31}$/.test(status) || !Number.isSafeInteger(count) || Number(count) < 0) {
            throw new VigilProtocolError('Vigil prelogin projection was malformed.');
        }
        summary[status] = Number(count);
    }
    const items = projection.items.map(parseVigilExamPreloginProjectionItem);
    if (
        new Set(items.map((item) => item.ticketId)).size !== items.length ||
        new Set(items.map((item) => item.endpointId)).size !== items.length ||
        Object.values(summary).reduce((total, count) => total + count, 0) !== items.length
    ) {
        throw new VigilProtocolError('Vigil prelogin projection was malformed.');
    }
    return {
        requestId,
        batchId,
        dispatchStatus,
        projectionRevision,
        summary,
        items,
    };
}

export async function dispatchExamPreloginOnVigil(payload: ExamPreloginDispatchPayload): Promise<ExamPreloginProjection> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/prelogin/dispatch`, {
        method: 'POST',
        body: payload,
        retries: 1,
        timeout: 30_000,
    });
    const projection = parseVigilExamPreloginProjection(raw);
    const expectedItems = new Map(payload.items.map((item) => [item.ticketId, item.endpointId]));
    if (
        projection.requestId !== payload.requestId ||
        projection.batchId !== payload.batchId ||
        projection.items.length !== payload.items.length ||
        projection.items.some((item) => expectedItems.get(item.ticketId) !== item.endpointId)
    ) {
        throw new VigilProtocolError('Vigil prelogin projection did not match the request.');
    }
    return projection;
}

export async function retryExamPreloginOnVigil(payload: ExamPreloginRetryPayload): Promise<ExamPreloginProjection> {
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/prelogin/retry`, {
        method: 'POST',
        body: payload,
        retries: 1,
        timeout: 30_000,
    });
    const projection = parseVigilExamPreloginProjection(raw);
    if (
        projection.requestId !== payload.originalRequestId ||
        projection.batchId !== payload.batchId ||
        projection.projectionRevision <= payload.expectedProjectionRevision ||
        payload.ticketIds.some((ticketId) => !projection.items.some((item) => item.ticketId === ticketId && item.commandId !== null))
    ) {
        throw new VigilProtocolError('Vigil prelogin retry projection did not match the request.');
    }
    return projection;
}

export interface VigilPersonalDeadlineSyncPayload {
    domainId: string;
    contestId: string;
    ojUserId: number;
    operationId?: string;
    action?: string;
    expectedSessionId?: string | null;
    effectiveDeadlineAt: string | null;
    baseDeadlineAt?: string | null;
    paused?: boolean;
    controlVersion: number;
    roundNo?: number | null;
    closeReason?: string | null;
    seatLabel?: string | null;
    finishRevocation?: import('../model/exam-control').FinishRevocation;
    clearStudentFinished?: boolean;
    actorUid?: number | null;
}

export type VigilPersonalDeadlineDeliveryState =
    | 'session_updated'
    | 'no_active_session_cached'
    | 'stale_ignored';

export interface VigilPersonalDeadlineSyncResponse {
    ok: true;
    synced: boolean;
    sessionId: string | null;
    machineId: string | null;
    controlVersion: number;
    appliedPersonalEndAt: string | null;
    clientConfirmed: false;
    deliveryState: VigilPersonalDeadlineDeliveryState;
}

export interface ExamControlVigilSyncInput {
    domainId: string;
    contestId: string;
    ojUserId: number;
    vigilEnabled: boolean;
    operationId?: string;
    action?: string;
    expectedSessionId?: string | null;
    effectiveDeadlineAt: Date | string | null;
    baseDeadlineAt?: Date | string | null;
    paused?: boolean;
    controlVersion: number;
    roundNo?: number | null;
    closeReason?: string | null;
    seatLabel?: string | null;
    finishRevocation?: import('../model/exam-control').FinishRevocation;
    clearStudentFinished?: boolean;
    actorUid?: number | null;
}

export interface ExamControlVigilSyncOutcome {
    cacheInvalidated: boolean;
    cacheGeneration: number;
    vigilRequired: boolean;
    ok: boolean;
    stage: 'not_required' | 'synced' | 'session_mismatch' | 'vigil_sync_failed';
    syncStatus: 'not_required' | 'synced' | 'pending' | 'failed';
    expectedControlVersion: number;
    sessionId: string | null;
    machineId: string | null;
    clientConfirmed: false;
    deliveryState: VigilPersonalDeadlineDeliveryState | null;
    failure?: VigilBridgeFailure;
    conflictDetail?: string | null;
}

function toIsoDateOrNull(value: Date | string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new TypeError('Invalid Date passed to Vigil personal deadline sync.');
        return value.toISOString();
    }
    const trimmed = String(value).trim();
    if (!trimmed) return null;
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) throw new TypeError('Invalid ISO date string passed to Vigil personal deadline sync.');
    return parsed.toISOString();
}

export async function syncStudentPersonalDeadlineOnVigil(
    payload: VigilPersonalDeadlineSyncPayload,
): Promise<VigilPersonalDeadlineSyncResponse> {
    if (!payload.domainId || !payload.contestId || !Number.isSafeInteger(payload.ojUserId) || payload.ojUserId <= 0) {
        throw new TypeError('Invalid personal deadline sync identity.');
    }
    if (!Number.isSafeInteger(payload.controlVersion) || payload.controlVersion < 0) {
        throw new TypeError('controlVersion must be a nonnegative safe integer.');
    }
    const raw = await fetchVigilJson(`${baseUrl()}/api/integrations/oj/exam-sessions/personal-deadline`, {
        method: 'POST',
        body: payload,
        retries: 1,
        timeout: 10_000,
    });
    const malformed = 'Vigil personal deadline sync response was malformed.';
    const rec = bridgeRecord(raw, malformed);
    const {
        ok,
        synced,
        sessionId,
        machineId,
        controlVersion,
        appliedPersonalEndAt,
        clientConfirmed,
        deliveryState,
    } = rec;
    const parsedSessionId = typeof sessionId === 'string' ? sessionId : (sessionId === null ? null : undefined);
    const parsedMachineId = typeof machineId === 'string' ? machineId : (machineId === null ? null : undefined);
    const parsedAppliedPersonalEndAt = typeof appliedPersonalEndAt === 'string'
        ? appliedPersonalEndAt
        : (appliedPersonalEndAt === null ? null : undefined);
    if (
        ok !== true
        || typeof synced !== 'boolean'
        || parsedSessionId === undefined
        || parsedMachineId === undefined
        || typeof controlVersion !== 'number'
        || !Number.isSafeInteger(controlVersion)
        || controlVersion < 0
        || parsedAppliedPersonalEndAt === undefined
        || clientConfirmed !== false
        || (
            deliveryState !== 'session_updated'
            && deliveryState !== 'no_active_session_cached'
            && deliveryState !== 'stale_ignored'
        )
    ) {
        throw new VigilProtocolError(malformed);
    }
    return {
        ok: true,
        synced,
        sessionId: parsedSessionId,
        machineId: parsedMachineId,
        controlVersion,
        appliedPersonalEndAt: parsedAppliedPersonalEndAt,
        clientConfirmed: false,
        deliveryState,
    };
}

/**
 * Post-commit helper for single-student exam control changes (extend, reduce,
 * pause, resume, reopen, undo_hand_in):
 *   1. Immediately invalidates the exact `(domainId, ojUserId)` ordinary-browser
 *      lockout cache and advances generation so concurrent stale reads cannot
 *      repopulate outdated decisions (Q6 / X14).
 *   2. When `vigilEnabled`, pushes authoritative personal deadline / control
 *      version to Vigil Server without claiming client confirmation (`clientConfirmed: false`).
 *   3. Returns traceable sync status / error stage / expectedControlVersion instead
 *      of swallowing errors silently.
 */
export async function syncExamControlChangeWithVigil(
    input: ExamControlVigilSyncInput,
): Promise<ExamControlVigilSyncOutcome> {
    const guard = (globalThis as {
        Hydro?: {
            model?: {
                vigilguard?: {
                    invalidateLockoutCache?: (domainId?: string, uid?: number) => void;
                    getLockoutCacheGeneration?: () => number;
                };
            };
        };
    }).Hydro?.model?.vigilguard;
    let cacheInvalidated = false;
    if (typeof guard?.invalidateLockoutCache === 'function') {
        guard.invalidateLockoutCache(input.domainId, input.ojUserId);
        cacheInvalidated = true;
    }
    const cacheGeneration = typeof guard?.getLockoutCacheGeneration === 'function'
        ? guard.getLockoutCacheGeneration()
        : 0;

    if (!input.vigilEnabled) {
        return {
            cacheInvalidated,
            cacheGeneration,
            vigilRequired: false,
            ok: true,
            stage: 'not_required',
            syncStatus: 'not_required',
            expectedControlVersion: input.controlVersion,
            sessionId: null,
            machineId: null,
            clientConfirmed: false,
            deliveryState: null,
        };
    }

    const payload: VigilPersonalDeadlineSyncPayload = {
        domainId: input.domainId,
        contestId: input.contestId,
        ojUserId: input.ojUserId,
        ...(input.operationId ? { operationId: input.operationId } : {}),
        ...(input.action ? { action: input.action } : {}),
        ...(input.expectedSessionId !== undefined ? { expectedSessionId: input.expectedSessionId } : {}),
        effectiveDeadlineAt: toIsoDateOrNull(input.effectiveDeadlineAt),
        ...(input.baseDeadlineAt !== undefined ? { baseDeadlineAt: toIsoDateOrNull(input.baseDeadlineAt) } : {}),
        paused: Boolean(input.paused),
        controlVersion: input.controlVersion,
        ...(input.roundNo !== undefined ? { roundNo: input.roundNo } : {}),
        ...(input.closeReason !== undefined ? { closeReason: input.closeReason } : {}),
        ...(input.seatLabel !== undefined ? { seatLabel: input.seatLabel } : {}),
        ...(input.finishRevocation && { finishRevocation: input.finishRevocation }),
        clearStudentFinished: Boolean(input.clearStudentFinished),
        ...(input.actorUid !== undefined ? { actorUid: input.actorUid } : {}),
    };

    try {
        const res = await syncStudentPersonalDeadlineOnVigil(payload);
        logger.info(
            'exam control synced to vigil domain=%s contest=%s uid=%d ver=%d session=%s state=%s',
            input.domainId,
            input.contestId,
            input.ojUserId,
            res.controlVersion,
            res.sessionId || '-',
            res.deliveryState,
        );
        return {
            cacheInvalidated,
            cacheGeneration,
            vigilRequired: true,
            ok: true,
            stage: 'synced',
            syncStatus: 'synced',
            expectedControlVersion: input.controlVersion,
            sessionId: res.sessionId,
            machineId: res.machineId,
            clientConfirmed: false,
            deliveryState: res.deliveryState,
        };
    } catch (error) {
        const failure = classifyVigilBridgeFailure(error);
        const conflictDetail = error instanceof VigilHttpError ? (error.detail ?? null) : null;
        const isSessionMismatch = failure.httpStatus === 409;
        const stage = isSessionMismatch ? 'session_mismatch' : 'vigil_sync_failed';
        const syncStatus = isSessionMismatch
            ? 'failed'
            : (failure.deliveryUnknown ? 'pending' : 'failed');
        logger.warn(
            'exam control sync to vigil failed domain=%s contest=%s uid=%d ver=%d stage=%s reason=%s status=%s detail=%s',
            input.domainId,
            input.contestId,
            input.ojUserId,
            input.controlVersion,
            stage,
            failure.reason,
            String(failure.httpStatus ?? '-'),
            conflictDetail ?? '-',
        );
        return {
            cacheInvalidated,
            cacheGeneration,
            vigilRequired: true,
            ok: false,
            stage,
            syncStatus,
            expectedControlVersion: input.controlVersion,
            sessionId: null,
            machineId: null,
            clientConfirmed: false,
            deliveryState: null,
            failure,
            conflictDetail,
        };
    }
}
