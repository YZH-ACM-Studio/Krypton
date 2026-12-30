import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { crc32 as zlibCrc32, deflateSync } from 'node:zlib';
import { PERM, PRIV, STATUS } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

const execFileAsync = promisify(execFile);
const Module = require('node:module');
const framework = require('../../../framework/framework');

function makeValidSignaturePngDataUrl(width = 40, height = 20): string {
    const channels = 4;
    const stride = width * channels;
    const raw = Buffer.alloc((stride + 1) * height);
    // Draw a dark stroke spanning (4..30, 4..14) so ink >= 40, w >= 12, h >= 6
    for (let y = 4; y <= 14; y++) {
        for (let x = 4; x <= 30; x++) {
            const pos = y * (stride + 1) + 1 + x * channels;
            raw[pos] = 10;
            raw[pos + 1] = 10;
            raw[pos + 2] = 10;
            raw[pos + 3] = 255;
        }
    }
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const out = Buffer.alloc(data.length + 12);
        out.writeUInt32BE(data.length, 0);
        body.copy(out, 4);
        out.writeUInt32BE(zlibCrc32(body) >>> 0, out.length - 4);
        return out;
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
    return `data:image/png;base64,${png.toString('base64')}`;
}

describe('PERF-05B / OVER-03: krypton-permits opt-in preload, covering projections, legacy-owned skip & index', () => {
    it('opts in managed-container preload only for problem/discussion/mindmap/teach/permits routes and skips non-bank routes', () => {
        const { shouldSkipManagedContainerPreload } = require('../../krypton-permits/src/preload.ts') as typeof import('../../krypton-permits/src/preload');

        for (const p of ['/record', '/record/1', '/contest/1', '/d/s/contest/1', '/announce', '/ranking', '/tasks', '/collect/1/sign', '/exam-mode/1', '/mindmap', '/d/s/mindmap', '/admin/mindmap', '/']) {
            assert.equal(shouldSkipManagedContainerPreload(p), true, `expected skip for ${p}`);
        }
        for (const p of ['/p', '/p/1001', '/d/s/p/1001', '/problem/random', '/api/problem', '/api/mindmap/problems', '/d/s/api/mindmap/teacher/node-problems', '/discuss/1', '/teach/problems', '/teach-api/bank', '/permits/inbox', undefined, '']) {
            assert.equal(shouldSkipManagedContainerPreload(p), false, `expected load for ${String(p)}`);
        }
    });

    it('uses { _id: 0, ... } covering projections, skips hasLegacyOwnedProblem when context allows, and ensures document index', async () => {
        const repoPath = require.resolve('../../krypton-permits/src/repository.ts');
        const dbPath = require.resolve('../../krypton-permits/src/db.ts');
        const prevRepo = require.cache[repoPath];
        const prevDb = require.cache[dbPath];
        const originalLoad = Module._load;

        const findCalls: Array<{ coll: string; filter: any; options: any }> = [];
        const findOneCalls: Array<{ coll: string; filter: any; options: any }> = [];
        const indexCalls: Array<{ coll: string; key: any; options: any }> = [];

        const makeColl = (coll: string) => ({
            find(filter: any, options?: any) {
                findCalls.push({ coll, filter, options });
                return { toArray: async () => [] };
            },
            async findOne(filter: any, options?: any) {
                findOneCalls.push({ coll, filter, options });
                return { owner: 9 };
            },
            async createIndex(key: any, options?: any) {
                indexCalls.push({ coll, key, options });
                return options?.name || 'idx';
            },
        });

        try {
            delete require.cache[repoPath];
            require.cache[dbPath] = {
                id: dbPath,
                filename: dbPath,
                loaded: true,
                exports: {
                    permitsColl: makeColl('problem.permits'),
                    permitSourcesColl: makeColl('problem.permitSources'),
                    aclMutationFencesColl: makeColl('problem.aclMutationFences'),
                },
            } as NodeModule;
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === repoPath && request === 'hydrooj') {
                    return {
                        ObjectId,
                        db: { collection: (name: string) => makeColl(name) },
                    };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            const repoMod = require(repoPath) as typeof import('../../krypton-permits/src/repository');
            const repo = new repoMod.MongoAclRepository();

            await repo.listCanonicalForUser('system', 9);
            await repo.listFencesForUser('system', 9);
            await repo.listProblemAclMutationLocksForUser('system', 9);

            const permitsProj = findCalls.find((c) => c.coll === 'problem.permits')?.options?.projection;
            assert.deepEqual(permitsProj, { _id: 0, domainId: 1, uid: 1, active: 1, role: 1, pid: 1, capabilities: 1, preset: 1 });
            const fencesProj = findCalls.find((c) => c.coll === 'problem.aclMutationFences')?.options?.projection;
            assert.deepEqual(fencesProj, { _id: 0, domainId: 1, uid: 1, pid: 1 });
            const locksProj = findCalls.find((c) => c.coll === 'document')?.options?.projection;
            assert.deepEqual(locksProj, { _id: 0, docId: 1, aclMutationLocks: 1 });

            // Without skip context -> queries document with covering projection
            const ownedNormal = await repo.hasLegacyOwnedProblem('system', 9);
            assert.equal(ownedNormal, true);
            assert.equal(findOneCalls.length, 1);
            assert.deepEqual(findOneCalls[0].options?.projection, { _id: 0, owner: 1 });

            // With skipLegacyOwnedCheck=true for matching domain+uid -> skips MongoDB query
            const skipped = await repoMod.runWithAclPreloadContext(
                { domainId: 'system', uid: 9, skipLegacyOwnedCheck: true },
                () => repo.hasLegacyOwnedProblem('system', 9),
            );
            assert.equal(skipped, false);
            assert.equal(findOneCalls.length, 1, 'must not query MongoDB when skipLegacyOwnedCheck is true');

            // With mismatched uid -> still queries MongoDB
            const mismatched = await repoMod.runWithAclPreloadContext(
                { domainId: 'system', uid: 10, skipLegacyOwnedCheck: true },
                () => repo.hasLegacyOwnedProblem('system', 9),
            );
            assert.equal(mismatched, true);
            assert.equal(findOneCalls.length, 2);

            // ensureLegacyOwnedProblemIndex creates { domainId: 1, docType: 1, owner: 1, authoringMode: 1 }
            await repoMod.ensureLegacyOwnedProblemIndex();
            await repoMod.ensureLegacyOwnedProblemIndex(); // idempotent
            assert.equal(indexCalls.length, 1);
            assert.equal(indexCalls[0].coll, 'document');
            assert.deepEqual(indexCalls[0].key, { domainId: 1, docType: 1, owner: 1, authoringMode: 1 });
        } finally {
            Module._load = originalLoad;
            if (prevRepo) require.cache[repoPath] = prevRepo;
            else delete require.cache[repoPath];
            if (prevDb) require.cache[dbPath] = prevDb;
            else delete require.cache[dbPath];
        }
    });
});

describe('PERF-10 / OVER-04: krypton-collect font cache, PDF LRU, putAsset getMeta, crc32, rate-limit & worker-guarded cleanSignature', () => {
    it('caches local NotoSansSC-VF.ttf in memory, uses zlib.crc32 in cleanSignature, and rejects bad PNG CRC', async () => {
        const signingPdfPath = require.resolve('../../krypton-collect/src/signing-pdf.ts');
        const errorsPath = require.resolve('../../krypton-collect/src/errors.ts');
        const prevPdf = require.cache[signingPdfPath];
        const prevErrors = require.cache[errorsPath];
        const originalLoad = Module._load;
        try {
            delete require.cache[signingPdfPath];
            delete require.cache[errorsPath];
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (request === 'hydrooj' && parent?.filename?.includes('/krypton-collect/src/')) {
                    return { ...framework, PERM, PRIV, ObjectId };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            const pdfMod = require(signingPdfPath) as typeof import('../../krypton-collect/src/signing-pdf');
            const font1 = await pdfMod.signingFont();
            const font2 = await pdfMod.signingFont();
            assert.equal(font1, font2, 'signingFont() must return the same cached Buffer instance');
            assert.equal(pdfMod.sha256(font1), pdfMod.FONT_SHA);

            const pngUrl = makeValidSignaturePngDataUrl();
            const cleaned = pdfMod.cleanSignature(pngUrl);
            assert.ok(cleaned.length > 0);
            // Verify cleaned PNG IHDR CRC using zlib.crc32
            const ihdrLen = cleaned.readUInt32BE(8);
            const expectedCrc = zlibCrc32(cleaned.subarray(12, 16 + ihdrLen)) >>> 0;
            assert.equal(cleaned.readUInt32BE(16 + ihdrLen), expectedCrc);

            // Corrupt a byte in PNG and ensure cleanSignature rejects CRC mismatch
            const rawBuf = Buffer.from(pngUrl.slice('data:image/png;base64,'.length), 'base64');
            rawBuf[20] ^= 0xff;
            assert.throws(
                () => pdfMod.cleanSignature(`data:image/png;base64,${rawBuf.toString('base64')}`),
                (err: any) => err?.name === 'CollectFileRejectedError' && String(err?.params?.[0] || '').includes('校验失败'),
            );
        } finally {
            Module._load = originalLoad;
            if (prevPdf) require.cache[signingPdfPath] = prevPdf;
            else delete require.cache[signingPdfPath];
            if (prevErrors) require.cache[errorsPath] = prevErrors;
            else delete require.cache[errorsPath];
        }
    });

    it('uses local cached font with 0 storage reads, bounds PDF LRU to 8 entries / 64 MiB, verifies putAsset via getMeta, guards cleanSignature & rate-limits POST', async () => {
        const signingHandlerPath = require.resolve('../../krypton-collect/src/signing-handler.ts');
        const signingModelPath = require.resolve('../../krypton-collect/src/signing-model.ts');
        const signingPdfPath = require.resolve('../../krypton-collect/src/signing-pdf.ts');
        const errorsPath = require.resolve('../../krypton-collect/src/errors.ts');
        const authPath = require.resolve('../../krypton-collect/src/auth.ts');
        const originalLoad = Module._load;
        const saved = new Map<string, NodeModule | undefined>();
        for (const p of [signingHandlerPath, signingModelPath, signingPdfPath, errorsPath, authPath]) {
            saved.set(p, require.cache[p]);
            delete require.cache[p];
        }

        let pdfMod!: typeof import('../../krypton-collect/src/signing-pdf');
        Module._load = function loadPdf(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj' && parent?.filename?.includes('/krypton-collect/src/')) {
                return { ...framework, PERM, PRIV, ObjectId };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            pdfMod = require(signingPdfPath) as typeof import('../../krypton-collect/src/signing-pdf');
        } finally {
            Module._load = originalLoad;
        }
        const localFont = await pdfMod.signingFont();

        const storage = new Map<string, Buffer>();
        let storageGetCalls = 0;
        let storagePutCalls = 0;
        let storageGetMetaCalls = 0;
        const limitRateCalls: Array<[string, number, number]> = [];
        let cleanCallsWhileLocked = 0;
        let inWorker = 0;
        let maxCleanConcurrency = 0;
        let activeClean = 0;

        const storageMock = {
            async getMeta(path: string) {
                storageGetMetaCalls++;
                const buf = storage.get(path);
                return buf ? { size: buf.length } : null;
            },
            async get(path: string) {
                storageGetCalls++;
                const buf = storage.get(path);
                return buf ? Readable.from([buf]) : null;
            },
            async put(path: string, buf: Buffer) {
                storagePutCalls++;
                storage.set(path, Buffer.from(buf));
            },
        };

        const reqId = new ObjectId();
        const studentRecordId = new ObjectId();
        const schoolId = new ObjectId();
        const groupId = new ObjectId();
        const attemptId = '11111111-1111-4111-8111-111111111111';
        const sigUrl = makeValidSignaturePngDataUrl();
        const cleanedSig = pdfMod.cleanSignature(sigUrl);
        const sigHash = pdfMod.sha256(cleanedSig);

        const acceptedFileId = 'accepted-file-1';
        const currentSubmission: any = {
            _id: new ObjectId(),
            domainId: 'system',
            requestId: reqId,
            kind: 'signing',
            studentRecordId,
            uid: 101,
            status: 'submitted',
            submittedAt: new Date(),
            currentFiles: [{ slotId: 'signature', fileId: acceptedFileId }],
            signing: { generation: 0, signedGeneration: 0, acceptedFileIds: [acceptedFileId] },
        };
        const currentFile: any = {
            domainId: 'system',
            requestId: reqId,
            fileId: acceptedFileId,
            signing: { attemptId, inputHash: sigHash, signedAt: new Date() },
        };
        const currentReq: any = {
            _id: reqId,
            domainId: 'system',
            kind: 'signing',
            status: 'published',
            publishedAt: new Date(),
            dueAt: new Date(Date.now() + 3600_000),
            ownerUid: 1,
            collaboratorUids: [],
            schoolId,
            groupIds: [groupId],
            revision: 1,
        };

        class HandlerStub {
            user: any = { _id: 101, hasPerm: () => true, hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE };
            request: any = { headers: {}, query: {}, body: { attemptId, signature: sigUrl, generation: 0 } };
            response: any = { body: undefined, addHeader() {} };

            checkPriv() {}

            checkPerm() {}

            async limitRate(op: string, period: number, max: number) {
                limitRateCalls.push([op, period, max]);
            }

            url() { return '/x'; }
        }

        const routes = new Map<string, any>();
        let signingModel!: typeof import('../../krypton-collect/src/signing-model');
        try {
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (request === 'hydrooj' && parent?.filename?.includes('/krypton-collect/src/')) {
                    return {
                        ...framework,
                        Handler: HandlerStub,
                        ObjectId,
                        PERM,
                        PRIV,
                        StorageModel: storageMock,
                        MessageModel: { send: async () => undefined, FLAG_UNREAD: 1 },
                        OplogModel: { log: async () => undefined },
                        Types: { ObjectId: 'oid', String: 'str' },
                        param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
                    };
                }
                if (request === 'hydrooj/src/lib/collect-signing-return') {
                    return { parseCollectSigningReturn: (p: string) => ({ path: p }), withCollectSigningReturn: (u: string) => u };
                }
                if (parent?.filename === signingModelPath || parent?.filename === signingHandlerPath) {
                    if (request === './db') {
                        return {
                            filesColl: { findOne: async () => currentFile },
                            requestsColl: { updateOne: async () => ({ modifiedCount: 1 }) },
                            submissionsColl: { findOne: async () => currentSubmission },
                        };
                    }
                    if (request === './model') {
                        return {
                            getRequest: async () => currentReq,
                            listCollectEditorGroups: async () => [],
                            resolveSigningAudience: async () => [],
                            studentMatchesAudience: () => true,
                            userbindOrThrow: async () => ({
                                findStudentByUserId: async () => ({
                                    _id: studentRecordId,
                                    schoolId,
                                    groupIds: [groupId],
                                    boundUserId: 101,
                                    studentId: '20260001',
                                    realName: '张三',
                                }),
                                listSchools: async () => [],
                            }),
                        };
                    }
                    if (request === './signing-pdf') {
                        return {
                            ...pdfMod,
                            withSigningWorker: async (fn: () => Promise<unknown>) => {
                                inWorker++;
                                try {
                                    return await fn();
                                } finally {
                                    inWorker--;
                                }
                            },
                            cleanSignature: (val: unknown) => {
                                activeClean++;
                                maxCleanConcurrency = Math.max(maxCleanConcurrency, activeClean);
                                if (inWorker > 0) cleanCallsWhileLocked++;
                                try {
                                    return pdfMod.cleanSignature(val);
                                } finally {
                                    activeClean--;
                                }
                            },
                            prepareSigningPdf: async (buf: Buffer) => ({ bytes: buf, pages: [{ x: 0, y: 0, width: 595, height: 842, rotation: 0, userUnit: 1 }] }),
                        };
                    }
                    if (request === './handler') {
                        return { assertNotBoundClient: async () => undefined };
                    }
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            signingModel = require(signingModelPath);
            require(signingHandlerPath).applySigningHandlers({
                Route(name: string, _path: string, Cls: any) {
                    routes.set(name, Cls);
                },
            });

            // 1. readSigningFontAsset hits local font with 0 StorageModel.get calls
            storageGetCalls = 0;
            const fontAsset = { storagePath: 'collect/signing-fonts/f.ttf', sha256: pdfMod.FONT_SHA, size: localFont.length };
            const loadedFont = await signingModel.readSigningFontAsset(fontAsset);
            assert.equal(loadedFont, localFont);
            assert.equal(storageGetCalls, 0, 'matching FONT_SHA must perform 0 StorageModel.get calls');

            // Mismatched sha falls back to StorageModel.get
            const customFont = Buffer.from('custom-font-bytes');
            const customPath = 'collect/signing-fonts/custom.ttf';
            storage.set(customPath, customFont);
            const fallbackFont = await signingModel.readSigningFontAsset({
                storagePath: customPath,
                sha256: pdfMod.sha256(customFont),
                size: customFont.length,
            });
            assert.deepEqual(fallbackFont, customFont);
            assert.equal(storageGetCalls, 1);

            // 2. Bounded LRU for published source PDFs (max 8 entries)
            signingModel.clearSigningSourcePdfCache();
            storageGetCalls = 0;
            for (let i = 0; i < 10; i++) {
                const payload = Buffer.from(`%PDF-1.7 doc ${i}`);
                const path = `collect/sys/doc-${i}.pdf`;
                storage.set(path, payload);
                const asset = { storagePath: path, sha256: pdfMod.sha256(payload), size: payload.length };
                const first = await signingModel.readCachedSigningPdf(asset);
                const second = await signingModel.readCachedSigningPdf(asset);
                assert.equal(first, second, 'cache hit must return cached Buffer');
            }
            assert.equal(storageGetCalls, 10, 'second read of each PDF must hit LRU cache');
            assert.equal(signingModel.getSigningSourcePdfCacheStats().entries, 8, 'LRU must cap entries at 8');

            // 3. uploadSigningSource uses putAsset with getMeta verification (0 StorageModel.get re-reads!)
            storageGetCalls = 0;
            storagePutCalls = 0;
            storageGetMetaCalls = 0;
            const draftReq = { ...currentReq, status: 'draft', publishedAt: null };
            const origReqStatus = currentReq.status;
            const origPublishedAt = currentReq.publishedAt;
            Object.assign(currentReq, draftReq);
            await signingModel.uploadSigningSource(
                'system',
                reqId,
                { _id: 1, hasPriv: () => true, hasPerm: () => true },
                1,
                Buffer.from('%PDF-1.7 source'),
                'notice.pdf',
            );
            assert.equal(storageGetCalls, 0, 'putAsset must verify via getMeta instead of re-reading full asset');
            assert.ok(storagePutCalls >= 2);
            assert.ok(storageGetMetaCalls >= 4);
            currentReq.status = origReqStatus;
            currentReq.publishedAt = origPublishedAt;

            // 4. CollectSigningHandler.post calls limitRate('collect_sign', 60, 20) AND guards cleanSignature inside studentLock/withSigningWorker
            const PostCls = routes.get('collect_sign')!;
            const h = new PostCls();
            await h.post('system', reqId);
            assert.deepEqual(limitRateCalls, [['collect_sign', 60, 20]]);
            assert.equal(h.response.body.alreadySigned, true);
            assert.equal(cleanCallsWhileLocked, 1, 'cleanSignature on already-accepted retry must run inside withSigningWorker');
            assert.equal(maxCleanConcurrency, 1);
        } finally {
            Module._load = originalLoad;
            for (const [p, entry] of saved) {
                if (entry) require.cache[p] = entry;
                else delete require.cache[p];
            }
        }
    });
});

describe('PERF-06 / P0-29: hydrojudge compareSh linear O(N) single-process exec awk checker', () => {
    async function loadCheckerWithRealBash() {
        const sandboxPath = require.resolve('../../hydrojudge/src/sandbox.ts');
        const checkerPath = require.resolve('../../hydrojudge/src/checkers.ts');
        const prevSandbox = require.cache[sandboxPath];
        const prevChecker = require.cache[checkerPath];

        let lastCommand = '';
        let lastCompareSh = '';
        let lastDirFiles: string[] = [];

        require.cache[sandboxPath] = {
            id: sandboxPath,
            filename: sandboxPath,
            loaded: true,
            exports: {
                runQueued: async (command: string, options: any) => {
                    lastCommand = command;
                    lastCompareSh = options.copyIn['compare.sh']?.content || '';
                    const dir = await mkdtemp(join(tmpdir(), 'wave1-checker-'));
                    try {
                        for (const [name, file] of Object.entries<any>(options.copyIn)) {
                            const content = file.src ? await readFile(file.src) : Buffer.from(file.content || '');
                            await writeFile(join(dir, name), content);
                        }
                        const parts = command.split(' ');
                        const { stdout } = await execFileAsync(parts[0], parts.slice(1), {
                            cwd: dir,
                            maxBuffer: 4 * 1024 * 1024,
                        });
                        lastDirFiles = await readdir(dir);
                        return { code: 0, stdout };
                    } catch (err: any) {
                        lastDirFiles = await readdir(dir);
                        return { code: err.code || 1, stdout: err.stdout || '' };
                    } finally {
                        await rm(dir, { recursive: true, force: true });
                    }
                },
            },
        } as NodeModule;
        delete require.cache[checkerPath];
        const checkers = require(checkerPath).default as typeof import('../../hydrojudge/src/checkers').default;

        const runCheck = async (type: 'default' | 'strict', usrout: string, answer: string) =>
            checkers[type]({
                execute: '',
                input: { content: '' },
                output: { content: answer },
                user_stdout: { content: usrout },
                user_stderr: { content: '' },
                code: { content: '' },
                copyIn: {},
                score: 100,
                detail: 'full',
            });

        const cleanup = () => {
            if (prevSandbox) require.cache[sandboxPath] = prevSandbox;
            else delete require.cache[sandboxPath];
            if (prevChecker) require.cache[checkerPath] = prevChecker;
            else delete require.cache[checkerPath];
        };

        return { runCheck, getLastMeta: () => ({ lastCommand, lastCompareSh, lastDirFiles }), cleanup };
    }

    it('keeps /bin/bash compare.sh signature, creates zero temp files, fixes all 3 legacy bugs, and bounds huge-line diff stdout', async () => {
        const harness = await loadCheckerWithRealBash();
        try {
            // Command signature & zero temp files
            const ac = await harness.runCheck('default', '1 2 3  \t\r\n', '1 2 3\n');
            assert.equal(ac.status, STATUS.STATUS_ACCEPTED);
            assert.equal(harness.getLastMeta().lastCommand, '/bin/bash compare.sh BZ');
            assert.ok(harness.getLastMeta().lastCompareSh.includes('exec awk'));
            assert.equal(harness.getLastMeta().lastDirFiles.some((f) => f.endsWith('.processed')), false);

            // Bug #3: trailing whitespace-only lines accepted in BZ, rejected in strict
            const trailingWsBz = await harness.runCheck('default', 'hello\n   \n\t\r\n', 'hello\n');
            assert.equal(trailingWsBz.status, STATUS.STATUS_ACCEPTED);
            const trailingWsStrict = await harness.runCheck('strict', 'hello\n   \n', 'hello\n');
            assert.equal(trailingWsStrict.status, STATUS.STATUS_WRONG_ANSWER);
            assert.equal(harness.getLastMeta().lastCommand, '/bin/bash compare.sh');

            // Blank line count mismatch in middle
            const midBlankWa = await harness.runCheck('default', 'a\n\nb\n', 'a\n\n\nb\n');
            assert.equal(midBlankWa.status, STATUS.STATUS_WRONG_ANSWER);
            assert.deepEqual(midBlankWa.message, { message: 'On line {0}: Read {1}, expect {2}.', params: [3, 'b', ''] });

            // EOF mismatch both directions
            const usrShort = await harness.runCheck('default', '1\n', '1\n2\n');
            assert.equal(usrShort.status, STATUS.STATUS_WRONG_ANSWER);
            assert.deepEqual(usrShort.message, { message: 'Standard answer longer than user output.', params: [] });

            const usrLong = await harness.runCheck('default', '1\n2\n', '1\n');
            assert.equal(usrLong.status, STATUS.STATUS_WRONG_ANSWER);
            assert.deepEqual(usrLong.message, { message: 'User output longer than standard answer.', params: [] });

            // Bug #1 + #2: 100,000 blank lines + 100,000 trailing spaces finishes fast (linear O(N))
            const start = performance.now();
            const manyBlanks = `${'\n'.repeat(100_000)}end${' '.repeat(100_000)}\n`;
            const manyBlanksAns = `${'\n'.repeat(100_000)}end\n`;
            const linearRes = await harness.runCheck('default', manyBlanks, manyBlanksAns);
            const elapsed = performance.now() - start;
            assert.equal(linearRes.status, STATUS.STATUS_ACCEPTED);
            assert.ok(elapsed < 3000, `expected linear O(N) check (<3000ms), got ${elapsed.toFixed(1)}ms`);

            // Bug #4: 5 MB single-line differing output truncates around first mismatch (no 4 MB stdout overflow!)
            const prefix = 'a'.repeat(2_500_000);
            const suffix = 'b'.repeat(2_500_000);
            const hugeRes = await harness.runCheck('default', `${prefix}X${suffix}\n`, `${prefix}Y${suffix}\n`);
            assert.equal(hugeRes.status, STATUS.STATUS_WRONG_ANSWER);
            assert.equal(typeof hugeRes.message, 'object');
            assert.equal((hugeRes.message as any).message, 'On line {0}: Read {1}, expect {2}.');
            assert.equal((hugeRes.message as any).params[0], 1);
            assert.ok(String((hugeRes.message as any).params[1]).includes('X'));
            assert.ok(String((hugeRes.message as any).params[2]).includes('Y'));
        } finally {
            harness.cleanup();
        }
    });
});

describe('OOM-07 / P0-30: JudgeTask.cacheOpen atomic sibling-temp rename & failure cleanup', () => {
    it('replaces testdata atomically without truncating open inodes and removes temp files on fetch failure', async () => {
        const taskPath = require.resolve('../../hydrojudge/src/task.ts');
        const prevTask = require.cache[taskPath];
        const prevHydroGlobal = (global as any).Hydro;
        const originalLoad = Module._load;
        const cacheDir = await mkdtemp(join(tmpdir(), 'wave1-task-atomic-'));

        let failNextFetch = false;
        const seenFetchDests: string[] = [];

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === taskPath && request === './config') {
                return { getConfig: (key: string) => (key === 'cache_dir' ? cacheDir : '') };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let JudgeTask!: typeof import('../../hydrojudge/src/task').JudgeTask;
        try {
            (global as any).Hydro = {};
            delete require.cache[taskPath];
            JudgeTask = require(taskPath).JudgeTask;
        } finally {
            Module._load = originalLoad;
            (global as any).Hydro = prevHydroGlobal;
            if (prevTask) require.cache[taskPath] = prevTask;
            else delete require.cache[taskPath];
        }

        const session: any = {
            config: { detail: 'full', host: 'atomic-test' },
            getReporter: () => ({ next() {}, end() {} }),
            async fetchFile(_ns: string, files: Record<string, string>) {
                for (const [name, dest] of Object.entries(files)) {
                    seenFetchDests.push(dest);
                    await writeFile(dest, `content:${name}:v${seenFetchDests.length}`);
                    if (failNextFetch) throw new Error('simulated download abort');
                }
                return null;
            },
        };

        try {
            const task1 = new JudgeTask(session, { rid: '1', domainId: 'system', source: 'system/2001' } as any);
            task1.next = () => {};
            const folder = await task1.cacheOpen('system/2001', [{ name: '1.in', etag: 'e1', lastModified: 't1', size: 10 }] as any);
            assert.notEqual(seenFetchDests[0], join(folder, '1.in'), 'fetchFile must write to a sibling temp path, not directly to final path');

            // Hold an open file handle to the old inode of 1.in while updating it concurrently
            const oldHandle = await open(join(folder, '1.in'), 'r');
            try {
                const task2 = new JudgeTask(session, { rid: '2', domainId: 'system', source: 'system/2001' } as any);
                task2.next = () => {};
                await task2.cacheOpen('system/2001', [{ name: '1.in', etag: 'e2', lastModified: 't2', size: 10 }] as any);

                const oldBytes = await oldHandle.readFile('utf-8');
                const newBytes = await readFile(join(folder, '1.in'), 'utf-8');
                assert.equal(oldBytes, 'content:1.in:v1', 'open inode must stay intact without O_TRUNC');
                assert.equal(newBytes, 'content:1.in:v2', 'path must atomically point to new content');
            } finally {
                await oldHandle.close();
            }

            // Failed fetch cleans up staged temp file in finally and keeps previous 1.in intact
            failNextFetch = true;
            const task3 = new JudgeTask(session, { rid: '3', domainId: 'system', source: 'system/2001' } as any);
            task3.next = () => {};
            await assert.rejects(
                task3.cacheOpen('system/2001', [{ name: '1.in', etag: 'e3', lastModified: 't3', size: 10 }] as any),
                /simulated download abort/,
            );
            const leftovers = (await readdir(folder)).filter((f) => f.includes('.tmp.'));
            assert.deepEqual(leftovers, [], 'failed cacheOpen must remove all staged temp files');
            assert.equal(await readFile(join(folder, '1.in'), 'utf-8'), 'content:1.in:v2');
        } finally {
            await rm(cacheDir, { recursive: true, force: true });
        }
    });
});

describe('P0-35: submit_answer skips reading c.input when subType !== multi', () => {
    it('does not call fs.readFile on c.input for single submit_answer and reads+sanitizes only for multi', async () => {
        const submitAnswerPath = require.resolve('../../hydrojudge/src/judge/submit_answer.ts');
        const prevSubmitAnswer = require.cache[submitAnswerPath];
        const originalLoad = Module._load;

        let readFileCalls = 0;
        const unzipCmds: string[] = [];
        let checkerCalls = 0;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === submitAnswerPath) {
                if (request === '@hydrooj/utils') {
                    return {
                        fs: {
                            async readFile(_p: string) {
                                readFileCalls++;
                                return '  ans_01.txt \n!@# ';
                            },
                        },
                    };
                }
                if (request === '../sandbox') {
                    return {
                        runQueued: async (cmd: string) => {
                            unzipCmds.push(cmd);
                            return {
                                status: STATUS.STATUS_ACCEPTED,
                                code: 0,
                                fileIds: { stdout: 'unzipped-1' },
                                [Symbol.asyncDispose]: async () => {},
                            };
                        },
                    };
                }
                if (request === '../checkers') {
                    return {
                        __esModule: true,
                        default: {
                            default: async () => {
                                checkerCalls++;
                                return { status: STATUS.STATUS_ACCEPTED, score: 100, message: '' };
                            },
                        },
                    };
                }
                if (request === '../flow') {
                    return {
                        runFlow: async (ctx: any, { compile, judgeCase }: any) => {
                            await compile();
                            for (const st of ctx.config.subtasks) {
                                for (const c of st.cases) {
                                    await judgeCase(c)(ctx, { subtask: st });
                                }
                            }
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let judge!: typeof import('../../hydrojudge/src/judge/submit_answer').judge;
        try {
            delete require.cache[submitAnswerPath];
            ({ judge } = require(submitAnswerPath));

            // 1. Non-multi: 0 fs.readFile calls
            await judge({
                config: {
                    subType: 'single',
                    checker: '',
                    checker_type: 'default',
                    detail: 'full',
                    subtasks: [{ id: 1, cases: [{ id: 1, input: '/huge/100mb.in', output: '/huge/1.out', score: 100 }] }],
                },
                code: { content: '42' },
                env: {},
                compileLocalFile: async () => ({ execute: '', copyIn: {} }),
            } as any);
            assert.equal(readFileCalls, 0, 'non-multi submit_answer must not read c.input');
            assert.equal(unzipCmds.length, 0);
            assert.equal(checkerCalls, 1);

            // 2. Multi without filename: reads and sanitizes c.input
            await judge({
                config: {
                    subType: 'multi',
                    checker: '',
                    checker_type: 'default',
                    detail: 'full',
                    subtasks: [{ id: 1, cases: [{ id: 1, input: '/case/1.in', output: '/case/1.out', score: 100 }] }],
                },
                code: { content: 'zipbytes' },
                env: {},
                compileLocalFile: async () => ({ execute: '', copyIn: {} }),
            } as any);
            assert.equal(readFileCalls, 1);
            assert.deepEqual(unzipCmds, ['/usr/bin/unzip -p foo.zip ans_01.txt']);
            assert.equal(checkerCalls, 2);
        } finally {
            Module._load = originalLoad;
            if (prevSubmitAnswer) require.cache[submitAnswerPath] = prevSubmitAnswer;
            else delete require.cache[submitAnswerPath];
        }
    });
});

describe('PERF-14: ui-default handler/after/DiscussionRaw rate-limit, 64KB cap & 400-dollar cap', () => {
    it('enforces limitRate, 64KB length limit, and 400 $ limit before calling markdown.render', async () => {
        const uiDefaultPath = require.resolve('../../ui-default/index.ts');
        const prevUiDefault = require.cache[uiDefaultPath];
        const originalLoad = Module._load;

        let renderCalls = 0;
        const handlers = new Map<string, (that: any) => Promise<void>>();
        const prevCli = process.env.HYDRO_CLI;
        delete process.env.HYDRO_CLI;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === uiDefaultPath) {
                if (request === 'hydrooj') {
                    return {
                        ...framework,
                        PRIV,
                        PERM,
                        Schema: {
                            object: () => ({ description: () => ({ experimental: () => ({}) }) }),
                            string: () => ({ default: () => ({}) }),
                            array: () => ({ default: () => ({}) }),
                            intersect: () => ({}),
                        },
                        ContestModel: {},
                        ProblemModel: {},
                        SystemModel: { get: () => '' },
                        UserModel: {},
                    };
                }
                if (request === './backendlib/markdown') {
                    return {
                        __esModule: true,
                        default: {
                            render: (text: string) => {
                                renderCalls++;
                                return `<p>${text}</p>`;
                            },
                            renderInline: (text: string) => {
                                renderCalls++;
                                return `<span>${text}</span>`;
                            },
                        },
                    };
                }
                if (request === './backendlib/template') return { TemplateService: class {} };
                if (request === './backendlib/builder') return () => {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[uiDefaultPath];
            const uiDefault = require(uiDefaultPath);
            uiDefault.apply(
                {
                    server: { renderers: { next: true } },
                    inject() {},
                    Route() {},
                    on(event: string, cb: (that: any) => Promise<void>) {
                        handlers.set(event, cb);
                    },
                    plugin() {},
                },
                { serviceWorker: { preload: '', assets: [], domains: [] } },
            );

            const hook = handlers.get('handler/after/DiscussionRaw');
            assert.ok(hook, 'handler/after/DiscussionRaw hook must be registered even under UINext');

            const makeHandler = (body: unknown, render = true, type = 'text/markdown') => {
                const rates: Array<[string, number, number]> = [];
                return {
                    rates,
                    args: { render },
                    response: { type, body },
                    async limitRate(op: string, period: number, max: number) {
                        rates.push([op, period, max]);
                    },
                };
            };

            // 1. Valid markdown renders and applies rate limit
            const ok = makeHandler('hello $x$');
            await hook(ok);
            assert.deepEqual(ok.rates, [['markdown_render', 60, 60]]);
            assert.equal(ok.response.type, 'text/html');
            assert.equal(ok.response.body, '<p>hello $x$</p>');
            assert.equal(renderCalls, 1);

            // 2. Oversized (> 64 KB) rejected without rendering
            const oversized = makeHandler('a'.repeat(64 * 1024 + 1));
            await assert.rejects(hook(oversized), { name: 'ValidationError' });
            assert.deepEqual(oversized.rates, [['markdown_render', 60, 60]]);
            assert.equal(oversized.response.type, 'text/markdown');
            assert.equal(renderCalls, 1);

            // 3. > 400 '$' rejected without rendering
            const manyDollars = makeHandler('$'.repeat(401));
            await assert.rejects(hook(manyDollars), { name: 'ValidationError' });
            assert.equal(manyDollars.response.type, 'text/markdown');
            assert.equal(renderCalls, 1);

            // 4. render=false skips rate limit and rendering
            const raw = makeHandler('$'.repeat(500), false);
            await hook(raw);
            assert.deepEqual(raw.rates, []);
            assert.equal(raw.response.type, 'text/markdown');
            assert.equal(renderCalls, 1);
        } finally {
            if (prevCli !== undefined) process.env.HYDRO_CLI = prevCli;
            Module._load = originalLoad;
            if (prevUiDefault) require.cache[uiDefaultPath] = prevUiDefault;
            else delete require.cache[uiDefaultPath];
        }
    });
});
