import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

const Module = require('module');
const framework = require('../../../framework/framework');
const realFs = require('node:fs');
const realFsPromises = require('node:fs/promises');

const modelPath = require.resolve('../src/model.ts');
const authPath = require.resolve('../src/auth.ts');
const errorsPath = require.resolve('../src/errors.ts');
const typesPath = require.resolve('../src/types.ts');
const originalLoad = Module._load;

type AnyDoc = Record<string, unknown>;

const docs: AnyDoc[] = [];
const filesColl = {
    async insertOne(doc: AnyDoc) {
        if (failInsertError) throw failInsertError;
        docs.push({ ...doc });
        return { acknowledged: true, insertedId: doc._id };
    },
    async findOne() {
        return null;
    },
    find() {
        return {
            sort() { return this; },
            async toArray() { return []; },
        };
    },
    async deleteOne() {
        return { acknowledged: true, deletedCount: 1 };
    },
};

const stored = new Map<string, { body: Buffer | string; size: number }>();
const systemValues = new Map<string, unknown>();
const observedTempPaths: string[] = [];
const readStreamPaths: string[] = [];
const readChunksByPath = new Map<string, number>();
const loggerErrors: string[] = [];
let failPutError: Error | null = null;
let failInsertError: Error | null = null;
let failUnlinkError: Error | null = null;

const wrappedFs = {
    ...realFs,
    createReadStream(path: string, opts?: any) {
        readStreamPaths.push(String(path));
        const stream = realFs.createReadStream(path, opts);
        stream.on('data', () => {
            readChunksByPath.set(String(path), (readChunksByPath.get(String(path)) || 0) + 1);
        });
        return stream;
    },
    createWriteStream(path: string, opts?: any) {
        if (String(path).includes('krypton-admin-dropbox-')) {
            observedTempPaths.push(String(path));
        }
        return realFs.createWriteStream(path, opts);
    },
};

const wrappedFsPromises = {
    ...realFsPromises,
    async unlink(path: string) {
        if (failUnlinkError) throw failUnlinkError;
        return realFsPromises.unlink(path);
    },
};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    const filename = parent?.filename || '';
    if (filename === modelPath && request === 'node:fs') {
        return wrappedFs;
    }
    if (filename === modelPath && request === 'node:fs/promises') {
        return wrappedFsPromises;
    }
    if (filename === modelPath && request === '@hydrooj/utils') {
        const realUtils = originalLoad.call(this, request, parent, isMain);
        return {
            ...realUtils,
            Logger: function MockLogger() {
                return {
                    info() {},
                    warn() {},
                    error(...args: unknown[]) {
                        loggerErrors.push(args.map((x) => String(x)).join(' '));
                    },
                };
            },
        };
    }
    if (request === 'hydrooj' && filename.includes('krypton-admin-dropbox/src')) {
        return {
            CreateError: framework.CreateError,
            ForbiddenError: framework.ForbiddenError,
            NotFoundError: framework.NotFoundError,
            UserFacingError: framework.UserFacingError,
            ObjectId,
            PRIV,
            StorageModel: {
                async put(path: string, file: Buffer | string) {
                    if (failPutError) throw failPutError;
                    const size = typeof file === 'string' ? (await stat(file)).size : file.length;
                    stored.set(path, { body: file, size });
                    return path;
                },
                async del(paths: string[]) {
                    for (const p of paths) stored.delete(p);
                },
                async getMeta(path: string) {
                    const entry = stored.get(path);
                    return entry ? { size: entry.size } : null;
                },
                async exists(path: string) {
                    return stored.has(path);
                },
                async signDownloadLink(path: string, name: string) {
                    return `https://signed.test/${path}?name=${encodeURIComponent(name)}`;
                },
            },
            SettingModel: { Setting: (...args: unknown[]) => args },
            SystemModel: {
                get(key: string) {
                    return systemValues.has(key) ? systemValues.get(key) : null;
                },
            },
            UserModel: {
                async getById(domainId: string, uid: number) {
                    return {
                        _id: uid,
                        domainId,
                        hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM,
                    };
                },
            },
        };
    }
    if (request === './db' && filename === modelPath) {
        return { dropboxFilesColl: filesColl };
    }
    return originalLoad.call(this, request, parent, isMain);
};

for (const p of [modelPath, authPath, errorsPath, typesPath]) {
    delete require.cache[p];
}

let model: typeof import('../src/model.ts');
try {
    model = require(modelPath);
} finally {
    Module._load = originalLoad;
}

function admin(domainId = 'system', id = 2) {
    return {
        _id: id,
        domainId,
        hasPriv(priv: number) {
            return priv === PRIV.PRIV_EDIT_SYSTEM;
        },
    };
}

function sha256(buf: Buffer) {
    return createHash('sha256').update(buf).digest('hex');
}

beforeEach(() => {
    docs.length = 0;
    stored.clear();
    systemValues.clear();
    observedTempPaths.length = 0;
    readStreamPaths.length = 0;
    readChunksByPath.clear();
    loggerErrors.length = 0;
    failPutError = null;
    failInsertError = null;
    failUnlinkError = null;
});

describe('PERF-340 & MEM-061 krypton-admin-dropbox single-pass stream, early-stop, and temp cleanup', () => {
    it('rejects bad filenames and banned extensions before reading stream or tempPath', async () => {
        let pulled = 0;
        const stream = new Readable({
            read() {
                pulled += 1;
                this.push(Buffer.from('%PDF-1.4\nhello'));
                this.push(null);
            },
        });

        let caughtExt: any = null;
        try {
            await model.create(admin(), stream, 'payload.exe', 'default');
        } catch (err) {
            caughtExt = err;
        }
        expect(caughtExt?.name).to.equal('AdminDropboxFileRejectedError');
        expect(pulled).to.equal(0);
        expect(observedTempPaths).to.have.lengthOf(0);
        expect(readStreamPaths).to.have.lengthOf(0);

        let caughtName: any = null;
        try {
            await model.create(admin(), { tempPath: '/nonexistent/path/never-opened.bin' }, '..', 'default');
        } catch (err) {
            caughtName = err;
        }
        expect(caughtName?.name).to.equal('AdminDropboxFileRejectedError');
        expect(readStreamPaths).to.have.lengthOf(0);
    });

    it('materializes valid streams in a single pass without re-reading ownedTempPath via inspectPath and cleans up temp file', async () => {
        const payload = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(4096, 0x41)]);
        const chunks = [payload.subarray(0, 1024), payload.subarray(1024, 2048), payload.subarray(2048)];
        const stream = Readable.from(chunks);

        const doc = await model.create(admin(), stream, 'report.pdf', 'default');

        expect(doc.size).to.equal(payload.length);
        expect(doc.sha256).to.equal(sha256(payload));
        expect(observedTempPaths).to.have.lengthOf(1);
        const tempPath = observedTempPaths[0];
        // Must NOT re-read ownedTempPath via createReadStream (inspectPath)
        expect(readStreamPaths).to.not.include(tempPath);
        // Must clean up ownedTempPath after upload succeeds
        expect(existsSync(tempPath)).to.equal(false);
    });

    it('stops early after first 512 bytes on mismatched or dangerous stream magic and deletes temp file', async () => {
        let pulls = 0;
        const fakePdfStream = new Readable({
            read() {
                pulls += 1;
                if (pulls > 200) {
                    this.push(null);
                    return;
                }
                this.push(Buffer.alloc(64 * 1024, 0x58)); // 'XXXX...' (not %PDF)
            },
        });

        let caughtMismatch: any = null;
        try {
            await model.create(admin(), fakePdfStream, 'fake.pdf', 'default');
        } catch (err) {
            caughtMismatch = err;
        }
        expect(caughtMismatch?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caughtMismatch?.params).to.deep.equal(['文件内容与扩展名不符']);
        expect(fakePdfStream.destroyed).to.equal(true);
        expect(pulls).to.be.lessThan(10);
        expect(observedTempPaths).to.have.lengthOf(1);
        expect(existsSync(observedTempPaths[0])).to.equal(false);

        // Dangerous magic (ELF binary disguised as .dat)
        observedTempPaths.length = 0;
        let elfPulls = 0;
        const elfStream = new Readable({
            read() {
                elfPulls += 1;
                if (elfPulls === 1) {
                    this.push(Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64 * 1024, 0)]));
                    return;
                }
                if (elfPulls > 100) {
                    this.push(null);
                    return;
                }
                this.push(Buffer.alloc(64 * 1024, 0));
            },
        });

        let caughtElf: any = null;
        try {
            await model.create(admin(), elfStream, 'notes.dat', 'default');
        } catch (err) {
            caughtElf = err;
        }
        expect(caughtElf?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caughtElf?.params).to.deep.equal(['不允许的文件类型']);
        expect(elfStream.destroyed).to.equal(true);
        expect(elfPulls).to.be.lessThan(10);
        expect(observedTempPaths).to.have.lengthOf(1);
        expect(existsSync(observedTempPaths[0])).to.equal(false);
    });

    it('stops early after first chunk when inspecting a large mismatched tempPath on disk', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'dropbox-early-stop-'));
        try {
            const bigFakePdf = join(dir, 'big-fake.pdf');
            // 2 MiB of non-PDF bytes (~32 chunks of 64 KiB if read fully)
            await writeFile(bigFakePdf, Buffer.alloc(2 * 1024 * 1024, 0x5a));

            let caught: any = null;
            try {
                await model.create(admin(), { tempPath: bigFakePdf }, 'big-fake.pdf', 'default');
            } catch (err) {
                caught = err;
            }
            expect(caught?.name).to.equal('AdminDropboxFileRejectedError');
            expect(caught?.params).to.deep.equal(['文件内容与扩展名不符']);
            expect(readChunksByPath.get(bigFakePdf)).to.equal(1);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('validates small files (< 512 bytes) and tar headers at offset 257 accurately', async () => {
        const smallFakePdf = Readable.from([Buffer.from('not-a-pdf')]);
        let caught: any = null;
        try {
            await model.create(admin(), smallFakePdf, 'tiny.pdf', 'default');
        } catch (err) {
            caught = err;
        }
        expect(caught?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caught?.params).to.deep.equal(['文件内容与扩展名不符']);
        expect(observedTempPaths).to.have.lengthOf(1);
        expect(existsSync(observedTempPaths[0])).to.equal(false);

        observedTempPaths.length = 0;
        const tarBuf = Buffer.alloc(600, 0);
        Buffer.from('ustar').copy(tarBuf, 257);
        const tarDoc = await model.create(admin(), Readable.from([tarBuf.subarray(0, 100), tarBuf.subarray(100)]), 'pack.tar', 'default');
        expect(tarDoc.size).to.equal(600);
        expect(existsSync(observedTempPaths[0])).to.equal(false);
    });

    it('cleans up ownedTempPath when post-materialization validation (expectedStoragePath / put / claimedSize) fails', async () => {
        // 1. expectedStoragePath throws due to invalid domainId segment
        const stream1 = Readable.from([Buffer.from('%PDF-1.4\ncontent')]);
        let caughtPath: any = null;
        try {
            await model.create(admin('bad/domain'), stream1, 'ok.pdf', 'default');
        } catch (err) {
            caughtPath = err;
        }
        expect(caughtPath?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caughtPath?.params).to.deep.equal(['存储路径不合法']);
        expect(observedTempPaths).to.have.lengthOf(1);
        expect(existsSync(observedTempPaths[0])).to.equal(false);

        // 2. putFile claimedSize mismatch cleans up ownedTempPath
        observedTempPaths.length = 0;
        const stream2 = Readable.from([Buffer.from('%PDF-1.4\ncontent')]);
        let caughtSize: any = null;
        try {
            await model.putFile({
                domainId: 'system',
                ownerUid: 2,
                originalName: 'ok.pdf',
                size: 999,
                stream: stream2,
                expireAt: 'default',
            });
        } catch (err) {
            caughtSize = err;
        }
        expect(caughtSize?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caughtSize?.params).to.deep.equal(['文件大小不一致']);
        expect(observedTempPaths).to.have.lengthOf(1);
        expect(existsSync(observedTempPaths[0])).to.equal(false);
    });

    it('logs temp_cleanup_failed without masking original validation/upload error, and preserves success return when unlink fails after insert', async () => {
        // Case A: expectedStoragePath throws AND unlink fails with EPERM -> original error wins, temp_cleanup_failed logged
        const permErr = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        failUnlinkError = permErr;
        const streamA = Readable.from([Buffer.from('%PDF-1.4\ncontent')]);
        let caughtA: any = null;
        try {
            await model.create(admin('bad/domain'), streamA, 'ok.pdf', 'default');
        } catch (err) {
            caughtA = err;
        }
        expect(caughtA?.name).to.equal('AdminDropboxFileRejectedError');
        expect(caughtA?.params).to.deep.equal(['存储路径不合法']);
        expect(loggerErrors.some((msg) => msg.includes('temp_cleanup_failed'))).to.equal(true);
        const tempA = observedTempPaths[0];
        failUnlinkError = null;
        await realFsPromises.unlink(tempA).catch(() => undefined);

        // Case B: StorageModel.put throws AND unlink fails -> original put error wins
        observedTempPaths.length = 0;
        loggerErrors.length = 0;
        failPutError = new Error('storage backend unavailable');
        failUnlinkError = permErr;
        const streamB = Readable.from([Buffer.from('%PDF-1.4\ncontent')]);
        let caughtB: any = null;
        try {
            await model.create(admin('system'), streamB, 'ok.pdf', 'default');
        } catch (err) {
            caughtB = err;
        }
        expect(caughtB).to.equal(failPutError);
        expect(loggerErrors.some((msg) => msg.includes('temp_cleanup_failed'))).to.equal(true);
        const tempB = observedTempPaths[0];
        failPutError = null;
        failUnlinkError = null;
        await realFsPromises.unlink(tempB).catch(() => undefined);

        // Case C: try succeeds (inserted === true) AND unlink fails -> logs temp_cleanup_failed and still returns doc
        observedTempPaths.length = 0;
        loggerErrors.length = 0;
        failUnlinkError = permErr;
        const streamC = Readable.from([Buffer.from('%PDF-1.4\nsuccess')]);
        const doc = await model.create(admin('system'), streamC, 'ok.pdf', 'default');
        expect(doc.originalName).to.equal('ok.pdf');
        expect(loggerErrors.some((msg) => msg.includes('temp_cleanup_failed'))).to.equal(true);
        const tempC = observedTempPaths[0];
        failUnlinkError = null;
        await realFsPromises.unlink(tempC).catch(() => undefined);
    });
});
