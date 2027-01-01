import type { ObjectId } from 'mongodb';
import { examShowsVerdict, formalSetEnd, type SetProblemFact } from '@hydrooj/common';
import type { Context } from '../context';
import { localizeError, localizedErrorText, NotFoundError, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { homeworkShowsObjectiveVerdict } from '../lib/homework-objective-verdict';
import { sendProblemAttachment } from '../lib/problem-attachment';
import { clientQuestions, parsePracticeConfigObject } from '../lib/problem-config';
import { recordDateRange } from '../lib/record-list-filter';
import { requirePracticePaper, type PracticePaper } from '../lib/set-practice';
import { practiceLangAllowed } from '../lib/set-practice-lang';
import { acceptPractice, acceptPracticePretest, readPracticeResult } from '../lib/set-practice-submission';
import { canSubmitSetPractice, setPracticeAward, setProblemFact } from '../lib/set-problem-fact';
import { storedSetConfigOrNull } from '../lib/set-publication';
import { getSetResultVisibility } from '../lib/set-result-visibility';
import { buildSetWorkspace, scoreWorkspaceProblems, type JournalFacts } from '../lib/set-workspace';
import { setWorkspaceResponse } from '../lib/set-workspace-response';
import record from '../model/record';
import * as setting from '../model/setting';
import system from '../model/system';
import { PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import problem from '../model/problem';
import { Handler, query, route, Types } from '../service/server';
import { projectAndAbsolutizeStudentPdict } from './paper';

export async function practiceProblem(domainId: string, pid: number) {
    const doc = await problem.get(domainId, pid, [...problem.PROJECTION_CONTEST_DETAIL, 'problemKind', 'config'], true);
    if (!doc) throw localizeError(new NotFoundError(pid), 'Problem {0} not found.', pid);
    const ref = doc.reference;
    const source = ref ? await problem.get(ref.domainId, ref.pid, ['domainId', 'docId', 'config', 'additional_file'], true) : doc;
    if (!source) throw localizeError(new NotFoundError(pid), 'Problem {0} not found.', pid);
    return { doc: { ...doc, config: parsePracticeConfigObject(source), additional_file: source.additional_file }, source };
}

function practiceFilter(tdoc: Tdoc, uid: number, paper: PracticePaper) {
    return { domainId: tdoc.domainId, uid, pid: { $in: paper.pids }, 'setPractice.tid': tdoc.docId, 'setPractice.paperKey': paper.key };
}

async function loadPracticeProblems(domainId: string, pids: readonly number[]) {
    if (typeof problem.getMulti !== 'function') {
        return Promise.all(pids.map(async (pid) => (await practiceProblem(domainId, pid)).doc));
    }
    const uniquePids = Array.from(new Set(pids));
    if (!uniquePids.length) return [];
    const proj = [...(problem.PROJECTION_CONTEST_DETAIL ?? []), 'problemKind', 'config', 'reference'];
    const docs = await problem.getMulti(domainId, { docId: { $in: uniquePids } }, proj as any).toArray();
    const byPid = new Map(docs.map((doc) => [doc.docId, doc]));
    const refsByDomain = new Map<string, Set<number>>();
    for (const pid of uniquePids) {
        const doc = byPid.get(pid);
        if (!doc) throw localizeError(new NotFoundError(pid), 'Problem {0} not found.', pid);
        const ref = doc.reference;
        if (ref?.domainId && Number.isSafeInteger(ref.pid)) {
            let set = refsByDomain.get(ref.domainId);
            if (!set) {
                set = new Set<number>();
                refsByDomain.set(ref.domainId, set);
            }
            set.add(ref.pid);
        }
    }
    const refDocs = new Map<string, any>();
    await Promise.all(Array.from(refsByDomain.entries()).map(async ([refDomain, refPids]) => {
        const loaded = await problem.getMulti(refDomain, { docId: { $in: Array.from(refPids) } }, ['domainId', 'docId', 'config', 'additional_file'] as any).toArray();
        for (const item of loaded) refDocs.set(`${refDomain}:${item.docId}`, item);
    }));
    return pids.map((pid) => {
        const doc = byPid.get(pid)!;
        const ref = doc.reference;
        const source = ref ? refDocs.get(`${ref.domainId}:${ref.pid}`) : doc;
        if (!source) throw localizeError(new NotFoundError(pid), 'Problem {0} not found.', pid);
        return { ...doc, config: parsePracticeConfigObject(source), additional_file: source.additional_file };
    });
}

async function practiceWorkspace(handler: Handler, tdoc: Tdoc, paper: PracticePaper) {
    const tid = tdoc.docId;
    const uid = handler.user._id;
    const [docs, totals] = await Promise.all([
        loadPracticeProblems(tdoc.domainId, paper.pids),
        record.coll.aggregate<JournalFacts & { _id: number; lastJudgeMaxScore?: number | null }>([
            { $match: practiceFilter(tdoc, uid, paper) }, { $sort: { _id: -1 } },
            { $group: { _id: '$pid', submits: { $sum: 1 }, lastStatus: { $first: { $cond: ['$judgeAt', '$status', null] } },
                lastScore: { $first: { $cond: ['$judgeAt', '$score', null] } },
                lastJudgeMaxScore: { $first: { $cond: ['$judgeAt', '$judgeMaxScore', null] } } } },
        ]).toArray(),
    ]);
    const facts = docs.map((doc) => {
        const fact = setProblemFact(doc);
        // Older objective problems store their presentation in the judge config.
        if (fact.kind === 'programming' && doc.config?.type === 'objective') {
            const [question] = clientQuestions(doc.config);
            fact.kind = question?.presentation === 'truefalse' ? 'true_false'
                : question?.kind === 'single' || question?.kind === 'multi' || question?.kind === 'blank' ? question.kind : 'subjective';
            fact.judged = false;
        }
        return { ...fact, pid: doc.docId, title: doc.title };
    });
    const problems = await scoreWorkspaceProblems(problem, tdoc.domainId, { ...tdoc, setPoints: paper.points }, facts);
    const projected = await projectAndAbsolutizeStudentPdict(handler, Object.fromEntries(docs.map((doc) => [doc.docId, doc])), tid, true);
    const langRange = Object.fromEntries(
        Object.entries(setting.langs)
            .filter(([id]) => id !== '_' && practiceLangAllowed(id, setting.langs, null, tdoc, handler.domain, false))
            .map(([id, lang]) => [id, lang.display || id]),
    );
    const factByPid = new Map(facts.map((fact) => [fact.pid, fact]));
    const workspaceProblems = Object.fromEntries(docs.map((doc) => {
        const { title, content, config, programmingStatementView, difficulty } = projected[doc.docId];
        const fact = factByPid.get(doc.docId)!;
        const structured = fact.kind !== 'programming';
        if (fact.judged) {
            const resolved = structured
                ? (() => {
                    const lang = typeof doc.config?.template?.lang === 'string' ? doc.config.template.lang : '';
                    return lang && lang !== '_' && practiceLangAllowed(lang, setting.langs, doc.config, tdoc, handler.domain, true)
                        ? [lang]
                        : [];
                })()
                : Object.keys(setting.langs).filter((id) =>
                    id !== '_' && practiceLangAllowed(id, setting.langs, doc.config, tdoc, handler.domain, false),
                );
            if (config && typeof config === 'object') (config as { langs?: string[] }).langs = resolved;
            for (const id of resolved) {
                if (!langRange[id] && setting.langs[id]) langRange[id] = setting.langs[id].display || id;
            }
        }
        const attachments = (doc.additional_file ?? []).map(({ name }) => ({
            name, href: handler.url('set_practice_file', { tid, pid: doc.docId, filename: name }),
        }));
        return [doc.docId, { title, content, config, programmingStatementView, difficulty, attachments }];
    }));
    const submitPids = facts.filter((fact, i) => canSubmitSetPractice(fact.kind, docs[i].config)).map((fact) => fact.pid);
    const kind = (tdoc.setConfig?.purpose ?? tdoc.rule) === 'homework' ? 'homework' : 'paper';
    const workspace = buildSetWorkspace({
        kind, tdoc, tsdoc: null, now: new Date(), mode: 'browser', problems,
        practice: { paperKey: paper.key, submitPids }, drafts: new Map(),
        journal: new Map(totals.map((item) => [item._id, {
            submits: item.submits,
            lastStatus: item.lastStatus,
            lastScore: item.lastScore == null ? null : setPracticeAward(tdoc, paper.points, item._id, item.lastScore, item.lastJudgeMaxScore),
        }])),
        paperFacts: null, team: null, canAttend: false, canUnrank: false, canShowScoreboard: false, postContestPracticeOpen: false,
        postContestViewClosed: false, virtualAvailable: false, canClarify: false, announcements: [], clarifications: [],
        student: { name: handler.user.uname, studentId: null },
        urls: {
            back: handler.url(kind === 'homework' ? 'homework_detail' : 'paper_layout', { tid }), manage: null,
            overview: handler.url('set_practice', { tid }), problem: null, submit: handler.url('set_practice_problem', { tid, pid: '__PID__' }),
            pretest: handler.url('set_practice_pretest', { tid, pid: '__PID__', query: { paperKey: paper.key } }), submitCode: null,
            recordDetail: handler.url('record_detail', { rid: '__RID__' }), records: handler.url('set_practice_records', { tid, query: { paperKey: paper.key } }),
            ranking: null, clarify: null, print: null, start: null, attend: null, draftList: null, draftUpsert: null,
            submitKind: null, lockKind: null, finalize: null, virtual: null, practice: null, teamProblem: null,
        },
    });
    return setWorkspaceResponse(tdoc, { workspace, workspaceProblems, langRange });
}

export class SetPracticeHandler extends Handler {
    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt, true)
    @query('rid', Types.ObjectId, true)
    async get({}, tid: ObjectId, pid?: number, rid?: ObjectId) {
        const domainId = this.domain._id;
        const tdoc = await contest.get(domainId, tid);
        const paper = await requirePracticePaper(this, tdoc, pid);
        this.response.addHeader('Cache-Control', 'private, no-store');
        if (pid !== undefined) {
            if (rid) {
                await readPracticeResult(this, tdoc, paper, await record.get(domainId, rid), pid);
                this.response.redirect = this.url('record_detail', { rid });
            } else this.response.redirect = this.url('set_practice', { tid, query: { section: 'problems', q: pid } });
            return;
        }
        this.response.template = 'set_workspace.html';
        this.response.body = await practiceWorkspace(this, tdoc, paper);
    }

    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt)
    async post({}, tid: ObjectId, pid: number) {
        const result = await acceptPractice(this, tid, pid, this.request.body, practiceProblem);
        this.response.body = { rid: result.rid, result: { ...result, url: this.url('set_practice_result', { tid, pid, rid: result.rid }) } };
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

export class SetPracticePretestHandler extends Handler {
    @route('tid', Types.ObjectId)
    @route('pid', Types.PositiveInt)
    @query('paperKey', Types.ShortString)
    async post({}, tid: ObjectId, pid: number, paperKey: string) {
        const rid = await acceptPracticePretest(this, tid, pid, paperKey, this.request.body, practiceProblem);
        this.response.body = { rid, url: this.url('record_detail', { rid }) };
    }
}

export class SetPracticeRecordsHandler extends Handler {
    @route('tid', Types.ObjectId)
    @query('paperKey', Types.ShortString)
    @query('pid', Types.PositiveInt, true)
    @query('page', Types.PositiveInt, true)
    @query('lang', Types.String, true)
    @query('status', Types.Int, true)
    @query('from', Types.String, true)
    @query('to', Types.String, true)
    @query('uidOrName', Types.String, true)
    async get({}, tid: ObjectId, paperKey: string, pid?: number, page = 1, lang = '', status?: number, from = '', to = '', uidOrName = '') {
        const tdoc = await contest.get(this.domain._id, tid);
        const paper = await requirePracticePaper(this, tdoc, pid);
        if (paper.key !== paperKey) throw new ValidationError('paperKey', null, localizedErrorText`计分试卷已变更，请刷新页面。`);
        const uid = this.user._id;
        const range = recordDateRange(from, to);
        const filter = { ...practiceFilter(tdoc, uid, paper), ...(pid && { pid }), ...(lang && { lang }),
            ...(status != null && { status }), ...(range && { _id: range }) };
        const limit = system.get('pagination.record');
        const rows = !uidOrName || uidOrName === String(uid) || uidOrName === this.user.uname
            ? await record.coll.find(filter, { projection: { pid: 1, uid: 1, status: 1, lang: 1, score: 1, judgeMaxScore: 1, judgeAt: 1, time: 1, memory: 1, setPractice: 1 } })
                .sort({ _id: -1 }).skip((page - 1) * limit).limit(limit).toArray() : [];
        const cfg = storedSetConfigOrNull(tdoc);
        const now = new Date();
        const formalEnd = cfg ? formalSetEnd(cfg.settings.late, tdoc.endAt) : tdoc.endAt;
        const detailsVisible = (language: string, binding?: { kind?: unknown; judged?: unknown }) => {
            const bindingKind: 'programming' | 'function' | 'program_fill' | null =
                binding?.kind === 'programming' || binding?.kind === 'function' || binding?.kind === 'program_fill'
                    ? binding.kind
                    : null;
            const fact: SetProblemFact = bindingKind && typeof binding?.judged === 'boolean'
                ? { kind: bindingKind, judged: binding.judged }
                : { kind: 'programming', judged: language !== '_' };
            return cfg
                ? getSetResultVisibility(cfg.settings, fact, { now, endAt: formalEnd, roundClosedAt: formalEnd, afterDeadlineOpen: true }).details
                : examShowsVerdict(tdoc) && (fact.judged || homeworkShowsObjectiveVerdict(tdoc));
        };
        this.response.body = { rdocs: rows.map(({ _id, pid: problemId, status: verdict, lang: language, score, judgeMaxScore, judgeAt, time, memory, setPractice }) => ({
            _id, pid: problemId, uid, status: verdict, lang: language, score: judgeAt ? setPracticeAward(tdoc, paper.points, problemId, score, judgeMaxScore) : null,
            ...(judgeAt ? { judgeAt } : {}),
            ...(detailsVisible(language, setPractice) ? { time, memory } : {}),
        })), udict: { [uid]: { uname: this.user.uname } }, langs: Object.fromEntries(Object.entries(setting.langs).filter(([, value]) => !value.disabled).map(([id, value]) => [id, { display: value.display || id }])) };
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
        if (!source.additional_file?.some((file) => file.name === filename)) {
            throw localizeError(new NotFoundError(filename), 'File {0} not found.', filename);
        }
        await sendProblemAttachment(this, `problem/${source.domainId}/${source.docId}/additional_file/${filename}`, filename, false);
        this.response.addHeader('Cache-Control', 'private, no-store');
    }
}

export function apply(ctx: Context) {
    ctx.Route('set_practice', '/sets/:tid/practice', SetPracticeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_records', '/sets/:tid/practice-records', SetPracticeRecordsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_pretest', '/sets/:tid/practice/:pid/pretest', SetPracticePretestHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_problem', '/sets/:tid/practice/:pid', SetPracticeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_result', '/sets/:tid/practice/:pid/record/:rid', SetPracticeResultHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_practice_file', '/sets/:tid/practice/:pid/file/:filename', SetPracticeFileHandler, PRIV.PRIV_USER_PROFILE);
}
