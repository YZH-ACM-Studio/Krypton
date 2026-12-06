import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { PERM, PRIV } from '@hydrooj/common';
import {
    pickProblemDictForSolutions,
    projectUserSolutionSummary,
    resolveViewableUserSolutionProblems,
    USER_SOLUTION_SUMMARY_PROJECTION,
    userSolutionViewMode,
    viewableSolutionFilter,
} from '../src/lib/user-solutions';

function makeViewer({
    uid = 100,
    perms = [],
    privs = [],
}: {
    uid?: number;
    perms?: bigint[];
    privs?: number[];
} = {}) {
    const permSet = new Set(perms);
    const privSet = new Set(privs);
    return {
        _id: uid,
        hasPerm: (...requested: bigint[]) => requested.some((item) => permSet.has(item)),
        hasPriv: (priv: number) => privSet.has(priv),
    } as any;
}

describe('user solution list visibility and projection', () => {
    it('matches problem solution view permissions for admin, editor, general viewer, and accept-only viewer', () => {
        assert.equal(userSolutionViewMode(makeViewer({ privs: [PRIV.PRIV_EDIT_SYSTEM] })), 'all');
        assert.equal(userSolutionViewMode(makeViewer({ perms: [PERM.PERM_EDIT_PROBLEM] })), 'all');
        assert.equal(userSolutionViewMode(makeViewer({ perms: [PERM.PERM_VIEW_PROBLEM_SOLUTION] })), 'all');
        assert.equal(userSolutionViewMode(makeViewer({ perms: [PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT] })), 'accepted_only');
        assert.equal(userSolutionViewMode(makeViewer()), 'none');
    });

    it('filters out unauthorized or hidden problems before pagination and count calculation', async () => {
        const viewer = makeViewer({ perms: [PERM.PERM_VIEW_PROBLEM_SOLUTION] });
        const seenPids: number[][] = [];
        const result = await resolveViewableUserSolutionProblems(
            {
                listSolutionParentIds: async () => [101, 202, 101, 303],
                getViewableProblems: async (_domainId, pids) => {
                    seenPids.push(pids);
                    return {
                        101: { docId: 101, title: 'Public Problem' } as any,
                    };
                },
                getAcceptedProblemIds: async () => {
                    throw new Error('should not check accepted status in all mode');
                },
                projection: ['docId', 'title'],
            },
            'system',
            42,
            viewer,
        );

        assert.deepEqual(seenPids, [[101, 202, 303]]);
        assert.equal(result.mode, 'all');
        assert.deepEqual(result.viewablePids, [101]);
        assert.deepEqual(Object.keys(result.pdict), ['101']);
        assert.deepEqual(viewableSolutionFilter(result.viewablePids), { parentId: { $in: [101] } });
    });

    it('restricts accept-only viewers to viewable problems they have solved', async () => {
        const viewer = makeViewer({ uid: 77, perms: [PERM.PERM_VIEW_PROBLEM_SOLUTION_ACCEPT] });
        const acceptedCalls: Array<{ uid: number; pids: number[] }> = [];
        const result = await resolveViewableUserSolutionProblems(
            {
                listSolutionParentIds: async () => [101, 202, 303],
                getViewableProblems: async () => ({
                    101: { docId: 101, title: 'Solved Public' } as any,
                    202: { docId: 202, title: 'Unsolved Public' } as any,
                }),
                getAcceptedProblemIds: async (_domainId, uid, pids) => {
                    acceptedCalls.push({ uid, pids });
                    return [101];
                },
                projection: ['docId', 'title'],
            },
            'system',
            42,
            viewer,
        );

        assert.equal(result.mode, 'accepted_only');
        assert.deepEqual(acceptedCalls, [{ uid: 77, pids: [101, 202] }]);
        assert.deepEqual(result.viewablePids, [101]);
        assert.deepEqual(Object.keys(result.pdict), ['101']);
    });

    it('skips problem lookups when the viewer has no solution view permission', async () => {
        const result = await resolveViewableUserSolutionProblems(
            {
                listSolutionParentIds: async () => {
                    throw new Error('must not query solutions for unauthorized viewer');
                },
                getViewableProblems: async () => {
                    throw new Error('must not query problems for unauthorized viewer');
                },
                getAcceptedProblemIds: async () => {
                    throw new Error('must not query status for unauthorized viewer');
                },
                projection: ['docId', 'title'],
            },
            'system',
            42,
            makeViewer(),
        );
        assert.deepEqual(result, { mode: 'none', viewablePids: [], pdict: {} });
    });

    it('projects only safe solution summary fields and omits markdown content and replies', () => {
        const summary = projectUserSolutionSummary({
            _id: 'sol-1',
            docId: 'sol-1',
            parentId: 101,
            owner: 42,
            vote: 7,
            content: 'secret markdown body',
            reply: [{ content: 'secret reply' }],
        } as any);
        assert.deepEqual(summary, {
            _id: 'sol-1',
            docId: 'sol-1',
            parentId: 101,
            owner: 42,
            vote: 7,
        });
        assert.equal('content' in summary, false);
        assert.equal('reply' in summary, false);
        assert.equal('content' in USER_SOLUTION_SUMMARY_PROJECTION, false);
        assert.equal('reply' in USER_SOLUTION_SUMMARY_PROJECTION, false);

        assert.throws(() => projectUserSolutionSummary({ _id: 'bad', parentId: 0, owner: 42 }), /user_solution_parent_id_invalid/);
        assert.throws(() => projectUserSolutionSummary({ _id: 'bad', parentId: 101, owner: '42' }), /user_solution_owner_invalid/);

        const narrowed = pickProblemDictForSolutions(
            { 101: { docId: 101, title: 'One' } as any, 202: { docId: 202, title: 'Two' } as any },
            [summary],
        );
        assert.deepEqual(Object.keys(narrowed), ['101']);
    });

    it('wires both UserDetailHandler and UserSolutionListHandler through viewable filtering and summary projection', () => {
        const userHandlerSource = readFileSync(resolve(__dirname, '../src/handler/user.ts'), 'utf8');
        const detailStart = userHandlerSource.indexOf('class UserDetailHandler');
        const listStart = userHandlerSource.indexOf('class UserSolutionListHandler');
        const deleteStart = userHandlerSource.indexOf('class UserDeleteHandler');
        assert.ok(detailStart > 0 && listStart > detailStart && deleteStart > listStart);

        const detailSection = userHandlerSource.slice(detailStart, listStart);
        const listSection = userHandlerSource.slice(listStart, deleteStart);

        for (const section of [detailSection, listSection]) {
            assert.ok(section.includes('resolveViewableUserSolutionProblems('));
            assert.ok(section.includes('viewableSolutionFilter(viewablePids)'));
            assert.ok(section.includes('.project(USER_SOLUTION_SUMMARY_PROJECTION)'));
            assert.ok(section.includes('projectUserSolutionSummary(doc)'));
            assert.ok(section.includes('pickProblemDictForSolutions('));
        }
    });
});
