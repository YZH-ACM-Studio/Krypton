import { ObjectId } from 'mongodb';
import {
    issuedPaperMaximum,
    judgePointMaximum,
    paperProblemMaximum,
    readStoredSetConfig,
    selectRound,
    STATUS,
    type PortraitCandidateSource,
    type PortraitSourceItem,
    type PortraitSourcePurpose,
    type StoredRound,
} from '@hydrooj/common';
import { ContestNotFoundError, localizedErrorText, PermissionError, ValidationError } from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { loadTeacherContainerScope, teacherSeesContest } from '../lib/container-visibility';
import type {
    PortraitEngineSourceInput,
    PortraitPracticeSubmission,
    PortraitRawSubmission,
} from '../lib/course-portrait-engine';
import { uniqueBoundUserIds } from '../lib/practice-roster';
import { setProblemFact } from '../lib/set-problem-fact';
import { canManageTeachContainer, type TeachActor } from '../lib/teach-permissions';
import { PERM, PRIV } from './builtin';
import * as contest from './contest';
import * as document from './document';
import problem from './problem';
import record from './record';
import db from '../service/db';
import { studentDirectory, StudentDirectoryUnavailableError } from '../service/student-directory';
import user from './user';

export interface StudentIdentityView {
    uid: number;
    studentId: string;
    realName: string;
    uname: string;
}

export async function loadStudentIdentitiesByUids(
    domainId: string,
    uids: readonly number[],
): Promise<Map<number, StudentIdentityView>> {
    const uniqueUids = [...new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0))];
    const identitiesByUid = new Map<number, StudentIdentityView>();
    if (uniqueUids.length === 0) return identitiesByUid;

    const studentMetaMap = new Map<number, { studentId: string; realName: string }>();
    try {
        const found = await studentDirectory().findStudentsByUserIds(domainId, uniqueUids);
        for (const [uidStr, st] of Object.entries(found)) {
            const uid = Number(uidStr);
            if (Number.isSafeInteger(uid)) {
                studentMetaMap.set(uid, {
                    studentId: st.studentId || '',
                    realName: st.realName || '',
                });
            }
        }
    } catch (error) {
        if (!(error instanceof StudentDirectoryUnavailableError)) throw error;
    }

    const udict = await user.getListForRender(domainId, uniqueUids, false);
    for (const uid of uniqueUids) {
        const meta = studentMetaMap.get(uid);
        identitiesByUid.set(uid, {
            uid,
            studentId: meta?.studentId ?? '',
            realName: meta?.realName ?? '',
            uname: udict[uid]?.uname || `UID ${uid}`,
        });
    }
    return identitiesByUid;
}

export interface CollectedCoursePortraitData {
    rosterSource: 'course_groups' | 'source_participants';
    rosterUids: number[];
    identitiesByUid: Map<number, StudentIdentityView>;
    engineSources: PortraitEngineSourceInput[];
    practiceRecords: PortraitPracticeSubmission[];
    invalidSourceTids: string[];
}

interface StoredRoundLite extends StoredRound {
    _id: ObjectId;
    domainId: string;
    tid: ObjectId;
    participantKey: string;
    legacy?: { scoreLocked?: boolean };
}

interface StoredAnswerLite {
    roundId: ObjectId;
    pid: number;
    acceptedAt?: Date;
    submittedAt?: Date;
    updatedAt?: Date;
    status?: number;
    rawScore?: number;
}

function sourcePurposeOf(cdoc: Tdoc): PortraitSourcePurpose {
    if (cdoc.setConfig !== undefined) {
        const cfg = readStoredSetConfig(cdoc);
        if (cfg.purpose === 'homework') return 'homework';
        if (cfg.purpose === 'exam') return 'exam';
        return 'contest';
    }
    if (cdoc.rule === 'homework') return 'homework';
    if (cdoc.rule === 'exam') return 'exam';
    return 'contest';
}

function teachTypeForDoc(cdoc: Tdoc): 'homework' | 'exam' | 'acm' {
    const purpose = sourcePurposeOf(cdoc);
    if (purpose === 'homework') return 'homework';
    if (purpose === 'exam') return 'exam';
    return 'acm';
}

function isSourcePublished(cdoc: Tdoc): boolean {
    if (cdoc.setConfig !== undefined) {
        try {
            return readStoredSetConfig(cdoc).publication === 'published';
        } catch {
            return false;
        }
    }
    return true;
}

export function collectCourseDagTids(course: TrainingDoc): Set<string> {
    const set = new Set<string>();
    for (const chapter of course.dag || []) {
        for (const tid of chapter.tids || []) {
            if (tid instanceof ObjectId) set.add(tid.toHexString());
            else if (typeof tid === 'string' && ObjectId.isValid(tid)) set.add(new ObjectId(tid).toHexString());
        }
    }
    if (course.courseExam?.contestId instanceof ObjectId) {
        set.add(course.courseExam.contestId.toHexString());
    }
    return set;
}

export async function canActorUsePortraitSource(
    domainId: string,
    actor: TeachActor,
    course: TrainingDoc,
    cdoc: Tdoc,
    cachedScope?: Awaited<ReturnType<typeof loadTeacherContainerScope>>,
): Promise<boolean> {
    if (String(cdoc.domainId) !== domainId) return false;
    if (!isSourcePublished(cdoc)) return false;
    const teachType = teachTypeForDoc(cdoc);
    if (canManageTeachContainer(actor, teachType, cdoc)) return true;
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (teachType === 'homework' && actor.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK)) return true;
    if (teachType !== 'homework' && actor.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST)) return true;

    // Also allow homework/exam referenced in this course or another course managed by actor
    const dagSet = collectCourseDagTids(course);
    if ((cdoc.rule === 'homework' || cdoc.rule === 'exam') && dagSet.has(cdoc.docId.toHexString())) {
        return true;
    }
    const scope = cachedScope ?? (await loadTeacherContainerScope(domainId, actor._id));
    return teacherSeesContest(scope, cdoc);
}

export async function assertAuthorizedPortraitSources(
    domainId: string,
    actor: TeachActor,
    course: TrainingDoc,
    sources: readonly PortraitSourceItem[],
): Promise<Tdoc[]> {
    if (sources.length === 0) return [];
    const scope = await loadTeacherContainerScope(domainId, actor._id);
    const docs: Tdoc[] = [];
    for (const item of sources) {
        const oid = new ObjectId(item.tid);
        let cdoc: Tdoc | null = null;
        try {
            cdoc = await contest.get(domainId, oid);
        } catch (error) {
            if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
                cdoc = null;
            } else {
                throw error;
            }
        }
        if (!cdoc || String(cdoc.domainId) !== domainId) {
            throw new ValidationError('sources', null, localizedErrorText`所选作业不存在或不属于当前域：${item.tid}`);
        }
        if (!isSourcePublished(cdoc)) {
            throw new ValidationError('sources', null, localizedErrorText`未发布的草稿题目集不能纳入画像：${cdoc.title}`);
        }
        const allowed = await canActorUsePortraitSource(domainId, actor, course, cdoc, scope);
        if (!allowed) {
            throw new PermissionError(PERM.PERM_EDIT_HOMEWORK);
        }
        docs.push(cdoc);
    }
    return docs;
}

async function detectSourcesWithSubmissions(
    domainId: string,
    oids: readonly ObjectId[],
): Promise<Set<string>> {
    const active = new Set<string>();
    if (oids.length === 0) return active;

    const [recordGroups, roundGroups, statusGroups] = await Promise.all([
        record.coll
            .aggregate<{ _id: ObjectId }>([
                {
                    $match: {
                        domainId,
                        contest: { $in: [...oids] },
                        status: { $ne: STATUS.STATUS_CANCELED },
                        setPractice: { $exists: false },
                        setPracticePretest: { $exists: false },
                        virtualAttemptId: { $exists: false },
                        hackTarget: { $exists: false },
                        input: { $exists: false },
                    },
                },
                { $group: { _id: '$contest' } },
            ])
            .toArray(),
        db
            .collection('contest.rounds')
            .aggregate<{ _id: ObjectId }>([
                { $match: { domainId, tid: { $in: [...oids] } } },
                { $group: { _id: '$tid' } },
            ])
            .toArray(),
        db
            .collection('document.status')
            .aggregate<{ _id: ObjectId }>([
                { $match: { domainId, docType: document.TYPE_CONTEST, docId: { $in: [...oids] }, attend: 1 } },
                { $group: { _id: '$docId' } },
            ])
            .toArray(),
    ]);

    for (const row of recordGroups) {
        if (row._id instanceof ObjectId) active.add(row._id.toHexString());
    }
    for (const row of roundGroups) {
        if (row._id instanceof ObjectId) active.add(row._id.toHexString());
    }
    for (const row of statusGroups) {
        if (row._id instanceof ObjectId) active.add(row._id.toHexString());
    }
    return active;
}

export async function listCandidatePortraitSources(
    domainId: string,
    actor: TeachActor,
    course: TrainingDoc,
    now = new Date(),
): Promise<PortraitCandidateSource[]> {
    const dagSet = collectCourseDagTids(course);
    const scope = await loadTeacherContainerScope(domainId, actor._id);
    const seesAllHomework = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || actor.hasPerm(PERM.PERM_EDIT_HOMEWORK)
        || actor.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK);
    const seesAllContest = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || actor.hasPerm(PERM.PERM_EDIT_CONTEST)
        || actor.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST);

    let rawCandidates: Tdoc[];
    if (seesAllHomework && seesAllContest) {
        rawCandidates = await contest.getMulti(domainId, {}).sort({ beginAt: -1 }).limit(200).toArray();
    } else {
        const refOids = [...new Set([...dagSet, ...scope.courseContestIds])]
            .filter((hex) => ObjectId.isValid(hex))
            .map((hex) => new ObjectId(hex));
        const orClauses: Record<string, unknown>[] = [
            { owner: actor._id },
            { maintainer: actor._id },
        ];
        if (seesAllHomework) orClauses.push({ rule: 'homework' });
        if (seesAllContest) orClauses.push({ rule: { $ne: 'homework' } });
        if (refOids.length > 0) orClauses.push({ docId: { $in: refOids } });
        rawCandidates = await contest.getMulti(domainId, { $or: orClauses }).sort({ beginAt: -1 }).limit(200).toArray();
    }

    const authorized: Tdoc[] = [];
    for (const cdoc of rawCandidates) {
        if (!isSourcePublished(cdoc)) continue;
        if (await canActorUsePortraitSource(domainId, actor, course, cdoc, scope)) {
            authorized.push(cdoc);
        }
    }

    const hasSubSet = await detectSourcesWithSubmissions(
        domainId,
        authorized.map((c) => c.docId),
    );

    const nowMs = now.getTime();
    const mapped: PortraitCandidateSource[] = authorized.map((cdoc) => {
        const hex = cdoc.docId.toHexString();
        const endMs = cdoc.endAt instanceof Date ? cdoc.endAt.getTime() : 0;
        return {
            tid: hex,
            title: String(cdoc.title || hex),
            purpose: sourcePurposeOf(cdoc),
            beginAt: cdoc.beginAt instanceof Date ? cdoc.beginAt.toISOString() : new Date(0).toISOString(),
            endAt: cdoc.endAt instanceof Date ? cdoc.endAt.toISOString() : new Date(0).toISOString(),
            closed: nowMs >= endMs,
            problemCount: Array.isArray(cdoc.pids) ? cdoc.pids.length : 0,
            inCourseDag: dagSet.has(hex),
            hasSubmissions: hasSubSet.has(hex),
        };
    });

    mapped.sort((a, b) => {
        if (a.inCourseDag !== b.inCourseDag) return a.inCourseDag ? -1 : 1;
        return b.beginAt.localeCompare(a.beginAt);
    });
    return mapped;
}

async function loadRawMaxByPid(domainId: string, pids: readonly number[]): Promise<Map<number, number>> {
    const uniquePids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
    const map = new Map<number, number>();
    if (uniquePids.length === 0 || typeof problem.getList !== 'function') return map;

    const docs = await problem.getList(domainId, uniquePids, true, true, ['docId', 'config', 'problemKind'], true);
    for (const pid of uniquePids) {
        const doc = docs[pid];
        if (!doc) continue;
        try {
            const fact = setProblemFact(doc);
            const rawMax = judgePointMaximum(fact.kind, doc.config);
            if (Number.isFinite(rawMax) && rawMax > 0) map.set(pid, rawMax);
        } catch {
            // Fall back to default 100 per problem when problem metadata is incomplete
        }
    }
    return map;
}

function legacyMaxScore(cdoc: Tdoc, rawMaxByPid: ReadonlyMap<number, number>): number {
    const pids = Array.isArray(cdoc.pids) ? cdoc.pids : [];
    if (cdoc.rule === 'acm') return Math.max(1, pids.length);
    if (pids.length === 0) return 100;
    let total = 0;
    for (const pid of pids) {
        const raw = rawMaxByPid.get(pid) ?? 100;
        total += paperProblemMaximum({ score: cdoc.score }, pid, raw);
    }
    return Math.max(1, total);
}

function setConfigMaxScore(cdoc: Tdoc, round: StoredRoundLite, rawMaxByPid: ReadonlyMap<number, number>): number {
    try {
        const maxPts = issuedPaperMaximum(cdoc, round, (pid) => rawMaxByPid.get(pid) ?? 100);
        if (Number.isFinite(maxPts) && maxPts > 0) return maxPts;
    } catch {
        // Fallback if rawMax lookup unavailable
    }
    if (typeof round.maxPoints === 'number' && round.maxPoints > 0) return round.maxPoints;
    const pids = Array.isArray(round.paperPids) && round.paperPids.length > 0 ? round.paperPids : (cdoc.pids || []);
    return Math.max(1, pids.reduce((sum, pid) => sum + (rawMaxByPid.get(pid) ?? 100), 0));
}

export async function collectCoursePortraitData(params: {
    domainId: string;
    course: TrainingDoc;
    sources: readonly PortraitSourceItem[];
    now: Date;
}): Promise<CollectedCoursePortraitData> {
    const { domainId, course, sources, now } = params;
    const validDocs: Array<{ item: PortraitSourceItem; cdoc: Tdoc }> = [];
    const invalidSourceTids: string[] = [];

    for (const item of sources) {
        if (!ObjectId.isValid(item.tid)) {
            invalidSourceTids.push(item.tid);
            continue;
        }
        const oid = new ObjectId(item.tid);
        let cdoc: Tdoc | null = null;
        try {
            cdoc = await contest.get(domainId, oid);
        } catch (error) {
            if (error instanceof ContestNotFoundError || (error instanceof Error && error.name === 'ContestNotFoundError')) {
                cdoc = null;
            } else {
                throw error;
            }
        }
        if (!cdoc || String(cdoc.domainId) !== domainId || !isSourcePublished(cdoc)) {
            invalidSourceTids.push(item.tid);
            continue;
        }
        validDocs.push({ item, cdoc });
    }

    const courseGroups = (course.courseGroupIds || []).map((g) => (g instanceof ObjectId ? g : new ObjectId(String(g))));
    let rosterSource: 'course_groups' | 'source_participants';
    let rosterUids: number[] = [];
    const studentMetaMap = new Map<number, { studentId: string; realName: string }>();

    if (courseGroups.length > 0) {
        rosterSource = 'course_groups';
        const boundStudents = await studentDirectory().findBoundStudentsByGroupIds(domainId, courseGroups);
        rosterUids = uniqueBoundUserIds(boundStudents).filter((uid) => uid > 2);
        for (const st of boundStudents) {
            if (typeof st.boundUserId === 'number' && st.boundUserId > 2 && !studentMetaMap.has(st.boundUserId)) {
                studentMetaMap.set(st.boundUserId, {
                    studentId: st.studentId || '',
                    realName: st.realName || '',
                });
            }
        }
    } else {
        rosterSource = 'source_participants';
        const validOids = validDocs.map((v) => v.cdoc.docId);
        const excludedStaff = new Set<number>([0, 1, 2, course.owner, ...(course.maintainer || [])]);
        const uidSet = new Set<number>();

        if (validOids.length > 0) {
            const [recGroups, roundGroups, statusGroups] = await Promise.all([
                record.coll
                    .aggregate<{ _id: number }>([
                        {
                            $match: {
                                domainId,
                                contest: { $in: validOids },
                                status: { $ne: STATUS.STATUS_CANCELED },
                                setPractice: { $exists: false },
                                setPracticePretest: { $exists: false },
                                virtualAttemptId: { $exists: false },
                                hackTarget: { $exists: false },
                                input: { $exists: false },
                            },
                        },
                        { $group: { _id: '$uid' } },
                    ])
                    .toArray(),
                db
                    .collection('contest.rounds')
                    .aggregate<{ _id: string }>([
                        { $match: { domainId, tid: { $in: validOids } } },
                        { $group: { _id: '$participantKey' } },
                    ])
                    .toArray(),
                db
                    .collection('document.status')
                    .aggregate<{ _id: number }>([
                        { $match: { domainId, docType: document.TYPE_CONTEST, docId: { $in: validOids }, attend: 1 } },
                        { $group: { _id: '$uid' } },
                    ])
                    .toArray(),
            ]);

            for (const r of recGroups) {
                if (typeof r._id === 'number' && Number.isSafeInteger(r._id) && !excludedStaff.has(r._id)) {
                    uidSet.add(r._id);
                }
            }
            for (const r of roundGroups) {
                if (typeof r._id === 'string' && r._id.startsWith('u:')) {
                    const parsed = Number(r._id.slice(2));
                    if (Number.isSafeInteger(parsed) && !excludedStaff.has(parsed)) uidSet.add(parsed);
                }
            }
            for (const r of statusGroups) {
                if (typeof r._id === 'number' && Number.isSafeInteger(r._id) && !excludedStaff.has(r._id)) {
                    uidSet.add(r._id);
                }
            }
        }

        rosterUids = [...uidSet].sort((a, b) => a - b);
        if (rosterUids.length > 0) {
            try {
                const found = await studentDirectory().findStudentsByUserIds(domainId, rosterUids);
                for (const [uidStr, st] of Object.entries(found)) {
                    const uid = Number(uidStr);
                    if (Number.isSafeInteger(uid)) {
                        studentMetaMap.set(uid, {
                            studentId: st.studentId || '',
                            realName: st.realName || '',
                        });
                    }
                }
            } catch (error) {
                if (!(error instanceof StudentDirectoryUnavailableError)) throw error;
            }
        }
    }

    const udict = rosterUids.length > 0 ? await user.getListForRender(domainId, rosterUids, false) : {};
    const identitiesByUid = new Map<number, StudentIdentityView>();
    for (const uid of rosterUids) {
        const meta = studentMetaMap.get(uid);
        identitiesByUid.set(uid, {
            uid,
            studentId: meta?.studentId ?? '',
            realName: meta?.realName ?? '',
            uname: udict[uid]?.uname || `UID ${uid}`,
        });
    }

    if (validDocs.length === 0 || rosterUids.length === 0) {
        return {
            rosterSource,
            rosterUids,
            identitiesByUid,
            engineSources: validDocs.map(({ item, cdoc }) => ({
                tid: cdoc.docId.toHexString(),
                optional: item.optional,
                purpose: sourcePurposeOf(cdoc),
                beginAt: cdoc.beginAt,
                endAt: cdoc.endAt,
                pids: cdoc.pids || [],
                submissions: [],
                scoresByUid: new Map(),
                participatedUids: new Set(),
            })),
            practiceRecords: [],
            invalidSourceTids,
        };
    }

    const validOids = validDocs.map((v) => v.cdoc.docId);
    const participantKeys = rosterUids.map((uid) => `u:${uid}`);

    // Load formal code/legacy records (projecting code ONLY to measure length in memory, never stored)
    const rawRecords = await record.coll
        .find(
            {
                domainId,
                contest: { $in: validOids },
                uid: { $in: rosterUids },
                status: { $ne: STATUS.STATUS_CANCELED },
                setPractice: { $exists: false },
                setPracticePretest: { $exists: false },
                virtualAttemptId: { $exists: false },
                hackTarget: { $exists: false },
                input: { $exists: false },
                setAnswerVersion: { $exists: false },
            },
            {
                projection: {
                    _id: 1,
                    contest: 1,
                    uid: 1,
                    pid: 1,
                    lang: 1,
                    status: 1,
                    score: 1,
                    setAcceptedAt: 1,
                    code: 1,
                },
            },
        )
        .toArray();

    const subsByTid = new Map<string, PortraitRawSubmission[]>();
    for (const r of rawRecords) {
        if (!(r.contest instanceof ObjectId)) continue;
        const hex = r.contest.toHexString();
        const at = r.setAcceptedAt instanceof Date ? r.setAcceptedAt : r._id.getTimestamp();
        const lang = typeof r.lang === 'string' && r.lang ? r.lang : '_';
        const isCode = lang !== '_';
        const codeLen = isCode && typeof r.code === 'string' ? r.code.length : 0;
        let arr = subsByTid.get(hex);
        if (!arr) {
            arr = [];
            subsByTid.set(hex, arr);
        }
        arr.push({
            uid: r.uid,
            pid: r.pid,
            at,
            kind: isCode ? 'code' : 'non_code',
            lang,
            isAc: r.status === STATUS.STATUS_ACCEPTED,
            codeLength: codeLen,
        });
    }

    // Load setConfig rounds & official answers
    const setConfigDocs = validDocs.filter((v) => v.cdoc.setConfig !== undefined);
    const legacyDocs = validDocs.filter((v) => v.cdoc.setConfig === undefined);

    const roundsByTid = new Map<string, StoredRoundLite[]>();
    const roundOwnerById = new Map<string, { tidHex: string; uid: number }>();

    if (setConfigDocs.length > 0) {
        const setOids = setConfigDocs.map((v) => v.cdoc.docId);
        const rounds = await db
            .collection<StoredRoundLite>('contest.rounds')
            .find({
                domainId,
                tid: { $in: setOids },
                participantKey: { $in: participantKeys },
            })
            .sort({ roundNo: 1 })
            .toArray();

        for (const r of rounds) {
            const hex = r.tid.toHexString();
            const uid = Number(r.participantKey.slice(2));
            if (!Number.isSafeInteger(uid)) continue;
            let list = roundsByTid.get(hex);
            if (!list) {
                list = [];
                roundsByTid.set(hex, list);
            }
            list.push(r);
            roundOwnerById.set(r._id.toHexString(), { tidHex: hex, uid });
        }

        const allRoundIds = rounds.map((r) => r._id);
        if (allRoundIds.length > 0) {
            const officialAnswers = await db
                .collection<StoredAnswerLite>('contest.answers')
                .find(
                    { domainId, roundId: { $in: allRoundIds } },
                    {
                        projection: {
                            _id: 0,
                            roundId: 1,
                            pid: 1,
                            acceptedAt: 1,
                            submittedAt: 1,
                            updatedAt: 1,
                            status: 1,
                            rawScore: 1,
                        },
                    },
                )
                .toArray();

            for (const ans of officialAnswers) {
                const owner = roundOwnerById.get(ans.roundId.toHexString());
                if (!owner) continue;
                const at = ans.acceptedAt instanceof Date
                    ? ans.acceptedAt
                    : ans.submittedAt instanceof Date
                      ? ans.submittedAt
                      : ans.updatedAt instanceof Date
                        ? ans.updatedAt
                        : null;
                if (!at) continue;
                const isAc = ans.status === STATUS.STATUS_ACCEPTED || (ans.status === undefined && (ans.rawScore ?? 0) >= 100);
                let arr = subsByTid.get(owner.tidHex);
                if (!arr) {
                    arr = [];
                    subsByTid.set(owner.tidHex, arr);
                }
                arr.push({
                    uid: owner.uid,
                    pid: ans.pid,
                    at,
                    kind: 'non_code',
                    lang: '_',
                    isAc,
                    codeLength: 0,
                });
            }
        }
    }

    // Load legacy contest statuses
    const legacyStatusByTid = new Map<string, Array<{ uid: number; score?: number; accept?: number; attend?: number }>>();
    if (legacyDocs.length > 0) {
        const legacyOids = legacyDocs.map((v) => v.cdoc.docId);
        const statuses = await contest
            .getMultiStatus(domainId, { docId: { $in: legacyOids }, uid: { $in: rosterUids } })
            .project<{ docId: ObjectId; uid: number; score?: number; accept?: number; attend?: number }>({
                docId: 1,
                uid: 1,
                score: 1,
                accept: 1,
                attend: 1,
            })
            .toArray();

        for (const st of statuses) {
            const hex = st.docId.toHexString();
            let arr = legacyStatusByTid.get(hex);
            if (!arr) {
                arr = [];
                legacyStatusByTid.set(hex, arr);
            }
            arr.push(st);
        }
    }

    // Batch-load real problem rawMax so non-100-point problems compute accurate score ratios
    const allPidsForMax: number[] = [];
    for (const { cdoc } of validDocs) {
        if (Array.isArray(cdoc.pids)) allPidsForMax.push(...cdoc.pids);
    }
    for (const list of roundsByTid.values()) {
        for (const r of list) {
            if (Array.isArray(r.paperPids)) allPidsForMax.push(...r.paperPids);
        }
    }
    const rawMaxByPid = await loadRawMaxByPid(domainId, allPidsForMax);

    // Assemble PortraitEngineSourceInput[]
    const engineSources: PortraitEngineSourceInput[] = validDocs.map(({ item, cdoc }) => {
        const hex = cdoc.docId.toHexString();
        const submissions = subsByTid.get(hex) ?? [];
        const scoresByUid = new Map<number, number>();
        const participatedUids = new Set<number>(submissions.map((s) => s.uid));

        if (cdoc.setConfig !== undefined) {
            const cfg = readStoredSetConfig(cdoc);
            const allRounds = roundsByTid.get(hex) ?? [];
            const byUid = new Map<number, StoredRoundLite[]>();
            for (const r of allRounds) {
                const uid = Number(r.participantKey.slice(2));
                let arr = byUid.get(uid);
                if (!arr) {
                    arr = [];
                    byUid.set(uid, arr);
                }
                arr.push(r);
            }
            for (const [uid, userRounds] of byUid) {
                const chosen = selectRound(cfg.settings, userRounds);
                if (!chosen) continue;
                const hasActivity = (chosen.total || 0) > 0 || (chosen.accept || 0) > 0 || participatedUids.has(uid);
                if (!hasActivity) continue;
                participatedUids.add(uid);
                if (cfg.settings.codePolicy === 'acm') {
                    const maxAccept = Math.max(1, (chosen.paperPids?.length || cdoc.pids?.length || 1));
                    scoresByUid.set(uid, Math.max(0, Math.min(1, (chosen.accept || 0) / maxAccept)));
                } else {
                    const maxPts = setConfigMaxScore(cdoc, chosen, rawMaxByPid);
                    scoresByUid.set(uid, Math.max(0, Math.min(1, (chosen.total || 0) / maxPts)));
                }
            }
        } else {
            const maxPts = legacyMaxScore(cdoc, rawMaxByPid);
            for (const st of legacyStatusByTid.get(hex) ?? []) {
                const val = cdoc.rule === 'acm' ? (st.accept ?? 0) : (st.score ?? 0);
                if (val > 0 || participatedUids.has(st.uid)) {
                    participatedUids.add(st.uid);
                    scoresByUid.set(st.uid, Math.max(0, Math.min(1, val / maxPts)));
                }
            }
        }

        return {
            tid: hex,
            optional: item.optional,
            purpose: sourcePurposeOf(cdoc),
            beginAt: cdoc.beginAt,
            endAt: cdoc.endAt,
            pids: cdoc.pids || [],
            submissions,
            scoresByUid,
            participatedUids,
        };
    });

    // Load post-deadline practice records (setPractice + post-contest personal practice)
    const practiceRecords: PortraitPracticeSubmission[] = [];
    const setPracticeRows = await record.coll
        .find(
            {
                domainId,
                'setPractice.tid': { $in: validOids },
                uid: { $in: rosterUids },
                status: { $ne: STATUS.STATUS_CANCELED },
            },
            {
                projection: {
                    _id: 1,
                    uid: 1,
                    pid: 1,
                    status: 1,
                    'setPractice.tid': 1,
                },
            },
        )
        .toArray();

    for (const row of setPracticeRows) {
        const tidObj = row.setPractice?.tid;
        practiceRecords.push({
            uid: row.uid,
            sourceTid: tidObj instanceof ObjectId ? tidObj.toHexString() : undefined,
            pid: row.pid,
            at: row._id.getTimestamp(),
            isAc: row.status === STATUS.STATUS_ACCEPTED,
        });
    }

    const closedContestDocs = validDocs.filter(
        ({ cdoc }) => sourcePurposeOf(cdoc) === 'contest' && now.getTime() >= cdoc.endAt.getTime(),
    );
    if (closedContestDocs.length > 0) {
        const pidToEndAt = new Map<number, { tidHex: string; endMs: number }>();
        for (const { cdoc } of closedContestDocs) {
            const endMs = cdoc.endAt.getTime();
            const hex = cdoc.docId.toHexString();
            for (const pid of cdoc.pids || []) {
                const prev = pidToEndAt.get(pid);
                if (!prev || endMs < prev.endMs) {
                    pidToEndAt.set(pid, { tidHex: hex, endMs });
                }
            }
        }
        const contestPids = [...pidToEndAt.keys()];
        if (contestPids.length > 0) {
            const personalRows = await record.coll
                .find(
                    {
                        domainId,
                        uid: { $in: rosterUids },
                        pid: { $in: contestPids },
                        status: { $ne: STATUS.STATUS_CANCELED },
                        contest: { $exists: false },
                        contestTeamId: { $exists: false },
                        virtualAttemptId: { $exists: false },
                        setPractice: { $exists: false },
                        setPracticePretest: { $exists: false },
                        hackTarget: { $exists: false },
                        input: { $exists: false },
                    },
                    { projection: { _id: 1, uid: 1, pid: 1, status: 1 } },
                )
                .toArray();

            for (const row of personalRows) {
                const ref = pidToEndAt.get(row.pid);
                if (!ref) continue;
                const at = row._id.getTimestamp();
                if (at.getTime() > ref.endMs) {
                    practiceRecords.push({
                        uid: row.uid,
                        sourceTid: ref.tidHex,
                        pid: row.pid,
                        at,
                        isAc: row.status === STATUS.STATUS_ACCEPTED,
                    });
                }
            }
        }
    }

    return {
        rosterSource,
        rosterUids,
        identitiesByUid,
        engineSources,
        practiceRecords,
        invalidSourceTids,
    };
}
