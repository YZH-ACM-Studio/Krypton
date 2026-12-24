import { PERM, PRIV } from '@hydrooj/common/permission';
import { Handler } from '@hydrooj/framework';
import { teachDomainId } from '../lib/teach-route';
import { readTeachBankArgs, teachBankPage, teachBankPreview, teachKnowledgeTree } from '../lib/teach-bank';
import problem from '../model/problem';
import type { ProblemAclUser } from '../model/problem-access';

function actorOf(handler: Handler): ProblemAclUser {
    return handler.user as ProblemAclUser;
}

async function authorize(handler: Handler): Promise<string> {
    const actor = actorOf(handler);
    handler.checkPriv(PRIV.PRIV_USER_PROFILE);
    if (!actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) handler.checkPerm(PERM.PERM_CREATE_PROBLEM);
    const domainId = teachDomainId(handler);
    await problem.refreshProblemAcl(actor, domainId, {
        includeManagedContainers: false,
        preserveLoadedManagedContainers: true,
    });
    problem.assertProblemAclDomain(actor, domainId);
    if (!problem.canBrowseProblemBank(actor)) handler.checkPerm(PERM.PERM_VIEW_PROBLEM_BANK);
    return domainId;
}

class TeachKnowledgeTreeHandler extends Handler {
    async get(raw: unknown) {
        const domainId = await authorize(this);
        this.response.template = null;
        this.response.body = await teachKnowledgeTree(domainId, actorOf(this), readTeachBankArgs(raw));
    }
}

class TeachBankHandler extends Handler {
    async get(raw: unknown) {
        const domainId = await authorize(this);
        this.response.template = null;
        this.response.body = await teachBankPage(domainId, actorOf(this), readTeachBankArgs(raw));
    }
}

class TeachBankPreviewHandler extends Handler {
    async get(raw: unknown) {
        const domainId = await authorize(this);
        this.response.template = null;
        this.response.body = await teachBankPreview(domainId, actorOf(this), readTeachBankArgs(raw));
    }
}

export async function apply(ctx) {
    ctx.Route('teach_bank_preview', '/teach-api/bank/:docId', TeachBankPreviewHandler);
    ctx.Route('teach_bank', '/teach-api/bank', TeachBankHandler);
    ctx.Route('teach_knowledge_tree', '/teach-api/knowledge-tree', TeachKnowledgeTreeHandler);
}
