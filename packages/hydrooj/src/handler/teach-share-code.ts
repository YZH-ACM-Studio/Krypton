import { isRecord, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import type { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import * as oplog from '../model/oplog';
import type { ProblemAclUser } from '../model/problem-access';
import * as teachShareCode from '../model/teach-share-code';
import { Handler, param, Types } from '../service/server';

function readPostBody(handler: Handler): Record<string, unknown> {
    if (handler.request.json && isRecord(handler.request.body)) {
        return handler.request.body;
    }
    if (isRecord(handler.request.body) && Object.keys(handler.request.body).length > 0) {
        return handler.request.body;
    }
    return isRecord(handler.args) ? handler.args : {};
}

function parseCodeObjectId(raw: string): ObjectId {
    if (!/^[0-9a-f]{24}$/i.test(raw)) {
        throw new ValidationError('codeId', null, localizedErrorText`分享码编号无效。`);
    }
    return new ObjectId(raw);
}

class TeachShareCodesHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = await teachShareCode.listShareCodesForContainer(domainId, this.user, type, id);
    }

    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const body = readPostBody(this);
        const created = await teachShareCode.createShareCode({
            domainId,
            actor: this.user,
            type,
            id,
            mode: body.mode,
            maxUses: body.maxUses,
            expiresAt: body.expiresAt,
            note: body.note,
            grantOwnHidden: body.grantOwnHidden,
            grantOwnHiddenPids: body.grantOwnHiddenPids,
            expectedOwnDocIds: body.expectedOwnDocIds,
            collabConfig: body.collabConfig,
        });
        await oplog.log(this as any, 'teach.share_code.create', created.audit);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = {
            code: created.code,
            sharePath: created.sharePath,
            item: created.item,
        };
    }
}

class TeachShareCodeRevealHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    @param('codeId', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string, codeIdRaw: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        const revealed = await teachShareCode.revealShareCode(
            teachDomainId(this), this.user, teachRouteType(typeRaw), teachRouteId(idRaw), parseCodeObjectId(codeIdRaw),
        );
        await oplog.log(this, 'teach.share_code.reveal', revealed.audit);
        this.response.body = { code: revealed.code, sharePath: revealed.sharePath };
    }
}

class TeachShareCodeRevokeHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    @param('codeId', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string, codeIdRaw: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const codeId = parseCodeObjectId(codeIdRaw);
        const revoked = await teachShareCode.revokeShareCode(domainId, this.user, type, id, codeId);
        await oplog.log(this as any, 'teach.share_code.revoke', revoked.audit);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = {
            success: true,
            item: revoked.item,
        };
    }
}

class TeachShareCodePreviewHandler extends Handler {
    async post() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        await this.limitRate('teach_share_preview', 60, 12);
        const domainId = teachDomainId(this);
        const body = readPostBody(this);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = await teachShareCode.previewShareCode(
            domainId,
            this.user as unknown as Parameters<typeof teachShareCode.previewShareCode>[1],
            body.code,
        );
    }
}

class TeachShareCodeClaimHandler extends Handler {
    async post() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        await this.limitRate('teach_share_claim', 60, 8);
        const domainId = teachDomainId(this);
        const body = readPostBody(this);
        const claimed = await teachShareCode.claimShareCode(
            domainId,
            this.user as unknown as Parameters<typeof teachShareCode.claimShareCode>[1] & ProblemAclUser,
            body.code,
            { title: body.title },
        );
        await oplog.log(this as any, 'teach.share_code.claim', claimed.audit);
        const { audit: _audit, ...publicBody } = claimed;
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.body = publicBody;
    }
}

class TeachShareLandingHandler extends Handler {
    @param('code', Types.String)
    async get(_domainId: string, code: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.addHeader('Cache-Control', 'no-store');
        this.response.addHeader('Referrer-Policy', 'no-referrer');
        this.response.template = 'teach_share_claim.html';
        this.response.body = {
            initialCode: typeof code === 'string' ? code.trim() : '',
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('teach_share_code_preview', '/teach/share-codes/preview', TeachShareCodePreviewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_share_code_claim', '/teach/share-codes/claim', TeachShareCodeClaimHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_share_landing', '/teach/share/:code', TeachShareLandingHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route(
        'teach_share_code_reveal',
        '/teach/:type/:id/share-codes/:codeId/reveal',
        TeachShareCodeRevealHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route(
        'teach_share_code_revoke',
        '/teach/:type/:id/share-codes/:codeId/revoke',
        TeachShareCodeRevokeHandler,
        PRIV.PRIV_USER_PROFILE,
    );
    ctx.Route('teach_share_codes', '/teach/:type/:id/share-codes', TeachShareCodesHandler, PRIV.PRIV_USER_PROFILE);
}

export {
    TeachShareCodeClaimHandler,
    TeachShareCodePreviewHandler,
    TeachShareCodeRevealHandler,
    TeachShareCodeRevokeHandler,
    TeachShareCodesHandler,
    TeachShareLandingHandler,
};
