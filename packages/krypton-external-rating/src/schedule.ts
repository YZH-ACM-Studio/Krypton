/**
 * Daily CF / Nowcoder refresh. Profile and ranking GETs still do not fetch.
 * One user's failure is logged and does not skip the rest. A site fetch
 * failure keeps the last successful rating inside fetchBoth.
 */
import { isHandleUnset, parseUserExternalRatingState, type UserExternalRatingState } from './types';

export const SCHEDULED_EXTERNAL_RATING_GAP_MS = 1000;

export interface ScheduledExternalRatingUser {
    _id: number;
    externalRating?: unknown;
}

export interface ScheduledExternalRatingResult {
    users: number;
    saved: number;
    failed: number;
}

export interface ScheduledExternalRatingDeps {
    refresh(uid: number, state: UserExternalRatingState, now: Date): Promise<UserExternalRatingState>;
    gapMs?: number;
    sleep?: (ms: number) => Promise<void>;
    signal?: AbortSignal;
    clock?: () => Date;
}

function logStage(stage: string, detail: string, failed = false): void {
    const line = `krypton-external-rating.schedule stage=${stage} ${detail}`;
    if (failed || stage === 'user_fail') console.error(line);
    else console.info(line);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

function readTimestamp(source: Date | (() => Date)): Date {
    const value = typeof source === 'function' ? source() : source;
    if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
        throw new TypeError('scheduled external rating refresh requires a valid timestamp');
    }
    return value;
}

export async function refreshExternalRatingBatch(
    users: AsyncIterable<ScheduledExternalRatingUser> | Iterable<ScheduledExternalRatingUser>,
    now: Date | (() => Date),
    deps: ScheduledExternalRatingDeps,
): Promise<ScheduledExternalRatingResult> {
    const timeSource: Date | (() => Date) = deps.clock ?? now;
    const startedAt = readTimestamp(timeSource);
    const gapMs = deps.gapMs ?? SCHEDULED_EXTERNAL_RATING_GAP_MS;
    if (!Number.isSafeInteger(gapMs) || gapMs < 0) {
        throw new TypeError('scheduled external rating gap must be a non-negative integer');
    }
    const sleep = deps.sleep ?? ((ms: number) => defaultSleep(ms, deps.signal));
    let saved = 0;
    let failed = 0;
    let started = false;
    logStage('start', `at=${startedAt.toISOString()}`);
    for await (const { _id: uid, externalRating } of users) {
        if (deps.signal?.aborted) break;
        let state: UserExternalRatingState;
        try {
            if (!Number.isSafeInteger(uid) || uid <= 0) throw new TypeError('bad_uid');
            state = parseUserExternalRatingState(externalRating);
        } catch (error) {
            failed += 1;
            logStage('user_fail', `uid=${uid} parse=${error}`);
            continue;
        }
        if (isHandleUnset(state.codeforces.handle) && isHandleUnset(state.nowcoder.handle)) continue;
        if (started && gapMs > 0) await sleep(gapMs);
        if (deps.signal?.aborted) break;
        started = true;
        try {
            const refreshAt = readTimestamp(timeSource);
            await deps.refresh(uid, state, refreshAt);
            saved += 1;
            logStage('user_ok', `uid=${uid}`);
        } catch (error) {
            failed += 1;
            logStage('user_fail', `uid=${uid} refresh=${error}`);
        }
    }
    logStage(deps.signal?.aborted ? 'stopped' : 'done', `users=${saved + failed} saved=${saved} failed=${failed}`, failed > 0);
    return { users: saved + failed, saved, failed };
}
