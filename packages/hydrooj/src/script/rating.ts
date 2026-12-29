/* eslint-disable no-cond-assign */

import { NumericDictionary, unionWith } from 'lodash';
import { ObjectId } from 'mongodb';
import Schema from 'schemastery';
import { Logger } from '@hydrooj/utils';
import { Tdoc } from '../interface';
import { SUPERADMIN_UID } from '../lib/admin-account';
import { contestRpRatingInput } from '../lib/contest-unrank';
import difficultyAlgorithm from '../lib/difficulty';
import rating from '../lib/rating';
import { PRIV, STATUS } from '../model/builtin';
import * as contest from '../model/contest';
import domain from '../model/domain';
import problem from '../model/problem';
import UserModel, { deleteUserCache } from '../model/user';
import db from '../service/db';

export const description = 'Calculate rp of a domain, or all domains';

type ND = NumericDictionary<number>;
type Report = (data: any) => void;

interface RpDef {
    run(domainIds: string[], udict: ND, report: Report): Promise<void>;
    hidden: boolean;
    base: number;
}

const logger = new Logger('script/rating');
const { log, max, min } = Math;

export const RpTypes: Record<string, RpDef> = {
    problem: {
        async run(domainIds, udict, report) {
            const problems = await problem.getMulti('', { domainId: { $in: domainIds }, nAccept: { $gt: 0 }, hidden: false }).toArray();
            if (problems.length) await report({ message: `Found ${problems.length} problems in ${domainIds[0]}` });
            for (const pdoc of problems) {
                const cursor = problem.getMultiStatus(pdoc.domainId, {
                    docId: pdoc.docId,
                    rid: { $ne: null },
                    uid: { $ne: pdoc.owner },
                    score: { $gt: 0 },
                });
                const difficulty = +pdoc.difficulty || difficultyAlgorithm(pdoc.nSubmit, pdoc.nAccept) || 5;
                const p = difficulty / 100;
                let psdoc;
                while ((psdoc = await cursor.next())) {
                    udict[psdoc.uid] += min(psdoc.score, 100) * p;
                }
            }
            for (const key in udict) udict[key] = max(0, min(udict[key], log(udict[key]) / log(1.03)));
        },
        hidden: false,
        base: 0,
    },
    contest: {
        async run(domainIds, udict, report) {
            // getMulti sorts by beginAt descending. Limiting that window kept
            // unfinished contests and dropped older finished ones, so contest
            // RP stopped moving. Walk every finished individual contest from
            // oldest to newest instead.
            const contests: Tdoc[] = (await contest
                .getMulti('', {
                    domainId: { $in: domainIds },
                    rated: true,
                    participationMode: { $ne: 'team' },
                    endAt: { $lte: new Date() },
                })
                .sort({ endAt: 1, _id: 1 })
                .toArray()) as any;
            if (contests.length) await report({ message: `Found ${contests.length} contests in ${domainIds[0]}` });
            for (const tdoc of contests) {
                const start = Date.now();
                const ruleDef = Object.hasOwn(contest.RULES, tdoc.rule) ? contest.RULES[tdoc.rule] : null;
                if (!ruleDef || typeof ruleDef.ranked !== 'function') {
                    logger.error(
                        'Rated contest has unsupported rule domain=%s tid=%s rule=%s',
                        tdoc.domainId,
                        tdoc.docId?.toHexString?.() ?? String(tdoc.docId),
                        String(tdoc.rule),
                    );
                    await report({
                        case: {
                            status: STATUS.STATUS_SYSTEM_ERROR,
                            message: `Contest ${tdoc.title} skipped: unsupported rule ${String(tdoc.rule)}`,
                            time: Date.now() - start,
                            memory: 0,
                            score: 0,
                        },
                    });
                    continue;
                }
                const query = {
                    docId: tdoc.docId,
                    journal: { $ne: null },
                };
                if (!(await contest.countStatus(tdoc.domainId, query))) continue;
                const cursor = contest.getMultiStatus(tdoc.domainId, query).sort(ruleDef.statusSort);
                const rankedTsdocs = await ruleDef.ranked(tdoc, cursor);
                const users = contestRpRatingInput(rankedTsdocs, udict);
                // FIXME sum(rating.new) always less than sum(rating.old)
                for (const udoc of rating(users)) udict[udoc.uid] = udoc.new;
                await report({
                    case: {
                        status: STATUS.STATUS_ACCEPTED,
                        message: `Contest ${tdoc.title} finished`,
                        time: Date.now() - start,
                        memory: 0,
                        score: 0,
                    },
                });
            }
            for (const key in udict) udict[key] = max(1, udict[key] / 4 - 375);
        },
        hidden: false,
        base: 1500,
    },
    delta: {
        async run(domainIds, udict) {
            const dudocs = unionWith(
                await domain.getMultiUserInDomain('', { domainId: { $in: domainIds }, rpdelta: { $exists: true } }).toArray(),
                (a, b) => a.uid === b.uid,
            );
            for (const dudoc of dudocs) udict[dudoc.uid] = dudoc.rpdelta;
        },
        hidden: true,
        base: 0,
    },
};
global.Hydro.model.rp = RpTypes;

function levelForRank(rank: number, count: number, levels: readonly number[]): number {
    for (let i = 0; i < levels.length; i++) {
        const upper = (levels[i] * count) / 100;
        const lower = i < levels.length - 1 ? (levels[i + 1] * count) / 100 : -Infinity;
        if (rank <= upper && rank > lower) return i;
    }
    return 0;
}

export async function calcLevel(domainId: string, report: Report) {
    const coll = db.collection('domain.user');
    const virtualModel = (global as any).Hydro?.model?.virtualAccount;
    const virtualUids: number[] =
        typeof virtualModel?.listVirtualAccountUids === 'function' ? await virtualModel.listVirtualAccountUids() : [];
    const filter = { join: true, rp: { $gt: 0 }, uid: { $nin: [0, 1, SUPERADMIN_UID, ...virtualUids], $gt: -1000 } };
    const ducur = domain
        .getMultiUserInDomain(domainId, filter)
        .project<{ _id: ObjectId; rp: number }>({ rp: 1 })
        .sort({ rp: -1, uid: 1 });
    const ranked: Array<{ _id: ObjectId; rank: number }> = [];
    const rankedIds = new Set<string>();
    let lastRp: number | null = null;
    let rank = 0;
    let count = 0;
    for await (const dudoc of ducur) {
        count++;
        const currentRp = dudoc.rp || null;
        if (currentRp !== lastRp) rank = count;
        ranked.push({ _id: dudoc._id, rank });
        rankedIds.add(String(dudoc._id));
        lastRp = currentRp;
        if (count % 100 === 0) report({ message: `#${count}: Rank ${rank}` });
    }

    const staleCursor = domain
        .getMultiUserInDomain(domainId, {
            $or: [
                { level: { $exists: true, $ne: 0 } },
                { rank: { $exists: true, $ne: null } },
            ],
        })
        .project<{ _id: ObjectId; level?: number; rank?: number | null }>({ _id: 1, level: 1, rank: 1 });
    const staleIds: ObjectId[] = [];
    for await (const dudoc of staleCursor) {
        if (rankedIds.has(String(dudoc._id))) continue;
        if ((dudoc.level === undefined || dudoc.level === 0) && (dudoc.rank === undefined || dudoc.rank === null)) continue;
        staleIds.push(dudoc._id);
    }

    const levels = global.Hydro.model.builtin.LEVELS;
    let wrote = false;
    let invalidated = false;
    try {
        if (ranked.length) {
            const bulk = coll.initializeUnorderedBulkOp();
            for (const item of ranked) {
                const level = levelForRank(item.rank, count, levels);
                bulk.find({ _id: item._id }).updateOne({ $set: { rank: item.rank, level } });
            }
            wrote = true;
            await bulk.execute();
        }
        if (staleIds.length) {
            const clearBulk = coll.initializeUnorderedBulkOp();
            for (const id of staleIds) {
                clearBulk.find({ _id: id }).updateOne({ $set: { level: 0, rank: null } });
            }
            wrote = true;
            await clearBulk.execute();
        }
        deleteUserCache(domainId);
        invalidated = true;
    } finally {
        if (wrote && !invalidated) deleteUserCache(domainId);
    }
}

async function runInDomain(domainId: string, report: Report) {
    const results: Record<keyof typeof RpTypes, ND> = {};
    for (const type in RpTypes) {
        results[type] = new Proxy({}, { get: (self, key) => self[key] || RpTypes[type].base });
        await RpTypes[type].run([domainId], results[type], report);
    }

    const nextByUid = new Map<number, { rpInfo: Record<string, number>; rp: number }>();
    const eligibility = new Map<number, boolean>();
    for (const type in RpTypes) {
        for (const rawUid in results[type]) {
            const uid = +rawUid;
            let allowed = eligibility.get(uid);
            if (allowed === undefined) {
                const udoc = await UserModel.getById(domainId, uid);
                allowed = Boolean(udoc?.hasPriv(PRIV.PRIV_USER_PROFILE) && !udoc.isVirtual && udoc._udoc?.isVirtual !== true);
                eligibility.set(uid, allowed);
            }
            if (!allowed) continue;
            let entry = nextByUid.get(uid);
            if (!entry) {
                entry = { rpInfo: {}, rp: 0 };
                nextByUid.set(uid, entry);
            }
            const value = results[type][rawUid];
            entry.rpInfo[type] = value;
            entry.rp += value;
        }
    }

    const staleRpCursor = domain
        .getMultiUserInDomain(domainId, {
            $or: [
                { rp: { $gt: 0 } },
                { rp: { $lt: 0 } },
                { rpInfo: { $exists: true, $ne: {} } },
            ],
        })
        .project<{ _id: ObjectId; uid: number; rp?: number; rpInfo?: Record<string, number> }>({
            _id: 1,
            uid: 1,
            rp: 1,
            rpInfo: 1,
        });
    const staleRpIds: ObjectId[] = [];
    for await (const dudoc of staleRpCursor) {
        if (nextByUid.has(dudoc.uid)) continue;
        const hasRp = dudoc.rp !== undefined && dudoc.rp !== 0;
        const hasRpInfo = Boolean(dudoc.rpInfo && Object.keys(dudoc.rpInfo).length > 0);
        if (!hasRp && !hasRpInfo) continue;
        staleRpIds.push(dudoc._id);
    }

    const coll = db.collection('domain.user');
    let wrote = false;
    let cacheInvalidated = false;
    try {
        if (nextByUid.size) {
            const bulk = coll.initializeUnorderedBulkOp();
            for (const [uid, entry] of nextByUid) {
                bulk.find({ domainId, uid })
                    .upsert()
                    .updateOne({ $set: { rpInfo: entry.rpInfo, rp: Math.max(0, entry.rp) } });
            }
            wrote = true;
            await bulk.execute();
        }
        if (staleRpIds.length) {
            const clearBulk = coll.initializeUnorderedBulkOp();
            for (const id of staleRpIds) {
                clearBulk.find({ _id: id }).updateOne({ $set: { rpInfo: {}, rp: 0 } });
            }
            wrote = true;
            await clearBulk.execute();
        }
        await calcLevel(domainId, report);
        cacheInvalidated = true;
    } finally {
        if (wrote && !cacheInvalidated) deleteUserCache(domainId);
    }
}

export async function run({ domainId }, report: Report) {
    if (!domainId) {
        const domains = await domain.getMulti().toArray();
        await report({ message: `Found ${domains.length} domains` });
        const failedDomains: Array<{ domainId: string; error: string }> = [];
        for (let i = 0; i < domains.length; i++) {
            const currentDomainId = domains[i]._id;
            const start = Date.now();
            try {
                await runInDomain(currentDomainId, report);
                await report({
                    case: {
                        status: STATUS.STATUS_ACCEPTED,
                        message: `Domain ${currentDomainId} finished`,
                        time: Date.now() - start,
                        memory: 0,
                        score: 0,
                    },
                    progress: Math.floor(((i + 1) / domains.length) * 100),
                });
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                failedDomains.push({ domainId: currentDomainId, error: message });
                logger.error('RP calculation failed for domain=%s error=%o', currentDomainId, error);
                await report({
                    case: {
                        status: STATUS.STATUS_SYSTEM_ERROR,
                        message: `Domain ${currentDomainId} failed: ${message}`,
                        time: Date.now() - start,
                        memory: 0,
                        score: 0,
                    },
                    progress: Math.floor(((i + 1) / domains.length) * 100),
                });
            }
        }
        if (failedDomains.length) {
            await report({
                message: `Failed domains (${failedDomains.length}): ${failedDomains.map((item) => `${item.domainId}(${item.error})`).join(', ')}`,
            });
        }
    } else await runInDomain(domainId, report);
    return true;
}

export const apply = (ctx) => ctx.addScript('rp', 'Calculate rp of a domain, or all domains', Schema.object({ domainId: Schema.string() }), run);
