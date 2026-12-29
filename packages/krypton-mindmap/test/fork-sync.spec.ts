import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import {
    createMindmapHarness,
    makeActor,
    ObjectId,
    PERM_CREATE_COURSE,
    PERM_CREATE_PROBLEM,
    PERM_EDIT_COURSE,
    PERM_VIEW_PROBLEM,
    PERM_VIEW_PROBLEM_BANK,
    PRIV_MANAGE_PUBLIC_MINDMAP,
} from './_test-harness';

const harness = createMindmapHarness();
const DOMAIN = 'system';

const pubMgr = makeActor({ id: 2, privs: [PRIV_MANAGE_PUBLIC_MINDMAP] });
const teacherA = makeActor({
    id: 10,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const teacherB = makeActor({
    id: 11,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const courseAdmin = makeActor({
    id: 12,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_EDIT_COURSE],
});

async function expectError(run: () => Promise<unknown>): Promise<any> {
    try {
        await run();
    } catch (err) {
        return err;
    }
    throw new Error('expected rejection');
}

beforeEach(() => {
    harness.reset();
});

describe('CoW fork, teacher clone, and pure incremental manual Pull Diff (Q4/Q12/Q18=A)', () => {
    it('CoW forks a published public map, populates domain-scoped public/schoolBank pointers, and atomically remaps course chapters', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: 'C语言程序设计',
            publicVisibility: 'public',
        });
        const ch1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '循环结构',
            tags: ['循环'],
        });
        const freshMap1 = (await harness.model.getPublicMindmap(pubMap._id))!;
        const sec1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: freshMap1.updatedAt,
            parentId: ch1._id,
            expectedParentUpdatedAt: ch1.updatedAt,
            topic: 'for循环',
            tags: ['for'],
        });

        // Problems: P1 public in system, P2 schoolBank in system, P3 unshared private of another teacher, P4 public in OTHER domain
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 1, pid: 'P1', title: '公开题', hidden: false, owner: 1, knowledgeNodeIds: [sec1._id] },
            { domainId: DOMAIN, docType: 10, docId: 2, pid: 'P2', title: '校库题', hidden: true, owner: 11, schoolBank: { sharedBy: 11, sharedAt: new Date() }, knowledgeNodeIds: [sec1._id] },
            { domainId: DOMAIN, docType: 10, docId: 3, pid: 'P3', title: '他人未共享私题', hidden: true, owner: 11, knowledgeNodeIds: [sec1._id] },
            { domainId: 'other-domain', docType: 10, docId: 4, pid: 'P4', title: '他域公开题', hidden: false, owner: 1, knowledgeNodeIds: [sec1._id] },
        );

        // Course currently bound to pubMap with chapter & section referencing ch1 & sec1
        const courseId = new ObjectId();
        harness.documents.push({
            domainId: DOMAIN,
            docType: 40,
            kind: 'course',
            docId: courseId,
            title: '2026秋C语言',
            owner: 10,
            maintainer: [],
            mindmapId: pubMap._id,
            dag: [
                {
                    _id: 1,
                    title: '循环结构',
                    sourceMindmapNodeId: ch1._id.toHexString(),
                    pids: [],
                    sections: [
                        { _id: 101, title: 'for循环', sourceMindmapNodeId: sec1._id.toHexString(), pids: [1] },
                    ],
                },
            ],
        });

        const forked = await harness.forkSync.forkPublicMindmapForTeacher({
            domainId: DOMAIN,
            actor: teacherA,
            publicMapId: pubMap._id,
            courseId,
        });

        expect(forked.map.kind).to.equal('teacher');
        expect(forked.map.ownerUid).to.equal(10);
        expect(forked.map.domainId).to.equal(DOMAIN);
        expect(forked.map.sourcePublicMapId?.equals(pubMap._id)).to.equal(true);
        expect(forked.nodes).to.have.lengthOf(3);
        expect(forked.nodes.every((n) => n.tags.length === 0)).to.equal(true);

        const forkedSec1 = forked.nodes.find((n) => n.sourcePublicNodeId?.equals(sec1._id))!;
        // Strictly includes P1 (public) & P2 (schoolBank) in system, excludes P3 (unshared private) & P4 (other domain)
        expect(forkedSec1.problemDocIds).to.deep.equal([1, 2]);

        // Course atomically switched to teacher map & remapped both chapter and section sourceMindmapNodeId
        expect(forked.remappedChapters).to.equal(2);
        const course = harness.documents.find((d) => d.docType === 40 && d.docId.equals(courseId));
        expect(course.mindmapId.equals(forked.map._id)).to.equal(true);
        expect(course.dag[0].sourceMindmapNodeId).to.equal(forked.nodeIdMap[ch1._id.toHexString()]);
        expect(course.dag[0].sections[0].sourceMindmapNodeId).to.equal(forked.nodeIdMap[sec1._id.toHexString()]);

        // Draft public map cannot be forked
        const { map: draftMap } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿公共图',
            publicVisibility: 'draft',
        });
        const draftErr = await expectError(() =>
            harness.forkSync.forkPublicMindmapForTeacher({ domainId: DOMAIN, actor: teacherA, publicMapId: draftMap._id }),
        );
        expect(draftErr.name).to.equal('MindmapConflictError');
    });

    it('lets course maintainer or PERM_EDIT_COURSE clone a bound colleague teacher map while filtering unauthorized private pointers', async () => {
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 10, pid: 'P10', title: '公开题', hidden: false, owner: 1 },
            { domainId: DOMAIN, docType: 10, docId: 11, pid: 'P11', title: 'A未共享私题', hidden: true, owner: 10 },
        );
        const { map: mapA, root: rootA } = await harness.model.createTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            title: 'A老师的课程图',
        });
        const nodeA = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: mapA._id,
            expectedMapUpdatedAt: mapA.updatedAt,
            parentId: rootA._id,
            expectedParentUpdatedAt: rootA.updatedAt,
            topic: '核心章',
            problemDocIds: [10, 11],
        });
        expect(nodeA.problemDocIds).to.deep.equal([10, 11]);

        // Unbound stranger teacherB cannot clone mapA
        const denied = await expectError(() =>
            harness.forkSync.cloneTeacherMindmap({ domainId: DOMAIN, actor: teacherB, sourceMapId: mapA._id }),
        );
        expect(denied.name).to.equal('PermissionError');

        // Bind mapA to a course where teacherB is maintainer -> both teacherB and courseAdmin (PERM_EDIT_COURSE) can clone it!
        harness.documents.push({
            domainId: DOMAIN,
            docType: 40,
            kind: 'course',
            docId: new ObjectId(),
            title: '协管课',
            owner: 10,
            maintainer: [11],
            mindmapId: mapA._id,
            dag: [],
        });

        const clonedByB = await harness.forkSync.cloneTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherB,
            sourceMapId: mapA._id,
        });
        expect(clonedByB.map.ownerUid).to.equal(11);
        expect(clonedByB.skippedProblemCount).to.equal(1); // A's private P11 filtered out!
        const clonedNodeB = clonedByB.nodes.find((n) => n.topic === '核心章')!;
        expect(clonedNodeB.problemDocIds).to.deep.equal([10]);

        const clonedByCourseAdmin = await harness.forkSync.cloneTeacherMindmap({
            domainId: DOMAIN,
            actor: courseAdmin,
            sourceMapId: mapA._id,
        });
        expect(clonedByCourseAdmin.map.ownerUid).to.equal(12);
        expect(clonedByCourseAdmin.skippedProblemCount).to.equal(1);
    });

    it('implements pure incremental manual Pull Diff (Q18=A): previews new nodes, new problems, and deleted warnings; applies selectively with CAS without overwriting local edits', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '算法主干',
            publicVisibility: 'public',
        });
        const pubDp = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '动态规划',
            tags: ['DP'],
        });
        const pubOldLeaf = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubDp._id,
            expectedParentUpdatedAt: pubDp.updatedAt,
            topic: '即将删除的旧节点',
            tags: ['旧'],
        });

        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 1, pid: 'P1', title: '初始公开题', hidden: false, owner: 1, knowledgeNodeIds: [pubDp._id] },
            { domainId: DOMAIN, docType: 10, docId: 2, pid: 'P2', title: '教师本地私题', hidden: true, owner: 10, knowledgeNodeIds: [] },
        );

        // Teacher forks pubMap, renames local DP node, and adds local problem P2
        const forked = await harness.forkSync.forkPublicMindmapForTeacher({
            domainId: DOMAIN,
            actor: teacherA,
            publicMapId: pubMap._id,
        });
        const localDp = forked.nodes.find((n) => n.sourcePublicNodeId?.equals(pubDp._id))!;
        const renamedLocalDp = await harness.model.updateTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: forked.map._id,
            expectedMapUpdatedAt: forked.map.updatedAt,
            id: localDp._id,
            expectedUpdatedAt: localDp.updatedAt,
            patch: { topic: 'A老师魔改DP', problemDocIds: [1, 2] },
        });
        expect(renamedLocalDp.topic).to.equal('A老师魔改DP');

        // Upstream evolves: adds two nested nodes (背包 -> 01背包), adds new public problem P3 on pubDp & P4 on 01背包, and deletes pubOldLeaf
        const pubMapAfter1 = (await harness.model.getPublicMindmap(pubMap._id))!;
        const pubDpFresh = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubDp._id))!;
        const pubKnapsack = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMapAfter1.updatedAt,
            parentId: pubDp._id,
            expectedParentUpdatedAt: pubDpFresh.updatedAt,
            topic: '背包问题',
            tags: ['背包'],
        });
        const pub01 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubKnapsack._id,
            expectedParentUpdatedAt: pubKnapsack.updatedAt,
            topic: '01背包',
            tags: ['01背包'],
        });
        await harness.model.deletePublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            id: pubOldLeaf._id,
            expectedUpdatedAt: pubOldLeaf.updatedAt,
        });
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 3, pid: 'P3', title: '新增DP题', hidden: false, owner: 1, knowledgeNodeIds: [pubDp._id] },
            { domainId: DOMAIN, docType: 10, docId: 4, pid: 'P4', title: '新增01背包题', hidden: false, owner: 1, knowledgeNodeIds: [pub01._id] },
            { domainId: DOMAIN, docType: 10, docId: 5, pid: 'P5', title: '他人私题', hidden: true, owner: 11, knowledgeNodeIds: [pubDp._id] },
        );

        // Preview upstream pull diff
        const preview = await harness.forkSync.previewUpstreamPullDiff({
            domainId: DOMAIN,
            actor: teacherA,
            teacherMapId: forked.map._id,
        });
        expect(preview.hasUpstream).to.equal(true);
        expect(preview.newNodes.map((n) => n.publicNodeId)).to.deep.equal([pubKnapsack._id.toHexString(), pub01._id.toHexString()]);
        expect(preview.newNodes[0].attachParentTeacherNodeId).to.equal(localDp._id.toHexString());
        expect(preview.newNodes[1].attachParentTeacherNodeId).to.equal(null);
        expect(preview.newNodes[1].availableProblemDocIds).to.deep.equal([4]);
        expect(preview.newProblemsByNode).to.have.lengthOf(1);
        expect(preview.newProblemsByNode[0].teacherNodeId).to.equal(localDp._id.toHexString());
        expect(preview.newProblemsByNode[0].newProblems.map((p) => p.docId)).to.deep.equal([3]); // P5 excluded!
        expect(preview.deletedUpstreamNodes).to.have.lengthOf(1);
        expect(preview.deletedUpstreamNodes[0].sourcePublicNodeId).to.equal(pubOldLeaf._id.toHexString());

        // Reject pulling child pub01 without parent pubKnapsack
        const unmappedParentErr = await expectError(() =>
            harness.forkSync.applyUpstreamPullDiff({
                domainId: DOMAIN,
                actor: teacherA,
                teacherMapId: forked.map._id,
                expectedUpdatedAt: new Date(preview.teacherMapUpdatedAt),
                addPublicNodeIds: [pub01._id],
            }),
        );
        expect(unmappedParentErr.name).to.equal('MindmapConflictError');

        // Reject sneaking unauthorized problem P5 through addProblemsByNodeId
        const sneakErr = await expectError(() =>
            harness.forkSync.applyUpstreamPullDiff({
                domainId: DOMAIN,
                actor: teacherA,
                teacherMapId: forked.map._id,
                expectedUpdatedAt: new Date(preview.teacherMapUpdatedAt),
                addProblemsByNodeId: { [localDp._id.toHexString()]: [5] },
            }),
        );
        expect(sneakErr.name).to.equal('MindmapRequestError');

        // Apply selected new nodes + problems with CAS
        const applied = await harness.forkSync.applyUpstreamPullDiff({
            domainId: DOMAIN,
            actor: teacherA,
            teacherMapId: forked.map._id,
            expectedUpdatedAt: new Date(preview.teacherMapUpdatedAt),
            addPublicNodeIds: [pubKnapsack._id, pub01._id],
            addProblemsByNodeId: {
                [localDp._id.toHexString()]: [3],
                [pub01._id.toHexString()]: [4],
            },
        });
        expect(applied.addedNodes).to.have.lengthOf(2);
        expect(applied.addedProblemCount).to.equal(2);
        expect(applied.map.sourcePublicMapSyncedAt?.getTime()).to.equal(applied.map.updatedAt.getTime());

        // Verify local edits & deleted-upstream node are 100% preserved!
        const allLocalNodes = await harness.model.listAllNodes(forked.map._id);
        const dpAfter = allLocalNodes.find((n) => n._id.equals(localDp._id))!;
        expect(dpAfter.topic).to.equal('A老师魔改DP'); // never overwritten!
        expect(dpAfter.problemDocIds).to.deep.equal([1, 2, 3]); // existing [1, 2] preserved, 3 appended!
        expect(allLocalNodes.some((n) => n.sourcePublicNodeId?.equals(pubOldLeaf._id))).to.equal(true); // never auto-deleted!
        const pulled01 = allLocalNodes.find((n) => n.sourcePublicNodeId?.equals(pub01._id))!;
        expect(pulled01.problemDocIds).to.deep.equal([4]);
        expect(pulled01.tags).to.deep.equal([]);

        // Stale CAS rejected on replay
        const staleErr = await expectError(() =>
            harness.forkSync.applyUpstreamPullDiff({
                domainId: DOMAIN,
                actor: teacherA,
                teacherMapId: forked.map._id,
                expectedUpdatedAt: new Date(preview.teacherMapUpdatedAt),
                addPublicNodeIds: [],
            }),
        );
        expect(staleErr.name).to.equal('MindmapConflictError');
    });

    it('strips dangling sourceMindmapNodeId on fork/clone/create and rolls back newly created maps on concurrent course CAS conflict', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '悬空引用与CAS测试图',
            publicVisibility: 'public',
        });
        const ch1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '有效节点',
            tags: ['有效'],
        });

        const deletedNodeHex = new ObjectId().toHexString();
        const courseId = new ObjectId();
        harness.documents.push({
            domainId: DOMAIN,
            docType: 40,
            kind: 'course',
            docId: courseId,
            title: 'CAS课程',
            owner: 10,
            maintainer: [],
            mindmapId: pubMap._id,
            dag: [
                {
                    _id: 1,
                    title: '有效章',
                    sourceMindmapNodeId: ch1._id.toHexString(),
                    pids: [],
                    sections: [
                        { _id: 101, title: '已删节点遗留节', sourceMindmapNodeId: deletedNodeHex, sourceMindmapBody: 'old', pids: [] },
                    ],
                },
            ],
        });

        // 1. Fork strips deletedNodeHex even when course was already bound to pubMap
        const forked = await harness.forkSync.forkPublicMindmapForTeacher({
            domainId: DOMAIN,
            actor: teacherA,
            publicMapId: pubMap._id,
            courseId,
        });
        const courseAfterFork = harness.documents.find((d) => d.docType === 40 && d.docId.equals(courseId));
        expect(courseAfterFork.dag[0].sourceMindmapNodeId).to.equal(forked.nodeIdMap[ch1._id.toHexString()]);
        expect(Object.hasOwn(courseAfterFork.dag[0].sections[0], 'sourceMindmapNodeId')).to.equal(false);
        expect(Object.hasOwn(courseAfterFork.dag[0].sections[0], 'sourceMindmapBody')).to.equal(false);

        // 2. Clone also strips deleted sourceMindmapNodeId when course was bound to source teacher map
        courseAfterFork.dag[0].sections[0].sourceMindmapNodeId = deletedNodeHex;
        const cloned = await harness.forkSync.cloneTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            sourceMapId: forked.map._id,
            courseId,
        });
        const courseAfterClone = harness.documents.find((d) => d.docType === 40 && d.docId.equals(courseId));
        expect(courseAfterClone.mindmapId.equals(cloned.map._id)).to.equal(true);
        expect(Object.hasOwn(courseAfterClone.dag[0].sections[0], 'sourceMindmapNodeId')).to.equal(false);

        // 3. Concurrent dag edit during fork/clone/create fails CAS with 409 AND leaves zero orphan teacher maps/nodes
        const mapsBeforeRace = harness.maps.length;
        const nodesBeforeRace = harness.nodes.length;
        let mutatedOnce = false;
        const origOnNodesMutate = () => {
            if (mutatedOnce) return;
            mutatedOnce = true;
            // Simulate another editor modifying course.dag right after the new map's nodes are inserted, before course updateOne
            courseAfterClone.dag = [{ _id: 99, title: '并发新增章节', pids: [] }];
        };
        harness.setOnNodesMutate(origOnNodesMutate);

        const forkRaceErr = await expectError(() =>
            harness.forkSync.forkPublicMindmapForTeacher({
                domainId: DOMAIN,
                actor: teacherA,
                publicMapId: pubMap._id,
                courseId,
            }),
        );
        harness.setOnNodesMutate(null);
        expect(forkRaceErr.name).to.equal('MindmapConflictError');
        expect(harness.maps).to.have.lengthOf(mapsBeforeRace);
        expect(harness.nodes).to.have.lengthOf(nodesBeforeRace);
        expect(courseAfterClone.dag[0].title).to.equal('并发新增章节');

        // Same CAS + rollback check for createTeacherMindmap
        mutatedOnce = false;
        harness.setOnNodesMutate(() => {
            if (mutatedOnce) return;
            mutatedOnce = true;
            courseAfterClone.mindmapId = new ObjectId();
        });
        const createRaceErr = await expectError(() =>
            harness.model.createTeacherMindmap({
                domainId: DOMAIN,
                actor: teacherA,
                title: '竞态新建教师图',
                courseId,
            }),
        );
        harness.setOnNodesMutate(null);
        expect(createRaceErr.name).to.equal('MindmapConflictError');
        expect(harness.maps).to.have.lengthOf(mapsBeforeRace);
        expect(harness.nodes).to.have.lengthOf(nodesBeforeRace);
    });

    it('collectTopologicalNewPublicNodes discovers new nodes under reparented or locally-unlinked-ancestor mapped subtrees without duplicates', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '重挂子树测试图',
            publicVisibility: 'public',
        });
        const pubA = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '中间分类A',
            tags: ['A'],
        });
        const pubB = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubA._id,
            expectedParentUpdatedAt: pubA.updatedAt,
            topic: '子模块B',
            tags: ['B'],
        });

        // Teacher forks Root -> A -> B, then locally moves T_B under T_root and deletes T_A
        const forked = await harness.forkSync.forkPublicMindmapForTeacher({
            domainId: DOMAIN,
            actor: teacherA,
            publicMapId: pubMap._id,
        });
        const tRoot = forked.nodes.find((n) => n.parentId === null)!;
        const tA = forked.nodes.find((n) => n.sourcePublicNodeId?.equals(pubA._id))!;
        const tB = forked.nodes.find((n) => n.sourcePublicNodeId?.equals(pubB._id))!;
        await harness.model.moveTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: forked.map._id,
            expectedMapUpdatedAt: forked.map.updatedAt,
            id: tB._id,
            newParentId: tRoot._id,
            targetIndex: 0,
            expectedUpdatedAt: tB.updatedAt,
            expectedParentUpdatedAt: tRoot.updatedAt,
        });
        await harness.model.deleteTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: forked.map._id,
            expectedMapUpdatedAt: (await harness.model.getTeacherMindmap(DOMAIN, forked.map._id))!.updatedAt,
            id: tA._id,
            expectedUpdatedAt: tA.updatedAt,
        });

        // Upstream adds Cat under Root, moves B under Cat, and adds C -> D under B (Root -> Cat -> B -> C -> D)
        const pubRootFresh = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubRoot._id))!;
        const pubCat = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRootFresh.updatedAt,
            topic: '新建分类Cat',
            tags: ['Cat'],
        });
        const pubBFresh = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubB._id))!;
        await harness.model.movePublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            id: pubB._id,
            newParentId: pubCat._id,
            targetIndex: 0,
            expectedUpdatedAt: pubBFresh.updatedAt,
            expectedParentUpdatedAt: pubCat.updatedAt,
        });
        const pubBFresh2 = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubB._id))!;
        const pubC = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubB._id,
            expectedParentUpdatedAt: pubBFresh2.updatedAt,
            topic: '新增节点C',
            tags: ['C'],
        });
        const pubD = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            parentId: pubC._id,
            expectedParentUpdatedAt: pubC.updatedAt,
            topic: '新增孙节点D',
            tags: ['D'],
        });

        const preview = await harness.forkSync.previewUpstreamPullDiff({
            domainId: DOMAIN,
            actor: teacherA,
            teacherMapId: forked.map._id,
        });
        const newIds = preview.newNodes.map((n) => n.publicNodeId);
        // Zero duplicates, and includes A, Cat, C (attached under tB!), and D (under C)!
        expect(new Set(newIds).size).to.equal(newIds.length);
        expect(newIds).to.include(pubCat._id.toHexString());
        expect(newIds).to.include(pubA._id.toHexString());
        expect(newIds).to.include(pubC._id.toHexString());
        expect(newIds).to.include(pubD._id.toHexString());
        const entryC = preview.newNodes.find((n) => n.publicNodeId === pubC._id.toHexString())!;
        const entryD = preview.newNodes.find((n) => n.publicNodeId === pubD._id.toHexString())!;
        expect(entryC.attachParentTeacherNodeId).to.equal(tB._id.toHexString());
        expect(entryD.attachParentTeacherNodeId).to.equal(null);

        // Pulling C and D attaches C under tB and D under C
        const applied = await harness.forkSync.applyUpstreamPullDiff({
            domainId: DOMAIN,
            actor: teacherA,
            teacherMapId: forked.map._id,
            expectedUpdatedAt: new Date(preview.teacherMapUpdatedAt),
            addPublicNodeIds: [pubC._id, pubD._id],
        });
        expect(applied.addedNodes).to.have.lengthOf(2);
        const addedC = applied.addedNodes.find((n) => n.sourcePublicNodeId?.equals(pubC._id))!;
        const addedD = applied.addedNodes.find((n) => n.sourcePublicNodeId?.equals(pubD._id))!;
        expect(addedC.parentId?.equals(tB._id)).to.equal(true);
        expect(addedD.parentId?.equals(addedC._id)).to.equal(true);
    });
});
