import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Service } from 'cordis';
import { BSON, ObjectId, type Db, type Document } from 'mongodb';
import { LEGACY_CONTEST_RULES } from '@hydrooj/common';
import type { Context } from 'hydrooj';
import {
    applyMigration,
    assertMigrationConnection,
    migrationHash,
    mongoMigrateStore,
    planMigration,
    SET_MIGRATE_COLLECTIONS,
    verifyMigration,
    type MigratePlan,
    type MigrateStore,
    type MigrationCollection,
    type MigrationSnapshot,
} from '../src/lib/set-migrate-tool';
import { runSetMigrateCommand } from '../src/commands/set-migrate';

global.Hydro ||= {
    version: { node: process.version, hydrooj: 'test' },
    model: {},
    module: new Proxy({} as Record<string, Record<string, unknown>>, {
        get(self, key: string) {
            self[key] ||= {};
            return self[key];
        },
    }),
    ui: {},
    error: {},
    lib: {},
    service: {},
    handler: {},
    script: {},
    locales: {},
} as unknown as typeof global.Hydro;

const { Context: HydroContext } = require('../src/context') as typeof import('../src/context');
if (!global.app) {
    global.app = new HydroContext();
    class FakeDb extends Service {
        constructor(ctx: ConstructorParameters<typeof Service>[0]) {
            super(ctx, 'db');
        }

        collection() {
            const cursor = {
                toArray: async () => [],
                sort() { return this; },
                limit() { return this; },
                project() { return this; },
            };
            return {
                find: () => cursor,
                findOne: async () => null,
                countDocuments: async () => 0,
                updateOne: async () => ({}),
                createIndex: async () => '',
            };
        }
    }
    void new FakeDb(global.app);
}

const { fs: hydroojFs, ProblemModel, Zip } = require('hydrooj') as typeof import('hydrooj');
const { apply: applyImportHoj } = require('../../import-hoj/index') as typeof import('../../import-hoj/index');
const { apply: applyImportQduoj } = require('../../import-qduoj/index') as typeof import('../../import-qduoj/index');

const begin = new Date('2026-11-01T00:00:00Z');
const end = new Date('2026-11-01T02:00:00Z');
const now = new Date('2026-11-01T03:00:00Z');

function id(seconds: number, discriminator = 0): ObjectId {
    return new ObjectId(
        `${ObjectId.createFromTime(begin.getTime() / 1000 + seconds).toHexString().slice(0, 8)}${discriminator.toString(16).padStart(16, '0')}`,
    );
}

function clone<T>(value: T): T {
    return BSON.EJSON.deserialize(BSON.EJSON.serialize(value)) as T;
}

function gates(plan: MigratePlan) {
    return {
        fingerprint: plan.fingerprint,
        backupConfirmed: plan.fingerprint,
        confirm: `APPLY:set-migrate:${plan.databaseName}:${plan.fingerprint}`,
        serviceStopped: true,
    };
}

async function createQuotaExceededZip(zipPath: string): Promise<void> {
    const writer = new Zip.ZipWriter(new Zip.Uint8ArrayWriter());
    await writer.add('prob1/ok.txt', new Zip.TextReader('partial-file-written-before-failure'));
    await writer.add('prob1/bomb.bin', new Zip.TextReader('tiny-payload'));
    const raw = Buffer.from(await writer.close());
    // Patch uncompressedSize of the second entry ('prob1/bomb.bin') in both local header and central directory
    // to 600 MiB (> DEFAULT_EXTRACT_ZIP_MAX_FILE_SIZE = 512 MiB) so entry 1 extracts to disk and entry 2 throws.
    const bombName = Buffer.from('prob1/bomb.bin');
    const oversized = 600 * 1024 * 1024;
    let patched = 0;
    for (let i = 0; i <= raw.length - 4; i++) {
        const sig = raw.readUInt32LE(i);
        if (sig === 0x04034b50) {
            const nameLen = raw.readUInt16LE(i + 26);
            if (nameLen === bombName.length && raw.subarray(i + 30, i + 30 + nameLen).equals(bombName)) {
                raw.writeUInt32LE(oversized, i + 22);
                patched += 1;
            }
        } else if (sig === 0x02014b50) {
            const nameLen = raw.readUInt16LE(i + 28);
            if (nameLen === bombName.length && raw.subarray(i + 46, i + 46 + nameLen).equals(bombName)) {
                raw.writeUInt32LE(oversized, i + 24);
                patched += 1;
            }
        }
    }
    assert.equal(patched, 2, 'expected to patch both local header and central directory for bomb.bin');
    await fs.writeFile(zipPath, raw);
}

interface ImportHandlerInstance {
    fromFile(domainId: string, zipfile: string, knowledgeMapId?: string): Promise<void>;
}

async function captureImportHandler(applyPlugin: (ctx: Context) => Promise<void>): Promise<new () => ImportHandlerInstance> {
    let HandlerCtor: (new () => ImportHandlerInstance) | null = null;
    const mockCtx = {
        Route(_name: string, _path: string, handler: new () => ImportHandlerInstance) {
            HandlerCtor = handler;
        },
        injectUI() {},
        i18n: { load() {} },
    } as unknown as Context;
    await applyPlugin(mockCtx);
    assert.ok(HandlerCtor, 'plugin did not register route handler');
    return HandlerCtor;
}

function multiDomainFixture(): { snapshot: MigrationSnapshot; tids: ObjectId[] } {
    const snapshot = Object.fromEntries(SET_MIGRATE_COLLECTIONS.map((collection) => [collection, []])) as MigrationSnapshot;
    const tids: ObjectId[] = [];
    for (const [index, rule] of LEGACY_CONTEST_RULES.entries()) {
        const tid = id(0, index + 1);
        tids.push(tid);
        const pid = index + 1;
        const rid = id(100, pid);
        const uid = 100 + pid;
        const detail: Document = { pid, rid, score: 100, status: 1 };
        const record: Document = {
            _id: rid,
            domainId: 'test',
            contest: tid,
            uid,
            pid,
            score: 100,
            status: 1,
            code: index === 0 ? 'q: A\n' : 'int main() {}',
            lang: 'cpp',
            judgeAt: new Date(begin.getTime() + 110_000),
        };
        if (rule === 'strictioi') {
            record.subtasks = { 1: { score: 100, status: 1 } };
            detail.subtasks = clone(record.subtasks);
        }
        const status: Document = {
            _id: id(0, 200 + pid),
            domainId: 'test',
            docType: 30,
            docId: tid,
            uid,
            attend: 1,
            journal: [clone(detail)],
            detail: { [pid]: clone(detail) },
            score: 100,
        };
        const contest: Document = {
            _id: id(0, 300 + pid),
            domainId: 'test',
            docType: 30,
            docId: tid,
            rule,
            beginAt: begin,
            endAt: end,
            pids: [pid],
            owner: 42,
        };
        if (rule === 'homework') {
            contest.penaltySince = end;
            contest.penaltyRules = {};
            status.penaltyScore = 100;
            status.detail[pid].penaltyScore = 100;
            status.detail[pid].time = 100;
            status.time = 100;
        }
        if (rule === 'exam') {
            Object.assign(contest, { examAttemptLimit: 4, examPassScore: 60 });
            Object.assign(status, {
                startAt: begin,
                paperFinalizedAt: new Date(begin.getTime() + 200_000),
                examAttemptsUsed: 3,
                examJournalAfter: id(1),
            });
            // Historical record below examJournalAfter floor (in-scope contest, NOT mutated).
            snapshot.record.push({
                _id: id(0, 800 + pid),
                domainId: 'test',
                contest: tid,
                uid,
                pid,
                score: 50,
                status: 2,
                code: 'int main() { return 1; }',
                lang: 'cpp',
                judgeAt: new Date(begin.getTime() + 500),
            });
        }
        if (rule === 'acm') {
            contest.participationMode = 'team';
            const teamId = id(0, 700 + pid);
            record.contestTeamId = teamId;
            Object.assign(status, { accept: 1, time: 100 });
            Object.assign(status.detail[pid], { real: 100, penalty: 0, naccept: 0, time: 100 });
            snapshot['contest.teams'].push({
                _id: id(0, 710 + pid),
                domainId: 'test',
                contestId: tid,
                teamId,
                active: true,
                memberUids: [uid],
                captainUid: uid,
            });
            snapshot['contest.teamStatuses'].push({
                ...clone(status),
                _id: id(0, 720 + pid),
                contestId: tid,
                teamId,
                revision: 1,
            });
        }
        if (rule === 'ledo') status.detail[pid].penaltyScore = 100;
        const problemDoc: Document = index === 0
            ? {
                _id: id(0, 400 + pid),
                docType: 10,
                domainId: 'test',
                docId: pid,
                problemKind: 'single',
                config: { type: 'objective', answers: { q: ['A', 100, { kind: 'single' }] } },
            }
            : {
                _id: id(0, 400 + pid),
                docType: 10,
                domainId: 'test',
                docId: pid,
                problemKind: 'programming',
                config: 'type: default\n',
            };
        snapshot.document.push(contest, problemDoc);
        snapshot['document.status'].push(status);
        snapshot.record.push(record);
        snapshot['vigil.paper_draft'].push({
            _id: id(0, 500 + pid),
            domainId: 'test',
            tid,
            uid,
            pid,
            answers: { main: `draft-${pid}` },
            updatedAt: now,
        });
    }

    // Add unrelated/out-of-scope docs across all 9 collections (multi-domain + same-domain non-target).
    const otherTid = id(0, 950);
    const otherDomainTid = id(0, 951);
    snapshot.document.push(
        { _id: id(0, 900), docType: 60, domainId: 'test', courseId: id(0, 901), homeworkIds: tids, content: 'untouched course' },
        { _id: id(0, 902), docType: 10, domainId: 'test', docId: 999, problemKind: 'programming', config: 'type: default\n', content: 'unused large problem' },
        { _id: id(0, 903), docType: 30, domainId: 'other', docId: otherDomainTid, rule: 'oi', pids: [999] },
        { _id: 'non-oid-doc', docType: 60, domainId: 'other', content: 'string-id-document' },
    );
    snapshot['document.status'].push(
        { _id: id(0, 910), domainId: 'test', docType: 30, docId: otherTid, uid: 500, score: 80 },
        { _id: id(0, 911), domainId: 'other', docType: 30, docId: otherDomainTid, uid: 501, score: 60 },
    );
    for (let i = 0; i < 25; i++) {
        snapshot.record.push(
            { _id: id(300 + i, 1000 + i), domainId: 'test', uid: 200 + i, pid: 999, score: 100, status: 1, code: 'practice-code'.repeat(20) },
            { _id: id(300 + i, 2000 + i), domainId: 'other', contest: otherDomainTid, uid: 300 + i, pid: 999, score: 50, status: 2, code: 'other-domain'.repeat(20) },
        );
    }
    snapshot['contest.teams'].push({
        _id: id(0, 920), domainId: 'other', contestId: otherDomainTid, teamId: id(0, 921), active: true, memberUids: [501],
    });
    snapshot['contest.teamStatuses'].push({
        _id: id(0, 922), domainId: 'other', contestId: otherDomainTid, teamId: id(0, 921), accept: 0, time: 0,
    });
    snapshot['contest.rounds'].push({
        _id: id(0, 930), domainId: 'other', tid: otherDomainTid, participantKey: 'u:501', roundNo: 1, state: 'closed',
    });
    snapshot['contest.answers'].push({
        _id: id(0, 931), domainId: 'other', roundId: id(0, 930), pid: 999, version: 1,
    });
    snapshot['contest.answerOperations'].push({
        _id: id(0, 932), domainId: 'other', tid: otherDomainTid, roundId: id(0, 930), operationId: 'other-op',
    });
    return { snapshot, tids };
}

function matchesSimpleFilter(doc: Document, filter: Document): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (expected && typeof expected === 'object' && '$in' in expected && Array.isArray(expected.$in)) {
            const actual = doc[key];
            const found = expected.$in.some((item: unknown) => (
                item instanceof ObjectId && actual instanceof ObjectId ? item.equals(actual) : item === actual
            ));
            if (!found) return false;
            continue;
        }
        const actual = doc[key];
        if (expected instanceof ObjectId) {
            if (!(actual instanceof ObjectId) || !actual.equals(expected)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function createMockCursorDb(initial: MigrationSnapshot, databaseName = 'set_migrate_stream_test') {
    const data = clone(initial);
    const stats = {
        openCursors: 0,
        totalCursorsOpened: 0,
        toArrayCalls: 0,
        inserts: 0,
        replaces: 0,
    };
    const db = {
        databaseName,
        collection(name: MigrationCollection) {
            return {
                find(filter: Document = {}) {
                    stats.openCursors += 1;
                    stats.totalCursorsOpened += 1;
                    let closed = false;
                    const close = async () => {
                        if (!closed) {
                            closed = true;
                            stats.openCursors -= 1;
                        }
                    };
                    const matching = () => data[name].filter((doc) => matchesSimpleFilter(doc, filter)).map((doc) => clone(doc));
                    return {
                        async toArray() {
                            stats.toArrayCalls += 1;
                            const rows = matching();
                            await close();
                            return rows;
                        },
                        close,
                        async *[Symbol.asyncIterator]() {
                            const rows = matching();
                            try {
                                for (const row of rows) yield row;
                            } finally {
                                await close();
                            }
                        },
                    };
                },
                async insertOne(doc: Document) {
                    if (data[name].some((row) => row._id instanceof ObjectId && doc._id instanceof ObjectId && row._id.equals(doc._id))) {
                        const err = new Error('E11000 duplicate key') as Error & { code?: number };
                        err.code = 11000;
                        throw err;
                    }
                    data[name].push(clone(doc));
                    stats.inserts += 1;
                    return { acknowledged: true, insertedId: doc._id };
                },
                async replaceOne(filter: Document, replacement: Document) {
                    const expectedBefore = filter.$expr?.$eq?.[1]?.$literal;
                    const index = data[name].findIndex((row) => row._id instanceof ObjectId && filter._id instanceof ObjectId && row._id.equals(filter._id));
                    if (index < 0) return { matchedCount: 0, modifiedCount: 0 };
                    if (expectedBefore !== undefined && migrationHash(data[name][index]) !== migrationHash(expectedBefore)) {
                        return { matchedCount: 0, modifiedCount: 0 };
                    }
                    data[name][index] = clone(replacement);
                    stats.replaces += 1;
                    return { matchedCount: 1, modifiedCount: 1 };
                },
            };
        },
    } as unknown as Db;
    return { db, data, stats };
}

const resolveImportKnowledgeMap: typeof ProblemModel.resolveProgrammingKnowledgeMap = async () => {
    const mapId = new ObjectId();
    return {
        mapId,
        mapIds: [mapId],
        mapTitle: 'Import test',
        nodeIds: [],
        nodePaths: [],
        tags: [],
    };
};

describe('wave5 import-hoj & import-qduoj extractZip cleanup', () => {
    for (const [label, applyPlugin, subdir] of [
        ['import-hoj', applyImportHoj, 'import-hoj'],
        ['import-qduoj', applyImportQduoj, 'import-qduoj'],
    ] as const) {
        it(`${label} cleans up tmp dir and closes zip on corrupt archive`, async () => {
            const HandlerCtor = await captureImportHandler(applyPlugin);
            const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `wave5-${label}-corrupt-`));
            const corruptZip = path.join(workDir, 'corrupt.zip');
            await fs.writeFile(corruptZip, Buffer.from('not-a-valid-zip-archive-payload'));
            const baseTmp = path.join(os.tmpdir(), 'hydro', subdir);
            await fs.mkdir(baseTmp, { recursive: true });
            const beforeEntries = new Set(await fs.readdir(baseTmp));
            const origResolve = ProblemModel.resolveProgrammingKnowledgeMap;
            const origClose = Zip.ZipReader.prototype.close;
            let closeCalls = 0;
            Zip.ZipReader.prototype.close = async function patchedClose(...args: unknown[]) {
                closeCalls += 1;
                return origClose.apply(this, args as []);
            };
            ProblemModel.resolveProgrammingKnowledgeMap = resolveImportKnowledgeMap;
            try {
                const handler = Object.create(HandlerCtor.prototype) as ImportHandlerInstance;
                await assert.rejects(() => handler.fromFile('system', corruptZip));
                assert.ok(closeCalls >= 1, `${label} must close ZipReader on corrupt zip`);
                const afterEntries = await fs.readdir(baseTmp);
                const leaked = afterEntries.filter((name) => !beforeEntries.has(name));
                assert.deepEqual(leaked, [], `${label} leaked tmp dirs on corrupt zip: ${leaked.join(', ')}`);
            } finally {
                Zip.ZipReader.prototype.close = origClose;
                ProblemModel.resolveProgrammingKnowledgeMap = origResolve;
                await fs.rm(workDir, { recursive: true, force: true });
            }
        });

        it(`${label} cleans up partially extracted tmp dir when extractZip hits quota limit`, async () => {
            const HandlerCtor = await captureImportHandler(applyPlugin);
            const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `wave5-${label}-bomb-`));
            const bombZip = path.join(workDir, 'bomb.zip');
            await createQuotaExceededZip(bombZip);
            const baseTmp = path.join(os.tmpdir(), 'hydro', subdir);
            await fs.mkdir(baseTmp, { recursive: true });
            const beforeEntries = new Set(await fs.readdir(baseTmp));
            const origResolve = ProblemModel.resolveProgrammingKnowledgeMap;
            const origClose = Zip.ZipReader.prototype.close;
            let closeCalls = 0;
            Zip.ZipReader.prototype.close = async function patchedClose(...args: unknown[]) {
                closeCalls += 1;
                return origClose.apply(this, args as []);
            };
            ProblemModel.resolveProgrammingKnowledgeMap = resolveImportKnowledgeMap;
            try {
                const handler = Object.create(HandlerCtor.prototype) as ImportHandlerInstance;
                await assert.rejects(() => handler.fromFile('system', bombZip), /Zip entry too large/);
                assert.ok(closeCalls >= 1, `${label} must close ZipReader on quota error`);
                const afterEntries = await fs.readdir(baseTmp);
                const leaked = afterEntries.filter((name) => !beforeEntries.has(name));
                assert.deepEqual(leaked, [], `${label} leaked partially extracted tmp dirs: ${leaked.join(', ')}`);
            } finally {
                Zip.ZipReader.prototype.close = origClose;
                ProblemModel.resolveProgrammingKnowledgeMap = origResolve;
                await fs.rm(workDir, { recursive: true, force: true });
            }
        });
    }
});

describe('wave5 set-migrate streaming parity and tamper detection', () => {
    it('produces bit-for-bit identical plan, protected facts, and fingerprint via planFromStream vs snapshot()', async () => {
        const { snapshot, tids } = multiDomainFixture();
        const uri = 'mongodb://127.0.0.1:27099/set_migrate_stream_test';
        const connFp = assertMigrationConnection(uri, 'set_migrate_stream_test');
        const { db, stats } = createMockCursorDb(snapshot, 'set_migrate_stream_test');
        const store = mongoMigrateStore(db, connFp);
        assert.ok(store.planFromStream, 'mongoMigrateStore must implement planFromStream');
        assert.ok(store.inspectStateFromStream, 'mongoMigrateStore must implement inspectStateFromStream');

        const scope = { domainId: 'test', tids };
        const streamPlan = await store.planFromStream(scope, store, now);
        assert.equal(stats.toArrayCalls, 0, 'planFromStream must stream cursors without calling toArray()');
        assert.equal(stats.openCursors, 0, 'planFromStream must close all cursors');

        const snapPlan = planMigration(await store.snapshot(), scope, store, now);
        assert.deepEqual(streamPlan.diagnostics, []);
        assert.deepEqual(streamPlan.diagnostics, snapPlan.diagnostics);
        assert.deepEqual(streamPlan.participants, snapPlan.participants);
        assert.deepEqual(streamPlan.mutations, snapPlan.mutations);
        assert.deepEqual(streamPlan.protected, snapPlan.protected);
        assert.equal(streamPlan.fingerprint, snapPlan.fingerprint);
    });

    it('matches snapshot() diagnostics and protected hashes even when out-of-scope round/answer _ids collide', async () => {
        const { snapshot, tids } = multiDomainFixture();
        const uri = 'mongodb://127.0.0.1:27099/set_migrate_stream_test';
        const connFp = assertMigrationConnection(uri, 'set_migrate_stream_test');
        const baselinePlan = planMigration(snapshot, { domainId: 'test', tids }, { databaseName: 'set_migrate_stream_test', connectionFingerprint: connFp }, now);
        const plannedRound = baselinePlan.mutations.find((m) => m.collection === 'contest.rounds')!;
        const plannedAnswer = baselinePlan.mutations.find((m) => m.collection === 'contest.answers')!;
        // Insert colliding _id rows belonging to an unrelated domain.
        snapshot['contest.rounds'].push({ _id: plannedRound.id, domainId: 'other', tid: id(0, 999), state: 'closed' });
        snapshot['contest.answers'].push({ _id: plannedAnswer.id, domainId: 'other', pid: 999, version: 1 });

        const { db, stats } = createMockCursorDb(snapshot, 'set_migrate_stream_test');
        const store = mongoMigrateStore(db, connFp);
        const streamPlan = await store.planFromStream!({ domainId: 'test', tids }, store, now);
        assert.equal(stats.openCursors, 0);
        assert.equal(stats.toArrayCalls, 0);
        const snapPlan = planMigration(snapshot, { domainId: 'test', tids }, store, now);
        assert.ok(streamPlan.diagnostics.some((d) => d.code.startsWith('set_migrate_target_exists:contest.rounds:')));
        assert.ok(streamPlan.diagnostics.some((d) => d.code.startsWith('set_migrate_target_exists:contest.answers:')));
        assert.deepEqual(streamPlan.diagnostics, snapPlan.diagnostics);
        assert.deepEqual(streamPlan.protected, snapPlan.protected);
        assert.equal(streamPlan.fingerprint, snapPlan.fingerprint);
    });

    it('runs applyMigration and verifyMigration via inspectStateFromStream without snapshot() and detects non-target tampering', async () => {
        const { snapshot, tids } = multiDomainFixture();
        const uri = 'mongodb://127.0.0.1:27099/set_migrate_stream_test';
        const connFp = assertMigrationConnection(uri, 'set_migrate_stream_test');
        const { db, data, stats } = createMockCursorDb(snapshot, 'set_migrate_stream_test');
        const rawStore = mongoMigrateStore(db, connFp);
        const streamOnlyStore: MigrateStore = {
            ...rawStore,
            async snapshot() {
                throw new Error('snapshot_must_not_be_called_when_streaming_available');
            },
        };

        const plan = await streamOnlyStore.planFromStream!({ domainId: 'test', tids }, streamOnlyStore, now);
        assert.deepEqual(plan.diagnostics, []);
        const applied = await applyMigration(streamOnlyStore, plan, gates(plan));
        assert.equal(applied.written, plan.mutations.length);
        assert.equal(applied.kept, 0);
        assert.equal(stats.toArrayCalls, 0);
        assert.equal(stats.openCursors, 0);

        await verifyMigration(streamOnlyStore, plan);
        assert.deepEqual(await applyMigration(streamOnlyStore, plan, gates(plan)), { written: 0, kept: plan.mutations.length });
        assert.equal(stats.toArrayCalls, 0);
        assert.equal(stats.openCursors, 0);

        // Tamper with an unrelated out-of-scope record in another domain -> must trigger set_migrate_non_target_changed.
        const unrelatedRecord = data.record.find((row) => row.domainId === 'other')!;
        const originalCode = unrelatedRecord.code;
        unrelatedRecord.code = 'tampered-unrelated-record';
        await assert.rejects(() => verifyMigration(streamOnlyStore, plan), /set_migrate_non_target_changed/);
        await assert.rejects(() => applyMigration(streamOnlyStore, plan, gates(plan)), /set_migrate_non_target_changed/);
        assert.equal(stats.openCursors, 0);
        unrelatedRecord.code = originalCode;

        // Tamper with an unrelated vigil.paper_draft -> must trigger set_migrate_non_target_changed.
        const originalDraft = clone(data['vigil.paper_draft'][0].answers);
        data['vigil.paper_draft'][0].answers = { main: 'tampered-draft' };
        await assert.rejects(() => verifyMigration(streamOnlyStore, plan), /set_migrate_non_target_changed/);
        data['vigil.paper_draft'][0].answers = originalDraft;

        // Tamper with a migrated target round -> must trigger set_migrate_target_changed.
        const migratedRound = data['contest.rounds'].find((row) => row.domainId === 'test')!;
        migratedRound.total = 0;
        await assert.rejects(() => verifyMigration(streamOnlyStore, plan), /set_migrate_target_changed/);
        assert.equal(stats.openCursors, 0);
    });

    it('commands/set-migrate uses streaming plan/apply/verify, drops first pass plan, and detects mid-plan source change', async () => {
        const { snapshot, tids } = multiDomainFixture();
        const uri = 'mongodb://127.0.0.1:27099/set_migrate_stream_test';
        const connFp = assertMigrationConnection(uri, 'set_migrate_stream_test');
        const { db, data, stats } = createMockCursorDb(snapshot, 'set_migrate_stream_test');
        const rawStore = mongoMigrateStore(db, connFp);
        let streamPlanCalls = 0;
        let closeCalls = 0;
        const store = {
            ...rawStore,
            async snapshot(): Promise<MigrationSnapshot> {
                throw new Error('snapshot_must_not_be_called_by_cli_when_streaming');
            },
            async planFromStream(
                scope: { domainId: string; tids: ObjectId[] },
                identity: Pick<MigrateStore, 'databaseName' | 'connectionFingerprint'>,
                at: Date,
            ) {
                streamPlanCalls += 1;
                return rawStore.planFromStream!(scope, identity, at);
            },
            async close() {
                closeCalls += 1;
            },
        };

        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave5-set-migrate-cli-'));
        const report = path.join(dir, 'plan.json');
        const deps = { connect: async () => store, now: () => now };
        const options = { uri, database: 'set_migrate_stream_test', domain: 'test', tids: tids.map(String).join(',') };
        try {
            const planRes = await runSetMigrateCommand('plan', report, options, deps);
            assert.equal(planRes.ok, true);
            assert.equal(streamPlanCalls, 2);
            assert.equal(stats.toArrayCalls, 0);

            await runSetMigrateCommand('apply', report, {
                ...options,
                actor: '42',
                fingerprint: planRes.fingerprint,
                backupConfirmed: planRes.fingerprint,
                confirm: `APPLY:set-migrate:set_migrate_stream_test:${planRes.fingerprint}`,
                serviceStopped: true,
            }, deps);
            await runSetMigrateCommand('verify', report, options, deps);
            assert.equal(stats.toArrayCalls, 0);
            assert.equal(stats.openCursors, 0);
            assert.equal(closeCalls, 3);

            // Detect non-target change between pass 1 and pass 2 of CLI plan.
            let mutateOnSecondPass = 0;
            const racingReport = path.join(dir, 'plan-race.json');
            const racingDeps = {
                connect: async () => ({
                    ...store,
                    async planFromStream(
                        scope: { domainId: string; tids: ObjectId[] },
                        identity: Pick<MigrateStore, 'databaseName' | 'connectionFingerprint'>,
                        at: Date,
                    ) {
                        mutateOnSecondPass += 1;
                        if (mutateOnSecondPass === 2) data.record.find((r) => r.domainId === 'other')!.code = 'raced-between-passes';
                        return rawStore.planFromStream!(scope, identity, at);
                    },
                }),
                now: () => now,
            };
            await assert.rejects(() => runSetMigrateCommand('plan', racingReport, options, racingDeps), /set_migrate_source_changed_during_plan/);
        } finally {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });
});

describe('wave5 import-hoj & import-qduoj testcase path traversal and symlink guard', () => {
    async function buildArchiveFromFiles(entries: Array<{ name: string; content?: Buffer | string; directory?: boolean }>): Promise<Buffer> {
        const writer = new Zip.Uint8ArrayWriter();
        const zw = new Zip.ZipWriter(writer, { useWebWorkers: false });
        for (const entry of entries) {
            if (entry.directory) {
                await zw.add(entry.name, undefined, { directory: true });
            } else if (typeof entry.content === 'string') {
                await zw.add(entry.name, new Zip.TextReader(entry.content));
            } else {
                await zw.add(entry.name, new Zip.Uint8ArrayReader(new Uint8Array(entry.content || Buffer.alloc(0))));
            }
        }
        await zw.close();
        const raw = await writer.getData();
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }

    it('rejects HOJ traversal/absolute/separator testcase paths before ProblemModel.addTestdata or file reads', async () => {
        const HandlerCtor = await captureImportHandler(applyImportHoj);
        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave5-hoj-traversal-'));
        const origResolve = ProblemModel.resolveProgrammingKnowledgeMap;
        const origAddProblem = ProblemModel.addTrustedProgrammingProblem;
        const origAddTestdata = ProblemModel.addTestdata;
        const origGet = ProblemModel.get;
        const addTestdataCalls: Array<{ name: string; file: unknown }> = [];
        let addProblemCalls = 0;
        ProblemModel.resolveProgrammingKnowledgeMap = resolveImportKnowledgeMap;
        ProblemModel.get = (async () => null) as typeof ProblemModel.get;
        ProblemModel.addTrustedProgrammingProblem = (async () => {
            addProblemCalls += 1;
            return 9001;
        }) as typeof ProblemModel.addTrustedProgrammingProblem;
        ProblemModel.addTestdata = (async (_d: string, _p: number, name: string, f: unknown) => {
            addTestdataCalls.push({ name, file: f });
        }) as typeof ProblemModel.addTestdata;

        try {
            const makeHojJson = (samples: Array<{ input: string; output: string; score?: number }>) => ({
                problem: {
                    problemId: 'HOJ1',
                    title: 'Traversal',
                    description: 'desc',
                    input: 'in',
                    output: 'out',
                    hint: '',
                    source: '',
                    timeLimit: 1000,
                    memoryLimit: 256,
                },
                tags: [],
                samples,
            });

            // Control case: valid HOJ archive reaches addTestdata
            const validZipPath = path.join(workDir, 'valid-hoj.zip');
            await fs.writeFile(
                validZipPath,
                await buildArchiveFromFiles([
                    { name: 'prob.json', content: JSON.stringify(makeHojJson([{ input: '1.in', output: '1.out', score: 100 }])) },
                    { name: 'prob/', directory: true },
                    { name: 'prob/1.in', content: '1\n' },
                    { name: 'prob/1.out', content: '2\n' },
                ]),
            );
            const okHandler = Object.create(HandlerCtor.prototype) as ImportHandlerInstance & { user: { _id: number } };
            okHandler.user = { _id: 1 };
            await okHandler.fromFile('system', validZipPath);
            assert.equal(addProblemCalls, 1);
            assert.equal(addTestdataCalls.some((c) => c.name === '1.in'), true);
            addProblemCalls = 0;
            addTestdataCalls.length = 0;

            for (const badInput of ['../../../../etc/passwd', '/etc/passwd', 'sub/1.in', 'bad\\1.in', '..', '.', '', '1.in\0.txt']) {
                const zipPath = path.join(workDir, `bad-${addTestdataCalls.length}-${Math.random().toString(36).slice(2)}.zip`);
                const zipBuf = await buildArchiveFromFiles([
                    { name: 'prob.json', content: JSON.stringify(makeHojJson([{ input: badInput, output: '1.out', score: 100 }])) },
                    { name: 'prob/', directory: true },
                    { name: 'prob/1.out', content: '2\n' },
                ]);
                await fs.writeFile(zipPath, zipBuf);
                const handler = Object.create(HandlerCtor.prototype) as ImportHandlerInstance & { user: { _id: number } };
                handler.user = { _id: 1 };
                await assert.rejects(
                    () => handler.fromFile('system', zipPath),
                    (err: unknown) =>
                        err instanceof Error &&
                        err.name === 'ValidationError' &&
                        (err as { params?: unknown[] }).params?.[1] !== 'No problemset imported',
                    `expected path ValidationError for HOJ input ${JSON.stringify(badInput)}`,
                );
                assert.equal(addProblemCalls, 0);
                assert.equal(addTestdataCalls.length, 0);
            }
        } finally {
            ProblemModel.resolveProgrammingKnowledgeMap = origResolve;
            ProblemModel.get = origGet;
            ProblemModel.addTrustedProgrammingProblem = origAddProblem;
            ProblemModel.addTestdata = origAddTestdata;
            await fs.rm(workDir, { recursive: true, force: true });
        }
    });

    it('rejects QDUOJ traversal/symlink testcase paths before ProblemModel.addTestdata while allowing valid output_name "-"', async () => {
        const HandlerCtor = await captureImportHandler(applyImportQduoj);
        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave5-qduoj-traversal-'));
        const origResolve = ProblemModel.resolveProgrammingKnowledgeMap;
        const origAddProblem = ProblemModel.addTrustedProgrammingProblem;
        const origAddTestdata = ProblemModel.addTestdata;
        const origGet = ProblemModel.get;
        const origEdit = ProblemModel.edit;
        const fsPromises = hydroojFs.promises;
        const origLstat = fsPromises.lstat;
        const addTestdataCalls: Array<{ name: string; file: unknown }> = [];
        let addProblemCalls = 0;
        ProblemModel.resolveProgrammingKnowledgeMap = resolveImportKnowledgeMap;
        ProblemModel.get = (async () => null) as typeof ProblemModel.get;
        ProblemModel.addTrustedProgrammingProblem = (async () => {
            addProblemCalls += 1;
            return 9002;
        }) as typeof ProblemModel.addTrustedProgrammingProblem;
        ProblemModel.addTestdata = (async (_d: string, _p: number, name: string, f: unknown) => {
            addTestdataCalls.push({ name, file: f });
        }) as typeof ProblemModel.addTestdata;
        ProblemModel.edit = (async () => ({}) as any) as typeof ProblemModel.edit;

        try {
            const makeQduojJson = (cases: Array<{ input_name: string; output_name: string; score: number }>) => ({
                tags: [],
                title: 'QDUOJ Traversal',
                description: { format: 'html', value: '<p>desc</p>' },
                input_description: { format: 'html', value: '<p>in</p>' },
                output_description: { format: 'html', value: '<p>out</p>' },
                samples: [{ input: '1', output: '1' }],
                hint: { format: 'html', value: '' },
                source: '',
                display_id: 'Q1',
                time_limit: 1000,
                memory_limit: 256,
                test_case_score: cases,
            });

            // Traversal input_name (pkg/ wrapper is stripped by extractZip({ strip: true }) leaving p1/problem.json)
            const badZip = path.join(workDir, 'bad-qduoj.zip');
            await fs.writeFile(
                badZip,
                await buildArchiveFromFiles([
                    { name: 'pkg/', directory: true },
                    { name: 'pkg/p1/', directory: true },
                    { name: 'pkg/p1/problem.json', content: JSON.stringify(makeQduojJson([{ input_name: '../../../../etc/passwd', output_name: '-', score: 100 }])) },
                    { name: 'pkg/p1/testcase/', directory: true },
                    { name: 'pkg/p1/testcase/1.in', content: '1\n' },
                ]),
            );
            const handler = Object.create(HandlerCtor.prototype) as ImportHandlerInstance & { user: { _id: number } };
            handler.user = { _id: 1 };
            await assert.rejects(
                () => handler.fromFile('system', badZip),
                (err: unknown) =>
                    err instanceof Error &&
                    err.name === 'ValidationError' &&
                    (err as { params?: unknown[] }).params?.[1] !== 'No problemset imported',
            );
            assert.equal(addProblemCalls, 0);
            assert.equal(addTestdataCalls.length, 0);

            // Symlink testcase file must be rejected by lstat check
            const symlinkZip = path.join(workDir, 'symlink-qduoj.zip');
            await fs.writeFile(
                symlinkZip,
                await buildArchiveFromFiles([
                    { name: 'pkg/', directory: true },
                    { name: 'pkg/p1/', directory: true },
                    { name: 'pkg/p1/problem.json', content: JSON.stringify(makeQduojJson([{ input_name: 'link.in', output_name: '-', score: 100 }])) },
                    { name: 'pkg/p1/testcase/', directory: true },
                    { name: 'pkg/p1/testcase/link.in', content: '1\n' },
                ]),
            );
            fsPromises.lstat = (async (target: Parameters<typeof origLstat>[0]) => {
                if (String(target).endsWith(`${path.sep}link.in`)) {
                    return { isSymbolicLink: () => true, isFile: () => false } as unknown as Awaited<ReturnType<typeof origLstat>>;
                }
                return origLstat.call(fsPromises, target);
            }) as typeof origLstat;
            await assert.rejects(
                () => handler.fromFile('system', symlinkZip),
                (err: unknown) =>
                    err instanceof Error &&
                    err.name === 'ValidationError' &&
                    (err as { params?: unknown[] }).params?.[1] !== 'No problemset imported',
            );
            assert.equal(addProblemCalls, 0);
            assert.equal(addTestdataCalls.length, 0);
            fsPromises.lstat = origLstat;

            // Valid regular input_name with output_name: '-' succeeds
            const goodZip = path.join(workDir, 'good-qduoj.zip');
            await fs.writeFile(
                goodZip,
                await buildArchiveFromFiles([
                    { name: 'pkg/', directory: true },
                    { name: 'pkg/p1/', directory: true },
                    { name: 'pkg/p1/problem.json', content: JSON.stringify(makeQduojJson([{ input_name: '1.in', output_name: '-', score: 100 }])) },
                    { name: 'pkg/p1/testcase/', directory: true },
                    { name: 'pkg/p1/testcase/1.in', content: '1\n' },
                ]),
            );
            await handler.fromFile('system', goodZip);
            assert.equal(addProblemCalls, 1);
            assert.equal(addTestdataCalls.some((c) => c.name === '1.in'), true);
        } finally {
            fsPromises.lstat = origLstat;
            ProblemModel.resolveProgrammingKnowledgeMap = origResolve;
            ProblemModel.get = origGet;
            ProblemModel.addTrustedProgrammingProblem = origAddProblem;
            ProblemModel.addTestdata = origAddTestdata;
            ProblemModel.edit = origEdit;
            await fs.rm(workDir, { recursive: true, force: true });
        }
    });
});
