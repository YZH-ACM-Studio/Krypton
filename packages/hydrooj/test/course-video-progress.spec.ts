import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { Module } from 'node:module';
import { describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { CourseVideoProgressDoc } from '../src/model/course-video-progress';

function loadModel(collection: object): typeof import('../src/model/course-video-progress') {
    const dbPath = require.resolve('../src/service/db');
    const modelPath = require.resolve('../src/model/course-video-progress');
    const originalDb = require.cache[dbPath];
    const originalModel = require.cache[modelPath];
    const db = new Module(dbPath);
    db.exports = { collection: () => collection };
    require.cache[dbPath] = db;
    delete require.cache[modelPath];
    try {
        return require(modelPath);
    } finally {
        if (originalDb) require.cache[dbPath] = originalDb;
        else delete require.cache[dbPath];
        if (originalModel) require.cache[modelPath] = originalModel;
        else delete require.cache[modelPath];
    }
}

function progressStore() {
    const rows = new Map<number, CourseVideoProgressDoc>();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let blocked = false;
    const { applyProgressHeartbeat } = loadModel({
        async findOne({ uid }: { uid: number }) {
            return rows.get(uid) ?? null;
        },
        async replaceOne({ _id }: { _id: ObjectId }, doc: CourseVideoProgressDoc) {
            if (blocked) {
                blocked = false;
                started.resolve();
                await resume.promise;
            }
            const existing = rows.get(doc.uid);
            if (existing && !existing._id.equals(_id)) throw new Error('duplicate watch');
            rows.set(doc.uid, doc);
        },
    });
    const courseId = new ObjectId();
    const beat = (start: number, end: number, uid = 7) => applyProgressHeartbeat({
        domainId: 'system', courseId: new ObjectId(courseId), videoId: 'cv_sample', contentRevision: 2, uid, durationMs: 20_000,
        heartbeat: { covered: [start, end], position: end, playbackRate: 1, visible: true, seekForwardAttempts: 0 },
    });
    return { rows, beat, blockNext: () => { blocked = true; }, started: started.promise, resume };
}

describe('course video progress write ordering', () => {
    it('creates one row for concurrent first reports and leaves other students independent', async () => {
        const { beat, rows, blockNext, started, resume } = progressStore();
        blockNext();
        const first = beat(0, 5);
        await started;
        const retry = beat(0, 10);
        const other = beat(0, 4, 8);
        await setImmediate();
        const otherFinished = rows.has(8);
        resume.resolve();
        const [initial, updated] = await Promise.all([first, retry, other]);
        expect(otherFinished).to.equal(true);
        expect(initial._id.equals(updated._id)).to.equal(true);
        expect(rows.get(7)?.ranges).to.deep.equal([[0, 10]]);
    });

    it('retains completion when a slow write overlaps a longer retry or an older report arrives late', async () => {
        const { beat, rows, blockNext, started, resume } = progressStore();
        await beat(0, 10);
        blockNext();
        const slow = beat(10, 15);
        await started;
        const retry = beat(10, 20);
        await setImmediate();
        resume.resolve();
        const [, completed] = await Promise.all([slow, retry]);
        expect(completed.completedAt).to.be.instanceOf(Date);
        expect(rows.get(7)?.lastPosition).to.equal(20);
        const late = await beat(10, 15);
        expect(late.completedAt).to.equal(completed.completedAt);
        expect(late.coverageMs).to.equal(20_000);
        expect(late.ranges).to.deep.equal([[0, 20]]);
    });

    it('surfaces write failures and releases the waiting retry', async () => {
        const { beat, rows, blockNext, started, resume } = progressStore();
        blockNext();
        const first = beat(0, 5);
        await started;
        const retry = beat(0, 10);
        const failed = new Error('write failed');
        resume.reject(failed);
        const [a, b] = await Promise.allSettled([first, retry]);
        expect(a).to.deep.equal({ status: 'rejected', reason: failed });
        expect(b.status).to.equal('fulfilled');
        expect(rows.get(7)?.lastPosition).to.equal(10);
    });
});
