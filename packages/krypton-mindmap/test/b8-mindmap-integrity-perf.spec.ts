import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import {
    createMindmapHarness,
    makeActor,
    PERM_CREATE_COURSE,
    PERM_CREATE_PROBLEM,
    PERM_VIEW_PROBLEM,
    PERM_VIEW_PROBLEM_BANK,
    PRIV_EDIT_SYSTEM,
    PRIV_MANAGE_PUBLIC_MINDMAP,
} from './_test-harness';

const harness = createMindmapHarness();
const DOMAIN = 'system';

const pubMgr = makeActor({ id: 2, privs: [PRIV_MANAGE_PUBLIC_MINDMAP] });
const admin = makeActor({ id: 1, privs: [PRIV_EDIT_SYSTEM] });
const teacherA = makeActor({
    id: 10,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});

function hasCycle(allNodes: any[]): boolean {
    const byId = new Map(allNodes.map((node) => [node._id.toHexString(), node]));
    for (const node of allNodes) {
        const seen = new Set<string>();
        let current = node;
        while (current) {
            const id = current._id.toHexString();
            if (seen.has(id)) return true;
            seen.add(id);
            current = current.parentId ? byId.get(current.parentId.toHexString()) : undefined;
        }
    }
    return false;
}

beforeEach(() => {
    harness.reset();
});

describe('per-map CAS concurrency, cycle prevention, and multi-map isolation', () => {
    it('serializes concurrent tag update and moveNode on the SAME public map via per-map updatedAt CAS', async () => {
        const { map, root } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '并发测试公共图',
            publicVisibility: 'public',
        });
        const branchA = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: map._id,
            expectedMapUpdatedAt: map.updatedAt,
            parentId: root._id,
            expectedParentUpdatedAt: root.updatedAt,
            topic: '分支A',
            tags: ['图论'],
        });
        const branchB = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: map._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(map._id))!.updatedAt,
            parentId: root._id,
            expectedParentUpdatedAt: (await harness.model.listAllNodes(map._id)).find((n) => n._id.equals(root._id))!.updatedAt,
            topic: '分支B',
            tags: ['图论'],
        });
        const leafB = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: map._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(map._id))!.updatedAt,
            parentId: branchB._id,
            expectedParentUpdatedAt: branchB.updatedAt,
            topic: '并查集',
            tags: ['并查集'],
        });

        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 1001,
            pid: 'P1001',
            title: '公开图论题',
            hidden: false,
            knowledgeNodeIds: [leafB._id],
        });

        const freshMap = (await harness.model.getPublicMindmap(map._id))!;
        const freshNodes = await harness.model.listAllNodes(map._id);
        const freshA = freshNodes.find((n) => n._id.equals(branchA._id))!;
        const freshLeafB = freshNodes.find((n) => n._id.equals(leafB._id))!;

        let arrivals = 0;
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        harness.setBeforeMapsUpdateOne(async () => {
            arrivals += 1;
            if (arrivals === 2) {
                harness.setBeforeMapsUpdateOne(null);
                release();
            }
            await barrier;
        });

        const [tagRes, moveRes] = await Promise.allSettled([
            harness.model.updatePublicNode({
                domainId: DOMAIN,
                actor: admin,
                mapId: map._id,
                expectedMapUpdatedAt: freshMap.updatedAt,
                id: freshA._id,
                expectedUpdatedAt: freshA.updatedAt,
                patch: { tags: ['数论'] },
            }),
            harness.model.movePublicNode({
                domainId: DOMAIN,
                actor: admin,
                mapId: map._id,
                expectedMapUpdatedAt: freshMap.updatedAt,
                id: freshLeafB._id,
                newParentId: freshA._id,
                targetIndex: 0,
                expectedUpdatedAt: freshLeafB.updatedAt,
                expectedParentUpdatedAt: freshA.updatedAt,
            }),
        ]);

        const fulfilled = [tagRes, moveRes].filter((r) => r.status === 'fulfilled');
        const rejected = [tagRes, moveRes].filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
        expect(fulfilled).to.have.lengthOf(1);
        expect(rejected).to.have.lengthOf(1);
        expect(rejected[0].reason.name).to.equal('MindmapConflictError');

        const afterNodes = await harness.model.listAllNodes(map._id);
        const afterA = afterNodes.find((n) => n._id.equals(branchA._id))!;
        const afterLeafB = afterNodes.find((n) => n._id.equals(leafB._id))!;
        if (afterLeafB.parentId?.equals(branchA._id)) {
            expect(afterA.tags).to.deep.equal(['图论']);
        } else {
            expect(afterLeafB.parentId?.equals(branchB._id)).to.equal(true);
            expect(afterA.tags).to.deep.equal(['数论']);
        }
    });

    it('prevents live cycles under concurrent cross-subtree moveTeacherNode operations', async () => {
        const { map, root } = await harness.model.createTeacherMindmap({ domainId: DOMAIN, actor: teacherA, title: '环路防线图' });
        const a = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: map._id,
            expectedMapUpdatedAt: map.updatedAt,
            parentId: root._id,
            expectedParentUpdatedAt: root.updatedAt,
            topic: 'A',
        });
        const a1 = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: map._id,
            expectedMapUpdatedAt: (await harness.model.getTeacherMindmap(DOMAIN, map._id))!.updatedAt,
            parentId: a._id,
            expectedParentUpdatedAt: a.updatedAt,
            topic: 'A1',
        });
        const b = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: map._id,
            expectedMapUpdatedAt: (await harness.model.getTeacherMindmap(DOMAIN, map._id))!.updatedAt,
            parentId: root._id,
            expectedParentUpdatedAt: (await harness.model.listAllNodes(map._id)).find((n) => n._id.equals(root._id))!.updatedAt,
            topic: 'B',
        });
        const b1 = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: map._id,
            expectedMapUpdatedAt: (await harness.model.getTeacherMindmap(DOMAIN, map._id))!.updatedAt,
            parentId: b._id,
            expectedParentUpdatedAt: b.updatedAt,
            topic: 'B1',
        });

        let cycleObserved = false;
        harness.setOnNodesMutate((allNodes) => {
            if (hasCycle(allNodes)) cycleObserved = true;
        });

        let arrivals = 0;
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        harness.setBeforeMapsUpdateOne(async () => {
            arrivals += 1;
            if (arrivals === 2) {
                harness.setBeforeMapsUpdateOne(null);
                release();
            }
            await barrier;
        });

        const freshMap = (await harness.model.getTeacherMindmap(DOMAIN, map._id))!;
        const freshNodes = await harness.model.listAllNodes(map._id);
        const byId = (id: any) => freshNodes.find((n) => n._id.equals(id))!;

        const [m1, m2] = await Promise.allSettled([
            harness.model.moveTeacherNode({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: map._id,
                expectedMapUpdatedAt: freshMap.updatedAt,
                id: a._id,
                newParentId: b1._id,
                targetIndex: 0,
                expectedUpdatedAt: byId(a._id).updatedAt,
                expectedParentUpdatedAt: byId(b1._id).updatedAt,
            }),
            harness.model.moveTeacherNode({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: map._id,
                expectedMapUpdatedAt: freshMap.updatedAt,
                id: b._id,
                newParentId: a1._id,
                targetIndex: 0,
                expectedUpdatedAt: byId(b._id).updatedAt,
                expectedParentUpdatedAt: byId(a1._id).updatedAt,
            }),
        ]);

        expect([m1, m2].filter((r) => r.status === 'fulfilled')).to.have.lengthOf(1);
        expect([m1, m2].filter((r) => r.status === 'rejected')).to.have.lengthOf(1);
        expect(cycleObserved).to.equal(false);
        expect(hasCycle(await harness.model.listAllNodes(map._id))).to.equal(false);
    });

    it('allows independent concurrent edits across two DIFFERENT maps without CAS contention (per-map lock)', async () => {
        const { map: map1, root: root1 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '导图一',
            publicVisibility: 'public',
        });
        const { map: map2, root: root2 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '导图二',
            publicVisibility: 'public',
        });

        let arrivals = 0;
        let release!: () => void;
        const barrier = new Promise<void>((resolve) => {
            release = resolve;
        });
        harness.setBeforeMapsUpdateOne(async () => {
            arrivals += 1;
            if (arrivals === 2) {
                harness.setBeforeMapsUpdateOne(null);
                release();
            }
            await barrier;
        });

        const [r1, r2] = await Promise.all([
            harness.model.createPublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map1._id,
                expectedMapUpdatedAt: map1.updatedAt,
                parentId: root1._id,
                expectedParentUpdatedAt: root1.updatedAt,
                topic: '图1子节点',
                tags: ['A'],
            }),
            harness.model.createPublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map2._id,
                expectedMapUpdatedAt: map2.updatedAt,
                parentId: root2._id,
                expectedParentUpdatedAt: root2.updatedAt,
                topic: '图2子节点',
                tags: ['B'],
            }),
        ]);

        expect(r1.topic).to.equal('图1子节点');
        expect(r2.topic).to.equal('图2子节点');
    });
});
