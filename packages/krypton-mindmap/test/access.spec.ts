import { createRequire } from 'node:module';
import { expect } from 'chai';
import { describe, it } from 'node:test';

const Module = require('module');
const framework = require('../../../framework/framework');
const requireFromFramework = createRequire(require.resolve('../../../framework/framework/package.json'));
const { ObjectId } = requireFromFramework('mongodb');

const PRIV_EDIT_SYSTEM = 1;
const PRIV_MANAGE_PUBLIC_MINDMAP = 1 << 26;
const PERM_CREATE_PROBLEM = 1n << 4n;
const PERM_VIEW_PROBLEM_BANK = 1n << 74n;
const PERM_CREATE_COURSE = 1n << 78n;
const PERM_EDIT_COURSE = 1n << 79n;

const hydroojStub = {
    ...framework,
    PRIV: { PRIV_EDIT_SYSTEM, PRIV_MANAGE_PUBLIC_MINDMAP },
    PERM: { PERM_CREATE_PROBLEM, PERM_VIEW_PROBLEM_BANK, PERM_CREATE_COURSE, PERM_EDIT_COURSE },
    ObjectId,
};

const accessPath = require.resolve('../src/access.ts');
const errorPath = require.resolve('../src/error.ts');
const originalLoad = Module._load;
let access!: typeof import('../src/access');
try {
    delete require.cache[accessPath];
    delete require.cache[errorPath];
    Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
        if (request === 'hydrooj' && parent?.filename?.includes('/packages/krypton-mindmap/')) return hydroojStub;
        return originalLoad.call(this, request, parent, isMain);
    };
    access = require(accessPath);
} finally {
    Module._load = originalLoad;
}

function makeActor(id: number, privs: number[] = [], perms: bigint[] = []) {
    return {
        _id: id,
        hasPriv: (...req: number[]) => req.every((p) => privs.includes(p)),
        hasPerm: (...req: bigint[]) => req.every((p) => perms.includes(p)),
    };
}

const now = new Date('2026-12-29T00:00:00.000Z');
const publicMap = { _id: new ObjectId(), kind: 'public' as const, title: '算法', rootNodeId: new ObjectId(), layoutDirection: 'RIGHT' as const, order: 10, publicVisibility: 'public' as const, ownerUid: null, createdAt: now, updatedAt: now };
const teachersOnlyMap = { ...publicMap, _id: new ObjectId(), publicVisibility: 'teachers_only' as const };
const draftMap = { ...publicMap, _id: new ObjectId(), publicVisibility: 'draft' as const };
const teacherMap = {
    _id: new ObjectId(),
    kind: 'teacher' as const,
    domainId: 'system',
    ownerUid: 10,
    title: '张老师的图',
    rootNodeId: new ObjectId(),
    layoutDirection: 'RIGHT' as const,
    order: 0,
    sourcePublicMapId: publicMap._id,
    sourcePublicMapSyncedAt: now,
    createdAt: now,
    updatedAt: now,
};

describe('multi-map dual-track access matrix', () => {
    const admin = makeActor(1, [PRIV_EDIT_SYSTEM]);
    const pubMgr = makeActor(2, [PRIV_MANAGE_PUBLIC_MINDMAP]);
    const teacher = makeActor(10, [], [PERM_CREATE_COURSE]);
    const otherTeacher = makeActor(11, [], [PERM_VIEW_PROBLEM_BANK]);
    const courseAdmin = makeActor(12, [], [PERM_EDIT_COURSE]);
    const student = makeActor(42, [], []);
    const guest = makeActor(0, [], []);

    it('grants public mindmap management strictly to PRIV_EDIT_SYSTEM and PRIV_MANAGE_PUBLIC_MINDMAP', () => {
        expect(access.canManagePublicMindmaps(admin)).to.equal(true);
        expect(access.canManagePublicMindmaps(pubMgr)).to.equal(true);
        expect(access.canManagePublicMindmaps(teacher)).to.equal(false);
        expect(access.canManagePublicMindmaps(courseAdmin)).to.equal(false);
        expect(access.canManagePublicMindmaps(student)).to.equal(false);
        expect(access.canManagePublicMindmaps(null)).to.equal(false);
    });

    it('enforces 3-state public visibility matrix (draft / teachers_only / public)', () => {
        // public -> all including guest & null
        for (const actor of [admin, pubMgr, teacher, otherTeacher, student, guest, null]) {
            expect(access.canReadPublicMindmap(actor, publicMap)).to.equal(true);
        }
        // teachers_only -> pub managers + teachers with create/bank/course perm
        expect(access.canReadPublicMindmap(admin, teachersOnlyMap)).to.equal(true);
        expect(access.canReadPublicMindmap(pubMgr, teachersOnlyMap)).to.equal(true);
        expect(access.canReadPublicMindmap(teacher, teachersOnlyMap)).to.equal(true);
        expect(access.canReadPublicMindmap(otherTeacher, teachersOnlyMap)).to.equal(true);
        expect(access.canReadPublicMindmap(courseAdmin, teachersOnlyMap)).to.equal(true);
        expect(access.canReadPublicMindmap(student, teachersOnlyMap)).to.equal(false);
        expect(access.canReadPublicMindmap(guest, teachersOnlyMap)).to.equal(false);
        expect(access.canReadPublicMindmap(null, teachersOnlyMap)).to.equal(false);

        // draft -> pub managers only
        expect(access.canReadPublicMindmap(admin, draftMap)).to.equal(true);
        expect(access.canReadPublicMindmap(pubMgr, draftMap)).to.equal(true);
        expect(access.canReadPublicMindmap(teacher, draftMap)).to.equal(false);
        expect(access.canReadPublicMindmap(student, draftMap)).to.equal(false);

        // /mindmap public page strictly exposes public only
        expect(access.canBrowsePublicMindmapOnPublicPage(publicMap)).to.equal(true);
        expect(access.canBrowsePublicMindmapOnPublicPage(teachersOnlyMap)).to.equal(false);
        expect(access.canBrowsePublicMindmapOnPublicPage(draftMap)).to.equal(false);
        expect(access.canBrowsePublicMindmapOnPublicPage(teacherMap)).to.equal(false);
    });

    it('enforces teacher map write strictly to ownerUid in domain, while allowing read-only audit and bound course managers to read/clone', () => {
        // Edit: strictly ownerUid in same domain (even admin does not mutate personal teacher map)
        expect(access.canEditTeacherMindmap(teacher, teacherMap, 'system')).to.equal(true);
        expect(access.canEditTeacherMindmap(teacher, teacherMap, 'other-domain')).to.equal(false);
        expect(access.canEditTeacherMindmap(admin, teacherMap, 'system')).to.equal(false);
        expect(access.canEditTeacherMindmap(pubMgr, teacherMap, 'system')).to.equal(false);
        expect(access.canEditTeacherMindmap(otherTeacher, teacherMap, 'system')).to.equal(false);

        // Read: owner, admin audit, or course maintainer / PERM_EDIT_COURSE when boundToManagedCourse
        expect(access.canReadTeacherMindmap(teacher, teacherMap, 'system')).to.equal(true);
        expect(access.canReadTeacherMindmap(admin, teacherMap, 'system')).to.equal(true);
        expect(access.canReadTeacherMindmap(admin, teacherMap, 'other-domain')).to.equal(false);
        expect(access.canReadTeacherMindmap(otherTeacher, teacherMap, 'system')).to.equal(false);
        expect(access.canReadTeacherMindmap(otherTeacher, teacherMap, 'system', { boundToManagedCourse: true })).to.equal(true);
        expect(access.canReadTeacherMindmap(courseAdmin, teacherMap, 'system', { boundToManagedCourse: true })).to.equal(true);

        // Clone: owner or bound course manager or admin; unrelated stranger denied
        expect(access.canCloneTeacherMindmap(teacher, teacherMap, 'system')).to.equal(true);
        expect(access.canCloneTeacherMindmap(otherTeacher, teacherMap, 'system')).to.equal(false);
        expect(access.canCloneTeacherMindmap(otherTeacher, teacherMap, 'system', { boundToManagedCourse: true })).to.equal(true);
        expect(access.canCloneTeacherMindmap(student, teacherMap, 'system', { boundToManagedCourse: true })).to.equal(true);
        expect(access.canCloneTeacherMindmap(student, teacherMap, 'system')).to.equal(false);

        // CoW fork: published public maps only (never draft)
        expect(access.canForkPublicMindmap(teacher, publicMap)).to.equal(true);
        expect(access.canForkPublicMindmap(teacher, teachersOnlyMap)).to.equal(true);
        expect(access.canForkPublicMindmap(teacher, draftMap)).to.equal(false);
        expect(access.canForkPublicMindmap(admin, draftMap)).to.equal(false);
        expect(access.canForkPublicMindmap(student, publicMap)).to.equal(false);
    });

    it('gates course binding and chapter generation consistently across public and teacher maps', () => {
        expect(access.canBindMindmapToCourse(teacher, publicMap, 'system')).to.equal(true);
        expect(access.canBindMindmapToCourse(teacher, teachersOnlyMap, 'system')).to.equal(true);
        expect(access.canBindMindmapToCourse(teacher, draftMap, 'system')).to.equal(false);
        expect(access.canBindMindmapToCourse(teacher, teacherMap, 'system')).to.equal(true);
        expect(access.canBindMindmapToCourse(otherTeacher, teacherMap, 'system')).to.equal(false);
        expect(access.canBindMindmapToCourse(otherTeacher, teacherMap, 'system', { currentBoundMapId: teacherMap._id.toHexString() })).to.equal(true);

        expect(access.canGenerateCourseChaptersFromMindmap(otherTeacher, teacherMap, 'system', { isCourseManager: true })).to.equal(true);
        expect(access.canGenerateCourseChaptersFromMindmap(otherTeacher, teacherMap, 'system', { isCourseManager: false })).to.equal(false);
    });
});
