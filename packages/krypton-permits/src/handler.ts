/**
 * Route handlers for krypton-permits.
 *
 *   POST  /p/:pid/permits                    grant a permit (author / maintainer)
 *   POST  /p/:pid/permits/revoke             revoke a single permit by id
 *   POST  /contest/:tid/verifiers            add a contest verifier
 *   POST  /contest/:tid/verifiers/remove     remove a contest verifier
 *   GET   /tasks/verify                      "my verify inbox"
 *
 * Permission model:
 *   - Legacy owners/maintainers retain their existing grant/revoke behavior.
 *   - Managed maintainers can manage author/verifier; only a system
 *     administrator can grant or revoke managed maintainer.
 *   - Contest owner / `PERM_EDIT_CONTEST` holder can manage contest verifiers.
 *   - Anyone can view their own inbox (`PRIV_USER_PROFILE`).
 *   - Verifier-targeted users can revoke their own permit ("退出验题").
 */
import {
    deriveLegacyRoleCapabilities,
    inferProblemCollabPreset,
    isProblemCollabPreset,
    normalizeProblemCapabilities,
    PROBLEM_CAPABILITIES,
    PROBLEM_COLLAB_PRESET_CAPABILITIES,
    resolveEffectiveProblemCapabilities,
    resolvePermitRoleForPreset,
    teachStatusOf,
    teachTypeOfContestRule,
    unionProblemCapabilities,
    type ProblemCapability,
    type ProblemCollabPreset,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Context } from 'hydrooj';
import {
    CreateError as Err,
    localizeError,
    localizedErrorText,
    ContestModel,
    ContestNotFoundError,
    DocumentModel,
    Handler,
    NotFoundError,
    ObjectId,
    OplogModel,
    param,
    PERM,
    PermissionError,
    PRIV,
    PrivilegeError,
    ProblemModel,
    Types,
    UserFacingError,
    UserModel,
    ValidationError,
} from 'hydrooj';
import { hideAssignRestrictedContest as hideAssignRestrictedContestCore } from 'hydrooj/src/handler/contest';
import { withContestEditBoundary } from 'hydrooj/src/lib/contest-edit-boundary';
import MessageModel from 'hydrooj/src/model/message';
import { permitsColl, permitSourcesColl } from './db';
import { canonicalActiveFilter } from './legacy-canonical';
import { permitsModel } from './model';
import { deriveAclRequestId } from './request-id';
import type { ContestPermitRole, PermitRole, ProblemContributionScope, ProblemContributionStatus } from './types';

const PROBLEM_ROLES: PermitRole[] = ['verifier', 'author', 'maintainer'];
const CONTEST_ROLES: ContestPermitRole[] = ['verifier', 'maintainer'];
const MAX_PERMIT_GRANT_BATCH_SIZE = 100;
const MAX_PERMIT_NOTIFICATION_CONCURRENCY = 10;
const BULK_PROBLEM_ACL_PROJECTION = [
    'domainId',
    'docId',
    'pid',
    'title',
    'owner',
    'maintainer',
    'authoringMode',
    'structureRevision',
] as const;
const logger = new Logger('krypton-permits.handler');

async function runBounded<T>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
    if (!items.length) return;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let nextIndex = 0;
    await Promise.all(
        Array.from({ length: limit }, async () => {
            while (nextIndex < items.length) {
                const index = nextIndex;
                nextIndex += 1;
                await worker(items[index]);
            }
        }),
    );
}
const ProblemContributionBatchError = Err(
    'ProblemContributionBatchError',
    UserFacingError,
    'Bulk contribution assignment did not fully complete (request ID: {0}). Failed items: {1}.',
    500,
);

function problemNotFound() {
    return localizeError(new NotFoundError('题目不存在'), '题目不存在');
}

function permitNotFound() {
    return localizeError(new NotFoundError('权限记录不存在'), '权限记录不存在');
}

function contestNotFound() {
    return localizeError(new NotFoundError('比赛不存在'), '比赛不存在');
}

function isVirtualAccount(user: unknown): boolean {
    if (!user || typeof user !== 'object') return false;
    const rec = user as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return rec.isVirtual === true || rec._udoc?.isVirtual === true;
}

function isFullProblemCollaboratorManager(user: any, pdoc: any): boolean {
    if (ProblemModel.canMaintainProblem(user, pdoc)) return true;
    if (pdoc.authoringMode === 'managed' && typeof ProblemModel.canAuthorProblem === 'function') {
        return ProblemModel.canAuthorProblem(user, pdoc);
    }
    return false;
}

function actorHeldProblemCapabilities(user: any, pdoc: any): Set<ProblemCapability> {
    const held = new Set<ProblemCapability>();
    const explicit = user?._problemCapabilitiesByPid?.get?.(pdoc.docId);
    if (explicit) {
        for (const cap of explicit) {
            if (PROBLEM_CAPABILITIES.includes(cap)) held.add(cap);
        }
    }
    if (user?._dataContributionPids?.has?.(pdoc.docId)) {
        for (const cap of PROBLEM_COLLAB_PRESET_CAPABILITIES.data_contributor) held.add(cap);
    }
    if (user?._tagContributionPids?.has?.(pdoc.docId)) {
        for (const cap of PROBLEM_COLLAB_PRESET_CAPABILITIES.tag_contributor) held.add(cap);
    }
    if (held.size > 0) held.add('view_statement');
    return held;
}

function actorGrantableCapabilities(user: any, pdoc: any): ProblemCapability[] {
    if (isFullProblemCollaboratorManager(user, pdoc)) return [...PROBLEM_CAPABILITIES];
    const held = actorHeldProblemCapabilities(user, pdoc);
    return PROBLEM_CAPABILITIES.filter((cap) => held.has(cap));
}

function canActorGrantProblemCapabilities(
    user: any,
    pdoc: any,
    targetUids: readonly number[],
    capabilities: readonly ProblemCapability[],
): boolean {
    if (isFullProblemCollaboratorManager(user, pdoc)) return true;
    if (targetUids.includes(user._id)) return false;
    const held = actorHeldProblemCapabilities(user, pdoc);
    if (!held.size) return false;
    return capabilities.every((cap) => held.has(cap));
}

function contributionScopeCapabilities(scopes: readonly ProblemContributionScope[]): ProblemCapability[] {
    const groups: ProblemCapability[][] = [];
    if (scopes.includes('data')) groups.push([...PROBLEM_COLLAB_PRESET_CAPABILITIES.data_contributor]);
    if (scopes.includes('tag')) groups.push([...PROBLEM_COLLAB_PRESET_CAPABILITIES.tag_contributor]);
    return unionProblemCapabilities(groups);
}

function grantableProblemRoles(user: any, pdoc: any): PermitRole[] {
    if (pdoc.authoringMode !== 'managed') {
        if (ProblemModel.canMaintainProblem(user, pdoc)) return ['verifier', 'maintainer'];
        if (ProblemModel.canManageProblemCollaborators(user, pdoc)) return ['verifier'];
        return [];
    }
    if (ProblemModel.canManageProblemMaintainers(user, pdoc)) return [...PROBLEM_ROLES];
    if (ProblemModel.canManageProblemCollaborators(user, pdoc)) {
        return isFullProblemCollaboratorManager(user, pdoc) ? ['verifier', 'author'] : ['verifier'];
    }
    return [];
}

function canBulkAssignVerifier(user: any, pdoc: any): boolean {
    return ProblemModel.canManageProblemContributions(user, pdoc) && grantableProblemRoles(user, pdoc).includes('verifier');
}

function canRevokeProblemRole(user: any, pdoc: any, role: PermitRole): boolean {
    if (role === 'maintainer') return ProblemModel.canManageProblemMaintainers(user, pdoc);
    if (role === 'author') return ProblemModel.canManageProblemCollaborators(user, pdoc) && isFullProblemCollaboratorManager(user, pdoc);
    return ProblemModel.canManageProblemCollaborators(user, pdoc);
}

function parseOptionalCapabilitiesInput(
    rawCapabilities: unknown,
    rawPreset: unknown,
    options: { requireSelection?: boolean; roleFallback?: PermitRole } = {},
): { capabilities?: ProblemCapability[]; preset?: ProblemCollabPreset } {
    const hasCaps =
        rawCapabilities !== undefined &&
        rawCapabilities !== null &&
        (typeof rawCapabilities !== 'string' || rawCapabilities.trim() !== '');
    const presetText = typeof rawPreset === 'string' ? rawPreset.trim() : '';
    const hasPreset = presetText.length > 0;
    if (!hasCaps && !hasPreset) {
        if (options.requireSelection) {
            throw new ValidationError('capabilities', null, localizedErrorText`请选择协作权限预设或至少一项原子能力`);
        }
        return {};
    }
    let preset: ProblemCollabPreset | undefined;
    if (hasPreset) {
        if (!isProblemCollabPreset(presetText)) {
            throw new ValidationError('preset', null, localizedErrorText`无效的协作预设档位：${presetText}`);
        }
        preset = presetText;
    }
    let capabilities: ProblemCapability[];
    if (hasCaps) {
        let parsed: unknown = rawCapabilities;
        if (typeof rawCapabilities === 'string') {
            const trimmed = rawCapabilities.trim();
            if (trimmed.startsWith('[')) {
                try {
                    parsed = JSON.parse(trimmed);
                } catch {
                    throw new ValidationError('capabilities', null, localizedErrorText`capabilities 必须是合法的能力数组`);
                }
            } else {
                parsed = trimmed
                    .split(',')
                    .map((item) => item.trim())
                    .filter(Boolean);
            }
        }
        try {
            capabilities = normalizeProblemCapabilities(parsed);
        } catch (error) {
            throw new ValidationError(
                'capabilities',
                null,
                localizedErrorText`无效的题目协作能力：${error instanceof Error ? error.message : String(error)}`,
            );
        }
    } else if (preset && preset !== 'custom') {
        capabilities = [...PROBLEM_COLLAB_PRESET_CAPABILITIES[preset]];
    } else {
        throw new ValidationError('capabilities', null, localizedErrorText`自定义权限必须选择至少一项原子能力`);
    }
    const inferred = inferProblemCollabPreset(
        capabilities,
        preset === 'author' ? 'author' : preset === 'maintainer' ? 'maintainer' : options.roleFallback,
    );
    return { capabilities, preset: inferred };
}

async function hasOtherManagedAuthor(domainId: string, pid: number, targetUids: readonly number[]): Promise<boolean> {
    const targetSet = new Set(targetUids);
    const [canonical, sources] = await Promise.all([
        permitsColl
            .find({ domainId, pid, role: 'author', active: canonicalActiveFilter() })
            .project({ uid: 1 })
            .toArray(),
        permitSourcesColl
            .find({ domainId, pid, role: 'author', active: true })
            .project({ uid: 1 })
            .toArray(),
    ]);
    return [...canonical, ...sources].some((row) => !targetSet.has(row.uid));
}

function grantableProblemPresets(
    user: any,
    pdoc: any,
    hasActiveAuthor: boolean,
    grantableCapabilities: readonly ProblemCapability[],
): ProblemCollabPreset[] {
    const roles = grantableProblemRoles(user, pdoc);
    if (!roles.length || !grantableCapabilities.length) return [];
    const allowedCapSet = new Set(grantableCapabilities);
    const presets: ProblemCollabPreset[] = [];
    for (const preset of ['viewer', 'verifier', 'statement_editor', 'data_contributor', 'tag_contributor'] as const) {
        if (PROBLEM_COLLAB_PRESET_CAPABILITIES[preset].every((cap) => allowedCapSet.has(cap))) {
            presets.push(preset);
        }
    }
    if (pdoc.authoringMode === 'managed' && roles.includes('author') && !hasActiveAuthor) {
        presets.push('author');
    }
    if (roles.includes('maintainer')) {
        presets.push('maintainer');
    }
    presets.push('custom');
    return presets;
}

/** Managed maintainer changes require a publish claim; non-managed maintainer changes require maintain. */
function permitWriteCapability(managedMaintainerInvolved: boolean, maintainerTarget = false): 'publish' | 'maintain' | 'collaborators' {
    if (managedMaintainerInvolved) return 'publish';
    if (maintainerTarget) return 'maintain';
    return 'collaborators';
}

async function logManagedPermitDenied(handler: Handler, pdoc: any, action: 'grant' | 'revoke', role: PermitRole) {
    logger.warn(
        'Managed permit denied domain=%s pid=%d actor=%d role=%s action=%s result=denied',
        pdoc.domainId,
        pdoc.docId,
        handler.user._id,
        role,
        action,
    );
    await OplogModel.log(handler as any, 'problem.permit.denied', {
        problemId: pdoc.docId,
        role,
        action,
        result: 'denied',
    });
}

function assertManagedPermitBody(handler: Handler, pdoc: { authoringMode?: string }, allowed: string[]) {
    if (pdoc.authoringMode !== 'managed') return;
    const unknownFields = Object.keys(handler.request?.body || {}).filter((field) => !allowed.includes(field));
    if (!unknownFields.length) return;
    throw new ValidationError('fields', null, localizedErrorText`托管题权限接口不接受字段：${unknownFields.join(', ')}`);
}

async function targetHasMaintainerSource(domainId: string, pid: number, targetUids: number[]): Promise<boolean> {
    const [canonical, sources] = await Promise.all([
        permitsColl
            .find({ domainId, pid, uid: { $in: targetUids }, active: canonicalActiveFilter() })
            .project({ uid: 1, role: 1 })
            .toArray(),
        permitSourcesColl
            .find({ domainId, pid, uid: { $in: targetUids }, active: true })
            .project({ uid: 1, role: 1 })
            .toArray(),
    ]);
    return [...canonical, ...sources].some((row) => row.role === 'maintainer');
}

async function activeProblemRoles(domainId: string, pid: number, uid: number): Promise<Set<PermitRole>> {
    const [canonical, sources] = await Promise.all([
        permitsColl
            .find({ domainId, pid, uid: { $in: [uid] }, active: canonicalActiveFilter() })
            .project({ role: 1 })
            .toArray(),
        permitSourcesColl
            .find({ domainId, pid, uid: { $in: [uid] }, active: true })
            .project({ role: 1 })
            .toArray(),
    ]);
    return new Set([...canonical, ...sources].map((row) => row.role as PermitRole));
}

function canManageContestVerifiers(user: any, tdoc: any): boolean {
    if (user.own(tdoc)) return true;
    if (user.hasPerm(PERM.PERM_EDIT_CONTEST)) return true;
    return false;
}

async function hideAssignRestrictedContest(domainId: string, tdoc: any, actor: any) {
    try {
        await hideAssignRestrictedContestCore(domainId, tdoc, actor);
    } catch (error) {
        if (error instanceof ContestNotFoundError) throw contestNotFound();
        throw error;
    }
}

async function loadPermitProblem(domainId: string, pid: number, user: any) {
    await ProblemModel.refreshProblemAcl(user, domainId, {
        includeManagedContainers: false,
        preserveLoadedManagedContainers: true,
    });
    const pdoc = await ProblemModel.get(domainId, pid);
    if (!pdoc) throw problemNotFound();
    return pdoc;
}

function authoritativeDomainId(handler: Handler, args: { domainId?: unknown }): string {
    const domainId = String((handler as any).domain?._id || '');
    if (!domainId || (args.domainId !== undefined && String(args.domainId) !== domainId)) {
        throw new PermissionError(localizedErrorText`请求域与当前会话域不一致`);
    }
    return domainId;
}

class ProblemPermitGrantHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    async get(args: { domainId?: unknown }, pid: number) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const grantableRoles = grantableProblemRoles(this.user, pdoc);
        if (!grantableRoles.length) {
            throw new PermissionError(localizedErrorText`无权查看此题目的权限列表`);
        }
        const permits = await permitsModel.listForProblem(domainId, pdoc.docId);
        const uids = Array.from(new Set([...permits.map((p) => p.uid), ...permits.map((p) => p.grantedBy)]));
        const udict = await UserModel.getList(domainId, uids);
        this.response.body = {
            permits,
            udict,
            grantableRoles,
            canManageMaintainers: ProblemModel.canManageProblemMaintainers(this.user, pdoc),
        };
    }

    @param('pid', Types.UnsignedInt)
    @param('uid', Types.PositiveInt, true)
    @param('uids', Types.CommaSeperatedArray, true)
    @param('role', Types.String)
    @param('note', Types.String, true)
    @param('requestId', Types.String, true)
    @param('capabilities', Types.Any, true)
    @param('preset', Types.String, true)
    async post(
        args: { domainId?: unknown },
        pid: number,
        uid: number | undefined,
        uids: string[] | undefined,
        role: string,
        note: string,
        requestId: string | undefined,
        rawCapabilities?: unknown,
        rawPreset?: string,
    ) {
        const domainId = authoritativeDomainId(this, args);
        if (!PROBLEM_ROLES.includes(role as PermitRole)) {
            throw new ValidationError('role', null, localizedErrorText`role 必须是 verifier、author 或 maintainer`);
        }
        const parsedCapSelection = parseOptionalCapabilitiesInput(rawCapabilities, rawPreset, {
            requireSelection: false,
            roleFallback: role as PermitRole,
        });
        const targetUids = Array.from(
            new Set([...(uid ? [uid] : []), ...(uids || []).map((i) => +i)].filter((i) => Number.isSafeInteger(i) && i > 0)),
        ).sort((a, b) => a - b);
        if (!targetUids.length) {
            throw new ValidationError('uid', null, localizedErrorText`请选择至少一个目标用户`);
        }
        if (targetUids.length > MAX_PERMIT_GRANT_BATCH_SIZE) {
            throw new ValidationError('uids', null, localizedErrorText`每次最多授予 ${MAX_PERMIT_GRANT_BATCH_SIZE} 个目标用户`);
        }
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        assertManagedPermitBody(this, pdoc, ['uid', 'uids', 'role', 'note', 'requestId', 'capabilities', 'preset']);
        if (pdoc.authoringMode === 'managed' && targetUids.length !== 1) {
            await logManagedPermitDenied(this, pdoc, 'grant', role as PermitRole);
            throw new ValidationError('uids', null, localizedErrorText`托管题每次只能变更一个用户的角色`);
        }
        const requestedCapabilities = parsedCapSelection.capabilities ?? deriveLegacyRoleCapabilities(role as PermitRole);
        const allowedRoles = grantableProblemRoles(this.user, pdoc);
        if (
            !allowedRoles.includes(role as PermitRole) ||
            !canActorGrantProblemCapabilities(this.user, pdoc, targetUids, requestedCapabilities)
        ) {
            if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'grant', role as PermitRole);
            throw new PermissionError(localizedErrorText`无权授予该题目角色`);
        }
        const targets = await UserModel.getList(domainId, targetUids);
        for (const targetUid of targetUids) {
            if (!targets[targetUid]) throw new ValidationError('uid', null, localizedErrorText`目标用户 ${targetUid} 不存在`);
            if (isVirtualAccount(targets[targetUid])) {
                throw new ValidationError('uid', null, localizedErrorText`不能给虚拟账号授予题目权限`);
            }
            if (pdoc.authoringMode !== 'managed' && targetUid === pdoc.owner) {
                throw new ValidationError('uid', null, localizedErrorText`不能给作者自己授权`);
            }
        }
        if (pdoc.authoringMode === 'managed' && role === 'author' && (await hasOtherManagedAuthor(domainId, pdoc.docId, targetUids))) {
            throw new ValidationError(
                'role',
                null,
                localizedErrorText`托管题仅允许存在唯一主创出题人，如需多人协作请授予细粒度编辑权限或由管理员先调整原出题人`,
            );
        }
        const initialMaintainerTarget = role === 'maintainer' || (await targetHasMaintainerSource(domainId, pdoc.docId, targetUids));
        const initialManagedMaintainerInvolved = pdoc.authoringMode === 'managed' && initialMaintainerTarget;
        if (
            initialMaintainerTarget &&
            (!ProblemModel.canManageProblemMaintainers(this.user, pdoc) ||
                (initialManagedMaintainerInvolved && !ProblemModel.canPublishProblem(this.user, pdoc)))
        ) {
            if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'grant', role as PermitRole);
            throw new PermissionError(localizedErrorText`无权授予或覆盖该题目角色`);
        }
        const link = `/p/${pdoc.pid || pdoc.docId}`;
        const roleZh = role === 'maintainer' ? '题目维护者' : role === 'author' ? '出题人' : '验题人';
        const mutationId = deriveAclRequestId(
            requestId,
            'problem-permit-grant',
            domainId,
            pdoc.docId,
            role,
            targetUids.join(','),
        );
        let deniedInsideClaim = false;
        let duplicateAuthorInsideClaim = false;
        await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'permit-grant',
            async (claim) => {
                const currentPdoc = await ProblemModel.get(domainId, pdoc.docId);
                if (!currentPdoc) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during permit grant`);
                const currentAllowed = grantableProblemRoles(this.user, currentPdoc);
                const maintainerInvolved = role === 'maintainer' || (await targetHasMaintainerSource(domainId, currentPdoc.docId, targetUids));
                const managedMaintainerInvolved = currentPdoc.authoringMode === 'managed' && maintainerInvolved;
                if (
                    !currentAllowed.includes(role as PermitRole) ||
                    !canActorGrantProblemCapabilities(this.user, currentPdoc, targetUids, requestedCapabilities) ||
                    (maintainerInvolved &&
                        (!ProblemModel.canManageProblemMaintainers(this.user, currentPdoc) ||
                            (managedMaintainerInvolved && claim.capability !== 'publish')))
                ) {
                    deniedInsideClaim = true;
                    return;
                }
                if (
                    currentPdoc.authoringMode === 'managed' &&
                    role === 'author' &&
                    (await hasOtherManagedAuthor(domainId, currentPdoc.docId, targetUids))
                ) {
                    duplicateAuthorInsideClaim = true;
                    return;
                }
                // Persist the audit intent before the ACL mutation. A failed
                // Oplog write must never leave a newly active role behind.
                await OplogModel.log(this as any, 'problem.permit.grant', {
                    problemId: pdoc.docId,
                    targetUids,
                    role,
                    ...(parsedCapSelection.preset ? { preset: parsedCapSelection.preset } : {}),
                    ...(parsedCapSelection.capabilities ? { capabilities: parsedCapSelection.capabilities } : {}),
                    action: 'grant',
                    result: 'attempt',
                    requestId: mutationId,
                });
                // Execute sequentially in sorted UID order so concurrent grants never contend on
                // the same ProblemDoc or outlive a failed write claim.
                for (const targetUid of targetUids) {
                    await permitsModel.grant(domainId, pdoc.docId, targetUid, role as PermitRole, this.user._id, {
                        note,
                        ...(parsedCapSelection.capabilities ? { capabilities: parsedCapSelection.capabilities } : {}),
                        ...(parsedCapSelection.preset ? { preset: parsedCapSelection.preset } : {}),
                        requestId: `${mutationId}:${targetUid}`,
                        writeClaimRequestId: claim.requestId,
                    });
                }
                logger.info(
                    'Problem permit changed domain=%s pid=%d actor=%d role=%s action=grant targets=%o result=success',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    role,
                    targetUids,
                );
            },
            { requestId: mutationId, capability: permitWriteCapability(initialManagedMaintainerInvolved, initialMaintainerTarget) },
        );
        if (duplicateAuthorInsideClaim) {
            throw new ValidationError(
                'role',
                null,
                localizedErrorText`托管题仅允许存在唯一主创出题人，如需多人协作请授予细粒度编辑权限或由管理员先调整原出题人`,
            );
        }
        if (deniedInsideClaim) {
            if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'grant', role as PermitRole);
            throw new PermissionError(localizedErrorText`无权授予或覆盖该题目角色`);
        }
        await runBounded(targetUids, MAX_PERMIT_NOTIFICATION_CONCURRENCY, async (targetUid) => {
            const pairRequestId = `${mutationId}:${targetUid}`;
            const msg = `[krypton] 你被 ${this.user.uname} 邀请成为题目 ${pdoc.title} 的 ${roleZh}：${link}${note ? `\n附言：${note}` : ''}`;
            try {
                await MessageModel.send(this.user._id, targetUid, msg, MessageModel.FLAG_UNREAD);
            } catch (error) {
                logger.error(
                    'notification failed requestId=%s domain=%s pid=%d uid=%d error=%s',
                    pairRequestId,
                    domainId,
                    pdoc.docId,
                    targetUid,
                    error,
                );
            }
        });
        this.response.body = { success: true, count: targetUids.length, requestId: mutationId };
    }
}

class ProblemPermitRevokeHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    @param('permitId', Types.ObjectId)
    @param('requestId', Types.String, true)
    async post(args: { domainId?: unknown }, pid: number, permitId: ObjectId, requestId: string | undefined) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        assertManagedPermitBody(this, pdoc, ['permitId', 'requestId']);
        const row = await permitsColl.findOne({
            domainId,
            _id: permitId,
            pid: pdoc.docId,
            active: canonicalActiveFilter(),
        });
        if (!row) throw permitNotFound();
        const isSelf = row.uid === this.user._id;
        const canSelfRevoke = isSelf && (pdoc.authoringMode !== 'managed' || row.role !== 'maintainer');
        const initialMaintainerTarget = row.role === 'maintainer' || (await targetHasMaintainerSource(domainId, pdoc.docId, [row.uid]));
        const initialManagedMaintainerInvolved = pdoc.authoringMode === 'managed' && initialMaintainerTarget;
        const canManageInitialRole = initialManagedMaintainerInvolved
            ? ProblemModel.canManageProblemMaintainers(this.user, pdoc)
            : canSelfRevoke ||
              (initialMaintainerTarget
                  ? ProblemModel.canManageProblemMaintainers(this.user, pdoc)
                  : canRevokeProblemRole(this.user, pdoc, row.role));
        if (!canManageInitialRole || (initialManagedMaintainerInvolved && !ProblemModel.canPublishProblem(this.user, pdoc))) {
            if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'revoke', row.role);
            throw new PermissionError(localizedErrorText`无权撤销该权限`);
        }
        const mutationId = deriveAclRequestId(requestId, 'problem-permit-revoke', domainId, pdoc.docId, row.uid);
        let deniedInsideClaim: PermitRole | null = null;
        let missingInsideClaim = false;
        await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'permit-revoke',
            async (claim) => {
                const [currentPdoc, currentRow] = await Promise.all([
                    ProblemModel.get(domainId, pdoc.docId),
                    permitsColl.findOne({
                        domainId,
                        _id: permitId,
                        pid: pdoc.docId,
                        active: canonicalActiveFilter(),
                    }),
                ]);
                if (!currentPdoc) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during permit revoke`);
                if (!currentRow) {
                    missingInsideClaim = true;
                    return;
                }
                const currentIsSelf = currentRow.uid === this.user._id;
                const currentCanSelfRevoke = currentIsSelf && (currentPdoc.authoringMode !== 'managed' || currentRow.role !== 'maintainer');
                const maintainerTarget =
                    currentRow.role === 'maintainer' || (await targetHasMaintainerSource(domainId, currentPdoc.docId, [currentRow.uid]));
                const managedMaintainerInvolved = currentPdoc.authoringMode === 'managed' && maintainerTarget;
                const allowed = managedMaintainerInvolved
                    ? ProblemModel.canManageProblemMaintainers(this.user, currentPdoc) && claim.capability === 'publish'
                    : currentCanSelfRevoke ||
                      (maintainerTarget
                          ? ProblemModel.canManageProblemMaintainers(this.user, currentPdoc)
                          : canRevokeProblemRole(this.user, currentPdoc, currentRow.role));
                if (!allowed) {
                    deniedInsideClaim = currentRow.role;
                    return;
                }
                // See grant: audit persistence is part of the precondition,
                // not a fallible step after the canonical ACL has changed.
                await OplogModel.log(this as any, 'problem.permit.revoke', {
                    problemId: pdoc.docId,
                    targetUid: currentRow.uid,
                    role: currentRow.role,
                    action: 'revoke',
                    result: 'attempt',
                    requestId: mutationId,
                });
                await permitsModel.revoke(domainId, permitId, {
                    requestId: mutationId,
                    actor: this.user._id,
                    writeClaimRequestId: claim.requestId,
                });
                logger.info(
                    'Problem permit changed domain=%s pid=%d actor=%d role=%s action=revoke target=%d result=success',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    currentRow.role,
                    currentRow.uid,
                );
            },
            {
                requestId: mutationId,
                selfRevokeUid: canSelfRevoke && !initialManagedMaintainerInvolved ? row.uid : undefined,
                capability: permitWriteCapability(initialManagedMaintainerInvolved, initialMaintainerTarget && !canSelfRevoke),
            },
        );
        if (missingInsideClaim) throw permitNotFound();
        if (deniedInsideClaim) {
            await logManagedPermitDenied(this, pdoc, 'revoke', deniedInsideClaim);
            throw new PermissionError(localizedErrorText`无权撤销该题目角色`);
        }
        this.response.body = { success: true, requestId: mutationId };
    }
}

const CONTRIBUTION_SCOPES: ProblemContributionScope[] = ['data', 'tag'];
const CONTRIBUTION_STATUSES: ProblemContributionStatus[] = ['pending', 'completed'];
const MAX_CONTRIBUTION_BATCH_SIZE = 100;

function deriveContributionMutationId(requestId: string, operation: string, ...identity: unknown[]): string {
    return deriveAclRequestId(undefined, operation, ...identity, requestId.trim());
}

function parseContributionScopes(raw: string): ProblemContributionScope[] {
    const scopes = [
        ...new Set(
            raw
                .split(',')
                .map((scope) => scope.trim())
                .filter(Boolean),
        ),
    ];
    if (!scopes.length || scopes.some((scope) => !CONTRIBUTION_SCOPES.includes(scope as ProblemContributionScope))) {
        throw new ValidationError('scopes', null, localizedErrorText`scopes 必须是 data、tag 或二者`);
    }
    return scopes as ProblemContributionScope[];
}

/** A partial batch may have different unfinished scopes on each problem. */
function contributionScopesByPid(pids: number[], common: string | undefined, byPid: string | undefined) {
    if (byPid === undefined) {
        const scopes = parseContributionScopes(common || '');
        return new Map(pids.map((pid) => [pid, scopes]));
    }
    if (common !== undefined) throw new ValidationError('scopesByPid');
    let parsed: unknown;
    try {
        parsed = JSON.parse(byPid);
    } catch {
        throw new ValidationError('scopesByPid');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length !== pids.length) {
        throw new ValidationError('scopesByPid');
    }
    const result = new Map<number, ProblemContributionScope[]>();
    for (const pid of pids) {
        const raw = (parsed as Record<string, unknown>)[pid];
        if (typeof raw !== 'string') throw new ValidationError('scopesByPid');
        result.set(pid, parseContributionScopes(raw));
    }
    return result;
}

function parseExpectedContributionRevisions(raw: string, pids: number[]): Map<number, number> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new ValidationError('expectedRevisions', null, localizedErrorText`expectedRevisions 必须是合法 JSON 对象`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ValidationError('expectedRevisions', null, localizedErrorText`expectedRevisions 必须是题号到 revision 的对象`);
    }
    const requested = new Set(pids.map(String));
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length !== requested.size || entries.some(([pid]) => !requested.has(pid))) {
        throw new ValidationError('expectedRevisions', null, localizedErrorText`expectedRevisions 必须与本次题目列表完全一致`);
    }
    const result = new Map<number, number>();
    for (const [pid, revision] of entries) {
        if (!Number.isSafeInteger(revision) || Number(revision) < 0) {
            throw new ValidationError('expectedRevisions', null, localizedErrorText`题目 ${pid} 的 revision 无效`);
        }
        result.set(Number(pid), Number(revision));
    }
    return result;
}

async function auditContributionDenied(handler: Handler, pdoc: any, targetUid: number, scope: string, stage: string, requestId: string) {
    logger.warn(
        'Problem contribution denied domain=%s pid=%d actor=%d target=%d scope=%s stage=%s result=denied requestId=%s',
        pdoc.domainId,
        pdoc.docId,
        handler.user._id,
        targetUid,
        scope,
        stage,
        requestId,
    );
    await OplogModel.log(handler as any, 'problem.contribution.denied', {
        domainId: pdoc.domainId,
        problemId: pdoc.docId,
        actor: handler.user._id,
        targetUid,
        scope,
        stage,
        result: 'denied',
        requestId,
    });
}

class ProblemContributionHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    async get(args: { domainId?: unknown }, pid: number) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        if (!ProblemModel.canManageProblemContributions(this.user, pdoc)) {
            throw new PermissionError(localizedErrorText`无权查看此题目的贡献分工`);
        }
        const rows = await permitsModel.listContributionsForProblem(domainId, pdoc.docId);
        const uids = [...new Set(rows.flatMap((row) => [row.uid, row.assignedBy, row.updatedBy]))];
        const udict = await UserModel.getList(domainId, uids);
        this.response.body = { contributions: rows, udict };
    }

    @param('pid', Types.UnsignedInt)
    @param('uid', Types.PositiveInt)
    @param('scope', Types.String)
    @param('note', Types.String, true)
    @param('requestId', Types.String)
    async post(args: { domainId?: unknown }, pid: number, uid: number, scope: string, note: string, requestId: string) {
        const domainId = authoritativeDomainId(this, args);
        if (!CONTRIBUTION_SCOPES.includes(scope as ProblemContributionScope)) {
            throw new ValidationError('scope', null, localizedErrorText`scope 必须是 data 或 tag`);
        }
        const target = await UserModel.getById(domainId, uid);
        if (!target) throw new ValidationError('uid', null, localizedErrorText`目标用户不存在`);
        if (isVirtualAccount(target)) {
            throw new ValidationError('uid', null, localizedErrorText`不能给虚拟账号分配贡献任务`);
        }
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const mutationId = deriveContributionMutationId(requestId, 'problem-contribution-assign', domainId, pdoc.docId, uid, scope);
        const requiredScopeCapabilities = contributionScopeCapabilities([scope as ProblemContributionScope]);
        if (
            !ProblemModel.canManageProblemContributions(this.user, pdoc) ||
            !canActorGrantProblemCapabilities(this.user, pdoc, [uid], requiredScopeCapabilities)
        ) {
            await auditContributionDenied(this, pdoc, uid, scope, 'authorize-assign', mutationId);
            throw new PermissionError(localizedErrorText`无权分配此题目的贡献范围`);
        }
        let deniedInsideClaim = false;
        const applied = await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'contribution-assign',
            async (claim) => {
                const current = await ProblemModel.get(domainId, pdoc.docId);
                if (!current) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during contribution assign`);
                if (
                    !ProblemModel.canManageProblemContributions(this.user, current) ||
                    !canActorGrantProblemCapabilities(this.user, current, [uid], requiredScopeCapabilities)
                ) {
                    deniedInsideClaim = true;
                    return;
                }
                await OplogModel.log(this as any, 'problem.contribution.assign', {
                    problemId: pdoc.docId,
                    targetUid: uid,
                    scope,
                    note: note || '',
                    requestId: mutationId,
                    result: 'attempt',
                });
                const result = await permitsModel.assignContributionWithResult({
                    domainId,
                    pid: pdoc.docId,
                    uid,
                    scope: scope as ProblemContributionScope,
                    actor: this.user._id,
                    note,
                    requestId: mutationId,
                    writeClaimRequestId: claim.requestId,
                });
                logger.info(
                    'Problem contribution domain=%s pid=%d actor=%d target=%d scope=%s stage=assign result=%s requestId=%s',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    uid,
                    scope,
                    result.applied ? 'applied' : 'replay',
                    mutationId,
                );
                return result.applied;
            },
            { requestId: mutationId, capability: 'contributions' },
        );
        if (deniedInsideClaim) {
            await auditContributionDenied(this, pdoc, uid, scope, 'claim-assign', mutationId);
            throw new PermissionError(localizedErrorText`无权分配此题目的贡献范围`);
        }
        this.response.body = { success: true, requestId: mutationId };
        if (!applied) return;
        const scopeZh = scope === 'data' ? '数据贡献者' : '标签贡献者';
        try {
            await MessageModel.send(
                this.user._id,
                uid,
                `[krypton] 你被 ${this.user.uname} 分配为题目 ${pdoc.title} 的${scopeZh}：/p/${pdoc.pid || pdoc.docId}${note ? `\n附言：${note}` : ''}`,
                MessageModel.FLAG_UNREAD,
            );
        } catch (error) {
            logger.error(
                'contribution notification failed requestId=%s domain=%s pid=%d uid=%d scope=%s error=%o',
                mutationId,
                domainId,
                pdoc.docId,
                uid,
                scope,
                error,
            );
        }
    }
}

class ProblemContributionRevokeHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    @param('uid', Types.PositiveInt)
    @param('scope', Types.String)
    @param('requestId', Types.String)
    async post(args: { domainId?: unknown }, pid: number, uid: number, scope: string, requestId: string) {
        const domainId = authoritativeDomainId(this, args);
        if (!CONTRIBUTION_SCOPES.includes(scope as ProblemContributionScope)) throw new ValidationError('scope');
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const mutationId = deriveContributionMutationId(requestId, 'problem-contribution-revoke', domainId, pdoc.docId, uid, scope);
        if (!ProblemModel.canManageProblemContributions(this.user, pdoc)) {
            await auditContributionDenied(this, pdoc, uid, scope, 'authorize-revoke', mutationId);
            throw new PermissionError(localizedErrorText`无权撤销此题目的贡献范围`);
        }
        let deniedInsideClaim = false;
        await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'contribution-revoke',
            async (claim) => {
                const current = await ProblemModel.get(domainId, pdoc.docId);
                if (!current) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during contribution revoke`);
                if (!ProblemModel.canManageProblemContributions(this.user, current)) {
                    deniedInsideClaim = true;
                    return;
                }
                await OplogModel.log(this as any, 'problem.contribution.revoke', {
                    problemId: pdoc.docId,
                    targetUid: uid,
                    scope,
                    requestId: mutationId,
                    result: 'attempt',
                });
                await permitsModel.revokeContribution({
                    domainId,
                    pid: pdoc.docId,
                    uid,
                    scope: scope as ProblemContributionScope,
                    actor: this.user._id,
                    requestId: mutationId,
                    writeClaimRequestId: claim.requestId,
                });
                logger.info(
                    'Problem contribution changed domain=%s pid=%d actor=%d target=%d scope=%s stage=revoke result=success requestId=%s',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    uid,
                    scope,
                    mutationId,
                );
            },
            { requestId: mutationId, capability: 'contributions' },
        );
        if (deniedInsideClaim) {
            await auditContributionDenied(this, pdoc, uid, scope, 'claim-revoke', mutationId);
            throw new PermissionError(localizedErrorText`无权撤销此题目的贡献范围`);
        }
        this.response.body = { success: true, requestId: mutationId };
    }
}

class ProblemContributionBulkHandler extends Handler {
    @param('pids', Types.NumericArray)
    @param('expectedRevisions', Types.String)
    @param('uid', Types.PositiveInt)
    @param('scopes', Types.String, true)
    @param('note', Types.String, true)
    @param('requestId', Types.String)
    @param('role', Types.String, true)
    @param('scopesByPid', Types.String, true)
    async post(
        args: { domainId?: unknown },
        pids: number[],
        expectedRevisionsRaw: string,
        uid: number,
        scopesRaw: string | undefined,
        note: string,
        requestId: string,
        role: string | undefined,
        scopesByPidRaw?: string,
    ) {
        const domainId = authoritativeDomainId(this, args);
        const batchRequestId = requestId.trim();
        if (!batchRequestId) throw new ValidationError('requestId', null, localizedErrorText`requestId 不能为空`);
        if (!pids.length || pids.length > MAX_CONTRIBUTION_BATCH_SIZE) {
            throw new ValidationError('pids', null, localizedErrorText`每次必须选择 1-${MAX_CONTRIBUTION_BATCH_SIZE} 道题`);
        }
        if (new Set(pids).size !== pids.length || pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
            throw new ValidationError('pids', null, localizedErrorText`pids 必须是互不重复的正整数`);
        }
        const requestedRole = role?.trim() || '';
        if (requestedRole && requestedRole !== 'verifier') {
            throw new ValidationError('role', null, localizedErrorText`role 只能是 verifier`);
        }
        const assigningVerifier = requestedRole === 'verifier';
        if (assigningVerifier && (scopesRaw?.trim() || scopesByPidRaw !== undefined)) {
            throw new ValidationError('scopes', null, localizedErrorText`只读验题人分配不能同时携带贡献范围`);
        }
        const scopesByPid = assigningVerifier ? null : contributionScopesByPid(pids, scopesRaw, scopesByPidRaw);
        const expectedRevisions = parseExpectedContributionRevisions(expectedRevisionsRaw, pids);
        const target = await UserModel.getById(domainId, uid);
        if (!target) throw new ValidationError('uid', null, localizedErrorText`目标用户不存在`);
        if (isVirtualAccount(target)) {
            throw new ValidationError('uid', null, localizedErrorText`不能给虚拟账号分配协作或验题任务`);
        }
        await ProblemModel.refreshProblemAcl(this.user, domainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        ProblemModel.assertProblemAclDomain(this.user, domainId);

        const fetchedPreflight = await DocumentModel.getMulti(
            domainId,
            DocumentModel.TYPE_PROBLEM,
            { docId: { $in: pids } },
            BULK_PROBLEM_ACL_PROJECTION as any,
        ).toArray();
        const preflightByDocId = new Map<number, any>(fetchedPreflight.map((doc: any) => [doc.docId, doc]));
        const preflight: Array<{ pdoc: any; revision: number; scopes: ProblemContributionScope[] }> = [];
        for (const pid of pids) {
            const scopes = scopesByPid ? scopesByPid.get(pid)! : [];
            const pdoc = preflightByDocId.get(pid);
            if (!pdoc) throw localizeError(new NotFoundError(`题目 ${pid} 不存在`), '题目 {0} 不存在', pid);
            const revision = Number(pdoc.structureRevision ?? 0);
            if (!Number.isSafeInteger(revision) || revision < 0 || revision !== expectedRevisions.get(pid)) {
                throw new ValidationError('expectedRevisions', null, localizedErrorText`题目 ${pdoc.pid || pid} 已发生变化，请刷新后重试`);
            }
            const allowed = assigningVerifier
                ? canBulkAssignVerifier(this.user, pdoc) &&
                  canActorGrantProblemCapabilities(this.user, pdoc, [uid], PROBLEM_COLLAB_PRESET_CAPABILITIES.verifier)
                : ProblemModel.canManageProblemContributions(this.user, pdoc) &&
                  canActorGrantProblemCapabilities(this.user, pdoc, [uid], contributionScopeCapabilities(scopes));
            if (!allowed) {
                await auditContributionDenied(this, pdoc, uid, assigningVerifier ? 'verifier' : scopes.join(','), 'bulk-preflight', batchRequestId);
                throw new PermissionError(
                    assigningVerifier
                        ? localizedErrorText`无权分配题目 ${pdoc.pid || pid} 的只读验题人`
                        : localizedErrorText`无权分配题目 ${pdoc.pid || pid} 的贡献范围`,
                );
            }
            preflight.push({ pdoc, revision, scopes });
        }

        if (assigningVerifier) {
            await this.assignVerifierBatch(domainId, preflight, uid, note, batchRequestId);
            return;
        }

        const succeededPids: number[] = [];
        const failed: Array<{
            pid: number;
            publicPid: string;
            completedScopes: ProblemContributionScope[];
            scope: ProblemContributionScope;
        }> = [];
        const notified: Array<{ pdoc: any; scopes: ProblemContributionScope[] }> = [];
        for (const { pdoc, revision, scopes } of preflight) {
            const completedScopes: ProblemContributionScope[] = [];
            const addedScopes: ProblemContributionScope[] = [];
            const claimRequestId =
                scopes.length === 1
                    ? deriveContributionMutationId(batchRequestId, 'problem-contribution-assign', domainId, pdoc.docId, uid, scopes[0])
                    : deriveContributionMutationId(
                          batchRequestId,
                          'problem-contribution-assign-batch',
                          domainId,
                          pdoc.docId,
                          uid,
                          scopes.slice().sort().join(','),
                      );
            let rejected: Error | null = null;
            let pidFailed = false;
            let failedScope: ProblemContributionScope | null = null;
            let failedMutationId = claimRequestId;
            try {
                await ProblemModel.withAuthorizedWriteClaim(
                    domainId,
                    pdoc.docId,
                    this.user,
                    'contribution-assign',
                    async (claim) => {
                        const current = await ProblemModel.get(domainId, pdoc.docId, BULK_PROBLEM_ACL_PROJECTION as any, true);
                        if (!current) {
                            failedScope = scopes[0];
                            failedMutationId = deriveContributionMutationId(
                                batchRequestId,
                                'problem-contribution-assign',
                                domainId,
                                pdoc.docId,
                                uid,
                                scopes[0],
                            );
                            rejected = new Error(`题目 ${pdoc.pid || pdoc.docId} 在写入前已不存在`);
                            return;
                        }
                        if (Number(current.structureRevision ?? 0) !== revision) {
                            failedScope = scopes[0];
                            failedMutationId = deriveContributionMutationId(
                                batchRequestId,
                                'problem-contribution-assign',
                                domainId,
                                current.docId,
                                uid,
                                scopes[0],
                            );
                            rejected = new Error(`题目 ${current.pid || current.docId} 在预检后发生变化`);
                            return;
                        }
                        if (
                            !ProblemModel.canManageProblemContributions(this.user, current) ||
                            !canActorGrantProblemCapabilities(this.user, current, [uid], contributionScopeCapabilities(scopes))
                        ) {
                            failedScope = scopes[0];
                            failedMutationId = deriveContributionMutationId(
                                batchRequestId,
                                'problem-contribution-assign',
                                domainId,
                                current.docId,
                                uid,
                                scopes[0],
                            );
                            rejected = new PermissionError(localizedErrorText`题目 ${current.pid || current.docId} 的管理权限已变化`);
                            return;
                        }
                        for (const scope of scopes) {
                            const mutationId = deriveContributionMutationId(
                                batchRequestId,
                                'problem-contribution-assign',
                                domainId,
                                current.docId,
                                uid,
                                scope,
                            );
                            try {
                                await OplogModel.log(this as any, 'problem.contribution.assign', {
                                    problemId: current.docId,
                                    targetUid: uid,
                                    scope,
                                    note: note || '',
                                    requestId: mutationId,
                                    batchRequestId,
                                    result: 'attempt',
                                });
                                const result = await permitsModel.assignContributionWithResult({
                                    domainId,
                                    pid: current.docId,
                                    uid,
                                    scope,
                                    actor: this.user._id,
                                    note,
                                    requestId: mutationId,
                                    writeClaimRequestId: claim.requestId,
                                });
                                completedScopes.push(scope);
                                if (result.applied) addedScopes.push(scope);
                                logger.info(
                                    'Problem contribution batch domain=%s pid=%d actor=%d target=%d scope=%s result=%s requestId=%s batchRequestId=%s',
                                    domainId,
                                    pdoc.docId,
                                    this.user._id,
                                    uid,
                                    scope,
                                    result.applied ? 'applied' : 'replay',
                                    mutationId,
                                    batchRequestId,
                                );
                            } catch (error) {
                                failedScope = scope;
                                failedMutationId = mutationId;
                                rejected = error instanceof Error ? error : new Error(String(error));
                                break;
                            }
                        }
                    },
                    { requestId: claimRequestId, capability: 'contributions' },
                );
                if (rejected) throw rejected;
            } catch (error) {
                pidFailed = true;
                const failure = error instanceof Error ? error : new Error(String(error));
                const scope = failedScope ?? scopes[completedScopes.length] ?? scopes[0];
                logger.error(
                    'Problem contribution batch failed domain=%s pid=%d actor=%d target=%d scope=%s requestId=%s batchRequestId=%s error=%o',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    uid,
                    scope,
                    failedMutationId,
                    batchRequestId,
                    failure,
                );
                failed.push({
                    pid: pdoc.docId,
                    publicPid: String(pdoc.pid || pdoc.docId),
                    completedScopes: [...completedScopes],
                    scope,
                });
            }
            if (addedScopes.length) notified.push({ pdoc, scopes: addedScopes });
            if (!pidFailed && completedScopes.length === scopes.length) succeededPids.push(pdoc.docId);
        }

        if (notified.length) {
            const scopeLabel = (scope: ProblemContributionScope) => (scope === 'data' ? '数据' : '标签');
            const lines = notified.map(
                ({ pdoc, scopes: completed }) => `- ${pdoc.pid || pdoc.docId} ${pdoc.title || '未命名题目'}：${completed.map(scopeLabel).join('、')}`,
            );
            try {
                await MessageModel.send(
                    this.user._id,
                    uid,
                    `[krypton] ${this.user.uname} 为你分配了出题协作任务：\n${lines.join('\n')}${note ? `\n附言：${note}` : ''}`,
                    MessageModel.FLAG_UNREAD,
                );
            } catch (error) {
                logger.error(
                    'contribution batch notification failed batchRequestId=%s domain=%s uid=%d pids=%o error=%o',
                    batchRequestId,
                    domainId,
                    uid,
                    notified.map(({ pdoc }) => pdoc.docId),
                    error,
                );
            }
        }

        if (!failed.length) {
            this.response.body = { success: true, requestId: batchRequestId, succeededPids, failed: [] };
            return;
        }

        const transport = this.resolveErrorTransport(
            new ProblemContributionBatchError(batchRequestId, failed.map(({ publicPid, scope }) => `${publicPid}/${scope}`).join('；')),
            'api',
        );
        this.response.status = 500;
        this.response.body = {
            success: false,
            requestId: batchRequestId,
            succeededPids,
            failed: failed.map((failure) => ({ ...failure, message: transport.error.message })),
            error: transport.error,
        };
    }

    private async assignVerifierBatch(
        domainId: string,
        preflight: Array<{ pdoc: any; revision: number }>,
        uid: number,
        note: string,
        batchRequestId: string,
    ) {
        type ResultStatus = 'applied' | 'already-present' | 'conflict-higher-role' | 'failed';
        const results: Array<{ pid: number; publicPid: string; status: ResultStatus }> = [];
        const applied: any[] = [];

        for (const { pdoc, revision } of preflight) {
            const mutationId = deriveAclRequestId(undefined, 'problem-verifier-bulk-grant', domainId, pdoc.docId, uid, batchRequestId);
            let status: ResultStatus = 'failed';
            try {
                status = await ProblemModel.withAuthorizedWriteClaim<ResultStatus>(
                    domainId,
                    pdoc.docId,
                    this.user,
                    'permit-grant',
                    async (claim) => {
                        const current = await ProblemModel.get(domainId, pdoc.docId, BULK_PROBLEM_ACL_PROJECTION as any, true);
                        if (!current) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during verifier batch`);
                        if (Number(current.structureRevision ?? 0) !== revision) {
                            throw new ValidationError(
                                'expectedRevisions',
                                null,
                                localizedErrorText`题目 ${current.pid || current.docId} 在预检后发生变化`,
                            );
                        }
                        if (
                            !canBulkAssignVerifier(this.user, current) ||
                            !canActorGrantProblemCapabilities(this.user, current, [uid], PROBLEM_COLLAB_PRESET_CAPABILITIES.verifier)
                        ) {
                            throw new PermissionError(localizedErrorText`题目 ${current.pid || current.docId} 的分配权限已变化`);
                        }

                        const roles = await activeProblemRoles(domainId, current.docId, uid);
                        let result: ResultStatus;
                        if (uid === current.owner || roles.has('author') || roles.has('maintainer')) {
                            result = 'conflict-higher-role';
                        } else if (roles.has('verifier')) {
                            result = 'already-present';
                        } else {
                            result = 'applied';
                        }

                        await OplogModel.log(this as any, 'problem.permit.bulk-grant', {
                            problemId: current.docId,
                            targetUid: uid,
                            role: 'verifier',
                            action: 'grant',
                            result: result === 'applied' ? 'attempt' : result,
                            requestId: mutationId,
                            batchRequestId,
                        });
                        if (result === 'applied') {
                            await permitsModel.grant(domainId, current.docId, uid, 'verifier', this.user._id, {
                                note,
                                requestId: mutationId,
                                writeClaimRequestId: claim.requestId,
                            });
                        }
                        return result;
                    },
                    { requestId: mutationId, capability: 'collaborators' },
                );
                if (status === 'applied') applied.push(pdoc);
                logger.info(
                    'Problem verifier batch domain=%s pid=%d actor=%d target=%d status=%s requestId=%s batchRequestId=%s',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    uid,
                    status,
                    mutationId,
                    batchRequestId,
                );
            } catch (error) {
                status = 'failed';
                logger.error(
                    'Problem verifier batch failed domain=%s pid=%d actor=%d target=%d requestId=%s batchRequestId=%s error=%o',
                    domainId,
                    pdoc.docId,
                    this.user._id,
                    uid,
                    mutationId,
                    batchRequestId,
                    error,
                );
            }
            results.push({ pid: pdoc.docId, publicPid: String(pdoc.pid || pdoc.docId), status });
        }

        const retryPids = results.filter((result) => result.status === 'failed').map((result) => result.pid);
        await OplogModel.log(this as any, 'problem.permit.bulk-grant-summary', {
            targetUid: uid,
            role: 'verifier',
            action: 'summary',
            batchRequestId,
            results,
            retryPids,
        });

        if (applied.length) {
            const lines = applied.map((pdoc) => `- ${pdoc.pid || pdoc.docId} ${pdoc.title || '未命名题目'}`);
            try {
                await MessageModel.send(
                    this.user._id,
                    uid,
                    `[krypton] ${this.user.uname} 为你分配了只读验题任务：\n${lines.join('\n')}${note ? `\n附言：${note}` : ''}`,
                    MessageModel.FLAG_UNREAD,
                );
            } catch (error) {
                logger.error(
                    'verifier batch notification failed batchRequestId=%s domain=%s uid=%d pids=%o error=%o',
                    batchRequestId,
                    domainId,
                    uid,
                    applied.map((pdoc) => pdoc.docId),
                    error,
                );
            }
        }

        if (retryPids.length) this.response.status = 207;
        this.response.body = { success: retryPids.length === 0, requestId: batchRequestId, results, retryPids };
    }
}

class ProblemContributionStatusHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    @param('scope', Types.String)
    @param('status', Types.String)
    @param('uid', Types.PositiveInt, true)
    @param('requestId', Types.String)
    async post(args: { domainId?: unknown }, pid: number, scope: string, status: string, uid: number | undefined, requestId: string) {
        const domainId = authoritativeDomainId(this, args);
        if (!CONTRIBUTION_SCOPES.includes(scope as ProblemContributionScope)) throw new ValidationError('scope');
        if (!CONTRIBUTION_STATUSES.includes(status as ProblemContributionStatus)) throw new ValidationError('status');
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const managerAction = status === 'pending';
        const targetUid = uid ?? this.user._id;
        if (managerAction && uid === undefined) throw new ValidationError('uid', null, localizedErrorText`重开任务必须指定目标用户`);
        if (!managerAction && targetUid !== this.user._id) throw new PermissionError(localizedErrorText`只能完成自己的贡献任务`);
        if (managerAction && !ProblemModel.canManageProblemContributions(this.user, pdoc)) {
            throw new PermissionError(localizedErrorText`无权重开此题目的贡献任务`);
        }
        const rows = await permitsModel.listContributionsForProblem(domainId, pdoc.docId);
        const row = rows.find((item) => item.uid === targetUid && item.scope === scope && item.active);
        const mutationId = deriveContributionMutationId(requestId, 'problem-contribution-status', domainId, pdoc.docId, targetUid, scope, status);
        if (!row) {
            await auditContributionDenied(this, pdoc, targetUid, scope, 'authorize-status', mutationId);
            throw new PermissionError(localizedErrorText`当前没有这项贡献任务`);
        }
        await OplogModel.log(this as any, 'problem.contribution.status', {
            domainId,
            problemId: pdoc.docId,
            actor: this.user._id,
            targetUid,
            scope,
            status,
            stage: status,
            requestId: mutationId,
            result: 'attempt',
        });
        let deniedInsideClaim = false;
        await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'contribution-status',
            async (claim) => {
                const current = await ProblemModel.get(domainId, pdoc.docId);
                if (!current || (managerAction && !ProblemModel.canManageProblemContributions(this.user, current))) {
                    deniedInsideClaim = true;
                    return;
                }
                await permitsModel.setContributionStatus({
                    domainId,
                    pid: pdoc.docId,
                    uid: targetUid,
                    scope: scope as ProblemContributionScope,
                    status: status as ProblemContributionStatus,
                    actor: this.user._id,
                    requestId: mutationId,
                    writeClaimRequestId: claim.requestId,
                });
            },
            { requestId: mutationId, capability: managerAction ? 'contributions' : (scope as ProblemContributionScope) },
        );
        if (deniedInsideClaim) {
            await auditContributionDenied(this, pdoc, targetUid, scope, 'claim-status', mutationId);
            throw new PermissionError(localizedErrorText`无权更新此题目的贡献任务`);
        }
        logger.info(
            'Problem contribution changed domain=%s pid=%d actor=%d target=%d scope=%s stage=%s result=success requestId=%s',
            domainId,
            pdoc.docId,
            this.user._id,
            targetUid,
            scope,
            status,
            mutationId,
        );
        this.response.body = { success: true, requestId: mutationId };
    }
}

class ContestVerifierAddHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('uid', Types.PositiveInt)
    @param('role', Types.String, true)
    @param('note', Types.String, true)
    @param('requestId', Types.String, true)
    async post(args: { domainId?: unknown }, tid: ObjectId, uid: number, role: string, note: string, requestId: string | undefined) {
        const domainId = authoritativeDomainId(this, args);
        const r = (role || 'verifier') as ContestPermitRole;
        if (!CONTEST_ROLES.includes(r)) {
            throw new ValidationError('role', null, localizedErrorText`role 必须是 verifier 或 maintainer`);
        }
        const mutationId = deriveAclRequestId(requestId, 'contest-permit-grant', domainId, tid.toHexString(), uid, r);
        const current = await withContestEditBoundary(domainId, tid, async () => {
            let tdoc = await ContestModel.get(domainId, tid);
            if (!tdoc) throw contestNotFound();
            await hideAssignRestrictedContest(domainId, tdoc, this.user);
            if (!canManageContestVerifiers(this.user, tdoc)) {
                throw new PermissionError(localizedErrorText`无权管理此比赛的验题人`);
            }
            const target = await UserModel.getById(domainId, uid);
            if (!target) throw new ValidationError('uid', null, localizedErrorText`目标用户不存在`);
            if (isVirtualAccount(target)) {
                throw new ValidationError('uid', null, localizedErrorText`不能将虚拟账号添加为比赛验题人`);
            }
            if (uid === tdoc.owner) {
                throw new ValidationError('uid', null, localizedErrorText`不能给比赛作者自己授权`);
            }
            if (r === 'maintainer' && (tdoc.pids || []).length) {
                const managed = await DocumentModel.getMulti(
                    domainId,
                    DocumentModel.TYPE_PROBLEM,
                    { docId: { $in: tdoc.pids }, authoringMode: 'managed' },
                    ['_id'] as any,
                )
                    .limit(1)
                    .toArray();
                if (managed.length) {
                    throw new ValidationError('role', null, localizedErrorText`托管题维护者必须由系统管理员逐题直接授予`);
                }
            }
            const verifiers = tdoc.verifiers || [];
            if (!verifiers.includes(uid)) {
                // Add to contest verifier list + auto-include in assign so the
                // user can also enter the contest page if it's restricted.
                const newVerifiers = [...verifiers, uid];
                const $set: any = { verifiers: newVerifiers };
                const assign = tdoc.assign as any[];
                if (Array.isArray(assign) && assign.length && !assign.includes(uid)) {
                    $set.assign = [...assign, uid];
                }
                tdoc = await ContestModel.edit(domainId, tid, $set);
            }
            await permitsModel.grantBulkViaContest(domainId, tdoc.pids, uid, r, this.user._id, tid, { requestId: mutationId, note });
            return tdoc;
        });
        const link = `/contest/${tid.toHexString()}`;
        const roleZh = r === 'maintainer' ? '比赛维护者' : '验比赛人';
        const problemCount = current.pids.length;
        const msg =
            `[krypton] 你被 ${this.user.uname} 邀请成为比赛 ${current.title} 的 ${roleZh}` +
            `（共 ${problemCount} 题）：${link}${note ? `\n附言：${note}` : ''}`;
        try {
            await MessageModel.send(this.user._id, uid, msg, MessageModel.FLAG_UNREAD);
        } catch (error) {
            logger.error(
                'notification failed requestId=%s domain=%s contest=%s uid=%d error=%s',
                mutationId,
                domainId,
                tid.toHexString(),
                uid,
                error,
            );
        }
        this.response.body = { success: true, requestId: mutationId };
    }
}

class ContestVerifierRemoveHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('uid', Types.PositiveInt)
    @param('requestId', Types.String, true)
    async post(args: { domainId?: unknown }, tid: ObjectId, uid: number, requestId: string | undefined) {
        const domainId = authoritativeDomainId(this, args);
        const mutationId = deriveAclRequestId(requestId, 'contest-permit-revoke', domainId, tid.toHexString(), uid);
        await withContestEditBoundary(domainId, tid, async () => {
            const tdoc = await ContestModel.get(domainId, tid);
            if (!tdoc) throw contestNotFound();
            const isSelf = uid === this.user._id;
            await hideAssignRestrictedContest(domainId, tdoc, this.user);
            if (!isSelf && !canManageContestVerifiers(this.user, tdoc)) {
                throw new PermissionError(localizedErrorText`无权移除该验题人`);
            }
            const verifiers = (tdoc.verifiers || []).filter((u) => u !== uid);
            const teachCollab = globalThis.Hydro?.model?.teachCollaborator;
            if (typeof teachCollab?.getForUser === 'function' && typeof teachCollab?.upsertCollaborator === 'function') {
                const existingCollab = await teachCollab.getForUser(domainId, 30, tid, uid);
                if (existingCollab?.syncProblemVerify === true) {
                    await teachCollab.upsertCollaborator({
                        domainId,
                        docType: 30,
                        docId: tid,
                        uid,
                        capabilities: existingCollab.capabilities,
                        preset: existingCollab.preset,
                        syncProblemVerify: false,
                        source: existingCollab.source,
                        note: existingCollab.note,
                        actorUid: this.user._id,
                        expectedRevision: existingCollab.revision,
                    });
                }
            }
            await permitsModel.revokeContestUser(domainId, tid, uid, {
                requestId: mutationId,
                actor: this.user._id,
            });
            await ContestModel.edit(domainId, tid, { verifiers });
        });
        this.response.body = { success: true, requestId: mutationId };
    }
}

class MyVerifyInboxHandler extends Handler {
    async get(args: { domainId?: unknown }) {
        const domainId = authoritativeDomainId(this, args);
        if (!this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
        const teachCollaboratorModel = (globalThis as {
            Hydro?: {
                model?: {
                    teachCollaborator?: {
                        listActiveForUser?: (domainId: string, uid: number) => Promise<Array<{
                            _id: ObjectId;
                            domainId: string;
                            docType: 30 | 40;
                            docId: ObjectId;
                            uid: number;
                            preset: string;
                            capabilities: string[];
                            syncProblemVerify: boolean;
                            source: string;
                            note?: string;
                            revision: number;
                            grantedBy: number;
                            grantedAt: Date;
                            updatedAt: Date;
                        }>>;
                    };
                };
            };
        }).Hydro?.model?.teachCollaborator;
        const [rows, allContributions, teachCollabRows] = await Promise.all([
            permitsModel.listForUser(domainId, this.user._id),
            permitsModel.listContributionsForUser(domainId, this.user._id),
            typeof teachCollaboratorModel?.listActiveForUser === 'function'
                ? teachCollaboratorModel.listActiveForUser(domainId, this.user._id)
                : Promise.resolve([]),
        ]);
        const contributions = allContributions.filter((row) => row.active);
        const pids = Array.from(new Set([...rows.map((r) => r.pid), ...contributions.map((row) => row.pid)]));
        const granterUids = Array.from(
            new Set([
                ...rows.map((r) => r.grantedBy),
                ...contributions.flatMap((row) => [row.assignedBy, row.updatedBy]),
                ...teachCollabRows.map((row) => row.grantedBy),
            ]),
        );
        // Permit rows reference numeric docIds. Public PID aliases can collide with those keys.
        const [pdict, udict] = await Promise.all([
            ProblemModel.getListViewableAuthorized(domainId, pids, this.user, ProblemModel.PROJECTION_LIST, false, true),
            UserModel.getList(domainId, granterUids),
        ]);
        // Batch contest & training metadata lookups for both viaContest permits and teachCollaborations
        const viaContestByHex = new Map<string, ObjectId>();
        for (const row of rows) {
            const raw = row.viaContest as ObjectId | string | null | undefined;
            if (!raw) continue;
            const hex = typeof (raw as any).toHexString === 'function' ? (raw as ObjectId).toHexString() : String(raw);
            if (!hex || viaContestByHex.has(hex)) continue;
            viaContestByHex.set(hex, raw instanceof ObjectId ? raw : new ObjectId(hex));
        }
        const knownContestCollabHexes = new Set<string>();
        const knownTrainingCollabHexes = new Set<string>();
        const contestLookupByHex = new Map<string, ObjectId>();
        const trainingLookupByHex = new Map<string, ObjectId>();
        for (const row of teachCollabRows) {
            const hex = row.docId.toHexString();
            if (row.docType === 40) {
                knownTrainingCollabHexes.add(hex);
                trainingLookupByHex.set(hex, row.docId);
            } else {
                knownContestCollabHexes.add(hex);
                contestLookupByHex.set(hex, row.docId);
            }
        }
        for (const [hex, id] of viaContestByHex) {
            if (!knownTrainingCollabHexes.has(hex)) contestLookupByHex.set(hex, id);
            if (!knownContestCollabHexes.has(hex)) trainingLookupByHex.set(hex, id);
        }

        const [contestDocs, trainingDocs] = await Promise.all([
            contestLookupByHex.size
                ? DocumentModel.getMulti(
                      domainId,
                      DocumentModel.TYPE_CONTEST,
                      { docId: { $in: [...contestLookupByHex.values()] } },
                      ['docId', 'title', 'rule', 'beginAt', 'endAt'] as any,
                  ).toArray()
                : Promise.resolve([] as any[]),
            trainingLookupByHex.size
                ? DocumentModel.getMulti(
                      domainId,
                      DocumentModel.TYPE_TRAINING,
                      { docId: { $in: [...trainingLookupByHex.values()] } },
                      ['docId', 'title', 'kind'] as any,
                  ).toArray()
                : Promise.resolve([] as any[]),
        ]);

        const contestByHex = new Map<string, any>();
        for (const doc of contestDocs) {
            const hex = doc?.docId?.toHexString?.() || (doc?.docId ? String(doc.docId) : '');
            if (hex) contestByHex.set(hex, doc);
        }
        const trainingByHex = new Map<string, any>();
        for (const doc of trainingDocs) {
            const hex = doc?.docId?.toHexString?.() || (doc?.docId ? String(doc.docId) : '');
            if (!hex) continue;
            const kind = doc.kind;
            if (kind !== undefined && kind !== null && kind !== 'training' && kind !== 'problem_set' && kind !== 'course') continue;
            trainingByHex.set(hex, doc);
        }

        const tdict: Record<string, any> = {};
        for (const tidHex of viaContestByHex.keys()) {
            const contestDoc = contestByHex.get(tidHex);
            if (contestDoc) {
                tdict[tidHex] = {
                    _id: contestDoc.docId,
                    title: contestDoc.title,
                    containerType: 'contest',
                    url: `/contest/${tidHex}`,
                };
                continue;
            }
            const trainingDoc = trainingByHex.get(tidHex);
            if (trainingDoc) {
                const isCourse = trainingDoc.kind === 'course';
                tdict[tidHex] = {
                    _id: trainingDoc.docId,
                    title: trainingDoc.title,
                    containerType: 'practice',
                    url: isCourse ? `/course/${tidHex}` : `/teach/practice/${tidHex}`,
                };
            }
        }

        const now = new Date();
        const teachCollaborations: Array<{
            _id: string;
            docType: 30 | 40;
            docId: string;
            teachType: TeachType;
            title: string;
            status: string;
            preset: string;
            capabilities: string[];
            syncProblemVerify: boolean;
            source: string;
            note: string;
            revision: number;
            grantedBy: number;
            grantedAt: string;
            workbenchUrl: string;
            canSelfRevoke: boolean;
        }> = [];
        for (const row of teachCollabRows) {
            const docIdHex = row.docId.toHexString();
            if (row.docType === 40) {
                const tr = trainingByHex.get(docIdHex);
                if (!tr) continue;
                teachCollaborations.push({
                    _id: row._id.toHexString(),
                    docType: 40,
                    docId: docIdHex,
                    teachType: 'practice',
                    title: tr.title || '未命名练习',
                    status: teachStatusOf({ type: 'practice' }, now),
                    preset: row.preset,
                    capabilities: [...row.capabilities],
                    syncProblemVerify: row.syncProblemVerify === true,
                    source: row.source,
                    note: row.note || '',
                    revision: row.revision,
                    grantedBy: row.grantedBy,
                    grantedAt: row.grantedAt instanceof Date ? row.grantedAt.toISOString() : String(row.grantedAt),
                    workbenchUrl: `/teach/practice/${docIdHex}`,
                    canSelfRevoke: true,
                });
            } else {
                const c = contestByHex.get(docIdHex);
                if (!c) continue;
                let teachType: TeachType = 'oi';
                try {
                    teachType = teachTypeOfContestRule(c.rule);
                } catch {
                    teachType = c.rule === 'homework' ? 'homework' : 'oi';
                }
                const status =
                    c.beginAt instanceof Date && c.endAt instanceof Date
                        ? teachStatusOf({ type: teachType, beginAt: c.beginAt, endAt: c.endAt }, now)
                        : 'upcoming';
                teachCollaborations.push({
                    _id: row._id.toHexString(),
                    docType: 30,
                    docId: docIdHex,
                    teachType,
                    title: c.title || '未命名题目集',
                    status,
                    preset: row.preset,
                    capabilities: [...row.capabilities],
                    syncProblemVerify: row.syncProblemVerify === true,
                    source: row.source,
                    note: row.note || '',
                    revision: row.revision,
                    grantedBy: row.grantedBy,
                    grantedAt: row.grantedAt instanceof Date ? row.grantedAt.toISOString() : String(row.grantedAt),
                    workbenchUrl: `/teach/${teachType}/${docIdHex}`,
                    canSelfRevoke: true,
                });
            }
        }
        this.response.template = 'my_verify_inbox.html';
        this.response.body = { permits: rows, contributions, teachCollaborations, pdict, udict, tdict };
    }
}

class ProblemCollaboratorsHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    async get(args: { domainId?: unknown }, pid: number) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const canManageCollaborators = ProblemModel.canManageProblemCollaborators(this.user, pdoc);
        const canManageContributions = ProblemModel.canManageProblemContributions(this.user, pdoc);
        const canManageMaintainers = ProblemModel.canManageProblemMaintainers(this.user, pdoc);
        const [permits, contributions] = await Promise.all([
            permitsModel.listForProblem(domainId, pdoc.docId),
            permitsModel.listContributionsForProblem(domainId, pdoc.docId),
        ]);
        const isMember =
            permits.some((row) => row.uid === this.user._id) ||
            contributions.some((row) => row.uid === this.user._id && row.active);
        const canViewList =
            canManageCollaborators ||
            canManageContributions ||
            ProblemModel.canMaintainProblem(this.user, pdoc) ||
            ProblemModel.canAuthorProblem(this.user, pdoc) ||
            ProblemModel.canPublishProblem(this.user, pdoc) ||
            isMember;
        if (!canViewList) {
            throw new PermissionError(localizedErrorText`无权查看此题目的协作者列表`);
        }

        const permitByUid = new Map(permits.map((row) => [row.uid, row]));
        const contribByUid = new Map<number, typeof contributions>();
        for (const row of contributions) {
            const list = contribByUid.get(row.uid) || [];
            list.push(row);
            contribByUid.set(row.uid, list);
        }
        const memberUids = Array.from(new Set([...permitByUid.keys(), ...contribByUid.keys()])).sort((a, b) => a - b);
        const collaborators = memberUids.map((memberUid) => {
            const permit = permitByUid.get(memberUid) || null;
            const memberContribs = contribByUid.get(memberUid) || [];
            const activeScopes = memberContribs.filter((row) => row.active).map((row) => row.scope);
            const effectiveCapabilities = resolveEffectiveProblemCapabilities(permit, activeScopes);
            const preset: ProblemCollabPreset =
                permit?.preset && !activeScopes.length
                    ? permit.preset
                    : inferProblemCollabPreset(effectiveCapabilities, permit?.role);
            const isSelf = memberUid === this.user._id;
            const canSelfRevoke = isSelf && !!permit && (pdoc.authoringMode !== 'managed' || permit.role !== 'maintainer');
            const canRevokePermit = permit ? canRevokeProblemRole(this.user, pdoc, permit.role) : false;
            const hasActiveContributions = activeScopes.length > 0;
            const canRevoke = canRevokePermit || (hasActiveContributions && canManageContributions);
            const latestGrant = permit
                ? { grantedBy: permit.grantedBy, grantedAt: permit.grantedAt, note: permit.note || '' }
                : {
                      grantedBy: memberContribs[0]?.assignedBy || 0,
                      grantedAt: memberContribs[0]?.assignedAt || new Date(0),
                      note: memberContribs[0]?.note || '',
                  };
            return {
                uid: memberUid,
                permitId: permit ? String(permit._id) : null,
                role: permit?.role || null,
                preset,
                capabilities: effectiveCapabilities,
                viaContest: permit?.viaContest ? String(permit.viaContest) : null,
                note: latestGrant.note,
                grantedBy: latestGrant.grantedBy,
                grantedAt: latestGrant.grantedAt,
                canRevoke,
                canSelfRevoke,
                contributions: memberContribs.map((row) => ({
                    _id: String(row._id),
                    scope: row.scope,
                    active: row.active,
                    status: row.status,
                    note: row.note || '',
                    assignedBy: row.assignedBy,
                    assignedAt: row.assignedAt,
                    ...(row.firstCompletedAt ? { firstCompletedAt: row.firstCompletedAt } : {}),
                    ...(row.lastCompletedAt ? { lastCompletedAt: row.lastCompletedAt } : {}),
                })),
            };
        });

        const hasActiveAuthor = permits.some((row) => row.role === 'author');
        const grantableRoles = grantableProblemRoles(this.user, pdoc);
        const grantableCapabilities = canManageCollaborators ? actorGrantableCapabilities(this.user, pdoc) : [];
        const grantablePresets = grantableProblemPresets(this.user, pdoc, hasActiveAuthor, grantableCapabilities);
        const uids = Array.from(
            new Set([
                ...permits.flatMap((row) => [row.uid, row.grantedBy]),
                ...contributions.flatMap((row) => [row.uid, row.assignedBy, row.updatedBy]),
            ]),
        ).filter((id) => Number.isSafeInteger(id) && id > 0);
        const udict = await UserModel.getList(domainId, uids);

        this.response.body = {
            collaborators,
            permits,
            contributions,
            udict,
            grantableRoles,
            grantablePresets,
            grantableCapabilities,
            canManageCollaborators,
            canManageContributions,
            canManageMaintainers,
            managed: pdoc.authoringMode === 'managed',
            hasActiveAuthor,
            structureRevision: pdoc.structureRevision,
        };
    }

    @param('pid', Types.UnsignedInt)
    @param('uid', Types.PositiveInt, true)
    @param('uids', Types.CommaSeperatedArray, true)
    @param('preset', Types.String, true)
    @param('capabilities', Types.Any, true)
    @param('contributionScopes', Types.String, true)
    @param('note', Types.String, true)
    @param('requestId', Types.String, true)
    async post(
        args: { domainId?: unknown },
        pid: number,
        uid: number | undefined,
        uids: string[] | undefined,
        rawPreset: string | undefined,
        rawCapabilities: unknown,
        rawContributionScopes: string | undefined,
        note = '',
        requestId?: string,
    ) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        const managed = pdoc.authoringMode === 'managed';
        assertManagedPermitBody(this, pdoc, ['uid', 'uids', 'preset', 'capabilities', 'contributionScopes', 'note', 'requestId']);
        const targetUids = Array.from(
            new Set([...(uid ? [uid] : []), ...(uids || []).map((i) => +i)].filter((i) => Number.isSafeInteger(i) && i > 0)),
        ).sort((a, b) => a - b);
        if (!targetUids.length) {
            throw new ValidationError('uid', null, localizedErrorText`请选择至少一个目标用户`);
        }
        if (targetUids.length > MAX_PERMIT_GRANT_BATCH_SIZE) {
            throw new ValidationError('uids', null, localizedErrorText`每次最多授予 ${MAX_PERMIT_GRANT_BATCH_SIZE} 个目标用户`);
        }
        if (managed && targetUids.length !== 1) {
            throw new ValidationError('uids', null, localizedErrorText`托管题每次只能变更一个用户的协作权限`);
        }

        const requestedScopes = rawContributionScopes?.trim() ? parseContributionScopes(rawContributionScopes) : [];
        const requiredContributionCapabilities = requestedScopes.length ? contributionScopeCapabilities(requestedScopes) : [];
        if (
            requestedScopes.length &&
            (!ProblemModel.canManageProblemContributions(this.user, pdoc) ||
                !canActorGrantProblemCapabilities(this.user, pdoc, targetUids, requiredContributionCapabilities))
        ) {
            throw new PermissionError(localizedErrorText`无权分配此题目的贡献任务`);
        }
        const parsedSelection = parseOptionalCapabilitiesInput(rawCapabilities, rawPreset, { requireSelection: true });
        let effectiveCapabilities = parsedSelection.capabilities!;
        if (requestedScopes.includes('data')) {
            effectiveCapabilities = unionProblemCapabilities([
                effectiveCapabilities,
                ['view_statement', 'view_data', 'submit_verify', 'edit_data'],
            ]);
        }
        if (requestedScopes.includes('tag')) {
            effectiveCapabilities = unionProblemCapabilities([effectiveCapabilities, ['view_statement', 'edit_metadata_tags']]);
        }

        const requestedPreset = parsedSelection.preset;
        if (requestedPreset === 'author' && !managed) {
            throw new ValidationError('preset', null, localizedErrorText`非托管题不支持主创出题人预设`);
        }
        const targetRole = resolvePermitRoleForPreset(requestedPreset, { managed });
        const finalPreset: ProblemCollabPreset =
            requestedPreset === 'author' || requestedPreset === 'maintainer'
                ? requestedPreset
                : inferProblemCollabPreset(effectiveCapabilities, targetRole);

        const allowedRoles = grantableProblemRoles(this.user, pdoc);
        if (
            !allowedRoles.includes(targetRole) ||
            !canActorGrantProblemCapabilities(this.user, pdoc, targetUids, effectiveCapabilities)
        ) {
            if (managed) await logManagedPermitDenied(this, pdoc, 'grant', targetRole);
            throw new PermissionError(localizedErrorText`无权授予该题目协作权限`);
        }
        const targets = await UserModel.getList(domainId, targetUids);
        for (const targetUid of targetUids) {
            if (!targets[targetUid]) throw new ValidationError('uid', null, localizedErrorText`目标用户 ${targetUid} 不存在`);
            if (isVirtualAccount(targets[targetUid])) {
                throw new ValidationError('uid', null, localizedErrorText`不能给虚拟账号授予题目协作权限`);
            }
            if (!managed && targetUid === pdoc.owner) {
                throw new ValidationError('uid', null, localizedErrorText`不能给作者自己授权`);
            }
        }
        if (managed && targetRole === 'author' && (await hasOtherManagedAuthor(domainId, pdoc.docId, targetUids))) {
            throw new ValidationError(
                'preset',
                null,
                localizedErrorText`托管题仅允许存在唯一主创出题人，如需多人协作请授予细粒度编辑权限或由管理员先调整原出题人`,
            );
        }

        const initialMaintainerTarget = targetRole === 'maintainer' || (await targetHasMaintainerSource(domainId, pdoc.docId, targetUids));
        const initialManagedMaintainerInvolved = managed && initialMaintainerTarget;
        if (
            initialMaintainerTarget &&
            (!ProblemModel.canManageProblemMaintainers(this.user, pdoc) ||
                (initialManagedMaintainerInvolved && !ProblemModel.canPublishProblem(this.user, pdoc)))
        ) {
            if (managed) await logManagedPermitDenied(this, pdoc, 'grant', targetRole);
            throw new PermissionError(localizedErrorText`无权授予或覆盖该题目维护者权限`);
        }

        const mutationId = deriveAclRequestId(
            requestId,
            'problem-collaborator-grant',
            domainId,
            pdoc.docId,
            targetRole,
            finalPreset,
            effectiveCapabilities.join(','),
            targetUids.join(','),
        );
        let deniedInsideClaim = false;
        let duplicateAuthorInsideClaim = false;
        await ProblemModel.withAuthorizedWriteClaim(
            domainId,
            pdoc.docId,
            this.user,
            'permit-grant',
            async (claim) => {
                const currentPdoc = await ProblemModel.get(domainId, pdoc.docId);
                if (!currentPdoc) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during collaborator grant`);
                const currentAllowed = grantableProblemRoles(this.user, currentPdoc);
                const maintainerInvolved = targetRole === 'maintainer' || (await targetHasMaintainerSource(domainId, currentPdoc.docId, targetUids));
                const managedMaintainerInvolved = currentPdoc.authoringMode === 'managed' && maintainerInvolved;
                if (
                    !currentAllowed.includes(targetRole) ||
                    !canActorGrantProblemCapabilities(this.user, currentPdoc, targetUids, effectiveCapabilities) ||
                    (maintainerInvolved &&
                        (!ProblemModel.canManageProblemMaintainers(this.user, currentPdoc) ||
                            (managedMaintainerInvolved && claim.capability !== 'publish')))
                ) {
                    deniedInsideClaim = true;
                    return;
                }
                if (
                    currentPdoc.authoringMode === 'managed' &&
                    targetRole === 'author' &&
                    (await hasOtherManagedAuthor(domainId, currentPdoc.docId, targetUids))
                ) {
                    duplicateAuthorInsideClaim = true;
                    return;
                }
                await OplogModel.log(this as any, 'problem.permit.grant', {
                    problemId: pdoc.docId,
                    targetUids,
                    role: targetRole,
                    preset: finalPreset,
                    capabilities: effectiveCapabilities,
                    action: 'grant',
                    result: 'attempt',
                    requestId: mutationId,
                });
                for (const targetUid of targetUids) {
                    await permitsModel.grant(domainId, pdoc.docId, targetUid, targetRole, this.user._id, {
                        note,
                        capabilities: effectiveCapabilities,
                        preset: finalPreset,
                        requestId: `${mutationId}:${targetUid}`,
                        writeClaimRequestId: claim.requestId,
                    });
                }
            },
            { requestId: mutationId, capability: permitWriteCapability(initialManagedMaintainerInvolved, initialMaintainerTarget) },
        );
        if (duplicateAuthorInsideClaim) {
            throw new ValidationError(
                'preset',
                null,
                localizedErrorText`托管题仅允许存在唯一主创出题人，如需多人协作请授予细粒度编辑权限或由管理员先调整原出题人`,
            );
        }
        if (deniedInsideClaim) {
            if (managed) await logManagedPermitDenied(this, pdoc, 'grant', targetRole);
            throw new PermissionError(localizedErrorText`无权授予或覆盖该题目协作权限`);
        }

        if (requestedScopes.length) {
            const contribMutationBase = deriveContributionMutationId(
                mutationId,
                'problem-contribution-assign-collab',
                domainId,
                pdoc.docId,
                targetUids.join(','),
                requestedScopes.join(','),
            );
            await ProblemModel.withAuthorizedWriteClaim(
                domainId,
                pdoc.docId,
                this.user,
                'contribution-assign',
                async (claim) => {
                    const current = await ProblemModel.get(domainId, pdoc.docId);
                    if (
                        !current ||
                        !ProblemModel.canManageProblemContributions(this.user, current) ||
                        !canActorGrantProblemCapabilities(this.user, current, targetUids, requiredContributionCapabilities)
                    ) {
                        throw new PermissionError(localizedErrorText`无权分配此题目的贡献任务`);
                    }
                    for (const targetUid of targetUids) {
                        for (const scope of requestedScopes) {
                            const scopeMutationId = `${contribMutationBase}:${targetUid}:${scope}`;
                            await OplogModel.log(this as any, 'problem.contribution.assign', {
                                problemId: pdoc.docId,
                                targetUid,
                                scope,
                                note: note || '',
                                requestId: scopeMutationId,
                                result: 'attempt',
                            });
                            await permitsModel.assignContributionWithResult({
                                domainId,
                                pid: pdoc.docId,
                                uid: targetUid,
                                scope,
                                actor: this.user._id,
                                note,
                                requestId: scopeMutationId,
                                writeClaimRequestId: claim.requestId,
                            });
                        }
                    }
                },
                { requestId: contribMutationBase, capability: 'contributions' },
            );
        }

        const link = `/p/${pdoc.pid || pdoc.docId}`;
        await runBounded(targetUids, MAX_PERMIT_NOTIFICATION_CONCURRENCY, async (targetUid) => {
            const msg = `[krypton] 你被 ${this.user.uname} 邀请参与题目 ${pdoc.title} 协作（${finalPreset}）：${link}${note ? `\n附言：${note}` : ''}`;
            try {
                await MessageModel.send(this.user._id, targetUid, msg, MessageModel.FLAG_UNREAD);
            } catch (error) {
                logger.error(
                    'collaborator notification failed requestId=%s domain=%s pid=%d uid=%d error=%s',
                    mutationId,
                    domainId,
                    pdoc.docId,
                    targetUid,
                    error,
                );
            }
        });

        this.response.body = {
            success: true,
            count: targetUids.length,
            requestId: mutationId,
            role: targetRole,
            preset: finalPreset,
            capabilities: effectiveCapabilities,
            contributionScopes: requestedScopes,
        };
    }
}

class ProblemCollaboratorsRevokeHandler extends Handler {
    @param('pid', Types.UnsignedInt)
    @param('uid', Types.PositiveInt)
    @param('permitId', Types.ObjectId, true)
    @param('revokeContributions', Types.Boolean, true)
    @param('requestId', Types.String, true)
    async post(
        args: { domainId?: unknown },
        pid: number,
        uid: number,
        permitId: ObjectId | undefined,
        revokeContributions = true,
        requestId?: string,
    ) {
        const domainId = authoritativeDomainId(this, args);
        const pdoc = await loadPermitProblem(domainId, pid, this.user);
        assertManagedPermitBody(this, pdoc, ['uid', 'permitId', 'revokeContributions', 'requestId']);
        const row = permitId
            ? await permitsColl.findOne({ domainId, _id: permitId, pid: pdoc.docId, uid, active: canonicalActiveFilter() })
            : await permitsColl.findOne({ domainId, pid: pdoc.docId, uid, active: canonicalActiveFilter() });
        const allContributions = await permitsModel.listContributionsForProblem(domainId, pdoc.docId);
        const activeContributions = allContributions.filter((item) => item.uid === uid && item.active);
        if (!row && !activeContributions.length) throw permitNotFound();
        if (!row && (!revokeContributions || !ProblemModel.canManageProblemContributions(this.user, pdoc))) {
            throw new PermissionError(localizedErrorText`无权撤销此题目的贡献任务`);
        }

        const isSelf = uid === this.user._id;
        const mutationId = deriveAclRequestId(requestId, 'problem-collaborator-revoke', domainId, pdoc.docId, uid);

        if (row) {
            const canSelfRevoke = isSelf && (pdoc.authoringMode !== 'managed' || row.role !== 'maintainer');
            const initialMaintainerTarget = row.role === 'maintainer' || (await targetHasMaintainerSource(domainId, pdoc.docId, [row.uid]));
            const initialManagedMaintainerInvolved = pdoc.authoringMode === 'managed' && initialMaintainerTarget;
            const canManageInitialRole = initialManagedMaintainerInvolved
                ? ProblemModel.canManageProblemMaintainers(this.user, pdoc)
                : canSelfRevoke ||
                  (initialMaintainerTarget
                      ? ProblemModel.canManageProblemMaintainers(this.user, pdoc)
                      : canRevokeProblemRole(this.user, pdoc, row.role));
            if (!canManageInitialRole || (initialManagedMaintainerInvolved && !ProblemModel.canPublishProblem(this.user, pdoc))) {
                if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'revoke', row.role);
                throw new PermissionError(localizedErrorText`无权撤销该协作者权限`);
            }
            let deniedInsideClaim: PermitRole | null = null;
            await ProblemModel.withAuthorizedWriteClaim(
                domainId,
                pdoc.docId,
                this.user,
                'permit-revoke',
                async (claim) => {
                    const [currentPdoc, currentRow] = await Promise.all([
                        ProblemModel.get(domainId, pdoc.docId),
                        permitsColl.findOne({ domainId, _id: row._id, pid: pdoc.docId, active: canonicalActiveFilter() }),
                    ]);
                    if (!currentPdoc) throw new Error(`problem ${domainId}/${pdoc.docId} disappeared during collaborator revoke`);
                    if (!currentRow) return;
                    const currentCanSelf = currentRow.uid === this.user._id && (currentPdoc.authoringMode !== 'managed' || currentRow.role !== 'maintainer');
                    const maintainerTarget =
                        currentRow.role === 'maintainer' || (await targetHasMaintainerSource(domainId, currentPdoc.docId, [currentRow.uid]));
                    const managedMaintainerInvolved = currentPdoc.authoringMode === 'managed' && maintainerTarget;
                    const allowed = managedMaintainerInvolved
                        ? ProblemModel.canManageProblemMaintainers(this.user, currentPdoc) && claim.capability === 'publish'
                        : currentCanSelf ||
                          (maintainerTarget
                              ? ProblemModel.canManageProblemMaintainers(this.user, currentPdoc)
                              : canRevokeProblemRole(this.user, currentPdoc, currentRow.role));
                    if (!allowed) {
                        deniedInsideClaim = currentRow.role;
                        return;
                    }
                    await OplogModel.log(this as any, 'problem.permit.revoke', {
                        problemId: pdoc.docId,
                        targetUid: currentRow.uid,
                        role: currentRow.role,
                        action: 'revoke',
                        result: 'attempt',
                        requestId: mutationId,
                    });
                    await permitsModel.revoke(domainId, currentRow._id, {
                        requestId: mutationId,
                        actor: this.user._id,
                        writeClaimRequestId: claim.requestId,
                    });
                },
                {
                    requestId: mutationId,
                    selfRevokeUid: canSelfRevoke && !initialManagedMaintainerInvolved ? row.uid : undefined,
                    capability: permitWriteCapability(initialManagedMaintainerInvolved, initialMaintainerTarget && !canSelfRevoke),
                },
            );
            if (deniedInsideClaim) {
                if (pdoc.authoringMode === 'managed') await logManagedPermitDenied(this, pdoc, 'revoke', deniedInsideClaim);
                throw new PermissionError(localizedErrorText`无权撤销该协作者权限`);
            }
        }

        if (revokeContributions && activeContributions.length && ProblemModel.canManageProblemContributions(this.user, pdoc)) {
            const contribRevokeId = deriveContributionMutationId(mutationId, 'problem-contribution-revoke-collab', domainId, pdoc.docId, uid);
            await ProblemModel.withAuthorizedWriteClaim(
                domainId,
                pdoc.docId,
                this.user,
                'contribution-revoke',
                async (claim) => {
                    const current = await ProblemModel.get(domainId, pdoc.docId);
                    if (!current || !ProblemModel.canManageProblemContributions(this.user, current)) {
                        throw new PermissionError(localizedErrorText`无权撤销此题目的贡献任务`);
                    }
                    for (const item of activeContributions) {
                        const scopeRevokeId = `${contribRevokeId}:${item.scope}`;
                        await OplogModel.log(this as any, 'problem.contribution.revoke', {
                            problemId: pdoc.docId,
                            targetUid: uid,
                            scope: item.scope,
                            requestId: scopeRevokeId,
                            result: 'attempt',
                        });
                        await permitsModel.revokeContribution({
                            domainId,
                            pid: pdoc.docId,
                            uid,
                            scope: item.scope,
                            actor: this.user._id,
                            requestId: scopeRevokeId,
                            writeClaimRequestId: claim.requestId,
                        });
                    }
                },
                { requestId: contribRevokeId, capability: 'contributions' },
            );
        }

        this.response.body = { success: true, requestId: mutationId };
    }
}

export function applyHandlers(ctx: Context) {
    ctx.Route('problem_collaborators', '/p/:pid/collaborators', ProblemCollaboratorsHandler);
    ctx.Route('problem_collaborators_revoke', '/p/:pid/collaborators/revoke', ProblemCollaboratorsRevokeHandler);
    ctx.Route('problem_permit_grant', '/p/:pid/permits', ProblemPermitGrantHandler);
    ctx.Route('problem_permit_revoke', '/p/:pid/permits/revoke', ProblemPermitRevokeHandler);
    ctx.Route('problem_contribution', '/p/:pid/contributions', ProblemContributionHandler);
    ctx.Route('problem_contribution_bulk', '/problem-contributions/bulk', ProblemContributionBulkHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('problem_contribution_revoke', '/p/:pid/contributions/revoke', ProblemContributionRevokeHandler);
    ctx.Route('problem_contribution_status', '/p/:pid/contributions/status', ProblemContributionStatusHandler);
    ctx.Route('contest_verifier_add', '/contest/:tid/verifiers', ContestVerifierAddHandler);
    ctx.Route('contest_verifier_remove', '/contest/:tid/verifiers/remove', ContestVerifierRemoveHandler);
    // Not /tasks/verify — that would collide with krypton-tasks's
    // `/tasks/:tid` (TaskDetailHandler) route: hydro routes by registration
    // order, and "verify" would be parsed as a tid ObjectId, failing
    // validation. Plugin-namespaced path is collision-free.
    ctx.Route('my_verify_inbox', '/permits/inbox', MyVerifyInboxHandler, PRIV.PRIV_USER_PROFILE);
}
