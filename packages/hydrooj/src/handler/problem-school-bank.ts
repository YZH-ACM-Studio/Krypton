import { isPlainObject } from '@hydrooj/common/object-guards';
import { localizedErrorText, PermissionError, PrivilegeError, ValidationError } from '../error';
import { Logger } from '../logger';
import { PERM, PRIV } from '../model/builtin';
import problem from '../model/problem';
import {
    listPublishedPublicMindmapNodeOptionsForSchoolBank,
    PublicMindmapNodeRequiredError,
    setProblemSchoolBank,
    toPublicMindmapNodeRequiredEnvelope,
} from '../model/problem-school-bank';
import { Handler } from '../service/server';

const logger = new Logger('problem-school-bank');

function parsePositiveDocId(value: unknown, field: string): number {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return Number(value.trim());
    throw new ValidationError(field, null, localizedErrorText`题目编号不正确`);
}

function parseSchoolBankPostBody(rawBody: unknown): {
    docIds: number[];
    shared: boolean;
    publicMindmapNodeIds?: unknown;
} {
    if (!isPlainObject(rawBody)) {
        throw new ValidationError('body', null, localizedErrorText`请使用 JSON 提交。`);
    }
    const hasDocIds = Object.hasOwn(rawBody, 'docIds') && rawBody.docIds !== undefined;
    const hasDocId = Object.hasOwn(rawBody, 'docId') && rawBody.docId !== undefined;
    if (!hasDocIds && !hasDocId) {
        throw new ValidationError('docIds', null, localizedErrorText`请至少选择一道题`);
    }
    let docIds: number[];
    if (hasDocIds) {
        if (!Array.isArray(rawBody.docIds)) {
            throw new ValidationError('docIds', null, localizedErrorText`题目编号不正确`);
        }
        docIds = rawBody.docIds.map((item) => parsePositiveDocId(item, 'docIds'));
        if (hasDocId) {
            const single = parsePositiveDocId(rawBody.docId, 'docId');
            if (docIds.length !== 1 || docIds[0] !== single) {
                throw new ValidationError('docIds', null, localizedErrorText`题目编号参数冲突`);
            }
        }
    } else {
        docIds = [parsePositiveDocId(rawBody.docId, 'docId')];
    }

    const hasShared = Object.hasOwn(rawBody, 'shared') && rawBody.shared !== undefined;
    const hasEnabled = Object.hasOwn(rawBody, 'enabled') && rawBody.enabled !== undefined;
    if (!hasShared && !hasEnabled) {
        throw new ValidationError('shared', null, localizedErrorText`请选择共享或取消共享`);
    }
    if (hasShared && typeof rawBody.shared !== 'boolean') {
        throw new ValidationError('shared', null, localizedErrorText`请选择共享或取消共享`);
    }
    if (hasEnabled && typeof rawBody.enabled !== 'boolean') {
        throw new ValidationError('enabled', null, localizedErrorText`请选择共享或取消共享`);
    }
    if (hasShared && hasEnabled && rawBody.shared !== rawBody.enabled) {
        throw new ValidationError('shared', null, localizedErrorText`共享状态参数冲突`);
    }
    const shared = (hasShared ? rawBody.shared : rawBody.enabled) as boolean;

    const hasPublicNodes = Object.hasOwn(rawBody, 'publicMindmapNodeIds') && rawBody.publicMindmapNodeIds !== undefined;
    const hasMountAlias = Object.hasOwn(rawBody, 'mountPublicNodeIds') && rawBody.mountPublicNodeIds !== undefined;
    if (hasPublicNodes && hasMountAlias) {
        throw new ValidationError('publicMindmapNodeIds', null, localizedErrorText`公共导图节点参数重复`);
    }
    const publicMindmapNodeIds = hasPublicNodes
        ? rawBody.publicMindmapNodeIds
        : hasMountAlias
          ? rawBody.mountPublicNodeIds
          : undefined;

    return {
        docIds,
        shared,
        ...(publicMindmapNodeIds !== undefined ? { publicMindmapNodeIds } : {}),
    };
}

export class ProblemSchoolBankHandler extends Handler {
    async post() {
        if (this.request.json !== true) throw new ValidationError('body', null, localizedErrorText`请使用 JSON 提交。`);
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        problem.assertProblemAclDomain(this.user, domainId);
        if (
            !problem.canBrowseProblemBank(this.user) ||
            (!this.user.hasPerm(PERM.PERM_CREATE_PROBLEM) && !this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM))
        ) {
            throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        }
        const parsed = parseSchoolBankPostBody(this.request.body);
        try {
            const result = await setProblemSchoolBank(
                domainId,
                this.user,
                parsed.docIds,
                parsed.shared,
                parsed.publicMindmapNodeIds !== undefined ? { publicMindmapNodeIds: parsed.publicMindmapNodeIds } : undefined,
            );
            logger.info(
                'School bank share domain=%s actor=%d shared=%s changed=%d unchanged=%d mounted=%s result=ok',
                domainId,
                this.user._id,
                parsed.shared,
                result.changed.length,
                result.unchanged.length,
                Boolean(result.knowledgeNodeIds),
            );
            this.response.template = null;
            this.response.body = {
                changed: result.changed,
                unchanged: result.unchanged,
                ...(result.knowledgeNodeIds !== undefined ? { knowledgeNodeIds: result.knowledgeNodeIds } : {}),
                ...(result.tag !== undefined ? { tag: result.tag } : {}),
            };
        } catch (error) {
            if (
                (typeof PublicMindmapNodeRequiredError === 'function' && error instanceof PublicMindmapNodeRequiredError) ||
                (error && typeof error === 'object' && (error as { name?: unknown }).name === 'PUBLIC_MINDMAP_NODE_REQUIRED')
            ) {
                this.response.status = 409;
                this.response.template = null;
                this.response.body = toPublicMindmapNodeRequiredEnvelope(error as PublicMindmapNodeRequiredError);
                return;
            }
            throw error;
        }
    }
}

export class ProblemSchoolBankPublicNodesHandler extends Handler {
    async get() {
        if (!this.user || !Number.isSafeInteger(this.user._id) || this.user._id <= 0 || !this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
        }
        const domainId = String(this.domain?._id);
        await problem.refreshProblemAcl(this.user, domainId, {
            includeManagedContainers: false,
            preserveLoadedManagedContainers: true,
        });
        problem.assertProblemAclDomain(this.user, domainId);
        const isTeacherOrAdmin =
            this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) ||
            this.user.hasPriv(PRIV.PRIV_MANAGE_PUBLIC_MINDMAP) ||
            this.user.hasPerm(PERM.PERM_CREATE_PROBLEM) ||
            this.user.hasPerm(PERM.PERM_CREATE_PROGRAMMING_DRAFT) ||
            this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) ||
            this.user.hasPerm(PERM.PERM_CREATE_COURSE) ||
            this.user.hasPerm(PERM.PERM_EDIT_COURSE);
        if (!isTeacherOrAdmin) {
            throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        }
        const nodes = await listPublishedPublicMindmapNodeOptionsForSchoolBank(this.user);
        this.response.template = null;
        this.response.body = { nodes };
    }
}

export async function apply(ctx: {
    Route: (name: string, path: string, HandlerClass: typeof Handler) => void;
}) {
    ctx.Route('problem_school_bank', '/problem/school-bank', ProblemSchoolBankHandler);
    ctx.Route('problem_school_bank_public_nodes', '/problem/school-bank/public-nodes', ProblemSchoolBankPublicNodesHandler);
}
