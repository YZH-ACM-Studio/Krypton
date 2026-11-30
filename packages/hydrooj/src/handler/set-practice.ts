import { effectiveProblemKind } from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import type { Context } from '../context';
import { NotFoundError } from '../error';
import { sendProblemAttachment } from '../lib/problem-attachment';
import { parseProblemConfigObject } from '../lib/problem-config';
import { requirePracticePaper } from '../lib/set-practice';
import { acceptPractice, practiceResult, readPracticeResult } from '../lib/set-practice-submission';
import { canSubmitSetPractice } from '../lib/set-problem-fact';
import record from '../model/record';
import * as setting from '../model/setting';
import { PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import problem from '../model/problem';
import { Handler, query, route, Types } from '../service/server';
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
    @query('rid', Types.ObjectId, true)
    async get({}, tid: ObjectId, pid?: number, rid?: ObjectId) {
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
            const kind = effectiveProblemKind(doc);
            const latest = rid ? await record.get(domainId, rid) : await record.coll.findOne({ domainId, uid: this.user._id, pid, 'setPractice.tid': tid, 'setPractice.paperKey': paper.key }, { sort: { _id: -1 } });
            if (rid) await readPracticeResult(this, tdoc, paper, latest, pid);
            statement = { pid, title: doc.title, kind, content: projected.content,
                submission: canSubmitSetPractice(kind, doc.config) ? { url: this.url('set_practice_problem', { tid, pid }), paperKey: paper.key,
                    languages: Object.fromEntries(Object.entries(setting.langs).filter(([id, lang]) => id !== '_' && !lang.disabled && (!doc.config?.langs || doc.config.langs.includes(id))).map(([id, lang]) => [id, lang.display || id])),
                    recent: latest ? { ...practiceResult(tdoc, latest), url: this.url('set_practice_result', { tid, pid, rid: latest._id }) } : null } : null,
                programmingStatement: projected.programmingStatementView, config: projected.config,
                files: (doc.additional_file ?? []).map(({ name }) => ({ name, href: this.url('set_practice_file', { tid, pid, filename: name }) })) };
        }
        this.response.template = 'set_practice.html';
        this.response.body = { practice: { title: tdoc.title, problems, statement,
            home: this.url('set_practice', { tid }), overview: this.url(tdoc.rule === 'homework' ? 'homework_detail' : 'paper_layout', { tid }) } };
    }

    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt)
    async post({}, tid: ObjectId, pid: number) {
        const result = await acceptPractice(this, tid, pid, this.request.body, practiceProblem);
        this.response.body = { result: { ...result, url: this.url('set_practice_result', { tid, pid, rid: result.rid }) } };
    }
}

export class SetPracticeResultHandler extends Handler {
    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt)
    @route('rid', Types.ObjectId)
    async get({}, tid: ObjectId, pid: number, rid: ObjectId) {
        const tdoc = await contest.get(this.domain._id, tid);
        const paper = await requirePracticePaper(this, tdoc, pid);
        const rdoc = await record.get(this.domain._id, rid);
        this.response.body = { result: await readPracticeResult(this, tdoc, paper, rdoc, pid) };
        this.response.addHeader('Cache-Control', 'private, no-store');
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
    ctx.Route('set_practice_result', '/sets/:tid/practice/:pid/record/:rid', SetPracticeResultHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_file', '/sets/:tid/practice/:pid/file/:filename', SetPracticeFileHandler, PRIV.PRIV_USER_PROFILE);
}
