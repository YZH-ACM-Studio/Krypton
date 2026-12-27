import { ObjectId } from 'mongodb';
import { loadTeachGradeParticipants, loadTeachParticipants } from '../lib/teach-participants';
import { teachDomainId, teachRouteType } from '../lib/teach-route';
import { Handler, param, Types } from '../service/server';

class TeachParticipantsHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.ObjectId)
    @param('grades', Types.String, true)
    async get(_domainId: string, type: string, id: ObjectId, grades?: string) {
        const domainId = teachDomainId(this);
        this.response.template = null;
        this.response.body = grades === undefined
            ? await loadTeachParticipants(domainId, this.user, type, id)
            : await loadTeachGradeParticipants(domainId, this.user, teachRouteType(type), id, grades);
    }
}

export async function apply(ctx) {
    ctx.Route('teach_participants', '/teach/:type/:id/participants', TeachParticipantsHandler);
}
