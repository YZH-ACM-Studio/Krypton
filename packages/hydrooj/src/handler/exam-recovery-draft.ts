import { ObjectId } from 'mongodb';
import { effectiveProblemKind, formalSetEnd, isRecord, roundEffectiveEnd, storedSetConfigOrNull } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { ValidationError } from '../error';
import type { ProblemDoc, Tdoc } from '../interface';
import { withContestEditReadBoundary } from '../lib/contest-edit-boundary';
import {
    examPaperPersonalEnd, examStatusAcceptsDraft, isExamDraftsClearing, isExamPaperFinalized, isExamPaperInWindow,
    isExamPaperStarted, legacyExamRoundId, resolveExamPaperPids,
} from '../lib/exam-paper';
import {
    parseRecoveryRequest, revisionOf, type RecoveryProblem, type RecoveryScope,
} from '../lib/exam-recovery-contract';
import { parsePracticeConfigObject } from '../lib/problem-config';
import { parseRoundTid } from '../lib/set-answer-request';
import { participantKey, withSetParticipantBoundary, withVigilIdentity } from '../lib/set-participant-boundary';
import { assertSetAudience, assertSetParticipation } from '../lib/set-participation-access';
import { vigilSessionTag } from '../lib/vigil-page';
import { PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { getParticipationMode, isTeamBatchFinalizationPending } from '../model/contest-participation';
import * as contestTeam from '../model/contest-team';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import { requireReady } from '../model/exam-readiness';
import { assertParticipantCanWrite, getParticipantControl } from '../model/exam-control';
import { readRecovery, writeRecovery } from '../model/exam-recovery-draft';
import { coll as officialDrafts } from '../model/paper-draft';
import ProblemModel from '../model/problem';
import record from '../model/record';
import { isActiveSupplementRound } from '../model/set-round';
import system from '../model/system';
import db from '../service/db';
import { Handler } from '../service/server';

const logger = new Logger('exam-recovery');

interface ClientGate {
    clientSessionKeyFromSession(session: unknown): string;
    currentClientSession(key: string): Promise<unknown>;
    assertActiveTeamSubmissionSession(key: string, domainId: string, tid: ObjectId, uid: number, teamId: ObjectId): Promise<unknown>;
}

function refuse(reason: string): never {
    throw new ValidationError(reason);
}

export async function recoveryBinding(handler: Handler, tid: ObjectId, teamId: ObjectId | null) {
    const { _id: domainId } = handler.domain;
    const { _id: uid } = handler.user;
    const guard = (global.Hydro.model as unknown as { vigilguard?: ClientGate }).vigilguard;
    const key = guard?.clientSessionKeyFromSession(handler.session);
    if (!guard || !key) refuse('client_required');
    const doc = teamId
        ? await guard.assertActiveTeamSubmissionSession(key, domainId, tid, uid, teamId)
        : await guard.currentClientSession(key);
    if (!isRecord(doc) || doc.domainId !== domainId || doc.uid !== uid || doc.active !== true
        || !(doc.expiresAt instanceof Date) || !(doc.expiresAt.getTime() > Date.now())
        || !(doc.contestId instanceof ObjectId) || !doc.contestId.equals(tid)
        || typeof doc.vigilSessionId !== 'string' || !doc.vigilSessionId
        || typeof doc.machineId !== 'string' || !doc.machineId
        || typeof doc.bindingEpoch !== 'number' || !Number.isSafeInteger(doc.bindingEpoch) || doc.bindingEpoch < 1
        || (doc.participationMode === 'team') !== Boolean(teamId)) refuse('target_changed');
    // A still-open document must not adopt a different student's new cookie.
    if (handler.request.headers?.['x-vigil-page'] !== `${vigilSessionTag(doc.vigilSessionId)}.${doc.bindingEpoch}`) refuse('target_changed');
    return { sessionId: doc.vigilSessionId, bindingEpoch: doc.bindingEpoch, machine: doc.machineId };
}

interface Issued {
    id: string;
    pids: number[];
    mode: RecoveryScope['mode'];
    deadline: Date;
    controlVersion: number;
    answerRevs: Map<number, string>;
    version?: string;
    lockedKinds?: Set<string>;
}

export async function issuedFor(handler: Handler, tdoc: Tdoc, teamId: ObjectId | null, selected?: number[]): Promise<Issued> {
    const { domainId, docId: tid } = tdoc;
    const uid = handler.user._id;
    const config = storedSetConfigOrNull(tdoc);
    const now = new Date();
    const answerRevs = new Map<number, string>();
    if (!config) {
        const exam = tdoc.rule === 'exam';
        if (exam && teamId) refuse('round');
        const status = await contest.getStatus(domainId, tid, uid);
        const id = legacyExamRoundId(exam ? status : { startAt: status?.startAt });
        if (!status?.attend || !id || !isExamPaperStarted(status) || isExamPaperFinalized(status)
            || isExamDraftsClearing(status) || contest.isClientFinished(status)) refuse('round');
        await assertSetAudience(domainId, tdoc, handler.user, exam ? 'exam' : tdoc.rule === 'homework' ? 'homework' : 'contest', 'participant');
        const formal = tdoc.legacyDeadline
            ? { ...tdoc, endAt: formalSetEnd(tdoc.legacyDeadline.late, tdoc.endAt) } : tdoc;
        if (!isExamPaperInWindow(formal, status, now)) refuse('round');
        const deadline = examPaperPersonalEnd(formal, status);
        const { control } = await assertParticipantCanWrite(domainId, tid, uid, {
            roundState: 'open', now, effectiveDeadline: deadline,
        });
        const lockedKinds = new Set<string>();
        const pids = exam ? resolveExamPaperPids(tdoc, status) : tdoc.pids;
        const allowed = new Set(pids);
        const ids = selected ? selected.filter((pid) => allowed.has(pid)) : pids;
        const versions = exam ? await officialDrafts.find({ domainId, tid, uid }, {
            projection: { pid: 1, createdAt: 1, contentAcceptedAt: 1, updatedAt: 1, submittedRid: 1, lockedKinds: 1 },
        }).toArray() : [];
        for (const draft of versions) {
            if (!examStatusAcceptsDraft(status, draft)) continue;
            for (const kind of draft.lockedKinds ?? []) lockedKinds.add(kind);
            answerRevs.set(draft.pid, revisionOf([
                draft._id, draft.contentAcceptedAt ?? draft.updatedAt, draft.submittedRid,
            ]));
        }
        const submissions = await record.coll.aggregate<{ _id: number; rid: ObjectId }>([
            { $match: {
                domainId, contest: tid, ...teamId ? { contestTeamId: teamId } : { uid }, pid: { $in: ids },
                ...exam && status.examJournalAfter instanceof ObjectId ? { _id: { $gt: status.examJournalAfter } } : {},
            } },
            { $group: { _id: '$pid', rid: { $max: '$_id' } } },
        ]).toArray();
        for (const { _id, rid } of submissions) answerRevs.set(_id, revisionOf([answerRevs.get(_id), rid]));
        return {
            id, pids, lockedKinds,
            mode: 'regular', answerRevs, deadline, controlVersion: control.controlVersion,
        };
    }
    const access = await assertSetParticipation(handler, tdoc, true);
    if (!access.hasClient || contest.isClientFinished(access.status)) refuse('client_required');
    const key = participantKey(uid, teamId);
    const round = await db.collection<import('../model/set-round').RoundDoc>('contest.rounds')
        .findOne({ domainId, tid, participantKey: key }, { sort: { roundNo: -1 }, projection: {
            _id: 1, roundNo: 1, state: 1, closeReason: 1, paperPids: 1, paperVersion: 1, supplementPids: 1,
            startedAt: 1, effectiveDeadlineAt: 1, legacy: 1,
        } });
    if (!round || round.legacy?.scoreLocked) refuse('round');
    const deadline = roundEffectiveEnd(config.settings, tdoc.endAt, round);
    const supplement = isActiveSupplementRound(round, config.settings, tdoc.endAt, now);
    if (!supplement && round.state !== 'open') refuse('round');
    const added = supplement ? round.supplementPids : undefined;
    const pids = round.paperPids.filter((pid) => (!added || added.includes(pid)) && !tdoc.setPoints?.[pid]?.excluded);
    // A supplement can revoke the captain's finish marker without changing team membership.
    const control = teamId ? await getParticipantControl(domainId, tid, uid) : (await assertParticipantCanWrite(domainId, tid, uid, {
        roundState: round.state, closeReason: round.closeReason, now, effectiveDeadline: deadline, supplementPids: added,
    })).control;
    const { controlVersion } = control;
    if (teamId) {
        await requireReady(domainId, tid.toHexString(), uid, { roundId: round._id.toHexString(), roundNo: round.roundNo }, controlVersion);
    }
    const ids = selected ? selected.filter((id) => pids.includes(id)) : pids;
    const [official, attempts] = await Promise.all([
        db.collection<{ domainId: string; roundId: ObjectId; pid: number; version: number }>('contest.answers').find(
            { domainId, roundId: round._id, pid: { $in: ids } }, { projection: { pid: 1, version: 1 } },
        ).toArray(),
        record.coll.aggregate<{ _id: number; rid: ObjectId }>([
            { $match: { domainId, setRoundId: round._id, pid: { $in: ids }, setAnswerVersion: { $exists: false } } },
            { $group: { _id: '$pid', rid: { $max: '$_id' } } },
        ]).toArray(),
    ]);
    for (const { _id, rid } of attempts) answerRevs.set(_id, `code.${rid.toHexString()}`);
    for (const { pid, version } of official) answerRevs.set(pid, `answer.${version}`);
    return {
        id: round._id.toHexString(), mode: supplement ? 'supplement' : 'regular',
        deadline, controlVersion, answerRevs, pids, version: round.paperVersion,
    };
}

export async function withRecoveryScope<T>(
    handler: Handler, selected: number[] | undefined, run: (scope: RecoveryScope) => Promise<T>,
): Promise<T> {
    handler.checkPriv(PRIV.PRIV_USER_PROFILE);
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    const tid = parseRoundTid(handler.request.params);
    return withContestEditReadBoundary(domainId, tid, () => withContestTeamReadBoundary(domainId, tid, async () => {
        const tdoc = await contest.get(domainId, tid);
        if (!tdoc || isTeamBatchFinalizationPending(tdoc)) refuse('round');
        const team = getParticipationMode(tdoc) === 'team'
            ? await contestTeam.getTeamByMember(domainId, tid, uid) : null;
        if (getParticipationMode(tdoc) === 'team' && team?.captainUid !== uid) refuse('team');
        const teamId = team?.teamId ?? null;
        return withSetParticipantBoundary(domainId, tid, participantKey(uid, teamId), () => withVigilIdentity(domainId, uid, async () => {
            const binding = await recoveryBinding(handler, tid, teamId);
            const issued = await issuedFor(handler, tdoc, teamId, selected);
            const ids = selected ?? issued.pids;
            const allowed = new Set(issued.pids);
            if (ids.some((pid) => !allowed.has(pid))) refuse('pid');
            const problems = new Map<number, RecoveryProblem>();
            const projection: (keyof ProblemDoc)[] = ['docId', 'problemKind', 'structureRevision'];
            if (selected) projection.push('config', 'reference');
            for await (const doc of ProblemModel.getMulti(domainId, { docId: { $in: ids } }, projection).batchSize(48)) {
                if (issued.lockedKinds?.size) {
                    const kind = effectiveProblemKind(doc);
                    const lock = kind === 'true_false' ? 'single' : kind === 'program_fill' ? 'fill_program' : kind;
                    if (issued.lockedKinds.has(lock)) {
                        if (selected) refuse('pid');
                        allowed.delete(doc.docId);
                        continue;
                    }
                }
                let configSource: { config?: unknown } | null = doc;
                if (selected && doc.reference) {
                    configSource = await ProblemModel.get(doc.reference.domainId, doc.reference.pid, ['config'], true);
                }
                const config: unknown = selected ? parsePracticeConfigObject(configSource) : null;
                if (selected && !config) refuse('config');
                problems.set(doc.docId, {
                    problemKind: doc.problemKind, config,
                    answerRev: issued.answerRevs.get(doc.docId) ?? 'none',
                    problemRev: revisionOf([doc.docId, doc.problemKind, doc.structureRevision ?? 0]),
                });
            }
            if (problems.size !== (selected ? ids.length : allowed.size)) refuse('pid');
            return run({
                domainId, tid, uid, problems, maxCode: system.get('limit.codelength') ?? 128 * 1024,
                sessionId: binding.sessionId, bindingEpoch: binding.bindingEpoch,
                roundId: issued.id, mode: issued.mode, paperRev: revisionOf([issued.id, issued.version, issued.pids]),
                deadline: issued.deadline, controlVersion: issued.controlVersion,
                async recheck() {
                    await requireReady(domainId, tid.toHexString(), uid, undefined, issued.controlVersion);
                    const latest = await recoveryBinding(handler, tid, teamId);
                    if (latest.machine !== binding.machine || latest.sessionId !== binding.sessionId
                        || latest.bindingEpoch !== binding.bindingEpoch) refuse('target_changed');
                },
            });
        }));
    }));
}

class RecoveryHandler extends Handler {
    async get() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        const raw = this.request.query?.pid;
        if (raw !== undefined && (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(+raw))) refuse('pid');
        const pid = raw === undefined ? undefined : Number(raw);
        this.response.body = await withRecoveryScope(this, pid ? [pid] : undefined, (scope) => readRecovery(scope, undefined, pid));
    }

    async post() {
        this.response.addHeader('Cache-Control', 'private, no-store');
        const request = parseRecoveryRequest(this.request.body);
        this.response.body = await withRecoveryScope(this, request.items.map((item) => item.pid), async (scope) => {
            const items = await writeRecovery(scope, request);
            logger.info('recovery domain=%s tid=%s uid=%d round=%s epoch=%d changes=%s',
                scope.domainId, scope.tid, scope.uid, scope.roundId, scope.bindingEpoch,
                items.map((r, i) => [request.items[i].operationId, r.pid, r.revision, r.status].join('/')).join(','));
            return { items };
        });
    }
}

export async function apply(ctx: { Route: (name: string, path: string, handler: typeof Handler, priv?: number) => void }) {
    for (const prefix of ['paper', 'exam-mode']) {
        ctx.Route(`exam_recovery_${prefix}`, `/${prefix}/:tid/round/recovery-drafts`, RecoveryHandler, PRIV.PRIV_USER_PROFILE);
    }
}
