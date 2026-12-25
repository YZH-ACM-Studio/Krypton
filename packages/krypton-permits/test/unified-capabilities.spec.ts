import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import {
    deriveLegacyRoleCapabilities,
    inferProblemCollabPreset,
    isPureVerifierCapabilities,
    isPureVerifierPermit,
    normalizeProblemCapabilities,
    PROBLEM_CAPABILITIES,
    PROBLEM_COLLAB_PRESET_CAPABILITIES,
    resolveEffectiveProblemCapabilities,
    resolvePermitRoleForPreset,
    sameProblemCapabilities,
    unionProblemCapabilities,
    type ProblemCapability,
    type ProblemCollabPreset,
} from '@hydrooj/common';
import {
    deriveCanonicalPermit,
    type AclMutationFence,
    type AclPair,
    type CanonicalPermit,
    type PermitSource,
    type ProblemAclMutationLock,
} from '../src/coordinator';
import {
    type AclServiceRepository,
    createAclService,
    type ProblemMaintainerMirror,
    type ProblemWriteClaim,
} from '../src/service';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };
const pairKey = ({ domainId, pid, uid }: AclPair) => `${domainId}:${pid}:${uid}`;

class CapMemoryServiceRepository implements AclServiceRepository {
    canonical = new Map<string, CanonicalPermit>();
    sources = new Map<string, PermitSource[]>();
    fences = new Map<string, AclMutationFence>();
    mirrors = new Map<string, Set<number>>();
    problemLocks = new Map<string, ProblemAclMutationLock>();
    problemWriteClaims = new Map<string, ProblemWriteClaim>();
    missingProblems = new Set<string>();
    managedProblems = new Set<string>();
    legacyProblemOwners = new Set<string>();

    async getCanonical(pair: AclPair) {
        return this.canonical.get(pairKey(pair)) || null;
    }

    async getSources(pair: AclPair) {
        return (this.sources.get(pairKey(pair)) || []).map((x) => structuredClone(x));
    }

    async getFence(pair: AclPair) {
        return this.fences.get(pairKey(pair)) || null;
    }

    async getProblemAclMutationLock(pair: AclPair) {
        return this.problemLocks.get(pairKey(pair)) || null;
    }

    async beginProblemAclMutation(lock: ProblemAclMutationLock): Promise<ProblemAclMutationLock> {
        const existing = this.problemLocks.get(pairKey(lock));
        if (existing && existing.requestId !== lock.requestId) throw new Error('problem lock conflict');
        if (!existing) this.problemLocks.set(pairKey(lock), structuredClone(lock));
        return this.problemLocks.get(pairKey(lock))!;
    }

    async clearProblemAclMutation(pair: AclPair, requestId: string) {
        if (this.problemLocks.get(pairKey(pair))?.requestId !== requestId) throw new Error('problem lock lost');
        this.problemLocks.delete(pairKey(pair));
    }

    async createFence(fence: AclMutationFence) {
        if (this.fences.has(pairKey(fence))) throw Object.assign(new Error('duplicate'), { code: 11000 });
        this.fences.set(pairKey(fence), structuredClone(fence));
    }

    async updateFence(pair: AclPair, requestId: string, patch: Partial<AclMutationFence>) {
        const fence = this.fences.get(pairKey(pair));
        if (!fence || fence.requestId !== requestId) throw new Error('fence ownership lost');
        Object.assign(fence, structuredClone(patch));
    }

    async applySource(fence: AclMutationFence) {
        if (fence.intent.action === 'reconcile') return;
        const key = pairKey(fence);
        const current = this.sources.get(key) || [];
        const next = current.filter((source) => source.sourceType !== fence.intent.sourceType || source.sourceId !== fence.intent.sourceId);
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
                grantedAt: new Date('2026-12-25T00:00:00.000Z'),
                note: fence.intent.note,
                ...(fence.intent.capabilities ? { capabilities: [...fence.intent.capabilities] } : {}),
                ...(fence.intent.preset ? { preset: fence.intent.preset } : {}),
            });
        }
        this.sources.set(key, next);
    }

    async writeCanonical(pair: AclPair, expected: CanonicalPermit | null) {
        if (expected) this.canonical.set(pairKey(pair), structuredClone(expected));
        else this.canonical.delete(pairKey(pair));
    }

    async writeMirror(pair: AclPair, maintain: boolean) {
        const key = `${pair.domainId}:${pair.pid}`;
        const mirror = this.mirrors.get(key) || new Set<number>();
        if (maintain) mirror.add(pair.uid);
        else mirror.delete(pair.uid);
        this.mirrors.set(key, mirror);
    }

    async mirrorHas(pair: AclPair) {
        return this.mirrors.get(`${pair.domainId}:${pair.pid}`)?.has(pair.uid) || false;
    }

    async problemExists(domainId: string, pid: number) {
        return !this.missingProblems.has(`${domainId}:${pid}`);
    }

    async isManagedProblem(domainId: string, pid: number) {
        return this.managedProblems.has(`${domainId}:${pid}`);
    }

    async hasLegacyOwnedProblem(domainId: string, uid: number) {
        return this.legacyProblemOwners.has(`${domainId}:${uid}`);
    }

    async deleteFence(pair: AclPair, requestId: string) {
        if (this.fences.get(pairKey(pair))?.requestId !== requestId) throw new Error('fence ownership lost');
        this.fences.delete(pairKey(pair));
    }

    async withTransaction<T>(work: (session: undefined) => Promise<T>) {
        return work(undefined);
    }

    async listProblemAclMutationLocksForUser(domainId: string, uid: number) {
        return [...this.problemLocks.values()].filter((lock) => lock.domainId === domainId && lock.uid === uid);
    }

    async listProblemAclMutationLocksForProblem(domainId: string, pid: number) {
        return [...this.problemLocks.values()].filter((lock) => lock.domainId === domainId && lock.pid === pid);
    }

    async listProblemAclMutationLocksForDomain(domainId: string) {
        return [...this.problemLocks.values()].filter((lock) => lock.domainId === domainId);
    }

    async listAclMarkers(domainId: string, pids: number[], uids: number[]) {
        const pidSet = new Set(pids);
        const uidSet = new Set(uids);
        return [...this.problemLocks.values()].filter(
            (lock) => lock.domainId === domainId && pidSet.has(lock.pid) && uidSet.has(lock.uid),
        );
    }

    async getProblemWriteClaim(domainId: string, pid: number) {
        return this.problemWriteClaims.get(`${domainId}:${pid}`) || null;
    }

    async listProblemWriteClaimsForDomain(domainId: string) {
        return [...this.problemWriteClaims.values()].filter((claim) => claim.domainId === domainId);
    }

    async reactivateErroredProblemWriteClaim(_domainId: string, _pid: number, _requestId: string) {
        return false;
    }

    async markProblemWriteClaimRepairError(_domainId: string, _pid: number, _requestId: string, _error: unknown) {
        return false;
    }

    async clearActiveProblemWriteClaim(_domainId: string, _pid: number, _requestId: string) {
        return false;
    }

    async listCanonicalForUser(domainId: string, uid: number) {
        return [...this.canonical.values()].filter((row) => row.domainId === domainId && row.uid === uid && row.active);
    }

    async listCanonicalForDomain(domainId: string) {
        return [...this.canonical.values()].filter((row) => row.domainId === domainId && row.active);
    }

    async listCanonicalForContest(domainId: string, sourceId: string, uid?: number) {
        return [...this.canonical.values()].filter(
            (row) =>
                row.domainId === domainId &&
                row.active &&
                String(row.viaContest || '') === sourceId &&
                (uid === undefined || row.uid === uid),
        );
    }

    async listFencesForUser(domainId: string, uid: number) {
        return [...this.fences.values()].filter((row) => row.domainId === domainId && row.uid === uid);
    }

    async listFencesForProblem(domainId: string, pid: number) {
        return [...this.fences.values()].filter((row) => row.domainId === domainId && row.pid === pid);
    }

    async listFencesForDomain(domainId: string) {
        return [...this.fences.values()].filter((row) => row.domainId === domainId);
    }

    async listSourcesForProblem(domainId: string, pid: number) {
        return [...this.sources.values()].flat().filter((row) => row.domainId === domainId && row.pid === pid && row.active);
    }

    async listSourcesForContest(domainId: string, sourceId: string, uid?: number) {
        return [...this.sources.values()]
            .flat()
            .filter(
                (row) =>
                    row.domainId === domainId &&
                    row.sourceType === 'contest' &&
                    row.sourceId === sourceId &&
                    row.active &&
                    (uid === undefined || row.uid === uid),
            );
    }

    async listSourcesForDomain(domainId: string) {
        return [...this.sources.values()].flat().filter((row) => row.domainId === domainId && row.active);
    }

    async listCanonicalForProblem(domainId: string, pid: number) {
        return [...this.canonical.values()].filter((row) => row.domainId === domainId && row.pid === pid && row.active);
    }

    async getProblemMirror(domainId: string, pid: number) {
        return [...(this.mirrors.get(`${domainId}:${pid}`) || [])];
    }

    async listProblemMirrorsForDomain(domainId: string): Promise<ProblemMaintainerMirror[]> {
        const out: ProblemMaintainerMirror[] = [];
        for (const [key, uids] of this.mirrors.entries()) {
            const [d, pid] = key.split(':');
            if (d !== domainId) continue;
            out.push({ domainId, pid: Number(pid), maintainer: [...uids] });
        }
        return out;
    }
}

describe('W3 common problem-collaboration contract', () => {
    it('validates, deduplicates, orders the 8 atomic capabilities and fails fast on invalid input', () => {
        expect(PROBLEM_CAPABILITIES).to.have.lengthOf(8);
        expect(normalizeProblemCapabilities(['edit_data', 'view_data', 'edit_data'])).to.deep.equal([
            'view_statement',
            'view_data',
            'edit_data',
        ]);
        expect(() => normalizeProblemCapabilities([])).to.throw(TypeError);
        expect(() => normalizeProblemCapabilities('view_data')).to.throw(TypeError);
        expect(() => normalizeProblemCapabilities(['view_data', 'bogus_cap'])).to.throw(TypeError);
        expect(sameProblemCapabilities(['edit_data', 'view_statement'], ['view_statement', 'edit_data'])).to.equal(true);
    });

    it('derives legacy role capabilities deterministically without mutating storage', () => {
        expect(deriveLegacyRoleCapabilities('verifier')).to.deep.equal(['view_statement', 'view_data', 'submit_verify']);
        expect(deriveLegacyRoleCapabilities('author')).to.deep.equal([...PROBLEM_CAPABILITIES]);
        expect(deriveLegacyRoleCapabilities('maintainer')).to.deep.equal([...PROBLEM_CAPABILITIES]);

        expect(resolveEffectiveProblemCapabilities({ role: 'verifier' })).to.deep.equal([
            'view_statement',
            'view_data',
            'submit_verify',
        ]);
        expect(
            resolveEffectiveProblemCapabilities(
                { role: 'verifier', capabilities: ['view_statement', 'edit_statement'] },
                ['tag'],
            ),
        ).to.deep.equal(['view_statement', 'submit_verify', 'edit_statement', 'edit_metadata_tags']);
    });

    it('distinguishes pure verifiers/viewers from write/manage collaborators and infers presets accurately', () => {
        expect(isPureVerifierCapabilities(['view_statement'])).to.equal(true);
        expect(isPureVerifierCapabilities(['view_statement', 'view_data', 'submit_verify'])).to.equal(true);
        expect(isPureVerifierCapabilities(['view_statement', 'edit_statement'])).to.equal(false);
        expect(isPureVerifierCapabilities(['view_statement', 'manage_collaborators'])).to.equal(false);

        expect(isPureVerifierPermit({ role: 'verifier' })).to.equal(true);
        expect(isPureVerifierPermit({ role: 'verifier', capabilities: ['view_statement', 'view_data', 'submit_verify'] })).to.equal(true);
        expect(isPureVerifierPermit({ role: 'verifier', capabilities: ['view_statement', 'edit_statement'] })).to.equal(false);
        expect(isPureVerifierPermit({ role: 'maintainer' })).to.equal(false);

        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.viewer)).to.equal('viewer');
        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.verifier)).to.equal('verifier');
        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.statement_editor)).to.equal('statement_editor');
        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.data_contributor)).to.equal('data_contributor');
        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.tag_contributor)).to.equal('tag_contributor');
        expect(inferProblemCollabPreset(PROBLEM_COLLAB_PRESET_CAPABILITIES.author, 'author')).to.equal('author');
        expect(inferProblemCollabPreset(PROBLEM_CAPABILITIES, 'maintainer')).to.equal('maintainer');
        expect(inferProblemCollabPreset(['view_statement', 'edit_statement', 'edit_reference'])).to.equal('custom');

        expect(resolvePermitRoleForPreset('maintainer', { managed: true })).to.equal('maintainer');
        expect(resolvePermitRoleForPreset('author', { managed: true })).to.equal('author');
        expect(resolvePermitRoleForPreset('author', { managed: false })).to.equal('verifier');
        expect(resolvePermitRoleForPreset('statement_editor', { managed: true })).to.equal('verifier');
    });
});

describe('W3 coordinator & service multi-source capability union and publish preservation', () => {
    let repo: CapMemoryServiceRepository;
    let service: ReturnType<typeof createAclService>;

    beforeEach(() => {
        repo = new CapMemoryServiceRepository();
        service = createAclService(repo);
    });

    it('unions capabilities across direct and contest sources while preserving direct > contest role precedence', () => {
        const directStatement: PermitSource = {
            domainId: 'system',
            pid: 100,
            uid: 9,
            sourceType: 'direct',
            sourceId: 'direct',
            role: 'verifier',
            active: true,
            grantedBy: 1,
            grantedAt: new Date('2026-12-25T00:00:00.000Z'),
            note: '',
            capabilities: ['view_statement', 'edit_statement'],
            preset: 'statement_editor',
        };
        const contestVerify: PermitSource = {
            domainId: 'system',
            pid: 100,
            uid: 9,
            sourceType: 'contest',
            sourceId: '66b800000000000000000001',
            role: 'verifier',
            active: true,
            grantedBy: 2,
            grantedAt: new Date('2026-12-25T00:01:00.000Z'),
            note: '',
        };
        const canonical = deriveCanonicalPermit({ domainId: 'system', pid: 100, uid: 9 }, [contestVerify, directStatement]);
        expect(canonical).not.to.equal(null);
        expect(canonical!.role).to.equal('verifier');
        expect(canonical!.viaContest).to.equal(null);
        expect(canonical!.capabilities).to.deep.equal([
            'view_statement',
            'view_data',
            'submit_verify',
            'edit_statement',
        ]);
        expect(canonical!.preset).to.equal('custom');
        expect(unionProblemCapabilities([['view_statement', 'edit_statement'], ['view_data', 'submit_verify']])).to.deep.equal(
            canonical!.capabilities,
        );
    });

    it('clears pure verifiers and viewers on publish while preserving fine-grained edit/manage collaborators', async () => {
        // Pure legacy verifier (no explicit capabilities)
        await service.grantDirect('system', 100, 11, 'verifier', 1, 'req-v1', 'verify');
        // Pure viewer
        await service.grantDirect('system', 100, 12, 'verifier', 1, 'req-v2', 'viewer', undefined, {
            capabilities: ['view_statement'],
            preset: 'viewer',
        });
        // Fine-grained statement editor (stored under role: 'verifier')
        await service.grantDirect('system', 100, 13, 'verifier', 1, 'req-s1', 'stmt', undefined, {
            capabilities: ['view_statement', 'edit_statement'],
            preset: 'statement_editor',
        });
        // Fine-grained reference editor
        await service.grantDirect('system', 100, 14, 'verifier', 1, 'req-r1', 'ref', undefined, {
            capabilities: ['view_statement', 'view_data', 'edit_reference'],
            preset: 'custom',
        });

        await service.clearVerifiersForProblem('system', 100, 'req-publish', 1);

        expect(await repo.getCanonical({ domainId: 'system', pid: 100, uid: 11 })).to.equal(null);
        expect(await repo.getCanonical({ domainId: 'system', pid: 100, uid: 12 })).to.equal(null);
        const keptStatement = await repo.getCanonical({ domainId: 'system', pid: 100, uid: 13 });
        const keptRef = await repo.getCanonical({ domainId: 'system', pid: 100, uid: 14 });
        expect(keptStatement?.capabilities).to.deep.equal(['view_statement', 'edit_statement']);
        expect(keptRef?.capabilities).to.deep.equal(['view_statement', 'view_data', 'edit_reference']);
    });

    it('preloads problemCapabilitiesByPid deterministically for legacy and explicit rows while excluding fenced pairs', async () => {
        await service.grantDirect('system', 100, 21, 'verifier', 1, 'req-l1', 'legacy-verifier');
        await service.grantDirect('system', 101, 21, 'verifier', 1, 'req-l2', 'stmt-editor', undefined, {
            capabilities: ['view_statement', 'edit_statement'],
            preset: 'statement_editor',
        });
        await service.grantDirect('system', 102, 21, 'verifier', 1, 'req-l3', 'fenced', undefined, {
            capabilities: ['view_statement', 'edit_data'],
            preset: 'custom',
        });
        repo.fences.set(pairKey({ domainId: 'system', pid: 102, uid: 21 }), {
            domainId: 'system',
            pid: 102,
            uid: 21,
            requestId: 'fence-102',
            from: 'verifier',
            to: null,
            intent: { action: 'set-source', sourceType: 'direct', sourceId: 'direct', role: null, grantedBy: 1, note: '' },
            completedSteps: [],
            lastError: null,
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const acl = await service.loadUserAcl('system', 21);
        expect([...(acl.problemCapabilitiesByPid.get(100) || [])]).to.deep.equal([
            'view_statement',
            'view_data',
            'submit_verify',
        ]);
        expect([...(acl.problemCapabilitiesByPid.get(101) || [])]).to.deep.equal(['view_statement', 'edit_statement']);
        expect(acl.problemCapabilitiesByPid.has(102)).to.equal(false);
        expect(acl.fencedPids.has(102)).to.equal(true);
    });
});

describe('W3 /p/:pid/collaborators unified handler, managed unique author & maintainer gates', () => {
    const routes = new Map<string, any>();
    const permitRows: any[] = [];
    const permitSourceRows: any[] = [];
    const contributionRows: any[] = [];
    const calls = {
        grant: [] as any[],
        revoke: [] as any[],
        assignContribution: [] as any[],
        revokeContribution: [] as any[],
        oplog: [] as any[],
        messages: [] as any[],
    };
    let currentPdoc: any;
    let canMaintain = true;
    let canManageCollaborators = true;
    let canManageContributions = true;
    let canManageMaintainers = false;
    let canPublish = false;

    class TestPermissionError extends Error {
        name = 'PermissionError';
    }
    class TestValidationError extends Error {
        name = 'ValidationError';
        field: string;
        constructor(field: string, _?: unknown, detail?: unknown) {
            super(String(detail || field));
            this.field = field;
        }
    }
    class TestNotFoundError extends Error {
        name = 'NotFoundError';
    }

    const originalLoad = Module._load;
    const handlerPath = require.resolve('../src/handler.ts');
    let applyHandlers: (ctx: any) => void;

    function rowsMatch(rows: any[], filter: any) {
        return rows.filter((row) => {
            if (filter?.domainId !== undefined && row.domainId !== filter.domainId) return false;
            if (filter?.pid !== undefined && row.pid !== filter.pid) return false;
            if (filter?.role !== undefined && row.role !== filter.role) return false;
            if (filter?.uid !== undefined) {
                if (typeof filter.uid === 'number' && row.uid !== filter.uid) return false;
                if (Array.isArray(filter.uid?.$in) && !filter.uid.$in.includes(row.uid)) return false;
            }
            if (filter?._id !== undefined && String(row._id) !== String(filter._id)) return false;
            return row.active !== false;
        });
    }

    const stubColl = (backing: () => any[]) => ({
        async findOne(filter: any) {
            return rowsMatch(backing(), filter)[0] || null;
        },
        find(filter: any) {
            const matched = rowsMatch(backing(), filter);
            return {
                project() {
                    return {
                        async toArray() {
                            return matched;
                        },
                    };
                },
            };
        },
    });

    const permitsModelStub = {
        async listForProblem() {
            return permitRows.filter((row) => row.active !== false);
        },
        async listContributionsForProblem() {
            return contributionRows;
        },
        async grant(domainId: string, pid: number, uid: number, role: string, grantedBy: number, opts: any = {}) {
            calls.grant.push({ domainId, pid, uid, role, grantedBy, opts });
            const existingIndex = permitRows.findIndex((row) => row.domainId === domainId && row.pid === pid && row.uid === uid && row.active !== false);
            const nextDoc = {
                _id: existingIndex >= 0 ? permitRows[existingIndex]._id : new ObjectId(),
                domainId,
                pid,
                uid,
                role,
                active: true,
                grantedBy,
                grantedAt: new Date('2026-12-25T00:00:00.000Z'),
                note: opts.note || '',
                ...(opts.capabilities ? { capabilities: [...opts.capabilities] } : {}),
                ...(opts.preset ? { preset: opts.preset } : {}),
            };
            if (existingIndex >= 0) permitRows[existingIndex] = nextDoc;
            else permitRows.push(nextDoc);
            return nextDoc;
        },
        async revoke(_domainId: string, permitId: ObjectId, opts: any) {
            calls.revoke.push({ permitId, opts });
            const target = permitRows.find((row) => String(row._id) === String(permitId));
            if (target) target.active = false;
            return true;
        },
        async assignContributionWithResult(input: any) {
            calls.assignContribution.push(input);
            const existing = contributionRows.find(
                (row) => row.domainId === input.domainId && row.pid === input.pid && row.uid === input.uid && row.scope === input.scope,
            );
            if (existing) {
                existing.active = true;
                existing.status = 'pending';
                existing.note = input.note || '';
            } else {
                contributionRows.push({
                    _id: new ObjectId(),
                    domainId: input.domainId,
                    pid: input.pid,
                    uid: input.uid,
                    scope: input.scope,
                    active: true,
                    status: 'pending',
                    note: input.note || '',
                    assignedBy: input.actor,
                    assignedAt: new Date('2026-12-25T00:00:00.000Z'),
                    updatedBy: input.actor,
                });
            }
            return { doc: input, applied: true };
        },
        async revokeContribution(input: any) {
            calls.revokeContribution.push(input);
            const existing = contributionRows.find(
                (row) => row.domainId === input.domainId && row.pid === input.pid && row.uid === input.uid && row.scope === input.scope,
            );
            if (existing) existing.active = false;
            return existing;
        },
    };

    const hydroojStub = {
        Handler: class BaseHandler {
            domain = { _id: 'system' };
            user = { _id: 1, uname: 'owner', hasPerm: () => false };
            request: any = { body: {} };
            response: any = {};
        },
        param: () => () => undefined,
        Types: {
            UnsignedInt: 'UnsignedInt',
            PositiveInt: 'PositiveInt',
            CommaSeperatedArray: 'CommaSeperatedArray',
            String: 'String',
            Boolean: 'Boolean',
            ObjectId: 'ObjectId',
            NumericArray: 'NumericArray',
            Any: 'Any',
        },
        ObjectId,
        Logger: class {
            info() {}
            warn() {}
            error() {}
        },
        Err: () => class extends Error {},
        CreateError: () => class extends Error {},
        UserFacingError: Error,
        PermissionError: TestPermissionError,
        PrivilegeError: TestPermissionError,
        ValidationError: TestValidationError,
        NotFoundError: TestNotFoundError,
        ContestNotFoundError: class extends Error {},
        localizedErrorText: (strings: TemplateStringsArray, ...vals: unknown[]) =>
            strings.reduce((acc, s, i) => acc + s + (vals[i] ?? ''), ''),
        localizeError: (err: Error) => err,
        PERM: { PERM_EDIT_CONTEST: 1n, PERM_VIEW_CONTEST: 2n, PERM_VIEW_PROBLEM: 4n },
        PRIV: { PRIV_USER_PROFILE: 1 },
        OplogModel: {
            async log(...args: any[]) {
                calls.oplog.push(args);
            },
        },
        MessageModel: {
            FLAG_UNREAD: 1,
            async send(...args: any[]) {
                calls.messages.push(args);
            },
        },
        UserModel: {
            async getById(_d: string, uid: number) {
                return { _id: uid, uname: `u${uid}` };
            },
            async getList(_d: string, uids: number[]) {
                return Object.fromEntries(uids.map((uid) => [uid, { _id: uid, uname: `u${uid}` }]));
            },
        },
        ContestModel: { get: async () => null },
        DocumentModel: { TYPE_PROBLEM: 10 },
        ProblemModel: {
            PROJECTION_LIST: {},
            async refreshProblemAcl() {
                return undefined;
            },
            assertProblemAclDomain() {},
            async get() {
                return currentPdoc;
            },
            canMaintainProblem: () => canMaintain,
            canAuthorProblem: () => false,
            canManageProblemCollaborators: () => canManageCollaborators,
            canManageProblemContributions: () => canManageContributions,
            canManageProblemMaintainers: () => canManageMaintainers,
            canPublishProblem: () => canPublish,
            async withAuthorizedWriteClaim(domainId: string, pid: number, user: any, _op: string, work: any, opts: any = {}) {
                return work({
                    domainId,
                    pid,
                    actor: user._id,
                    requestId: opts.requestId || 'claim-1',
                    capability: opts.capability || 'collaborators',
                    state: 'active',
                });
            },
        },
    };

    Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj') return hydroojStub;
        if (request === 'hydrooj/src/handler/contest') return { hideAssignRestrictedContest: async () => undefined };
        if (request === 'hydrooj/src/lib/contest-edit-boundary') return { withContestEditBoundary: async (_d: any, _id: any, fn: any) => fn() };
        if (request === 'hydrooj/src/model/message') return { __esModule: true, default: hydroojStub.MessageModel, ...hydroojStub.MessageModel };
        if (parent?.filename === handlerPath) {
            if (request === './db') {
                return {
                    permitsColl: stubColl(() => permitRows),
                    permitSourcesColl: stubColl(() => permitSourceRows),
                };
            }
            if (request === './model') return { default: permitsModelStub, permitsModel: permitsModelStub };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        delete require.cache[handlerPath];
        ({ applyHandlers } = require('../src/handler'));
    } finally {
        Module._load = originalLoad;
    }
    applyHandlers({
        Route(name: string, _path: string, Cls: any) {
            routes.set(name, Cls);
        },
    });

    function makeHandler(routeName: string, userId = 1) {
        const Cls = routes.get(routeName);
        const h = new Cls();
        h.user = { _id: userId, uname: `u${userId}`, hasPerm: () => false };
        h.domain = { _id: 'system' };
        h.request = { body: {} };
        h.response = {};
        return h;
    }

    async function captureError(fn: () => Promise<unknown>): Promise<Error | null> {
        try {
            await fn();
            return null;
        } catch (error) {
            return error instanceof Error ? error : new Error(String(error));
        }
    }

    beforeEach(() => {
        permitRows.length = 0;
        permitSourceRows.length = 0;
        contributionRows.length = 0;
        calls.grant.length = 0;
        calls.revoke.length = 0;
        calls.assignContribution.length = 0;
        calls.revokeContribution.length = 0;
        calls.oplog.length = 0;
        calls.messages.length = 0;
        canMaintain = true;
        canManageCollaborators = true;
        canManageContributions = true;
        canManageMaintainers = false;
        canPublish = false;
        currentPdoc = {
            domainId: 'system',
            docId: 42,
            pid: 'P5042',
            owner: 1,
            title: 'Managed Problem',
            authoringMode: 'managed',
            structureRevision: 3,
        };
    });

    it('grants preset + custom atomic capabilities + optional contribution task via /p/:pid/collaborators and revokes cleanly while keeping attribution', async () => {
        const postHandler = makeHandler('problem_collaborators', 1);
        postHandler.request.body = {
            uid: 9,
            preset: 'data_contributor',
            capabilities: ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference'],
            contributionScopes: 'data',
            note: '造数据',
            requestId: 'collab-req-1',
        };
        await postHandler.post(
            { domainId: 'system' },
            42,
            9,
            undefined,
            'data_contributor',
            ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference'],
            'data',
            '造数据',
            'collab-req-1',
        );
        expect(postHandler.response.body.success).to.equal(true);
        expect(postHandler.response.body.preset).to.equal('data_contributor');
        expect(postHandler.response.body.capabilities).to.deep.equal([
            'view_statement',
            'view_data',
            'submit_verify',
            'edit_data',
            'edit_reference',
        ]);
        expect(calls.grant).to.have.lengthOf(1);
        expect(calls.assignContribution).to.have.lengthOf(1);

        // Simulate first completion attribution before revoking
        contributionRows[0].firstCompletedAt = new Date('2026-12-25T01:00:00.000Z');
        contributionRows[0].status = 'completed';

        const getHandler = makeHandler('problem_collaborators', 1);
        await getHandler.get({ domainId: 'system' }, 42);
        expect(getHandler.response.body.collaborators).to.have.lengthOf(1);
        expect(getHandler.response.body.collaborators[0].capabilities).to.deep.equal([
            'view_statement',
            'view_data',
            'submit_verify',
            'edit_data',
            'edit_reference',
        ]);
        expect(getHandler.response.body.collaborators[0].contributions[0].firstCompletedAt).to.be.instanceOf(Date);

        const revokeHandler = makeHandler('problem_collaborators_revoke', 1);
        revokeHandler.request.body = { uid: 9, revokeContributions: true, requestId: 'collab-rev-1' };
        await revokeHandler.post({ domainId: 'system' }, 42, 9, undefined, true, 'collab-rev-1');
        expect(calls.revoke).to.have.lengthOf(1);
        expect(calls.revokeContribution).to.have.lengthOf(1);
        expect(contributionRows[0].active).to.equal(false);
        expect(contributionRows[0].firstCompletedAt).to.be.instanceOf(Date);
    });

    it('rejects granting a second active author on a managed problem across both /collaborators and legacy /permits', async () => {
        permitRows.push({
            _id: new ObjectId(),
            domainId: 'system',
            pid: 42,
            uid: 10,
            role: 'author',
            active: true,
            grantedBy: 1,
            grantedAt: new Date(),
        });

        const collabHandler = makeHandler('problem_collaborators', 1);
        collabHandler.request.body = { uid: 11, preset: 'author' };
        const collabErr = await captureError(() =>
            collabHandler.post({ domainId: 'system' }, 42, 11, undefined, 'author', undefined, undefined, '', 'dup-author-1'),
        );
        expect(collabErr?.name).to.equal('ValidationError');
        expect(calls.grant).to.have.lengthOf(0);

        const legacyHandler = makeHandler('problem_permit_grant', 1);
        legacyHandler.request.body = { uid: 11, role: 'author' };
        const legacyErr = await captureError(() =>
            legacyHandler.post({ domainId: 'system' }, 42, 11, undefined, 'author', '', 'dup-author-2', undefined, undefined),
        );
        expect(legacyErr?.name).to.equal('ValidationError');
        expect(calls.grant).to.have.lengthOf(0);

        // GET reports hasActiveAuthor = true and omits 'author' from grantablePresets
        const getHandler = makeHandler('problem_collaborators', 1);
        await getHandler.get({ domainId: 'system' }, 42);
        expect(getHandler.response.body.hasActiveAuthor).to.equal(true);
        expect(getHandler.response.body.grantablePresets).not.to.include('author');
    });

    it('restricts managed maintainer grants to admins (canManageMaintainers + canPublish) while allowing fine-grained non-maintainer grants', async () => {
        // Author / non-admin cannot grant maintainer on managed problem
        canManageMaintainers = false;
        canPublish = false;
        const denied = makeHandler('problem_collaborators', 1);
        denied.request.body = { uid: 12, preset: 'maintainer' };
        const err = await captureError(() =>
            denied.post({ domainId: 'system' }, 42, 12, undefined, 'maintainer', undefined, undefined, '', 'maint-denied'),
        );
        expect(err?.name).to.equal('PermissionError');
        expect(calls.grant).to.have.lengthOf(0);

        // Admin with canManageMaintainers + canPublish succeeds
        canManageMaintainers = true;
        canPublish = true;
        const allowed = makeHandler('problem_collaborators', 1);
        allowed.request.body = { uid: 12, preset: 'maintainer', capabilities: [...PROBLEM_CAPABILITIES] as ProblemCapability[] };
        await allowed.post(
            { domainId: 'system' },
            42,
            12,
            undefined,
            'maintainer' as ProblemCollabPreset,
            [...PROBLEM_CAPABILITIES],
            undefined,
            '管理员指定维护者',
            'maint-ok',
        );
        expect(calls.grant).to.have.lengthOf(1);
        expect(calls.grant[0].role).to.equal('maintainer');
    });

    it('prevents restricted manage_collaborators user from self-escalation, granting unheld capabilities, or granting/revoking managed author', async () => {
        canMaintain = false;
        canManageCollaborators = true;
        canManageContributions = true;
        canManageMaintainers = false;
        canPublish = false;

        const restrictedActorCaps = new Map<number, ReadonlySet<ProblemCapability>>([
            [42, new Set<ProblemCapability>(['view_statement', 'manage_collaborators'])],
        ]);
        const makeRestrictedHandler = (routeName: string, userId = 50) => {
            const h = makeHandler(routeName, userId);
            h.user._problemCapabilitiesByPid = restrictedActorCaps;
            return h;
        };

        // GET exposes only held grantableCapabilities & matching presets, and omits 'author' even with no active author
        const getHandler = makeRestrictedHandler('problem_collaborators', 50);
        await getHandler.get({ domainId: 'system' }, 42);
        expect(getHandler.response.body.grantableRoles).to.deep.equal(['verifier']);
        expect(getHandler.response.body.grantableCapabilities).to.deep.equal(['view_statement', 'manage_collaborators']);
        expect(getHandler.response.body.grantablePresets).to.deep.equal(['viewer', 'custom']);

        // Denied: self-grant (even for held capability) on /collaborators and /permits
        const selfCollab = makeRestrictedHandler('problem_collaborators', 50);
        selfCollab.request.body = { uid: 50, preset: 'viewer' };
        expect(
            (await captureError(() => selfCollab.post({ domainId: 'system' }, 42, 50, undefined, 'viewer', undefined, undefined, '', 'self-1')))
                ?.name,
        ).to.equal('PermissionError');

        const selfLegacy = makeRestrictedHandler('problem_permit_grant', 50);
        selfLegacy.request.body = { uid: 50, role: 'verifier', capabilities: ['view_statement'] };
        expect(
            (await captureError(() => selfLegacy.post({ domainId: 'system' }, 42, 50, undefined, 'verifier', '', 'self-2', ['view_statement'])))
                ?.name,
        ).to.equal('PermissionError');

        // Denied: granting unheld capabilities (edit_data / statement_editor / verifier) to another user
        for (const [preset, caps] of [
            ['statement_editor', ['view_statement', 'edit_statement']],
            ['data_contributor', ['view_statement', 'view_data', 'submit_verify', 'edit_data', 'edit_reference']],
            ['verifier', ['view_statement', 'view_data', 'submit_verify']],
        ] as const) {
            const h = makeRestrictedHandler('problem_collaborators', 50);
            h.request.body = { uid: 60, preset, capabilities: [...caps] };
            const err = await captureError(() =>
                h.post({ domainId: 'system' }, 42, 60, undefined, preset, [...caps], undefined, '', `esc-${preset}`),
            );
            expect(err?.name, `restricted actor must not grant ${preset}`).to.equal('PermissionError');
        }

        // Denied: granting managed 'author' even when no active author exists
        const authorGrant = makeRestrictedHandler('problem_collaborators', 50);
        authorGrant.request.body = { uid: 60, preset: 'author' };
        expect(
            (await captureError(() => authorGrant.post({ domainId: 'system' }, 42, 60, undefined, 'author', undefined, undefined, '', 'esc-auth')))
                ?.name,
        ).to.equal('PermissionError');

        // Denied: granting legacy /permits role='verifier' (maps to view_data + submit_verify which actor lacks)
        const legacyVerifier = makeRestrictedHandler('problem_permit_grant', 50);
        legacyVerifier.request.body = { uid: 60, role: 'verifier' };
        expect(
            (await captureError(() => legacyVerifier.post({ domainId: 'system' }, 42, 60, undefined, 'verifier', '', 'esc-leg-v')))?.name,
        ).to.equal('PermissionError');

        // Denied: escalating via /contributions (data or tag)
        const contribAssign = makeRestrictedHandler('problem_contribution', 50);
        expect(
            (await captureError(() => contribAssign.post({ domainId: 'system' }, 42, 60, 'data', '', 'esc-contrib')))?.name,
        ).to.equal('PermissionError');

        // Denied: revoking an existing managed author
        const authorPermitId = new ObjectId();
        permitRows.push({
            _id: authorPermitId,
            domainId: 'system',
            pid: 42,
            uid: 10,
            role: 'author',
            active: true,
            grantedBy: 1,
            grantedAt: new Date(),
        });
        const revokeAuthor = makeRestrictedHandler('problem_collaborators_revoke', 50);
        revokeAuthor.request.body = { uid: 10, permitId: authorPermitId.toHexString() };
        expect(
            (await captureError(() => revokeAuthor.post({ domainId: 'system' }, 42, 10, authorPermitId, true, 'rev-author-denied')))?.name,
        ).to.equal('PermissionError');
        expect(calls.grant).to.have.lengthOf(0);
        expect(calls.revoke).to.have.lengthOf(0);

        // Allowed: granting a held subset ('viewer' -> ['view_statement']) to another non-maintainer user
        const okViewer = makeRestrictedHandler('problem_collaborators', 50);
        okViewer.request.body = { uid: 60, preset: 'viewer' };
        await okViewer.post({ domainId: 'system' }, 42, 60, undefined, 'viewer', undefined, undefined, 'read only', 'ok-viewer');
        expect(calls.grant).to.have.lengthOf(1);
        expect(calls.grant[0].uid).to.equal(60);
        expect(calls.grant[0].opts.capabilities).to.deep.equal(['view_statement']);
    });

    it('prevents non-maintainer manage_collaborators user from overwriting or revoking a maintainer on non-managed problems', async () => {
        currentPdoc = {
            domainId: 'system',
            docId: 42,
            pid: 'P5042',
            owner: 1,
            title: 'Regular Problem',
            structureRevision: 3,
        };
        canMaintain = false;
        canManageCollaborators = true;
        canManageContributions = true;
        canManageMaintainers = false;
        canPublish = false;

        const restrictedActorCaps = new Map<number, ReadonlySet<ProblemCapability>>([
            [42, new Set<ProblemCapability>(['view_statement', 'view_data', 'submit_verify', 'manage_collaborators'])],
        ]);
        const makeRestricted = (routeName: string) => {
            const h = makeHandler(routeName, 50);
            h.user._problemCapabilitiesByPid = restrictedActorCaps;
            return h;
        };

        // Existing maintainer on non-managed problem (canonical + direct source)
        const maintainerPermitId = new ObjectId();
        permitRows.push({
            _id: maintainerPermitId,
            domainId: 'system',
            pid: 42,
            uid: 15,
            role: 'maintainer',
            active: true,
            grantedBy: 1,
            grantedAt: new Date(),
        });
        permitSourceRows.push({
            domainId: 'system',
            pid: 42,
            uid: 15,
            role: 'maintainer',
            active: true,
        });

        // Denied: overwriting maintainer with preset='viewer' on /collaborators
        const overwriteCollab = makeRestricted('problem_collaborators');
        overwriteCollab.request.body = { uid: 15, preset: 'viewer' };
        expect(
            (await captureError(() => overwriteCollab.post({ domainId: 'system' }, 42, 15, undefined, 'viewer', undefined, undefined, '', 'ow-1')))
                ?.name,
        ).to.equal('PermissionError');

        // Denied: overwriting maintainer with role='verifier' on legacy /permits
        const overwriteLegacy = makeRestricted('problem_permit_grant');
        overwriteLegacy.request.body = { uid: 15, role: 'verifier' };
        expect(
            (await captureError(() => overwriteLegacy.post({ domainId: 'system' }, 42, 15, undefined, 'verifier', '', 'ow-2')))?.name,
        ).to.equal('PermissionError');

        // Denied: revoking maintainer on non-managed problem even if canonical row drifted to verifier while source is maintainer
        permitRows[0].role = 'verifier';
        const revokeHiddenMaint = makeRestricted('problem_collaborators_revoke');
        revokeHiddenMaint.request.body = { uid: 15, permitId: maintainerPermitId.toHexString() };
        expect(
            (await captureError(() => revokeHiddenMaint.post({ domainId: 'system' }, 42, 15, maintainerPermitId, true, 'rev-maint-1')))?.name,
        ).to.equal('PermissionError');

        expect(calls.grant).to.have.lengthOf(0);
        expect(calls.revoke).to.have.lengthOf(0);
    });
});
