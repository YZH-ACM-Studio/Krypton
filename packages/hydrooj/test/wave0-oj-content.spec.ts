import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, PERM, PRIV, STATUS } from '@hydrooj/common';
import {
    DocumentNotFoundError,
    DiscussionNotFoundError,
    NotFoundError,
    PermissionError,
    SolutionNotFoundError,
    ValidationError,
} from '../src/error';

const hydroGlobal = global as unknown as {
    Hydro?: { model?: Record<string, unknown>; ui?: Record<string, unknown>; module?: Record<string, unknown> };
    app?: Record<string, unknown>;
};
hydroGlobal.Hydro ||= {};
hydroGlobal.Hydro.model ||= {};
hydroGlobal.Hydro.ui ||= {};
hydroGlobal.Hydro.module ||= { hash: {} };
hydroGlobal.app ||= {
    on() {},
    parallel: async () => {},
    get: () => ({ collection: () => ({}) }),
};

const root = resolve(__dirname, '..');

function withStubbedModules<T>(
    stubs: Record<string, unknown>,
    fn: () => Promise<T> | T,
): Promise<T> | T {
    const prev = new Map<string, NodeModule | undefined>();
    const loadKeys: string[] = [];
    for (const [id, exports] of Object.entries(stubs)) {
        const resolved = require.resolve(id, { paths: [resolve(root, 'src/handler'), resolve(root, 'src/model'), resolve(root, 'src/lib')] });
        prev.set(resolved, require.cache[resolved]);
        loadKeys.push(resolved);
        if (exports === undefined) {
            delete require.cache[resolved];
        } else {
            require.cache[resolved] = {
                id: resolved,
                filename: resolved,
                loaded: true,
                exports,
            } as NodeModule;
        }
    }
    const restore = () => {
        for (const resolved of loadKeys) {
            const old = prev.get(resolved);
            if (old) require.cache[resolved] = old;
            else delete require.cache[resolved];
        }
    };
    try {
        const result = fn();
        if (result && typeof (result as Promise<T>).then === 'function') {
            return (result as Promise<T>).finally(restore);
        }
        restore();
        return result;
    } catch (err) {
        restore();
        throw err;
    }
}

describe('Wave 0 OJ content & isolation fixes', () => {
    describe('1. paper.ts route tid authority & ExamModeHomeHandler null dates', () => {
        it('enforces request.params.tid as authoritative and rejects query/body tid mismatch', async () => {
            const tidA = new ObjectId('65000000000000000000000a');
            const tidB = new ObjectId('65000000000000000000000b');
            const paperSrc = readFileSync(resolve(root, 'src/handler/paper.ts'), 'utf8');
            assert.ok(paperSrc.includes('export function resolveAuthoritativeRouteTid'));
            // Verify every exam-mode/paper handler calls resolveAuthoritativeRouteTid
            for (const marker of [
                'class PaperBaseHandler',
                'class ExamModeEntryHandler',
                'class ExamModeProblemListHandler',
                'class ExamModeAnnouncementsHandler',
                'class ExamModeProblemDetailHandler',
                'class ExamModeScoreboardHandler',
                'class ExamModePrintHandler',
                'class ExamModeProblemSubmitHandler',
                'class ExamModeRecordListHandler',
                'class ExamModeRecordDetailHandler',
                'class ExamModeDiscussionListHandler',
                'class ExamModeDiscussionCreateHandler',
                'class ExamModeDiscussionDetailHandler',
            ]) {
                const start = paperSrc.indexOf(marker);
                assert.ok(start >= 0, `${marker} must exist`);
                const nextClass = paperSrc.indexOf('\nclass ', start + marker.length);
                const slice = nextClass > start ? paperSrc.slice(start, nextClass) : paperSrc.slice(start);
                assert.ok(slice.includes('resolveAuthoritativeRouteTid'), `${marker} must validate route tid`);
            }

            // Exercise ExamModeHomeHandler.get with unscheduled draft (missing beginAt/endAt) and resolveAuthoritativeRouteTid
            const routes: Record<string, any> = {};
            const contestRows: any[] = [
                {
                    _id: tidA,
                    docId: tidA,
                    title: 'Unscheduled Draft',
                    rule: 'exam',
                    vigilEnabled: true,
                    pids: [1],
                },
                {
                    _id: tidB,
                    docId: tidB,
                    title: 'Active Exam',
                    rule: 'exam',
                    vigilEnabled: true,
                    beginAt: new Date(Date.now() - 60_000),
                    endAt: new Date(Date.now() + 60_000),
                    pids: [2],
                },
            ];
            class FakeHandler {
                domain = { _id: 'system' };
                user = {
                    _id: 2,
                    uname: 'admin',
                    hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM || p === PRIV.PRIV_USER_PROFILE,
                    hasPerm: () => true,
                    own: () => true,
                };

                request: any = { params: {}, query: {}, body: {}, method: 'get' };
                args: any = {};
                response: any = { body: {} };
                checkPriv() {}

                checkPerm() {}

                url(name: string, args: any) { return `/${name}/${args?.tid ?? ''}`; }
            }
            const decorators = require('@hydrooj/framework/decorators');
            const validator = require('@hydrooj/framework/validator');
            await withStubbedModules(
                {
                    hydrooj: {
                        localizeErrorParameter: (e: any) => e,
                        localizedErrorText: (s: TemplateStringsArray) => s.join(''),
                        Context: class {},
                        Handler: FakeHandler,
                        getProblemConfigErrorText: () => '',
                        NotFoundError,
                        OplogModel: { log: async () => {} },
                        PaperDraftModel: { getDraftsForUser: async () => [] },
                        param: decorators.param,
                        parseProblemConfigObject: () => ({}),
                        parseStructuredRegionSubmission: () => ({}),
                        PERM,
                        PermissionError,
                        PRIV,
                        problemFingerprint: () => 'fp',
                        ProblemModel: { get: async () => null },
                        questionKindMap: {},
                        route: decorators.route,
                        Types: validator.Types,
                        UserModel: { getListForRender: async () => ({}) },
                        validateCompiledStructuredConfig: () => {},
                        validateStructuredCodeJudgeConfig: () => {},
                        ValidationError,
                    },
                    '../service/server': {
                        Handler: FakeHandler,
                        ConnectionHandler: FakeHandler,
                        param: decorators.param,
                        route: decorators.route,
                        subscribe: () => () => {},
                        Types: validator.Types,
                    },
                    '../model/contest': {
                        getMulti: () => ({ sort: () => ({ limit: () => ({ toArray: async () => contestRows }) }) }),
                        get: async () => null,
                        getStatus: async () => null,
                    },
                    '../service/student-directory': {
                        studentDirectory: () => ({ findStudentByUserId: async () => null }),
                    },
                    './contest': {
                        bindContestWorkspacePaperBridge: () => {},
                        ContestDetailBaseHandler: FakeHandler,
                        ContestFileDownloadHandler: FakeHandler,
                        ContestPrintHandler: FakeHandler,
                        ContestProblemListHandler: FakeHandler,
                        ContestScoreboardHandler: FakeHandler,
                        hideAssignRestrictedContest: async () => {},
                    },
                    './discussion': { DiscussionDetailHandler: FakeHandler },
                    './problem': { ProblemDetailHandler: FakeHandler, ProblemSubmitHandler: FakeHandler },
                    './record': { RecordDetailHandler: FakeHandler, RecordListHandler: FakeHandler },
                    '../handler/paper': undefined,
                },
                async () => {
                    const paperMod = require('../src/handler/paper');
                    await paperMod.apply({
                        Route: (name: string, _p: string, Cls: any) => { routes[name] = Cls; },
                        Connection: () => {},
                        inject: async (_deps: any, cb: any) => cb({ Route: (name: string, _p: string, Cls: any) => { routes[name] = Cls; } }),
                    });

                    // 1a. resolveAuthoritativeRouteTid tests
                    const h = new FakeHandler();
                    h.request = { params: { tid: tidA.toHexString() }, query: {}, body: {} };
                    h.args = { tid: tidA };
                    assert.equal(paperMod.resolveAuthoritativeRouteTid(h, tidA).toHexString(), tidA.toHexString());

                    // Matching query tid allowed
                    h.request = { params: { tid: tidA.toHexString() }, query: { tid: tidA.toHexString() }, body: {} };
                    assert.equal(paperMod.resolveAuthoritativeRouteTid(h, tidA).toHexString(), tidA.toHexString());

                    // Mismatched query tid rejected (?tid=<B>)
                    h.request = { params: { tid: tidA.toHexString() }, query: { tid: tidB.toHexString() }, body: {} };
                    h.args = { tid: tidB };
                    assert.throws(() => paperMod.resolveAuthoritativeRouteTid(h, tidB), ValidationError);

                    // Mismatched body tid rejected
                    h.request = { params: { tid: tidA.toHexString() }, query: {}, body: { tid: tidB.toHexString() } };
                    h.args = { tid: tidA };
                    assert.throws(() => paperMod.resolveAuthoritativeRouteTid(h, tidA), ValidationError);

                    // Empty query tid rejected
                    h.request = { params: { tid: tidA.toHexString() }, query: { tid: '' }, body: {} };
                    assert.throws(() => paperMod.resolveAuthoritativeRouteTid(h, tidA), ValidationError);

                    // Array query tid rejected
                    h.request = { params: { tid: tidA.toHexString() }, query: { tid: [tidA.toHexString(), tidB.toHexString()] }, body: {} };
                    assert.throws(() => paperMod.resolveAuthoritativeRouteTid(h, tidA), ValidationError);

                    // 1b. PaperBaseHandler._prepare rejects ?tid=<B> before loading contest
                    const PaperLayout = routes.paper_layout;
                    const layout = new PaperLayout();
                    layout.request = { params: { tid: tidA.toHexString() }, query: { tid: tidB.toHexString() }, body: {}, method: 'get' };
                    layout.args = { domainId: 'system', tid: tidB.toHexString() };
                    await assert.rejects(() => layout._prepare(layout.args), ValidationError);

                    // 1c. ExamModeEntryHandler.get rejects ?tid=<B>
                    const ExamModeEntry = routes.exam_mode_entry;
                    const entry = new ExamModeEntry();
                    entry.request = { params: { tid: tidA.toHexString() }, query: { tid: tidB.toHexString() }, body: {}, method: 'get' };
                    entry.args = { domainId: 'system', tid: tidB.toHexString() };
                    await assert.rejects(() => entry.get(entry.args), ValidationError);

                    // 1d. ExamModeHomeHandler.get handles unscheduled draft without 500
                    const ExamModeHome = routes.exam_mode_home;
                    const home = new ExamModeHome();
                    await home.get({ domainId: 'system' });
                    assert.equal(home.response.body.contests.length, 2);
                    assert.equal(home.response.body.contests[0].inWindow, false);
                    assert.equal(home.response.body.contests[1].inWindow, true);
                },
            );
        });
    });

    describe('2. course.ts & lib/course-exam.ts container management and publication checks', () => {
        it('rejects unpublished or unmanaged courseExamContestId in resolveCourseExamForSave', async () => {
            const examId = new ObjectId();
            const otherTeacher = {
                _id: 20,
                own: (doc: { owner?: number }) => doc.owner === 20,
                hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_EDIT_CONTEST_SELF) || perms.includes(PERM.PERM_EDIT_HOMEWORK_SELF),
                hasPriv: () => false,
            };
            const ownerTeacher = {
                _id: 10,
                own: (doc: { owner?: number }) => doc.owner === 10,
                hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_EDIT_CONTEST_SELF) || perms.includes(PERM.PERM_EDIT_HOMEWORK_SELF),
                hasPriv: () => false,
            };
            let currentContest: any = null;
            await withStubbedModules(
                {
                    '../model/contest': {
                        get: async () => currentContest,
                        isClientRequired: () => false,
                    },
                    '../model/document': {
                        TYPE_TRAINING: 40,
                        getMulti: () => ({ toArray: async () => [] }),
                    },
                    '../lib/course-video': {
                        listCourseVideos: (dag: any[]) => dag.flatMap((n) => (n.videos || []).map((v: any) => ({ chapterId: n._id, video: v }))),
                        studentVisibleVideos: (videos: any[]) => videos || [],
                    },
                    '../lib/course-exam': undefined,
                },
                async () => {
                    const { resolveCourseExamForSave } = require('../src/lib/course-exam');
                    const dag = [{ _id: 1, title: 'Ch1', requireNids: [], pids: [], videos: [{ id: 'v1', title: 'V1', status: 'confirmed', durationMs: 1000, contentRevision: 1 }] }];
                    const binding = { contestId: examId, gate: 'all' as const };

                    // Draft configured exam rejected
                    currentContest = {
                        docId: examId,
                        owner: 10,
                        rule: 'exam',
                        pids: [1],
                        setConfig: createDraftConfig('exam'),
                    };
                    await assert.rejects(
                        () => resolveCourseExamForSave({ domainId: 'd', courseId: null, dag, binding, courseGroupIds: [], actor: ownerTeacher }),
                        ValidationError,
                    );

                    // Published exam owned by teacher 10 rejected when teacher 20 tries to bind it
                    currentContest = {
                        docId: examId,
                        owner: 10,
                        rule: 'exam',
                        pids: [1],
                    };
                    await assert.rejects(
                        () => resolveCourseExamForSave({ domainId: 'd', courseId: null, dag, binding, courseGroupIds: [], actor: otherTeacher }),
                        PermissionError,
                    );

                    // Same exam allowed when unchanged (previousContestId matches)
                    const kept = await resolveCourseExamForSave({
                        domainId: 'd',
                        courseId: new ObjectId(),
                        dag,
                        binding,
                        courseGroupIds: [],
                        actor: otherTeacher,
                        previousContestId: examId,
                    });
                    assert.equal(kept.contestId.toHexString(), examId.toHexString());

                    // Allowed when owner binds it
                    const bound = await resolveCourseExamForSave({
                        domainId: 'd',
                        courseId: null,
                        dag,
                        binding,
                        courseGroupIds: [],
                        actor: ownerTeacher,
                    });
                    assert.equal(bound.contestId.toHexString(), examId.toHexString());
                },
            );
        });

        it('rejects unmanaged chapters[].problemSetId and chapters[].tids in CourseEditHandler.post', async () => {
            const courseSrc = readFileSync(resolve(root, 'src/handler/course.ts'), 'utf8');
            assert.ok(courseSrc.includes("canManageTeachContainer(actor, 'practice', set)"));
            assert.ok(courseSrc.includes('canManageTeachContainer(actor, contestType, cdoc)'));
            assert.ok(courseSrc.includes('previousContestId: this.tdoc?.courseExam?.contestId ?? null'));
        });
    });

    describe('3. handler/problem.ts & model/solution.ts parentId, tid lock, and formalTitle+unhide guard', () => {
        it('SolutionModel write methods enforce parentId filter and throw SolutionNotFoundError on mismatch', async () => {
            const psid = new ObjectId();
            const psrid = new ObjectId();
            const filters: any[] = [];
            const fakeColl = {
                findOneAndUpdate: async (filter: any) => {
                    filters.push(filter);
                    return filter.parentId === 100 ? { docId: psid, parentId: 100, vote: 1 } : null;
                },
                deleteOne: async (filter: any) => {
                    filters.push(filter);
                    return { deletedCount: filter.parentId === 100 ? 1 : 0 };
                },
            };
            await withStubbedModules(
                {
                    '../service/bus': { on: () => {}, parallel: async () => {} },
                    '../model/document': {
                        TYPE_PROBLEM: 10,
                        TYPE_PROBLEM_SOLUTION: 11,
                        coll: fakeColl,
                        get: async () => ({ docId: psid, parentId: 100, vote: 0 }),
                        getStatus: async () => null,
                        setStatus: async () => null,
                        deleteMultiStatus: async () => ({ deletedCount: 0 }),
                    },
                    '../model/solution': undefined,
                },
                async () => {
                    const SolutionModel = require('../src/model/solution').default;
                    await assert.rejects(() => SolutionModel.get('d', psid, 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.edit('d', psid, 'x', 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.del('d', psid, 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.reply('d', psid, 3, 'r', 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.editReply('d', psid, psrid, 'r', 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.delReply('d', psid, psrid, 200), SolutionNotFoundError);
                    await assert.rejects(() => SolutionModel.vote('d', psid, 3, 1, 200), SolutionNotFoundError);

                    // Matching parentId succeeds and includes parentId in filter
                    const edited = await SolutionModel.edit('d', psid, 'ok', 100);
                    assert.equal(edited.parentId, 100);
                    assert.ok(filters.every((f) => f.parentId === 200 || f.parentId === 100));
                },
            );
        });

        it('ProblemSolutionHandler/RawHandler enforce parentId and contest tid check on all post* methods; ProblemEditHandler blocks formalTitle + hidden:false', () => {
            const problemSrc = readFileSync(resolve(root, 'src/handler/problem.ts'), 'utf8');
            const solStart = problemSrc.indexOf('export class ProblemSolutionHandler');
            const rawStart = problemSrc.indexOf('export class ProblemSolutionRawHandler');
            const statStart = problemSrc.indexOf('export class ProblemStatisticsHandler');
            const solSrc = problemSrc.slice(solStart, rawStart);
            const rawSrc = problemSrc.slice(rawStart, statStart);

            for (const method of [
                'async postSubmit(',
                'async postEditSolution(',
                'async postDeleteSolution(',
                'async postReply(',
                'async postEditReply(',
                'async postDeleteReply(',
                'async postUpvote(',
                'async postDownvote(',
            ]) {
                const idx = solSrc.indexOf(method);
                assert.ok(idx >= 0, `${method} missing`);
                const body = solSrc.slice(idx, idx + 320);
                assert.ok(body.includes('this.assertSolutionPostAllowed()'), `${method} must call assertSolutionPostAllowed()`);
            }
            assert.ok(rawSrc.includes('psdoc.parentId !== this.pdoc.docId'));
            assert.ok(solSrc.includes('!target || target.parentId !== this.pdoc.docId'));

            const editStart = problemSrc.indexOf('export class ProblemEditHandler');
            const editEnd = problemSrc.indexOf('export class ProblemProgrammingTagPreviewHandler');
            const editSrc = problemSrc.slice(editStart, editEnd);
            assert.ok(editSrc.includes('if ($update.title !== undefined)'));
            assert.ok(editSrc.includes("['formalTitle', 'hidden']"));
        });
    });

    describe('4. lib/problem-attachment.ts active/script attachment hardening', () => {
        it('forces attachment, octet-stream, nosniff, and sandbox CSP on script/active types even when noDisposition=true', async () => {
            await withStubbedModules(
                {
                    '../model/storage': {
                        __esModule: true,
                        default: {
                            getMeta: async () => ({ size: 12 }),
                            get: async () => Readable.from(['<svg/>']),
                        },
                        encodeRFC5987ValueChars: (s: string) => s,
                    },
                    '../model/oplog': { log: async () => {} },
                    '../lib/problem-attachment': undefined,
                },
                async () => {
                    const { isActiveScriptAttachment, sendProblemAttachment: send } = require('../src/lib/problem-attachment');
                    for (const filename of ['xss.svg', 'xss.svgz', 'page.html', 'page.htm', 'doc.xhtml', 'feed.xml', 'app.js', 'mod.mjs']) {
                        assert.equal(isActiveScriptAttachment(filename, 'application/octet-stream'), true, filename);
                    }
                    for (const mime of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/xml', 'text/xml', 'text/javascript', 'application/javascript']) {
                        assert.equal(isActiveScriptAttachment('blob.bin', mime), true, mime);
                    }
                    const makeHandler = () => {
                        const headers: Record<string, string> = {};
                        return {
                            context: { res: { once() {}, off() {} }, req: { once() {}, off() {} } },
                            response: {
                                type: '',
                                disposition: undefined as string | undefined,
                                body: null as unknown,
                                addHeader(k: string, v: string) { headers[k] = v; },
                            },
                            headers,
                        };
                    };

                    // Active/script file with noDisposition=true must STILL be forced to attachment + octet-stream + sandbox
                    for (const name of ['diagram.svg', 'payload.html', 'script.js', 'module.mjs', 'data.xml']) {
                        const h = makeHandler();
                        await send(h, `problem/d/1/${name}`, name, true);
                        assert.equal(h.response.type, 'application/octet-stream', name);
                        assert.ok(h.response.disposition?.startsWith('attachment;'), name);
                        assert.equal(h.headers['X-Content-Type-Options'], 'nosniff', name);
                        assert.equal(h.headers['Content-Security-Policy'], 'sandbox', name);
                    }

                    // Safe preview types keep original preview behavior
                    const png = makeHandler();
                    await send(png, 'problem/d/1/a.png', 'a.png', false);
                    assert.equal(png.response.type, 'image/png');
                    assert.equal(png.response.disposition, undefined);
                    assert.equal(png.headers['Content-Security-Policy'], undefined);

                    const pdf = makeHandler();
                    await send(pdf, 'problem/d/1/a.pdf', 'a.pdf', false);
                    assert.equal(pdf.response.type, 'application/pdf');
                    assert.equal(pdf.response.disposition, undefined);

                    const txt = makeHandler();
                    await send(txt, 'problem/d/1/a.txt', 'a.txt', true);
                    assert.equal(txt.response.type, 'text/plain');
                    assert.equal(txt.response.disposition, undefined);
                    assert.equal(txt.headers['Content-Security-Policy'], undefined);
                },
            );
        });
    });

    describe('5 & 6. problem-reference.ts schoolBank & problem-access.ts statementFormat/programmingStatement', () => {
        it('includes schoolBank in STABLE_VIEW_AUTHORIZATION_FIELDS', () => {
            const refSrc = readFileSync(resolve(root, 'src/handler/problem-reference.ts'), 'utf8');
            const line = refSrc.split('\n').find((l) => l.includes('const STABLE_VIEW_AUTHORIZATION_FIELDS')) || '';
            assert.ok(line.includes("'schoolBank'"), 'STABLE_VIEW_AUTHORIZATION_FIELDS must include schoolBank');
        });

        it('includes statementFormat and programmingStatement in PID_NAMESPACE_EDIT_ALL_FIELDS', () => {
            const accessSrc = readFileSync(resolve(root, 'src/model/problem-access.ts'), 'utf8');
            const start = accessSrc.indexOf('const PID_NAMESPACE_EDIT_ALL_FIELDS');
            const end = accessSrc.indexOf(']);', start);
            const block = accessSrc.slice(start, end);
            assert.ok(block.includes("'statementFormat'"));
            assert.ok(block.includes("'programmingStatement'"));
        });
    });

    describe('7. model/problem-set-access.ts per-set PERM_VIEW_TRAINING isolation', () => {
        it('does not leak access to another public set when user owns one set in evaluateMany batch without PERM_VIEW_TRAINING', async () => {
            const ownSetId = new ObjectId();
            const otherPublicSetId = new ObjectId();
            await withStubbedModules(
                {
                    '../service/db': { __esModule: true, default: { collection: () => ({}) } },
                    '../service/bus': { __esModule: true, default: { on: () => {}, parallel: async () => {} } },
                    '../model/document': { TYPE_TRAINING: 40, coll: {} },
                    '../model/problem-set-access': undefined,
                },
                async () => {
                    const { ProblemSetAccessService } = require('../src/model/problem-set-access');
                    const service = new ProblemSetAccessService({
                        entitlements: {
                            createIndex: async () => '',
                            find: () => ({ toArray: async () => [] }) as any,
                            findOne: async () => null,
                            insertOne: async () => ({}) as any,
                            updateOne: async () => ({ modifiedCount: 1 }) as any,
                            deleteMany: async () => ({ deletedCount: 0 }) as any,
                        },
                        courses: {
                            find: () => ({ toArray: async () => [] }) as any,
                        },
                        findStudentGroupIds: async () => new Set(),
                        getEnrollments: async () => new Map(),
                    });

                    const userWithoutViewTraining = {
                        _id: 50,
                        hasPerm: (...perms: bigint[]) => perms.includes(PERM.PERM_EDIT_TRAINING_SELF),
                        hasPriv: () => false,
                        own: (doc: { owner?: number }) => doc.owner === 50,
                    };
                    const ownSet: any = { docId: ownSetId, kind: 'problem_set', owner: 50, dag: [] };
                    const otherPublicSet: any = { docId: otherPublicSetId, kind: 'problem_set', owner: 99, audience: { public: true, groupIds: [] }, dag: [] };

                    const batch = await service.evaluateMany('system', userWithoutViewTraining, [ownSet, otherPublicSet]);
                    assert.equal(batch.get(String(ownSetId))?.accessible, true);
                    assert.equal(batch.get(String(ownSetId))?.discoverable, true);
                    assert.equal(batch.get(String(otherPublicSetId))?.accessible, false);
                    assert.equal(batch.get(String(otherPublicSetId))?.discoverable, false);
                    assert.deepEqual(batch.get(String(otherPublicSetId))?.sources, []);

                    // Matches individual evaluate()
                    const singleOther = await service.evaluate('system', userWithoutViewTraining, otherPublicSet);
                    assert.deepEqual(batch.get(String(otherPublicSetId)), singleOther);
                },
            );
        });
    });

    describe('8. handler/contest.ts postClarification parent check & csv/html/ghost objective masking', () => {
        it('validates tcdoc.parentId.equals(tid) and masks objective verdicts across csv/html/ghost views', () => {
            const contestSrc = readFileSync(resolve(root, 'src/handler/contest.ts'), 'utf8');
            const clarStart = contestSrc.indexOf('async postClarification(_domainId: string, tid: ObjectId, content: string, did: ObjectId');
            const clarBody = contestSrc.slice(clarStart, clarStart + 600);
            assert.ok(clarBody.includes('tcdoc.parentId'));
            assert.ok(clarBody.includes('.equals(tid)'));
            assert.ok(clarBody.includes('NotFoundError'));

            // Verify ghost, html, and csv views all apply concealHomeworkObjectiveFromStudent
            const ghostStart = contestSrc.indexOf("scoreboard.addView(\n            'ghost'");
            const htmlStart = contestSrc.indexOf("scoreboard.addView(\n            'html'");
            const csvStart = contestSrc.indexOf("scoreboard.addView(\n            'csv'");
            assert.ok(ghostStart > 0 && htmlStart > ghostStart && csvStart > htmlStart);
            const ghostSrc = contestSrc.slice(ghostStart, htmlStart);
            const htmlSrc = contestSrc.slice(htmlStart, csvStart);
            const csvSrc = contestSrc.slice(csvStart);
            assert.ok(ghostSrc.includes('concealHomeworkObjectiveFromStudent'));
            assert.ok(ghostSrc.includes('homeworkKindRevealsVerdict'));
            assert.ok(htmlSrc.includes('concealHomeworkObjectiveFromStudent'));
            assert.ok(htmlSrc.includes('maskHomeworkObjectiveScoreboard'));
            assert.ok(csvSrc.includes('concealHomeworkObjectiveFromStudent'));
            assert.ok(csvSrc.includes('maskHomeworkObjectiveScoreboard'));
        });
    });

    describe('9. handler/discussion.ts & model/discussion.ts tail-reply parent, reaction target/payload, contest vnode hidden', () => {
        it('rejects cross-discussion drrid in _prepare, restricts postReaction target and payload, and preserves contest hidden in resolveVnode', async () => {
            const didA = new ObjectId();
            const didB = new ObjectId();
            const dridOfB = new ObjectId();
            const drridOfB = new ObjectId();

            const modelSrc = readFileSync(resolve(root, 'src/model/discussion.ts'), 'utf8');
            const contestVnodeStart = modelSrc.indexOf('if (type === document.TYPE_CONTEST)');
            const contestVnodeEnd = modelSrc.indexOf('const ndoc = prefetched?.nodes', contestVnodeStart);
            const contestVnodeSrc = modelSrc.slice(contestVnodeStart, contestVnodeEnd);
            assert.ok(contestVnodeSrc.includes('hidden: Boolean(tdoc.hidden)'));
            assert.ok(!contestVnodeSrc.includes('hidden: false'));

            const handlerSrc = readFileSync(resolve(root, 'src/handler/discussion.ts'), 'utf8');
            const drridStart = handlerSrc.indexOf('if (drrid)');
            const drridEnd = handlerSrc.indexOf('} else if (drid)', drridStart);
            assert.ok(handlerSrc.slice(drridStart, drridEnd).includes('this.drdoc.parentId.equals(this.ddoc._id)'));

            // Functional test of DiscussionHandler._prepare and DiscussionDetailHandler.postReaction
            class FakeHandler {
                domain = { _id: 'system' };
                user = {
                    _id: 7,
                    uname: 'u7',
                    hasPerm: () => true,
                    hasPriv: () => true,
                    own: () => false,
                };

                request: any = { ip: '127.0.0.1', path: '/discuss/a' };
                response: any = { body: {} };
                checkPerm() {}

                checkPriv() {}

                back() {}
            }
            const decorators = require('@hydrooj/framework/decorators');
            const validator = require('@hydrooj/framework/validator');
            const routes: Record<string, any> = {};
            await withStubbedModules(
                {
                    '../service/server': {
                        Handler: FakeHandler,
                        param: decorators.param,
                        Types: validator.Types,
                    },
                    '../model/discussion': {
                        typeDisplay: { 20: 'node' },
                        get: async (_d: string, id: ObjectId) => (id.equals(didA) ? { _id: didA, docId: didA, parentType: 20, parentId: 'general', owner: 1 } : null),
                        getTailReply: async () => [{ _id: dridOfB, parentId: didB }, { _id: drridOfB, content: 'secret' }],
                        getReply: async (_d: string, id: ObjectId) => (id.equals(dridOfB) ? { _id: dridOfB, parentId: didB } : { _id: id, parentId: didA }),
                        getVnode: async () => ({ type: 20, id: 'general', title: 'General', owner: 1 }),
                        checkVNodeVisibility: () => true,
                        react: async () => [{ _id: didA, ip: '10.0.0.1', content: 'hidden secret', react: { '👍': 2 } }, { react: { '👍': 1 } }],
                    },
                    '../model/document': { TYPE_PROBLEM: 10, TYPE_CONTEST: 30, TYPE_DISCUSSION_NODE: 20, TYPE_TRAINING: 40, TYPE_DISCUSSION: 21, TYPE_DISCUSSION_REPLY: 22 },
                    '../model/message': { default: { send: async () => {} } },
                    '../model/oplog': { log: async () => {} },
                    '../model/user': { default: { getList: async () => ({}) } },
                    '../handler/discussion': undefined,
                },
                async () => {
                    const mod = require('../src/handler/discussion');
                    await mod.apply({ Route: (name: string, _p: string, Cls: any) => { routes[name] = Cls; } });
                    const Detail = routes.discussion_detail;

                    // Cross-discussion drrid in _prepare must fail
                    const h1 = new Detail();
                    await assert.rejects(() => h1._prepare('system', 'node', 'general', didA, dridOfB, drridOfB), DocumentNotFoundError);

                    // postReaction with foreign did must fail
                    const h2 = new Detail();
                    h2.ddoc = { _id: didA, docId: didA };
                    await assert.rejects(() => h2.postReaction('system', 'did', didB, '👍', false), DiscussionNotFoundError);

                    // postReaction with foreign drid must fail
                    await assert.rejects(() => h2.postReaction('system', 'drid', dridOfB, '👍', false), DocumentNotFoundError);

                    // postReaction with valid did returns ONLY sanitized react fields (no ip / content leak)
                    await h2.postReaction('system', 'did', didA, '👍', false);
                    assert.deepEqual(h2.response.body, {
                        react: { '👍': 2 },
                        doc: { react: { '👍': 2 } },
                        sdoc: { react: { '👍': 1 } },
                    });
                    assert.equal('ip' in h2.response.body.doc, false);
                    assert.equal('content' in h2.response.body.doc, false);
                },
            );
        });
    });

    describe('10. handler/record.ts RecordDetailConnectionHandler alignment', () => {
        it('enforces PERM_VIEW_RECORD, sentinel isolation, setConfig pretest, files={} clearing, and canViewRecordCode in sendUpdate', async () => {
            const PRETEST = new ObjectId('000000000000000000000000');
            const GENERATE = new ObjectId('000000000000000000000001');
            const VERIFY = new ObjectId('000000000000000000000002');
            const rid = new ObjectId();
            const tid = new ObjectId();
            let currentRecord: any = null;
            let currentContest: any = null;
            let currentContestStatus: any = null;
            let currentSetPids: number[] | null = null;
            let showRecordForUser = false;

            class FakeHandler {
                domain = { _id: 'system' };
                args: any = { domainId: 'system' };
                user: any = {
                    _id: 20,
                    uname: 'u20',
                    hasPerm: () => false,
                    hasPriv: () => false,
                    own: () => false,
                };

                session = {};
                request: any = { method: 'get', body: {} };
                response: any = { body: {}, addHeader() {} };
                active = true;
                sent: any[] = [];
                closed: any[] = [];
                checkPerm(...perms: bigint[]) {
                    if (!this.user.hasPerm(...perms)) throw new PermissionError(...perms);
                }

                checkPriv(...privs: number[]) {
                    if (!this.user.hasPriv(...privs)) throw new PermissionError();
                }

                send(payload: any) { this.sent.push(payload); }

                close(code: number, reason: string) { this.closed.push({ code, reason }); }

                translate(s: string) { return s; }

                url(n: string) { return `/${n}`; }
            }
            const decorators = require('@hydrooj/framework/decorators');
            const validator = require('@hydrooj/framework/validator');
            await withStubbedModules(
                {
                    '../service/server': {
                        Handler: FakeHandler,
                        ConnectionHandler: FakeHandler,
                        param: decorators.param,
                        subscribe: () => () => {},
                        Types: validator.Types,
                    },
                    './contest': {
                        ContestDetailBaseHandler: FakeHandler,
                        assertHomeworkAccessOrHide: async () => {},
                        hideAssignRestrictedContest: async () => {},
                    },
                    '../model/record': {
                        __esModule: true,
                        default: {
                            RECORD_PRETEST: PRETEST,
                            RECORD_GENERATE: GENERATE,
                            RECORD_VERIFY: VERIFY,
                            PROJECTION_LIST: ['_id', 'pid', 'uid', 'status'],
                            get: async () => currentRecord,
                        },
                    },
                    '../model/contest': {
                        get: async () => currentContest,
                        getStatus: async () => currentContestStatus,
                        getParticipationMode: () => 'individual',
                        isClientRequired: () => false,
                        isOngoing: () => true,
                        isDone: () => false,
                        canShowRecordForUser: async () => showRecordForUser,
                        canShowSelfRecordForUser: async () => true,
                        applyProjection: async (_t: any, r: any) => r,
                    },
                    '../model/problem': {
                        __esModule: true,
                        default: {
                            PROJECTION_PUBLIC: ['docId', 'title'],
                            PROJECTION_LIST: ['docId', 'title'],
                            get: async () => ({ domainId: 'system', docId: 101, title: 'P101', problemKind: 'programming' }),
                            getStatus: async () => ({ status: STATUS.STATUS_WRONG_ANSWER }),
                        },
                    },
                    '../model/problem-access': {
                        PROBLEM_ACL_INTERNAL_FIELDS: new Set(),
                        readContextViewableProblem: async () => ({ domainId: 'system', docId: 101, title: 'P101', problemKind: 'programming' }),
                    },
                    '../lib/set-problem-access': {
                        currentSetProblemPids: async () => currentSetPids,
                        projectCurrentSetTdoc: async (t: any) => t,
                    },
                    '../lib/set-participation-access': {
                        assertSetParticipation: async () => ({ status: { attend: 1 } }),
                    },
                    '../lib/set-permissions': {
                        canUseSetCapability: async () => true,
                        isSetManager: () => false,
                    },
                    '../lib/exam-paper': {
                        studentContestProblemPids: () => [],
                    },
                    '../lib/homework-objective-verdict': {
                        concealHomeworkObjectiveFromStudent: () => false,
                        concealObjectiveRecord: (r: any) => r,
                        loadHomeworkProblemKinds: async () => new Map(),
                    },
                    '../lib/record-judge-presentation': {
                        formatRecordJudgeMessages: (r: any) => r,
                    },
                    '../handler/record': undefined,
                },
                async () => {
                    const { RecordDetailConnectionHandler } = require('../src/handler/record');

                    // 10a. Other user's ordinary record requires PERM_VIEW_RECORD
                    currentRecord = { _id: rid, domainId: 'system', pid: 101, uid: 10, status: STATUS.STATUS_ACCEPTED, code: 'secret', files: { code: '1#a.cpp' }, compilerTexts: ['err'] };
                    const h1 = new RecordDetailConnectionHandler();
                    await assert.rejects(() => h1.prepare('system', rid, undefined, false, true), PermissionError);

                    // 10b. PRETEST & GENERATE without tid are forbidden to other users even WITH PERM_VIEW_RECORD
                    for (const sentinel of [PRETEST, GENERATE, VERIFY]) {
                        currentRecord = { _id: rid, domainId: 'system', pid: 101, uid: 10, contest: sentinel, status: STATUS.STATUS_ACCEPTED, code: 'secret', files: { code: '1#a.cpp' } };
                        const hOther = new RecordDetailConnectionHandler();
                        hOther.user = { _id: 20, uname: 'u20', hasPerm: (p: bigint) => p === PERM.PERM_VIEW_RECORD, hasPriv: () => false, own: () => false };
                        await assert.rejects(() => hOther.prepare('system', rid, undefined, false, true), PermissionError);

                        // Admin with PRIV_EDIT_SYSTEM can view
                        const hAdmin = new RecordDetailConnectionHandler();
                        hAdmin.user = { _id: 2, uname: 'admin', hasPerm: () => true, hasPriv: (p: number) => p === PRIV.PRIV_EDIT_SYSTEM, own: () => false };
                        await hAdmin.prepare('system', rid, undefined, false, true);
                        await hAdmin.cleanup();
                    }

                    // 10c. setConfig pretest with tid uses currentSetProblemPids
                    currentRecord = { _id: rid, domainId: 'system', pid: 101, uid: 20, contest: PRETEST, status: STATUS.STATUS_ACCEPTED, code: 'mine', files: {} };
                    currentContest = { docId: tid, domainId: 'system', pids: [], setConfig: { version: 1, purpose: 'exam', publication: 'published', settings: { authorization: false } } };
                    currentContestStatus = { attend: 1 };
                    currentSetPids = [101];
                    const hPretest = new RecordDetailConnectionHandler();
                    await hPretest.prepare('system', rid, tid, false, true);
                    assert.equal(hPretest.contestPretestRecordAccess, true);
                    await hPretest.cleanup();

                    // 10d. !canViewCode clears files={} and sendUpdate reuses canViewRecordCode (does NOT leak code when setConfig authorization=false)
                    currentRecord = {
                        _id: rid,
                        domainId: 'system',
                        pid: 101,
                        uid: 10,
                        contest: tid,
                        status: STATUS.STATUS_ACCEPTED,
                        code: 'SECRET_CODE',
                        files: { code: 'abc#main.cpp' },
                        compilerTexts: ['warn'],
                    };
                    currentContest = {
                        docId: tid,
                        domainId: 'system',
                        pids: [101],
                        setConfig: { ...createDraftConfig('contest'), publication: 'published' },
                    };
                    showRecordForUser = true;
                    const hViewer = new RecordDetailConnectionHandler();
                    hViewer.user = { _id: 20, uname: 'u20', hasPerm: (p: bigint) => p === PERM.PERM_VIEW_RECORD, hasPriv: () => false, own: () => false };
                    await hViewer.prepare('system', rid, undefined, false, true);
                    assert.equal(hViewer.canViewCode, false);
                    await hViewer.sendUpdate(currentRecord);
                    assert.equal(hViewer.canViewCode, false);
                    const lastPayload = hViewer.sent.at(-1);
                    assert.equal(lastPayload.rdoc.code, '');
                    assert.deepEqual(lastPayload.rdoc.files, {});
                    assert.deepEqual(lastPayload.rdoc.compilerTexts, []);
                    await hViewer.cleanup();
                },
            );
        });
    });

    describe('11. handler/teach-list.ts view=home&status=upcoming excludes unscheduled drafts', () => {
        it('adds beginAt/endAt non-null filter for view=home&status=upcoming', () => {
            const teachListSrc = readFileSync(resolve(root, 'src/handler/teach-list.ts'), 'utf8');
            const homeStart = teachListSrc.indexOf("if (args.view === 'home')");
            const homeEnd = teachListSrc.indexOf("if (args.view !== 'calendar')", homeStart);
            const homeSrc = teachListSrc.slice(homeStart, homeEnd);
            assert.ok(homeSrc.includes("status === 'upcoming'"));
            assert.ok(homeSrc.includes('beginAt: { $exists: true, $ne: null }'));
            assert.ok(homeSrc.includes('endAt: { $exists: true, $ne: null }'));
        });
    });
});
