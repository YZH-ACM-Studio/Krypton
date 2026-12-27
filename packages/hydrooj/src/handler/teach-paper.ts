import { isRecord } from '@hydrooj/common';
import { Handler } from '@hydrooj/framework';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, localizeError, PermissionError, ValidationError } from '../error';
import { assertTeachPaperCapability, type TeachActor } from '../lib/teach-access';
import { buildTeachPaperExport } from '../lib/teach-paper-export';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';

const logger = new Logger('teach-paper');

function readFlag(raw: unknown, field: 'answers' | 'referenceCode'): boolean {
    if (raw === undefined || raw === null || raw === '' || raw === false || raw === 0 || raw === '0') return false;
    if (raw === true || raw === 1 || raw === '1') return true;
    throw new ValidationError(field, null, localizedErrorText`答案参数无效。`);
}

function readSampleSeed(value: unknown): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value === 'string' && /^(?:0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 0xffffffff) return Number(value);
    throw new ValidationError('sampleSeed', null, localizedErrorText`样卷参数无效，请重新抽取样卷。`);
}

function readSampleId(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) return value;
    throw new ValidationError('sampleId', null, localizedErrorText`样卷参数无效，请重新抽取样卷。`);
}

class TeachPaperHandler extends Handler {
    async get(raw: unknown) {
        const domainId = teachDomainId(this);
        if (!isRecord(raw)) throw new ValidationError('query', null, localizedErrorText`查询参数无效。`);
        const type = teachRouteType(raw.type);
        const id = teachRouteId(raw.id);
        const answers = readFlag(raw.answers, 'answers');
        const referenceCode = readFlag(raw.referenceCode, 'referenceCode');
        if (referenceCode && !answers) throw new ValidationError('referenceCode', null, localizedErrorText`仅答案卷可附参考代码。`);
        const scope = raw.scope === undefined ? 'sample' : raw.scope;
        if (scope !== 'sample' && scope !== 'pool') throw new ValidationError('scope', null, localizedErrorText`试卷范围无效。`);
        const sampleSeed = readSampleSeed(raw.sampleSeed);
        const sampleId = readSampleId(raw.sampleId);
        if ((scope === 'pool' && sampleSeed !== undefined)
            || (sampleId !== undefined && sampleSeed === undefined)) {
            throw new ValidationError('sampleId', null, localizedErrorText`样卷参数无效，请重新抽取样卷。`);
        }
        const actor = this.user as TeachActor;
        const { doc, access } = await assertTeachPaperCapability(
            domainId,
            actor,
            type,
            id,
            'view_set',
            '你不能查看这个题目集。',
        ).catch((error) => {
            if (error instanceof PermissionError) {
                logger.warn('teach paper export domain=%s uid=%d type=%s id=%s stage=authorize result=denied', domainId, actor._id, type, id.toHexString());
            }
            throw error;
        });
        if (answers && !access.canExportAnswers) {
            logger.warn('teach paper export domain=%s uid=%d type=%s id=%s stage=authorize result=denied permission=export_answers',
                domainId, actor._id, type, id.toHexString());
            throw localizeError(new PermissionError(), '你没有导出带答案试卷的权限。');
        }
        this.response.addHeader('Cache-Control', 'no-store');
        const body = await buildTeachPaperExport(domainId, type, doc, answers, {
            pathDomain: this.request.originalPath?.startsWith('/d/'),
            scope, sampleSeed, sampleId, referenceActor: referenceCode ? this.user : undefined,
        });
        logger.info(
            'teach paper export domain=%s uid=%d type=%s id=%s answers=%s scope=%s reference=%s sections=%d stage=export result=ok',
            domainId,
            actor._id,
            type,
            id.toHexString(),
            answers ? '1' : '0',
            scope,
            referenceCode ? '1' : '0',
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
