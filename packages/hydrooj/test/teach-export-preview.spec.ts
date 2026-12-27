import assert from 'node:assert/strict';
import { after, beforeEach, describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import { ObjectId, type Document } from 'mongodb';
import { ValidationError } from '../src/error';
import { teachRoutes } from './helpers/teach-routes';

const domainId = 'test';
const tid = new ObjectId();
const config = createDraftConfig('exam');
config.publication = 'published';
const tdoc = { domainId, docId: tid, rule: 'exam', title: '试卷', setConfig: config, pids: [1], endAt: new Date(2050, 1) };
const students = [8, 9, 10].map((uid) => ({ uid, uname: String(uid), realName: '学生', studentId: String(uid), groupIds: [uid === 8 ? 'a' : 'b'] }));
const groups = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
const rounds = [8, 9].map((uid) => ({
    _id: new ObjectId(), domainId, tid, state: 'open', roundNo: 1, participantKey: `u:${uid}`, paperPids: [1], startedAt: new Date(2025, 1),
}));
const reads: string[] = [];
let capabilities: Set<string>;
let current: Document;

function collection(name: string) {
    return {
        find(query: Document) {
            reads.push(name);
            assert.equal(query.domainId, domainId);
            const cursor = {
                sort: () => cursor,
                async toArray() {
                    if (name === 'contest.rounds') {
                        assert.ok(tid.equals(query.tid));
                        return rounds.filter(({ participantKey }) => query.participantKey.$in.includes(participantKey));
                    }
                    if (name === 'contest.answerOperations' && query.roundId.$in.some((id: ObjectId) => id.equals(rounds[1]._id))) {
                        return [{ participantKey: 'u:9', roundId: rounds[1]._id, state: 'pending' }];
                    }
                    return [];
                },
            };
            return cursor;
        },
    };
}
const cache = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
    const id = require.resolve(`../src/${path}.ts`);
    cache.set(id, require.cache[id]);
    require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
stub('service/server', { Handler: class {} });
stub('service/db', { __esModule: true, default: { collection } });
stub('model/set-round', { participantKey: (uid: number) => `u:${uid}` });
stub('model/record', { __esModule: true, default: { coll: collection('record') } });
stub('model/problem', { __esModule: true, default: { getList: async () => ({
    1: { docId: 1, title: '题', content: '题面', problemKind: 'programming', config: { maxScore: 100 } },
}) } });
stub('lib/teach-access', {
    async assertTeachPaperCapability(_domain: unknown, _actor: unknown, _type: unknown, _id: unknown, capability: string) {
        if (!capabilities.has(capability)) throw new Error('denied');
        return { doc: current, access: { canViewRoster: capabilities.has('view_roster') } };
    },
});
stub('lib/teach-participants', {
    async loadTeachParticipants(...args: unknown[]) {
        assert.equal(args.at(-1), 'identity');
        return { participants: students, groups };
    },
    async loadTeachGradeParticipants(...args: unknown[]) {
        assert.equal(args.at(-1), 'identity');
        return { participants: [{ ...students[0], studentId: '', realName: '', groupIds: [] }], groups: [] };
    },
});
stub('lib/teach-student-export-legacy', {
    legacyStudentExports: () => { throw new Error('unexpected legacy grades'); },
    previewLegacyStudents: async (_doc: Document, roster: typeof students) => roster.map((row) => ({ ...row, state: 'unstarted' })),
});
after(() => {
    for (const [id, previous] of cache) {
        if (previous) require.cache[id] = previous;
        else delete require.cache[id];
    }
});
const { routeNamed } = teachRoutes<{ post(): Promise<void> }>(require('../src/handler/teach-student-export.ts'));
async function run(body: Document) {
    const response = { body: {} as Document, addHeader() {} };
    await routeNamed('teach_student_export').HandlerClass.prototype.post.call({
        request: { params: { id: tid.toHexString(), type: 'exam' }, body }, domain: { _id: domainId },
        user: { _id: 2 }, checkPriv() {}, response,
    });
    return response.body;
}

beforeEach(() => {
    current = { ...tdoc };
    reads.length = 0;
    capabilities = new Set(['view_grades', 'view_roster', 'export_student_papers']);
});
describe('student export preview scope', () => {
    it('counts issued papers without loading pending answers for unselected students', async () => {
        const preview = await run({ kind: 'preview' });
        assert.deepEqual(reads, ['contest.rounds']);
        assert.deepEqual(preview, {
            kind: 'preview', title: tdoc.title, groups,
            students: students.map((entry) => ({ ...entry, state: entry.uid === 10 ? 'unstarted' : 'open' })),
        });
        const data = await run({ kind: 'grades', uids: [8] });
        assert.deepEqual(data.groups, [groups[0]]);
        assert.equal(data.students.length, 1);
        assert.equal(data.students[0].uid, 8);
        for (const kind of ['papers', 'grades']) {
            await assert.rejects(run({ kind, uids: [9] }), (error: unknown) => error instanceof ValidationError && error.params[0] === 'round');
        }
    });
    it('respects account-only projection and rechecks permissions on export', async () => {
        capabilities.delete('view_roster');
        const preview = await run({ kind: 'preview' });
        assert.deepEqual(preview.groups, []);
        assert.deepEqual(preview.students, [{ uid: 8, uname: '8', studentId: '', realName: '', groupIds: [], state: 'open' }]);
        await assert.rejects(run({ kind: 'grades', uids: [8, 9] }), ValidationError);
        capabilities.delete('view_grades');
        await assert.rejects(run({ kind: 'preview' }), /denied/);
        await assert.rejects(run({ kind: 'grades', uids: [8] }), /denied/);
    });
    it('uses only legacy opening evidence for a legacy preview', async () => {
        delete current.setConfig;
        const preview = await run({ kind: 'preview' });
        assert.deepEqual(reads, []);
        assert.deepEqual(preview.students, students.map((entry) => ({ ...entry, state: 'unstarted' })));
    });
});
