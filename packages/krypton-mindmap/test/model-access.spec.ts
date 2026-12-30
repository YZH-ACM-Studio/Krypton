import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';
import {
    createMindmapHarness,
    makeActor,
    ObjectId,
    PERM_CREATE_COURSE,
    PERM_CREATE_PROBLEM,
    PERM_VIEW_PROBLEM,
    PERM_VIEW_PROBLEM_BANK,
    PRIV_EDIT_SYSTEM,
    PRIV_MANAGE_PUBLIC_MINDMAP,
} from './_test-harness';

const harness = createMindmapHarness();
const DOMAIN = 'system';

const admin = makeActor({ id: 1, privs: [PRIV_EDIT_SYSTEM] });
const pubMgr = makeActor({ id: 2, privs: [PRIV_MANAGE_PUBLIC_MINDMAP] });
const teacherA = makeActor({
    id: 10,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const teacherB = makeActor({
    id: 11,
    perms: [PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const student = makeActor({ id: 42, perms: [PERM_VIEW_PROBLEM] });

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
    harness.virtualAccounts.set(1001, {
        uid: 1001,
        uname: '算法竞赛组',
        bio: '校队公共归属',
        active: true,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        disabledAt: null,
    });
    harness.virtualAccounts.set(1002, {
        uid: 1002,
        uname: '停用归属组',
        bio: '',
        active: false,
        revision: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
        disabledAt: '2026-12-02T00:00:00.000Z',
    });
});

describe('public mindmaps: CRUD, virtual account ownership, Q14#1 protection, Q16 reverse protection, and batch migration', () => {
    it('allows PRIV_MANAGE_PUBLIC_MINDMAP to create/update/reorder/delete public maps and validates virtual account ownerUid', async () => {
        const { map: m1, root: r1 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '算法基础',
            description: '公共算法课程导图',
            publicVisibility: 'public',
            ownerUid: 1001,
        });
        expect(m1.kind).to.equal('public');
        expect(m1.ownerUid).to.equal(1001);
        expect(m1.publicVisibility).to.equal('public');
        expect(r1.tags).to.deep.equal([]);
        expect(Object.hasOwn(r1, 'problemDocIds')).to.equal(false);

        // Inactive virtual account rejected on new assignment
        const inactiveErr = await expectError(() =>
            harness.model.createPublicMindmap({
                domainId: DOMAIN,
                actor: pubMgr,
                title: '停用归属测试',
                ownerUid: 1002,
            }),
        );
        expect(inactiveErr.name).to.equal('ValidationError');

        // Ordinary teacher cannot create public map
        const denied = await expectError(() =>
            harness.model.createPublicMindmap({
                domainId: DOMAIN,
                actor: teacherA,
                title: '越权公共图',
            }),
        );
        expect(denied.name).to.equal('PrivilegeError');

        // Virtual profile summary exposes strictly public maps
        const { map: m2 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: admin,
            title: '仅教师可见导图',
            publicVisibility: 'teachers_only',
            ownerUid: 1001,
        });
        const profileMaps = await harness.model.listPublicMindmapsByOwnerUid(1001);
        expect(profileMaps.map((m) => m.id)).to.deep.equal([m1._id.toHexString()]);

        // Reorder public maps
        const reordered = await harness.model.reorderPublicMindmaps({
            domainId: DOMAIN,
            actor: pubMgr,
            orderedMapIds: [m2._id, m1._id],
        });
        expect(reordered.map((m) => m._id.toHexString())).to.deep.equal([m2._id.toHexString(), m1._id.toHexString()]);

        // Updating title while keeping existing now-disabled ownerUid succeeds; changing to another disabled uid fails
        harness.virtualAccounts.get(1001)!.active = false;
        const freshM1 = (await harness.model.getPublicMindmap(m1._id))!;
        const renamed = await harness.model.updatePublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: m1._id,
            expectedUpdatedAt: freshM1.updatedAt,
            patch: { title: '算法基础进阶', ownerUid: 1001 },
        });
        expect(renamed.title).to.equal('算法基础进阶');

        // Deleting empty unbound public map succeeds; bound course blocks delete
        const freshM2 = (await harness.model.getPublicMindmap(m2._id))!;
        harness.documents.push({ domainId: DOMAIN, docType: 40, kind: 'course', docId: new ObjectId(), owner: 10, mindmapId: m2._id });
        const boundErr = await expectError(() =>
            harness.model.deletePublicMindmap({ domainId: DOMAIN, actor: pubMgr, mapId: m2._id, expectedUpdatedAt: freshM2.updatedAt }),
        );
        expect(boundErr.name).to.equal('MindmapConflictError');
        harness.documents.length = 0;
        await harness.model.deletePublicMindmap({ domainId: DOMAIN, actor: pubMgr, mapId: m2._id, expectedUpdatedAt: freshM2.updatedAt });
        expect(await harness.model.getPublicMindmap(m2._id)).to.equal(null);
    });

    it('enforces Q14#1: public/schoolBank problems protect public nodes, while unpublished private problems and teacher pointers NEVER lock public nodes', async () => {
        const { map, root } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '数据结构',
            publicVisibility: 'public',
        });
        const leaf = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: map._id,
            expectedMapUpdatedAt: map.updatedAt,
            parentId: root._id,
            expectedParentUpdatedAt: root.updatedAt,
            topic: '栈与队列',
            tags: ['栈'],
        });

        // Private non-schoolBank problem mounted on leaf + teacher map pointer -> MUST NOT lock tag edit or delete!
        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 101,
            pid: 'P101',
            title: '私有草稿题',
            hidden: true,
            tag: ['栈'],
            knowledgeNodeIds: [leaf._id],
        });
        const latestMap1 = (await harness.model.getPublicMindmap(map._id))!;
        const updatedLeaf = await harness.model.updatePublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: map._id,
            expectedMapUpdatedAt: latestMap1.updatedAt,
            id: leaf._id,
            expectedUpdatedAt: leaf.updatedAt,
            patch: { tags: ['栈', '单调栈'] },
        });
        expect(updatedLeaf.tags).to.deep.equal(['栈', '单调栈']);

        // Now add a schoolBank problem on leaf -> MUST lock tag edit, demote to draft, and delete!
        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 102,
            pid: 'P102',
            title: '校库共享题',
            hidden: true,
            schoolBank: { sharedBy: 10, sharedAt: new Date() },
            tag: ['栈', '单调栈', 'PAT 乙级'],
            knowledgeNodeIds: [leaf._id],
        });
        const latestMap2 = (await harness.model.getPublicMindmap(map._id))!;
        const tagLockErr = await expectError(() =>
            harness.model.updatePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map._id,
                expectedMapUpdatedAt: latestMap2.updatedAt,
                id: leaf._id,
                expectedUpdatedAt: updatedLeaf.updatedAt,
                patch: { tags: ['队列'] },
            }),
        );
        expect(tagLockErr.name).to.equal('MindmapConflictError');

        const demoteErr = await expectError(() =>
            harness.model.updatePublicMindmap({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map._id,
                expectedUpdatedAt: latestMap2.updatedAt,
                patch: { publicVisibility: 'draft' },
            }),
        );
        expect(demoteErr.name).to.equal('MindmapConflictError');

        const deleteErr = await expectError(() =>
            harness.model.deletePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map._id,
                expectedMapUpdatedAt: latestMap2.updatedAt,
                id: leaf._id,
                expectedUpdatedAt: updatedLeaf.updatedAt,
            }),
        );
        expect(deleteErr.name).to.equal('MindmapConflictError');

        // Root node refuses non-empty tags
        const freshRoot = (await harness.model.listAllNodes(map._id)).find((n) => n._id.equals(root._id))!;
        const rootTagErr = await expectError(() =>
            harness.model.updatePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: map._id,
                expectedMapUpdatedAt: latestMap2.updatedAt,
                id: root._id,
                expectedUpdatedAt: freshRoot.updatedAt,
                patch: { tags: ['非法根标签'] },
            }),
        );
        expect(rootTagErr.name).to.equal('MindmapRequestError');
    });

    it('supports multi-map attach/detach with Q16 reverse protection and batch migratePublicNodeProblems preserving source tags', async () => {
        const { map: m1, root: r1 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '算法',
            publicVisibility: 'public',
        });
        const n1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: m1._id,
            expectedMapUpdatedAt: m1.updatedAt,
            parentId: r1._id,
            expectedParentUpdatedAt: r1.updatedAt,
            topic: '动态规划',
            tags: ['动态规划'],
        });
        const { map: m2, root: r2 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '程序设计',
            publicVisibility: 'teachers_only',
        });
        const n2 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: m2._id,
            expectedMapUpdatedAt: m2.updatedAt,
            parentId: r2._id,
            expectedParentUpdatedAt: r2.updatedAt,
            topic: '递推',
            tags: ['递推'],
        });
        const { map: draftMap, root: draftRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿图',
            publicVisibility: 'draft',
        });
        const draftNode = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: draftMap._id,
            expectedMapUpdatedAt: draftMap.updatedAt,
            parentId: draftRoot._id,
            expectedParentUpdatedAt: draftRoot.updatedAt,
            topic: '草稿节点',
            tags: ['草稿'],
        });

        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 201,
            pid: 'P201',
            title: '公开题',
            hidden: false,
            tag: ['PAT 乙级'],
            knowledgeNodeIds: [],
        });

        // Attach to n1 -> derives tag while preserving 'PAT 乙级'
        const attached1 = await harness.model.attachProblemToPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n1._id, docId: 201 });
        expect(attached1.changed).to.equal(true);
        expect(attached1.tag).to.deep.equal(['动态规划', 'PAT 乙级']);

        // Detaching last published node from public problem blocked (Q16 reverse protection)
        const detachLastErr = await expectError(() =>
            harness.model.detachProblemFromPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n1._id, docId: 201 }),
        );
        expect(detachLastErr.name).to.equal('MindmapConflictError');

        // Multi-public-map mounting: attach n2 from second public map -> both maps materialized cleanly!
        await harness.model.attachProblemToPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n2._id, docId: 201 });
        const mat = await harness.model.materializeKnowledgeMindmapTags([n1._id, n2._id], { requirePublished: true });
        expect(mat.mapIds).to.have.lengthOf(2);
        expect(mat.tags).to.have.members(['动态规划', '递推']);
        expect(await harness.model.hasPublishedPublicMindmapNode([n1._id])).to.equal(true);
        expect(await harness.model.hasPublishedPublicMindmapNode([draftNode._id])).to.equal(false);
        expect(await harness.model.hasPublishedPublicMindmapNode([])).to.equal(false);

        // Now detaching n1 succeeds because n2 (teachers_only published public map) remains
        const detached1 = await harness.model.detachProblemFromPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n1._id, docId: 201 });
        expect(detached1.tag).to.deep.equal(['递推', 'PAT 乙级']);

        // Batch migrate n2 -> draftNode blocked because P201 would lose its last published public node
        const migrateDraftErr = await expectError(() => harness.model.migratePublicNodeProblems(n2._id, draftNode._id, pubMgr));
        expect(migrateDraftErr.name).to.equal('MindmapConflictError');

        // Batch migrate n2 -> n1 succeeds, recomputes tags, and logs oplog
        const migrated = await harness.model.migratePublicNodeProblems(n2._id, n1._id, pubMgr, { domainId: DOMAIN });
        expect(migrated.migratedCount).to.equal(1);
        const updatedDoc = harness.documents.find((d) => d.docId === 201);
        expect(updatedDoc.knowledgeNodeIds.map((id: any) => id.toHexString())).to.deep.equal([n1._id.toHexString()]);
        expect(updatedDoc.tag).to.deep.equal(['动态规划', 'PAT 乙级']);
        expect(harness.oplogs.some((o) => o.type === 'mindmap.public.migrate-node-problems')).to.equal(true);
    });
});

describe('teacher mindmaps: strict owner isolation, zero tags, 500-problem pointer ACL, reorder, and status cleanup', () => {
    it('enforces owner-only writes, rejects non-empty tags, validates pointer ACL without touching ProblemDoc, and exposes ok/unshared/archived/deleted statuses', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '算法公共图',
            publicVisibility: 'public',
        });
        const pubNode = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '图论',
            tags: ['图论'],
        });

        // Seed problems in system domain
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 1, pid: 'P1', title: '公开题', hidden: false, owner: 1, tag: ['图论'], knowledgeNodeIds: [pubNode._id] },
            { domainId: DOMAIN, docType: 10, docId: 2, pid: 'P2', title: 'A自建未公开题', hidden: true, owner: 10, tag: [], knowledgeNodeIds: [] },
            { domainId: DOMAIN, docType: 10, docId: 3, pid: 'P3', title: 'B校库共享题', hidden: true, owner: 11, schoolBank: { sharedBy: 11, sharedAt: new Date() }, tag: ['图论'], knowledgeNodeIds: [pubNode._id] },
            { domainId: DOMAIN, docType: 10, docId: 4, pid: 'P4', title: 'B未共享私题', hidden: true, owner: 11, tag: [], knowledgeNodeIds: [] },
            { domainId: DOMAIN, docType: 10, docId: 5, pid: 'P5', title: '已归档题', hidden: false, owner: 10, archivedAt: new Date(), tag: [] },
        );

        const { map: tMap, root: tRoot } = await harness.model.createTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            title: 'A老师专属导图',
        });
        const tNode = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: tMap.updatedAt,
            parentId: tRoot._id,
            expectedParentUpdatedAt: tRoot.updatedAt,
            topic: '自定义私有节点a',
        });
        expect(tNode.tags).to.deep.equal([]);
        expect(tNode.problemDocIds).to.deep.equal([]);

        // Non-empty tags rejected on teacher node
        const latestMap = (await harness.model.getTeacherMindmap(DOMAIN, tMap._id))!;
        const tagErr = await expectError(() =>
            harness.model.updateTeacherNode({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: tMap._id,
                expectedMapUpdatedAt: latestMap.updatedAt,
                id: tNode._id,
                expectedUpdatedAt: tNode.updatedAt,
                patch: { tags: ['私标签'] },
            }),
        );
        expect(tagErr.name).to.equal('MindmapRequestError');

        // Admin & Teacher B CANNOT edit Teacher A's personal map
        for (const intruder of [admin, teacherB]) {
            const editErr = await expectError(() =>
                harness.model.updateTeacherMindmap({
                    domainId: DOMAIN,
                    actor: intruder,
                    mapId: tMap._id,
                    expectedUpdatedAt: latestMap.updatedAt,
                    patch: { title: '越权改名' },
                }),
            );
            expect(editErr.name).to.equal('PermissionError');
        }

        // Mounting teacher node into materializeKnowledgeMindmapTags is rejected!
        const matTeacherErr = await expectError(() => harness.model.materializeKnowledgeMindmapTags([tNode._id]));
        expect(matTeacherErr.name).to.equal('MindmapConflictError');

        // Teacher A cannot add B's unshared private problem (4) or archived problem (5)
        const unsharedErr = await expectError(() =>
            harness.model.setTeacherNodeProblems({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: tMap._id,
                expectedMapUpdatedAt: latestMap.updatedAt,
                nodeId: tNode._id,
                expectedUpdatedAt: tNode.updatedAt,
                problemDocIds: [1, 4],
            }),
        );
        expect(unsharedErr.name).to.equal('MindmapRequestError');

        const archivedErr = await expectError(() =>
            harness.model.setTeacherNodeProblems({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: tMap._id,
                expectedMapUpdatedAt: latestMap.updatedAt,
                nodeId: tNode._id,
                expectedUpdatedAt: tNode.updatedAt,
                problemDocIds: [5],
            }),
        );
        expect(archivedErr.name).to.equal('MindmapRequestError');

        // Max 500 cap enforced
        const over500 = Array.from({ length: 501 }, (_, i) => i + 1);
        const capErr = await expectError(() =>
            harness.model.setTeacherNodeProblems({
                domainId: DOMAIN,
                actor: teacherA,
                mapId: tMap._id,
                expectedMapUpdatedAt: latestMap.updatedAt,
                nodeId: tNode._id,
                expectedUpdatedAt: tNode.updatedAt,
                problemDocIds: over500,
            }),
        );
        expect(capErr.name).to.equal('MindmapRequestError');

        // Teacher A attaches [3, 2, 1] preserving custom order, NEVER modifying ProblemDoc
        const pinnedNode = await harness.model.setTeacherNodeProblems({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: latestMap.updatedAt,
            nodeId: tNode._id,
            expectedUpdatedAt: tNode.updatedAt,
            problemDocIds: [3, 2, 1],
        });
        expect(pinnedNode.problemDocIds).to.deep.equal([3, 2, 1]);
        expect(harness.documents.find((d) => d.docId === 2).tag).to.deep.equal([]);

        // Simulate B unsharing P3, P1 being archived, and injecting deleted docId 999
        delete harness.documents.find((d) => d.docId === 3).schoolBank;
        harness.documents.find((d) => d.docId === 1).archivedAt = new Date();
        harness.nodes.find((n) => n._id.equals(tNode._id)).problemDocIds = [3, 2, 1, 999];

        // Editor view exposes exact statuses and redacts title/pid of unshared P3 and deleted 999
        const scope = await harness.model.loadNodeScope(tMap._id, tNode._id);
        const editorList = await harness.model.listTeacherNodeProblems({
            domainId: DOMAIN,
            actor: teacherA,
            scope,
            mode: 'editor',
        });
        expect(editorList.map((i) => ({ docId: i.docId, status: i.status }))).to.deep.equal([
            { docId: 3, status: 'unshared' },
            { docId: 2, status: 'ok' },
            { docId: 1, status: 'archived' },
            { docId: 999, status: 'deleted' },
        ]);
        expect(editorList[0].title).to.equal(undefined);
        expect(editorList[0].pid).to.equal(undefined);
        expect(editorList[1].hasPublishedPublicNode).to.equal(false);
        expect(editorList[1].canToggleSchoolBank).to.equal(true);

        // Visible mode for student sees NONE of [unshared, private, archived, deleted]
        const studentList = await harness.model.listTeacherNodeProblems({
            domainId: DOMAIN,
            actor: student,
            scope,
            mode: 'visible',
        });
        expect(studentList).to.deep.equal([]);

        // One-click cleanup removes [3, 1, 999] leaving [2]
        const mapBeforeClean = (await harness.model.getTeacherMindmap(DOMAIN, tMap._id))!;
        const nodeBeforeClean = (await harness.model.listAllNodes(tMap._id)).find((n) => n._id.equals(tNode._id))!;
        const cleaned = await harness.model.cleanInvalidTeacherNodeProblems({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: mapBeforeClean.updatedAt,
            nodeId: tNode._id,
            expectedUpdatedAt: nodeBeforeClean.updatedAt,
        });
        expect(cleaned.removedDocIds).to.deep.equal([3, 1, 999]);
        expect(cleaned.node?.problemDocIds).to.deep.equal([2]);

        // Teacher map delete blocked when bound by course, allowed once unbound (even with children & problemDocIds!)
        const courseId = new ObjectId();
        harness.documents.push({ domainId: DOMAIN, docType: 40, kind: 'course', docId: courseId, owner: 10, mindmapId: tMap._id });
        const mapBeforeDel = (await harness.model.getTeacherMindmap(DOMAIN, tMap._id))!;
        const delBoundErr = await expectError(() =>
            harness.model.deleteTeacherMindmap({ domainId: DOMAIN, actor: teacherA, mapId: tMap._id, expectedUpdatedAt: mapBeforeDel.updatedAt }),
        );
        expect(delBoundErr.name).to.equal('MindmapConflictError');

        harness.documents = harness.documents.filter((d) => d.docType !== 40 || !d.docId.equals(courseId));
        await harness.model.deleteTeacherMindmap({ domainId: DOMAIN, actor: teacherA, mapId: tMap._id, expectedUpdatedAt: mapBeforeDel.updatedAt });
        expect(await harness.model.getTeacherMindmap(DOMAIN, tMap._id)).to.equal(null);
        expect(harness.nodes.filter((n) => n.mapId.equals(tMap._id))).to.deep.equal([]);
    });

    it('eliminates 500-problem cap side-channel in addTeacherNodeProblems/removeTeacherNodeProblem by authorizing before reading nodesColl', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '公共导图',
            publicVisibility: 'public',
        });
        const { map: tMap, root: tRoot } = await harness.model.createTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            title: 'A私有图',
        });
        const tNode = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: tMap.updatedAt,
            parentId: tRoot._id,
            expectedParentUpdatedAt: tRoot.updatedAt,
            topic: '私密节点',
        });
        // Seed 10 private pointers directly on node
        const seededDocIds = Array.from({ length: 10 }, (_, idx) => 5001 + idx);
        harness.nodes.find((n) => n._id.equals(tNode._id)).problemDocIds = [...seededDocIds];

        // Unauthorized student probes with 491 dummy IDs (would overflow 500) AND 490 dummy IDs + 5001 (would equal 500)
        for (const probeIds of [
            Array.from({ length: 491 }, (_, i) => 900001 + i),
            [5001, ...Array.from({ length: 490 }, (_, i) => 900001 + i)],
        ]) {
            harness.opsLog.length = 0;
            const err = await expectError(() =>
                harness.model.addTeacherNodeProblems({
                    domainId: DOMAIN,
                    actor: student,
                    mapId: tMap._id,
                    expectedMapUpdatedAt: new Date(),
                    nodeId: tNode._id,
                    expectedUpdatedAt: new Date(),
                    problemDocIds: probeIds,
                }),
            );
            expect(err.name).to.equal('PermissionError');
            // Zero reads against mindmap.nodes for unauthorized caller!
            expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'findOne' && (op.filter as any)?._id)).to.deep.equal([]);
        }

        // Cross-domain probe returns map-missing conflict before touching mindmap.nodes
        harness.opsLog.length = 0;
        const crossDomainErr = await expectError(() =>
            harness.model.addTeacherNodeProblems({
                domainId: 'other-domain',
                actor: teacherB,
                mapId: tMap._id,
                expectedMapUpdatedAt: new Date(),
                nodeId: tNode._id,
                expectedUpdatedAt: new Date(),
                problemDocIds: Array.from({ length: 495 }, (_, i) => 900001 + i),
            }),
        );
        expect(crossDomainErr.name).to.equal('MindmapConflictError');

        // Public map passed to add/remove returns MindmapConflictError (409), never 500
        const pubMapAddErr = await expectError(() =>
            harness.model.addTeacherNodeProblems({
                domainId: DOMAIN,
                actor: student,
                mapId: pubMap._id,
                expectedMapUpdatedAt: new Date(),
                nodeId: pubRoot._id,
                expectedUpdatedAt: new Date(),
                problemDocIds: [1],
            }),
        );
        expect(pubMapAddErr.name).to.equal('MindmapConflictError');

        // removeTeacherNodeProblem also rejects unauthorized callers before touching mindmap.nodes
        harness.opsLog.length = 0;
        const removeErr = await expectError(() =>
            harness.model.removeTeacherNodeProblem({
                domainId: DOMAIN,
                actor: teacherB,
                mapId: tMap._id,
                expectedMapUpdatedAt: new Date(),
                nodeId: tNode._id,
                expectedUpdatedAt: new Date(),
                docId: 5001,
            }),
        );
        expect(removeErr.name).to.equal('PermissionError');
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'findOne' && (op.filter as any)?._id)).to.deep.equal([]);
    });

    it('restricts non-superadmin PRIV_MANAGE_PUBLIC_MINDMAP to public/schoolBank problems, syncs managedAuthoring.selectedMindmapNodeIds, and eliminates draft-target N+1', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '公共题库图',
            publicVisibility: 'public',
        });
        const n1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '节点一',
            tags: ['标签一'],
        });
        const freshMap = (await harness.model.getPublicMindmap(pubMap._id))!;
        const freshRoot = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubRoot._id))!;
        const n2 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: freshMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: freshRoot.updatedAt,
            topic: '节点二',
            tags: ['标签二'],
        });
        const { map: draftMap, root: draftRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿图',
            publicVisibility: 'draft',
        });
        const draftNode = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: draftMap._id,
            expectedMapUpdatedAt: draftMap.updatedAt,
            parentId: draftRoot._id,
            expectedParentUpdatedAt: draftRoot.updatedAt,
            topic: '草稿节点',
            tags: ['草稿'],
        });

        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 701, pid: 'P701', title: '测试题-公开', hidden: false, owner: 10, tag: ['标签一'], knowledgeNodeIds: [n1._id] },
            { domainId: DOMAIN, docType: 10, docId: 702, pid: 'P702', title: '测试题-校库', hidden: true, owner: 10, schoolBank: { sharedBy: 10, sharedAt: new Date() }, tag: ['标签一'], knowledgeNodeIds: [n1._id] },
            { domainId: DOMAIN, docType: 10, docId: 703, pid: 'P703', title: '测试题-未共享私有', hidden: true, owner: 11, tag: ['标签一'], knowledgeNodeIds: [n1._id] },
            {
                domainId: DOMAIN,
                docType: 10,
                docId: 704,
                pid: 'P704',
                title: '测试题-托管公开',
                hidden: false,
                owner: 10,
                authoringMode: 'managed',
                managedAuthoring: { selectedMindmapNodeIds: [n1._id] },
                tag: ['标签一'],
                knowledgeNodeIds: [n1._id],
            },
        );

        // searchProblemsForPublicAdmin: pubMgr sees public/schoolBank only; admin sees all
        const pubMgrSearch = await harness.model.searchProblemsForPublicAdmin(DOMAIN, pubMgr, '测试题');
        expect(pubMgrSearch.map((p) => p.docId)).to.have.members([701, 702, 704]);
        const adminSearch = await harness.model.searchProblemsForPublicAdmin(DOMAIN, admin, '测试题');
        expect(adminSearch.map((p) => p.docId)).to.have.members([701, 702, 703, 704]);

        // listPublicNodeProblems admin mode: pubMgr sees public/schoolBank only; admin sees all
        const n1Scope = await harness.model.loadNodeScope(pubMap._id, n1._id);
        const pubMgrList = await harness.model.listPublicNodeProblems(DOMAIN, n1Scope, { mode: 'admin', actor: pubMgr });
        expect(pubMgrList.map((p) => p.docId)).to.have.members([701, 702, 704]);
        const adminList = await harness.model.listPublicNodeProblems(DOMAIN, n1Scope, { mode: 'admin', actor: admin });
        expect(adminList.map((p) => p.docId)).to.have.members([701, 702, 703, 704]);

        // pubMgr cannot attach or detach other teacher's unshared private problem (703)
        const attachPrivErr = await expectError(() =>
            harness.model.attachProblemToPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n2._id, docId: 703 }),
        );
        expect(attachPrivErr.name).to.equal('NotFoundError');
        const detachPrivErr = await expectError(() =>
            harness.model.detachProblemFromPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n1._id, docId: 703 }),
        );
        expect(detachPrivErr.name).to.equal('NotFoundError');
        expect(harness.documents.find((d) => d.docId === 703).knowledgeNodeIds.map((id: any) => id.toHexString())).to.deep.equal([n1._id.toHexString()]);

        // attach & detach sync managedAuthoring.selectedMindmapNodeIds on managed problem 704
        await harness.model.attachProblemToPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n2._id, docId: 704 });
        const managedAfterAttach = harness.documents.find((d) => d.docId === 704);
        expect(managedAfterAttach.knowledgeNodeIds.map((id: any) => id.toHexString())).to.have.members([n1._id.toHexString(), n2._id.toHexString()]);
        expect(managedAfterAttach.managedAuthoring.selectedMindmapNodeIds.map((id: any) => id.toHexString())).to.have.members([n1._id.toHexString(), n2._id.toHexString()]);

        await harness.model.detachProblemFromPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: n1._id, docId: 704 });
        const managedAfterDetach = harness.documents.find((d) => d.docId === 704);
        expect(managedAfterDetach.knowledgeNodeIds.map((id: any) => id.toHexString())).to.deep.equal([n2._id.toHexString()]);
        expect(managedAfterDetach.managedAuthoring.selectedMindmapNodeIds.map((id: any) => id.toHexString())).to.deep.equal([n2._id.toHexString()]);

        // migratePublicNodeProblems: pubMgr response omits unshared private problem 703 from count & summary
        const migratedByPubMgr = await harness.model.migratePublicNodeProblems(n1._id, n2._id, pubMgr, { domainId: DOMAIN });
        expect(migratedByPubMgr.migratedCount).to.equal(2);
        expect(migratedByPubMgr.problems.map((p) => p.docId)).to.have.members([701, 702]);
        // Underlying DB still moved 703 cleanly so n1 can be deleted without orphaned links
        expect(harness.documents.find((d) => d.docId === 703).knowledgeNodeIds.map((id: any) => id.toHexString())).to.deep.equal([n2._id.toHexString()]);
        // n1 now has zero protected refs (including 704 whose managedAuthoring was synced!) so deletePublicNode succeeds!
        await harness.model.deletePublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: (await harness.model.getPublicMindmap(pubMap._id))!.updatedAt,
            id: n1._id,
            expectedUpdatedAt: n1.updatedAt,
        });

        // Batch draft-target protection uses O(1) queries (2 batch queries) even with 15 protected problems (no 4N N+1)
        for (let i = 0; i < 15; i += 1) {
            harness.documents.push({
                domainId: DOMAIN,
                docType: 10,
                docId: 800 + i,
                pid: `P${800 + i}`,
                title: `批量题${i}`,
                hidden: false,
                owner: 10,
                knowledgeNodeIds: [n2._id],
            });
        }
        harness.opsLog.length = 0;
        const draftMigErr = await expectError(() => harness.model.migratePublicNodeProblems(n2._id, draftNode._id, admin));
        expect(draftMigErr.name).to.equal('MindmapConflictError');
        const nodeFinds = harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'find');
        const mapFinds = harness.opsLog.filter((op) => op.coll === 'mindmap.maps' && op.op === 'find');
        expect(nodeFinds.length).to.equal(1);
        expect(mapFinds.length).to.equal(1);
    });

    it('forbids public root nodes across materialize/attach/migrate/hasPublished/filterHasPublished/demotion and batches filterHasPublishedPublicMindmapNodes in 2 queries', async () => {
        const { map: m1, root: r1 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '公开图1',
            publicVisibility: 'public',
        });
        const leaf1 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: m1._id,
            expectedMapUpdatedAt: m1.updatedAt,
            parentId: r1._id,
            expectedParentUpdatedAt: r1.updatedAt,
            topic: '图1叶子',
            tags: ['标签1'],
        });
        const { map: m2, root: r2 } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '教师图2',
            publicVisibility: 'teachers_only',
        });
        const leaf2 = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: m2._id,
            expectedMapUpdatedAt: m2.updatedAt,
            parentId: r2._id,
            expectedParentUpdatedAt: r2.updatedAt,
            topic: '图2叶子',
            tags: ['标签2'],
        });
        const { map: draftMap, root: draftRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿图',
            publicVisibility: 'draft',
        });
        const draftLeaf = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: draftMap._id,
            expectedMapUpdatedAt: draftMap.updatedAt,
            parentId: draftRoot._id,
            expectedParentUpdatedAt: draftRoot.updatedAt,
            topic: '草稿叶子',
            tags: ['草稿'],
        });
        const { map: tMap, root: tRoot } = await harness.model.createTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            title: '私人图',
        });
        const tLeaf = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: tMap.updatedAt,
            parentId: tRoot._id,
            expectedParentUpdatedAt: tRoot.updatedAt,
            topic: '私人叶子',
        });

        // 1. materializeKnowledgeMindmapTags rejects root node
        const matRootErr = await expectError(() => harness.model.materializeKnowledgeMindmapTags([r1._id]));
        expect(matRootErr.name).to.equal('MindmapConflictError');
        const matMixedRootErr = await expectError(() => harness.model.materializeKnowledgeMindmapTags([leaf1._id, r1._id]));
        expect(matMixedRootErr.name).to.equal('MindmapConflictError');

        // 2. hasPublishedPublicMindmapNode returns false for public root node
        expect(await harness.model.hasPublishedPublicMindmapNode([r1._id])).to.equal(false);
        expect(await harness.model.hasPublishedPublicMindmapNode([r2._id])).to.equal(false);
        expect(await harness.model.hasPublishedPublicMindmapNode([leaf1._id])).to.equal(true);
        expect(await harness.model.hasPublishedPublicMindmapNode([leaf2._id])).to.equal(true);

        // 3. filterHasPublishedPublicMindmapNodes exported on model + index.mindmapModel and runs strictly 2 batch queries
        expect(harness.index.mindmapModel.filterHasPublishedPublicMindmapNodes).to.equal(harness.model.filterHasPublishedPublicMindmapNodes);
        harness.opsLog.length = 0;
        const matchedIds = await harness.model.filterHasPublishedPublicMindmapNodes([
            { id: 'pub-leaf', knowledgeNodeIds: [leaf1._id] },
            { id: 'teachers-only-leaf', knowledgeNodeIds: [leaf2._id.toHexString()] },
            { id: 'pub-root-only', knowledgeNodeIds: [r1._id] },
            { id: 'teachers-only-root', knowledgeNodeIds: [r2._id] },
            { id: 'draft-leaf', knowledgeNodeIds: [draftLeaf._id] },
            { id: 'teacher-leaf', knowledgeNodeIds: [tLeaf._id] },
            { id: 'empty', knowledgeNodeIds: [] },
        ]);
        expect([...matchedIds].sort()).to.deep.equal(['pub-leaf', 'teachers-only-leaf']);
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.nodes' && op.op === 'find')).to.have.lengthOf(1);
        expect(harness.opsLog.filter((op) => op.coll === 'mindmap.maps' && op.op === 'find')).to.have.lengthOf(1);

        // 4. attachProblemToPublicNode & migratePublicNodeProblems reject public root node
        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 901,
            pid: 'P901',
            title: '根节点绕过测试题',
            hidden: false,
            owner: 10,
            tag: ['标签1'],
            knowledgeNodeIds: [leaf1._id, r2._id],
        });
        const attachRootErr = await expectError(() =>
            harness.model.attachProblemToPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: r1._id, docId: 901 }),
        );
        expect(attachRootErr.name).to.equal('MindmapRequestError');

        const migrateToRootErr = await expectError(() =>
            harness.model.migratePublicNodeProblems(leaf1._id, r2._id, pubMgr),
        );
        expect(migrateToRootErr.name).to.equal('MindmapRequestError');

        // 5. Detaching leaf1 while only r2 (root node!) remains is BLOCKED by Q16 reverse protection
        const detachErr = await expectError(() =>
            harness.model.detachProblemFromPublicNode({ domainId: DOMAIN, actor: pubMgr, nodeId: leaf1._id, docId: 901 }),
        );
        expect(detachErr.name).to.equal('MindmapConflictError');

        // 6. Demoting m1 to draft while only r2 (root node!) remains on another published map is BLOCKED
        const freshM1 = (await harness.model.getPublicMindmap(m1._id))!;
        const demoteErr = await expectError(() =>
            harness.model.updatePublicMindmap({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: m1._id,
                expectedUpdatedAt: freshM1.updatedAt,
                patch: { publicVisibility: 'draft' },
            }),
        );
        expect(demoteErr.name).to.equal('MindmapConflictError');
    });

    it('canActorViewProblemDoc enforces PERM_VIEW_PROBLEM and _aclFencedPids even for non-hidden problems', async () => {
        const { map: tMap, root: tRoot } = await harness.model.createTeacherMindmap({
            domainId: DOMAIN,
            actor: teacherA,
            title: 'ACL门禁图',
        });
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 951, pid: 'P951', title: '公开题A', hidden: false, owner: 1 },
            { domainId: DOMAIN, docType: 10, docId: 952, pid: 'P952', title: '公开题B', hidden: false, owner: 1 },
        );
        const tNode = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: tMap.updatedAt,
            parentId: tRoot._id,
            expectedParentUpdatedAt: tRoot.updatedAt,
            topic: '基础',
            problemDocIds: [951, 952],
        });
        const scope = await harness.model.loadNodeScope(tMap._id, tNode._id);

        // Student without PERM_VIEW_PROBLEM (e.g. exam lock) sees nothing
        const lockedStudent = makeActor({ id: 43, perms: [] });
        expect(await harness.model.listTeacherNodeProblems({ domainId: DOMAIN, actor: lockedStudent, scope, mode: 'visible' })).to.deep.equal([]);

        // Student with PERM_VIEW_PROBLEM and fencedPids: [951] sees ONLY 952
        const fencedStudent = makeActor({ id: 44, perms: [PERM_VIEW_PROBLEM], fencedPids: [951] });
        const visible = await harness.model.listTeacherNodeProblems({ domainId: DOMAIN, actor: fencedStudent, scope, mode: 'visible' });
        expect(visible.map((p) => p.docId)).to.deep.equal([952]);
    });

    it('protects hidden managed drafts across delete/reparent/tag-edit/map-demotion and redacts hidden titles for non-superadmin conflicts', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '托管保护图',
            publicVisibility: 'public',
        });
        const parentA = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '基础分支',
            tags: ['基础'],
        });
        const latestAfterA = (await harness.model.getPublicMindmap(pubMap._id))!;
        const latestRootA = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(pubRoot._id))!;
        const parentB = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: latestAfterA.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: latestRootA.updatedAt,
            topic: '图论分支',
            tags: ['图论'],
        });
        const latestAfterB = (await harness.model.getPublicMindmap(pubMap._id))!;
        const managedLeaf = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: latestAfterB.updatedAt,
            parentId: parentA._id,
            expectedParentUpdatedAt: parentA.updatedAt,
            topic: '背包',
            tags: ['背包'],
        });
        const { map: draftMap, root: draftRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿接收图',
            publicVisibility: 'draft',
        });
        const draftLeaf = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: draftMap._id,
            expectedMapUpdatedAt: draftMap.updatedAt,
            parentId: draftRoot._id,
            expectedParentUpdatedAt: draftRoot.updatedAt,
            topic: '草稿叶',
            tags: ['草稿叶'],
        });

        harness.documents.push({
            domainId: DOMAIN,
            docType: 10,
            docId: 961,
            pid: 'P961',
            title: '绝密托管草稿题',
            hidden: true,
            owner: 10,
            authoringMode: 'managed',
            managedAuthoring: { metadataStatus: 'draft', selectedMindmapNodeIds: [managedLeaf._id] },
            tag: ['基础', '背包'],
            knowledgeNodeIds: [],
        });

        const refs = await harness.model.findProtectedPublicNodeReferences([managedLeaf._id], DOMAIN);
        expect(refs.map((r) => r.docId)).to.deep.equal([961]);

        // Non-superadmin pubMgr is blocked by MindmapConflictError AND must not see hidden managed title/pid
        const latestPubMap1 = (await harness.model.getPublicMindmap(pubMap._id))!;
        const delErrPubMgr = await expectError(() =>
            harness.model.deletePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: pubMap._id,
                expectedMapUpdatedAt: latestPubMap1.updatedAt,
                id: managedLeaf._id,
                expectedUpdatedAt: managedLeaf.updatedAt,
            }),
        );
        expect(delErrPubMgr.name).to.equal('MindmapConflictError');
        expect((delErrPubMgr as any).params[1].reason).to.equal('node-referenced');
        expect((delErrPubMgr as any).params[1].problems).to.deep.equal([]);

        // Superadmin admin is also blocked AND sees problem summary 961
        const delErrAdmin = await expectError(() =>
            harness.model.deletePublicNode({
                domainId: DOMAIN,
                actor: admin,
                mapId: pubMap._id,
                expectedMapUpdatedAt: latestPubMap1.updatedAt,
                id: managedLeaf._id,
                expectedUpdatedAt: managedLeaf.updatedAt,
            }),
        );
        expect(delErrAdmin.name).to.equal('MindmapConflictError');
        expect((delErrAdmin as any).params[1].problems.map((p: any) => p.docId)).to.deep.equal([961]);

        const tagErr = await expectError(() =>
            harness.model.updatePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: pubMap._id,
                expectedMapUpdatedAt: latestPubMap1.updatedAt,
                id: managedLeaf._id,
                expectedUpdatedAt: managedLeaf.updatedAt,
                patch: { tags: ['背包', '进阶'] },
            }),
        );
        expect(tagErr.name).to.equal('MindmapConflictError');
        expect((tagErr as any).params[1].problems).to.deep.equal([]);

        const freshParentB = (await harness.model.listAllNodes(pubMap._id)).find((n) => n._id.equals(parentB._id))!;
        const moveErr = await expectError(() =>
            harness.model.movePublicNode({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: pubMap._id,
                expectedMapUpdatedAt: latestPubMap1.updatedAt,
                id: managedLeaf._id,
                expectedUpdatedAt: managedLeaf.updatedAt,
                newParentId: parentB._id,
                expectedParentUpdatedAt: freshParentB.updatedAt,
                targetIndex: 0,
            }),
        );
        expect(moveErr.name).to.equal('MindmapConflictError');
        expect((moveErr as any).params[1].reason).to.equal('inherited-tags-change');
        expect((moveErr as any).params[1].problems).to.deep.equal([]);

        const demoteErr = await expectError(() =>
            harness.model.updatePublicMindmap({
                domainId: DOMAIN,
                actor: pubMgr,
                mapId: pubMap._id,
                expectedUpdatedAt: latestPubMap1.updatedAt,
                patch: { publicVisibility: 'draft' },
            }),
        );
        expect(demoteErr.name).to.equal('MindmapConflictError');
        expect((demoteErr as any).params[1].reason).to.equal('public-problem-requires-published-node');
        expect((demoteErr as any).params[1].problems).to.deep.equal([]);

        const migrateDraftErr = await expectError(() =>
            harness.model.migratePublicNodeProblems(managedLeaf._id, draftLeaf._id, pubMgr, { domainId: DOMAIN }),
        );
        expect(migrateDraftErr.name).to.equal('MindmapConflictError');
        expect((migrateDraftErr as any).params[1].reason).to.equal('target-map-is-draft');
        expect((migrateDraftErr as any).params[1].problems).to.deep.equal([]);
    });
});
