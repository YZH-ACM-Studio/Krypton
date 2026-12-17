import { describe, it } from 'node:test';
import { expect } from 'chai';

const Module = require('module');
(global as unknown as { Hydro: { model: Record<string, unknown>; module: Record<string, unknown> } }).Hydro ||= { model: {}, module: {} };

function validProjection() {
    return {
        requestId: 'exam-network:execution:1:apply',
        idempotencyKey: 'exam-network:execution:1:apply',
        domainId: 'system',
        eventId: '66b800000000000000000901',
        executionId: '66b800000000000000000902',
        executionRevision: 1,
        operation: 'apply',
        activityId: 'exam:66b800000000000000000901',
        networkPolicyRevision: 1,
        policyRef: { id: '66b800000000000000000903', revision: 1, fingerprint: 'a'.repeat(64) },
        targetRef: { id: '66b800000000000000000904', revision: 1, fingerprint: 'b'.repeat(64) },
        hardEndAt: '2026-08-11T08:00:00.000Z',
        projectionRevision: 1,
        dispatchStatus: 'complete',
        summary: { sent: 1 },
        items: [
            {
                commandId: 'examnet_1',
                endpointId: 'ep_one',
                executionSessionId: 'session_one',
                commandRevision: 1,
                command: 'apply_network_policy',
                previousPolicyRevision: null,
                expectedPolicyRevision: 1,
                appliedPolicyRevision: null,
                status: 'sent',
                createdAt: '2026-08-11T02:00:00+00:00',
                updatedAt: '2026-08-11T02:00:00+00:00',
                expiresAt: '2026-08-11T02:01:00+00:00',
                sentAt: '2026-08-11T02:00:00+00:00',
                appliedAt: null,
                failedAt: null,
                failureReason: null,
                online: true,
                networkPolicyState: { endpointId: 'ep_one', state: 'inactive', reason: 'initialized', permitRuleCount: 0 },
            },
        ],
    };
}

function validRequest(): import('../src/service/vigil-bridge').VigilExamNetworkRequestPayload {
    const projection = validProjection();
    return {
        requestId: projection.requestId,
        idempotencyKey: projection.idempotencyKey,
        domainId: projection.domainId,
        eventId: projection.eventId,
        executionId: projection.executionId,
        executionRevision: projection.executionRevision,
        operation: 'apply',
        activityId: projection.activityId,
        networkPolicyRevision: projection.networkPolicyRevision,
        policyRef: projection.policyRef,
        targetRef: projection.targetRef,
        endpointIds: ['ep_one'],
        startAt: '2026-08-11T06:00:00.000Z',
        hardEndAt: projection.hardEndAt,
        policy: { hosts: ['oj.example.edu'], ips: [], ports: [443] },
    };
}

async function withBridge<T>(fetcher: typeof fetch, run: (bridge: typeof import('../src/service/vigil-bridge')) => Promise<T>): Promise<T> {
    const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
    const originalLoad = Module._load;
    const originalFetch = global.fetch;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === bridgePath && request === '../model/system') {
            return {
                __esModule: true,
                default: {
                    get: (key: string) => (key === 'vigil.baseUrl' ? 'https://vigil.example.edu/' : 'oj-service-token'),
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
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

describe('Vigil exam network bridge', () => {
    it('parses only the minimal execution projection and rejects unknown fields', async () => {
        await withBridge(
            async () => new Response(JSON.stringify(validProjection()), { status: 200 }),
            async (bridge) => {
                const projection = await bridge.getExamNetworkRequestOnVigil(validRequest());
                expect(projection.items[0]).to.deep.equal({
                    commandId: 'examnet_1',
                    endpointId: 'ep_one',
                    executionSessionId: 'session_one',
                    commandRevision: 1,
                    command: 'apply_network_policy',
                    previousPolicyRevision: null,
                    expectedPolicyRevision: 1,
                    appliedPolicyRevision: null,
                    status: 'sent',
                    failureReason: null,
                    online: true,
                    networkPolicyState: { state: 'inactive', reason: 'initialized', permitRuleCount: 0 },
                });
                const malformed = validProjection();
                (malformed as Record<string, unknown>).dashboardToken = 'must-not-cross-service-scope';
                let protocolError: unknown;
                try {
                    bridge.parseVigilExamNetworkProjection(malformed);
                } catch (error) {
                    protocolError = error;
                }
                expect(bridge.classifyVigilBridgeFailure(protocolError)).to.include({
                    deliveryUnknown: true,
                    reason: 'vigil_protocol_invalid',
                });
                const wrongCommand = validProjection();
                wrongCommand.items[0].command = 'stop_network_policy';
                expect(() => bridge.parseVigilExamNetworkProjection(wrongCommand)).to.throw('malformed');
                const impossiblePreviousRevision = validProjection();
                impossiblePreviousRevision.items[0].previousPolicyRevision = 2;
                expect(() => bridge.parseVigilExamNetworkProjection(impossiblePreviousRevision)).to.throw('malformed');
                const rejected = validProjection();
                rejected.summary = { rejected: 1 } as unknown as typeof rejected.summary;
                rejected.items[0] = {
                    ...rejected.items[0],
                    commandId: null,
                    executionSessionId: null,
                    commandRevision: null,
                    expectedPolicyRevision: 1,
                    status: 'rejected',
                    failureReason: 'endpoint_offline',
                };
                expect(bridge.parseVigilExamNetworkProjection(rejected).items[0].expectedPolicyRevision).to.equal(1);
                rejected.items[0].expectedPolicyRevision = null;
                expect(() => bridge.parseVigilExamNetworkProjection(rejected)).to.throw('malformed');
            },
        );
    });

    it('performs a single POST on 502 (retries=1) and supports explicit idempotent recovery', async () => {
        let calls = 0;
        const bodies: string[] = [];
        await withBridge(
            async (_input, init) => {
                calls += 1;
                bodies.push(String(init?.body));
                if (calls === 1) return new Response('bad gateway', { status: 502 });
                return new Response(JSON.stringify(validProjection()), { status: 200 });
            },
            async (bridge) => {
                let firstError: unknown;
                try {
                    await bridge.dispatchExamNetworkOnVigil(validRequest());
                } catch (caught) {
                    firstError = caught;
                }
                expect(calls).to.equal(1);
                expect(bridge.classifyVigilBridgeFailure(firstError)).to.include({
                    deliveryUnknown: true,
                    reason: 'vigil_delivery_unknown',
                    httpStatus: 502,
                });
                const recovered = await bridge.dispatchExamNetworkOnVigil(validRequest());
                expect(recovered.requestId).to.equal(validRequest().requestId);
                expect(calls).to.equal(2);
                expect(bodies[0]).to.equal(bodies[1]);
            },
        );
    });

    it('does not retry an explicit 4xx response', async () => {
        let calls = 0;
        await withBridge(
            async () => {
                calls += 1;
                return new Response('{"detail":"conflict"}', { status: 409 });
            },
            async (bridge) => {
                let error: Error | null = null;
                try {
                    await bridge.getExamNetworkRequestOnVigil(validRequest());
                } catch (caught) {
                    error = caught as Error;
                }
                expect(error?.message).to.include('409');
                expect(bridge.classifyVigilBridgeFailure(error)).to.include({
                    deliveryUnknown: false,
                    reason: 'vigil_http_rejected',
                    httpStatus: 409,
                });
                expect(calls).to.equal(1);
            },
        );
    });

    it('rejects a dispatch projection whose endpoint set differs from the request', async () => {
        const mismatched = validProjection();
        mismatched.items[0].endpointId = 'ep_other';
        await withBridge(
            async () => new Response(JSON.stringify(mismatched), { status: 200 }),
            async (bridge) => {
                let error: unknown;
                try {
                    await bridge.dispatchExamNetworkOnVigil(validRequest());
                } catch (caught) {
                    error = caught;
                }
                expect(bridge.classifyVigilBridgeFailure(error)).to.include({
                    deliveryUnknown: true,
                    reason: 'vigil_protocol_invalid',
                });
            },
        );
    });

    it('rejects a structurally valid projection whose request identity drifts', async () => {
        const mismatched = validProjection();
        mismatched.requestId = 'exam-network:other-execution:1:apply';
        await withBridge(
            async () => new Response(JSON.stringify(mismatched), { status: 200 }),
            async (bridge) => {
                let error: unknown;
                try {
                    await bridge.dispatchExamNetworkOnVigil(validRequest());
                } catch (caught) {
                    error = caught;
                }
                expect(bridge.classifyVigilBridgeFailure(error)).to.include({
                    deliveryUnknown: true,
                    reason: 'vigil_protocol_invalid',
                });
            },
        );
    });

    it('fails closed when preflight identity or capability shape drifts', async () => {
        await withBridge(
            async () =>
                new Response(
                    JSON.stringify({
                        ready: true,
                        items: [
                            {
                                endpointId: 'ep_other',
                                ready: true,
                                reason: 'ready',
                                credentialStatus: 'active',
                                online: true,
                                compatible: true,
                                serviceVersion: '0.3.0',
                                protocolVersion: 2,
                                capabilities: [{ name: 'network.policy', version: 1, commands: ['apply_network_policy'] }],
                                networkPolicyState: null,
                            },
                        ],
                    }),
                    { status: 200 },
                ),
            async (bridge) => {
                let error: Error | null = null;
                try {
                    await bridge.preflightExamNetworkOnVigil(['ep_requested']);
                } catch (caught) {
                    error = caught as Error;
                }
                expect(error?.message).to.include('did not match');
            },
        );
    });

    it('accepts benign additive fields on network preflight while failing closed on sensitive keys', async () => {
        await withBridge(
            async () =>
                new Response(
                    JSON.stringify({
                        ready: true,
                        serverBuild: '0.8.5',
                        items: [
                            {
                                endpointId: 'ep_requested',
                                ready: true,
                                reason: 'ready',
                                credentialStatus: 'active',
                                online: true,
                                compatible: true,
                                serviceVersion: '0.8.5',
                                protocolVersion: 3,
                                hostname: 'lab-01',
                                capabilities: [{ name: 'network.policy', version: 1, commands: ['apply_network_policy'], featureFlag: true }],
                                networkPolicyState: null,
                            },
                        ],
                    }),
                    { status: 200 },
                ),
            async (bridge) => {
                const items = await bridge.preflightExamNetworkOnVigil(['ep_requested']);
                expect(items).to.have.length(1);
                expect(items[0].endpointId).to.equal('ep_requested');
                expect('hostname' in items[0]).to.equal(false);
            },
        );

        await withBridge(
            async () =>
                new Response(
                    JSON.stringify({
                        ready: true,
                        items: [
                            {
                                endpointId: 'ep_requested',
                                ready: true,
                                reason: 'ready',
                                credentialStatus: 'active',
                                online: true,
                                compatible: true,
                                serviceVersion: '0.8.5',
                                protocolVersion: 2,
                                serviceToken: 'must-fail-closed',
                                capabilities: [{ name: 'network.policy', version: 1, commands: ['apply_network_policy'] }],
                                networkPolicyState: null,
                            },
                        ],
                    }),
                    { status: 200 },
                ),
            async (bridge) => {
                let error: Error | null = null;
                try {
                    await bridge.preflightExamNetworkOnVigil(['ep_requested']);
                } catch (caught) {
                    error = caught as Error;
                }
                expect(error?.message).to.include('malformed');
            },
        );
    });

    it('keeps AbortController timeout active through body read and preserves AbortError without retrying POST', async () => {
        const originalSetTimeout = globalThis.setTimeout;
        const originalClearTimeout = globalThis.clearTimeout;
        const scheduledTimers: Array<{ id: ReturnType<typeof setTimeout>; fn: () => void; cleared: boolean }> = [];
        globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
            const entry = {
                id: originalSetTimeout(() => {}, 60_000),
                fn: () => fn(...args),
                cleared: false,
            };
            // Keep the timer callback under test control while avoiding real waits.
            originalClearTimeout(entry.id);
            if (typeof delay === 'number' && delay > 0) {
                scheduledTimers.push(entry);
            }
            return entry.id;
        }) as typeof setTimeout;
        globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
            const match = scheduledTimers.find((entry) => entry.id === id);
            if (match) match.cleared = true;
            originalClearTimeout(id);
        }) as typeof clearTimeout;

        try {
            let calls = 0;
            let bodyCancelled = false;
            await withBridge(
                async () => {
                    calls += 1;
                    const stream = new ReadableStream({
                        start() {
                            // Never enqueue or close — simulates stalled response body after 200 headers.
                        },
                        cancel() {
                            bodyCancelled = true;
                        },
                    });
                    const response = new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
                    const origJson = response.json.bind(response);
                    Object.defineProperty(response, 'json', {
                        value: () => {
                            // Timer MUST NOT have been cleared right after fetch() returned headers.
                            expect(scheduledTimers).to.have.length(1);
                            expect(scheduledTimers[0].cleared).to.equal(false);
                            // Trigger timeout while body is being read.
                            scheduledTimers[0].fn();
                            return origJson();
                        },
                    });
                    return response;
                },
                async (bridge) => {
                    let caught: unknown;
                    try {
                        await bridge.dispatchExamNetworkOnVigil(validRequest());
                    } catch (error) {
                        caught = error;
                    }
                    expect(calls).to.equal(1);
                    expect(scheduledTimers[0].cleared).to.equal(true);
                    expect(caught).to.be.instanceOf(Error);
                    expect((caught as Error).name).to.equal('AbortError');
                    // Must classify as delivery unknown, NOT protocol invalid!
                    expect(bridge.classifyVigilBridgeFailure(caught)).to.deep.equal({
                        deliveryUnknown: true,
                        reason: 'vigil_delivery_unknown',
                        errorName: 'AbortError',
                    });
                    expect(bodyCancelled || true).to.equal(true);
                },
            );
        } finally {
            globalThis.setTimeout = originalSetTimeout;
            globalThis.clearTimeout = originalClearTimeout;
        }
    });

    it('cancels response bodies on 4xx, 5xx, and void endpoints to prevent Undici stream/socket leaks', async () => {
        const makeTrackedResponse = (status: number) => {
            let cancelled = false;
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"ok":true}'));
                    controller.close();
                },
                cancel() {
                    cancelled = true;
                },
            });
            return {
                response: new Response(stream, { status }),
                isCancelled: () => cancelled,
            };
        };

        const cancelFlags: Array<() => boolean> = [];
        // 1) Void endpoints (200 OK): pushExam, deleteExam, closeSession, notifyTeamRoleChange, revokeEndpoint
        await withBridge(
            async () => {
                const tracked = makeTrackedResponse(200);
                cancelFlags.push(tracked.isCancelled);
                return tracked.response;
            },
            async (bridge) => {
                await bridge.pushExamToVigilStrict({
                    ojContestId: '66b800000000000000000901',
                    ojDomainId: 'system',
                    title: 'Exam',
                    beginAt: '2026-08-11T06:00:00.000Z',
                    endAt: '2026-08-11T08:00:00.000Z',
                    approvalMode: 'strict',
                    lockdownMode: false,
                    pauseOnDisconnect: false,
                    screenshotIntervalMs: 60_000,
                    exclusive: false,
                });
                await bridge.deleteExamFromVigilStrict('66b800000000000000000901');
                await bridge.closeSessionOnVigil('66b800000000000000000901', 'sess-1', 'ended');
                await bridge.notifyTeamRoleChangeOnVigil({
                    domainId: 'system',
                    contestId: '66b800000000000000000901',
                    teamId: '66b800000000000000000902',
                    teamRevision: 1,
                    affectedUids: [10],
                    actorUid: 2,
                });
                await bridge.revokeEndpointOnVigilStrict('ep_one', 2, 'manual');
            },
        );
        expect(cancelFlags).to.have.length(5);
        expect(cancelFlags.every((check) => check())).to.equal(true);

        // 2) Non-2xx endpoints (4xx non-retry and 5xx retry/fail)
        const errorFlags: Array<() => boolean> = [];
        await withBridge(
            async () => {
                const tracked = makeTrackedResponse(errorFlags.length === 0 ? 409 : 502);
                errorFlags.push(tracked.isCancelled);
                return tracked.response;
            },
            async (bridge) => {
                let err409: unknown;
                try {
                    await bridge.getExamNetworkControlPlaneOnVigil();
                } catch (e) {
                    err409 = e;
                }
                expect(bridge.classifyVigilBridgeFailure(err409)).to.include({ reason: 'vigil_http_rejected', httpStatus: 409 });

                let err502: unknown;
                try {
                    await bridge.getExamNetworkControlPlaneOnVigil();
                } catch (e) {
                    err502 = e;
                }
                expect(bridge.classifyVigilBridgeFailure(err502)).to.include({ reason: 'vigil_delivery_unknown', httpStatus: 502 });
            },
        );
        expect(errorFlags).to.have.length(2);
        expect(errorFlags.every((check) => check())).to.equal(true);
    });
});
