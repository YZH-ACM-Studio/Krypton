import { randomInt } from 'crypto';
import { ObjectId } from 'mongodb';
import {
    isRecord,
    activePaperPids,
    effectiveProblemKind,
    formalSetEnd,
    readStoredSetConfig,
    resolveRoundCloseReason,
    roundEffectiveEnd,
    type ProblemKind,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import {
    ContestAlreadyAttendedError,
    ContestClientFinishedError,
    ContestNotFoundError,
    localizedErrorText,
    PermissionError,
    ProblemNotFoundError,
    ValidationError,
} from '../error';
import type { Tdoc } from '../interface';
import { withContestEditReadBoundary } from '../lib/contest-edit-boundary';
import { parseRoundTid, parseSaveBody } from '../lib/set-answer-request';
import { withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { loadSetProblemFacts } from '../lib/set-paper-facts';
import { assertSetAudience, assertSetParticipation } from '../lib/set-participation-access';
import { assertSetCapability, createSetPermissionReader, isSetManager } from '../lib/set-permissions';
import { getSetResultVisibility } from '../lib/set-result-visibility';
import {
    buildStudentExamControlStatus,
    legacyFormalEndAt,
    loadSetStudentState,
    parseOptionalExpectedControlVersion as parseStudentExpectedControlVersion,
    setAnswerResponse,
} from '../lib/set-student-state';
import { confirmVigilContestAttendance } from '../lib/vigil-integration-attendance';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { getParticipationMode, isTeamBatchFinalizationPending } from '../model/contest-participation';
import * as contestTeam from '../model/contest-team';
import { withContestTeamReadBoundary } from '../model/contest-team-gate';
import ProblemModel from '../model/problem';
import {
    handInRound,
    openOrResumeRound,
    participantKey,
    projectParticipantStatus,
    readParticipantRound,
    saveOfficialKind,
    settleParticipantRounds,
    wasOfficialSaveAccepted,
} from '../model/set-round';
import { Handler } from '../service/server';

const logger = new Logger('set-answer');

export function parseOptionalExpectedControlVersion(body: unknown, query?: unknown): number | undefined {
    if (typeof parseStudentExpectedControlVersion === 'function') {
        return parseStudentExpectedControlVersion(body, query);
    }
    const parseOne = (source: unknown): number | undefined => {
        if (!isRecord(source)) return undefined;
        const raw = source.expectedControlVersion;
        if (raw === undefined || raw === null || raw === '') return undefined;
        const parsed = typeof raw === 'number'
            ? raw
            : typeof raw === 'string' && /^\d+$/.test(raw.trim())
                ? Number(raw.trim())
                : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号无效。`);
        }
        return parsed;
    };
    const fromBody = parseOne(body);
    const fromQuery = parseOne(query);
    if (fromBody !== undefined && fromQuery !== undefined && fromBody !== fromQuery) {
        throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号冲突。`);
    }
    return fromBody ?? fromQuery;
}

function examControlModel() {
    return require('../model/exam-control') as typeof import('../model/exam-control');
}

function containerVisibilityLib() {
    return require('../lib/container-visibility') as typeof import('../lib/container-visibility');
}

function courseExamGateLib() {
    return require('../lib/course-exam-gate') as typeof import('../lib/course-exam-gate');
}

function teachPermissionsLib() {
    return require('../lib/teach-permissions') as typeof import('../lib/teach-permissions');
}

function homeworkAccessModel() {
    return require('../model/homework-access') as typeof import('../model/homework-access');
}

function requestBody(handler: Handler): Record<string, unknown> {
    if (!isRecord(handler.request.body)) throw new ValidationError('body');
    return handler.request.body;
}

function requestedRound(body: Record<string, unknown>): ObjectId {
    if (typeof body.roundId !== 'string' || !/^[0-9a-f]{24}$/i.test(body.roundId)) {
        throw new ValidationError('roundId', null, localizedErrorText`请重新打开当前作答轮次。`);
    }
    return new ObjectId(body.roundId);
}

type Loaded = Awaited<ReturnType<SetRoundHandler['load']>>;

async function persistProjection(loaded: Loaded, changedRoundId: ObjectId) {
    const projection = await projectParticipantStatus(loaded.domainId, loaded.tid, loaded.uid, loaded.contestTeamId, changedRoundId);
    await contest.persistSetParticipantStatus(loaded.domainId, loaded.tid, loaded.uid, loaded.contestTeamId, projection);
}

function controlCodeOfError(error: unknown): string | null {
    if (!error || typeof error !== 'object') return null;
    const controlCode = (error as { controlCode?: unknown }).controlCode;
    if (typeof controlCode === 'string' && controlCode.startsWith('exam_control_')) return controlCode;
    return null;
}

interface ClientSessionGate {
    clientSessionKeyFromSession?: (session: unknown) => string;
    isValidClientSessionForContest?: (key: string, domainId: string, tid: ObjectId, uid: number) => Promise<boolean>;
}

function routePrefixOf(handler: Handler): 'paper' | 'homework' | 'contest' {
    const path = typeof (handler.request as { path?: unknown })?.path === 'string'
        ? (handler.request as { path: string }).path
        : '';
    if (/\/homework\/[^/]+\/round\/control-status/.test(path)) return 'homework';
    if (/\/contest\/[^/]+\/round\/control-status/.test(path)) return 'contest';
    return 'paper';
}

class SetRoundHandler extends Handler {
    routeId() {
        // Body/query values cannot replace a route's authorization target.
        return parseRoundTid(this.request.params);
    }

    async load(writing: boolean, starting = false, preloadedTdoc?: Tdoc) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = this.domain._id;
        const tid = this.routeId();
        const tdoc = preloadedTdoc ?? await contest.get(domainId, tid);
        const config = readStoredSetConfig(tdoc);
        const access = await assertSetParticipation(this, tdoc, writing, false, starting);
        if (isTeamBatchFinalizationPending(tdoc)) throw new ValidationError('round', null, localizedErrorText`队伍还没有定版，不能开始。`);
        let contestTeamId: ObjectId | null = null;
        if (getParticipationMode(tdoc) === 'team') {
            const team = await contestTeam.getTeamByMember(domainId, tid, this.user._id);
            if (!team) throw new ValidationError('round', null, localizedErrorText`你还没有加入队伍。`);
            if (writing && team.captainUid !== this.user._id) throw new ValidationError('team', null, localizedErrorText`请由队长开始、保存或结束团队作答。`);
            contestTeamId = team.teamId;
        }
        return { domainId, tid, tdoc, config, contestTeamId, uid: this.user._id, hasClient: access.hasClient };
    }

    async run<T>(writing: boolean, work: (loaded: Loaded) => Promise<T>, starting = false): Promise<T> {
        const tdoc = await contest.get(this.domain._id, this.routeId());
        const execute = async () => {
            const loaded = await this.load(writing, starting, tdoc);
            return withSetParticipantBoundary(loaded.domainId, loaded.tid, participantKey(loaded.uid, loaded.contestTeamId), () => work(loaded));
        };
        return getParticipationMode(tdoc) === 'team'
            ? withContestTeamReadBoundary(this.domain._id, tdoc.docId, execute) : execute();
    }
}

class SetRoundStartHandler extends SetRoundHandler {
    async post() {
        const expectedControlVersion = parseOptionalExpectedControlVersion(this.request.body, this.request.query);
        return withContestEditReadBoundary(this.domain._id, this.routeId(), () => this.run(true, async (loaded) => {
            const { beginAt, endAt } = loaded.tdoc;
            if (!(beginAt instanceof Date) || !(endAt instanceof Date)) throw new ValidationError('time');
            const poolPids = activePaperPids(loaded.tdoc.pids, loaded.tdoc.setPoints);
            const uniquePoolPids = Array.from(new Set(poolPids));
            let pdict: Record<number, { problemKind?: unknown }>;
            try {
                pdict = await ProblemModel.getList(loaded.domainId, uniquePoolPids, true, true, ['docId', 'problemKind'], true);
            } catch (error) {
                if (error instanceof ProblemNotFoundError) throw new ValidationError('pid');
                throw error;
            }
            const poolKinds = new Map<number, ProblemKind>();
            for (const pid of poolPids) {
                const pdoc = pdict[pid];
                if (!pdoc) throw new ValidationError('pid');
                poolKinds.set(pid, effectiveProblemKind(pdoc));
            }
            const round = await openOrResumeRound({
                domainId: loaded.domainId, tid: loaded.tid, uid: loaded.uid, contestTeamId: loaded.contestTeamId,
                settings: loaded.config.settings, beginAt, endAt, now: new Date(), poolPids, poolKinds,
                ...(loaded.tdoc.setPoints ? { issuedWithPaperPoints: true } : {}),
                ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
                randomInt: (maxExclusive) => randomInt(maxExclusive),
            });
            const status = await contest.getStatus(loaded.domainId, loaded.tid, loaded.uid);
            if (!status?.attend) {
                try {
                    await contest.attend(loaded.domainId, loaded.tid, loaded.uid);
                } catch (error) {
                    if (!(error instanceof ContestAlreadyAttendedError)) throw error;
                }
                const confirmed = await contest.getStatus(loaded.domainId, loaded.tid, loaded.uid);
                if (!confirmed?.attend) throw new Error(`Problem set attendance was not persisted for ${loaded.domainId}/${loaded.tid}/${loaded.uid}.`);
            }
            if (loaded.hasClient) {
                await confirmVigilContestAttendance(this, loaded.domainId, loaded.tid.toHexString(), loaded.uid, !status?.attend);
            }
            await persistProjection(loaded, round._id);
            logger.info('problem set round start domain=%s tid=%s uid=%d round=%d', loaded.domainId, loaded.tid.toHexString(), loaded.uid, round.roundNo);
            this.response.body = { roundId: round._id.toHexString(), roundNo: round.roundNo,
                paperPids: round.paperPids, startedAt: round.startedAt.toISOString() };
        }, true));
    }
}

class SetRoundSaveHandler extends SetRoundHandler {
    async post() {
        const rawBody = requestBody(this);
        const expectedControlVersion = parseOptionalExpectedControlVersion(rawBody, this.request.query);
        const savePayload = Object.hasOwn(rawBody, 'expectedControlVersion')
            ? Object.fromEntries(Object.entries(rawBody).filter(([key]) => key !== 'expectedControlVersion'))
            : rawBody;
        const body = parseSaveBody(savePayload);
        const tid = this.routeId();
        const tdoc = await contest.get(this.domain._id, tid);
        const accept = () => this.run(true, async (loaded) => {
            const request = {
                domainId: loaded.domainId, tid: loaded.tid, uid: loaded.uid, contestTeamId: loaded.contestTeamId,
                roundId: body.roundId, kind: body.kind, operationId: body.operationId, items: body.items,
                ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
            };
            try {
                const round = await readParticipantRound(loaded.domainId, loaded.tid, loaded.uid, loaded.contestTeamId, body.roundId);
                if (!round) throw new ValidationError('roundId');
                const saved = await saveOfficialKind({ ...request, round, settings: loaded.config.settings,
                    now: new Date(), finalEnd: loaded.tdoc.endAt });
                return { loaded, round, saved };
            } catch (error) {
                // Stay under the participant lock so no same-request writer can be accepted between this check and the response.
                if (await wasOfficialSaveAccepted(request)) throw error;
                const transport = this.resolveErrorTransport(error, 'api');
                const controlCode = controlCodeOfError(error);
                logger.error('problem set save rejected domain=%s tid=%s uid=%d round=%s operation=%s error=%s trace=%s',
                    loaded.domainId, loaded.tid, loaded.uid, body.roundId, body.operationId,
                    error instanceof Error ? error.message : String(error), transport.traceId ?? '');
                this.response.body = {
                    accepted: false,
                    error: transport.error,
                    ...(controlCode ? { controlCode } : {}),
                };
                return null;
            }
        });
        const result = tdoc.setConfig?.purpose === 'homework' || tdoc.setConfig?.purpose === 'exam'
            ? await withContestTeamReadBoundary(this.domain._id, tid, accept) : await accept();
        if (!result) return;
        const { loaded, round, saved } = result;
        await withSetParticipantBoundary(loaded.domainId, tid, participantKey(loaded.uid, loaded.contestTeamId), async () => {
            await persistProjection(loaded, round._id);
            const state = await loadSetStudentState(loaded.tdoc, loaded.uid, loaded.contestTeamId, undefined, {
                includeJournalAndResult: false,
                latchAfterDeadline: false,
            });
            // A retry acknowledges its own round, never a newer round's answers.
            const matchingDrafts = state.round?._id.equals(round._id)
                && Object.entries(saved.versions).every(([pid, version]) => state.answers.find((answer) => answer.pid === Number(pid))?.version === version);
            this.response.body = { ...saved, ...(matchingDrafts ? { drafts: state.answers } : {}) };
        });
    }
}

class SetRoundAnswersHandler extends SetRoundHandler {
    async get() {
        const now = new Date();
        const preTdoc = await contest.get(this.domain._id, this.routeId());
        const afterDeadline = await examControlModel().resolveContestAfterDeadlineState(this.domain._id, preTdoc.docId, now, preTdoc);
        return this.run(false, async (loaded) => {
            const requested = this.args?.feedbackPid;
            if (requested !== undefined) {
                await assertSetCapability(loaded.tdoc, this.user, 'view');
                if (typeof requested !== 'string' || !/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(Number(requested))) {
                    throw new ValidationError('feedbackPid');
                }
                const pid = Number(requested);
                const round = await readParticipantRound(loaded.domainId, loaded.tid, loaded.uid, loaded.contestTeamId);
                if (!round?.paperPids.includes(pid)) throw new ValidationError('feedbackPid');
                const fact = (await loadSetProblemFacts(ProblemModel, loaded.domainId, [pid])).get(pid);
                if (!fact?.judged) throw new ValidationError('feedbackPid');
                const feedback = getSetResultVisibility(loaded.config.settings, fact, {
                    now, endAt: loaded.tdoc.endAt, roundClosedAt: round.closedAt, afterDeadlineOpen: afterDeadline.open,
                });
                this.response.body = { pid, roundId: round._id.toHexString(), feedback };
                return;
            }
            const state = await loadSetStudentState(loaded.tdoc, loaded.uid, loaded.contestTeamId, now, {
                includeJournalAndResult: false,
                afterDeadline,
            });
            if (state.examControl?.obscurePaper) {
                const { ExamControlActionError } = examControlModel();
                throw new ExamControlActionError(state.examControl.blockReason ?? 'exam_control_network_wait');
            }
            this.response.body = setAnswerResponse(state);
        });
    }
}

class SetRoundHandInHandler extends SetRoundHandler {
    async post() {
        const rawBody = requestBody(this);
        const roundId = requestedRound(rawBody);
        const expectedControlVersion = parseOptionalExpectedControlVersion(rawBody, this.request.query);
        return this.run(true, async (loaded) => {
            const now = new Date();
            const round = await readParticipantRound(loaded.domainId, loaded.tid, loaded.uid, loaded.contestTeamId, roundId);
            if (!round) throw new ValidationError('roundId');
            const wasSupplement = round.state === 'closed'
                && !round.legacy?.scoreLocked
                && resolveRoundCloseReason(round.closeReason) === 'student_hand_in'
                && Array.isArray(round.supplementPids)
                && round.supplementPids.length > 0
                && now.getTime() < roundEffectiveEnd(loaded.config.settings, loaded.tdoc.endAt, round).getTime();
            await handInRound(round, loaded.config.settings, now, loaded.tdoc.endAt, {
                closeReason: 'student_hand_in',
                ...(expectedControlVersion === undefined ? {} : { expectedControlVersion }),
            });
            await persistProjection(loaded, round._id);
            logger.info('problem set hand-in domain=%s tid=%s uid=%d round=%s supplement=%s',
                loaded.domainId, loaded.tid.toHexString(), loaded.uid, round._id.toHexString(), String(wasSupplement));
            this.response.body = {
                closed: true,
                ...(wasSupplement ? { supplementClosed: true } : {}),
                roundId: round._id.toHexString(),
            };
        });
    }
}

/**
 * Lightweight student control-status endpoint (TIME.3):
 * - Supports configured problem sets AND legacy exam / contest / homework containers.
 * - Never returns problem statements, options, starter code, drafts, or answers.
 * - Allows reconnect checks past contest endAt (A59) so clients distinguish extended open vs closed.
 */
class SetRoundControlStatusHandler extends Handler {
    async get() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.response.addHeader('Cache-Control', 'no-store');
        const domainId = this.domain._id;
        const tid = parseRoundTid(this.request.params);
        const tdoc = await contest.get(domainId, tid);
        if (!tdoc || tdoc.domainId !== domainId) throw new ContestNotFoundError(domainId, tid);
        const now = new Date();
        const uid = this.user._id;
        const prefix = routePrefixOf(this);
        const controlModel = examControlModel();

        if (tdoc.setConfig !== undefined) {
            const config = readStoredSetConfig(tdoc);
            const access = await assertSetParticipation(this, tdoc, false, true);
            const staffOrCollaborator = isSetManager(tdoc, this.user)
                || await teachPermissionsLib().isActiveTeachCollaboratorForContestDoc(domainId, uid, tdoc);
            if (access.clientOnlyView && !staffOrCollaborator) {
                const formalEnd = formalSetEnd(config.settings.late, tdoc.endAt);
                const activeExtended = now.getTime() >= tdoc.endAt.getTime()
                    && await controlModel.hasActiveExtendedRoundForUser(tdoc, uid, now);
                if (now.getTime() < formalEnd.getTime() || activeExtended) {
                    const perm = config.purpose === 'homework' ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST;
                    throw new PermissionError(perm);
                }
            }
            const loadConfiguredStatus = async () => {
                let contestTeamId: ObjectId | null = null;
                let isTeamMember = false;
                if (getParticipationMode(tdoc) === 'team' && !staffOrCollaborator) {
                    const team = await contestTeam.getTeamByMember(domainId, tid, uid);
                    if (team) {
                        contestTeamId = team.teamId;
                        isTeamMember = team.captainUid !== uid;
                    }
                }
                return withSetParticipantBoundary(domainId, tid, participantKey(uid, contestTeamId), async () => {
                    const permissionsFor = createSetPermissionReader(domainId, uid);
                    const [permissions, control, rounds] = await Promise.all([
                        permissionsFor(config),
                        controlModel.getParticipantControl(domainId, tid, uid),
                        settleParticipantRounds(domainId, tid, uid, contestTeamId, now),
                    ]);
                    const statusRoute = access.hasClient ? 'set_round_control_status_paper' : `set_round_control_status_${prefix}`;
                    return buildStudentExamControlStatus({
                        tdoc,
                        uid,
                        now,
                        control,
                        rounds,
                        permissions,
                        invitationRequired: !staffOrCollaborator && !!tdoc._code && !access.status?.attend,
                        isTeamMember,
                        statusUrl: this.url(statusRoute, { tid }),
                    });
                });
            };
            this.response.body = getParticipationMode(tdoc) === 'team'
                ? await withContestTeamReadBoundary(domainId, tid, loadConfiguredStatus)
                : await loadConfiguredStatus();
            return;
        }

        // Legacy containers: rule === 'exam' | 'acm' | 'ioi' | 'oi' | 'strictioi' | 'ledo' | 'homework'
        const isHomework = tdoc.rule === 'homework';
        const staffOrCollaborator = this.user.own(tdoc)
            || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
            || this.user.hasPerm(isHomework ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST)
            || await teachPermissionsLib().isActiveTeachCollaboratorForContestDoc(domainId, uid, tdoc);
        contest.requirePublishedForStudent(tdoc, staffOrCollaborator);
        await containerVisibilityLib().decideContainerVisibility(domainId, tdoc, this.user);
        const guard = (global.Hydro?.model as unknown as { vigilguard?: ClientSessionGate } | undefined)?.vigilguard;
        const sessionKey = guard?.clientSessionKeyFromSession?.(this.session) ?? '';
        const hasClient = Boolean(
            sessionKey
            && guard?.isValidClientSessionForContest
            && await guard.isValidClientSessionForContest(sessionKey, domainId, tid, uid),
        );
        const perm = isHomework ? PERM.PERM_ATTEND_HOMEWORK : PERM.PERM_ATTEND_CONTEST;
        if (!staffOrCollaborator && !this.user.hasPerm(perm) && !hasClient) {
            throw new PermissionError(perm);
        }
        const formalEnd = legacyFormalEndAt(tdoc);
        const tsdoc = await contest.getStatus(domainId, tid, uid);
        if (!staffOrCollaborator && contest.isClientRequired(tdoc) && !hasClient) {
            const activeExtended = now.getTime() >= formalEnd.getTime()
                && await controlModel.hasActiveExtendedRoundForUser(tdoc, uid, now);
            if (now.getTime() < formalEnd.getTime() || activeExtended) {
                throw new PermissionError(perm);
            }
        }
        if (!staffOrCollaborator && contest.isClientRequired(tdoc) && contest.isClientFinished(tsdoc) && now.getTime() < formalEnd.getTime()) {
            throw new ContestClientFinishedError();
        }
        if (!staffOrCollaborator) {
            if (isHomework) await homeworkAccessModel().assertHomeworkAccess(domainId, tdoc, this.user, 'viewer');
            else await assertSetAudience(domainId, tdoc, this.user, 'contest', 'viewer');
        }
        await courseExamGateLib().assertCourseExamWatchGate({ domainId, user: this.user, contest: tdoc });
        let isTeamMember = false;
        if (getParticipationMode(tdoc) === 'team' && !staffOrCollaborator) {
            const team = await contestTeam.getTeamByMember(domainId, tid, uid);
            if (team) isTeamMember = team.captainUid !== uid;
        }
        const control = await controlModel.getParticipantControl(domainId, tid, uid);
        const statusRoute = hasClient ? 'set_round_control_status_paper' : `set_round_control_status_${prefix}`;
        this.response.body = buildStudentExamControlStatus({
            tdoc,
            uid,
            now,
            control,
            tsdoc: tsdoc ?? null,
            invitationRequired: !staffOrCollaborator && !!tdoc._code && !tsdoc?.attend,
            isTeamMember,
            statusUrl: this.url(statusRoute, { tid }),
        });
    }
}

export async function apply(ctx: { Route: (name: string, path: string, HandlerClass: typeof Handler, priv?: number) => void }) {
    for (const prefix of ['paper', 'homework', 'contest'] as const) {
        ctx.Route(`set_round_start_${prefix}`, `/${prefix}/:tid/round/start`, SetRoundStartHandler, PRIV.PRIV_USER_PROFILE);
        ctx.Route(`set_round_save_${prefix}`, `/${prefix}/:tid/round/save`, SetRoundSaveHandler, PRIV.PRIV_USER_PROFILE);
        ctx.Route(`set_round_answers_${prefix}`, `/${prefix}/:tid/round/answers`, SetRoundAnswersHandler, PRIV.PRIV_USER_PROFILE);
        ctx.Route(`set_round_hand_in_${prefix}`, `/${prefix}/:tid/round/hand-in`, SetRoundHandInHandler, PRIV.PRIV_USER_PROFILE);
        ctx.Route(`set_round_control_status_${prefix}`, `/${prefix}/:tid/round/control-status`, SetRoundControlStatusHandler, PRIV.PRIV_USER_PROFILE);
    }
}
