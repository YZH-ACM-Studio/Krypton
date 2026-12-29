import { expect } from 'chai';
import { describe, it } from 'node:test';
import {
    preloadProblemAcl,
    resetProblemAcl,
    shouldSkipManagedContainerPreload,
    shouldSkipProblemAclPreload,
} from '../src/preload';

const emptyPidNamespaceAcl = async () => ({
    authorNamespaceIds: new Set<string>(),
    managerNamespaceIds: new Set<string>(),
    editAllNamespaceIds: new Set<string>(),
});

const emptyManagedContainers = async () => new Set<number>();

describe('problem ACL preload', () => {
    it('loads uid=1 administrators instead of bypassing their fences', async () => {
        const user: any = { _id: 1 };
        let calls = 0;
        await preloadProblemAcl(
            user,
            'system',
            async () => {
                calls++;
                return {
                    permitPids: new Set([1, 2]),
                    authoredPids: new Set([1]),
                    maintainedPids: new Set([2]),
                    dataContributionPids: new Set([3]),
                    tagContributionPids: new Set([4]),
                    fencedPids: new Set([1]),
                    ownsLegacyProblems: true,
                };
            },
            async () => ({
                authorNamespaceIds: new Set(['custom:os']),
                managerNamespaceIds: new Set(['custom:os']),
                editAllNamespaceIds: new Set<string>(),
            }),
            (error) => {
                throw error;
            },
            emptyManagedContainers,
        );

        expect(calls).to.equal(1);
        expect(user._problemAclLoaded).to.equal(true);
        expect(user._problemAclDomainId).to.equal('system');
        expect([...user._aclFencedPids]).to.deep.equal([1]);
        expect([...user._dataContributionPids]).to.deep.equal([3]);
        expect([...user._tagContributionPids]).to.deep.equal([4]);
        expect(user._ownsLegacyProblems).to.equal(true);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(user._managedContainerPidsLoaded).to.equal(true);
        expect([...user._pidNamespaceAuthorIds]).to.deep.equal(['custom:os']);
        expect([...user._pidNamespaceManagerIds]).to.deep.equal(['custom:os']);
        expect(user._pidNamespaceAclLoaded).to.equal(true);
        expect(user._pidNamespaceAclDomainId).to.equal('system');
    });

    it('fails closed and reports the load error without retaining stale ACL state', async () => {
        const user: any = {
            _id: 7,
            _permitPids: new Set([999]),
            _authoredPids: new Set([999]),
            _maintainedPids: new Set([999]),
            _dataContributionPids: new Set([999]),
            _tagContributionPids: new Set([999]),
            _aclFencedPids: new Set(),
            _ownsLegacyProblems: true,
            _managedContainerPids: new Set([321]),
            _problemAclLoaded: true,
            _problemAclDomainId: 'other',
        };
        const errors: unknown[] = [];
        await preloadProblemAcl(
            user,
            'system',
            async () => {
                throw new Error('database unavailable');
            },
            emptyPidNamespaceAcl,
            (error) => errors.push(error),
            emptyManagedContainers,
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect(user._problemAclDomainId).to.equal(undefined);
        expect([...user._permitPids]).to.deep.equal([]);
        expect([...user._authoredPids]).to.deep.equal([]);
        expect([...user._maintainedPids]).to.deep.equal([]);
        expect([...user._dataContributionPids]).to.deep.equal([]);
        expect([...user._tagContributionPids]).to.deep.equal([]);
        expect([...user._aclFencedPids]).to.deep.equal([]);
        expect(user._ownsLegacyProblems).to.equal(false);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(user._managedContainerPidsLoaded).to.equal(false);
        expect(user._pidNamespaceAclLoaded).to.equal(false);
        expect(user._pidNamespaceAclDomainId).to.equal(undefined);
        expect([...user._pidNamespaceAuthorIds]).to.deep.equal([]);
        expect((errors[0] as Error).message).to.equal('database unavailable');
    });

    it('fails closed when a loader omits the legacy ownership fact', async () => {
        const user: any = { _id: 8, _ownsLegacyProblems: true };
        const errors: unknown[] = [];

        await preloadProblemAcl(
            user,
            'system',
            async () =>
                ({
                    permitPids: new Set(),
                    authoredPids: new Set(),
                    maintainedPids: new Set(),
                    dataContributionPids: new Set(),
                    tagContributionPids: new Set(),
                    fencedPids: new Set(),
                }) as any,
            emptyPidNamespaceAcl,
            (error) => errors.push(error),
            emptyManagedContainers,
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect(user._ownsLegacyProblems).to.equal(false);
        expect(errors[0]).to.be.instanceOf(TypeError);
    });

    it('fails closed when a loader returns an incomplete ACL set snapshot', async () => {
        const user: any = {
            _id: 9,
            _permitPids: new Set([999]),
            _authoredPids: new Set([999]),
            _maintainedPids: new Set([999]),
            _dataContributionPids: new Set([999]),
            _tagContributionPids: new Set([999]),
            _aclFencedPids: new Set([999]),
            _ownsLegacyProblems: true,
            _problemAclLoaded: true,
            _problemAclDomainId: 'other',
        };
        const errors: unknown[] = [];

        await preloadProblemAcl(
            user,
            'system',
            async () =>
                ({
                    permitPids: new Set([1]),
                    authoredPids: new Set([2]),
                    maintainedPids: new Set([3]),
                    ownsLegacyProblems: true,
                }) as any,
            emptyPidNamespaceAcl,
            (error) => errors.push(error),
            emptyManagedContainers,
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect(user._problemAclDomainId).to.equal(undefined);
        expect([...user._permitPids]).to.deep.equal([]);
        expect([...user._authoredPids]).to.deep.equal([]);
        expect([...user._maintainedPids]).to.deep.equal([]);
        expect([...user._dataContributionPids]).to.deep.equal([]);
        expect([...user._tagContributionPids]).to.deep.equal([]);
        expect([...user._aclFencedPids]).to.deep.equal([]);
        expect(user._ownsLegacyProblems).to.equal(false);
        expect(errors[0]).to.be.instanceOf(TypeError);
    });

    it('loads problem and namespace ACL snapshots atomically', async () => {
        const user: any = {
            _id: 10,
            _pidNamespaceAuthorIds: new Set(['stale']),
            _pidNamespaceAclDomainId: 'stale-domain',
            _pidNamespaceAclLoaded: true,
        };
        const errors: unknown[] = [];

        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set([7]),
                authoredPids: new Set([7]),
                maintainedPids: new Set([7]),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            async () =>
                ({
                    authorNamespaceIds: ['not-a-set'],
                    managerNamespaceIds: new Set(),
                    editAllNamespaceIds: new Set(),
                }) as any,
            (error) => errors.push(error),
            emptyManagedContainers,
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect(user._pidNamespaceAclLoaded).to.equal(false);
        expect([...user._permitPids]).to.deep.equal([]);
        expect([...user._pidNamespaceAuthorIds]).to.deep.equal([]);
        expect(errors[0]).to.be.instanceOf(TypeError);
    });

    it('marks an anonymous request with two empty authoritative snapshots without database loads', async () => {
        const user: any = { _id: 0 };
        let problemLoads = 0;
        let namespaceLoads = 0;

        await preloadProblemAcl(
            user,
            'system',
            async () => {
                problemLoads++;
                throw new Error('must not load');
            },
            async () => {
                namespaceLoads++;
                throw new Error('must not load');
            },
            (error) => {
                throw error;
            },
            async () => {
                throw new Error('must not load containers');
            },
        );

        expect(problemLoads).to.equal(0);
        expect(namespaceLoads).to.equal(0);
        expect(user._problemAclLoaded).to.equal(true);
        expect(user._pidNamespaceAclLoaded).to.equal(true);
        expect(user._problemAclDomainId).to.equal('system');
        expect(user._pidNamespaceAclDomainId).to.equal('system');
        expect([...user._pidNamespaceAuthorIds]).to.deep.equal([]);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(user._managedContainerPidsLoaded).to.equal(true);
    });

    it('loads managed container pids in the same snapshot as permits', async () => {
        const user: any = { _id: 11, _managedContainerPids: new Set([999]) };
        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set(),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            emptyPidNamespaceAcl,
            (error) => {
                throw error;
            },
            async () => new Set([11, 22]),
        );

        expect(user._problemAclLoaded).to.equal(true);
        expect(user._managedContainerPidsLoaded).to.equal(true);
        expect([...user._managedContainerPids].sort((a, b) => a - b)).to.deep.equal([11, 22]);
    });

    it('fails closed when managed container preload is not a Set', async () => {
        const user: any = { _id: 12, _managedContainerPids: new Set([9]) };
        const errors: unknown[] = [];
        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set([1]),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            emptyPidNamespaceAcl,
            (error) => errors.push(error),
            async () => [11] as any,
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect(user._managedContainerPidsLoaded).to.equal(false);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect(errors[0]).to.be.instanceOf(TypeError);
    });

    it('skips ACL preload only for explicit zero-problem-dependency polling routes and preserves all problem routes', () => {
        for (const path of [
            '/api/announce/unread',
            '/d/schoolA/api/announce/unread',
            '/api/collect/pending',
            '/d/schoolA/api/collect/pending?t=1',
            '/home/messages',
            '/d/schoolA/home/messages',
            '/api/vigil/lookup-student',
            '/d/schoolA/api/vigil/exam-prelogin/projection',
            '/paper/66a72f000000000000000001',
            '/d/schoolA/paper/66a72f000000000000000001',
            '/paper/66a72f000000000000000001/draft/1001',
            '/d/schoolA/paper/66a72f000000000000000001/draft/1001?t=1',
            '/paper/66a72f000000000000000001/draft',
            '/paper/66a72f000000000000000001/start',
            '/paper/66a72f000000000000000001/lock-kind',
            '/paper/66a72f000000000000000001/submit-code/1001',
            '/paper/66a72f000000000000000001/finalize',
            '/paper/66a72f000000000000000001/file/private/data.zip',
            '/api/scores/gplt',
            '/api/scores/pat',
            '/api/scores/csp',
            '/d/schoolA/api/scores/pat?year=2026',
            '/user/tfa',
            '/d/schoolA/user/tfa?q=alice',
            '/user/webauthn',
            '/d/schoolA/user/webauthn',
        ]) {
            expect(shouldSkipProblemAclPreload(path), path).to.equal(true);
        }
        for (const path of [
            undefined,
            '',
            '/',
            '/api/problem',
            '/d/schoolA/api/problem',
            '/api/mindmap/problems',
            '/d/schoolA/api/mindmap/problems',
            '/p/1001',
            '/p/1001/permits',
            '/teach/problems',
            '/contest/1',
            '/api/announce/unread/extra',
            '/paper',
            '/d/schoolA/paper',
            '/paperless/1',
            '/api/scores',
            '/d/schoolA/api/scores',
            '/ranking',
            '/d/schoolA/ranking',
            '/rankboard',
            '/d/schoolA/rankboard/gallery',
            '/userbind',
            '/d/schoolA/userbind/claim',
            '/user/42',
            '/d/schoolA/user/42',
            '/user/42/solutions',
            '/user/tfa/extra',
            '/user/external-rating',
            '/exam-mode/66a72f000000000000000001/problem/1001',
        ]) {
            expect(shouldSkipProblemAclPreload(path), String(path)).to.equal(false);
        }

        const user: any = {
            _id: 7,
            _permitPids: new Set([1]),
            _managedContainerPids: new Set([10]),
            _managedContainerPidsLoaded: true,
            _problemAclLoaded: true,
            _pidNamespaceAclLoaded: true,
        };
        resetProblemAcl(user);
        expect(user._problemAclLoaded).to.equal(false);
        expect(user._pidNamespaceAclLoaded).to.equal(false);
        expect(user._managedContainerPidsLoaded).to.equal(false);
        expect([...user._permitPids]).to.deep.equal([]);
        expect([...user._managedContainerPids]).to.deep.equal([]);
    });

    it('opts in managed-container preload only on problem/discussion/mindmap/teach/permits routes and skips non-bank routes', () => {
        for (const path of [
            '/',
            '/d/schoolA',
            '/d/schoolA/',
            '/record',
            '/record/66a72f000000000000000001',
            '/d/schoolA/record',
            '/contest',
            '/contest/1',
            '/d/schoolA/contest/1',
            '/announce',
            '/announce/1',
            '/ranking',
            '/ranking?board=rp&page=2',
            '/d/schoolA/ranking',
            '/d/schoolA/ranking?sort=ac',
            '/rankboard',
            '/rankboard?year=2026',
            '/d/schoolA/rankboard',
            '/rankboard/gallery',
            '/rankboard/66a72f000000000000000001',
            '/d/schoolA/rankboard/66a72f000000000000000001?tab=awards',
            '/tasks',
            '/tasks/1',
            '/collect',
            '/collect/66a72f000000000000000001/sign',
            '/exam-mode/66a72f000000000000000001/problem/1001',
            '/userbind',
            '/d/schoolA/userbind',
            '/userbind/applications',
            '/userbind/claim',
            '/d/schoolA/userbind/claim?step=2',
            '/user/5',
            '/d/schoolA/user/5',
            '/user/5/solutions',
            '/user/external-rating',
            '/user/external-rating/refresh',
            '/d/schoolA/user/5/external-rating',
            '/user/sudo',
            '/user/delete',
            '/user',
            '/user-groups',
            '/user-groups/123',
            '/mindmap',
            '/mindmap/66a72f000000000000000001',
            '/d/schoolA/mindmap',
            '/admin/mindmap',
            '/admin/mindmap/nodes',
            '/d/schoolA/admin/mindmap/nodes',
            '/ranking-extra',
            '/ranking/extra',
            '/rankboard-extra',
            '/userbind-extra',
        ]) {
            expect(shouldSkipManagedContainerPreload(path), path).to.equal(true);
        }
        for (const path of [
            undefined,
            '',
            '/p',
            '/p/1001',
            '/d/schoolA/p/1001',
            '/problem/random',
            '/problem-contributions/bulk',
            '/api/problem',
            '/api/problem/1001',
            '/api/mindmap/problems',
            '/api/mindmap/teacher/maps',
            '/d/schoolA/api/mindmap/teacher/node-problems',
            '/discuss',
            '/discuss/66a72f000000000000000001',
            '/d/schoolA/discuss/problem/1001',
            '/teach/problems',
            '/teach/mindmaps',
            '/d/schoolA/teach/mindmaps',
            '/teach/mindmaps/66a72f000000000000000001/edit',
            '/d/schoolA/teach/mindmaps/66a72f000000000000000001/edit',
            '/problem/school-bank/public-nodes',
            '/d/schoolA/problem/school-bank/public-nodes',
            '/teach-api/bank',
            '/permits/inbox',
        ]) {
            expect(shouldSkipManagedContainerPreload(path), String(path)).to.equal(false);
        }
    });

    it('skips loadManagedContainerPids when includeManagedContainers is false while preserving permits and namespace ACL', async () => {
        const user: any = {
            _id: 13,
            _managedContainerPids: new Set([999]),
            _managedContainerPidsLoaded: true,
        };
        let containerLoads = 0;

        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set([101]),
                authoredPids: new Set([102]),
                maintainedPids: new Set([103]),
                dataContributionPids: new Set([104]),
                tagContributionPids: new Set([105]),
                fencedPids: new Set([106]),
                ownsLegacyProblems: true,
            }),
            async () => ({
                authorNamespaceIds: new Set(['custom:algo']),
                managerNamespaceIds: new Set(['custom:algo']),
                editAllNamespaceIds: new Set(['custom:ds']),
            }),
            (error) => {
                throw error;
            },
            async () => {
                containerLoads++;
                return new Set([777]);
            },
            { includeManagedContainers: false },
        );

        expect(containerLoads).to.equal(0);
        expect(user._problemAclLoaded).to.equal(true);
        expect(user._problemAclDomainId).to.equal('system');
        expect(user._pidNamespaceAclLoaded).to.equal(true);
        expect(user._pidNamespaceAclDomainId).to.equal('system');
        expect(user._managedContainerPidsLoaded).to.equal(false);
        expect([...user._managedContainerPids]).to.deep.equal([]);
        expect([...user._permitPids]).to.deep.equal([101]);
        expect([...user._authoredPids]).to.deep.equal([102]);
        expect([...user._maintainedPids]).to.deep.equal([103]);
        expect([...user._dataContributionPids]).to.deep.equal([104]);
        expect([...user._tagContributionPids]).to.deep.equal([105]);
        expect([...user._aclFencedPids]).to.deep.equal([106]);
        expect(user._ownsLegacyProblems).to.equal(true);
        expect([...user._pidNamespaceAuthorIds]).to.deep.equal(['custom:algo']);
        expect([...user._pidNamespaceManagerIds]).to.deep.equal(['custom:algo']);
        expect([...user._pidNamespaceEditAllIds]).to.deep.equal(['custom:ds']);
    });

    it('loads _shareGrantPids alongside permits and fails closed when loadShareGrantPids throws or returns non-Set', async () => {
        const user: any = { _id: 14, _shareGrantPids: new Set([999]) };
        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set([1]),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            emptyPidNamespaceAcl,
            (error) => {
                throw error;
            },
            emptyManagedContainers,
            {
                loadShareGrantPids: async () => new Set([301, 302]),
            },
        );

        expect(user._problemAclLoaded).to.equal(true);
        expect([...user._shareGrantPids]).to.deep.equal([301, 302]);

        const errors: unknown[] = [];
        await preloadProblemAcl(
            user,
            'system',
            async () => ({
                permitPids: new Set([1]),
                authoredPids: new Set(),
                maintainedPids: new Set(),
                dataContributionPids: new Set(),
                tagContributionPids: new Set(),
                fencedPids: new Set(),
                ownsLegacyProblems: false,
            }),
            emptyPidNamespaceAcl,
            (error) => errors.push(error),
            emptyManagedContainers,
            {
                loadShareGrantPids: async () => [301] as any,
            },
        );

        expect(user._problemAclLoaded).to.equal(false);
        expect([...user._shareGrantPids]).to.deep.equal([]);
        expect(errors[0]).to.be.instanceOf(TypeError);

        resetProblemAcl(user);
        expect([...user._shareGrantPids]).to.deep.equal([]);
    });
});
