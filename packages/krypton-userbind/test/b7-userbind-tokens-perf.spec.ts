import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';
import { PRIV } from '@hydrooj/common';

const Module = require('node:module');

describe('PERF-185 bindTokens index, paginated listInviteTokens, and batched AdminTokensHandler', () => {
    it('ensures { domainId: 1, createdAt: -1 } index on bindTokensColl in db.ts', async () => {
        const dbPath = require.resolve('../src/db.ts');
        const originalLoad = Module._load;
        const prevDb = require.cache[dbPath];
        const createdIndexes: Array<{ coll: string; key: Record<string, unknown>; options: Record<string, unknown> }> = [];

        const makeColl = (name: string) => ({
            async indexes() {
                return [];
            },
            async createIndex(key: Record<string, unknown>, options: Record<string, unknown> = {}) {
                createdIndexes.push({ coll: name, key, options });
                return String(options.name || 'idx');
            },
            async findOne() {
                return null;
            },
        });

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === dbPath && request === 'hydrooj') {
                return { db: { collection: (name: string) => makeColl(name) } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[dbPath];
            const dbMod = require(dbPath) as typeof import('../src/db');
            await dbMod.ensureIndexes(true);
            const match = createdIndexes.find(
                (entry) =>
                    entry.coll === 'userbind.bind_tokens'
                    && JSON.stringify(entry.key) === JSON.stringify({ domainId: 1, createdAt: -1 }),
            );
            expect(match, 'bindTokensColl must create { domainId: 1, createdAt: -1 } index').to.not.equal(undefined);
            expect(match?.options.name).to.equal('domainId_1_createdAt_-1');
        } finally {
            Module._load = originalLoad;
            if (prevDb) require.cache[dbPath] = prevDb;
            else delete require.cache[dbPath];
        }
    });

    describe('listInviteTokensPaginated & AdminTokensHandler.get batching', () => {
        const domainId = 'system';
        const school1 = new ObjectId('66f100000000000000000001');
        const group1 = new ObjectId('66f100000000000000000011');
        const student1 = new ObjectId('66f100000000000000000021');
        const student2 = new ObjectId('66f100000000000000000022');
        const deletedStudent = new ObjectId('66f100000000000000000099');

        let tokenDocs: any[] = [];
        let studentDocs: any[] = [];
        let schoolDocs: any[] = [];
        let groupDocs: any[] = [];

        const findOneCalls: string[] = [];
        const batchQueries: Array<{ coll: string; ids: string[]; projection?: Record<string, unknown> }> = [];

        function matchMongo(doc: any, filter: Record<string, unknown>): boolean {
            return Object.entries(filter).every(([key, val]) => {
                if (val && typeof val === 'object' && '$in' in (val as any)) {
                    return ((val as any).$in as any[]).some((item) => String(item) === String(doc[key]));
                }
                return String(doc[key]) === String(val);
            });
        }

        function projectDoc(doc: any, projection?: Record<string, unknown>) {
            if (!projection) return { ...doc };
            const out: any = {};
            for (const [k, v] of Object.entries(projection)) {
                if (v && k in doc) out[k] = doc[k];
            }
            if (projection._id !== 0 && '_id' in doc) out._id = doc._id;
            return out;
        }

        function makeTargetColl(name: string, getDocs: () => any[]) {
            return {
                async findOne() {
                    findOneCalls.push(name);
                    throw new Error(`${name}.findOne must not be called in AdminTokensHandler.get`);
                },
                find(filter: Record<string, unknown>, options?: { projection?: Record<string, unknown> }) {
                    const ids = (((filter._id as any)?.$in || []) as ObjectId[]).map((id) => id.toString());
                    batchQueries.push({ coll: name, ids, projection: options?.projection });
                    const matched = getDocs()
                        .filter((d) => matchMongo(d, filter))
                        .map((d) => projectDoc(d, options?.projection));
                    return {
                        async toArray() {
                            return matched;
                        },
                    };
                },
            };
        }

        const bindTokensColl = {
            async countDocuments(filter: Record<string, unknown>) {
                return tokenDocs.filter((d) => matchMongo(d, filter)).length;
            },
            find(filter: Record<string, unknown>) {
                let items = tokenDocs.filter((d) => matchMongo(d, filter));
                let skipCount = 0;
                let limitCount = Infinity;
                const cursor = {
                    sort(spec: Record<string, number>) {
                        if (spec.createdAt) {
                            const dir = spec.createdAt;
                            items = [...items].sort((a, b) => dir * (a.createdAt.getTime() - b.createdAt.getTime()));
                        }
                        return cursor;
                    },
                    skip(n: number) {
                        skipCount = n;
                        return cursor;
                    },
                    limit(n: number) {
                        limitCount = n;
                        return cursor;
                    },
                    async toArray() {
                        return items.slice(skipCount, skipCount + limitCount);
                    },
                };
                return cursor;
            },
        };

        const bindingPath = require.resolve('../src/binding.ts');
        const handlerPath = require.resolve('../src/handler.ts');
        const originalLoad = Module._load;
        const prevBinding = require.cache[bindingPath];
        const prevHandler = require.cache[handlerPath];
        const fakeUserBindModel: Record<string, any> = {};

        class BaseHandler {
            response: { template?: string; body?: any; redirect?: string } = {};
            user = { _id: 2, hasPriv: () => true };
            checkPriv() {}
            url(name: string) {
                return `/${name}`;
            }
        }

        const hydroojStub = {
            ObjectId,
            PRIV,
            Handler: BaseHandler,
            Types: {
                String: 'str',
                Boolean: 'bool',
                PositiveInt: 'pint',
                UnsignedInt: 'uint',
                Int: 'int',
                ObjectId: 'oid',
                Content: 'content',
                CommaSeperatedArray: 'csv',
                Any: 'any',
            },
            param: () => (_t: unknown, _k: unknown, d?: PropertyDescriptor) => d,
            localizedErrorText: (s: TemplateStringsArray) => s[0],
            CreateError: (name: string) => class extends Error {
                constructor(message?: string) {
                    super(message);
                    this.name = name;
                }
            },
            NotFoundError: Error,
            ValidationError: Error,
            DocumentModel: { coll: { distinct: async () => [] }, TYPE_CONTEST: 1 },
            UserModel: { getById: async () => null, coll: { find: () => ({ toArray: async () => [] }) } },
            OplogModel: { log: async () => undefined },
            isSchoolInStaffScope: async () => true,
        };

        const dbStub = {
            bindTokensColl,
            bindingRequestsColl: {},
            studentsColl: makeTargetColl('studentsColl', () => studentDocs),
            schoolsColl: makeTargetColl('schoolsColl', () => schoolDocs),
            userGroupsColl: makeTargetColl('userGroupsColl', () => groupDocs),
        };

        let bindingMod: typeof import('../src/binding');
        let handlerMod: typeof import('../src/handler');

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojStub;
            if (request === 'hydrooj/src/model/record') return { __esModule: true, default: {} };
            if (request === 'hydrooj/src/lib/collect-signing-return') {
                return {
                    collectSigningReturnFromPath: () => null,
                    parseCollectSigningReturn: () => null,
                    withCollectSigningReturn: (u: string) => u,
                };
            }
            if (parent?.filename === bindingPath || parent?.filename === handlerPath) {
                if (request === './db') return dbStub;
                if (request === './model') {
                    return {
                        userBindModel: fakeUserBindModel,
                        deriveEnrollmentYear: () => null,
                        writeBoundProfile: async () => undefined,
                    };
                }
                if (request === './binding-notification') return { notifyBindingRequest: async () => undefined };
                if (request === './classsignin/store') {
                    return {
                        getClassSigninConfig: () => ({ mode: 'disabled', pushEnabled: false }),
                        getStudentBindSyncStatus: async () => ({}),
                        isSchoolSynced: async () => false,
                        listSyncedSchoolIds: async () => [],
                    };
                }
                if (request === './student-writes') return { withStudentWrites: async (_ids: any, fn: any) => fn() };
                if (request === './vigil-team-eligibility') return { resolveVigilTeamEligibility: async () => [] };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[bindingPath];
            delete require.cache[handlerPath];
            bindingMod = require(bindingPath);
            handlerMod = require(handlerPath);
        } finally {
            Module._load = originalLoad;
        }

        after(() => {
            if (prevBinding) require.cache[bindingPath] = prevBinding;
            else delete require.cache[bindingPath];
            if (prevHandler) require.cache[handlerPath] = prevHandler;
            else delete require.cache[handlerPath];
        });

        beforeEach(() => {
            tokenDocs = [];
            studentDocs = [
                { _id: student1, domainId, studentId: '2024001', realName: '张三', extraSecret: 'hidden' },
                { _id: student2, domainId, studentId: '2024002', realName: '李四', extraSecret: 'hidden' },
            ];
            schoolDocs = [{ _id: school1, domainId, name: '中国民航大学', staffUids: [9] }];
            groupDocs = [{ _id: group1, domainId, schoolId: school1, name: '计科2401', ownerUid: 7 }];
            findOneCalls.length = 0;
            batchQueries.length = 0;
        });

        it('paginates tokens by 50 per page, returns { page, pageCount, total }, and resolves targetLabel in <= 3 projected $in queries', async () => {
            const baseTime = new Date('2026-10-01T00:00:00.000Z').getTime();
            // Create 65 tokens (newest first): mix of student, school, user_group, and a deleted student target
            for (let i = 0; i < 65; i += 1) {
                const createdAt = new Date(baseTime + i * 1000);
                if (i === 64) {
                    tokenDocs.push({
                        _id: `tok-${i}`,
                        domainId,
                        kind: 'student',
                        studentRecordId: student1,
                        createdAt,
                        createdBy: 2,
                        expiresAt: null,
                        used: false,
                        usedBy: null,
                        usedAt: null,
                    });
                } else if (i === 63) {
                    tokenDocs.push({
                        _id: `tok-${i}`,
                        domainId,
                        kind: 'school',
                        schoolId: school1,
                        createdAt,
                        createdBy: 2,
                        expiresAt: null,
                        used: false,
                        usedBy: null,
                        usedAt: null,
                    });
                } else if (i === 62) {
                    tokenDocs.push({
                        _id: `tok-${i}`,
                        domainId,
                        kind: 'user_group',
                        userGroupId: group1,
                        createdAt,
                        createdBy: 2,
                        expiresAt: null,
                        used: false,
                        usedBy: null,
                        usedAt: null,
                    });
                } else if (i === 61) {
                    tokenDocs.push({
                        _id: `tok-${i}`,
                        domainId,
                        kind: 'student',
                        studentRecordId: deletedStudent,
                        createdAt,
                        createdBy: 2,
                        expiresAt: null,
                        used: true,
                        usedBy: 10,
                        usedAt: createdAt,
                    });
                } else {
                    tokenDocs.push({
                        _id: `tok-${i}`,
                        domainId,
                        kind: 'student',
                        studentRecordId: i % 2 === 0 ? student1 : student2,
                        createdAt,
                        createdBy: 2,
                        expiresAt: null,
                        used: false,
                        usedBy: null,
                        usedAt: null,
                    });
                }
            }

            // Legacy listInviteTokens() still returns full BindToken[] array for school/group detail callers
            const allTokens = await bindingMod.listInviteTokens(domainId);
            expect(allTokens).to.have.length(65);

            // Page 1 via AdminTokensHandler.get
            const h1 = Reflect.construct(handlerMod.AdminTokensHandler, []) as InstanceType<typeof handlerMod.AdminTokensHandler>;
            await h1.get({ domainId }, undefined, false, 1);

            expect(h1.response.template).to.equal('admin_userbind_tokens.html');
            expect(h1.response.body.total).to.equal(65);
            expect(h1.response.body.page).to.equal(1);
            expect(h1.response.body.pageCount).to.equal(2);
            expect(h1.response.body.tokens).to.have.length(50);
            expect(h1.response.body.tokens[0].targetLabel).to.equal('2024001 张三');
            expect(h1.response.body.tokens[1].targetLabel).to.equal('中国民航大学');
            expect(h1.response.body.tokens[2].targetLabel).to.equal('计科2401');
            expect(h1.response.body.tokens[3].targetLabel).to.equal('(已删除)');
            expect(findOneCalls).to.deep.equal([]);
            expect(batchQueries).to.have.length(3);

            const byColl = Object.fromEntries(batchQueries.map((q) => [q.coll, q]));
            expect(byColl.studentsColl.ids).to.have.members([
                student1.toString(),
                student2.toString(),
                deletedStudent.toString(),
            ]);
            expect(byColl.studentsColl.projection).to.deep.equal({ _id: 1, studentId: 1, realName: 1 });
            expect(byColl.schoolsColl.ids).to.deep.equal([school1.toString()]);
            expect(byColl.schoolsColl.projection).to.deep.equal({ _id: 1, name: 1 });
            expect(byColl.userGroupsColl.ids).to.deep.equal([group1.toString()]);
            expect(byColl.userGroupsColl.projection).to.deep.equal({ _id: 1, name: 1 });

            // Page 2 returns remaining 15 student tokens and only queries studentsColl (skips empty school/group $in)
            batchQueries.length = 0;
            const h2 = Reflect.construct(handlerMod.AdminTokensHandler, []) as InstanceType<typeof handlerMod.AdminTokensHandler>;
            await h2.get({ domainId }, undefined, false, 2);
            expect(h2.response.body.tokens).to.have.length(15);
            expect(h2.response.body.page).to.equal(2);
            expect(h2.response.body.pageCount).to.equal(2);
            expect(h2.response.body.total).to.equal(65);
            expect(batchQueries.map((q) => q.coll)).to.deep.equal(['studentsColl']);

            // unusedOnly filter excludes used tok-61 (total drops from 65 to 64)
            batchQueries.length = 0;
            const hUnused = Reflect.construct(handlerMod.AdminTokensHandler, []) as InstanceType<typeof handlerMod.AdminTokensHandler>;
            await hUnused.get({ domainId }, 'student', true, 1);
            expect(hUnused.response.body.total).to.equal(62);
            expect(hUnused.response.body.pageCount).to.equal(2);
            expect(hUnused.response.body.unusedOnly).to.equal(true);
            expect(hUnused.response.body.kind).to.equal('student');
        });
    });
});
