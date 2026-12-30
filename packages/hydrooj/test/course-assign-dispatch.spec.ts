import { createRequire } from 'node:module';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { param, Types, ValidationError } from '@hydrooj/framework';

const requireFromTest = createRequire(__filename);

/** The `@param` decorator rewrites the method to accept the raw args object. */
function invokeDecoratedPost(handler: { post: unknown }, args: Record<string, unknown>): Promise<unknown> {
    const post = handler.post as (payload: Record<string, unknown>) => Promise<unknown>;
    return post.call(handler, args);
}

describe('course assign HTTP dispatch', () => {
    const assignArgs = {
        domainId: 'system',
        tid: new ObjectId().toHexString(),
        operation: 'assign',
        expectedOwner: '7',
        owner: '42',
    };

    it('rejects assign-shaped POSTs when title is still a required post field', async () => {
        class RequiredTitlePost {
            @param('tid', Types.ObjectId, true)
            @param('title', Types.Title)
            @param('content', Types.Content)
            @param('chapters', Types.Content)
            async post(_domainId: string, _tid: ObjectId, title: string) {
                return title;
            }
        }
        const handler = new RequiredTitlePost();
        try {
            await invokeDecoratedPost(handler, assignArgs);
            throw new Error('expected ValidationError');
        } catch (error) {
            expect(error).to.be.instanceOf(ValidationError);
            expect((error as InstanceType<typeof ValidationError>).params[0]).to.equal('title');
        }
    });

    it('accepts assign-shaped POSTs when save fields are optional and post returns on operation', async () => {
        class OptionalTitlePost {
            args = assignArgs;
            request = { body: assignArgs };

            @param('tid', Types.ObjectId, true)
            @param('title', Types.Title, true)
            @param('content', Types.Content, true)
            @param('chapters', Types.Content, true)
            async post(_domainId: string, _tid: ObjectId, title?: string, content?: string, chapters?: string) {
                if (this.args?.operation || this.request.body?.operation) return 'skipped';
                if (title === undefined) throw new ValidationError('title');
                if (content === undefined) throw new ValidationError('content');
                if (chapters === undefined) throw new ValidationError('chapters');
                return title;
            }
        }
        const handler = new OptionalTitlePost();
        expect(await invokeDecoratedPost(handler, assignArgs)).to.equal('skipped');
    });

    it('rejects virtual UIDs in CourseEditHandler.postAssign and assignCourseOwnership for owner and maintainer', async () => {
        const courseTid = new ObjectId();
        const virtualUid = 8801;
        const realOwnerUid = 10;
        const courseDoc = { _id: courseTid, docId: courseTid, domainId: 'system', docType: 40, kind: 'course', owner: realOwnerUid, maintainer: [] };
        let updateCalls = 0;

        const savedCache = new Map<string, NodeModule | undefined>();
        const stubMod = (resolvedPath: string, exportsValue: unknown) => {
            if (!savedCache.has(resolvedPath)) savedCache.set(resolvedPath, requireFromTest.cache[resolvedPath]);
            requireFromTest.cache[resolvedPath] = { id: resolvedPath, filename: resolvedPath, loaded: true, exports: exportsValue } as NodeModule;
        };
        const fakeUsers = new Map<number, any>([
            [realOwnerUid, { _id: realOwnerUid, uname: 'teacher', isVirtual: false }],
            [virtualUid, { _id: virtualUid, uname: 'virtual-teacher', isVirtual: true }],
        ]);
        const prevHydro = (globalThis as any).Hydro;
        (globalThis as any).Hydro = {
            ...(prevHydro || {}),
            ui: { nodes: {}, ...(prevHydro?.ui || {}) },
            module: { ...(prevHydro?.module || {}) },
            model: {
                ...(prevHydro?.model || {}),
                virtualAccount: {
                    getVirtualAccountByUid: async (uid: number) => (uid === virtualUid ? { uid: virtualUid } : null),
                    getVirtualAccountsByUids: async (uids: number[]) =>
                        new Map(uids.filter((u) => u === virtualUid).map((u) => [u, { uid: u }])),
                },
            },
        };
        try {
            stubMod(requireFromTest.resolve('../src/service/db'), {
                __esModule: true,
                default: { collection: () => ({ findOne: async () => null, find: () => ({ toArray: async () => [] }) }) },
            });
            stubMod(requireFromTest.resolve('../src/service/bus'), {
                __esModule: true,
                default: { on: () => undefined, emit: () => undefined, parallel: async () => [] },
            });
            stubMod(requireFromTest.resolve('../src/service/server'), {
                __esModule: true,
                Handler: class {
                    domain = { _id: 'system' };
                    user: any = { _id: 2, hasPriv: () => true, hasPerm: () => true };
                    request: any = { body: {} };
                    response: any = { body: {} };
                    checkPriv() {}
                    checkPerm() {}
                },
                param: () => () => undefined,
                post: () => () => undefined,
                Types,
            });
            stubMod(requireFromTest.resolve('../src/service/student-directory'), {
                __esModule: true,
                studentDirectory: () => ({ searchBoundStudents: async () => [], findStudentsByUserIds: async () => ({}) }),
            });
            stubMod(requireFromTest.resolve('../src/model/document'), {
                __esModule: true,
                TYPE_TRAINING: 40,
                TYPE_CONTEST: 30,
                TYPE_PROBLEM: 10,
                coll: {
                    findOneAndUpdate: async () => {
                        updateCalls += 1;
                        return courseDoc;
                    },
                },
                get: async () => courseDoc,
                getMulti: () => ({ toArray: async () => [] }),
            });
            stubMod(requireFromTest.resolve('../src/model/oplog'), { __esModule: true, add: async () => undefined, log: async () => undefined });
            stubMod(requireFromTest.resolve('../src/model/teach-collaborator'), { __esModule: true });
            const trainingPath = requireFromTest.resolve('../src/model/training');
            delete requireFromTest.cache[trainingPath];
            const trainingMod = requireFromTest(trainingPath) as typeof import('../src/model/training');

            for (const payload of [
                { expectedOwner: realOwnerUid, owner: virtualUid, maintainer: [] },
                { expectedOwner: realOwnerUid, owner: realOwnerUid, maintainer: [virtualUid] },
            ]) {
                let err: Error | null = null;
                try {
                    await trainingMod.assignCourseOwnership('system', courseTid, payload);
                } catch (error) {
                    err = error as Error;
                }
                expect(err).to.be.instanceOf(ValidationError);
            }
            expect(updateCalls).to.equal(0);

            stubMod(requireFromTest.resolve('../src/model/user'), {
                __esModule: true,
                default: {
                    getList: async (_d: string, uids: number[]) => Object.fromEntries(uids.map((u) => [u, fakeUsers.get(u)])),
                },
            });
            stubMod(requireFromTest.resolve('../src/model/problem'), { __esModule: true, default: { assertProblemAclDomain: () => undefined } });
            stubMod(requireFromTest.resolve('../src/model/problem-access'), { __esModule: true, assertProblemBankSelection: async () => undefined });
            stubMod(requireFromTest.resolve('../src/model/contest'), { __esModule: true });
            stubMod(requireFromTest.resolve('../src/model/discussion'), { __esModule: true, getMulti: () => ({ toArray: async () => [] }) });
            stubMod(requireFromTest.resolve('../src/model/record'), { __esModule: true, default: {} });
            stubMod(requireFromTest.resolve('../src/model/storage'), { __esModule: true, default: {} });
            stubMod(requireFromTest.resolve('../src/model/system'), { __esModule: true, default: { get: () => '' } });
            stubMod(requireFromTest.resolve('../src/model/contextual-completion'), { __esModule: true, contextualCompletionService: {} });
            stubMod(requireFromTest.resolve('../src/model/course-portrait'), { __esModule: true, deleteCoursePortrait: async () => {}, isCoursePortraitPublished: async () => false });
            stubMod(requireFromTest.resolve('../src/model/course-video-progress'), { __esModule: true, deleteCourseVideoProgress: async () => {}, loadUserCourseProgress: async () => ({}) });
            stubMod(requireFromTest.resolve('../src/model/practice-integrity'), { __esModule: true, practiceIntegrityService: {} });
            stubMod(requireFromTest.resolve('../src/lib/course-access'), { __esModule: true, assertCourseAccessible: async () => {}, canManageCourse: () => true, courseAssignsUserGroups: () => false, courseUserGroupIds: () => [], isCourseHidden: () => false });
            stubMod(requireFromTest.resolve('../src/lib/teach-access'), { __esModule: true, canCreateTeachType: () => true, canManageTeachContainer: () => true });
            stubMod(requireFromTest.resolve('../src/lib/course-exam-roster'), { __esModule: true, courseExamRosterFact: async () => null, courseExamRosterFactsByUid: async () => new Map(), courseExamRosterMeta: async () => null });
            const coursePath = requireFromTest.resolve('../src/handler/course');
            delete requireFromTest.cache[coursePath];
            const routes: Record<string, any> = {};
            await (requireFromTest(coursePath) as typeof import('../src/handler/course')).apply({
                Route: (name: string, _p: string, cls: any) => {
                    routes[name] = cls;
                },
            } as any);
            const CourseEditHandlerCtor = routes.course_edit;
            for (const [nextOwner, nextMaintainers] of [
                [virtualUid, []],
                [realOwnerUid, [virtualUid]],
            ] as Array<[number, number[]]>) {
                const handler = new CourseEditHandlerCtor();
                handler.domain = { _id: 'system' };
                handler.user = { _id: 2, hasPriv: () => true, hasPerm: () => true };
                let err: Error | null = null;
                try {
                    await handler.postAssign('system', courseTid, realOwnerUid, nextOwner, nextMaintainers);
                } catch (error) {
                    err = error as Error;
                }
                expect(err).to.be.instanceOf(ValidationError);
            }
            expect(updateCalls).to.equal(0);
        } finally {
            for (const [p, cached] of savedCache.entries()) {
                if (cached) requireFromTest.cache[p] = cached;
                else delete requireFromTest.cache[p];
            }
            if (prevHydro === undefined) delete (globalThis as any).Hydro;
            else (globalThis as any).Hydro = prevHydro;
        }
    });
});
