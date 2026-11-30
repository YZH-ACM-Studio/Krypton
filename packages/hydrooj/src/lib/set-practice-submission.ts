import type { ObjectId } from 'mongodb';
import { examShowsVerdict, STATUS } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, NotFoundError, ValidationError } from '../error';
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
import { withContestTeamBoundary } from '../model/contest-team-gate';
import { parseStructuredRegionSubmission } from './problem-config';
import { requirePracticePaper, type PracticePaper } from './set-practice';
import { getSetResultVisibility } from './set-result-visibility';
import { homeworkShowsObjectiveVerdict } from './homework-objective-verdict';
import { withSetParticipantBoundary } from './set-participant-boundary';
import { setProblemFact } from './set-problem-fact';
import { storedSetConfigOrNull } from './set-publication';

const logger = new Logger('set-practice');
type PracticeKind = NonNullable<RecordDoc['setPractice']>['kind'];
export function practiceKind(kind: string): kind is PracticeKind {
    return kind === 'programming' || kind === 'function' || kind === 'program_fill';
}

export function practiceResult(tdoc: Tdoc, rdoc: RecordDoc) {
    const binding = rdoc.setPractice;
    if (!binding || !binding.tid.equals(tdoc.docId) || rdoc.domainId !== tdoc.domainId) throw new Error('set_practice_record_binding');
    const cfg = storedSetConfigOrNull(tdoc);
    const visible = cfg ? getSetResultVisibility(cfg.settings, binding, { now: new Date(), endAt: tdoc.endAt, roundClosedAt: tdoc.endAt }).details
        : examShowsVerdict(tdoc) && (binding.judged || homeworkShowsObjectiveVerdict(tdoc));
    return { rid: rdoc._id.toHexString(), pid: rdoc.pid, status: rdoc.status,
        score: rdoc.judgeAt ? rdoc.score : null, done: !!rdoc.judgeAt,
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

export async function acceptPractice(handler: Handler, tid: ObjectId, pid: number, raw: Record<string, unknown>,
    readProblem: (domainId: string, pid: number) => Promise<{ doc: { problemKind?: unknown; config: ReturnType<typeof import('./problem-config').parseProblemConfigObject> } }>) {
    const domainId = handler.domain._id, uid = handler.user._id;
    if (typeof raw.operationId !== 'string' || !/^[a-z0-9-]{16,64}$/i.test(raw.operationId) || typeof raw.code !== 'string'
        || !raw.code.trim() || typeof raw.lang !== 'string' || typeof raw.paperKey !== 'string') throw new ValidationError('submission');
    if (raw.code.length > (SystemModel.get('limit.codelength') || 128 * 1024)) throw new ValidationError('code');
    const operationId = raw.operationId, code = raw.code.replace(/\r\n/g, '\n');
    const participant = `u:${uid}`;
    const accepted = await withContestTeamBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, participant, async () => {
        const tdoc = await contest.get(domainId, tid);
        const paper = await requirePracticePaper(handler, tdoc, pid);
        if (raw.paperKey !== paper.key) throw new ValidationError('paperKey', null, localizedErrorText`正式计分卷已变更，请重新打开补题。`);
        const { doc } = await readProblem(domainId, pid);
        const fact = setProblemFact(doc);
        if (!practiceKind(fact.kind)) throw new ValidationError('pid', null, localizedErrorText`该题在补题模式下只读。`);
        const cfg = doc.config;
        const structured = fact.kind !== 'programming';
        if (structured && cfg?.type !== fact.kind) throw new ValidationError('config');
        const lang = structured ? fact.judged ? cfg.template.lang : '_' : raw.lang as string;
        if (fact.judged && (!setting.langs[lang] || setting.langs[lang].disabled || (cfg?.langs && !cfg.langs.includes(lang)))) throw new ValidationError('lang');
        if (structured) parseStructuredRegionSubmission(fact.kind as 'program_fill' | 'function', cfg.template, code);
        const key = { domainId, uid, 'setPractice.tid': tid, 'setPractice.operationId': operationId };
        let rdoc = await record.coll.findOne(key);
        if (rdoc && (rdoc.pid !== pid || rdoc.code !== code || rdoc.lang !== lang || rdoc.setPractice.paperKey !== paper.key)) throw new ValidationError('operationId');
        if (!rdoc) {
            await handler.limitRate('add_record', 60, SystemModel.get('limit.submission_user'), '{{user}}');
            await handler.limitRate('add_record', 60, SystemModel.get('limit.submission'));
            const rid = await record.add(domainId, pid, uid, lang, code, false, { type: 'judge',
                setPractice: { tid, paperKey: paper.key, operationId, kind: fact.kind, judged: fact.judged } });
            rdoc = await record.get(domainId, rid);
            if (!rdoc) throw new Error('set_practice_record_missing');
            logger.info('accepted domain=%s tid=%s uid=%d paper=%s pid=%d rid=%s revision=%d', domainId, tid, uid, paper.key, pid, rid,
                tdoc.setConfig?.revision ?? tdoc.legacyDeadline.revision);
        }
        return { rid: rdoc._id, tdoc };
    }));
    return withSetParticipantBoundary(domainId, tid, participant, async () => {
        const rdoc = await record.get(domainId, accepted.rid);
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
            if (!rdoc.judgeAt && rdoc.status === STATUS.STATUS_WAITING && !await task.coll.findOne({ rid: rdoc._id }, { projection: { _id: 1 } })) {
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
        return practiceResult(accepted.tdoc, rdoc);
    });
}
