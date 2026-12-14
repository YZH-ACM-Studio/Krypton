import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExamPreloginDispatchPayload } from '../src/model/exam-prelogin';

const Module = require('module');
(global as unknown as { Hydro: { model: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= { model: {}, module: {} };

function request(): ExamPreloginDispatchPayload {
    return {
        schemaVersion: 1,
        requestId: 'prelogin_request_1',
        idempotencyKey: 'exam-prelogin:64b200000000000000000001',
        batchId: '64b200000000000000000001',
        domainId: 'system',
        eventId: '64b200000000000000000002',
        eventRevision: 3,
        assignment: { assignmentId: '64b200000000000000000003', revision: 2, fingerprint: 'a'.repeat(64) },
        publicationRevision: 1,
        items: [
            {
                ticketId: '64b200000000000000000004',
                ticketDigest: 'b'.repeat(64),
                uid: 42,
                endpointId: 'ep_one',
                workspace: { kind: 'contest', contestId: '64b200000000000000000005', path: '/exam-mode/64b200000000000000000005' },
                expiresAt: '2026-08-12T01:05:00.000Z',
            },
        ],
    };
}

function projection() {
    return {
        requestId: 'prelogin_request_1',
        batchId: '64b200000000000000000001',
        dispatchStatus: 'complete',
        projectionRevision: 1,
        summary: { queued: 1 },
        items: [
            {
                ticketId: '64b200000000000000000004',
                endpointId: 'ep_one',
                commandId: 'prelogin_command_1',
                status: 'queued',
                stage: 'dispatch',
                failureReason: null,
            },
        ],
    };
}

async function withBridge<T>(fetcher: typeof fetch, run: (bridge: typeof import('../src/service/vigil-bridge')) => Promise<T>): Promise<T> {
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const originalLoad = Module._load;
    const originalFetch = global.fetch;
    Module._load = function load(moduleRequest: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === bridgePath && moduleRequest === '../model/system') {
            return {
                __esModule: true,
                default: { get: (key: string) => (key === 'vigil.baseUrl' ? 'https://vigil.example.edu/' : 'oj-service-token') },
            };
        }
        return originalLoad.call(this, moduleRequest, parent, isMain);
    };
    global.fetch = fetcher;
    try {
        delete require.cache[bridgePath];
        return await run(require(bridgePath));
    } finally {
        Module._load = originalLoad;
        global.fetch = originalFetch;
        delete require.cache[bridgePath];
    }
}

test('prelogin preflight accepts only the exact requested endpoint and capability contract', async () => {
    await withBridge(
        async () =>
            new Response(
                JSON.stringify({
                    ready: true,
                    items: [
                        {
                            endpointId: 'ep_one',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                            activeSessionId: null,
                            resumableSessionId: null,
                            reason: 'ready',
                        },
                    ],
                }),
                { status: 200 },
            ),
        async (bridge) => {
            const result = await bridge.preflightExamPreloginOnVigil([{ endpointId: 'ep_one', uid: 42, contestId: '64b200000000000000000005' }]);
            assert.equal(result[0].endpointId, 'ep_one');
            assert.equal(result[0].capabilities[0].name, 'exam.prelogin');
        },
    );
});

test('prelogin retry preflight preserves and verifies the exact ticket-session context', async () => {
    const retry = { batchId: '64b200000000000000000001', ticketId: '64b200000000000000000004' };
    await withBridge(
        async (_input, init) => {
            assert.deepEqual(JSON.parse(String(init?.body)), {
                items: [{ endpointId: 'ep_one', uid: 42, contestId: '64b200000000000000000005', retry }],
            });
            return new Response(
                JSON.stringify({
                    ready: true,
                    items: [
                        {
                            endpointId: 'ep_one',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                            activeSessionId: 'session_exact',
                            resumableSessionId: 'session_exact',
                            reason: 'ready',
                        },
                    ],
                }),
                { status: 200 },
            );
        },
        async (bridge) => {
            const result = await bridge.preflightExamPreloginOnVigil([
                { endpointId: 'ep_one', uid: 42, contestId: '64b200000000000000000005', retry },
            ]);
            assert.equal(result[0].resumableSessionId, 'session_exact');
        },
    );
});

test('prelogin dispatch performs a single POST per call (retries=1), supports explicit idempotent recovery, and rejects projection identity drift', async () => {
    let calls = 0;
    const bodies: string[] = [];
    await withBridge(
        async (_input, init) => {
            calls += 1;
            bodies.push(String(init?.body));
            if (calls === 1) return new Response('bad gateway', { status: 502 });
            return new Response(JSON.stringify(projection()), { status: 200 });
        },
        async (bridge) => {
            let firstError: unknown;
            try {
                await bridge.dispatchExamPreloginOnVigil(request());
            } catch (error) {
                firstError = error;
            }
            assert.equal(calls, 1);
            assert.deepEqual(bridge.classifyVigilBridgeFailure(firstError), {
                deliveryUnknown: true,
                reason: 'vigil_delivery_unknown',
                errorName: 'VigilHttpError',
                httpStatus: 502,
            });
            const recovered = await bridge.dispatchExamPreloginOnVigil(request());
            assert.equal(recovered.items[0].commandId, 'prelogin_command_1');
            assert.equal(calls, 2);
            assert.equal(bodies[0], bodies[1]);
        },
    );

    const drift = projection();
    drift.items[0].endpointId = 'ep_other';
    await withBridge(
        async () => new Response(JSON.stringify(drift), { status: 200 }),
        async (bridge) => {
            await assert.rejects(bridge.dispatchExamPreloginOnVigil(request()), /malformed|match/i);
        },
    );
});

test('prelogin retry performs a single POST on 502 (retries=1)', async () => {
    let calls = 0;
    await withBridge(
        async () => {
            calls += 1;
            return new Response('bad gateway', { status: 502 });
        },
        async (bridge) => {
            await assert.rejects(
                bridge.retryExamPreloginOnVigil({
                    schemaVersion: 1,
                    requestId: 'prelogin_retry_1',
                    idempotencyKey: 'exam-prelogin-retry:64b200000000000000000001:prelogin_retry_1',
                    batchId: '64b200000000000000000001',
                    originalRequestId: 'prelogin_request_1',
                    expectedProjectionRevision: 1,
                    ticketIds: ['64b200000000000000000004'],
                    tickets: [
                        {
                            ticketId: '64b200000000000000000004',
                            ticketDigest: 'b'.repeat(64),
                            expiresAt: '2026-08-12T01:05:00.000Z',
                            resumeSessionId: null,
                        },
                    ],
                }),
                /502/,
            );
            assert.equal(calls, 1);
        },
    );
});

test('prelogin projection rejects unknown fields and secret-shaped payloads', async () => {
    const malformed = projection() as ReturnType<typeof projection> & { ticket?: string };
    malformed.ticket = 'KPT1.must-not-cross';
    await withBridge(
        async () => new Response(JSON.stringify(malformed), { status: 200 }),
        async (bridge) => {
            assert.throws(() => bridge.parseVigilExamPreloginProjection(malformed), /malformed/i);
        },
    );
});

test('monitoring preflight sends only the server-derived endpoint set and projects client-safe warnings', async () => {
    await withBridge(
        async (input, init) => {
            assert.equal(String(input), 'https://vigil.example.edu/api/integrations/oj/monitoring/preflight');
            assert.deepEqual(JSON.parse(String(init?.body)), { endpointIds: ['ep_one'] });
            return new Response(
                JSON.stringify({
                    ready: true,
                    items: [
                        {
                            endpointId: 'ep_one',
                            ready: true,
                            reason: 'ready',
                            credentialStatus: 'active',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.5.0',
                            protocolVersion: 2,
                            capabilities: [
                                {
                                    name: 'exam.monitoring',
                                    version: 1,
                                    commands: ['start_monitoring', 'stop_monitoring', 'get_monitoring_status'],
                                },
                            ],
                            monitoringState: { state: 'active', privateRawEvidence: 'must-not-cross' },
                            warnings: [
                                {
                                    kind: 'usb_storage_detected',
                                    storage: { deviceCategory: 'removable_storage', identifierDigest: `sha256_${'1'.repeat(64)}` },
                                },
                                { kind: 'detector_failed', detector: 'process', reason: 'process_snapshot_failed_5' },
                                { kind: 'detector_degraded', detector: 'process', reason: 'process_path_partial_query_failed' },
                                { kind: 'detector_failed', detector: 'foreground', reason: 'foreground_interactive_session_required' },
                            ],
                        },
                    ],
                }),
                { status: 200 },
            );
        },
        async (bridge) => {
            const result = await bridge.preflightExamMonitoringOnVigil(['ep_one']);
            assert.deepEqual(result[0].warnings, [
                { kind: 'usb_storage_detected', detector: null, reason: null },
                { kind: 'detector_failed', detector: 'process', reason: 'process_snapshot_failed_5' },
            ]);
            assert.doesNotMatch(JSON.stringify(result), /privateRawEvidence|identifierDigest/);
        },
    );
});

test('monitoring preflight rejects endpoint identity drift and malformed warning envelopes', async () => {
    const response = (endpointId: string, warnings: unknown[]) => ({
        ready: true,
        items: [
            {
                endpointId,
                ready: true,
                reason: 'ready',
                credentialStatus: 'active',
                online: true,
                compatible: true,
                serviceVersion: '0.5.0',
                protocolVersion: 2,
                capabilities: [
                    {
                        name: 'exam.monitoring',
                        version: 1,
                        commands: ['start_monitoring', 'stop_monitoring', 'get_monitoring_status'],
                    },
                ],
                monitoringState: { state: 'active' },
                warnings,
            },
        ],
    });
    await withBridge(
        async () => new Response(JSON.stringify(response('ep_other', [])), { status: 200 }),
        async (bridge) => assert.rejects(bridge.preflightExamMonitoringOnVigil(['ep_one']), /match|malformed/i),
    );
    await withBridge(
        async () => new Response(JSON.stringify(response('ep_one', [{ kind: 'monitoring_failed', reason: 'failed', extra: true }])), { status: 200 }),
        async (bridge) => assert.rejects(bridge.preflightExamMonitoringOnVigil(['ep_one']), /malformed/i),
    );
});

test('monitoring and prelogin preflight accept extra commands, protocolVersion >= 2, and benign additive fields while failing closed on sensitive keys', async () => {
    await withBridge(
        async () =>
            new Response(
                JSON.stringify({
                    ready: true,
                    serverVersion: '0.9.0',
                    items: [
                        {
                            endpointId: 'ep_one',
                            ready: true,
                            reason: 'ready',
                            credentialStatus: 'active',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.8.5',
                            protocolVersion: 3,
                            hostname: 'lab-pc-01',
                            capabilities: [
                                {
                                    name: 'exam.monitoring',
                                    version: 1,
                                    commands: ['start_monitoring', 'stop_monitoring', 'get_monitoring_status', 'extra_probe'],
                                    extraMeta: 'ok',
                                },
                            ],
                            monitoringState: { state: 'active' },
                            warnings: [],
                        },
                    ],
                }),
                { status: 200 },
            ),
        async (bridge) => {
            const items = await bridge.preflightExamMonitoringOnVigil(['ep_one']);
            assert.equal(items[0].ready, true);
            assert.equal(items[0].protocolVersion, 3);
            assert.equal('hostname' in items[0], false);
            assert.equal('extraMeta' in items[0].capabilities[0], false);
        },
    );

    await withBridge(
        async () =>
            new Response(
                JSON.stringify({
                    ready: true,
                    items: [
                        {
                            endpointId: 'ep_one',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.8.5',
                            protocolVersion: 3,
                            hostname: 'lab-pc-01',
                            capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin', 'extra_cmd'] }],
                            activeSessionId: null,
                            resumableSessionId: null,
                            reason: 'ready',
                        },
                    ],
                }),
                { status: 200 },
            ),
        async (bridge) => {
            const items = await bridge.preflightExamPreloginOnVigil([{ endpointId: 'ep_one', uid: 42, contestId: '64b200000000000000000005' }]);
            assert.equal(items[0].protocolVersion, 3);
            assert.equal('hostname' in items[0], false);
        },
    );

    const sensitivePayloads = [
        {
            ready: true,
            dashboardToken: 'leaked',
            items: [
                {
                    endpointId: 'ep_one',
                    online: true,
                    compatible: true,
                    serviceVersion: '0.8.5',
                    protocolVersion: 2,
                    capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                    activeSessionId: null,
                    resumableSessionId: null,
                    reason: 'ready',
                },
            ],
        },
        {
            ready: true,
            items: [
                {
                    endpointId: 'ep_one',
                    online: true,
                    compatible: true,
                    serviceVersion: '0.8.5',
                    protocolVersion: 2,
                    meta: { accessToken: 'leaked-nested' },
                    capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                    activeSessionId: null,
                    resumableSessionId: null,
                    reason: 'ready',
                },
            ],
        },
        {
            ready: true,
            items: [
                {
                    endpointId: 'ep_one',
                    online: true,
                    compatible: true,
                    serviceVersion: '0.8.5',
                    protocolVersion: 2,
                    ticket: 'KPT1.leaked',
                    capabilities: [{ name: 'exam.prelogin', version: 1, commands: ['launch_prelogin'] }],
                    activeSessionId: null,
                    resumableSessionId: null,
                    reason: 'ready',
                },
            ],
        },
    ];
    for (const bad of sensitivePayloads) {
        await withBridge(
            async () => new Response(JSON.stringify(bad), { status: 200 }),
            async (bridge) => {
                await assert.rejects(
                    bridge.preflightExamPreloginOnVigil([{ endpointId: 'ep_one', uid: 42, contestId: '64b200000000000000000005' }]),
                    /malformed/i,
                );
            },
        );
    }

    await withBridge(
        async () =>
            new Response(
                JSON.stringify({
                    ready: true,
                    items: [
                        {
                            endpointId: 'ep_one',
                            ready: true,
                            reason: 'ready',
                            credentialStatus: 'active',
                            online: true,
                            compatible: true,
                            serviceVersion: '0.8.5',
                            protocolVersion: 2,
                            clientSecret: 'must-fail-closed',
                            capabilities: [
                                { name: 'exam.monitoring', version: 1, commands: ['start_monitoring', 'stop_monitoring', 'get_monitoring_status'] },
                            ],
                            monitoringState: { state: 'active' },
                            warnings: [],
                        },
                    ],
                }),
                { status: 200 },
            ),
        async (bridge) => {
            await assert.rejects(bridge.preflightExamMonitoringOnVigil(['ep_one']), /malformed/i);
        },
    );
});

test('vigil-bridge no longer exports dead generateOneShotToken', async () => {
    await withBridge(
        async () => new Response('{}', { status: 200 }),
        async (bridge) => {
            assert.equal('generateOneShotToken' in bridge, false);
        },
    );
});
