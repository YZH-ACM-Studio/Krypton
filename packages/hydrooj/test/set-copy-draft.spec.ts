import assert from 'node:assert/strict';
import { createRequire, type Module as NodeModule } from 'node:module';
import { after, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ObjectId } from 'mongodb';
import { assertSetCreateAllowed, createDraftConfig, legacyRuleCreateKind, PERM, PRIV } from '@hydrooj/common';
import { compileProgrammingStatement } from '../src/lib/programming-statement';
import { templateSourceHash } from '../src/lib/problem-config';
import { copiedDraftUpdate, selectCopiedDraftFields } from '../src/lib/set-publication';
import { teachRoutes } from './helpers/teach-routes';

const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);
const hydroHost = global as unknown as { Hydro?: { model?: Record<string, unknown> } };
hydroHost.Hydro ||= { model: {} };
hydroHost.Hydro.model ||= {};

const legacyHomework = {
    rule: 'homework',
    pids: [1],
    penaltySince: new Date('2026-11-01T00:00:00Z'),
    endAt: new Date('2026-11-02T00:00:00Z'),
};

describe('copiedDraftUpdate', () => {
    it('copies a legacy homework as a draft and keeps pids', () => {
        const result = copiedDraftUpdate(legacyHomework, 'homework');
        assert.equal(result.setConfig.publication, 'draft');
        assert.deepEqual(result.pids, [1]);
    });

    it('rejects copying a homework document as a contest', () => {
        assert.throws(
            () => copiedDraftUpdate(legacyHomework, 'contest'),
            (error: unknown) => error instanceof TypeError && error.message === 'set_copy_purpose_mismatch',
        );
    });

    it('does not swallow an invalid legacy rule', () => {
        assert.throws(
            () => copiedDraftUpdate({ rule: 'nope', pids: [1] }, 'homework'),
            (error: unknown) => error instanceof Error && error.message !== 'set_config_missing',
        );
    });

    it('copies a legacy homework score onto the publication draft', () => {
        const result = copiedDraftUpdate({ ...legacyHomework, score: { 1: 5 } }, 'homework');
        assert.equal(result.setConfig.publication, 'draft');
        assert.ok(result.score);
        assert.equal(result.score[1], 5);
    });

    it('rejects a score value that is not a number', () => {
        assert.throws(
            () => copiedDraftUpdate({ ...legacyHomework, score: { 1: 'bad' } }, 'homework'),
            (error: unknown) => error instanceof TypeError && error.message === 'set_copy_score_invalid',
        );
    });
});

describe('selectCopiedDraftFields', () => {
    const copiedAt = new Date('2026-11-10T00:00:00Z');

    it('drops an unusable problem and its score, and records the source', () => {
        const sourceId = { toHexString: () => 'a'.repeat(24) };
        const fields = selectCopiedDraftFields({
            pids: [1, 2],
            score: { 1: 5, 2: 9 },
            unusable: new Set([2]),
            statement: '改过的说明',
            sourceType: 'homework',
            sourceId,
            sourceTitle: '原作业',
            ownerUid: 4,
            copiedBy: 8,
            copiedAt,
        });
        assert.deepEqual(fields.pids, [1]);
        assert.deepEqual(fields.score, { 1: 5 });
        assert.equal(fields.content, '改过的说明');
        assert.equal(fields.copiedFrom.type, 'homework');
        assert.equal(fields.copiedFrom.id, sourceId);
        assert.equal(fields.copiedFrom.ownerUid, 4);
        assert.equal(fields.copiedFrom.copiedBy, 8);
        assert.equal(Object.hasOwn(fields, 'beginAt'), false);
        assert.equal(Object.hasOwn(fields, 'assign'), false);
    });

    it('rejects a source with no owner', () => {
        assert.throws(
            () => selectCopiedDraftFields({
                pids: [1],
                unusable: new Set(),
                statement: '',
                sourceType: 'exam',
                sourceId: 'id',
                sourceTitle: '考试',
                ownerUid: 0,
                copiedBy: 8,
                copiedAt,
            }),
            (error: unknown) => error instanceof TypeError && error.message === 'set_copy_owner_invalid',
        );
    });
});

describe('legacyRuleCreateKind', () => {
    it('maps acm to contest', () => {
        assert.equal(legacyRuleCreateKind('acm'), 'contest');
    });

    it('lets a non-admin with createExam create an exam but not a contest or practice', () => {
        const rights = {
            privEditSystem: false,
            createHomework: false,
            createExam: true,
            createPractice: false,
        };
        assert.doesNotThrow(() => assertSetCreateAllowed(rights, 'exam'));
        assert.throws(
            () => assertSetCreateAllowed(rights, 'contest'),
            (error: unknown) => error instanceof TypeError && error.message === 'set_create_kind_forbidden',
        );
        assert.throws(
            () => assertSetCreateAllowed(rights, 'practice'),
            (error: unknown) => error instanceof TypeError && error.message === 'set_create_kind_forbidden',
        );
    });
});

describe('SetDraftCreateHandler copy sanitization, ready gate, and setPoints cleanup', { concurrency: false }, () => {
    const DOMAIN = 'set-draft-domain';
    const SCHOOL_A = new ObjectId('64b0000000000000000000a1');
    const SCHOOL_B = new ObjectId('64b0000000000000000000b2');
    const OWNER = 7;
    const COPIER_A = 9;
    const COPIER_B = 10;

    const contests = new Map<string, Record<string, unknown>>();
    const problems = new Map<number, Record<string, unknown>>();
    const editedPatches: Array<{ docId: ObjectId; patch: Record<string, unknown> }> = [];
    const bankSelectionCalls: Array<{ domainId: string; pids: number[]; grandfathered: number[] }> = [];
    let bankSelectionFailure: Error | null = null;
    let addDraftCount = 0;

    const replaced: Array<{ resolved: string; previous: NodeModule | undefined }> = [];

    function installStub(relativePath: string, exports: Record<string, unknown>): void {
        const resolved = requireFromTest.resolve(relativePath);
        replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
        requireFromTest.cache[resolved] = {
            id: resolved,
            filename: resolved,
            loaded: true,
            exports,
        } as NodeModule;
    }

    function clearModule(relativePath: string): void {
        const resolved = requireFromTest.resolve(relativePath);
        replaced.push({ resolved, previous: requireFromTest.cache[resolved] });
        delete requireFromTest.cache[resolved];
    }

    class DraftTestHandler {
        user: Record<string, unknown> = {};
        domain = { _id: DOMAIN };
        response: { body?: unknown } = {};
        checkPriv(...privs: number[]) {
            const hasPriv = this.user.hasPriv as ((...p: number[]) => boolean) | undefined;
            if (!hasPriv?.(...privs)) throw new Error('PrivilegeError');
        }
    }

    const contestApi = {
        RULES: { homework: { hidden: true }, exam: {}, acm: {}, oi: {} },
        async get(domainId: string, id: ObjectId) {
            const doc = contests.get(id.toHexString());
            if (!doc || doc.domainId !== domainId) return null;
            return doc;
        },
        async addDraft(domainId: string, owner: number, kind: string, title: unknown) {
            addDraftCount += 1;
            const docId = new ObjectId();
            contests.set(docId.toHexString(), { domainId, docId, _id: docId, owner, rule: kind, title });
            return docId;
        },
        async edit(domainId: string, docId: ObjectId, patch: Record<string, unknown>) {
            editedPatches.push({ docId, patch });
            const existing = contests.get(docId.toHexString());
            if (existing && existing.domainId === domainId) Object.assign(existing, patch);
            return existing ?? null;
        },
    };

    const documentApi = {
        TYPE_PROBLEM: 10,
        TYPE_CONTEST: 30,
        TYPE_TRAINING: 40,
        getMulti(domainId: string, docType: number, query: Record<string, unknown>) {
            const rows = docType === 10
                ? [...problems.values()].filter((row) => {
                    if (row.domainId !== domainId) return false;
                    if (row.archivedAt) return false;
                    const andList = Array.isArray(query.$and) ? query.$and : [];
                    const idClause = andList.find((item) => item && typeof item === 'object' && 'docId' in item) as
                        | { docId?: { $in?: number[] } }
                        | undefined;
                    if (idClause?.docId?.$in && !idClause.docId.$in.includes(Number(row.docId))) return false;
                    return true;
                })
                : [];
            return { async toArray() { return rows.map((row) => ({ ...row })); } };
        },
    };

    const directoryApi = {
        async listSchools(domainId: string) {
            return domainId === DOMAIN
                ? [
                    { _id: SCHOOL_A, domainId: DOMAIN, name: '第一中学', staffUids: [OWNER, COPIER_A] },
                    { _id: SCHOOL_B, domainId: DOMAIN, name: '第二中学', staffUids: [COPIER_B] },
                ]
                : [];
        },
        async findStudentByUserId() { return null; },
    };

    installStub('../src/model/contest.ts', { __esModule: true, ...contestApi, default: contestApi });
    installStub('../src/model/document.ts', { __esModule: true, ...documentApi, default: documentApi });
    installStub('../src/model/problem.ts', { __esModule: true, default: {} });
    installStub('../src/model/training.ts', { __esModule: true });
    installStub('../src/model/user.ts', { __esModule: true, default: {} });
    installStub('../src/model/problem-access.ts', {
        __esModule: true,
        async assertProblemBankSelection(domainId: string, pids: number[], _user: unknown, grandfathered: number[] = []) {
            bankSelectionCalls.push({ domainId, pids: [...pids], grandfathered: [...grandfathered] });
            if (bankSelectionFailure) {
                const err = bankSelectionFailure;
                bankSelectionFailure = null;
                throw err;
            }
        },
    });
    installStub('../src/service/student-directory.ts', {
        __esModule: true,
        studentDirectory: () => directoryApi,
    });
    installStub('../src/service/server.ts', {
        __esModule: true,
        Handler: DraftTestHandler,
    });

    clearModule('../src/lib/staff-school-scope.ts');
    clearModule('../src/lib/teach-copy.ts');
    clearModule('../src/handler/set-draft.ts');

    const { routeNamed } = teachRoutes<DraftTestHandler & { post: (raw: unknown) => Promise<void> }>(
        requireFromTest('../src/handler/set-draft.ts'),
    );

    after(() => {
        for (const item of replaced.reverse()) {
            if (item.previous) requireFromTest.cache[item.resolved] = item.previous;
            else delete requireFromTest.cache[item.resolved];
        }
    });

    beforeEach(() => {
        contests.clear();
        problems.clear();
        editedPatches.length = 0;
        bankSelectionCalls.length = 0;
        bankSelectionFailure = null;
        addDraftCount = 0;
    });

    function makeActor(uid: number) {
        const perms = new Set<bigint>([
            PERM.PERM_CREATE_HOMEWORK,
            PERM.PERM_CREATE_CONTEST,
            PERM.PERM_CREATE_PROBLEM,
            PERM.PERM_VIEW_PROBLEM_BANK,
        ]);
        const privs = new Set<number>([PRIV.PRIV_USER_PROFILE]);
        return {
            _id: uid,
            hasPerm: (...wanted: bigint[]) => wanted.some((perm) => perms.has(perm)),
            hasPriv: (...wanted: number[]) => wanted.some((priv) => privs.has(priv)),
            own: (doc: { owner: number; maintainer?: number[] }, exact?: boolean) =>
                exact === true ? doc.owner === uid : doc.owner === uid || (doc.maintainer ?? []).includes(uid),
            _problemAclLoaded: true,
            _pidNamespaceAclLoaded: true,
            _problemAclDomainId: DOMAIN,
            _pidNamespaceAclDomainId: DOMAIN,
            _aclFencedPids: new Set<number>(),
            _maintainedPids: new Set<number>(),
            _authoredPids: new Set<number>(),
            _dataContributionPids: new Set<number>(),
            _tagContributionPids: new Set<number>(),
            _pidNamespaceManagerIds: new Set<string>(),
            _pidNamespaceEditAllIds: new Set<string>(),
            _ownsLegacyProblems: false,
        };
    }

    async function postDraft(uid: number, raw: Record<string, unknown>) {
        const route = routeNamed('set_draft_create');
        const handler = new route.HandlerClass();
        handler.user = makeActor(uid);
        handler.domain = { _id: DOMAIN };
        await handler.post(raw);
        return handler.response.body as { id: string; kind: string };
    }

    it('blocks direct copies of a conflicting ACM draft without discarding the original pools', async () => {
        const sourceId = new ObjectId();
        const setConfig = createDraftConfig('homework');
        const pools = [{ id: 'old', name: '旧池', kind: 'programming' as const, count: 1, pids: [1] }];
        setConfig.settings.codePolicy = 'acm';
        setConfig.settings.draw = { ...setConfig.settings.draw, enabled: true, quotas: null, pools };
        contests.set(sourceId.toHexString(), {
            _id: sourceId, docId: sourceId, domainId: DOMAIN, docType: 30, owner: OWNER,
            rule: 'homework', title: '原卷', content: '', pids: [1], setConfig,
            schoolShared: { sharedBy: OWNER, sharedAt: new Date(), schoolIds: [SCHOOL_A] },
        });
        assert.throws(() => copiedDraftUpdate({ pids: [1], setConfig }, 'homework'), /set_config_acm_draw/);
        await assert.rejects(postDraft(COPIER_A, { kind: 'homework', title: '副本', sourceId: sourceId.toHexString() }),
            (error: unknown) => error instanceof Error && error.name === 'ValidationError');
        assert.equal(addDraftCount, 0);
        assert.deepEqual(setConfig.settings.draw.pools, pools);
    });

    it('pre-filters codeEvaluationStatus=draft, incomplete structured-v1, and excluded setPoints, calls assertProblemBankSelection, and sanitizes setConfig', async () => {
        const fnSource = ['int solve() {', '  return 1;', '}', 'int main() { return solve(); }'].join('\n');
        const completeStmt = {
            schemaVersion: 1,
            locale: 'zh-CN',
            background: { state: 'absent', content: '' },
            description: { state: 'present', content: '求和。' },
            input: { state: 'present', content: '两个整数。' },
            output: { state: 'present', content: '一个整数。' },
            examples: { state: 'absent', items: [] },
            hints: { state: 'absent', content: '' },
        } as const;

        problems.set(1, {
            domainId: DOMAIN,
            docType: 10,
            docId: 1,
            pid: 'P1',
            title: '完整结构化题',
            owner: OWNER,
            hidden: false,
            problemKind: 'programming',
            statementFormat: 'structured-v1',
            programmingStatement: completeStmt,
            content: compileProgrammingStatement(completeStmt),
            config: { time: '1000ms', memory: '256m' },
        });
        problems.set(2, {
            domainId: DOMAIN,
            docType: 10,
            docId: 2,
            pid: 'P2',
            title: '函数草稿题',
            owner: OWNER,
            hidden: false,
            problemKind: 'function',
            codeEvaluationStatus: 'draft',
            config: {
                type: 'function',
                score: 100,
                langs: ['cc.cc17'],
                template: {
                    lang: 'cc.cc17',
                    source: fnSource,
                    sourceHash: templateSourceHash(fnSource),
                    publicRanges: [{ startLine: 3, endLine: 4 }],
                    regions: [{ id: 'r_draftfunc00000001', startLine: 0, endLine: 3, title: 'solve' }],
                },
                cases: [{ input: '1.in', output: '1.out' }],
            },
            data: [{ name: '1.in' }, { name: '1.out' }],
        });
        problems.set(3, {
            domainId: DOMAIN,
            docType: 10,
            docId: 3,
            pid: 'P3',
            title: '未完结结构化题',
            owner: OWNER,
            hidden: false,
            problemKind: 'programming',
            statementFormat: 'structured-v1',
            programmingStatement: { ...completeStmt, background: { state: 'undecided', content: '' } },
            content: 'raw',
            config: { time: '1000ms', memory: '256m' },
        });
        problems.set(4, {
            domainId: DOMAIN,
            docType: 10,
            docId: 4,
            pid: 'P4',
            title: '原卷已剔除题',
            owner: OWNER,
            hidden: false,
            problemKind: 'programming',
        });

        const base = createDraftConfig('homework');
        const sourceId = new ObjectId();
        contests.set(sourceId.toHexString(), {
            domainId: DOMAIN,
            docType: 30,
            _id: sourceId,
            docId: sourceId,
            owner: OWNER,
            rule: 'homework',
            title: '原作业',
            content: '原始说明',
            pids: [1, 2, 3, 4],
            schoolShared: { sharedBy: OWNER, sharedAt: new Date('2026-10-01T00:00:00.000Z'), schoolIds: [SCHOOL_A] },
            setConfig: {
                ...base,
                publication: 'published',
                revision: 5,
                settings: {
                    ...base.settings,
                    authorization: {
                        defaults: { problems: 'answer', records: 'self', scoreboard: true, afterEnd: true },
                        groups: [
                            {
                                groupId: '64b0000000000000000000bb',
                                problems: 'hidden',
                                records: 'self',
                                scoreboard: false,
                                afterEnd: false,
                            },
                        ],
                    },
                    experience: {
                        announcement: '原班级公告',
                        discussion: true,
                        allowSelfTest: false,
                        autoSaveBeforeEnd: false,
                        prohibitCodePaste: true,
                        showDisplayName: false,
                        showDifficulty: false,
                        hideTestCases: false,
                        hideTotalScore: false,
                    },
                    feedback: { ...base.settings.feedback, gradesReleased: true },
                    late: {
                        enabled: true,
                        onTimeAt: new Date('2026-10-15T00:00:00.000Z'),
                        rules: { 24: 0.5 },
                    },
                },
            },
            setPoints: {
                1: { points: 40, rawMax: 100 },
                2: { points: 20, rawMax: 100 },
                3: { points: 20, rawMax: 100 },
                4: { points: 20, rawMax: 100, excluded: true },
            },
            setTargetScore: 100,
        });

        // Cross-school teacher B cannot copy School A's shared set via /teach/draft.
        await assert.rejects(
            () => postDraft(COPIER_B, { kind: 'homework', title: '跨校复制', sourceId: sourceId.toHexString() }),
            (error: unknown) => error instanceof Error && error.name === 'ValidationError',
        );
        assert.equal(addDraftCount, 0);

        // Same-school teacher A copies cleanly.
        const created = await postDraft(COPIER_A, { kind: 'homework', title: '副本作业', sourceId: sourceId.toHexString() });
        assert.equal(created.kind, 'homework');
        assert.equal(bankSelectionCalls.length, 1);
        assert.deepEqual(bankSelectionCalls[0], { domainId: DOMAIN, pids: [1], grandfathered: [] });
        assert.equal(editedPatches.length, 1);

        const patch = editedPatches[0].patch;
        assert.deepEqual(patch.pids, [1]);
        assert.deepEqual(patch.setPoints, { 1: { points: 40, rawMax: 100 } });
        assert.equal(Object.values(patch.setPoints as Record<string, unknown>).includes(undefined), false);

        const copiedConfig = patch.setConfig as import('@hydrooj/common').SetConfig;
        assert.equal(Object.hasOwn(copiedConfig.settings, 'authorization'), false);
        assert.equal(copiedConfig.settings.feedback.gradesReleased, false);
        assert.deepEqual(copiedConfig.settings.late, { enabled: false });
        assert.equal(copiedConfig.settings.experience?.announcement, '');
        assert.equal(copiedConfig.settings.experience?.prohibitCodePaste, true);
    });

    it('aborts before creating a draft if assertProblemBankSelection fails', async () => {
        problems.set(1, {
            domainId: DOMAIN,
            docType: 10,
            docId: 1,
            pid: 'P1',
            title: '普通题',
            owner: OWNER,
            hidden: false,
            problemKind: 'programming',
        });
        const sourceId = new ObjectId();
        contests.set(sourceId.toHexString(), {
            domainId: DOMAIN,
            docType: 30,
            _id: sourceId,
            docId: sourceId,
            owner: OWNER,
            rule: 'homework',
            title: '原作业',
            content: '',
            pids: [1],
            setConfig: createDraftConfig('homework'),
            schoolShared: { sharedBy: OWNER, sharedAt: new Date('2026-10-01T00:00:00.000Z'), schoolIds: [SCHOOL_A] },
        });
        bankSelectionFailure = new Error('selection-gate-failed');
        await assert.rejects(
            () => postDraft(COPIER_A, { kind: 'homework', title: '副本', sourceId: sourceId.toHexString() }),
            /selection-gate-failed/,
        );
        assert.equal(addDraftCount, 0);
        assert.equal(editedPatches.length, 0);
    });

    it('A77: direct copy via /teach/draft preserves immediate objective feedback from a configured contest while new drafts default to after_deadline', async () => {
        problems.set(1, {
            domainId: DOMAIN,
            docType: 10,
            docId: 1,
            pid: 'P1',
            title: '客观题样例',
            owner: OWNER,
            hidden: false,
            problemKind: 'single',
        });
        const freshContest = createDraftConfig('contest');
        assert.deepEqual(freshContest.settings.feedback.objective, { when: 'after_deadline', reveal: 'full' });

        const sourceId = new ObjectId();
        const immediateConfig = {
            ...freshContest,
            publication: 'published' as const,
            revision: 3,
            settings: {
                ...freshContest.settings,
                feedback: {
                    ...freshContest.settings.feedback,
                    objective: { when: 'immediate' as const, reveal: 'full' as const },
                    gradesReleased: true,
                },
            },
        };
        contests.set(sourceId.toHexString(), {
            domainId: DOMAIN,
            docType: 30,
            _id: sourceId,
            docId: sourceId,
            owner: OWNER,
            rule: 'contest',
            title: '即时反馈比赛',
            content: '',
            pids: [1],
            setConfig: immediateConfig,
            schoolShared: { sharedBy: OWNER, sharedAt: new Date('2026-10-01T00:00:00.000Z'), schoolIds: [SCHOOL_A] },
        });

        const adminRoute = routeNamed('set_draft_create');
        const handler = new adminRoute.HandlerClass();
        const actor = makeActor(COPIER_A);
        const origHasPriv = actor.hasPriv;
        actor.hasPriv = (...wanted: number[]) => wanted.includes(PRIV.PRIV_EDIT_SYSTEM) || origHasPriv(...wanted);
        handler.user = actor;
        handler.domain = { _id: DOMAIN };
        await handler.post({ kind: 'contest', title: '比赛复制件', sourceId: sourceId.toHexString() });

        assert.equal(editedPatches.length, 1);
        const copiedConfig = editedPatches[0].patch.setConfig as import('@hydrooj/common').SetConfig;
        assert.deepEqual(copiedConfig.settings.feedback.objective, { when: 'immediate', reveal: 'full' });
        assert.equal(copiedConfig.settings.feedback.gradesReleased, false);
        // Legacy ACM contest copy also keeps immediate objective feedback.
        const legacyCopied = copiedDraftUpdate({ rule: 'acm', pids: [1] }, 'contest');
        assert.deepEqual(legacyCopied.setConfig.settings.feedback.objective, { when: 'immediate', reveal: 'full' });
        // Source remains untouched.
        assert.equal(immediateConfig.settings.feedback.gradesReleased, true);
    });

    it('P1 #75:T05A-1 / #107:T05-B-06: aligns canCreateTeachType, canCreateMap, canReadTeachCopy, and teach-list shared visibility with setCreateKindsAllowed', async () => {
        const teachPerms = requireFromTest('../src/lib/teach-permissions.ts') as typeof import('../src/lib/teach-permissions');
        const teachCopy = requireFromTest('../src/lib/teach-copy.ts') as typeof import('../src/lib/teach-copy');

        const teacherWithAllPerms = {
            _id: COPIER_A,
            hasPerm: (...wanted: bigint[]) => wanted.some((perm) => [
                PERM.PERM_CREATE_HOMEWORK,
                PERM.PERM_CREATE_CONTEST,
                PERM.PERM_CREATE_TRAINING,
            ].includes(perm)),
            hasPriv: (...wanted: number[]) => wanted.includes(PRIV.PRIV_USER_PROFILE),
            own: () => false,
        };
        const adminActor = {
            _id: 2,
            hasPerm: () => false,
            hasPriv: (...wanted: number[]) => wanted.includes(PRIV.PRIV_USER_PROFILE) || wanted.includes(PRIV.PRIV_EDIT_SYSTEM),
            own: () => false,
        };

        assert.equal(teachPerms.canCreateTeachType(teacherWithAllPerms, 'homework'), true);
        assert.equal(teachPerms.canCreateTeachType(teacherWithAllPerms, 'exam'), true);
        assert.equal(teachPerms.canCreateTeachType(teacherWithAllPerms, 'practice'), false);
        assert.equal(teachPerms.canCreateTeachType(teacherWithAllPerms, 'acm'), false);
        assert.equal(teachPerms.canCreateTeachType(teacherWithAllPerms, 'oi'), false);
        assert.deepEqual(teachCopy.canCreateMap(teacherWithAllPerms), {
            practice: false,
            homework: true,
            exam: true,
            acm: false,
            oi: false,
        });

        for (const t of ['practice', 'homework', 'exam', 'acm', 'oi'] as const) {
            assert.equal(teachPerms.canCreateTeachType(adminActor, t), true);
        }

        const sharedStamp = { sharedBy: OWNER, sharedAt: new Date('2026-10-01T00:00:00.000Z'), schoolIds: [SCHOOL_A] };
        const sharedAcm = { domainId: DOMAIN, docType: 30, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, rule: 'acm', title: '共享ACM', schoolShared: sharedStamp } as never;
        const sharedOi = { domainId: DOMAIN, docType: 30, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, rule: 'oi', title: '共享OI', schoolShared: sharedStamp } as never;
        const sharedPractice = { domainId: DOMAIN, docType: 40, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, kind: 'problem_set', title: '共享练习', schoolShared: sharedStamp } as never;
        const sharedContestSet = { domainId: DOMAIN, docType: 30, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, rule: 'contest', setConfig: createDraftConfig('contest'), title: '共享统一赛', schoolShared: sharedStamp } as never;
        const sharedHomework = { domainId: DOMAIN, docType: 30, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, rule: 'homework', title: '共享作业', schoolShared: sharedStamp } as never;

        assert.equal(teachCopy.canReadTeachCopy(teacherWithAllPerms, 'acm', sharedAcm, [SCHOOL_A]), false);
        assert.equal(teachCopy.canReadTeachCopy(teacherWithAllPerms, 'oi', sharedOi, [SCHOOL_A]), false);
        assert.equal(teachCopy.canReadTeachCopy(teacherWithAllPerms, 'practice', sharedPractice, [SCHOOL_A]), false);
        assert.equal(teachCopy.canReadTeachCopy(teacherWithAllPerms, 'exam', sharedContestSet, [SCHOOL_A]), false);
        assert.equal(teachCopy.canReadTeachCopy(teacherWithAllPerms, 'homework', sharedHomework, [SCHOOL_A]), true);
        assert.equal(teachCopy.canReadTeachCopy(adminActor, 'acm', sharedAcm, [SCHOOL_A]), true);
        assert.equal(teachCopy.canReadTeachCopy(adminActor, 'exam', sharedContestSet, [SCHOOL_A]), true);

        // Verify teach-list.ts shared filter hides legacy acm/oi & practice & configured contest for !privEditSystem
        const Module = requireFromTest('node:module') as { _load: (req: string, parent: NodeModule | null | undefined, main: boolean) => unknown };
        const prevLoad = Module._load;
        const listPath = requireFromTest.resolve('../src/handler/teach-list.ts');
        const prevListCache = requireFromTest.cache[listPath];
        const sharedExam = { domainId: DOMAIN, docType: 30, _id: new ObjectId(), docId: new ObjectId(), owner: OWNER, rule: 'exam', title: '共享考试', schoolShared: sharedStamp };
        const candidateContests: Array<Record<string, unknown>> = [sharedHomework, sharedExam, sharedAcm, sharedOi, sharedContestSet];
        const readField = (doc: Record<string, unknown>, path: string): unknown => {
            let cur: unknown = doc;
            for (const part of path.split('.')) {
                cur = cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[part] : undefined;
            }
            return cur;
        };
        const matchesFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
            for (const [k, v] of Object.entries(filter)) {
                if (k === '$or' && Array.isArray(v)) {
                    if (!v.some((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
                    continue;
                }
                if (k === '$and' && Array.isArray(v)) {
                    if (!v.every((sub) => matchesFilter(doc, sub as Record<string, unknown>))) return false;
                    continue;
                }
                const actual = readField(doc, k);
                if (v && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date)) {
                    const ops = v as Record<string, unknown>;
                    if ('$in' in ops && Array.isArray(ops.$in)) {
                        const arr = Array.isArray(actual) ? actual : [actual];
                        if (!arr.some((item) => ops.$in && (ops.$in as unknown[]).some((cand) => (cand instanceof ObjectId && item instanceof ObjectId ? cand.equals(item) : cand === item)))) return false;
                    }
                    if ('$ne' in ops && actual === ops.$ne) return false;
                    if ('$exists' in ops && (actual !== undefined) !== Boolean(ops.$exists)) return false;
                    continue;
                }
                if (v instanceof ObjectId && actual instanceof ObjectId) {
                    if (!v.equals(actual)) return false;
                } else if (actual !== v) {
                    return false;
                }
            }
            return true;
        };
        const recordedContestFilters: Array<Record<string, unknown>> = [];
        let practiceCountCalled = 0;
        let ListHandlerCtor: any;
        Module._load = function load(req, parent, main) {
            if (parent?.filename === listPath) {
                if (req === '../model/contest') {
                    return {
                        count: async (_d: string, filter: Record<string, unknown>) => {
                            recordedContestFilters.push(filter);
                            return candidateContests.filter((doc) => matchesFilter(doc, filter)).length;
                        },
                        getMulti: (_d: string, filter: Record<string, unknown>) => {
                            const rows = candidateContests.filter((doc) => matchesFilter(doc, filter));
                            return { sort: () => ({ limit: () => ({ toArray: async () => rows }) }) };
                        },
                    };
                }
                if (req === '../model/training') {
                    return {
                        count: async () => { practiceCountCalled += 1; return 0; },
                        getMulti: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
                    };
                }
                if (req === '../model/teach-collaborator') {
                    return {
                        TEACH_COLLAB_DOC_TYPE_CONTEST: 30,
                        TEACH_COLLAB_DOC_TYPE_TRAINING: 40,
                        listActiveDocIdsForUser: async () => [],
                        listActiveForUserAndContainers: async () => new Map(),
                    };
                }
                if (req === '../lib/practice-list') return { loadPracticeCardsForDocuments: async () => [] };
                if (req === '../model/user') return { __esModule: true, default: { getList: async () => ({}) } };
                if (req === '../lib/teach-list') {
                    return {
                        TEACH_LIST_PAGE_SIZE: 20,
                        teachListRow: () => ({}),
                        teachSharedRow: (doc: Record<string, unknown>) => ({ id: String(doc.docId), title: doc.title }),
                    };
                }
                if (req === '../lib/student-sets') return { serializeContestRow: () => ({}) };
                if (req === '../service/server') return { Handler: DraftTestHandler };
            }
            return prevLoad.call(this, req, parent, main);
        };
        try {
            delete requireFromTest.cache[listPath];
            const listMod = requireFromTest(listPath) as { apply: (c: { Route: (n: string, p: string, h: unknown) => void }) => Promise<void> };
            await listMod.apply({ Route: (_n, _p, h) => { ListHandlerCtor = h; } });
            const h = new ListHandlerCtor();
            h.user = teacherWithAllPerms;
            h.domain = { _id: DOMAIN };
            h.response = {};
            await h.get({ scope: 'shared', type: 'all', status: 'all' });
            assert.equal(practiceCountCalled, 0);
            assert.equal(recordedContestFilters.length > 0, true);
            assert.deepEqual(
                (h.response.body.sharedRows as Array<{ title: string }>).map((r) => r.title).sort(),
                ['共享作业', '共享考试'].sort(),
            );
            assert.equal(h.response.body.typeCounts.contest, 0);
            assert.equal(h.response.body.typeCounts.practice, 0);
            assert.equal(h.response.body.canCreate.practice, false);
            assert.equal(h.response.body.canCreate.acm, false);
            assert.equal(h.response.body.canCreate.oi, false);
        } finally {
            Module._load = prevLoad;
            if (prevListCache) requireFromTest.cache[listPath] = prevListCache;
            else delete requireFromTest.cache[listPath];
        }
    });

    it('refreshes stale copied setPoints rawMax from live problem config and data files instead of copying stale 100', async () => {
        problems.set(1, {
            domainId: DOMAIN,
            docType: 10,
            docId: 1,
            pid: 'P1',
            title: '25分编程题',
            owner: OWNER,
            hidden: false,
            problemKind: 'programming',
            config: 'type: default\nsubtasks:\n  - id: 1\n    score: 25\n',
            data: [{ name: '1.in' }, { name: '1.out' }],
        });
        const sourceId = new ObjectId();
        const sourceConfig = createDraftConfig('homework');
        sourceConfig.publication = 'published';
        contests.set(sourceId.toHexString(), {
            domainId: DOMAIN,
            docType: 30,
            _id: sourceId,
            docId: sourceId,
            owner: OWNER,
            rule: 'homework',
            title: '陈旧基数原卷',
            content: '',
            pids: [1],
            setConfig: sourceConfig,
            setPoints: { 1: { points: 25, rawMax: 100 } },
            schoolShared: { sharedBy: OWNER, sharedAt: new Date('2026-10-01T00:00:00.000Z'), schoolIds: [SCHOOL_A] },
        });
        await postDraft(COPIER_A, { kind: 'homework', title: '刷新副本', sourceId: sourceId.toHexString() });
        assert.equal(editedPatches.length, 1);
        assert.deepEqual(editedPatches[0].patch.setPoints, { 1: { points: 25, rawMax: 25 } });
    });
});
