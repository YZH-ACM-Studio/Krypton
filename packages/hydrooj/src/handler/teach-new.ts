import { ObjectId } from 'mongodb';
import { isRecord, isTeachType, type TeachType } from '@hydrooj/common';
import { localizedErrorText, ValidationError, type LocalizedErrorText } from '../error';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import { buildTeachNewPayload, loadTeachCopySource, recordTeachProvenance } from '../lib/teach-copy';
import type { TeachActor } from '../lib/teach-access';
import { PRIV } from '../model/builtin';
import { Handler } from '../service/server';

function invalid(field: string, text: LocalizedErrorText): never {
    throw new ValidationError(field, null, text);
}

function argsOf(raw: unknown): Record<string, unknown> {
    if (!isRecord(raw)) invalid('query', localizedErrorText`请求参数无效。`);
    return raw;
}

function actorOf(handler: Handler): TeachActor {
    const actor = handler.user as TeachActor | undefined;
    if (!actor || typeof actor._id !== 'number' || typeof actor.hasPerm !== 'function' || typeof actor.hasPriv !== 'function' || typeof actor.own !== 'function') {
        invalid('user', localizedErrorText`用户无效。`);
    }
    return actor;
}

function postedType(value: unknown): TeachType {
    if (!isTeachType(value)) invalid('sourceType', localizedErrorText`来源题目集的类型无效。`);
    return value;
}

function postedId(value: unknown): ObjectId {
    if (typeof value !== 'string' || !/^[0-9a-f]{24}$/i.test(value)) invalid('sourceId', localizedErrorText`来源题目集的编号无效。`);
    return new ObjectId(value);
}

class TeachNewHandler extends Handler {
    async get(raw: unknown) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.body = await buildTeachNewPayload(teachDomainId(this), actorOf(this), argsOf(raw));
        this.response.template = 'teach_new.html';
    }
}

class TeachCopyableHandler extends Handler {
    async get(raw: unknown) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const args = argsOf(raw);
        this.response.body = await loadTeachCopySource(teachDomainId(this), actorOf(this), teachRouteType(args.type), teachRouteId(args.id));
    }
}

class TeachProvenanceHandler extends Handler {
    async post(raw: unknown) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const args = argsOf(raw);
        await recordTeachProvenance(
            teachDomainId(this),
            actorOf(this),
            teachRouteType(args.type),
            teachRouteId(args.id),
            postedType(args.sourceType),
            postedId(args.sourceId),
        );
        this.response.body = { ok: true };
    }
}

export async function apply(ctx: { Route: (name: string, path: string, HandlerClass: typeof Handler, priv?: number) => void }) {
    ctx.Route('teach_new', '/teach/new', TeachNewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_copyable', '/teach/:type/:id/copyable', TeachCopyableHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_provenance', '/teach/:type/:id/provenance', TeachProvenanceHandler, PRIV.PRIV_USER_PROFILE);
}
