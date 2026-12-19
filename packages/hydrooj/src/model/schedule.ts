import moment from 'moment-timezone';
import { Filter, ObjectId } from 'mongodb';
import { Time } from '@hydrooj/utils';
import { Context } from '../context';
import { Schedule } from '../interface';
import { Logger } from '../logger';
import db from '../service/db';
import {} from '../service/worker';
import DomainModel from './domain';
import RecordModel from './record';

const logger = new Logger('model/schedule');
const coll = db.collection('schedule');
const CONTEST_UNHIDE_RETRY_MS = 60_000;
const MAX_PERIODIC_CLAIM_ATTEMPTS = 8;

export interface ScheduleClaimOptions {
    coll?: Pick<typeof coll, 'findOne' | 'findOneAndUpdate' | 'findOneAndDelete'>;
    logger?: Pick<Logger, 'debug' | 'warn' | 'error'>;
    now?: () => Date;
}

function parseScheduleInterval(interval: unknown): [number, moment.unitOfTime.DurationConstructor] {
    if (!Array.isArray(interval) || interval.length !== 2) {
        throw new TypeError(`invalid schedule interval: ${JSON.stringify(interval)}`);
    }
    const [amount, unit] = interval;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
        throw new TypeError(`invalid schedule interval amount: ${String(amount)}`);
    }
    if (typeof unit !== 'string' || !unit.trim()) {
        throw new TypeError(`invalid schedule interval unit: ${String(unit)}`);
    }
    return [amount, unit as moment.unitOfTime.DurationConstructor];
}

export function computeNextPeriodicExecuteAfter(executeAfter: Date, interval: unknown, now: Date = new Date()): Date {
    if (!(executeAfter instanceof Date) || !Number.isFinite(executeAfter.getTime())) {
        throw new TypeError('invalid schedule executeAfter');
    }
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) throw new TypeError('invalid reference now timestamp');
    const [amount, unit] = parseScheduleInterval(interval);
    const base = moment(executeAfter);
    const baseMs = base.valueOf();
    const stepAt = (steps: number) => base.clone().add(amount * steps, unit);
    const first = stepAt(1);
    if (first.valueOf() <= baseMs) {
        throw new TypeError(`schedule interval ${JSON.stringify(interval)} did not advance executeAfter`);
    }
    if (first.valueOf() > nowMs) return first.toDate();

    const approxStepMs = moment.duration(amount, unit).asMilliseconds();
    if (!Number.isFinite(approxStepMs) || approxStepMs <= 0) {
        throw new TypeError(`schedule interval ${JSON.stringify(interval)} has non-positive duration`);
    }
    let lo = 1;
    let hi = Math.max(2, Math.ceil((nowMs - baseMs + 1) / approxStepMs) + 2);
    let hiTime = stepAt(hi).valueOf();
    while (hiTime <= nowMs) {
        lo = hi;
        const nextHi = hi * 2;
        const nextTime = stepAt(nextHi).valueOf();
        if (!Number.isFinite(nextTime) || nextTime <= hiTime) {
            throw new TypeError(`schedule interval ${JSON.stringify(interval)} failed to advance past now`);
        }
        hi = nextHi;
        hiTime = nextTime;
    }
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (stepAt(mid).valueOf() <= nowMs) lo = mid + 1;
        else hi = mid;
    }
    const result = stepAt(lo).toDate();
    if (result.getTime() <= nowMs) {
        throw new TypeError(`schedule interval ${JSON.stringify(interval)} computed non-future executeAfter`);
    }
    return result;
}

function allowsContestUnhide(query: Filter<Schedule>): boolean {
    const subType = (query as Record<string, unknown>).subType;
    if (subType !== undefined) {
        if (typeof subType === 'string') {
            if (subType !== 'contest') return false;
        } else if (subType && typeof subType === 'object' && Array.isArray((subType as { $in?: unknown }).$in)) {
            if (!(subType as { $in: unknown[] }).$in.includes('contest')) return false;
        } else if (subType && typeof subType === 'object' && '$eq' in subType) {
            if ((subType as { $eq?: unknown }).$eq !== 'contest') return false;
        } else {
            return false;
        }
    }
    const operation = (query as Record<string, unknown>).operation;
    if (operation !== undefined) {
        if (typeof operation === 'string') {
            if (operation !== 'unhide') return false;
        } else if (operation && typeof operation === 'object' && Array.isArray((operation as { $in?: unknown }).$in)) {
            if (!(operation as { $in: unknown[] }).$in.includes('unhide')) return false;
        } else if (operation && typeof operation === 'object' && '$eq' in operation) {
            if ((operation as { $eq?: unknown }).$eq !== 'unhide') return false;
        } else {
            return false;
        }
    }
    return true;
}

function withOneShotIntervalFilter(query: Filter<Schedule>): Filter<Schedule> {
    const noInterval = { $or: [{ interval: { $exists: false } }, { interval: null }] };
    return '$or' in query ? { $and: [query, noInterval] } : { ...query, ...noInterval };
}

async function getFirst(query: Filter<Schedule>, options: ScheduleClaimOptions = {}): Promise<Schedule | null> {
    if (process.env.CI) return null;
    const targetColl = options.coll || ScheduleModel.coll;
    const targetLogger = options.logger || logger;
    const nowFn = options.now || (() => new Date());
    const buildDueQuery = (now: Date): Filter<Schedule> => ({
        ...query,
        executeAfter: query.executeAfter ?? { $lt: now },
    });

    // Contest auto-unhide is a persisted visibility transition. Claim it
    // by atomically moving the same task into a short retry window instead
    // of deleting it before the handler has read the authoritative
    // contest. This also upgrades tasks created before retry metadata was
    // introduced and avoids catch-up loops based on a stale executeAfter.
    if (allowsContestUnhide(query)) {
        const now = nowFn();
        const contestUnhide = await targetColl.findOneAndUpdate(
            { ...buildDueQuery(now), subType: 'contest', operation: 'unhide' },
            { $set: { executeAfter: new Date(now.getTime() + CONTEST_UNHIDE_RETRY_MS), interval: [1, 'minute'] } },
            { returnDocument: 'before', sort: { executeAfter: 1 } },
        );
        if (contestUnhide) {
            targetLogger.debug('%o', contestUnhide);
            return contestUnhide;
        }
    }

    // Periodic tasks with `interval` are claimed atomically via CAS on
    // `(_id, executeAfter)` advancing `executeAfter` past `Date.now()` so the
    // task is never deleted before execution and downtime never triggers a
    // catch-up storm.
    for (let attempt = 0; attempt < MAX_PERIODIC_CLAIM_ATTEMPTS; attempt += 1) {
        const now = nowFn();
        const candidate = await targetColl.findOne(
            { ...buildDueQuery(now), interval: { $exists: true, $ne: null } },
            { sort: { executeAfter: 1 } },
        );
        if (!candidate) break;
        const nextExecuteAfter = computeNextPeriodicExecuteAfter(candidate.executeAfter, candidate.interval, now);
        const claimed = await targetColl.findOneAndUpdate(
            { _id: candidate._id, executeAfter: candidate.executeAfter },
            { $set: { executeAfter: nextExecuteAfter } },
            { returnDocument: 'before' },
        );
        if (claimed) {
            targetLogger.debug('%o', claimed);
            return claimed;
        }
    }

    const oneShot = await targetColl.findOneAndDelete(withOneShotIntervalFilter(buildDueQuery(nowFn())), {
        sort: { executeAfter: 1 },
    });
    if (oneShot) {
        targetLogger.debug('%o', oneShot);
        return oneShot;
    }
    return null;
}

class ScheduleModel {
    static coll = coll;

    static async add(task: Partial<Schedule> & { type: string }) {
        const res = await coll.insertOne({
            ...task,
            executeAfter: task.executeAfter || new Date(),
            _id: new ObjectId(),
        });
        return res.insertedId;
    }

    static get(_id: ObjectId) {
        return coll.findOne({ _id });
    }

    static count(query: Filter<Schedule>) {
        return coll.countDocuments(query);
    }

    static del(_id: ObjectId) {
        return coll.deleteOne({ _id });
    }

    static deleteMany(query: Filter<Schedule>) {
        return coll.deleteMany(query);
    }

    static getFirst = getFirst;
}

export async function apply(ctx: Context) {
    ctx.on('domain/delete', (domainId) => coll.deleteMany({ domainId }));

    await ctx.inject(['worker'], (c) => {
        c.worker.addHandler('task.daily', async (task) => {
            const pref: Record<string, number> = {};
            let start = Date.now();
            if (start - task.executeAfter.getTime() > Time.week) {
                logger.warn('task.daily for date %s skipped', task.executeAfter.toISOString());
                return;
            }
            const domainIds = await DomainModel.coll.distinct('_id');
            for (const domainId of domainIds) {
                await RecordModel.coll.deleteMany({
                    domainId,
                    contest: { $in: [RecordModel.RECORD_PRETEST, RecordModel.RECORD_GENERATE] },
                });
            }
            pref.record = Date.now() - start;
            start = Date.now();
            await global.Hydro.script.rp?.run(pref, new Logger('task/rp').debug);
            pref.rp = Date.now() - start;
            start = Date.now();
            await global.Hydro.script.problemStat?.run(pref, new Logger('task/problem').debug);
            pref.problemStat = Date.now() - start;
            start = Date.now();
            if (global.Hydro.model.system.get('server.checkUpdate') && !(new Date().getDay() % 3)) {
                await global.Hydro.script.checkUpdate?.run({}, new Logger('task/checkUpdate').debug);
                pref.checkUpdate = Date.now() - start;
                start = Date.now();
            }
            await ctx.parallel('task/daily');
            pref.hook = Date.now() - start;
            logger.info('task/daily', pref);
            ctx.emit('task/daily/finish', pref);
        });
    });

    if (process.env.NODE_APP_INSTANCE !== '0') return;
    if (!(await ScheduleModel.count({ type: 'schedule', subType: 'task.daily' }))) {
        await ScheduleModel.add({
            type: 'schedule',
            subType: 'task.daily',
            executeAfter: moment().add(1, 'day').hour(3).minute(0).second(0).millisecond(0).toDate(),
            interval: [1, 'day'],
        });
    }
    await db.ensureIndexes(coll, { name: 'schedule', key: { type: 1, subType: 1, executeAfter: -1 } });
}

export default ScheduleModel;
global.Hydro.model.schedule = ScheduleModel;
