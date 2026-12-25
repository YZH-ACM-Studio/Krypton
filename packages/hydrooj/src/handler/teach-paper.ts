import { isRecord } from '@hydrooj/common';
import { Handler } from '@hydrooj/framework';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, PermissionError, ValidationError } from '../error';
import { assertTeachPaperCapability, type TeachActor } from '../lib/teach-access';
import { buildTeachPaperExport } from '../lib/teach-paper-export';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';

const logger = new Logger('teach-paper');

function readAnswers(raw: unknown): boolean {
    if (raw === undefined || raw === null || raw === '' || raw === false || raw === 0 || raw === '0') return false;
    if (raw === true || raw === 1 || raw === '1') return true;
    throw new ValidationError('answers', null, localizedErrorText`答案参数无效。`);
}

class TeachPaperHandler extends Handler {
    async get(raw: unknown) {
        const domainId = teachDomainId(this);
        if (!isRecord(raw)) throw new ValidationError('query', null, localizedErrorText`查询参数无效。`);
        const type = teachRouteType(raw.type);
        const id = teachRouteId(raw.id);
        const answers = readAnswers(raw.answers);
        const actor = this.user as TeachActor;
        const { doc } = await assertTeachPaperCapability(
            domainId,
            actor,
            type,
            id,
            answers ? 'export_answers' : 'view_set',
            answers ? '你没有导出带答案试卷的权限。' : '你不能查看这个题目集。',
        ).catch((error) => {
            if (error instanceof PermissionError) {
                logger.warn('teach paper export domain=%s uid=%d type=%s id=%s stage=authorize result=denied', domainId, actor._id, type, id.toHexString());
            }
            throw error;
        });
        const body = await buildTeachPaperExport(domainId, type, doc, answers);
        logger.info(
            'teach paper export domain=%s uid=%d type=%s id=%s answers=%s sections=%d stage=export result=ok',
            domainId,
            actor._id,
            type,
            id.toHexString(),
            answers ? '1' : '0',
            body.sections.length,
        );
        this.response.body = body;
        this.response.template = 'teach_paper_print.html';
    }
}

export async function apply(ctx: {
    Route: (name: string, path: string, HandlerClass: typeof TeachPaperHandler) => void;
}): Promise<void> {
    ctx.Route('teach_paper', '/teach/:type/:id/paper', TeachPaperHandler);
}
