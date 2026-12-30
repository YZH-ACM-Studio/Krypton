import { expect } from 'chai';
import { describe, it } from 'node:test';
import { FileLimitExceededError } from '../src/error';
import {
    assertCourseFileRoom,
    chapterFileStoragePath,
    courseFileUsage,
    isPptxFilename,
    reconcileChapterFiles,
    removedChapterFilePaths,
} from '../src/lib/course-chapter-file';
import type { FileInfo } from '@hydrooj/common/types';
import type { TrainingNode } from '../src/interface';

function file(name: string, size: number): FileInfo {
    return { _id: name, name, size, etag: 'etag', lastModified: new Date('2026-10-18T00:00:00.000Z') };
}

function chapter(id: number, files?: FileInfo[]): TrainingNode {
    return {
        _id: id,
        title: `第 ${id} 章`,
        requireNids: [],
        pids: [],
        ...(files ? { files } : {}),
    };
}

describe('course chapter files', () => {
    it('previews only pptx names', () => {
        expect(isPptxFilename('第一章.PPTX')).to.equal(true);
        expect(isPptxFilename('旧课件.ppt')).to.equal(false);
        expect(isPptxFilename('notes.pdf')).to.equal(false);
    });

    it('counts course files and chapter files together', () => {
        const usage = courseFileUsage(
            [file('总课件.pptx', 10)],
            [chapter(2, [file('概述.pptx', 20)]), chapter(3, [file('表达式.pdf', 30)])],
        );
        expect(usage).to.deep.equal({ count: 3, size: 60 });
    });

    it('rejects a file that would pass the shared count or size limit', () => {
        const limits = { count: 2, size: 100 };
        const files = [file('总课件.pptx', 40)];
        const dag = [chapter(2, [file('概述.pptx', 40)])];
        expect(() => assertCourseFileRoom(files, dag, { size: 10, replacing: false, replacedSize: 0 }, limits))
            .to.throw(FileLimitExceededError);
        expect(() => assertCourseFileRoom(files, dag, { size: 30, replacing: true, replacedSize: 40 }, limits))
            .to.not.throw();
        expect(() => assertCourseFileRoom(files, dag, { size: 60, replacing: true, replacedSize: 40 }, limits))
            .to.throw(FileLimitExceededError);
    });

    it('keeps stored chapter files across a chapter save and drops them when the chapter is removed', () => {
        const previous = [chapter(2, [file('概述.pptx', 20)]), chapter(3, [file('表达式.pptx', 30)])];
        const kept = reconcileChapterFiles([chapter(2), chapter(4)], previous);
        expect(kept.find((node) => node._id === 2)?.files?.map((item) => item.name)).to.deep.equal(['概述.pptx']);
        expect(kept.find((node) => node._id === 4)?.files).to.equal(undefined);
        expect(removedChapterFilePaths('system', 'course', previous, kept)).to.deep.equal([
            chapterFileStoragePath('system', 'course', 3, '表达式.pptx'),
        ]);
    });
});

describe('CourseChapterFilesHandler & CourseFilesHandler concurrency CAS (#37:T07-C-02)', () => {
    it('preserves concurrent chapter/course file uploads, rolls back uploaded blobs on DB failure, and refuses deleted courses', async () => {
        const Module = require('module');
        const { ObjectId } = require('mongodb');
        const host = global as unknown as { Hydro?: Record<string, unknown> };
        host.Hydro ||= {
            version: { node: process.version, hydrooj: 'test' },
            model: {},
            script: {},
            module: new Proxy({}, { get(target: Record<string, unknown>, key: string) { target[key] ||= {}; return target[key]; } }),
            ui: {},
            error: {},
            locales: {},
        };
        const { TrainingNotFoundError } = require('../src/error');
        const { PERM, PRIV } = require('../src/model/builtin');

        const domainId = 'system';
        const courseId = new ObjectId('66b800000000000000000f01');
        let storedCourse: Record<string, unknown> | null = null;
        let forceUpdateError: Error | null = null;
        let deleteCourseBeforeUpdate = false;
        const putCalls: string[] = [];
        const delCalls: string[][] = [];
        const blobs = new Map<string, { size: number; lastModified: Date; etag: string }>();
        let uploadGate: { promise: Promise<void>; release: () => void } | null = null;
        let waitTarget: string | null = null;

        function resetCourse() {
            storedCourse = {
                _id: courseId,
                docId: courseId,
                domainId,
                docType: 40,
                kind: 'course',
                title: '并发测试课',
                owner: 21,
                maintainer: [],
                files: [],
                dag: [
                    { _id: 1, title: '第一章', requireNids: [], pids: [] },
                    { _id: 2, title: '第二章', requireNids: [], pids: [] },
                ],
            };
            forceUpdateError = null;
            deleteCourseBeforeUpdate = false;
            putCalls.length = 0;
            delCalls.length = 0;
            blobs.clear();
            uploadGate = null;
            waitTarget = null;
        }

        const storageStub = {
            async put(target: string) {
                putCalls.push(target);
                blobs.set(target, { size: 128, lastModified: new Date('2026-10-18T00:00:00Z'), etag: `etag-${target}` });
                if (waitTarget && target === waitTarget && uploadGate) {
                    await uploadGate.promise;
                }
            },
            async getMeta(target: string) {
                return blobs.get(target) ?? null;
            },
            async del(paths: string[] | string) {
                const list = Array.isArray(paths) ? paths : [paths];
                delCalls.push(list);
                for (const p of list) blobs.delete(p);
            },
        };

        const collStub = {
            async findOne(filter: Record<string, unknown>) {
                if (!storedCourse) return null;
                if (filter.docId && String(filter.docId) !== String(storedCourse.docId)) return null;
                return storedCourse;
            },
            async updateOne(filter: Record<string, unknown>, update: { $set?: Record<string, unknown> }, options?: { upsert?: boolean }) {
                if (deleteCourseBeforeUpdate) {
                    storedCourse = null;
                    return { matchedCount: 0, modifiedCount: 0 };
                }
                if (forceUpdateError) throw forceUpdateError;
                if (!storedCourse) {
                    if (options?.upsert) {
                        storedCourse = { ...update.$set };
                        return { matchedCount: 1, modifiedCount: 1 };
                    }
                    return { matchedCount: 0, modifiedCount: 0 };
                }
                if ('dag' in filter && JSON.stringify(filter.dag) !== JSON.stringify(storedCourse.dag)) {
                    return { matchedCount: 0, modifiedCount: 0 };
                }
                if ('files' in filter && JSON.stringify(filter.files) !== JSON.stringify(storedCourse.files)) {
                    return { matchedCount: 0, modifiedCount: 0 };
                }
                storedCourse = { ...storedCourse, ...(update.$set ?? {}) };
                return { matchedCount: 1, modifiedCount: 1 };
            },
        };

        const trainingStub = {
            async get(reqDomain: string, tid: InstanceType<typeof ObjectId>) {
                if (!storedCourse || reqDomain !== domainId || String(tid) !== String(courseId)) {
                    throw new TrainingNotFoundError(reqDomain, tid);
                }
                return structuredClone(storedCourse);
            },
            async edit(reqDomain: string, tid: InstanceType<typeof ObjectId>, $set: Record<string, unknown>) {
                if (forceUpdateError) throw forceUpdateError;
                if (!storedCourse || reqDomain !== domainId || String(tid) !== String(courseId)) {
                    // Legacy non-CAS training.edit behaved like upsert: true
                    storedCourse = { domainId: reqDomain, docId: tid, ...$set };
                    return;
                }
                storedCourse = { ...storedCourse, ...$set };
            },
            getPids: () => [],
        };

        const systemStub = {
            get(key: string) {
                if (key === 'limit.contest_files') return 20;
                if (key === 'limit.contest_files_size') return 10_000_000;
                return undefined;
            },
        };

        const busPath = require.resolve('../src/service/bus.ts');
        const dbPath = require.resolve('../src/service/db.ts');
        const docPath = require.resolve('../src/model/document.ts');
        const storagePath = require.resolve('../src/model/storage.ts');
        const trainingPath = require.resolve('../src/model/training.ts');
        const systemPath = require.resolve('../src/model/system.ts');
        const oplogPath = require.resolve('../src/model/oplog.ts');
        const chapterFileHandlerPath = require.resolve('../src/handler/course-chapter-file.ts');
        const courseVideoHandlerPath = require.resolve('../src/handler/course-video.ts');
        const courseHandlerPath = require.resolve('../src/handler/course.ts');

        const beforeCacheKeys = new Set(Object.keys(require.cache));
        const cachedSnapshots = new Map<string, NodeModule | undefined>();
        for (const p of [chapterFileHandlerPath, courseVideoHandlerPath, courseHandlerPath, busPath, dbPath, docPath, storagePath, trainingPath, systemPath, oplogPath]) {
            cachedSnapshots.set(p, require.cache[p]);
            delete require.cache[p];
        }

        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === '@hydrooj/krypton-collect' || request === '@hydrooj/krypton-collect/src/course-query') {
                return { listByCourse: async () => [], existsByCourse: async () => false, existsRequiringCourseExam: async () => false };
            }
            if (typeof request === 'string') {
                try {
                    const resolved = Module._resolveFilename(request, parent, isMain);
                    if (resolved === busPath) return { parallel: async () => undefined, emit: () => undefined, on: () => () => undefined, once: () => () => undefined, parallelAllSettled: async () => undefined };
                    if (resolved === dbPath) return { collection: () => ({ ...collStub, find: () => ({ project: () => ({ sort: () => ({ toArray: async () => [] }) }) }) }) };
                    if (resolved === docPath) return { TYPE_TRAINING: 40, coll: collStub };
                    if (resolved === storagePath) return { __esModule: true, default: storageStub, encodeRFC5987ValueChars: (s: string) => s };
                    if (resolved === trainingPath) return trainingStub;
                    if (resolved === systemPath) return { __esModule: true, default: systemStub };
                    if (resolved === oplogPath) return { log: async () => undefined };
                } catch {
                    // ignore
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            const chapterFileMod = require(chapterFileHandlerPath) as { apply: (ctx: unknown) => Promise<void> | void };
            const courseMod = require(courseHandlerPath) as { apply: (ctx: unknown) => Promise<void> | void };
            const routeMap: Record<string, new (ctx: unknown, hctx: unknown) => any> = {};
            void chapterFileMod.apply({ Route: (name: string, _path: string, ctor: any) => { routeMap[name] = ctor; } });
            void courseMod.apply({ Route: (name: string, _path: string, ctor: any) => { routeMap[name] = ctor; } });

            const actor = {
                _id: 21,
                _problemAclLoaded: true,
                _problemAclDomainId: domainId,
                _pidNamespaceAclLoaded: true,
                _pidNamespaceAclDomainId: domainId,
                hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_EDIT_COURSE),
                hasPriv: (p: number) => p === PRIV.PRIV_USER_PROFILE,
                own: (doc: { owner?: number }) => doc?.owner === 21,
            };

            function makeHandler(Ctor: new (ctx: unknown, hctx: unknown) => any, filename: string) {
                const instance = new Ctor({ session: {}, holdFiles: [], HydroContext: { args: {}, request: { body: {}, headers: {}, files: { file: { filepath: '/tmp/a', size: 128 } } }, response: { body: {} }, UiContext: {} } }, { parallel: async () => undefined });
                instance.user = actor;
                instance.domain = { _id: domainId };
                instance.request = { body: {}, headers: {}, json: true, files: { file: { filepath: `/tmp/${filename}`, size: 128 } } };
                instance.response = { body: {} };
                return instance;
            }

            // 1. Concurrent ch1 & ch2 uploads must both survive in storedCourse.dag
            resetCourse();
            let releaseGate!: () => void;
            uploadGate = {
                promise: new Promise<void>((resolve) => {
                    releaseGate = resolve;
                }),
                release: releaseGate,
            };
            waitTarget = chapterFileStoragePath(domainId, courseId.toHexString(), 1, 'ch1.pptx');
            const h1 = makeHandler(routeMap.course_chapter_files, 'ch1.pptx');
            await h1.prepare(domainId, courseId, 1);
            const h2 = makeHandler(routeMap.course_chapter_files, 'ch2.pptx');
            await h2.prepare(domainId, courseId, 2);

            const p1 = h1.postUploadFile(domainId, courseId, 1, 'ch1.pptx');
            while (!putCalls.includes(waitTarget)) {
                await new Promise((r) => setTimeout(r, 1));
            }
            const p2 = h2.postUploadFile(domainId, courseId, 2, 'ch2.pptx');
            uploadGate.release();
            await Promise.all([p1, p2]);

            const finalDag = (storedCourse as unknown as { dag: TrainingNode[] }).dag;
            expect(finalDag[0]?.files?.map((f) => f.name)).to.deep.equal(['ch1.pptx']);
            expect(finalDag[1]?.files?.map((f) => f.name)).to.deep.equal(['ch2.pptx']);

            // 2. DB failure after storage.put rolls back newly uploaded blob
            resetCourse();
            forceUpdateError = new Error('mongo write down');
            const hFail = makeHandler(routeMap.course_chapter_files, 'rollback.pptx');
            await hFail.prepare(domainId, courseId, 1);
            let caughtFail: unknown = null;
            try {
                await hFail.postUploadFile(domainId, courseId, 1, 'rollback.pptx');
            } catch (err) {
                caughtFail = err;
            }
            expect(caughtFail).to.be.instanceOf(Error);
            expect(blobs.has(chapterFileStoragePath(domainId, courseId.toHexString(), 1, 'rollback.pptx'))).to.equal(false);

            // 3. Deleted course mid-upload throws TrainingNotFoundError and deletes orphan blob
            resetCourse();
            const hDeleted = makeHandler(routeMap.course_chapter_files, 'ghost.pptx');
            await hDeleted.prepare(domainId, courseId, 1);
            deleteCourseBeforeUpdate = true;
            let caughtMissing: unknown = null;
            try {
                await hDeleted.postUploadFile(domainId, courseId, 1, 'ghost.pptx');
            } catch (err) {
                caughtMissing = err;
            }
            expect(caughtMissing).to.be.instanceOf(TrainingNotFoundError);
            expect(storedCourse).to.equal(null);
            expect(blobs.has(chapterFileStoragePath(domainId, courseId.toHexString(), 1, 'ghost.pptx'))).to.equal(false);

            // 4. Concurrent CourseFilesHandler course-level uploads both survive
            resetCourse();
            let releaseCourseGate!: () => void;
            uploadGate = {
                promise: new Promise<void>((resolve) => {
                    releaseCourseGate = resolve;
                }),
                release: releaseCourseGate,
            };
            waitTarget = `course/${domainId}/${courseId.toHexString()}/file1.pdf`;
            const cf1 = makeHandler(routeMap.course_files, 'file1.pdf');
            await cf1.prepare(domainId, courseId);
            const cf2 = makeHandler(routeMap.course_files, 'file2.pdf');
            await cf2.prepare(domainId, courseId);
            const cp1 = cf1.postUploadFile(domainId, courseId, 'file1.pdf');
            while (!putCalls.includes(waitTarget)) {
                await new Promise((r) => setTimeout(r, 1));
            }
            const cp2 = cf2.postUploadFile(domainId, courseId, 'file2.pdf');
            uploadGate.release();
            await Promise.all([cp1, cp2]);
            expect(((storedCourse as unknown as { files: FileInfo[] }).files || []).map((f) => f.name)).to.have.members(['file1.pdf', 'file2.pdf']);

            // 5. Failed replacement on existing chapter/course filename never deletes the live storage object (P49-11)
            resetCourse();
            const existingChapterTarget = chapterFileStoragePath(domainId, courseId.toHexString(), 1, 'slides.pptx');
            const existingCourseTarget = `course/${domainId}/${courseId.toHexString()}/syllabus.pdf`;
            (storedCourse as any).dag[0].files = [
                { _id: 'slides.pptx', name: 'slides.pptx', size: 128, etag: 'etag-old', lastModified: new Date('2026-10-18T00:00:00Z') },
            ];
            (storedCourse as any).files = [
                { _id: 'syllabus.pdf', name: 'syllabus.pdf', size: 128, etag: 'etag-old', lastModified: new Date('2026-10-18T00:00:00Z') },
            ];
            blobs.set(existingChapterTarget, { size: 128, lastModified: new Date('2026-10-18T00:00:00Z'), etag: 'etag-old' });
            blobs.set(existingCourseTarget, { size: 128, lastModified: new Date('2026-10-18T00:00:00Z'), etag: 'etag-old' });
            forceUpdateError = new Error('mongo write down');

            const hReplaceFail = makeHandler(routeMap.course_chapter_files, 'slides.pptx');
            await hReplaceFail.prepare(domainId, courseId, 1);
            let replaceErr: unknown = null;
            try {
                await hReplaceFail.postUploadFile(domainId, courseId, 1, 'slides.pptx');
            } catch (err) {
                replaceErr = err;
            }
            expect(replaceErr).to.be.instanceOf(Error);
            expect(blobs.has(existingChapterTarget), 'chapter replacement failure must preserve existing blob').to.equal(true);
            expect(delCalls, 'chapter replacement failure must not call storage.del on shared target').to.deep.equal([]);

            const cfReplaceFail = makeHandler(routeMap.course_files, 'syllabus.pdf');
            await cfReplaceFail.prepare(domainId, courseId);
            let courseReplaceErr: unknown = null;
            try {
                await cfReplaceFail.postUploadFile(domainId, courseId, 'syllabus.pdf');
            } catch (err) {
                courseReplaceErr = err;
            }
            expect(courseReplaceErr).to.be.instanceOf(Error);
            expect(blobs.has(existingCourseTarget), 'course replacement failure must preserve existing blob').to.equal(true);
            expect(delCalls, 'course replacement failure must not call storage.del on shared target').to.deep.equal([]);

            // 6. Concurrent same-filename uploads serialize under the mutation boundary; failing second upload cannot wipe first committed blob (P49-11)
            resetCourse();
            let releaseSameNameGate!: () => void;
            uploadGate = {
                promise: new Promise<void>((resolve) => {
                    releaseSameNameGate = resolve;
                }),
                release: releaseSameNameGate,
            };
            const sameTarget = chapterFileStoragePath(domainId, courseId.toHexString(), 1, 'notes.pptx');
            waitTarget = sameTarget;
            const c1 = makeHandler(routeMap.course_chapter_files, 'notes.pptx');
            await c1.prepare(domainId, courseId, 1);
            const c2 = makeHandler(routeMap.course_chapter_files, 'notes.pptx');
            await c2.prepare(domainId, courseId, 1);

            const pFirst = c1.postUploadFile(domainId, courseId, 1, 'notes.pptx');
            while (!putCalls.includes(sameTarget)) {
                await new Promise((r) => setTimeout(r, 1));
            }
            const pSecond = c2.postUploadFile(domainId, courseId, 1, 'notes.pptx');
            await new Promise((r) => setTimeout(r, 20));
            expect(putCalls, 'second same-filename upload must wait for mutex before storage.put').to.have.lengthOf(1);

            uploadGate.release();
            await pFirst;
            forceUpdateError = new Error('second upload DB error');
            let secondErr: unknown = null;
            try {
                await pSecond;
            } catch (err) {
                secondErr = err;
            }
            expect(secondErr).to.be.instanceOf(Error);
            expect(blobs.has(sameTarget), 'second failed upload must not delete first committed blob').to.equal(true);
            expect(delCalls).to.deep.equal([]);
        } finally {
            Module._load = originalLoad;
            for (const key of Object.keys(require.cache)) {
                if (!beforeCacheKeys.has(key)) delete require.cache[key];
            }
            for (const [p, snap] of cachedSnapshots) {
                if (snap) require.cache[p] = snap;
                else delete require.cache[p];
            }
        }
    });
});
