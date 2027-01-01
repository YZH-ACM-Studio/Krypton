import { ObjectId } from 'mongodb';
import {
    isRecord,
    contestProblemScoreWeight, judgePointMaximum, paperProblemMaximum,
    effectiveProblemKind,
    readExamAttemptLimit,
    readExamPaperQuotas,
    readExamPassScore,
    setDrawRounds,
    STATUS,
    storedSetConfigOrNull,
    summarizeSetSettings,
    teachStatusOf,
    TEACH_SCORED_CONTEST_RULES,
    type ProblemKind,
    type SetDrawPool,
    type SetSettings,
    type SetCodePolicy,
    type TeachCollaboratorPreset,
    type TeachStatus,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, type LocalizedErrorText, ValidationError } from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { hintOverrideFor } from './set-hint-overrides';
import { legacyPaperPending, legacyPaperVersion } from './legacy-paper-edit';
import type { MidExamAppendContext } from './set-paper-edit';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { canManageTeamBatches } from '../model/contest-team-batch';
import { coll as teamStatusColl } from '../model/contest-team-status';
import * as document from '../model/document';
import { listKnowledgeMindmapOptions } from '../model/managed-problem-authoring';
import problem, { type ProblemDoc } from '../model/problem';
import record from '../model/record';
import * as teachCollaborator from '../model/teach-collaborator';
import * as training from '../model/training';
import user, { type User } from '../model/user';
import { studentDirectory } from '../service/student-directory';
import { problemSetAudienceOf } from './problem-set-audience';
import { resolveTeachCapabilities, type ResolvedTeachAccess, type TeachDoc } from './teach-access';
import { readCopiedFrom, readSchoolShared } from './teach-fields';

const logger = new Logger('teach-workbench');

export interface TeachAudienceSummary {
    mode: 'all' | 'groups' | 'schools' | 'redeem_only';
    groupNames: string[];
    schoolNames: string[];
    boundStudentCount: number | null;
}

export interface TeachLinks {
    studentView: string;
    scoreboard: string | null;
    manage: string | null;
    users: string | null;
    clarification: string | null;
    grading: string | null;
    teams: string | null;
    balloon: string | null;
    print: string | null;
    code: string | null;
    files: string;
    redemption: string | null;
}

export interface TeachContainerSummary {
    type: TeachType;
    id: string;
    rule: string;
    title: string;
    status: TeachStatus;
    beginAt: string | null;
    endAt: string | null;
    durationMinutes: number | null;
    penaltySince: string | null;
    lockAt: string | null;
    audience: TeachAudienceSummary;
    owner: { uid: number; name: string };
    maintainers: Array<{ uid: number; name: string }>;
    createdAt: string;
    schoolShared: { sharedAt: string; sharedByName: string } | null;
    copiedFrom: { type: TeachType; id: string; title: string; ownerName: string } | null;
    examPassScore: number | null;
    examAttemptLimit: number | null;
    participationMode: 'individual' | 'team';
    vigilEnabled: boolean;
    entryMode: 'open' | 'client_required';
    links: TeachLinks;
    setPublication: 'draft' | 'published' | null;
    setPurpose: 'homework' | 'exam' | 'contest' | null;
    setSummary: string | null;
    setCodePolicy: SetCodePolicy | null;
}

export interface TeachPaperProblem {
    excluded?: boolean;
    hintOverride?: 'on' | 'off';
    compiledFill?: boolean;
    appendedBatchOrder?: number;
    docId: number;
    pid: string;
    title: string;
    kind: ProblemKind;
    score: number | null;
    rawMax?: number;
    currentRawMax?: number;
    legacyRawMaxDrift?: boolean;
    hidden: boolean;
    mine: boolean;
    difficulty: number | null;
}

export interface TeachPaperStage {
    id: number;
    title: string;
    requireIds: number[];
    pids: number[];
}

export interface TeachPaper {
    revision?: number;
    hintRevision?: number;
    legacyPaperVersion?: string;
    legacyPaperPending?: boolean;
    target?: number | null;
    drawPools?: SetDrawPool[];
    drawRounds?: number;
    problems: TeachPaperProblem[];
    stages: TeachPaperStage[] | null;
    examPaperQuotas: Partial<Record<ProblemKind, number>> | null;
}

export interface TeachProblemStat {
    docId: number;
    accepted: number;
    attempted: number;
}

export interface TeachStats {
    participantCount: number;
    startedCount: number | null;
    finalizedCount: number | null;
    submittedCount: number | null;
    recordCount: number | null;
    audienceCount: number | null;
    problemStats: TeachProblemStat[] | null;
}

export interface TeachCapabilities {
    canDelete: boolean;
    canShare: boolean;
    canGrade: boolean;
    canManageTeamBatches: boolean;
    isSystemAdmin: boolean;
    canPin: boolean;
    role: 'owner' | 'admin' | 'collaborator';
    preset: TeachCollaboratorPreset | null;
    canViewGrades: boolean;
    canViewRoster: boolean;
    canViewCode: boolean;
    canExportAnswers: boolean;
    canExportStudentPapers: boolean;
    canVerify: boolean;
    canRejudgeRecords: boolean;
    canOperateRuntime: boolean;
    canManageExamAnswers: boolean;
    canAdjustClientPerformance: boolean;
    canApproveOpenException: boolean;
    canEditContent: boolean;
    canManageCollaborators: boolean;
    canTransferOwner: boolean;
    canGenerateCopyShareCode: boolean;
    canGenerateCollabShareCode: boolean;
    canSelfRevoke: boolean;
}

export interface TeachWorkbenchPayload {
    container: TeachContainerSummary;
    paper: TeachPaper;
    stats: TeachStats | null;
    statsError?: string;
    capabilities: TeachCapabilities;
    legacyAssign: string[];
}

export interface TeachKnowledgeOption {
    id: string;
    mapId: string;
    label: string;
}

export interface TeachComposePayload {
    container: TeachContainerSummary;
    paper: TeachPaper;
    examStartedCount: number;
    midExamAppend?: MidExamAppendContext | null;
    knowledgeOptions: TeachKnowledgeOption[];
    canCreateObjective: boolean;
}

const GRADE_RULES = new Set(['exam', 'homework', 'oi']);
const DELETED_USER_NAME = '已删除的用户';
const DELETED_GROUP_NAME = '已删除的用户组';
const DELETED_SCHOOL_NAME = '已删除的学校';
const PAPER_PROJECTION: Array<keyof ProblemDoc> = [...problem.PROJECTION_CONTEST_LIST, 'problemKind', 'hidden', 'owner', 'difficulty'];

function invalid(field: string, text: LocalizedErrorText): never {
    throw new ValidationError(field, null, text);
}

function rethrowType(error: unknown, codes: readonly string[], field: string, text: LocalizedErrorText): never {
    if (error instanceof TypeError && codes.includes(error.message)) invalid(field, text);
    throw error;
}

function positiveInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readDate(raw: unknown, field: string): Date {
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
    if (typeof raw === 'string') {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    invalid(field, localizedErrorText`题目集的时间无效。`);
}

function readOptionalDate(raw: unknown, field: string): Date | null {
    if (raw == null) return null;
    return readDate(raw, field);
}

function readTitle(raw: unknown): string {
    if (typeof raw !== 'string') invalid('title', localizedErrorText`题目集标题无效。`);
    return raw;
}

function readOwnerUid(raw: unknown): number {
    if (!positiveInt(raw)) invalid('owner', localizedErrorText`题目集的所有者无效。`);
    return raw;
}

function readMaintainerUids(raw: unknown): number[] {
    if (raw == null) return [];
    if (!Array.isArray(raw) || raw.some((uid) => !positiveInt(uid))) invalid('maintainer', localizedErrorText`维护者数据无效。`);
    return raw.slice();
}

function readPids(raw: unknown): number[] {
    if (raw == null) return [];
    if (!Array.isArray(raw) || raw.some((pid) => !positiveInt(pid))) invalid('pids', localizedErrorText`题目列表无效。`);
    return raw.slice();
}

function readDurationMinutes(type: TeachType, duration: unknown): number | null {
    if (type === 'practice') return null;
    if (duration == null || duration === 0) return null;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) invalid('duration', localizedErrorText`个人限时无效。`);
    const minutes = Math.round(duration * 60);
    if (!Number.isSafeInteger(minutes) || minutes <= 0) invalid('duration', localizedErrorText`个人限时无效。`);
    return minutes;
}

function containerIdOf(doc: TeachDoc): ObjectId {
    if (doc._id instanceof ObjectId) return doc._id;
    invalid('id', localizedErrorText`题目集不存在。`);
}

function readStages(raw: unknown): TeachPaperStage[] {
    if (!Array.isArray(raw)) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
    return raw.map((node) => {
        if (!isRecord(node)) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
        const { _id: id, title, requireNids, pids } = node;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof title !== 'string') {
            invalid('dag', localizedErrorText`练习的阶段数据无效。`);
        }
        if (!Array.isArray(requireNids) || requireNids.some((item) => typeof item !== 'number' || !Number.isSafeInteger(item))) {
            invalid('dag', localizedErrorText`练习的阶段数据无效。`);
        }
        if (!Array.isArray(pids) || pids.some((item) => !positiveInt(item))) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
        return { id, title, requireIds: requireNids.slice(), pids: pids.slice() };
    });
}

function readObjectIds(raw: unknown, field: string): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) invalid(field, localizedErrorText`题目集引用的范围无效。`);
    const seen = new Set<string>();
    const ids: ObjectId[] = [];
    for (const item of raw) {
        const id = item instanceof ObjectId
            ? item
            : typeof item === 'string' && /^[0-9a-f]{24}$/i.test(item)
                ? new ObjectId(item)
                : null;
        if (!id) invalid(field, localizedErrorText`题目集引用的范围无效。`);
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        ids.push(id);
    }
    return ids;
}

function scopeMode(raw: unknown): 'all' | 'groups' | 'schools' {
    if (raw === 'groups' || raw === 'schools') return raw;
    if (raw == null || raw === 'none') return 'all';
    invalid('participantScopeMode', localizedErrorText`参赛范围无效。`);
}

function readEntry(doc: { vigilEnabled?: unknown; entryMode?: unknown }): { vigilEnabled: boolean; entryMode: 'open' | 'client_required' } {
    if (doc.vigilEnabled !== undefined && typeof doc.vigilEnabled !== 'boolean') invalid('vigilEnabled', localizedErrorText`入场方式数据无效。`);
    if (doc.entryMode !== undefined && doc.entryMode !== 'open' && doc.entryMode !== 'client_required') {
        invalid('entryMode', localizedErrorText`入场方式数据无效。`);
    }
    return {
        vigilEnabled: doc.vigilEnabled === true,
        entryMode: doc.entryMode === 'client_required' ? 'client_required' : 'open',
    };
}

function readExamLimits(type: TeachType, doc: { examPassScore?: unknown; examAttemptLimit?: unknown }): { examPassScore: number | null; examAttemptLimit: number | null } {
    if (type !== 'exam') return { examPassScore: null, examAttemptLimit: null };
    try {
        return { examPassScore: readExamPassScore(doc), examAttemptLimit: readExamAttemptLimit(doc) };
    } catch (error) {
        rethrowType(error, ['exam_pass_score_invalid', 'exam_attempt_limit_invalid'], 'examPassScore', localizedErrorText`考试的及格线或作答次数无效。`);
    }
}

function readQuotas(type: TeachType, raw: unknown): Partial<Record<ProblemKind, number>> | null {
    if (type !== 'exam') return null;
    try {
        return readExamPaperQuotas(raw);
    } catch (error) {
        rethrowType(error, ['exam_paper_quotas_invalid'], 'examPaperQuotas', localizedErrorText`抽题设置无效。`);
    }
}

function scoreFor(type: TeachType, rule: string, score: unknown, docId: number): number | null {
    if (type === 'practice' || rule === 'acm' || rule === 'ledo') return null;
    if (type === 'homework' || TEACH_SCORED_CONTEST_RULES.includes(rule)) return contestProblemScoreWeight({ score }, docId);
    return null;
}

function canCreateRedemption(actor: User): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_CREATE_REDEMPTION_CODE);
}

function linksFor(
    type: TeachType,
    rule: string,
    id: string,
    actor: User,
    access: ResolvedTeachAccess,
    participationMode: 'individual' | 'team',
    configured: { settings: SetSettings; allowPrint: boolean } | null = null,
): TeachLinks {
    const contestPage = type === 'exam' || type === 'acm' || type === 'oi';
    const programmingContest = type === 'acm' || type === 'oi';
    const base = `/contest/${id}`;
    let studentView = base;
    let scoreboard: string | null = `${base}/scoreboard`;
    let files = `${base}/management`;
    if (type === 'practice') {
        studentView = `/problem-sets/${id}`;
        scoreboard = null;
        files = `/problem-sets/${id}/file`;
    } else if (type === 'homework') {
        studentView = `/homework/${id}`;
        scoreboard = `/homework/${id}/scoreboard`;
        files = `/homework/${id}/file`;
    }
    const grading = (configured || GRADE_RULES.has(rule)) && access.canGrade
        ? `/manage/grading/${id}`
        : null;
    return {
        studentView,
        scoreboard: access.canViewGrades ? scoreboard : null,
        manage: contestPage && access.canOperateRuntime ? `${base}/management` : null,
        users: contestPage && access.canOperateRuntime ? `${base}/user` : null,
        clarification: contestPage && access.canOperateRuntime ? `${base}/clarification` : null,
        grading,
        teams: (configured ? configured.settings.codePolicy === 'acm' : type === 'acm') && participationMode === 'team' && access.canOperateRuntime
            ? `${base}/teams`
            : null,
        balloon: (configured ? configured.settings.codePolicy === 'acm' : programmingContest) && access.canOperateRuntime
            ? `${base}/balloon`
            : null,
        print: (configured ? configured.allowPrint : programmingContest) && access.canOperateRuntime ? `${base}/print` : null,
        code: (configured || programmingContest) && access.canViewCode ? `${base}/code` : null,
        files: access.canEditContent || access.canOperateRuntime ? files : '',
        redemption: type === 'practice' && access.canEditContent && canCreateRedemption(actor) ? '/manage/redemption-codes' : null,
    };
}

async function namesFor(domainId: string, uids: readonly number[]): Promise<Map<number, string>> {
    const unique = [...new Set(uids)];
    const listed = unique.length ? await user.getList(domainId, unique) : {};
    const names = new Map<number, string>();
    for (const uid of unique) {
        const found = listed[uid];
        // getList substitutes defaultUser (_id 0, uname "Unknown User") for a deleted account.
        if (found && found._id === uid && typeof found.uname === 'string' && found.uname) {
            names.set(uid, found.uname);
            continue;
        }
        logger.error('Teach workbench user missing domain=%s uid=%d', domainId, uid);
        names.set(uid, DELETED_USER_NAME);
    }
    return names;
}

function nameOf(names: Map<number, string>, uid: number): string {
    const name = names.get(uid);
    if (!name) invalid('owner', localizedErrorText`题目集引用的用户不存在。`);
    return name;
}

async function groupNames(domainId: string, ids: readonly ObjectId[]): Promise<string[]> {
    if (!ids.length) return [];
    const groups = await studentDirectory().listUserGroups(domainId);
    const byId = new Map(groups.map((group) => [group._id.toHexString(), group.name]));
    return ids.map((id) => {
        const name = byId.get(id.toHexString());
        if (typeof name === 'string' && name) return name;
        logger.error('Teach workbench group missing domain=%s group=%s', domainId, id.toHexString());
        return DELETED_GROUP_NAME;
    });
}

async function schoolNames(domainId: string, ids: readonly ObjectId[]): Promise<string[]> {
    if (!ids.length) return [];
    const schools = await studentDirectory().listSchools(domainId);
    const byId = new Map(schools.map((school) => [school._id.toHexString(), school.name]));
    return ids.map((id) => {
        const name = byId.get(id.toHexString());
        if (typeof name === 'string' && name) return name;
        logger.error('Teach workbench school missing domain=%s school=%s', domainId, id.toHexString());
        return DELETED_SCHOOL_NAME;
    });
}

async function boundCount(domainId: string, ids: readonly ObjectId[]): Promise<number> {
    if (!ids.length) return 0;
    const directory = studentDirectory();
    if (typeof directory.countBoundStudentsByGroupIds === 'function') {
        return directory.countBoundStudentsByGroupIds(domainId, [...ids]);
    }
    const students = await directory.findBoundStudentsByGroupIds(domainId, [...ids]);
    return students.length;
}

async function audienceFor(domainId: string, type: TeachType, doc: TeachDoc): Promise<TeachAudienceSummary> {
    if (type === 'practice') {
        let audience: { public: boolean; groupIds: string[] };
        try {
            audience = problemSetAudienceOf(doc as TrainingDoc);
        } catch (error) {
            logger.error('Teach workbench audience rejected domain=%s id=%s error=%o', domainId, String(doc._id), error);
            invalid('problemSetAudience', localizedErrorText`练习的参与范围无效。`);
        }
        if (audience.public) return { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null };
        if (!audience.groupIds.length) return { mode: 'redeem_only', groupNames: [], schoolNames: [], boundStudentCount: null };
        const ids = readObjectIds(audience.groupIds, 'problemSetAudience');
        const [names, count] = await Promise.all([groupNames(domainId, ids), boundCount(domainId, ids)]);
        return { mode: 'groups', groupNames: names, schoolNames: [], boundStudentCount: count };
    }
    const contestDoc = doc as Tdoc;
    const mode = scopeMode(contestDoc.participantScopeMode);
    if (mode === 'all') return { mode: 'all', groupNames: [], schoolNames: [], boundStudentCount: null };
    if (mode === 'groups') {
        const ids = readObjectIds(contestDoc.participantGroupIds, 'participantGroupIds');
        const [names, count] = await Promise.all([groupNames(domainId, ids), boundCount(domainId, ids)]);
        return { mode: 'groups', groupNames: names, schoolNames: [], boundStudentCount: count };
    }
    const ids = readObjectIds(contestDoc.participantSchoolIds, 'participantSchoolIds');
    return { mode: 'schools', groupNames: [], schoolNames: await schoolNames(domainId, ids), boundStudentCount: null };
}

/** Structured problems created by a teacher omit `pid`. The problem page shows `P{docId}` for that shape. */
function displayedProblemPid(docId: number, raw: unknown): string {
    if (typeof raw === 'string' && raw !== '') return raw;
    if (raw == null || raw === '') return `P${docId}`;
    invalid('pids', localizedErrorText`题目数据无效。`);
}

function readProblemRow(docId: number, raw: unknown, actorId: number): TeachPaperProblem | null {
    if (!isRecord(raw) || raw.docId !== docId) return null;
    if (typeof raw.title !== 'string') invalid('pids', localizedErrorText`题目数据无效。`);
    const pid = displayedProblemPid(docId, raw.pid);
    let kind: ProblemKind;
    try {
        kind = effectiveProblemKind({ problemKind: raw.problemKind });
    } catch (error) {
        if (error instanceof TypeError) {
            logger.error('Teach workbench problem kind rejected docId=%d', docId);
            invalid('problemKind', localizedErrorText`题目的题型无效。`);
        }
        throw error;
    }
    if (raw.hidden !== undefined && typeof raw.hidden !== 'boolean') invalid('hidden', localizedErrorText`题目的隐藏状态无效。`);
    if (raw.owner !== undefined && !positiveInt(raw.owner)) invalid('owner', localizedErrorText`题目的所有者无效。`);
    let difficulty: number | null;
    if (raw.difficulty == null) difficulty = null;
    else if (typeof raw.difficulty === 'number' && Number.isFinite(raw.difficulty)) difficulty = raw.difficulty;
    else invalid('difficulty', localizedErrorText`题目的难度无效。`);
    return {
        docId,
        pid,
        title: raw.title,
        kind,
        score: null,
        hidden: raw.hidden === true,
        mine: raw.owner === actorId,
        difficulty,
    };
}

function deletedProblem(docId: number, score: number | null): TeachPaperProblem {
    return {
        docId,
        pid: '',
        title: '（题目已删除）',
        kind: 'programming',
        score,
        hidden: true,
        mine: false,
        difficulty: null,
    };
}

async function paperProblems(
    domainId: string,
    type: TeachType,
    rule: string,
    containerId: string,
    pids: readonly number[],
    score: unknown,
    actorId: number,
    scoredDoc?: Tdoc,
    hintDoc?: Tdoc,
): Promise<TeachPaperProblem[]> {
    // indexByDocIdOnly keeps a missing docId absent. The default filler would look like a real problem.
    const listed = pids.length
        ? await problem.getList(domainId, [...pids], true, false, scoredDoc || hintDoc ? [...PAPER_PROJECTION, 'config'] : PAPER_PROJECTION, true)
        : {};
    const driftedPids: number[] = [];
    const rows = pids.map((docId) => {
        const weight = scoreFor(type, rule, score, docId);
        const row = readProblemRow(docId, listed[docId], actorId);
        if (row) {
            if (hintDoc) {
                const mode = hintOverrideFor(hintDoc, docId);
                if (mode !== undefined) row.hintOverride = mode;
                const config = listed[docId].config;
                if (row.kind === 'program_fill' && isRecord(config) && config.mode === 'compile') row.compiledFill = true;
            }
            if (scoredDoc) {
                let liveRawMax: number | undefined;
                try {
                    liveRawMax = judgePointMaximum(row.kind, listed[docId].config);
                } catch (error) {
                    if (!scoredDoc.setPoints) throw error;
                }
                row.score = paperProblemMaximum(scoredDoc, docId, scoredDoc.setPoints ? 0 : liveRawMax!);
                const entry = scoredDoc.setPoints?.[docId];
                const storedRawMax = entry?.rawMax;
                if (storedRawMax !== undefined) row.rawMax = storedRawMax;
                else if (liveRawMax !== undefined) row.rawMax = liveRawMax;
                if (liveRawMax !== undefined) row.currentRawMax = liveRawMax;
                if (entry?.excluded) row.excluded = true;
                const isCodeProblem = row.kind === 'programming'
                    || row.kind === 'function'
                    || (row.kind === 'program_fill' && isRecord(listed[docId].config) && listed[docId].config.mode === 'compile');
                if (
                    scoredDoc.setConfig
                    && scoredDoc.setConfig.settings.codePolicy !== 'acm'
                    && !entry?.excluded
                    && isCodeProblem
                    && storedRawMax !== undefined
                    && liveRawMax !== undefined
                    && storedRawMax !== liveRawMax
                ) {
                    driftedPids.push(docId);
                }
            } else {
                row.score = weight;
            }
            return row;
        }
        logger.error('Teach workbench problem missing domain=%s id=%s docId=%d', domainId, containerId, docId);
        return deletedProblem(docId, scoredDoc ? scoredDoc.setPoints?.[docId]?.points ?? null : weight);
    });
    if (scoredDoc && driftedPids.length > 0) {
        const unlockedRoundIds = await contest.listUnlockedSetRoundIds(scoredDoc.domainId, scoredDoc.docId);
        if (unlockedRoundIds.length > 0) {
            const legacyPids = await record.coll.distinct('pid', {
                domainId: scoredDoc.domainId,
                contest: scoredDoc.docId,
                pid: { $in: driftedPids },
                setRoundId: { $in: unlockedRoundIds },
                setAnswerVersion: { $exists: false },
                hackTarget: { $exists: false },
                input: { $exists: false },
                virtualAttemptId: { $exists: false },
                setPractice: { $exists: false },
                setPracticePretest: { $exists: false },
                judgeAt: { $type: 'date' },
                score: { $gt: 0 },
                judgeMaxScore: { $not: { $gt: 0 } },
                status: { $nin: [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED, STATUS.STATUS_SYSTEM_ERROR] },
                scoreCancellation: { $exists: false },
            });
            const legacySet = new Set(legacyPids.filter((pid): pid is number => typeof pid === 'number'));
            if (legacySet.size > 0) {
                for (const row of rows) {
                    if (legacySet.has(row.docId)) row.legacyRawMaxDrift = true;
                }
            }
        }
    }
    return rows;
}

export interface AttemptFacts {
    submitted: boolean;
    accepted: Set<number>;
    attempted: Set<number>;
    hasUnattributedLegacy?: boolean;
}

export type ProblemParticipantUnit =
    | { kind: 'user'; uid: number; facts: AttemptFacts }
    | { kind: 'team'; teamId: string; facts: AttemptFacts };

export interface ProblemParticipantBucket {
    docId: number;
    accepted: ProblemParticipantUnit[];
    attempted: ProblemParticipantUnit[];
}

interface PersonFacts extends AttemptFacts {
    attend: boolean;
    enroll: boolean;
    started: boolean;
    finalized: boolean;
}

function blankPerson(): PersonFacts {
    return {
        attend: false,
        enroll: false,
        started: false,
        finalized: false,
        submitted: false,
        accepted: new Set(),
        attempted: new Set(),
    };
}

function readJournal(raw: unknown, examJournal = false): Array<{ pid: number; status: number }> | null {
    if (raw == null) return null;
    if (!Array.isArray(raw)) invalid('journal', localizedErrorText`提交记录无效。`);
    return raw.map((entry) => {
        if (!isRecord(entry)) invalid('journal', localizedErrorText`提交记录无效。`);
        // Older exams retained a submission id before recording the question number.
        if (examJournal && entry.pid === 0 && entry.rid instanceof ObjectId
            && entry.status === STATUS.STATUS_WAITING && (entry.score === undefined || entry.score === 0)
            && entry.subtasks == null && entry.lang == null && entry.manual !== true) {
            return { pid: 0, status: entry.status };
        }
        if (!positiveInt(entry.pid) || typeof entry.status !== 'number' || !Number.isSafeInteger(entry.status)) {
            invalid('journal', localizedErrorText`提交记录无效。`);
        }
        return { pid: entry.pid, status: entry.status };
    });
}

function isExcludedSubmissionStatus(status: number): boolean {
    return status === STATUS.STATUS_CANCELED || status === STATUS.STATUS_IGNORED;
}

function factsFromJournal(journal: Array<{ pid: number; status: number }> | null, targetPids: ReadonlySet<number>): AttemptFacts {
    const accepted = new Set<number>();
    const attempted = new Set<number>();
    let submitted = false;
    let hasUnattributedLegacy = false;
    if (!journal?.length) return { submitted: false, accepted, attempted };
    for (const entry of journal) {
        if (isExcludedSubmissionStatus(entry.status)) continue;
        submitted = true;
        if (entry.pid === 0) {
            hasUnattributedLegacy = true;
            continue;
        }
        if (targetPids.has(entry.pid)) {
            attempted.add(entry.pid);
            if (entry.status === STATUS.STATUS_ACCEPTED) accepted.add(entry.pid);
        }
    }
    return {
        submitted,
        accepted,
        attempted,
        ...(hasUnattributedLegacy ? { hasUnattributedLegacy: true } : {}),
    };
}

function mergeConfiguredDetailFacts(
    attempt: AttemptFacts,
    rawDetail: unknown,
    targetPids: ReadonlySet<number>,
): void {
    if (rawDetail == null) return;
    if (!isRecord(rawDetail)) invalid('detail', localizedErrorText`题目集的成绩明细无效。`);
    for (const detail of Object.values(rawDetail)) {
        if (!isRecord(detail) || !positiveInt(detail.pid) || typeof detail.status !== 'number') {
            invalid('detail', localizedErrorText`题目集的成绩明细无效。`);
        }
        if (detail.acceptedAt == null && detail.rid == null) continue;
        if (isExcludedSubmissionStatus(detail.status)) continue;
        attempt.submitted = true;
        if (targetPids.has(detail.pid)) {
            attempt.attempted.add(detail.pid);
            if (detail.status === STATUS.STATUS_ACCEPTED) attempt.accepted.add(detail.pid);
        }
    }
}

export function extractContestAttemptFacts(
    raw: Record<string, unknown>,
    options: { configured: boolean; examJournal: boolean; targetPids: ReadonlySet<number> },
): AttemptFacts {
    if (options.configured && raw.detail != null) {
        const attempt: AttemptFacts = { submitted: false, accepted: new Set(), attempted: new Set() };
        mergeConfiguredDetailFacts(attempt, raw.detail, options.targetPids);
        return attempt;
    }
    return factsFromJournal(readJournal(raw.journal, options.examJournal), options.targetPids);
}

export function extractTeamAttemptFacts(
    raw: Record<string, unknown>,
    options: { configured: boolean; targetPids: ReadonlySet<number> },
): AttemptFacts {
    if (options.configured && raw.detail != null) {
        const attempt: AttemptFacts = { submitted: false, accepted: new Set(), attempted: new Set() };
        mergeConfiguredDetailFacts(attempt, raw.detail, options.targetPids);
        return attempt;
    }
    return factsFromJournal(readJournal(raw.journal, false), options.targetPids);
}

interface StreamableCursor {
    toArray: () => Promise<unknown[]>;
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
}

async function forEachCursorRow(cursor: StreamableCursor, visit: (row: unknown) => void): Promise<void> {
    if (typeof cursor[Symbol.asyncIterator] === 'function') {
        for await (const row of cursor as AsyncIterable<unknown>) visit(row);
        return;
    }
    for (const row of await cursor.toArray()) visit(row);
}

function collectContestPersonRow(
    people: Map<number, PersonFacts>,
    raw: unknown,
    options: {
        configured: boolean;
        examJournal: boolean;
        needStarted: boolean;
        needFinalized: boolean;
        needSubmissions: boolean;
        targetPids: ReadonlySet<number>;
    },
): void {
    if (!isRecord(raw)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
    // uid 0 is Guest's legacy progress row. It is not a participant.
    if (raw.uid === 0) return;
    if (!positiveInt(raw.uid)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
    const facts = people.get(raw.uid) ?? blankPerson();
    if (raw.attend === 1) facts.attend = true;
    if (options.needStarted && readOptionalDate(raw.startAt, 'startAt')) facts.started = true;
    if (options.needFinalized && readOptionalDate(raw.paperFinalizedAt, 'paperFinalizedAt')) facts.finalized = true;
    if (options.configured) {
        if (raw.setRoundId != null) facts.started = true;
        if (readOptionalDate(raw.setRoundClosedAt, 'setRoundClosedAt')) facts.finalized = true;
    }
    if (options.needSubmissions) {
        const attempt = extractContestAttemptFacts(raw, {
            configured: options.configured,
            examJournal: options.examJournal,
            targetPids: options.targetPids,
        });
        if (attempt.hasUnattributedLegacy) facts.hasUnattributedLegacy = true;
        if (attempt.submitted) {
            facts.submitted = true;
            for (const pid of attempt.attempted) facts.attempted.add(pid);
            for (const pid of attempt.accepted) facts.accepted.add(pid);
        }
    }
    people.set(raw.uid, facts);
}

async function countPracticeParticipants(domainId: string, id: ObjectId): Promise<number> {
    if (typeof document.countStatus === 'function') {
        return document.countStatus(domainId, document.TYPE_TRAINING, { docId: id, uid: { $gt: 0 }, enroll: 1 });
    }
    const enrolled = new Set<number>();
    await forEachCursorRow(training.getMultiStatus(domainId, { docId: id }).project({ uid: 1, enroll: 1 }), (raw) => {
        if (!isRecord(raw)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
        if (raw.uid === 0) return;
        if (!positiveInt(raw.uid)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
        if (raw.enroll === 1) enrolled.add(raw.uid);
    });
    return enrolled.size;
}

async function countStartedParticipants(domainId: string, id: ObjectId, configured: boolean): Promise<number> {
    if (typeof contest.countStatus === 'function') {
        const query = configured
            ? {
                docId: id,
                uid: { $gt: 0 },
                $or: [{ startAt: { $exists: true, $ne: null } }, { setRoundId: { $exists: true, $ne: null } }],
            }
            : { docId: id, uid: { $gt: 0 }, startAt: { $exists: true, $ne: null } };
        return contest.countStatus(domainId, query);
    }
    const started = new Set<number>();
    const projection = configured ? { uid: 1, startAt: 1, setRoundId: 1 } : { uid: 1, startAt: 1 };
    await forEachCursorRow(contest.getMultiStatus(domainId, { docId: id }).project(projection), (raw) => {
        if (!isRecord(raw)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
        if (raw.uid === 0) return;
        if (!positiveInt(raw.uid)) invalid('uid', localizedErrorText`题目集的参与记录无效。`);
        if (readOptionalDate(raw.startAt, 'startAt') || (configured && raw.setRoundId != null)) started.add(raw.uid);
    });
    return started.size;
}

function countWhere(people: Map<number, PersonFacts>, pick: (facts: PersonFacts) => boolean): number {
    let count = 0;
    for (const facts of people.values()) if (pick(facts)) count += 1;
    return count;
}

export function problemParticipantsFor(
    pids: readonly number[],
    units: Iterable<ProblemParticipantUnit>,
): Map<number, ProblemParticipantBucket> {
    const buckets = new Map<number, ProblemParticipantBucket>();
    for (const docId of pids) {
        if (!buckets.has(docId)) {
            buckets.set(docId, { docId, accepted: [], attempted: [] });
        }
    }
    const seenUnits = new Set<string>();
    for (const unit of units) {
        const key = unit.kind === 'user' ? `u:${unit.uid}` : `t:${unit.teamId}`;
        if (seenUnits.has(key)) continue;
        seenUnits.add(key);
        for (const pid of unit.facts.attempted) {
            buckets.get(pid)?.attempted.push(unit);
        }
        for (const pid of unit.facts.accepted) {
            buckets.get(pid)?.accepted.push(unit);
        }
    }
    return buckets;
}

export function problemStatsFor(pids: readonly number[], units: Iterable<AttemptFacts>): TeachProblemStat[] {
    let syntheticIndex = 0;
    const wrapped: ProblemParticipantUnit[] = [];
    for (const facts of units) {
        syntheticIndex += 1;
        wrapped.push({ kind: 'user', uid: syntheticIndex, facts });
    }
    const buckets = problemParticipantsFor(pids, wrapped);
    const stats: TeachProblemStat[] = [];
    for (const bucket of buckets.values()) {
        stats.push({
            docId: bucket.docId,
            accepted: bucket.accepted.length,
            attempted: bucket.attempted.length,
        });
    }
    return stats;
}

async function statsFor(
    domainId: string,
    type: TeachType,
    parsed: ReturnType<typeof parseTeachBase>,
    audienceCount: number | null,
    access: ResolvedTeachAccess,
): Promise<Pick<TeachWorkbenchPayload, 'stats' | 'statsError'>> {
    const { id, pids, participationMode, durationMinutes, config, rule } = parsed;
    if (type === 'practice') {
        const stats: TeachStats = {
            participantCount: await countPracticeParticipants(domainId, id),
            startedCount: null,
            finalizedCount: null,
            submittedCount: null,
            recordCount: null,
            audienceCount,
            problemStats: null,
        };
        return { stats };
    }
    const configured = config !== null;
    const examJournal = rule === 'exam';
    const needStarted = configured || type === 'exam' || (type === 'homework' && durationMinutes !== null);
    const needFinalized = configured || type === 'exam';
    const canReadProblemStats = access.canViewGrades;
    const canReadSubmissionCounts = access.canViewGrades || access.canViewCode || access.canGrade || access.canRejudgeRecords;
    const needSubmissions = canReadProblemStats || canReadSubmissionCounts;
    const statusProjection: Record<string, 1> = {
        uid: 1,
        attend: 1,
        ...(needSubmissions ? { journal: 1 } : {}),
        ...(needStarted ? { startAt: 1 } : {}),
        ...(needFinalized ? { paperFinalizedAt: 1 } : {}),
        ...(configured ? { setRoundId: 1, setRoundClosedAt: 1, ...(needSubmissions ? { detail: 1 } : {}) } : {}),
    };
    const targetPids = new Set(pids);
    const people = new Map<number, PersonFacts>();
    const teamFacts: AttemptFacts[] = [];
    const options = { configured, examJournal, needStarted, needFinalized, needSubmissions, targetPids };
    let statsError: string | undefined;
    // Only isolate malformed status rows. Cursor and record-count failures still reject the request.
    const readRows = (cursor: StreamableCursor, visit: (row: unknown) => void) => forEachCursorRow(cursor, (row) => {
        try {
            visit(row);
        } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
            const [field, , reason]: unknown[] = error.params;
            if (typeof field !== 'string' || typeof reason !== 'string') throw error;
            const uid = isRecord(row) && positiveInt(row.uid) ? row.uid : null;
            const rowId = isRecord(row) && row._id instanceof ObjectId ? row._id.toHexString() : null;
            logger.error('Teach workbench invalid status domain=%s id=%s uid=%s row=%s field=%s reason=%s',
                domainId, id.toHexString(), uid, rowId, field, reason);
            statsError ??= field === 'startAt' ? '学生的开卷时间无效。'
                : field === 'paperFinalizedAt' || field === 'setRoundClosedAt' ? '学生的交卷时间无效。' : reason;
        }
    });
    const [, , recordCount] = await Promise.all([
        readRows(contest.getMultiStatus(domainId, { docId: id }).project(statusProjection), (raw) => {
            collectContestPersonRow(people, raw, options);
        }),
        // A team journal contributes one counter, independent of the number of members.
        needSubmissions && participationMode === 'team' && readRows(
            teamStatusColl.find({ domainId, contestId: id }).project({
                teamId: 1,
                journal: 1,
                ...(configured ? { detail: 1 } : {}),
            }),
            (raw) => {
                if (!isRecord(raw)) invalid('journal', localizedErrorText`提交记录无效。`);
                teamFacts.push(extractTeamAttemptFacts(raw, { configured, targetPids }));
            },
        ),
        canReadSubmissionCounts ? record.coll.countDocuments({ domainId, contest: id }) : Promise.resolve(null),
    ]);
    if (statsError) return { stats: null, statsError };
    const submittedCount = countWhere(people, (facts) => facts.submitted) + teamFacts.filter((facts) => facts.submitted).length;
    const stats: TeachStats = {
        participantCount: countWhere(people, (facts) => facts.attend),
        startedCount: needStarted ? countWhere(people, (facts) => facts.started) : null,
        finalizedCount: needFinalized ? countWhere(people, (facts) => facts.finalized) : null,
        submittedCount: canReadSubmissionCounts ? submittedCount : null,
        recordCount: canReadSubmissionCounts ? recordCount : null,
        audienceCount,
        problemStats: canReadProblemStats ? problemStatsFor(pids, [...people.values(), ...teamFacts]) : null,
    };
    return { stats };
}

function windowOf(type: TeachType, doc: Tdoc, draft: boolean): { status: TeachStatus; beginAt: string | null; endAt: string | null } {
    if (type === 'practice') return { status: teachStatusOf({ type }, new Date()), beginAt: null, endAt: null };
    if (draft && (!(doc.beginAt instanceof Date) || !(doc.endAt instanceof Date))) {
        return { status: 'upcoming', beginAt: null, endAt: null };
    }
    const beginAt = readDate(doc.beginAt, 'beginAt');
    const endAt = readDate(doc.endAt, 'endAt');
    try {
        return { status: teachStatusOf({ type, beginAt, endAt }, new Date()), beginAt: beginAt.toISOString(), endAt: endAt.toISOString() };
    } catch (error) {
        rethrowType(error, ['teach_window_invalid'], 'beginAt', localizedErrorText`题目集的开放时间无效。`);
    }
}

function readShared(raw: unknown): ReturnType<typeof readSchoolShared> {
    try {
        return readSchoolShared(raw);
    } catch (error) {
        rethrowType(error, ['teach_school_shared_invalid'], 'schoolShared', localizedErrorText`学校共享数据无效。`);
    }
}

function readCopied(raw: unknown): ReturnType<typeof readCopiedFrom> {
    try {
        return readCopiedFrom(raw);
    } catch (error) {
        rethrowType(error, ['teach_copied_from_invalid'], 'copiedFrom', localizedErrorText`复制来源数据无效。`);
    }
}

function parseTeachBase(type: TeachType, doc: TeachDoc) {
    const id = containerIdOf(doc);
    const idText = id.toHexString();
    const contestDoc = doc as Tdoc;
    const rule = type === 'practice' ? 'problem_set' : contestDoc.rule;
    if (typeof rule !== 'string' || !rule) invalid('rule', localizedErrorText`题目集的赛制无效。`);
    const title = readTitle(doc.title);
    const ownerUid = readOwnerUid(doc.owner);
    const maintainerUids = readMaintainerUids(doc.maintainer);
    const stages = type === 'practice' ? readStages((doc as TrainingDoc).dag) : null;
    const pids = stages ? stages.flatMap((stage) => stage.pids) : readPids(contestDoc.pids);
    const config = type === 'practice' ? null : storedSetConfigOrNull(contestDoc);
    const durationMinutes = readDurationMinutes(type, config ? config.settings.personalLimit.hours : type === 'practice' ? null : contestDoc.duration);
    const opened = windowOf(type, contestDoc, config?.publication === 'draft');
    const limits = config ? { examPassScore: config.settings.retake.passScore, examAttemptLimit: 1 + config.settings.retake.extra }
        : readExamLimits(type, contestDoc);
    const entry = readEntry(contestDoc);
    const participationMode = type === 'practice' ? 'individual' as const : contest.getParticipationMode(contestDoc);
    const shared = readShared(doc.schoolShared);
    const copied = readCopied(doc.copiedFrom);
    const penaltySince = config ? config.settings.late.enabled ? config.settings.late.onTimeAt.toISOString() : null
        : type === 'homework' ? readOptionalDate(contestDoc.penaltySince, 'penaltySince')?.toISOString() ?? null : null;
    const lockAt = config || type === 'acm' || type === 'oi' ? readOptionalDate(contestDoc.lockAt, 'lockAt')?.toISOString() ?? null : null;
    const examPaperQuotas = config ? config.settings.draw.enabled ? config.settings.draw.quotas : null : readQuotas(type, contestDoc.examPaperQuotas);
    return {
        id,
        idText,
        contestDoc,
        rule,
        title,
        ownerUid,
        maintainerUids,
        stages,
        pids,
        config,
        durationMinutes,
        opened,
        limits,
        entry,
        participationMode,
        shared,
        copied,
        penaltySince,
        lockAt,
        examPaperQuotas,
    };
}

async function loadTeachBase(
    domainId: string,
    actor: User,
    type: TeachType,
    doc: TeachDoc,
    parsed: ReturnType<typeof parseTeachBase>,
    access: ResolvedTeachAccess,
) {
    const {
        id, idText, contestDoc, rule, title, ownerUid, maintainerUids, stages, pids,
        config, durationMinutes, opened, limits, entry, participationMode, shared, copied,
        penaltySince, lockAt, examPaperQuotas,
    } = parsed;
    const docType = teachCollaborator.teachCollaboratorDocTypeFor(type);
    const [activeCollaborators, hasCollabRows] = await Promise.all([
        teachCollaborator.listActiveForContainer(domainId, docType, id),
        teachCollaborator.hasAnyRowForContainer(domainId, docType, id),
    ]);
    const displayCollaboratorUids = hasCollabRows
        ? activeCollaborators.map((row) => row.uid)
        : maintainerUids;
    const nameUids = [ownerUid, ...displayCollaboratorUids];
    if (shared) nameUids.push(shared.sharedBy);
    if (copied) nameUids.push(copied.ownerUid);
    const purpose = config?.purpose ?? rule;
    const hintDoc = purpose === 'homework' || purpose === 'exam' ? contestDoc : undefined;
    const [names, audience, problems] = await Promise.all([
        namesFor(domainId, nameUids),
        audienceFor(domainId, type, doc),
        paperProblems(domainId, type, config ? config.settings.codePolicy === 'acm' ? 'acm' : 'exam' : rule, idText, pids, contestDoc.score,
            actor._id, config && config.settings.codePolicy !== 'acm' ? contestDoc : undefined, hintDoc),
    ]);
    const rawAppendCount = (contestDoc as { midExamAppendCount?: unknown }).midExamAppendCount;
    const appendCount = typeof rawAppendCount === 'number' ? rawAppendCount : 0;
    if (config && appendCount > 0) {
        const setRound = require('../model/set-round') as typeof import('../model/set-round');
        const batches = (await setRound.listMidExamAppendBatches(domainId, id, { midExamAppendCount: appendCount }))
            .filter((batch) => setRound.isMidExamBatchCommittedToContest(batch, contestDoc));
        const orderByPid = new Map<number, number>();
        for (const batch of batches) {
            for (const pid of batch.pids) {
                if (!orderByPid.has(pid)) orderByPid.set(pid, batch.order);
            }
        }
        for (const row of problems) {
            const order = orderByPid.get(row.docId);
            if (order !== undefined) row.appendedBatchOrder = order;
        }
    }
    const links = linksFor(type, rule, idText, actor, access, participationMode, config ? { settings: config.settings, allowPrint: contestDoc.allowPrint === true } : null);
    const container: TeachContainerSummary = {
        type,
        id: idText,
        rule,
        title,
        status: opened.status,
        beginAt: opened.beginAt,
        endAt: opened.endAt,
        durationMinutes,
        penaltySince,
        lockAt,
        audience,
        owner: { uid: ownerUid, name: nameOf(names, ownerUid) },
        maintainers: displayCollaboratorUids.map((uid) => ({ uid, name: nameOf(names, uid) })),
        createdAt: id.getTimestamp().toISOString(),
        schoolShared: shared ? { sharedAt: shared.sharedAt.toISOString(), sharedByName: nameOf(names, shared.sharedBy) } : null,
        copiedFrom: copied
            ? { type: copied.type, id: copied.id.toHexString(), title: copied.title, ownerName: nameOf(names, copied.ownerUid) }
            : null,
        examPassScore: limits.examPassScore,
        examAttemptLimit: limits.examAttemptLimit,
        participationMode,
        vigilEnabled: entry.vigilEnabled,
        entryMode: entry.entryMode,
        links,
        setPublication: config?.publication ?? null,
        setPurpose: config?.purpose ?? null,
        setCodePolicy: config?.settings.codePolicy ?? null,
        setSummary: config ? summarizeSetSettings(config.settings) : null,
    };
    const paper: TeachPaper = {
        problems,
        stages,
        ...(hintDoc && config?.settings.codePolicy === 'acm' ? { hintRevision: config.revision } : {}),
        ...(type !== 'practice' && !config && access.canEditContent
            ? { legacyPaperVersion: legacyPaperVersion(contestDoc), legacyPaperPending: legacyPaperPending(contestDoc) }
            : {}),
        ...(config && config.settings.codePolicy !== 'acm' ? {
            revision: config.revision,
            target: contestDoc.setTargetScore ?? null,
            ...(config.settings.draw.pools ? { drawPools: config.settings.draw.pools } : {}),
            drawRounds: setDrawRounds(config.settings),
        } : {}),
        examPaperQuotas,
    };
    return { container, paper, links };
}

function readLegacyAssign(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
    }
    return out;
}

export async function buildTeachWorkbenchPayload(
    domainId: string,
    actor: User,
    type: TeachType,
    doc: TeachDoc,
    resolvedAccess?: ResolvedTeachAccess,
): Promise<TeachWorkbenchPayload> {
    const parsed = parseTeachBase(type, doc);
    const access = resolvedAccess ?? await resolveTeachCapabilities(domainId, actor, type, doc);
    const { container, paper, links } = await loadTeachBase(domainId, actor, type, doc, parsed, access);
    const summary = await statsFor(domainId, type, parsed, container.audience.boundStudentCount, access);
    const selfRow = parsed.ownerUid !== actor._id
        ? (access.collaborator ?? await teachCollaborator.getForUser(domainId, teachCollaborator.teachCollaboratorDocTypeFor(type), parsed.id, actor._id))
        : null;
    const payload: TeachWorkbenchPayload = {
        container,
        paper,
        ...summary,
        capabilities: {
            canDelete: access.canDelete,
            canShare: access.canShareSchool,
            canGrade: links.grading !== null,
            canManageTeamBatches: access.canOperateRuntime && canManageTeamBatches(actor),
            isSystemAdmin: actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
            canPin: type === 'practice' && access.canEditContent && actor.hasPerm(PERM.PERM_PIN_TRAINING),
            role: access.role === 'none' ? 'collaborator' : access.role,
            preset: access.preset,
            canViewGrades: access.canViewGrades,
            canViewRoster: access.canViewRoster,
            canViewCode: access.canViewCode,
            canExportAnswers: access.canExportAnswers,
            canExportStudentPapers: access.canExportStudentPapers,
            canVerify: access.canVerify,
            canRejudgeRecords: access.canRejudgeRecords,
            canOperateRuntime: access.canOperateRuntime,
            canManageExamAnswers: access.canManageExamAnswers,
            canAdjustClientPerformance: access.canAdjustClientPerformance,
            canApproveOpenException: access.canApproveOpenException,
            canEditContent: access.canEditContent,
            canManageCollaborators: access.canManageCollaborators,
            canTransferOwner: access.canTransferOwner,
            canGenerateCopyShareCode: access.canGenerateCopyShareCode,
            canGenerateCollabShareCode: access.canGenerateCollabShareCode,
            canSelfRevoke: selfRow !== null,
        },
        legacyAssign: type === 'practice' || !access.canEditContent ? [] : readLegacyAssign((doc as Tdoc).assign),
    };
    logger.info(
        'Teach workbench domain=%s uid=%d type=%s id=%s problems=%d participants=%s result=%s',
        domainId,
        actor._id,
        type,
        parsed.idText,
        paper.problems.length,
        summary.stats?.participantCount ?? 'unavailable',
        summary.stats ? 'ok' : 'invalid_status',
    );
    return payload;
}

export async function buildTeachComposePayload(domainId: string, actor: User, type: TeachType, doc: TeachDoc): Promise<TeachComposePayload> {
    const parsed = parseTeachBase(type, doc);
    const access = await resolveTeachCapabilities(domainId, actor, type, doc);
    const needExamStarted = parsed.config !== null || type === 'exam';
    const [{ container, paper }, options, examStartedCount, midExamAppend] = await Promise.all([
        loadTeachBase(domainId, actor, type, doc, parsed, access),
        listKnowledgeMindmapOptions({ actor }),
        needExamStarted ? countStartedParticipants(domainId, parsed.id, parsed.config !== null) : Promise.resolve(0),
        type !== 'practice' && parsed.config !== null
            ? (require('./set-paper-edit') as typeof import('./set-paper-edit')).readMidExamAppendContext(domainId, parsed.id, doc as Tdoc)
            : Promise.resolve(null),
    ]);
    return {
        container,
        paper,
        examStartedCount,
        ...(midExamAppend ? { midExamAppend } : {}),
        knowledgeOptions: options.map((option) => ({ id: option.id, mapId: option.mapId, label: option.label })),
        canCreateObjective: problem.canCreateAllProblemKinds(actor),
    };
}
