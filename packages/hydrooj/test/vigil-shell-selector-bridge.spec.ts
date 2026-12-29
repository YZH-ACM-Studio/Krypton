import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { createDraftConfig } from '@hydrooj/common';
import { requirePublishedForStudent } from '../src/lib/set-publication';
import { usesAcmScoring } from '../src/model/contest-participation';

const Module = require('module');
const bridgePath = require.resolve('../src/service/vigil-bridge.ts');
const handlerPath = require.resolve('../src/handler/vigil-integration.ts');
const paperPath = require.resolve('../src/handler/paper.ts');

async function withBridge<T>(
    fetcher: typeof fetch,
    run: (bridge: typeof import('../src/service/vigil-bridge')) => Promise<T>,
): Promise<T> {
    const originalLoad = Module._load;
    const originalFetch = global.fetch;
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (parent?.filename === bridgePath && request === '../model/system') {
            return {
                __esModule: true,
                default: {
                    get: (key: string) => (key === 'vigil.baseUrl' ? 'https://vigil.test/' : 'test-outbound-token'),
                },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    global.fetch = fetcher;
    delete require.cache[bridgePath];
    try {
        const bridge = require(bridgePath) as typeof import('../src/service/vigil-bridge');
        return await run(bridge);
    } finally {
        global.fetch = originalFetch;
        Module._load = originalLoad;
        delete require.cache[bridgePath];
    }
}

describe('vigil-bridge Requirement 2 contracts', () => {
    const cidA = '66f000000000000000000101';
    const cidB = '66f000000000000000000102';
    const teamId = '66f000000000000000000201';
    const captainCaps = {
        canBrowseProblems: true,
        canViewTeamRecords: true,
        canEditCode: true,
        canRun: true,
        canSubmit: true,
        canUseVirtualPrint: true,
        canMinimize: true,
    };

    it('pushExamToVigilStrict always forces exclusive=false while preserving lockdownMode and networkLockdownMode', async () => {
        const sentBodies: Array<Record<string, unknown>> = [];
        await withBridge(
            async (_url, init) => {
                sentBodies.push(JSON.parse(String(init?.body)));
                return new Response(null, { status: 200 });
            },
            async (bridge) => {
                await bridge.pushExamToVigilStrict({
                    ojContestId: cidA,
                    ojDomainId: 'course',
                    title: 'Exam A',
                    beginAt: '2026-10-01T01:00:00.000Z',
                    endAt: '2026-10-01T03:00:00.000Z',
                    approvalMode: 'strict',
                    lockdownMode: true,
                    networkLockdownMode: true,
                    networkLockdownFailurePolicy: 'strict',
                    networkWhitelistHosts: ['oj.example.edu'],
                    networkWhitelistIps: ['10.0.0.1'],
                    networkWhitelistPorts: [443],
                    pauseOnDisconnect: true,
                    screenshotIntervalMs: 30_000,
                    exclusive: true,
                });
                await bridge.pushExamToVigilStrict({
                    ojContestId: cidB,
                    ojDomainId: 'system',
                    title: 'Exam B',
                    beginAt: '2026-10-01T01:00:00.000Z',
                    endAt: '2026-10-01T03:00:00.000Z',
                    approvalMode: 'auto',
                    lockdownMode: false,
                    pauseOnDisconnect: false,
                    screenshotIntervalMs: 60_000,
                });
            },
        );
        expect(sentBodies).to.have.length(2);
        expect(sentBodies[0]).to.include({
            ojContestId: cidA,
            exclusive: false,
            lockdownMode: true,
            networkLockdownMode: true,
            networkLockdownFailurePolicy: 'strict',
        });
        expect(sentBodies[1]).to.include({
            ojContestId: cidB,
            exclusive: false,
            lockdownMode: false,
        });
    });

    it('verifyAccessTokenWithVigil accepts empty, null, omitted, or valid 24-hex ojContestId and rejects malformed values', async () => {
        const baseReply = {
            valid: true,
            ojUserId: 42,
            ojDomainId: 'course',
            machineId: 'm_001',
            clientProtocolVersion: 2,
            clientVersion: '1.2.3',
            isTemporary: false,
            scopeOverride: false,
        };
        let nextPayload: unknown = { ...baseReply, ojContestId: '' };
        await withBridge(
            async () => Response.json(nextPayload),
            async (bridge) => {
                const empty = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_1');
                expect(empty).to.deep.include({ valid: true, ojUserId: 42, ojContestId: null });

                nextPayload = { ...baseReply, ojContestId: null };
                const nil = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_2');
                expect(nil).to.deep.include({ valid: true, ojUserId: 42, ojContestId: null });

                nextPayload = { ...baseReply };
                const omitted = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_3');
                expect(omitted).to.deep.include({ valid: true, ojUserId: 42, ojContestId: null });

                nextPayload = { ...baseReply, ojContestId: cidA };
                const concrete = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_4');
                expect(concrete).to.deep.include({ valid: true, ojUserId: 42, ojContestId: cidA });
                expect(concrete.valid && concrete.scopeOverrideContestIds).to.equal(undefined);

                nextPayload = { ...baseReply, ojContestId: cidB, scopeOverride: false, scopeOverrideContestIds: [cidA, cidB, cidA] };
                const withOverrides = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_4b');
                expect(withOverrides).to.deep.include({
                    valid: true,
                    ojUserId: 42,
                    ojContestId: cidB,
                    scopeOverride: false,
                    scopeOverrideContestIds: [cidA, cidB],
                });

                nextPayload = { ...baseReply, ojContestId: '', scopeOverrideContestIds: [] };
                const withEmptyOverrides = await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_4c');
                expect(withEmptyOverrides).to.deep.include({
                    valid: true,
                    ojContestId: null,
                    scopeOverrideContestIds: [],
                });

                for (const badOverrideList of ['not-array', {}, ['not-hex'], [123]]) {
                    nextPayload = { ...baseReply, ojContestId: cidA, scopeOverrideContestIds: badOverrideList };
                    let caught: unknown;
                    try {
                        await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_bad_override');
                    } catch (err) {
                        caught = err;
                    }
                    expect(bridge.classifyVigilBridgeFailure(caught)).to.include({ reason: 'vigil_protocol_invalid' });
                }

                nextPayload = { valid: false };
                expect(await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_5')).to.deep.equal({ valid: false });

                for (const badContestId of ['not-hex', '   ', '1234', 123, {}]) {
                    nextPayload = { ...baseReply, ojContestId: badContestId };
                    let caught: unknown;
                    try {
                        await bridge.verifyAccessTokenWithVigil('ses_1', 'tok_bad');
                    } catch (err) {
                        caught = err;
                    }
                    expect(bridge.classifyVigilBridgeFailure(caught)).to.include({ reason: 'vigil_protocol_invalid' });
                }
            },
        );
    });

    it('selectContestOnVigil handles 200 states, trims machineId, propagates 4xx structured detail, and preserves 5xx detail', async () => {
        const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
        let responseBody: unknown = {};
        let responseStatus = 200;

        await withBridge(
            async (url, init) => {
                calls.push({
                    url: String(url),
                    method: init?.method,
                    body: init?.body ? JSON.parse(String(init.body)) : undefined,
                });
                return new Response(JSON.stringify(responseBody), {
                    status: responseStatus,
                    headers: { 'content-type': 'application/json' },
                });
            },
            async (bridge) => {
                // 1. bound (individual with empty capabilities object normalized to null + trimmed machineId)
                responseBody = {
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidA,
                    teamRole: 'individual',
                    teamCapabilities: {},
                };
                const individualBound = await bridge.selectContestOnVigil({
                    sessionId: 'ses_1',
                    ojContestId: cidA,
                    ojUserId: 42,
                    domainId: 'course',
                    machineId: '  m_001  ',
                });
                expect(individualBound).to.deep.equal({
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidA,
                    teamRole: 'individual',
                    teamCapabilities: null,
                });
                expect(calls[0]).to.deep.equal({
                    url: 'https://vigil.test/api/integrations/oj/select-contest',
                    method: 'POST',
                    body: {
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    },
                });

                // 2. bound (team with full capabilities + optional fields + takeoverSessionId sent)
                responseBody = {
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidB,
                    teamRole: 'captain',
                    teamCapabilities: captainCaps,
                    participationMode: 'team',
                    teamId,
                    teamRevision: 3,
                    scopeOverride: false,
                };
                const teamBound = await bridge.selectContestOnVigil({
                    sessionId: 'ses_1',
                    ojContestId: cidB,
                    ojUserId: 42,
                    domainId: 'course',
                    machineId: 'm_001',
                    takeoverSessionId: 'ses_old',
                });
                expect(teamBound).to.deep.equal({
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidB,
                    teamRole: 'captain',
                    teamCapabilities: captainCaps,
                    participationMode: 'team',
                    teamId,
                    teamRevision: 3,
                    scopeOverride: false,
                });
                expect(calls[1].body?.takeoverSessionId).to.equal('ses_old');

                // 3. pending_approval
                responseBody = { status: 'pending_approval', requestId: 'app_123', message: '等待监考审批' };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'pending_approval',
                    requestId: 'app_123',
                    message: '等待监考审批',
                });

                // 4. takeover_required
                responseBody = {
                    status: 'takeover_required',
                    reason: 'captain_active_on_other_machine',
                    previousMachineId: 'm_prev',
                    takeoverSessionId: 'ses_prev',
                };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidB,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'takeover_required',
                    reason: 'captain_active_on_other_machine',
                    previousMachineId: 'm_prev',
                    takeoverSessionId: 'ses_prev',
                });

                // 5. HTTP 200 rejected
                responseBody = {
                    status: 'rejected',
                    reason: 'too_early',
                    message: '尚未到入场时间',
                    waitUntil: '2026-10-01T00:30:00.000Z',
                };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    reason: 'too_early',
                    message: '尚未到入场时间',
                    waitUntil: '2026-10-01T00:30:00.000Z',
                });

                // 6. Non-2xx 4xx JSON object detail.{reason, message} and string detail are NOT swallowed as 503
                responseStatus = 426;
                responseBody = { detail: { reason: 'client_protocol_1_requires_2', message: '客户端版本过低' } };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    reason: 'client_protocol_1_requires_2',
                    message: '客户端版本过低',
                    httpStatus: 426,
                });

                responseStatus = 403;
                responseBody = { detail: { reason: 'endpoint_not_eligible', message: '当前机位未在允许名单内' } };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    reason: 'endpoint_not_eligible',
                    message: '当前机位未在允许名单内',
                    httpStatus: 403,
                });

                responseStatus = 404;
                responseBody = { detail: 'session_not_found' };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    reason: 'session_not_found',
                    httpStatus: 404,
                });

                responseStatus = 422;
                responseBody = { detail: [{ loc: ['body', 'machineId'], msg: 'String should have at least 1 character' }] };
                expect(
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    reason: 'validation_error',
                    message: 'String should have at least 1 character',
                    httpStatus: 422,
                });

                // 7. Non-2xx 503 does not retry mutating POST and preserves detail.{reason, message} in classifyVigilBridgeFailure
                const beforeCount = calls.length;
                responseStatus = 503;
                responseBody = { detail: { reason: 'switch_push_failed', message: '客户端离线，切场命令未送达' } };
                let caught503: unknown;
                try {
                    await bridge.selectContestOnVigil({
                        sessionId: 'ses_1',
                        ojContestId: cidA,
                        ojUserId: 42,
                        domainId: 'course',
                        machineId: 'm_001',
                    });
                } catch (err) {
                    caught503 = err;
                }
                expect(calls.length - beforeCount).to.equal(1);
                expect(caught503).to.be.instanceOf(bridge.VigilHttpError);
                expect(bridge.classifyVigilBridgeFailure(caught503)).to.include({
                    reason: 'vigil_delivery_unknown',
                    httpStatus: 503,
                    detail: 'switch_push_failed',
                    detailReason: 'switch_push_failed',
                    detailMessage: '客户端离线，切场命令未送达',
                });
            },
        );
    });

    it('selectContestOnVigil and getSelectStatusOnVigil fail closed on invalid inputs (including blank machineId) and malformed payloads', async () => {
        let replyPayload: unknown = {};
        let replyStatus = 200;
        const requestedUrls: string[] = [];

        await withBridge(
            async (url) => {
                requestedUrls.push(String(url));
                return new Response(JSON.stringify(replyPayload), {
                    status: replyStatus,
                    headers: { 'content-type': 'application/json' },
                });
            },
            async (bridge) => {
                // Invalid client inputs fail before network (including empty and whitespace-only machineId!)
                for (const badInput of [
                    { sessionId: '', ojContestId: cidA, ojUserId: 42, domainId: 'course', machineId: 'm_001' },
                    { sessionId: 'ses_1', ojContestId: 'bad-id', ojUserId: 42, domainId: 'course', machineId: 'm_001' },
                    { sessionId: 'ses_1', ojContestId: cidA, ojUserId: 0, domainId: 'course', machineId: 'm_001' },
                    { sessionId: 'ses_1', ojContestId: cidA, ojUserId: 42, domainId: '   ', machineId: 'm_001' },
                    { sessionId: 'ses_1', ojContestId: cidA, ojUserId: 42, domainId: 'course', machineId: '' },
                    { sessionId: 'ses_1', ojContestId: cidA, ojUserId: 42, domainId: 'course', machineId: '   ' },
                    { sessionId: 'ses_1', ojContestId: cidA, ojUserId: 42, domainId: 'course', machineId: 'm_001', takeoverSessionId: '   ' },
                ]) {
                    await rejects(bridge.selectContestOnVigil(badInput), TypeError);
                }
                await rejects(bridge.getSelectStatusOnVigil({ requestId: '', sessionId: 'ses_1' }), TypeError);
                await rejects(bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: '   ' }), TypeError);
                expect(requestedUrls).to.deep.equal([]);

                // Valid getSelectStatusOnVigil queries
                replyStatus = 200;
                replyPayload = {
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidA,
                    teamRole: null,
                    teamCapabilities: null,
                };
                const statusBound = await bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: 'ses_1' });
                expect(statusBound).to.deep.equal({
                    status: 'bound',
                    sessionId: 'ses_1',
                    ojContestId: cidA,
                    teamRole: null,
                    teamCapabilities: null,
                });
                expect(requestedUrls[0]).to.equal(
                    'https://vigil.test/api/integrations/oj/select-status?requestId=app_1&sessionId=ses_1',
                );

                replyPayload = { status: 'pending_approval', requestId: 'app_1' };
                expect(await bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: 'ses_1' })).to.deep.equal({
                    status: 'pending_approval',
                    requestId: 'app_1',
                });

                replyPayload = { status: 'rejected', requestId: 'app_1', reason: 'denied_by_proctor', message: '已驳回' };
                expect(await bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: 'ses_1' })).to.deep.equal({
                    status: 'rejected',
                    requestId: 'app_1',
                    reason: 'denied_by_proctor',
                    message: '已驳回',
                });

                // 4xx structured detail on getSelectStatusOnVigil returns rejected with requestId and httpStatus
                replyStatus = 409;
                replyPayload = { detail: { reason: 'session_not_active', message: '当前考试会话已失效' } };
                expect(await bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: 'ses_1' })).to.deep.equal({
                    status: 'rejected',
                    requestId: 'app_1',
                    reason: 'session_not_active',
                    message: '当前考试会话已失效',
                    httpStatus: 409,
                });

                // Malformed / mismatched 200 responses fail closed with VigilProtocolError
                replyStatus = 200;
                const badSelectPayloads: unknown[] = [
                    { status: 'bound', sessionId: 'ses_OTHER', ojContestId: cidA, teamRole: null, teamCapabilities: null },
                    { status: 'bound', sessionId: 'ses_1', ojContestId: cidB, teamRole: null, teamCapabilities: null },
                    { status: 'bound', sessionId: 'ses_1', ojContestId: cidA, teamRole: 'superuser', teamCapabilities: null },
                    { status: 'bound', sessionId: 'ses_1', ojContestId: cidA, teamRole: 'captain', teamCapabilities: { canSubmit: true } },
                    { status: 'pending_approval' },
                    { status: 'takeover_required', previousMachineId: 'm_old' },
                    { status: 'rejected' },
                    { status: 'needs_selection', contests: [] },
                    { status: 'error', reason: 'boom' },
                ];
                for (const bad of badSelectPayloads) {
                    replyPayload = bad;
                    let err: unknown;
                    try {
                        await bridge.selectContestOnVigil({
                            sessionId: 'ses_1',
                            ojContestId: cidA,
                            ojUserId: 42,
                            domainId: 'course',
                            machineId: 'm_001',
                        });
                    } catch (caught) {
                        err = caught;
                    }
                    expect(bridge.classifyVigilBridgeFailure(err)).to.include({ reason: 'vigil_protocol_invalid' });
                }

                // getSelectStatusOnVigil identity mismatches
                for (const badStatus of [
                    { status: 'bound', sessionId: 'ses_OTHER', ojContestId: cidA, teamRole: null, teamCapabilities: null },
                    { status: 'pending_approval', requestId: 'app_OTHER' },
                    { status: 'rejected', requestId: 'app_OTHER', reason: 'denied' },
                ]) {
                    replyPayload = badStatus;
                    let err: unknown;
                    try {
                        await bridge.getSelectStatusOnVigil({ requestId: 'app_1', sessionId: 'ses_1' });
                    } catch (caught) {
                        err = caught;
                    }
                    expect(bridge.classifyVigilBridgeFailure(err)).to.include({ reason: 'vigil_protocol_invalid' });
                }
            },
        );
    });

    it('unbindContestOnVigil enforces exact wire protocol, propagates 4xx/5xx detail, and fails closed on mismatches', async () => {
        const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
        let responseStatus = 200;
        let responseBody: unknown = {};

        await withBridge(
            async (url, init) => {
                calls.push({
                    url: String(url),
                    method: init?.method,
                    body: init?.body ? JSON.parse(String(init.body)) : undefined,
                });
                return new Response(JSON.stringify(responseBody), {
                    status: responseStatus,
                    headers: { 'content-type': 'application/json' },
                });
            },
            async (bridge) => {
                // Input validation before network
                for (const badInput of [
                    { sessionId: '', ojDomainId: 'course', expectedContestId: cidA, ojUserId: 42 },
                    { sessionId: 'ses_1', ojDomainId: '  ', expectedContestId: cidA, ojUserId: 42 },
                    { sessionId: 'ses_1', ojDomainId: 'course', expectedContestId: 'invalid', ojUserId: 42 },
                    { sessionId: 'ses_1', ojDomainId: 'course', expectedContestId: cidA, ojUserId: 0 },
                    { sessionId: 'ses_1', ojDomainId: 'course', expectedContestId: cidA, ojUserId: 42, remainingContestIds: ['bad-id'] },
                    {
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                        allowEmptyRemaining: 'yes' as unknown as boolean,
                    },
                ]) {
                    await rejects(bridge.unbindContestOnVigil(badInput), TypeError);
                }
                expect(calls).to.deep.equal([]);

                // 1. Happy path unbound (including deduplicated remainingContestIds & allowEmptyRemaining)
                responseStatus = 200;
                responseBody = { status: 'unbound', sessionId: 'ses_1', previousContestId: cidA };
                expect(
                    await bridge.unbindContestOnVigil({
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                        remainingContestIds: [cidB, cidB],
                        allowEmptyRemaining: true,
                    }),
                ).to.deep.equal({
                    status: 'unbound',
                    sessionId: 'ses_1',
                    previousContestId: cidA,
                });
                expect(calls[0]).to.deep.equal({
                    url: 'https://vigil.test/api/integrations/oj/unbind-contest',
                    method: 'POST',
                    body: {
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                        remainingContestIds: [cidB],
                        allowEmptyRemaining: true,
                    },
                });

                // 2. HTTP 200 rejected (e.g. switch_push_failed)
                responseBody = {
                    status: 'rejected',
                    sessionId: 'ses_1',
                    reason: 'switch_push_failed',
                    message: '客户端未在线，无法切回考试选择页',
                };
                expect(
                    await bridge.unbindContestOnVigil({
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    sessionId: 'ses_1',
                    reason: 'switch_push_failed',
                    message: '客户端未在线，无法切回考试选择页',
                });

                // 3. HTTP 409 JSON detail.{reason, message} returned as rejected
                responseStatus = 409;
                responseBody = { detail: { reason: 'session_contest_mismatch', message: '会话已不在原场次' } };
                expect(
                    await bridge.unbindContestOnVigil({
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                    }),
                ).to.deep.equal({
                    status: 'rejected',
                    sessionId: 'ses_1',
                    reason: 'session_contest_mismatch',
                    message: '会话已不在原场次',
                    httpStatus: 409,
                });

                // 4. HTTP 503 throws VigilHttpError (retries: 1) preserving detailReason/detailMessage
                const countBefore503 = calls.length;
                responseStatus = 503;
                responseBody = { detail: { reason: 'switch_push_failed', message: '推送失败' } };
                let caught503: unknown;
                try {
                    await bridge.unbindContestOnVigil({
                        sessionId: 'ses_1',
                        ojDomainId: 'course',
                        expectedContestId: cidA,
                        ojUserId: 42,
                    });
                } catch (err) {
                    caught503 = err;
                }
                expect(calls.length - countBefore503).to.equal(1);
                expect(bridge.classifyVigilBridgeFailure(caught503)).to.include({
                    reason: 'vigil_delivery_unknown',
                    httpStatus: 503,
                    detailReason: 'switch_push_failed',
                    detailMessage: '推送失败',
                });

                // 5. Protocol mismatches fail closed with VigilProtocolError
                responseStatus = 200;
                for (const badUnbind of [
                    { status: 'unbound', sessionId: 'ses_OTHER', previousContestId: cidA },
                    { status: 'unbound', sessionId: 'ses_1', previousContestId: cidB },
                    { status: 'rejected', sessionId: 'ses_OTHER', reason: 'mismatch' },
                    { status: 'rejected', sessionId: 'ses_1' },
                    { status: 'bound', sessionId: 'ses_1' },
                ]) {
                    responseBody = badUnbind;
                    let caught: unknown;
                    try {
                        await bridge.unbindContestOnVigil({
                            sessionId: 'ses_1',
                            ojDomainId: 'course',
                            expectedContestId: cidA,
                            ojUserId: 42,
                        });
                    } catch (err) {
                        caught = err;
                    }
                    expect(bridge.classifyVigilBridgeFailure(caught)).to.include({ reason: 'vigil_protocol_invalid' });
                }
            },
        );
    });

    it('closeSessionOnVigil supports empty ojContestId via /close-session and respects throwOnError', async () => {
        const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
        let responseStatus = 200;

        await withBridge(
            async (url, init) => {
                calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
                return new Response(JSON.stringify({ detail: 'session not found' }), {
                    status: responseStatus,
                    headers: { 'content-type': 'application/json' },
                });
            },
            async (bridge) => {
                await bridge.closeSessionOnVigil(cidA, 'ses_1', 'submitted');
                expect(calls[0]).to.deep.equal({
                    url: `https://vigil.test/api/integrations/oj/exam/${cidA}/close-session`,
                    body: { sessionId: 'ses_1', closeReason: 'submitted' },
                });

                await bridge.closeSessionOnVigil('', 'ses_1', 'submitted', { ojDomainId: 'course' });
                expect(calls[1]).to.deep.equal({
                    url: 'https://vigil.test/api/integrations/oj/close-session',
                    body: { sessionId: 'ses_1', closeReason: 'submitted', ojContestId: '', ojDomainId: 'course' },
                });

                responseStatus = 404;
                // Default swallows error for legacy callers
                await bridge.closeSessionOnVigil('', 'ses_missing', 'submitted');
                // throwOnError: true surfaces VigilHttpError so caller does not mask failures
                let caught: unknown;
                try {
                    await bridge.closeSessionOnVigil('', 'ses_missing', 'submitted', { ojDomainId: 'course', throwOnError: true });
                } catch (err) {
                    caught = err;
                }
                expect(caught).to.be.instanceOf(bridge.VigilHttpError);
                expect(bridge.classifyVigilBridgeFailure(caught)).to.include({
                    reason: 'vigil_http_rejected',
                    httpStatus: 404,
                    detailReason: 'session not found',
                });
            },
        );
    });
});

describe('VigilStudentFinishHandler unified teardown without N+1 scans', () => {
    const tidA = new ObjectId('66f000000000000000000301');
    const tidB = new ObjectId('66f000000000000000000302');

    function buildPublishedExamConfig() {
        const cfg = createDraftConfig('exam');
        cfg.publication = 'published';
        return cfg;
    }

    async function runFinish(options: { alreadyFinishedA?: boolean } = {}) {
        const now = Date.now();
        const tdocA: Record<string, unknown> = {
            _id: tidA,
            docId: tidA,
            docType: 30,
            domainId: 'course',
            title: 'Exam A',
            rule: 'exam',
            entryMode: 'client_required',
            vigilEnabled: true,
            setConfig: buildPublishedExamConfig(),
            beginAt: new Date(now - 30 * 60_000),
            endAt: new Date(now + 60 * 60_000),
        };
        const tdocB: Record<string, unknown> = {
            _id: tidB,
            docId: tidB,
            docType: 30,
            domainId: 'course',
            title: 'Exam B (still active)',
            rule: 'acm',
            entryMode: 'client_required',
            vigilEnabled: true,
            beginAt: new Date(now - 10 * 60_000),
            endAt: new Date(now + 90 * 60_000),
        };
        const statusMap = new Map<string, Record<string, unknown>>();
        if (options.alreadyFinishedA) {
            statusMap.set(tidA.toHexString(), { clientFinishedAt: new Date(now - 60_000) });
        }

        const deleteCalls: string[] = [];
        const finalizedIds: string[] = [];
        let documentFindCalls = 0;

        const originalLoad = Module._load;
        const originalHydro = (global as any).Hydro;
        const savedPaper = require.cache[paperPath];
        const savedHandler = require.cache[handlerPath];

        (global as any).Hydro = {
            model: {
                vigilguard: {
                    hitsParticipantScope: async () => true,
                    invalidateLockoutCache: () => undefined,
                },
            },
            module: {},
        };

        class StubHandler {
            domain = { _id: 'course' };
            request = { ip: '127.0.0.1', headers: {}, body: {}, query: {} };
            response: { status?: number; body?: any } = {};
            session: Record<string, unknown> = {};
        }

        const routes = new Map<string, new () => any>();
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === bridgePath && request === '../model/system') {
                return { __esModule: true, default: { get: () => '' } };
            }
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        Handler: StubHandler,
                        OplogModel: { log: async () => undefined },
                        UserModel: { coll: {} },
                        DomainModel: { collUser: {} },
                        PRIV: { PRIV_EDIT_SYSTEM: 1, PRIV_USER_PROFILE: 2 },
                        requireServiceToken: () => undefined,
                    };
                }
                if (request === './paper') {
                    return {
                        finalizePaperForUser: async (
                            _d: string,
                            tid: ObjectId,
                            _uid: number,
                            opts: { markClientFinished?: () => Promise<void> },
                        ) => {
                            finalizedIds.push(tid.toHexString());
                            await opts.markClientFinished?.();
                            return [new ObjectId()];
                        },
                    };
                }
                if (request === '../lib/vigil-integration-attendance') return {};
                if (request === '../lib/teach-permissions') {
                    return {
                        resolveTeachCapabilitiesForContestDoc: async () => ({ canManageExamAnswers: false }),
                        teachTypeForContestDoc: () => 'exam',
                    };
                }
                if (request === '@hydrooj/krypton-vigilguard/src/helpers') {
                    return {
                        deleteClientSessionByVigilSessionId: async (sid: string) => {
                            deleteCalls.push(sid);
                            return 1;
                        },
                    };
                }
                if (request === '../service/db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) => {
                                if (name === 'document') {
                                    return {
                                        find: () => {
                                            documentFindCalls += 1;
                                            return { toArray: async () => [tdocA, tdocB] };
                                        },
                                        findOne: async (query: any) => (
                                            query?.docId instanceof ObjectId && query.docId.equals(tidA) ? tdocA : null
                                        ),
                                    };
                                }
                                return {
                                    find: () => ({ project() { return this; }, toArray: async () => [] }),
                                    findOne: async () => name === 'vigil.client_sessions' ? { domainId: 'course', uid: 42 } : null,
                                };
                            },
                        },
                    };
                }
                if (request === '../model/document') return { TYPE_CONTEST: 30 };
                if (request === '../model/system') return { __esModule: true, default: { get: () => '' } };
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === '../model/exam-network-execution') {
                    return { ExamNetworkExecutionError: class extends Error {}, examNetworkExecutionService: {} };
                }
                if (request === '../model/exam-control') {
                    return {
                        computeEffectiveNetworkWait: () => ({ waiting: false, reason: 'none', obscurePaper: false, confirmedLockUntil: null }),
                        getParticipantControl: async () => null,
                        listParticipantControls: async () => new Map(),
                    };
                }
                if (request === '../model/contest') {
                    return {
                        requirePublishedForStudent,
                        usesAcmScoring,
                        get: async (_d: string, tid: ObjectId) => (tid.equals(tidA) ? tdocA : tid.equals(tidB) ? tdocB : null),
                        getParticipationMode: () => 'individual',
                        hasParticipantScope: () => false,
                        isTeamBatchFinalizationPending: () => false,
                        isClientRequired: () => true,
                        isClientFinished: (st: any) => Boolean(st?.clientFinishedAt),
                        getStatus: async (_d: string, tid: ObjectId) => statusMap.get(tid.toHexString()) || null,
                        markClientFinished: async (_d: string, tid: ObjectId) => {
                            statusMap.set(tid.toHexString(), { ...(statusMap.get(tid.toHexString()) || {}), clientFinishedAt: new Date() });
                        },
                    };
                }
                if (request === '../model/contest-team') return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        delete require.cache[handlerPath];
        try {
            await require(handlerPath).apply({
                Route(name: string, _path: string, ctor: new () => any) {
                    routes.set(name, ctor);
                },
            });
            const finish = new (routes.get('vigil_student_finish')!)();
            await finish.post({}, 'ses_exit', 42, tidA.toHexString(), 'student_submit', 'm_001', '2026001', '测试学生');
            return {
                response: finish.response,
                deleteCalls,
                finalizedIds,
                documentFindCalls,
                statusMap,
            };
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = originalHydro;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedPaper) require.cache[paperPath] = savedPaper;
            else delete require.cache[paperPath];
        }
    }

    it('always marks finished and deletes local client session without scanning other contests even when Exam B is active', async () => {
        const result = await runFinish();
        expect(result.response.body).to.include({
            ok: true,
            alreadyFinished: false,
            deletedLocalClientSessions: 1,
        });
        expect(result.response.body.unboundToSelector).to.equal(undefined);
        expect(result.response.body.redirect).to.equal(undefined);
        expect(result.deleteCalls).to.deep.equal(['ses_exit']);
        expect(result.finalizedIds).to.deep.equal([tidA.toHexString()]);
        expect(result.documentFindCalls).to.equal(0);
        expect(Boolean(result.statusMap.get(tidA.toHexString())?.clientFinishedAt)).to.equal(true);
    });

    it('handles idempotent already-finished retries by deleting local session without re-finalizing', async () => {
        const result = await runFinish({ alreadyFinishedA: true });
        expect(result.response.body).to.include({
            ok: true,
            alreadyFinished: true,
            deletedLocalClientSessions: 1,
        });
        expect(result.finalizedIds).to.deep.equal([]);
        expect(result.deleteCalls).to.deep.equal(['ses_exit']);
        expect(result.documentFindCalls).to.equal(0);
    });
});

describe('confirmed GUI binding', () => {
    it('observes the same operation from pending to applied without resending the selection', async () => {
        const sessionId = 'ses_1';
        const operationId = `bind_${'e'.repeat(32)}`;
        const ojContestId = 'b'.repeat(24);
        const pending = { status: 'pending_switch', operationId, sessionId, ojContestId };
        let step = 0;
        await withBridge(async (url, init) => {
            if (step++ === 0) {
                expect(String(url)).to.match(/\/select-contest$/);
                return Response.json(pending);
            }
            expect(String(url)).to.match(/\/transition-status$/);
            expect(JSON.parse(String(init?.body))).to.deep.equal({ sessionId, operationId });
            if (step === 2) return Response.json(pending);
            return Response.json({ status: 'bound', sessionId, ojContestId, bindingEpoch: 9, bindingRevision: 3 });
        }, async (bridge) => {
            const result = await bridge.selectContestOnVigil({ sessionId, ojContestId, ojUserId: 2, domainId: 'course', machineId: 'pc' });
            expect(result).to.include({ requestId: operationId, status: 'pending_approval', ojContestId });
            const poll = () => bridge.getSelectStatusOnVigil({ requestId: operationId, sessionId });
            expect(await poll()).to.include({ requestId: operationId, status: 'pending_approval', ojContestId });
            expect(await poll()).to.include({ status: 'bound', ojContestId, bindingEpoch: 9, bindingRevision: 3 });
        });
    });

    it('skips sync only for identical authoritative control fields', async () => {
        await withBridge(async () => { throw new Error('unexpected request'); }, async (bridge) => {
            const fields = {
                paused: false, controlVersion: 1, roundNo: 1, seatLabel: 'D1', closeReason: null,
                effectiveDeadlineAt: null, baseDeadlineAt: null,
            };
            expect(bridge.sameConfirmedControl({ ...fields }, fields)).to.equal(true);
            expect(bridge.sameConfirmedControl(undefined, fields)).to.equal(false);
            for (const change of [
                { paused: true }, { controlVersion: 2 }, { roundNo: 2 }, { seatLabel: 'D2' }, { closeReason: 'timeout' },
                { effectiveDeadlineAt: '2026-12-29T20:10:00.000Z' }, { baseDeadlineAt: '2026-12-29T20:10:00.000Z' },
            ]) expect(bridge.sameConfirmedControl(fields, { ...fields, ...change })).to.equal(false);
        });
    });
});
