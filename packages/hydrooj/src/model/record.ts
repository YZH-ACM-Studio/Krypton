import { pick, sum } from 'lodash';
import moment from 'moment-timezone';
import { Filter, FindOptions, MatchKeysAndValues, ObjectId, OnlyFieldsOfType, PushOperator, UpdateFilter } from 'mongodb';
import {
    computeBaseRoundDeadline,
    effectiveProblemKind,
    effectiveRoundDeadline,
    formalSetEnd,
    ProblemConfigFile,
    recalcChunks,
    STATUS_TEXTS,
    storedSetConfigOrNull,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { Context } from '../context';
import { localizedErrorText, ProblemConfigError, ProblemNotFoundError, ValidationError } from '../error';
import { JudgeMeta, ProblemDataWriteConfirmation, RecordDoc } from '../interface';
import { assertTrustedPracticeContextBinding, type TrustedPracticeContextReference } from './practice-integrity';
import {
    parsePracticeConfigObject,
    parseProblemConfigObject,
    parseStructuredRegionSubmission,
    validateCompiledStructuredConfig,
    validateStructuredCodeJudgeConfig,
} from '../lib/problem-config';
import db from '../service/db';
import { withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { canSubmitSetPractice, setProblemFact } from '../lib/set-problem-fact';
import { withContestTeamReadBoundary } from './contest-team-gate';
import { MaybeArray, NumberKeys } from '../typeutils';
import { ArgMethod, buildProjection, Time } from '../utils';
import { STATUS } from './builtin';
import DomainModel from './domain';
import MessageModel from './message';
import problem from './problem';
import SystemModel from './system';
import task from './task';

const logger = new Logger('record');

const RESET_CHUNK_SIZE = 500;
const NON_TERMINAL_JUDGE_STATUSES = new Set<number>([
    STATUS.STATUS_WAITING,
    STATUS.STATUS_FETCHED,
    STATUS.STATUS_COMPILING,
    STATUS.STATUS_JUDGING,
]);
const NON_STATUS_SCORING_FIELDS = new Set(['score', 'judgeMaxScore', 'subtasks', 'judgeAt', 'manualGrade', 'manualPending', 'scoreCancellation']);
const RESET_PREFLIGHT_PROJECTION = {
    _id: 1,
    domainId: 1,
    pid: 1,
    uid: 1,
    lang: 1,
    code: 1,
    manualPending: 1,
    manualGrade: 1,
} as const;
const RESET_HISTORY_PROJECTION = {
    _id: 1,
    domainId: 1,
    contest: 1,
    uid: 1,
    contestTeamId: 1,
    setRoundId: 1,
    setPractice: 1,
    compilerTexts: 1,
    judgeTexts: 1,
    testCases: 1,
    subtasks: 1,
    score: 1,
    judgeMaxScore: 1,
    time: 1,
    memory: 1,
    status: 1,
    judgeAt: 1,
    judger: 1,
    scoreCancellation: 1,
} as const;
const UPDATE_ROUTING_PROJECTION = {
    _id: 1,
    domainId: 1,
    contest: 1,
    uid: 1,
    contestTeamId: 1,
    setRoundId: 1,
    setPractice: 1,
} as const;

function chunkArray<T>(items: readonly T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
        chunks.push(items.slice(i, i + size));
    }
    return chunks;
}

function isNonTerminalProgressUpdate(
    $set?: MatchKeysAndValues<RecordDoc>,
    $push?: PushOperator<RecordDoc>,
    $unset?: OnlyFieldsOfType<RecordDoc, any, true | '' | 1>,
    $inc?: Partial<Record<NumberKeys<RecordDoc>, number>>,
): boolean {
    const touchesNonStatusScoreField = [$set, $push, $unset, $inc].some((update) =>
        Object.keys(update ?? {}).some((field) => NON_STATUS_SCORING_FIELDS.has(field)),
    );
    if (touchesNonStatusScoreField) return false;
    const touchesStatusOutsideSet = [$push, $unset, $inc].some((update) => Object.keys(update ?? {}).includes('status'));
    if (touchesStatusOutsideSet) return false;
    if ($set && Object.hasOwn($set, 'status')) {
        return typeof $set.status === 'number' && NON_TERMINAL_JUDGE_STATUSES.has($set.status);
    }
    return true;
}

export default class RecordModel {
    static coll = db.collection('record');
    static collStat = db.collection('record.stat');
    static collHistory = db.collection('record.history');
    static PROJECTION_LIST: (keyof RecordDoc)[] = [
        '_id',
        'score',
        'judgeMaxScore',
        'time',
        'memory',
        'lang',
        'uid',
        'pid',
        'rejudged',
        'progress',
        'domainId',
        'contest',
        'contestTeamId',
        'virtualAttemptId',
        'sourceContestId',
        'setRoundId',
        'setAcceptedAt',
        'judger',
        'judgeAt',
        'status',
        'source',
        'files',
        'hackTarget',
        'scoreCancellation',
    ];

    static STAT_QUERY = {
        time: [{ time: -1 }, { time: 1 }],
        memory: [{ memory: -1 }, { memory: 1 }],
        length: [{ length: -1 }, { length: 1 }],
        date: [{ _id: -1 }, { _id: 1 }],
    };

    static RECORD_PRETEST = new ObjectId('000000000000000000000000');
    static RECORD_GENERATE = new ObjectId('000000000000000000000001');
    static RECORD_VERIFY = new ObjectId('000000000000000000000002');

    static async submissionPriority(uid: number, base: number = 0, additionalPending = 0) {
        const timeRecent = await RecordModel.coll
            .find({ _id: { $gte: Time.getObjectID(moment().add(-30, 'minutes')) }, uid, rejudged: { $ne: true } })
            .project({ time: 1, status: 1, manualPending: 1 })
            .toArray();
        const pending = additionalPending + timeRecent.filter(
            (i) =>
                [STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING].includes(i.status) && !i.manualPending,
        ).length;
        return Math.max(base - 10000, base - (pending * 1000 + 1) * (sum(timeRecent.map((i) => i.time || 0)) / 10000 + 1));
    }

    static async get(_id: ObjectId): Promise<RecordDoc | null>;
    static async get(domainId: string, _id: ObjectId): Promise<RecordDoc | null>;
    static async get(arg0: string | ObjectId, arg1?: any) {
        const _id = arg1 || arg0;
        const domainId = arg1 ? arg0 : null;
        const res = await RecordModel.coll.findOne({ _id });
        if (!res) return null;
        if (res.domainId === (domainId || res.domainId)) return res;
        return null;
    }

    @ArgMethod
    static async stat(domainId?: string, tid?: ObjectId) {
        // Optional contest scope (PLAN 2026-07-02 §8): same window shape so
        // the ui-next statistics card renders both scopes unchanged.
        const scope = { ...(domainId ? { domainId } : {}), ...(tid ? { contest: tid } : {}) };
        const [d5min, d1h, day, week, month, year, total] = await Promise.all([
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-5, 'minutes')) }, ...scope }),
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-1, 'hour')) }, ...scope }),
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-1, 'day')) }, ...scope }),
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-1, 'week')) }, ...scope }),
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-1, 'month')) }, ...scope }),
            RecordModel.coll.countDocuments({ _id: { $gte: Time.getObjectID(moment().add(-1, 'year')) }, ...scope }),
            domainId || tid ? RecordModel.coll.countDocuments(scope) : RecordModel.coll.estimatedDocumentCount(),
        ]);
        if (!tid) return { d5min, d1h, day, week, month, year, total };
        const [accepted, participants] = await Promise.all([
            RecordModel.coll.countDocuments({ ...scope, status: STATUS.STATUS_ACCEPTED }),
            RecordModel.coll.distinct('uid', scope).then((u) => u.length),
        ]);
        return {
            d5min,
            d1h,
            day,
            week,
            month,
            year,
            total,
            accepted,
            participants,
        };
    }

    private static async preflightJudgeRecords(domainId: string, rdocs: RecordDoc[], meta: Partial<JudgeMeta> = {}) {
        if (rdocs.some((rdoc) => rdoc.manualPending || rdoc.manualGrade)) {
            throw new ValidationError('rid', null, localizedErrorText`人工阅卷记录不能进入自动评测队列`);
        }
        const byProblem = new Map<number, RecordDoc[]>();
        for (const rdoc of rdocs) {
            if (rdoc.domainId !== domainId) throw new ValidationError('rid');
            const group = byProblem.get(rdoc.pid) || [];
            group.push(rdoc);
            byProblem.set(rdoc.pid, group);
        }
        const contexts = [];
        for (const group of byProblem.values()) {
            let source = `${domainId}/${group[0].pid}`;
            let pdoc = await problem.get(domainId, group[0].pid, undefined, true);
            if (!pdoc) throw new ProblemNotFoundError(domainId, group[0].pid);
            if (pdoc.reference) {
                pdoc = await problem.get(pdoc.reference.domainId, pdoc.reference.pid, undefined, true);
                if (!pdoc) throw new ProblemNotFoundError(domainId, group[0].pid);
                source = `${pdoc.domainId}/${pdoc.docId}`;
            }
            problem.assertProblemReadyForUse(pdoc, { actor: group[0].uid, stage: 'judge-queue' });
            const judgeConfig =
                parseProblemConfigObject(pdoc) ?? (pdoc.config == null || (typeof pdoc.config === 'string' && !pdoc.config.trim()) ? {} : null);
            if (!judgeConfig) throw new ProblemConfigError();
            const problemKind = effectiveProblemKind(pdoc);
            try {
                if (['program_fill', 'function'].includes(judgeConfig.type)) {
                    validateStructuredCodeJudgeConfig(judgeConfig, problemKind as 'program_fill' | 'function');
                }
                validateCompiledStructuredConfig(problemKind, judgeConfig);
                if (
                    meta?.type !== 'generate' &&
                    ['program_fill', 'function'].includes(judgeConfig.type) &&
                    ['program_fill', 'function'].includes(problemKind)
                ) {
                    for (const rdoc of group) {
                        parseStructuredRegionSubmission(problemKind as 'program_fill' | 'function', judgeConfig.template, rdoc.code);
                        const expectedLang = problemKind === 'program_fill' && judgeConfig.mode === 'text' ? '_' : judgeConfig.template?.lang;
                        if (rdoc.lang !== expectedLang) throw new Error(`${problemKind}: submission language mismatch`);
                    }
                }
            } catch (error) {
                logger.error(
                    'Structured judge preflight rejected domain=%s pid=%d kind=%s revision=%s rids=%s stage=before-task-delete error=%o',
                    pdoc.domainId,
                    pdoc.docId,
                    problemKind,
                    pdoc.structureRevision,
                    group.map((rdoc) => rdoc._id).join(','),
                    error,
                );
                if (error instanceof ValidationError) throw error;
                throw new ValidationError('rid', null, localizedErrorText`当前题目配置或提交结构无法重新评测`);
            }
            contexts.push({ rdocs: group, pdoc, source, judgeConfig });
        }
        return contexts;
    }

    static async assertRejudgeable(domainId: string, rdocs: RecordDoc[]) {
        await RecordModel.preflightJudgeRecords(domainId, rdocs, { rejudge: true });
    }

    static async judge(
        domainId: string,
        rids: MaybeArray<ObjectId> | RecordDoc,
        priority = 0,
        config: ProblemConfigFile = {},
        meta: Partial<JudgeMeta> = {},
        options: { skipDeleteExistingTask?: boolean } = {},
    ) {
        let rdocs: RecordDoc[];
        const _rids = rids instanceof Array ? rids : rids instanceof ObjectId ? [rids] : [rids._id];
        if (!_rids.length) return null;
        if (rids instanceof Array || rids instanceof ObjectId || rids.setPractice || ObjectId.isValid(rids.toString())) {
            rdocs = await RecordModel.getMulti(domainId, { _id: { $in: _rids } }, { readPreference: 'primary' }).toArray();
        } else rdocs = [rids];
        if (!rdocs.length) return null;
        const contexts = await RecordModel.preflightJudgeRecords(domainId, rdocs, meta);
        const insertedIds: Record<number, ObjectId> = {};
        let insertedIndex = 0;
        const skipDeleteExistingTask = options.skipDeleteExistingTask === true && !meta?.rejudge;
        for (const { rdocs: group, pdoc, source, judgeConfig } of contexts) {
            if (!skipDeleteExistingTask) {
                await task.deleteMany({ rid: { $in: group.map((rdoc) => rdoc._id) } });
            }
            const taskMeta = { ...meta, problemOwner: pdoc.owner };
            const ddoc = await DomainModel.get(pdoc.domainId);
            const inserted = await task.addMany(
                group.map((rdoc) => {
                    let type = 'judge';
                    if (judgeConfig.type === 'remote_judge' && rdoc.contest?.toHexString() !== '0'.repeat(24)) type = 'remotejudge';
                    else if (taskMeta?.type === 'generate') type = 'generate';
                    return {
                        ...rdoc,
                        ...judgeConfig, // TODO deprecate this
                        priority,
                        type,
                        rid: rdoc._id,
                        domainId,
                        config: {
                            ...judgeConfig,
                            ...config,
                        },
                        data: pdoc.data,
                        source,
                        trusted: ddoc.isTrusted,
                        meta: taskMeta,
                    } as any;
                }),
            );
            for (const id of Object.values(inserted)) insertedIds[insertedIndex++] = id;
        }
        return insertedIds;
    }

    static async add(...input: Parameters<typeof RecordModel.addInsideTeamBoundary>) {
        const context = input[6]?.contestContext || input[6]?.contest;
        if (context && ![RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE, RecordModel.RECORD_VERIFY].some((sentinel) => sentinel.equals(context))) {
            return withContestTeamReadBoundary(input[0], context, () => RecordModel.addInsideTeamBoundary(...input));
        }
        return RecordModel.addInsideTeamBoundary(...input);
    }

    private static async addInsideTeamBoundary(
        domainId: string,
        pid: number,
        uid: number,
        lang: string,
        code: string,
        addTask: boolean,
        args: {
            contest?: ObjectId;
            /** Original contest context for pretests, whose `contest` field is replaced by the pretest sentinel. */
            contestContext?: ObjectId;
            input?: string[];
            files?: Record<string, string>;
            hackTarget?: ObjectId;
            type: 'judge' | 'rejudge' | 'pretest' | 'hack' | 'generate' | 'manual' | 'verify';
            notify?: boolean;
            /** Hydro session key for the authoritative Vigil team-session gate. */
            vigilSessionKey?: string;
            dataWriteActiveContainerConfirmation?: ProblemDataWriteConfirmation;
            /** Server-validated context snapshot; callers must never construct this from request fields. */
            practiceContext?: TrustedPracticeContextReference;
            virtualAttemptId?: ObjectId;
            sourceContestId?: ObjectId;
            setCodeOperation?: RecordDoc['setCodeOperation'];
            setAutoSave?: { id: string; hash: string };
            setPractice?: RecordDoc['setPractice'];
            setPracticePretest?: RecordDoc['setPracticePretest'];
            /** Content timestamp from an already persisted legacy exam answer during hand-in. */
            legacyDraftAcceptedAt?: Date;
            /** Optional participant exam-control version captured when the write was initiated (Q30). */
            expectedControlVersion?: number;
            /** Bypass legacy non-exam exam-control write check (e.g. homework manager before personal start). */
            bypassLegacyControlCheck?: boolean;
            /** Optional metadata passed by legacy finalize / proctor paths. */
            meta?: Record<string, unknown>;
        } = { type: 'judge' },
    ) {
        const data: RecordDoc = {
            status: STATUS.STATUS_WAITING,
            _id: new ObjectId(),
            uid,
            code,
            lang,
            pid,
            domainId,
            score: 0,
            time: 0,
            memory: 0,
            judgeTexts: [],
            compilerTexts: [],
            testCases: [],
            judger: null,
            judgeAt: null,
            rejudged: false,
        };
        const contestContext = args.contestContext || args.contest;
        let isContest = !!args.contest;
        if (args.contest) data.contest = args.contest;
        if (args.setPracticePretest) {
            if (args.type !== 'pretest' || contestContext || args.setPractice || args.practiceContext || args.virtualAttemptId || args.sourceContestId) {
                throw new ValidationError('setPracticePretest');
            }
            data.setPracticePretest = args.setPracticePretest;
        }
        if (args.setPractice) {
            if (args.type !== 'judge' || args.contest || args.practiceContext || args.virtualAttemptId || args.sourceContestId) throw new ValidationError('setPractice');
            data.setPractice = args.setPractice;
        }
        if (args.files) data.files = args.files;
        if (args.hackTarget) data.hackTarget = args.hackTarget;
        if (args.notify) data.notify = true;
        if (args.setCodeOperation) data.setCodeOperation = args.setCodeOperation;
        if (args.setAutoSave) {
            data.setAutoSaveId = args.setAutoSave.id;
            data.setAutoSaveHash = args.setAutoSave.hash;
        }
        if (args.dataWriteActiveContainerConfirmation) {
            data.dataWriteActiveContainerConfirmation = { ...args.dataWriteActiveContainerConfirmation };
        }
        if (args.type === 'verify') {
            if (args.contest || args.contestContext || args.practiceContext || args.virtualAttemptId || args.sourceContestId) {
                logger.warn(
                    'Verify record rejected domain=%s uid=%d pid=%d stage=context-conflict result=denied',
                    domainId,
                    uid,
                    pid,
                );
                throw new ValidationError('type');
            }
        }
        if (args.practiceContext) {
            if (args.contest || args.contestContext || args.virtualAttemptId || args.type !== 'judge') throw new ValidationError('practiceContextId');
            data.practiceContext = assertTrustedPracticeContextBinding(args.practiceContext, { domainId, uid, pid });
        }
        if (args.virtualAttemptId || args.sourceContestId) {
            if (!args.virtualAttemptId || !args.sourceContestId) throw new ValidationError('virtualAttemptId');
            if (args.contest || args.contestContext || args.practiceContext) throw new ValidationError('virtualAttemptId');
            data.virtualAttemptId = args.virtualAttemptId;
            data.sourceContestId = args.sourceContestId;
        }
        if (args.type === 'manual') {
            if (!args.contest) throw new ValidationError('contest');
            data.lang = '_';
            data.manualPending = true;
            data.judgeAt = new Date();
            addTask = false;
        } else if (args.type === 'rejudge') {
            args.type = 'judge';
            data.rejudged = true;
        } else if (args.type === 'pretest') {
            data.input = args.input || [];
            isContest = false;
            data.contest = RecordModel.RECORD_PRETEST;
        } else if (args.type === 'generate') {
            data.contest = RecordModel.RECORD_GENERATE;
        } else if (args.type === 'verify') {
            isContest = false;
            data.contest = RecordModel.RECORD_VERIFY;
        }
        const currentProblem = await problem.claimStructureLockForSubmission(
            domainId,
            pid,
            !['generate', 'pretest'].includes(args.type) && args.type !== 'verify',
            uid,
        );
        const currentConfig = parseProblemConfigObject(currentProblem);
        const practiceConfig = args.setPractice ? parsePracticeConfigObject(currentProblem) : currentConfig;
        const currentKind = effectiveProblemKind(currentProblem);
        if (args.setPractice && (currentKind !== args.setPractice.kind || !canSubmitSetPractice(currentKind, practiceConfig))) {
            throw new ValidationError('setPractice');
        }
        if (
            args.type !== 'generate' &&
            ['program_fill', 'function'].includes(currentConfig?.type) &&
            ['program_fill', 'function'].includes(currentKind)
        ) {
            try {
                const lengthLimit = SystemModel.get('limit.codelength') || 128 * 1024;
                if (code.length > lengthLimit) throw new ValidationError('code');
                validateStructuredCodeJudgeConfig(currentConfig, currentKind as 'program_fill' | 'function');
                validateCompiledStructuredConfig(currentKind, currentConfig);
                parseStructuredRegionSubmission(currentKind as 'program_fill' | 'function', currentConfig.template, code);
                const expectedLang = currentKind === 'program_fill' && currentConfig.mode === 'text' ? '_' : currentConfig.template.lang;
                if (lang !== expectedLang) throw new Error(`${currentKind}: submission language mismatch`);
            } catch (error) {
                logger.error(
                    'Structured record creation rejected domain=%s pid=%d source=%s/%d kind=%s revision=%s uid=%d stage=before-insert error=%o',
                    domainId,
                    pid,
                    currentProblem.domainId,
                    currentProblem.docId,
                    currentKind,
                    currentProblem.structureRevision,
                    uid,
                    error,
                );
                throw error;
            }
        }
        if (
            contestContext &&
            ![RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE, RecordModel.RECORD_VERIFY].some((sentinel) => sentinel.equals(contestContext))
        ) {
            const resolver = global.Hydro?.model?.contest?.resolveTeamSubmissionCapability;
            if (typeof resolver !== 'function') throw new Error('Contest submission capability resolver is unavailable.');
            const capability = await resolver(domainId, contestContext, uid, { vigilSessionKey: args.vigilSessionKey });
            if (capability.mode === 'team') {
                if (!(capability.teamId instanceof ObjectId)) throw new ValidationError('contestTeamId');
                data.contestTeamId = capability.teamId;
            }
        }
        // Count the pending request before persisting its retry key, so a failed lookup leaves no orphaned receipt.
        const basePriority = args.type === 'pretest' ? -20 : isContest ? 50 : 0;
        const preparedPriority = addTask && (args.setCodeOperation || args.setAutoSave)
            ? await RecordModel.submissionPriority(uid, basePriority, 1) : undefined;
        let res;
        try {
            if (isContest && args.contest && !args.virtualAttemptId && !args.practiceContext && args.type !== 'verify') {
                const { bindCodeSubmitToRound, participantKey } = require('./set-round') as typeof import('./set-round');
                res = await withSetParticipantBoundary(domainId, args.contest, participantKey(uid, data.contestTeamId), async () => {
                    const submitNow = new Date();
                    const binding = await bindCodeSubmitToRound(
                        domainId,
                        args.contest,
                        uid,
                        pid,
                        data.contestTeamId,
                        submitNow,
                        args.legacyDraftAcceptedAt,
                        {
                            expectedControlVersion: args.expectedControlVersion,
                            bypassPauseForAdminForce: args.meta?.proctorForced === true,
                        },
                    );
                    if (binding) data.setAcceptedAt = binding.acceptedAt;
                    if (binding?.roundId) {
                        if (!setProblemFact({ ...currentProblem, config: currentConfig }).judged) {
                            throw new ValidationError('type', null, localizedErrorText`非编程题请使用题目集的保存按钮提交答案。`);
                        }
                        data.setRoundId = binding.roundId;
                    } else if (
                        !data.contestTeamId
                        && args.meta?.proctorForced !== true
                        && args.bypassLegacyControlCheck !== true
                        && args.type !== 'hack'
                    ) {
                        const contestModel = require('./contest') as typeof import('./contest');
                        const tdoc = await contestModel.get(domainId, args.contest);
                        if (tdoc && !storedSetConfigOrNull(tdoc) && tdoc.rule !== 'exam') {
                            const tsdoc = await contestModel.getStatus(domainId, args.contest, uid);
                            const legacyLate = (tdoc as { legacyDeadline?: { late?: Parameters<typeof formalSetEnd>[0] } }).legacyDeadline?.late;
                            const formalEnd = legacyLate ? formalSetEnd(legacyLate, tdoc.endAt) : tdoc.endAt;
                            const durationHours = typeof tdoc.duration === 'number' && Number.isFinite(tdoc.duration) && tdoc.duration > 0
                                ? tdoc.duration
                                : null;
                            const startedAt = tsdoc?.startAt instanceof Date && !Number.isNaN(tsdoc.startAt.getTime())
                                ? tsdoc.startAt
                                : null;
                            const baseDeadline = startedAt && durationHours
                                ? computeBaseRoundDeadline({ contestEndAt: formalEnd, startedAt, personalLimitMs: Math.round(durationHours * 3_600_000) })
                                : formalEnd;
                            const overrideDeadline = (tsdoc as { effectiveDeadlineAt?: unknown } | null)?.effectiveDeadlineAt;
                            const effectiveDeadline = effectiveRoundDeadline(
                                baseDeadline,
                                overrideDeadline instanceof Date && !Number.isNaN(overrideDeadline.getTime()) ? overrideDeadline : null,
                            );
                            const { assertParticipantCanWrite } = require('./exam-control') as typeof import('./exam-control');
                            await assertParticipantCanWrite(domainId, args.contest, uid, {
                                roundState: 'open',
                                now: binding?.acceptedAt ?? submitNow,
                                effectiveDeadline,
                                ...(args.expectedControlVersion === undefined ? {} : { expectedControlVersion: args.expectedControlVersion }),
                            });
                        }
                    }
                    if (data.contestTeamId && !binding?.roundId) {
                        const { requireReady } = require('./exam-readiness') as typeof import('./exam-readiness');
                        await requireReady(domainId, args.contest.toHexString(), uid);
                    }
                    return RecordModel.coll.insertOne(data);
                });
            } else if (
                args.type === 'pretest'
                && contestContext
                && ![RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE, RecordModel.RECORD_VERIFY].some((sentinel) => sentinel.equals(contestContext))
            ) {
                const { participantKey } = require('./set-round') as typeof import('./set-round');
                const { assertParticipantCanPretestInContest } = require('./exam-control') as typeof import('./exam-control');
                res = await withSetParticipantBoundary(domainId, contestContext, participantKey(uid, data.contestTeamId), async () => {
                    await assertParticipantCanPretestInContest(domainId, contestContext, uid, data.contestTeamId, {
                        now: new Date(),
                        expectedControlVersion: args.expectedControlVersion,
                    });
                    return RecordModel.coll.insertOne(data);
                });
            } else {
                res = await RecordModel.coll.insertOne(data);
            }
        } catch (error) {
            logger.error(
                'Record insert failed after conservative structure lock domain=%s pid=%d uid=%d rid=%s error=%o',
                domainId,
                pid,
                uid,
                data._id,
                error,
            );
            throw error;
        }
        if (args.type === 'verify') {
            logger.info(
                'Verify record created domain=%s uid=%d pid=%d rid=%s stage=insert result=ok',
                domainId,
                uid,
                pid,
                data._id.toHexString(),
            );
        }
        bus.broadcast('record/change', data);
        if (addTask) {
            const priority = preparedPriority ?? await RecordModel.submissionPriority(uid, basePriority);
            try {
                const queued = await RecordModel.judge(
                    domainId,
                    data,
                    priority,
                    isContest ? { detail: false } : {},
                    {
                        type: args.type,
                        rejudge: data.rejudged,
                    },
                    { skipDeleteExistingTask: !data.rejudged },
                );
                if (preparedPriority !== undefined && !queued?.[0]) throw new Error('Judge task receipt missing');
            } catch (error) {
                logger.error('Judge enqueue failed domain=%s pid=%d uid=%d rid=%s error=%o', domainId, pid, uid, data._id, error);
                throw error;
            }
        }
        return res.insertedId;
    }

    /** Complete an already accepted answer operation, including recovery after the round closed. */
    static async ensureManualSetAnswerRecord(input: {
        domainId: string; tid: ObjectId; roundId: ObjectId; uid: number; contestTeamId?: ObjectId | null;
        pid: number; answerVersion: number; operationId: string; rid: ObjectId; acceptedAt: Date; body: unknown;
    }): Promise<RecordDoc> {
        const { domainId, tid, roundId, uid, pid, rid, answerVersion, operationId, acceptedAt } = input;
        if (!Number.isSafeInteger(answerVersion) || answerVersion < 1 || !operationId
            || !(acceptedAt instanceof Date) || !Number.isFinite(acceptedAt.getTime())) throw new ValidationError('record');
        const code = JSON.stringify(input.body);
        if (typeof code !== 'string') throw new ValidationError('answer');
        const round = await db.collection<import('./set-round').RoundDoc>('contest.rounds').findOne({
            _id: roundId, domainId, tid,
            participantKey: input.contestTeamId ? `t:${input.contestTeamId.toHexString()}` : `u:${uid}`,
        });
        if (!round?.paperPids.includes(pid)) throw new ValidationError('round');
        const data: RecordDoc = {
            _id: rid, domainId, contest: tid, uid, pid, code, lang: '_',
            setRoundId: roundId, setAcceptedAt: acceptedAt,
            setAnswerVersion: answerVersion, setAnswerOperationId: operationId,
            ...(input.contestTeamId ? { contestTeamId: input.contestTeamId } : {}),
            manualPending: true, status: STATUS.STATUS_WAITING, score: 0,
            time: 0, memory: 0, judgeTexts: [], compilerTexts: [], testCases: [],
            judger: null, judgeAt: null, rejudged: false,
        };
        const stored = await RecordModel.coll.findOneAndUpdate({ _id: rid }, { $setOnInsert: data }, { upsert: true, returnDocument: 'after' });
        if (!stored || stored.domainId !== domainId || !stored.contest?.equals(tid) || !stored.setRoundId?.equals(roundId)
            || stored.uid !== uid || stored.pid !== pid || stored.setAnswerVersion !== answerVersion
            || stored.setAnswerOperationId !== operationId || stored.code !== code
            || stored.setAcceptedAt?.getTime() !== acceptedAt.getTime()
            || String(stored.contestTeamId ?? '') !== String(input.contestTeamId ?? '')) {
            throw new ValidationError('record');
        }
        logger.info('Manual set answer record ensured domain=%s tid=%s round=%s pid=%d version=%d rid=%s',
            domainId, tid.toHexString(), roundId.toHexString(), pid, answerVersion, rid.toHexString());
        return stored;
    }

    static getMulti(domainId: string, query: any, options?: FindOptions) {
        if (domainId) query = { domainId, ...query };
        return RecordModel.coll.find(query, options);
    }

    static getMultiStat(domainId: string, query: any, sortBy: any = { _id: -1 }) {
        return RecordModel.collStat.find({ domainId, ...query }).sort(sortBy);
    }

    static async withSetScoreMutation<T>(current: RecordDoc, work: () => Promise<T>): Promise<T> {
        if (!current.setRoundId) return work();
        if (!current.contest) throw new ValidationError('contest');
        const { markRoundScoreDirty, participantKey } = require('./set-round') as typeof import('./set-round');
        return withSetParticipantBoundary(current.domainId, current.contest, participantKey(current.uid, current.contestTeamId), async () => {
            await markRoundScoreDirty(current.domainId, current.contest, current.setRoundId);
            return work();
        });
    }

    static async update(
        domainId: string,
        _id: MaybeArray<ObjectId>,
        $set?: MatchKeysAndValues<RecordDoc>,
        $push?: PushOperator<RecordDoc>,
        $unset?: OnlyFieldsOfType<RecordDoc, any, true | '' | 1>,
        $inc?: Partial<Record<NumberKeys<RecordDoc>, number>>,
        options: { judgeRun?: string | null; renewPracticeRun?: boolean; onlyIfUnjudged?: boolean } = {},
    ): Promise<RecordDoc | null> {
        const $update: UpdateFilter<RecordDoc> = {};
        if ($set && Object.keys($set).length) $update.$set = $set;
        if ($push && Object.keys($push).length) $update.$push = $push;
        if ($unset && Object.keys($unset).length) $update.$unset = $unset;
        if ($inc && Object.keys($inc).length) $update.$inc = $inc;
        if (_id instanceof Array) {
            for (const chunk of recalcChunks(_id)) {
                await Promise.all(chunk.map((rid) => RecordModel.update(domainId, rid, $set, $push, $unset, $inc, options)));
            }
            return null;
        }
        if (Object.keys($update).length) {
            const filter = options.onlyIfUnjudged ? { _id, domainId, judgeAt: null } : { _id, domainId };
            const affectsScore = !isNonTerminalProgressUpdate($set, $push, $unset, $inc);
            if (options.judgeRun !== undefined || options.renewPracticeRun || affectsScore) {
                const current = await RecordModel.coll.findOne(
                    { _id, domainId },
                    { projection: UPDATE_ROUTING_PROJECTION },
                );
                if (current?.setPractice) {
                    if (options.judgeRun !== undefined) {
                        return RecordModel.coll.findOneAndUpdate(
                            { domainId, _id, judgeAt: null, 'setPractice.run': options.judgeRun }, $update, { returnDocument: 'after' },
                        );
                    }
                    if (options.renewPracticeRun) $update.$set = { ...$update.$set, 'setPractice.run': new ObjectId().toHexString() };
                }
                if (affectsScore && current?.setRoundId) {
                    return RecordModel.withSetScoreMutation(current, () => RecordModel.coll.findOneAndUpdate(
                        filter, $update, { returnDocument: 'after' },
                    ));
                }
            }
            return await RecordModel.coll.findOneAndUpdate(filter, $update, { returnDocument: 'after' });
        }
        return await RecordModel.coll.findOne({ _id }, { readPreference: 'primary' });
    }

    static async updateMulti(
        domainId: string,
        $match: Filter<RecordDoc>,
        $set?: MatchKeysAndValues<RecordDoc>,
        $push?: PushOperator<RecordDoc>,
        $unset?: OnlyFieldsOfType<RecordDoc, any, true | '' | 1>,
    ) {
        const $update: UpdateFilter<RecordDoc> = {};
        if ($set && Object.keys($set).length) $update.$set = $set;
        if ($push && Object.keys($push).length) $update.$push = $push;
        if ($unset && Object.keys($unset).length) $update.$unset = $unset;
        const res = await RecordModel.coll.updateMany({ domainId, ...$match }, $update);
        return res.modifiedCount;
    }

    static async reset(domainId: string, rid: MaybeArray<ObjectId>, isRejudge: boolean, interruptedPracticeRun?: string | null) {
        const rids = Array.isArray(rid) ? rid : [rid];
        if (!rids.length) return null;
        const upd: any = {
            score: 0,
            status: STATUS.STATUS_WAITING,
            time: 0,
            memory: 0,
            testCases: [],
            subtasks: {},
            judgeTexts: [],
            compilerTexts: [],
            judgeAt: null,
            judger: null,
        };
        const chunks = chunkArray(rids, RESET_CHUNK_SIZE);
        for (const chunk of chunks) {
            if (isRejudge) {
                const rdocs = await RecordModel.coll
                    .find({ domainId, _id: { $in: chunk } }, { readPreference: 'primary', projection: RESET_PREFLIGHT_PROJECTION })
                    .toArray();
                await RecordModel.preflightJudgeRecords(domainId, rdocs, { rejudge: true });
            } else {
                const manual = await RecordModel.coll.findOne(
                    {
                        _id: { $in: chunk },
                        $or: [{ manualPending: true }, { manualGrade: { $exists: true } }],
                    },
                    { projection: { _id: 1 } },
                );
                if (manual) throw new ValidationError('rid', null, localizedErrorText`人工阅卷记录不能重判`);
            }
        }
        if (interruptedPracticeRun !== undefined) {
            return RecordModel.update(domainId, rid, upd, undefined, { judgeMaxScore: '' }, undefined, { judgeRun: interruptedPracticeRun });
        }
        if (isRejudge) upd.rejudged = true;
        const $unset: OnlyFieldsOfType<RecordDoc, any, true | '' | 1> = isRejudge
            ? { scoreCancellation: '', judgeMaxScore: '' }
            : { judgeMaxScore: '' };

        for (const chunk of chunks) {
            const [chunkDocs] = await Promise.all([
                RecordModel.coll
                    .find({ domainId, _id: { $in: chunk } }, { projection: RESET_HISTORY_PROJECTION })
                    .toArray(),
                RecordModel.collStat.deleteMany({ _id: { $in: chunk } }),
                task.deleteMany({ rid: { $in: chunk } }),
            ]);
            const judgedDocs = chunkDocs.filter((rdoc) => rdoc.judgeAt !== undefined && rdoc.judgeAt !== null);
            if (judgedDocs.length) {
                await RecordModel.collHistory.insertMany(
                    judgedDocs.map((rdoc) => ({
                        ...pick(rdoc, [
                            'compilerTexts',
                            'judgeTexts',
                            'testCases',
                            'subtasks',
                            'score',
                            'judgeMaxScore',
                            'time',
                            'memory',
                            'status',
                            'judgeAt',
                            'judger',
                            'scoreCancellation',
                        ]),
                        rid: rdoc._id,
                        _id: new ObjectId(),
                    })),
                );
            }
            const setRoundDocs = chunkDocs.filter((rdoc) => Boolean(rdoc.setRoundId));
            const setRoundIds = new Set(setRoundDocs.map((rdoc) => rdoc._id.toHexString()));
            const practiceIds = new Set(
                chunkDocs.filter((rdoc) => Boolean(rdoc.setPractice)).map((rdoc) => rdoc._id.toHexString()),
            );
            const bulkOps = chunk
                .filter((id) => !setRoundIds.has(id.toHexString()))
                .map((id) => {
                    const $set = isRejudge && practiceIds.has(id.toHexString())
                        ? { ...upd, 'setPractice.run': new ObjectId().toHexString() }
                        : upd;
                    const update: UpdateFilter<RecordDoc> = $unset ? { $set, $unset } : { $set };
                    return {
                        updateOne: {
                            filter: { _id: id, domainId },
                            update,
                        },
                    };
                });
            if (bulkOps.length) {
                await RecordModel.coll.bulkWrite(bulkOps, { ordered: false });
            }
            if (setRoundDocs.length) {
                for (const roundDoc of setRoundDocs) {
                    const $set = isRejudge && roundDoc.setPractice
                        ? { ...upd, 'setPractice.run': new ObjectId().toHexString() }
                        : upd;
                    const update: UpdateFilter<RecordDoc> = $unset ? { $set, $unset } : { $set };
                    await RecordModel.withSetScoreMutation(roundDoc, () =>
                        RecordModel.coll.updateOne({ _id: roundDoc._id, domainId }, update),
                    );
                }
            }
        }
        if (!Array.isArray(rid)) {
            return await RecordModel.coll.findOne({ domainId, _id: rid }, { readPreference: 'primary' });
        }
        return null;
    }

    static async resetCanceledScore(domainId: string, rid: ObjectId, expectedCancellationAt: Date) {
        const current = await RecordModel.coll.findOne(
            {
                _id: rid,
                domainId,
                status: STATUS.STATUS_CANCELED,
                'scoreCancellation.at': expectedCancellationAt,
            },
            { readPreference: 'primary' },
        );
        if (!current) throw new ValidationError('record', null, localizedErrorText`提交状态已变化，请刷新后重试`);
        await RecordModel.preflightJudgeRecords(domainId, [current], { rejudge: true });
        const updated = await RecordModel.withSetScoreMutation(current, () => RecordModel.coll.findOneAndUpdate(
            {
                _id: rid,
                domainId,
                status: STATUS.STATUS_CANCELED,
                'scoreCancellation.at': expectedCancellationAt,
            },
            {
                $set: {
                    score: 0,
                    status: STATUS.STATUS_WAITING,
                    time: 0,
                    memory: 0,
                    testCases: [],
                    subtasks: {},
                    judgeTexts: [],
                    compilerTexts: [],
                    judgeAt: null,
                    judger: null,
                    rejudged: true,
                    ...(current.setPractice ? { 'setPractice.run': new ObjectId().toHexString() } : {}),
                },
                $unset: {
                    progress: '',
                    judgeMaxScore: '',
                },
            },
            { returnDocument: 'after' },
        ));
        if (!updated) throw new ValidationError('record', null, localizedErrorText`提交状态已变化，请刷新后重试`);
        await Promise.all([RecordModel.collStat.deleteMany({ _id: rid }), task.deleteMany({ rid })]);
        return updated;
    }

    static async finalizeCanceledScoreRecovery(
        domainId: string,
        rid: ObjectId,
        expectedCancellationAt: Date,
        historyId: ObjectId,
        canceled: RecordDoc,
    ) {
        await RecordModel.collHistory.updateOne(
            { _id: historyId },
            {
                $setOnInsert: {
                    ...pick(canceled, [
                        'compilerTexts',
                        'judgeTexts',
                        'testCases',
                        'subtasks',
                        'score',
                        'judgeMaxScore',
                        'time',
                        'memory',
                        'status',
                        'judgeAt',
                        'judger',
                        'scoreCancellation',
                    ]),
                    rid: canceled._id,
                },
            },
            { upsert: true },
        );
        const updated = await RecordModel.coll.findOneAndUpdate(
            {
                _id: rid,
                domainId,
                'scoreCancellation.at': expectedCancellationAt,
            },
            { $unset: { scoreCancellation: '' } },
            { returnDocument: 'after' },
        );
        if (!updated) throw new ValidationError('record', null, localizedErrorText`恢复状态已变化，请刷新后重试`);
        return updated;
    }

    static async rollbackCanceledScoreRecovery(domainId: string, waiting: RecordDoc, canceled: RecordDoc) {
        const cancellationAt = canceled.scoreCancellation?.at;
        if (!(cancellationAt instanceof Date)) throw new ValidationError('record');
        const $unset = {
            ...(canceled.rejudged === undefined ? { rejudged: '' as const } : {}),
            ...(canceled.judgeMaxScore === undefined ? { judgeMaxScore: '' as const } : {}),
        };
        const restored = await RecordModel.withSetScoreMutation(waiting, () => RecordModel.coll.findOneAndUpdate(
            {
                _id: waiting._id,
                domainId,
                status: STATUS.STATUS_WAITING,
                judgeAt: null,
                'scoreCancellation.at': cancellationAt,
            },
            {
                $set: {
                    status: STATUS.STATUS_CANCELED,
                    score: canceled.score,
                    ...(canceled.judgeMaxScore === undefined ? {} : { judgeMaxScore: canceled.judgeMaxScore }),
                    time: canceled.time,
                    memory: canceled.memory,
                    testCases: canceled.testCases || [],
                    subtasks: canceled.subtasks || {},
                    judgeTexts: canceled.judgeTexts || [],
                    compilerTexts: canceled.compilerTexts || [],
                    judgeAt: canceled.judgeAt,
                    judger: canceled.judger,
                    scoreCancellation: canceled.scoreCancellation,
                    ...(canceled.rejudged === undefined ? {} : { rejudged: canceled.rejudged }),
                },
                ...(Object.keys($unset).length ? { $unset } : {}),
            },
            { returnDocument: 'after' },
        ));
        if (!restored) throw new Error(`Canceled score recovery rollback CAS failed domain=${domainId} rid=${waiting._id.toHexString()}`);
        await task.deleteMany({ rid: waiting._id });
        return restored;
    }

    static count(domainId: string, query: any) {
        return RecordModel.coll.countDocuments({ domainId, ...query });
    }

    static async getList(domainId: string, rids: ObjectId[], fields?: (keyof RecordDoc)[]): Promise<Record<string, Partial<RecordDoc>>> {
        const r: Record<string, RecordDoc> = {};
        rids = Array.from(new Set(rids));
        let cursor = RecordModel.coll.find({ domainId, _id: { $in: rids } });
        if (fields) cursor = cursor.project(buildProjection(fields));
        const rdocs = await cursor.toArray();
        for (const rdoc of rdocs) r[rdoc._id.toHexString()] = rdoc;
        return r;
    }
}

export async function apply(ctx: Context) {
    // Mark problem as deleted
    ctx.on('problem/delete', (domainId, docId) =>
        Promise.all([RecordModel.coll.deleteMany({ domainId, pid: docId }), RecordModel.collStat.deleteMany({ domainId, pid: docId })]),
    );
    ctx.on('domain/delete', (domainId) => RecordModel.coll.deleteMany({ domainId }));
    ctx.on('record/judge', async (rdoc, updated) => {
        if (rdoc.contest?.toHexString().startsWith('0'.repeat(23))) return;
        if (rdoc.notify) {
            const pdoc = await Hydro.model.problem.get(rdoc.domainId, rdoc.pid);
            await MessageModel.send(
                1,
                rdoc.uid,
                JSON.stringify({
                    message: 'Judge Result\n{0}: {1}',
                    params: [pdoc.title, STATUS_TEXTS[rdoc.status]],
                }),
                MessageModel.FLAG_I18N,
            );
        }
        if (rdoc.status === STATUS.STATUS_ACCEPTED && updated) {
            if (SystemModel.get('record.statMode') === 'unique') {
                await RecordModel.collStat.deleteMany({
                    _id: { $ne: rdoc._id },
                    uid: rdoc.uid,
                    pid: rdoc.pid,
                    domainId: rdoc.domainId,
                });
            }
            await RecordModel.collStat.updateOne(
                {
                    _id: rdoc._id,
                },
                {
                    $set: {
                        domainId: rdoc.domainId,
                        pid: rdoc.pid,
                        uid: rdoc.uid,
                        time: rdoc.time,
                        memory: rdoc.memory,
                        length: rdoc.code?.length || 0,
                        lang: rdoc.lang,
                    },
                },
                { upsert: true },
            );
        }
    });
    await Promise.all([
        db.ensureIndexes(
            RecordModel.coll,
            { key: { domainId: 1, pid: 1 }, name: 'delete' },
            { key: { domainId: 1, 'setPractice.tid': 1, uid: 1, 'setPractice.operationId': 1 },
                name: 'setPracticeOperation', unique: true, partialFilterExpression: { 'setPractice.tid': { $exists: true } } },
            { key: { domainId: 1, contest: 1, _id: -1 }, name: 'basic' },
            { key: { domainId: 1, contest: 1, uid: 1, _id: -1 }, name: 'withUser' },
            { key: { domainId: 1, uid: 1, pid: 1, status: 1, contest: 1 }, name: 'userStatistics' },
            { key: { domainId: 1, contest: 1, pid: 1, _id: -1 }, name: 'withProblem' },
            { key: { domainId: 1, contest: 1, pid: 1, uid: 1, _id: -1 }, name: 'withUserAndProblem' },
            { key: { domainId: 1, contest: 1, status: 1, _id: -1 }, name: 'withStatus' },
            { key: { domainId: 1, uid: 1, _id: -1 }, name: 'userRecent' },
            { key: { domainId: 1, _id: -1 }, name: 'domainRecent' },
            { key: { uid: 1, _id: -1 }, name: 'uidRecent' },
            { key: { domainId: 1, status: 1, uid: 1, pid: 1 }, name: 'activityAccepted', partialFilterExpression: { status: STATUS.STATUS_ACCEPTED } },
            {
                key: { domainId: 1, status: 1, _id: 1 },
                name: 'pendingQueue',
                partialFilterExpression: {
                    status: { $in: [STATUS.STATUS_WAITING, STATUS.STATUS_JUDGING, STATUS.STATUS_COMPILING, STATUS.STATUS_FETCHED] },
                },
            },
            {
                key: { domainId: 1, setRoundId: 1 },
                name: 'setRound',
                partialFilterExpression: { setRoundId: { $exists: true } },
            },
            {
                key: { domainId: 1, virtualAttemptId: 1, uid: 1, pid: 1, _id: -1 },
                name: 'virtualAttempt',
                partialFilterExpression: { virtualAttemptId: { $exists: true } },
            },
        ),
        db.ensureIndexes(
            RecordModel.collStat,
            { key: { domainId: 1, pid: 1, uid: 1, _id: -1 }, name: 'basic' },
            { key: { domainId: 1, pid: 1, uid: 1, time: 1 }, name: 'time' },
            { key: { domainId: 1, pid: 1, uid: 1, memory: 1 }, name: 'memory' },
            { key: { domainId: 1, pid: 1, uid: 1, length: 1 }, name: 'length' },
        ),
        db.ensureIndexes(RecordModel.collHistory, { key: { rid: 1, _id: -1 }, name: 'basic' }),
    ]);
}
global.Hydro.model.record = RecordModel;
