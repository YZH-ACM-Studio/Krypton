import { PRIV } from '@hydrooj/common/permission';
import virtualAttributionModel, {
    createVirtualAttribution,
    disableVirtualAttribution,
    listVirtualAttributions,
    renameVirtualAttribution,
} from '../model/virtual-attribution';
import { Handler, param, post, Types } from '../service/server';

export class VirtualAttributionApiHandler extends Handler {
    noCheckPermView = true;

    @param('activeOnly', Types.Boolean, true)
    async get(_domainId: string, activeOnly = false) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const items = await listVirtualAttributions({ activeOnly: activeOnly === true });
        this.response.template = null;
        this.response.body = {
            items,
            canManage: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
        };
    }

    @post('name', Types.String)
    async postCreate(_domainId: string, name: string) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const item = await createVirtualAttribution({ domainId, actor: this.user, name });
        const items = await listVirtualAttributions();
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }

    @post('id', Types.String)
    @post('name', Types.String)
    @post('expectedRevision', Types.PositiveInt)
    async postRename(_domainId: string, id: string, name: string, expectedRevision: number) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const item = await renameVirtualAttribution({ domainId, actor: this.user, id, name, expectedRevision });
        const items = await listVirtualAttributions();
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }

    @post('id', Types.String)
    @post('expectedRevision', Types.PositiveInt)
    async postDisable(_domainId: string, id: string, expectedRevision: number) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const item = await disableVirtualAttribution({ domainId, actor: this.user, id, expectedRevision });
        const items = await listVirtualAttributions();
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }
}

export async function apply(ctx: {
    Route: (name: string, path: string, HandlerClass: typeof VirtualAttributionApiHandler) => void;
}) {
    if ((global as any).Hydro?.model) {
        (global as any).Hydro.model.virtualAttribution = virtualAttributionModel;
    }
    ctx.Route('virtual_attribution_api', '/api/virtual-attributions', VirtualAttributionApiHandler);
}
