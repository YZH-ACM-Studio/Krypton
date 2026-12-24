import { MongoServerError, ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import type { CoursePortraitConfig, CoursePortraitConfigInput, CoursePortraitResult } from '@hydrooj/common';
import { Context } from '../context';
import { CoursePortraitConflictError, localizedErrorText, TrainingNotFoundError, ValidationError } from '../error';
import { isCourseKind } from '../lib/training-kind';
import db from '../service/db';
import { settleDomainCleanupOperations } from './domain-lifecycle-boundary';
import * as training from './training';

const logger = new Logger('course-portrait');

export const PORTRAIT_STALE_MS = 10 * 60_000;

export interface CoursePortraitDoc {
    _id: ObjectId;
    domainId: string;
    courseId: ObjectId;
    config: CoursePortraitConfig;
    result: CoursePortraitResult;
}

export const coursePortraitColl = db.collection<CoursePortraitDoc>('course.portraits');

const courseLocks = new Map<string, Promise<void>>();

export async function withCoursePortraitBoundary<T>(
    domainId: string,
    courseId: ObjectId,
    work: () => Promise<T>,
): Promise<T> {
    const key = `${domainId}:${courseId.toHexString()}`;
    const prev = courseLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = prev.then(() => gate);
    courseLocks.set(key, tail);
    await prev;
    try {
        return await work();
    } finally {
        release();
        if (courseLocks.get(key) === tail) {
            courseLocks.delete(key);
        }
    }
}

export async function loadCoursePortraitDoc(
    domainId: string,
    courseId: ObjectId,
): Promise<CoursePortraitDoc | null> {
    return coursePortraitColl.findOne({ domainId, courseId });
}

export async function isCoursePortraitPublished(
    domainId: string,
    courseId: ObjectId,
): Promise<boolean> {
    const doc = await coursePortraitColl.findOne(
        { domainId, courseId },
        { projection: { 'config.published': 1 } },
    );
    return Boolean(doc?.config?.published === true);
}

export function isPortraitResultStale(doc: CoursePortraitDoc, now = new Date()): boolean {
    const computedAt = doc.result?.computedAt;
    if (!(computedAt instanceof Date) || Number.isNaN(computedAt.getTime())) return true;
    return now.getTime() - computedAt.getTime() > PORTRAIT_STALE_MS;
}

function casConflictError() {
    return new CoursePortraitConflictError();
}

async function assertCourseExists(domainId: string, courseId: ObjectId): Promise<void> {
    const tdoc = await training.get(domainId, courseId);
    if (!isCourseKind(tdoc.kind)) throw new TrainingNotFoundError(domainId, courseId);
}

export async function saveCoursePortraitCas(params: {
    domainId: string;
    courseId: ObjectId;
    actorUid: number;
    now: Date;
    input: CoursePortraitConfigInput;
    compute: (config: CoursePortraitConfig, existing: CoursePortraitDoc | null) => Promise<CoursePortraitResult>;
    verifyCourseExists?: () => Promise<void>;
}): Promise<CoursePortraitDoc> {
    return withCoursePortraitBoundary(params.domainId, params.courseId, async () => {
        const existing = await loadCoursePortraitDoc(params.domainId, params.courseId);
        const currentRevision = existing?.config.revision ?? 0;
        if (params.input.expectedRevision !== currentRevision) {
            logger.warn(
                'Course portrait CAS mismatch domain=%s course=%s actor=%d expected=%d actual=%d',
                params.domainId,
                params.courseId,
                params.actorUid,
                params.input.expectedRevision,
                currentRevision,
            );
            throw casConflictError();
        }

        const nextRevision = currentRevision + 1;
        const nextConfig: CoursePortraitConfig = {
            sources: params.input.sources.map((s) => ({ tid: s.tid, optional: s.optional })),
            requestedK: params.input.requestedK,
            published: params.input.published,
            showSpeedBurstAward: params.input.showSpeedBurstAward,
            archetypeOverrides: { ...params.input.archetypeOverrides },
            revision: nextRevision,
            updatedAt: params.now,
            updatedBy: params.actorUid,
        };

        const verifyCourse = !existing
            ? (params.verifyCourseExists ?? (() => assertCourseExists(params.domainId, params.courseId)))
            : null;
        if (verifyCourse) {
            await verifyCourse();
        }

        const nextResult = await params.compute(nextConfig, existing);

        if (!existing) {
            if (verifyCourse) {
                await verifyCourse();
            }
            const created: CoursePortraitDoc = {
                _id: new ObjectId(),
                domainId: params.domainId,
                courseId: params.courseId,
                config: nextConfig,
                result: nextResult,
            };
            try {
                await coursePortraitColl.insertOne(created);
            } catch (error) {
                if (error instanceof MongoServerError && error.code === 11000) {
                    throw casConflictError();
                }
                if ((error as { code?: unknown })?.code === 11000) {
                    throw casConflictError();
                }
                throw error;
            }
            logger.info(
                'Course portrait created domain=%s course=%s actor=%d rev=%d published=%s sources=%d active=%d',
                params.domainId,
                params.courseId,
                params.actorUid,
                nextRevision,
                String(nextConfig.published),
                nextConfig.sources.length,
                nextResult.activeStudents,
            );
            return created;
        }

        const writeResult = await coursePortraitColl.updateOne(
            {
                domainId: params.domainId,
                courseId: params.courseId,
                'config.revision': params.input.expectedRevision,
            },
            {
                $set: {
                    config: nextConfig,
                    result: nextResult,
                },
            },
        );
        if (writeResult.matchedCount !== 1) {
            throw casConflictError();
        }
        logger.info(
            'Course portrait updated domain=%s course=%s actor=%d rev=%d published=%s sources=%d active=%d',
            params.domainId,
            params.courseId,
            params.actorUid,
            nextRevision,
            String(nextConfig.published),
            nextConfig.sources.length,
            nextResult.activeStudents,
        );
        return {
            ...existing,
            config: nextConfig,
            result: nextResult,
        };
    });
}

export async function refreshCoursePortraitResult(params: {
    domainId: string;
    courseId: ObjectId;
    actorUid: number;
    now: Date;
    compute: (config: CoursePortraitConfig) => Promise<CoursePortraitResult>;
    defaultInitialConfig?: () => Promise<CoursePortraitConfig>;
    verifyCourseExists?: () => Promise<void>;
    onlyIfStale?: boolean;
    force?: boolean;
}): Promise<CoursePortraitDoc> {
    const lockKey = `${params.domainId}:${params.courseId.toHexString()}`;
    const waitedForLock = courseLocks.has(lockKey);
    return withCoursePortraitBoundary(params.domainId, params.courseId, async () => {
        const existing = await loadCoursePortraitDoc(params.domainId, params.courseId);
        if (!existing) {
            const verifyCourse = params.verifyCourseExists ?? (() => assertCourseExists(params.domainId, params.courseId));
            await verifyCourse();
            if (!params.defaultInitialConfig) {
                throw new ValidationError('portrait', null, localizedErrorText`请先选择并保存画像作业配置`);
            }
            const initialConfig = await params.defaultInitialConfig();
            const result = await params.compute(initialConfig);
            await verifyCourse();
            const created: CoursePortraitDoc = {
                _id: new ObjectId(),
                domainId: params.domainId,
                courseId: params.courseId,
                config: initialConfig,
                result,
            };
            try {
                await coursePortraitColl.insertOne(created);
                return created;
            } catch (error) {
                if ((error as { code?: unknown })?.code === 11000) {
                    const current = await loadCoursePortraitDoc(params.domainId, params.courseId);
                    if (current) return current;
                }
                throw error;
            }
        }

        const shouldRecheckStaleness = params.onlyIfStale === true || (waitedForLock && params.force !== true);
        if (shouldRecheckStaleness && !isPortraitResultStale(existing, params.now)) {
            logger.info(
                'Course portrait refresh skipped because result is already fresh domain=%s course=%s actor=%d rev=%d',
                params.domainId,
                params.courseId,
                params.actorUid,
                existing.config.revision,
            );
            return existing;
        }

        const refreshed = await params.compute(existing.config);
        const writeResult = await coursePortraitColl.updateOne(
            {
                domainId: params.domainId,
                courseId: params.courseId,
                'config.revision': existing.config.revision,
            },
            {
                $set: { result: refreshed },
            },
        );
        if (writeResult.matchedCount !== 1) {
            logger.warn(
                'Course portrait refresh CAS mismatch domain=%s course=%s actor=%d expected=%d',
                params.domainId,
                params.courseId,
                params.actorUid,
                existing.config.revision,
            );
            throw casConflictError();
        }
        logger.info(
            'Course portrait refreshed domain=%s course=%s actor=%d rev=%d active=%d',
            params.domainId,
            params.courseId,
            params.actorUid,
            existing.config.revision,
            refreshed.activeStudents,
        );
        return {
            ...existing,
            result: refreshed,
        };
    });
}

export async function deleteCoursePortrait(domainId: string, courseId: ObjectId): Promise<void> {
    await withCoursePortraitBoundary(domainId, courseId, async () => {
        await coursePortraitColl.deleteMany({ domainId, courseId });
    });
}

export async function ensureIndexes(): Promise<void> {
    await db.ensureIndexes(
        coursePortraitColl,
        { key: { domainId: 1, courseId: 1 }, name: 'unique_course_portrait', unique: true },
    );
}

export async function apply(ctx: Context): Promise<void> {
    await ensureIndexes();
    ctx.on('domain/delete', async (domainId: string) => {
        await settleDomainCleanupOperations(domainId, [() => coursePortraitColl.deleteMany({ domainId })]);
    });
}
