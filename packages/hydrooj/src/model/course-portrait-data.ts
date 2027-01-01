import { type Filter, ObjectId } from 'mongodb';
import {
    effectiveJudgeMax,
    paperProblemMaximum,
    readStoredSetConfig,
    roundEffectiveEnd,
    scoreboardRoundMaximum,
    selectRound,
    STATUS,
    type PortraitCandidateSource,
    type PortraitSourceItem,
    type PortraitSourcePurpose,
    type StoredRound,
} from '@hydrooj/common';
import { localizedErrorText, PermissionError, ValidationError } from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { loadTeacherContainerScope, teacherSeesContest, type TeacherContainerScope } from '../lib/container-visibility';
import type {
    PortraitEngineSourceInput,
    PortraitPracticeSubmission,
    PortraitRawSubmission,
} from '../lib/course-portrait-engine';
import { uniqueBoundUserIds } from '../lib/practice-roster';
import { loadPaperProblemFacts } from '../lib/set-paper-facts';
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
    scoreDirty?: boolean;
    scoreRevision?: number;
    legacy?: { scoreLocked?: boolean };
    detail?: Record<number, { score: number }>;
}

interface StoredAnswerLite {
    roundId: ObjectId;
    pid: number;
    acceptedAt?: Date;
    submittedAt?: Date;
    updatedAt?: Date;
    status?: number;
    rawScore?: number;
    judgeMaxScore?: number;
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

function canUsePublishedSource(
    actor: TeachActor,
    cdoc: Tdoc,
    dagSet: ReadonlySet<string>,
    scope: TeacherContainerScope,
): boolean {
    const teachType = teachTypeForDoc(cdoc);
    if (canManageTeachContainer(actor, teachType, cdoc)) return true;
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (teachType === 'homework' && actor.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK)) return true;
    if (teachType !== 'homework' && actor.hasPerm(PERM.PERM_VIEW_HIDDEN_CONTEST)) return true;

    // Also allow homework/exam referenced in this course or another course managed by actor
    if ((cdoc.rule === 'homework' || cdoc.rule === 'exam') && dagSet.has(cdoc.docId.toHexString())) {
        return true;
    }
    return teacherSeesContest(scope, cdoc);
}

async function loadSourceDocs(domainId: string, tids: readonly string[]): Promise<Tdoc[]> {
    const ids = tids.filter((tid) => ObjectId.isValid(tid)).map((tid) => new ObjectId(tid));
    if (!ids.length) return [];
    const docs = await contest.getMulti(domainId, { docId: { $in: ids } }).toArray();
    return docs.filter((c) => String(c.domainId) === domainId);
}

export async function findInvalidPortraitSourceTids(
    domainId: string,
    sources: readonly PortraitSourceItem[],
): Promise<string[]> {
    const docs = await loadSourceDocs(domainId, sources.map((s) => s.tid));
    const byTid = new Map(docs.map((c) => [c.docId.toHexString(), c]));
    const invalidSourceTids: string[] = [];
    for (const item of sources) {
        const cdoc = byTid.get(item.tid);
        if (!cdoc || !isSourcePublished(cdoc)) {
            invalidSourceTids.push(item.tid);
        }
    }
    return invalidSourceTids;
}

export interface PortraitSourceEdit {
    actor: TeachActor;
    previousSources: readonly PortraitSourceItem[];
}

async function assertAuthorizedPortraitSources(
    domainId: string,
    actor: TeachActor,
    course: TrainingDoc,
    sources: readonly PortraitSourceItem[],
    docs: ReadonlyMap<string, Tdoc>,
): Promise<void> {
    if (sources.length === 0) return;
    const scope = await loadTeacherContainerScope(domainId, actor._id);
    const dagSet = collectCourseDagTids(course);
    for (const item of sources) {
        const cdoc = docs.get(item.tid);
        if (!cdoc) {
            throw new ValidationError('sources', null, localizedErrorText`所选作业不存在或不属于当前域：${item.tid}`);
        }
        if (!isSourcePublished(cdoc)) {
            throw new ValidationError('sources', null, localizedErrorText`未发布的草稿题目集不能纳入画像：${cdoc.title}`);
        }
        if (!canUsePublishedSource(actor, cdoc, dagSet, scope)) {
            throw new PermissionError(PERM.PERM_EDIT_HOMEWORK);
        }
    }
}

async function detectSourcesWithSubmissions(
    domainId: string,
    oids: readonly ObjectId[],
): Promise<Set<string>> {
    const active = new Set<string>();
    if (oids.length === 0) return active;

    const roundsColl = db.collection('contest.rounds');
    const statusColl = db.collection('document.status');
    const concurrency = Math.min(16, oids.length);
    let cursor = 0;

    const worker = async () => {
        while (cursor < oids.length) {
            const oid = oids[cursor++];
            const hasAttend = await statusColl.findOne(
                { domainId, docType: document.TYPE_CONTEST, docId: oid, attend: 1 },
                { projection: { _id: 1 } },
            );
            if (hasAttend) {
                active.add(oid.toHexString());
                continue;
            }
            const hasRound = await roundsColl.findOne(
                { domainId, tid: oid },
                { projection: { _id: 1 } },
            );
            if (hasRound) {
                active.add(oid.toHexString());
                continue;
            }
            const hasRecord = await record.coll.findOne(
                {
                    domainId,
                    contest: oid,
                    status: { $ne: STATUS.STATUS_CANCELED },
                    setPractice: { $exists: false },
                    setPracticePretest: { $exists: false },
                    virtualAttemptId: { $exists: false },
                    hackTarget: { $exists: false },
                    input: { $exists: false },
                },
                { projection: { _id: 1 } },
            );
            if (hasRecord) {
                active.add(oid.toHexString());
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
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

    const recentLimit = 200;
    const filter: Filter<Tdoc> = {};
    if (!seesAllHomework || !seesAllContest) {
        const refOids = [...new Set([...dagSet, ...scope.courseContestIds])]
            .filter((hex) => ObjectId.isValid(hex))
            .map((hex) => new ObjectId(hex));
        const orClauses: Filter<Tdoc>[] = [
            { owner: actor._id },
            { maintainer: actor._id },
        ];
        if (seesAllHomework) orClauses.push({ rule: 'homework' });
        if (seesAllContest) orClauses.push({ rule: { $ne: 'homework' } });
        if (refOids.length > 0) orClauses.push({ docId: { $in: refOids } });
        filter.$or = orClauses;
    }
    const rawCandidates: Tdoc[] = await contest.getMulti(domainId, filter).sort({ beginAt: -1 }).limit(recentLimit).toArray();
    if (rawCandidates.length === recentLimit) {
        const recent = new Set(rawCandidates.map((c) => c.docId.toHexString()));
        const olderLinks = [...dagSet].filter((tid) => !recent.has(tid));
        rawCandidates.push(...(await loadSourceDocs(domainId, olderLinks)));
    }

    const authorized = rawCandidates.filter((c) =>
        String(c.domainId) === domainId && isSourcePublished(c) && canUsePublishedSource(actor, c, dagSet, scope));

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

function legacyMaxScore(cdoc: Tdoc, rawMaximum: (pid: number) => number | undefined): number {
    const pids = Array.isArray(cdoc.pids) ? cdoc.pids : [];
    if (cdoc.rule === 'acm') return Math.max(1, pids.length);
    if (pids.length === 0) return 100;
    let total = 0;
    for (const pid of pids) {
        const raw = rawMaximum(pid) ?? 100;
        total += paperProblemMaximum({ score: cdoc.score }, pid, raw);
    }
    return Math.max(1, total);
}

export async function collectCoursePortraitData(params: {
    domainId: string;
    course: TrainingDoc;
    sources: readonly PortraitSourceItem[];
    now: Date;
    edit?: PortraitSourceEdit;
}): Promise<CollectedCoursePortraitData> {
    const { domainId, course, sources, now, edit } = params;
    const docs = await loadSourceDocs(domainId, sources.map((s) => s.tid));
    const byTid = new Map(docs.map((c) => [c.docId.toHexString(), c]));

    // Check additions against the same documents used for scoring. Deleted historical sources remain removable.
    if (edit) {
        const previous = new Set(edit.previousSources.map((s) => s.tid));
        await assertAuthorizedPortraitSources(domainId, edit.actor, course, sources.filter((s) => !previous.has(s.tid)), byTid);
    }

    const validDocs: Array<{ item: PortraitSourceItem; cdoc: Tdoc }> = [];
    const invalidSourceTids: string[] = [];

    for (const item of sources) {
        const cdoc = byTid.get(item.tid);
        if (!cdoc || !isSourcePublished(cdoc)) {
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

    // Load formal code/legacy records using MongoDB $strLenCP so full source strings never enter Node heap
    const rawRecords = await record.coll
        .aggregate<{
            _id: ObjectId;
            contest?: ObjectId;
            uid: number;
            pid: number;
            lang?: string;
            status: number;
            score?: number;
            setAcceptedAt?: Date;
            codeLength: number;
        }>([
            {
                $match: {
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
            },
            {
                $project: {
                    _id: 1,
                    contest: 1,
                    uid: 1,
                    pid: 1,
                    lang: 1,
                    status: 1,
                    score: 1,
                    setAcceptedAt: 1,
                    codeLength: {
                        $cond: [
                            { $eq: [{ $type: '$code' }, 'string'] },
                            { $strLenCP: '$code' },
                            0,
                        ],
                    },
                },
            },
        ])
        .toArray();

    const subsByTid = new Map<string, PortraitRawSubmission[]>();
    for (const r of rawRecords) {
        if (!(r.contest instanceof ObjectId)) continue;
        const hex = r.contest.toHexString();
        const at = r.setAcceptedAt instanceof Date ? r.setAcceptedAt : r._id.getTimestamp();
        const lang = typeof r.lang === 'string' && r.lang ? r.lang : '_';
        const isCode = lang !== '_';
        const codeLen = isCode && typeof r.codeLength === 'number' && Number.isFinite(r.codeLength) ? r.codeLength : 0;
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
                            judgeMaxScore: 1,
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
                const isAc = ans.status === STATUS.STATUS_ACCEPTED
                    || (ans.status === undefined && (ans.rawScore ?? 0) >= effectiveJudgeMax(ans.judgeMaxScore, 100));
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
    const legacyStatusByTid = new Map<string, Array<{ uid: number; score?: number; penaltyScore?: number; accept?: number; attend?: number }>>();
    if (legacyDocs.length > 0) {
        const legacyOids = legacyDocs.map((v) => v.cdoc.docId);
        const statuses = await contest
            .getMultiStatus(domainId, { docId: { $in: legacyOids }, uid: { $in: rosterUids } })
            .project<{ docId: ObjectId; uid: number; score?: number; penaltyScore?: number; accept?: number; attend?: number }>({
                docId: 1,
                uid: 1,
                score: 1,
                penaltyScore: 1,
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
    const facts = await loadPaperProblemFacts(problem, domainId, [...new Set(allPidsForMax)]);
    const rawMaximum = (pid: number) => facts.get(pid)?.rawMax;

    // Assemble PortraitEngineSourceInput[]
    const engineSources: PortraitEngineSourceInput[] = await Promise.all(validDocs.map(async ({ item, cdoc }) => {
        const hex = cdoc.docId.toHexString();
        const submissions = subsByTid.get(hex) ?? [];
        const scoresByUid = new Map<number, number | null>();
        const participatedUids = new Set<number>(submissions.map((s) => s.uid));

        if (cdoc.setConfig !== undefined) {
            const cfg = readStoredSetConfig(cdoc);
            const allRounds = roundsByTid.get(hex) ?? [];
            const byUid = new Map<number, StoredRoundLite[]>();
            for (const r of allRounds) {
                const uid = Number(r.participantKey.slice(2));
                const effective = r.state === 'open' && r.startedAt instanceof Date && cdoc.endAt instanceof Date
                    ? (() => {
                        const deadline = roundEffectiveEnd(cfg.settings, cdoc.endAt, r);
                        return now.getTime() >= deadline.getTime()
                            ? { ...r, state: 'closed' as const, closedAt: deadline }
                            : r;
                    })()
                    : r;
                let arr = byUid.get(uid);
                if (!arr) {
                    arr = [];
                    byUid.set(uid, arr);
                }
                arr.push(effective);
            }
            const staleKeys: string[] = [];
            for (const [uid, userRounds] of byUid) {
                const chosen = selectRound(cfg.settings, userRounds);
                if (!chosen) continue;
                const candidates = cfg.settings.retake.pick === 'last_round' ? [chosen] : userRounds;
                const isStale = candidates.some((r) => !r.legacy?.scoreLocked
                    && (r.scoreDirty === true
                        || (r.scoreRevision !== undefined && r.scoreRevision !== cfg.revision)
                        || Boolean(cdoc.statusRecalcToken)));
                if (isStale) staleKeys.push(`u:${uid}`);
            }
            const liveByKey = staleKeys.length
                ? await (require('./set-round') as typeof import('./set-round')).readSetScoreboardParticipants(cdoc, staleKeys)
                : null;
            for (const [uid, userRounds] of byUid) {
                const chosen = selectRound(cfg.settings, userRounds);
                if (!chosen) continue;
                const live = liveByKey?.get(`u:${uid}`);
                const total = live ? live.score : chosen.total;
                const accept = live ? live.accept : chosen.accept;
                const hasActivity = (total || 0) > 0 || (accept || 0) > 0 || participatedUids.has(uid);
                if (!hasActivity) continue;
                participatedUids.add(uid);
                if (cfg.settings.codePolicy === 'acm') {
                    const activeRound = live?.setRoundId
                        ? userRounds.find((r) => r._id.equals(live.setRoundId!)) ?? chosen
                        : chosen;
                    const maxAccept = Math.max(1, (activeRound.paperPids?.length || cdoc.pids?.length || 1));
                    scoresByUid.set(uid, Math.max(0, Math.min(1, (accept || 0) / maxAccept)));
                } else {
                    const maxPts = live !== undefined ? live.maxPoints : scoreboardRoundMaximum(cdoc, chosen, rawMaximum);
                    scoresByUid.set(uid, maxPts ? Math.max(0, Math.min(1, total / maxPts)) : null);
                }
            }
        } else {
            const maxPts = legacyMaxScore(cdoc, rawMaximum);
            for (const st of legacyStatusByTid.get(hex) ?? []) {
                const val = cdoc.rule === 'acm'
                    ? (st.accept ?? 0)
                    : cdoc.rule === 'homework'
                        ? (st.penaltyScore ?? st.score ?? 0)
                        : (st.score ?? 0);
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
    }));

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
