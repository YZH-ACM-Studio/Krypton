import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { MongoClient, ObjectId } from 'mongodb';
import { ClassSigninClient, ClassSigninClientError } from '../src/classsignin/client';
import { ClassSigninProtocolError, MAX_RESPONSE_BYTES } from '../src/classsignin/protocol';

const UUID_INSTANCE = '11111111-1111-4111-8111-111111111111';
const UUID_SCHOOL_1 = '33333333-3333-4333-8333-333333333333';

function makePin() {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const expectedPin = createHash('sha256').update(spkiDer).digest('hex');
    return { spkiDer, expectedPin };
}

describe('PERF-187 teacher-groups countMembers MongoDB aggregation', () => {
    it('uses aggregate ($match/$project/$setUnion/$unwind/$match/$group) instead of find and deduplicates duplicate groupIds per student', async () => {
        const teacherGroupsPath = require.resolve('../src/teacher-groups.ts');
        const schoolId = new ObjectId();
        const groupA = new ObjectId();
        const groupB = new ObjectId();
        const groupEmpty = new ObjectId();
        const otherGroup = new ObjectId();

        let studentFindCalls = 0;
        let capturedPipeline: any[] | null = null;

        const studentsDocs = [
            // Student 1 has duplicate groupA entries + unrelated otherGroup
            { _id: new ObjectId(), domainId: 'system', schoolId, groupIds: [groupA, groupA, otherGroup] },
            // Student 2 is in groupA and duplicate groupB
            { _id: new ObjectId(), domainId: 'system', schoolId, groupIds: [groupA, groupB, groupB] },
            // Student 3 is in another domain and must be excluded
            { _id: new ObjectId(), domainId: 'other', schoolId, groupIds: [groupA, groupB] },
        ];

        const studentsColl = {
            find() {
                studentFindCalls += 1;
                throw new Error('countMembers must not call studentsColl.find');
            },
            aggregate(pipeline: any[]) {
                capturedPipeline = pipeline;
                return {
                    async toArray() {
                        const domainId = pipeline[0].$match.domainId;
                        const wanted = new Set<string>(pipeline[0].$match.groupIds.$in.map((id: ObjectId) => id.toHexString()));
                        const counts = new Map<string, { _id: ObjectId; count: number }>();
                        for (const doc of studentsDocs) {
                            if (doc.domainId !== domainId) continue;
                            const dedup = new Map<string, ObjectId>();
                            for (const gid of doc.groupIds) dedup.set(gid.toHexString(), gid);
                            for (const [hex, gid] of dedup) {
                                if (!wanted.has(hex)) continue;
                                const entry = counts.get(hex);
                                if (entry) entry.count += 1;
                                else counts.set(hex, { _id: gid, count: 1 });
                            }
                        }
                        return [...counts.values()];
                    },
                };
            },
        };

        const userGroupsColl = {
            find() {
                return {
                    sort() {
                        return { async toArray() { return []; } };
                    },
                };
            },
        };

        const mod = Module as typeof Module & {
            _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
        };
        const originalLoad = mod._load;
        mod._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === teacherGroupsPath) {
                if (request === './db') return { studentsColl, userGroupsColl };
                if (request === './classsignin/store') {
                    return {
                        getClassSigninConfig: () => ({ mode: 'disabled', pushEnabled: false }),
                        isSchoolSynced: async () => false,
                        listSyncedSchoolIds: async () => [],
                    };
                }
                if (request === './model') {
                    return {
                        listSchools: async () => [{ _id: schoolId, name: 'Test School' }],
                        listTeacherGroups: async () => [
                            { _id: groupA, domainId: 'system', schoolId, name: 'Group A', ownerUid: 7 },
                            { _id: groupB, domainId: 'system', schoolId, name: 'Group B', ownerUid: 7 },
                            { _id: groupEmpty, domainId: 'system', schoolId, name: 'Empty Group', ownerUid: 7 },
                        ],
                    };
                }
                if (request === 'hydrooj') {
                    return {
                        ObjectId,
                        localizedErrorText: (s: TemplateStringsArray) => s[0],
                        ValidationError: Error,
                        resolveStaffSchoolScope: async () => [schoolId],
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let teacherGroups: typeof import('../src/teacher-groups');
        try {
            delete require.cache[teacherGroupsPath];
            teacherGroups = require(teacherGroupsPath);
        } finally {
            mod._load = originalLoad;
            delete require.cache[teacherGroupsPath];
        }

        const payload = await teacherGroups.buildTeacherGroupList('system', { _id: 7 } as any);
        expect(studentFindCalls).to.equal(0);
        expect(capturedPipeline).to.deep.equal([
            { $match: { domainId: 'system', groupIds: { $in: [groupA, groupB, groupEmpty] } } },
            { $project: { _id: 0, groupIds: { $setUnion: ['$groupIds', []] } } },
            { $unwind: '$groupIds' },
            { $match: { groupIds: { $in: [groupA, groupB, groupEmpty] } } },
            { $group: { _id: '$groupIds', count: { $sum: 1 } } },
        ]);
        const byName = Object.fromEntries(payload.groups.map((g) => [g.name, g.memberCount]));
        expect(byName).to.deep.equal({ 'Group A': 2, 'Group B': 1, 'Empty Group': 0 });
    });

    it('executes the exact countMembers aggregation pipeline cleanly on real MongoDB', async (t) => {
        const mongodBin = ['/opt/homebrew/bin/mongod', '/usr/local/bin/mongod', '/usr/bin/mongod'].find((p) => fs.existsSync(p));
        if (!mongodBin) {
            t.skip('local mongod binary not available');
            return;
        }
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krypton-b6-tg-agg-'));
        const port = 28620 + Math.floor(Math.random() * 400);
        const proc: ChildProcess = spawn(mongodBin, [
            '--dbpath', tmpDir,
            '--port', String(port),
            '--bind_ip', '127.0.0.1',
            '--quiet',
            '--logpath', path.join(tmpDir, 'mongod.log'),
        ]);
        const uri = `mongodb://127.0.0.1:${port}/userbind_b6`;
        let client: MongoClient | undefined;
        try {
            for (let i = 0; i < 50; i++) {
                const probe = new MongoClient(uri, { serverSelectionTimeoutMS: 300 });
                try {
                    await probe.connect();
                    await probe.db().command({ ping: 1 });
                    await probe.close();
                    break;
                } catch {
                    await probe.close().catch(() => {});
                    await new Promise((r) => setTimeout(r, 100));
                }
            }
            client = new MongoClient(uri);
            await client.connect();
            const coll = client.db('userbind_b6').collection('userbind.students');
            const g1 = new ObjectId();
            const g2 = new ObjectId();
            const gOther = new ObjectId();
            await coll.insertMany([
                { domainId: 'system', groupIds: [g1, g1, gOther] },
                { domainId: 'system', groupIds: [g1, g2, g2] },
                { domainId: 'other', groupIds: [g1, g2] },
            ]);
            const rows = await coll
                .aggregate<{ _id: ObjectId; count: number }>([
                    { $match: { domainId: 'system', groupIds: { $in: [g1, g2] } } },
                    { $project: { _id: 0, groupIds: { $setUnion: ['$groupIds', []] } } },
                    { $unwind: '$groupIds' },
                    { $match: { groupIds: { $in: [g1, g2] } } },
                    { $group: { _id: '$groupIds', count: { $sum: 1 } } },
                ])
                .toArray();
            const map = new Map(rows.map((r) => [r._id.toHexString(), r.count]));
            expect(map.get(g1.toHexString())).to.equal(2);
            expect(map.get(g2.toHexString())).to.equal(1);
            expect(map.has(gOther.toHexString())).to.equal(false);
        } finally {
            if (client) await client.close().catch(() => {});
            proc.kill('SIGTERM');
            await new Promise((resolve) => proc.once('exit', resolve));
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe('MEM-024 httpsPinnedRequest settle guard, deadline, and stream failure handling', () => {
    it('settles cleanly and destroys request on response abort, error, premature close, slowloris deadline, and oversize body', async (t) => {
        const { spkiDer, expectedPin } = makePin();
        type Scenario = 'aborted' | 'res_error' | 'premature_close' | 'slowloris' | 'oversize' | 'double_error';
        let scenario: Scenario = 'aborted';
        let destroyCount = 0;
        let slowlorisInterval: ReturnType<typeof setInterval> | null = null;

        t.mock.method(https, 'request', (_url: unknown, _opts: any, cb: (res: any) => void) => {
            const req = new EventEmitter() as any;
            req.destroyed = false;
            req.write = () => {};
            req.destroy = () => {
                destroyCount += 1;
                req.destroyed = true;
                if (slowlorisInterval) {
                    clearInterval(slowlorisInterval);
                    slowlorisInterval = null;
                }
            };
            req.end = () => {
                const socket = new EventEmitter() as any;
                socket.getPeerCertificate = () => ({ pubkey: spkiDer });
                req.emit('socket', socket);
                socket.emit('secureConnect');
                if (req.destroyed) return;
                const res = new EventEmitter() as any;
                res.statusCode = 200;
                res.complete = false;
                cb(res);

                if (scenario === 'aborted') {
                    res.emit('data', Buffer.from('{"partial":'));
                    res.emit('aborted');
                    res.emit('close');
                } else if (scenario === 'res_error') {
                    res.emit('error', new Error('stream ECONNRESET'));
                    res.emit('close');
                } else if (scenario === 'premature_close') {
                    res.emit('data', Buffer.from('{"partial":'));
                    res.emit('close');
                } else if (scenario === 'slowloris') {
                    // Continuously trickle bytes without ending; overall deadline must fire.
                    slowlorisInterval = setInterval(() => {
                        if (!req.destroyed) res.emit('data', Buffer.from(' '));
                    }, 15);
                } else if (scenario === 'oversize') {
                    res.emit('data', Buffer.alloc(MAX_RESPONSE_BYTES + 1, 0x20));
                } else if (scenario === 'double_error') {
                    res.emit('aborted');
                    res.emit('error', new Error('late error'));
                    req.emit('error', new Error('late req error'));
                    res.emit('end');
                }
            };
            return req;
        });

        const makeClient = (timeoutMs = 100) =>
            new ClassSigninClient({
                baseUrl: 'https://signin.example.edu',
                pullToken: 'pull_secret_token_32_bytes_minimum_xx',
                tlsSpkiSha256: expectedPin,
                timeoutMs,
            });

        const expectReject = async (sc: Scenario, timeoutMs = 100) => {
            scenario = sc;
            destroyCount = 0;
            try {
                await makeClient(timeoutMs).getSnapshotManifest();
                expect.fail(`expected ${sc} to reject`);
            } catch (err) {
                return err;
            } finally {
                if (slowlorisInterval) {
                    clearInterval(slowlorisInterval);
                    slowlorisInterval = null;
                }
            }
        };

        const abortedErr = await expectReject('aborted');
        expect(abortedErr).to.be.instanceOf(ClassSigninClientError);
        expect((abortedErr as ClassSigninClientError).code).to.equal('upstream_unavailable');
        expect(destroyCount).to.equal(1);

        const resErr = await expectReject('res_error');
        expect(resErr).to.be.instanceOf(ClassSigninClientError);
        expect((resErr as ClassSigninClientError).message).to.include('stream ECONNRESET');
        expect(destroyCount).to.equal(1);

        const closeErr = await expectReject('premature_close');
        expect(closeErr).to.be.instanceOf(ClassSigninClientError);
        expect((closeErr as ClassSigninClientError).message).to.include('closed before completion');
        expect(destroyCount).to.equal(1);

        const slowErr = await expectReject('slowloris', 60);
        expect(slowErr).to.be.instanceOf(ClassSigninClientError);
        expect((slowErr as ClassSigninClientError).message).to.include('Request timed out');
        expect(destroyCount).to.equal(1);

        const oversizeErr = await expectReject('oversize');
        expect(oversizeErr).to.be.instanceOf(ClassSigninProtocolError);
        expect(destroyCount).to.equal(1);

        const doubleErr = await expectReject('double_error');
        expect(doubleErr).to.be.instanceOf(ClassSigninClientError);
        expect(destroyCount).to.equal(1);
    });

    it('still resolves normal pinned HTTPS response cleanly and clears overall timer', async (t) => {
        const { spkiDer, expectedPin } = makePin();
        const manifestBody = JSON.stringify({
            schemaVersion: 1,
            sourceInstanceId: UUID_INSTANCE,
            epoch: '22222222-2222-4222-8222-222222222222',
            snapshotId: '88888888-8888-4888-8888-888888888801',
            scopeSchoolIds: [UUID_SCHOOL_1],
            createdAt: '2026-12-01T00:00:00.000Z',
            expiresAt: '2026-12-02T00:00:00.000Z',
            resumeCursor: 'c0',
            pages: [],
            counts: { student: 0, group: 0, course: 0, roster: 0 },
        });
        let destroyCount = 0;

        t.mock.method(https, 'request', (_url: unknown, _opts: any, cb: (res: any) => void) => {
            const req = new EventEmitter() as any;
            req.destroyed = false;
            req.write = () => {};
            req.destroy = () => {
                destroyCount += 1;
                req.destroyed = true;
            };
            req.end = () => {
                const socket = new EventEmitter() as any;
                socket.getPeerCertificate = () => ({ pubkey: spkiDer });
                req.emit('socket', socket);
                socket.emit('secureConnect');
                const res = new EventEmitter() as any;
                res.statusCode = 200;
                res.complete = true;
                cb(res);
                res.emit('data', Buffer.from(manifestBody));
                res.emit('end');
                res.emit('close');
            };
            return req;
        });

        const client = new ClassSigninClient({
            baseUrl: 'https://signin.example.edu',
            pullToken: 'pull_secret_token_32_bytes_minimum_xx',
            tlsSpkiSha256: expectedPin,
            timeoutMs: 60_000,
        });
        const manifest = await client.getSnapshotManifest();
        expect(manifest.sourceInstanceId).to.equal(UUID_INSTANCE);
        expect(destroyCount).to.equal(0);
    });
});
