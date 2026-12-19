import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { after, beforeEach, describe, it } from 'node:test';
import { PERM, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const signingHandlerPath = require.resolve('../src/signing-handler.ts');
const signingModelPath = require.resolve('../src/signing-model.ts');
const errorsPath = require.resolve('../src/errors.ts');
const authPath = require.resolve('../src/auth.ts');

const domainId = 'system';
const schoolId = new ObjectId();
const groupId = new ObjectId();
const reqId = new ObjectId();
const studentRecordId = new ObjectId();

let currentRequest: any = null;
let currentStudent: any = null;
let currentMeta: { size: number } | null = null;
let storageGetFactory: (path: string) => Readable | null = () => null;
let storageGetCalls = 0;
let storageGetMetaCalls = 0;
let sha256Calls = 0;

class HandlerStub {
    user: any = {
        _id: 101,
        hasPerm: () => true,
        hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
    };

    request: any = { headers: {}, query: {}, body: {} };
    context: any = undefined;
    headers: Record<string, string> = {};
    response: any = {
        type: '',
        status: 200,
        body: undefined,
        redirect: undefined,
        template: undefined,
        addHeader: (name: string, value: string) => {
            this.headers[name.toLowerCase()] = value;
        },
    };

    checkPerm() {}
    checkPriv() {}

    url(name: string, args: Record<string, any> = {}) {
        const qs = args.query ? `?${new URLSearchParams(args.query).toString()}` : '';
        return `/${name}/${String(args.id ?? '')}${qs}`;
    }
}

const storageMock = {
    async getMeta(_path: string) {
        storageGetMetaCalls++;
        return currentMeta;
    },
    async get(path: string) {
        storageGetCalls++;
        return storageGetFactory(path);
    },
};

const hydroojStub = {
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

const routes = new Map<string, new () => any>();
let signingModel: typeof import('../src/signing-model');
const originalLoad = Module._load;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj' && parent?.filename?.includes('/krypton-collect/src/')) return hydroojStub;
    if (request === 'hydrooj/src/lib/collect-signing-return') {
        return {
            parseCollectSigningReturn: (path: string) => ({ path }),
            withCollectSigningReturn: (url: string) => url,
        };
    }
    if (parent?.filename === signingModelPath || parent?.filename === signingHandlerPath) {
        if (request === './db') {
            return {
                filesColl: { findOne: async () => null },
                requestsColl: {},
                submissionsColl: { findOne: async () => null },
            };
        }
        if (request === './model') {
            return {
                getRequest: async () => currentRequest,
                listCollectEditorGroups: async () => [],
                resolveSigningAudience: async () => [],
                studentMatchesAudience: (student: any, req: any) =>
                    Boolean(student && req && student.schoolId.equals(req.schoolId) && student.groupIds.some((g: ObjectId) => req.groupIds.some((rg: ObjectId) => rg.equals(g)))),
                userbindOrThrow: async () => ({
                    findStudentByUserId: async () => currentStudent,
                    listSchools: async () => [],
                }),
            };
        }
        if (request === './signing-pdf') {
            return {
                cleanSignature: () => Buffer.alloc(0),
                prepareSigningPdf: async () => ({}),
                renderSignedPdf: async () => Buffer.alloc(0),
                sha256: (bytes: Uint8Array) => {
                    sha256Calls++;
                    return createHash('sha256').update(bytes).digest('hex');
                },
                signingFont: async () => Buffer.alloc(0),
                validateSigningTextLayout: async () => undefined,
                withSigningWorker: async (fn: () => Promise<unknown>) => fn(),
            };
        }
        if (request === './handler') {
            return { assertNotBoundClient: async () => undefined };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    for (const p of [signingHandlerPath, signingModelPath, errorsPath, authPath]) {
        delete require.cache[p];
    }
    signingModel = require(signingModelPath);
    require(signingHandlerPath).applySigningHandlers({
        Route(name: string, _path: string, Cls: new () => any) {
            routes.set(name, Cls);
        },
    });
} finally {
    Module._load = originalLoad;
}

after(() => {
    for (const p of [signingHandlerPath, signingModelPath, errorsPath, authPath]) {
        delete require.cache[p];
    }
});

async function collectStream(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function makePdfRequest(payload: Buffer, overrides: Record<string, any> = {}) {
    const hash = createHash('sha256').update(payload).digest('hex');
    return {
        _id: reqId,
        domainId,
        kind: 'signing',
        title: '实验室安全知情书',
        status: 'published',
        publishedAt: new Date('2026-10-01T00:00:00Z'),
        dueAt: new Date(Date.now() + 86_400_000),
        ownerUid: 1,
        collaboratorUids: [],
        schoolId,
        groupIds: [groupId],
        revision: 1,
        signing: {
            source: { storagePath: 'collect/system/req/source.pdf', sha256: hash, size: payload.length, ext: 'pdf', originalName: 'notice.pdf' },
            pdf: { storagePath: 'collect/system/req/source.pdf', sha256: hash, size: payload.length },
            font: { storagePath: 'collect/signing-fonts/font.ttf', sha256: '0'.repeat(64), size: 10 },
            pages: [{ x: 0, y: 0, width: 595, height: 842, rotation: 0, userUnit: 1 }],
            fields: [],
            fingerprint: hash,
            confirmedFingerprint: hash,
        },
        ...overrides,
    };
}

function makeSourceHandler(opts: { user?: any; headers?: Record<string, string>; query?: Record<string, string>; context?: any } = {}) {
    const Cls = routes.get('collect_sign_source')!;
    const h = new Cls();
    if (opts.user) h.user = opts.user;
    if (opts.headers) h.request.headers = opts.headers;
    if (opts.query) h.request.query = opts.query;
    if (opts.context) h.context = opts.context;
    return h;
}

describe('PERF-172: SigningSourceHandler streaming, private caching, and stream abort cleanup', () => {
    const samplePdf = Buffer.from('%PDF-1.7\nhello signing stream payload\n%%EOF');

    beforeEach(() => {
        storageGetCalls = 0;
        storageGetMetaCalls = 0;
        sha256Calls = 0;
        currentStudent = {
            _id: studentRecordId,
            schoolId,
            groupIds: [groupId],
            boundUserId: 101,
            studentId: '20260001',
            realName: '张三',
        };
        currentRequest = makePdfRequest(samplePdf);
        currentMeta = { size: samplePdf.length };
        storageGetFactory = () => Readable.from([samplePdf.subarray(0, 10), samplePdf.subarray(10)]);
    });

    it('streams PDF directly without full-file synchronous sha256 and sets private immutable caching + versioned sourceUrl', async () => {
        const SignPageCls = routes.get('collect_sign')!;
        const page = new SignPageCls();
        await page.get(domainId, reqId);
        const versionTag = currentRequest.signing.pdf.sha256.slice(0, 16);
        assert.equal(page.response.body.sourceUrl, `/collect_sign_source/${reqId}?v=${versionTag}`);

        const h = makeSourceHandler({ query: { v: versionTag } });
        await h.get(domainId, reqId);

        assert.equal(h.response.type, 'application/pdf');
        assert.equal(h.headers['cache-control'], 'private, max-age=3600, immutable');
        assert.equal(h.headers.vary, 'Cookie');
        assert.equal(h.headers.etag, `"${currentRequest.signing.pdf.sha256}"`);
        assert.equal(h.headers['content-length'], String(samplePdf.length));
        assert.ok(h.response.body instanceof Readable, 'response.body must be a Readable stream');

        const received = await collectStream(h.response.body);
        assert.deepEqual(received, samplePdf);
        assert.equal(storageGetMetaCalls, 1);
        assert.equal(storageGetCalls, 1);
        assert.equal(sha256Calls, 0, 'source GET must not run synchronous full-file sha256');
    });

    it('uses private no-cache on unversioned draft PDFs and returns 304 on matching If-None-Match without touching storage', async () => {
        currentRequest = makePdfRequest(samplePdf, { status: 'draft', publishedAt: null });
        const adminUser = { _id: 1, hasPerm: () => true, hasPriv: () => true };

        const draftHandler = makeSourceHandler({ user: adminUser });
        await draftHandler.get(domainId, reqId);
        assert.equal(draftHandler.headers['cache-control'], 'private, no-cache');
        await collectStream(draftHandler.response.body);

        storageGetCalls = 0;
        storageGetMetaCalls = 0;
        const koaCtx = { status: 200 };
        const etag = `"${currentRequest.signing.pdf.sha256}"`;
        const revalHandler = makeSourceHandler({
            user: adminUser,
            headers: { 'if-none-match': etag },
            context: koaCtx,
        });
        await revalHandler.get(domainId, reqId);
        assert.equal(revalHandler.response.status, 304);
        assert.equal(koaCtx.status, 304);
        assert.equal(revalHandler.response.body, null);
        assert.equal(storageGetMetaCalls, 0);
        assert.equal(storageGetCalls, 0);
    });

    it('gates unauthorized users before setting cache headers or touching storage', async () => {
        currentStudent = { ...currentStudent, groupIds: [new ObjectId()] };
        const h = makeSourceHandler();
        await assert.rejects(h.get(domainId, reqId), { name: 'CollectForbiddenError' });
        assert.equal(storageGetMetaCalls, 0);
        assert.equal(storageGetCalls, 0);
        assert.equal(h.headers['cache-control'], undefined);

        // Missing signing document returns CollectNotFoundError
        currentRequest = makePdfRequest(samplePdf, { signing: undefined });
        const adminHandler = makeSourceHandler({ user: { _id: 1, hasPerm: () => true, hasPriv: () => true } });
        await assert.rejects(adminHandler.get(domainId, reqId), { name: 'CollectNotFoundError' });
        assert.equal(storageGetMetaCalls, 0);
        assert.equal(storageGetCalls, 0);
    });

    it('fails closed on missing metadata, metadata size mismatch, oversized stream, and truncated stream', async () => {
        const asset = currentRequest.signing.pdf;

        currentMeta = null;
        await assert.rejects(signingModel.openSigningAssetStream(asset), /Signing asset missing/);
        assert.equal(storageGetCalls, 0);

        currentMeta = { size: asset.size + 1 };
        await assert.rejects(signingModel.openSigningAssetStream(asset), /Signing asset size mismatch/);
        assert.equal(storageGetCalls, 0);

        // Runtime oversized stream destroys upstream immediately.
        currentMeta = { size: asset.size };
        let upstreamDestroyed = false;
        storageGetFactory = () => {
            const s = Readable.from([samplePdf, Buffer.from('extra-bytes')]);
            const origDestroy = s.destroy.bind(s);
            s.destroy = ((...args: any[]) => {
                upstreamDestroyed = true;
                return origDestroy(...args);
            }) as typeof s.destroy;
            return s;
        };
        const overStream = await signingModel.openSigningAssetStream(asset);
        await assert.rejects(collectStream(overStream), /Signing asset size mismatch/);
        assert.equal(upstreamDestroyed, true);

        // Runtime truncated stream fails on flush.
        storageGetFactory = () => Readable.from([samplePdf.subarray(0, 5)]);
        const shortStream = await signingModel.openSigningAssetStream(asset);
        await assert.rejects(collectStream(shortStream), /Signing asset size mismatch/);
    });

    it('is pull-driven and never emits unhandled errors before consumer attaches listeners on synchronous oversized, 0-byte, or erroring sources', async () => {
        const asset = currentRequest.signing.pdf;
        currentMeta = { size: asset.size };
        const uncaught: unknown[] = [];
        const onUncaught = (err: unknown) => uncaught.push(err);
        process.on('uncaughtException', onUncaught);
        try {
            // (a) Synchronous oversized source pushed inside read()
            let overDestroyed = false;
            let overReadCalls = 0;
            storageGetFactory = () => {
                const s = new Readable({
                    read() {
                        overReadCalls++;
                        this.push(Buffer.alloc(asset.size + 5));
                        this.push(null);
                    },
                });
                const origDestroy = s.destroy.bind(s);
                s.destroy = ((...args: any[]) => {
                    overDestroyed = true;
                    return origDestroy(...args);
                }) as typeof s.destroy;
                return s;
            };
            const overStream = await signingModel.openSigningAssetStream(asset);
            await new Promise((resolve) => setTimeout(resolve, 25));
            assert.equal(overReadCalls, 0, 'source must not be read before consumer pulls');
            assert.deepEqual(uncaught, []);
            await assert.rejects(collectStream(overStream), /Signing asset size mismatch/);
            assert.equal(overDestroyed, true);

            // (b) Synchronous 0-byte source when asset.size > 0
            let emptyReadCalls = 0;
            storageGetFactory = () =>
                new Readable({
                    read() {
                        emptyReadCalls++;
                        this.push(null);
                    },
                });
            const emptyStream = await signingModel.openSigningAssetStream(asset);
            await new Promise((resolve) => setTimeout(resolve, 25));
            assert.equal(emptyReadCalls, 0, '0-byte source must not be read before consumer pulls');
            assert.deepEqual(uncaught, []);
            await assert.rejects(collectStream(emptyStream), /Signing asset size mismatch/);

            // (c) Upstream stream emitting an error before consumer starts reading
            storageGetFactory = () => {
                const s = new Readable({ read() {} });
                queueMicrotask(() => s.destroy(new Error('storage read boom')));
                return s;
            };
            const errStream = await signingModel.openSigningAssetStream(asset);
            await new Promise((resolve) => setTimeout(resolve, 25));
            assert.deepEqual(uncaught, []);
            await assert.rejects(collectStream(errStream), /storage read boom/);
            assert.deepEqual(uncaught, []);
        } finally {
            process.off('uncaughtException', onUncaught);
        }
    });

    it('does not leak Cache-Control, ETag, Vary, or Content-Type headers when openSigningAssetStream rejects', async () => {
        currentMeta = null;
        const h1 = makeSourceHandler();
        await assert.rejects(h1.get(domainId, reqId), /Signing asset missing/);
        assert.equal(h1.headers['cache-control'], undefined);
        assert.equal(h1.headers.etag, undefined);
        assert.equal(h1.headers.vary, undefined);
        assert.equal(h1.headers['content-length'], undefined);
        assert.equal(h1.response.type, '');

        currentMeta = { size: samplePdf.length + 10 };
        const h2 = makeSourceHandler();
        await assert.rejects(h2.get(domainId, reqId), /Signing asset size mismatch/);
        assert.equal(h2.headers['cache-control'], undefined);
        assert.equal(h2.headers.etag, undefined);
        assert.equal(h2.headers.vary, undefined);
        assert.equal(h2.headers['content-length'], undefined);
        assert.equal(h2.response.type, '');
    });

    it('destroys upstream storage stream immediately when client res/req/socket closes prematurely', async () => {
        let upstreamDestroyed = false;
        storageGetFactory = () => {
            const s = new Readable({
                read() {
                    // Keep stream open waiting for slow consumer
                },
            });
            const origDestroy = s.destroy.bind(s);
            s.destroy = ((...args: any[]) => {
                upstreamDestroyed = true;
                return origDestroy(...args);
            }) as typeof s.destroy;
            return s;
        };

        const socket = new EventEmitter();
        const res = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: false, writableEnded: false, closed: false, socket });
        const req = Object.assign(new EventEmitter(), { aborted: false, socket });
        const h = makeSourceHandler({ context: { res, req } });

        await h.get(domainId, reqId);
        assert.ok(h.response.body instanceof Readable);
        assert.equal(upstreamDestroyed, false);

        // Client disconnects mid-download
        res.emit('close');
        assert.equal(h.response.body.destroyed, true);
        assert.equal(upstreamDestroyed, true);

        // Already-aborted request destroys stream before returning
        upstreamDestroyed = false;
        const closedRes = Object.assign(new EventEmitter(), { writableFinished: false, destroyed: true, writableEnded: false, closed: true });
        const closedReq = Object.assign(new EventEmitter(), { aborted: true });
        const h2 = makeSourceHandler({ context: { res: closedRes, req: closedReq } });
        await h2.get(domainId, reqId);
        assert.equal(h2.response.body, null);
        assert.equal(upstreamDestroyed, true);
    });

    it('handles 50 concurrent 20 MiB source streams with bounded RSS growth and zero synchronous hashing', async () => {
        const chunkSize = 64 * 1024;
        const totalSize = 20 * 1024 * 1024;
        const sharedChunk = Buffer.alloc(chunkSize, 0x41);
        const totalChunks = totalSize / chunkSize;
        currentRequest = makePdfRequest(samplePdf);
        currentRequest.signing.pdf.size = totalSize;
        currentMeta = { size: totalSize };

        storageGetFactory = () => {
            let emitted = 0;
            return new Readable({
                read() {
                    if (emitted >= totalChunks) {
                        this.push(null);
                        return;
                    }
                    emitted++;
                    this.push(sharedChunk);
                },
            });
        };

        const beforeRss = process.memoryUsage().rss;
        let peakDelta = 0;
        const sizes = await Promise.all(
            Array.from({ length: 50 }, async () => {
                const h = makeSourceHandler();
                await h.get(domainId, reqId);
                let bytes = 0;
                for await (const chunk of h.response.body as Readable) {
                    bytes += (chunk as Buffer).length;
                }
                const delta = process.memoryUsage().rss - beforeRss;
                if (delta > peakDelta) peakDelta = delta;
                return bytes;
            }),
        );

        assert.equal(sizes.length, 50);
        assert.ok(sizes.every((n) => n === totalSize));
        assert.equal(sha256Calls, 0);
        // 50 * 20 MiB * 2x Buffer.concat would be ~2 GiB; streaming stays far under 256 MiB.
        assert.ok(peakDelta < 256 * 1024 * 1024, `expected bounded RSS delta (<256 MiB), got ${(peakDelta / (1024 * 1024)).toFixed(1)} MiB`);
    });
});
