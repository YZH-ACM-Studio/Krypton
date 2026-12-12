import { expect } from 'chai';
import { describe, it } from 'node:test';
import {
    parseCoursePortraitConfigInput,
    PORTRAIT_ARCHETYPE_DEFAULTS,
    type PortraitArchetypeId,
} from '@hydrooj/common';
import {
    computeCoursePortrait,
    type ComputeCoursePortraitInput,
    type PortraitEngineSourceInput,
    type PortraitPracticeSubmission,
    type PortraitRawSubmission,
} from '../src/lib/course-portrait-engine';
import {
    LOCAL_NARRATOR_ID,
    type CoursePortraitNarrator,
} from '../src/lib/course-portrait-narrator';

const BASE_NOW = new Date('2026-12-06T08:00:00.000Z');
const TID_1 = '66b700000000000000000101';
const TID_2 = '66b700000000000000000102';
const TID_3 = '66b700000000000000000103';
const TID_4 = '66b700000000000000000104';
const TID_OPT_1 = '66b700000000000000000201';
const TID_OPT_2 = '66b700000000000000000202';
const TID_ONGOING = '66b700000000000000000301';

function makeSource(overrides: Partial<PortraitEngineSourceInput> & { tid: string }): PortraitEngineSourceInput {
    const submissions = overrides.submissions ?? [];
    const participated = overrides.participatedUids ?? new Set(submissions.map((s) => s.uid));
    return {
        tid: overrides.tid,
        optional: overrides.optional ?? false,
        purpose: overrides.purpose ?? 'homework',
        beginAt: overrides.beginAt ?? new Date('2026-11-01T01:00:00.000Z'),
        endAt: overrides.endAt ?? new Date('2026-11-08T01:00:00.000Z'),
        pids: overrides.pids ?? [1001, 1002, 1003, 1004],
        submissions,
        scoresByUid: overrides.scoresByUid ?? new Map(),
        participatedUids: participated,
    };
}

function codeSub(
    uid: number,
    pid: number,
    at: Date,
    isAc: boolean,
    codeLength = 220,
    lang = 'cc.cc17o2',
): PortraitRawSubmission {
    return {
        uid,
        pid,
        at,
        kind: lang === '_' ? 'non_code' : 'code',
        lang,
        isAc,
        codeLength: lang === '_' ? 0 : codeLength,
    };
}

function buildFourArchetypeDataset(): ComputeCoursePortraitInput {
    // 4 sets of closed required homeworks across November 2026
    // Daytime CST = 04:00 UTC (12:00 CST); Nighttime CST = 16:30 UTC (00:30 CST next day)
    const setsMeta = [
        { tid: TID_1, begin: new Date('2026-11-01T00:00:00.000Z'), end: new Date('2026-11-05T12:00:00.000Z') },
        { tid: TID_2, begin: new Date('2026-11-06T00:00:00.000Z'), end: new Date('2026-11-10T12:00:00.000Z') },
        { tid: TID_3, begin: new Date('2026-11-11T00:00:00.000Z'), end: new Date('2026-11-15T12:00:00.000Z') },
        { tid: TID_4, begin: new Date('2026-11-16T00:00:00.000Z'), end: new Date('2026-11-20T12:00:00.000Z') },
    ];

    const rosterUids: number[] = [];
    // Group A (101..108): Early steady pioneers (submit 3h after begin, daytime CST 11:00, high score, 1-2 tries)
    for (let u = 101; u <= 108; u++) rosterUids.push(u);
    // Group B (201..208): Deadline sprinters (submit 30..90 min before endAt, daytime CST 19:00, moderate score)
    for (let u = 201; u <= 208; u++) rosterUids.push(u);
    // Group C (301..308): Midnight debuggers (submit at 16:30 UTC = 00:30 CST mid-window, moderate tries)
    for (let u = 301; u <= 308; u++) rosterUids.push(u);
    // Group D (401..408): Grit climbers (mid-window daytime, 5 WAs before AC on every problem)
    for (let u = 401; u <= 408; u++) rosterUids.push(u);

    const sources: PortraitEngineSourceInput[] = setsMeta.map((meta, sIdx) => {
        const subs: PortraitRawSubmission[] = [];
        const scores = new Map<number, number>();
        const pids = [1001 + sIdx * 10, 1002 + sIdx * 10, 1003 + sIdx * 10];

        // Group A: steady_pioneer
        for (let i = 0; i < 8; i++) {
            const uid = 101 + i;
            const offsetMin = 120 + i * 7;
            // 02:00..03:00 UTC => 10:00..11:00 CST (daytime, very early)
            const t = new Date(meta.begin.getTime() + offsetMin * 60_000);
            subs.push(codeSub(uid, pids[0], t, true, 240));
            subs.push(codeSub(uid, pids[1], new Date(t.getTime() + 600_000), false, 230));
            subs.push(codeSub(uid, pids[1], new Date(t.getTime() + 900_000), true, 250));
            subs.push(codeSub(uid, pids[2], new Date(t.getTime() + 1500_000), true, 260));
            scores.set(uid, 0.96 - i * 0.005);
        }

        // Group B: deadline_sprinter
        for (let i = 0; i < 8; i++) {
            const uid = 201 + i;
            // end is 12:00 UTC (20:00 CST, daytime); 40..90 min before end is inside rush window
            const beforeEndMin = 40 + i * 6;
            const t = new Date(meta.end.getTime() - beforeEndMin * 60_000);
            subs.push(codeSub(uid, pids[0], t, false, 180));
            subs.push(codeSub(uid, pids[0], new Date(t.getTime() + 300_000), true, 200));
            subs.push(codeSub(uid, pids[1], new Date(t.getTime() + 600_000), false, 190));
            subs.push(codeSub(uid, pids[2], new Date(t.getTime() + 900_000), true, 210));
            scores.set(uid, 0.68 - i * 0.01);
        }

        // Group C: midnight_debugger
        for (let i = 0; i < 8; i++) {
            const uid = 301 + i;
            // Day + 1 at 16:20..17:30 UTC => 00:20..01:30 CST (nighttime, mid-window, not rushing)
            const baseNight = new Date(meta.begin.getTime() + (40 * 60 + 20 + i * 8) * 60_000);
            subs.push(codeSub(uid, pids[0], baseNight, false, 200));
            subs.push(codeSub(uid, pids[0], new Date(baseNight.getTime() + 300_000), true, 210));
            subs.push(codeSub(uid, pids[1], new Date(baseNight.getTime() + 900_000), true, 215));
            scores.set(uid, 0.72 - i * 0.005);
        }

        // Group D: grit_climber
        for (let i = 0; i < 8; i++) {
            const uid = 401 + i;
            // Day + 1 at 04:00..05:30 UTC => 12:00..13:30 CST (daytime, mid-window, heavy retries all recovered)
            const baseDay = new Date(meta.begin.getTime() + (28 * 60 + i * 9) * 60_000);
            for (const [pOffset, pid] of pids.entries()) {
                const startP = baseDay.getTime() + pOffset * 1800_000;
                for (let attempt = 0; attempt < 5; attempt++) {
                    subs.push(codeSub(uid, pid, new Date(startP + attempt * 120_000), false, 200 + attempt * 10));
                }
                subs.push(codeSub(uid, pid, new Date(startP + 5 * 120_000), true, 260));
            }
            scores.set(uid, 0.84 - i * 0.005);
        }

        return makeSource({
            tid: meta.tid,
            beginAt: meta.begin,
            endAt: meta.end,
            pids,
            submissions: subs,
            scoresByUid: scores,
        });
    });

    return {
        courseId: '6ac6f3ae0fd3a96e86193d46',
        courseTitle: '程序设计基础(I)',
        now: BASE_NOW,
        rosterSource: 'course_groups',
        rosterUids,
        sources,
        configRevision: 1,
        requestedK: 4,
    };
}

describe('course portrait offline ML engine & narrator', () => {
    it('reproduces 100% identical results across repeated deterministic runs', async () => {
        const input = buildFourArchetypeDataset();
        const first = await computeCoursePortrait(input);
        const second = await computeCoursePortrait(input);
        expect(first).to.deep.equal(second);
    });

    it('never produces NaN or Infinity when constant feature dimensions exist', async () => {
        const input = buildFourArchetypeDataset();
        // Force nightOwl = 0 and extension = 0 for everyone by keeping only groups A, B, D (no night submits, no optional/practice)
        const daytimeOnly: ComputeCoursePortraitInput = {
            ...input,
            rosterUids: input.rosterUids.filter((u) => u < 300 || u >= 400),
            requestedK: 'auto',
        };
        const result = await computeCoursePortrait(daytimeOnly);
        expect(result.mode).to.equal('clustered');
        expect(result.silhouette).to.be.a('number');
        expect(Number.isFinite(result.silhouette!)).to.equal(true);
        if (result.pcaExplainedVariance) {
            expect(Number.isFinite(result.pcaExplainedVariance[0])).to.equal(true);
            expect(Number.isFinite(result.pcaExplainedVariance[1])).to.equal(true);
        }
        for (const cluster of result.clusters) {
            for (const val of Object.values(cluster.centroid)) {
                expect(Number.isFinite(val)).to.equal(true);
            }
            if (cluster.centroid2d) {
                expect(Number.isFinite(cluster.centroid2d[0])).to.equal(true);
                expect(Number.isFinite(cluster.centroid2d[1])).to.equal(true);
            }
        }
        for (const student of result.students) {
            for (const val of Object.values(student.features)) {
                expect(Number.isFinite(val)).to.equal(true);
            }
            if (student.point2d) {
                expect(Number.isFinite(student.point2d[0])).to.equal(true);
                expect(Number.isFinite(student.point2d[1])).to.equal(true);
            }
        }
    });

    it('isolates 0-submit and 1-set low-activity students into warming_up without shifting active centroids', async () => {
        const baseInput = buildFourArchetypeDataset();
        const baseline = await computeCoursePortrait(baseInput);

        // Add uid 901 (0 submits) and uid 902 (only 1 submission in TID_1 out of 4 closed sets)
        const s0 = baseInput.sources[0];
        const singleSub = codeSub(902, s0.pids[0], new Date(s0.beginAt.getTime() + 3600_000), true, 200);
        const nextScores = new Map(s0.scoresByUid);
        nextScores.set(902, 0.5);
        const nextParticipated = new Set(s0.participatedUids);
        nextParticipated.add(902);

        const withLowActivity: ComputeCoursePortraitInput = {
            ...baseInput,
            rosterUids: [...baseInput.rosterUids, 901, 902],
            sources: [
                {
                    ...s0,
                    submissions: [...s0.submissions, singleSub],
                    scoresByUid: nextScores,
                    participatedUids: nextParticipated,
                },
                ...baseInput.sources.slice(1),
            ],
        };

        const actual = await computeCoursePortrait(withLowActivity);
        expect(actual.activeStudents).to.equal(baseline.activeStudents);
        expect(actual.lowActivityStudents).to.equal(2);

        const s901 = actual.students.find((s) => s.uid === 901)!;
        const s902 = actual.students.find((s) => s.uid === 902)!;
        expect(s901.lowActivity).to.equal(true);
        expect(s901.archetypeId).to.equal('warming_up');
        expect(s901.point2d).to.equal(null);
        expect(s902.lowActivity).to.equal(true);
        expect(s902.archetypeId).to.equal('warming_up');
        expect(s902.point2d).to.equal(null);

        const activeClustersBefore = baseline.clusters
            .filter((c) => !c.isLowActivity)
            .map((c) => ({ id: c.archetypeId, count: c.count, centroid: c.centroid, centroid2d: c.centroid2d }));
        const activeClustersAfter = actual.clusters
            .filter((c) => !c.isLowActivity)
            .map((c) => ({ id: c.archetypeId, count: c.count, centroid: c.centroid, centroid2d: c.centroid2d }));
        expect(activeClustersAfter).to.deep.equal(activeClustersBefore);
    });

    it('counts participation but excludes unknown historical scales from averages, trends and highlights', async () => {
        const exercise = (tid: string, score: number | null) => makeSource({
            tid, submissions: [codeSub(101, 1001, new Date('2026-11-01T02:00:00Z'), true, 200)],
            scoresByUid: new Map([[101, score]]),
        });
        const compute = async (sources: PortraitEngineSourceInput[]) => (await computeCoursePortrait({
            courseId: '6ac6f3ae0fd3a96e86193d46', courseTitle: '测试课', now: BASE_NOW, rosterSource: 'course_groups',
            rosterUids: [101], sources, configRevision: 1, requestedK: 'auto',
        })).students[0];
        const unknown = exercise(TID_1, null);
        const single = await compute([unknown]);
        expect(single.rawMetrics).to.include({ participatedRequiredCount: 1, avgScoreRatio: null });
        expect(single.highlights.join('')).not.to.contain('平均得分率');
        const mixed = await compute([unknown, exercise(TID_2, 0.8), exercise(TID_3, 0.6)]);
        expect(mixed.rawMetrics).to.include({ participatedRequiredCount: 3, avgScoreRatio: 0.7 });
        expect(mixed.features.growthTrend).to.equal(0);
        const absent = await compute([unknown, exercise(TID_2, 0.8), makeSource({ tid: TID_3 })]);
        expect(absent.rawMetrics).to.include({ participatedRequiredCount: 2, avgScoreRatio: 0.4 });
    });

    it('excludes ongoing homework from closedRequiredCount denominator and deadlineRush calculation', async () => {
        const closedSet = makeSource({
            tid: TID_1,
            beginAt: new Date('2026-11-01T00:00:00.000Z'),
            endAt: new Date('2026-11-05T12:00:00.000Z'),
            submissions: [
                // Early submission on closed set (not rush)
                codeSub(101, 1001, new Date('2026-11-01T02:00:00.000Z'), true, 200),
            ],
            scoresByUid: new Map([[101, 1.0]]),
        });

        const ongoingEnd = new Date('2026-12-10T12:00:00.000Z'); // > BASE_NOW (2026-12-06)
        const ongoingSet = makeSource({
            tid: TID_ONGOING,
            beginAt: new Date('2026-12-05T00:00:00.000Z'),
            endAt: ongoingEnd,
            submissions: [
                // Student 102 submits inside what would be the last 1h of ongoingEnd if someone tampered clock, or near ongoingEnd
                codeSub(102, 2001, new Date(ongoingEnd.getTime() - 1800_000), true, 200),
            ],
            scoresByUid: new Map([[102, 0.8]]),
        });

        const res = await computeCoursePortrait({
            courseId: '6ac6f3ae0fd3a96e86193d46',
            courseTitle: '测试课',
            now: BASE_NOW,
            rosterSource: 'course_groups',
            rosterUids: [101, 102],
            sources: [closedSet, ongoingSet],
            configRevision: 1,
            requestedK: 'auto',
        });

        expect(res.closedSourceCount).to.equal(1);
        expect(res.ongoingSourceCount).to.equal(1);

        // Student 101 did not submit ongoingSet yet -> must STILL have 1/1 participation on closedRequired!
        const u101 = res.students.find((s) => s.uid === 101)!;
        expect(u101.rawMetrics.closedRequiredCount).to.equal(1);
        expect(u101.rawMetrics.participatedRequiredCount).to.equal(1);
        expect(u101.features.completionScore).to.equal(1);
        expect(u101.features.deadlineRush).to.equal(0);

        // Student 102 only submitted near endAt of an ONGOING set -> deadlineRush must remain 0!
        const u102 = res.students.find((s) => s.uid === 102)!;
        expect(u102.rawMetrics.deadlineRushRatio).to.equal(0);
        expect(u102.features.deadlineRush).to.equal(0);
    });

    it('handles empty, individual_only (<8), medium (8..19), and full (>=20) sample sizes properly', async () => {
        const emptySources = await computeCoursePortrait({
            courseId: TID_1,
            courseTitle: '空作业',
            now: BASE_NOW,
            rosterSource: 'course_groups',
            rosterUids: [101, 102],
            sources: [],
            configRevision: 0,
            requestedK: 'auto',
        });
        expect(emptySources.mode).to.equal('empty');
        expect(emptySources.emptyReason).to.equal('no_sources');

        const base = buildFourArchetypeDataset();
        const emptyStudents = await computeCoursePortrait({
            ...base,
            rosterUids: [],
        });
        expect(emptyStudents.mode).to.equal('empty');
        expect(emptyStudents.emptyReason).to.equal('no_students');

        const zeroSubmits = await computeCoursePortrait({
            ...base,
            rosterUids: [801, 802, 803],
        });
        expect(zeroSubmits.mode).to.equal('empty');
        expect(zeroSubmits.emptyReason).to.equal('no_submissions');
        expect(zeroSubmits.lowActivityStudents).to.equal(3);

        const fiveActive = await computeCoursePortrait({
            ...base,
            rosterUids: [101, 102, 201, 301, 401],
            requestedK: 'auto',
        });
        expect(fiveActive.mode).to.equal('individual_only');
        expect(fiveActive.selectedK).to.equal(0);

        const twelveActive = await computeCoursePortrait({
            ...base,
            rosterUids: [101, 102, 103, 201, 202, 203, 301, 302, 303, 401, 402, 403],
            requestedK: 'auto',
        });
        expect(twelveActive.mode).to.equal('clustered');
        expect(twelveActive.selectedK).to.be.within(2, 4);

        // 48 active students (add 16 more synthetic students)
        const extraSubs: PortraitRawSubmission[] = [];
        const extraScores = new Map(base.sources[0].scoresByUid);
        const extraUids = [...base.rosterUids];
        for (let u = 501; u <= 516; u++) {
            extraUids.push(u);
            extraScores.set(u, 0.75);
        }
        const sources48 = base.sources.map((src) => {
            const subs = [...src.submissions];
            const scores = new Map(src.scoresByUid);
            for (let u = 501; u <= 516; u++) {
                subs.push(codeSub(u, src.pids[0], new Date(src.beginAt.getTime() + (10 + (u - 500)) * 3600_000), true, 220));
                scores.set(u, 0.55 + ((u - 500) % 5) * 0.08);
            }
            return {
                ...src,
                submissions: [...subs, ...extraSubs],
                scoresByUid: scores,
                participatedUids: new Set(subs.map((s) => s.uid)),
            };
        });

        const auto48 = await computeCoursePortrait({
            ...base,
            rosterUids: extraUids,
            sources: sources48,
            requestedK: 'auto',
        });
        expect(auto48.mode).to.equal('clustered');
        expect(auto48.selectedK).to.be.within(4, 6);

        const manual5 = await computeCoursePortrait({
            ...base,
            rosterUids: extraUids,
            sources: sources48,
            requestedK: 5,
        });
        expect(manual5.selectedK).to.equal(5);
    });

    it('separates 4 canonical behavior groups with globally unique archetypes and applies teacher overrides', async () => {
        const input = buildFourArchetypeDataset();
        const result = await computeCoursePortrait({
            ...input,
            requestedK: 4,
            archetypeOverrides: {
                steady_pioneer: {
                    name: '课代表潜质组',
                    tagline: '老师刚发题你就写完了',
                },
            },
        });

        expect(result.mode).to.equal('clustered');
        expect(result.clusters).to.have.length(4);

        const archetypeSet = new Set<PortraitArchetypeId>(result.clusters.map((c) => c.archetypeId));
        expect(archetypeSet.size).to.equal(4);
        expect([...archetypeSet]).to.have.members([
            'steady_pioneer',
            'deadline_sprinter',
            'midnight_debugger',
            'grit_climber',
        ]);

        const pioneerCluster = result.clusters.find((c) => c.archetypeId === 'steady_pioneer')!;
        expect(pioneerCluster.name).to.equal('课代表潜质组');
        expect(pioneerCluster.tagline).to.equal('老师刚发题你就写完了');

        for (let u = 101; u <= 108; u++) {
            expect(result.students.find((s) => s.uid === u)?.archetypeId).to.equal('steady_pioneer');
        }
        for (let u = 201; u <= 208; u++) {
            expect(result.students.find((s) => s.uid === u)?.archetypeId).to.equal('deadline_sprinter');
        }
        for (let u = 301; u <= 308; u++) {
            expect(result.students.find((s) => s.uid === u)?.archetypeId).to.equal('midnight_debugger');
        }
        for (let u = 401; u <= 408; u++) {
            expect(result.students.find((s) => s.uid === u)?.archetypeId).to.equal('grit_climber');
        }
    });

    it('precisely filters speed_burst to pure code >=120 chars 1-shot ACs within 180s and avoids objective/short/WA false positives', async () => {
        const t0 = new Date('2026-11-02T04:00:00.000Z').getTime();
        const subs: PortraitRawSubmission[] = [];

        // uid 11: 18 objective / text-fill questions submitted at the exact same millisecond (0s) -> MUST NOT trigger
        for (let p = 1; p <= 18; p++) {
            subs.push({
                uid: 11,
                pid: p,
                at: new Date(t0),
                kind: 'non_code',
                lang: '_',
                isAc: true,
                codeLength: 500, // even if someone passed nonzero length with lang === '_'
            });
        }

        // uid 12: 5 short code problems (< 120 chars) in 20s -> MUST NOT trigger
        for (let p = 1; p <= 5; p++) {
            subs.push(codeSub(12, p, new Date(t0 + p * 4000), true, 95));
        }

        // uid 13: 4 long code problems in 40s, but each had a WA before AC -> MUST NOT trigger
        for (let p = 1; p <= 4; p++) {
            subs.push(codeSub(13, p, new Date(t0 + p * 8000), false, 200));
            subs.push(codeSub(13, p, new Date(t0 + p * 8000 + 2000), true, 210));
        }

        // uid 14: 3 1-shot long code ACs spaced 100s apart (total span 200s > 180s) -> MUST NOT trigger
        subs.push(codeSub(14, 1, new Date(t0), true, 200));
        subs.push(codeSub(14, 2, new Date(t0 + 100_000), true, 200));
        subs.push(codeSub(14, 3, new Date(t0 + 200_000), true, 200));

        // uid 15: 4 1-shot long code ACs (>= 120 chars) within 45s -> MUST TRIGGER!
        subs.push(codeSub(15, 1, new Date(t0), true, 150));
        subs.push(codeSub(15, 2, new Date(t0 + 15_000), true, 160));
        subs.push(codeSub(15, 3, new Date(t0 + 30_000), true, 170));
        subs.push(codeSub(15, 4, new Date(t0 + 45_000), true, 180));

        const src1 = makeSource({
            tid: TID_1,
            pids: Array.from({ length: 20 }, (_, i) => i + 1),
            submissions: subs,
            scoresByUid: new Map([
                [11, 1],
                [12, 1],
                [13, 1],
                [14, 1],
                [15, 1],
            ]),
        });
        const src2 = makeSource({
            tid: TID_2,
            beginAt: new Date('2026-11-10T00:00:00.000Z'),
            endAt: new Date('2026-11-15T00:00:00.000Z'),
            submissions: [11, 12, 13, 14, 15].map((u) =>
                codeSub(u, 99, new Date('2026-11-11T04:00:00.000Z'), true, 200),
            ),
            scoresByUid: new Map([11, 12, 13, 14, 15].map((u) => [u, 1])),
        });

        const res = await computeCoursePortrait({
            courseId: TID_1,
            courseTitle: '防误伤测试',
            now: BASE_NOW,
            rosterSource: 'course_groups',
            rosterUids: [11, 12, 13, 14, 15],
            sources: [src1, src2],
            configRevision: 1,
            requestedK: 'auto',
        });

        for (const uid of [11, 12, 13, 14]) {
            const st = res.students.find((s) => s.uid === uid)!;
            expect(st.speedBurst, `uid ${uid} should not trigger speedBurst`).to.equal(null);
            expect(st.awards.some((a) => a.id === 'speed_burst')).to.equal(false);
        }

        const st15 = res.students.find((s) => s.uid === 15)!;
        expect(st15.speedBurst).to.deep.equal({
            hitSetCount: 1,
            maxOneShotInWindow: 4,
            fastestSpanSec: 45,
            sampleChars: 160 + 170 + 180,
        });
        const burstAward = st15.awards.find((a) => a.id === 'speed_burst')!;
        expect(Boolean(burstAward)).to.equal(true);
        expect(burstAward.detail).to.include('45 秒');
        expect(burstAward.detail).to.include('4 道');
        for (const forbidden of ['作弊', '代写', '抄袭', 'AI']) {
            expect(burstAward.detail).to.not.include(forbidden);
        }
    });

    it('awards positive fun badges accurately and caps per-student awards at 2', async () => {
        const tDay = new Date('2026-11-02T04:00:00.000Z');
        const tNight = new Date('2026-11-02T16:30:00.000Z'); // 00:30 CST

        // uid 21 earns challenger + practice_keeper + night_watcher -> capped at top 2 (challenger, practice_keeper)
        const opt1 = makeSource({
            tid: TID_OPT_1,
            optional: true,
            submissions: [codeSub(21, 501, tDay, true, 200)],
            scoresByUid: new Map([[21, 0.8]]),
        });
        const opt2 = makeSource({
            tid: TID_OPT_2,
            optional: true,
            submissions: [codeSub(21, 502, tDay, true, 200)],
            scoresByUid: new Map([[21, 0.75]]),
        });

        // uid 22 earns unyielding (3 problems with >=4 attempts ending in AC)
        const unyieldingSubs: PortraitRawSubmission[] = [];
        for (const pid of [601, 602, 603]) {
            for (let k = 0; k < 4; k++) {
                unyieldingSubs.push(codeSub(22, pid, new Date(tDay.getTime() + k * 60_000), false, 200));
            }
            unyieldingSubs.push(codeSub(22, pid, new Date(tDay.getTime() + 5 * 60_000), true, 220));
        }

        // uid 23 earns first_try_ace (15 code ACs spaced 5 minutes apart so no speed_burst)
        const aceSubs: PortraitRawSubmission[] = [];
        for (let p = 1; p <= 15; p++) {
            aceSubs.push(codeSub(23, 700 + p, new Date(tDay.getTime() + p * 300_000), true, 200));
        }

        const nightSubsFor21: PortraitRawSubmission[] = Array.from({ length: 16 }, (_, idx) =>
            codeSub(21, 800 + idx, new Date(tNight.getTime() + idx * 300_000), idx % 2 === 0, 150),
        );

        const req1 = makeSource({
            tid: TID_1,
            submissions: [...unyieldingSubs, ...aceSubs, ...nightSubsFor21],
            scoresByUid: new Map([
                [21, 0.9],
                [22, 0.9],
                [23, 1.0],
            ]),
        });

        const practiceRecords: PortraitPracticeSubmission[] = [
            { uid: 21, sourceTid: TID_1, pid: 901, at: BASE_NOW, isAc: true },
            { uid: 21, sourceTid: TID_1, pid: 902, at: BASE_NOW, isAc: true },
            { uid: 21, sourceTid: TID_1, pid: 903, at: BASE_NOW, isAc: true },
        ];

        const res = await computeCoursePortrait({
            courseId: TID_1,
            courseTitle: '趣味奖测试',
            now: BASE_NOW,
            rosterSource: 'course_groups',
            rosterUids: [21, 22, 23],
            sources: [req1, opt1, opt2],
            practiceRecords,
            configRevision: 1,
            requestedK: 'auto',
        });

        const u21 = res.students.find((s) => s.uid === 21)!;
        expect(u21.awards).to.have.length(2);
        expect(u21.awards.map((a) => a.id)).to.deep.equal(['challenger', 'practice_keeper']);

        const u22 = res.students.find((s) => s.uid === 22)!;
        expect(u22.awards.map((a) => a.id)).to.include('unyielding');

        const u23 = res.students.find((s) => s.uid === 23)!;
        expect(u23.awards.map((a) => a.id)).to.include('first_try_ace');
    });

    it('enforces zero PII in Narrator input, falls back safely on error/timeout/bad schema, and keeps teacher overrides highest priority', async () => {
        const base = buildFourArchetypeDataset();
        let capturedPayloadJson = '';

        const validExternalNarrator: CoursePortraitNarrator = {
            id: 'campus-llm-mock',
            async narrate(payload) {
                capturedPayloadJson = JSON.stringify(payload);
                return {
                    clusters: {
                        steady_pioneer: { name: 'LLM早鸟名', tagline: 'LLM润色的早鸟简介' },
                        deadline_sprinter: { name: 'LLM冲刺名', tagline: 'LLM润色的冲刺简介' },
                    },
                    studentHighlights: {
                        [payload.students[0].anonId]: ['LLM生成的个性化正向总结一', 'LLM生成的个性化正向总结二'],
                    },
                };
            },
        };

        const withExternal = await computeCoursePortrait({
            ...base,
            narrator: validExternalNarrator,
            archetypeOverrides: {
                steady_pioneer: { name: '教师钦定早鸟名' },
            },
        });

        expect(withExternal.narratorId).to.equal('campus-llm-mock');
        expect(capturedPayloadJson).to.not.include('"uid"');
        expect(capturedPayloadJson).to.not.include('"studentId"');
        expect(capturedPayloadJson).to.not.include('"realName"');
        expect(capturedPayloadJson).to.not.include('101');
        expect(capturedPayloadJson).to.include('"s_001"');

        // Teacher override beats external narrator on name, while external narrator fills un-overridden tagline
        const pioneer = withExternal.clusters.find((c) => c.archetypeId === 'steady_pioneer')!;
        expect(pioneer.name).to.equal('教师钦定早鸟名');
        expect(pioneer.tagline).to.equal('LLM润色的早鸟简介');
        const sprinter = withExternal.clusters.find((c) => c.archetypeId === 'deadline_sprinter')!;
        expect(sprinter.name).to.equal('LLM冲刺名');
        expect(withExternal.students[0].highlights[0]).to.equal('LLM生成的个性化正向总结一');

        // Timeout fallback
        const slowNarrator: CoursePortraitNarrator = {
            id: 'slow-llm',
            narrate: () => new Promise((resolve) => setTimeout(() => resolve({}), 200)),
        };
        const afterTimeout = await computeCoursePortrait({
            ...base,
            narrator: slowNarrator,
            narratorTimeoutMs: 20,
        });
        expect(afterTimeout.narratorId).to.equal(LOCAL_NARRATOR_ID);
        expect(afterTimeout.clusters.find((c) => c.archetypeId === 'deadline_sprinter')?.name).to.equal(
            PORTRAIT_ARCHETYPE_DEFAULTS.deadline_sprinter.name,
        );

        // Schema violation fallback (overlong cluster name > 24 chars)
        const malformedNarrator: CoursePortraitNarrator = {
            id: 'bad-schema-llm',
            async narrate() {
                return {
                    clusters: {
                        steady_pioneer: { name: '这名字实在太长了超过了二十四个字符的上限肯定会被拒绝掉吧' },
                    },
                };
            },
        };
        const afterMalformed = await computeCoursePortrait({
            ...base,
            narrator: malformedNarrator,
        });
        expect(afterMalformed.narratorId).to.equal(LOCAL_NARRATOR_ID);
    });

    it('validates CoursePortraitConfigInput strictly', () => {
        const valid = parseCoursePortraitConfigInput({
            expectedRevision: 0,
            sources: [{ tid: TID_1, optional: false }, { tid: TID_OPT_1, optional: true }],
            requestedK: 'auto',
            published: true,
            showSpeedBurstAward: false,
            archetypeOverrides: {
                steady_pioneer: { name: '早起鸟', tagline: '精神百倍' },
            },
        });
        expect(valid.sources).to.have.length(2);
        expect(valid.archetypeOverrides.steady_pioneer?.name).to.equal('早起鸟');

        expect(() =>
            parseCoursePortraitConfigInput({
                expectedRevision: -1,
                sources: [],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            }),
        ).to.throw(/portrait_expected_revision_invalid/);

        expect(() =>
            parseCoursePortraitConfigInput({
                expectedRevision: 0,
                sources: [{ tid: 'not-an-oid', optional: false }],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            }),
        ).to.throw(/portrait_source_tid_invalid/);

        expect(() =>
            parseCoursePortraitConfigInput({
                expectedRevision: 0,
                sources: [{ tid: TID_1, optional: false }, { tid: TID_1, optional: true }],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
            }),
        ).to.throw(/portrait_source_duplicate/);

        expect(() =>
            parseCoursePortraitConfigInput({
                expectedRevision: 0,
                sources: [],
                requestedK: 'auto',
                published: false,
                showSpeedBurstAward: true,
                archetypeOverrides: {},
                extraField: 123,
            }),
        ).to.throw(/portrait_config_unknown_key/);
    });
});
