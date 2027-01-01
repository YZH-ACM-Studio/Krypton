import type { ObjectId } from 'mongodb';
import { isRecord, examShowsVerdict, formalSetEnd, STATUS } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, NotFoundError, ProblemNotAllowPretestError, ValidationError } from '../error';
import type { RecordDoc, Tdoc } from '../interface';
import * as contest from '../model/contest';
import * as document from '../model/document';
import domain from '../model/domain';
import { deleteUserCache } from '../model/user';
import record from '../model/record';
import * as setting from '../model/setting';
import SystemModel from '../model/system';
import task from '../model/task';
import type { Handler } from '../service/server';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import { parsePracticeConfigObject, parseStructuredRegionSubmission } from './problem-config';
import { practiceLangAllowed } from './set-practice-lang';
import { requirePracticePaper, type PracticePaper } from './set-practice';
import { getSetResultVisibility } from './set-result-visibility';
import { homeworkShowsObjectiveVerdict } from './homework-objective-verdict';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { canSubmitSetPractice, setProblemFact } from './set-problem-fact';
import { storedSetConfigOrNull } from './set-publication';

export { parseDomainLangs, practiceLangAllowed } from './set-practice-lang';

const logger = new Logger('set-practice');

const MAX_PRETEST_CASES = 16;
const MAX_PRETEST_CASE_LENGTH = 64 * 1024;
const MAX_PRETEST_TOTAL_LENGTH = 256 * 1024;

type PracticeProblemReader = (domainId: string, pid: number) => Promise<{
    doc: { problemKind?: unknown; config: ReturnType<typeof parsePracticeConfigObject> };
}>;

function practiceCode(
    doc: Awaited<ReturnType<PracticeProblemReader>>['doc'],
    code: string,
    selectedLang: string,
    tdoc: Pick<Tdoc, 'langs'>,
    domainDoc: object | null | undefined,
) {
    const fact = setProblemFact(doc);
    const cfg = doc.config;
    if (!canSubmitSetPractice(fact.kind, cfg)) throw new ValidationError('pid', null, localizedErrorText`该题在补题模式下只读。`);
    const structured = fact.kind !== 'programming';
    if (structured && cfg?.type !== fact.kind) throw new ValidationError('config');
    const lang = structured ? fact.judged ? cfg.template.lang : '_' : selectedLang;
    if (fact.judged && !practiceLangAllowed(lang, setting.langs, cfg, tdoc, domainDoc, structured)) throw new ValidationError('lang');
    if (fact.kind !== 'programming') parseStructuredRegionSubmission(fact.kind, cfg.template, code);
    return { kind: fact.kind, judged: fact.judged, lang };
}

export async function acceptPracticePretest(handler: Handler, tid: ObjectId, pid: number, paperKey: string,
    raw: unknown, readProblem: PracticeProblemReader) {
    if (!isRecord(raw) || raw.pretest !== true || typeof raw.code !== 'string' || !raw.code.trim() || typeof raw.lang !== 'string'
        || !Array.isArray(raw.input) || !raw.input.length || raw.input.length > MAX_PRETEST_CASES) throw new ValidationError('pretest');
    let totalInput = 0;
    const input: string[] = [];
    for (const value of raw.input) {
        if (typeof value !== 'string' || value.length > MAX_PRETEST_CASE_LENGTH) throw new ValidationError('input');
        totalInput += value.length;
        if (totalInput > MAX_PRETEST_TOTAL_LENGTH) throw new ValidationError('input');
        input.push(value);
    }
    const code = raw.code.replace(/\r\n/g, '\n');
    const selected = raw.lang;
    if (code.length > (SystemModel.get('limit.codelength') || 128 * 1024)) throw new ValidationError('code');
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    const preTdoc = await contest.get(domainId, tid);
    const { resolveContestAfterDeadlineState } = require('../model/exam-control') as typeof import('../model/exam-control');
    await resolveContestAfterDeadlineState(domainId, tid, new Date(), preTdoc);
    return withContestTeamReadBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, `u:${uid}`, async () => {
        const tdoc = await contest.get(domainId, tid);
        const paper = await requirePracticePaper(handler, tdoc, pid, { latch: false });
        if (paperKey !== paper.key) throw new ValidationError('paperKey');
        if (storedSetConfigOrNull(tdoc)?.settings.experience?.allowSelfTest === false) throw new ProblemNotAllowPretestError('pretest');
        const { doc } = await readProblem(domainId, pid);
        const { kind, judged, lang } = practiceCode(doc, code, selected, tdoc, handler.domain);
        if (!judged || (kind === 'programming' && !['default', 'remote_judge'].includes(doc.config?.type ?? 'default'))) throw new ProblemNotAllowPretestError('type');
        await handler.limitRate('add_record', 60, SystemModel.get('limit.submission_user'), '{{user}}');
        await handler.limitRate('add_record', 60, SystemModel.get('limit.pretest'));
        const pretestLang = setting.langs[lang].pretest;
        const language = kind === 'programming' && typeof pretestLang === 'string' ? pretestLang : lang;
        const rid = await record.add(domainId, pid, uid, language, code, true, { type: 'pretest', input, setPracticePretest: { tid, paperKey, kind } });
        logger.info('pretest domain=%s tid=%s uid=%d pid=%d rid=%s', domainId, tid, uid, pid, rid);
        return rid;
    }));
}

export async function requirePracticePretest(handler: Pick<Handler, 'domain' | 'user' | 'session'>, rdoc: RecordDoc) {
    const binding = rdoc?.setPracticePretest;
    if (!binding || !record.RECORD_PRETEST.equals(rdoc.contest) || rdoc.domainId !== handler.domain._id || rdoc.uid !== handler.user._id) throw new NotFoundError();
    const tdoc = await contest.get(handler.domain._id, binding.tid);
    const paper = await requirePracticePaper(handler, tdoc, rdoc.pid);
    if (paper.key !== binding.paperKey || storedSetConfigOrNull(tdoc)?.settings.experience?.allowSelfTest === false) throw new NotFoundError();
}

export function practiceResult(tdoc: Tdoc, rdoc: RecordDoc) {
    const binding = rdoc.setPractice;
    if (!binding || !binding.tid.equals(tdoc.docId) || rdoc.domainId !== tdoc.domainId) throw new Error('set_practice_record_binding');
    const cfg = storedSetConfigOrNull(tdoc);
    const formalEnd = cfg ? formalSetEnd(cfg.settings.late, tdoc.endAt) : tdoc.endAt;
    const visible = cfg ? getSetResultVisibility(cfg.settings, binding, { now: new Date(), endAt: formalEnd, roundClosedAt: formalEnd, afterDeadlineOpen: true }).details
        : examShowsVerdict(tdoc) && (binding.judged || homeworkShowsObjectiveVerdict(tdoc));
    const judgeMaxScore = rdoc.judgeAt && typeof rdoc.judgeMaxScore === 'number' && Number.isFinite(rdoc.judgeMaxScore) && rdoc.judgeMaxScore > 0
        ? rdoc.judgeMaxScore
        : undefined;
    return { rid: rdoc._id.toHexString(), pid: rdoc.pid, status: rdoc.status,
        score: rdoc.judgeAt ? rdoc.score : null, ...(judgeMaxScore !== undefined ? { judgeMaxScore } : {}), done: !!rdoc.judgeAt,
        ...(visible ? { cases: (rdoc.testCases ?? []).map(({ id, subtaskId, status, score }) => ({ id, subtaskId, status, score })) } : {}) };
}

export async function readPracticeResult(handler: Pick<Handler, 'domain' | 'user' | 'session'>, tdoc: Tdoc, paper: PracticePaper, rdoc: RecordDoc, pid: number) {
    if (!rdoc || rdoc.domainId !== handler.domain._id || rdoc.uid !== handler.user._id || rdoc.pid !== pid
        || !rdoc.setPractice?.tid.equals(tdoc.docId) || rdoc.setPractice.paperKey !== paper.key || !paper.pids.includes(pid)) throw new NotFoundError();
    return practiceResult(tdoc, rdoc);
}

export async function recordPracticeResult(handler: Pick<Handler, 'domain' | 'user' | 'session'>, rdoc: RecordDoc) {
    if (!rdoc?.setPractice || rdoc.uid !== handler.user._id) throw new NotFoundError();
    const tdoc = await contest.get(handler.domain._id, rdoc.setPractice.tid);
    const paper = await requirePracticePaper(handler, tdoc, rdoc.pid);
    return readPracticeResult(handler, tdoc, paper, rdoc, rdoc.pid);
}

export async function acceptPractice(handler: Handler, tid: ObjectId, pid: number, raw: unknown,
    readProblem: PracticeProblemReader) {
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    if (!isRecord(raw) || typeof raw.operationId !== 'string' || !/^[a-z0-9-]{16,64}$/i.test(raw.operationId) || typeof raw.code !== 'string'
        || !raw.code.trim() || typeof raw.lang !== 'string' || typeof raw.paperKey !== 'string') throw new ValidationError('submission');
    const operationId = raw.operationId;
    const code = raw.code.replace(/\r\n/g, '\n');
    const submittedLang = raw.lang;
    const submittedPaperKey = raw.paperKey;
    const participant = `u:${uid}`;
    const preTdoc = await contest.get(domainId, tid);
    const { resolveContestAfterDeadlineState } = require('../model/exam-control') as typeof import('../model/exam-control');
    await resolveContestAfterDeadlineState(domainId, tid, new Date(), preTdoc);
    let freshlyInserted = false;
    const rid = await withContestTeamReadBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, participant, async () => {
        const existing = await record.coll.findOne({ domainId, uid, 'setPractice.tid': tid, 'setPractice.operationId': operationId });
        if (existing) {
            // Structured answers use the template's language recorded at acceptance.
            if (existing.pid !== pid || existing.code !== code || existing.setPractice.paperKey !== submittedPaperKey
                || (existing.setPractice.kind === 'programming' && existing.lang !== submittedLang)) throw new ValidationError('operationId');
            if (!existing.setPractice.queued) logger.info('resuming accepted domain=%s tid=%s uid=%d pid=%d rid=%s', domainId, tid, uid, pid, existing._id);
            return existing._id;
        }
        if (code.length > (SystemModel.get('limit.codelength') || 128 * 1024)) throw new ValidationError('code');
        const tdoc = await contest.get(domainId, tid);
        const paper = await requirePracticePaper(handler, tdoc, pid, { latch: false });
        if (submittedPaperKey !== paper.key) throw new ValidationError('paperKey', null, localizedErrorText`正式计分卷已变更，请重新打开补题。`);
        const { doc } = await readProblem(domainId, pid);
        const fact = practiceCode(doc, code, submittedLang, tdoc, handler.domain);
        const lang = fact.lang;
        await handler.limitRate('add_record', 60, SystemModel.get('limit.submission_user'), '{{user}}');
        await handler.limitRate('add_record', 60, SystemModel.get('limit.submission'));
        const id = await record.add(domainId, pid, uid, lang, code, false, { type: 'judge',
            setPractice: { tid, paperKey: paper.key, operationId, kind: fact.kind, judged: fact.judged } });
        freshlyInserted = true;
        logger.info('accepted domain=%s tid=%s uid=%d paper=%s pid=%d rid=%s revision=%d', domainId, tid, uid, paper.key, pid, id,
            tdoc.setConfig?.revision ?? tdoc.legacyDeadline.revision);
        return id;
    }));
    const accepted = await withSetParticipantBoundary(domainId, tid, participant, async () => {
        const rdoc = await record.get(domainId, rid);
        if (!rdoc?.setPractice) throw new Error('set_practice_record_missing');
        const problemKey = { domainId, docType: document.TYPE_PROBLEM, docId: pid };
        const userKey = { domainId, uid };
        if (!rdoc.setPractice.queued) {
            // Keep a receipt on each counter until both increments and the judge enqueue are durable.
            const receipts = { $ifNull: ['$pendingPracticeSubmits', []] };
            const increment = [{ $set: {
                nSubmit: { $add: [{ $ifNull: ['$nSubmit', 0] }, { $cond: [{ $in: [rdoc._id, receipts] }, 0, 1] }] },
                pendingPracticeSubmits: { $setUnion: [receipts, [rdoc._id]] },
            } }];
            const counted = await document.coll.updateOne(problemKey, increment);
            if (!counted.matchedCount) throw new Error('set_practice_problem_counter_missing');
            await domain.collUser.updateOne(userKey, increment, { upsert: true });
            deleteUserCache(handler.user);
            if (
                !rdoc.judgeAt
                && rdoc.status === STATUS.STATUS_WAITING
                && (freshlyInserted || !await task.coll.findOne({ rid: rdoc._id }, { projection: { _id: 1 } }))
            ) {
                await record.judge(domainId, rdoc, await record.submissionPriority(uid), {}, { type: 'judge' });
            }
            await record.coll.updateOne({ domainId, _id: rdoc._id }, { $set: { 'setPractice.queued': true } });
        }
        const clearReceipt = [{ $set: { pendingPracticeSubmits: { $let: {
            vars: { remaining: { $setDifference: [{ $ifNull: ['$pendingPracticeSubmits', []] }, [rdoc._id]] } },
            in: { $cond: [{ $size: '$$remaining' }, '$$remaining', '$$REMOVE'] },
        } } } }];
        await Promise.all([document.coll.updateOne({ ...problemKey, pendingPracticeSubmits: rdoc._id }, clearReceipt),
            domain.collUser.updateOne({ ...userKey, pendingPracticeSubmits: rdoc._id }, clearReceipt)]);
        return rdoc;
    });
    return recordPracticeResult(handler, accepted);
}
