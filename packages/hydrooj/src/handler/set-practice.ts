import { effectiveProblemKind } from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import type { Context } from '../context';
import { NotFoundError } from '../error';
import { sendProblemAttachment } from '../lib/problem-attachment';
import { parseProblemConfigObject } from '../lib/problem-config';
import { requirePracticePaper } from '../lib/set-practice';
import { PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import problem from '../model/problem';
import { Handler, route, Types } from '../service/server';
import { projectAndAbsolutizeStudentPdict } from './paper';

export async function practiceProblem(domainId: string, pid: number) {
    const doc = await problem.get(domainId, pid, [...problem.PROJECTION_CONTEST_DETAIL, 'problemKind', 'config'], true);
    if (!doc) throw new NotFoundError(pid);
    const ref = doc.reference;
    const source = ref ? await problem.get(ref.domainId, ref.pid, ['domainId', 'docId', 'config', 'additional_file'], true) : doc;
    if (!source) throw new NotFoundError(pid);
    return { doc: { ...doc, config: parseProblemConfigObject(source), additional_file: source.additional_file }, source };
}

export class SetPracticeHandler extends Handler {
    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt, true)
    async get({}, tid: ObjectId, pid?: number) {
        const domainId = this.domain._id;
        const tdoc = await contest.get(domainId, tid);
        const paper = await requirePracticePaper(this, tdoc, pid);
        const docs = await problem.getList(domainId, paper.pids, true, true, ['docId', 'title', 'problemKind']);
        const problems = paper.pids.map((id) => {
            if (!docs[id]) throw new NotFoundError(id);
            return { pid: id, title: docs[id].title, href: this.url('set_practice_problem', { tid, pid: id }) };
        });
        let statement = null;
        if (pid !== undefined) {
            const { doc } = await practiceProblem(domainId, pid);
            const projected = projectAndAbsolutizeStudentPdict(this, { [pid]: doc }, tid, true)[pid];
            statement = { pid, title: doc.title, kind: effectiveProblemKind(doc), content: projected.content,
                programmingStatement: projected.programmingStatementView, config: projected.config,
                files: (doc.additional_file ?? []).map(({ name }) => ({ name, href: this.url('set_practice_file', { tid, pid, filename: name }) })) };
        }
        this.response.template = 'set_practice.html';
        this.response.body = { practice: { title: tdoc.title, problems, statement,
            home: this.url('set_practice', { tid }), overview: this.url(tdoc.rule === 'homework' ? 'homework_detail' : 'paper_layout', { tid }) } };
    }
}

export class SetPracticeFileHandler extends Handler {
    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt)
    @route('filename', Types.Filename)
    async get({}, tid: ObjectId, pid: number, filename: string) {
        const domainId = this.domain._id;
        const tdoc = await contest.get(domainId, tid);
        await requirePracticePaper(this, tdoc, pid);
        const { source } = await practiceProblem(domainId, pid);
        if (!source.additional_file?.some((file) => file.name === filename)) throw new NotFoundError(filename);
        await sendProblemAttachment(this, `problem/${source.domainId}/${source.docId}/additional_file/${filename}`, filename, false);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }
}

export function apply(ctx: Context) {
    ctx.Route('set_practice', '/sets/:tid/practice', SetPracticeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_problem', '/sets/:tid/practice/:pid', SetPracticeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_file', '/sets/:tid/practice/:pid/file/:filename', SetPracticeFileHandler, PRIV.PRIV_USER_PROFILE);
}
