import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import { loadTeachShareState, updateTeachShare } from '../model/teach-share';
import { Handler, param, Types } from '../service/server';

class TeachShareHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        this.response.template = null;
        this.response.body = await loadTeachShareState(domainId, this.user, type, id);
    }

    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        this.response.template = null;
        this.response.body = await updateTeachShare(domainId, this.user, type, id, this.request.json ? this.request.body : this.args);
    }
}

export async function apply(ctx) {
    ctx.Route('teach_share', '/teach/:type/:id/share', TeachShareHandler);
}
