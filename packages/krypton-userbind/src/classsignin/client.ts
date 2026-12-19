import { createHash, X509Certificate } from 'node:crypto';
import https from 'node:https';
import type { ClassSigninConfig } from '../types';
import {
    assertByteLimit,
    ClassSigninProtocolError,
    DEFAULT_CHANGE_LIMIT,
    MAX_RESPONSE_BYTES,
    parseExactJson,
    parseFeedPage,
    parseManifest,
    parseOjGroupPushResponse,
    parseSnapshotPage,
    parseSyncErrorResponse,
    SCHEMA_VERSION,
    type ClassSigninFeedPage,
    type ClassSigninOjGroupPushRequest,
    type ClassSigninOjGroupPushResponse,
    type ClassSigninSnapshotManifest,
    type ClassSigninSnapshotPageRef,
    type ParsedSnapshotPage,
    type SyncErrorCode,
} from './protocol';

export interface HttpResponsePayload {
    status: number;
    body: string;
}

export type HttpTransport = (input: {
    url: string;
    method: 'GET' | 'PUT';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    tlsSpkiSha256?: string;
}) => Promise<HttpResponsePayload>;

export interface ClassSigninClientOptions {
    baseUrl: string;
    pullToken: string;
    pushToken?: string;
    tlsSpkiSha256?: string;
    timeoutMs?: number;
    transport?: HttpTransport;
}

export class ClassSigninClientError extends Error {
    readonly code: SyncErrorCode;
    readonly httpStatus: number;
    readonly retryable: boolean;

    constructor(code: SyncErrorCode, httpStatus: number, message: string, retryable = false) {
        super(message);
        this.name = 'ClassSigninClientError';
        this.code = code;
        this.httpStatus = httpStatus;
        this.retryable = retryable;
    }
}

function normalizeSpkiDigest(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return trimmed.toLowerCase();
    // Support base64-encoded SHA-256 SPKI pin (e.g. from openssl)
    const stripped = trimmed.startsWith('sha256/') ? trimmed.slice('sha256/'.length) : trimmed;
    const buf = Buffer.from(stripped, 'base64');
    if (buf.length === 32) return buf.toString('hex');
    return trimmed.toLowerCase();
}

function spkiSha256OfRawDer(derCert: Buffer): string {
    const cert = new X509Certificate(derCert);
    const spkiDer = cert.publicKey.export({ type: 'spki', format: 'der' });
    return createHash('sha256').update(spkiDer).digest('hex');
}

async function defaultTransport(input: {
    url: string;
    method: 'GET' | 'PUT';
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    tlsSpkiSha256?: string;
}): Promise<HttpResponsePayload> {
    const parsedUrl = new URL(input.url);
    const expectedPin = normalizeSpkiDigest(input.tlsSpkiSha256 || '');

    if (expectedPin && parsedUrl.protocol === 'https:') {
        return await httpsPinnedRequest(parsedUrl, input, expectedPin);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);
    try {
        const res = await fetch(input.url, {
            method: input.method,
            headers: input.headers,
            body: input.body,
            signal: controller.signal,
            redirect: 'error',
        });
        const text = await res.text();
        assertByteLimit(text, MAX_RESPONSE_BYTES);
        return { status: res.status, body: text };
    } catch (err) {
        if (err instanceof ClassSigninProtocolError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        throw new ClassSigninClientError('upstream_unavailable', 0, `Request failed: ${msg}`, true);
    } finally {
        clearTimeout(timer);
    }
}

function httpsPinnedRequest(
    parsedUrl: URL,
    input: {
        method: 'GET' | 'PUT';
        headers: Record<string, string>;
        body?: string;
        timeoutMs: number;
    },
    expectedPin: string,
): Promise<HttpResponsePayload> {
    return new Promise((resolve, reject) => {
        let settled = false;
        let req: ReturnType<typeof https.request> | null = null;
        let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = (destroyReq: boolean) => {
            if (deadlineTimer !== null) {
                clearTimeout(deadlineTimer);
                deadlineTimer = null;
            }
            if (destroyReq && req && !req.destroyed) {
                req.destroy();
            }
        };

        const finishResolve = (payload: HttpResponsePayload) => {
            if (settled) return;
            settled = true;
            cleanup(false);
            resolve(payload);
        };

        const finishReject = (err: unknown) => {
            if (settled) return;
            settled = true;
            cleanup(true);
            if (err instanceof ClassSigninClientError || err instanceof ClassSigninProtocolError) {
                reject(err);
                return;
            }
            const message = err instanceof Error ? err.message : String(err);
            reject(new ClassSigninClientError('upstream_unavailable', 0, `TLS/HTTP error: ${message}`, true));
        };

        req = https.request(
            parsedUrl,
            {
                method: input.method,
                headers: input.headers,
                timeout: input.timeoutMs,
                agent: false,
            },
            (res) => {
                const chunks: Buffer[] = [];
                let totalBytes = 0;
                res.on('data', (chunk: Buffer) => {
                    if (settled) return;
                    totalBytes += chunk.length;
                    if (totalBytes > MAX_RESPONSE_BYTES) {
                        finishReject(new ClassSigninProtocolError('upstream_unavailable', 'response_too_large', false));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    if (res.complete === false) {
                        finishReject(new ClassSigninClientError('upstream_unavailable', 0, 'Response ended before completion', true));
                        return;
                    }
                    finishResolve({
                        status: res.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString('utf8'),
                    });
                });
                res.on('error', (err) => {
                    finishReject(err);
                });
                res.on('aborted', () => {
                    finishReject(new ClassSigninClientError('upstream_unavailable', 0, 'Response aborted prematurely', true));
                });
                res.on('close', () => {
                    if (!res.complete) {
                        finishReject(new ClassSigninClientError('upstream_unavailable', 0, 'Response closed before completion', true));
                    }
                });
            },
        );

        deadlineTimer = setTimeout(() => {
            finishReject(new ClassSigninClientError('upstream_unavailable', 0, 'Request timed out', true));
        }, input.timeoutMs);

        req.on('socket', (socket) => {
            socket.on('secureConnect', () => {
                try {
                    const peer = (
                        socket as { getPeerCertificate?: (detailed?: boolean) => { raw?: Buffer; pubkey?: Buffer } }
                    ).getPeerCertificate?.(true);
                    const actualPin = peer?.raw
                        ? spkiSha256OfRawDer(peer.raw)
                        : peer?.pubkey
                          ? createHash('sha256').update(peer.pubkey).digest('hex')
                          : null;
                    if (!actualPin) {
                        finishReject(new ClassSigninClientError('unauthorized', 0, 'TLS peer certificate missing', false));
                        return;
                    }
                    if (actualPin !== expectedPin) {
                        finishReject(new ClassSigninClientError('unauthorized', 0, 'TLS SPKI pin mismatch', false));
                    }
                } catch (err) {
                    finishReject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
        req.on('timeout', () => {
            finishReject(new ClassSigninClientError('upstream_unavailable', 0, 'Request timed out', true));
        });
        req.on('error', (err) => {
            finishReject(err);
        });
        try {
            if (input.body !== undefined) req.write(input.body);
            req.end();
        } catch (err) {
            finishReject(err);
        }
    });
}

function mapHttpFailure(status: number, body: string): ClassSigninClientError {
    try {
        const parsed = JSON.parse(body) as unknown;
        const syncErr = parseSyncErrorResponse(parsed);
        if (syncErr) {
            return new ClassSigninClientError(syncErr.code, status, `${syncErr.code} (HTTP ${status})`, syncErr.retryable);
        }
    } catch {
        // Ignore invalid error body JSON
    }
    if (status === 401) return new ClassSigninClientError('unauthorized', status, 'HTTP 401 unauthorized', false);
    if (status === 403) return new ClassSigninClientError('scope_mismatch', status, 'HTTP 403 forbidden', false);
    if (status === 409) return new ClassSigninClientError('source_generation_changed', status, 'HTTP 409 conflict', false);
    if (status === 410) return new ClassSigninClientError('snapshot_expired', status, 'HTTP 410 snapshot expired', true);
    if (status === 400) return new ClassSigninClientError('invalid_cursor', status, 'HTTP 400 bad request', false);
    return new ClassSigninClientError('upstream_unavailable', status, `HTTP ${status}`, status >= 500 || status === 429);
}

export class ClassSigninClient {
    private readonly baseUrl: string;
    private readonly pullToken: string;
    private readonly pushToken: string;
    private readonly tlsSpkiSha256: string;
    private readonly timeoutMs: number;
    private readonly transport: HttpTransport;

    constructor(options: ClassSigninClientOptions) {
        this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
        this.pullToken = options.pullToken;
        this.pushToken = options.pushToken || '';
        this.tlsSpkiSha256 = options.tlsSpkiSha256 || '';
        this.timeoutMs = options.timeoutMs ?? 10_000;
        this.transport = options.transport ?? defaultTransport;
    }

    static fromConfig(config: ClassSigninConfig, transport?: HttpTransport): ClassSigninClient {
        return new ClassSigninClient({
            baseUrl: config.baseUrl,
            pullToken: config.pullToken,
            pushToken: config.pushToken,
            tlsSpkiSha256: config.tlsSpkiSha256,
            transport,
        });
    }

    private assertPullReady(): void {
        if (!this.baseUrl || !this.pullToken) {
            throw new ClassSigninClientError('upstream_unavailable', 0, 'ClassSignin baseUrl or pullToken is not configured', false);
        }
    }

    private assertPushReady(): void {
        if (!this.baseUrl || !this.pushToken) {
            throw new ClassSigninClientError('upstream_unavailable', 0, 'ClassSignin baseUrl or pushToken is not configured', false);
        }
    }

    async getSnapshotManifest(): Promise<ClassSigninSnapshotManifest> {
        this.assertPullReady();
        const url = `${this.baseUrl}/api/integration/v1/snapshot?schemaVersion=${SCHEMA_VERSION}`;
        const res = await this.transport({
            url,
            method: 'GET',
            headers: {
                authorization: `Bearer ${this.pullToken}`,
                accept: 'application/json',
            },
            timeoutMs: this.timeoutMs,
            tlsSpkiSha256: this.tlsSpkiSha256,
        });
        if (res.status < 200 || res.status >= 300) throw mapHttpFailure(res.status, res.body);
        const parsed = parseExactJson(res.body);
        return parseManifest(parsed);
    }

    async getSnapshotPage(snapshotId: string, pageRef: ClassSigninSnapshotPageRef): Promise<ParsedSnapshotPage> {
        this.assertPullReady();
        const url = `${this.baseUrl}/api/integration/v1/snapshots/${encodeURIComponent(snapshotId)}/pages/${pageRef.index}?schemaVersion=${SCHEMA_VERSION}`;
        const res = await this.transport({
            url,
            method: 'GET',
            headers: {
                authorization: `Bearer ${this.pullToken}`,
                accept: 'application/json',
            },
            timeoutMs: this.timeoutMs,
            tlsSpkiSha256: this.tlsSpkiSha256,
        });
        if (res.status < 200 || res.status >= 300) throw mapHttpFailure(res.status, res.body);
        return parseSnapshotPage(res.body, pageRef);
    }

    async getChanges(cursor: string, limit = DEFAULT_CHANGE_LIMIT): Promise<ClassSigninFeedPage> {
        this.assertPullReady();
        const qs = new URLSearchParams({
            schemaVersion: String(SCHEMA_VERSION),
            cursor,
            limit: String(limit),
        });
        const url = `${this.baseUrl}/api/integration/v1/changes?${qs.toString()}`;
        const res = await this.transport({
            url,
            method: 'GET',
            headers: {
                authorization: `Bearer ${this.pullToken}`,
                accept: 'application/json',
            },
            timeoutMs: this.timeoutMs,
            tlsSpkiSha256: this.tlsSpkiSha256,
        });
        if (res.status < 200 || res.status >= 300) throw mapHttpFailure(res.status, res.body);
        const parsed = parseExactJson(res.body);
        return parseFeedPage(parsed);
    }

    async pushOjGroup(
        externalGroupId: string,
        payload: ClassSigninOjGroupPushRequest,
    ): Promise<ClassSigninOjGroupPushResponse> {
        this.assertPushReady();
        const url = `${this.baseUrl}/api/integration/v1/oj-groups/${encodeURIComponent(externalGroupId)}`;
        const body = JSON.stringify(payload);
        const res = await this.transport({
            url,
            method: 'PUT',
            headers: {
                authorization: `Bearer ${this.pushToken}`,
                'content-type': 'application/json; charset=utf-8',
                accept: 'application/json',
            },
            body,
            timeoutMs: this.timeoutMs,
            tlsSpkiSha256: this.tlsSpkiSha256,
        });
        if (res.status < 200 || res.status >= 300) throw mapHttpFailure(res.status, res.body);
        const parsed = parseExactJson(res.body);
        return parseOjGroupPushResponse(parsed);
    }
}
