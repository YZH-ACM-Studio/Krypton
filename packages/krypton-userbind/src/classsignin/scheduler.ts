import { Logger } from '@hydrooj/utils';
import type { ObjectId } from 'hydrooj';
import { classSigninSchoolMappingsColl } from '../db';
import type { ClassSigninConflict, ClassSigninSyncSummary } from '../types';
import {
    getClassSigninConfig,
    getSyncSummary,
    isSchoolSynced,
} from './store';
import {
    pushChangedGroupsForDomain,
    runClassSigninSync,
    resolveStudentConflict,
    type PushRunResult,
    type ResolveConflictInput,
    type SyncRunResult,
} from './sync-engine';

const logger = new Logger('userbind.classsignin.scheduler');

export interface SchedulerContextLike {
    on?: (event: string, listener: () => void) => unknown;
    effect?: (callback: () => () => void) => unknown;
}

const activeSyncLocks = new Map<string, Promise<SyncRunResult>>();
const activePushLocks = new Map<string, Promise<PushRunResult>>();
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerRunning = false;
let schedulerGeneration = 0;

export function isSyncRunning(domainId = 'system'): boolean {
    return activeSyncLocks.has(domainId);
}

export async function runSyncNow(
    domainId = 'system',
    options: { forceFullSnapshot?: boolean; forceShadowReport?: boolean; coalesce?: boolean } = {},
): Promise<SyncRunResult> {
    const config = getClassSigninConfig();
    if (config.mode === 'disabled') {
        return {
            status: 'disabled',
            mode: 'disabled',
            pullKind: 'none',
            pulledEntities: 0,
            appliedStudents: 0,
            autoBoundStudents: 0,
            conflictsCreated: 0,
            appliedGroups: 0,
            archivedGroups: 0,
            pushedGroups: 0,
            pushFailedGroups: 0,
            shadowReport: null,
            error: null,
        };
    }

    const existing = activeSyncLocks.get(domainId);
    if (existing) {
        if (options.coalesce) {
            return {
                status: 'busy',
                mode: config.mode,
                pullKind: 'none',
                pulledEntities: 0,
                appliedStudents: 0,
                autoBoundStudents: 0,
                conflictsCreated: 0,
                appliedGroups: 0,
                archivedGroups: 0,
                pushedGroups: 0,
                pushFailedGroups: 0,
                shadowReport: null,
                error: null,
            };
        }
        await existing.catch(() => undefined);
    }

    const task = (async () => {
        const pushWait = activePushLocks.get(domainId);
        if (pushWait) await pushWait.catch(() => undefined);
        return await runClassSigninSync(domainId, {
            forceFullSnapshot: options.forceFullSnapshot,
            forceShadowReport: options.forceShadowReport,
        });
    })();

    activeSyncLocks.set(domainId, task);
    try {
        return await task;
    } finally {
        if (activeSyncLocks.get(domainId) === task) {
            activeSyncLocks.delete(domainId);
        }
    }
}

export async function runPushPassNow(domainId = 'system', groupId?: ObjectId): Promise<PushRunResult> {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled' || !config.pushEnabled) {
        return { status: 'disabled', scanned: 0, pushed: 0, failed: 0, skipped: 0 };
    }

    const previous = activePushLocks.get(domainId);
    const task = (async () => {
        if (previous) await previous.catch(() => undefined);
        return await pushChangedGroupsForDomain(domainId, { groupId });
    })();
    activePushLocks.set(domainId, task);
    try {
        return await task;
    } finally {
        if (activePushLocks.get(domainId) === task) {
            activePushLocks.delete(domainId);
        }
    }
}

export function enqueueGroupPush(domainId = 'system', groupId?: ObjectId): void {
    const config = getClassSigninConfig();
    if (config.mode !== 'enabled' || !config.pushEnabled) return;

    const timer = setTimeout(() => {
        runPushPassNow(domainId, groupId).catch((err) => {
            logger.warn('domain=%s stage=enqueue_group_push error=%s', domainId, err instanceof Error ? err.message : String(err));
        });
    }, 0);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
    }
}

async function listActiveSyncDomains(): Promise<string[]> {
    const domains = await classSigninSchoolMappingsColl.distinct('domainId', { enabled: true });
    if (domains.length === 0) return ['system'];
    return domains.map((d) => String(d));
}

function clearPollTimer(): void {
    if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
    }
}

async function runPeriodicTick(gen: number): Promise<void> {
    if (!schedulerRunning || gen !== schedulerGeneration) return;
    const config = getClassSigninConfig();
    if (config.mode === 'disabled') return;
    const domains = await listActiveSyncDomains();
    if (!schedulerRunning || gen !== schedulerGeneration) return;
    for (const domainId of domains) {
        if (!schedulerRunning || gen !== schedulerGeneration) return;
        await runSyncNow(domainId, { coalesce: true });
    }
}

function scheduleNextPoll(gen: number): void {
    if (!schedulerRunning || gen !== schedulerGeneration) return;
    clearPollTimer();
    const intervalMs = getClassSigninConfig().pollIntervalSeconds * 1000;
    pollTimer = setTimeout(() => {
        pollTimer = null;
        if (!schedulerRunning || gen !== schedulerGeneration) return;
        runPeriodicTick(gen)
            .catch((err) => {
                logger.warn('periodic sync tick failed: %s', err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
                if (!schedulerRunning || gen !== schedulerGeneration) return;
                scheduleNextPoll(gen);
            });
    }, intervalMs);
    if (typeof (pollTimer as { unref?: () => void }).unref === 'function') {
        (pollTimer as { unref: () => void }).unref();
    }
}

export function startClassSigninScheduler(ctx?: SchedulerContextLike): () => void {
    if (schedulerRunning) return stopClassSigninScheduler;
    schedulerRunning = true;
    schedulerGeneration += 1;
    const gen = schedulerGeneration;
    clearPollTimer();

    const kickOff = () => {
        if (!schedulerRunning || gen !== schedulerGeneration) return;
        if (getClassSigninConfig().mode !== 'disabled') {
            runPeriodicTick(gen).catch((err) => {
                logger.warn('initial sync tick failed: %s', err instanceof Error ? err.message : String(err));
            });
        }
        if (!pollTimer && schedulerRunning && gen === schedulerGeneration) scheduleNextPoll(gen);
    };

    if (ctx?.on) {
        ctx.on('app/started', kickOff);
    } else {
        scheduleNextPoll(gen);
    }

    if (ctx?.effect) {
        ctx.effect(() => stopClassSigninScheduler);
    }

    return stopClassSigninScheduler;
}

export function stopClassSigninScheduler(): void {
    schedulerRunning = false;
    schedulerGeneration += 1;
    clearPollTimer();
}

export { getSyncSummary, isSchoolSynced, resolveStudentConflict };
export type { ClassSigninConflict, ClassSigninSyncSummary, PushRunResult, ResolveConflictInput, SyncRunResult };
