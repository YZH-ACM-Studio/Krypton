import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { STATUS } from '@hydrooj/common/status';
import {
    EXCLUDED_STATS_CONTESTS,
    contestStatsPipeline,
    dashboardStatsPipeline,
    filterStatsRecords,
    groupUserStatsPipeline,
    normalizeContestStats,
    normalizeDashboardStats,
    normalizeProblemStats,
    normalizeUserStats,
    problemStatsPipeline,
    statsRecordWindow,
    userStatsPipeline,
} from '../src/lib/admin-stats';

let mongo: MongoMemoryServer;
let client: MongoClient;
const homework = new ObjectId();
before(async () => {
    mongo = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
    client = new MongoClient(mongo.getUri());
    await client.connect();
    await client.db('stats').collection('record').insertMany([
        { at: '2026-09-30T15:59:59Z', contest: homework },
        { at: '2026-09-30T16:00:00Z', contest: homework },
        { at: '2026-10-31T15:59:59Z', contest: homework },
        { at: '2026-10-31T16:00:00Z', contest: homework },
        { at: '2026-10-15T10:00:00Z', contest: new ObjectId() },
        // Sentinel contests (pretest, generate, verify) and STATUS_CANCELED must be excluded by all 5 pipelines
        { at: '2026-10-15T11:00:00Z', contest: EXCLUDED_STATS_CONTESTS[0] },
        { at: '2026-10-15T11:01:00Z', contest: EXCLUDED_STATS_CONTESTS[1] },
        { at: '2026-10-15T11:02:00Z', contest: EXCLUDED_STATS_CONTESTS[2] },
        { at: '2026-10-15T11:03:00Z', contest: homework, status: STATUS.STATUS_CANCELED },
    ].map(({ at, contest, status }) => ({
        _id: ObjectId.createFromTime(Date.parse(at) / 1000),
        domainId: 'd',
        uid: 7,
        pid: 1,
        status: status ?? STATUS.STATUS_ACCEPTED,
        lang: 'cc',
        contest,
    })));
});
after(async () => {
    await client?.close();
    await mongo?.stop();
});

it('filters homework, KPI totals, and every chart by the same inclusive Beijing window and excludes sentinels/canceled', async () => {
    const window = statsRecordWindow(0, '2026-10-01', '2026-10-31');
    const records = client.db('stats').collection('record');
    const stats = normalizeContestStats(await records.aggregate(filterStatsRecords(contestStatsPipeline('d', homework, 1), window)).toArray());
    assert.equal(stats.total, 2);
    assert.equal(stats.byHour.reduce((sum, row) => sum + row.count, 0), 2);
    assert.equal(stats.byProblem[0].total, 2);
    const dashboard = normalizeDashboardStats(await records.aggregate(filterStatsRecords(dashboardStatsPipeline('d', 1, window.since), window)).toArray(), window.days);
    assert.equal(dashboard.total, 3);
    assert.equal(dashboard.byDay.reduce((sum, row) => sum + row.total, 0), 3);
    assert.equal(dashboard.byDay.length, 31);
    const user = normalizeUserStats(await records.aggregate(filterStatsRecords(userStatsPipeline('d', 7, 1, window.since), window)).toArray(), window.days);
    assert.equal(user.total, 3);
    const groupRows = await records.aggregate(filterStatsRecords(groupUserStatsPipeline('d', [7], 1), window)).toArray();
    assert.equal(groupRows[0]?.total, 3);
    const problemRows = normalizeProblemStats(
        await records.aggregate(filterStatsRecords(problemStatsPipeline('d', [1], { accepted: 1, wrongAnswer: 2, timeLimit: 3, compileError: 7 }), window)).toArray(),
    );
    assert.equal(problemRows[0]?.total, 3);
    const all = statsRecordWindow(0);
    const total = normalizeContestStats(await records.aggregate(filterStatsRecords(contestStatsPipeline('d', homework, 1), all)).toArray());
    assert.equal(total.total, 4);
});

it('quick ranges include today and reject invalid custom intervals', () => {
    const window = statsRecordWindow(7, '', '', new Date('2026-11-02T01:00:00Z'));
    assert.equal(window.days[0], '2026-10-27');
    assert.equal(window.days.at(-1), '2026-11-02');
    assert.throws(() => statsRecordWindow(0, '2026-10-02', '2026-10-01'));
});
