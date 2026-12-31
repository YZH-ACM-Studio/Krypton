import Module from 'node:module';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { createDraftConfig, PERM, PRIV } from '@hydrooj/common';
import { ContestNotFoundError, NotFoundError, PermissionError, ValidationError } from '../src/error';
import { withStudentDirectory } from '../src/service/student-directory';

const HOUR = 60 * 60 * 1000;
const DOMAIN = 'selector-domain';
const STUDENT_UID = 301;
const ADMIN_UID = 2;

const paperPath = require.resolve('../src/handler/paper.ts');

interface StubState {
    contests: Map<string, any>;
    statuses: Map<string, any>;
    teams: Map<string, any>;
    roundsByTid: Map<string, any[]>;
    userGroups: string[];
    studentRecord: { _id: ObjectId; domainId: string; schoolId: ObjectId; studentId: string; realName: string; groupIds: ObjectId[]; boundUserId: number; boundAt: Date } | null;
    clientSession: any;
    hitsScopeOverride: ((domainId: string, tdoc: any, uid: number) => boolean) | null;
    activeCollaboratorTids: Set<string>;
    watchGateError: Error | null;
    selectResult: any;
    selectResultOverride: ((payload: any) => any) | null;
    selectError: Error | null;
    selectCalls: any[];
    selectStatusResult: any;
    selectStatusError: Error | null;
    selectStatusCalls: any[];
    unbindResult: any;
    unbindError: Error | null;
    unbindCalls: any[];
    closeSessionCalls: any[];
    closeSessionError: Error | null;
    deleteSessionCalls: string[];
    invalidateLockoutCalls: Array<{ domainId: string; uid: number }>;
    rebindCalls: any[];
    rebindResultOverride: ((input: any) => any) | null;
    attendCalls: any[];
    attendError: Error | null;
    markFinishedCalls: any[];
    switchEligResult: any;
    switchEligError: Error | null;
    reconcileCalls: any[];
    reconcileError: Error | null;
    latchFailedCalls: any[];
    oplogs: Array<{ event: string; payload: any }>;
    hasActiveExtendedTids: Set<string>;
    getMultiFilters: any[];
    roundsFindFilters: any[];
    statusFindFilters: any[];
    studentDirCalls: number;
    listGroupCalls: number;
    hitsScopeCalls: number;
    collabBatchCalls: number;
    teamBatchCalls: number;
    statusBatchCalls: number;
    throwOnMissingContestGet: boolean;
}

function createState(): StubState {
    const schoolId = new ObjectId('660000000000000000000001');
    const groupId = new ObjectId('660000000000000000000002');
    return {
        contests: new Map(),
        statuses: new Map(),
        teams: new Map(),
        roundsByTid: new Map(),
        userGroups: ['class-a'],
        studentRecord: {
            _id: new ObjectId('660000000000000000000003'),
            domainId: DOMAIN,
            schoolId,
            studentId: '20260001',
            realName: '测试考生',
            groupIds: [groupId],
            boundUserId: STUDENT_UID,
            boundAt: new Date(),
        },
        clientSession: null,
        hitsScopeOverride: null,
        activeCollaboratorTids: new Set(),
        watchGateError: null,
        selectResult: null,
        selectResultOverride: null,
        selectError: null,
        selectCalls: [],
        selectStatusResult: null,
        selectStatusError: null,
        selectStatusCalls: [],
        unbindResult: { status: 'unbound', sessionId: 'vs-multi' },
        unbindError: null,
        unbindCalls: [],
        closeSessionCalls: [],
        closeSessionError: null,
        deleteSessionCalls: [],
        invalidateLockoutCalls: [],
        rebindCalls: [],
        rebindResultOverride: null,
        attendCalls: [],
        attendError: null,
        markFinishedCalls: [],
        switchEligResult: { eligible: true, networkLockActive: false },
        switchEligError: null,
        reconcileCalls: [],
        reconcileError: null,
        latchFailedCalls: [],
        oplogs: [],
        hasActiveExtendedTids: new Set(),
        getMultiFilters: [],
        roundsFindFilters: [],
        statusFindFilters: [],
        studentDirCalls: 0,
        listGroupCalls: 0,
        hitsScopeCalls: 0,
        collabBatchCalls: 0,
        teamBatchCalls: 0,
        statusBatchCalls: 0,
        throwOnMissingContestGet: true,
    };
}

function makeActor(uid: number, perms: bigint[] = [], privs: number[] = [PRIV.PRIV_USER_PROFILE], extra: Record<string, unknown> = {}) {
    return {
        _id: uid,
        uname: `u${uid}`,
        group: [],
        hasPerm: (...wanted: bigint[]) => wanted.some((p) => perms.includes(p)),
        hasPriv: (...wanted: number[]) => wanted.some((p) => privs.includes(p)),
        own: (doc: { owner?: number; maintainer?: number[] }) => doc?.owner === uid || (doc?.maintainer ?? []).includes(uid),
        ...extra,
    };
}

function makeContest(partial: Record<string, unknown> = {}) {
    const now = Date.now();
    const tid = (partial.docId as ObjectId) ?? new ObjectId();
    return {
        _id: tid,
        docId: tid,
        domainId: DOMAIN,
        owner: 99,
        maintainer: [],
        title: '测试考试',
        content: '说明',
        rule: 'exam',
        vigilEnabled: true,
        entryMode: 'client_required',
        approvalMode: 'auto',
        lockdownMode: true,
        networkLockdownMode: false,
        beginAt: new Date(now - HOUR),
        endAt: new Date(now + HOUR),
        pids: [1001, 1002],
        assign: [],
        hidden: false,
        participantScopeMode: 'none',
        ...partial,
    };
}

function makeCursor(rows: any[]) {
    const cursor: any = {
        sort: () => cursor,
        limit: () => cursor,
        project: () => cursor,
        toArray: async () => [...rows],
    };
    return cursor;
}

describe('Req 2 exam-mode selector, select APIs, exclusive removal, and multi-contest finalize', () => {
    const moduleAny = Module as unknown as {
        _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
    };
    const originalLoad = moduleAny._load;
    const originalHydro = (global as any).Hydro;
    const originalApp = (global as any).app;
    let state: StubState;
    let paperMod: typeof import('../src/handler/paper');
    let routes: Record<string, any>;
    let routePaths: Record<string, string>;

    class StubHandler {
        domain = { _id: DOMAIN };
        user: any = makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST]);
        session: Record<string, any> = {};
        request: any = { params: {}, query: {}, body: {}, method: 'get', json: true };
        args: Record<string, any> = {};
        response: any = { status: 200, body: {} };
        checkPriv() {}
        checkPerm() {}
        url(name: string, kwargs?: Record<string, any>) {
            const prefix = `/d/${DOMAIN}`;
            if (name === 'exam_mode_home') return `${prefix}/exam-mode`;
            if (name === 'exam_mode_entry') return `${prefix}/exam-mode/${kwargs?.tid}`;
            if (name === 'paper_layout') return `${prefix}/paper/${kwargs?.tid}`;
            if (name === 'homework_detail') return `${prefix}/homework/${kwargs?.tid}`;
            if (name === 'contest_problemlist') return `${prefix}/contest/${kwargs?.tid}/problems`;
            if (name === 'set_round_control_status_paper') return `${prefix}/paper/${kwargs?.tid}/round/control-status`;
            return `${prefix}/${name}/${kwargs?.tid ?? ''}`;
        }
    }

    beforeEach(async () => {
        state = createState();
        routes = {};
        routePaths = {};
        delete require.cache[paperPath];

        (global as any).app = {
            get: (key: string) => {
                if (key !== 'db') return undefined;
                return {
                    collection: (name: string) => {
                        if (name === 'teach.collaborators') {
                            return { find: () => makeCursor([]) };
                        }
                        if (name !== 'contest.rounds') return undefined;
                        return {
                            find: (filter: any) => {
                                state.roundsFindFilters.push(filter);
                                const tids: ObjectId[] | null = filter?.tid?.$in ?? null;
                                const rows: any[] = [];
                                const pushFiltered = (tidObj: ObjectId, list: any[]) => {
                                    for (const r of list) {
                                        if (filter?.state && r.state !== filter.state) continue;
                                        if (filter?.effectiveDeadlineAt?.$gt && (!(r.effectiveDeadlineAt instanceof Date) || r.effectiveDeadlineAt <= filter.effectiveDeadlineAt.$gt)) {
                                            continue;
                                        }
                                        rows.push({ ...r, tid: tidObj });
                                    }
                                };
                                if (tids) {
                                    for (const t of tids) {
                                        pushFiltered(t, state.roundsByTid.get(t.toHexString()) ?? []);
                                    }
                                } else {
                                    for (const [hex, list] of state.roundsByTid.entries()) {
                                        pushFiltered(new ObjectId(hex), list);
                                    }
                                }
                                return makeCursor(rows);
                            },
                        };
                    },
                };
            },
        };

        (global as any).Hydro = {
            model: {
                vigilguard: {
                    clientSessionKeyFromSession: (session: any) => session?.sessionId || session?.sid || '',
                    currentClientSession: async (sid: string) => {
                        if (!sid || !state.clientSession || state.clientSession.sid !== sid) return null;
                        return state.clientSession;
                    },
                    isValidClientSessionForContest: async (sid: string, domainId: string, tid: ObjectId, uid: number) => {
                        if (!sid || !state.clientSession || state.clientSession.sid !== sid) return false;
                        return state.clientSession.domainId === domainId
                            && state.clientSession.uid === uid
                            && Boolean(state.clientSession.contestId?.equals?.(tid));
                    },
                    hitsParticipantScope: async (domainId: string, tdoc: any, uid: number) => {
                        state.hitsScopeCalls += 1;
                        if (state.hitsScopeOverride) return state.hitsScopeOverride(domainId, tdoc, uid);
                        if (tdoc.participantScopeMode === 'none' || !tdoc.participantScopeMode) return true;
                        if (!state.studentRecord) return false;
                        if (tdoc.participantScopeMode === 'schools') {
                            return (tdoc.participantSchoolIds || []).some((id: ObjectId) => id.equals(state.studentRecord!.schoolId));
                        }
                        if (tdoc.participantScopeMode === 'groups') {
                            return (tdoc.participantGroupIds || []).some((id: ObjectId) =>
                                state.studentRecord!.groupIds.some((g) => g.equals(id)),
                            );
                        }
                        return true;
                    },
                    effectiveContestAccess: async (domainId: string, tdoc: any, uid: number, sid?: string) => {
                        const scopeOk = await (global as any).Hydro.model.vigilguard.hitsParticipantScope(domainId, tdoc, uid);
                        if (!scopeOk) return { ok: false, reason: 'scope_miss' };
                        if (tdoc.entryMode === 'client_required' && sid !== undefined) {
                            const valid = await (global as any).Hydro.model.vigilguard.isValidClientSessionForContest(sid, domainId, tdoc.docId, uid);
                            if (!valid) return { ok: false, reason: 'client_only' };
                        }
                        return { ok: true };
                    },
                    rebindVigilClientSessionContest: async (input: any) => {
                        state.rebindCalls.push(input);
                        if (state.rebindResultOverride) return state.rebindResultOverride(input);
                        if (!state.clientSession) return { rebound: false, session: null, previousContestId: null, displacedCount: 0 };
                        const prev = state.clientSession.contestId ?? null;
                        if (input.expectedContestId !== undefined) {
                            const expHex = input.expectedContestId ? String(input.expectedContestId) : null;
                            const curHex = prev ? String(prev) : null;
                            if (expHex !== curHex) return { rebound: false, session: null, previousContestId: prev, displacedCount: 0 };
                        }
                        const nextOverrideIds = input.scopeOverrideContestIds !== undefined
                            ? (input.scopeOverrideContestIds ?? []).map((id: any) => new ObjectId(String(id)))
                            : (state.clientSession.scopeOverrideContestIds ?? (state.clientSession.scopeOverrideContestId ? [state.clientSession.scopeOverrideContestId] : []));
                        state.clientSession = {
                            ...state.clientSession,
                            contestId: input.contestId ? new ObjectId(String(input.contestId)) : null,
                            participationMode: input.contestId ? (input.role?.participationMode ?? 'individual') : 'individual',
                            teamId: input.contestId && input.role?.teamId ? new ObjectId(String(input.role.teamId)) : null,
                            teamRole: input.contestId ? (input.role?.role ?? 'individual') : 'none',
                            teamRevision: input.contestId ? (input.role?.teamRevision ?? null) : null,
                            capabilities: input.contestId ? (input.role?.capabilities ?? null) : null,
                            scopeOverride: nextOverrideIds.length > 0,
                            scopeOverrideContestId: nextOverrideIds[0] ?? null,
                            scopeOverrideContestIds: nextOverrideIds,
                        };
                        return { rebound: true, session: state.clientSession, previousContestId: prev, displacedCount: 0 };
                    },
                    deleteClientSessionByVigilSessionId: async (sessionId: string) => {
                        state.deleteSessionCalls.push(sessionId);
                        if (state.clientSession?.vigilSessionId === sessionId) state.clientSession = null;
                        return 1;
                    },
                    invalidateLockoutCache: async (domainId: string, uid: number) => {
                        state.invalidateLockoutCalls.push({ domainId, uid });
                    },
                },
            },
        };

        const decorators = require('@hydrooj/framework/decorators');
        const validator = require('@hydrooj/framework/validator');

        const contestStub = {
            get: async (domainId: string, tid: ObjectId) => {
                const found = state.contests.get(String(tid));
                if (!found && state.throwOnMissingContestGet) throw new ContestNotFoundError(domainId, tid);
                return found ?? null;
            },
            getMulti: (_domainId: string, filter: any) => {
                state.getMultiFilters.push(filter);
                const all = Array.from(state.contests.values()).filter((doc) => {
                    if (filter?.vigilEnabled === true && doc.vigilEnabled !== true) return false;
                    if (filter?.docId?.$in) {
                        const wanted = new Set(filter.docId.$in.map((id: ObjectId) => String(id)));
                        if (!wanted.has(String(doc.docId))) return false;
                    }
                    if (filter?.endAt?.$gte && (!(doc.endAt instanceof Date) || doc.endAt < filter.endAt.$gte)) return false;
                    if (filter?.endAt?.$lt && (!(doc.endAt instanceof Date) || doc.endAt >= filter.endAt.$lt)) return false;
                    if (filter?.beginAt?.$lte && (!(doc.beginAt instanceof Date) || doc.beginAt > filter.beginAt.$lte)) return false;
                    return true;
                });
                return makeCursor(all);
            },
            getMultiStatus: (_domainId: string, filter: any) => {
                state.statusBatchCalls += 1;
                const tids: ObjectId[] = filter?.docId?.$in ?? [];
                const uid = filter?.uid;
                const rows: any[] = [];
                for (const tid of tids) {
                    const row = state.statuses.get(`${tid.toHexString()}:${uid}`);
                    if (row) rows.push({ ...row, docId: tid, uid });
                }
                return makeCursor(rows);
            },
            getStatus: async (_domainId: string, tid: ObjectId, uid: number) => state.statuses.get(`${String(tid)}:${uid}`) ?? null,
            attend: async () => {},
            setStatus: async () => {},
            updateStatus: async () => {},
            getMultiClarification: async () => [],
            canShowScoreboardForUser: async () => false,
            canShowSelfRecordForUser: async () => false,
            isNotStarted: (tdoc: any) => tdoc.beginAt instanceof Date && Date.now() < tdoc.beginAt.getTime(),
            isOngoing: (tdoc: any, status?: { startAt?: Date }) => (tdoc.rule !== 'homework' || tdoc.duration <= 0 || !status || !!status.startAt)
                && tdoc.beginAt instanceof Date && tdoc.endAt instanceof Date && Date.now() >= tdoc.beginAt.getTime() && Date.now() < tdoc.endAt.getTime(),
            isDone: (tdoc: any) => tdoc.endAt instanceof Date && Date.now() >= tdoc.endAt.getTime(),
            isVigilEnabled: (tdoc: any) => tdoc?.vigilEnabled === true,
            isClientRequired: (tdoc: any) => tdoc?.entryMode === 'client_required',
            isClientFinished: (tsdoc: any) => Boolean(tsdoc?.clientFinishedAt),
            hasParticipantScope: (tdoc: any) => tdoc?.participantScopeMode === 'schools' || tdoc?.participantScopeMode === 'groups',
            getParticipationMode: (tdoc: any) => (tdoc?.participationMode === 'team' ? 'team' : 'individual'),
            usesAcmScoring: (tdoc: any) => tdoc?.rule === 'acm',
            isTeamBatchFinalizationPending: (tdoc: any) => tdoc?.teamBatchFinalizationPending === true,
            requirePublishedForStudent: (tdoc: any, bypass: boolean) => {
                if (!bypass && tdoc?.setConfig?.publication === 'draft') throw new ContestNotFoundError(DOMAIN, tdoc.docId);
            },
            markClientFinished: async (domainId: string, tid: ObjectId, uid: number, payload: any) => {
                state.markFinishedCalls.push({ domainId, tid: String(tid), uid, payload });
                const key = `${String(tid)}:${uid}`;
                const prev = state.statuses.get(key) ?? {};
                state.statuses.set(key, { ...prev, clientFinishedAt: new Date() });
            },
        };

        const hydroojStub = {
            localizeErrorParameter: (e: any) => e,
            localizedErrorText: (s: TemplateStringsArray, ...v: any[]) => s.reduce((acc, part, idx) => acc + part + (v[idx] ?? ''), ''),
            Context: class {},
            Handler: StubHandler,
            getProblemConfigErrorText: () => '',
            NotFoundError,
            OplogModel: {
                log: async (_h: any, event: string, payload: any) => {
                    state.oplogs.push({ event, payload });
                },
            },
            PaperDraftModel: {
                getDraftsForUser: async () => [],
                getDraft: async () => null,
                clearDrafts: async () => {},
            },
            param: decorators.param,
            parseProblemConfigObject: () => ({ type: 'default' }),
            parseStructuredRegionSubmission: () => ({}),
            PERM,
            PermissionError,
            PRIV,
            problemFingerprint: () => 'fp',
            ProblemModel: { get: async () => null },
            questionKindMap: () => ({}),
            route: decorators.route,
            Types: validator.Types,
            UserModel: {
                getListForRender: async () => ({}),
                listGroup: async () => {
                    state.listGroupCalls += 1;
                    return state.userGroups.map((name) => ({ name }));
                },
            },
            validateCompiledStructuredConfig: () => {},
            validateStructuredCodeJudgeConfig: () => {},
            ValidationError,
        };

        moduleAny._load = function (request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === '../service/server') {
                return { Handler: StubHandler, ConnectionHandler: StubHandler, subscribe: () => () => {} };
            }
            if (request === '../model/contest') return contestStub;
            if (request === '../model/contest-team') {
                return {
                    coll: {
                        find: (filter: any) => {
                            state.teamBatchCalls += 1;
                            const tids: ObjectId[] = filter?.contestId?.$in ?? [];
                            const uid = filter?.memberUids;
                            const rows: any[] = [];
                            for (const t of tids) {
                                const team = state.teams.get(`${t.toHexString()}:${uid}`);
                                if (team && team.active) rows.push(team);
                            }
                            return makeCursor(rows);
                        },
                    },
                    getTeamByMember: async (_d: string, tid: ObjectId, uid: number) => state.teams.get(`${String(tid)}:${uid}`) ?? null,
                    buildExamModeTeamContext: () => null,
                };
            }
            if (request === '../model/teach-collaborator') {
                return {
                    TEACH_COLLAB_DOC_TYPE_CONTEST: 30 as const,
                    teachCollaboratorDocTypeFor: () => 30 as const,
                    getForUser: async (domainId: string, docType: number, docId: ObjectId, uid: number) => {
                        expect(domainId).to.be.a('string');
                        expect(docType).to.equal(30);
                        return state.activeCollaboratorTids.has(docId.toHexString())
                            ? {
                                  domainId,
                                  docType,
                                  docId,
                                  uid,
                                  active: true,
                                  preset: 'viewer' as const,
                                  capabilities: ['view_set'],
                              }
                            : null;
                    },
                    listActiveForUserAndContainers: async (
                        domainId: string,
                        docType: number,
                        docIds: readonly ObjectId[],
                        uid: number,
                    ) => {
                        state.collabBatchCalls += 1;
                        expect(domainId).to.be.a('string');
                        expect(docType).to.equal(30);
                        expect(Array.isArray(docIds)).to.equal(true);
                        expect(Number.isSafeInteger(uid) && uid > 0).to.equal(true);
                        const map = new Map<string, { docId: ObjectId; uid: number; active: boolean }>();
                        for (const t of docIds) {
                            const hex = t.toHexString();
                            if (state.activeCollaboratorTids.has(hex)) {
                                map.set(hex, { docId: t, uid, active: true });
                            }
                        }
                        return map;
                    },
                };
            }
            if (request === '../model/contest-team-status') return { get: async () => null };
            if (request === '../model/contest-team-code') return { markNotified: async () => true };
            if (request === '../model/contest-team-gate') return { withContestTeamReadBoundary: (_d: string, _t: any, fn: any) => fn() };
            if (request === '../model/document') {
                return {
                    TYPE_CONTEST: 30,
                    collStatus: {
                        find: (filter: any) => {
                            state.statusFindFilters.push(filter);
                            const wantedIds = filter?.docId?.$in
                                ? new Set<string>(filter.docId.$in.map((id: ObjectId) => String(id)))
                                : null;
                            const rows: any[] = [];
                            for (const [key, val] of state.statuses.entries()) {
                                const [tidHex, uidStr] = key.split(':');
                                if (wantedIds && !wantedIds.has(tidHex)) continue;
                                if (Number(uidStr) !== filter?.uid) continue;
                                if (filter?.effectiveDeadlineAt?.$gt && (!(val.effectiveDeadlineAt instanceof Date) || val.effectiveDeadlineAt <= filter.effectiveDeadlineAt.$gt)) {
                                    continue;
                                }
                                if (filter?.paperFinalizedAt?.$exists === false && val.paperFinalizedAt !== undefined) continue;
                                rows.push({ ...val, docId: new ObjectId(tidHex), uid: Number(uidStr) });
                            }
                            return makeCursor(rows);
                        },
                        findOneAndUpdate: async (filter: any, update: any) => {
                            const key = `${String(filter.docId)}:${filter.uid}`;
                            const prev = state.statuses.get(key) ?? {};
                            const next = { ...prev, ...(update?.$set ?? {}) };
                            state.statuses.set(key, next);
                            return next;
                        },
                    },
                };
            }
            if (request === '../model/setting') return { SETTINGS_BY_KEY: { codeLang: { range: { cpp: 'C++' } } }, langs: {} };
            if (request === '../model/system') return { get: () => 128 * 1024 };
            if (request === '../model/record') return { default: { add: async () => new ObjectId(), get: async () => null, getMulti: () => makeCursor([]) } };
            if (request === '../model/task') return { default: { coll: { findOne: async () => null } } };
            if (request === '../model/discussion') return { getVnode: async () => null, getMulti: () => makeCursor([]), add: async () => new ObjectId() };
            if (request === '../model/manual-grade') return { markManualPending: async () => {} };
            if (request === '../model/set-round') return { isActiveSupplementRound: () => false, readParticipantRound: async () => null };
            if (request === '../model/builtin') return { PERM, PRIV };
            if (request === '../model/homework-access') return { assertHomeworkAccess: async () => {} };
            if (request === './set-permissions') return { assertSetCapability: async () => {}, isSetManager: () => false };
            if (request === './teach-permissions') {
                return { isActiveTeachCollaboratorForContestDoc: async (_d: string, _u: number, tdoc: any) => state.activeCollaboratorTids.has(String(tdoc?.docId)) };
            }
            if (request === '../lib/teach-access') {
                return { isActiveTeachCollaboratorForContestDoc: async (_d: string, _u: number, tdoc: any) => state.activeCollaboratorTids.has(String(tdoc?.docId)) };
            }
            if (request === '../lib/container-visibility' || request === './container-visibility') {
                return {
                    contestViewerClass: () => 'student',
                    decideContainerVisibility: async () => 'student',
                    loadTeacherContainerScope: async () => ({ uid: 0, courseContestIds: new Set(), collaboratorContestIds: new Set() }),
                    teacherSeesContest: () => true,
                };
            }
            if (request === '../lib/course-exam-gate' || request === './course-exam-gate') {
                return {
                    assertCourseExamWatchGate: async () => {
                        if (state.watchGateError) throw state.watchGateError;
                    },
                };
            }
            if (request === '../lib/contest-correction' || request === './contest-correction') {
                return {
                    allowsPostContestView: () => true,
                    getPostContestPracticeState: () => ({ open: false, eligible: false }),
                    hasActiveExtendedRound: async (tdoc: any) => state.hasActiveExtendedTids.has(String(tdoc?.docId)),
                    isPostContestPracticeRule: () => false,
                    resolveCanUsePostContestPractice: async () => false,
                    resolveContestAfterDeadline: async () => ({ open: false, latestBlockingDeadline: null, bufferEndAt: null }),
                    resolvePostContestPracticeState: async () => ({ open: false, closedBySetting: false, availableAt: null }),
                };
            }
            if (request === '../lib/set-student-state') {
                return {
                    attachExamControlToWorkspace: (ws: any, ctrl: any) => ({ ...ws, examControl: ctrl }),
                    loadSetStudentState: async () => null,
                    loadStudentExamControlProjection: async () => null,
                    parseOptionalExpectedControlVersion: () => undefined,
                    setWorkspaceState: () => ({ drafts: new Map(), journal: new Map(), lockedKinds: [] }),
                };
            }
            if (request === '../lib/set-participation-access') {
                const actual = originalLoad.call(moduleAny, request, parent, isMain) as any;
                return {
                    resolveActiveClientSessionState: actual.resolveActiveClientSessionState,
                    clientSessionMatchesContest: actual.clientSessionMatchesContest,
                    assertSetParticipation: async (handler: any, tdoc: any) => ({
                        status: state.statuses.get(`${String(tdoc.docId)}:${handler.user._id}`) ?? { attend: 1 },
                        sessionKey: handler.session?.sessionId ?? '',
                        hasClient: Boolean(state.clientSession?.contestId?.equals?.(tdoc.docId)),
                        clientOnlyView: false,
                    }),
                };
            }
            if (request === '../lib/issued-workspace') {
                return { workspaceEdition: async (_t: any, _u: any, _s: any, _r: any, pids: number[]) => ({ pids, views: null }) };
            }
            if (request === '../lib/workspace-files') {
                return { projectAndAbsolutizeStudentPdict: async () => ({}) };
            }
            if (request === '../lib/set-workspace') {
                return {
                    buildSetWorkspace: (opts: any) => ({
                        kind: opts.kind,
                        mode: opts.mode,
                        locked: null,
                        groups: [],
                        action: { canSubmit: true },
                        rules: { showDifficulty: false },
                        urls: opts.urls,
                    }),
                    scoreWorkspaceProblems: async (_pm: any, _d: string, _t: any, rows: any[]) => rows,
                };
            }
            if (request === '../lib/set-publication') {
                const actual = originalLoad.call(moduleAny, request, parent, isMain) as any;
                return { ...actual, setPracticeLink: async () => null };
            }
            if (request === '../lib/vigil-integration-attendance') {
                return {
                    ensureVigilContestParticipation: async (_h: any, domainId: string, contestId: string, uid: number) => {
                        state.attendCalls.push({ domainId, contestId, uid });
                        if (state.attendError) throw state.attendError;
                    },
                };
            }
            if (request === '../model/exam-control') {
                return {
                    assertParticipantCanWrite: async () => {},
                    assertParticipantCanOpenRound: async () => {},
                    recordExamParticipantEntry: async () => {},
                    getParticipantControl: async () => null,
                    verifyContestSwitchEndpointEligibility: async () => {
                        if (state.switchEligError) throw state.switchEligError;
                        return state.switchEligResult;
                    },
                    reconcileStudentMachineSwitchNetworkLock: async (input: any) => {
                        state.reconcileCalls.push(input);
                        if (state.reconcileError) throw state.reconcileError;
                        return { active: false, isSpare: false, adjusted: false, releasedEndpoints: [], pendingReleaseEndpoints: [], networkWindow: null };
                    },
                    latchMachineSwitchLockApplyFailed: async (input: any) => {
                        state.latchFailedCalls.push(input);
                    },
                };
            }
            if (request === '../lib/legacy-paper-start') {
                return { startLegacyClock: async () => ({ startAt: new Date(), wroteStart: true }) };
            }
            if (request === './vigil-integration') {
                return {
                    syncOpenedVigilRound: async () => {},
                    resolveVigilStudentControlProjection: async () => ({
                        controlVersion: 0,
                        paused: false,
                        seatLabel: null,
                        effectiveDeadlineAt: null,
                        baseDeadlineAt: null,
                        roundNo: null,
                        closeReason: null,
                    }),
                };
            }
            if (request === '../service/vigil-bridge') {
                return {
                    classifyVigilBridgeFailure: (error: any) => ({
                        error: error instanceof Error ? error.message : String(error),
                        ...(typeof error?.status === 'number' ? { httpStatus: error.status } : {}),
                        ...(typeof error?.detailReason === 'string' ? { detailReason: error.detailReason } : {}),
                        ...(typeof error?.detailMessage === 'string' ? { detailMessage: error.detailMessage } : {}),
                    }),
                    closeSessionOnVigil: async (
                        ojContestId: string,
                        sessionId: string,
                        closeReason: string,
                        options?: { ojDomainId?: string; throwOnError?: boolean },
                    ) => {
                        state.closeSessionCalls.push({ ojContestId, sessionId, closeReason, ...(options ? { options } : {}) });
                        if (state.closeSessionError && options?.throwOnError) {
                            throw state.closeSessionError;
                        }
                    },
                    selectContestOnVigil: async (payload: any) => {
                        state.selectCalls.push(payload);
                        if (state.selectResultOverride) return await state.selectResultOverride(payload);
                        if (state.selectError) throw state.selectError;
                        return state.selectResult;
                    },
                    getSelectStatusOnVigil: async (query: any) => {
                        state.selectStatusCalls.push(query);
                        if (state.selectStatusError) throw state.selectStatusError;
                        return state.selectStatusResult;
                    },
                    unbindContestOnVigil: async (payload: any) => {
                        state.unbindCalls.push(payload);
                        if (state.unbindError) throw state.unbindError;
                        return state.unbindResult;
                    },
                    syncStudentPersonalDeadlineOnVigil: async () => ({ ok: true, synced: true }),
                };
            }
            if (request === './contest') {
                return {
                    bindContestWorkspacePaperBridge: () => {},
                    buildWorkspaceUrls: (_url: any, opts: any) => ({
                        back: opts.mode === 'client' ? null : '/problem-sets',
                        overview: `/paper/${opts.tid}`,
                        start: null,
                        draftList: null,
                        draftUpsert: null,
                        lockKind: null,
                        submitCode: null,
                        finalize: null,
                        practice: null,
                    }),
                    canManageWorkspaceContainer: () => false,
                    ContestFileDownloadHandler: StubHandler,
                    ContestPrintHandler: StubHandler,
                    ContestProblemListHandler: StubHandler,
                    ContestScoreboardHandler: StubHandler,
                    hideAssignRestrictedContest: async () => {},
                    workspaceJournal: () => new Map(),
                    workspaceMessages: () => ({ announcements: [], clarifications: [] }),
                    workspaceProblemInput: (pid: number) => ({ pid, title: `P${pid}`, kind: 'programming', judged: true }),
                    workspaceTeamOf: () => null,
                };
            }
            if (request === './discussion') return { DiscussionDetailHandler: StubHandler };
            if (request === './problem') return { ProblemDetailHandler: StubHandler, ProblemSubmitHandler: StubHandler };
            if (request === './record') return { RecordDetailHandler: StubHandler, RecordListHandler: StubHandler };
            return originalLoad.call(moduleAny, request, parent, isMain);
        };

        paperMod = require('../src/handler/paper');
        await paperMod.apply({
            Route: (name: string, path: string, Cls: any) => {
                routes[name] = Cls;
                routePaths[name] = path;
            },
            Connection: () => {},
            inject: async (_deps: any, cb: any) => cb({
                Route: (name: string, path: string, Cls: any) => {
                    routes[name] = Cls;
                    routePaths[name] = path;
                },
            }),
        } as any);
    });

    afterEach(() => {
        moduleAny._load = originalLoad;
        (global as any).Hydro = originalHydro;
        (global as any).app = originalApp;
        delete require.cache[paperPath];
        delete require.cache[require.resolve('../src/lib/set-participation-access')];
    });

    function runWithStudentDir<T>(fn: () => Promise<T>): Promise<T> {
        const dir: any = {
            findStudentByUserId: async () => {
                state.studentDirCalls += 1;
                return state.studentRecord;
            },
        };
        return withStudentDirectory(dir, fn);
    }

    function instantiateRoute(name: string) {
        const RouteHandler = routes[name];
        return new RouteHandler();
    }

    it('registers POST /api/exam-mode/select and GET /api/exam-mode/select-status routes', () => {
        expect(routePaths.exam_mode_select).to.equal('/api/exam-mode/select');
        expect(routePaths.exam_mode_select_status).to.equal('/api/exam-mode/select-status');
        expect(typeof routes.exam_mode_select).to.equal('function');
        expect(typeof routes.exam_mode_select_status).to.equal('function');
    });

    it('ExamModeHomeHandler returns authoritative eligible contests for students with all required fields and strict isolation', async () => {
        const now = Date.now();
        const tidBound = new ObjectId();
        const tidReady = new ObjectId();
        const tidUpcoming = new ObjectId();
        const tidFinished = new ObjectId();
        const tidExtended = new ObjectId();
        const tidHidden = new ObjectId();
        const tidDraft = new ObjectId();
        const tidNonVigil = new ObjectId();
        const tidWrongAssign = new ObjectId();
        const tidWrongScope = new ObjectId();
        const tidScopeOverride = new ObjectId();
        const tidTeamNoMember = new ObjectId();
        const tidTeamMember = new ObjectId();

        state.contests.set(tidBound.toHexString(), makeContest({
            docId: tidBound,
            title: '当前已进入考试',
            rule: 'acm',
            approvalMode: 'strict',
            lockdownMode: true,
            networkLockdownMode: true,
        }));
        state.contests.set(tidReady.toHexString(), makeContest({
            docId: tidReady,
            title: '候考可进场考试',
            rule: 'exam',
            beginAt: new Date(now + 20 * 60_000),
            endAt: new Date(now + 2 * HOUR),
            clientLoginBlockBeforeMinutes: 60,
            approvalMode: 'auto',
            lockdownMode: false,
        }));
        state.contests.set(tidUpcoming.toHexString(), makeContest({
            docId: tidUpcoming,
            title: '稍后开考',
            beginAt: new Date(now + 5 * HOUR),
            endAt: new Date(now + 7 * HOUR),
            clientLoginBlockBeforeMinutes: 60,
        }));
        state.contests.set(tidFinished.toHexString(), makeContest({
            docId: tidFinished,
            title: '已主动交卷考试',
            beginAt: new Date(now - HOUR),
            endAt: new Date(now + HOUR),
        }));
        state.contests.set(tidExtended.toHexString(), makeContest({
            docId: tidExtended,
            title: '个人延期考试',
            rule: 'exam',
            beginAt: new Date(now - 3 * HOUR),
            endAt: new Date(now - HOUR),
        }));
        state.contests.set(tidHidden.toHexString(), makeContest({ docId: tidHidden, title: '隐藏考试', hidden: true }));
        state.contests.set(tidDraft.toHexString(), makeContest({
            docId: tidDraft,
            title: '草稿试卷',
            setConfig: createDraftConfig('exam'),
        }));
        state.contests.set(tidNonVigil.toHexString(), makeContest({ docId: tidNonVigil, title: '非监考比赛', vigilEnabled: false }));
        state.contests.set(tidWrongAssign.toHexString(), makeContest({ docId: tidWrongAssign, title: '非目标班级', assign: ['class-b'] }));
        state.contests.set(tidWrongScope.toHexString(), makeContest({
            docId: tidWrongScope,
            title: '非目标学校',
            participantScopeMode: 'schools',
            participantSchoolIds: [new ObjectId()],
        }));
        state.contests.set(tidScopeOverride.toHexString(), makeContest({
            docId: tidScopeOverride,
            title: '单场特批考试',
            participantScopeMode: 'schools',
            participantSchoolIds: [new ObjectId()],
        }));
        state.contests.set(tidTeamNoMember.toHexString(), makeContest({
            docId: tidTeamNoMember,
            title: '无队伍团队赛',
            rule: 'acm',
            participationMode: 'team',
        }));
        state.contests.set(tidTeamMember.toHexString(), makeContest({
            docId: tidTeamMember,
            title: '已入队团队赛',
            rule: 'acm',
            participationMode: 'team',
        }));

        state.statuses.set(`${tidBound.toHexString()}:${STUDENT_UID}`, { attend: 1 });
        state.statuses.set(`${tidFinished.toHexString()}:${STUDENT_UID}`, { attend: 1, clientFinishedAt: new Date(now - 60_000) });
        state.statuses.set(`${tidExtended.toHexString()}:${STUDENT_UID}`, {
            attend: 1,
            startAt: new Date(now - 2 * HOUR),
            effectiveDeadlineAt: new Date(now + 30 * 60_000),
        });
        state.teams.set(`${tidTeamMember.toHexString()}:${STUDENT_UID}`, {
            teamId: new ObjectId(),
            contestId: tidTeamMember,
            name: 'Team 1',
            captainUid: STUDENT_UID,
            memberUids: [STUDENT_UID],
            active: true,
            revision: 1,
        });
        state.clientSession = {
            sid: 'sid-home',
            vigilSessionId: 'vs-home',
            domainId: DOMAIN,
            uid: STUDENT_UID,
            contestId: tidBound,
            machineId: 'm_11111111111111111111',
            scopeOverride: true,
            scopeOverrideContestId: tidScopeOverride,
        };

        await runWithStudentDir(async () => {
            const home = instantiateRoute('exam_mode_home');
            home.session = { sessionId: 'sid-home' };
            await home.get({ domainId: DOMAIN });

            expect(home.response.template).to.equal('exam_mode_home.html');
            expect(home.response.body.hasClientSession).to.equal(true);
            expect(home.response.body.currentContestId).to.equal(tidBound.toHexString());
            expect(home.response.body.exams).to.equal(home.response.body.contests);

            const byId = new Map<string, any>(home.response.body.contests.map((c: any) => [String(c.docId), c]));
            expect(Array.from(byId.keys())).to.have.members([
                tidBound.toHexString(),
                tidReady.toHexString(),
                tidUpcoming.toHexString(),
                tidFinished.toHexString(),
                tidExtended.toHexString(),
                tidScopeOverride.toHexString(),
                tidTeamMember.toHexString(),
            ]);

            // Excluded items never leak
            for (const excluded of [tidHidden, tidDraft, tidNonVigil, tidWrongAssign, tidWrongScope, tidTeamNoMember]) {
                expect(byId.has(excluded.toHexString()), `should exclude ${excluded.toHexString()}`).to.equal(false);
            }

            // Current bound comes first and carries all metadata
            expect(String(home.response.body.contests[0].docId)).to.equal(tidBound.toHexString());
            expect(byId.get(tidBound.toHexString())).to.include({
                rule: 'acm',
                approvalMode: 'strict',
                lockdownMode: true,
                networkLockdownMode: true,
                attended: true,
                isClientFinished: false,
                inWindow: true,
                entryReady: true,
                isCurrentBound: true,
            });

            // Waiting window exam: not inWindow yet, but entryReady=true with entryReadyAt ISO
            expect(byId.get(tidReady.toHexString())).to.include({
                inWindow: false,
                entryReady: true,
                isCurrentBound: false,
            });
            expect(byId.get(tidReady.toHexString()).entryReadyAt).to.be.a('string');

            // Upcoming beyond beforeMin window: entryReady=false
            expect(byId.get(tidUpcoming.toHexString())).to.include({
                inWindow: false,
                entryReady: false,
            });

            // Client-finished exam remains visible in selector with isClientFinished=true and entryReady=false
            expect(byId.get(tidFinished.toHexString())).to.include({
                isClientFinished: true,
                entryReady: false,
            });

            // Extended exam past global endAt is active with personalEndAt
            expect(byId.get(tidExtended.toHexString()).inWindow).to.equal(true);
            expect(byId.get(tidExtended.toHexString()).entryReady).to.equal(true);
            expect(byId.get(tidExtended.toHexString()).personalEndAt).to.be.a('string');
        });
    });

    it('admits a bound and enrolled timed homework student before their personal clock starts', async () => {
        const tid = new ObjectId();
        const doc = makeContest({ docId: tid, rule: 'homework', duration: 1 });
        state.contests.set(String(tid), doc);
        state.statuses.set(`${tid}:${STUDENT_UID}`, { attend: 1 });
        await runWithStudentDir(async () => {
            state.clientSession = {
                sid: 'sid-h', vigilSessionId: 'vs-h', domainId: DOMAIN, uid: STUDENT_UID, contestId: tid, machineId: 'm_11111111111111111111',
            };
            const start = instantiateRoute('exam_mode_start');
            start.session = { sessionId: 'sid-h' };
            start.request = { params: { tid: tid.toHexString() }, query: {}, body: {}, method: 'post' };
            await start.post(DOMAIN, tid);
            expect(start.response.body.started).to.equal(true);
            expect(start.response.body.startAt).to.be.instanceOf(Date);
        });
    });

    it('decorateExamMode and PaperLayoutHandler ignore legacy exclusive:true, attach switchContests and return-to-selector URL', async () => {
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        const tidHidden = new ObjectId();
        const tidFinished = new ObjectId();

        // Legacy exclusive: true on DB doc MUST NOT suppress switcher
        const docA = makeContest({
            docId: tidA,
            title: '考试 A',
            rule: 'acm',
            exclusive: true,
        });
        const docB = makeContest({
            docId: tidB,
            title: '考试 B',
            rule: 'exam',
            exclusive: true,
        });
        state.contests.set(tidA.toHexString(), docA);
        state.contests.set(tidB.toHexString(), docB);
        state.contests.set(tidHidden.toHexString(), makeContest({ docId: tidHidden, title: '隐藏考试', hidden: true }));
        state.contests.set(tidFinished.toHexString(), makeContest({ docId: tidFinished, title: '已完结考试' }));
        state.statuses.set(`${tidA.toHexString()}:${STUDENT_UID}`, { attend: 1 });
        state.statuses.set(`${tidB.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: new Date(Date.now() - 10 * 60_000) });
        state.statuses.set(`${tidFinished.toHexString()}:${STUDENT_UID}`, { attend: 1, clientFinishedAt: new Date() });

        await runWithStudentDir(async () => {
            // 1. ExamModeEntryHandler for ACM with legacy exclusive: true
            state.clientSession = {
                sid: 'sid-a',
                vigilSessionId: 'vs-a',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidA,
                machineId: 'm_11111111111111111111',
            };
            const entry = instantiateRoute('exam_mode_entry');
            entry.session = { sessionId: 'sid-a' };
            entry.request = { params: { tid: tidA.toHexString() }, query: {}, body: {}, method: 'get' };
            await entry.get(DOMAIN, tidA);

            expect(entry.response.body.examMode.exclusive).to.equal(undefined);
            expect(entry.response.body.examMode.urls.selector).to.equal('/exam-mode');
            expect(entry.response.body.examMode.switchContests).to.deep.equal([
                { id: tidB.toHexString(), title: '考试 B' },
            ]);

            // 2. PaperLayoutHandler (/paper/:tid) in client mode attaches examMode switcher + back=/d/<domain>/exam-mode
            state.clientSession = {
                sid: 'sid-b',
                vigilSessionId: 'vs-b',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidB,
                machineId: 'm_11111111111111111111',
            };
            const layout = instantiateRoute('paper_layout');
            layout.session = { sessionId: 'sid-b' };
            layout.tid = tidB;
            layout.tdoc = docB;
            layout.tsdoc = state.statuses.get(`${tidB.toHexString()}:${STUDENT_UID}`);
            layout.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get' };
            await layout.get();

            expect(layout.response.template).to.equal('exam_paper.html');
            expect(layout.response.body.workspace.mode).to.equal('client');
            expect(layout.response.body.workspace.urls.back).to.equal(`/d/${DOMAIN}/exam-mode`);
            expect(layout.response.body.examMode.enabled).to.equal(true);
            expect(layout.response.body.examMode.exclusive).to.equal(undefined);
            expect(layout.response.body.examMode.urls.selector).to.equal('/exam-mode');
            expect(layout.response.body.examMode.switchContests).to.deep.equal([
                { id: tidA.toHexString(), title: '考试 A' },
            ]);

            // 2b. PaperLayoutHandler.getConfigured (/paper/:tid with setConfig) in client mode also attaches examMode + back
            const docConfigured = makeContest({
                docId: tidB,
                title: '新版试卷 B',
                rule: 'exam',
                exclusive: true,
                setConfig: { ...createDraftConfig('exam'), publication: 'published' },
            });
            const cfgLayout = instantiateRoute('paper_layout');
            cfgLayout.session = { sessionId: 'sid-b' };
            cfgLayout.tid = tidB;
            cfgLayout.tdoc = docConfigured;
            cfgLayout.tsdoc = state.statuses.get(`${tidB.toHexString()}:${STUDENT_UID}`);
            cfgLayout.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get', json: false };
            await cfgLayout.getConfigured();

            expect(cfgLayout.response.template).to.equal('exam_paper.html');
            expect(cfgLayout.response.body.workspace.mode).to.equal('client');
            expect(cfgLayout.response.body.workspace.urls.back).to.equal(`/d/${DOMAIN}/exam-mode`);
            expect(cfgLayout.response.body.examMode.enabled).to.equal(true);
            expect(cfgLayout.response.body.examMode.urls.selector).to.equal('/exam-mode');
            expect(cfgLayout.response.body.examMode.switchContests).to.deep.equal([
                { id: tidA.toHexString(), title: '考试 A' },
            ]);

            // 2c. PaperLayoutHandler JSON refresh poll skips examMode switcher DB scan
            const filtersBeforeJsonPoll = state.getMultiFilters.length;
            const jsonPoll = instantiateRoute('paper_layout');
            jsonPoll.session = { sessionId: 'sid-b' };
            jsonPoll.tid = tidB;
            jsonPoll.tdoc = docConfigured;
            jsonPoll.tsdoc = state.statuses.get(`${tidB.toHexString()}:${STUDENT_UID}`);
            jsonPoll.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get', json: true };
            await jsonPoll.getConfigured();
            expect(jsonPoll.response.body.examMode).to.equal(undefined);
            expect(state.getMultiFilters.length).to.equal(filtersBeforeJsonPoll);

            // 3. PaperLayoutHandler in normal browser mode does NOT attach examMode
            state.clientSession = null;
            const browserLayout = instantiateRoute('paper_layout');
            browserLayout.session = {};
            browserLayout.tid = tidB;
            browserLayout.tdoc = { ...docB, entryMode: 'open' };
            browserLayout.tsdoc = state.statuses.get(`${tidB.toHexString()}:${STUDENT_UID}`);
            browserLayout.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get', json: false };
            await browserLayout.get();
            expect(browserLayout.response.body.workspace.mode).to.equal('browser');
            expect(browserLayout.response.body.examMode).to.equal(undefined);
        });
    });

    it('redirects unbound or cross-contest direct visits to /exam-mode/:tid back to /exam-mode while allowing admin preview', async () => {
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        state.contests.set(tidA.toHexString(), makeContest({ docId: tidA, title: '考试 A', rule: 'acm' }));
        state.contests.set(tidB.toHexString(), makeContest({
            docId: tidB,
            title: '考试 B',
            rule: 'exam',
            setConfig: { ...createDraftConfig('exam'), publication: 'published' },
        }));

        await runWithStudentDir(async () => {
            // 1. Unbound client session (contestId: null) -> redirects to /exam-mode
            state.clientSession = {
                sid: 'sid-unbound',
                vigilSessionId: 'vs-unbound',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_11111111111111111111',
            };
            const unbound = instantiateRoute('exam_mode_entry');
            unbound.session = { sessionId: 'sid-unbound' };
            unbound.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get' };
            await unbound.get(DOMAIN, tidB);
            expect(unbound.response.redirect).to.equal(`/d/${DOMAIN}/exam-mode`);

            // 2. Cross-contest client session (bound to A, visiting B) -> redirects to /exam-mode
            state.clientSession = {
                sid: 'sid-cross',
                vigilSessionId: 'vs-cross',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidA,
                machineId: 'm_11111111111111111111',
            };
            const cross = instantiateRoute('exam_mode_entry');
            cross.session = { sessionId: 'sid-cross' };
            cross.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get' };
            await cross.get(DOMAIN, tidB);
            expect(cross.response.redirect).to.equal(`/d/${DOMAIN}/exam-mode`);

            // 3. Matching bound client session -> enters normally (setConfig redirects to paper_layout)
            state.clientSession = {
                sid: 'sid-match',
                vigilSessionId: 'vs-match',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidB,
                machineId: 'm_11111111111111111111',
            };
            const matched = instantiateRoute('exam_mode_entry');
            matched.session = { sessionId: 'sid-match' };
            matched.request = { params: { tid: tidB.toHexString() }, query: {}, body: {}, method: 'get' };
            await matched.get(DOMAIN, tidB);
            expect(matched.response.redirect).to.equal(`/d/${DOMAIN}/paper/${tidB.toHexString()}`);

            // 4. Admin without bound session -> previews rather than bouncing to /exam-mode
            state.clientSession = null;
            const adminEntry = instantiateRoute('exam_mode_entry');
            adminEntry.user = makeActor(ADMIN_UID, [PERM.PERM_EDIT_CONTEST], [PRIV.PRIV_USER_PROFILE, PRIV.PRIV_EDIT_SYSTEM]);
            adminEntry.request = { params: { tid: tidA.toHexString() }, query: {}, body: {}, method: 'get' };
            await adminEntry.get(DOMAIN, tidA);
            expect(adminEntry.response.redirect).to.equal(undefined);
            expect(adminEntry.response.body.previewMode).to.equal(true);
        });
    });

    it('POST /api/exam-mode/select validates eligibility, forwards pending/takeover/rejected, and atomically binds + reconciles on bound', async () => {
        const tidA = new ObjectId();
        const tidFinished = new ObjectId();
        const tidTooEarly = new ObjectId();
        const now = Date.now();

        state.contests.set(tidA.toHexString(), makeContest({ docId: tidA, title: '正式考试 A' }));
        state.contests.set(tidFinished.toHexString(), makeContest({ docId: tidFinished, title: '已结束考试' }));
        state.contests.set(tidTooEarly.toHexString(), makeContest({
            docId: tidTooEarly,
            title: '未到入场时间',
            beginAt: new Date(now + 4 * HOUR),
            endAt: new Date(now + 6 * HOUR),
            clientLoginBlockBeforeMinutes: 60,
        }));
        state.statuses.set(`${tidFinished.toHexString()}:${STUDENT_UID}`, { attend: 1, clientFinishedAt: new Date() });

        await runWithStudentDir(async () => {
            // 1. Rejects without client session
            const noSess = instantiateRoute('exam_mode_select');
            noSess.request = { body: { tid: tidA.toHexString() }, query: {}, params: {}, method: 'post' };
            await noSess.post();
            expect(noSess.response.status).to.equal(403);
            expect(noSess.response.body).to.include({ ok: false, status: 'rejected', reason: 'client_session_required' });
            expect(state.selectCalls).to.have.length(0);

            state.clientSession = {
                sid: 'sid-select',
                vigilSessionId: 'vs-select',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
                clientProtocolVersion: 2,
                scopeOverride: false,
            };

            // 2. Rejects locally on clientFinished without calling Vigil
            const fin = instantiateRoute('exam_mode_select');
            fin.session = { sessionId: 'sid-select' };
            fin.request = { body: { tid: tidFinished.toHexString() }, query: {}, params: {}, method: 'post' };
            await fin.post();
            expect(fin.response.status).to.equal(403);
            expect(fin.response.body).to.include({ ok: false, status: 'rejected', reason: 'student_finished' });
            expect(state.selectCalls).to.have.length(0);

            // 3. Rejects locally before entry window without calling Vigil
            const early = instantiateRoute('exam_mode_select');
            early.session = { sessionId: 'sid-select' };
            early.request = { body: { tid: tidTooEarly.toHexString() }, query: {}, params: {}, method: 'post' };
            await early.post();
            expect(early.response.status).to.equal(403);
            expect(early.response.body).to.include({ ok: false, status: 'rejected', reason: 'not_in_window' });
            expect(early.response.body.entryReadyAt).to.be.a('string');
            expect(state.selectCalls).to.have.length(0);

            // 4. Forwards pending_approval without local rebind
            state.selectResult = { status: 'pending_approval', requestId: 'app_123', ojContestId: tidA.toHexString() };
            const pending = instantiateRoute('exam_mode_select');
            pending.session = { sessionId: 'sid-select' };
            pending.request = { body: { tid: tidA.toHexString() }, query: {}, params: {}, method: 'post' };
            await pending.post();
            expect(pending.response.status).to.equal(200);
            expect(pending.response.body).to.deep.equal({
                ok: true,
                status: 'pending_approval',
                requestId: 'app_123',
                tid: tidA.toHexString(),
            });
            expect(state.rebindCalls).to.have.length(0);

            // 5. Forwards takeover_required without local rebind
            state.selectResult = {
                status: 'takeover_required',
                previousMachineId: 'm_bbbbbbbbbbbbbbbbbbbb',
                takeoverSessionId: 'vs-old-captain',
                reason: 'captain_active_elsewhere',
            };
            const takeover = instantiateRoute('exam_mode_select');
            takeover.session = { sessionId: 'sid-select' };
            takeover.request = { body: { tid: tidA.toHexString() }, query: {}, params: {}, method: 'post' };
            await takeover.post();
            expect(takeover.response.status).to.equal(200);
            expect(takeover.response.body).to.include({
                ok: true,
                status: 'takeover_required',
                previousMachineId: 'm_bbbbbbbbbbbbbbbbbbbb',
                takeoverSessionId: 'vs-old-captain',
                tid: tidA.toHexString(),
            });
            expect(state.rebindCalls).to.have.length(0);

            // 6. Bound outcome atomically rebinds, updates session.examContestId, enrolls, and reconciles network lock
            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-select',
                ojContestId: tidA.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
            };
            const bound = instantiateRoute('exam_mode_select');
            bound.session = { sessionId: 'sid-select' };
            bound.request = {
                body: { tid: tidA.toHexString(), takeoverSessionId: 'vs-old-captain' },
                query: {},
                params: {},
                method: 'post',
            };
            await bound.post();
            expect(bound.response.status).to.equal(200);
            expect(bound.response.body).to.deep.equal({
                ok: true,
                status: 'bound',
                tid: tidA.toHexString(),
                redirect: `/d/${DOMAIN}/exam-mode/${tidA.toHexString()}`,
            });
            expect(state.selectCalls[state.selectCalls.length - 1]).to.deep.equal({
                sessionId: 'vs-select',
                ojContestId: tidA.toHexString(),
                ojUserId: STUDENT_UID,
                domainId: DOMAIN,
                machineId: 'm_aaaaaaaaaaaaaaaaaaaa',
                takeoverSessionId: 'vs-old-captain',
            });
            expect(bound.session.examContestId).to.equal(tidA.toHexString());
            expect(state.clientSession.contestId.toHexString()).to.equal(tidA.toHexString());
            expect(state.attendCalls).to.have.length(1);
            expect(state.reconcileCalls).to.have.length(1);
        });
    });

    it('POST /api/exam-mode/select rolls back local rebind when active network lock reconciliation fails', async () => {
        const tidA = new ObjectId();
        state.contests.set(tidA.toHexString(), makeContest({ docId: tidA, title: '网络锁考试' }));
        state.clientSession = {
            sid: 'sid-netfail',
            vigilSessionId: 'vs-netfail',
            domainId: DOMAIN,
            uid: STUDENT_UID,
            contestId: null,
            machineId: 'm_cccccccccccccccccccc',
            scopeOverride: false,
        };
        state.selectResult = {
            status: 'bound',
            sessionId: 'vs-netfail',
            ojContestId: tidA.toHexString(),
            teamRole: 'individual',
            teamCapabilities: null,
        };
        state.switchEligResult = {
            eligible: true,
            networkLockActive: true,
            execution: { activityId: 'act-1', _id: new ObjectId(), networkPolicyRevision: 2, hardEndAt: new Date(Date.now() + HOUR) },
            event: { _id: new ObjectId() },
        };
        state.reconcileError = new Error('wfp_apply_timeout');

        await runWithStudentDir(async () => {
            const handler = instantiateRoute('exam_mode_select');
            handler.session = { sessionId: 'sid-netfail' };
            handler.request = { body: { tid: tidA.toHexString() }, query: {}, params: {}, method: 'post' };
            await handler.post();

            expect(handler.response.status).to.equal(503);
            expect(handler.response.body).to.include({
                ok: false,
                status: 'rejected',
                reason: 'exam_network_lock_reconcile_failed',
            });
            // Rebound to tidA, then rolled back to null
            expect(state.rebindCalls).to.have.length(2);
            expect(String(state.rebindCalls[0].contestId)).to.equal(tidA.toHexString());
            expect(state.rebindCalls[1].contestId).to.equal(null);
            expect(state.clientSession.contestId).to.equal(null);
            expect(handler.session.examContestId).to.equal(undefined);
            expect(state.latchFailedCalls).to.have.length(1);
        });
    });

    it('GET /api/exam-mode/select-status proxies pending/rejected, completes binding for eligible/override contest, and rejects cross-contest scopeOverride laundering (#352 #1)', async () => {
        const tidAllowedOverride = new ObjectId();
        const tidOtherOutOfScope = new ObjectId();
        state.contests.set(tidAllowedOverride.toHexString(), makeContest({
            docId: tidAllowedOverride,
            title: '本场已特批考试 A',
            participantScopeMode: 'schools',
            participantSchoolIds: [new ObjectId()],
        }));
        state.contests.set(tidOtherOutOfScope.toHexString(), makeContest({
            docId: tidOtherOutOfScope,
            title: '另一场无资格考试 B',
            participantScopeMode: 'schools',
            participantSchoolIds: [new ObjectId()],
        }));
        state.clientSession = {
            sid: 'sid-poll',
            vigilSessionId: 'vs-poll',
            domainId: DOMAIN,
            uid: STUDENT_UID,
            contestId: null,
            machineId: 'm_dddddddddddddddddddd',
            scopeOverride: true,
            scopeOverrideContestId: tidAllowedOverride,
            scopeOverrideContestIds: [tidAllowedOverride],
        };

        await runWithStudentDir(async () => {
            // 1. Pending
            state.selectStatusResult = { status: 'pending_approval', requestId: 'app_poll_1', ojContestId: tidAllowedOverride.toHexString() };
            const pending = instantiateRoute('exam_mode_select_status');
            pending.session = { sessionId: 'sid-poll' };
            pending.request = { query: { requestId: 'app_poll_1' }, params: {}, body: {}, method: 'get' };
            await pending.get();
            expect(pending.response.status).to.equal(200);
            expect(pending.response.body).to.deep.equal({
                ok: true,
                status: 'pending_approval',
                requestId: 'app_poll_1',
                tid: tidAllowedOverride.toHexString(),
            });
            expect(state.selectStatusCalls[0]).to.deep.equal({ requestId: 'app_poll_1', sessionId: 'vs-poll' });

            // 2. Rejected
            state.selectStatusResult = { status: 'rejected', requestId: 'app_poll_1', reason: 'rejected_by_proctor', message: '监考拒绝' };
            const rejected = instantiateRoute('exam_mode_select_status');
            rejected.session = { sessionId: 'sid-poll' };
            rejected.request = { query: { requestId: 'app_poll_1' }, params: {}, body: {}, method: 'get' };
            await rejected.get();
            expect(rejected.response.status).to.equal(200);
            expect(rejected.response.body).to.include({
                ok: false,
                status: 'rejected',
                reason: 'rejected_by_proctor',
                message: '监考拒绝',
                requestId: 'app_poll_1',
            });

            // 3. Cross-contest scopeOverride laundering MUST be rejected (#352 #1 Counterexample A):
            // Vigil sends session-level scopeOverride:true from A, targeting out-of-scope B -> OJ MUST reject 403 scope_miss
            state.selectStatusResult = {
                status: 'bound',
                sessionId: 'vs-poll',
                ojContestId: tidOtherOutOfScope.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
                scopeOverride: true,
            };
            const laundered = instantiateRoute('exam_mode_select_status');
            laundered.session = { sessionId: 'sid-poll' };
            laundered.request = { query: { requestId: 'app_poll_b' }, params: {}, body: {}, method: 'get' };
            await laundered.get();
            expect(laundered.response.status).to.equal(403);
            expect(laundered.response.body).to.include({
                ok: false,
                status: 'rejected',
                reason: 'scope_miss',
            });
            expect(state.rebindCalls).to.have.length(0);

            // 4. Approved & bound for tidAllowedOverride (explicitly in scopeOverrideContestIds) -> binds locally & preserves allowlist
            state.selectStatusResult = {
                status: 'bound',
                sessionId: 'vs-poll',
                ojContestId: tidAllowedOverride.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
                scopeOverride: true,
            };
            const bound = instantiateRoute('exam_mode_select_status');
            bound.session = { sessionId: 'sid-poll' };
            bound.request = { query: { requestId: 'app_poll_1' }, params: {}, body: {}, method: 'get' };
            await bound.get();
            expect(bound.response.status).to.equal(200);
            expect(bound.response.body).to.deep.equal({
                ok: true,
                status: 'bound',
                tid: tidAllowedOverride.toHexString(),
                redirect: `/d/${DOMAIN}/exam-mode/${tidAllowedOverride.toHexString()}`,
            });
            expect(bound.session.examContestId).to.equal(tidAllowedOverride.toHexString());
            expect(state.clientSession.contestId.toHexString()).to.equal(tidAllowedOverride.toHexString());
            expect(state.clientSession.scopeOverrideContestIds.map(String)).to.deep.equal([tidAllowedOverride.toHexString()]);
            expect(state.attendCalls).to.have.length(1);
            expect(state.reconcileCalls).to.have.length(1);
        });
    });

    it('PaperFinalizeHandler.closeVigilClientSession calls unbindContestOnVigil first, falls back to close on Vigil reject, and never unbinds temp users (#352 #4B/#5)', async () => {
        const tidA = new ObjectId();
        const tidB = new ObjectId();
        const startedAt = new Date(Date.now() - 20 * 60_000);
        const docA = makeContest({ docId: tidA, title: '上午场', rule: 'exam', pids: [] });
        const docB = makeContest({ docId: tidB, title: '下午场', rule: 'exam', pids: [] });
        state.contests.set(tidA.toHexString(), docA);
        state.contests.set(tidB.toHexString(), docB);
        state.statuses.set(`${tidA.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
        state.statuses.set(`${tidB.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });

        await runWithStudentDir(async () => {
            // Case 1: Finalize A while B is still eligible & unfinished -> calls unbindContestOnVigil first, then locally unbinds
            state.clientSession = {
                sid: 'sid-multi',
                vigilSessionId: 'vs-multi',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidA,
                machineId: 'm_eeeeeeeeeeeeeeeeeeee',
                scopeOverride: true,
                scopeOverrideContestIds: [tidA],
            };
            state.unbindResult = { status: 'unbound', sessionId: 'vs-multi', previousContestId: tidA.toHexString() };
            const finA = instantiateRoute('paper_finalize');
            finA.tid = tidA;
            finA.tdoc = docA;
            finA.tsdoc = state.statuses.get(`${tidA.toHexString()}:${STUDENT_UID}`);
            finA.session = { sessionId: 'sid-multi', examContestId: tidA.toHexString() };
            finA.request = { params: { tid: tidA.toHexString() }, query: {}, body: {}, method: 'post' };
            await finA.post({ domainId: DOMAIN });

            expect(finA.response.body.closedVigilSession).to.equal(false);
            expect(finA.response.body.unboundToSelector).to.equal(true);
            expect(finA.response.body.redirect).to.equal(`/d/${DOMAIN}/exam-mode`);
            expect(state.markFinishedCalls).to.have.length(1);
            expect(state.markFinishedCalls[0].tid).to.equal(tidA.toHexString());
            expect(state.unbindCalls).to.deep.equal([{
                sessionId: 'vs-multi',
                ojDomainId: DOMAIN,
                expectedContestId: tidA.toHexString(),
                ojUserId: STUDENT_UID,
                remainingContestIds: [tidB.toHexString()],
            }]);
            expect(state.rebindCalls).to.have.length(1);
            expect(state.rebindCalls[0]).to.include({
                sid: 'sid-multi',
                vigilSessionId: 'vs-multi',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
            });
            expect(state.clientSession.contestId).to.equal(null);
            expect(state.clientSession.scopeOverrideContestIds.map(String)).to.deep.equal([tidA.toHexString()]);
            expect(finA.session.examContestId).to.equal(undefined);
            expect(state.closeSessionCalls).to.have.length(0);
            expect(state.deleteSessionCalls).to.have.length(0);

            // Case 2: Vigil rejects unbindContestOnVigil (e.g. switch_push_failed) -> falls back to closing full session so no split-brain
            const tidC = new ObjectId();
            const docC = makeContest({ docId: tidC, title: '加试 C', rule: 'exam', pids: [] });
            state.contests.set(tidC.toHexString(), docC);
            state.statuses.set(`${tidC.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
            state.clientSession.contestId = tidC;
            state.unbindResult = { status: 'rejected', reason: 'switch_push_failed' };
            const finC = instantiateRoute('paper_finalize');
            finC.tid = tidC;
            finC.tdoc = docC;
            finC.tsdoc = state.statuses.get(`${tidC.toHexString()}:${STUDENT_UID}`);
            finC.session = { sessionId: 'sid-multi', examContestId: tidC.toHexString() };
            finC.request = { params: { tid: tidC.toHexString() }, query: {}, body: {}, method: 'post' };
            await finC.post({ domainId: DOMAIN });

            expect(finC.response.body.closedVigilSession).to.equal(true);
            expect(finC.response.body.unboundToSelector).to.equal(undefined);
            expect(state.closeSessionCalls).to.deep.equal([
                {
                    ojContestId: tidC.toHexString(),
                    sessionId: 'vs-multi',
                    closeReason: 'submitted',
                    options: { ojDomainId: DOMAIN, throwOnError: true },
                },
            ]);
            expect(state.deleteSessionCalls).to.deep.equal(['vs-multi']);
            expect(state.clientSession).to.equal(null);

            // Case 3: Temporary user finalizing A when open B exists -> NEVER unbinds, always closes full session
            state.closeSessionCalls.length = 0;
            state.deleteSessionCalls.length = 0;
            state.unbindCalls.length = 0;
            state.statuses.set(`${tidA.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
            state.clientSession = {
                sid: 'sid-temp',
                vigilSessionId: 'vs-temp',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidA,
                machineId: 'm_eeeeeeeeeeeeeeeeeeee',
                isTemporary: true,
            };
            const finTemp = instantiateRoute('paper_finalize');
            finTemp.user = makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST], [PRIV.PRIV_USER_PROFILE], {
                isTemporary: true,
                tempContestId: tidA.toHexString(),
            });
            finTemp.tid = tidA;
            finTemp.tdoc = docA;
            finTemp.tsdoc = state.statuses.get(`${tidA.toHexString()}:${STUDENT_UID}`);
            finTemp.session = { sessionId: 'sid-temp', examContestId: tidA.toHexString() };
            finTemp.request = { params: { tid: tidA.toHexString() }, query: {}, body: {}, method: 'post' };
            await finTemp.post({ domainId: DOMAIN });

            expect(finTemp.response.body.closedVigilSession).to.equal(true);
            expect(finTemp.response.body.unboundToSelector).to.equal(undefined);
            expect(state.unbindCalls).to.have.length(0);
            expect(state.closeSessionCalls).to.deep.equal([
                {
                    ojContestId: tidA.toHexString(),
                    sessionId: 'vs-temp',
                    closeReason: 'submitted',
                    options: { ojDomainId: DOMAIN, throwOnError: true },
                },
            ]);
            expect(state.deleteSessionCalls).to.deep.equal(['vs-temp']);
        });
    });

    it('adversarial #352 regression suite: preserves scopeOverride across A->B->A, fails closed on switch-elig/reconcile/CAS errors, locks temp users, batches O(1) queries, returns JSON 404 on ContestNotFoundError, and blocks unmatched open sessions', async () => {
        const tidOverrideA = new ObjectId();
        const tidOpenB = new ObjectId();
        const tidMissing = new ObjectId();
        const otherSchool = new ObjectId();

        state.contests.set(tidOverrideA.toHexString(), makeContest({
            docId: tidOverrideA,
            title: '特批场 A',
            participantScopeMode: 'schools',
            participantSchoolIds: [otherSchool],
        }));
        state.contests.set(tidOpenB.toHexString(), makeContest({
            docId: tidOpenB,
            title: '开放场 B',
            entryMode: 'open',
            participantScopeMode: 'none',
        }));

        await runWithStudentDir(async () => {
            // 1. #352 #1 Counterexample B: A (override) -> B (open) -> A (override) preserves scopeOverrideContestIds
            state.clientSession = {
                sid: 'sid-roundtrip',
                vigilSessionId: 'vs-roundtrip',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidOverrideA,
                machineId: 'm_11111111111111111111',
                scopeOverride: true,
                scopeOverrideContestIds: [tidOverrideA],
            };
            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-roundtrip',
                ojContestId: tidOpenB.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
                scopeOverride: false,
            };
            const toB = instantiateRoute('exam_mode_select');
            toB.session = { sessionId: 'sid-roundtrip', examContestId: tidOverrideA.toHexString() };
            toB.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await toB.post();
            expect(toB.response.status).to.equal(200);
            expect(state.clientSession.contestId.toHexString()).to.equal(tidOpenB.toHexString());
            expect(state.clientSession.scopeOverrideContestIds.map(String)).to.deep.equal([tidOverrideA.toHexString()]);

            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-roundtrip',
                ojContestId: tidOverrideA.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
                scopeOverride: true,
            };
            const backToA = instantiateRoute('exam_mode_select');
            backToA.session = { sessionId: 'sid-roundtrip', examContestId: tidOpenB.toHexString() };
            backToA.request = { body: { tid: tidOverrideA.toHexString() }, query: {}, params: {}, method: 'post' };
            await backToA.post();
            expect(backToA.response.status).to.equal(200);
            expect(state.clientSession.contestId.toHexString()).to.equal(tidOverrideA.toHexString());
            expect(state.clientSession.scopeOverrideContestIds.map(String)).to.deep.equal([tidOverrideA.toHexString()]);

            // 2. #352 #5: Temporary user approved for A MUST NOT see or select open contest B
            const tempActor = makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST], [PRIV.PRIV_USER_PROFILE], {
                isTemporary: true,
                tempContestId: tidOverrideA.toHexString(),
            });
            const tempSession = {
                sid: 'sid-temp-lock',
                vigilSessionId: 'vs-temp-lock',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_11111111111111111111',
                isTemporary: true,
                scopeOverride: true,
                scopeOverrideContestIds: [tidOverrideA],
            };
            state.clientSession = tempSession;
            const tempList = await paperMod.loadStudentExamModeSelectorContests(
                { user: tempActor as any, domain: { _id: DOMAIN } as any, session: { sessionId: 'sid-temp-lock' } } as any,
                DOMAIN,
            );
            expect(tempList.map((c) => c.docId.toHexString())).to.deep.equal([tidOverrideA.toHexString()]);

            const tempSelectB = instantiateRoute('exam_mode_select');
            tempSelectB.user = tempActor;
            tempSelectB.session = { sessionId: 'sid-temp-lock' };
            tempSelectB.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await tempSelectB.post();
            expect(tempSelectB.response.status).to.equal(403);
            expect(tempSelectB.response.body).to.include({ ok: false, status: 'rejected', reason: 'temp_user_contest_restricted' });

            // 3. #352 #2: verifyContestSwitchEndpointEligibility throwing MUST fail-closed, latch, and CAS-rollback
            state.clientSession = {
                sid: 'sid-failclosed',
                vigilSessionId: 'vs-failclosed',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_22222222222222222222',
                scopeOverride: false,
                scopeOverrideContestIds: [],
            };
            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-failclosed',
                ojContestId: tidOpenB.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
            };
            state.switchEligError = new Error('db_timeout');
            state.latchFailedCalls.length = 0;
            state.rebindCalls.length = 0;
            state.unbindCalls.length = 0;
            state.unbindResult = { status: 'unbound', sessionId: 'vs-failclosed' };
            const eligErrHandler = instantiateRoute('exam_mode_select');
            eligErrHandler.session = { sessionId: 'sid-failclosed' };
            eligErrHandler.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await eligErrHandler.post();
            expect(eligErrHandler.response.status).to.equal(503);
            expect(eligErrHandler.response.body).to.include({ ok: false, status: 'rejected', reason: 'exam_network_lock_reconcile_failed' });
            expect(state.latchFailedCalls).to.have.length(1);
            expect(state.rebindCalls).to.have.length(2);
            expect(String(state.rebindCalls[1].expectedContestId)).to.equal(tidOpenB.toHexString());
            expect(state.clientSession.contestId).to.equal(null);
            expect(state.unbindCalls).to.have.length(1);
            state.switchEligError = null;

            // 3b. #352 #2: reconcileStudentMachineSwitchNetworkLock non-ValidationError when networkLockActive=false MUST still fail-closed
            state.switchEligResult = { eligible: true, networkLockActive: false };
            state.reconcileError = new Error('network_control_db_error');
            state.latchFailedCalls.length = 0;
            const recErrHandler = instantiateRoute('exam_mode_select');
            recErrHandler.session = { sessionId: 'sid-failclosed' };
            recErrHandler.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await recErrHandler.post();
            expect(recErrHandler.response.status).to.equal(503);
            expect(recErrHandler.response.body).to.include({ ok: false, status: 'rejected', reason: 'exam_network_lock_reconcile_failed' });
            expect(state.latchFailedCalls).to.have.length(1);
            expect(state.clientSession.contestId).to.equal(null);
            state.reconcileError = null;

            // 4. #352 #6B: rollbackLocalRebind CAS mismatch (concurrent switch to C) does NOT stomp session.examContestId
            const tidConcurrentC = new ObjectId();
            state.rebindResultOverride = (input: any) => {
                if (input.expectedContestId) {
                    return { rebound: false, session: null, previousContestId: tidConcurrentC, displacedCount: 0 };
                }
                state.clientSession.contestId = tidConcurrentC;
                return { rebound: true, session: state.clientSession, previousContestId: null, displacedCount: 0 };
            };
            state.attendError = new Error('attend_transient');
            const casRace = instantiateRoute('exam_mode_select');
            casRace.session = { sessionId: 'sid-failclosed' };
            casRace.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await casRace.post();
            expect(casRace.response.status).to.equal(500);
            expect(state.clientSession.contestId.toHexString()).to.equal(tidConcurrentC.toHexString());
            expect(casRace.session.examContestId).to.equal(tidOpenB.toHexString());
            state.rebindResultOverride = null;
            state.attendError = null;

            // 5. #352 #9C + #9B + #9A: ContestNotFoundError -> JSON 404; empty machineId -> 403; bridge detailReason -> preserved
            const missingSelect = instantiateRoute('exam_mode_select');
            missingSelect.session = { sessionId: 'sid-failclosed' };
            missingSelect.request = { body: { tid: tidMissing.toHexString() }, query: {}, params: {}, method: 'post' };
            await missingSelect.post();
            expect(missingSelect.response.status).to.equal(404);
            expect(missingSelect.response.body).to.include({ ok: false, status: 'rejected', reason: 'contest_not_found' });

            state.clientSession.machineId = '   ';
            const emptyMachine = instantiateRoute('exam_mode_select');
            emptyMachine.session = { sessionId: 'sid-failclosed' };
            emptyMachine.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await emptyMachine.post();
            expect(emptyMachine.response.status).to.equal(403);
            expect(emptyMachine.response.body).to.include({ ok: false, status: 'rejected', reason: 'invalid_machine_id' });

            state.clientSession.machineId = 'm_22222222222222222222';
            const httpErr: any = new Error('Vigil 503');
            httpErr.status = 503;
            httpErr.detailReason = 'switch_push_failed';
            httpErr.detailMessage = '客户端断线，推送切场失败';
            state.selectError = httpErr;
            const bridgeDetail = instantiateRoute('exam_mode_select');
            bridgeDetail.session = { sessionId: 'sid-failclosed' };
            bridgeDetail.request = { body: { tid: tidOpenB.toHexString() }, query: {}, params: {}, method: 'post' };
            await bridgeDetail.post();
            expect(bridgeDetail.response.status).to.equal(503);
            expect(bridgeDetail.response.body).to.include({
                ok: false,
                status: 'rejected',
                reason: 'switch_push_failed',
                message: '客户端断线，推送切场失败',
            });
            state.selectError = null;

            // 6. #352 #7: O(1) batched queries (10 contests, 1 collaborator excluded -> <=1 studentDir, <=1 listGroup, <=1 collabBatch, <=1 teamBatch, 0 hitsParticipantScope)
            const schoolId = state.studentRecord!.schoolId;
            state.contests.clear();
            state.activeCollaboratorTids.clear();
            let collabBatchTid: ObjectId | null = null;
            for (let i = 0; i < 10; i += 1) {
                const tid = new ObjectId();
                state.contests.set(tid.toHexString(), makeContest({
                    docId: tid,
                    title: `批量考试 ${i}`,
                    rule: i % 2 === 0 ? 'acm' : 'exam',
                    assign: ['class-a'],
                    participantScopeMode: 'schools',
                    participantSchoolIds: [schoolId],
                    ...(i < 3 ? { participationMode: 'team' } : {}),
                }));
                if (i < 3) {
                    state.teams.set(`${tid.toHexString()}:${STUDENT_UID}`, {
                        teamId: new ObjectId(),
                        contestId: tid,
                        name: `T${i}`,
                        captainUid: STUDENT_UID,
                        memberUids: [STUDENT_UID],
                        active: true,
                        revision: 1,
                    });
                }
                if (i === 9) {
                    collabBatchTid = tid;
                    state.activeCollaboratorTids.add(tid.toHexString());
                }
            }
            state.studentDirCalls = 0;
            state.listGroupCalls = 0;
            state.hitsScopeCalls = 0;
            state.collabBatchCalls = 0;
            state.teamBatchCalls = 0;
            state.statusBatchCalls = 0;
            state.getMultiFilters.length = 0;
            state.clientSession = {
                sid: 'sid-batch',
                vigilSessionId: 'vs-batch',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_33333333333333333333',
            };
            const batched = await paperMod.loadStudentExamModeSelectorContests(
                { user: makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST]) as any, domain: { _id: DOMAIN } as any, session: { sessionId: 'sid-batch' } } as any,
                DOMAIN,
            );
            expect(batched).to.have.length(9);
            expect(batched.some((c: any) => c.docId.equals(collabBatchTid))).to.equal(false);
            state.activeCollaboratorTids.clear();
            expect(state.studentDirCalls).to.equal(1);
            expect(state.listGroupCalls).to.equal(1);
            expect(state.collabBatchCalls).to.equal(1);
            expect(state.teamBatchCalls).to.equal(1);
            expect(state.statusBatchCalls).to.equal(1);
            expect(state.hitsScopeCalls).to.equal(0);
            expect(state.getMultiFilters[0].beginAt.$lte).to.be.instanceOf(Date);
            expect(state.getMultiFilters[0].endAt.$gte).to.be.instanceOf(Date);

            // 7. #352 #13: unmatchedClientSession on entryMode:'open' legacy exam throws PermissionError in PaperBaseHandler._prepare
            const tidOpenExam = new ObjectId();
            state.contests.set(tidOpenExam.toHexString(), makeContest({
                docId: tidOpenExam,
                title: '开放旧试卷',
                rule: 'exam',
                entryMode: 'open',
            }));
            state.clientSession = {
                sid: 'sid-unmatched',
                vigilSessionId: 'vs-unmatched',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_44444444444444444444',
                active: true,
            };
            const legacyPaper = instantiateRoute('paper_layout');
            legacyPaper.session = { sessionId: 'sid-unmatched' };
            legacyPaper.request = { params: { tid: tidOpenExam.toHexString() }, query: {}, body: {}, method: 'get', json: false };
            let caught: unknown;
            try {
                await legacyPaper._prepare(DOMAIN, tidOpenExam);
            } catch (error) {
                caught = error;
            }
            expect(caught).to.be.instanceOf(PermissionError);
        });
    });

    it('never leaks scopeOverride across contests, guards team protocol version, and rolls back on attend or bridge errors', async () => {
        const tidScopedA = new ObjectId();
        const tidScopedB = new ObjectId();
        const tidTeam = new ObjectId();
        const tidWatchGated = new ObjectId();
        const otherSchool = new ObjectId();

        state.contests.set(tidScopedA.toHexString(), makeContest({
            docId: tidScopedA,
            title: '特批场 A',
            participantScopeMode: 'schools',
            participantSchoolIds: [otherSchool],
        }));
        state.contests.set(tidScopedB.toHexString(), makeContest({
            docId: tidScopedB,
            title: '非特批场 B',
            participantScopeMode: 'schools',
            participantSchoolIds: [otherSchool],
        }));
        state.contests.set(tidTeam.toHexString(), makeContest({
            docId: tidTeam,
            title: '团队赛',
            rule: 'acm',
            participationMode: 'team',
        }));
        state.contests.set(tidWatchGated.toHexString(), makeContest({
            docId: tidWatchGated,
            title: '课程结业考试',
            rule: 'exam',
        }));
        state.teams.set(`${tidTeam.toHexString()}:${STUDENT_UID}`, {
            teamId: new ObjectId(),
            contestId: tidTeam,
            name: 'Alpha',
            captainUid: STUDENT_UID,
            memberUids: [STUDENT_UID],
            active: true,
            revision: 3,
        });

        await runWithStudentDir(async () => {
            // 1. Unbound session with scopeOverride:true but NO scopeOverrideContestId MUST NOT leak scope override
            state.clientSession = {
                sid: 'sid-noleak',
                vigilSessionId: 'vs-noleak',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_ffffffffffffffffffff',
                scopeOverride: true,
            };
            const listNoLeak = await paperMod.loadStudentExamModeSelectorContests(
                { user: makeActor(STUDENT_UID), domain: { _id: DOMAIN } as any, session: { sessionId: 'sid-noleak' } } as any,
                DOMAIN,
            );
            const idsNoLeak = listNoLeak.map((c) => c.docId.toHexString());
            expect(idsNoLeak).to.not.include(tidScopedA.toHexString());
            expect(idsNoLeak).to.not.include(tidScopedB.toHexString());

            // 2. Temporary user sees ONLY their tempContestId, never another out-of-scope contest
            const tempActor = makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST], [PRIV.PRIV_USER_PROFILE], {
                isTemporary: true,
                tempContestId: tidScopedA.toHexString(),
            });
            const listTemp = await paperMod.loadStudentExamModeSelectorContests(
                { user: tempActor as any, domain: { _id: DOMAIN } as any, session: { sessionId: 'sid-noleak' } } as any,
                DOMAIN,
            );
            const idsTemp = listTemp.map((c) => c.docId.toHexString());
            expect(idsTemp).to.include(tidScopedA.toHexString());
            expect(idsTemp).to.not.include(tidScopedB.toHexString());

            // 3. Team contest rejects outdated clientProtocolVersion=1 with 426 before calling Vigil
            state.clientSession = {
                sid: 'sid-oldproto',
                vigilSessionId: 'vs-oldproto',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_12345678901234567890',
                clientProtocolVersion: 1,
                scopeOverride: false,
            };
            const oldTeam = instantiateRoute('exam_mode_select');
            oldTeam.session = { sessionId: 'sid-oldproto' };
            oldTeam.request = { body: { tid: tidTeam.toHexString() }, query: {}, params: {}, method: 'post' };
            await oldTeam.post();
            expect(oldTeam.response.status).to.equal(426);
            expect(oldTeam.response.body).to.include({ ok: false, status: 'rejected', reason: 'client_protocol_too_old' });
            expect(state.selectCalls).to.have.length(0);

            // 4. Course exam watch gate blocks before calling Vigil
            state.watchGateError = new ValidationError('courseExam', null, '请先完成全部课程视频');
            const gated = instantiateRoute('exam_mode_select');
            gated.session = { sessionId: 'sid-oldproto' };
            gated.request = { body: { tid: tidWatchGated.toHexString() }, query: {}, params: {}, method: 'post' };
            await gated.post();
            expect(gated.response.status).to.equal(403);
            expect(gated.response.body).to.include({ ok: false, status: 'rejected', reason: 'course_exam_gate_blocked', message: '请先完成全部课程视频' });
            state.watchGateError = null;

            // 5. Bridge failure returns 503 vigil_unavailable
            state.selectError = new Error('ECONNREFUSED');
            const bridgeDown = instantiateRoute('exam_mode_select');
            bridgeDown.session = { sessionId: 'sid-oldproto' };
            bridgeDown.request = { body: { tid: tidWatchGated.toHexString() }, query: {}, params: {}, method: 'post' };
            await bridgeDown.post();
            expect(bridgeDown.response.status).to.equal(503);
            expect(bridgeDown.response.body).to.include({ ok: false, status: 'rejected', reason: 'vigil_unavailable' });
            state.selectError = null;

            // 6. Attend failure after bound rolls back local rebind and session.examContestId
            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-oldproto',
                ojContestId: tidWatchGated.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
            };
            state.attendError = new Error('attend_db_error');
            const attendFail = instantiateRoute('exam_mode_select');
            attendFail.session = { sessionId: 'sid-oldproto' };
            attendFail.request = { body: { tid: tidWatchGated.toHexString() }, query: {}, params: {}, method: 'post' };
            await attendFail.post();
            expect(attendFail.response.status).to.equal(500);
            expect(attendFail.response.body).to.include({ ok: false, status: 'rejected', reason: 'contest_attend_failed' });
            expect(state.clientSession.contestId).to.equal(null);
            expect(attendFail.session.examContestId).to.equal(undefined);
        });
    });

    it('Round-2 adversarial fixes (#388 #2/#4A/#4B & #389 #3): indexed extension probes with tid/$in, CAS-fail empty close-session, and anti-split-brain rollback', async () => {
        const now = Date.now();
        const tidActive = new ObjectId();
        const tidEndedConfigExt = new ObjectId();
        const tidEndedConfigNoExt = new ObjectId();
        const tidEndedLegacyExt = new ObjectId();
        const tidEndedTooOld = new ObjectId();

        const publishedSetConfig = { ...createDraftConfig('exam'), publication: 'published' as const };
        state.contests.set(tidActive.toHexString(), makeContest({
            docId: tidActive,
            title: '正在进行的考试',
            rule: 'acm',
            beginAt: new Date(now - 30 * 60_000),
            endAt: new Date(now + HOUR),
        }));
        state.contests.set(tidEndedConfigExt.toHexString(), makeContest({
            docId: tidEndedConfigExt,
            title: '已结束但有延期的新题集',
            rule: 'exam',
            beginAt: new Date(now - 4 * HOUR),
            endAt: new Date(now - 2 * HOUR),
            setConfig: publishedSetConfig,
        }));
        state.contests.set(tidEndedConfigNoExt.toHexString(), makeContest({
            docId: tidEndedConfigNoExt,
            title: '已结束无延期的新题集',
            rule: 'exam',
            beginAt: new Date(now - 5 * HOUR),
            endAt: new Date(now - 3 * HOUR),
            setConfig: publishedSetConfig,
        }));
        state.contests.set(tidEndedLegacyExt.toHexString(), makeContest({
            docId: tidEndedLegacyExt,
            title: '已结束但有延期的旧试卷',
            rule: 'exam',
            beginAt: new Date(now - 4 * HOUR),
            endAt: new Date(now - 2 * HOUR),
        }));
        state.contests.set(tidEndedTooOld.toHexString(), makeContest({
            docId: tidEndedTooOld,
            title: '超过 7 天历史场次',
            rule: 'exam',
            beginAt: new Date(now - 10 * 24 * HOUR),
            endAt: new Date(now - 9 * 24 * HOUR),
            setConfig: publishedSetConfig,
        }));

        const extDeadlineConfig = new Date(now + 40 * 60_000);
        const extDeadlineLegacy = new Date(now + 50 * 60_000);
        state.roundsByTid.set(tidEndedConfigExt.toHexString(), [{
            roundNo: 1,
            state: 'open',
            startedAt: new Date(now - 3 * HOUR),
            baseDeadlineAt: new Date(now - 2 * HOUR),
            effectiveDeadlineAt: extDeadlineConfig,
        }]);
        state.statuses.set(`${tidEndedLegacyExt.toHexString()}:${STUDENT_UID}`, {
            attend: 1,
            startAt: new Date(now - 3 * HOUR),
            effectiveDeadlineAt: extDeadlineLegacy,
        });

        await runWithStudentDir(async () => {
            // 1. #388 #2: extension probes MUST always pass tid:{$in} / docId:{$in} bounded to recent 7-day ended contests
            state.roundsFindFilters.length = 0;
            state.statusFindFilters.length = 0;
            const list = await paperMod.loadStudentExamModeSelectorContests(
                { user: makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST]) as any, domain: { _id: DOMAIN } as any, session: {} } as any,
                DOMAIN,
            );
            const listIds = list.map((c: any) => c.docId.toHexString());
            expect(listIds).to.have.members([
                tidActive.toHexString(),
                tidEndedConfigExt.toHexString(),
                tidEndedLegacyExt.toHexString(),
            ]);
            expect(listIds).to.not.include(tidEndedConfigNoExt.toHexString());
            expect(listIds).to.not.include(tidEndedTooOld.toHexString());
            expect(state.roundsFindFilters.length).to.be.greaterThan(0);
            for (const f of state.roundsFindFilters) {
                expect(Array.isArray(f?.tid?.$in), 'contest.rounds probe MUST include tid.$in').to.equal(true);
                const queriedHexes = f.tid.$in.map((id: ObjectId) => id.toHexString());
                expect(queriedHexes).to.not.include(tidEndedTooOld.toHexString());
                expect(queriedHexes).to.not.include(tidActive.toHexString());
            }
            expect(state.statusFindFilters).to.have.length(1);
            expect(state.statusFindFilters[0].docId.$in.map((id: ObjectId) => id.toHexString())).to.deep.equal([
                tidEndedLegacyExt.toHexString(),
            ]);

            // 1b. When there are NO recently ended contests, 0 extension probes are issued
            state.contests.clear();
            state.contests.set(tidActive.toHexString(), makeContest({
                docId: tidActive,
                title: '唯一活跃场',
                rule: 'acm',
                beginAt: new Date(now - 10 * 60_000),
                endAt: new Date(now + HOUR),
            }));
            state.roundsFindFilters.length = 0;
            state.statusFindFilters.length = 0;
            const activeOnly = await paperMod.loadStudentExamModeSelectorContests(
                { user: makeActor(STUDENT_UID, [PERM.PERM_ATTEND_CONTEST]) as any, domain: { _id: DOMAIN } as any, session: {} } as any,
                DOMAIN,
            );
            expect(activeOnly.map((c: any) => c.docId.toHexString())).to.deep.equal([tidActive.toHexString()]);
            expect(state.roundsFindFilters).to.have.length(0);
            expect(state.statusFindFilters).to.have.length(0);

            // 2. #388 #4A + #389 #3: PaperFinalizeHandler when unbind succeeds on Vigil but local CAS fails -> closes with empty ojContestId ''
            const tidFinA = new ObjectId();
            const tidFinB = new ObjectId();
            const startedAt = new Date(now - 20 * 60_000);
            const docFinA = makeContest({ docId: tidFinA, title: '交卷场 A', rule: 'exam', pids: [] });
            const docFinB = makeContest({ docId: tidFinB, title: '待考场 B', rule: 'exam', pids: [] });
            state.contests.clear();
            state.contests.set(tidFinA.toHexString(), docFinA);
            state.contests.set(tidFinB.toHexString(), docFinB);
            state.statuses.set(`${tidFinA.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
            state.statuses.set(`${tidFinB.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
            state.clientSession = {
                sid: 'sid-cas-close',
                vigilSessionId: 'vs-cas-close',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidFinA,
                machineId: 'm_44444444444444444444',
            };
            state.unbindCalls.length = 0;
            state.closeSessionCalls.length = 0;
            state.deleteSessionCalls.length = 0;
            state.unbindResult = { status: 'unbound', sessionId: 'vs-cas-close', previousContestId: tidFinA.toHexString() };
            state.rebindResultOverride = () => ({ rebound: false, session: null, previousContestId: tidFinB, displacedCount: 0 });
            const finCasFail = instantiateRoute('paper_finalize');
            finCasFail.tid = tidFinA;
            finCasFail.tdoc = docFinA;
            finCasFail.tsdoc = state.statuses.get(`${tidFinA.toHexString()}:${STUDENT_UID}`);
            finCasFail.session = { sessionId: 'sid-cas-close', examContestId: tidFinA.toHexString() };
            finCasFail.request = { params: { tid: tidFinA.toHexString() }, query: {}, body: {}, method: 'post' };
            await finCasFail.post({ domainId: DOMAIN });

            expect(finCasFail.response.body.closedVigilSession).to.equal(true);
            expect(finCasFail.response.body.unboundToSelector).to.equal(undefined);
            expect(state.unbindCalls).to.deep.equal([{
                sessionId: 'vs-cas-close',
                ojDomainId: DOMAIN,
                expectedContestId: tidFinA.toHexString(),
                ojUserId: STUDENT_UID,
                remainingContestIds: [tidFinB.toHexString()],
            }]);
            expect(state.closeSessionCalls).to.deep.equal([{
                ojContestId: '',
                sessionId: 'vs-cas-close',
                closeReason: 'submitted',
                options: { ojDomainId: DOMAIN, throwOnError: true },
            }]);
            expect(state.deleteSessionCalls).to.deep.equal(['vs-cas-close']);
            expect(finCasFail.session.examContestId).to.equal(undefined);

            // 2b. If closeSessionOnVigil('', ...) throws, PaperFinalizeHandler does NOT silently claim closedVigilSession: true
            state.statuses.set(`${tidFinA.toHexString()}:${STUDENT_UID}`, { attend: 1, startAt: startedAt });
            state.clientSession = {
                sid: 'sid-cas-err',
                vigilSessionId: 'vs-cas-err',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidFinA,
                machineId: 'm_44444444444444444444',
            };
            state.unbindResult = { status: 'unbound', sessionId: 'vs-cas-err', previousContestId: tidFinA.toHexString() };
            state.closeSessionError = new Error('vigil_close_503');
            state.oplogs.length = 0;
            const finCloseThrow = instantiateRoute('paper_finalize');
            finCloseThrow.tid = tidFinA;
            finCloseThrow.tdoc = docFinA;
            finCloseThrow.tsdoc = state.statuses.get(`${tidFinA.toHexString()}:${STUDENT_UID}`);
            finCloseThrow.session = { sessionId: 'sid-cas-err', examContestId: tidFinA.toHexString() };
            finCloseThrow.request = { params: { tid: tidFinA.toHexString() }, query: {}, body: {}, method: 'post' };
            await finCloseThrow.post({ domainId: DOMAIN });
            expect(finCloseThrow.response.body.closedVigilSession).to.equal(false);
            expect(state.oplogs.some((l) => l.event === 'vigil.session_close_failed' && l.payload.closeContestId === '' && l.payload.vigilUnbound === true)).to.equal(true);
            state.closeSessionError = null;
            state.rebindResultOverride = null;

            // 3a. #388 #4B: rollbackLocalRebind from null passes allowEmptyRemaining:true; if Vigil rejects unbind -> force-closes session
            state.clientSession = {
                sid: 'sid-rb-null',
                vigilSessionId: 'vs-rb-null',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: null,
                machineId: 'm_55555555555555555555',
            };
            state.selectCalls.length = 0;
            state.unbindCalls.length = 0;
            state.closeSessionCalls.length = 0;
            state.deleteSessionCalls.length = 0;
            state.oplogs.length = 0;
            state.selectResult = {
                status: 'bound',
                sessionId: 'vs-rb-null',
                ojContestId: tidFinB.toHexString(),
                teamRole: 'individual',
                teamCapabilities: null,
            };
            state.attendError = new Error('attend_failed');
            state.unbindResult = { status: 'rejected', reason: 'no_remaining_eligible_contest' };
            const rbNullReject = instantiateRoute('exam_mode_select');
            rbNullReject.session = { sessionId: 'sid-rb-null' };
            rbNullReject.request = { body: { tid: tidFinB.toHexString() }, query: {}, params: {}, method: 'post' };
            await rbNullReject.post();
            expect(rbNullReject.response.status).to.equal(500);
            expect(state.unbindCalls).to.deep.equal([{
                sessionId: 'vs-rb-null',
                ojDomainId: DOMAIN,
                expectedContestId: tidFinB.toHexString(),
                ojUserId: STUDENT_UID,
                allowEmptyRemaining: true,
            }]);
            expect(state.closeSessionCalls).to.deep.equal([{
                ojContestId: tidFinB.toHexString(),
                sessionId: 'vs-rb-null',
                closeReason: 'rollback_failed',
                options: { ojDomainId: DOMAIN, throwOnError: true },
            }]);
            expect(state.deleteSessionCalls).to.deep.equal(['vs-rb-null']);
            expect(state.clientSession).to.equal(null);
            expect(rbNullReject.session.examContestId).to.equal(undefined);
            expect(state.oplogs.some((l) => l.event === 'exam_mode.select_rollback_force_closed')).to.equal(true);

            // 3b. #388 #4B: rollbackLocalRebind from A -> B succeeds when Vigil reverts to A (no force-close)
            state.clientSession = {
                sid: 'sid-rb-ab-ok',
                vigilSessionId: 'vs-rb-ab-ok',
                domainId: DOMAIN,
                uid: STUDENT_UID,
                contestId: tidFinA,
                machineId: 'm_55555555555555555555',
            };
            state.selectCalls.length = 0;
            state.closeSessionCalls.length = 0;
            state.deleteSessionCalls.length = 0;
            state.selectResultOverride = (payload: any) => ({
                status: 'bound',
                sessionId: 'vs-rb-ab-ok',
                ojContestId: payload.ojContestId,
                teamRole: 'individual',
                teamCapabilities: null,
            });
            const rbAbOk = instantiateRoute('exam_mode_select');
            rbAbOk.session = { sessionId: 'sid-rb-ab-ok', examContestId: tidFinA.toHexString() };
            rbAbOk.request = { body: { tid: tidFinB.toHexString() }, query: {}, params: {}, method: 'post' };
            await rbAbOk.post();
            expect(rbAbOk.response.status).to.equal(500);
            expect(state.selectCalls.map((c) => c.ojContestId)).to.deep.equal([
                tidFinB.toHexString(),
                tidFinA.toHexString(),
            ]);
            expect(state.closeSessionCalls).to.have.length(0);
            expect(state.deleteSessionCalls).to.have.length(0);
            expect(state.clientSession.contestId.toHexString()).to.equal(tidFinA.toHexString());
            expect(rbAbOk.session.examContestId).to.equal(tidFinA.toHexString());

            // 3c. #388 #4B: rollbackLocalRebind from A -> B force-closes when Vigil revert to A is NOT bound (e.g. pending_approval)
            state.selectCalls.length = 0;
            state.closeSessionCalls.length = 0;
            state.deleteSessionCalls.length = 0;
            state.oplogs.length = 0;
            state.selectResultOverride = (payload: any) => (
                payload.ojContestId === tidFinB.toHexString()
                    ? {
                        status: 'bound',
                        sessionId: 'vs-rb-ab-ok',
                        ojContestId: tidFinB.toHexString(),
                        teamRole: 'individual',
                        teamCapabilities: null,
                    }
                    : {
                        status: 'pending_approval',
                        requestId: 'req-revert-blocked',
                        ojContestId: tidFinA.toHexString(),
                    }
            );
            const rbAbFail = instantiateRoute('exam_mode_select');
            rbAbFail.session = { sessionId: 'sid-rb-ab-ok', examContestId: tidFinA.toHexString() };
            rbAbFail.request = { body: { tid: tidFinB.toHexString() }, query: {}, params: {}, method: 'post' };
            await rbAbFail.post();
            expect(rbAbFail.response.status).to.equal(500);
            expect(state.selectCalls.map((c) => c.ojContestId)).to.deep.equal([
                tidFinB.toHexString(),
                tidFinA.toHexString(),
            ]);
            expect(state.closeSessionCalls).to.deep.equal([{
                ojContestId: tidFinB.toHexString(),
                sessionId: 'vs-rb-ab-ok',
                closeReason: 'rollback_failed',
                options: { ojDomainId: DOMAIN, throwOnError: true },
            }]);
            expect(state.deleteSessionCalls).to.deep.equal(['vs-rb-ab-ok']);
            expect(state.clientSession).to.equal(null);
            expect(rbAbFail.session.examContestId).to.equal(undefined);
            expect(state.oplogs.some((l) => l.event === 'exam_mode.select_rollback_force_closed' && l.payload.reason === 'revert_failed:revert_pending_approval')).to.equal(true);

            state.selectResultOverride = null;
            state.attendError = null;
        });
    });
});
