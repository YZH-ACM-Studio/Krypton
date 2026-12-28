import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, beforeEach, describe, it } from 'node:test';
import { PRIV, type TeachExportProblem } from '@hydrooj/common';
import { route } from '@hydrooj/framework/decorators';
import { Types } from '@hydrooj/framework/validator';
import { ObjectId } from 'mongodb';
import { NotFoundError, PermissionError, ProblemStructureConflictError } from '../src/error';
import type { Tdoc } from '../src/interface';
import { teachRoutes } from './helpers/teach-routes';

const domainId = 'course';
const id = new ObjectId();
const actor = { _id: 8, hasPerm: () => false, hasPriv: () => false };
const container = { domainId, docId: id, _id: id, owner: 9, rule: 'exam', pids: [1, 2] };
const localFile = { name: '图.png', etag: 'original' };
const libraryFile = { name: 'figure.webp', etag: 'original' };
const initialStatements = ['![图](file://%E5%9B%BE.png)', '![图](file://figure.webp)'];
let statements = initialStatements;
const files = new Map<string, Record<string, unknown>>([
    ['course/1', { domainId, docId: 1, hidden: true, additional_file: [localFile], data: [{ name: 'case.in' }] }],
    ['course/2', { domainId, docId: 2, hidden: true, reference: { domainId: 'library', pid: 7 } }],
    ['library/7', { domainId: 'library', docId: 7, hidden: true, additional_file: [libraryFile] }],
]);
const reads: string[] = [];
const downloads: string[] = [];
const editions: string[] = [];
let storedEtag = 'original';
let active = true;
let archived: { _id: string; statement: string; options: string[] } | undefined;

const cache = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
    const key = require.resolve(`../src/${path}.ts`);
    cache.set(key, require.cache[key]);
    require.cache[key] = { id: key, filename: key, loaded: true, exports } as NodeModule;
}
stub('service/server', { Handler: class {}, route, Types });
stub('model/contest', { RULES: { exam: {} }, get: async () => container });
stub('model/training', { get: async () => ({ ...container, kind: 'problem_set', dag: [{ pids: [2] }] }) });
stub('model/teach-collaborator', {
    teachCollaboratorDocTypeFor: (type: string) => type === 'practice' ? 40 : 30,
    getForUser: async () => ({ active, uid: actor._id, capabilities: ['view_set'] }),
});
stub('model/problem', { __esModule: true, default: {
    async getList(domain: string, pids: number[], _view: boolean, _fail: boolean, projection: string[]) {
        reads.push(`${domain}:${pids.join(',')}`);
        assert.ok(projection.includes('additional_file'));
        return Object.fromEntries(pids.map((pid) => [pid, {
            ...files.get(`${domain}/${pid}`), title: '题', problemKind: 'programming', config: { maxScore: 100 },
            content: statements[pid - 1], pid: `P50${pid}`,
        }]));
    },
    async get(domain: string, pid: number, projection: string[]) {
        assert.ok(projection.every((key) => ['domainId', 'docId', 'additional_file', 'reference'].includes(key)));
        const key = `${domain}/${pid}`;
        reads.push(key);
        return files.get(key);
    },
} });
global.Hydro ||= { model: {}, module: {}, ui: {} } as typeof global.Hydro;
stub('model/oplog', { log: async () => undefined });
stub('model/schedule', {});
stub('model/system', { __esModule: true, default: { get: (key: string) => key === 'server.url' ? 'https://oj.example/' : undefined } });
stub('model/domain', { __esModule: true, default: {
    get: async (domain: string) => ({ _id: domain, host: ['course.example:8443'] }),
} });
stub('service/db', { __esModule: true, default: { collection: (name: string) => name === 'contest.issuedStatements' ? {
    find(query: { domainId: string; tid: ObjectId; _id: { $in: string[] } }) {
        assert.equal(query.domainId, domainId);
        assert.equal(query.tid, id);
        assert.deepEqual(query._id.$in, [archived?._id]);
        return { toArray: async () => [archived] };
    },
} : ({
    find(query: { path: { $in: string[] }; autoDelete: null }) {
        assert.equal(query.autoDelete, null);
        return { toArray: async () => query.path.$in.map((path) => ({ path, etag: storedEtag })) };
    },
    async findOneAndUpdate(query: { path: string; autoDelete: null; etag?: string }) {
        assert.equal(query.autoDelete, null);
        if (query.etag !== undefined) {
            editions.push(query.etag);
            if (query.etag !== storedEtag) return null;
            return { _id: 'current', link: 'issued-blob', size: 5 };
        }
        return { _id: query.path, size: 5, etag: storedEtag };
    },
}) } });
stub('service/storage', { __esModule: true, default: {
    async get(key: string) { downloads.push(key); return Buffer.from('image'); },
} });
after(() => {
    for (const [key, old] of cache) {
        if (old) require.cache[key] = old;
        else delete require.cache[key];
    }
});

const { routeNamed } = teachRoutes<{ get(args: { domainId: string }): Promise<void> }>(require('../src/handler/teach-paper-file.ts'));
const { loadExportProblems } = require('../src/lib/teach-student-export-content') as typeof import('../src/lib/teach-student-export-content');
async function capture() {
    const docs = await loadExportProblems(container as Tdoc, [1, 2], true, true);
    return Array.from(docs.values(), ({ statement }) => {
        const match = statement.match(/\/edition\/([a-f0-9]{64}|unverified)\/file\//);
        assert.ok(match, statement);
        assert.doesNotMatch(statement, /original|library/);
        return match[1];
    });
}

async function oldWordExport(statement: string, options: string[]) {
    const { restoreIssuedStatements } = require('../src/lib/issued-paper') as typeof import('../src/lib/issued-paper');
    const doc = { domainId, tid: id, pid: 1, kind: 'single', title: '原题', displayPid: 'P501', statement, options };
    const version = createHash('sha256').update(JSON.stringify(Object.values(doc))).digest('hex');
    archived = { ...doc, _id: version };
    const problem: TeachExportProblem = {
        pid: 1, kind: 'single', title: '现题', score: 5, maxScore: 5, status: 'answered',
        paper: { statement: '', options: null, answer: 'A', submissions: [] },
    };
    await restoreIssuedStatements(container as Tdoc, [{ issuedStatements: { 1: version }, problems: [problem] }]);
    assert.deepEqual(archived, { ...doc, _id: version });
    assert.equal(problem.paper?.statementSource, 'issued');
    return problem.paper!;
}
async function download(params: Record<string, string> = {}, domain = domainId) {
    const entry = routeNamed(params.edition ? 'teach_issued_paper_file' : 'teach_paper_file');
    assert.equal(entry.path, params.edition
        ? '/teach/:type/:id/paper/:pid/edition/:edition/file/:filename' : '/teach/:type/:id/paper/:pid/file/:filename');
    assert.deepEqual(entry.extras, [PRIV.PRIV_USER_PROFILE]);
    const headers = new Map<string, string>();
    await entry.HandlerClass.prototype.get.call({
        user: actor,
        domain: { _id: domain },
        request: {
            params: { type: 'exam', id: id.toHexString(), pid: '1', filename: '图.png', ...params },
            query: { type: 'testdata', domainId: 'other' },
        },
        response: { addHeader(key: string, value: string) { headers.set(key, value); } },
    }, { domainId: domain });
    assert.equal(headers.get('Cache-Control'), 'private, no-store');
}

describe('teacher paper attachments', () => {
    beforeEach(() => {
        active = true;
        statements = initialStatements;
        localFile.name = '图.png';
        storedEtag = 'original';
        localFile.etag = 'original';
        libraryFile.etag = 'original';
        reads.length = 0;
        downloads.length = 0;
        editions.length = 0;
    });
    it('binds display-number links and mixed URL encoding to the exact local and referenced attachments', async () => {
        localFile.name = '图 1.png';
        statements = [
            '![a](/d/course/p/P501/file/图%201.png?type=additional_file)',
            '![b](/p/P502/file/figure.webp)',
        ];
        const [local, ref] = await capture();
        await download({ edition: local, filename: localFile.name });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('does not bind a similarly named prefix when an attachment is missing', async () => {
        statements = ['![图](file://图.png.old)', initialStatements[1]];
        const [local] = await capture();
        assert.equal(local, 'unverified');
    });
    it('pins names in quoted image links and Markdown captions without consuming adjacent text', async () => {
        localFile.name = '图 (1).png';
        statements = [
            '![图](file://图 (1).png "题图")',
            "<img src='file://figure.webp'>",
        ];
        const [local, ref] = await capture();
        await download({ edition: local, filename: localFile.name });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
    });
    it('binds a parenthesized Markdown title separately from parentheses inside the filename', async () => {
        localFile.name = '图 (1).png';
        statements = ['![图](file://图 (1).png (示意图))', '![图](file://figure.webp (示意图))'];
        const [local, ref] = await capture();
        await download({ edition: local, filename: localFile.name });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('pins both images when a Markdown title contains escaped quotes and closing parentheses', async () => {
        statements = [
            JSON.stringify({ zh: String.raw`![图](file://图.png "图 \"A)\"")`, en: String.raw`![图](file://图.png 'A \'B\'')` }),
            String.raw`![参考图](file://figure.webp "图 \"A\"")`,
        ];
        const papers = await loadExportProblems(container as Tdoc, [1, 2], true, true);
        for (const [pid, item] of papers) {
            const base = `/teach/exam/${id}/paper/${pid}/edition/`;
            const edition = item.statement.match(/\/edition\/([a-f0-9]{64})\/file\//)?.[1];
            assert.ok(edition, item.statement);
            assert.equal(item.statement, statements[pid - 1].replaceAll('file://', `${base}${edition}/file/`));
            await download({ edition, pid: String(pid), filename: pid === 1 ? localFile.name : libraryFile.name });
        }
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('binds legacy bare attachments inside parentheses without absorbing the closing delimiter', async () => {
        localFile.name = '图(1).png';
        statements = ['看图 (file://图(1).png)', initialStatements[1]];
        const [edition] = await capture();
        await download({ edition, filename: localFile.name });
        assert.deepEqual(downloads, ['issued-blob']);
    });
    it('binds quoted Markdown titles and HTML src within each language before JSON serialization', async () => {
        statements = [
            JSON.stringify({ zh: '![图](file://图.png "示意图")', en: '<img alt="Figure" src="file://图.png">' }),
            JSON.stringify({ en: '![B](file://figure.webp "Figure")', zh: '<img src="file://figure.webp" alt="题图">' }),
        ];
        const papers = await loadExportProblems(container as Tdoc, [1, 2], true, true);
        for (const [pid, item] of papers) {
            const versions = [...item.statement.matchAll(/\/edition\/([a-f0-9]{64})\/file\//g)].map((match) => match[1]);
            assert.equal(versions.length, 2, item.statement);
            assert.equal(versions[0], versions[1]);
            assert.deepEqual(JSON.parse(item.statement.replaceAll(`/teach/exam/${id}/paper/${pid}/edition/${versions[0]}/file/`, 'file://')),
                JSON.parse(statements[pid - 1]));
            await download({ edition: versions[0], pid: String(pid), filename: pid === 1 ? localFile.name : libraryFile.name });
        }
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('routes trusted absolute bank links through issued attachments and leaves foreign URLs untouched', async () => {
        const foreign = [
            '![外部](https://oj.example.invalid/d/course/p/P501/file/图.png)',
            '![其他端口](https://oj.example:8443/d/course/p/P501/file/图.png)',
            '![其他域](https://oj.example/d/other/p/P501/file/图.png)',
            '<img src="https://other.example/p/1/file/图.png">',
        ].join('\n');
        statements = [
            `![图](https://oj.example/d/course/p/P501/file/图.png?type=additional_file#view)\n${foreign}`,
            '<IMG alt="题图" SRC = "https://course.example:8443/p/2/file/figure.webp">',
        ];
        const papers = await loadExportProblems(container as Tdoc, [1, 2], true, true);
        const [local, ref] = await capture();
        assert.equal(papers.get(1)?.statement,
            `![图](/teach/exam/${id}/paper/1/edition/${local}/file/图.png?type=additional_file#view)\n${foreign}`);
        assert.equal(papers.get(2)?.statement,
            `<IMG alt="题图" SRC = "/teach/exam/${id}/paper/2/edition/${ref}/file/figure.webp">`);
        await download({ edition: local });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
        storedEtag = 'replaced';
        await assert.rejects(download({ edition: ref, pid: '2', filename: libraryFile.name }), ProblemStructureConflictError);
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('routes protocol-relative images only for configured sites and does not reinterpret code examples', async () => {
        const literals = [
            '![站外](//other.example/d/course/p/P501/file/图.png)',
            '![无关协议](ftp://oj.example/d/course/p/P501/file/图.png)',
            '`<img src="//oj.example/p/1/file/图.png">`',
            '~~~html\n<img src="//oj.example/p/1/file/图.png">\n~~~',
        ].join('\n');
        statements = [
            `![图](//oj.example/d/course/p/P501/file/图.png)\n${literals}`,
            '<img src=//course.example:8443/p/2/file/figure.webp?type=additional_file>',
        ];
        const papers = await loadExportProblems(container as Tdoc, [1, 2], true, true);
        const [local, ref] = await capture();
        assert.equal(papers.get(1)?.statement, `![图](/teach/exam/${id}/paper/1/edition/${local}/file/图.png)\n${literals}`);
        assert.equal(papers.get(2)?.statement,
            `<img src=/teach/exam/${id}/paper/2/edition/${ref}/file/figure.webp?type=additional_file>`);
        await download({ edition: local });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
    });
    it('keeps old unbound bank images off the live file route without altering the archive', async () => {
        const absolute = 'https://oj.example/d/course/p/P501/file/图.png';
        const other = '<img src="https://outside.example/d/course/p/P501/file/图.png">';
        const base = `/teach/exam/${id}/paper/1/`;
        const current = `${base}file/图.png`;
        const statement = JSON.stringify({ zh: `<img src="${absolute}">\n${other}`, en: `![A](${current})` });
        const paper = await oldWordExport(statement, ['![选择](/p/P501/file/图.png "题图")', '无']);
        const denied = `${base}edition/unverified/file/图.png`;
        assert.deepEqual(JSON.parse(paper.statement), { zh: `<img src="${denied}">\n${other}`, en: `![A](${denied})` });
        assert.deepEqual(paper.options, [`![选择](${denied} "题图")`, '无']);
        assert.deepEqual(reads, []);
        await assert.rejects(download({ edition: 'unverified' }), ProblemStructureConflictError);
        assert.deepEqual(downloads, []);
    });
    it('uses an existing old catalog edition for another occurrence of the same original image', async () => {
        const version = createHash('sha256').update(JSON.stringify([domainId, 1, localFile.name, 'original'])).digest('hex');
        const old = `/teach/exam/${id}/paper/1/edition/${version}/file/图.png`;
        const cited = `![题图](${old} (图示))`;
        const paper = await oldWordExport('<img src="/d/course/p/1/file/图.png#figure">', [cited, '无']);
        assert.equal(paper.statement, `<img src="${old}#figure">`);
        assert.deepEqual(paper.options, [cited, '无']);
        assert.deepEqual(reads, []);
        await download({ edition: version });
        storedEtag = 'replaced';
        await assert.rejects(download({ edition: version }), ProblemStructureConflictError);
        assert.deepEqual(downloads, ['issued-blob']);
    });
    it('pins the actual storage version on a legacy clone and still rejects later replacement', async () => {
        storedEtag = 'clone-object';
        const [local, ref] = await capture();
        await download({ edition: local });
        await download({ edition: ref, pid: '2', filename: libraryFile.name });
        assert.deepEqual(editions, ['clone-object', 'clone-object']);
        storedEtag = 'overwritten';
        await assert.rejects(download({ edition: local }), ProblemStructureConflictError);
        storedEtag = 'clone-object';
        libraryFile.etag = 'new-metadata';
        await assert.rejects(download({ edition: ref, pid: '2', filename: libraryFile.name }), ProblemStructureConflictError);
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('pins the local and referenced images, rejecting same-name replacements before reading their bytes', async () => {
        const [local, reference] = await capture();
        // Preserve the URLs already stored for editions whose storage and metadata agreed.
        assert.equal(local, createHash('sha256').update(JSON.stringify([domainId, 1, localFile.name, 'original'])).digest('hex'));
        assert.equal(reference, createHash('sha256').update(JSON.stringify(['library', 7, libraryFile.name, 'original'])).digest('hex'));
        assert.deepEqual(reads, ['course:1,2', 'library:7']);
        await download({ edition: local });
        await download({ edition: reference, pid: '2', filename: 'figure.webp' });
        localFile.etag = 'new';
        libraryFile.etag = 'new';
        await assert.rejects(download({ edition: local }), ProblemStructureConflictError);
        await assert.rejects(download({ edition: reference, pid: '2', filename: 'figure.webp' }), ProblemStructureConflictError);
        assert.deepEqual(editions, ['original', 'original']);
        assert.deepEqual(downloads, ['issued-blob', 'issued-blob']);
    });
    it('rejects a changed storage object even when the problem metadata still names the issued version', async () => {
        const [edition] = await capture();
        storedEtag = 'replacement';
        await assert.rejects(download({ edition }), ProblemStructureConflictError);
        assert.deepEqual(editions, ['original']);
        assert.deepEqual(downloads, []);
    });
    it('allows issuance without legacy metadata but refuses to substitute a later file', async () => {
        localFile.etag = '';
        const [edition] = await capture();
        assert.equal(edition, 'unverified');
        localFile.etag = 'late';
        await assert.rejects(download({ edition }), ProblemStructureConflictError);
        assert.deepEqual(downloads, []);
    });
    it('serves listed statement files to a paper viewer and rechecks their current grant', async () => {
        await download();
        active = false;
        await assert.rejects(download(), PermissionError);
        assert.deepEqual(reads, ['course/1']);
        assert.deepEqual(downloads, ['problem/course/1/additional_file/图.png']);
    });
    it('checks the requested container and its own question list before reading a problem', async () => {
        await assert.rejects(download({}, 'different'), NotFoundError);
        await assert.rejects(download({ id: new ObjectId().toHexString() }), NotFoundError);
        await assert.rejects(download({ type: 'homework' }), NotFoundError);
        await assert.rejects(download({ pid: '3' }), NotFoundError);
        await assert.rejects(download({ type: 'practice' }), NotFoundError);
        assert.deepEqual(reads, []);
        assert.deepEqual(downloads, []);
    });
    it('resolves an authorized practice reference through its own source document', async () => {
        await download({ type: 'practice', pid: '2', filename: 'figure.webp' });
        assert.deepEqual(reads, ['course/2', 'library/7']);
        assert.deepEqual(downloads, ['problem/library/7/additional_file/figure.webp']);
    });
    it('rejects invalid names, missing attachments and test files', async () => {
        await assert.rejects(download({ filename: 'nested/name.png' }), { name: 'ValidationError' });
        await assert.rejects(download({ filename: 'missing.png' }), NotFoundError);
        await assert.rejects(download({ filename: 'case.in' }), NotFoundError);
        assert.deepEqual(downloads, []);
    });
});
