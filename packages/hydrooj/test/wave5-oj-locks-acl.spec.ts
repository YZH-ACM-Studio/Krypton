import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';
import * as framework from '@hydrooj/framework';
import * as hydroErrors from '../src/error';
import { withExamEventBoundary } from '../src/model/exam-event-boundary';
import type { ExamEventDoc } from '../src/model/exam-event';
import type {
    ExamPolicyTemplateDoc,
    ExamTargetAssignmentDoc,
} from '../src/model/exam-network-config';
import { createAclService, type AclServiceRepository } from '../../krypton-permits/src/service';
import type { AclMutationFence, AclPair, CanonicalPermit, PermitSource } from '../../krypton-permits/src/coordinator';

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function cloneValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map(cloneValue) as T;
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cloneValue(v)])) as T;
    }
    return value;
}

function sameValue(left: unknown, right: unknown): boolean {
    if (Array.isArray(left)) return left.some((item) => sameValue(item, right));
    if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && left.getTime() === right.getTime();
    }
    return left === right;
}

class MemoryCollection<T extends Record<string, unknown>> {
    docs: T[] = [];

    async createIndex() {
        return 'idx';
    }

    async insertOne(doc: T) {
        this.docs.push(cloneValue(doc));
        return { insertedId: doc._id };
    }

    async findOne(filter: Record<string, unknown>) {
        const found = this.docs.find((doc) => this.matches(doc, filter));
        return found ? cloneValue(found) : null;
    }

    find(filter: Record<string, unknown>) {
        const rows = this.docs.filter((doc) => this.matches(doc, filter));
        return {
            sort: () => ({ limit: (count: number) => ({ toArray: async () => rows.slice(0, count).map(cloneValue) }) }),
        };
    }

    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>) {
        const index = this.docs.findIndex((doc) => this.matches(doc, filter));
        if (index === -1) return null;
        const next = cloneValue(this.docs[index]);
        for (const [path, value] of Object.entries((update.$set as Record<string, unknown> | undefined) || {})) {
            this.setPath(next, path, cloneValue(value));
        }
        for (const [path, value] of Object.entries((update.$push as Record<string, unknown> | undefined) || {})) {
            const target = this.getPath(next, path);
            if (!Array.isArray(target)) throw new Error(`Cannot push to ${path}`);
            target.push(cloneValue(value));
        }
        this.docs[index] = next;
        return cloneValue(next);
    }

    async deleteMany() {
        return { deletedCount: 0 };
    }

    private getPath(doc: T, path: string): unknown {
        return path.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown>)?.[key], doc);
    }

    private setPath(doc: T, path: string, value: unknown): void {
        const parts = path.split('.');
        const leaf = parts.pop()!;
        const parent = parts.reduce<Record<string, unknown>>((target, key) => target[key] as Record<string, unknown>, doc);
        parent[leaf] = value;
    }

    private matches(doc: T, filter: Record<string, unknown>): boolean {
        return Object.entries(filter).every(([field, expected]) => {
            if (field === '$or') {
                return Array.isArray(expected) && expected.some((item) => this.matches(doc, item as Record<string, unknown>));
            }
            return sameValue(this.getPath(doc, field), expected);
        });
    }
}

describe('Wave 5 Task 1: exam-network-config short lock & drift rejection', () => {
    const domainId = 'system';
    const schoolId = new ObjectId('66f500000000000000000001');
    const eventId = new ObjectId('66f500000000000000000002');
    const controlPlane = { host: 'vigil.example.edu', port: 443 };
    const networkPolicyCommands = ['apply_network_policy', 'get_network_policy_status', 'stop_network_policy'];

    async function setupExamNetworkEnv(opts: {
        dnsLookup?: (hostname: string) => Promise<Array<{ address: string }>>;
        controlPlaneResolver?: () => Promise<{ host: string; port: number }>;
        targetResolver?: (input: { domainId: string; schoolId: ObjectId; eventId: ObjectId; sources: unknown }) => Promise<{
            sourceFingerprint: string;
            endpoints: Array<{ endpointId: string; schoolId: ObjectId; capabilities: Array<{ name: string; version: number; commands: string[] }> }>;
        }>;
    }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            lib: {},
            service: {},
            model: {
                user: {
                    getById: async (_d: string, uid: number) => ({
                        _id: uid,
                        parentSchoolId: [schoolId],
                        hasPerm: (p: bigint) => p === PERM.PERM_CREATE_EXAM_EVENT,
                        hasPriv: () => false,
                    }),
                },
                contest: { get: async () => ({ owner: 10, maintainer: [] }) },
            },
        };

        const templatesColl = new MemoryCollection<Record<string, unknown>>();
        const assignmentsColl = new MemoryCollection<Record<string, unknown>>();
        const configsColl = new MemoryCollection<Record<string, unknown>>();

        const now = new Date('2026-12-01T10:00:00.000Z');
        let currentEvent: ExamEventDoc = {
            _id: eventId,
            domainId,
            schoolId,
            title: 'Wave 5 Exam',
            type: 'external',
            lifecycle: 'draft',
            startAt: new Date('2026-12-01T12:00:00.000Z'),
            endAt: new Date('2026-12-01T14:00:00.000Z'),
            ownerUid: 10,
            collaboratorUids: [],
            revision: 1,
            auditRef: `exam-event:${eventId.toHexString()}:1`,
            createdAt: now,
            createdBy: 10,
            updatedAt: now,
            updatedBy: 10,
        };

        const boundaryCalls: string[] = [];
        let boundaryActive = 0;

        const handlerPath = require.resolve('../src/handler/exam-network-config.ts');
        const modelPath = require.resolve('../src/model/exam-network-config.ts');
        const accessPath = require.resolve('../src/model/exam-event-access.ts');
        const savedHandler = require.cache[handlerPath];
        const savedModel = require.cache[modelPath];
        const savedAccess = require.cache[accessPath];
        delete require.cache[handlerPath];
        delete require.cache[modelPath];
        delete require.cache[accessPath];

        let configMod!: typeof import('../src/model/exam-network-config');
        let service!: InstanceType<typeof import('../src/model/exam-network-config').ExamNetworkConfigService>;

        class StubHandler {
            domain = { _id: domainId };
            user = {
                _id: 10,
                parentSchoolId: [schoolId],
                hasPerm: (p: bigint) => p === PERM.PERM_CREATE_EXAM_EVENT,
                hasPriv: () => false,
            };

            request: Record<string, unknown> = { ip: '127.0.0.1', path: '/api/admin/exam-network', headers: {}, body: {}, query: {}, params: {} };
            response: Record<string, unknown> = { body: undefined };
        }

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => new MemoryCollection() } };
            }
            if (request === 'node:dns/promises' && parent?.filename === handlerPath) {
                return {
                    lookup: async (hostname: string) =>
                        opts.dnsLookup ? opts.dnsLookup(hostname) : [{ address: '10.20.0.1' }],
                };
            }
            if (request === 'hydrooj' && parent?.filename === handlerPath) {
                return { ...framework, ...hydroErrors, Handler: StubHandler, OplogModel: { log: async () => new ObjectId() } };
            }
            if (request === '../service/student-directory') {
                return {
                    __esModule: true,
                    studentDirectory: () => ({
                        getSchool: async (_d: string, id: ObjectId) => (id.equals(schoolId) ? { _id: schoolId, name: 'School A' } : null),
                    }),
                };
            }
            if (request === '../lib/staff-school-scope') {
                return { __esModule: true, resolveStaffSchoolScope: async () => [schoolId] };
            }
            if (request === '../model/exam-event-boundary' && parent?.filename === handlerPath) {
                return {
                    __esModule: true,
                    withExamEventBoundary: async <T>(d: string, id: ObjectId, fn: () => Promise<T>) => {
                        boundaryCalls.push(`${d}:${id.toHexString()}`);
                        return withExamEventBoundary(d, id, async () => {
                            boundaryActive++;
                            try {
                                return await fn();
                            } finally {
                                boundaryActive--;
                            }
                        });
                    },
                };
            }
            if (request === '../model/exam-event') {
                return { __esModule: true, examEventService: { get: async () => cloneValue(currentEvent) } };
            }
            if (request === '../model/exam-classroom') {
                return { __esModule: true, examClassroomService: { list: () => ({ toArray: async () => [] }), layout: () => ({ snapshot: { seats: [] } }) } };
            }
            if (request === '../model/endpoint-seat-binding') {
                return { __esModule: true, endpointSeatBindingService: { listActiveClassroomBindingsBatch: async () => new Map() } };
            }
            if (request === '../model/exam-network-audit') {
                const mod = originalLoad.call(this, request, parent, isMain) as typeof import('../src/model/exam-network-audit');
                return {
                    ...mod,
                    runAuditedExamNetworkMutation: (
                        ctx: Parameters<typeof mod.runAuditedExamNetworkMutation>[0],
                        action: Parameters<typeof mod.runAuditedExamNetworkMutation>[1],
                        meta: Parameters<typeof mod.runAuditedExamNetworkMutation>[2],
                        mutation: Parameters<typeof mod.runAuditedExamNetworkMutation>[3],
                        facts: Parameters<typeof mod.runAuditedExamNetworkMutation>[4],
                    ) => mod.runAuditedExamNetworkMutation(ctx, action, meta, mutation, facts, { add: async () => new ObjectId() }),
                };
            }
            if (request === '../model/exam-network-config' && parent?.filename === handlerPath) {
                return {
                    ...configMod,
                    examNetworkConfigService: service,
                    requireExamNetworkControlPlaneResolver: () => async () =>
                        opts.controlPlaneResolver ? opts.controlPlaneResolver() : controlPlane,
                    requireExamTargetResolver: () => async (input: { domainId: string; schoolId: ObjectId; eventId: ObjectId; sources: unknown }) =>
                        opts.targetResolver
                            ? opts.targetResolver(input)
                            : {
                                  sourceFingerprint: 'a'.repeat(64),
                                  endpoints: [{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
                              },
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();
        try {
            configMod = require(modelPath) as typeof import('../src/model/exam-network-config');
            service = new configMod.ExamNetworkConfigService(
                templatesColl as never,
                assignmentsColl as never,
                configsColl as never,
                () => new Date('2026-12-01T11:00:00.000Z'),
            );
            const handlerMod = require(handlerPath) as {
                apply: (ctx: { Route: (name: string, path: string, cls: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) => void }) => Promise<void>;
            };
            await handlerMod.apply({ Route: (name, _path, cls) => routes.set(name, cls) });
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
            if (savedModel) require.cache[modelPath] = savedModel;
            else delete require.cache[modelPath];
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
        }

        return {
            routes,
            service,
            templatesColl,
            assignmentsColl,
            configsColl,
            boundaryCalls,
            isBoundaryActive: () => boundaryActive > 0,
            setEvent: (patch: Partial<ExamEventDoc>) => {
                currentEvent = { ...currentEvent, ...patch };
            },
            cleanup: () => {
                (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
            },
        };
    }

    it('runs preview without acquiring withExamEventBoundary and keeps saveDraft/archive/createTemplate/assignPolicy inside boundary', async () => {
        const resolverStarted = deferred<void>();
        const resolverGate = deferred<Array<{ endpointId: string; schoolId: ObjectId; capabilities: Array<{ name: string; version: number; commands: string[] }> }>>();

        const env = await setupExamNetworkEnv({
            targetResolver: async () => {
                resolverStarted.resolve();
                const endpoints = await resolverGate.promise;
                return { sourceFingerprint: 'a'.repeat(64), endpoints };
            },
        });
        try {
            const TargetHandler = env.routes.get('exam_target_assignment')!;
            const TemplateColHandler = env.routes.get('exam_policy_templates')!;
            const TemplateDetailHandler = env.routes.get('exam_policy_template')!;
            const ConfigHandler = env.routes.get('exam_event_network_config')!;

            // saveDraft uses withExamEventBoundary
            const draft = new TargetHandler();
            draft.request.body = { action: 'saveDraft', expectedRevision: 0, sources: [{ kind: 'endpoint', ids: ['ep-1'] }] };
            await draft.post({ domainId, eventId: eventId.toHexString(), action: 'saveDraft', expectedRevision: 0 });
            assert.equal(env.boundaryCalls.length, 1);

            // preview MUST NOT acquire withExamEventBoundary even while resolver hangs
            const previewHandler = new TargetHandler();
            previewHandler.request.body = { action: 'preview', expectedRevision: 1 };
            const previewPromise = previewHandler.post({ domainId, eventId: eventId.toHexString(), action: 'preview', expectedRevision: 1 });
            await resolverStarted.promise;
            assert.equal(env.boundaryCalls.length, 1);
            assert.equal(env.isBoundaryActive(), false);
            assert.equal(await withExamEventBoundary(domainId, eventId, async () => 'concurrent_ok'), 'concurrent_ok');

            resolverGate.resolve([{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }]);
            await previewPromise;
            assert.equal(env.boundaryCalls.length, 1);
            assert.equal((previewHandler.response.body as { preview: { targetCount: number } }).preview.targetCount, 1);

            // createTemplate uses withExamEventBoundary
            const create = new TemplateColHandler();
            create.request.body = { name: 'Policy A', policy: { hosts: ['vigil.example.edu'], ips: [], ports: [443, 1935] } };
            await create.post({ domainId, eventId: eventId.toHexString(), name: 'Policy A' });
            const templateId = (create.response.body as { template: { templateId: string } }).template.templateId;
            assert.equal(env.boundaryCalls.length, 2);

            // template saveDraft and archive use withExamEventBoundary
            const detail = new TemplateDetailHandler();
            detail.request.body = { action: 'saveDraft', expectedRevision: 1, name: 'Policy A2' };
            await detail.post({ domainId, eventId: eventId.toHexString(), templateId, action: 'saveDraft', expectedRevision: 1 });
            assert.equal(env.boundaryCalls.length, 3);

            const archive = new TemplateDetailHandler();
            archive.request.body = { action: 'archive', expectedRevision: 2 };
            await archive.post({ domainId, eventId: eventId.toHexString(), templateId, action: 'archive', expectedRevision: 2 });
            assert.equal(env.boundaryCalls.length, 4);

            // assignPolicy enters withExamEventBoundary (even if revision is missing)
            const assign = new ConfigHandler();
            assign.request.body = { action: 'assignPolicy', expectedRevision: 0, templateId, revision: 1 };
            await assert.rejects(() =>
                assign.post({ domainId, eventId: eventId.toHexString(), action: 'assignPolicy', expectedRevision: 0 }),
            );
            assert.equal(env.boundaryCalls.length, 5);
        } finally {
            env.cleanup();
        }
    });

    it('runs template publish DNS/controlPlane outside withExamEventBoundary and rejects cleanly on revision drift or archive drift', async () => {
        let dnsStarted = deferred<void>();
        let dnsGate = deferred<Array<{ address: string }>>();
        let dnsCalls = 0;

        const env = await setupExamNetworkEnv({
            dnsLookup: async () => {
                dnsCalls++;
                assert.equal(env.isBoundaryActive(), false, 'DNS resolveHost must run outside withExamEventBoundary');
                dnsStarted.resolve();
                return dnsGate.promise;
            },
        });
        try {
            const TemplateDetailHandler = env.routes.get('exam_policy_template')!;
            const created = await env.service.createTemplate({
                domainId,
                schoolId,
                name: 'Slow DNS Policy',
                ownerUid: 10,
                collaboratorUids: [],
                policy: { hosts: ['vigil.example.edu'], ips: [], ports: [443, 1935] },
            });

            // 1. Happy path: concurrent withExamEventBoundary runs freely while DNS hangs; CAS succeeds afterwards.
            const pubOk = new TemplateDetailHandler();
            pubOk.request.body = { action: 'publish', expectedRevision: 1 };
            const pubOkPromise = pubOk.post({
                domainId,
                eventId: eventId.toHexString(),
                templateId: created._id.toHexString(),
                action: 'publish',
                expectedRevision: 1,
            });
            await dnsStarted.promise;
            assert.equal(env.boundaryCalls.length, 0);
            assert.equal(await withExamEventBoundary(domainId, eventId, async () => 'free_during_dns'), 'free_during_dns');
            dnsGate.resolve([{ address: '10.20.0.1' }]);
            await pubOkPromise;
            assert.equal(dnsCalls, 1);
            assert.equal(env.boundaryCalls.length, 1);
            assert.equal((pubOk.response.body as { template: { latestPublishedRevision: number } }).template.latestPublishedRevision, 1);

            // 2. Revision drift during slow DNS -> rejects cleanly without publishing a stale revision.
            dnsStarted = deferred<void>();
            dnsGate = deferred<Array<{ address: string }>>();
            const pubDrift = new TemplateDetailHandler();
            pubDrift.request.body = { action: 'publish', expectedRevision: 2 };
            const pubDriftPromise = pubDrift.post({
                domainId,
                eventId: eventId.toHexString(),
                templateId: created._id.toHexString(),
                action: 'publish',
                expectedRevision: 2,
            });
            await dnsStarted.promise;
            // Concurrent saveDraft bumps revision 2 -> 3 while DNS is in flight!
            const concurrentSave = new TemplateDetailHandler();
            concurrentSave.request.body = { action: 'saveDraft', expectedRevision: 2, name: 'Drifted Name' };
            await concurrentSave.post({
                domainId,
                eventId: eventId.toHexString(),
                templateId: created._id.toHexString(),
                action: 'saveDraft',
                expectedRevision: 2,
            });
            dnsGate.resolve([{ address: '10.20.0.1' }]);
            await assert.rejects(() => pubDriftPromise, (err: unknown) => err instanceof hydroErrors.ValidationError);
            const afterDrift = (await env.service.getTemplate(domainId, created._id)) as ExamPolicyTemplateDoc;
            assert.equal(afterDrift.revision, 3);
            assert.equal(afterDrift.revisions.length, 1);

            // 3. Event archived during slow DNS -> rejects cleanly without publishing!
            dnsStarted = deferred<void>();
            dnsGate = deferred<Array<{ address: string }>>();
            const pubArchived = new TemplateDetailHandler();
            pubArchived.request.body = { action: 'publish', expectedRevision: 3 };
            const pubArchivedPromise = pubArchived.post({
                domainId,
                eventId: eventId.toHexString(),
                templateId: created._id.toHexString(),
                action: 'publish',
                expectedRevision: 3,
            });
            await dnsStarted.promise;
            env.setEvent({ lifecycle: 'archived', revision: 2 });
            dnsGate.resolve([{ address: '10.20.0.1' }]);
            await assert.rejects(
                () => pubArchivedPromise,
                (err: unknown) => err instanceof hydroErrors.ValidationError && String(err.params[2]).includes('归档'),
            );
            const afterArchive = (await env.service.getTemplate(domainId, created._id)) as ExamPolicyTemplateDoc;
            assert.equal(afterArchive.revision, 3);
            assert.equal(afterArchive.revisions.length, 1);
        } finally {
            env.cleanup();
        }
    });

    it('runs target publish Vigil resolution outside withExamEventBoundary and rejects cleanly on revision drift or archive drift', async () => {
        let resolverStarted = deferred<void>();
        let resolverGate = deferred<{ sourceFingerprint: string; endpoints: Array<{ endpointId: string; schoolId: ObjectId; capabilities: Array<{ name: string; version: number; commands: string[] }> }> }>();
        let resolverCalls = 0;

        const env = await setupExamNetworkEnv({
            targetResolver: async () => {
                resolverCalls++;
                assert.equal(env.isBoundaryActive(), false, 'Vigil target resolver must run outside withExamEventBoundary');
                resolverStarted.resolve();
                return resolverGate.promise;
            },
        });
        try {
            const TargetHandler = env.routes.get('exam_target_assignment')!;
            await env.service.saveTargetDraft({
                domainId,
                eventId,
                schoolId,
                expectedRevision: 0,
                actorUid: 10,
                sources: [{ kind: 'endpoint', ids: ['ep-1'] }],
            });

            // Obtain valid confirmation fingerprint via preview
            const initialPreviewPromise = env.service.previewTargets({
                domainId,
                eventId,
                schoolId,
                expectedRevision: 1,
                resolver: async () => ({
                    sourceFingerprint: 'f'.repeat(64),
                    endpoints: [{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
                }),
            });
            const initialPreview = await initialPreviewPromise;

            // 1. Publish runs resolver outside boundary (concurrent boundary op finishes immediately), then CAS writes once without re-calling resolver.
            const pubOk = new TargetHandler();
            pubOk.request.body = {
                action: 'publish',
                expectedRevision: 1,
                confirmationFingerprint: initialPreview.previewFingerprint,
            };
            const pubOkPromise = pubOk.post({ domainId, eventId: eventId.toHexString(), action: 'publish', expectedRevision: 1 });
            await resolverStarted.promise;
            assert.equal(env.boundaryCalls.length, 0);
            assert.equal(await withExamEventBoundary(domainId, eventId, async () => 'free_during_target_resolve'), 'free_during_target_resolve');
            resolverGate.resolve({
                sourceFingerprint: 'f'.repeat(64),
                endpoints: [{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
            });
            await pubOkPromise;
            assert.equal(resolverCalls, 1);
            assert.equal(env.boundaryCalls.length, 1);
            assert.equal((pubOk.response.body as { assignment: { latestPublishedRevision: number } }).assignment.latestPublishedRevision, 1);

            // 2. Revision drift during slow target resolution -> rejects cleanly without mutating!
            const previewRev2 = await env.service.previewTargets({
                domainId,
                eventId,
                schoolId,
                expectedRevision: 2,
                resolver: async () => ({
                    sourceFingerprint: 'e'.repeat(64),
                    endpoints: [{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
                }),
            });
            resolverStarted = deferred<void>();
            resolverGate = deferred();
            const pubDrift = new TargetHandler();
            pubDrift.request.body = {
                action: 'publish',
                expectedRevision: 2,
                confirmationFingerprint: previewRev2.previewFingerprint,
            };
            const pubDriftPromise = pubDrift.post({ domainId, eventId: eventId.toHexString(), action: 'publish', expectedRevision: 2 });
            await resolverStarted.promise;
            // Concurrent saveDraft bumps assignment revision 2 -> 3!
            const concurrentDraft = new TargetHandler();
            concurrentDraft.request.body = { action: 'saveDraft', expectedRevision: 2, sources: [{ kind: 'endpoint', ids: ['ep-2'] }] };
            await concurrentDraft.post({ domainId, eventId: eventId.toHexString(), action: 'saveDraft', expectedRevision: 2 });
            resolverGate.resolve({
                sourceFingerprint: 'e'.repeat(64),
                endpoints: [{ endpointId: 'ep-1', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
            });
            await assert.rejects(() => pubDriftPromise, (err: unknown) => err instanceof hydroErrors.ValidationError);
            const afterDrift = (await env.service.getAssignment(domainId, eventId)) as ExamTargetAssignmentDoc;
            assert.equal(afterDrift.revision, 3);
            assert.equal(afterDrift.revisions.length, 1);

            // 3. Event archived during slow target resolution -> rejects cleanly!
            const previewRev3 = await env.service.previewTargets({
                domainId,
                eventId,
                schoolId,
                expectedRevision: 3,
                resolver: async () => ({
                    sourceFingerprint: 'd'.repeat(64),
                    endpoints: [{ endpointId: 'ep-2', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
                }),
            });
            resolverStarted = deferred<void>();
            resolverGate = deferred();
            const pubArchived = new TargetHandler();
            pubArchived.request.body = {
                action: 'publish',
                expectedRevision: 3,
                confirmationFingerprint: previewRev3.previewFingerprint,
            };
            const pubArchivedPromise = pubArchived.post({ domainId, eventId: eventId.toHexString(), action: 'publish', expectedRevision: 3 });
            await resolverStarted.promise;
            env.setEvent({ lifecycle: 'archived', revision: 2 });
            resolverGate.resolve({
                sourceFingerprint: 'd'.repeat(64),
                endpoints: [{ endpointId: 'ep-2', schoolId, capabilities: [{ name: 'network.policy', version: 1, commands: networkPolicyCommands }] }],
            });
            await assert.rejects(
                () => pubArchivedPromise,
                (err: unknown) => err instanceof hydroErrors.ValidationError && String(err.params[2]).includes('归档'),
            );
            const afterArchive = (await env.service.getAssignment(domainId, eventId)) as ExamTargetAssignmentDoc;
            assert.equal(afterArchive.revision, 3);
            assert.equal(afterArchive.revisions.length, 1);
        } finally {
            env.cleanup();
        }
    });
});

describe('Wave 5 Task 2: VigilExamPreloginRedeemHandler.post direct reads without withExamEventBoundary', () => {
    const domainId = 'system';
    const schoolId = new ObjectId('66f600000000000000000001');
    const eventId = new ObjectId('66f600000000000000000002');
    const batchId = new ObjectId('66f600000000000000000003');
    const ticketId1 = new ObjectId('66f600000000000000000004');
    const ticketId2 = new ObjectId('66f600000000000000000005');

    async function setupRedeemEnv(opts: {
        getEvent: () => Promise<Record<string, unknown> | null>;
        validateTicket?: (current: Record<string, unknown>, ticket: Record<string, unknown>) => Promise<void>;
    }) {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            lib: {},
            service: {},
            module: { hash: {} },
            model: { user: { getById: async () => null }, contest: { get: async () => null } },
        };

        let boundaryCalls = 0;
        const handlerPath = require.resolve('../src/handler/exam-prelogin.ts');
        const savedHandler = require.cache[handlerPath];
        delete require.cache[handlerPath];

        class StubHandler {
            domain = { _id: domainId };
            user = { _id: 0 };
            request: Record<string, unknown> = { ip: '127.0.0.1', path: '/api/vigil/exam-prelogin/redeem', headers: {}, body: {} };
            response: Record<string, unknown> = { body: undefined, addHeader: () => undefined };
        }

        const now = new Date('2026-12-01T12:00:00.000Z');
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] } };
            }
            if (parent?.filename === handlerPath) {
                if (request === 'hydrooj') {
                    return { ...framework, ...hydroErrors, Handler: StubHandler, OplogModel: { log: async () => undefined }, requireServiceToken: () => undefined };
                }
                if (request === '../model/exam-event-boundary') {
                    return {
                        __esModule: true,
                        withExamEventBoundary: async <T>(d: string, id: ObjectId, fn: () => Promise<T>) => {
                            boundaryCalls++;
                            return withExamEventBoundary(d, id, fn);
                        },
                    };
                }
                if (request === '../model/exam-event') {
                    return { __esModule: true, examEventService: { get: opts.getEvent } };
                }
                if (request === '../model/exam-event-access') {
                    return { __esModule: true, assertCanManageExamEvent: async () => undefined, hideUnavailableExamEvent: () => undefined, isExamInfrastructureAdmin: () => true };
                }
                if (request === '../model/exam-network-config') return { __esModule: true, ExamNetworkConfigError: class extends Error {} };
                if (request === '../model/exam-network-execution') return { __esModule: true, examNetworkExecutionService: { get: async () => null } };
                if (request === '../model/exam-prelogin-workflow') {
                    return { __esModule: true, loadExamPreloginWorkflow: async () => null, validateExamPreloginRetryWorkflow: async () => undefined };
                }
                if (request === '../model/exam-prelogin-loader') {
                    return {
                        __esModule: true,
                        ExamPreloginRetryReadinessError: class extends Error {},
                        loadExamPreloginDispatchRecovery: async () => null,
                        validateExamPreloginTicketCurrent: async (current: Record<string, unknown>, ticket: Record<string, unknown>) => {
                            if (opts.validateTicket) await opts.validateTicket(current, ticket);
                        },
                        validateExamPreloginTicketsCurrent: async () => ({}),
                    };
                }
                if (request === '../model/exam-seat-assignment') {
                    return { __esModule: true, ExamSeatAssignmentError: class extends Error {}, isExamSeatAssignmentV2: () => true, examSeatAssignmentService: {} };
                }
                if (request === '../model/exam-seat-assignment-readiness') return { __esModule: true, ExamSeatAssignmentReadinessError: class extends Error {} };
                if (request === '../model/exam-seat-plan') return { __esModule: true, ExamSeatPlanError: class extends Error {} };
                if (request === '../service/student-directory') {
                    return {
                        __esModule: true,
                        studentDirectory: () => ({
                            findStudentByUserId: async (_d: string, uid: number) => ({
                                _id: uid === 101 ? ticketId1 : ticketId2,
                                boundUserId: uid,
                                studentId: `S${uid}`,
                                realName: `Student ${uid}`,
                            }),
                        }),
                    };
                }
                if (request === '../service/vigil-bridge') {
                    return {
                        __esModule: true,
                        classifyVigilBridgeFailure: () => ({ reason: 'unknown', errorName: 'Error' }),
                        parseVigilExamPreloginProjection: (b: unknown) => b,
                        preflightExamPreloginOnVigil: async () => [],
                    };
                }
                if (request === '../service/exam-prelogin') {
                    return {
                        __esModule: true,
                        isExamPreloginV2WriterEnabled: () => true,
                        isExamPreloginWorkflowWriterEnabled: () => true,
                        getExamPreloginService: () => ({
                            getBatch: async () => ({
                                _id: batchId,
                                domainId,
                                eventId,
                                preparationFingerprint: 'p'.repeat(64),
                                ticketIds: [ticketId1, ticketId2],
                            }),
                            redeem: async ({
                                ticket,
                                endpointId,
                                validateCurrent,
                            }: {
                                ticket: string;
                                endpointId: string;
                                validateCurrent: (doc: Record<string, unknown>) => Promise<void>;
                            }) => {
                                const doc = {
                                    _id: ticket === 'tok-1' ? ticketId1 : ticketId2,
                                    batchId,
                                    domainId,
                                    eventId,
                                    eventRevision: 5,
                                    assignment: { assignmentId: new ObjectId(), revision: 1, fingerprint: 'a'.repeat(64) },
                                    publicationRevision: 1,
                                    uid: ticket === 'tok-1' ? 101 : 102,
                                    studentRecordId: ticket === 'tok-1' ? ticketId1 : ticketId2,
                                    sourceSeatId: 'seat-1',
                                    endpointId,
                                    workspace: { kind: 'external' },
                                    redeemedAt: now,
                                    expiresAt: now,
                                    state: 'redeemed',
                                };
                                await validateCurrent(doc);
                                return doc;
                            },
                        }),
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const routes = new Map<string, new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }>();
        try {
            const mod = require(handlerPath) as {
                apply: (ctx: { Route: (name: string, path: string, cls: new () => StubHandler & { post: (...args: unknown[]) => Promise<void> }) => void }) => Promise<void>;
            };
            await mod.apply({ Route: (name, _path, cls) => routes.set(name, cls) });
        } finally {
            Module._load = originalLoad;
            if (savedHandler) require.cache[handlerPath] = savedHandler;
            else delete require.cache[handlerPath];
        }

        return {
            RedeemHandler: routes.get('vigil_exam_prelogin_redeem')!,
            getBoundaryCalls: () => boundaryCalls,
            cleanup: () => {
                (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
            },
        };
    }

    it('runs concurrent redemptions with zero withExamEventBoundary acquisitions even while boundary is held', async () => {
        const eventDoc = { _id: eventId, domainId, schoolId, revision: 5, lifecycle: 'scheduled' };
        const env = await setupRedeemEnv({ getEvent: async () => ({ ...eventDoc }) });
        try {
            const lockEntered = deferred<void>();
            const releaseLock = deferred<void>();
            const heldBoundary = withExamEventBoundary(domainId, eventId, async () => {
                lockEntered.resolve();
                await releaseLock.promise;
            });
            await lockEntered.promise;

            const h1 = new env.RedeemHandler();
            h1.request.body = { batchId: batchId.toHexString(), endpointId: 'ep-1', requestId: 'req-1', ticket: 'tok-1' };
            const h2 = new env.RedeemHandler();
            h2.request.body = { batchId: batchId.toHexString(), endpointId: 'ep-2', requestId: 'req-2', ticket: 'tok-2' };

            await Promise.all([
                h1.post(h1.request.body, batchId, 'ep-1', 'req-1', 'tok-1'),
                h2.post(h2.request.body, batchId, 'ep-2', 'req-2', 'tok-2'),
            ]);

            assert.equal(env.getBoundaryCalls(), 0);
            assert.equal((h1.response.body as { requestId: string }).requestId, 'req-1');
            assert.equal((h2.response.body as { requestId: string }).requestId, 'req-2');

            releaseLock.resolve();
            await heldBoundary;
        } finally {
            env.cleanup();
        }
    });

    it('preserves event_not_found and post-preflight revision drift rejection', async () => {
        // 1. event_not_found
        const missingEnv = await setupRedeemEnv({ getEvent: async () => null });
        try {
            const h = new missingEnv.RedeemHandler();
            h.request.body = { batchId: batchId.toHexString(), endpointId: 'ep-1', requestId: 'req-missing', ticket: 'tok-1' };
            await assert.rejects(
                () => h.post(h.request.body, batchId, 'ep-1', 'req-missing', 'tok-1'),
                (err: unknown) => err instanceof hydroErrors.ValidationError,
            );
            assert.equal(missingEnv.getBoundaryCalls(), 0);
        } finally {
            missingEnv.cleanup();
        }

        // 2. Post-preflight revision drift -> exam_prelogin_activity_changed
        let revision = 3;
        const driftEnv = await setupRedeemEnv({
            getEvent: async () => ({ _id: eventId, domainId, schoolId, revision, lifecycle: 'scheduled' }),
            validateTicket: async () => {
                revision = 4; // Event mutated during preflight!
            },
        });
        try {
            const h = new driftEnv.RedeemHandler();
            h.request.body = { batchId: batchId.toHexString(), endpointId: 'ep-1', requestId: 'req-drift', ticket: 'tok-1' };
            await assert.rejects(
                () => h.post(h.request.body, batchId, 'ep-1', 'req-drift', 'tok-1'),
                (err: unknown) => err instanceof hydroErrors.ValidationError,
            );
            assert.equal(driftEnv.getBoundaryCalls(), 0);
        } finally {
            driftEnv.cleanup();
        }
    });
});

describe('Wave 5 Task 3: krypton-permits prepareProblemWriteClaim skips redundant re-query when resumedCount === 0', () => {
    const pairKey = ({ domainId, pid, uid }: AclPair) => `${domainId}:${pid}:${uid}`;

    function createCountingRepo() {
        const canonical = new Map<string, CanonicalPermit>();
        const sources = new Map<string, PermitSource[]>();
        const fences = new Map<string, AclMutationFence>();
        const locks = new Map<string, any>();
        const mirrors = new Map<string, Set<number>>();
        const counts = { listFencesForProblem: 0, listProblemAclMutationLocksForProblem: 0 };
        let keepFenceOnDelete = false;

        const repo: AclServiceRepository = {
            async getCanonical(pair) {
                return canonical.get(pairKey(pair)) || null;
            },
            async getSources(pair) {
                return (sources.get(pairKey(pair)) || []).map((x) => ({ ...x }));
            },
            async getFence(pair) {
                return fences.get(pairKey(pair)) || null;
            },
            async getProblemAclMutationLock(pair) {
                return locks.get(pairKey(pair)) || null;
            },
            async beginProblemAclMutation(lock) {
                const existing = locks.get(pairKey(lock));
                if (!existing) locks.set(pairKey(lock), structuredClone(lock));
                return locks.get(pairKey(lock));
            },
            async clearProblemAclMutation(pair) {
                locks.delete(pairKey(pair));
            },
            async createFence(fence) {
                fences.set(pairKey(fence), structuredClone(fence));
            },
            async updateFence(pair, _req, patch) {
                Object.assign(fences.get(pairKey(pair))!, structuredClone(patch));
            },
            async applySource(fence) {
                const key = pairKey(fence);
                const next = (sources.get(key) || []).filter(
                    (s) => s.sourceType !== fence.intent.sourceType || s.sourceId !== fence.intent.sourceId,
                );
                if (fence.intent.role) {
                    next.push({
                        domainId: fence.domainId,
                        pid: fence.pid,
                        uid: fence.uid,
                        sourceType: fence.intent.sourceType,
                        sourceId: fence.intent.sourceId,
                        role: fence.intent.role,
                        active: true,
                        grantedBy: fence.intent.grantedBy,
                        grantedAt: new Date('2026-12-01T00:00:00.000Z'),
                        note: fence.intent.note,
                    });
                }
                sources.set(key, next);
            },
            async writeCanonical(pair, expected) {
                if (expected) canonical.set(pairKey(pair), structuredClone(expected));
                else canonical.delete(pairKey(pair));
            },
            async writeMirror(pair, maintain) {
                const key = `${pair.domainId}:${pair.pid}`;
                const set = mirrors.get(key) || new Set<number>();
                if (maintain) set.add(pair.uid);
                else set.delete(pair.uid);
                mirrors.set(key, set);
            },
            async mirrorHas(pair) {
                return mirrors.get(`${pair.domainId}:${pair.pid}`)?.has(pair.uid) || false;
            },
            async deleteFence(pair) {
                if (!keepFenceOnDelete) fences.delete(pairKey(pair));
            },
            async listSourcesForProblem() {
                return [];
            },
            async listSourcesForContest() {
                return [];
            },
            async listAclMarkers() {
                return [];
            },
            async listCanonicalForUser() {
                return [];
            },
            async listFencesForUser() {
                return [];
            },
            async listProblemAclMutationLocksForUser() {
                return [];
            },
            async hasLegacyOwnedProblem() {
                return false;
            },
            async listFencesForDomain() {
                return [];
            },
            async listProblemAclMutationLocksForDomain() {
                return [];
            },
            async listProblemAclMutationLocksForProblem(domainId, pid) {
                counts.listProblemAclMutationLocksForProblem++;
                return [...locks.values()].filter((lock) => lock.domainId === domainId && lock.pid === pid);
            },
            async listProblemWriteClaimsForDomain() {
                return [];
            },
            async problemExists() {
                return true;
            },
            async isManagedProblem() {
                return false;
            },
            async getProblemWriteClaim() {
                return null;
            },
            async reactivateErroredProblemWriteClaim() {
                return false;
            },
            async markProblemWriteClaimRepairError() {
                return false;
            },
            async clearActiveProblemWriteClaim() {
                return false;
            },
            async listCanonicalForDomain() {
                return [];
            },
            async listCanonicalForContest() {
                return [];
            },
            async listSourcesForDomain() {
                return [];
            },
            async listProblemMirrorsForDomain() {
                return [];
            },
            async listCanonicalForProblem() {
                return [];
            },
            async listFencesForProblem(domainId, pid) {
                counts.listFencesForProblem++;
                return [...fences.values()].filter((f) => f.domainId === domainId && f.pid === pid);
            },
            async getProblemMirror() {
                return [];
            },
        };

        return {
            repo,
            fences,
            locks,
            counts,
            setKeepFenceOnDelete: (v: boolean) => {
                keepFenceOnDelete = v;
            },
        };
    }

    it('executes only 1 marker check when resumedCount === 0 and re-checks when resumedCount > 0', async () => {
        const ctx = createCountingRepo();
        const service = createAclService(ctx.repo, { now: () => new Date('2026-12-01T00:00:00.000Z') });

        // Clean problem: resumeFencesForProblem returns 0, prepareProblemWriteClaim queries once!
        assert.equal(await service.resumeFencesForProblem('system', 10), 0);
        ctx.counts.listFencesForProblem = 0;
        ctx.counts.listProblemAclMutationLocksForProblem = 0;

        await service.prepareProblemWriteClaim('system', 10);
        assert.equal(ctx.counts.listFencesForProblem, 1);
        assert.equal(ctx.counts.listProblemAclMutationLocksForProblem, 1);

        // Problem with 1 stuck fence: resumeFencesForProblem returns 1, prepareProblemWriteClaim re-checks (2 calls each)!
        const pair = { domainId: 'system', pid: 11, uid: 100 };
        ctx.fences.set(pairKey(pair), {
            ...pair,
            requestId: 'stuck-11',
            from: null,
            to: 'maintainer',
            intent: {
                action: 'set-source',
                sourceType: 'direct',
                sourceId: 'direct',
                role: 'maintainer',
                grantedBy: 1,
                note: '',
            },
            completedSteps: [],
            lastError: 'crashed',
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        ctx.counts.listFencesForProblem = 0;
        ctx.counts.listProblemAclMutationLocksForProblem = 0;

        await service.prepareProblemWriteClaim('system', 11);
        assert.equal(ctx.counts.listFencesForProblem, 2);
        assert.equal(ctx.counts.listProblemAclMutationLocksForProblem, 2);
        assert.equal(ctx.fences.size, 0);

        // If a marker persists after resume, the re-check MUST fail closed!
        const stubbornPair = { domainId: 'system', pid: 12, uid: 101 };
        ctx.fences.set(pairKey(stubbornPair), {
            ...stubbornPair,
            requestId: 'stubborn-12',
            from: null,
            to: 'maintainer',
            intent: {
                action: 'set-source',
                sourceType: 'direct',
                sourceId: 'direct',
                role: 'maintainer',
                grantedBy: 1,
                note: '',
            },
            completedSteps: [],
            lastError: 'crashed',
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        ctx.setKeepFenceOnDelete(true);
        ctx.counts.listFencesForProblem = 0;
        ctx.counts.listProblemAclMutationLocksForProblem = 0;
        await assert.rejects(
            () => service.prepareProblemWriteClaim('system', 12),
            /ACL markers remain before problem write claim for system\/12/,
        );
        assert.equal(ctx.counts.listFencesForProblem, 2);
        assert.equal(ctx.counts.listProblemAclMutationLocksForProblem, 2);
    });
});

describe('Wave 5 Task 4: ProblemModel.refreshProblemAcl options forwarding & teach-bank skipping managed container preload', () => {
    it('forwards options in ProblemModel.refreshProblemAcl and passes includeManagedContainers:false from teach-bank', async () => {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        let containerQueries = 0;
        const refreshOptionsReceived: unknown[] = [];

        const documentStub = {
            __esModule: true,
            TYPE_PROBLEM: 10,
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            coll: {
                find: () => {
                    containerQueries++;
                    return { toArray: async () => [] };
                },
            },
        };
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            model: {
                permits: {
                    loadAclForUser: async () => ({
                        permitPids: new Set<number>(),
                        authoredPids: new Set<number>(),
                        maintainedPids: new Set<number>(),
                        dataContributionPids: new Set<number>(),
                        tagContributionPids: new Set<number>(),
                        fencedPids: new Set<number>(),
                        ownsLegacyProblems: false,
                    }),
                },
                pidNamespaces: {
                    loadAclForUser: async () => ({
                        authorNamespaceIds: new Set<string>(),
                        managerNamespaceIds: new Set<string>(),
                        editAllNamespaceIds: new Set<string>(),
                    }),
                },
            },
        };

        const accessPath = require.resolve('../src/model/problem-access.ts');
        const teachBankHandlerPath = require.resolve('../src/handler/teach-bank.ts');
        const savedAccess = require.cache[accessPath];
        const savedTeachBank = require.cache[teachBankHandlerPath];
        delete require.cache[accessPath];
        delete require.cache[teachBankHandlerPath];

        let realAccess!: typeof import('../src/model/problem-access');
        const routes = new Map<string, new (...args: unknown[]) => {
            domain: { _id: string };
            user: Record<string, unknown>;
            response: { body?: unknown; template?: string | null };
            checkPriv: () => void;
            checkPerm: () => void;
            get: (raw: unknown) => Promise<void>;
        }>();

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === '../service/db' || request === './db') {
                return { __esModule: true, default: { collection: () => ({}) } };
            }
            if (request === '../service/bus' || request === './bus') {
                return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] } };
            }
            if (request === './document' || request === '../model/document') return documentStub;
            if (parent?.filename === accessPath) {
                if (request === './document') return documentStub;
                if (request === './managed-problem-authoring') return { materializeKnowledgeMindmapTags: async () => ({}), canonicalizeManagedDraftMindmapPatch: async () => null };
                if (request === './problem-pid-namespace') return { loadPidNamespaceAclForUser: async () => ({ authorNamespaceIds: new Set(), managerNamespaceIds: new Set(), editAllNamespaceIds: new Set() }), pidNamespaceCapabilityForProblem: () => null, withPidNamespaceBoundary: async (_d: string, _n: string, w: () => Promise<unknown>) => w() };
            }
            if (parent?.filename === teachBankHandlerPath) {
                if (request === '@hydrooj/framework') {
                    return {
                        Handler: class {
                            domain = { _id: 'school-a' };
                            user: Record<string, unknown> = {};
                            response: Record<string, unknown> = {};
                            checkPriv() {}
                            checkPerm() {}
                        },
                    };
                }
                if (request === '../lib/teach-bank') {
                    return {
                        readTeachBankArgs: (raw: unknown) => raw,
                        teachBankPage: async () => ({ items: [], page: 1, pageCount: 0, total: 0 }),
                        teachBankPreview: async () => ({}),
                        teachKnowledgeTree: async () => ({ courses: [] }),
                    };
                }
                if (request === '../model/problem') {
                    return {
                        __esModule: true,
                        default: {
                            refreshProblemAcl: async (user: any, domainId: string, options?: unknown) => {
                                refreshOptionsReceived.push(options);
                                return realAccess.refreshProblemAcl(user, domainId, options as any);
                            },
                            assertProblemAclDomain: realAccess.assertProblemAclDomain,
                            canBrowseProblemBank: realAccess.canBrowseProblemBank,
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            realAccess = require(accessPath) as typeof import('../src/model/problem-access');
            const teachBankMod = require(teachBankHandlerPath) as {
                apply: (ctx: { Route: (name: string, path: string, cls: any) => void }) => Promise<void>;
            };
            await teachBankMod.apply({ Route: (name, _path, cls) => routes.set(name, cls) });

            const actor = {
                _id: 42,
                hasPerm: (p: bigint) => p === PERM.PERM_CREATE_PROBLEM || p === PERM.PERM_VIEW_PROBLEM_BANK,
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                _problemAclLoaded: true,
                _problemAclDomainId: 'school-a',
                _pidNamespaceAclLoaded: true,
                _pidNamespaceAclDomainId: 'school-a',
                _managedContainerPidsLoaded: true,
                _managedContainerPids: new Set([777]),
            };

            const BankHandler = routes.get('teach_bank')!;
            const handler = new BankHandler();
            handler.domain = { _id: 'school-a' };
            handler.user = actor;
            await handler.get({ type: 'exam' });

            assert.equal(containerQueries, 0, 'teach-bank must not scan managed containers');
            assert.deepEqual(refreshOptionsReceived, [
                { includeManagedContainers: false, preserveLoadedManagedContainers: true },
            ]);
            // Existing same-domain managed container cache is preserved!
            assert.deepEqual([...actor._managedContainerPids], [777]);
            assert.equal(actor._managedContainerPidsLoaded, true);
        } finally {
            Module._load = originalLoad;
            if (savedAccess) require.cache[accessPath] = savedAccess;
            else delete require.cache[accessPath];
            if (savedTeachBank) require.cache[teachBankHandlerPath] = savedTeachBank;
            else delete require.cache[teachBankHandlerPath];
            (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
        }
    });

    it('passes { includeManagedContainers: false, preserveLoadedManagedContainers: true } in problem claim helpers, tagger, school-bank, and permits handlers with 0 container scans', async () => {
        const originalLoad = Module._load;
        const previousHydro = (global as unknown as { Hydro?: unknown }).Hydro;
        let containerScans = 0;
        const refreshOptionsLog: Array<{ caller: string; options: unknown }> = [];

        const documentStub = {
            __esModule: true,
            TYPE_PROBLEM: 10,
            TYPE_CONTEST: 30,
            TYPE_TRAINING: 40,
            async get() {
                return {
                    domainId: 'system',
                    docType: 10,
                    docId: 42,
                    owner: 10,
                    maintainer: [],
                    hidden: true,
                    aclMutationRevision: 0,
                    aclMutationLocks: [],
                };
            },
            getMulti() {
                const chain: any = {
                    sort: () => chain,
                    skip: () => chain,
                    limit: () => chain,
                    project: () => chain,
                    toArray: async () => [],
                };
                return chain;
            },
            coll: {
                find(filter: Record<string, unknown>) {
                    if (filter?.docType === 30 || filter?.docType === 40) containerScans += 1;
                    const chain: any = {
                        project: () => chain,
                        limit: () => chain,
                        toArray: async () => [],
                    };
                    return chain;
                },
                async findOne() {
                    return {
                        domainId: 'system',
                        docType: 10,
                        docId: 42,
                        owner: 10,
                        maintainer: [],
                        hidden: true,
                        aclMutationRevision: 0,
                        aclMutationLocks: [],
                    };
                },
                async findOneAndUpdate(_filter: any, update: any) {
                    const claim = update?.$set?.aclWriteClaim;
                    return {
                        domainId: 'system',
                        docType: 10,
                        docId: 42,
                        owner: 10,
                        maintainer: [],
                        hidden: true,
                        aclMutationRevision: 0,
                        aclMutationLocks: [],
                        aclWriteClaim: claim,
                    };
                },
                async updateOne() {
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            },
        };
        (global as unknown as { Hydro: Record<string, unknown> }).Hydro = {
            ui: {},
            model: {
                permits: {
                    async prepareProblemWriteClaim() {
                        return undefined;
                    },
                    async loadAclForUser() {
                        return {
                            permitPids: new Set<number>(),
                            authoredPids: new Set<number>(),
                            maintainedPids: new Set<number>(),
                            dataContributionPids: new Set<number>(),
                            tagContributionPids: new Set<number>(),
                            fencedPids: new Set<number>(),
                            ownsLegacyProblems: false,
                        };
                    },
                },
                pidNamespaces: {
                    async loadAclForUser() {
                        return {
                            authorNamespaceIds: new Set<string>(),
                            managerNamespaceIds: new Set<string>(),
                            editAllNamespaceIds: new Set<string>(),
                        };
                    },
                },
            },
        };

        const accessPath = require.resolve('../src/model/problem-access.ts');
        const problemPath = require.resolve('../src/model/problem.ts');
        const taggerPath = require.resolve('../src/handler/tagger.ts');
        const schoolBankHandlerPath = require.resolve('../src/handler/problem-school-bank.ts');
        const permitsHandlerPath = require.resolve('../../krypton-permits/src/handler.ts');
        const saved = new Map<string, NodeModule | undefined>();
        for (const p of [accessPath, problemPath, taggerPath, schoolBankHandlerPath, permitsHandlerPath]) {
            saved.set(p, require.cache[p]);
            delete require.cache[p];
        }

        let realAccess!: typeof import('../src/model/problem-access');
        const genericStub = new Proxy({}, { get: (_t, k) => (k === '__esModule' ? false : () => undefined) });

        try {
            Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
                if (request === '../service/db' || request === './db') {
                    return { __esModule: true, default: { collection: () => documentStub.coll } };
                }
                if (request === '../service/bus' || request === './bus') {
                    return { __esModule: true, default: { on: () => undefined, emit: () => undefined, parallel: async () => [] }, parallelAllSettled: async () => [] };
                }
                if (request === './document' || request === '../model/document') return documentStub;
                if (parent?.filename === accessPath) {
                    if (request === './managed-problem-authoring') return genericStub;
                    if (request === './problem-pid-namespace') {
                        return {
                            loadPidNamespaceAclForUser: async () => ({
                                authorNamespaceIds: new Set(),
                                managerNamespaceIds: new Set(),
                                editAllNamespaceIds: new Set(),
                            }),
                            pidNamespaceCapabilityForProblem: () => null,
                            withPidNamespaceBoundary: async (_d: string, _n: string, w: () => Promise<unknown>) => w(),
                        };
                    }
                    if (request === './oplog') return { add: async () => undefined };
                }
                if (parent?.filename === problemPath) {
                    if (request === './problem-access' || request === './builtin' || request === '../error') {
                        return originalLoad.call(this, request, parent, isMain);
                    }
                    if (request === './problem-pid-namespace') {
                        return {
                            withLivePidNamespaceGrant: async (_c: any, w: any) => w(),
                            ensurePidNamespaceIndexes: async () => undefined,
                            reservePidForNamespace: async () => ({ namespaceId: 'builtin:self', pid: 'P1', sourceMeta: {} }),
                            withPidNamespaceBoundary: async (_d: string, _n: string, w: any) => w(),
                        };
                    }
                    if (request.startsWith('.')) return genericStub;
                }
                if (parent?.filename === taggerPath) {
                    if (request === 'hydrooj') {
                        return {
                            Handler: class {
                                user: any = { _id: 10, uname: 't', hasPerm: () => true, hasPriv: () => false };
                                response: any = {};
                            },
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PERM,
                            PermissionError: hydroErrors.PermissionError,
                            Types: { Any: () => ({}), String: () => ({}), UnsignedInt: () => ({}), PositiveInt: () => ({}) },
                        };
                    }
                    if (request === '../lib/auth-token') {
                        return {
                            requireAuthToken: async (h: any) => {
                                h.user = { _id: 10, uname: 't', hasPerm: () => true, hasPriv: () => false };
                                return { doc: { domainId: 'system', uid: 10 } };
                            },
                        };
                    }
                    if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
                    if (request === '../model/managed-problem-authoring') return genericStub;
                    if (request === '../model/system') return { get: () => 'system' };
                    if (request === '../model/problem') {
                        return {
                            __esModule: true,
                            default: {
                                refreshProblemAcl: async (u: any, d: string, opts?: unknown) => {
                                    refreshOptionsLog.push({ caller: 'tagger', options: opts });
                                    return realAccess.refreshProblemAcl(u, d, opts as any);
                                },
                                assertProblemAclDomain: realAccess.assertProblemAclDomain,
                                canBrowseProblemBank: realAccess.canBrowseProblemBank,
                                buildProblemBankScope: realAccess.buildProblemBankScope,
                                getMulti: () => documentStub.getMulti(),
                            },
                        };
                    }
                }
                if (parent?.filename === schoolBankHandlerPath) {
                    if (request === '../service/server') {
                        return {
                            Handler: class {
                                domain = { _id: 'system' };
                                user: any = { _id: 10, hasPerm: () => true, hasPriv: () => true };
                                request: any = { json: true, body: { docIds: [42], shared: true } };
                                response: any = {};
                            },
                        };
                    }
                    if (request === '../model/problem-school-bank') {
                        return {
                            setProblemSchoolBank: async () => ({ changed: [], unchanged: [] }),
                            listPublishedPublicMindmapNodeOptionsForSchoolBank: async () => [],
                            PublicMindmapNodeRequiredError: class extends Error {},
                            toPublicMindmapNodeRequiredEnvelope: () => ({}),
                        };
                    }
                    if (request === '../model/problem') {
                        return {
                            __esModule: true,
                            default: {
                                refreshProblemAcl: async (u: any, d: string, opts?: unknown) => {
                                    refreshOptionsLog.push({ caller: 'school-bank', options: opts });
                                    return realAccess.refreshProblemAcl(u, d, opts as any);
                                },
                                assertProblemAclDomain: realAccess.assertProblemAclDomain,
                                canBrowseProblemBank: realAccess.canBrowseProblemBank,
                            },
                        };
                    }
                }
                if (parent?.filename === permitsHandlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ...framework,
                            ContestModel: {},
                            ContestNotFoundError: class extends Error {},
                            DocumentModel: documentStub,
                            Handler: class {
                                domain = { _id: 'system' };
                                user: any = { _id: 10, hasPerm: () => true, hasPriv: () => false };
                                request: any = { body: {} };
                                response: any = {};
                            },
                            NotFoundError: Error,
                            ObjectId,
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PERM,
                            PermissionError: hydroErrors.PermissionError,
                            PRIV,
                            PrivilegeError: Error,
                            ProblemModel: {
                                refreshProblemAcl: async (u: any, d: string, opts?: unknown) => {
                                    refreshOptionsLog.push({ caller: 'permits', options: opts });
                                    return realAccess.refreshProblemAcl(u, d, opts as any);
                                },
                                assertProblemAclDomain: realAccess.assertProblemAclDomain,
                                get: async () => ({ domainId: 'system', docId: 42, owner: 10, maintainer: [] }),
                                canMaintainProblem: () => true,
                                canManageProblemMaintainers: () => true,
                                canManageProblemCollaborators: () => true,
                            },
                            TrainingModel: {},
                            TrainingNotFoundError: class extends Error {},
                            Types: framework.Types,
                            UserFacingError: Error,
                            UserModel: { getList: async () => ({}) },
                            ValidationError: hydroErrors.ValidationError,
                        };
                    }
                    if (request === './db') return { permitsColl: {}, permitSourcesColl: {} };
                    if (request === './model') {
                        return { permitsModel: { listForProblem: async () => [] } };
                    }
                    if (request === 'hydrooj/src/handler/contest') return { hideAssignRestrictedContest: async () => undefined };
                    if (request === 'hydrooj/src/model/message') return { __esModule: true, default: { FLAG_UNREAD: 1, send: async () => undefined } };
                }
                return originalLoad.call(this, request, parent, isMain);
            };

            realAccess = require(accessPath) as typeof import('../src/model/problem-access');
            const RealProblemModel = (require(problemPath) as { default: typeof import('../src/model/problem').default }).default;
            const origRefresh = RealProblemModel.refreshProblemAcl;
            RealProblemModel.refreshProblemAcl = async (u: any, d: string, opts?: unknown) => {
                refreshOptionsLog.push({ caller: 'problem-model', options: opts });
                return origRefresh.call(RealProblemModel, u, d, opts as any);
            };

            const actor = {
                _id: 10,
                hasPerm: () => true,
                hasPriv: () => false,
                _problemAclLoaded: true,
                _problemAclDomainId: 'system',
                _managedContainerPidsLoaded: true,
                _managedContainerPids: new Set([99]),
            };

            // 1) beginAuthorizedWriteClaim & withAuthorizedAdditionalFileWriteClaim
            await RealProblemModel.beginAuthorizedWriteClaim('system', 42, actor as any, 'content-edit', { capability: 'content' });
            await RealProblemModel.withAuthorizedAdditionalFileWriteClaim('system', 42, actor as any, 'files-upload', async () => 'ok');

            // 2) tagger prepare() + get()
            const taggerRoutes = new Map<string, new () => any>();
            await (require(taggerPath) as { apply: (c: any) => Promise<void> }).apply({
                Route: (name: string, _p: string, cls: any) => taggerRoutes.set(name, cls),
            });
            const taggerHandler = new (taggerRoutes.get('tagger_problems')!)();
            await taggerHandler.prepare();
            await taggerHandler.get();

            // 3) problem-school-bank post() & public-nodes get()
            const schoolBankRoutes = new Map<string, new () => any>();
            await (require(schoolBankHandlerPath) as { apply: (c: any) => Promise<void> }).apply({
                Route: (name: string, _p: string, cls: any) => schoolBankRoutes.set(name, cls),
            });
            await new (schoolBankRoutes.get('problem_school_bank')!)().post();
            await new (schoolBankRoutes.get('problem_school_bank_public_nodes')!)().get();

            // 4) krypton-permits loadPermitProblem via problem_permit_grant GET
            const permitRoutes = new Map<string, new () => any>();
            (require(permitsHandlerPath) as { applyHandlers: (c: any) => void }).applyHandlers({
                Route: (name: string, _p: string, cls: any) => permitRoutes.set(name, cls),
            });
            await new (permitRoutes.get('problem_permit_grant')!)().get({ domainId: 'system' }, 42);

            assert.equal(containerScans, 0, 'none of these paths may scan managed containers');
            assert.equal(refreshOptionsLog.length, 8);
            for (const entry of refreshOptionsLog) {
                assert.deepEqual(
                    entry.options,
                    { includeManagedContainers: false, preserveLoadedManagedContainers: true },
                    `${entry.caller} must skip managed container scans`,
                );
            }
        } finally {
            Module._load = originalLoad;
            for (const [p, cached] of saved) {
                if (cached) require.cache[p] = cached;
                else delete require.cache[p];
            }
            (global as unknown as { Hydro?: unknown }).Hydro = previousHydro;
        }
    });
});
