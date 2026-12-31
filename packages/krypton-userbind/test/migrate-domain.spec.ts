import { expect } from 'chai';
import { describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { deriveEnrollmentYear } from '../src/student-number';

const Module = require('module');
const migratePath = require.resolve('../src/migrate-domain.ts');
const originalLoad = Module._load;

function memoryColl() {
    const docs: Array<Record<string, unknown>> = [];
    return {
        docs,
        async findOne(filter: Record<string, unknown>) {
            return docs.find((d) => Object.entries(filter).every(([k, v]) => String(d[k]) === String(v))) ?? null;
        },
        async insertOne(doc: Record<string, unknown>) {
            docs.push(doc);
            return { insertedId: doc._id };
        },
        async updateOne() {
            return { modifiedCount: 1 };
        },
        find() {
            return { toArray: async () => [...docs] };
        },
    };
}

const schoolsColl = memoryColl();
const userGroupsColl = memoryColl();
const studentsColl = memoryColl();
const bindTokensColl = memoryColl();
const stubModel: Record<string, unknown> = {};

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === migratePath && request === 'hydrooj') {
        return { ObjectId };
    }
    if (parent?.filename === migratePath && request === './db') {
        return { schoolsColl, userGroupsColl, studentsColl, bindTokensColl };
    }
    if (parent?.filename === migratePath && request === './model') {
        return { deriveEnrollmentYear, userBindModel: stubModel };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let migrateMod: typeof import('../src/migrate-domain.ts');
try {
    delete require.cache[migratePath];
    migrateMod = require(migratePath);
} finally {
    Module._load = originalLoad;
}

describe('krypton-userbind migrate-domain', () => {
    it('stamps origin: "local" when inserting imported user groups', async () => {
        const oldSchoolId = new ObjectId();
        const oldGroupId = new ObjectId();
        const oldStudentId = new ObjectId();

        const report = await migrateMod.importDomain(
            'target-domain',
            {
                version: 1,
                sourceDomainId: 'source-domain',
                exportedAt: new Date().toISOString(),
                schools: [
                    {
                        _id: oldSchoolId,
                        domainId: 'source-domain',
                        name: 'CAUC',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                userGroups: [
                    {
                        _id: oldGroupId,
                        domainId: 'source-domain',
                        schoolId: oldSchoolId,
                        name: '2025 CS Class 1',
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                students: [
                    {
                        _id: oldStudentId,
                        domainId: 'source-domain',
                        schoolId: oldSchoolId,
                        studentId: '202501001',
                        realName: 'Alice',
                        groupIds: [oldGroupId],
                        enrollmentYear: 2025,
                        createdAt: new Date(),
                        createdBy: 1,
                    },
                ],
                bindTokens: [],
            },
            'error',
        );

        expect(report.schoolsInserted).to.equal(1);
        expect(report.groupsInserted).to.equal(1);
        expect(report.studentsInserted).to.equal(1);
        expect(userGroupsColl.docs).to.have.lengthOf(1);
        expect(userGroupsColl.docs[0].origin).to.equal('local');
        expect(userGroupsColl.docs[0].domainId).to.equal('target-domain');
    });

    it('registers FLAG_HIDDEN on classsignin settings and deletes all 10 userbind.* collections + admin cache on domain/delete', async () => {
        const indexPath = require.resolve('../index.ts');
        const userCachePath = require.resolve('../src/user-cache.ts');
        const userMirrorWritesPath = require.resolve('../src/user-mirror-writes.ts');
        const bindingPath = require.resolve('../src/binding.ts');
        const modelPath = require.resolve('../src/model.ts');
        const studentWritesPath = require.resolve('../src/student-writes.ts');
        const dbPath = require.resolve('../src/db.ts');
        const originalIndexLoad = Module._load;

        const matchVal = (a: unknown, b: unknown): boolean => {
            if (a === b) return true;
            if (a == null && b == null) return true;
            if (a == null || b == null) return false;
            if (typeof (a as { equals?: unknown }).equals === 'function') {
                return Boolean((a as { equals: (other: unknown) => boolean }).equals(b));
            }
            if (typeof (b as { equals?: unknown }).equals === 'function') {
                return Boolean((b as { equals: (other: unknown) => boolean }).equals(a));
            }
            return false;
        };
        const matches = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
            for (const [key, cond] of Object.entries(filter || {})) {
                if (key === '$or') {
                    if (!(cond as Array<Record<string, unknown>>).some((sub) => matches(doc, sub))) return false;
                    continue;
                }
                const val = doc[key];
                if (cond && typeof cond === 'object' && !Array.isArray(cond) && typeof (cond as { equals?: unknown }).equals !== 'function') {
                    const op = cond as Record<string, unknown>;
                    if ('$in' in op && !((op.$in as unknown[]) || []).some((item) => Array.isArray(val) ? val.some((v) => matchVal(v, item)) : matchVal(val, item))) {
                        return false;
                    }
                    if ('$ne' in op && matchVal(val, op.$ne)) return false;
                    continue;
                }
                if (Array.isArray(val) && !Array.isArray(cond)) {
                    if (!val.some((item) => matchVal(item, cond))) return false;
                    continue;
                }
                if (!matchVal(val, cond)) return false;
            }
            return true;
        };
        const applyUpdate = (doc: Record<string, unknown>, update: Record<string, unknown>) => {
            if (update.$set && typeof update.$set === 'object') Object.assign(doc, update.$set);
            if (update.$unset && typeof update.$unset === 'object') {
                for (const key of Object.keys(update.$unset as object)) delete doc[key];
            }
            if (update.$pull && typeof update.$pull === 'object') {
                for (const [key, raw] of Object.entries(update.$pull as Record<string, unknown>)) {
                    if (!Array.isArray(doc[key])) continue;
                    const deny = raw && typeof raw === 'object' && '$in' in (raw as object)
                        ? ((raw as { $in: unknown[] }).$in ?? [])
                        : [raw];
                    doc[key] = (doc[key] as unknown[]).filter((item) => !deny.some((v) => matchVal(item, v)));
                }
            }
            if (update.$addToSet && typeof update.$addToSet === 'object') {
                for (const [key, raw] of Object.entries(update.$addToSet as Record<string, unknown>)) {
                    const vals = raw && typeof raw === 'object' && '$each' in (raw as object) ? ((raw as { $each: unknown[] }).$each ?? []) : [raw];
                    if (!Array.isArray(doc[key])) doc[key] = doc[key] == null ? [] : [doc[key]];
                    const arr = doc[key] as unknown[];
                    for (const v of vals) if (!arr.some((item) => matchVal(item, v))) arr.push(v);
                }
            }
        };

        const makeDeleteColl = (name: string, initialDocs?: Array<Record<string, unknown>>) => {
            const docs: Array<Record<string, unknown>> = initialDocs ?? [
                { _id: `${name}-1`, domainId: 'doomed' },
                { _id: `${name}-2`, domainId: 'survivor' },
            ];
            return {
                docs,
                find(filter: Record<string, unknown> = {}) {
                    const matched = docs.filter((d) => matches(d, filter));
                    const cursor = {
                        sort: () => cursor,
                        limit: () => cursor,
                        project: () => cursor,
                        toArray: async () => matched.map((d) => ({ ...d })),
                    };
                    return cursor;
                },
                async findOne(filter: Record<string, unknown> = {}) {
                    const found = docs.find((d) => matches(d, filter));
                    return found ? { ...found } : null;
                },
                async insertOne(doc: Record<string, unknown>) {
                    docs.push({ ...doc });
                    return { insertedId: doc._id };
                },
                async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>) {
                    const doc = docs.find((d) => matches(d, filter));
                    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
                    applyUpdate(doc, update);
                    return { matchedCount: 1, modifiedCount: 1 };
                },
                async updateMany(filter: Record<string, unknown>, update: Record<string, unknown>) {
                    let matchedCount = 0;
                    for (const doc of docs) {
                        if (!matches(doc, filter)) continue;
                        matchedCount += 1;
                        applyUpdate(doc, update);
                    }
                    return { matchedCount, modifiedCount: matchedCount };
                },
                async deleteMany(filter: Record<string, unknown>) {
                    const before = docs.length;
                    for (let i = docs.length - 1; i >= 0; i -= 1) {
                        if (matches(docs[i], filter)) docs.splice(i, 1);
                    }
                    return { deletedCount: before - docs.length };
                },
            };
        };

        const usersColl = makeDeleteColl('users', []);
        const deletedUserCaches: unknown[] = [];

        const tenColls = {
            schoolsColl: makeDeleteColl('userbind.schools'),
            userGroupsColl: makeDeleteColl('userbind.user_groups'),
            studentsColl: makeDeleteColl('userbind.students'),
            bindTokensColl: makeDeleteColl('userbind.bind_tokens'),
            bindingRequestsColl: makeDeleteColl('userbind.binding_requests'),
            classSigninSchoolMappingsColl: makeDeleteColl('userbind.classsignin_school_mappings'),
            classSigninSyncStateColl: makeDeleteColl('userbind.classsignin_sync_state'),
            classSigninMirrorsColl: makeDeleteColl('userbind.classsignin_mirrors'),
            classSigninConflictsColl: makeDeleteColl('userbind.classsignin_conflicts'),
            classSigninPushTombstonesColl: makeDeleteColl('userbind.classsignin_push_tombstones'),
        };

        const registeredSettings: Array<{ key: string; flag: number }> = [];
        const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
        let clearedCache = 0;

        const prevHydro = (globalThis as any).Hydro;
        (globalThis as any).Hydro = {
            model: {
                system: {
                    cache: {} as Record<string, unknown>,
                    get(key: string) {
                        return this.cache[key];
                    },
                },
            },
        };

        const { localizedErrorText, NotFoundError, ValidationError } = require('@hydrooj/framework');
        const hydroojStub = {
            Context: class {},
            registerStudentDirectory: () => undefined,
            db: { collection: () => makeDeleteColl('unused', []) },
            ObjectId,
            ValidationError,
            NotFoundError,
            SystemError: Error,
            localizedErrorText,
            MessageModel: { FLAG_UNREAD: 1, FLAG_I18N: 16, send: async () => undefined },
            UserModel: {
                coll: usersColl,
                _deleteUserCache: (target: unknown) => {
                    deletedUserCaches.push(target);
                    return true;
                },
            },
            SettingModel: {
                FLAG_HIDDEN: 1,
                FLAG_DISABLED: 2,
                FLAG_SECRET: 4,
                Setting: (
                    _family: string,
                    key: string,
                    _value: unknown,
                    _type: unknown,
                    _name: string,
                    _desc: string,
                    flag = 0,
                ) => ({ key, flag }),
            },
        };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === 'hydrooj/src/model/record') return { default: { coll: makeDeleteColl('record', []) }, coll: makeDeleteColl('record', []) };
            if (parent?.filename === indexPath) {
                if (request === './src/db') return tenColls;
                if (request === './src/binding-notification') {
                    return {
                        clearAdminRecipientsCache: () => {
                            clearedCache += 1;
                        },
                        sweepPendingBindingNotifications: async () => 0,
                    };
                }
                if (request === './src/handler') return { applyHandlers: () => undefined };
                if (request === './src/teacher-admin') return { applyTeacherAdminHandlers: () => undefined };
                if (request === './src/teacher-handler') return { applyTeacherGroupHandlers: () => undefined };
                if (request === './src/legacy-redirects') return { applyLegacyRedirects: () => undefined };
                if (request === './src/model') return { ensureIndexes: async () => undefined, userBindModel: {} };
                if (request === './src/migration') return { migrationScripts: [] };
                if (request === './src/classsignin/admin-handler') return { applyClassSigninAdminHandlers: () => undefined };
                if (request === './src/classsignin/scheduler') return { startClassSigninScheduler: () => undefined };
                if (request === './src/classsignin/store') {
                    return {
                        CLASSSIGNIN_DEFAULT_CONFIG: {
                            mode: 'disabled',
                            pushEnabled: false,
                            baseUrl: '',
                            pullToken: '',
                            pushToken: '',
                            sourceInstanceId: '',
                            epoch: '',
                            tlsSpkiSha256: '',
                            pollIntervalSeconds: 60,
                        },
                        CLASSSIGNIN_SETTING_KEYS: {
                            mode: 'userbind.classsignin.mode',
                            pushEnabled: 'userbind.classsignin.pushEnabled',
                            baseUrl: 'userbind.classsignin.baseUrl',
                            pullToken: 'userbind.classsignin.pullToken',
                            pushToken: 'userbind.classsignin.pushToken',
                            sourceInstanceId: 'userbind.classsignin.sourceInstanceId',
                            epoch: 'userbind.classsignin.epoch',
                            tlsSpkiSha256: 'userbind.classsignin.tlsSpkiSha256',
                            pollIntervalSeconds: 'userbind.classsignin.pollIntervalSeconds',
                        },
                    };
                }
                if (request === './src/binding' || request === './src/migrate-domain') return {};
                if (request === './src/exam-roster-source' || request === './src/types') return {};
            }
            return originalIndexLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[indexPath];
            const indexMod = require(indexPath) as typeof import('../index');
            const ctx = {
                inject: (deps: string[], fn: (c: any) => void) => {
                    if (deps.includes('setting')) {
                        fn({
                            setting: {
                                SystemSetting: (...items: Array<{ key: string; flag: number }>) => {
                                    registeredSettings.push(...items);
                                },
                            },
                        });
                    }
                },
                on: (event: string, fn: (...args: any[]) => unknown) => {
                    const list = listeners.get(event) ?? [];
                    list.push(fn);
                    listeners.set(event, list);
                },
                effect: () => undefined,
                setInterval: () => () => undefined,
            };
            indexMod.apply(ctx as any);

            const byKey = new Map(registeredSettings.map((s) => [s.key, s.flag]));
            expect((byKey.get('userbind.forceBind') || 0) & 1).to.equal(0);
            for (const key of [
                'userbind.classsignin.mode',
                'userbind.classsignin.pushEnabled',
                'userbind.classsignin.baseUrl',
                'userbind.classsignin.pullToken',
                'userbind.classsignin.pushToken',
                'userbind.classsignin.sourceInstanceId',
                'userbind.classsignin.epoch',
                'userbind.classsignin.tlsSpkiSha256',
                'userbind.classsignin.pollIntervalSeconds',
            ]) {
                expect((byKey.get(key) || 0) & 1, `${key} must set FLAG_HIDDEN`).to.equal(1);
            }
            expect((byKey.get('userbind.classsignin.pullToken') || 0) & 4).to.equal(4);
            expect((byKey.get('userbind.classsignin.pushToken') || 0) & 4).to.equal(4);

            const domainDeleteListeners = listeners.get('domain/delete') || [];
            expect(domainDeleteListeners).to.have.lengthOf(1);
            await domainDeleteListeners[0]('doomed');
            expect(clearedCache).to.equal(1);
            for (const [name, coll] of Object.entries(tenColls)) {
                expect(coll.docs.map((d) => d.domainId), `${name} must drop doomed domain docs`).to.deep.equal(['survivor']);
            }

            // Even if one collection fails, sibling collections and cache clearing still run and the failure surfaces.
            for (const [name, coll] of Object.entries(tenColls)) {
                coll.docs.push({ _id: `${name}-3`, domainId: 'partial' });
            }
            const origDelete = tenColls.schoolsColl.deleteMany;
            tenColls.schoolsColl.deleteMany = async () => {
                throw new Error('schools delete failed');
            };
            let cleanupErr: unknown = null;
            try {
                await domainDeleteListeners[0]('partial');
            } catch (error) {
                cleanupErr = error;
            } finally {
                tenColls.schoolsColl.deleteMany = origDelete;
            }
            expect(cleanupErr).to.be.instanceOf(Error);
            expect((cleanupErr as Error).message).to.equal('schools delete failed');
            expect(clearedCache).to.equal(2);
            for (const [name, coll] of Object.entries(tenColls)) {
                if (name === 'schoolsColl') continue;
                expect(coll.docs.map((d) => d.domainId), `${name} must still drop partial domain docs`).to.deep.equal(['survivor']);
            }

            // CR3-O4-01 single-domain delete: clears UserModel.coll student mirrors and evicts user cache
            const singleSchoolId = new ObjectId();
            const singleGroupId = new ObjectId();
            const singleStudentId = new ObjectId();
            tenColls.schoolsColl.docs.push({ _id: singleSchoolId, domainId: 'single-lab', name: 'Lab' });
            tenColls.userGroupsColl.docs.push({ _id: singleGroupId, domainId: 'single-lab', schoolId: singleSchoolId, name: 'G1' });
            tenColls.studentsColl.docs.push({
                _id: singleStudentId,
                domainId: 'single-lab',
                schoolId: singleSchoolId,
                studentId: 'S001',
                realName: 'Alice Single',
                groupIds: [singleGroupId],
                boundUserId: 101,
                boundAt: new Date('2026-10-01T00:00:00Z'),
            });
            usersColl.docs.push({
                _id: 101,
                uname: 'alice101',
                studentId: 'S001',
                realName: 'Alice Single',
                boundStudentRecordId: singleStudentId,
                parentSchoolId: [singleSchoolId],
                parentUserGroupId: [singleGroupId],
            });
            deletedUserCaches.length = 0;
            await domainDeleteListeners[0]('single-lab');
            const user101 = usersColl.docs.find((u) => u._id === 101)!;
            expect(user101.studentId).to.equal(undefined);
            expect(user101.realName).to.equal(undefined);
            expect(user101.boundStudentRecordId).to.equal(undefined);
            expect(user101.parentSchoolId).to.deep.equal([]);
            expect(user101.parentUserGroupId).to.deep.equal([]);
            expect(deletedUserCaches.some((entry: any) => entry?._id === 101)).to.equal(true);

            // CR3-O4-01 multi-domain delete -> unbindStudent counterexample:
            // deleting lab must repoint User(11) to system recA and pull lab's schoolB/groupB so later unbindStudent('system') succeeds cleanly
            delete require.cache[dbPath];
            delete require.cache[bindingPath];
            delete require.cache[modelPath];
            delete require.cache[studentWritesPath];
            const prevDbStub = (request: string, parent: NodeModule) =>
                (parent?.filename === bindingPath || parent?.filename === modelPath) && request === './db';
            const innerLoad = Module._load;
            Module._load = function multiLoad(request: string, parent: NodeModule, isMain: boolean) {
                if (prevDbStub(request, parent)) return tenColls;
                return innerLoad.call(this, request, parent, isMain);
            };
            const bindingMod = require(bindingPath) as typeof import('../src/binding');
            Module._load = innerLoad;

            const schoolA = new ObjectId();
            const groupA = new ObjectId();
            const recA = new ObjectId();
            const schoolB = new ObjectId();
            const groupB = new ObjectId();
            const recB = new ObjectId();
            tenColls.schoolsColl.docs.push({ _id: schoolA, domainId: 'system-live', name: 'Sys' });
            tenColls.schoolsColl.docs.push({ _id: schoolB, domainId: 'lab-doomed', name: 'Lab' });
            tenColls.userGroupsColl.docs.push({ _id: groupA, domainId: 'system-live', schoolId: schoolA, name: 'GA' });
            tenColls.userGroupsColl.docs.push({ _id: groupB, domainId: 'lab-doomed', schoolId: schoolB, name: 'GB' });
            tenColls.studentsColl.docs.push(
                {
                    _id: recA,
                    domainId: 'system-live',
                    schoolId: schoolA,
                    studentId: 'A1',
                    realName: 'Alice A',
                    groupIds: [groupA],
                    boundUserId: 11,
                    boundAt: new Date('2026-10-01T00:00:00Z'),
                },
                {
                    _id: recB,
                    domainId: 'lab-doomed',
                    schoolId: schoolB,
                    studentId: 'B1',
                    realName: 'Alice B',
                    groupIds: [groupB],
                    boundUserId: 11,
                    boundAt: new Date('2026-10-02T00:00:00Z'),
                },
            );
            usersColl.docs.push({
                _id: 11,
                uname: 'alice11',
                studentId: 'B1',
                realName: 'Alice B',
                boundStudentRecordId: recB,
                parentSchoolId: [schoolA, schoolB],
                parentUserGroupId: [groupA, groupB],
            });
            deletedUserCaches.length = 0;
            await domainDeleteListeners[0]('lab-doomed');

            const user11AfterDelete = usersColl.docs.find((u) => u._id === 11)!;
            expect(user11AfterDelete.boundStudentRecordId).to.equal(recA);
            expect(user11AfterDelete.studentId).to.equal('A1');
            expect(user11AfterDelete.realName).to.equal('Alice A');
            expect(user11AfterDelete.parentSchoolId).to.deep.equal([schoolA]);
            expect(user11AfterDelete.parentUserGroupId).to.deep.equal([groupA]);
            expect(deletedUserCaches.some((entry: any) => entry?._id === 11)).to.equal(true);

            await bindingMod.unbindStudent('system-live', recA, 11);
            const user11AfterUnbind = usersColl.docs.find((u) => u._id === 11)!;
            expect(user11AfterUnbind.boundStudentRecordId).to.equal(undefined);
            expect(user11AfterUnbind.studentId).to.equal(undefined);
            expect(user11AfterUnbind.realName).to.equal(undefined);
            expect(user11AfterUnbind.parentSchoolId).to.deep.equal([]);
            expect(user11AfterUnbind.parentUserGroupId).to.deep.equal([]);
        } finally {
            Module._load = originalIndexLoad;
            for (const p of [indexPath, userCachePath, userMirrorWritesPath, bindingPath, modelPath, studentWritesPath, dbPath]) {
                delete require.cache[p];
            }
            if (prevHydro === undefined) delete (globalThis as any).Hydro;
            else (globalThis as any).Hydro = prevHydro;
        }
    });
});
