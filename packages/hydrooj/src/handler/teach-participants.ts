import { ObjectId } from 'mongodb';
import { ValidationError } from '../error';
import { loadTeachGradeParticipants, loadTeachParticipants } from '../lib/teach-participants';
import { teachDomainId, teachRouteType } from '../lib/teach-route';
import { Handler, param, Types } from '../service/server';

class TeachParticipantsHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.ObjectId)
    @param('grades', Types.String, true)
    @param('scores', Types.String, true)
    async get(_domainId: string, type: string, id: ObjectId, grades?: string, scores?: string) {
        const domainId = teachDomainId(this);
        if (scores !== undefined && grades === undefined) throw new ValidationError('grades');
        this.response.template = null;
        this.response.body = grades === undefined
            ? await loadTeachParticipants(domainId, this.user, type, id)
            : await loadTeachGradeParticipants(domainId, this.user, teachRouteType(type), id, grades, scores);
    }
}

export async function apply(ctx) {
    ctx.Route('teach_participants', '/teach/:type/:id/participants', TeachParticipantsHandler);
}
