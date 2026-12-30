import { Logger } from '@hydrooj/utils';
import { readStoredSetConfig } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { ContestNotFoundError, localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import * as contest from '../model/contest';
import { findCoursesBoundToExam, readStoredCourseExam, supportsCourseExam, type CourseExamBinding } from './course-exam';
import {
    buildCourseExamCompletionResolution,
    isCourseExamCompleteFromStatus,
    isCourseExamEnded,
    shouldSettleCourseExam,
    type CourseExamCompleteStatus,
    type CourseExamCompletionResolution,
} from './course-exam-complete';
import { isCourseVideoComplete, listCourseVideos, studentVisibleVideos } from './course-video';
import {
    canOpenExamPaperAfterFail,
    examPaperPidsForCompletion,
    isExamPaperFinalized,
    isExamPaperStarted,
    isExamPaperUnstartedClosed,
    isExamPaperWindowClosed,
    isSameExamAttempt,
} from './exam-paper';

const logger = new Logger('course-exam-gate');

export interface CourseExamWatchProgress {
    done: number;
    total: number;
    remaining: number;
    remainingTitles: string[];
    reason: 'no_confirmed_videos' | 'percent' | 'chapter' | 'all' | null;
    passed: boolean;
}

export interface CourseExamGateUser {
    _id: number;
    own(doc: any): boolean;
    hasPerm(...perm: bigint[]): boolean;
    hasPriv(...priv: number[]): boolean;
}

export interface CourseExamGateContest {
    _id?: ObjectId;
    docId: any;
    rule?: string;
    owner: number;
    maintainer?: number[];
    setConfig?: unknown;
}

export function computeCourseExamWatchProgress(dag, progress, gate: CourseExamBinding): CourseExamWatchProgress {
    const listed = listCourseVideos(dag);
    const scoped = gate.gate === 'chapter'
        ? listed.filter((item) => item.chapterId === gate.chapterId)
        : listed;
    const videos = studentVisibleVideos(scoped.map((item) => item.video));
    const rows = new Map();
    for (const row of progress || []) {
        rows.set(`${row.videoId}:${row.contentRevision}`, row);
    }
    const incomplete = [];
    let done = 0;
    for (const video of videos) {
        const row = rows.get(`${video.id}:${video.contentRevision}`);
        const complete = Boolean(row?.completedAt) || (row ? isCourseVideoComplete(row.ranges || [], video.durationMs) : false);
        if (complete) done++;
        else incomplete.push(video);
    }
    const total = videos.length;
    if (total === 0) {
        return {
            done: 0,
            total,
            remaining: 0,
            remainingTitles: [],
            reason: 'no_confirmed_videos',
            passed: false,
        };
    }
    let passed = done === total;
    let remaining = total - done;
    if (gate.gate === 'percent') {
        passed = Math.floor((100 * done) / total) >= gate.percent;
        remaining = Math.max(0, Math.ceil((gate.percent * total) / 100) - done);
    } else if (gate.gate === 'all') {
        passed = done === total;
        remaining = total - done;
    }
    const useful = incomplete.slice(0, remaining).map((video) => video.title);
    return {
        done,
        total,
        remaining,
        remainingTitles: useful,
        reason: passed ? null : gate.gate === 'percent' ? 'percent' : gate.gate === 'chapter' ? 'chapter' : 'all',
        passed,
    };
}

export async function assertCourseExamWatchGate(params: {
    domainId: string;
    user: CourseExamGateUser;
    contest: CourseExamGateContest;
}): Promise<void> {
    const { PERM, PRIV } = require('../model/builtin');
    const { canManageCourse, courseAccessibleTo, courseUserGroupIds, isCourseHidden } = require('./course-access');
    const { isActiveTeachCollaboratorForContestDoc } = require('./teach-permissions');
    const { loadUserCourseProgress } = require('../model/course-video-progress');
    const courses = await findCoursesBoundToExam(params.domainId, params.contest.docId);
    if (courses.length === 0) return;
    if (courses.length > 1) {
        throw new ValidationError('courseExamContestId', null, localizedErrorText`这场考试已绑定其它课程`);
    }
    const course = courses[0];
    const binding = readStoredCourseExam(course.courseExam);
    if (!supportsCourseExam(params.contest)) {
        throw new ValidationError('courseExamContestId', null, localizedErrorText`该考试不是选择题考试`);
    }
    const configured = params.contest.setConfig === undefined ? null : readStoredSetConfig(params.contest);
    const editPermission = configured?.purpose === 'homework' ? PERM.PERM_EDIT_HOMEWORK : PERM.PERM_EDIT_CONTEST;
    if (
        canManageCourse(params.user, course, PERM.PERM_EDIT_COURSE)
        || params.user.own(params.contest)
        || params.user.hasPerm(editPermission)
        || params.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
        || await isActiveTeachCollaboratorForContestDoc(params.domainId, params.user._id, params.contest)
    ) return;
    if (isCourseHidden(course)) {
        throw new ValidationError('tid', null, localizedErrorText`该课程已隐藏`);
    }
    const groups = await courseUserGroupIds(params.domainId, params.user._id);
    if (!await courseAccessibleTo(params.domainId, params.user._id, course, groups, false)) {
        throw new ValidationError('tid', null, localizedErrorText`你不在该课程的可见范围内`);
    }
    const tsdoc = await contest.getStatus(params.domainId, params.contest.docId, params.user._id);
    if (tsdoc?.attend) return;
    const docs = await loadUserCourseProgress(params.domainId, course.docId, params.user._id);
    const progress = computeCourseExamWatchProgress(course.dag, docs, binding);
    if (!progress.passed) {
        if (progress.total === 0 || progress.reason === 'no_confirmed_videos') {
            throw new ValidationError('courseExam', null, localizedErrorText`还不能参加考试`);
        }
        throw new ValidationError('courseExam', null, localizedErrorText`还不能参加考试，还需看完 ${progress.remaining} 个视频`);
    }
}

function legacyCourseExamState(tdoc: Tdoc, tsdoc: CourseExamCompleteStatus | null | undefined, now: Date) {
    const attended = Boolean(tsdoc?.attend);
    const started = isExamPaperStarted(tsdoc);
    const windowClosed = isExamPaperWindowClosed(tdoc, tsdoc, now);
    const hasActiveAttempt = started && !isExamPaperFinalized(tsdoc) && !windowClosed;
    const ended = !hasActiveAttempt && (isCourseExamEnded(tdoc.endAt, now) || isExamPaperUnstartedClosed(tdoc, tsdoc, now));
    const complete = isCourseExamCompleteFromStatus(tdoc, tsdoc);
    const hasPids = examPaperPidsForCompletion(tdoc, tsdoc).length > 0;
    const settle = shouldSettleCourseExam({
        complete,
        attend: attended,
        started,
        windowClosed,
        examRule: tdoc.rule === 'exam',
        hasPids,
        finalized: isExamPaperFinalized(tsdoc),
    });
    const resolution = buildCourseExamCompletionResolution({
        complete,
        attended,
        windowClosed,
        ended,
        canRetake: canOpenExamPaperAfterFail(tdoc, tsdoc, now),
        contestId: tdoc.docId,
    });
    return { settle, resolution };
}

export async function resolveCourseExamCompletion(params: {
    domainId: string;
    contestId: ObjectId;
    uid: number;
    now?: Date;
}): Promise<CourseExamCompletionResolution> {
    const now = params.now ?? new Date();
    let tdoc;
    try {
        tdoc = await contest.get(params.domainId, params.contestId);
    } catch (error) {
        if (error instanceof ContestNotFoundError) {
            return buildCourseExamCompletionResolution({
                missingContest: true,
                complete: false,
                attended: false,
                windowClosed: false,
                contestId: params.contestId,
            });
        }
        throw error;
    }
    const tsdoc = await contest.getStatus(params.domainId, params.contestId, params.uid);
    if (tdoc.setConfig !== undefined) {
        if (readStoredSetConfig(tdoc).publication !== 'published') {
            return buildCourseExamCompletionResolution({ missingContest: true, complete: false,
                attended: Boolean(tsdoc?.attend), windowClosed: false, contestId: params.contestId });
        }
        const { loadFormalCourseExamState } = require('./course-exam-set') as typeof import('./course-exam-set');
        const state = await loadFormalCourseExamState(params.domainId, params.contestId, params.uid, now);
        return buildCourseExamCompletionResolution({
            complete: state.complete,
            attended: Boolean(tsdoc?.attend) || state.current !== null,
            windowClosed: state.windowClosed,
            ended: state.ended,
            canRetake: state.canRetake,
            contestId: params.contestId,
        });
    }
    const initial = legacyCourseExamState(tdoc, tsdoc, now);
    if (!initial.settle) return initial.resolution;

    const { domainId, contestId, uid } = params;
    const { finalizePaperForUser, withLegacyExamParticipant } = require('../handler/paper') as typeof import('../handler/paper');
    return withLegacyExamParticipant(domainId, contestId, uid, async () => {
        const [current, latest] = await Promise.all([contest.get(domainId, contestId), contest.getStatus(domainId, contestId, uid)]);
        if (current.setConfig !== undefined) throw new ValidationError('contest', null, localizedErrorText`考试设置已改变，请刷新后重试。`);
        const live = legacyCourseExamState(current, latest, now);
        const sameAttempt = isSameExamAttempt(tsdoc, latest);
        if (!sameAttempt || !live.settle) {
            logger.info('Course exam completion domain=%s contest=%s uid=%d stage=settle-on-read skipped=%s',
                domainId, contestId, uid, sameAttempt ? 'no_longer_due' : 'attempt_changed');
            return live.resolution;
        }
        await finalizePaperForUser(domainId, contestId, uid, {
            tdoc: current,
            requestedAt: now,
            expectedAttempt: latest,
            closeReason: 'timeout',
            source: 'course_exam_timeout',
        });
        const settled = await contest.getStatus(domainId, contestId, uid);
        logger.info('Course exam completion domain=%s contest=%s uid=%d stage=settle-on-read wrote=%s',
            domainId, contestId, uid, isExamPaperFinalized(settled));
        return legacyCourseExamState(current, settled, now).resolution;
    });
}

export async function hasCompletedCourseExam(params: {
    domainId: string;
    contestId: ObjectId;
    uid: number;
    now?: Date;
}): Promise<boolean> {
    const resolved = await resolveCourseExamCompletion(params);
    return resolved.complete;
}
