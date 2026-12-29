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
    PRIV_EDIT_SYSTEM,
    PRIV_MANAGE_PUBLIC_MINDMAP,
} from './_test-harness';

const harness = createMindmapHarness();
const DOMAIN = 'system';

const PERM_VIEW = 1n << 0n;
const PRIV_VIEW_ALL_DOMAIN = 1 << 11;

const admin = makeActor({ id: 1, privs: [PRIV_EDIT_SYSTEM] });
const pubMgr = makeActor({ id: 2, privs: [PRIV_MANAGE_PUBLIC_MINDMAP] });
const teacherA = makeActor({
    id: 10,
    perms: [PERM_VIEW, PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const teacherB = makeActor({
    id: 11,
    perms: [PERM_VIEW, PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE],
});
const courseAdmin = makeActor({
    id: 12,
    perms: [PERM_VIEW, PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_EDIT_COURSE],
});
const student = makeActor({ id: 42, perms: [PERM_VIEW, PERM_VIEW_PROBLEM] });
const guest = makeActor({ id: 0, perms: [], aclLoaded: false });

beforeEach(() => {
    harness.reset();
    harness.virtualAccounts.set(1001, {
        uid: 1001,
        uname: 'ACM 集训队',
        bio: '算法公开归属',
        active: true,
        revision: 1,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        disabledAt: null,
    });
});

describe('mindmap HTTP route consolidation and security boundaries', () => {
    it('GET /mindmap is strictly read-only, shows only publicVisibility:public maps, supports ?virtualOwnerUid=, and redacts tags when browse denied', async () => {
        const { map: pubA, root: pubARoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '算法知识图谱',
            publicVisibility: 'public',
            ownerUid: 1001,
        });
        await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubA._id,
            expectedMapUpdatedAt: pubA.updatedAt,
            parentId: pubARoot._id,
            expectedParentUpdatedAt: pubARoot.updatedAt,
            topic: '搜索',
            tags: ['DFS'],
        });
        const { map: pubPlatform } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '平台导图',
            publicVisibility: 'public',
            ownerUid: null,
        });
        const { map: teachersOnly } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '仅教师可见',
            publicVisibility: 'teachers_only',
        });
        const { map: draft } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '草稿',
            publicVisibility: 'draft',
        });
        await harness.model.createTeacherMindmap({ domainId: DOMAIN, actor: teacherA, title: '私人教学导图' });

        // Guest browse: ONLY public maps visible; tags redacted when browse not allowed
        harness.setBrowseAllowed(false);
        const guestRes = await harness.dispatchHttp({
            route: 'mindmap_main',
            user: guest,
            json: false,
        });
        expect(guestRes.status).to.equal(200);
        expect(guestRes.template).to.equal('mindmap_main.html');
        expect(guestRes.body.maps.map((m: any) => m._id)).to.deep.equal([pubA._id.toHexString(), pubPlatform._id.toHexString()]);
        expect(guestRes.body.activeMap._id).to.equal(pubA._id.toHexString());
        expect(guestRes.body.nodes.find((n: any) => n.topic === '搜索').tags).to.deep.equal([]);
        expect(guestRes.body.virtualAccountOptions).to.have.lengthOf(1);
        expect(guestRes.body.virtualAccountOptions[0].uid).to.equal(1001);
        expect(Object.hasOwn(guestRes.body.activeMap, 'canEdit')).to.equal(false);

        // Even admin on GET /mindmap sees strictly public maps (no draft, no teachers_only, no teacher maps)
        harness.setBrowseAllowed(true);
        const adminRes = await harness.dispatchHttp({ route: 'mindmap_main', user: admin, json: false });
        expect(adminRes.body.maps.map((m: any) => m._id)).to.deep.equal([pubA._id.toHexString(), pubPlatform._id.toHexString()]);
        expect(adminRes.body.nodes.find((n: any) => n.topic === '搜索').tags).to.deep.equal(['DFS']);

        // ?virtualOwnerUid=1001 filters cleanly
        const filtered = await harness.dispatchHttp({
            route: 'mindmap_main',
            user: student,
            query: { virtualOwnerUid: '1001' },
            json: false,
        });
        expect(filtered.status).to.equal(200);
        expect(filtered.body.maps.map((m: any) => m._id)).to.deep.equal([pubA._id.toHexString()]);

        // Direct request for teachers_only or draft map on /mindmap returns 404
        const hiddenDirect = await harness.dispatchHttp({
            route: 'mindmap_main',
            user: teacherA,
            query: { map: teachersOnly._id.toHexString() },
            json: false,
        });
        expect(hiddenDirect.status).to.equal(404);
        const draftDirect = await harness.dispatchHttp({
            route: 'mindmap_main',
            user: admin,
            query: { map: draft._id.toHexString() },
            json: false,
        });
        expect(draftDirect.status).to.equal(404);
    });

    it('GET /api/mindmap/problems filters public maps to non-hidden problems and teacher maps by caller ACL', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '公共导图',
            publicVisibility: 'public',
        });
        const pubNode = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '排序',
            tags: ['排序'],
        });
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 1, pid: 'P1', title: '公开排序题', hidden: false, owner: 1, knowledgeNodeIds: [pubNode._id] },
            { domainId: DOMAIN, docType: 10, docId: 2, pid: 'P2', title: '隐藏排序题', hidden: true, owner: 10, knowledgeNodeIds: [pubNode._id] },
        );

        const pubRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: student,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubNode._id.toHexString() },
        });
        expect(pubRes.status).to.equal(200);
        expect(pubRes.body.problems.map((p: any) => p.docId)).to.deep.equal([1]);

        // Teacher map: owner with includeStatus=true sees editor status; unrelated teacher gets 404
        const { map: tMap, root: tRoot } = await harness.model.createTeacherMindmap({ domainId: DOMAIN, actor: teacherA, title: 'A图' });
        const tNode = await harness.model.createTeacherNode({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: tMap._id,
            expectedMapUpdatedAt: tMap.updatedAt,
            parentId: tRoot._id,
            expectedParentUpdatedAt: tRoot.updatedAt,
            topic: 'A节',
            problemDocIds: [1, 2],
        });
        const ownerRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: teacherA,
            query: { mapId: tMap._id.toHexString(), nodeId: tNode._id.toHexString(), includeStatus: 'true' },
        });
        expect(ownerRes.status).to.equal(200);
        expect(ownerRes.body.problems.map((p: any) => ({ docId: p.docId, status: p.status }))).to.deep.equal([
            { docId: 1, status: 'ok' },
            { docId: 2, status: 'ok' },
        ]);

        const strangerRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: teacherB,
            query: { mapId: tMap._id.toHexString(), nodeId: tNode._id.toHexString() },
        });
        expect(strangerRes.status).to.equal(404);

        // ProblemsApi no longer sets noCheckPermView=true, rejects users lacking PERM_VIEW or PERM_VIEW_PROBLEM, and filters _aclFencedPids
        const ProblemsHandler = harness.routes.get('mindmap_api_problems')!.Handler;
        expect(ProblemsHandler.prototype.noCheckPermView).to.not.equal(true);
        const guestDenied = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: guest,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubNode._id.toHexString() },
        });
        expect(guestDenied.status).to.equal(403);

        const examLockedStudent = makeActor({ id: 45, perms: [PERM_VIEW] });
        const examLockedDenied = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: examLockedStudent,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubNode._id.toHexString() },
        });
        expect(examLockedDenied.status).to.equal(403);

        const crossDomainViewer = makeActor({ id: 46, privs: [PRIV_VIEW_ALL_DOMAIN], perms: [PERM_VIEW_PROBLEM] });
        const crossDomainOk = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: crossDomainViewer,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubNode._id.toHexString() },
        });
        expect(crossDomainOk.status).to.equal(200);
        expect(crossDomainOk.body.problems.map((p: any) => p.docId)).to.deep.equal([1]);

        const fencedStudent = makeActor({ id: 47, perms: [PERM_VIEW, PERM_VIEW_PROBLEM], fencedPids: [1] });
        const fencedRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: fencedStudent,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubNode._id.toHexString() },
        });
        expect(fencedRes.status).to.equal(200);
        expect(fencedRes.body.problems).to.deep.equal([]);

        // Uniform 404 message for missing mapId, draft/teachers_only mapId, and unauthorized teacher mapId (no mapId existence oracle)
        const { map: draftMap } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '秘密草稿图',
            publicVisibility: 'draft',
        });
        const probeNodeId = new ObjectId().toHexString();
        const missingMapRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: student,
            query: { mapId: new ObjectId().toHexString(), nodeId: probeNodeId },
        });
        const draftMapRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: student,
            query: { mapId: draftMap._id.toHexString(), nodeId: probeNodeId },
        });
        const otherTeacherMapRes = await harness.dispatchHttp({
            route: 'mindmap_api_problems',
            user: student,
            query: { mapId: tMap._id.toHexString(), nodeId: probeNodeId },
        });
        expect(missingMapRes.status).to.equal(404);
        expect(draftMapRes.status).to.equal(404);
        expect(otherTeacherMapRes.status).to.equal(404);
        expect(draftMapRes.body.error).to.deep.equal(missingMapRes.body.error);
        expect(otherTeacherMapRes.body.error).to.deep.equal(missingMapRes.body.error);
    });

    it('authorizes /admin/mindmap* for PRIV_MANAGE_PUBLIC_MINDMAP and PRIV_EDIT_SYSTEM while blocking ordinary teachers', async () => {
        const denied = await harness.dispatchHttp({ route: 'admin_mindmap', user: teacherA, json: false });
        expect(denied.status).to.equal(403);

        // pubMgr creates a public map via POST /admin/mindmap/maps
        const createRes = await harness.dispatchHttp({
            route: 'admin_mindmap_maps',
            method: 'POST',
            user: pubMgr,
            body: {
                operation: 'create',
                payload: JSON.stringify({ title: '操作系统', publicVisibility: 'public', ownerUid: 1001 }),
            },
        });
        expect(createRes.status).to.equal(200);
        expect(createRes.body.ok).to.equal(true);
        expect(createRes.body.activeMap.title).to.equal('操作系统');
        expect(createRes.body.activeMap.ownerUid).to.equal(1001);

        const mapId = createRes.body.activeMap._id;
        const rootNode = createRes.body.nodes[0];

        // pubMgr creates two nodes, attaches a problem, then migrates it
        const node1Res = await harness.dispatchHttp({
            route: 'admin_mindmap_nodes',
            method: 'POST',
            user: pubMgr,
            body: {
                operation: 'create',
                payload: JSON.stringify({
                    mapId,
                    expectedMapUpdatedAt: createRes.body.activeMap.updatedAt,
                    parentId: rootNode._id,
                    expectedParentUpdatedAt: rootNode.updatedAt,
                    topic: '进程',
                    tags: ['进程'],
                }),
            },
        });
        expect(node1Res.status).to.equal(200);
        const procNode = node1Res.body.nodes.find((n: any) => n.topic === '进程');
        const rootAfter1 = node1Res.body.nodes.find((n: any) => n._id === rootNode._id);

        const node2Res = await harness.dispatchHttp({
            route: 'admin_mindmap_nodes',
            method: 'POST',
            user: admin,
            body: {
                operation: 'create',
                payload: JSON.stringify({
                    mapId,
                    expectedMapUpdatedAt: node1Res.body.activeMap.updatedAt,
                    parentId: rootNode._id,
                    expectedParentUpdatedAt: rootAfter1.updatedAt,
                    topic: '线程',
                    tags: ['线程'],
                }),
            },
        });
        expect(node2Res.status).to.equal(200);
        const threadNode = node2Res.body.nodes.find((n: any) => n.topic === '线程');

        harness.documents.push({ domainId: DOMAIN, docType: 10, docId: 50, pid: 'P50', title: '进程题', hidden: false, tag: [], knowledgeNodeIds: [] });

        const attachRes = await harness.dispatchHttp({
            route: 'admin_mindmap_node_problems_mutate',
            method: 'POST',
            user: pubMgr,
            body: { operation: 'attach', payload: JSON.stringify({ nodeId: procNode._id, docId: 50 }) },
        });
        expect(attachRes.status).to.equal(200);
        expect(attachRes.body.tag).to.deep.equal(['进程']);

        const migrateRes = await harness.dispatchHttp({
            route: 'admin_mindmap_migrate_node_problems',
            method: 'POST',
            user: pubMgr,
            body: { payload: JSON.stringify({ fromNodeId: procNode._id, toNodeId: threadNode._id }) },
        });
        expect(migrateRes.status).to.equal(200);
        expect(migrateRes.body.migratedCount).to.equal(1);
    });

    it('provides full /teach/mindmaps, /teach/mindmaps/:mapId/edit, /api/mindmap/teacher/* workflow and read-only course-manager clone access', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '图论专题',
            publicVisibility: 'public',
        });
        const pubChild = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '最短路',
            tags: ['最短路'],
        });
        harness.documents.push({ domainId: DOMAIN, docType: 10, docId: 88, pid: 'P88', title: 'Dijkstra', hidden: false, owner: 1, knowledgeNodeIds: [pubChild._id] });

        // Teacher A forks public map via POST /api/mindmap/teacher/maps
        const forkRes = await harness.dispatchHttp({
            route: 'teacher_mindmap_maps',
            method: 'POST',
            user: teacherA,
            body: { operation: 'fork', payload: JSON.stringify({ publicMapId: pubMap._id.toHexString() }) },
        });
        expect(forkRes.status).to.equal(200);
        expect(forkRes.body.canEdit).to.equal(true);
        const tMapId = forkRes.body.map._id;
        const tChild = forkRes.body.nodes.find((n: any) => n.topic === '最短路');
        expect(tChild.problemDocIds).to.deep.equal([88]);

        // GET /teach/mindmaps lists A's map and published public templates
        const listRes = await harness.dispatchHttp({ route: 'teach_mindmaps', user: teacherA, json: false });
        expect(listRes.status).to.equal(200);
        expect(listRes.body.myMaps.map((m: any) => m._id)).to.deep.equal([tMapId]);
        expect(listRes.body.publicMaps.map((m: any) => m._id)).to.deep.equal([pubMap._id.toHexString()]);

        // Bind tMapId to a course maintained by teacherB -> teacherB and courseAdmin get read-only edit page with canClone: true!
        harness.documents.push({
            domainId: DOMAIN,
            docType: 40,
            kind: 'course',
            docId: new ObjectId(),
            title: '算法课',
            owner: 10,
            maintainer: [11],
            mindmapId: new ObjectId(tMapId),
        });
        const maintainerPage = await harness.dispatchHttp({
            route: 'teach_mindmap_edit',
            user: teacherB,
            params: { mapId: tMapId },
            json: false,
        });
        expect(maintainerPage.status).to.equal(200);
        expect(maintainerPage.body.canEdit).to.equal(false);
        expect(maintainerPage.body.canClone).to.equal(true);

        const courseAdminPage = await harness.dispatchHttp({
            route: 'teach_mindmap_edit',
            user: courseAdmin,
            params: { mapId: tMapId },
            json: false,
        });
        expect(courseAdminPage.status).to.equal(200);
        expect(courseAdminPage.body.canEdit).to.equal(false);
        expect(courseAdminPage.body.canClone).to.equal(true);

        // Maintainer cannot mutate teacherA's nodes -> 403
        const mutateDenied = await harness.dispatchHttp({
            route: 'teacher_mindmap_nodes',
            method: 'POST',
            user: teacherB,
            body: {
                operation: 'update',
                payload: JSON.stringify({
                    mapId: tMapId,
                    expectedMapUpdatedAt: forkRes.body.map.updatedAt,
                    id: tChild._id,
                    expectedUpdatedAt: tChild.updatedAt,
                    fields: { topic: '越权修改' },
                }),
            },
        });
        expect(mutateDenied.status).to.equal(403);

        // Teacher A adds, reorders, removes, and cleans invalid node problems via POST /api/mindmap/teacher/node-problems
        harness.documents.push({ domainId: DOMAIN, docType: 10, docId: 89, pid: 'P89', title: 'Bellman-Ford', hidden: true, owner: 10 });
        const addProbRes = await harness.dispatchHttp({
            route: 'teacher_mindmap_node_problems',
            method: 'POST',
            user: teacherA,
            body: {
                operation: 'add',
                payload: JSON.stringify({
                    mapId: tMapId,
                    expectedMapUpdatedAt: forkRes.body.map.updatedAt,
                    nodeId: tChild._id,
                    expectedUpdatedAt: tChild.updatedAt,
                    problemDocIds: [89],
                }),
            },
        });
        expect(addProbRes.status).to.equal(200);
        expect(addProbRes.body.node.problemDocIds).to.deep.equal([88, 89]);

        const reorderProbRes = await harness.dispatchHttp({
            route: 'teacher_mindmap_node_problems',
            method: 'POST',
            user: teacherA,
            body: {
                operation: 'reorder',
                payload: JSON.stringify({
                    mapId: tMapId,
                    expectedMapUpdatedAt: addProbRes.body.map.updatedAt,
                    nodeId: tChild._id,
                    expectedUpdatedAt: addProbRes.body.node.updatedAt,
                    problemDocIds: [89, 88],
                }),
            },
        });
        expect(reorderProbRes.status).to.equal(200);
        expect(reorderProbRes.body.node.problemDocIds).to.deep.equal([89, 88]);

        // Upstream diff GET + POST on owner's map
        const diffPreview = await harness.dispatchHttp({
            route: 'teacher_mindmap_upstream_diff',
            method: 'GET',
            user: teacherA,
            params: { mapId: tMapId },
        });
        expect(diffPreview.status).to.equal(200);
        expect(diffPreview.body.hasUpstream).to.equal(true);

        const diffApply = await harness.dispatchHttp({
            route: 'teacher_mindmap_upstream_diff',
            method: 'POST',
            user: teacherA,
            params: { mapId: tMapId },
            body: {
                payload: JSON.stringify({
                    expectedUpdatedAt: diffPreview.body.teacherMapUpdatedAt,
                    addPublicNodeIds: [],
                    addProblemsByNodeId: {},
                }),
            },
        });
        expect(diffApply.status).to.equal(200);
        expect(diffApply.body.ok).to.equal(true);
    });

    it('returns HTTP 410 Gone on retired legacy shared-subtree edit routes', async () => {
        const fakeId = new ObjectId().toHexString();
        for (const [route, method] of [
            ['mindmap_course_edit_gone', 'GET'],
            ['mindmap_course_nodes_gone', 'POST'],
            ['mindmap_course_attribution_gone', 'POST'],
            ['admin_mindmap_course_nodes_gone', 'POST'],
        ] as const) {
            const res = await harness.dispatchHttp({
                route,
                method,
                user: admin,
                params: { nodeId: fakeId },
            });
            expect(res.status, `${method} ${route}`).to.equal(410);
            expect(String(res.body.error)).to.include('已下线');
        }
    });

    it('redacts unauthorized problemDocIds, unrelated boundCourses, and unreadable draft upstream summary on read-only /teach/mindmaps/:mapId/edit', async () => {
        const { map: pubMap, root: pubRoot } = await harness.model.createPublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            title: '即将退回草稿的上游图',
            publicVisibility: 'public',
        });
        const pubChild = await harness.model.createPublicNode({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedMapUpdatedAt: pubMap.updatedAt,
            parentId: pubRoot._id,
            expectedParentUpdatedAt: pubRoot.updatedAt,
            topic: '图论',
            tags: ['图论'],
        });
        harness.documents.push(
            { domainId: DOMAIN, docType: 10, docId: 301, pid: 'P301', title: '公开题', hidden: false, owner: 1 },
            { domainId: DOMAIN, docType: 10, docId: 302, pid: 'P302', title: 'A老师未共享私题', hidden: true, owner: 10 },
        );

        const forked = await harness.forkSync.forkPublicMindmapForTeacher({
            domainId: DOMAIN,
            actor: teacherA,
            publicMapId: pubMap._id,
        });
        const localChild = forked.nodes.find((n) => n.sourcePublicNodeId?.equals(pubChild._id))!;
        await harness.model.setTeacherNodeProblems({
            domainId: DOMAIN,
            actor: teacherA,
            mapId: forked.map._id,
            expectedMapUpdatedAt: forked.map.updatedAt,
            nodeId: localChild._id,
            expectedUpdatedAt: localChild.updatedAt,
            problemDocIds: [301, 302],
        });

        // Demote upstream pubMap back to draft (no protected problems mounted on pubMap)
        const freshPubMap = (await harness.model.getPublicMindmap(pubMap._id))!;
        await harness.model.updatePublicMindmap({
            domainId: DOMAIN,
            actor: pubMgr,
            mapId: pubMap._id,
            expectedUpdatedAt: freshPubMap.updatedAt,
            patch: { publicVisibility: 'draft' },
        });

        // Bind forked map to BOTH course 1 (maintained by teacherB) AND course 2 (teacherA's private course)
        const course1Id = new ObjectId();
        const course2Id = new ObjectId();
        harness.documents.push(
            { domainId: DOMAIN, docType: 40, kind: 'course', docId: course1Id, title: '协管课程1', owner: 10, maintainer: [11], mindmapId: forked.map._id },
            { domainId: DOMAIN, docType: 40, kind: 'course', docId: course2Id, title: 'A私人课程2', owner: 10, maintainer: [], mindmapId: forked.map._id },
        );

        // Read-only co-manager teacherB sees ONLY visible problemDocIds ([301]), ONLY managed course1, and NO draft sourcePublicMapSummary
        const coMgrRes = await harness.dispatchHttp({
            route: 'teach_mindmap_edit',
            user: teacherB,
            params: { mapId: forked.map._id.toHexString() },
            json: false,
        });
        expect(coMgrRes.status).to.equal(200);
        expect(coMgrRes.body.canEdit).to.equal(false);
        expect(coMgrRes.body.boundCourses).to.deep.equal([{ tid: course1Id.toHexString(), title: '协管课程1' }]);
        expect(coMgrRes.body.sourcePublicMapSummary).to.equal(undefined);
        const coMgrChild = coMgrRes.body.nodes.find((n: any) => n._id === localChild._id.toHexString());
        expect(coMgrChild.problemDocIds).to.deep.equal([301]);

        // System admin read-only audit sees full boundCourses, full problemDocIds, and draft sourcePublicMapSummary
        const adminRes = await harness.dispatchHttp({
            route: 'teach_mindmap_edit',
            user: admin,
            params: { mapId: forked.map._id.toHexString() },
            json: false,
        });
        expect(adminRes.status).to.equal(200);
        expect(adminRes.body.boundCourses).to.have.lengthOf(2);
        expect(adminRes.body.sourcePublicMapSummary?.publicVisibility).to.equal('draft');
        const adminChild = adminRes.body.nodes.find((n: any) => n._id === localChild._id.toHexString());
        expect(adminChild.problemDocIds).to.deep.equal([301, 302]);

        // HTTP regression: non-superadmin PRIV_MANAGE_PUBLIC_MINDMAP admin search & node-problems hide unshared private problem 302
        harness.documents.find((d) => d.docId === 301).knowledgeNodeIds = [pubChild._id];
        harness.documents.find((d) => d.docId === 302).knowledgeNodeIds = [pubChild._id];
        const pubMgrSearchRes = await harness.dispatchHttp({
            route: 'admin_mindmap_problem_search',
            user: pubMgr,
            query: { q: '题' },
        });
        expect(pubMgrSearchRes.status).to.equal(200);
        expect(pubMgrSearchRes.body.problems.map((p: any) => p.docId)).to.deep.equal([301]);

        const pubMgrNodeProbsRes = await harness.dispatchHttp({
            route: 'admin_mindmap_node_problems',
            user: pubMgr,
            query: { mapId: pubMap._id.toHexString(), nodeId: pubChild._id.toHexString() },
        });
        expect(pubMgrNodeProbsRes.status).to.equal(200);
        expect(pubMgrNodeProbsRes.body.problems.map((p: any) => p.docId)).to.deep.equal([301]);

        // HTTP regression: student probing POST /api/mindmap/teacher/node-problems with 499 IDs gets 403, never 400
        const sideChannelRes = await harness.dispatchHttp({
            route: 'teacher_mindmap_node_problems',
            method: 'POST',
            user: student,
            body: {
                operation: 'add',
                payload: JSON.stringify({
                    mapId: forked.map._id.toHexString(),
                    expectedMapUpdatedAt: new Date().toISOString(),
                    nodeId: localChild._id.toHexString(),
                    expectedUpdatedAt: new Date().toISOString(),
                    problemDocIds: Array.from({ length: 499 }, (_, i) => 900001 + i),
                }),
            },
        });
        expect(sideChannelRes.status).to.equal(403);
    });
});
