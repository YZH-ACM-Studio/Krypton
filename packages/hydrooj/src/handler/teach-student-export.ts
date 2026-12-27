import { PRIV } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Context } from '../context';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import { buildStudentExport, parseStudentExportRequest } from '../lib/teach-student-export';
import { Handler } from '../service/server';

const logger = new Logger('teach-student-export');

class TeachStudentExportHandler extends Handler {
    async post() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.template = null;
        this.response.addHeader('Cache-Control', 'no-store');
        const domainId = teachDomainId(this);
        const type = teachRouteType(this.request.params.type);
        const id = teachRouteId(this.request.params.id);
        const request = parseStudentExportRequest(this.request.body);
        const log = [domainId, this.user._id, type, id.toHexString(), request.kind, request.round] as const;
        try {
            const result = await buildStudentExport(domainId, this.user, type, id, request);
            this.response.body = result;
            logger.info('student export domain=%s uid=%d type=%s id=%s kind=%s round=%s students=%d started=%d result=ok',
                ...log, result.students.length, result.students.filter((student) => student.state !== 'unstarted').length);
        } catch (error) {
            logger.warn('student export domain=%s uid=%d type=%s id=%s kind=%s round=%s result=failed error=%s',
                ...log, error instanceof Error ? error.name : 'unknown');
            throw error;
        }
    }
}

export async function apply(ctx: Context) {
    ctx.Route('teach_student_export', '/teach/:type/:id/student-export', TeachStudentExportHandler, PRIV.PRIV_USER_PROFILE);
}
