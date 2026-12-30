import { expect } from 'chai';
import { createDraftConfig, PERM } from '@hydrooj/common';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { isBrowserLockoutAudience } from '../src/lockout-audience';

const Module = require('module');

function audience(overrides: Partial<Parameters<typeof isBrowserLockoutAudience>[0]> = {}) {
    return {
        participationMode: 'individual' as const,
        hasFinalizedTeamRoster: false,
        isActiveTeamMember: false,
        hasExplicitParticipantScope: false,
        participantScopeMatches: true,
        hasLegacyAssign: false,
        legacyAssignMatches: true,
        hasInviteCode: false,
        attended: false,
        ...overrides,
    };
}

describe('P1.28 browser-lockout audience policy', () => {
    it('locks unrestricted individuals only after canonical attendance', () => {
        expect(isBrowserLockoutAudience(audience())).to.equal(false);
        expect(isBrowserLockoutAudience(audience({ attended: true }))).to.equal(true);
    });

    it('pre-locks matching explicit scope or legacy assign and rejects misses', () => {
        expect(isBrowserLockoutAudience(audience({ hasExplicitParticipantScope: true }))).to.equal(true);
        expect(
            isBrowserLockoutAudience(
                audience({
                    hasExplicitParticipantScope: true,
                    participantScopeMatches: false,
                }),
            ),
        ).to.equal(false);
        expect(isBrowserLockoutAudience(audience({ hasLegacyAssign: true }))).to.equal(true);
        expect(
            isBrowserLockoutAudience(
                audience({
                    hasLegacyAssign: true,
                    legacyAssignMatches: false,
                }),
            ),
        ).to.equal(false);
    });

    it('keeps invite-code contests attendance-gated even with an explicit scope', () => {
        const scopedInvite = audience({
            hasExplicitParticipantScope: true,
            hasInviteCode: true,
        });
        expect(isBrowserLockoutAudience(scopedInvite)).to.equal(false);
        expect(isBrowserLockoutAudience({ ...scopedInvite, attended: true })).to.equal(true);
    });

    it('locks only active members of a finalized team roster', () => {
        const team = audience({ participationMode: 'team' });
        expect(isBrowserLockoutAudience(team)).to.equal(false);
        expect(isBrowserLockoutAudience({ ...team, isActiveTeamMember: true })).to.equal(false);
        expect(
            isBrowserLockoutAudience({
                ...team,
                hasFinalizedTeamRoster: true,
                isActiveTeamMember: true,
            }),
        ).to.equal(true);
        expect(isBrowserLockoutAudience({ ...team, hasFinalizedTeamRoster: true })).to.equal(false);
    });
});

const contestId = new ObjectId('64a000000000000000000701');
const contests: any[] = [];
const attended = new Set<string>();
const legacyGroups = new Map<number, string[]>();
const activeTeamMembers = new Set<number>();
const clientSessions = new Map<string, { uid: number; domainId: string; contestId: ObjectId; vigilSessionId?: string }>();
let contestScanCount = 0;
let teamLookupCount = 0;
let legacyGroupLookupCount = 0;
let statusLookupCount = 0;
let scopeHelperCallCount = 0;
let beforeStatusReturn: ((attendedAtRead: boolean) => Promise<void>) | null = null;
const originalDateNow = Date.now;
let clockNow = originalDateNow();
Date.now = () => clockNow;

function effectiveLockoutWindow(tdoc: any) {
    return {
        blockStart: tdoc.blockStart ? new Date(tdoc.blockStart) : new Date(Date.now() - 60_000),
        blockEnd: tdoc.blockEnd ? new Date(tdoc.blockEnd) : new Date(Date.now() + 60_000),
    };
}

const contestModel = {
    isInLockoutWindow: (tdoc: any, now: Date = new Date()) => {
        if (tdoc.inWindow === false) return false;
        const window = effectiveLockoutWindow(tdoc);
        return window.blockStart <= now && now < window.blockEnd;
    },
    effectiveLockoutWindow,
    getParticipationMode: (tdoc: any) => (tdoc.participationMode === 'team' ? 'team' : 'individual'),
    isTeamBatchFinalizationPending: (tdoc: any) => tdoc.participationMode === 'team' && !!tdoc.plannedTeamBatchId && !tdoc.teamBatchId,
    hasParticipantScope: (tdoc: any) => tdoc.participantScopeMode === 'schools' || tdoc.participantScopeMode === 'groups',
    getStatus: async (_domainId: string, tid: ObjectId, uid: number) => {
        statusLookupCount += 1;
        const attendedAtRead = attended.has(`${tid.toHexString()}:${uid}`);
        const hook = beforeStatusReturn;
        beforeStatusReturn = null;
        if (hook) await hook(attendedAtRead);
        return attendedAtRead ? { attend: 1 } : null;
    },
};

const documentModel = {
    TYPE_CONTEST: 30,
    coll: {
        find() {
            contestScanCount += 1;
            return {
                async *[Symbol.asyncIterator]() {
                    for (const contest of contests) yield contest;
                },
            };
        },
    },
};

const contestTeamModel = {
    getTeamByMember: async (_domainId: string, _tid: ObjectId, uid: number) => {
        teamLookupCount += 1;
        return activeTeamMembers.has(uid) ? { active: true, memberUids: [uid] } : null;
    },
};

const userModel = {
    listGroup: async (_domainId: string, uid: number) => {
        legacyGroupLookupCount += 1;
        return (legacyGroups.get(uid) || []).map((name) => ({ name }));
    },
};

const lockoutPath = require.resolve('../src/lockout.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === lockoutPath) {
        if (request === 'hydrooj/src/model/builtin') {
            return {
                PERM: { PERM_EDIT_CONTEST: 2, PERM_ALL: PERM.PERM_ALL },
                PRIV: { PRIV_EDIT_SYSTEM: 1 },
            };
        }
        if (request === 'hydrooj/src/model/contest') return contestModel;
        if (request === 'hydrooj/src/model/contest-team') return contestTeamModel;
        if (request === 'hydrooj/src/model/document') return documentModel;
        if (request === 'hydrooj/src/model/user') return { __esModule: true, default: userModel };
        if (request === './helpers') {
            return {
                clientSessionKeyFromSession: (session: any) => session?.sid || '',
                currentClientSession: async (sid: string) => clientSessions.get(sid) || null,
                hitsParticipantScope: async (_domainId: string, tdoc: any) => {
                    scopeHelperCallCount += 1;
                    return tdoc.scopeMatches !== false;
                },
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let lockout: typeof import('../src/lockout');
try {
    delete require.cache[lockoutPath];
    lockout = require(lockoutPath);
} finally {
    Module._load = originalLoad;
}

function contestDoc(overrides: Record<string, unknown> = {}) {
    return {
        _id: contestId,
        docId: contestId,
        domainId: 'system',
        title: 'Lockout test',
        owner: 2,
        maintainer: [],
        participantScopeMode: 'none',
        assign: [],
        inWindow: true,
        ...overrides,
    } as any;
}

function clientRequestContext(
    path: string,
    options: {
        method?: string;
        query?: Record<string, string>;
        json?: boolean;
        body?: unknown;
        hasPriv?: boolean;
        hasPerm?: boolean;
        domainId?: string;
    } = {},
) {
    const redirects: string[] = [];
    const method = options.method || 'GET';
    const response = { status: null as number | null, template: null as string | null, body: {}, redirect: null as string | null };
    const context = {
        request: { path, method, query: options.query || {}, body: options.body },
        query: options.query || {},
        session: { sid: 'client-62', uid: 62 },
        HydroContext: {
            request: { path, method: method.toLowerCase(), json: options.json === true, body: options.body },
            response,
            user: { _id: 62, hasPriv: () => options.hasPriv === true, hasPerm: () => options.hasPerm === true },
            domain: { _id: options.domainId || 'system' },
        },
        redirect: (target: string) => redirects.push(target),
    } as any;
    const handler = {
        context,
        request: context.HydroContext.request,
        response,
        session: context.session,
        user: context.HydroContext.user,
        domain: context.HydroContext.domain,
    } as any;
    return { context, handler, redirects, response };
}

async function runClientRequest(request: ReturnType<typeof clientRequestContext>, onAllowed?: () => void | Promise<void>) {
    let handlerReached = false;
    let businessLogicRan = false;
    let control: string | undefined;
    await lockout.vigilGuardLockoutLayer(request.context, async () => {
        handlerReached = true;
        control = lockout.enforceBoundClientHandler(request.handler);
        if (!control) {
            businessLogicRan = true;
            await onAllowed?.();
        }
    });
    return { handlerReached, businessLogicRan, control };
}

function ordinaryBrowserRequestContext(
    path: string,
    options: {
        method?: string;
        query?: Record<string, string>;
        json?: boolean;
        uid?: number;
        domainId?: string;
        hasPriv?: boolean;
        hasPerm?: boolean;
        originalPath?: string;
        hydroOriginalPath?: string;
    } = {},
) {
    const redirects: string[] = [];
    const method = options.method || 'GET';
    const uid = options.uid ?? 70;
    const response = { status: null as number | null, template: null as string | null, body: {}, redirect: null as string | null };
    const context = {
        request: { path, method, query: options.query || {} },
        originalPath: options.originalPath,
        query: options.query || {},
        session: { uid },
        status: null as number | null,
        HydroContext: {
            request: {
                path,
                method: method.toLowerCase(),
                json: options.json === true,
                originalPath: options.hydroOriginalPath,
            },
            response,
            user: { _id: uid, hasPriv: () => options.hasPriv === true, hasPerm: () => options.hasPerm === true },
            domain: { _id: options.domainId || 'system' },
        },
        redirect: (target: string) => redirects.push(target),
    } as any;
    const handler = {
        context,
        request: context.HydroContext.request,
        response,
        session: context.session,
        user: context.HydroContext.user,
        domain: context.HydroContext.domain,
    } as any;
    return { context, handler, redirects, response };
}

async function runOrdinaryBrowserRequest(request: ReturnType<typeof ordinaryBrowserRequestContext>) {
    let handlerReached = false;
    let businessLogicRan = false;
    let control: string | undefined;
    await lockout.vigilGuardLockoutLayer(request.context, async () => {
        handlerReached = true;
        control = lockout.enforceBoundClientHandler(request.handler);
        if (!control) {
            businessLogicRan = true;
        }
    });
    return { handlerReached, businessLogicRan, control };
}

const collectRequestId = '64a000000000000000000aaa';
const COLLECT_LOCKOUT_REQUESTS: Array<{ path: string; method?: string; query?: Record<string, string>; json?: boolean }> = [
    { path: '/collect' },
    { path: '/collect', method: 'POST' },
    { path: '/admin/collect' },
    { path: '/admin/collect', method: 'POST' },
    { path: '/api/collect/pending' },
    { path: '/api/collect/pending', method: 'POST' },
    { path: `/collect/${collectRequestId}`, method: 'POST' },
];

beforeEach(() => {
    clockNow = originalDateNow();
    contests.length = 0;
    attended.clear();
    legacyGroups.clear();
    activeTeamMembers.clear();
    clientSessions.clear();
    contestScanCount = 0;
    teamLookupCount = 0;
    legacyGroupLookupCount = 0;
    statusLookupCount = 0;
    scopeHelperCallCount = 0;
    beforeStatusReturn = null;
    lockout.invalidateLockoutCache();
});

after(() => {
    Date.now = originalDateNow;
});

describe('P1.28 browser-lockout runtime facts', () => {
    it('keeps an unrestricted nonparticipant online, then locks immediately after exact cache invalidation', async () => {
        contests.push(contestDoc());

        expect(await lockout.getBrowserLockoutDecision('system', 50)).to.equal(null);
        attended.add(`${contestId.toHexString()}:50`);
        expect(await lockout.getBrowserLockoutDecision('system', 50)).to.equal(null);
        expect(contestScanCount).to.equal(1);

        lockout.invalidateLockoutCache('system', 50);
        expect(await lockout.getBrowserLockoutDecision('system', 50)).to.include({
            contestId: contestId.toHexString(),
            title: 'Lockout test',
        });
        expect(contestScanCount).to.equal(2);
    });

    it('does not let an in-flight stale miss repopulate the cache after attendance invalidation', async () => {
        contests.push(contestDoc());
        let releaseStatus!: () => void;
        let statusReadStarted!: () => void;
        const statusRead = new Promise<void>((done) => {
            statusReadStarted = done;
        });
        const release = new Promise<void>((done) => {
            releaseStatus = done;
        });
        beforeStatusReturn = async (attendedAtRead) => {
            expect(attendedAtRead).to.equal(false);
            statusReadStarted();
            await release;
        };

        const pendingDecision = lockout.getBrowserLockoutDecision('system', 63);
        await statusRead;
        attended.add(`${contestId.toHexString()}:63`);
        lockout.invalidateLockoutCache('system', 63);
        releaseStatus();

        expect(await pendingDecision).to.include({
            contestId: contestId.toHexString(),
            title: 'Lockout test',
        });
        expect(contestScanCount).to.equal(2);
    });

    it('pre-locks explicit scope and assign matches but not misses', async () => {
        contests.push(contestDoc({ participantScopeMode: 'schools', scopeMatches: false }));
        expect(await lockout.getBrowserLockoutDecision('system', 51)).to.equal(null);

        contests[0].scopeMatches = true;
        lockout.invalidateLockoutCache('system', 51);
        expect(await lockout.getBrowserLockoutDecision('system', 51)).to.not.equal(null);

        contests[0] = contestDoc({ participantScopeMode: 'groups', scopeMatches: false });
        lockout.invalidateLockoutCache('system', 51);
        expect(await lockout.getBrowserLockoutDecision('system', 51)).to.equal(null);
        contests[0].scopeMatches = true;
        lockout.invalidateLockoutCache('system', 51);
        expect(await lockout.getBrowserLockoutDecision('system', 51)).to.not.equal(null);

        contests[0] = contestDoc({ assign: ['class-a'] });
        lockout.invalidateLockoutCache('system', 52);
        expect(await lockout.getBrowserLockoutDecision('system', 52)).to.equal(null);
        legacyGroups.set(52, ['class-a']);
        lockout.invalidateLockoutCache('system', 52);
        expect(await lockout.getBrowserLockoutDecision('system', 52)).to.not.equal(null);
    });

    it('keeps invite codes attendance-gated and skips contests outside the configured window', async () => {
        contests.push(contestDoc({ _code: 'invite' }));
        expect(await lockout.getBrowserLockoutDecision('system', 53)).to.equal(null);
        attended.add(`${contestId.toHexString()}:53`);
        lockout.invalidateLockoutCache('system', 53);
        expect(await lockout.getBrowserLockoutDecision('system', 53)).to.not.equal(null);

        contests[0].blockStart = clockNow - 120_000;
        contests[0].blockEnd = clockNow;
        lockout.invalidateLockoutCache('system', 53);
        expect(await lockout.getBrowserLockoutDecision('system', 53)).to.equal(null);
    });

    it('expires a cached allow exactly when a matching audience enters the lockout window', async () => {
        const blockStart = clockNow + 1_000;
        contests.push(
            contestDoc({
                participantScopeMode: 'schools',
                scopeMatches: true,
                blockStart,
                blockEnd: blockStart + 60_000,
            }),
        );

        expect(await lockout.getBrowserLockoutDecision('system', 64)).to.equal(null);
        expect(contestScanCount).to.equal(1);

        clockNow = blockStart;
        expect(await lockout.getBrowserLockoutDecision('system', 64)).to.include({
            contestId: contestId.toHexString(),
            title: 'Lockout test',
        });
        expect(contestScanCount).to.equal(2);
    });

    it('expires a cached lock exactly when the lockout window ends', async () => {
        const blockEnd = clockNow + 1_000;
        contests.push(
            contestDoc({
                participantScopeMode: 'schools',
                scopeMatches: true,
                blockStart: clockNow - 60_000,
                blockEnd,
            }),
        );

        expect(await lockout.getBrowserLockoutDecision('system', 65)).to.not.equal(null);
        expect(contestScanCount).to.equal(1);

        clockNow = blockEnd;
        expect(await lockout.getBrowserLockoutDecision('system', 65)).to.equal(null);
        expect(contestScanCount).to.equal(2);
    });

    it('recomputes when an asynchronous audience read crosses the lockout start', async () => {
        const blockStart = clockNow + 1_000;
        contests.push(contestDoc({ blockStart, blockEnd: blockStart + 60_000 }));
        attended.add(`${contestId.toHexString()}:66`);
        let releaseStatus!: () => void;
        let statusReadStarted!: () => void;
        const statusRead = new Promise<void>((done) => {
            statusReadStarted = done;
        });
        const release = new Promise<void>((done) => {
            releaseStatus = done;
        });
        beforeStatusReturn = async (attendedAtRead) => {
            expect(attendedAtRead).to.equal(true);
            statusReadStarted();
            await release;
        };

        const pendingDecision = lockout.getBrowserLockoutDecision('system', 66);
        await statusRead;
        clockNow = blockStart;
        releaseStatus();

        expect(await pendingDecision).to.include({
            contestId: contestId.toHexString(),
            title: 'Lockout test',
        });
        expect(contestScanCount).to.equal(2);
    });

    it('recomputes when an asynchronous audience read crosses the lockout end', async () => {
        const blockEnd = clockNow + 1_000;
        contests.push(contestDoc({ blockStart: clockNow - 60_000, blockEnd }));
        attended.add(`${contestId.toHexString()}:67`);
        let releaseStatus!: () => void;
        let statusReadStarted!: () => void;
        const statusRead = new Promise<void>((done) => {
            statusReadStarted = done;
        });
        const release = new Promise<void>((done) => {
            releaseStatus = done;
        });
        beforeStatusReturn = async (attendedAtRead) => {
            expect(attendedAtRead).to.equal(true);
            statusReadStarted();
            await release;
        };

        const pendingDecision = lockout.getBrowserLockoutDecision('system', 67);
        await statusRead;
        clockNow = blockEnd;
        releaseStatus();

        expect(await pendingDecision).to.equal(null);
        expect(contestScanCount).to.equal(2);
    });

    it('does not lock a finalized team member out of the browser until publication', async () => {
        const setConfig = createDraftConfig('contest');
        setConfig.settings.codePolicy = 'acm';
        contests.push(contestDoc({ participationMode: 'team', rule: 'contest', setConfig, teamBatchId: new ObjectId() }));
        activeTeamMembers.add(54);
        expect(await lockout.getBrowserLockoutDecision('system', 54)).to.equal(null);
        setConfig.publication = 'published';
        lockout.invalidateLockoutCache('system');
        expect(await lockout.getBrowserLockoutDecision('system', 54)).to.not.equal(null);
    });

    it('locks finalized active team members only and preserves owner and maintainer bypasses', async () => {
        contests.push(contestDoc({ participationMode: 'team', plannedTeamBatchId: new ObjectId() }));
        activeTeamMembers.add(54);
        expect(await lockout.getBrowserLockoutDecision('system', 54)).to.equal(null);

        delete contests[0].plannedTeamBatchId;
        contests[0].teamBatchId = new ObjectId();
        lockout.invalidateLockoutCache('system', 54);
        expect(await lockout.getBrowserLockoutDecision('system', 54)).to.not.equal(null);

        lockout.invalidateLockoutCache('system', 55);
        expect(await lockout.getBrowserLockoutDecision('system', 55)).to.equal(null);

        contests[0] = contestDoc({ owner: 56, maintainer: [57] });
        attended.add(`${contestId.toHexString()}:56`);
        attended.add(`${contestId.toHexString()}:57`);
        expect(await lockout.getBrowserLockoutDecision('system', 56)).to.equal(null);
        expect(await lockout.getBrowserLockoutDecision('system', 57)).to.equal(null);
    });

    it('recomputes finalized team membership after roster-change domain invalidation', async () => {
        contests.push(contestDoc({ participationMode: 'team', teamBatchId: new ObjectId() }));
        expect(await lockout.getBrowserLockoutDecision('system', 58)).to.equal(null);

        activeTeamMembers.add(58);
        lockout.invalidateLockoutCache('system');
        expect(await lockout.getBrowserLockoutDecision('system', 58)).to.not.equal(null);

        activeTeamMembers.delete(58);
        lockout.invalidateLockoutCache('system');
        expect(await lockout.getBrowserLockoutDecision('system', 58)).to.equal(null);
        expect(contestScanCount).to.equal(3);
    });

    it('keeps system and domain contest-admin middleware bypasses ahead of lockout computation', async () => {
        contests.push(contestDoc());
        let continued = false;
        await lockout.vigilGuardLockoutLayer(
            {
                request: { path: '/record' },
                HydroContext: {
                    user: { _id: 60, hasPriv: () => true, hasPerm: () => false },
                    domain: { _id: 'system' },
                },
            } as any,
            async () => {
                continued = true;
            },
        );
        expect(continued).to.equal(true);
        expect(contestScanCount).to.equal(0);

        continued = false;
        await lockout.vigilGuardLockoutLayer(
            {
                request: { path: '/record' },
                HydroContext: {
                    user: { _id: 61, hasPriv: () => false, hasPerm: () => true },
                    domain: { _id: 'system' },
                },
            } as any,
            async () => {
                continued = true;
            },
        );
        expect(continued).to.equal(true);
        expect(contestScanCount).to.equal(0);
    });

    it('confines an active Client session to its bound exam workspace', async () => {
        contests.push(contestDoc());
        attended.add(`${contestId.toHexString()}:62`);
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId });

        const allowed = clientRequestContext(`/exam-mode/${contestId.toHexString()}/discussion`);
        expect(await runClientRequest(allowed)).to.deep.equal({ handlerReached: true, businessLogicRan: true, control: undefined });
        expect(allowed.redirects).to.deep.equal([]);

        const escaped = clientRequestContext('/');
        expect(await runClientRequest(escaped)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(escaped.response).to.include({ status: 302, redirect: `/d/system/exam-mode/${contestId.toHexString()}` });
        expect(escaped.context.session.uid).to.equal(62);

        const operatorEscape = clientRequestContext('/record', { hasPriv: true, hasPerm: true });
        expect(await runClientRequest(operatorEscape)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(operatorEscape.response.redirect).to.equal(`/d/system/exam-mode/${contestId.toHexString()}`);

        const otherDomainEscape = clientRequestContext('/d/another/', { domainId: 'another' });
        expect(await runClientRequest(otherDomainEscape)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(otherDomainEscape.response.redirect).to.equal(`/d/system/exam-mode/${contestId.toHexString()}`);

        const samePathInOtherDomain = clientRequestContext(`/exam-mode/${contestId.toHexString()}`, { domainId: 'another' });
        expect(await runClientRequest(samePathInOtherDomain)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(samePathInOtherDomain.response.redirect).to.equal(`/d/system/exam-mode/${contestId.toHexString()}`);

        clientSessions.delete('client-62');
        expect(await lockout.getBrowserLockoutDecision('system', 62)).to.not.equal(null);
    });

    it('keeps only contest-bound support endpoints available to the active Client session', async () => {
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId });
        const tid = contestId.toHexString();
        const allowed = [
            clientRequestContext(`/paper/${tid}/draft/100`, { method: 'PATCH' }),
            clientRequestContext('/p/100/submit', { method: 'POST', query: { tid }, json: true }),
            clientRequestContext('/p/100/file/diagram.png', { query: { tid } }),
            clientRequestContext('/record/64a000000000000000000777', { query: { tid }, json: true }),
            clientRequestContext('/record', { query: { tid, pid: '100', uidOrName: '62' }, json: true }),
        ];
        for (const request of allowed) {
            expect(await runClientRequest(request)).to.deep.equal({ handlerReached: true, businessLogicRan: true, control: undefined });
            expect(request.response.redirect).to.equal(null);
        }

        const wrongContest = clientRequestContext('/p/100/submit', {
            method: 'POST',
            query: { tid: new ObjectId().toHexString() },
            json: true,
        });
        expect(await runClientRequest(wrongContest)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(wrongContest.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);

        const htmlRecord = clientRequestContext('/record/64a000000000000000000777', { query: { tid } });
        expect(await runClientRequest(htmlRecord)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(htmlRecord.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);

        const htmlRecordList = clientRequestContext('/record', { query: { tid, uidOrName: '62' } });
        expect(await runClientRequest(htmlRecordList)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(htmlRecordList.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);

        const recordListMissingTid = clientRequestContext('/record', { query: { uidOrName: '62' }, json: true });
        expect(await runClientRequest(recordListMissingTid)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(recordListMissingTid.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);

        const recordListWrongContest = clientRequestContext('/record', {
            query: { tid: new ObjectId().toHexString(), uidOrName: '62' },
            json: true,
        });
        expect(await runClientRequest(recordListWrongContest)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
        expect(recordListWrongContest.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);

        for (const path of ['/logout', '/bind', '/claim', '/oauth/authorize', '/client-required-notice']) {
            const recoveryEscape = clientRequestContext(path);
            expect(await runClientRequest(recoveryEscape)).to.deep.equal({ handlerReached: true, businessLogicRan: false, control: 'cleanup' });
            expect(recoveryEscape.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);
        }
    });

    it('contains plain form validation errors inside the exam shell without hiding JSON errors', async () => {
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId });
        const tid = contestId.toHexString();
        const htmlForm = clientRequestContext(`/exam-mode/${tid}/discussion/create`, { method: 'POST' });
        await runClientRequest(htmlForm, async () => {
            htmlForm.response.status = 400;
            htmlForm.response.template = 'error.html';
            htmlForm.response.body = { error: { message: '字段 content 验证失败。' } };
        });
        expect(htmlForm.response).to.include({
            status: 302,
            template: null,
            redirect: `/d/system/exam-mode/${tid}/discussion/create`,
        });

        const jsonForm = clientRequestContext(`/exam-mode/${tid}/discussion/create`, { method: 'POST', json: true });
        await runClientRequest(jsonForm, async () => {
            jsonForm.response.status = 400;
            jsonForm.response.template = 'error.html';
            jsonForm.response.body = { error: { message: '字段 content 验证失败。' } };
        });
        expect(jsonForm.response).to.include({ status: 400, template: 'error.html', redirect: null });
    });

    it('wires team roster models to cache invalidation', () => {
        const teamSource = readFileSync(resolve(__dirname, '../../hydrooj/src/model/contest-team.ts'), 'utf8');
        expect(teamSource).to.include('requireVigilLockoutCacheInvalidator');
        expect(teamSource).to.include('invalidateLockoutCache(domainId)');
        const batchSource = readFileSync(resolve(__dirname, '../../hydrooj/src/model/contest-team-batch.ts'), 'utf8');
        expect(batchSource).to.include('contestTeam.requireVigilLockoutCacheInvalidator');

        const userHandler = readFileSync(resolve(__dirname, '../../hydrooj/src/handler/user.ts'), 'utf8');
        expect(userHandler).to.include('udoc.hasPerm(PERM.PERM_EDIT_CONTEST)');
        const pluginSource = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
        expect(pluginSource).to.include("ctx.on('handler/before-prepare', enforceBoundClientHandler)");
        const cache = require(require.resolve('../src/lockout-cache.ts'));
        expect(lockout.invalidateLockoutCache).to.equal(cache.invalidateLockoutCache);
        expect(lockout.getLockoutCacheGeneration).to.equal(cache.getLockoutCacheGeneration);
        expect(pluginSource).to.include('getLockoutCacheGeneration');
        expect(pluginSource).to.include('Hydro.model.vigilguard = vigilGuardModel');
    });
});

describe('Vigil exam readiness routing', () => {
    it('uses only the authenticated contest and session for shell access, direct reads, writes and finish', async () => {
        const tid = contestId.toHexString();
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId, vigilSessionId: 's-3' });
        const calls: string[] = [];
        const layer = lockout.bindStudentReadiness(async (owner, mode, next) => {
            expect(owner).to.deep.equal({ domainId: 'system', tid: contestId, uid: 62, sid: 'client-62', sessionId: 's-3' });
            calls.push(mode);
            await next();
        });
        for (const [path, method, expected] of [
            [`/d/system/exam-mode/${tid}`, 'GET', 'workspace'],
            [`/paper/${tid}`, 'GET', 'workspace'],
            [`/paper/${tid}/round/control-status`, 'GET', 'status'],
            [`/d/system/exam-mode/${tid}/round/control-status`, 'GET', 'status'],
            [`/paper/${tid}/round/start`, 'POST', 'open'],
            [`/paper/${tid}/round/answers`, 'GET', 'resource'],
            [`/paper/${tid}/draft/1`, 'PATCH', 'resource'],
            [`/paper/${tid}/round/recovery-drafts`, 'POST', 'resource'],
            [`/exam-mode/${tid}/problem/1`, 'GET', 'resource'],
            ['/p/3/file/picture.png', 'GET', 'resource'],
            ['/p/3/submit', 'POST', 'resource'],
            ['/record', 'GET', 'resource'],
            ['/api/exam-mode/finish', 'POST', 'finish'],
            [`/exam-mode/${tid}`, 'POST', undefined],
            ['/api/exam-mode/visible', 'POST', undefined],
            ['/api/exam-mode/select', 'POST', undefined],
            ['/exam-mode', 'GET', undefined],
            ['/exam-mode/600000000000000000000001', 'GET', undefined],
            ['/d/other/p/3/submit', 'POST', undefined],
        ] as const) {
            const request = clientRequestContext(path, { method, query: { tid }, json: true });
            await layer(request.context, async () => { lockout.enforceBoundClientHandler(request.handler); });
            expect(calls.splice(0)).to.deep.equal(expected ? [expected] : [], path);
        }

        const statusPoll = clientRequestContext('/api/exam-mode/finish', {
            method: 'POST',
            json: true,
            body: { phase: 'status' },
        });
        await layer(statusPoll.context, async () => { lockout.enforceBoundClientHandler(statusPoll.handler); });
        expect(calls.splice(0)).to.deep.equal([], 'POST /api/exam-mode/finish phase=status skips readiness');

        const commitFinish = clientRequestContext('/api/exam-mode/finish', {
            method: 'POST',
            json: true,
            body: { phase: 'commit' },
        });
        await layer(commitFinish.context, async () => { lockout.enforceBoundClientHandler(commitFinish.handler); });
        expect(calls.splice(0)).to.deep.equal(['finish'], 'POST /api/exam-mode/finish phase=commit runs finish readiness');
    });

    it('reports a readiness failure through the selected handler once and never repeats downstream work', async () => {
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId, vigilSessionId: 's-3' });
        const req = () => clientRequestContext(`/paper/${contestId}/start`, { method: 'POST' });
        const failure = new Error('stale');
        const request = req();
        let invoked = 0;
        await lockout.bindStudentReadiness(async () => { throw failure; })(request.context, async () => {
            invoked++;
            expect(() => lockout.enforceBoundClientHandler(request.handler)).to.throw(failure);
        });
        const next = req();
        try {
            await lockout.bindStudentReadiness((_owner, _mode, run) => run())(next.context, async () => {
                invoked++;
                throw failure;
            });
            expect.fail('downstream error lost');
        } catch (error) {
            expect(error).to.equal(failure);
        }
        expect(invoked).to.equal(2);
    });
});

describe('P2.9 file-collect lockout isolation', () => {
    it('does not mention /collect in the lockout allowlists', () => {
        const lockoutSource = readFileSync(resolve(__dirname, '../src/lockout.ts'), 'utf8');
        expect(lockoutSource).to.not.include('/collect');
    });

    it('treats collect paths as unbound Client requests and redirects to the exam workspace', async () => {
        clientSessions.set('client-62', { uid: 62, domainId: 'system', contestId });
        const tid = contestId.toHexString();
        const denied = [
            ...COLLECT_LOCKOUT_REQUESTS.map((spec) =>
                clientRequestContext(spec.path, { method: spec.method, query: spec.query, json: spec.json }),
            ),
            clientRequestContext('/collect', { query: { tid } }),
            clientRequestContext('/admin/collect', { query: { tid } }),
            clientRequestContext('/api/collect/pending', { query: { tid }, json: true }),
            clientRequestContext(`/collect/${collectRequestId}`, { method: 'POST', query: { tid }, json: true }),
            clientRequestContext('/d/system/collect'),
            clientRequestContext('/d/system/admin/collect'),
            clientRequestContext('/d/system/api/collect/pending', { json: true }),
            clientRequestContext(`/d/system/collect/${collectRequestId}`, { method: 'POST', query: { tid } }),
            clientRequestContext('/collect', { hasPriv: true, hasPerm: true }),
        ];
        for (const request of denied) {
            expect(await runClientRequest(request)).to.deep.equal({
                handlerReached: true,
                businessLogicRan: false,
                control: 'cleanup',
            });
            expect(request.response.redirect).to.equal(`/d/system/exam-mode/${tid}`);
            expect(request.context.session.uid).to.equal(62);
        }
    });

    it('drops ordinary-browser collect requests to the lockout notice', async () => {
        contests.push(contestDoc());
        attended.add(`${contestId.toHexString()}:70`);
        const rootNotice = `/client-required-notice?tid=${contestId.toHexString()}`;
        const domainNotice = `/d/system/client-required-notice?tid=${contestId.toHexString()}`;
        const denied = [
            ...COLLECT_LOCKOUT_REQUESTS.map((spec) => ({ ...spec, expectedNotice: rootNotice })),
            { path: '/d/system/collect', expectedNotice: domainNotice },
            { path: '/d/system/admin/collect', expectedNotice: domainNotice },
            { path: '/d/system/api/collect/pending', expectedNotice: domainNotice },
            { path: `/d/system/collect/${collectRequestId}`, method: 'POST' as const, expectedNotice: domainNotice },
        ];
        for (const spec of denied) {
            const request = ordinaryBrowserRequestContext(spec.path, {
                method: spec.method,
                query: spec.query,
                json: spec.json,
                uid: 70,
            });
            expect(await runOrdinaryBrowserRequest(request)).to.deep.equal({
                handlerReached: true,
                businessLogicRan: false,
                control: 'cleanup',
            });
            expect(request.response).to.deep.equal({
                status: 302,
                template: null,
                body: {},
                redirect: spec.expectedNotice,
            });
            expect(request.context.session.uid).to.equal(0);
            expect(request.context.session.scope).to.equal(PERM.PERM_ALL.toString());
        }

        const recovery = ordinaryBrowserRequestContext('/login', { uid: 70 });
        expect(await runOrdinaryBrowserRequest(recovery)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: true,
            control: undefined,
        });
        expect(recovery.response.redirect).to.equal(null);
        expect(recovery.context.session.uid).to.equal(70);
        expect(recovery.response.status).to.equal(null);
    });

    it('bypasses /d/:domainId recovery routes and preserves domain prefix on lockout redirect (ARCH-185)', async () => {
        contests.push(contestDoc({ domainId: 'schoolA' }));
        attended.add(`${contestId.toHexString()}:71`);

        for (const path of [
            '/d/schoolA/login',
            '/d/schoolA/logout',
            '/d/schoolA/register',
            '/d/schoolA/lostpass',
            '/d/schoolA/bind',
            '/d/schoolA/bind/token-1',
            '/d/schoolA/claim',
            '/d/schoolA/claim/step2',
            '/d/schoolA/oauth/callback',
            '/d/schoolA/client-required-notice',
            '/d/system/client-required-notice',
            '/d/system/register',
            '/d/system/lostpass',
            '/d/system/oauth/authorize',
        ]) {
            const domainId = path.startsWith('/d/schoolA/') ? 'schoolA' : 'system';
            const recovery = ordinaryBrowserRequestContext(path, { uid: 71, domainId });
            expect(await runOrdinaryBrowserRequest(recovery)).to.deep.equal({
                handlerReached: true,
                businessLogicRan: true,
                control: undefined,
            });
            expect(recovery.response.redirect).to.equal(null);
            expect(recovery.context.session.uid).to.equal(71);
        }

        const domainBlocked = ordinaryBrowserRequestContext('/d/schoolA/record', { uid: 71, domainId: 'schoolA' });
        expect(await runOrdinaryBrowserRequest(domainBlocked)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: false,
            control: 'cleanup',
        });
        expect(domainBlocked.response).to.deep.equal({
            status: 302,
            template: null,
            body: {},
            redirect: `/d/schoolA/client-required-notice?tid=${contestId.toHexString()}`,
        });

        // Production domainLayer strips /d/:domainId from ctx.request.path and keeps ctx.originalPath.
        const strippedDomainBlocked = ordinaryBrowserRequestContext('/record', {
            uid: 71,
            domainId: 'schoolA',
            originalPath: '/d/schoolA/record',
        });
        expect(await runOrdinaryBrowserRequest(strippedDomainBlocked)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: false,
            control: 'cleanup',
        });
        expect(strippedDomainBlocked.response).to.deep.equal({
            status: 302,
            template: null,
            body: {},
            redirect: `/d/schoolA/client-required-notice?tid=${contestId.toHexString()}`,
        });

        const hydroOriginalBlocked = ordinaryBrowserRequestContext('/record', {
            uid: 71,
            domainId: 'schoolA',
            hydroOriginalPath: '/d/schoolA/record',
        });
        expect(await runOrdinaryBrowserRequest(hydroOriginalBlocked)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: false,
            control: 'cleanup',
        });
        expect(hydroOriginalBlocked.response).to.deep.equal({
            status: 302,
            template: null,
            body: {},
            redirect: `/d/schoolA/client-required-notice?tid=${contestId.toHexString()}`,
        });

        // Stripped notice path under /d/schoolA/client-required-notice passes through without redirect loop.
        const strippedNoticeRecovery = ordinaryBrowserRequestContext('/client-required-notice', {
            uid: 71,
            domainId: 'schoolA',
            originalPath: '/d/schoolA/client-required-notice',
        });
        expect(await runOrdinaryBrowserRequest(strippedNoticeRecovery)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: true,
            control: undefined,
        });
        expect(strippedNoticeRecovery.response.redirect).to.equal(null);
        expect(strippedNoticeRecovery.context.session.uid).to.equal(71);

        // Standalone custom domain has no /d/:domainId prefix in originalPath and stays on root path.
        const rootBlocked = ordinaryBrowserRequestContext('/record', {
            uid: 71,
            domainId: 'schoolA',
            originalPath: '/record',
        });
        expect(await runOrdinaryBrowserRequest(rootBlocked)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: false,
            control: 'cleanup',
        });
        expect(rootBlocked.response).to.deep.equal({
            status: 302,
            template: null,
            body: {},
            redirect: `/client-required-notice?tid=${contestId.toHexString()}`,
        });
    });

    it('prunes out-of-window contests before DB queries and memoizes student record and legacy groups (PERF-358)', async () => {
        const farStart = clockNow + 60 * 60 * 1000;
        contests.push(
            contestDoc({
                _id: new ObjectId(),
                docId: new ObjectId(),
                participationMode: 'team',
                teamBatchId: new ObjectId(),
                blockStart: farStart,
                blockEnd: farStart + 3600_000,
            }),
            contestDoc({
                _id: new ObjectId(),
                docId: new ObjectId(),
                participantScopeMode: 'schools',
                assign: ['class-a'],
                _code: 'invite',
                blockStart: farStart,
                blockEnd: farStart + 3600_000,
            }),
        );

        expect(await lockout.getBrowserLockoutDecision('system', 80)).to.equal(null);
        expect(teamLookupCount).to.equal(0);
        expect(scopeHelperCallCount).to.equal(0);
        expect(legacyGroupLookupCount).to.equal(0);
        expect(statusLookupCount).to.equal(0);

        // Multiple active contests in-window memoize both userbind student lookup and legacy userModel.listGroup.
        contests.length = 0;
        const schoolA = new ObjectId();
        const schoolB = new ObjectId();
        const cid1 = new ObjectId();
        const cid2 = new ObjectId();
        const cid3 = new ObjectId();
        contests.push(
            contestDoc({
                _id: cid1,
                docId: cid1,
                participantScopeMode: 'schools',
                participantSchoolIds: [schoolB],
                assign: ['class-x'],
                blockStart: clockNow - 60_000,
                blockEnd: clockNow + 50_000,
            }),
            contestDoc({
                _id: cid2,
                docId: cid2,
                participantScopeMode: 'schools',
                participantSchoolIds: [schoolA],
                assign: ['class-a'],
                blockStart: clockNow - 60_000,
                blockEnd: clockNow + 30_000,
            }),
            contestDoc({
                _id: cid3,
                docId: cid3,
                participantScopeMode: 'schools',
                participantSchoolIds: [schoolA],
                assign: ['class-b'],
                blockStart: clockNow - 60_000,
                blockEnd: clockNow + 40_000,
            }),
        );
        legacyGroups.set(81, ['class-a', 'class-b']);

        const prevHydro = (global as any).Hydro;
        let findStudentCalls = 0;
        (global as any).Hydro = {
            model: {
                userbind: {
                    findStudentsByUserIds: async (_domainId: string, uids: number[]) => {
                        findStudentCalls += 1;
                        return { [String(uids[0])]: { schoolId: schoolA, groupIds: [] } };
                    },
                },
            },
        };
        try {
            lockout.invalidateLockoutCache('system', 81);
            const decision = await lockout.getBrowserLockoutDecision('system', 81);
            expect(decision?.contestId).to.equal(cid2.toHexString());
            expect(findStudentCalls).to.equal(1);
            expect(legacyGroupLookupCount).to.equal(1);
        } finally {
            (global as any).Hydro = prevHydro;
        }
    });

    it('immediately revokes a stale or deactivated Vigil session cookie even on open contests or operator sessions, while keeping launch routes reachable', async () => {
        const openContestId = new ObjectId().toHexString();
        const revokedCtx = clientRequestContext('/p/100', { hasPriv: true, hasPerm: true, domainId: 'schoolA' });
        Object.assign(revokedCtx.context.session, {
            _id: 'hydro-sid',
            sid: 'revoked-client-62',
            sessionId: 'revoked-client-62',
            examSessionId: 'ses-old-62',
            examContestId: openContestId,
            uid: 62,
        });
        revokedCtx.context.originalPath = '/d/schoolA/p/100';

        expect(await runClientRequest(revokedCtx)).to.deep.equal({
            handlerReached: true,
            businessLogicRan: false,
            control: 'cleanup',
        });
        expect(revokedCtx.context.session.uid).to.equal(0);
        expect(revokedCtx.context.session.sessionId).to.equal(undefined);
        expect(revokedCtx.context.session.sid).to.equal(undefined);
        expect(revokedCtx.context.session.examSessionId).to.equal(undefined);
        expect(revokedCtx.context.session.examContestId).to.equal(undefined);
        expect(revokedCtx.response).to.include({
            status: 302,
            redirect: `/d/schoolA/client-required-notice?tid=${openContestId}`,
        });

        for (const entryPath of ['/vigil-launch', '/d/schoolA/vigil-launch', '/api/vigil/exchange-access-token']) {
            const relaunch = clientRequestContext(entryPath, { domainId: 'schoolA' });
            Object.assign(relaunch.context.session, {
                _id: 'hydro-sid',
                sid: 'revoked-client-62',
                sessionId: 'revoked-client-62',
                examSessionId: 'ses-old-62',
                examContestId: openContestId,
                uid: 62,
            });
            expect(await runClientRequest(relaunch)).to.deep.equal({
                handlerReached: true,
                businessLogicRan: true,
                control: undefined,
            });
            expect(relaunch.context.session.uid).to.equal(62);
            expect(relaunch.context.session.sessionId).to.equal(undefined);
        }
    });

    it('applies personal browser unlock D + B per student without delaying peers (LINK.1 A06 / A07 / A19 / Q6)', async () => {
        const base = Date.UTC(2026, 11, 28, 10, 0, 0); // T = 10:00:00Z
        const cid = new ObjectId();
        const setConfig = createDraftConfig('exam');
        setConfig.publication = 'published';
        const roundsByKey = new Map<string, Array<Record<string, unknown>>>();

        const roundDb = {
            collection(name: string) {
                if (name !== 'contest.rounds') throw new Error(`unexpected collection ${name}`);
                return {
                    find(filter: {
                        domainId: string;
                        tid: ObjectId | { $in: ObjectId[] };
                        participantKey: string;
                        effectiveDeadlineAt?: { $gt?: Date };
                    }) {
                        const tids = filter.tid instanceof ObjectId ? [filter.tid] : filter.tid.$in;
                        const gt = filter.effectiveDeadlineAt?.$gt;
                        const rows: Array<Record<string, unknown>> = [];
                        for (const tid of tids) {
                            const list = roundsByKey.get(`${filter.domainId}:${tid.toHexString()}:${filter.participantKey}`) || [];
                            for (const row of list) {
                                if (gt instanceof Date) {
                                    const eff = row.effectiveDeadlineAt;
                                    if (!(eff instanceof Date) || eff.getTime() <= gt.getTime()) continue;
                                }
                                rows.push({ ...row, tid });
                            }
                        }
                        return {
                            project() {
                                return this;
                            },
                            toArray: async () => rows,
                        };
                    },
                };
            },
        };
        (lockout as any).setLockoutDbForTest(roundDb);
        try {
            contests.push({
                _id: cid,
                docId: cid,
                domainId: 'system',
                owner: 1,
                title: '期末机考',
                entryMode: 'client_required',
                vigilEnabled: true,
                rule: 'exam',
                setConfig,
                beginAt: new Date(base - 60 * 60_000),
                endAt: new Date(base),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: base - 90 * 60_000,
                blockEnd: base + 10 * 60_000,
                participantScopeMode: 'schools',
                scopeMatches: true,
            });
            // Student A (uid 11): extended to 10:20 -> browser unlock 10:30
            roundsByKey.set(`system:${cid.toHexString()}:u:11`, [
                {
                    roundNo: 1,
                    state: 'open',
                    startedAt: new Date(base - 55 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base + 20 * 60_000),
                    closedAt: null,
                },
            ]);
            // Student B (uid 12): no extension (D = 10:00) -> browser unlock 10:10
            roundsByKey.set(`system:${cid.toHexString()}:u:12`, [
                {
                    roundNo: 1,
                    state: 'open',
                    startedAt: new Date(base - 55 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base),
                    closedAt: null,
                },
            ]);
            // Student C (uid 13): unextended, handed in early at 09:40 -> still locked until 10:10 (A07)
            roundsByKey.set(`system:${cid.toHexString()}:u:13`, [
                {
                    roundNo: 1,
                    state: 'closed',
                    closeReason: 'student_hand_in',
                    startedAt: new Date(base - 55 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base),
                    closedAt: new Date(base - 20 * 60_000),
                },
            ]);
            // Student D (uid 14): round 1 extended to 10:20 (closed), round 2 retake has D = 10:00 -> uses latest round (10:10, Q20)
            roundsByKey.set(`system:${cid.toHexString()}:u:14`, [
                {
                    roundNo: 1,
                    state: 'closed',
                    closeReason: 'student_hand_in',
                    startedAt: new Date(base - 55 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base + 20 * 60_000),
                    closedAt: new Date(base - 30 * 60_000),
                },
                {
                    roundNo: 2,
                    state: 'open',
                    startedAt: new Date(base - 25 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base),
                    closedAt: null,
                },
            ]);

            // 10:05: everyone locked, with personal blockEnd
            clockNow = base + 5 * 60_000;
            lockout.invalidateLockoutCache('system');
            expect((await lockout.getBrowserLockoutDecision('system', 11))?.blockEnd).to.equal(base + 30 * 60_000);
            expect((await lockout.getBrowserLockoutDecision('system', 12))?.blockEnd).to.equal(base + 10 * 60_000);
            expect((await lockout.getBrowserLockoutDecision('system', 13))?.blockEnd).to.equal(base + 10 * 60_000);
            expect((await lockout.getBrowserLockoutDecision('system', 14))?.blockEnd).to.equal(base + 10 * 60_000);

            // 10:10: B, C, D unlock; A MUST remain locked until 10:30
            clockNow = base + 10 * 60_000;
            expect(await lockout.getBrowserLockoutDecision('system', 12)).to.equal(null);
            expect(await lockout.getBrowserLockoutDecision('system', 13)).to.equal(null);
            expect(await lockout.getBrowserLockoutDecision('system', 14)).to.equal(null);
            expect((await lockout.getBrowserLockoutDecision('system', 11))?.blockEnd).to.equal(base + 30 * 60_000);

            // 10:29:59: A still locked
            clockNow = base + 30 * 60_000 - 1000;
            expect((await lockout.getBrowserLockoutDecision('system', 11))?.blockEnd).to.equal(base + 30 * 60_000);

            // 10:30:00: A unlocks
            clockNow = base + 30 * 60_000;
            expect(await lockout.getBrowserLockoutDecision('system', 11)).to.equal(null);

            // Explicit B = 0 preserves 0 minutes (not default 30m)
            contests[0].clientLoginBlockAfterMinutes = 0;
            contests[0].blockEnd = base;
            clockNow = base + 20 * 60_000 - 1000;
            lockout.invalidateLockoutCache('system');
            expect((await lockout.getBrowserLockoutDecision('system', 11))?.blockEnd).to.equal(base + 20 * 60_000);
            expect(await lockout.getBrowserLockoutDecision('system', 12)).to.equal(null);
            clockNow = base + 20 * 60_000;
            expect(await lockout.getBrowserLockoutDecision('system', 11)).to.equal(null);
        } finally {
            (lockout as any).setLockoutDbForTest(null);
        }
    });

    it('keeps simultaneous client_required contests isolated so unlocking A never bypasses B (LINK.1 X14)', async () => {
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cidA = new ObjectId();
        const cidB = new ObjectId();
        const setConfig = createDraftConfig('exam');
        setConfig.publication = 'published';
        const roundsByKey = new Map<string, Array<Record<string, unknown>>>();
        const roundDb = {
            collection(name: string) {
                if (name !== 'contest.rounds') throw new Error(`unexpected collection ${name}`);
                return {
                    find(filter: {
                        domainId: string;
                        tid: ObjectId | { $in: ObjectId[] };
                        participantKey: string;
                        effectiveDeadlineAt?: { $gt?: Date };
                    }) {
                        const tids = filter.tid instanceof ObjectId ? [filter.tid] : filter.tid.$in;
                        const gt = filter.effectiveDeadlineAt?.$gt;
                        const rows: Array<Record<string, unknown>> = [];
                        for (const tid of tids) {
                            const list = roundsByKey.get(`${filter.domainId}:${tid.toHexString()}:${filter.participantKey}`) || [];
                            for (const row of list) {
                                if (gt instanceof Date) {
                                    const eff = row.effectiveDeadlineAt;
                                    if (!(eff instanceof Date) || eff.getTime() <= gt.getTime()) continue;
                                }
                                rows.push({ ...row, tid });
                            }
                        }
                        return {
                            project() {
                                return this;
                            },
                            toArray: async () => rows,
                        };
                    },
                };
            },
        };
        (lockout as any).setLockoutDbForTest(roundDb);
        try {
            contests.push(
                {
                    _id: cidA,
                    docId: cidA,
                    domainId: 'system',
                    owner: 1,
                    title: 'A 场',
                    entryMode: 'client_required',
                    vigilEnabled: true,
                    rule: 'exam',
                    setConfig,
                    beginAt: new Date(base - 60 * 60_000),
                    endAt: new Date(base),
                    clientLoginBlockBeforeMinutes: 30,
                    clientLoginBlockAfterMinutes: 10,
                    blockStart: base - 90 * 60_000,
                    blockEnd: base + 10 * 60_000,
                    participantScopeMode: 'schools',
                    scopeMatches: true,
                },
                {
                    _id: cidB,
                    docId: cidB,
                    domainId: 'system',
                    owner: 1,
                    title: 'B 场',
                    entryMode: 'client_required',
                    vigilEnabled: true,
                    rule: 'exam',
                    setConfig,
                    beginAt: new Date(base - 30 * 60_000),
                    endAt: new Date(base + 40 * 60_000),
                    clientLoginBlockBeforeMinutes: 30,
                    clientLoginBlockAfterMinutes: 10,
                    blockStart: base - 60 * 60_000,
                    blockEnd: base + 50 * 60_000,
                    participantScopeMode: 'schools',
                    scopeMatches: true,
                },
            );
            // Student A (uid 21): extended on A to 10:20 (unlock 10:30), normal on B (unlock 10:50)
            roundsByKey.set(`system:${cidA.toHexString()}:u:21`, [
                {
                    roundNo: 1,
                    state: 'open',
                    startedAt: new Date(base - 50 * 60_000),
                    baseDeadlineAt: new Date(base),
                    effectiveDeadlineAt: new Date(base + 20 * 60_000),
                    closedAt: null,
                },
            ]);
            // At 10:15: student 22 (unextended on A, unlocked on A at 10:10) MUST still be locked by B (10:50).
            clockNow = base + 15 * 60_000;
            lockout.invalidateLockoutCache('system');
            const peerDecision = await lockout.getBrowserLockoutDecision('system', 22);
            expect(peerDecision?.contestId).to.equal(cidB.toHexString());
            expect(peerDecision?.blockEnd).to.equal(base + 50 * 60_000);

            // At 10:15: student 21 gets soonest lock A (10:30).
            const extendedDecision = await lockout.getBrowserLockoutDecision('system', 21);
            expect(extendedDecision?.contestId).to.equal(cidA.toHexString());
            expect(extendedDecision?.blockEnd).to.equal(base + 30 * 60_000);

            // At 10:30: A unlocks for student 21, cache expires at 10:30, MUST immediately switch to B (10:50).
            clockNow = base + 30 * 60_000;
            const afterAUnlocks = await lockout.getBrowserLockoutDecision('system', 21);
            expect(afterAUnlocks?.contestId).to.equal(cidB.toHexString());
            expect(afterAUnlocks?.blockEnd).to.equal(base + 50 * 60_000);
        } finally {
            (lockout as any).setLockoutDbForTest(null);
        }
    });

    it('prevents a stale concurrent read from repopulating lockout cache after a personal deadline reduction (LINK.1 X14)', async () => {
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cid = new ObjectId();
        let personalDeadline = new Date(base + 20 * 60_000);
        clockNow = base + 15 * 60_000;
        contests.push({
            _id: cid,
            docId: cid,
            domainId: 'system',
            owner: 1,
            title: '旧版个人限时考试',
            entryMode: 'client_required',
            vigilEnabled: true,
            rule: 'exam',
            beginAt: new Date(base - 60 * 60_000),
            endAt: new Date(base),
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
            blockStart: base - 90 * 60_000,
            blockEnd: base + 10 * 60_000,
        });
        attended.add(`${cid.toHexString()}:31`);
        const origGetStatus = contestModel.getStatus;
        let releaseRead!: () => void;
        let enteredRead!: () => void;
        const readEntered = new Promise<void>((done) => {
            enteredRead = done;
        });
        const readGate = new Promise<void>((done) => {
            releaseRead = done;
        });
        let firstCall = true;
        contestModel.getStatus = async (_domainId: string, tid: ObjectId, uid: number) => {
            if (uid === 31 && tid.equals(cid)) {
                const snap = personalDeadline;
                if (firstCall) {
                    firstCall = false;
                    enteredRead();
                    await readGate;
                }
                return {
                    attend: 1,
                    startAt: new Date(base - 55 * 60_000),
                    effectiveDeadlineAt: snap,
                } as any;
            }
            return origGetStatus(_domainId, tid, uid);
        };
        try {
            lockout.invalidateLockoutCache('system', 31);
            const inFlight = lockout.getBrowserLockoutDecision('system', 31);
            const entered = await Promise.race([
                readEntered.then(() => true),
                inFlight.then(() => false),
            ]);
            if (!entered) {
                releaseRead();
                throw new Error('getBrowserLockoutDecision pruned extended contest before consulting personal deadline status');
            }
            // Teacher reduces personal deadline back to T = 10:00 and invalidates cache while inFlight is suspended
            personalDeadline = new Date(base);
            lockout.invalidateLockoutCache('system', 31);
            releaseRead();

            // Retry inside getBrowserLockoutDecision re-reads fresh state (unlocked at 10:15) and never caches stale lock.
            expect(await inFlight).to.equal(null);
            expect(await lockout.getBrowserLockoutDecision('system', 31)).to.equal(null);
        } finally {
            releaseRead();
            contestModel.getStatus = origGetStatus;
        }
    });

    it('carries personal blockEnd D+B across session.uid=0 lockout redirect into ClientRequiredNoticeHandler without trusting query params (T10-D-02)', async () => {
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cid = new ObjectId();
        const otherCid = new ObjectId();
        const personalDeadline = new Date(base + 40 * 60_000); // D = T + 40m -> D + B = T + 50m
        clockNow = base + 20 * 60_000; // Between T + B (10:10) and D + B (10:50)
        contests.push(
            {
                _id: cid,
                docId: cid,
                domainId: 'system',
                owner: 1,
                title: '个人延时考试',
                entryMode: 'client_required',
                vigilEnabled: true,
                rule: 'exam',
                beginAt: new Date(base - 60 * 60_000),
                endAt: new Date(base),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: base - 90 * 60_000,
                blockEnd: base + 10 * 60_000,
            },
            {
                _id: otherCid,
                docId: otherCid,
                domainId: 'system',
                owner: 1,
                title: '另一场考试',
                entryMode: 'client_required',
                vigilEnabled: true,
                rule: 'exam',
                beginAt: new Date(base - 60 * 60_000),
                endAt: new Date(base + 5 * 60_000),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: base - 90 * 60_000,
                blockEnd: base + 15 * 60_000,
            },
        );
        attended.add(`${cid.toHexString()}:32`);
        const origGetStatus = contestModel.getStatus;
        contestModel.getStatus = async (_domainId: string, tid: ObjectId, uid: number) => {
            if (uid === 32 && tid.equals(cid)) {
                return { attend: 1, startAt: new Date(base - 55 * 60_000), effectiveDeadlineAt: personalDeadline } as any;
            }
            return origGetStatus(_domainId, tid, uid);
        };

        const handlerPath = require.resolve('../src/handler.ts');
        const savedHandlerMod = require.cache[handlerPath];
        const restoreLoad = Module._load;
        try {
            lockout.invalidateLockoutCache('system', 32);
            const blockedReq = ordinaryBrowserRequestContext('/record', { uid: 32, domainId: 'system' });
            const outcome = await runOrdinaryBrowserRequest(blockedReq);
            expect(outcome.control).to.equal('cleanup');
            expect(blockedReq.context.session.uid).to.equal(0);
            expect(blockedReq.response.redirect).to.equal(`/client-required-notice?tid=${cid.toHexString()}`);

            const routes = new Map<string, any>();
            Module._load = function inject(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === handlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ContestNotFoundError: class extends Error {},
                            Handler: class {},
                            ObjectId,
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PRIV: { PRIV_EDIT_SYSTEM: 1 },
                            Types: { ObjectId: Object },
                        };
                    }
                    if (request === 'hydrooj/src/model/contest') {
                        return {
                            ...contestModel,
                            get: async (_domainId: string, tid: ObjectId) => contests.find((c) => c.docId.equals(tid)) ?? null,
                            requirePublishedForStudent: () => undefined,
                        };
                    }
                    if (request === './contest-sync') return { syncContestMirror: async () => undefined };
                    if (request === './lockout') return lockout;
                }
                return restoreLoad.call(this, request, parent, isMain);
            };
            delete require.cache[handlerPath];
            const noticeMod = require(handlerPath) as typeof import('../src/handler');
            noticeMod.applyHandlers({
                Route(name: string, _path: string, Ctor: any) {
                    routes.set(name, Ctor);
                },
            } as any);
            const NoticeCtor = routes.get('client_required_notice');
            const noticeHandler = new NoticeCtor();
            noticeHandler.user = { _id: 0 };
            noticeHandler.session = blockedReq.context.session;
            noticeHandler.request = { query: { tid: cid.toHexString(), blockEnd: '9999999999999' } };
            noticeHandler.response = { body: {} };
            await noticeHandler.get('system', cid);

            expect(new Date(noticeHandler.response.body.blockEnd).getTime()).to.equal(base + 50 * 60_000);

            // Different tid on the same anonymous session must NOT inherit cid's personal blockEnd
            const otherHandler = new NoticeCtor();
            otherHandler.user = { _id: 0 };
            otherHandler.session = blockedReq.context.session;
            otherHandler.request = { query: { tid: otherCid.toHexString() } };
            otherHandler.response = { body: {} };
            await otherHandler.get('system', otherCid);
            expect(new Date(otherHandler.response.body.blockEnd).getTime()).to.equal(base + 15 * 60_000);
        } finally {
            Module._load = restoreLoad;
            contestModel.getStatus = origGetStatus;
            if (savedHandlerMod) require.cache[handlerPath] = savedHandlerMod;
            else delete require.cache[handlerPath];
        }
    });

    async function runLoginLockoutNoticeFlow(options: {
        domainId: string;
        uid: number;
        uname: string;
        title: string;
        requestHost?: string;
        domainHost?: string;
    }) {
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cid = new ObjectId();
        const personalDeadline = new Date(base + 40 * 60_000); // D = T + 40m -> D + B = T + 50m
        clockNow = base + 20 * 60_000;
        contests.push({
            _id: cid,
            docId: cid,
            domainId: options.domainId,
            owner: 1,
            title: options.title,
            entryMode: 'client_required',
            vigilEnabled: true,
            rule: 'exam',
            beginAt: new Date(base - 60 * 60_000),
            endAt: new Date(base),
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
            blockStart: base - 90 * 60_000,
            blockEnd: base + 10 * 60_000,
        });
        attended.add(`${cid.toHexString()}:${options.uid}`);
        const origGetStatus = contestModel.getStatus;
        contestModel.getStatus = async (_domainId: string, tid: ObjectId, uid: number) => {
            if (uid === options.uid && tid.equals(cid)) {
                return { attend: 1, startAt: new Date(base - 55 * 60_000), effectiveDeadlineAt: personalDeadline } as any;
            }
            return origGetStatus(_domainId, tid, uid);
        };

        const userHandlerPath = require.resolve('../../hydrooj/src/handler/user.ts');
        const noticeHandlerPath = require.resolve('../src/handler.ts');
        const hydroErrorPath = require.resolve('../../hydrooj/src/error');
        const savedUserMod = require.cache[userHandlerPath];
        const savedNoticeMod = require.cache[noticeHandlerPath];
        const restoreLoad = Module._load;
        const prevHydro = Object.getOwnPropertyDescriptor(globalThis, 'Hydro');
        try {
            const studentUser = {
                _id: options.uid,
                uname: options.uname,
                tfa: false,
                authn: false,
                hasPriv: (p: number) => p === 1,
                hasPerm: () => false,
                checkPassword: async () => undefined,
            };
            const errors = require(hydroErrorPath);
            const NoticeContestNotFoundError = class extends Error {};
            class LoginHandlerStub {
                args: Record<string, unknown> = { domainId: options.domainId };
                domain: Record<string, unknown> = { _id: options.domainId, registerRedirect: '/welcome', ...(options.domainHost ? { host: options.domainHost } : {}) };
                user = { _id: 0, hasPriv: () => false, hasPerm: () => false };
                session: Record<string, unknown> = {};
                context = { HydroContext: { user: { _id: 0 } } };
                ctx = {};
                request = { referer: '/login', ip: '127.0.0.1', host: options.requestHost || 'oj.test', headers: { origin: 'https://oj.test' } };
                response = { body: {} as Record<string, unknown>, template: '', redirect: undefined as string | undefined };
                url = (name: string, kwargs: Record<string, any> = {}) => {
                    const target = String(kwargs.domainId || this.args.domainId || 'system');
                    const host = this.domain?.host;
                    const matchesCustomHost = Boolean(
                        this.request.host &&
                        (Array.isArray(host) ? host.includes(this.request.host) : Boolean(host) && this.request.host === host),
                    );
                    const rootDomainId = matchesCustomHost ? String(this.args.domainId || 'system') : 'system';
                    const prefix = target && target !== rootDomainId ? `/d/${encodeURIComponent(target)}` : '';
                    const qObj = kwargs.query as Record<string, unknown> | undefined;
                    const q = qObj ? `?${new URLSearchParams(Object.entries(qObj).map(([k, v]): [string, string] => [k, String(v)])).toString()}` : '';
                    if (name === 'homepage') return prefix ? `${prefix}/` : '/';
                    if (name === 'client_required_notice') return `${prefix}/client-required-notice${q}`;
                    return `${prefix}/${name}${q}`;
                };

                async limitRate() { return Promise.resolve(); }
                checkPriv() { return undefined; }
            }
            const userRoutes = new Map<string, any>();
            const noticeRoutes = new Map<string, any>();
            Module._load = function inject(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === userHandlerPath) {
                    if (request === '../service/server') {
                        return {
                            Handler: LoginHandlerStub,
                            Query: () => ({}),
                            param: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
                            post: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
                            Types: new Proxy({}, { get: () => Object.assign((..._a: unknown[]) => [null, () => true], [null, () => true]) }),
                        };
                    }
                    if (request === '../error') return errors;
                    if (request === '../model/builtin') return { PERM: { PERM_EDIT_CONTEST: 2, PERM_ALL: PERM.PERM_ALL }, PRIV: { PRIV_EDIT_SYSTEM: 4, PRIV_USER_PROFILE: 1 }, STATUS: {} };
                    if (request === '../model/user') return { __esModule: true, default: { getByUname: async () => studentUser, getByEmail: async () => null, getById: async () => studentUser, setById: async () => undefined } };
                    if (request === '../model/system') return { __esModule: true, default: { get: (k: string) => (k === 'server.login' ? true : k === 'server.url' ? 'https://oj.test/' : undefined) } };
                    if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => false } };
                    if (request === '../model/virtual-account') return { isVirtualAccountDoc: () => false, isReservedVirtualAccountEmail: () => false };
                    if (request === '../model/oplog') return { log: async () => undefined };
                    if (request.startsWith('../model/') || request.startsWith('../script/') || (request.startsWith('../lib/') && request !== '../lib/collect-signing-return')) return {};
                    if (request === '../service/student-directory') return {};
                }
                if (parent?.filename === noticeHandlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ContestNotFoundError: NoticeContestNotFoundError,
                            Handler: class {},
                            ObjectId,
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PRIV: { PRIV_EDIT_SYSTEM: 1 },
                            Types: { ObjectId: Object },
                        };
                    }
                    if (request === 'hydrooj/src/model/contest') {
                        return {
                            ...contestModel,
                            get: async (domainId: string, tid: ObjectId) => {
                                const doc = contests.find((c) => c.domainId === domainId && c.docId.equals(tid));
                                if (!doc) throw new NoticeContestNotFoundError();
                                return doc;
                            },
                            requirePublishedForStudent: () => undefined,
                        };
                    }
                    if (request === './contest-sync') return { syncContestMirror: async () => undefined };
                    if (request === './lockout') return lockout;
                }
                return restoreLoad.call(this, request, parent, isMain);
            };

            Object.defineProperty(globalThis, 'Hydro', {
                configurable: true,
                value: { model: { vigilguard: { getBrowserLockoutDecision: lockout.getBrowserLockoutDecision } }, module: {}, ui: {} },
            });
            lockout.invalidateLockoutCache(options.domainId, options.uid);

            delete require.cache[userHandlerPath];
            const userMod = require(userHandlerPath) as { apply: (ctx: unknown) => Promise<void> };
            await userMod.apply({
                Route(name: string, _path: string, Ctor: any) { userRoutes.set(name, Ctor); },
                oauth: { providers: {}, provide() {} },
                async inject(_names: string[], cb: (ctx: { api: { provide: () => void } }) => void) { cb({ api: { provide() {} } }); },
            } as any);

            delete require.cache[noticeHandlerPath];
            const noticeMod = require(noticeHandlerPath) as typeof import('../src/handler');
            noticeMod.applyHandlers({
                Route(name: string, _path: string, Ctor: any) { noticeRoutes.set(name, Ctor); },
            } as any);

            const LoginCtor = userRoutes.get('user_login');
            const loginHandler = new LoginCtor();
            await loginHandler.post(options.domainId, options.uname, 'correct-password');

            const redirectPath = String(loginHandler.response.redirect || '').split('?')[0];
            const routedMatch = /^\/d\/([^/]+)\/client-required-notice$/.exec(redirectPath);
            const resolvedDomainId = routedMatch ? decodeURIComponent(routedMatch[1]) : options.domainHost && options.requestHost === options.domainHost ? options.domainId : 'system';

            const NoticeCtor = noticeRoutes.get('client_required_notice');
            const noticeHandler = new NoticeCtor();
            noticeHandler.user = { _id: 0 };
            noticeHandler.session = loginHandler.session;
            noticeHandler.request = { query: { tid: cid.toHexString() } };
            noticeHandler.response = { body: {} };
            await noticeHandler.get(resolvedDomainId, cid);
            return { base, cid, loginHandler, noticeHandler };
        } finally {
            Module._load = restoreLoad;
            contestModel.getStatus = origGetStatus;
            if (prevHydro) Object.defineProperty(globalThis, 'Hydro', prevHydro);
            else Reflect.deleteProperty(globalThis, 'Hydro');
            if (savedUserMod) require.cache[userHandlerPath] = savedUserMod;
            else delete require.cache[userHandlerPath];
            if (savedNoticeMod) require.cache[noticeHandlerPath] = savedNoticeMod;
            else delete require.cache[noticeHandlerPath];
        }
    }

    it('carries personal blockEnd D+B across UserLoginHandler blockNormalBrowserLoginIfNeeded session.uid=0 redirect (T10-D-02)', async () => {
        const { base, cid, loginHandler, noticeHandler } = await runLoginLockoutNoticeFlow({
            domainId: 'system',
            uid: 33,
            uname: 'stu33',
            title: '登录跳转延时考试',
        });
        expect(loginHandler.session.uid).to.equal(0);
        expect(loginHandler.response.redirect).to.equal(`/client-required-notice?tid=${cid.toHexString()}`);
        expect(new Date(noticeHandler.response.body.blockEnd).getTime()).to.equal(base + 50 * 60_000);
    });

    it('preserves /d/:domainId across UserLoginHandler browser lockout redirect and consumes personal notice while keeping root path on custom hosts (P49-06)', async () => {
        const pathRes = await runLoginLockoutNoticeFlow({
            domainId: 'schoolA',
            uid: 34,
            uname: 'stu34',
            title: '分域延时考试',
        });
        expect(pathRes.loginHandler.session.uid).to.equal(0);
        expect(pathRes.loginHandler.response.redirect).to.equal(`/d/schoolA/client-required-notice?tid=${pathRes.cid.toHexString()}`);
        expect(pathRes.noticeHandler.response.body.title).to.equal('分域延时考试');
        expect(new Date(pathRes.noticeHandler.response.body.blockEnd).getTime()).to.equal(pathRes.base + 50 * 60_000);
        expect(pathRes.loginHandler.session.vigilLockoutNotice).to.equal(null);

        const hostRes = await runLoginLockoutNoticeFlow({
            domainId: 'schoolB',
            uid: 35,
            uname: 'stu35',
            title: '独立域名考试',
            requestHost: 'lab.oj.test',
            domainHost: 'lab.oj.test',
        });
        expect(hostRes.loginHandler.session.uid).to.equal(0);
        expect(hostRes.loginHandler.response.redirect).to.equal(`/client-required-notice?tid=${hostRes.cid.toHexString()}`);
        expect(hostRes.noticeHandler.response.body.title).to.equal('独立域名考试');
        expect(new Date(hostRes.noticeHandler.response.body.blockEnd).getTime()).to.equal(hostRes.base + 50 * 60_000);
    });

    function loadHydroSessionOmit(): <T extends object>(obj: T, keys: string[]) => Record<string, unknown> {
        const lodashPath = require.resolve('lodash', { paths: [resolve(__dirname, '../../hydrooj')] });
        return (require(lodashPath) as { omit: <T extends object>(obj: T, keys: string[]) => Record<string, unknown> }).omit;
    }

    async function withNoticeHandlerRoute(fn: (NoticeCtor: any) => Promise<void>) {
        const handlerPath = require.resolve('../src/handler.ts');
        const savedHandlerMod = require.cache[handlerPath];
        const restoreLoad = Module._load;
        const routes = new Map<string, any>();
        try {
            Module._load = function inject(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === handlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ContestNotFoundError: class extends Error {},
                            Handler: class {},
                            ObjectId,
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PRIV: { PRIV_EDIT_SYSTEM: 1 },
                            Types: { ObjectId: Object },
                        };
                    }
                    if (request === 'hydrooj/src/model/contest') {
                        return {
                            ...contestModel,
                            get: async (_domainId: string, tid: ObjectId) => contests.find((c) => c.docId.equals(tid)) ?? null,
                            requirePublishedForStudent: () => undefined,
                        };
                    }
                    if (request === './contest-sync') return { syncContestMirror: async () => undefined };
                    if (request === './lockout') return lockout;
                }
                return restoreLoad.call(this, request, parent, isMain);
            };
            delete require.cache[handlerPath];
            const noticeMod = require(handlerPath) as typeof import('../src/handler');
            noticeMod.applyHandlers({
                Route(name: string, _path: string, Ctor: any) {
                    routes.set(name, Ctor);
                },
            } as any);
            await fn(routes.get('client_required_notice'));
        } finally {
            Module._load = restoreLoad;
            if (savedHandlerMod) require.cache[handlerPath] = savedHandlerMod;
            else delete require.cache[handlerPath];
        }
    }

    it('clears vigilLockoutNotice with null on prototype-backed sessions and rejects/consumes expired or matched notices (W3-O-F4)', async () => {
        const omit = loadHydroSessionOmit();
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cid = new ObjectId();
        const otherCid = new ObjectId();
        clockNow = base + 20 * 60_000;
        contests.push(
            {
                _id: cid,
                docId: cid,
                domainId: 'system',
                owner: 1,
                title: '原型会话通知清理测试',
                entryMode: 'client_required',
                vigilEnabled: true,
                rule: 'exam',
                beginAt: new Date(base - 60 * 60_000),
                endAt: new Date(base),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: base - 90 * 60_000,
                blockEnd: base + 10 * 60_000,
            },
            {
                _id: otherCid,
                docId: otherCid,
                domainId: 'system',
                owner: 1,
                title: '另一场考试',
                entryMode: 'client_required',
                vigilEnabled: true,
                rule: 'exam',
                beginAt: new Date(base - 60 * 60_000),
                endAt: new Date(base + 5 * 60_000),
                clientLoginBlockBeforeMinutes: 30,
                clientLoginBlockAfterMinutes: 10,
                blockStart: base - 90 * 60_000,
                blockEnd: base + 15 * 60_000,
            },
        );

        const noticePayload = {
            domainId: 'system',
            contestId: cid.toHexString(),
            blockEnd: base + 50 * 60_000,
        };
        const persistedBeforeRevoke = {
            _id: 'sid_proto_revoke',
            uid: 99,
            recreate: false,
            vigilLockoutNotice: noticePayload,
        };
        const revokedSession = Object.create(persistedBeforeRevoke);
        lockout.applyBrowserLockoutResponse(revokedSession, { status: 200 }, '/login');
        const persistedAfterRevoke = omit(revokedSession, ['_id', 'recreate']);
        expect(persistedAfterRevoke.vigilLockoutNotice).to.equal(null);
        expect(lockout.readBrowserLockoutNotice(persistedAfterRevoke, 'system', cid.toHexString())).to.equal(null);

        clockNow = base + 50 * 60_000;
        expect(lockout.readBrowserLockoutNotice(persistedBeforeRevoke, 'system', cid.toHexString())).to.equal(null);
        clockNow = base + 55 * 60_000;
        expect(lockout.readBrowserLockoutNotice(persistedBeforeRevoke, 'system', cid.toHexString())).to.equal(null);

        await withNoticeHandlerRoute(async (NoticeCtor) => {
            clockNow = base + 20 * 60_000;
            const otherSession = Object.create({
                _id: 'sid_other',
                uid: 0,
                vigilLockoutNotice: { ...noticePayload },
            });
            const otherHandler = new NoticeCtor();
            otherHandler.user = { _id: 0 };
            otherHandler.session = otherSession;
            otherHandler.request = { query: { tid: otherCid.toHexString() } };
            otherHandler.response = { body: {} };
            await otherHandler.get('system', otherCid);
            expect(new Date(otherHandler.response.body.blockEnd).getTime()).to.equal(base + 15 * 60_000);
            expect(lockout.readBrowserLockoutNotice(omit(otherSession, ['_id', 'recreate']), 'system', cid.toHexString())?.blockEnd.getTime()).to.equal(
                base + 50 * 60_000,
            );

            const matchSession = Object.create({
                _id: 'sid_match',
                uid: 0,
                vigilLockoutNotice: { ...noticePayload },
            });
            const matchHandler = new NoticeCtor();
            matchHandler.user = { _id: 0 };
            matchHandler.session = matchSession;
            matchHandler.request = { query: { tid: cid.toHexString() } };
            matchHandler.response = { body: {} };
            await matchHandler.get('system', cid);
            expect(new Date(matchHandler.response.body.blockEnd).getTime()).to.equal(base + 50 * 60_000);
            const persistedAfterMatch = omit(matchSession, ['_id', 'recreate']);
            expect(persistedAfterMatch.vigilLockoutNotice).to.equal(null);

            const repeatHandler = new NoticeCtor();
            repeatHandler.user = { _id: 0 };
            repeatHandler.session = Object.create(persistedAfterMatch);
            repeatHandler.request = { query: { tid: cid.toHexString() } };
            repeatHandler.response = { body: {} };
            await repeatHandler.get('system', cid);
            expect(new Date(repeatHandler.response.body.blockEnd).getTime()).to.equal(base + 10 * 60_000);

            clockNow = base + 55 * 60_000;
            const expiredSession = Object.create({
                _id: 'sid_expired',
                uid: 0,
                vigilLockoutNotice: { ...noticePayload },
            });
            const expiredHandler = new NoticeCtor();
            expiredHandler.user = { _id: 0 };
            expiredHandler.session = expiredSession;
            expiredHandler.request = { query: { tid: cid.toHexString() } };
            expiredHandler.response = { body: {} };
            await expiredHandler.get('system', cid);
            expect(new Date(expiredHandler.response.body.blockEnd).getTime()).to.equal(base + 10 * 60_000);
            expect(omit(expiredSession, ['_id', 'recreate']).vigilLockoutNotice).to.equal(null);

            const expiredOtherSession = Object.create({
                _id: 'sid_expired_other',
                uid: 0,
                vigilLockoutNotice: { ...noticePayload },
            });
            const expiredOtherHandler = new NoticeCtor();
            expiredOtherHandler.user = { _id: 0 };
            expiredOtherHandler.session = expiredOtherSession;
            expiredOtherHandler.request = { query: { tid: otherCid.toHexString() } };
            expiredOtherHandler.response = { body: {} };
            await expiredOtherHandler.get('system', otherCid);
            expect(new Date(expiredOtherHandler.response.body.blockEnd).getTime()).to.equal(base + 15 * 60_000);
            expect(omit(expiredOtherSession, ['_id', 'recreate']).vigilLockoutNotice).to.equal(null);
        });
    });

    it('clears vigilLockoutNotice in successfulAuth and blockNormalBrowserLoginIfNeeded else-branch on prototype-backed sessions (W3-O-F4)', async () => {
        const omit = loadHydroSessionOmit();
        const base = Date.UTC(2026, 11, 28, 10, 0, 0);
        const cid = new ObjectId();
        const personalDeadline = new Date(base + 40 * 60_000);
        clockNow = base + 20 * 60_000;
        contests.push({
            _id: cid,
            docId: cid,
            domainId: 'system',
            owner: 1,
            title: '共享浏览器换号清理测试',
            entryMode: 'client_required',
            vigilEnabled: true,
            rule: 'exam',
            beginAt: new Date(base - 60 * 60_000),
            endAt: new Date(base),
            clientLoginBlockBeforeMinutes: 30,
            clientLoginBlockAfterMinutes: 10,
            blockStart: base - 90 * 60_000,
            blockEnd: base + 10 * 60_000,
        });
        attended.add(`${cid.toHexString()}:33`);
        const origGetStatus = contestModel.getStatus;
        contestModel.getStatus = async (_domainId: string, tid: ObjectId, uid: number) => {
            if (uid === 33 && tid.equals(cid)) {
                return { attend: 1, startAt: new Date(base - 55 * 60_000), effectiveDeadlineAt: personalDeadline } as any;
            }
            return origGetStatus(_domainId, tid, uid);
        };

        const userHandlerPath = require.resolve('../../hydrooj/src/handler/user.ts');
        const noticeHandlerPath = require.resolve('../src/handler.ts');
        const hydroErrorPath = require.resolve('../../hydrooj/src/error');
        const savedUserMod = require.cache[userHandlerPath];
        const savedNoticeMod = require.cache[noticeHandlerPath];
        const restoreLoad = Module._load;
        const prevHydro = Object.getOwnPropertyDescriptor(globalThis, 'Hydro');
        let decisionOverride: ((domainId: string, uid: number) => Promise<unknown>) | null = null;
        try {
            const stu33 = {
                _id: 33,
                uname: 'stu33',
                tfa: false,
                authn: false,
                hasPriv: (p: number) => p === 1,
                hasPerm: () => false,
                checkPassword: async () => undefined,
            };
            const stu34 = {
                _id: 34,
                uname: 'stu34',
                tfa: false,
                authn: false,
                hasPriv: (p: number) => p === 1,
                hasPerm: () => false,
                checkPassword: async () => undefined,
            };
            const guestUser = {
                _id: 0,
                uname: 'guest',
                hasPriv: () => false,
                hasPerm: () => false,
            };
            const usersByUname: Record<string, any> = { stu33, stu34 };
            const usersById: Record<number, any> = { 0: guestUser, 33: stu33, 34: stu34 };

            class LoginHandlerStub {
                args: Record<string, unknown> = { domainId: 'system' };
                domain = { _id: 'system', registerRedirect: '/welcome' };
                user: any = { _id: 0, hasPriv: () => false, hasPerm: () => false };
                session: Record<string, unknown> = Object.create({ _id: 'sid0', uid: 0 });
                context = { HydroContext: { user: { _id: 0 } } };
                ctx = { serial: async () => undefined };
                request = { referer: '/login', ip: '127.0.0.1', headers: { origin: 'https://oj.test' } };
                response = { body: {} as Record<string, unknown>, template: '', redirect: undefined as string | undefined };
                url = (name: string) => (name === 'homepage' ? '/' : `/${name}`);
                async limitRate() { return Promise.resolve(); }
                checkPriv() { return undefined; }
            }
            const userRoutes = new Map<string, any>();
            const noticeRoutes = new Map<string, any>();
            const errors = require(hydroErrorPath);
            Module._load = function inject(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === userHandlerPath) {
                    if (request === '../service/server') {
                        return {
                            Handler: LoginHandlerStub,
                            Query: () => ({}),
                            param: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
                            post: () => (_target: unknown, _key: string, descriptor: PropertyDescriptor) => descriptor,
                            Types: new Proxy({}, { get: () => Object.assign((..._a: unknown[]) => [null, () => true], [null, () => true]) }),
                        };
                    }
                    if (request === '../error') return errors;
                    if (request === '../model/builtin') return { PERM: { PERM_EDIT_CONTEST: 2, PERM_ALL: PERM.PERM_ALL }, PRIV: { PRIV_EDIT_SYSTEM: 4, PRIV_USER_PROFILE: 1 }, STATUS: {} };
                    if (request === '../model/user') {
                        return {
                            __esModule: true,
                            default: {
                                getByUname: async (_domainId: string, uname: string) => usersByUname[uname] ?? null,
                                getByEmail: async () => null,
                                getById: async (_domainId: string, uid: number) => usersById[uid] ?? null,
                                setById: async () => undefined,
                            },
                        };
                    }
                    if (request === '../model/system') return { __esModule: true, default: { get: (k: string) => (k === 'server.login' ? true : k === 'server.url' ? 'https://oj.test/' : undefined) } };
                    if (request === '../model/blacklist') return { __esModule: true, default: { get: async () => false } };
                    if (request === '../model/virtual-account') return { isVirtualAccountDoc: () => false, isReservedVirtualAccountEmail: () => false };
                    if (request === '../model/oplog') return { log: async () => undefined };
                    if (request.startsWith('../model/') || request.startsWith('../script/') || (request.startsWith('../lib/') && request !== '../lib/collect-signing-return')) return {};
                    if (request === '../service/student-directory') return {};
                }
                if (parent?.filename === noticeHandlerPath) {
                    if (request === 'hydrooj') {
                        return {
                            ContestNotFoundError: class extends Error {},
                            Handler: class {},
                            ObjectId,
                            OplogModel: { log: async () => undefined },
                            param: () => () => undefined,
                            PRIV: { PRIV_EDIT_SYSTEM: 1 },
                            Types: { ObjectId: Object },
                        };
                    }
                    if (request === 'hydrooj/src/model/contest') {
                        return {
                            ...contestModel,
                            get: async (_domainId: string, tid: ObjectId) => contests.find((c) => c.docId.equals(tid)) ?? null,
                            requirePublishedForStudent: () => undefined,
                        };
                    }
                    if (request === './contest-sync') return { syncContestMirror: async () => undefined };
                    if (request === './lockout') return lockout;
                }
                return restoreLoad.call(this, request, parent, isMain);
            };

            Object.defineProperty(globalThis, 'Hydro', {
                configurable: true,
                value: {
                    model: {
                        vigilguard: {
                            getBrowserLockoutDecision: async (domainId: string, uid: number) => (
                                decisionOverride
                                    ? decisionOverride(domainId, uid)
                                    : lockout.getBrowserLockoutDecision(domainId, uid)
                            ),
                        },
                    },
                    module: {},
                    ui: {},
                },
            });
            lockout.invalidateLockoutCache('system', 33);
            lockout.invalidateLockoutCache('system', 34);

            delete require.cache[userHandlerPath];
            const userMod = require(userHandlerPath) as { apply: (ctx: unknown) => Promise<void> };
            await userMod.apply({
                Route(name: string, _path: string, Ctor: any) { userRoutes.set(name, Ctor); },
                oauth: { providers: {}, provide() {} },
                async inject(_names: string[], cb: (ctx: { api: { provide: () => void } }) => void) { cb({ api: { provide() {} } }); },
            } as any);

            delete require.cache[noticeHandlerPath];
            const noticeMod = require(noticeHandlerPath) as typeof import('../src/handler');
            noticeMod.applyHandlers({
                Route(name: string, _path: string, Ctor: any) { noticeRoutes.set(name, Ctor); },
            } as any);

            const LoginCtor = userRoutes.get('user_login');
            const LogoutCtor = userRoutes.get('user_logout');
            const NoticeCtor = noticeRoutes.get('client_required_notice');

            const loginA = new LoginCtor();
            await loginA.post('system', 'stu33', 'correct-password');
            expect(loginA.session.uid).to.equal(0);
            const persisted1: Record<string, unknown> = { _id: 'sid1', ...omit(loginA.session, ['_id', 'recreate']) };
            expect((persisted1.vigilLockoutNotice as { blockEnd?: number } | undefined)?.blockEnd).to.equal(base + 50 * 60_000);

            const loginB = new LoginCtor();
            loginB.session = Object.create(persisted1);
            await loginB.post('system', 'stu34', 'correct-password');
            expect(loginB.session.uid).to.equal(34);
            expect(loginB.session.recreate).to.equal(true);
            const persisted2: Record<string, unknown> = { _id: 'sid2', ...omit(loginB.session, ['_id', 'recreate']) };
            expect(persisted2.vigilLockoutNotice).to.equal(null);

            const logoutB = new LogoutCtor();
            logoutB.user = stu34;
            logoutB.session = Object.create(persisted2);
            await logoutB.post({ domainId: 'system' });
            expect(logoutB.session.uid).to.equal(0);
            expect(logoutB.session.recreate).to.equal(true);
            const persisted3: Record<string, unknown> = { _id: 'sid3', ...omit(logoutB.session, ['_id', 'recreate']) };
            expect(persisted3.vigilLockoutNotice).to.equal(null);

            const noticeAfterLogout = new NoticeCtor();
            noticeAfterLogout.user = { _id: 0 };
            noticeAfterLogout.session = Object.create(persisted3);
            noticeAfterLogout.request = { query: { tid: cid.toHexString() } };
            noticeAfterLogout.response = { body: {} };
            await noticeAfterLogout.get('system', cid);
            expect(new Date(noticeAfterLogout.response.body.blockEnd).getTime()).to.equal(base + 10 * 60_000);

            decisionOverride = async () => ({ contestId: cid.toHexString(), blockEnd: undefined });
            const loginElse = new LoginCtor();
            loginElse.session = Object.create(persisted1);
            await loginElse.post('system', 'stu34', 'correct-password');
            expect(loginElse.session.uid).to.equal(0);
            expect(omit(loginElse.session, ['_id', 'recreate']).vigilLockoutNotice).to.equal(null);
        } finally {
            Module._load = restoreLoad;
            contestModel.getStatus = origGetStatus;
            if (prevHydro) Object.defineProperty(globalThis, 'Hydro', prevHydro);
            else Reflect.deleteProperty(globalThis, 'Hydro');
            if (savedUserMod) require.cache[userHandlerPath] = savedUserMod;
            else delete require.cache[userHandlerPath];
            if (savedNoticeMod) require.cache[noticeHandlerPath] = savedNoticeMod;
            else delete require.cache[noticeHandlerPath];
        }
    });
});
