import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { isRecord, planHandIn, planRoundEntry, storedSetConfigOrNull } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, ValidationError } from '../error';
import { withContestEditReadBoundary } from '../lib/contest-edit-boundary';
import { canOpenExamPaperAfterFail, examAttemptsUsed, isExamPaperFinalized, isExamPaperStarted, legacyExamRoundId } from '../lib/exam-paper';
import { revisionOf } from '../lib/exam-recovery-contract';
import { participantKey, withSetParticipantBoundary, withVigilIdentity } from '../lib/set-participant-boundary';
import { clientPageBinding } from '../lib/vigil-page';
import { PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { getParticipationMode, isTeamBatchFinalizationPending } from '../model/contest-participation';
import { getTeamByMember } from '../model/contest-team';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import { getParticipantControl } from '../model/exam-control';
import {
    FinishJournal, finishSnapshot, mongoFinishStore, parseFinishIntent, parseFinishRequest, sameIntent,
    type FinishFact, type FinishHooks, type FinishIntent, type FinishRecord, type FinishSnapshot, type FinishTarget,
} from '../model/exam-finish-intent';
import ProblemModel from '../model/problem';
import { isActiveSupplementRound, listRounds } from '../model/set-round';
import db from '../service/db';
import { Handler } from '../service/server';
import { mirrorVigilFinish } from '../service/vigil-bridge';
import { issuedFor } from './exam-recovery-draft';

const logger = new Logger('exam-finish-api');
type Credentials = Pick<ReturnType<typeof parseFinishRequest>, 'sessionTag' | 'bindingEpoch'>;
interface Guard {
    clientSessionKeyFromSession(session: unknown): string;
    currentClientSession(key: string): Promise<unknown>;
}

function changed(): never {
    throw new ValidationError('target_changed', null, localizedErrorText`作答状态已变化，请刷新页面后重新确认。`);
}

function journal() {
    return new FinishJournal(mongoFinishStore(db.collection<FinishRecord>('contest.finishIntents')));
}

async function authorize(handler: Handler, request: Credentials, operationId: string) {
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    const guard = (global.Hydro.model as unknown as { vigilguard?: Guard }).vigilguard;
    const sid = guard?.clientSessionKeyFromSession(handler.session);
    if (!sid || !guard) changed();
    const row = await guard.currentClientSession(sid);
    const sessionId = handler.session?.examSessionId;
    const active = clientPageBinding({ sid, domainId, uid, vigilSessionId: sessionId }, row);
    if (!isRecord(row) || !active || typeof sessionId !== 'string'
        || (row.contestId !== null && !(row.contestId instanceof ObjectId))
        || active.sessionTag !== request.sessionTag || active.bindingEpoch !== request.bindingEpoch) changed();
    const { machineId, tid, bindingEpoch } = active;
    return { target: { operationId, domainId, uid, sessionId, machineId, tid, bindingEpoch }, row };
}

async function loadScope(target: FinishTarget, tid: ObjectId) {
    const { domainId, uid } = target;
    const tdoc = await contest.get(domainId, tid);
    if (!tdoc || tdoc.domainId !== domainId || !tid.equals(tdoc.docId) || isTeamBatchFinalizationPending(tdoc)) changed();
    const grouped = getParticipationMode(tdoc) === 'team';
    const team = grouped ? await getTeamByMember(domainId, tid, uid) : null;
    if (grouped && !team) changed();
    return { tdoc, team, tid };
}

type Scope = Awaited<ReturnType<typeof loadScope>>;

/** Match the ordering used for official answer writes. The Vigil RPCs run outside these locks. */
async function exclusive<T>(target: FinishTarget, run: (scope: Scope | null) => Promise<T>) {
    const { domainId, uid } = target;
    if (!target.tid) return withVigilIdentity(domainId, uid, () => run(null));
    const tid = new ObjectId(target.tid);
    return withContestEditReadBoundary(domainId, tid, () => withContestTeamReadBoundary(domainId, tid, async () => {
        const scope = await loadScope(target, tid);
        return withSetParticipantBoundary(domainId, tid, participantKey(uid, scope.team?.teamId), () =>
            withVigilIdentity(domainId, uid, () => run(scope)));
    }));
}

async function evidence(scope: Scope, uid: number) {
    const { tdoc, team, tid } = scope;
    const { domainId } = tdoc;
    const config = storedSetConfigOrNull(tdoc);
    const [status, control, rounds] = await Promise.all([
        contest.getStatus(domainId, tid, uid),
        getParticipantControl(domainId, tid, uid),
        config ? listRounds(domainId, tid, participantKey(uid, team?.teamId)) : [],
    ]);
    return { status, controlVersion: control.controlVersion, rounds, last: rounds.at(-1), config };
}

async function prepare(
    handler: Handler, request: Credentials, target: FinishTarget, editRev: string, scope: Scope | null,
): Promise<FinishSnapshot> {
    const { target: live, row } = await authorize(handler, request, target.operationId);
    if (revisionOf(target) !== revisionOf(live)) changed();
    if (!scope) return finishSnapshot({ ...target, controlVersion: 0, action: 'leave' }, [editRev]);
    const { tdoc, team } = scope;
    const { domainId, uid } = target;
    const member = team && team.captainUid !== uid;
    if (team) {
        if (row.participationMode !== 'team' || !(row.teamId instanceof ObjectId) || !team.teamId.equals(row.teamId)
            || row.teamRevision !== team.revision || row.teamRole !== (member ? 'member' : 'captain')
            || (!member && (!isRecord(row.capabilities) || row.capabilities.canSubmit !== true))) changed();
    } else if (row.participationMode === 'team') changed();
    const { status, controlVersion, config, last, rounds } = await evidence(scope, uid);
    if (contest.isClientFinished(status)) changed();
    const identity = { ...target, controlVersion };
    const versions = [
        editRev, team?.teamId, team?.revision, tdoc.rule, tdoc.beginAt, tdoc.endAt, config?.revision, config?.settings,
        status?.startAt, status?.paperFinalizedAt, status?.examAttemptsUsed, last?._id, last?.state, last?.closedAt, last?.paperVersion,
    ];
    if (member) return finishSnapshot({ ...identity, action: 'member' }, versions);
    if (!config && tdoc.rule !== 'exam') {
        return finishSnapshot({ ...identity, action: isExamPaperStarted(status) ? 'end' : 'leave' }, versions);
    }
    const now = new Date();
    if (config) {
        if (config.publication !== 'published') changed();
        if (!last || (last.state === 'closed' && !isActiveSupplementRound(last, config.settings, tdoc.endAt, now))) {
            const entry = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
            return finishSnapshot({ ...identity, action: 'leave' }, [...versions, entry.action]);
        }
    } else if (!isExamPaperStarted(status) || isExamPaperFinalized(status)) {
        return finishSnapshot({ ...identity, action: 'leave' }, versions);
    }
    const issued = await issuedFor(handler, tdoc, team?.teamId ?? null);
    if (issued.controlVersion !== controlVersion || now >= issued.deadline) changed();
    if (config && planHandIn(config.settings, 'open', now, issued.deadline) !== 'close') {
        throw new ValidationError('earlyHandIn', null, localizedErrorText`本场不允许提前交卷。`);
    }
    const roundNo = last?.roundNo ?? examAttemptsUsed(status) + 1;
    const problems = await ProblemModel.getMulti(domainId, { docId: { $in: issued.pids } }, ['docId', 'structureRevision']).toArray();
    if (problems.length !== issued.pids.length) changed();
    const structure = problems.sort((a, b) => a.docId - b.docId).map((p) => [p.docId, p.structureRevision ?? 0]);
    const paperRev = revisionOf([issued.id, issued.version, issued.pids, tdoc.setPoints, structure]);
    const answerRev = revisionOf([...issued.answerRevs].sort(([a], [b]) => a - b));
    return finishSnapshot({
        ...identity, action: 'handIn', roundId: issued.id, roundNo, mode: issued.mode, paperRev, answerRev, editRev,
    }, [...versions, issued.deadline]);
}

function accepted(operationId: string, next: 'overview' | 'supplement' | 'exit' = 'exit', closure?: FinishFact['closure']): FinishFact {
    return { result: { operationId, state: 'accepted', next }, ...(closure ? { closure } : {}) };
}

async function mark(intent: FinishIntent, tid: ObjectId) {
    const { domainId, uid, sessionId, machineId, operationId } = intent;
    await contest.markClientFinished(domainId, tid, uid, {
        operationId, sessionId, machineId, reason: intent.action === 'handIn' ? 'student_submit' : 'student_exit',
    });
    logger.info('operation=%s stage=client_finished tid=%s uid=%d', operationId, intent.tid, uid);
}

/** Only a marker written by this operation proves a successful close after process loss. */
async function readCommitted(intent: FinishIntent, scope: Scope | null): Promise<FinishFact | null> {
    if (!scope || intent.action === 'leave') return null;
    const { tdoc, tid } = scope;
    const { uid, operationId } = intent;
    const { status, config, controlVersion, rounds, last } = await evidence(scope, uid);
    if (controlVersion !== intent.controlVersion) return null;
    const marked = contest.isClientFinished(status);
    if (marked && status?.clientFinishedOperationId !== operationId) return null;
    if (intent.action !== 'handIn') return marked ? accepted(operationId) : null;
    const now = new Date();
    let next: 'exit' | 'overview' | 'supplement' = 'exit';
    let closedAt: unknown;
    let closeReason: unknown;
    if (config) {
        if (last?.state !== 'closed' || last.finishOperationId !== operationId || last.roundNo !== intent.roundNo
            || last._id.toHexString() !== intent.roundId) return null;
        ({ closedAt, closeReason } = last);
        const entry = planRoundEntry(config.settings, { beginAt: tdoc.beginAt, endAt: tdoc.endAt, now }, rounds);
        if (isActiveSupplementRound(last, config.settings, tdoc.endAt, now)) next = 'supplement';
        else if (entry.action === 'open' || (entry.action === 'deny' && entry.code === 'set_round_grading_pending')) next = 'overview';
    } else {
        if (!status || status.finishOperationId !== operationId || !isExamPaperFinalized(status)
            || examAttemptsUsed(status) !== intent.roundNo
            || legacyExamRoundId({ ...status, examAttemptsUsed: intent.roundNo - 1 }) !== intent.roundId) return null;
        closedAt = status.paperFinalizedAt;
        closeReason = status.closeReason;
        if (canOpenExamPaperAfterFail(tdoc, status, now)) next = 'overview';
    }
    if (!(closedAt instanceof Date) || (closeReason !== 'student_hand_in' && closeReason !== 'timeout')) return null;
    if (next === 'exit' && !marked) await mark(intent, tid);
    return accepted(operationId, next, { closedAt: closedAt.toISOString(), closeReason });
}

function recover(intent: FinishIntent) {
    return exclusive(intent, (scope) => readCommitted(intent, scope));
}

function createHooks(handler: Handler, req: ReturnType<typeof parseFinishRequest>, target: FinishTarget, editRev: string): FinishHooks {
    const fresh = (scope: Scope | null) => prepare(handler, req, target, editRev, scope);
    return {
        async preview() {
            try {
                return await exclusive(target, fresh);
            } catch (error) {
                if (!(error instanceof ValidationError) || req.phase === 'preview') throw error;
                logger.info('operation=%s stage=refresh state=refused', target.operationId);
                return null;
            }
        },
        mirror: mirrorVigilFinish,
        recover,
        commit: (expected) => exclusive(target, async (scope) => {
            const { intent, revision } = await fresh(scope);
            if (revision !== expected.revision || !sameIntent(intent, expected.intent)) changed();
            if (intent.action === 'leave') return accepted(intent.operationId);
            if (!scope) changed();
            if (intent.action !== 'handIn') {
                await mark(intent, scope.tid);
                return accepted(intent.operationId);
            }
            const { finalizePaperForUser } = require('./paper') as typeof import('./paper');
            await finalizePaperForUser(intent.domainId, scope.tid, intent.uid, {
                tdoc: scope.tdoc, source: 'vigil_confirmed', closeReason: 'student_hand_in', finishOperationId: intent.operationId,
                expectedControlVersion: intent.controlVersion,
            });
            return (await readCommitted(intent, scope)) ?? changed();
        }),
    };
}

export class ClientFinishHandler extends Handler {
    async post() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const req = parseFinishRequest(this.request.body);
        const operationId = req.phase === 'preview' ? randomUUID() : req.operationId;
        const { target } = await authorize(this, req, operationId);
        const hooks = createHooks(this, req, target, req.phase === 'status' ? '' : req.editRev);
        if (req.phase === 'preview') {
            const { intent, revision } = await hooks.preview() ?? changed();
            this.response.body = { preview: {
                operationId, revision, action: intent.action, tid: intent.tid,
                ...(intent.action === 'handIn' && { roundId: intent.roundId, mode: intent.mode }),
            } };
            return;
        }
        const store = journal();
        const result = req.phase === 'status' ? await store.status(target, req.revision, hooks)
            : req.phase === 'fence' ? await store.fence(target, req.revision, hooks)
                : await store.confirm(target, req.revision, req.attempt, hooks);
        this.response.body = { result };
    }
}

export async function lookupClientFinishes(body: unknown) {
    if (!isRecord(body) || Object.keys(body).length !== 1 || !Array.isArray(body.intents)
        || !body.intents.length || body.intents.length > 64) throw new ValidationError('intents');
    const store = journal();
    const targets = body.intents.map(parseFinishIntent);
    const items = [];
    for (const target of targets) items.push(await store.lookup(target, recover));
    return { items };
}

export async function apply(ctx: { Route: (name: string, path: string, handler: typeof Handler, priv?: number) => void }) {
    ctx.Route('exam_mode_finish', '/api/exam-mode/finish', ClientFinishHandler, PRIV.PRIV_USER_PROFILE);
}
