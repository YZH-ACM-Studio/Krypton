/**
 * Canonical persist path for CF / Nowcoder handles, publicShow flags, and
 * server-owned rating snapshots. One extra field on the Hydro `user`
 * document (`externalRating`). Unbound students have no write entry (G2).
 */
import {
    AccountStateConflictError,
    CreateError as Err,
    ForbiddenError,
    PERM,
    PRIV,
    PermissionError,
    UserModel,
    UserNotFoundError,
    ValidationError,
    localizedErrorText,
} from 'hydrooj';
import {
    ExternalRatingRefreshRateLimitError,
    fetchBoth,
    type FetchedHistory,
} from './fetch';
import { upsertPoints } from './history';
import {
    EXTERNAL_RATING_ACCOUNT_KEYS,
    EXTERNAL_RATING_SITES,
    USER_EXTERNAL_RATING_KEY,
    isExternalRatingSiteId,
    isHandleUnset,
    parseUserExternalRatingState,
    sameExternalRatingHandle,
    snapshotAfterHandleChange,
    withSiteSnapshot,
    type ExternalRatingSiteId,
    type UserExternalRatingState,
} from './types';
import { assertClientMayNotSetSnapshotFields, normalizeCfHandle, normalizeNowcoderName, parsePublicFlag } from './validate';

export type { ExternalRatingSiteId, UserExternalRatingState } from './types';
export { USER_EXTERNAL_RATING_KEY } from './types';
export const EXTERNAL_RATING_LAST_ATTEMPT_KEY = 'externalRatingLastAttemptAt' as const;

export const ExternalRatingUnboundError = Err(
    'ExternalRatingUnboundError',
    ForbiddenError,
    '未绑定学生不能填写外站账号',
    403,
);

export interface ExternalRatingActor {
    _id: number;
    hasPerm(perm: bigint): boolean;
    hasPriv(priv: number): boolean;
}

export type ExternalRatingHandleInput = Partial<Record<ExternalRatingSiteId, string | null>>;

export type ExternalRatingFlagInput = Partial<Record<ExternalRatingSiteId, { publicShow?: boolean }>>;

export interface SelfRefreshCooldownInput {
    now: Date;
    minIntervalMs: number;
}

export interface SaveExternalRatingHandlesAndFlagsInput {
    actor: ExternalRatingActor;
    targetUid: number;
    domainId: string;
    handles?: ExternalRatingHandleInput;
    flags?: ExternalRatingFlagInput;
    selfRefreshCooldown?: SelfRefreshCooldownInput;
}

interface HydroGlobal {
    Hydro?: {
        model?: {
            userbind?: unknown;
        };
    };
}

interface UserbindBoundLookup {
    findStudentByUserId(domainId: string, userId: number): Promise<{ boundUserId?: number | null } | null>;
}

function logStage(stage: string, detail: string): void {
    console.info(`krypton-external-rating.model stage=${stage} ${detail}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value instanceof Date) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function assertUid(uid: unknown, field: string): number {
    if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0) {
        throw new ValidationError(field, null, localizedErrorText`无效用户`);
    }
    return uid;
}

function assertDomainId(domainId: unknown): string {
    if (typeof domainId !== 'string' || !domainId.trim()) {
        throw new ValidationError('domainId', null, localizedErrorText`无效域`);
    }
    return domainId;
}

function assertActor(actor: ExternalRatingActor): void {
    if (!actor || typeof actor !== 'object') {
        throw new TypeError('actor is required');
    }
    if (typeof actor.hasPerm !== 'function' || typeof actor.hasPriv !== 'function') {
        throw new TypeError('actor.hasPerm/hasPriv is unavailable');
    }
    assertUid(actor._id, 'actor');
}

function userbindOrThrow(): UserbindBoundLookup {
    const userbind = (globalThis as HydroGlobal).Hydro?.model?.userbind;
    if (!userbind || typeof userbind !== 'object') {
        throw new TypeError('userbind.findStudentByUserId is unavailable');
    }
    const bridge = userbind as UserbindBoundLookup;
    if (typeof bridge.findStudentByUserId !== 'function') {
        throw new TypeError('userbind.findStudentByUserId is unavailable');
    }
    return bridge;
}

export function canEditOthersExternalRating(actor: ExternalRatingActor): boolean {
    assertActor(actor);
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_USERBIND_MANAGE_STUDENTS);
}

async function assertBoundStudent(domainId: string, uid: number): Promise<void> {
    const student = await userbindOrThrow().findStudentByUserId(domainId, uid);
    if (!student || student.boundUserId !== uid) {
        logStage('unbound', `domainId=${domainId} uid=${uid}`);
        throw new ExternalRatingUnboundError();
    }
}

async function assertCanWrite(actor: ExternalRatingActor, domainId: string, targetUid: number): Promise<void> {
    assertActor(actor);
    const domain = assertDomainId(domainId);
    const uid = assertUid(targetUid, 'targetUid');
    if (actor._id !== uid && !canEditOthersExternalRating(actor)) {
        throw new PermissionError(PERM.PERM_USERBIND_MANAGE_STUDENTS);
    }
    await assertBoundStudent(domain, uid);
}

function assertOnlySiteKeys(record: Record<string, unknown>, field: string): void {
    for (const key of Object.keys(record)) {
        if (!isExternalRatingSiteId(key)) {
            throw new ValidationError(`${field}.${key}`, null, localizedErrorText`未知外站`);
        }
    }
}

function normalizeSiteHandle(site: ExternalRatingSiteId, raw: unknown): string {
    return site === 'codeforces' ? normalizeCfHandle(raw) : normalizeNowcoderName(raw);
}

async function readRating(uid: number): Promise<unknown> {
    const id = assertUid(uid, 'uid');
    const udoc = await UserModel.coll.findOne({ _id: id }, { projection: { [USER_EXTERNAL_RATING_KEY]: 1 } });
    if (!udoc) throw new UserNotFoundError(id);
    return udoc[USER_EXTERNAL_RATING_KEY];
}

// One Hydro process. Keep account changes and the two collection writes in
// order for this user, without waiting for other users or external requests.
const ratingWrites = new Map<number, Promise<void>>();

async function withRatingWrite<T>(uid: number, work: () => Promise<T>): Promise<T> {
    const previous = ratingWrites.get(uid);
    const { promise: current, resolve: release } = Promise.withResolvers<void>();
    ratingWrites.set(uid, current);
    await previous;
    try {
        return await work();
    } finally {
        release();
        if (ratingWrites.get(uid) === current) ratingWrites.delete(uid);
    }
}

async function writeRating(
    uid: number, match: Record<string, unknown>, fields: Record<string, unknown>,
): Promise<UserExternalRatingState | null> {
    const updated = await UserModel.coll.findOneAndUpdate(
        { _id: uid, ...match },
        { $set: fields },
        { returnDocument: 'after', projection: { [USER_EXTERNAL_RATING_KEY]: 1, uname: 1, mail: 1, unameLower: 1, mailLower: 1 } },
    );
    if (!updated) return null;
    if (typeof UserModel._deleteUserCache === 'function') UserModel._deleteUserCache(updated);
    return parseUserExternalRatingState(updated[USER_EXTERNAL_RATING_KEY]);
}

function normalizeCooldown(input: SelfRefreshCooldownInput | undefined): { now: Date; cutoff: Date } | null {
    if (!input) return null;
    if (!(input.now instanceof Date) || Number.isNaN(input.now.getTime())) {
        throw new TypeError('selfRefreshCooldown.now must be a valid Date');
    }
    if (typeof input.minIntervalMs !== 'number' || !Number.isFinite(input.minIntervalMs) || input.minIntervalMs < 0) {
        throw new TypeError('selfRefreshCooldown.minIntervalMs must be a non-negative finite number');
    }
    return {
        now: input.now,
        cutoff: new Date(input.now.getTime() - input.minIntervalMs),
    };
}

function isCooldownBlockedValue(rawLastAttemptAt: unknown, cutoff: Date): boolean {
    if (rawLastAttemptAt == null) return false;
    if (rawLastAttemptAt instanceof Date && !Number.isNaN(rawLastAttemptAt.getTime())) {
        return rawLastAttemptAt.getTime() > cutoff.getTime();
    }
    // Fail closed on corrupt non-Date truthy values so they neither bypass
    // cooldown nor get misclassified as CAS conflicts.
    return true;
}

function applyHandleWrites(current: UserExternalRatingState, handles: unknown): UserExternalRatingState {
    if (handles === undefined) return current;
    assertClientMayNotSetSnapshotFields(handles);
    if (!isPlainObject(handles)) {
        throw new ValidationError('handles', null, localizedErrorText`handles 必须是对象`);
    }
    assertOnlySiteKeys(handles, 'handles');
    let next = current;
    for (const site of EXTERNAL_RATING_SITES) {
        if (!Object.hasOwn(handles, site)) continue;
        const raw = handles[site];
        if (raw === undefined) continue;
        const handle = normalizeSiteHandle(site, raw);
        next = withSiteSnapshot(next, site, snapshotAfterHandleChange(next[site], site, handle));
    }
    return next;
}

function applyFlagWrites(current: UserExternalRatingState, flags: unknown): UserExternalRatingState {
    if (flags === undefined) return current;
    assertClientMayNotSetSnapshotFields(flags);
    if (!isPlainObject(flags)) {
        throw new ValidationError('flags', null, localizedErrorText`flags 必须是对象`);
    }
    assertOnlySiteKeys(flags, 'flags');
    let next = current;
    for (const site of EXTERNAL_RATING_SITES) {
        if (!Object.hasOwn(flags, site)) continue;
        const raw = flags[site];
        if (raw === undefined) continue;
        assertClientMayNotSetSnapshotFields(raw);
        if (!isPlainObject(raw)) {
            throw new ValidationError(`flags.${site}`, null, localizedErrorText`公开开关必须是对象`);
        }
        for (const key of Object.keys(raw)) {
            if (key !== 'publicShow') {
                throw new ValidationError(`flags.${site}.${key}`, null, localizedErrorText`未知公开开关字段`);
            }
        }
        if (!Object.hasOwn(raw, 'publicShow')) continue;
        const publicShow = parsePublicFlag(raw.publicShow);
        if (publicShow === true && isHandleUnset(next[site].handle)) {
            throw new ValidationError(`${site}.publicShow`, null, localizedErrorText`未填写账号不能公开`);
        }
        next = withSiteSnapshot(next, site, { ...next[site], publicShow });
    }
    return next;
}

/** Missing `externalRating` is all-hidden defaults. Corrupt stored data fails closed. */
export async function loadState(uid: number): Promise<UserExternalRatingState> {
    return parseUserExternalRatingState(await readRating(uid));
}

/**
 * Persist handles and publicShow only. Client-supplied rating / fetchedAt /
 * lastError are rejected. Handle change clears that site's snapshot (G8).
 */
export async function saveHandlesAndFlags(input: SaveExternalRatingHandlesAndFlagsInput): Promise<UserExternalRatingState> {
    if (!input || typeof input !== 'object') {
        throw new TypeError('saveHandlesAndFlags input is required');
    }
    const targetUid = assertUid(input.targetUid, 'targetUid');
    const cooldown = normalizeCooldown(input.selfRefreshCooldown);
    await assertCanWrite(input.actor, input.domainId, targetUid);
    assertClientMayNotSetSnapshotFields({ handles: input.handles, flags: input.flags });
    const raw = await readRating(targetUid);
    const current = parseUserExternalRatingState(raw);
    const next = applyFlagWrites(applyHandleWrites(current, input.handles), input.flags);
    const match: Record<string, unknown> = {};
    const fields: Record<string, unknown> = {};
    if (raw == null) {
        match[USER_EXTERNAL_RATING_KEY] = null;
        fields[USER_EXTERNAL_RATING_KEY] = next;
    }
    // Keep the account form and the canonical settings in the same update.
    for (const site of EXTERNAL_RATING_SITES) {
        const handle = next[site].handle;
        const writeHandle = raw == null || input.handles?.[site] !== undefined;
        const writeFlag = (writeHandle && isHandleUnset(handle)) || Object.hasOwn(input.flags?.[site] ?? {}, 'publicShow');
        if (writeHandle) fields[EXTERNAL_RATING_ACCOUNT_KEYS[site].handle] = handle;
        if (writeFlag || raw == null) fields[EXTERNAL_RATING_ACCOUNT_KEYS[site].publicShow] = next[site].publicShow;
        if (raw == null || (!writeHandle && !writeFlag)) continue;
        const key = `${USER_EXTERNAL_RATING_KEY}.${site}`;
        match[`${key}.handle`] = current[site].handle;
        if (writeHandle) fields[`${key}.handle`] = handle;
        if (writeFlag) fields[`${key}.publicShow`] = next[site].publicShow;
        if (!sameExternalRatingHandle(site, current[site].handle, handle)) {
            fields[`${key}.rating`] = null;
            fields[`${key}.fetchedAt`] = null;
            fields[`${key}.lastError`] = null;
        }
    }
    if (cooldown) {
        match.$or = [
            { [EXTERNAL_RATING_LAST_ATTEMPT_KEY]: { $exists: false } },
            { [EXTERNAL_RATING_LAST_ATTEMPT_KEY]: null },
            { [EXTERNAL_RATING_LAST_ATTEMPT_KEY]: { $lte: cooldown.cutoff } },
        ];
        fields[EXTERNAL_RATING_LAST_ATTEMPT_KEY] = cooldown.now;
    }
    if (!Object.keys(fields).length) return current;
    if (typeof UserModel.coll?.findOneAndUpdate !== 'function') {
        const fallbackSaved = await withRatingWrite(targetUid, async () => {
            if (cooldown) {
                const doc = typeof UserModel.coll?.findOne === 'function'
                    ? await UserModel.coll.findOne({ _id: targetUid }, { projection: { _id: 1, [EXTERNAL_RATING_LAST_ATTEMPT_KEY]: 1 } })
                    : await UserModel.getById(input.domainId, targetUid);
                if (!doc) throw new UserNotFoundError(targetUid);
                const rawLast = (doc as Record<string, unknown>)[EXTERNAL_RATING_LAST_ATTEMPT_KEY];
                if (isCooldownBlockedValue(rawLast, cooldown.cutoff)) {
                    logStage('rate_limited', `uid=${targetUid} actor=${input.actor._id}`);
                    throw new ExternalRatingRefreshRateLimitError();
                }
            }
            const res = await UserModel.setById(targetUid, fields);
            if (!res) throw new UserNotFoundError(targetUid);
            return next;
        });
        logStage('save_handles', `uid=${targetUid} actor=${input.actor._id}`);
        return fallbackSaved;
    }
    const saved = await withRatingWrite(targetUid, () => writeRating(targetUid, match, fields));
    if (!saved) {
        if (cooldown) {
            const latest = typeof UserModel.coll?.findOne === 'function'
                ? await UserModel.coll.findOne({ _id: targetUid }, { projection: { _id: 1, [EXTERNAL_RATING_LAST_ATTEMPT_KEY]: 1 } })
                : await UserModel.getById(input.domainId, targetUid);
            if (!latest) throw new UserNotFoundError(targetUid);
            const rawLast = (latest as Record<string, unknown>)[EXTERNAL_RATING_LAST_ATTEMPT_KEY];
            if (isCooldownBlockedValue(rawLast, cooldown.cutoff)) {
                logStage('rate_limited', `uid=${targetUid} actor=${input.actor._id}`);
                throw new ExternalRatingRefreshRateLimitError();
            }
        }
        logStage('settings_conflict', `uid=${targetUid} actor=${input.actor._id}`);
        throw new AccountStateConflictError(localizedErrorText`基本资料已被其他操作修改`);
    }
    logStage('save_handles', `uid=${targetUid} actor=${input.actor._id}`);
    return saved;
}

/**
 * A failure belongs to the successful snapshot it started from. A success
 * replaces only an older score for the same account. Visibility is user-owned.
 */
export async function saveSnapshot(
    uid: number, state: UserExternalRatingState, sites: readonly ExternalRatingSiteId[] = EXTERNAL_RATING_SITES,
    history: FetchedHistory = {},
): Promise<UserExternalRatingState> {
    const id = assertUid(uid, 'uid');
    let current = await loadState(id);
    const incoming = parseUserExternalRatingState(state);
    for (const site of sites) {
        const snapshot = incoming[site];
        if (isHandleUnset(snapshot.handle)) continue;
        const stored = current[site];
        if (!sameExternalRatingHandle(site, stored.handle, snapshot.handle)) {
            logStage('snapshot_superseded', `uid=${id} site=${site} reason=handle_changed`);
            continue;
        }
        const key = `${USER_EXTERNAL_RATING_KEY}.${site}`;
        const match: Record<string, unknown> = { [`${key}.handle`]: stored.handle };
        const fields: Record<string, unknown> = { [`${key}.lastError`]: snapshot.lastError };
        if (snapshot.lastError) {
            match[`${key}.fetchedAt`] = snapshot.fetchedAt;
        } else {
            if (!snapshot.fetchedAt) continue;
            match.$or = [{ [`${key}.fetchedAt`]: null }, { [`${key}.fetchedAt`]: { $lt: snapshot.fetchedAt } }];
            fields[`${key}.rating`] = snapshot.rating;
            fields[`${key}.fetchedAt`] = snapshot.fetchedAt;
        }
        const saved = await withRatingWrite(id, async () => {
            const accepted = await writeRating(id, match, fields);
            const points = history[site];
            if (accepted && !snapshot.lastError && points?.length) {
                try {
                    await upsertPoints(id, site, accepted[site].handle, points);
                } catch (error) {
                    console.error(`krypton-external-rating.model stage=history_fail uid=${id} site=${site}`, error);
                }
            }
            return accepted;
        });
        if (!saved) {
            logStage('snapshot_superseded', `uid=${id} site=${site} reason=handle_or_time_changed`);
            current = await loadState(id);
            continue;
        }
        current = saved;
        logStage('save_snapshot', `uid=${id} site=${site}`);
    }
    return current;
}

export async function refreshRatings(
    uid: number, state: UserExternalRatingState, now: Date, sites: readonly ExternalRatingSiteId[] = EXTERNAL_RATING_SITES,
): Promise<UserExternalRatingState> {
    if (!sites.length) return state;
    const history: FetchedHistory = {};
    const handles = Object.fromEntries(sites.map((site) => [site, state[site].handle]));
    const next = await fetchBoth(state, now, handles, history);
    return saveSnapshot(uid, next, sites, history);
}
