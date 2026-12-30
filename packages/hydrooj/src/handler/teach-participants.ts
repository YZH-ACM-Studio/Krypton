import { ObjectId } from 'mongodb';
import { ValidationError } from '../error';
import { loadTeachExamRoster, loadTeachGradeParticipants, loadTeachParticipants } from '../lib/teach-participants';
import { teachDomainId, teachRouteType } from '../lib/teach-route';
import { Handler, param, Types } from '../service/server';

class TeachParticipantsHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.ObjectId)
    @param('grades', Types.String, true)
    @param('scores', Types.String, true)
    @param('fields', Types.Range(['identity', 'activity']), true)
    async get(
        _domainId: string,
        type: string,
        id: ObjectId,
        grades?: string,
        scores?: string,
        fields?: 'identity' | 'activity',
    ) {
        const domainId = teachDomainId(this);
        if (scores !== undefined && grades === undefined) throw new ValidationError('grades');
        const fieldMode = fields ?? 'activity';
        this.response.template = null;
        this.response.body = grades === undefined
            ? await loadTeachParticipants(domainId, this.user, type, id, fieldMode)
            : await loadTeachGradeParticipants(domainId, this.user, teachRouteType(type), id, grades, scores, fieldMode);
    }
}

class TeachExamRosterHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.ObjectId)
    async get(_domainId: string, type: string, id: ObjectId) {
        const domainId = teachDomainId(this);
        const rawQuery = (this.request?.query ?? {}) as Record<string, unknown>;
        this.response.template = null;
        this.response.body = await loadTeachExamRoster(domainId, this.user, type, id, {
            q: typeof rawQuery.q === 'string' ? rawQuery.q : undefined,
            groupId: typeof rawQuery.groupId === 'string' ? rawQuery.groupId : undefined,
            stage: typeof rawQuery.stage === 'string' ? rawQuery.stage : undefined,
            paused: typeof rawQuery.paused === 'string' ? rawQuery.paused : undefined,
            page: typeof rawQuery.page === 'string' || typeof rawQuery.page === 'number' ? rawQuery.page : undefined,
            pageSize: typeof rawQuery.pageSize === 'string' || typeof rawQuery.pageSize === 'number' ? rawQuery.pageSize : undefined,
            pid: typeof rawQuery.pid === 'string' || typeof rawQuery.pid === 'number' ? rawQuery.pid : undefined,
            problemStatus: typeof rawQuery.problemStatus === 'string' ? rawQuery.problemStatus : undefined,
        });
    }
}

export async function apply(ctx) {
    ctx.Route('teach_participants', '/teach/:type/:id/participants', TeachParticipantsHandler);
    ctx.Route('teach_exam_roster', '/teach/:type/:id/exam-roster', TeachExamRosterHandler);
}
