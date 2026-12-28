import type { ObjectId } from 'mongodb';
import {
    isRecord,
    publishDraftConfig,
    SET_CREATE_TEXT,
    setAudienceConfirmed,
    setConfigMessage,
    type TeachType,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import type { Tdoc } from '../interface';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import { loadSetPublishFacts } from '../lib/set-publish-facts';
import { assertTeachCapability, assertTeachView } from '../lib/teach-access';
import { buildTeachComposePayload, buildTeachWorkbenchPayload } from '../lib/teach-workbench';
import * as contest from '../model/contest';
import { Handler, param, Types } from '../service/server';

class TeachWorkbenchHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const { doc, access } = await assertTeachView(domainId, this.user, type, id);
        this.response.body = await buildTeachWorkbenchPayload(domainId, this.user, type, doc, access);
        this.response.template = 'teach_workbench.html';
    }
}

class TeachPublishHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        return withContestEditBoundary(domainId, id, () => this.publish(domainId, type, id));
    }

    async publish(domainId: string, type: TeachType, id: ObjectId) {
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习仍从练习入口发布。`);
        }
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有发布这个题目集的权限。') as Tdoc;
        const body = isRecord(this.request.body) ? this.request.body : this.args;
        if (
            type === 'homework'
            && (
                doc.participantScopeMode !== 'groups'
                || !Array.isArray(doc.participantGroupIds)
                || doc.participantGroupIds.length === 0
            )
        ) {
            throw new ValidationError('audience', null, localizedErrorText`作业发布前必须指定至少一个用户组。`);
        }
        const confirmed = setAudienceConfirmed(doc) || body.confirmAudience === true;
        if (!confirmed) throw new ValidationError('audience', null, localizedErrorText`请先确认给谁做。`);
        let next;
        try {
            const confirmedDoc = { ...doc, setAudienceConfirmed: true };
            next = publishDraftConfig(
                confirmedDoc,
                await loadSetPublishFacts(confirmedDoc),
            );
        } catch (error) {
            if (error instanceof TypeError) {
                let text = '题目集还不能发布。';
                try {
                    text = setConfigMessage(error.message);
                } catch {
                    const created = SET_CREATE_TEXT[error.message as keyof typeof SET_CREATE_TEXT];
                    if (created) text = created.zh;
                }
                throw new ValidationError('set', null, localizedErrorText`${text}`);
            }
            throw error;
        }
        await contest.edit(domainId, id, { setConfig: next, setAudienceConfirmed: true });
        this.response.body = { publication: next.publication };
    }
}

class TeachComposeHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有编辑这个题目集题单的权限。');
        this.response.body = await buildTeachComposePayload(domainId, this.user, type, doc);
        this.response.template = 'teach_compose.html';
    }
}

export async function apply(ctx) {
    ctx.Route('teach_publish', '/teach/:type/:id/publish', TeachPublishHandler);
    ctx.Route('teach_compose', '/teach/:type/:id/compose', TeachComposeHandler);
    ctx.Route('teach_workbench', '/teach/:type/:id', TeachWorkbenchHandler);
}
