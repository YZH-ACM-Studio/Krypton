import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { expect } from 'chai';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };
(global as any).Hydro.ui ||= {};
const { LocalStorageService, RemoteStorageService, apply: applyStorage } = require('../src/service/storage') as typeof import('../src/service/storage');

describe('MEM-018 storage stream & retry timer cleanup', () => {
    it('LocalStorageService.get(target, path) copies file and returns null without opening an unconsumed stream', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hydro-local-storage-'));
        try {
            const storeDir = join(dir, 'store');
            const svc = new LocalStorageService({
                type: 'file',
                path: storeDir,
                secret: 'test-secret',
                endPointForUser: '/fs/',
                endPointForJudge: '/fs/',
            } as any);
            await svc.start();
            await svc.put('sample.txt', Buffer.from('hello world'));

            const copiedPath = join(dir, 'copied.txt');
            const copyResult = await svc.get('sample.txt', copiedPath);
            expect(copyResult).to.equal(null);
            expect(await readFile(copiedPath, 'utf8')).to.equal('hello world');

            const stream = await svc.get('sample.txt');
            expect(stream).to.be.instanceOf(Readable);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) chunks.push(Buffer.from(chunk));
            expect(Buffer.concat(chunks).toString('utf8')).to.equal('hello world');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('RemoteStorageService.getRange and get(target) return upstream stream directly so downstream destroy aborts upstream', async () => {
        const svc = new RemoteStorageService({
            type: 's3',
            endPoint: 'http://127.0.0.1:9000',
            accessKey: 'ak',
            secretKey: 'sk',
            bucket: 'hydro',
            region: 'us-east-1',
            pathStyle: true,
            endPointForUser: '/fs/',
            endPointForJudge: '/fs/',
        } as any);

        const created: Readable[] = [];
        svc.client = {
            async send() {
                const upstream = new Readable({
                    read() {
                        // stay open until destroyed
                    },
                });
                created.push(upstream);
                return { Body: upstream };
            },
        } as any;

        const rangeStream = await svc.getRange('video.mp4', 0, 1023);
        expect(rangeStream).to.equal(created[0]);
        expect(created[0].destroyed).to.equal(false);
        rangeStream.destroy();
        expect(created[0].destroyed).to.equal(true);

        const fullStream = await svc.get('slide.pptx');
        expect(fullStream).to.equal(created[1]);
        expect(created[1].destroyed).to.equal(false);
        fullStream.destroy();
        expect(created[1].destroyed).to.equal(true);
    });

    it('RemoteStorageService.get(target, path) streams via pipeline and tears down upstream on write error', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'hydro-remote-storage-'));
        try {
            const svc = new RemoteStorageService({
                type: 's3',
                endPoint: 'http://127.0.0.1:9000',
                accessKey: 'ak',
                secretKey: 'sk',
                bucket: 'hydro',
                region: 'us-east-1',
                pathStyle: true,
                endPointForUser: '/fs/',
                endPointForJudge: '/fs/',
            } as any);

            svc.client = {
                async send() {
                    return { Body: Readable.from([Buffer.from('chunk-1-'), Buffer.from('chunk-2')]) };
                },
            } as any;

            const dest = join(dir, 'downloaded.bin');
            const ret = await svc.get('data.bin', dest);
            expect(ret).to.equal(null);
            expect(await readFile(dest, 'utf8')).to.equal('chunk-1-chunk-2');

            // Error case: non-existent parent directory causes write stream error -> pipeline destroys upstream and rejects
            let upstreamRef!: Readable;
            svc.client = {
                async send() {
                    upstreamRef = new Readable({
                        read() {
                            this.push(Buffer.from('payload'));
                        },
                    });
                    return { Body: upstreamRef };
                },
            } as any;
            let caught: unknown = null;
            try {
                await svc.get('data.bin', join(dir, 'missing-dir', 'out.bin'));
            } catch (err) {
                caught = err;
            }
            expect(caught).to.be.instanceOf(Error);
            expect(upstreamRef.destroyed).to.equal(true);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('RemoteStorageService.dispose clears the start() retry timer', async () => {
        const svc = new RemoteStorageService({
            type: 's3',
            endPoint: 'http://127.0.0.1:9000',
            accessKey: 'ak',
            secretKey: 'sk',
            bucket: 'hydro',
            region: 'us-east-1',
            pathStyle: true,
            // invalid alternative endpoint forces start() into catch & schedules retryTimer
            endPointForUser: '/no-trailing-slash',
            endPointForJudge: '/fs/',
        } as any);

        await svc.start();
        expect(svc.error).to.be.a('string').and.not.equal('');
        expect((svc as any).retryTimer).to.not.equal(null);

        svc.dispose();
        expect((svc as any).retryTimer).to.equal(null);

        // Re-invoking start() after dispose must not schedule another timer
        await svc.start();
        expect((svc as any).retryTimer).to.equal(null);

        // Verify Cordis apply() effect teardown cancels the retry timer
        const cleanups: Array<() => void> = [];
        let provided: any = null;
        const fakeCtx: any = {
            effect(fn: () => () => void) {
                cleanups.push(fn());
            },
            inject() {},
            provide(_name: string, svcInstance: any) {
                provided = svcInstance;
            },
        };
        await applyStorage(fakeCtx, {
            type: 's3',
            endPoint: 'http://127.0.0.1:9000',
            accessKey: 'ak',
            secretKey: 'sk',
            bucket: 'hydro',
            region: 'us-east-1',
            pathStyle: true,
            endPointForUser: '/bad-no-slash',
            endPointForJudge: '/fs/',
        } as any);
        expect(provided).to.be.instanceOf(RemoteStorageService);
        expect(provided.retryTimer).to.not.equal(null);
        expect(cleanups).to.have.length(1);
        cleanups[0]();
        expect(provided.retryTimer).to.equal(null);
    });
});

describe('MEM-019 course video open-range capping & chapter inline stream abort cleanup', () => {
    it('caps open-ended video ranges while keeping closed, suffix, full, and invalid ranges compliant', () => {
        const videoHandlerPath = require.resolve('../src/handler/course-video.ts');
        const originalLoad = Module._load;
        const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === videoHandlerPath) {
                if (request === '../model/document') return {};
                if (request === '../service/server') {
                    return {
                        Handler: class {},
                        param: noop,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/oplog') return { log: async () => undefined };
                if (request === '../model/course-video-progress') return {};
                if (request === '../model/problem') return { default: {} };
                if (request === '../model/storage') return { default: {} };
                if (request === '../model/training') return {};
                if (request === '../model/user') return { default: {} };
                if (request === '../model/builtin') return { PERM: {}, PRIV: {} };
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === '../lib/course-access') return {};
                if (request === '../error') {
                    return new Proxy({}, { get: () => class extends Error {} });
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let resolveCourseVideoRange: typeof import('../src/handler/course-video').resolveCourseVideoRange;
        let COURSE_VIDEO_OPEN_RANGE_MAX_BYTES: number;
        try {
            delete require.cache[videoHandlerPath];
            ({ resolveCourseVideoRange, COURSE_VIDEO_OPEN_RANGE_MAX_BYTES } = require(videoHandlerPath));
        } finally {
            Module._load = originalLoad;
            delete require.cache[videoHandlerPath];
        }

        const twentyMiB = 20 * 1024 * 1024;
        expect(COURSE_VIDEO_OPEN_RANGE_MAX_BYTES).to.be.at.least(4 * 1024 * 1024);
        expect(COURSE_VIDEO_OPEN_RANGE_MAX_BYTES).to.be.at.most(8 * 1024 * 1024);

        expect(resolveCourseVideoRange('bytes=0-', twentyMiB)).to.deep.equal({
            status: 206,
            start: 0,
            end: COURSE_VIDEO_OPEN_RANGE_MAX_BYTES - 1,
        });
        expect(resolveCourseVideoRange(`bytes=${COURSE_VIDEO_OPEN_RANGE_MAX_BYTES}-`, twentyMiB)).to.deep.equal({
            status: 206,
            start: COURSE_VIDEO_OPEN_RANGE_MAX_BYTES,
            end: COURSE_VIDEO_OPEN_RANGE_MAX_BYTES * 2 - 1,
        });
        expect(resolveCourseVideoRange(`bytes=${twentyMiB - 100}-`, twentyMiB)).to.deep.equal({
            status: 206,
            start: twentyMiB - 100,
            end: twentyMiB - 1,
        });
        expect(resolveCourseVideoRange('bytes=0-', 1024)).to.deep.equal({
            status: 206,
            start: 0,
            end: 1023,
        });
        expect(resolveCourseVideoRange('bytes=100-500', twentyMiB)).to.deep.equal({
            status: 206,
            start: 100,
            end: 500,
        });
        expect(resolveCourseVideoRange('bytes=-512', twentyMiB)).to.deep.equal({
            status: 206,
            start: twentyMiB - 512,
            end: twentyMiB - 1,
        });
        expect(resolveCourseVideoRange('', twentyMiB)).to.deep.equal({
            status: 200,
            start: 0,
            end: twentyMiB - 1,
        });
        for (const bad of ['bytes=-', 'bytes=abc-def', `bytes=${twentyMiB}-`, 'bytes=500-100', 'bytes=-0', 'items=0-1']) {
            expect(resolveCourseVideoRange(bad, twentyMiB), bad).to.deep.equal({ status: 416 });
        }
    });

    it('sendInlineFile destroys upstream storage stream when client closes early or is already disconnected', async () => {
        const chapterFilePath = require.resolve('../src/handler/course-chapter-file.ts');
        const originalLoad = Module._load;
        const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const streams: Readable[] = [];
        const storageStub = {
            async get() {
                const s = new Readable({
                    read() {
                        // open until destroyed
                    },
                });
                streams.push(s);
                return s;
            },
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === chapterFilePath) {
                if (request === '../service/server') {
                    return {
                        Handler: class {},
                        param: noop,
                        post: noop,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/storage') return { __esModule: true, default: storageStub, encodeRFC5987ValueChars: (s: string) => encodeURIComponent(s) };
                if (request === '../model/oplog') return { log: async () => undefined };
                if (request === '../model/system') return { default: { get: () => 0 } };
                if (request === '../model/training') return {};
                if (request === '../model/builtin') return { PERM: {}, PRIV: {} };
                if (request === '../lib/course-access') return {};
                if (request === '../error') return new Proxy({}, { get: () => class extends Error {} });
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let sendInlineFile: typeof import('../src/handler/course-chapter-file').sendInlineFile;
        try {
            delete require.cache[chapterFilePath];
            ({ sendInlineFile } = require(chapterFilePath));
        } finally {
            Module._load = originalLoad;
            delete require.cache[chapterFilePath];
        }

        const makeHandler = (res: EventEmitter & Record<string, any>, req: EventEmitter & Record<string, any>) =>
            ({
                context: { res, req },
                response: {
                    body: undefined as unknown,
                    type: '',
                    disposition: '',
                    headers: {} as Record<string, string>,
                    addHeader(k: string, v: string) {
                        this.headers[k] = v;
                    },
                },
            }) as any;

        // Case 1: client closes res early (writableFinished = false)
        const res1 = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false, writableFinished: false });
        const req1 = Object.assign(new EventEmitter(), { destroyed: false });
        const h1 = makeHandler(res1, req1);
        await sendInlineFile(h1, 'course/file.pptx', 'deck.pptx');
        expect(h1.response.body).to.equal(streams[0]);
        expect(streams[0].destroyed).to.equal(false);
        res1.emit('close');
        expect(streams[0].destroyed).to.equal(true);

        // Case 2: response already closed/destroyed before storage.get resolved -> destroys upstream & clears response.body to null
        const res2 = Object.assign(new EventEmitter(), { destroyed: true, closed: true, writableEnded: true, writableFinished: false });
        const req2 = Object.assign(new EventEmitter(), { destroyed: true, aborted: false });
        const h2 = makeHandler(res2, req2);
        h2.response.body = {};
        await sendInlineFile(h2, 'course/file.pptx', 'deck.pptx');
        expect(streams[1].destroyed).to.equal(true);
        expect(h2.response.body).to.equal(null);

        // Case 3: normal GET request where IncomingMessage has req.destroyed === true (autoDestroy after empty body) while res is healthy
        const res3 = Object.assign(new EventEmitter(), { destroyed: false, closed: false, writableEnded: false, writableFinished: false });
        const req3 = Object.assign(new EventEmitter(), { destroyed: true, aborted: false });
        const h3 = makeHandler(res3, req3);
        await sendInlineFile(h3, 'course/file.pptx', 'deck.pptx');
        expect(streams[2].destroyed).to.equal(false);
        expect(h3.response.body).to.equal(streams[2]);
        expect(res3.listenerCount('close')).to.equal(1);
        expect(req3.listenerCount('aborted')).to.equal(1);
        streams[2].push(null);
        streams[2].resume();
        await new Promise((r) => streams[2].once('end', r));
        expect(res3.listenerCount('close')).to.equal(0);
        expect(req3.listenerCount('aborted')).to.equal(0);
    });

    it('CourseVideoPlayHandler.get serves stream on GET with req.destroyed=true and destroys stream + nulls body when res is closed', async () => {
        const videoHandlerPath = require.resolve('../src/handler/course-video.ts');
        const originalLoad = Module._load;
        const noop = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
        const videoStreams: Readable[] = [];
        const rangeCalls: Array<{ target: string; start: number; end: number }> = [];
        const tid = { toString: () => '66b700000000000000000010' } as any;
        const videoId = 'cv_abcdefghijklmnopqr1';
        const videoSize = 10 * 1024 * 1024;
        const storageStub = {
            async getMeta() {
                return { size: videoSize };
            },
            async getRange(target: string, start: number, end: number) {
                rangeCalls.push({ target, start, end });
                const s = new Readable({ read() {} });
                videoStreams.push(s);
                return s;
            },
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === videoHandlerPath) {
                if (request === '../model/document') return {};
                if (request === '../service/server') {
                    return {
                        Handler: class {
                            checkPriv() {}
                        },
                        param: noop,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/oplog') return { log: async () => undefined };
                if (request === '../model/course-video-progress') return {};
                if (request === '../model/problem') return { __esModule: true, default: { assertProblemAclDomain() {} } };
                if (request === '../model/storage') return { __esModule: true, default: storageStub };
                if (request === '../model/training') {
                    return {
                        get: async () => ({
                            docId: tid,
                            kind: 'course',
                            dag: [
                                {
                                    _id: 1,
                                    videos: [
                                        {
                                            id: videoId,
                                            ext: 'mp4',
                                            size: videoSize,
                                            confirmed: true,
                                            contentRevision: 1,
                                        },
                                    ],
                                },
                            ],
                        }),
                    };
                }
                if (request === '../model/user') return { __esModule: true, default: {} };
                if (request === '../model/builtin') return { PERM: { PERM_EDIT_COURSE: 1n }, PRIV: { PRIV_USER_PROFILE: 1 } };
                if (request === '../service/student-directory') return { studentDirectory: () => ({}) };
                if (request === '../lib/course-access') {
                    return {
                        canManageCourse: () => true,
                        courseAccessibleTo: async () => true,
                        courseUserGroupIds: async () => new Set(),
                        isCourseHidden: () => false,
                    };
                }
                if (request === '../error') {
                    return new Proxy({}, { get: () => class extends Error {} });
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let CourseVideoPlayHandler: typeof import('../src/handler/course-video').CourseVideoPlayHandler;
        let COURSE_VIDEO_OPEN_RANGE_MAX_BYTES: number;
        try {
            delete require.cache[videoHandlerPath];
            ({ CourseVideoPlayHandler, COURSE_VIDEO_OPEN_RANGE_MAX_BYTES } = require(videoHandlerPath));
        } finally {
            Module._load = originalLoad;
            delete require.cache[videoHandlerPath];
        }

        const makePlayHandler = (res: EventEmitter & Record<string, any>, req: EventEmitter & Record<string, any>, range = 'bytes=0-') => {
            const h = new (CourseVideoPlayHandler as any)();
            h.domain = { _id: 'system' };
            h.user = { _id: 2 };
            h.request = { headers: { range } };
            h.context = { res, req };
            h.response = {
                status: 200,
                type: '',
                body: {},
                headers: {} as Record<string, string>,
                addHeader(k: string, v: string) {
                    this.headers[k] = v;
                },
            };
            return h;
        };

        // Healthy GET where Node IncomingMessage auto-destroyed empty request body (req.destroyed === true, req.aborted === false)
        const healthyRes = Object.assign(new EventEmitter(), { destroyed: false, closed: false, writableEnded: false, writableFinished: false });
        const healthyReq = Object.assign(new EventEmitter(), { destroyed: true, aborted: false });
        const healthy = makePlayHandler(healthyRes, healthyReq);
        await healthy.get('system', tid, videoId);
        expect(healthy.response.status).to.equal(206);
        expect(healthy.response.headers['Content-Range']).to.equal(`bytes 0-${COURSE_VIDEO_OPEN_RANGE_MAX_BYTES - 1}/${videoSize}`);
        expect(healthy.response.headers['Content-Length']).to.equal(String(COURSE_VIDEO_OPEN_RANGE_MAX_BYTES));
        expect(rangeCalls[0]).to.deep.include({ start: 0, end: COURSE_VIDEO_OPEN_RANGE_MAX_BYTES - 1 });
        expect(videoStreams[0].destroyed).to.equal(false);
        expect(healthy.response.body).to.equal(videoStreams[0]);

        // Early close destroys upstream video stream
        healthyRes.emit('close');
        expect(videoStreams[0].destroyed).to.equal(true);

        // Already-closed response destroys upstream video stream and clears response.body to null (not leftover {})
        const closedRes = Object.assign(new EventEmitter(), { destroyed: false, closed: true, writableEnded: false, writableFinished: false });
        const closedReq = Object.assign(new EventEmitter(), { destroyed: true, aborted: false });
        const aborted = makePlayHandler(closedRes, closedReq);
        await aborted.get('system', tid, videoId);
        expect(videoStreams[1].destroyed).to.equal(true);
        expect(aborted.response.body).to.equal(null);
    });
});
