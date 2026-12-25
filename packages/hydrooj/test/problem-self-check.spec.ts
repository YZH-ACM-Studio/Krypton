import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { describe, it, beforeEach } from 'node:test';
import { Readable } from 'node:stream';
import { ObjectId } from 'mongodb';
import {
    describeHydroError,
    HydroError,
    lookupErrorMessageTranslation,
    param as realParam,
    resolveErrorMessage,
    Types as realTypes,
} from '@hydrooj/framework';
import { extractSamples, STATUS } from '@hydrooj/common';
import type { ProblemDoc, RecordDoc } from '../src/interface';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: { hash: {} }, ui: {} };
(global as any).Hydro.model ||= {};
(global as any).Hydro.module ||= { hash: {} };
(global as any).Hydro.ui ||= {};
const { PERM, PRIV } = require('../src/model/builtin') as typeof import('../src/model/builtin');

interface StoredProblem extends Record<string, any> {
    domainId: string;
    docType: number;
    docId: number;
}

const problemStore = new Map<string, StoredProblem>();
const recordStore = new Map<string, RecordDoc>();
const storageStore = new Map<string, Buffer>();
const userStore = new Map<number, { _id: number; uname: string }>();
const recordAddCalls: Array<{
    domainId: string;
    pid: number;
    uid: number;
    lang: string;
    code: string;
    addTask: boolean;
    args: Record<string, any>;
    rid: ObjectId;
}> = [];
const updateOneCalls: Array<{ filter: Record<string, any>; update: Record<string, any> }> = [];
const recordGetMultiCalls: Array<{ domainId: string; query: Record<string, any> }> = [];

function keyOf(domainId: string, docId: number) {
    return `${domainId}:${docId}`;
}

function getNestedValue(doc: Record<string, any>, path: string): unknown {
    const parts = path.split('.');
    let current: any = doc;
    for (const part of parts) {
        if (current === null || current === undefined) return undefined;
        if (Array.isArray(current)) {
            current = current.map((item) => (item && typeof item === 'object' ? item[part] : undefined));
        } else if (typeof current === 'object') {
            current = current[part];
        } else {
            return undefined;
        }
    }
    return current;
}

function setNestedValue(doc: Record<string, any>, path: string, value: unknown): void {
    const parts = path.split('.');
    let current: Record<string, any> = doc;
    for (let index = 0; index < parts.length - 1; index++) {
        const part = parts[index];
        if (!current[part] || typeof current[part] !== 'object') current[part] = {};
        current = current[part];
    }
    current[parts[parts.length - 1]] = value;
}

function matchesFilter(doc: Record<string, any>, filter: Record<string, any>): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === '$and' && Array.isArray(expected)) {
            if (!expected.every((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        if (key === '$or' && Array.isArray(expected)) {
            if (!expected.some((clause) => matchesFilter(doc, clause))) return false;
            continue;
        }
        const actual = getNestedValue(doc, key);
        if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof ObjectId)) {
            if ('$in' in expected) {
                const list = expected.$in as any[];
                const found = list.some((item) =>
                    item instanceof ObjectId && actual instanceof ObjectId
                        ? item.equals(actual)
                        : item === null
                          ? actual === null || actual === undefined
                          : item === actual,
                );
                if (!found) return false;
                continue;
            }
            if ('$exists' in expected) {
                const exists = actual !== undefined;
                if (exists !== Boolean(expected.$exists)) return false;
                continue;
            }
            if ('$ne' in expected) {
                if (Array.isArray(actual)) {
                    if (actual.includes(expected.$ne)) return false;
                } else if (actual === expected.$ne) {
                    return false;
                }
                continue;
            }
        }
        if (expected instanceof ObjectId && actual instanceof ObjectId) {
            if (!expected.equals(actual)) return false;
        } else if (actual !== expected) {
            return false;
        }
    }
    return true;
}

function cloneValue<T>(value: T): T {
    if (value === null || value === undefined || typeof value !== 'object') return value;
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as unknown as T;
    if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
    if (Buffer.isBuffer(value)) return Buffer.from(value) as unknown as T;
    if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v);
    return out as T;
}

function localizedMessageOf(error: unknown): string {
    if (error instanceof HydroError) {
        const resolved = resolveErrorMessage(describeHydroError(error), {
            locale: 'zh-CN',
            lookup: lookupErrorMessageTranslation,
            createTraceId: () => 'test-trace',
        });
        return resolved.message;
    }
    return error instanceof Error ? error.message : String(error);
}

async function expectLocalizedRejects(fn: () => Promise<unknown>, pattern: RegExp, expectedName?: string) {
    let caught: unknown;
    try {
        await fn();
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof Error, `Expected rejection matching ${pattern}, but resolved`);
    if (expectedName) assert.equal(caught.name, expectedName);
    const msg = localizedMessageOf(caught);
    assert.match(msg, pattern, `Expected localized message to match ${pattern}, got: ${msg}`);
}

function applyProjection(doc: Record<string, any>, projection?: Record<string, number>): Record<string, any> {
    const cloned = cloneValue(doc);
    if (!projection || !Object.keys(projection).length) return cloned;
    const out: Record<string, any> = {};
    for (const [key, include] of Object.entries(projection)) {
        if (!include) continue;
        if (key in cloned) out[key] = cloned[key];
    }
    if ('_id' in cloned && projection._id !== 0) out._id = cloned._id;
    return out;
}

function makeCursor(items: any[]) {
    let proj: Record<string, number> | undefined;
    let lim = Infinity;
    const api: any = {
        project(p: Record<string, number>) {
            proj = p;
            return api;
        },
        sort() {
            return api;
        },
        limit(n: number) {
            lim = n;
            return api;
        },
        skip() {
            return api;
        },
        async toArray() {
            return items.slice(0, lim).map((item) => applyProjection(item, proj));
        },
    };
    return api;
}

const fakeDocumentColl = {
    createIndex() {},
    find(filter: Record<string, any> = {}, options?: { projection?: Record<string, number> }) {
        const matched = [...problemStore.values()].filter((doc) => matchesFilter(doc, filter));
        const cursor = makeCursor(matched);
        if (options?.projection) cursor.project(options.projection);
        return cursor;
    },
    async findOne(filter: Record<string, any> = {}, options?: { projection?: Record<string, number> }) {
        const matched = [...problemStore.values()].find((doc) => matchesFilter(doc, filter));
        return matched ? applyProjection(matched, options?.projection) : null;
    },
    async updateOne(filter: Record<string, any>, update: Record<string, any>) {
        updateOneCalls.push({ filter: cloneValue(filter), update: cloneValue(update) });
        const target = [...problemStore.values()].find((doc) => matchesFilter(doc, filter));
        if (!target) return { matchedCount: 0, modifiedCount: 0 };
        if (update.$set) {
            for (const [field, value] of Object.entries(update.$set)) {
                setNestedValue(target, field, cloneValue(value));
            }
        }
        if (update.$unset) {
            for (const field of Object.keys(update.$unset)) {
                delete target[field];
            }
        }
        if (update.$inc) {
            for (const [field, delta] of Object.entries(update.$inc)) {
                target[field] = (Number(target[field]) || 0) + Number(delta);
            }
        }
        return { matchedCount: 1, modifiedCount: 1 };
    },
    async findOneAndUpdate(filter: Record<string, any>, update: Record<string, any>, options?: { projection?: Record<string, number> }) {
        updateOneCalls.push({ filter: cloneValue(filter), update: cloneValue(update) });
        const target = [...problemStore.values()].find((doc) => matchesFilter(doc, filter));
        if (!target) return null;
        if (update.$set) {
            for (const [field, value] of Object.entries(update.$set)) {
                setNestedValue(target, field, cloneValue(value));
            }
        }
        if (update.$unset) {
            for (const field of Object.keys(update.$unset)) {
                delete target[field];
            }
        }
        if (update.$inc) {
            for (const [field, delta] of Object.entries(update.$inc)) {
                target[field] = (Number(target[field]) || 0) + Number(delta);
            }
        }
        return applyProjection(target, options?.projection);
    },
};

const fakeRecordModel = {
    STAT_QUERY: { time: [{ time: -1 }, { time: 1 }] },
    RECORD_PRETEST: new ObjectId('000000000000000000000000'),
    RECORD_GENERATE: new ObjectId('000000000000000000000001'),
    RECORD_VERIFY: new ObjectId('000000000000000000000002'),
    async add(domainId: string, pid: number, uid: number, lang: string, code: string, addTask: boolean, args: Record<string, any>) {
        const rid = new ObjectId();
        recordAddCalls.push({ domainId, pid, uid, lang, code, addTask, args, rid });
        const doc: RecordDoc = {
            _id: rid,
            domainId,
            pid,
            uid,
            lang,
            code,
            status: STATUS.STATUS_WAITING,
            score: 0,
            time: 0,
            memory: 0,
            judgeTexts: [],
            compilerTexts: [],
            testCases: [],
            judger: null as any,
            judgeAt: null as any,
            rejudged: false,
            contest: args.type === 'pretest' ? fakeRecordModel.RECORD_PRETEST : fakeRecordModel.RECORD_VERIFY,
            ...(args.input ? { input: args.input } : {}),
        };
        recordStore.set(rid.toHexString(), doc);
        return rid;
    },
    getMulti(domainId: string, query: Record<string, any>) {
        recordGetMultiCalls.push({ domainId, query: cloneValue(query) });
        const filter = { domainId, ...query };
        const matched = [...recordStore.values()].filter((doc) => matchesFilter(doc as any, filter));
        return makeCursor(matched);
    },
};

const fakeLangs = {
    'cc.cc17o2': { display: 'C++17 (O2)', code_file: 'foo.cc', disabled: false, hidden: false, remote: false },
    'c.c11': { display: 'C11', code_file: 'foo.c', disabled: false, hidden: false, remote: false },
    'py.py3': { display: 'Python 3', code_file: 'foo.py', disabled: false, hidden: false, remote: false },
    java: { display: 'Java', code_file: 'Main.java', disabled: false, hidden: false, remote: false },
    'cc.disabled': { display: 'Disabled C++', code_file: 'foo.cc', disabled: true, hidden: false, remote: false },
    'remote.cpp': { display: 'Remote C++', code_file: 'foo.cc', disabled: false, hidden: false, remote: true },
};

const fakeStorage = {
    async get(path: string) {
        const buf = storageStore.get(path);
        if (!buf) throw new Error(`ENOENT: ${path}`);
        return Readable.from(buf);
    },
};

const fakeUser = {
    async getList(_domainId: string, uids: number[]) {
        const out: Record<number, { _id: number; uname: string }> = {};
        for (const uid of uids) {
            out[uid] = userStore.get(uid) || { _id: uid, uname: `user-${uid}` };
        }
        return out;
    },
};

const fakeSystem = {
    get(key: string) {
        if (key === 'limit.codelength') return 64 * 1024;
        return 0;
    },
};

const originalLoad = Module._load;
let selfCheckMod: typeof import('../src/lib/problem-self-check');
let problemAccessMod: typeof import('../src/model/problem-access');
let problemModelMod: typeof import('../src/model/problem');

Module._load = function patchedLoad(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../service/db' || request === './db') {
        return {
            __esModule: true,
            default: {
                collection: (name: string) =>
                    name === 'document'
                        ? fakeDocumentColl
                        : {
                              createIndex() {},
                              find: () => makeCursor([]),
                              findOne: async () => null,
                              updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
                          },
            },
        };
    }
    if (request === '../service/bus' || request === './bus') {
        return {
            __esModule: true,
            default: { parallel: async () => undefined, on() {}, emit() {}, broadcast() {} },
            parallelAllSettled: async (items: unknown[]) => items,
        };
    }
    if (request === '../model/record' || request === './record') {
        return { __esModule: true, default: fakeRecordModel };
    }
    if (request === '../model/storage' || request === './storage') {
        return { __esModule: true, default: fakeStorage };
    }
    if (request === '../model/user' || request === './user') {
        return { __esModule: true, default: fakeUser };
    }
    if (request === '../model/setting' || request === './setting') {
        return { __esModule: true, langs: fakeLangs, SETTINGS_BY_KEY: { codeLang: { range: {} } } };
    }
    if (request === '../model/system' || request === './system') {
        return { __esModule: true, default: fakeSystem };
    }
    if (request === '../model/domain' || request === './domain') {
        return { __esModule: true, default: { get: async () => ({ _id: 'system', namespaces: {} }) } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    for (const rel of ['../src/lib/problem-self-check', '../src/model/problem-access', '../src/model/problem', '../src/model/document']) {
        const resolved = require.resolve(rel);
        delete require.cache[resolved];
    }
    problemAccessMod = require('../src/model/problem-access');
    problemModelMod = require('../src/model/problem');
    selfCheckMod = require('../src/lib/problem-self-check');
} finally {
    Module._load = originalLoad;
}

const ProblemModel = problemModelMod.default;

function makeActor(overrides: Partial<import('../src/model/problem-access').ProblemAclUser> & { _id?: number; isAdmin?: boolean } = {}) {
    const isAdmin = overrides.isAdmin === true;
    return {
        _id: overrides._id ?? 100,
        hasPerm: () => false,
        hasPriv: (priv: number) => isAdmin && priv === PRIV.PRIV_EDIT_SYSTEM,
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _aclFencedPids: new Set<number>(),
        _ownsLegacyProblems: false,
        _managedContainerPids: new Set<number>(),
        _problemAclDomainId: 'system',
        _problemAclLoaded: true,
        _pidNamespaceAuthorIds: new Set<string>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        _pidNamespaceAclDomainId: 'system',
        _pidNamespaceAclLoaded: true,
        ...overrides,
    };
}

function makeProgrammingProblem(overrides: Partial<ProblemDoc> = {}): ProblemDoc {
    return {
        _id: new ObjectId(),
        domainId: 'system',
        docType: 10,
        docId: 1001,
        pid: 'P5001',
        owner: 100,
        title: 'A + B Problem',
        content: '## 题目描述\n求两数之和。\n\n```input1\n1 2\n```\n\n```output1\n3\n```\n',
        tag: ['入门'],
        nSubmit: 0,
        nAccept: 0,
        hidden: true,
        authoringMode: 'managed',
        pidNamespaceId: 'builtin:self',
        managedAuthoring: { workingTitle: 'A + B Problem', metadataStatus: 'draft' },
        problemKind: 'programming',
        structureRevision: 3,
        config: 'time: 1000ms\nmemory: 256m\nchecker_type: default\n',
        data: [
            { _id: '1', name: 'config.yaml', size: 48, etag: 'cfg-1', lastModified: new Date() },
            { _id: '2', name: '1.in', size: 4, etag: 'in-1', lastModified: new Date() },
            { _id: '3', name: '1.out', size: 2, etag: 'out-1', lastModified: new Date() },
            { _id: '4', name: 'std.cpp', size: 64, etag: 'std-1', lastModified: new Date() },
        ],
        additional_file: [],
        ...overrides,
    } as ProblemDoc;
}

function makeFunctionProblem(overrides: Partial<ProblemDoc> = {}): ProblemDoc {
    const source = [
        '#include <iostream>',
        'int add(int a, int b) {',
        '    return a + b;',
        '}',
        'int main() {',
        '    int a, b; std::cin >> a >> b;',
        '    std::cout << add(a, b) << "\\n";',
        '}',
    ].join('\n');
    const sourceHash = createHash('sha256').update(source).digest('hex');
    return {
        _id: new ObjectId(),
        domainId: 'system',
        docType: 10,
        docId: 2001,
        pid: 'P5101',
        owner: 100,
        title: '实现 add 函数',
        content: '实现 add。\n\n```input1\n4 5\n```\n\n```output1\n9\n```',
        tag: ['函数'],
        nSubmit: 0,
        nAccept: 0,
        hidden: true,
        problemKind: 'function',
        codeEvaluationStatus: 'ready',
        structureRevision: 2,
        config: {
            type: 'function',
            score: 100,
            langs: ['cc.cc17o2'],
            template: {
                lang: 'cc.cc17o2',
                source,
                sourceHash,
                publicRanges: [{ startLine: 0, endLine: 2 }],
                regions: [{ id: 'r_addFuncRegion0001', startLine: 2, endLine: 3, title: '实现加法' }],
            },
            cases: [{ input: '1.in', output: '1.out' }],
        } as any,
        data: [
            { _id: '1', name: '1.in', size: 4, etag: 'fin-1', lastModified: new Date() },
            { _id: '2', name: '1.out', size: 2, etag: 'fout-1', lastModified: new Date() },
        ],
        additional_file: [],
        ...overrides,
    } as ProblemDoc;
}

function makeCompileFillProblem(overrides: Partial<ProblemDoc> = {}): ProblemDoc {
    const source = [
        '#include <iostream>',
        'int main() {',
        '    int a, b; std::cin >> a >> b;',
        '    std::cout << (a + b) << "\\n";',
        '}',
    ].join('\n');
    const sourceHash = createHash('sha256').update(source).digest('hex');
    return {
        _id: new ObjectId(),
        domainId: 'system',
        docType: 10,
        docId: 2002,
        pid: 'P5102',
        owner: 100,
        title: '编译型程序填空',
        content: '补全输出。\n\n```input1\n10 20\n```\n\n```output1\n30\n```',
        tag: ['填空'],
        nSubmit: 0,
        nAccept: 0,
        hidden: true,
        problemKind: 'program_fill',
        codeEvaluationStatus: 'ready',
        structureRevision: 2,
        config: {
            type: 'program_fill',
            mode: 'compile',
            score: 100,
            langs: ['cc.cc17o2'],
            template: {
                lang: 'cc.cc17o2',
                source,
                sourceHash,
                publicRanges: [{ startLine: 0, endLine: 3 }],
                regions: [{ id: 'r_fillLineReg00001', startLine: 3, endLine: 4, prompt: '输出 a+b' }],
            },
            cases: [{ input: '1.in', output: '1.out' }],
        } as any,
        data: [
            { _id: '1', name: '1.in', size: 5, etag: 'cin-1', lastModified: new Date() },
            { _id: '2', name: '1.out', size: 3, etag: 'cout-1', lastModified: new Date() },
        ],
        additional_file: [],
        ...overrides,
    } as ProblemDoc;
}

function putProblem(pdoc: ProblemDoc) {
    problemStore.set(keyOf(pdoc.domainId, pdoc.docId), cloneValue(pdoc) as StoredProblem);
}

describe('problem-self-check backend', () => {
    beforeEach(() => {
        problemStore.clear();
        recordStore.clear();
        storageStore.clear();
        userStore.clear();
        recordAddCalls.length = 0;
        recordGetMultiCalls.length = 0;
        updateOneCalls.length = 0;
        userStore.set(100, { _id: 100, uname: 'author100' });
        userStore.set(200, { _id: 200, uname: 'manager200' });
        (global as any).Hydro = (global as any).Hydro || {};
        (global as any).Hydro.model = (global as any).Hydro.model || {};
        (global as any).Hydro.model.permits = {
            async prepareProblemWriteClaim() {
                return undefined;
            },
            async loadAclForUser(_domainId: string, uid: number) {
                return {
                    permitPids: new Set(uid === 100 || uid === 300 ? [1001] : []),
                    authoredPids: new Set(uid === 100 ? [1001] : []),
                    maintainedPids: new Set<number>(),
                    dataContributionPids: new Set(uid === 101 ? [1001] : []),
                    tagContributionPids: new Set(uid === 301 ? [1001] : []),
                    problemCapabilitiesByPid: new Map(),
                    fencedPids: new Set<number>(),
                    ownsLegacyProblems: false,
                };
            },
        };
        (global as any).Hydro.model.pidNamespaces = {
            async loadAclForUser(_domainId: string, uid: number) {
                return {
                    authorNamespaceIds: new Set(uid === 100 ? ['builtin:self'] : []),
                    managerNamespaceIds: new Set(uid === 200 ? ['builtin:self'] : []),
                    editAllNamespaceIds: new Set(uid === 102 ? ['builtin:self'] : []),
                };
            },
        };
    });

    describe('shared @hydrooj/common sample extraction', () => {
        it('parses markdown fences, JSON multilingual content, HTML blocks, and structured-v1 statements', () => {
            assert.deepEqual(extractSamples('```input1\n1 2\n```\n```output1\n3\n```\n```input2\n10 20\n```\n```output2\n30\n```'), [
                { id: 1, input: '1 2', output: '3' },
                { id: 2, input: '10 20', output: '30' },
            ]);
            assert.deepEqual(extractSamples(JSON.stringify({ en: '```input1\n9\n```\n```output1\n8\n```', zh: '```input1\n5\n```\n```output1\n6\n```' })), [
                { id: 1, input: '5', output: '6' },
            ]);
            assert.deepEqual(extractSamples('<pre class="language-input1">a &lt; b</pre><pre class="language-output1">yes</pre>'), [
                { id: 1, input: 'a < b', output: 'yes' },
            ]);
            const structuredPdoc = makeProgrammingProblem({
                statementFormat: 'structured-v1',
                programmingStatement: {
                    schemaVersion: 1,
                    locale: 'zh-CN',
                    background: { state: 'absent', content: '' },
                    description: { state: 'present', content: 'desc' },
                    input: { state: 'absent', content: '' },
                    output: { state: 'present', content: 'out' },
                    examples: {
                        state: 'present',
                        items: [{ input: '', inputEmpty: true, output: 'hello', outputEmpty: false, note: '' }],
                    },
                    hints: { state: 'absent', content: '' },
                },
            });
            assert.deepEqual(selfCheckMod.extractProblemSamples(structuredPdoc), [{ id: 1, input: '', output: 'hello' }]);
        });
    });

    describe('permission matrix & strict anti-leakage isolation', () => {
        it('grants view/run/edit by role and strictly denies pure verifiers and students', () => {
            const pdoc = makeProgrammingProblem();
            const admin = makeActor({ _id: 1, isAdmin: true });
            const managedAuthor = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const dataContributor = makeActor({ _id: 101, _dataContributionPids: new Set([1001]) });
            const namespaceEditAll = makeActor({ _id: 102, _pidNamespaceEditAllIds: new Set(['builtin:self']) });
            const namespaceManager = makeActor({ _id: 200, _pidNamespaceManagerIds: new Set(['builtin:self']) });
            const verifier = makeActor({ _id: 300, _permitPids: new Set([1001]) });
            const viewerOnly = makeActor({
                _id: 302,
                _permitPids: new Set([1001]),
                _problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement'])]]),
            });
            const tagContributor = makeActor({ _id: 301, _tagContributionPids: new Set([1001]) });
            const student = makeActor({ _id: 400, hasPerm: (p) => p === PERM.PERM_VIEW_PROBLEM || p === PERM.PERM_SUBMIT_PROBLEM });

            for (const editor of [admin, managedAuthor, dataContributor, namespaceEditAll]) {
                assert.equal(problemAccessMod.canViewProblemSelfCheck(editor, pdoc), true);
                assert.equal(problemAccessMod.canEditProblemReferenceSolution(editor, pdoc), true);
                assert.equal(problemAccessMod.canRunProblemSelfCheck(editor, pdoc), true);
            }

            // Namespace manager and verifier (view_data): read-only + run_self_check only, never edit referenceSolution
            for (const readOnlyRunner of [namespaceManager, verifier]) {
                assert.equal(problemAccessMod.canViewProblemSelfCheck(readOnlyRunner, pdoc), true);
                assert.equal(problemAccessMod.canEditProblemReferenceSolution(readOnlyRunner, pdoc), false);
                assert.equal(problemAccessMod.canRunProblemSelfCheck(readOnlyRunner, pdoc), true);
            }

            // Statement-only viewer, tag-only contributor, student: strictly denied
            for (const denied of [viewerOnly, tagContributor, student]) {
                assert.equal(problemAccessMod.canViewProblemSelfCheck(denied, pdoc), false);
                assert.equal(problemAccessMod.canEditProblemReferenceSolution(denied, pdoc), false);
                assert.equal(problemAccessMod.canRunProblemSelfCheck(denied, pdoc), false);
            }

            // Function & referenced problems never allow canEditProblemReferenceSolution
            assert.equal(problemAccessMod.canEditProblemReferenceSolution(admin, makeFunctionProblem()), false);
            assert.equal(
                problemAccessMod.canEditProblemReferenceSolution(admin, makeProgrammingProblem({ reference: { domainId: 'other', pid: 1 } })),
                false,
            );
        });

        it('keeps referenceSolution and authorSelfCheck out of all public/editor/bank projections and generic reads/writes', async () => {
            for (const proj of [
                ProblemModel.PROJECTION_PUBLIC,
                ProblemModel.PROJECTION_LIST,
                ProblemModel.PROJECTION_CONTEST_DETAIL,
                ProblemModel.PROJECTION_CONTEST_LIST,
                ProblemModel.PROJECTION_MANAGED_EDITOR,
                ProblemModel.PROJECTION_MANAGED_BANK,
            ]) {
                assert.equal(proj.includes('referenceSolution' as any), false);
                assert.equal(proj.includes('authorSelfCheck' as any), false);
            }

            const pdoc = makeProgrammingProblem({
                authoringMode: undefined,
                hidden: false,
                referenceSolution: { lang: 'cc.cc17o2', code: 'SECRET_STD', updatedAt: new Date(), updatedBy: 100 },
                authorSelfCheck: {
                    status: 'passed',
                    runId: 'sc_test',
                    runAt: new Date(),
                    runBy: 100,
                    lang: 'cc.cc17o2',
                    checkerMode: 'default',
                    fingerprints: { solution: 'a', testdata: 'b', samples: 'c', limits: 'd' },
                    testdata: { state: 'passed' },
                    samples: { state: 'passed', items: [] },
                    updatedAt: new Date(),
                },
            });
            putProblem(pdoc);

            // Even if caller explicitly asks for referenceSolution/authorSelfCheck in ProblemModel.get, it is stripped
            const fetched = await ProblemModel.get('system', 1001, ['docId', 'title', 'referenceSolution', 'authorSelfCheck'] as any, true);
            assert.ok(fetched);
            assert.equal('referenceSolution' in fetched, false);
            assert.equal('authorSelfCheck' in fetched, false);

            // Generic ProblemModel.edit and ACL-guarded update reject writing/unsetting referenceSolution or authorSelfCheck
            await expectLocalizedRejects(
                () => ProblemModel.edit('system', 1001, { referenceSolution: { lang: 'cc.cc17o2', code: 'x', updatedAt: new Date(), updatedBy: 1 } }),
                /标程与自检状态只能通过标程自检专用接口修改/,
            );
            await expectLocalizedRejects(
                () => ProblemModel.edit('system', 1001, { authorSelfCheck: pdoc.authorSelfCheck }),
                /标程与自检状态只能通过标程自检专用接口修改/,
            );
            await expectLocalizedRejects(
                () => problemAccessMod.commitProblemAclGuardedUpdate(makeActor({ _id: 1, isAdmin: true }), pdoc, {}, { authorSelfCheck: '' }),
                /标程与自检状态只能通过标程自检专用接口修改/,
            );
            await expectLocalizedRejects(
                () => ProblemModel.inc('system', 1001, 'authorSelfCheck.status', 1),
                /标程与自检状态只能通过标程自检专用接口修改/,
            );
        });
    });

    describe('supported & unsupported problem kinds', () => {
        it('rejects objective, subjective, text program_fill, and referenced problems cleanly', async () => {
            const admin = makeActor({ _id: 1, isAdmin: true });
            const unsupportedDocs = [
                makeProgrammingProblem({ problemKind: 'single' }),
                makeProgrammingProblem({ problemKind: 'subjective' }),
                makeProgrammingProblem({ problemKind: 'program_fill', config: { type: 'program_fill', mode: 'text' } as any }),
                makeProgrammingProblem({ reference: { domainId: 'other', pid: 9 } }),
            ];

            for (const doc of unsupportedDocs) {
                const info = selfCheckMod.inspectProblemSelfCheckSupport(doc);
                assert.equal(info.supported, false);
                assert.ok(info.unsupportedReason && info.unsupportedReason.length > 0);
                await assert.rejects(() =>
                    selfCheckMod.saveProblemReferenceSolution({ pdoc: doc, ddoc: { langs: '' }, actor: admin, lang: 'cc.cc17o2', code: 'int main(){}' }),
                );
                await assert.rejects(() => selfCheckMod.runProblemSelfCheck({ pdoc: doc, ddoc: { langs: '' }, actor: admin }));
            }
        });
    });

    describe('reference solution persistence, load_from_testdata & lifecycle exemption', () => {
        it('saves and clears referenceSolution without bumping structureRevision even when structureLockedAt is set', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const lockedPdoc = makeProgrammingProblem({
                structureRevision: 7,
                structureLockedAt: new Date('2026-01-01T00:00:00Z'),
                structureLockReason: 'first_submission',
            });
            putProblem(lockedPdoc);

            const saved = await selfCheckMod.saveProblemReferenceSolution({
                pdoc: lockedPdoc,
                ddoc: { langs: '' },
                actor: author,
                lang: 'cc.cc17o2',
                code: '#include <iostream>\r\nint main(){return 0;}',
            });
            assert.equal(saved.ok, true);
            assert.equal(saved.cleared, false);
            assert.equal(saved.referenceSolution?.lang, 'cc.cc17o2');
            assert.equal(saved.referenceSolution?.code, '#include <iostream>\nint main(){return 0;}');

            const stored = problemStore.get(keyOf('system', 1001))!;
            assert.equal(stored.structureRevision, 7);
            assert.ok(stored.structureLockedAt);
            assert.equal(stored.referenceSolution.lang, 'cc.cc17o2');

            // Clearing via empty code unsets referenceSolution and still does not bump structureRevision
            const cleared = await selfCheckMod.saveProblemReferenceSolution({
                pdoc: stored as ProblemDoc,
                ddoc: { langs: '' },
                actor: author,
                lang: 'cc.cc17o2',
                code: '',
            });
            assert.equal(cleared.ok, true);
            assert.equal(cleared.cleared, true);
            assert.equal(cleared.referenceSolution, null);
            assert.equal(problemStore.get(keyOf('system', 1001))!.referenceSolution, undefined);
            assert.equal(problemStore.get(keyOf('system', 1001))!.structureRevision, 7);
        });

        it('loads single-level testdata code safely, infers language, and rejects traversal/config/binary files', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const pdoc = makeProgrammingProblem({
                data: [
                    { _id: '1', name: 'config.yaml', size: 20, etag: 'e1', lastModified: new Date() },
                    { _id: '2', name: 'std.cpp', size: 32, etag: 'e2', lastModified: new Date() },
                    { _id: '3', name: 'sol.py', size: 24, etag: 'e3', lastModified: new Date() },
                    { _id: '4', name: 'bin.cpp', size: 8, etag: 'e4', lastModified: new Date() },
                ],
            });
            storageStore.set('problem/system/1001/testdata/std.cpp', Buffer.from('int main(){}\r\n'));
            storageStore.set('problem/system/1001/testdata/sol.py', Buffer.from('print(1+2)\n'));
            storageStore.set('problem/system/1001/testdata/bin.cpp', Buffer.from([0x7f, 0x45, 0x00, 0x46]));

            const cpp = await selfCheckMod.loadReferenceSolutionFromTestdata({
                pdoc,
                ddoc: { langs: '' },
                actor: author,
                filename: 'std.cpp',
            });
            assert.equal(cpp.code, 'int main(){}\n');
            assert.equal(cpp.lang, 'cc.cc17o2');
            assert.equal(cpp.suggestedLang, 'cc.cc17o2');

            const py = await selfCheckMod.loadReferenceSolutionFromTestdata({
                pdoc,
                ddoc: { langs: '' },
                actor: author,
                filename: 'sol.py',
            });
            assert.equal(py.lang, 'py.py3');

            for (const bad of ['../std.cpp', 'sub/std.cpp', 'a\\b.cpp', 'config.yaml', 'CONFIG.YML', '.', '..', '']) {
                await expectLocalizedRejects(
                    () => selfCheckMod.loadReferenceSolutionFromTestdata({ pdoc, ddoc: { langs: '' }, actor: author, filename: bad }),
                    /测试数据文件名无效/,
                );
            }
            await expectLocalizedRejects(
                () => selfCheckMod.loadReferenceSolutionFromTestdata({ pdoc, ddoc: { langs: '' }, actor: author, filename: 'missing.cpp' }),
                /测试数据中不存在文件/,
            );
            await expectLocalizedRejects(
                () => selfCheckMod.loadReferenceSolutionFromTestdata({ pdoc, ddoc: { langs: '' }, actor: author, filename: 'bin.cpp' }),
                /二进制内容/,
            );
        });
    });

    describe('dual-channel execution, checker modes, manager restrictions & structured templates', () => {
        it('runs both verify + pretest channels atomically, normalizes pretest input, reconciles terminal results without bumping structureRevision', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const pdoc = makeProgrammingProblem({ structureRevision: 5, structureLockedAt: new Date() });
            putProblem(pdoc);

            const run = await selfCheckMod.runProblemSelfCheck({
                pdoc,
                ddoc: { langs: '' },
                actor: author,
                scope: 'all',
                lang: 'cc.cc17o2',
                code: 'int main(){return 0;}',
            });

            assert.equal(run.ok, true);
            assert.equal(run.summary.status, 'running');
            assert.equal(run.detail.testdata.state, 'running');
            assert.equal(run.detail.samples.state, 'running');
            assert.equal(recordAddCalls.length, 2);
            assert.equal(recordAddCalls[0].args.type, 'verify');
            assert.equal(recordAddCalls[1].args.type, 'pretest');
            assert.deepEqual(recordAddCalls[1].args.input, ['1 2\n']);

            // Simulate judge finishing both records
            const tdRecord = recordStore.get(run.testdataRid!)!;
            tdRecord.status = STATUS.STATUS_ACCEPTED;
            tdRecord.score = 100;
            tdRecord.judgeAt = new Date();
            tdRecord.testCases = [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 100, time: 12, memory: 2048, message: 'ok' } as any];

            const spRecord = recordStore.get(run.samplesRid!)!;
            spRecord.status = STATUS.STATUS_ACCEPTED;
            spRecord.judgeAt = new Date();
            // Simulate run.ts output: stdout='3  \n' + '\n' + stderr='' -> '3  \n\n'
            spRecord.testCases = [{ id: 1, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 1, time: 8, memory: 1024, message: '3  \n\n' } as any];

            const latestDoc = problemStore.get(keyOf('system', 1001)) as ProblemDoc;
            const statusView = await selfCheckMod.buildProblemSelfCheckStatusView(latestDoc, { langs: '' });
            assert.equal(statusView.summary.status, 'passed');
            assert.equal(statusView.detail.testdata.state, 'passed');
            assert.equal(statusView.detail.testdata.passedCount, 1);
            assert.equal(statusView.detail.samples.state, 'passed');
            assert.equal(statusView.detail.samples.items[0].passed, true);

            // Persisted back to DB without touching structureRevision
            const persisted = problemStore.get(keyOf('system', 1001))!;
            assert.equal(persisted.authorSelfCheck.status, 'passed');
            assert.equal(persisted.structureRevision, 5);
        });

        it('enforces strict checker output matching vs custom checker manual_review', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });

            // Strict checker fails on trailing space
            const strictDoc = makeProgrammingProblem({
                config: 'time: 1000ms\nmemory: 256m\nchecker_type: strict\n',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(strictDoc);
            const strictRun = await selfCheckMod.runProblemSelfCheck({ pdoc: strictDoc, ddoc: { langs: '' }, actor: author, scope: 'all' });
            recordStore.get(strictRun.testdataRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(strictRun.samplesRid!)!.status = STATUS.STATUS_ACCEPTED;
            // stdout = '3 \n' -> run.ts message = '3 \n\n'
            recordStore.get(strictRun.samplesRid!)!.testCases = [{ id: 1, status: STATUS.STATUS_ACCEPTED, time: 5, memory: 100, message: '3 \n\n' } as any];

            const strictStatus = await selfCheckMod.buildProblemSelfCheckStatusView(
                problemStore.get(keyOf('system', 1001)) as ProblemDoc,
                { langs: '' },
            );
            assert.equal(strictStatus.checkerMode, 'strict');
            assert.equal(strictStatus.detail.samples.state, 'failed');
            assert.equal(strictStatus.detail.samples.items[0].passed, false);
            assert.equal(strictStatus.summary.status, 'failed');

            // Custom testlib checker enters manual_review and keeps overall status passed when testdata passes
            const customDoc = makeProgrammingProblem({
                docId: 1002,
                config: 'time: 1000ms\nmemory: 256m\nchecker_type: testlib\nchecker: spj.cpp\n',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(customDoc);
            const author2 = makeActor({ _id: 100, _authoredPids: new Set([1002]) });
            const customRun = await selfCheckMod.runProblemSelfCheck({ pdoc: customDoc, ddoc: { langs: '' }, actor: author2, scope: 'all' });
            recordStore.get(customRun.testdataRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(customRun.samplesRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(customRun.samplesRid!)!.testCases = [{ id: 1, status: STATUS.STATUS_ACCEPTED, time: 5, memory: 100, message: 'alternate-valid\n\n' } as any];

            const customStatus = await selfCheckMod.buildProblemSelfCheckStatusView(
                problemStore.get(keyOf('system', 1002)) as ProblemDoc,
                { langs: '' },
            );
            assert.equal(customStatus.checkerMode, 'custom');
            assert.equal(customStatus.detail.samples.state, 'manual_review');
            assert.equal(customStatus.detail.samples.items[0].manualReview, true);
            assert.equal(customStatus.summary.status, 'passed');
        });

        it('handles missing testdata (incomplete) and no samples (passed), and rejects empty testdata+samples', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001, 1002, 1003]) });

            // Samples only, no testdata -> incomplete
            const samplesOnly = makeProgrammingProblem({
                docId: 1001,
                data: [],
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(samplesOnly);
            const r1 = await selfCheckMod.runProblemSelfCheck({ pdoc: samplesOnly, ddoc: { langs: '' }, actor: author, scope: 'all' });
            assert.equal(r1.testdataRid, undefined);
            assert.ok(r1.samplesRid);
            assert.equal(r1.detail.testdata.state, 'missing');
            recordStore.get(r1.samplesRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(r1.samplesRid!)!.testCases = [{ id: 1, status: STATUS.STATUS_ACCEPTED, time: 1, memory: 1, message: '3\n\n' } as any];
            const s1 = await selfCheckMod.buildProblemSelfCheckStatusView(problemStore.get(keyOf('system', 1001)) as ProblemDoc, { langs: '' });
            assert.equal(s1.detail.samples.state, 'passed');
            assert.equal(s1.summary.status, 'incomplete');

            // Testdata only, no samples -> passed
            const testdataOnly = makeProgrammingProblem({
                docId: 1002,
                content: 'No samples here.',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(testdataOnly);
            const r2 = await selfCheckMod.runProblemSelfCheck({ pdoc: testdataOnly, ddoc: { langs: '' }, actor: author, scope: 'all' });
            assert.ok(r2.testdataRid);
            assert.equal(r2.samplesRid, undefined);
            assert.equal(r2.detail.samples.state, 'no_samples');
            recordStore.get(r2.testdataRid!)!.status = STATUS.STATUS_ACCEPTED;
            const s2 = await selfCheckMod.buildProblemSelfCheckStatusView(problemStore.get(keyOf('system', 1002)) as ProblemDoc, { langs: '' });
            assert.equal(s2.summary.status, 'passed');

            // Neither testdata nor samples -> rejected
            const emptyDoc = makeProgrammingProblem({
                docId: 1003,
                data: [],
                content: 'No samples.',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(emptyDoc);
            await expectLocalizedRejects(
                () => selfCheckMod.runProblemSelfCheck({ pdoc: emptyDoc, ddoc: { langs: '' }, actor: author, scope: 'all' }),
                /尚未配置测试数据和样例/,
            );
        });

        it('forbids namespace manager from modifying code/lang during run_self_check while allowing read-only execution', async () => {
            const manager = makeActor({ _id: 200, _pidNamespaceManagerIds: new Set(['builtin:self']) });
            const pdoc = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){return 0;}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(pdoc);

            await expectLocalizedRejects(
                () =>
                    selfCheckMod.runProblemSelfCheck({
                        pdoc,
                        ddoc: { langs: '' },
                        actor: manager,
                        scope: 'all',
                        lang: 'cc.cc17o2',
                        code: 'int main(){return 1;}',
                    }),
                /当前角色无权修改标程/,
                'ForbiddenError',
            );
            await expectLocalizedRejects(
                () =>
                    selfCheckMod.saveProblemReferenceSolution({
                        pdoc,
                        ddoc: { langs: '' },
                        actor: manager,
                        lang: 'cc.cc17o2',
                        code: 'int main(){return 1;}',
                    }),
                /当前角色无权修改标程/,
                'ForbiddenError',
            );

            // Manager running without modified code/lang succeeds
            const ok = await selfCheckMod.runProblemSelfCheck({ pdoc, ddoc: { langs: '' }, actor: manager, scope: 'all' });
            assert.equal(ok.ok, true);
            assert.equal(ok.summary.status, 'running');

            // Verifier (view_data) collaborator is strictly forbidden from saving reference solution
            const verifier = makeActor({
                _id: 300,
                _permitPids: new Set([1001]),
                _problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement', 'view_data', 'submit_verify'])]]),
            });
            await expectLocalizedRejects(
                () =>
                    selfCheckMod.saveProblemReferenceSolution({
                        pdoc,
                        ddoc: { langs: '' },
                        actor: verifier,
                        lang: 'cc.cc17o2',
                        code: 'int main(){return 2;}',
                    }),
                /当前角色无权修改标程/,
                'ForbiddenError',
            );
        });

        it('extracts region maps from config.template.source for function and compile program_fill problems', async () => {
            const admin = makeActor({ _id: 1, isAdmin: true });
            const fnDoc = makeFunctionProblem();
            putProblem(fnDoc);

            const fnRun = await selfCheckMod.runProblemSelfCheck({ pdoc: fnDoc, ddoc: { langs: '' }, actor: admin, scope: 'all' });
            assert.equal(fnRun.ok, true);
            assert.equal(recordAddCalls[0].lang, 'cc.cc17o2');
            assert.deepEqual(JSON.parse(recordAddCalls[0].code), { r_addFuncRegion0001: '    return a + b;' });
            assert.equal(recordAddCalls[1].args.type, 'pretest');
            assert.deepEqual(JSON.parse(recordAddCalls[1].code), { r_addFuncRegion0001: '    return a + b;' });

            const fillDoc = makeCompileFillProblem();
            putProblem(fillDoc);
            recordAddCalls.length = 0;
            const fillRun = await selfCheckMod.runProblemSelfCheck({ pdoc: fillDoc, ddoc: { langs: '' }, actor: admin, scope: 'all' });
            assert.equal(fillRun.ok, true);
            assert.deepEqual(JSON.parse(recordAddCalls[0].code), {
                r_fillLineReg00001: '    std::cout << (a + b) << "\\n";',
            });

            // Draft code-evaluation problem is rejected before creating records
            const draftFn = makeFunctionProblem({ docId: 2003, codeEvaluationStatus: 'draft' });
            await expectLocalizedRejects(
                () => selfCheckMod.runProblemSelfCheck({ pdoc: draftFn, ddoc: { langs: '' }, actor: admin, scope: 'all' }),
                /草稿尚未完成/,
            );
        });

        it('preserves the other channel on single-channel re-run when its fingerprints still match', async () => {
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const pdoc = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(pdoc);

            const initial = await selfCheckMod.runProblemSelfCheck({ pdoc, ddoc: { langs: '' }, actor: author, scope: 'all' });
            recordStore.get(initial.testdataRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(initial.testdataRid!)!.score = 100;
            recordStore.get(initial.samplesRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(initial.samplesRid!)!.testCases = [{ id: 1, status: STATUS.STATUS_ACCEPTED, time: 3, memory: 100, message: '3\n\n' } as any];

            await selfCheckMod.buildProblemSelfCheckStatusView(problemStore.get(keyOf('system', 1001)) as ProblemDoc, { langs: '' });

            // Modify ONLY sample output -> re-run samples only -> testdata should be preserved!
            const storedAfterPass = problemStore.get(keyOf('system', 1001)) as ProblemDoc;
            storedAfterPass.content = '```input1\n2 3\n```\n```output1\n5\n```';
            putProblem(storedAfterPass);

            const sampleOnlyRun = await selfCheckMod.runProblemSelfCheck({
                pdoc: storedAfterPass,
                ddoc: { langs: '' },
                actor: author,
                scope: 'samples',
            });
            assert.equal(sampleOnlyRun.testdataRid, undefined);
            assert.ok(sampleOnlyRun.samplesRid);
            assert.equal(sampleOnlyRun.detail.testdata.state, 'passed');
            assert.equal(sampleOnlyRun.detail.testdata.rid, initial.testdataRid);

            recordStore.get(sampleOnlyRun.samplesRid!)!.status = STATUS.STATUS_ACCEPTED;
            recordStore.get(sampleOnlyRun.samplesRid!)!.testCases = [{ id: 1, status: STATUS.STATUS_ACCEPTED, time: 3, memory: 100, message: '5\n\n' } as any];

            const finalStatus = await selfCheckMod.buildProblemSelfCheckStatusView(
                problemStore.get(keyOf('system', 1001)) as ProblemDoc,
                { langs: '' },
            );
            assert.equal(finalStatus.summary.status, 'passed');
            assert.deepEqual(finalStatus.summary.staleReasons, []);
        });
    });

    describe('4-factor SHA-256 fingerprints & exact stale reasons', () => {
        it('does not invalidate on title/prose/hint/tag changes, and reports exact labels for each changed factor', async () => {
            const base = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            const fpBase = selfCheckMod.computeSelfCheckFingerprints(base);

            // Editing title, description prose, hints, tags, difficulty -> zero fingerprint changes
            const proseEdited = makeProgrammingProblem({
                title: '全新的标题',
                tag: ['入门', '模拟', '签到'],
                difficulty: 5,
                content: '## 题目背景\n新增背景\n## 题目描述\n修改描述文本。\n\n```input1\n1 2\n```\n\n```output1\n3\n```\n## 提示\n新增提示\n',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            assert.deepEqual(
                selfCheckMod.computeSelfCheckStaleReasons(fpBase, selfCheckMod.computeSelfCheckFingerprints(proseEdited)),
                [],
            );

            // 1. Solution changed -> ['标程']
            const solChanged = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){return 1;}', updatedAt: new Date(), updatedBy: 100 },
            });
            assert.deepEqual(
                selfCheckMod.computeSelfCheckStaleReasons(fpBase, selfCheckMod.computeSelfCheckFingerprints(solChanged)),
                ['标程'],
            );

            // 2. Testdata file changed -> ['测试数据']
            const dataChanged = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
                data: [
                    { _id: '1', name: 'config.yaml', size: 48, etag: 'cfg-1', lastModified: new Date() },
                    { _id: '2', name: '1.in', size: 9, etag: 'in-2', lastModified: new Date() },
                    { _id: '3', name: '1.out', size: 2, etag: 'out-1', lastModified: new Date() },
                    { _id: '4', name: 'std.cpp', size: 64, etag: 'std-1', lastModified: new Date() },
                ],
            });
            assert.deepEqual(
                selfCheckMod.computeSelfCheckStaleReasons(fpBase, selfCheckMod.computeSelfCheckFingerprints(dataChanged)),
                ['测试数据'],
            );

            // 3. Samples changed -> ['样例']
            const sampleChanged = makeProgrammingProblem({
                content: '## 题目描述\n求两数之和。\n\n```input1\n1 2\n```\n\n```output1\n4\n```\n',
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            assert.deepEqual(
                selfCheckMod.computeSelfCheckStaleReasons(fpBase, selfCheckMod.computeSelfCheckFingerprints(sampleChanged)),
                ['样例'],
            );

            // 4. Limits / checker changed (even when config.yaml size/etag changes in data!) -> ONLY ['时空限制与判题器']
            const limitsChanged = makeProgrammingProblem({
                config: 'time: 2000ms\nmemory: 256m\nchecker_type: strict\n',
                data: [
                    { _id: '1', name: 'config.yaml', size: 55, etag: 'cfg-2', lastModified: new Date() },
                    { _id: '2', name: '1.in', size: 4, etag: 'in-1', lastModified: new Date() },
                    { _id: '3', name: '1.out', size: 2, etag: 'out-1', lastModified: new Date() },
                    { _id: '4', name: 'std.cpp', size: 64, etag: 'std-1', lastModified: new Date() },
                ],
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){}', updatedAt: new Date(), updatedBy: 100 },
            });
            assert.deepEqual(
                selfCheckMod.computeSelfCheckStaleReasons(fpBase, selfCheckMod.computeSelfCheckFingerprints(limitsChanged)),
                ['时空限制与判题器'],
            );
        });

        it('batch-loads summaries for ProblemReviewHandler with live stale detection', async () => {
            const pdoc = makeProgrammingProblem({
                docId: 1010,
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){return 0;}', updatedAt: new Date(), updatedBy: 100 },
            });
            const oldFp = selfCheckMod.computeSelfCheckFingerprints(pdoc);
            pdoc.authorSelfCheck = {
                status: 'passed',
                runId: 'sc_review_1',
                runAt: new Date('2026-05-01T00:00:00Z'),
                runBy: 100,
                lang: 'cc.cc17o2',
                checkerMode: 'default',
                fingerprints: oldFp,
                testdata: { state: 'passed', status: STATUS.STATUS_ACCEPTED, score: 100, passedCount: 1, totalCount: 1 },
                samples: { state: 'passed', status: STATUS.STATUS_ACCEPTED, items: [] },
                updatedAt: new Date('2026-05-01T00:00:00Z'),
            };
            // Now change time limit to make it stale
            pdoc.config = 'time: 500ms\nmemory: 256m\nchecker_type: default\n';
            putProblem(pdoc);

            const summaries = await selfCheckMod.loadProblemSelfCheckSummariesByDocId('system', [1010]);
            assert.ok(summaries['1010']);
            assert.equal(summaries['1010'].status, 'stale');
            assert.deepEqual(summaries['1010'].staleReasons, ['时空限制与判题器']);
            assert.equal(summaries['1010'].lastRunByName, 'author100');
            assert.equal(summaries['1010'].hasReferenceSolution, true);
            assert.equal(summaries['1010'].hasTestdata, true);
            assert.equal(summaries['1010'].sampleCount, 1);
        });

        it('omits unsupported problem kinds from loadProblemSelfCheckSummariesByDocId without fetching or persisting records', async () => {
            const supportedDoc = makeProgrammingProblem({ docId: 1020 });
            const staleRunRid = new ObjectId();
            recordStore.set(staleRunRid.toHexString(), {
                _id: staleRunRid,
                domainId: 'system',
                pid: 1021,
                uid: 100,
                lang: 'cc.cc17o2',
                code: '',
                status: STATUS.STATUS_ACCEPTED,
                score: 100,
                time: 10,
                memory: 128,
                judgeTexts: [],
                compilerTexts: [],
                testCases: [],
                judger: null as any,
                judgeAt: new Date(),
                rejudged: false,
            } as RecordDoc);
            const singleDoc = makeProgrammingProblem({
                docId: 1021,
                problemKind: 'single',
                config: { type: 'objective' } as any,
                authorSelfCheck: {
                    status: 'running',
                    runId: 'sc_unsupported_1',
                    runAt: new Date('2026-05-01T00:00:00Z'),
                    runBy: 100,
                    lang: 'cc.cc17o2',
                    checkerMode: 'default',
                    fingerprints: { solution: 'a', testdata: 'b', samples: 'c', limits: 'd' },
                    testdata: { state: 'running', rid: staleRunRid },
                    samples: { state: 'no_samples', items: [] },
                    updatedAt: new Date('2026-05-01T00:00:00Z'),
                },
            });
            const subjectiveDoc = makeProgrammingProblem({ docId: 1022, problemKind: 'subjective', config: '' });
            const textFillDoc = makeProgrammingProblem({
                docId: 1023,
                problemKind: 'program_fill',
                config: { type: 'program_fill', mode: 'text' } as any,
            });
            const referencedDoc = makeProgrammingProblem({
                docId: 1024,
                reference: { domainId: 'other', pid: 9 },
            });
            const submitAnswerDoc = makeProgrammingProblem({
                docId: 1025,
                config: 'type: submit_answer\n',
            });
            const remoteJudgeDoc = makeProgrammingProblem({
                docId: 1026,
                config: 'type: remote_judge\n',
            });

            for (const doc of [supportedDoc, singleDoc, subjectiveDoc, textFillDoc, referencedDoc, submitAnswerDoc, remoteJudgeDoc]) {
                putProblem(doc);
            }

            const summaries = await selfCheckMod.loadProblemSelfCheckSummariesByDocId('system', [1020, 1021, 1022, 1023, 1024, 1025, 1026]);
            assert.deepEqual(Object.keys(summaries), ['1020']);
            assert.equal(summaries['1020'].status, 'not_run');
            assert.equal(recordGetMultiCalls.length, 0);
            assert.equal(updateOneCalls.length, 0);

            // Single-problem summary helper also returns undefined for unsupported problems
            const singleSummary = await selfCheckMod.loadProblemSelfCheckSummary('system', 1021);
            assert.equal(singleSummary, undefined);
            assert.equal(recordGetMultiCalls.length, 0);
            assert.equal(updateOneCalls.length, 0);

            // Direct self-check page view still renders supported: false + unsupportedReason
            const pageView = await selfCheckMod.buildProblemSelfCheckPageView(singleDoc, { langs: '' });
            assert.equal(pageView.supported, false);
            assert.equal(pageView.unsupportedReason, '客观题不支持标程与自检');
        });
    });

    describe('HTTP handlers, route registration & ProblemDetailHandler anti-leakage', () => {
        function loadProblemHandlerModule() {
            const noopDec = () => (_t: unknown, _k: string, d: PropertyDescriptor) => d;
            class BaseHandler {}
            const fakeServer = {
                Handler: BaseHandler,
                param: realParam,
                post: noopDec,
                query: noopDec,
                route: noopDec,
                Query: (_s: unknown, r: unknown) => r,
                Types: realTypes,
            };
            const handlerPath = require.resolve('../src/handler/problem.ts');
            const prevLoad = Module._load;
            Module._load = function patchedHandlerLoad(request: string, parent: NodeModule, isMain: boolean) {
                if (request === '../service/db' || request === './db') {
                    return {
                        __esModule: true,
                        default: {
                            collection: (name: string) =>
                                name === 'document'
                                    ? fakeDocumentColl
                                    : {
                                          createIndex() {},
                                          find: () => makeCursor([]),
                                          findOne: async () => null,
                                          updateOne: async () => ({ matchedCount: 0, modifiedCount: 0 }),
                                      },
                        },
                    };
                }
                if (request === '../service/bus' || request === './bus') {
                    return {
                        __esModule: true,
                        default: { parallel: async () => undefined, on() {}, emit() {}, broadcast() {} },
                        parallelAllSettled: async (items: unknown[]) => items,
                    };
                }
                if (request === '../service/server') return fakeServer;
                if (request === './contest') return { ContestDetailBaseHandler: BaseHandler, canBrowseAssignRestrictedContests: async () => false };
                if (request === '../model/record' || request === './record') return { __esModule: true, default: fakeRecordModel };
                if (request === '../model/storage' || request === './storage') return { __esModule: true, default: fakeStorage };
                if (request === '../model/user' || request === './user') return { __esModule: true, default: fakeUser };
                if (request === '../model/setting' || request === './setting') {
                    return { __esModule: true, langs: fakeLangs, SETTINGS_BY_KEY: { codeLang: { range: {} } } };
                }
                if (request === '../model/system' || request === './system') return { __esModule: true, default: fakeSystem };
                if (request === '../model/domain' || request === './domain') {
                    return { __esModule: true, default: { get: async () => ({ _id: 'system', namespaces: {} }) } };
                }
                if (request === '../model/problem') return problemModelMod;
                if (request === '../model/problem-access') return problemAccessMod;
                if (request === '../lib/problem-self-check') return selfCheckMod;
                return prevLoad.call(this, request, parent, isMain);
            };
            try {
                delete require.cache[handlerPath];
                return require(handlerPath) as typeof import('../src/handler/problem');
            } finally {
                Module._load = prevLoad;
            }
        }

        it('registers self-check routes, enforces ACL on prepare(), strips private fields from response pdoc, and serves GET/POST/status', async () => {
            const handlerMod = loadProblemHandlerModule();
            const routes: Array<{ name: string; path: string; cls: unknown }> = [];
            await handlerMod.apply({
                Route(name: string, path: string, cls: unknown) {
                    routes.push({ name, path, cls });
                },
                async inject() {
                    return undefined;
                },
            } as any);

            assert.ok(routes.some((r) => r.name === 'problem_self_check' && r.path === '/p/:pid/self-check'));
            assert.ok(routes.some((r) => r.name === 'problem_self_check_status' && r.path === '/p/:pid/self-check/status'));

            // Configure ACL loader stub on global.Hydro.model for linearized getSelfCheckAuthorized
            const aclByUid = new Map<number, any>([
                [
                    100,
                    {
                        permitPids: new Set([1001]),
                        authoredPids: new Set([1001]),
                        maintainedPids: new Set<number>(),
                        dataContributionPids: new Set<number>(),
                        tagContributionPids: new Set<number>(),
                        fencedPids: new Set<number>(),
                        ownsLegacyProblems: false,
                    },
                ],
                [
                    200,
                    {
                        permitPids: new Set<number>(),
                        authoredPids: new Set<number>(),
                        maintainedPids: new Set<number>(),
                        dataContributionPids: new Set<number>(),
                        tagContributionPids: new Set<number>(),
                        fencedPids: new Set<number>(),
                        ownsLegacyProblems: false,
                    },
                ],
                [
                    300,
                    {
                        permitPids: new Set([1001]),
                        authoredPids: new Set<number>(),
                        maintainedPids: new Set<number>(),
                        dataContributionPids: new Set<number>(),
                        tagContributionPids: new Set<number>(),
                        problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement'])]]),
                        fencedPids: new Set<number>(),
                        ownsLegacyProblems: false,
                    },
                ],
                [
                    305,
                    {
                        permitPids: new Set([1001]),
                        authoredPids: new Set<number>(),
                        maintainedPids: new Set<number>(),
                        dataContributionPids: new Set<number>(),
                        tagContributionPids: new Set<number>(),
                        problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement', 'view_data', 'submit_verify'])]]),
                        fencedPids: new Set<number>(),
                        ownsLegacyProblems: false,
                    },
                ],
            ]);
            const nsAclByUid = new Map<number, any>([
                [100, { authorNamespaceIds: new Set(['builtin:self']), managerNamespaceIds: new Set<string>(), editAllNamespaceIds: new Set<string>() }],
                [200, { authorNamespaceIds: new Set<string>(), managerNamespaceIds: new Set(['builtin:self']), editAllNamespaceIds: new Set<string>() }],
                [300, { authorNamespaceIds: new Set<string>(), managerNamespaceIds: new Set<string>(), editAllNamespaceIds: new Set<string>() }],
                [305, { authorNamespaceIds: new Set<string>(), managerNamespaceIds: new Set<string>(), editAllNamespaceIds: new Set<string>() }],
            ]);
            (global as any).Hydro.model.permits = {
                async prepareProblemWriteClaim() {
                return undefined;
            },
                async loadAclForUser(_domainId: string, uid: number) {
                    return aclByUid.get(uid);
                },
            };
            (global as any).Hydro.model.pidNamespaces = {
                async loadAclForUser(_domainId: string, uid: number) {
                    return nsAclByUid.get(uid);
                },
            };

            const pdoc = makeProgrammingProblem({
                referenceSolution: { lang: 'cc.cc17o2', code: 'int main(){return 0;}', updatedAt: new Date(), updatedBy: 100 },
            });
            putProblem(pdoc);

            const makeHandlerInstance = (Cls: any, actor: any) => {
                const inst = new Cls();
                Object.assign(inst, {
                    user: actor,
                    domain: { _id: 'system', langs: '' },
                    pdoc: { ...pdoc },
                    response: { body: {} },
                    request: { body: {} },
                    translate: (m: string) => m,
                    limitRate: async () => undefined,
                });
                return inst;
            };

            // Statement-only viewer is denied on both ProblemSelfCheckHandler and ProblemSelfCheckStatusHandler
            const viewerOnly = makeActor({
                _id: 300,
                _permitPids: new Set([1001]),
                _problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement'])]]),
            });
            await assert.rejects(() => makeHandlerInstance(handlerMod.ProblemSelfCheckHandler, viewerOnly).prepare());
            await assert.rejects(() => makeHandlerInstance(handlerMod.ProblemSelfCheckStatusHandler, viewerOnly).prepare());

            // Verifier (view_data) can view and run self-check, cannot save referenceSolution
            const verifier = makeActor({
                _id: 305,
                _permitPids: new Set([1001]),
                _problemCapabilitiesByPid: new Map([[1001, new Set(['view_statement', 'view_data', 'submit_verify'])]]),
            });
            const verifierHandler = makeHandlerInstance(handlerMod.ProblemSelfCheckHandler, verifier);
            await verifierHandler.prepare();
            await verifierHandler.get();
            assert.equal(verifierHandler.response.body.problemAuthoringCapabilities.canViewSelfCheck, true);
            assert.equal(verifierHandler.response.body.problemAuthoringCapabilities.canRunSelfCheck, true);
            assert.equal(verifierHandler.response.body.problemAuthoringCapabilities.canEditReferenceSolution, false);
            await assert.rejects(() => verifierHandler.postSaveReferenceSolution('cc.cc17o2', 'int main(){return 1;}'));

            // Author succeeds on GET /p/:pid/self-check; response.body.pdoc has NO referenceSolution/authorSelfCheck
            const author = makeActor({ _id: 100, _authoredPids: new Set([1001]) });
            const getHandler = makeHandlerInstance(handlerMod.ProblemSelfCheckHandler, author);
            await getHandler.prepare();
            await getHandler.get();
            assert.equal(getHandler.response.template, 'problem_self_check.html');
            assert.equal('referenceSolution' in getHandler.response.body.pdoc, false);
            assert.equal('authorSelfCheck' in getHandler.response.body.pdoc, false);
            assert.equal(getHandler.response.body.problemAuthoringCapabilities.canViewSelfCheck, true);
            assert.equal(getHandler.response.body.problemAuthoringCapabilities.canEditReferenceSolution, true);
            assert.equal(getHandler.response.body.problemAuthoringCapabilities.canRunSelfCheck, true);
            assert.equal(getHandler.response.body.selfCheck.supported, true);
            assert.equal(getHandler.response.body.selfCheck.referenceSolution.code, 'int main(){return 0;}');
            assert.deepEqual(getHandler.response.body.selfCheck.testdataCodeFiles, [{ name: 'std.cpp', size: 64 }]);

            // Namespace manager can view & run saved solution, cannot edit or pass modified code
            const manager = makeActor({ _id: 200, _pidNamespaceManagerIds: new Set(['builtin:self']) });
            const mgrHandler = makeHandlerInstance(handlerMod.ProblemSelfCheckHandler, manager);
            await mgrHandler.prepare();
            await mgrHandler.get();
            assert.equal(mgrHandler.response.body.problemAuthoringCapabilities.canViewSelfCheck, true);
            assert.equal(mgrHandler.response.body.problemAuthoringCapabilities.canEditReferenceSolution, false);
            assert.equal(mgrHandler.response.body.problemAuthoringCapabilities.canRunSelfCheck, true);

            await assert.rejects(() => mgrHandler.postRunSelfCheck('system', 'all', 'cc.cc17o2', 'int main(){return 9;}'));
            await mgrHandler.postRunSelfCheck('system', 'all');
            assert.equal(mgrHandler.response.body.ok, true);
            assert.equal(mgrHandler.response.body.summary.status, 'running');

            // Status polling endpoint returns expected JSON contract
            const statusHandler = makeHandlerInstance(handlerMod.ProblemSelfCheckStatusHandler, manager);
            await statusHandler.prepare();
            await statusHandler.get();
            assert.equal(statusHandler.response.body.ok, true);
            assert.equal(statusHandler.response.body.summary.status, 'running');
            assert.equal(statusHandler.response.body.hasTestdata, true);
            assert.equal(statusHandler.response.body.testdataCount, 1);
            assert.equal(statusHandler.response.body.checkerMode, 'default');

            // Clearing via HTTP body { code: '' } works even when decorator normalizes empty string param to undefined
            const clearHandler = makeHandlerInstance(handlerMod.ProblemSelfCheckHandler, author);
            clearHandler.request.body = { operation: 'save_reference_solution', lang: 'cc.cc17o2', code: '' };
            await clearHandler.prepare();
            await clearHandler.postSaveReferenceSolution('system', 'cc.cc17o2', undefined, false);
            assert.equal(clearHandler.response.body.ok, true);
            assert.equal(clearHandler.response.body.cleared, true);
            assert.equal(clearHandler.response.body.referenceSolution, null);
        });

        it('restricts ProblemSelfCheckHandler POST to self-check operations and rejects all POST requests on ProblemSelfCheckStatusHandler', async () => {
            const handlerMod = loadProblemHandlerModule();

            const makePostHandler = (Cls: any, body: Record<string, unknown>, args: Record<string, unknown> = {}) => {
                const inst = new Cls();
                Object.assign(inst, {
                    request: { body },
                    args,
                    response: { body: {} },
                });
                return inst;
            };

            // Explicit self-check operations pass the POST gate
            for (const op of ['save_reference_solution', 'load_from_testdata', 'run_self_check']) {
                const h = makePostHandler(handlerMod.ProblemSelfCheckHandler, { operation: op });
                await h.post();
            }

            // Inherited ProblemDetailHandler operations, unknown operations, missing operation, and query-spoofed operations are rejected
            for (const body of [
                { operation: 'delete' },
                { operation: 'rejudge' },
                { operation: 'star' },
                { operation: 'reaction' },
                { operation: 'unknown_op' },
                { operation: '' },
                {},
            ]) {
                const h = makePostHandler(handlerMod.ProblemSelfCheckHandler, body, { operation: 'run_self_check' });
                await assert.rejects(
                    () => h.post(),
                    (err: unknown) => err instanceof Error && err.name === 'InvalidOperationError',
                );
            }

            // Status endpoint rejects every POST request (with or without operation)
            for (const body of [{}, { operation: 'delete' }, { operation: 'rejudge' }, { operation: 'star' }, { operation: 'reaction' }, { operation: 'run_self_check' }]) {
                const h = makePostHandler(handlerMod.ProblemSelfCheckStatusHandler, body);
                await assert.rejects(
                    () => h.post(),
                    (err: unknown) => err instanceof Error && err.name === 'MethodNotAllowedError',
                );
            }
        });
    });
});
