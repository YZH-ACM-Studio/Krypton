import { LRUCache } from 'lru-cache';
import { ObjectId, type Collection } from 'mongodb';
import { roundPersonalEnd, type SetProblemFact } from '@hydrooj/common';
import { rankingDay } from '@hydrooj/common/activity-ranking';
import { STATUS } from '@hydrooj/common/status';
import { Logger } from '@hydrooj/utils';
import type { Tdoc, TrainingDoc } from '../interface';
import { publicFirstSolves } from '../lib/activity-ranking';
import { SUPERADMIN_UID } from '../lib/admin-account';
import { allowsPostContestView } from '../lib/contest-correction';
import { effectiveLockoutWindow } from '../lib/contest-lockout';
import { courseVisibleTo } from '../lib/course-visibility';
import { parseProblemConfigObject } from '../lib/problem-config';
import { problemSetAudienceOf } from '../lib/problem-set-audience';
import { setProblemFact } from '../lib/set-problem-fact';
import { storedSetConfigOrNull } from '../lib/set-publication';
import { getSetResultVisibility } from '../lib/set-result-visibility';
import { isCourseKind, isProblemSetKind } from '../lib/training-kind';
import db from '../service/db';
import { RULES } from './contest';
import { TYPE_CONTEST, TYPE_PROBLEM, TYPE_TRAINING } from './document';
import record from './record';
import type { RoundDoc } from './set-round';

const logger = new Logger('activity-ranking');
const codeKinds = ['programming', 'function', 'program_fill'];
const noGroups = new Set<string>();

interface Origin {
    uid: number;
    pid: number;
    contest?: ObjectId;
    round?: ObjectId;
    practice?: ObjectId;
    practiceScopes?: { containerId: ObjectId; scopeId: number }[];
}

interface Candidate extends Origin { at: Date; savedAnswer?: boolean }
type Paper = Pick<RoundDoc, '_id' | 'tid' | 'participantKey' | 'startedAt' | 'closedAt'>;
interface RankingProblem {
    docId: number;
    hidden?: boolean;
    archivedAt?: Date;
    problemKind?: string;
    config?: unknown;
    fact?: SetProblemFact;
}

function feedbackFact(problem: RankingProblem) {
    return problem.fact ??= setProblemFact({ problemKind: problem.problemKind,
        config: problem.problemKind === 'program_fill' ? parseProblemConfigObject(problem) : undefined });
}

/** Keep the first AC per source so an ineligible earlier submission cannot mask a qualifying one. */
export async function firstAcceptedCandidates(domainId: string, records: Pick<Collection, 'aggregate'>, operations: Pick<Collection, 'aggregate'>, sentinels: ObjectId[]) {
    const [judged, saved] = await Promise.all([
        records.aggregate<Candidate>([
            { $match: { domainId, status: STATUS.STATUS_ACCEPTED, uid: { $gt: SUPERADMIN_UID }, contest: { $nin: sentinels },
                virtualAttemptId: null, sourceContestId: null, contestTeamId: null, hackTarget: null,
                $or: [{ practiceContext: { $exists: false } },
                    { 'practiceContext.mode': 'student', 'practiceContext.containerId': { $type: 'objectId' } }] } },
            { $group: { _id: { uid: '$uid', pid: '$pid', contest: '$contest', round: '$setRoundId',
                practice: '$practiceContext.containerId', practiceScopes: { $map: { input: '$practiceContext.targets', as: 'target',
                    in: { containerId: '$$target.containerId', scopeId: '$$target.scopeId' } } } },
                at: { $min: { $ifNull: ['$setAcceptedAt', { $toDate: '$_id' }] } } } },
            { $replaceWith: { $mergeObjects: ['$_id', { at: '$at' }] } },
        ], { allowDiskUse: true }).toArray(),
        // Text-mode program fill has an official save history. Imported entries with a rid follow the rejudgeable Record above.
        operations.aggregate<Candidate>([
            { $match: { domainId, kind: 'program_fill', state: 'complete', uid: { $gt: SUPERADMIN_UID }, contestTeamId: null } },
            { $project: { uid: 1, tid: 1, roundId: 1, 'planned.changed.pid': 1, 'planned.changed.rid': 1,
                'planned.changed.status': 1, 'planned.changed.acceptedAt': 1 } },
            { $unwind: '$planned.changed' },
            { $match: { 'planned.changed.status': STATUS.STATUS_ACCEPTED, 'planned.changed.rid': null } },
            { $group: { _id: { uid: '$uid', pid: '$planned.changed.pid', contest: '$tid', round: '$roundId' },
                at: { $min: '$planned.changed.acceptedAt' } } },
            { $replaceWith: { $mergeObjects: ['$_id', { at: '$at', savedAnswer: true }] } },
        ], { allowDiskUse: true }).toArray(),
    ]);
    return [...judged, ...saved];
}

async function loadCandidates(domainId: string) {
    const updatedAt = new Date();
    const items = await firstAcceptedCandidates(domainId, record.coll, db.collection('contest.answerOperations'),
        [record.RECORD_PRETEST, record.RECORD_GENERATE, record.RECORD_VERIFY]);
    logger.info('Activity ranking domain=%s sources=%d durationMs=%d', domainId, items.length, Date.now() - +updatedAt);
    return { items, updatedAt };
}

// Only candidate facts are cached. Publication, membership and access restrictions are read on every request.
const cache = new LRUCache<string, ReturnType<typeof loadCandidates>>({ max: 12, ttl: 55_000 });

function candidates(domainId: string) {
    const existing = cache.get(domainId);
    if (existing) return existing;
    const pending = loadCandidates(domainId);
    cache.set(domainId, pending);
    pending.catch(() => { if (cache.peek(domainId) === pending) cache.delete(domainId); });
    return pending;
}

function rankingSet(tdoc: Tdoc, now: Date) {
    const config = storedSetConfigOrNull(tdoc);
    if (tdoc.participationMode === 'team' || !(tdoc.beginAt instanceof Date) || !(tdoc.endAt instanceof Date)
        || now < tdoc.beginAt || (config && config.publication !== 'published')) return null;
    if ((config?.purpose ?? tdoc.rule) === 'homework') {
        return { source: 'homework' as const, tdoc, pids: new Set(tdoc.pids) };
    }
    if (tdoc.hidden || tdoc._code || tdoc.assign?.length || (tdoc.participantScopeMode && tdoc.participantScopeMode !== 'none')
        || (now >= tdoc.endAt && !allowsPostContestView(tdoc))) return null;
    const lockout = effectiveLockoutWindow(tdoc);
    if (lockout && now < lockout.blockEnd) return null;
    let savedAnswersVisible: boolean;
    if (!config) {
        const rule = RULES[tdoc.rule];
        if (!rule) throw new TypeError('activity_ranking_unknown_contest_rule');
        savedAnswersVisible = rule.showScoreboard(tdoc, now);
        if (!savedAnswersVisible && !rule.showRecord(tdoc, now)) return null;
    } else {
        const { settings } = config;
        const policy = settings.authorization;
        const permissions = policy ? [policy.defaults, ...policy.groups] : [];
        if (policy) {
            // A matching group's permissions replace the defaults, including when the group is more restricted.
            if (!permissions.every((p) => p.problems !== 'hidden' && p.records !== 'self'
                && (now < tdoc.endAt || p.afterEnd))) return null;
        } else if (settings.scoreboard === 'off' || now < tdoc.endAt || (tdoc.lockAt && !tdoc.unlocked && now >= tdoc.lockAt)) return null;
        // A text answer without a Record has no public submission-list entry. Its result must also be open on the set's board.
        savedAnswersVisible = permissions.every((p) => p.scoreboard) && (settings.scoreboard === 'live'
            || (settings.scoreboard === 'after_end' && now >= tdoc.endAt) || (settings.scoreboard === 'during_only' && now < tdoc.endAt));
    }
    return { source: 'public' as const, tdoc, settings: config?.settings, pids: new Set(tdoc.pids), savedAnswersVisible };
}

interface IndexedPractice {
    publicRoot: boolean;
    stageOpen: Map<number, boolean>;
}

function indexPractice(doc: TrainingDoc): IndexedPractice {
    const publicRoot = !doc.hidden && (
        isCourseKind(doc.kind)
            ? courseVisibleTo(doc, noGroups, false)
            : isProblemSetKind(doc.kind) && problemSetAudienceOf(doc).public
    );
    const stageOpen = new Map<number, boolean>();
    if (publicRoot && doc.dag) {
        for (const node of doc.dag) {
            if (!stageOpen.has(node._id)) stageOpen.set(node._id, !node.requireNids?.length);
        }
    }
    return { publicRoot, stageOpen };
}

function isPublicPractice(indexed: IndexedPractice | undefined, scopeId?: number): boolean {
    if (!indexed?.publicRoot) return false;
    if (scopeId === undefined) return true;
    return indexed.stageOpen.get(scopeId) === true;
}

export const ROUND_QUERY_CHUNK_SIZE = 2000;

const contestFields = { docId: 1, rule: 1, setConfig: 1, setPoints: 1, pids: 1, beginAt: 1, endAt: 1, hidden: 1,
    assign: 1, participantScopeMode: 1, _code: 1, participationMode: 1, lockAt: 1, unlocked: 1, examShowVerdict: 1,
    keepScoreboardHidden: 1, entryMode: 1, clientLoginBlockBeforeMinutes: 1, clientLoginBlockAfterMinutes: 1, allowPostContestView: 1 };

export async function resolvePublicActivity(domainId: string, items: Candidate[], now: Date, documents: Collection, rounds: Collection) {
    if (!items.length) return new Map<number, Map<number, number>>();
    const pidSet = new Set<number>();
    const contestMap = new Map<string, ObjectId>();
    const practiceMap = new Map<string, ObjectId>();
    for (const item of items) {
        pidSet.add(item.pid);
        if (item.contest) contestMap.set(item.contest.toHexString(), item.contest);
        if (item.practice) {
            practiceMap.set(item.practice.toHexString(), item.practice);
            if (item.practiceScopes) {
                for (const scope of item.practiceScopes) {
                    if (scope.containerId) practiceMap.set(scope.containerId.toHexString(), scope.containerId);
                }
            }
        }
    }
    const pids = [...pidSet];
    const contests = [...contestMap.values()];
    const practices = [...practiceMap.values()];
    const [problems, sets, practiceDocs, courseExamDocs] = await Promise.all([
        documents.aggregate<RankingProblem>([
            { $match: { domainId, docType: TYPE_PROBLEM, docId: { $in: pids }, 'aclMutationLocks.0': { $exists: false },
                $or: [{ problemKind: { $in: codeKinds } }, { problemKind: { $exists: false } }] } },
            { $project: { docId: 1, hidden: 1, archivedAt: 1, problemKind: 1, config: { $cond: [{ $eq: ['$problemKind', 'program_fill'] }, '$config', '$$REMOVE'] } } },
        ]).toArray(),
        contests.length ? documents.find({ domainId, docType: TYPE_CONTEST, docId: { $in: contests } }).project<Tdoc>(contestFields).toArray() : [],
        practices.length ? documents.find({ domainId, docType: TYPE_TRAINING, docId: { $in: practices } }).project<TrainingDoc>({
            docId: 1, kind: 1, courseHidden: 1, courseGroupIds: 1, problemSetAudience: 1, hidden: 1,
            'dag._id': 1, 'dag.requireNids': 1,
        }).toArray() : new Array<TrainingDoc>(),
        contests.length ? documents.find({
            domainId,
            docType: TYPE_TRAINING,
            kind: 'course',
            'courseExam.contestId': { $exists: true, $in: contests },
        }).project<{ courseExam?: { contestId: ObjectId } }>({
            'courseExam.contestId': 1,
        }).toArray() : new Array<{ courseExam?: { contestId: ObjectId } }>(),
    ]);
    const problemById = new Map(problems.map((p) => [p.docId, p]));
    const practiceById = new Map<string, IndexedPractice>();
    for (const doc of practiceDocs) practiceById.set(String(doc.docId), indexPractice(doc));
    const courseExams = new Set<string>();
    for (const doc of courseExamDocs) {
        if (doc.courseExam?.contestId) courseExams.add(String(doc.courseExam.contestId));
    }
    const setById = new Map<string, ReturnType<typeof rankingSet>>();
    for (const tdoc of sets) {
        const key = String(tdoc.docId);
        if (!courseExams.has(key)) setById.set(key, rankingSet(tdoc, now));
    }
    const qualified: Array<{ uid: number; pid: number; day: number }> = [];
    const pendingRoundItems: Array<{ item: Candidate; set: NonNullable<ReturnType<typeof rankingSet>>; problem: RankingProblem }> = [];
    const neededRoundMap = new Map<string, ObjectId>();
    for (const item of items) {
        const set = item.contest ? setById.get(item.contest.toHexString()) : undefined;
        const problem = problemById.get(item.pid);
        if (!problem || (set?.source !== 'homework' && (problem.hidden === true || problem.archivedAt != null))) continue;
        if (!(item.at instanceof Date) || !Number.isFinite(+item.at)) throw new Error(`activity_ranking_invalid_submit_time: ${domainId}/${item.uid}/${item.pid}`);
        if (item.at > now) continue;
        if (item.practice) {
            if (!isPublicPractice(practiceById.get(item.practice.toHexString()))
                || !item.practiceScopes?.length
                || !item.practiceScopes.every((s) => Boolean(s.containerId)
                    && isPublicPractice(practiceById.get(s.containerId.toHexString()), s.scopeId))) continue;
        }
        if (item.contest) {
            if (!set || !set.pids.has(item.pid) || set.tdoc.setPoints?.[item.pid]?.excluded) continue;
            if (item.savedAnswer && (!item.round || problem.problemKind !== 'program_fill' || feedbackFact(problem).judged)) continue;
            if (set.source === 'public') {
                const { tdoc } = set;
                if (item.savedAnswer && !set.savedAnswersVisible) continue;
                if (tdoc.lockAt && !tdoc.unlocked && now >= tdoc.lockAt && item.at >= tdoc.lockAt) continue;
            }
            if (item.round) {
                pendingRoundItems.push({ item, set, problem });
                neededRoundMap.set(item.round.toHexString(), item.round);
                continue;
            }
            if (set.source === 'public' && set.settings) {
                if (!getSetResultVisibility(set.settings, feedbackFact(problem), { endAt: set.tdoc.endAt, roundClosedAt: null, now }).verdict) continue;
            }
        } else if (item.round) continue;
        qualified.push({ uid: item.uid, pid: item.pid, day: rankingDay(item.at) });
    }
    if (pendingRoundItems.length) {
        const neededRoundIds = [...neededRoundMap.values()];
        const paperById = new Map<string, Paper>();
        for (let offset = 0; offset < neededRoundIds.length; offset += ROUND_QUERY_CHUNK_SIZE) {
            const chunk = neededRoundIds.slice(offset, offset + ROUND_QUERY_CHUNK_SIZE);
            const papers = await rounds.find({ domainId, _id: { $in: chunk } })
                .project<Paper>({ tid: 1, participantKey: 1, startedAt: 1, closedAt: 1 }).toArray();
            for (const paper of papers) paperById.set(String(paper._id), paper);
        }
        for (const { item, set, problem } of pendingRoundItems) {
            const paper = paperById.get(item.round!.toHexString());
            if (!paper || !paper.tid.equals(item.contest!) || paper.participantKey !== `u:${item.uid}`) continue;
            if (set.source === 'public' && set.settings) {
                const { tdoc, settings } = set;
                const deadline = !paper.closedAt ? roundPersonalEnd(settings, tdoc.endAt, paper.startedAt) : null;
                const closedAt = paper.closedAt ?? (deadline && deadline <= now ? deadline : null);
                if (!getSetResultVisibility(settings, feedbackFact(problem), { endAt: tdoc.endAt, roundClosedAt: closedAt, now }).verdict) continue;
            }
            qualified.push({ uid: item.uid, pid: item.pid, day: rankingDay(item.at) });
        }
    }
    return publicFirstSolves(qualified);
}

export async function readPublicActivity(domainId: string) {
    const [{ items, updatedAt }, virtualUids] = await Promise.all([
        candidates(domainId),
        typeof (global as any).Hydro?.model?.virtualAccount?.listVirtualAccountUids === 'function'
            ? (global as any).Hydro.model.virtualAccount.listVirtualAccountUids()
            : Promise.resolve([]),
    ]);
    const users = await resolvePublicActivity(domainId, items, new Date(), db.collection('document'), db.collection('contest.rounds'));
    if (Array.isArray(virtualUids)) {
        for (const uid of virtualUids) users.delete(uid);
    }
    return { users, updatedAt };
}
