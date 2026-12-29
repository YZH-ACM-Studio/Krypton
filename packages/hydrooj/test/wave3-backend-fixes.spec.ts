import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { expect } from 'chai';
import { Service } from 'cordis';
import { ObjectId } from 'mongodb';
import { createDraftConfig, setRoundMessage } from '@hydrooj/common';
import { Types } from '@hydrooj/framework/validator';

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
                sort() { return this; },
                limit() { return this; },
                project() { return this; },
            };
            return { find: () => cursor, findOne: async () => null, countDocuments: async () => 0, updateOne: async () => ({}), createIndex: async () => '' };
        }
    }
    void new FakeDb(global.app);
}

const { withContestEditBoundary, withContestEditReadBoundary } = require('../src/lib/contest-edit-boundary') as typeof import('../src/lib/contest-edit-boundary');
const { renderScoreboardDownloadHtml } = require('../src/handler/contest') as typeof import('../src/handler/contest');
const { resolveManagedReviewReturnTo } = require('../src/handler/problem') as typeof import('../src/handler/problem');
const { ProblemNotFoundError, ValidationError } = require('../src/error') as typeof import('../src/error');

const workspaceRoot = resolve(__dirname, '../../..');

describe('F04 scoreboard HTML export & ui-default dead-track isolation', () => {
    it('renders self-contained static scoreboard HTML without SPA shell or bootstrap.user', () => {
        const tid = new ObjectId();
        const rid = new ObjectId();
        const html = renderScoreboardDownloadHtml({
            tdoc: { _id: tid, docId: tid, title: 'ACM <Final> "2026"', rule: 'acm' },
            serverUrl: 'https://oj.example.edu/',
            rows: [
                [
                    { type: 'rank', value: '#' },
                    { type: 'user', value: 'User' },
                    { type: 'problem', value: 'A', raw: 1001 },
                ],
                [
                    { type: 'rank', value: '1' },
                    { type: 'user', value: 'Alice <team>' },
                    { type: 'record', value: '100\n00:15', raw: rid, score: 100 },
                ],
            ] as any,
            buildUrl: (routeName, params) => {
                if (routeName === 'contest_detail_problem') return `/d/schoolA/contest/${params.tid}/p/${params.pid}`;
                if (routeName === 'record_detail') return `/d/schoolA/record/${params.rid}`;
                return '/';
            },
        });

        expect(html).to.include('<table>');
        expect(html).to.include('<thead>');
        expect(html).to.include('<tbody>');
        expect(html).to.include('ACM &lt;Final&gt; &quot;2026&quot;');
        expect(html).to.include('Alice &lt;team&gt;');
        expect(html).to.include(`https://oj.example.edu/d/schoolA/contest/${tid.toHexString()}/p/1001`);
        expect(html).to.include(`https://oj.example.edu/d/schoolA/record/${rid.toHexString()}`);
        expect(html).to.include('100<br>00:15');
        expect(html).not.to.include('__KRYPTON_BOOTSTRAP_DATA__');
        expect(html).not.to.include('/next/');
        expect(html).not.to.include('bootstrap.user');
    });

    it('provides WikiHelpHandler, WikiAboutHandler, and parseAboutSections directly from hydrooj', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/system') {
                return { __esModule: true, default: { get: (key: string) => (key === 'server.name' ? 'Krypton' : undefined) } };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const wikiPath = require.resolve('../src/handler/wiki.ts');
        const savedWiki = require.cache[wikiPath];
        delete require.cache[wikiPath];
        let wikiMod: typeof import('../src/handler/wiki');
        try {
            wikiMod = require(wikiPath);
        } finally {
            Module._load = originalLoad;
            if (savedWiki) require.cache[wikiPath] = savedWiki;
            else delete require.cache[wikiPath];
        }

        const sections = wikiMod.parseAboutSections('ignored preamble\n# about 关于 {{ name }}\nhello {{ name }}\n# tos 服务条款\nrules\n', 'Krypton OJ');
        expect(sections).to.deep.equal([
            { id: 'about', title: '关于 Krypton OJ', content: 'hello Krypton OJ\n' },
            { id: 'tos', title: '服务条款', content: 'rules\n' },
        ]);
        expect(wikiMod.parseAboutSections(wikiMod.DEFAULT_ABOUT_CONTENT, 'Krypton').map((s) => s.id)).to.deep.equal(['about', 'contact', 'privacy', 'tos']);

        const help = Object.create(wikiMod.WikiHelpHandler.prototype);
        help.response = {};
        await help.get();
        expect(help.response.template).to.equal('wiki_help.html');

        const about = Object.create(wikiMod.WikiAboutHandler.prototype);
        about.domain = { ui: { name: 'Krypton' } };
        about.response = {};
        await about.get();
        expect(about.response.template).to.equal('about.html');
        expect(about.response.body.sections.map((s: any) => s.id)).to.include('tos').and.include('privacy');
    });

    it('skips ui-default TemplateService and builder when ui-next is enabled', () => {
        const uiDefaultSource = readFileSync(resolve(workspaceRoot, 'packages/ui-default/index.ts'), 'utf8');
        expect(uiDefaultSource).to.include('export function isUiNextEnabled(');
        expect(uiDefaultSource).to.include('if (isUiNextEnabled(ctx)) return;');
        expect(uiDefaultSource.indexOf('if (isUiNextEnabled(ctx)) return;')).to.be.lessThan(uiDefaultSource.indexOf('ctx.plugin(TemplateService)'));
        expect(uiDefaultSource.indexOf('if (isUiNextEnabled(ctx)) return;')).to.be.lessThan(
            uiDefaultSource.indexOf("ctx.plugin(require('./backendlib/builder'))"),
        );
    });
});

describe('F17 RW contest edit boundary & N+1 batching', () => {
    it('allows concurrent readers in parallel while serializing writers exclusively', async () => {
        const tid = new ObjectId();
        let activeReaders = 0;
        let maxConcurrentReaders = 0;
        let releaseR1!: () => void;
        let releaseR2!: () => void;
        let writerStarted = false;
        let reader3Started = false;

        const r1 = withContestEditReadBoundary('system', tid, async (waited) => {
            expect(waited).to.equal(false);
            activeReaders += 1;
            maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders);
            await new Promise<void>((r) => { releaseR1 = r; });
            activeReaders -= 1;
        });
        const r2 = withContestEditReadBoundary('system', tid, async (waited) => {
            expect(waited).to.equal(false);
            activeReaders += 1;
            maxConcurrentReaders = Math.max(maxConcurrentReaders, activeReaders);
            await new Promise<void>((r) => { releaseR2 = r; });
            activeReaders -= 1;
        });

        await Promise.resolve();
        expect(maxConcurrentReaders).to.equal(2);

        let releaseWriter!: () => void;
        const writer = withContestEditBoundary('system', tid, async (waited) => {
            expect(waited).to.equal(true);
            expect(activeReaders).to.equal(0);
            writerStarted = true;
            await new Promise<void>((r) => { releaseWriter = r; });
        });
        const r3 = withContestEditReadBoundary('system', tid, async (waited) => {
            expect(waited).to.equal(true);
            expect(writerStarted).to.equal(true);
            reader3Started = true;
        });

        await Promise.resolve();
        expect(writerStarted).to.equal(false);
        expect(reader3Started).to.equal(false);

        releaseR1();
        await Promise.resolve();
        expect(writerStarted).to.equal(false);

        releaseR2();
        await new Promise((r) => setTimeout(r, 5));
        expect(writerStarted).to.equal(true);
        expect(reader3Started).to.equal(false);

        releaseWriter();
        await Promise.all([r1, r2, writer, r3]);
        expect(reader3Started).to.equal(true);
    });

    it('batches 20-problem SetRoundStartHandler lookup into 1 ProblemModel.getList call and 1 contest.get call, returning 400 on missing problem', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const pids = Array.from({ length: 20 }, (_, i) => i + 1);
        const tid = new ObjectId();
        const cfg = createDraftConfig('exam');
        const container = {
            domainId: 'test',
            docId: tid,
            rule: 'exam',
            pids,
            beginAt: new Date(Date.now() - 1000),
            endAt: new Date(Date.now() + 60_000),
            setConfig: { ...cfg, publication: 'published' },
        };
        let contestGetCalls = 0;
        const problemGetListCalls: Array<{ pids: number[]; projection: unknown }> = [];
        let missingPid: number | null = null;
        let status: any = null;
        const routes = new Map<string, any>();

        class FakeHandler {
            checkPriv() {}
        }

        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/contest') {
                return {
                    get: async () => {
                        contestGetCalls += 1;
                        return container;
                    },
                    getStatus: async () => status,
                    attend: async () => { status = { attend: 1 }; },
                    persistSetParticipantStatus: async () => {},
                };
            }
            if (request === '../model/problem') {
                return {
                    __esModule: true,
                    default: {
                        get: async () => { throw new Error('N+1 ProblemModel.get must not be called'); },
                        getList: async (_d: string, requestedPids: number[], _h: boolean, _t: boolean, projection: unknown) => {
                            problemGetListCalls.push({ pids: requestedPids, projection });
                            if (missingPid !== null && requestedPids.includes(missingPid)) {
                                throw new ProblemNotFoundError('test', missingPid);
                            }
                            return Object.fromEntries(requestedPids.map((pid) => [pid, { docId: pid, problemKind: 'single' }]));
                        },
                    },
                };
            }
            if (request === '../model/set-round') {
                return {
                    participantKey: (uid: number) => `u:${uid}`,
                    openOrResumeRound: async (input: any) => ({
                        _id: new ObjectId(),
                        roundNo: 1,
                        paperPids: input.poolPids,
                        startedAt: new Date(),
                    }),
                    projectParticipantStatus: async () => ({}),
                };
            }
            if (request === '../model/contest-team') return { getTeamByMember: async () => null };
            if (request === '../model/contest-participation') {
                return { getParticipationMode: () => 'individual', isTeamBatchFinalizationPending: () => false };
            }
            if (request === '../lib/set-participation-access') return { assertSetParticipation: async () => ({ hasClient: false }) };
            if (request === '../lib/set-student-state') {
                return {
                    loadSetStudentState: async () => ({}),
                    setAnswerResponse: () => ({}),
                    parseOptionalExpectedControlVersion: () => undefined,
                };
            }
            if (request === '../lib/vigil-integration-attendance') return { confirmVigilContestAttendance: async () => {} };
            if (request === '../service/server') return { Handler: FakeHandler };
            return originalLoad.call(this, request, parent, main);
        };
        const targetPath = require.resolve('../src/handler/set-answer.ts');
        const savedCache = require.cache[targetPath];
        delete require.cache[targetPath];
        let applyFn: any;
        try {
            applyFn = require(targetPath).apply;
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[targetPath] = savedCache;
            else delete require.cache[targetPath];
        }

        await applyFn({ Route: (name: string, _path: string, Cls: unknown) => routes.set(name, Cls) });
        const StartCls = routes.get('set_round_start_paper');
        const h = new StartCls();
        h.domain = { _id: 'test' };
        h.request = { params: { tid: tid.toHexString() }, body: {}, method: 'post' };
        h.response = {};
        h.user = { _id: 7 };

        await h.post();
        expect(contestGetCalls).to.equal(1);
        expect(problemGetListCalls).to.have.lengthOf(1);
        expect(problemGetListCalls[0].pids).to.have.lengthOf(20);
        expect(problemGetListCalls[0].projection).to.deep.equal(['docId', 'problemKind']);

        missingPid = 15;
        let failed: unknown;
        try {
            await h.post();
        } catch (err) {
            failed = err;
        }
        expect(failed).to.be.instanceOf(ValidationError);
        expect((failed as InstanceType<typeof ValidationError>).params[0]).to.equal('pid');
    });

    it('batches contest.getListStatus into 1 $in query for 10 contests', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const multiQueries: any[] = [];
        const tids = Array.from({ length: 10 }, () => new ObjectId());

        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === './document') {
                return {
                    TYPE_CONTEST: 30,
                    getStatus: async () => { throw new Error('N+1 getStatus must not be called'); },
                    getMultiStatus: (_d: string, _t: number, query: any) => {
                        multiQueries.push(query);
                        return {
                            toArray: async () => tids.slice(0, 3).map((id) => ({
                                docId: id, uid: 7, attend: 1, issuedPaperPids: [13], issuedStatements: { 13: 'private-edition-id' },
                            })),
                        };
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const targetPath = require.resolve('../src/model/contest.ts');
        const savedCache = require.cache[targetPath];
        delete require.cache[targetPath];
        let contestModel: typeof import('../src/model/contest');
        try {
            contestModel = require(targetPath);
        } finally {
            Module._load = originalLoad;
            if (savedCache) require.cache[targetPath] = savedCache;
            else delete require.cache[targetPath];
        }

        const empty = await contestModel.getListStatus('system', 7, []);
        expect(empty).to.deep.equal({});
        expect(multiQueries).to.have.lengthOf(0);

        const result = await contestModel.getListStatus('system', 7, [...tids, tids[0]]);
        expect(multiQueries).to.have.lengthOf(1);
        expect(multiQueries[0].uid).to.equal(7);
        expect(multiQueries[0].docId.$in).to.have.lengthOf(10);
        expect(Object.keys(result)).to.have.lengthOf(3);
        expect(result[tids[0].toHexString()].attend).to.equal(1);
        expect(result[tids[0].toHexString()]).not.to.have.property('issuedStatements');
        expect(result[tids[0].toHexString()]).not.to.have.property('issuedPaperPids');
    });
});

describe('F31.4 Contract B returnTo validation & S5.6 / S6', () => {
    it('allows only same-domain problem_review returnTo paths and rejects open redirects or cross-domain jumps', () => {
        const defaultDomainHandler = { url: () => '/p/review' };
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/p/review?page=3&q=dp')).to.equal('/p/review?page=3&q=dp');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/d/system/p/review?page=2')).to.equal('/d/system/p/review?page=2');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '//evil.com/p/review')).to.equal('/p/review');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', 'https://evil.com/p/review')).to.equal('/p/review');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/admin/accounts')).to.equal('/p/review');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/d/other/p/review?page=2')).to.equal('/p/review');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/p/review\r\nSet-Cookie: a=1')).to.equal('/p/review');
        expect(resolveManagedReviewReturnTo(defaultDomainHandler, 'system', '/p/review/../admin')).to.equal('/p/review');

        const scopedHandler = { url: () => '/d/schoolA/p/review' };
        expect(resolveManagedReviewReturnTo(scopedHandler, 'schoolA', '/d/schoolA/p/review?page=4&namespace=pat')).to.equal(
            '/d/schoolA/p/review?page=4&namespace=pat',
        );
        expect(resolveManagedReviewReturnTo(scopedHandler, 'schoolA', '/p/review?page=4')).to.equal('/d/schoolA/p/review');
        expect(resolveManagedReviewReturnTo(scopedHandler, 'schoolA', '/d/schoolB/p/review?page=4')).to.equal('/d/schoolA/p/review');
    });

    it('batches saveOfficialKind and canFilterRecordStatus into 1 ProblemModel.getList call (F17)', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const setRoundGetListCalls: number[][] = [];
        let setRoundMissingPid: number | null = null;
        const cfg = createDraftConfig('homework');
        const tid = new ObjectId();
        const roundId = new ObjectId();
        const now = new Date();
        const finalEnd = new Date(now.getTime() + 60_000);
        const openRound = {
            _id: roundId,
            domainId: 'test',
            tid,
            participantKey: 'u:7',
            roundNo: 1,
            state: 'open',
            paperPids: [201, 202],
            startedAt: new Date(now.getTime() - 1000),
            closedAt: null,
        };
        const publishedTdoc = {
            domainId: 'test',
            docId: tid,
            rule: 'homework',
            pids: [201, 202],
            beginAt: new Date(now.getTime() - 10_000),
            endAt: finalEnd,
            setConfig: { ...cfg, publication: 'published' },
        };
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === './problem') {
                return {
                    __esModule: true,
                    default: {
                        get: async () => { throw new Error('N+1 ProblemModel.get must not be called in saveOfficialKind'); },
                        getList: async (_d: string, pids: number[]) => {
                            setRoundGetListCalls.push(pids);
                            if (setRoundMissingPid !== null && pids.includes(setRoundMissingPid)) {
                                throw new ProblemNotFoundError('test', setRoundMissingPid);
                            }
                            return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, problemKind: 'single', config: {} }]));
                        },
                    },
                };
            }
            if (request === './contest') {
                return { get: async () => publishedTdoc };
            }
            if (request === '../service/db') {
                return {
                    __esModule: true,
                    default: {
                        collection(name: string) {
                            const emptyCursor = { sort() { return this; }, toArray: async () => [] };
                            if (name === 'contest.rounds') return { findOne: async () => openRound, find: () => emptyCursor };
                            return { findOne: async () => null, find: () => emptyCursor };
                        },
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const setRoundPath = require.resolve('../src/model/set-round.ts');
        const savedSetRound = require.cache[setRoundPath];
        delete require.cache[setRoundPath];
        let setRoundMod: typeof import('../src/model/set-round');
        try {
            setRoundMod = require(setRoundPath);
        } finally {
            Module._load = originalLoad;
            if (savedSetRound) require.cache[setRoundPath] = savedSetRound;
            else delete require.cache[setRoundPath];
        }

        setRoundMissingPid = 202;
        let denied: unknown;
        try {
            await setRoundMod.saveOfficialKind({
                domainId: 'test',
                tid,
                uid: 7,
                roundId,
                kind: 'single',
                items: [
                    { pid: 201, baseVersion: 0, body: { selected: ['A'] } },
                    { pid: 202, baseVersion: 0, body: { selected: ['B'] } },
                ],
                round: openRound as any,
                settings: cfg.settings,
                operationId: 'op-batch-1',
                now,
                finalEnd,
            });
        } catch (err) {
            denied = err;
        }
        expect(setRoundGetListCalls).to.have.lengthOf(1);
        expect(setRoundGetListCalls[0]).to.deep.equal([201, 202]);
        expect(denied).to.be.instanceOf(ValidationError);
        expect((denied as InstanceType<typeof ValidationError>).params[2]).to.equal(setRoundMessage('set_round_problem'));

        const contestGetListCalls: number[][] = [];
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === './problem') {
                return {
                    __esModule: true,
                    default: {
                        get: async () => { throw new Error('N+1 problem.get must not be called in canFilterRecordStatus'); },
                        getList: async (_d: string, pids: number[]) => {
                            contestGetListCalls.push(pids);
                            return Object.fromEntries(pids.map((pid) => [pid, { docId: pid, problemKind: 'programming', config: {} }]));
                        },
                    },
                };
            }
            return originalLoad.call(this, request, parent, main);
        };
        const contestPath = require.resolve('../src/model/contest.ts');
        const savedContest = require.cache[contestPath];
        delete require.cache[contestPath];
        let contestMod: typeof import('../src/model/contest');
        try {
            contestMod = require(contestPath);
        } finally {
            Module._load = originalLoad;
            if (savedContest) require.cache[contestPath] = savedContest;
            else delete require.cache[contestPath];
        }

        const canFilter = await contestMod.canFilterRecordStatus(
            {
                domainId: 'test',
                rule: 'homework',
                pids: [10, 11, 12, 11],
                beginAt: new Date(Date.now() - 1000),
                endAt: new Date(Date.now() + 60_000),
                setConfig: { ...cfg, publication: 'published' },
            } as any,
            false,
        );
        expect(typeof canFilter).to.equal('boolean');
        expect(contestGetListCalls).to.have.lengthOf(1);
        expect(contestGetListCalls[0]).to.deep.equal([10, 11, 12]);
    });

    it('forwards Contract B knowledgeNodeIds & returnTo in postManagedPublish/postManagedReview and returns Contract A testdata for programming uploads', async () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const publishCalls: any[] = [];
        const reviewCalls: any[] = [];
        const getCalls: any[] = [];
        const problemStub = {
            refreshProblemAcl: async () => {},
            assertProblemAclDomain: () => {},
            publishManagedProgrammingProblem: async (input: any) => {
                publishCalls.push(input);
                return { state: 'committed', pdoc: { docId: input.docId, pid: `P${input.docId}` }, requestId: 'req-1' };
            },
            updateManagedProgrammingReview: async (input: any) => {
                reviewCalls.push(input);
            },
            withAuthorizedDataWriteClaim: async (_d: string, _p: number, _u: any, _op: string, fn: (claim: any) => Promise<void>) => {
                await fn({ claimId: 'c1' });
            },
            addTestdataWithClaim: async () => {},
            get: async (_d: string, pid: number, projection: unknown) => {
                getCalls.push({ pid, projection });
                return {
                    docId: pid,
                    structureRevision: 4,
                    data: [
                        { _id: '2.in', size: 10 },
                        { _id: '1.in', size: 8 },
                    ],
                };
            },
        };
        Module._load = function load(request: string, parent: NodeModule, main: boolean) {
            if (request === '../model/problem') return { __esModule: true, default: problemStub };
            return originalLoad.call(this, request, parent, main);
        };
        const problemHandlerPath = require.resolve('../src/handler/problem.ts');
        const savedProblemHandler = require.cache[problemHandlerPath];
        delete require.cache[problemHandlerPath];
        let handlers: any;
        try {
            handlers = require(problemHandlerPath);
        } finally {
            Module._load = originalLoad;
            if (savedProblemHandler) require.cache[problemHandlerPath] = savedProblemHandler;
            else delete require.cache[problemHandlerPath];
        }

        const { ProblemMainHandler, ProblemFilesHandler } = handlers;
        const mainH = Object.create(ProblemMainHandler.prototype);
        mainH.domain = { _id: 'schoolA' };
        mainH.user = { _id: 9 };
        mainH.response = {};
        mainH.url = () => '/d/schoolA/p/review';

        mainH.args = { knowledgeNodeIds: 'node-b,node-a' };
        await mainH.postManagedPublish('schoolA', 101, 'Formal Title', 3, 2, false, false, '', ['node-b', 'node-a'], '/d/schoolA/p/review?page=2&q=dp');
        expect(publishCalls[0].selectedMindmapNodeIds).to.deep.equal(['node-b', 'node-a']);
        expect(mainH.response.redirect).to.equal('/d/schoolA/p/review?page=2&q=dp');

        // Explicit empty knowledgeNodeIds="" must pass [] (not undefined)
        mainH.args = { knowledgeNodeIds: '' };
        await mainH.postManagedPublish('schoolA', 102, 'Formal Title', 3, 2, false, false, '', undefined, 'https://evil.com/p/review');
        expect(publishCalls[1].selectedMindmapNodeIds).to.deep.equal([]);
        expect(mainH.response.redirect).to.equal('/d/schoolA/p/review');

        // Omitted knowledgeNodeIds leaves selectedMindmapNodeIds unset
        mainH.args = {};
        await mainH.postManagedPublish('schoolA', 103, 'Formal Title', 3, 2, false, false, '', undefined, '/d/schoolA/p/review?status=pending');
        expect('selectedMindmapNodeIds' in publishCalls[2]).to.equal(false);
        expect(mainH.response.redirect).to.equal('/d/schoolA/p/review?status=pending');

        await mainH.postManagedReview('schoolA', 104, 'Working Title', 4, 2, ['node-a'], 'fix io', '/d/schoolA/p/review?page=5');
        expect(reviewCalls[0].selectedMindmapNodeIds).to.deep.equal(['node-a']);
        expect(mainH.response.redirect).to.equal('/d/schoolA/p/review?page=5');

        const filesH = Object.create(ProblemFilesHandler.prototype);
        filesH.domain = { _id: 'schoolA' };
        filesH.user = { _id: 9, hasPriv: () => true };
        filesH.pdoc = { docId: 105, data: [], additional_file: [], problemKind: undefined };
        filesH.request = {
            files: { file: { originalFilename: '1.in', size: 8, filepath: '/tmp/1.in' } },
        };
        let backed: any = null;
        filesH.back = (body: any) => { backed = body; };
        await filesH.postUploadFile('schoolA', '1.in', 'testdata');
        expect(getCalls[0].projection).to.deep.equal(['structureRevision', 'data']);
        expect(backed.ok).to.equal(true);
        expect(backed.structureRevision).to.equal(4);
        expect(backed.testdata.map((f: any) => f._id)).to.deep.equal(['1.in', '2.in']);
    });

    it('accepts >31 char emails in UserLoginHandler and keeps OAuth null-mail & /user/delete schedule aligned (S5.6)', () => {
        const loginValidator = Types.AnyOf(Types.Username, Types.Email) as unknown as [(v: string) => string, (v: string) => boolean];
        const longEmail = 'very.long.student.email.address@university.edu.cn';
        expect(longEmail.length).to.be.greaterThan(31);
        expect(loginValidator[1](longEmail)).to.equal(true);
        expect(loginValidator[0](longEmail)).to.equal(longEmail);
        expect(loginValidator[1]('alice')).to.equal(true);
        expect(loginValidator[1]('a'.repeat(40))).to.equal(false);

        const userHandlerSource = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/handler/user.ts'), 'utf8');
        expect(userHandlerSource).to.include("@param('uname', Types.AnyOf(Types.Username, Types.Email))");
        expect(userHandlerSource).to.include('const mail = this.tdoc.mail || ');
        expect(userHandlerSource).to.include('@invalid.local');
        expect(userHandlerSource).to.include("const [id, mailDomain] = mail.split('@');");
        expect(userHandlerSource).to.include("type: 'schedule'");
        expect(userHandlerSource).to.include("subType: 'script'");
        expect(userHandlerSource).to.include("id: 'cleanUserEffect'");

        const deleteScriptSource = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/script/deleteUser.ts'), 'utf8');
        expect(deleteScriptSource).to.include("'cleanUserEffect'");
        expect(deleteScriptSource).to.include("c.worker.addHandler('script'");
    });

    it('routes redemption, exam-mode submit redirects, and bounceExamOverview through this.url / handler.url (S6)', () => {
        const redemptionSrc = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/handler/redemption.ts'), 'utf8');
        expect(redemptionSrc).to.include("this.url(isCourseKind(tdoc.kind) ? 'course_detail' : 'training_detail', { tid: tdoc.docId })");

        const problemSrc = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/handler/problem.ts'), 'utf8');
        expect(problemSrc).to.include("this.url('exam_mode_problems', { tid: examShellTid })");
        expect(problemSrc).to.include("this.url('exam_mode_record_detail', { tid: examShellTid, rid: ridText })");

        const paperSrc = readFileSync(resolve(workspaceRoot, 'packages/hydrooj/src/handler/paper.ts'), 'utf8');
        expect(paperSrc).to.include("handler.url('exam_mode_entry', { tid })");
    });
});
