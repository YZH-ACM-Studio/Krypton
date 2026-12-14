import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import {
    parseCoursePortraitConfigInput,
    PORTRAIT_ARCHETYPE_DEFAULTS,
    PORTRAIT_MAX_SOURCES,
    readStoredSetConfig,
    suggestedPortraitSources,
    type CoursePortraitConfig,
    type CoursePortraitResult,
    type PortraitCandidateSource,
    type PortraitSourceItem,
    type StudentPortraitClusterView,
    type StudentPortraitResponse,
    type StudentPortraitScatterPoint,
    type StudentPortraitSelfView,
    type TeacherPortraitResponse,
    type TeacherPortraitStudentRow,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import {
    localizedErrorText,
    NotFoundError,
    PermissionError,
    TrainingNotFoundError,
    ValidationError,
} from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import { assertCourseAccessible, canManageCourse, isCourseHidden } from '../lib/course-access';
import { computeCoursePortrait } from '../lib/course-portrait-engine';
import { csvTable } from '../lib/course-video-csv';
import { isCourseKind } from '../lib/training-kind';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import {
    isPortraitResultStale,
    loadCoursePortraitDoc,
    refreshCoursePortraitResult,
    saveCoursePortraitCas,
} from '../model/course-portrait';
import {
    collectCourseDagTids,
    collectCoursePortraitData,
    listCandidatePortraitSources,
    loadStudentIdentitiesByUids,
    type PortraitSourceEdit,
    type StudentIdentityView,
} from '../model/course-portrait-data';
import * as oplog from '../model/oplog';
import problem from '../model/problem';
import * as training from '../model/training';
import { Handler, param, Types } from '../service/server';

const logger = new Logger('course-portrait-handler');

async function loadCourseOrThrow(domainId: string, tid: ObjectId): Promise<TrainingDoc> {
    const tdoc = await training.get(domainId, tid);
    if (!isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, tid);
    return tdoc;
}

async function assertCanManageCoursePortrait(handler: Handler, domainId: string, tdoc: TrainingDoc): Promise<void> {
    if (canManageCourse(handler.user, tdoc, PERM.PERM_EDIT_COURSE)) return;
    if (isCourseHidden(tdoc)) {
        throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
    }
    await assertCourseAccessible(domainId, handler.user._id, tdoc);
    throw new PermissionError(PERM.PERM_EDIT_COURSE);
}

function deterministicShuffleIndices(length: number, seedKey: string): number[] {
    const indices = Array.from({ length }, (_, idx) => idx);
    if (length <= 1) return indices;
    const digest = createHash('sha256').update(seedKey).digest();
    let state = digest.readUInt32LE(0) >>> 0;
    const nextRand = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    for (let i = length - 1; i > 0; i--) {
        const j = Math.floor(nextRand() * (i + 1));
        const tmp = indices[i];
        indices[i] = indices[j];
        indices[j] = tmp;
    }
    return indices;
}

/**
 * Strict student-safe whitelist serializer.
 * Guarantees zero classmate UID, studentId, realName, uname, detail rows, or raw speedBurst leaks.
 */
export function serializeStudentPortrait(params: {
    courseId: string;
    courseTitle: string;
    config: CoursePortraitConfig;
    result: CoursePortraitResult;
    viewerUid: number;
}): StudentPortraitResponse {
    const { courseId, courseTitle, config, result, viewerUid } = params;
    const computedIso = result.computedAt instanceof Date
        ? result.computedAt.toISOString()
        : new Date(result.computedAt).toISOString();

    const clusters: StudentPortraitClusterView[] = result.clusters.map((c) => ({
        clusterId: c.clusterId,
        archetypeId: c.archetypeId,
        name: c.name,
        tagline: c.tagline,
        isLowActivity: c.isLowActivity,
        count: c.count,
        ratio: c.ratio,
        centroid2d: c.centroid2d ? [c.centroid2d[0], c.centroid2d[1]] : null,
    }));

    const scatterSource = result.students.filter(
        (s): s is typeof s & { point2d: [number, number] } => !s.lowActivity && Array.isArray(s.point2d) && s.point2d.length === 2,
    );
    const perm = deterministicShuffleIndices(scatterSource.length, `${courseId}:${computedIso}`);
    const scatter: StudentPortraitScatterPoint[] = [];
    let myPointIndex: number | null = null;

    perm.forEach((srcIdx, outIdx) => {
        const item = scatterSource[srcIdx];
        scatter.push({
            x: item.point2d[0],
            y: item.point2d[1],
            clusterId: item.clusterId,
        });
        if (item.uid === viewerUid) {
            myPointIndex = outIdx;
        }
    });

    const selfRow = result.students.find((s) => s.uid === viewerUid) ?? null;
    let me: StudentPortraitSelfView | null = null;
    if (selfRow) {
        const filteredAwards = selfRow.awards
            .filter((a) => config.showSpeedBurstAward || a.id !== 'speed_burst')
            .map((a) => ({
                id: a.id,
                title: a.title,
                detail: a.detail,
                metricValue: a.metricValue,
            }));

        me = {
            clusterId: selfRow.clusterId,
            archetypeId: selfRow.archetypeId,
            lowActivity: selfRow.lowActivity,
            features: { ...selfRow.features },
            rawMetrics: { ...selfRow.rawMetrics },
            highlights: [...selfRow.highlights],
            awards: filteredAwards,
        };
    }

    return {
        role: 'student',
        courseId,
        courseTitle,
        computedAt: computedIso,
        mode: result.mode,
        totalStudents: result.totalStudents,
        activeStudents: result.activeStudents,
        sourceCount: result.closedSourceCount + result.ongoingSourceCount,
        closedSourceCount: result.closedSourceCount,
        ongoingSourceCount: result.ongoingSourceCount,
        pcaExplainedVariance: result.pcaExplainedVariance
            ? [result.pcaExplainedVariance[0], result.pcaExplainedVariance[1]]
            : null,
        clusters,
        classMeans: { ...result.classMeans },
        scatter,
        myPointIndex,
        me,
    };
}

function serializeTeacherPortrait(params: {
    courseId: string;
    courseTitle: string;
    persisted: boolean;
    config: CoursePortraitConfig;
    result: CoursePortraitResult;
    identitiesByUid: ReadonlyMap<number, StudentIdentityView>;
    candidateSources: PortraitCandidateSource[];
}): TeacherPortraitResponse {
    const { courseId, courseTitle, persisted, config, result, identitiesByUid, candidateSources } = params;

    const students: TeacherPortraitStudentRow[] = result.students.map((st) => {
        const idInfo = identitiesByUid.get(st.uid);
        return {
            ...st,
            studentId: idInfo?.studentId ?? '',
            realName: idInfo?.realName ?? '',
            uname: idInfo?.uname ?? `UID ${st.uid}`,
        };
    });

    students.sort((a, b) => {
        if (a.studentId && b.studentId && a.studentId !== b.studentId) {
            return a.studentId.localeCompare(b.studentId, 'zh-CN');
        }
        if (a.studentId !== b.studentId) return a.studentId ? -1 : 1;
        return a.uid - b.uid;
    });

    return {
        role: 'teacher',
        courseId,
        courseTitle,
        persisted,
        config: {
            sources: config.sources.map((s) => ({ tid: s.tid, optional: s.optional })),
            requestedK: config.requestedK,
            published: config.published,
            showSpeedBurstAward: config.showSpeedBurstAward,
            archetypeOverrides: { ...config.archetypeOverrides },
            revision: config.revision,
            updatedAt: persisted && config.updatedAt instanceof Date ? config.updatedAt.toISOString() : null,
        },
        result: {
            schemaVersion: 1,
            computedAt: result.computedAt instanceof Date ? result.computedAt.toISOString() : new Date(result.computedAt).toISOString(),
            configRevision: result.configRevision,
            mode: result.mode,
            ...(result.emptyReason ? { emptyReason: result.emptyReason } : {}),
            rosterSource: result.rosterSource,
            totalStudents: result.totalStudents,
            activeStudents: result.activeStudents,
            lowActivityStudents: result.lowActivityStudents,
            closedSourceCount: result.closedSourceCount,
            ongoingSourceCount: result.ongoingSourceCount,
            invalidSourceTids: [...result.invalidSourceTids],
            selectedK: result.selectedK,
            silhouette: result.silhouette,
            pcaExplainedVariance: result.pcaExplainedVariance,
            classMeans: { ...result.classMeans },
            clusters: result.clusters,
            narratorId: result.narratorId,
        },
        students,
        candidateSources,
    };
}

function initialPortraitConfig(
    candidates: readonly PortraitCandidateSource[],
    actorUid: number,
    now: Date,
    mode: 'preview' | 'refresh' | 'export',
): CoursePortraitConfig {
    const suggested = suggestedPortraitSources(candidates);
    const overLimit = suggested.length > PORTRAIT_MAX_SOURCES;
    if (overLimit && mode !== 'preview') {
        throw new ValidationError('portrait', null, localizedErrorText`请先选择并保存画像作业配置`);
    }
    return {
        sources: overLimit ? [] : suggested,
        requestedK: 'auto',
        published: false,
        showSpeedBurstAward: true,
        archetypeOverrides: {},
        revision: mode === 'refresh' ? 1 : 0,
        updatedAt: now,
        updatedBy: actorUid,
    };
}

async function computePortraitAndIdentities(
    domainId: string,
    course: TrainingDoc,
    config: CoursePortraitConfig,
    now: Date,
    edit?: PortraitSourceEdit,
): Promise<{ result: CoursePortraitResult; identitiesByUid: Map<number, StudentIdentityView> }> {
    const collected = await collectCoursePortraitData({
        domainId,
        course,
        sources: config.sources,
        now,
        edit,
    });
    const result = await computeCoursePortrait({
        courseId: course.docId.toHexString(),
        courseTitle: String(course.title || ''),
        now,
        rosterSource: collected.rosterSource,
        rosterUids: collected.rosterUids,
        sources: collected.engineSources,
        practiceRecords: collected.practiceRecords,
        invalidSourceTids: collected.invalidSourceTids,
        configRevision: config.revision,
        requestedK: config.requestedK,
        archetypeOverrides: config.archetypeOverrides,
    });
    return { result, identitiesByUid: collected.identitiesByUid };
}

class CoursePortraitHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('perspective', Types.String, true)
    async get(_domainId: string, tid: ObjectId, perspective = '') {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const course = await loadCourseOrThrow(domainId, tid);
        const canManage = canManageCourse(this.user, course, PERM.PERM_EDIT_COURSE);
        this.response.template = null;

        if (!canManage || perspective === 'student') {
            if (!canManage) {
                if (isCourseHidden(course)) {
                    throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
                }
                await assertCourseAccessible(domainId, this.user._id, course);
            }
            // Student path: strictly read-only on persisted document, NEVER triggers recomputation!
            const doc = await loadCoursePortraitDoc(domainId, tid);
            if (!doc || doc.config.published !== true) {
                throw new NotFoundError(localizedErrorText`portrait`);
            }
            this.response.body = serializeStudentPortrait({
                courseId: tid.toHexString(),
                courseTitle: String(course.title || ''),
                config: doc.config,
                result: doc.result,
                viewerUid: this.user._id,
            });
            return;
        }

        const now = new Date();
        const candidates = await listCandidatePortraitSources(domainId, this.user, course, now);
        let doc = await loadCoursePortraitDoc(domainId, tid);

        if (!doc) {
            // Read-only preview on first open: GET never mutates MongoDB
            const previewConfig = initialPortraitConfig(candidates, this.user._id, now, 'preview');
            const { result, identitiesByUid } = await computePortraitAndIdentities(domainId, course, previewConfig, now);
            this.response.body = serializeTeacherPortrait({
                courseId: tid.toHexString(),
                courseTitle: String(course.title || ''),
                persisted: false,
                config: previewConfig,
                result,
                identitiesByUid,
                candidateSources: candidates,
            });
            return;
        }

        let identitiesByUid: Map<number, StudentIdentityView>;
        if (isPortraitResultStale(doc, now)) {
            let latestIdentities = new Map<number, StudentIdentityView>();
            doc = await refreshCoursePortraitResult({
                domainId,
                courseId: tid,
                actorUid: this.user._id,
                now,
                compute: async (cfg) => {
                    const computed = await computePortraitAndIdentities(domainId, course, cfg, now);
                    latestIdentities = computed.identitiesByUid;
                    return computed.result;
                },
            });
            identitiesByUid = latestIdentities;
        } else {
            identitiesByUid = await loadStudentIdentitiesByUids(
                domainId,
                doc.result.students.map((s) => s.uid),
            );
        }

        this.response.body = serializeTeacherPortrait({
            courseId: tid.toHexString(),
            courseTitle: String(course.title || ''),
            persisted: true,
            config: doc.config,
            result: doc.result,
            identitiesByUid,
            candidateSources: candidates,
        });
    }
}

function portraitSourcesEqual(a: readonly PortraitSourceItem[], b: readonly PortraitSourceItem[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => item.tid === b[idx].tid && Boolean(item.optional) === Boolean(b[idx].optional));
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    const left = new Set(a);
    if (left.size !== a.length) return false;
    for (const item of b) {
        if (!left.has(item)) return false;
    }
    return true;
}

function isPortraitSourcePublished(cdoc: Tdoc): boolean {
    if (cdoc.setConfig !== undefined) {
        try {
            return readStoredSetConfig(cdoc).publication === 'published';
        } catch {
            return false;
        }
    }
    return true;
}

function portraitSourcePurposeOf(cdoc: Tdoc): PortraitCandidateSource['purpose'] {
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

function buildSelectedCandidateSources(
    course: TrainingDoc,
    sources: readonly PortraitSourceItem[],
    docsByTid: ReadonlyMap<string, Tdoc>,
    now: Date,
): PortraitCandidateSource[] {
    const dagSet = collectCourseDagTids(course);
    const nowMs = now.getTime();
    const out: PortraitCandidateSource[] = [];
    for (const item of sources) {
        const cdoc = docsByTid.get(item.tid);
        if (!cdoc || !isPortraitSourcePublished(cdoc)) continue;
        const hex = cdoc.docId.toHexString();
        const endMs = cdoc.endAt instanceof Date ? cdoc.endAt.getTime() : 0;
        out.push({
            tid: hex,
            title: String(cdoc.title || hex),
            purpose: portraitSourcePurposeOf(cdoc),
            beginAt: cdoc.beginAt instanceof Date ? cdoc.beginAt.toISOString() : new Date(0).toISOString(),
            endAt: cdoc.endAt instanceof Date ? cdoc.endAt.toISOString() : new Date(0).toISOString(),
            closed: endMs > 0 && endMs <= nowMs,
            problemCount: Array.isArray(cdoc.pids) ? cdoc.pids.length : 0,
            inCourseDag: dagSet.has(hex),
            hasSubmissions: true,
        });
    }
    return out;
}

function applyArchetypeOverridesInPlace(
    existingResult: CoursePortraitResult,
    previousOverrides: CoursePortraitConfig['archetypeOverrides'],
    nextConfig: CoursePortraitConfig,
): CoursePortraitResult {
    const clusters = existingResult.clusters.map((cluster) => {
        const prevOverride = previousOverrides[cluster.archetypeId];
        const nextOverride = nextConfig.archetypeOverrides[cluster.archetypeId];
        const defaults = PORTRAIT_ARCHETYPE_DEFAULTS[cluster.archetypeId];
        const name = nextOverride?.name || (prevOverride?.name ? defaults.name : cluster.name);
        const tagline = nextOverride?.tagline || (prevOverride?.tagline ? defaults.tagline : cluster.tagline);
        return {
            ...cluster,
            name,
            tagline,
        };
    });
    return {
        ...existingResult,
        configRevision: nextConfig.revision,
        clusters,
    };
}

class CoursePortraitConfigHandler extends Handler {
    @param('tid', Types.ObjectId)
    async post(_domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const course = await loadCourseOrThrow(domainId, tid);
        await assertCanManageCoursePortrait(this, domainId, course);
        this.response.template = null;

        let parsedInput;
        try {
            parsedInput = parseCoursePortraitConfigInput(this.request.body);
        } catch (error) {
            const msg = error instanceof Error ? error.message : 'invalid';
            throw new ValidationError('config', null, localizedErrorText`画像配置参数无效：${msg}`);
        }

        const now = new Date();
        let latestIdentities = new Map<number, StudentIdentityView>();
        let usedFastPath = false;
        let fastCandidates: PortraitCandidateSource[] = [];
        const saved = await saveCoursePortraitCas({
            domainId,
            courseId: tid,
            actorUid: this.user._id,
            now,
            input: parsedInput,
            compute: async (cfg, previous) => {
                usedFastPath = false;
                fastCandidates = [];
                if (
                    previous &&
                    portraitSourcesEqual(previous.sources, cfg.sources) &&
                    previous.requestedK === cfg.requestedK
                ) {
                    const existingDoc = await loadCoursePortraitDoc(domainId, tid);
                    if (existingDoc && existingDoc.config.revision === previous.revision && existingDoc.result) {
                        const sourceOids = cfg.sources
                            .map((item) => item.tid)
                            .filter((id) => ObjectId.isValid(id))
                            .map((id) => new ObjectId(id));
                        const sourceDocs = sourceOids.length
                            ? (await contest.getMulti(domainId, { docId: { $in: sourceOids } }).toArray()).filter(
                                  (c) => String(c.domainId) === domainId,
                              )
                            : [];
                        const docsByTid = new Map<string, Tdoc>();
                        for (const cdoc of sourceDocs) docsByTid.set(cdoc.docId.toHexString(), cdoc);
                        const currentInvalidSourceTids: string[] = [];
                        for (const item of cfg.sources) {
                            const cdoc = docsByTid.get(item.tid);
                            if (!cdoc || !isPortraitSourcePublished(cdoc)) {
                                currentInvalidSourceTids.push(item.tid);
                            }
                        }
                        if (sameStringSet(currentInvalidSourceTids, existingDoc.result.invalidSourceTids || [])) {
                            usedFastPath = true;
                            latestIdentities = await loadStudentIdentitiesByUids(
                                domainId,
                                existingDoc.result.students.map((s) => s.uid),
                            );
                            fastCandidates = buildSelectedCandidateSources(course, cfg.sources, docsByTid, now);
                            return applyArchetypeOverridesInPlace(
                                existingDoc.result,
                                previous.archetypeOverrides || {},
                                cfg,
                            );
                        }
                    }
                }
                const computed = await computePortraitAndIdentities(domainId, course, cfg, now, {
                    actor: this.user,
                    previousSources: previous?.sources ?? [],
                });
                latestIdentities = computed.identitiesByUid;
                return computed.result;
            },
        });

        await oplog.log(this, 'course.portrait.config', {
            tid,
            revision: saved.config.revision,
            published: saved.config.published,
            sourceCount: saved.config.sources.length,
            requestedK: saved.config.requestedK,
        });

        const candidates = usedFastPath
            ? fastCandidates
            : await listCandidatePortraitSources(domainId, this.user, course, now);
        this.response.body = serializeTeacherPortrait({
            courseId: tid.toHexString(),
            courseTitle: String(course.title || ''),
            persisted: true,
            config: saved.config,
            result: saved.result,
            identitiesByUid: latestIdentities,
            candidateSources: candidates,
        });
    }
}

class CoursePortraitRefreshHandler extends Handler {
    @param('tid', Types.ObjectId)
    async post(_domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const course = await loadCourseOrThrow(domainId, tid);
        await assertCanManageCoursePortrait(this, domainId, course);
        this.response.template = null;

        const now = new Date();
        const candidates = await listCandidatePortraitSources(domainId, this.user, course, now);
        let latestIdentities = new Map<number, StudentIdentityView>();

        const refreshed = await refreshCoursePortraitResult({
            domainId,
            courseId: tid,
            actorUid: this.user._id,
            now,
            defaultInitialConfig: async () => initialPortraitConfig(candidates, this.user._id, now, 'refresh'),
            compute: async (cfg) => {
                const computed = await computePortraitAndIdentities(domainId, course, cfg, now);
                latestIdentities = computed.identitiesByUid;
                return computed.result;
            },
        });

        await oplog.log(this, 'course.portrait.refresh', {
            tid,
            revision: refreshed.config.revision,
            activeStudents: refreshed.result.activeStudents,
        });

        this.response.body = serializeTeacherPortrait({
            courseId: tid.toHexString(),
            courseTitle: String(course.title || ''),
            persisted: true,
            config: refreshed.config,
            result: refreshed.result,
            identitiesByUid: latestIdentities,
            candidateSources: candidates,
        });
    }
}

class CoursePortraitCsvHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const course = await loadCourseOrThrow(domainId, tid);
        await assertCanManageCoursePortrait(this, domainId, course);

        const now = new Date();
        const doc = await loadCoursePortraitDoc(domainId, tid);
        let config: CoursePortraitConfig;
        let result: CoursePortraitResult;
        let identitiesByUid: Map<number, StudentIdentityView>;

        if (doc) {
            config = doc.config;
            result = doc.result;
            identitiesByUid = await loadStudentIdentitiesByUids(
                domainId,
                doc.result.students.map((s) => s.uid),
            );
        } else {
            const candidates = await listCandidatePortraitSources(domainId, this.user, course, now);
            config = initialPortraitConfig(candidates, this.user._id, now, 'export');
            const computed = await computePortraitAndIdentities(domainId, course, config, now);
            result = computed.result;
            identitiesByUid = computed.identitiesByUid;
        }

        const clusterNameById = new Map<string, string>();
        for (const c of result.clusters) {
            clusterNameById.set(c.clusterId, c.name);
        }

        const headers = [
            '学号',
            '姓名',
            '账号',
            '人格类型',
            '趣味特别奖',
            '参与必做次数',
            '已截止必做总数',
            '平均得分率(%)',
            '动手响应度(%)',
            'DDL压哨指数(%)',
            '夜猫子指数(%)',
            '攻坚韧性(%)',
            '主动拓展度(%)',
            '成长走势',
            '速通命中作业数',
            '最快连过秒数',
            '显著特点',
        ];

        const sortedStudents = [...result.students].sort((a, b) => {
            const sidA = identitiesByUid.get(a.uid)?.studentId ?? '';
            const sidB = identitiesByUid.get(b.uid)?.studentId ?? '';
            if (sidA && sidB && sidA !== sidB) return sidA.localeCompare(sidB, 'zh-CN');
            if (sidA !== sidB) return sidA ? -1 : 1;
            return a.uid - b.uid;
        });

        const rows = sortedStudents.map((st) => {
            const idInfo = identitiesByUid.get(st.uid);
            const archetypeName = clusterNameById.get(st.clusterId)
                ?? config.archetypeOverrides[st.archetypeId]?.name
                ?? PORTRAIT_ARCHETYPE_DEFAULTS[st.archetypeId].name;
            const awardText = st.awards.map((a) => a.title).join('；');
            const pctNum = (val: number) => Math.round(val * 1000) / 10;
            return [
                idInfo?.studentId ?? '',
                idInfo?.realName ?? '',
                idInfo?.uname ?? `UID ${st.uid}`,
                archetypeName,
                awardText,
                st.rawMetrics.participatedRequiredCount,
                st.rawMetrics.closedRequiredCount,
                st.rawMetrics.avgScoreRatio === null ? '' : pctNum(st.rawMetrics.avgScoreRatio),
                pctNum(st.features.responsiveness),
                pctNum(st.features.deadlineRush),
                pctNum(st.features.nightOwl),
                pctNum(st.features.grit),
                pctNum(st.features.extension),
                st.features.growthTrend,
                st.speedBurst ? st.speedBurst.hitSetCount : 0,
                st.speedBurst ? st.speedBurst.fastestSpanSec : '',
                st.highlights.join(' '),
            ];
        });

        logger.info('Course portrait CSV exported domain=%s course=%s actor=%d rows=%d', domainId, tid, this.user._id, rows.length);
        this.response.type = 'text/csv';
        this.response.disposition = `attachment; filename="course-portrait-${tid}.csv"`;
        this.response.body = csvTable(headers, rows);
    }
}

export async function apply(ctx: { Route: (...args: unknown[]) => void }) {
    ctx.Route('course_portrait', '/course/:tid/portrait', CoursePortraitHandler);
    ctx.Route('course_portrait_config', '/course/:tid/portrait/config', CoursePortraitConfigHandler);
    ctx.Route('course_portrait_refresh', '/course/:tid/portrait/refresh', CoursePortraitRefreshHandler);
    ctx.Route('course_portrait_csv', '/course/:tid/portrait.csv', CoursePortraitCsvHandler);
}
