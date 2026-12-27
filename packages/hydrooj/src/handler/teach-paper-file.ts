import { PRIV } from '@hydrooj/common';
import type { Context } from '../context';
import { localizeError, NotFoundError } from '../error';
import { paperFileEdition } from '../lib/issued-paper-files';
import { attachmentVersionConflict, sendProblemAttachment } from '../lib/problem-attachment';
import { assertTeachPaperCapability } from '../lib/teach-access';
import { containerPids } from '../lib/teach-paper-export';
import { teachDomainId, teachMissing, teachRouteId, teachRouteType } from '../lib/teach-route';
import problem from '../model/problem';
import { Handler, route, Types } from '../service/server';

class TeachPaperFileHandler extends Handler {
    @route('pid', Types.PositiveInt)
    @route('filename', Types.Filename)
    async get({}, pid: number, filename: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(this.request.params.type);
        const id = teachRouteId(this.request.params.id);
        const { doc } = await assertTeachPaperCapability(domainId, this.user, type, id, 'view_set');
        if (doc.domainId !== domainId || !id.equals(doc.docId) || !containerPids(type, doc).includes(pid)) teachMissing();
        const edition = this.request.params.edition;
        if (edition === 'unverified') throw attachmentVersionConflict(pid);
        if (edition !== undefined && (typeof edition !== 'string' || !/^[a-f0-9]{64}$/.test(edition))) teachMissing();

        // Resolve a reference only through the problem already authorized in this paper.
        const pdoc = await problem.get(domainId, pid, ['domainId', 'docId', 'reference', 'additional_file'], true);
        if (!pdoc || pdoc.domainId !== domainId || pdoc.docId !== pid) teachMissing();
        const ref = pdoc.reference;
        const source = ref ? await problem.get(ref.domainId, ref.pid, ['domainId', 'docId', 'additional_file'], true) : pdoc;
        const file = source?.additional_file?.find((item) => item.name === filename);
        if (!source || source.domainId !== (ref?.domainId ?? domainId) || source.docId !== (ref?.pid ?? pid) || !file) {
            if (edition) throw attachmentVersionConflict(pid);
            throw localizeError(new NotFoundError(filename), 'File {0} not found.', filename);
        }
        if (edition && (!file.etag || paperFileEdition(source, filename, file.etag) !== edition)) throw attachmentVersionConflict(pid);
        await sendProblemAttachment(this, `problem/${source.domainId}/${source.docId}/additional_file/${filename}`, filename, false,
            edition ? { pid, etag: file.etag } : undefined);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }
}

export function apply(ctx: Context) {
    ctx.Route('teach_paper_file', '/teach/:type/:id/paper/:pid/file/:filename', TeachPaperFileHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_issued_paper_file', '/teach/:type/:id/paper/:pid/edition/:edition/file/:filename', TeachPaperFileHandler, PRIV.PRIV_USER_PROFILE);
}
