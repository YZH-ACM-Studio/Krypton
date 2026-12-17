import { expect } from 'chai';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { streamToBuffer } from '@hydrooj/utils/lib/utils';
import { mkdtemp, open as fsOpen, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { Service } from 'cordis';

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

const { Context } = require('../src/context') as typeof import('../src/context');
if (!global.app) {
    global.app = new Context();
    class FakeDb extends Service {
        constructor(ctx: ConstructorParameters<typeof Service>[0]) {
            super(ctx, 'db');
        }

        collection() {
            const cursor = {
                toArray: async () => [],
                sort() {
                    return this;
                },
                limit() {
                    return this;
                },
                project() {
                    return this;
                },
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

const Module = require('node:module') as {
    _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
};

async function createLargeZip(filepath: string, entryName: string, payload: Uint8Array): Promise<number> {
    const zip = new ZipWriter(new BlobWriter('application/zip'));
    await zip.add(entryName, new Uint8ArrayReader(payload));
    const blob = await zip.close();
    const buf = Buffer.from(await blob.arrayBuffer());
    await writeFile(filepath, buf);
    return buf.length;
}

function loadProblemFilesHandler(options: {
    onAddTestdata: (claim: unknown, name: string, data: Readable | string, uid: number) => Promise<void>;
    fsOpenHook?: (filepath: string) => void;
    onHandleClose?: () => void;
}) {
    const problemHandlerPath = require.resolve('../src/handler/problem.ts');
    const originalLoad = Module._load;
    const realFsPromises = require('node:fs/promises') as typeof import('node:fs/promises');

    const fsPromisesProxy = {
        ...realFsPromises,
        async open(filepath: string, flags: string) {
            options.fsOpenHook?.(filepath);
            const fh = await realFsPromises.open(filepath, flags);
            const originalClose = fh.close.bind(fh);
            fh.close = async () => {
                options.onHandleClose?.();
                return originalClose();
            };
            return fh;
        },
    };

    const problemStub = {
        refreshProblemAcl: async () => undefined,
        assertProblemAclDomain: () => undefined,
        withAuthorizedDataWriteClaim: async (
            _domainId: string,
            _pid: number,
            _user: unknown,
            _operation: string,
            fn: (claim: unknown) => Promise<void>,
        ) => {
            await fn({ requestId: 'zip-upload-claim', capability: 'data', state: 'active' });
        },
        addTestdataWithClaim: options.onAddTestdata,
        get: async (_domainId: string, pid: number) => ({
            docId: pid,
            structureRevision: 2,
            data: [{ _id: '1.in', name: '1.in', size: 1 }],
        }),
    };

    Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
        if (parent?.filename === problemHandlerPath) {
            if (request === '../model/problem') return { __esModule: true, default: problemStub };
            if (request === 'node:fs/promises') return fsPromisesProxy;
        }
        return originalLoad.call(this, request, parent, isMain);
    };

    const saved = require.cache[problemHandlerPath];
    delete require.cache[problemHandlerPath];
    let loaded: typeof import('../src/handler/problem');
    try {
        loaded = require(problemHandlerPath);
    } finally {
        Module._load = originalLoad;
        if (saved) require.cache[problemHandlerPath] = saved;
        else delete require.cache[problemHandlerPath];
    }
    return loaded;
}

describe('MEM-014 ZIP testdata upload memory, handle, and codec-pool cleanup', { concurrency: false }, () => {
    it('rejects oversized non-admin ZIP uploads before opening or parsing the archive', async (t) => {
        const openedPaths: string[] = [];
        const { ProblemFilesHandler } = loadProblemFilesHandler({
            onAddTestdata: async () => {
                throw new Error('must not be called');
            },
            fsOpenHook: (filepath) => openedPaths.push(filepath),
        });

        const h: any = Object.create(ProblemFilesHandler.prototype);
        h.domain = { _id: 'system' };
        h.user = { _id: 42, hasPriv: () => false };
        h.ctx = {
            setting: {
                get: (key: string) => {
                    if (key === 'limit.problem_files_max_size') return 1024;
                    if (key === 'limit.problem_files_max') return 100;
                    return 0;
                },
            },
        };
        h.pdoc = { domainId: 'system', docId: 10, data: [{ size: 200 }], additional_file: [] };
        // Non-existent filepath proves fs.promises.open is never called when file.size already breaches the limit
        h.request = {
            files: {
                file: {
                    originalFilename: 'huge.zip',
                    size: 900,
                    filepath: '/nonexistent/should-never-open.zip',
                },
            },
        };
        h.back = () => undefined;

        let err: any;
        try {
            await h.postUploadFile('system', 'huge.zip', 'testdata');
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('FileLimitExceededError');
        expect(openedPaths).to.deep.equal([]);
        void t;
    });

    it('releases codec-pool slots and file handles across hardwareConcurrency + 2 consecutive failures and still completes a subsequent upload', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'krypton-zip-cleanup-'));
        t.after(() => rm(dir, { recursive: true, force: true }));

        // 512 KiB payload guarantees PassThrough backpressure (>16 KiB highWaterMark) inside zip.js codec-pool
        const payload = new Uint8Array(512 * 1024);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 255;
        const zipPath = path.join(dir, 'testdata.zip');
        const zipSize = await createLargeZip(zipPath, '1.in', payload);

        const concurrency =
            (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ||
            (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
        const failureRounds = concurrency + 2;

        let openCount = 0;
        let closeCount = 0;
        let mode: 'fail-before-consume' | 'fail-mid-stream' | 'succeed' = 'fail-before-consume';
        let receivedBytes = Buffer.alloc(0);

        const { ProblemFilesHandler } = loadProblemFilesHandler({
            fsOpenHook: () => {
                openCount++;
            },
            onHandleClose: () => {
                closeCount++;
            },
            onAddTestdata: async (_claim, _name, source) => {
                if (mode === 'fail-before-consume') {
                    // Wait briefly so zip.js starts inflating into PassThrough and hits backpressure
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    throw new Error('simulated pre-consume rejection');
                }
                if (mode === 'fail-mid-stream') {
                    if (source instanceof Readable) {
                        const iterator = source[Symbol.asyncIterator]();
                        await iterator.next();
                    }
                    throw new Error('simulated mid-stream storage error');
                }
                const chunks: Buffer[] = [];
                if (source instanceof Readable) {
                    for await (const chunk of source) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                }
                receivedBytes = Buffer.concat(chunks);
            },
        });

        const makeHandler = () => {
            const h: any = Object.create(ProblemFilesHandler.prototype);
            h.domain = { _id: 'system' };
            h.user = { _id: 1, hasPriv: () => true };
            h.pdoc = { domainId: 'system', docId: 7, data: [], additional_file: [] };
            h.request = {
                files: {
                    file: {
                        originalFilename: 'testdata.zip',
                        size: zipSize,
                        filepath: zipPath,
                    },
                },
            };
            h.back = (body: unknown) => {
                h._backed = body;
            };
            return h;
        };

        for (let i = 0; i < failureRounds; i++) {
            // Every round reads at least 1 chunk to genuinely start lazy extraction and acquire a codec-pool slot
            mode = 'fail-mid-stream';
            const h = makeHandler();
            let err: any;
            try {
                await h.postUploadFile('system', 'testdata.zip', 'testdata');
            } catch (caught) {
                err = caught;
            }
            expect(err?.message).to.include('simulated mid-stream storage error');
        }
        // Also verify pre-consume failure cleans up without starting extraction or leaking handles
        mode = 'fail-before-consume';
        const preConsumeHandler = makeHandler();
        let preConsumeErr: any;
        try {
            await preConsumeHandler.postUploadFile('system', 'testdata.zip', 'testdata');
        } catch (caught) {
            preConsumeErr = caught;
        }
        expect(preConsumeErr?.message).to.include('simulated pre-consume rejection');

        // Subsequent normal upload must complete immediately without hanging on exhausted codec-pool slots
        mode = 'succeed';
        const finalHandler = makeHandler();
        await finalHandler.postUploadFile('system', 'testdata.zip', 'testdata');
        expect(receivedBytes.length).to.equal(payload.length);
        expect(Buffer.compare(receivedBytes, Buffer.from(payload))).to.equal(0);
        expect(finalHandler._backed?.ok).to.equal(true);
        expect(openCount).to.equal(failureRounds + 2);
        expect(closeCount).to.equal(openCount);
    });

    it('fails fast without hanging when an encrypted or corrupted ZIP entry is read via streamToBuffer after an async DB delay', async (t) => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'krypton-zip-encrypted-'));
        t.after(() => rm(dir, { recursive: true, force: true }));

        // 1. Real password-encrypted ZIP entry
        const encryptedZipPath = path.join(dir, 'encrypted.zip');
        const encWriter = new ZipWriter(new BlobWriter('application/zip'));
        await encWriter.add('1.in', new TextReader('secret payload\n'), { password: 'top-secret-password' });
        const encBuf = Buffer.from(await (await encWriter.close()).arrayBuffer());
        await writeFile(encryptedZipPath, encBuf);

        // 2. Real valid ZIP for verifying FileHandleZipReader negative/non-finite index bounds + healthy codec-pool afterward
        const validZipPath = path.join(dir, 'valid.zip');
        const validPayload = new Uint8Array(64 * 1024);
        for (let i = 0; i < validPayload.length; i++) validPayload[i] = i & 255;
        const validSize = await createLargeZip(validZipPath, '1.in', validPayload);

        let openCount = 0;
        let closeCount = 0;
        let lastBuffer: Buffer | null = null;
        const { ProblemFilesHandler, FileHandleZipReader } = loadProblemFilesHandler({
            fsOpenHook: () => {
                openCount++;
            },
            onHandleClose: () => {
                closeCount++;
            },
            onAddTestdata: async (_claim, _name, source) => {
                // Simulate async DB lookup (ProblemModel.getClaimedProblemFiles) before LocalStorageService.put -> streamToBuffer
                await new Promise((resolve) => setTimeout(resolve, 15));
                if (!(source instanceof Readable)) throw new TypeError('expected readable stream');
                lastBuffer = await streamToBuffer(source);
            },
        });

        // Boundary check on FileHandleZipReader negative / non-finite index
        const fh = await fsOpen(validZipPath, 'r');
        try {
            const reader = new FileHandleZipReader(fh);
            await reader.init();
            expect((await reader.readUint8Array(-1, 16)).length).to.equal(0);
            expect((await reader.readUint8Array(Number.NaN, 16)).length).to.equal(0);
            expect((await reader.readUint8Array(Number.POSITIVE_INFINITY, 16)).length).to.equal(0);
        } finally {
            await fh.close();
        }

        const runUpload = async (filepath: string, size: number) => {
            const h: any = Object.create(ProblemFilesHandler.prototype);
            h.domain = { _id: 'system' };
            h.user = { _id: 1, hasPriv: () => true };
            h.pdoc = { domainId: 'system', docId: 7, data: [], additional_file: [] };
            h.request = {
                files: {
                    file: {
                        originalFilename: path.basename(filepath),
                        size,
                        filepath,
                    },
                },
            };
            h.back = (body: unknown) => {
                h._backed = body;
            };
            await h.postUploadFile('system', path.basename(filepath), 'testdata');
            return h;
        };

        // Must reject quickly (not hang forever inside streamToBuffer)
        let encErr: any;
        const timeout = new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error('HUNG_FOREVER')), 3000),
        );
        try {
            await Promise.race([runUpload(encryptedZipPath, encBuf.length), timeout]);
        } catch (caught) {
            encErr = caught;
        }
        expect(encErr).to.be.instanceOf(Error);
        expect(encErr.message).not.to.equal('HUNG_FOREVER');
        expect(closeCount).to.equal(openCount);

        // Subsequent valid upload still completes with exact bytes
        const okHandler = await runUpload(validZipPath, validSize);
        expect(okHandler._backed?.ok).to.equal(true);
        expect(lastBuffer).not.to.equal(null);
        expect(Buffer.compare(lastBuffer!, Buffer.from(validPayload))).to.equal(0);
        expect(closeCount).to.equal(openCount);
    });

    it('destroys an unconsumed Readable stream when ProblemModel.addTestdataWithClaim throws early', async () => {
        const problemModelPath = require.resolve('../src/model/problem.ts');
        const originalLoad = Module._load;
        const genericStub = new Proxy(
            {},
            { get: (_t, key) => (key === '__esModule' ? false : key === 'default' ? {} : () => undefined) },
        );
        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (parent?.filename === problemModelPath) {
                if (request === './problem-access') {
                    return new Proxy(
                        {
                            problemWriteClaimAllowsTestdataMutation: () => true,
                        },
                        { get: (target: Record<string, unknown>, key: string) => target[key] || (() => undefined) },
                    );
                }
                if (request === '../error') return originalLoad.call(this, request, parent, isMain);
                if (request.startsWith('.')) return genericStub;
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        const saved = require.cache[problemModelPath];
        delete require.cache[problemModelPath];
        let ProblemModel: any;
        try {
            ProblemModel = require(problemModelPath).default;
        } finally {
            Module._load = originalLoad;
            if (saved) require.cache[problemModelPath] = saved;
            else delete require.cache[problemModelPath];
        }

        const pass = new PassThrough();
        let closed = false;
        pass.once('close', () => {
            closed = true;
        });

        let err: any;
        try {
            // Blank filename throws ValidationError('name') before consuming the stream
            await ProblemModel.addTestdataWithClaim(
                { domainId: 'system', pid: 1, actor: 2, operation: 'files-upload', capability: 'data', state: 'active', requestId: 'r1' },
                '   ',
                pass,
                2,
            );
        } catch (caught) {
            err = caught;
        }
        expect(err?.name).to.equal('ValidationError');
        expect(pass.destroyed).to.equal(true);
        await new Promise((resolve) => setImmediate(resolve));
        expect(closed).to.equal(true);

        // Pre-errored stream is rethrown immediately before DB/storage consumption
        const erroredStream = new PassThrough();
        erroredStream.on('error', () => undefined);
        const expectedErr = new Error('pre-existing extraction error');
        erroredStream.destroy(expectedErr);
        let preErr: unknown;
        try {
            await ProblemModel.addTestdataWithClaim(
                { domainId: 'system', pid: 1, actor: 2, operation: 'files-upload', capability: 'data', state: 'active', requestId: 'r2' },
                '1.in',
                erroredStream,
                2,
            );
        } catch (caught) {
            preErr = caught;
        }
        expect(preErr).to.equal(expectedErr);
    });
});
