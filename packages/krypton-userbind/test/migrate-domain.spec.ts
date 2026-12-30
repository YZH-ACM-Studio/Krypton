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
        const originalIndexLoad = Module._load;

        const makeDeleteColl = (name: string) => {
            const docs = [
                { _id: `${name}-1`, domainId: 'doomed' },
                { _id: `${name}-2`, domainId: 'survivor' },
            ];
            return {
                docs,
                async deleteMany(filter: Record<string, unknown>) {
                    const before = docs.length;
                    for (let i = docs.length - 1; i >= 0; i -= 1) {
                        if (docs[i].domainId === filter.domainId) docs.splice(i, 1);
                    }
                    return { deletedCount: before - docs.length };
                },
            };
        };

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

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === indexPath) {
                if (request === 'hydrooj') {
                    return {
                        Context: class {},
                        registerStudentDirectory: () => undefined,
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
                }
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
        } finally {
            Module._load = originalIndexLoad;
            delete require.cache[indexPath];
            if (prevHydro === undefined) delete (globalThis as any).Hydro;
            else (globalThis as any).Hydro = prevHydro;
        }
    });
});
