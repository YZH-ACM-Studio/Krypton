import { expect } from 'chai';
import { createHash } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';
import { Readable } from 'node:stream';
import { rejects } from 'node:assert/strict';
import { ValidationError } from '@hydrooj/framework';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {} };
(global as any).Hydro.model ||= {};

type Observer = (...args: any[]) => Promise<unknown>;

let observers: Record<string, Observer> = {};
let current: any;
const stored = new Map<string, Buffer>();

const appStub = {
    events: {
        dispatch(_type: string, args: unknown[]) {
            const event = args.shift() as string;
            const observer = observers[event];
            return observer ? [observer] : [];
        },
    },
};
(global as any).app = appStub;

function applyUpdate(target: any, update: any) {
    Object.assign(target, structuredClone(update.$set || {}));
    for (const field of Object.keys(update.$unset || {})) delete target[field];
}

const documentStub = {
    TYPE_PROBLEM: 10,
    coll: {
        async findOne() {
            return structuredClone(current);
        },
        async findOneAndUpdate(_filter: any, update: any) {
            applyUpdate(current, update);
            return structuredClone(current);
        },
    },
    async getSub() {
        return [null, null];
    },
    async push() {
        return undefined;
    },
    async setSub() {
        return undefined;
    },
    async deleteSub() {
        return undefined;
    },
};

async function toBuffer(value: unknown): Promise<Buffer> {
    if (Buffer.isBuffer(value)) return value;
    if (typeof value === 'string') return Buffer.from(value);
    const chunks: Buffer[] = [];
    for await (const chunk of value as AsyncIterable<Buffer | string>) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
}

const storageStub = {
    async put(target: string, value: unknown) {
        stored.set(target, await toBuffer(value));
    },
    async get(target: string) {
        const value = stored.get(target);
        if (!value) throw new Error(`missing storage fixture: ${target}`);
        return Readable.from(Buffer.from(value));
    },
    async getMeta(target: string) {
        const value = stored.get(target);
        if (!value) return null;
        return { size: value.length, lastModified: new Date('2026-07-19T00:00:00.000Z'), etag: target };
    },
    async rename(source: string, target: string) {
        const value = stored.get(source);
        if (!value) throw new Error(`missing storage fixture: ${source}`);
        stored.delete(source);
        stored.set(target, value);
    },
    async del(targets: string | string[]) {
        for (const target of Array.isArray(targets) ? targets : [targets]) stored.delete(target);
    },
};

class StubError extends Error {}

const genericRelativeStub = new Proxy(
    {},
    {
        get(_target, key) {
            if (key === '__esModule') return false;
            return () => undefined;
        },
    },
);

const accessStub = new Proxy(
    {
        PROBLEM_ACL_INTERNAL_FIELDS: new Set(),
        normalizeProblemFileListSnapshot(value: unknown, present: boolean) {
            const files = Array.isArray(value) ? structuredClone(value) : [];
            return {
                files,
                snapshot: present ? { state: 'array', value: structuredClone(files) } : { state: 'missing' },
            };
        },
        problemDataSnapshotFilter() {
            return {};
        },
        problemWriteCapabilityAllows(granted: string, required: string) {
            return granted === required || (granted === 'content' && required === 'data');
        },
        problemWriteClaimAllowsTestdataMutation(claim: any) {
            return claim.state === 'active' && claim.capability === 'data';
        },
    },
    {
        get(target, key) {
            if (key === '__esModule') return false;
            return key in target ? (target as any)[key] : () => undefined;
        },
    },
);

const problemPath = require.resolve('../src/model/problem.ts');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === problemPath) {
        if (request === '../service/bus') return originalLoad.call(this, request, parent, isMain);
        if (request === '../lib/problem-testdata-files') return originalLoad.call(this, request, parent, isMain);
        if (request === './document') return documentStub;
        if (request === './storage') return storageStub;
        if (request === './problem-access') return accessStub;
        if (request === './managed-problem-patch') return originalLoad.call(this, request, parent, isMain);
        if (request === './oplog') {
            return {
                async add() {
                    return undefined;
                },
            };
        }
        if (request === '../lib/problem-testdata-upload') {
            return {
                readProblemTestdataConfig: async (value: unknown) => ({ content: await toBuffer(value) }),
                normalizeProblemTestdataUpload: async (name: string, value: unknown) => (/^config\.ya?ml$/i.test(name) ? toBuffer(value) : value),
            };
        }
        if (request === '../lib/problem-config') {
            return {
                isProblemConfigFilename: (name: string) => /^config\.ya?ml$/i.test(name),
                parseProblemConfigObject: () => null,
            };
        }
        if (request === '../error') {
            return new Proxy({ FileUploadError: StubError, ValidationError: StubError }, { get: (target, key: string) => target[key] || StubError });
        }
        if (request.startsWith('.')) return genericRelativeStub;
    }
    return originalLoad.call(this, request, parent, isMain);
};

let ProblemModel: any;
let apply: (ctx: any) => Promise<void>;
try {
    delete require.cache[problemPath];
    const loaded = require(problemPath);
    ProblemModel = loaded.default;
    apply = loaded.apply;
} finally {
    Module._load = originalLoad;
}

const configPath = 'problem/system/3050/testdata/config.yaml';
const claim = {
    domainId: 'system',
    pid: 3050,
    actor: 2,
    operation: 'files-upload',
    capability: 'data',
    state: 'active',
    requestId: 'managed-config-upload',
};

beforeEach(async () => {
    stored.clear();
    observers = {};
    current = {
        domainId: 'system',
        docType: 10,
        docId: 3050,
        pid: 'P5035',
        authoringMode: 'managed',
        problemKind: 'programming',
        structureRevision: 1,
        hidden: true,
        managedAuthoring: { metadataStatus: 'draft', workingTitle: 'Fixture', selectedMindmapNodeIds: ['node-1'] },
        config: {},
        data: [],
        aclWriteClaim: structuredClone(claim),
    };
    const registered: Record<string, Observer> = {};
    await apply({
        on(event: string, observer: Observer) {
            registered[event] = observer;
        },
    });
    observers = registered;
});

describe('managed config testdata consistency', () => {
    it('treats all YAML spelling variants as one physical config including existing noncanonical files', async () => {
        await ProblemModel.addTestdataWithClaim(claim, 'Config.YML', Buffer.from('time: 1s\n'), 2);
        expect([...stored.keys()]).to.deep.equal([configPath]);
        await ProblemModel.addTestdataWithClaim(claim, 'config.yml', Buffer.from('time: 2s\n'), 2);
        expect([...stored.keys()]).to.deep.equal([configPath]);
        expect(stored.get(configPath)?.toString()).to.equal(current.config).and.to.equal('time: 2s\n');
        const rename = { ...claim, operation: 'files-rename' };
        current.aclWriteClaim = rename;
        await ProblemModel.renameTestdataWithClaim(rename, 'config.yaml', 'Config.YML', 2);
        current.aclWriteClaim = claim;
        await ProblemModel.addTestdataWithClaim(claim, 'config.yaml', Buffer.from('time: 3s\n'), 2);
        const legacy = configPath.replace('config.yaml', 'Config.YML');
        expect([...stored.keys()]).to.deep.equal([legacy]);
        expect(stored.get(legacy)?.toString()).to.equal(current.config).and.to.equal('time: 3s\n');
        expect(current.data.map(({ name }) => name)).to.deep.equal(['Config.YML']);
    });

    it('rejects a second config on rename and keeps the old mirror and both files intact', async () => {
        await ProblemModel.addTestdataWithClaim(claim, 'config.yaml', Buffer.from('time: 1s\n'), 2);
        await ProblemModel.addTestdataWithClaim(claim, 'second.txt', Buffer.from('time: 2s\n'), 2);
        const rename = { ...claim, operation: 'files-rename' };
        current.aclWriteClaim = rename;
        for (const target of ['config.yml', 'CONFIG.YAML', 'config.yaml']) {
            await rejects(ProblemModel.renameTestdataWithClaim(rename, 'second.txt', target, 2), ValidationError);
        }
        await rejects(ProblemModel.renameTestdataWithClaim(rename, 'config.yaml', 'second.txt', 2), ValidationError);
        expect(stored.get(configPath)?.toString()).to.equal(current.config).and.to.equal('time: 1s\n');
        expect(stored.size).to.equal(2);
        expect(current.data.map(({ name }) => name)).to.deep.equal(['config.yaml', 'second.txt']);
    });

    it('updates a single historical YAML file through the legacy model and rejects a conflicting rename', async (t) => {
        delete current.authoringMode;
        delete current.problemKind;
        current.data = [{ name: 'Config.YML', _id: 'Config.YML', size: 9 }];
        t.mock.method(ProblemModel, 'edit', async (_domain, _pid, { config }) => { current.config = config; });
        await ProblemModel.addTestdata('system', 3050, 'config.yaml', Buffer.from('time: 4s\n'), 2);
        expect([...stored.keys()]).to.deep.equal([configPath.replace('config.yaml', 'Config.YML')]);
        expect(current.config).to.equal('time: 4s\n');
        await rejects(ProblemModel.renameTestdata('system', 3050, 'other.txt', 'config.yaml', 2), ValidationError);
        expect(stored.size).to.equal(1);
    });

    it('keeps both files when renaming onto an existing test or attachment through either model entry', async () => {
        const rename = { ...claim, operation: 'files-rename' };
        current.aclWriteClaim = rename;
        const originals = ['config.yaml', 'old.txt'].map((name) => ({ name, _id: name, size: 9 }));
        current.data = structuredClone(originals);
        current.additional_file = structuredClone(originals);
        for (const folder of ['testdata', 'additional_file']) {
            stored.set(`problem/system/3050/${folder}/config.yaml`, Buffer.from('time: 1s\n'));
            stored.set(`problem/system/3050/${folder}/old.txt`, Buffer.from('time: 2s\n'));
        }
        const before = new Map(stored);
        await rejects(ProblemModel.renameTestdataWithClaim(rename, 'config.yaml', 'old.txt'), ValidationError);
        await rejects(ProblemModel.renameAdditionalFileWithClaim(rename, 'config.yaml', 'old.txt'), ValidationError);
        delete current.authoringMode;
        delete current.problemKind;
        await rejects(ProblemModel.renameTestdata('system', 3050, 'config.yaml', 'old.txt'), ValidationError);
        await rejects(ProblemModel.renameAdditionalFile('system', 3050, 'config.yaml', 'old.txt'), ValidationError);
        expect(current.data).to.deep.equal(originals);
        expect(current.additional_file).to.deep.equal(originals);
        expect(stored).to.deep.equal(before);
    });

    ['rename', 'delete'].forEach((operation) => {
        it(`rejects an ambiguous config upload and restores the surviving mirror on explicit ${operation}`, async () => {
            stored.set(configPath, Buffer.from('time: 1s\n'));
            stored.set(configPath.replace('.yaml', '.yml'), Buffer.from('time: 2s\n'));
            current.data = ['config.yaml', 'config.yml'].map((name) => ({ _id: name, name, size: 9 }));
            current.config = 'time: 2s\n';
            await rejects(ProblemModel.addTestdataWithClaim(claim, 'config.yaml', Buffer.from('time: 3s\n')), ValidationError);
            expect(stored.get(configPath)?.toString()).to.equal('time: 1s\n');
            current.aclWriteClaim = { ...claim, operation: `files-${operation}` };
            if (operation === 'rename') await ProblemModel.renameTestdataWithClaim(current.aclWriteClaim, 'config.yml', 'saved.txt');
            else await ProblemModel.delTestdataWithClaim(current.aclWriteClaim, 'config.yml');
            expect(current.config).to.equal('time: 1s\n');
            expect(current.data.filter(({ name }) => name.startsWith('config')).map(({ name }) => name)).to.deep.equal(['config.yaml']);
        });
    });

    it('commits config.yaml metadata and the config mirror under one data claim', async () => {
        const yaml = 'type: default\n';

        await ProblemModel.addTestdataWithClaim(claim, 'config.yaml', Buffer.from(yaml), 2);

        expect(stored.get(configPath)?.toString()).to.equal(yaml);
        expect(current.data).to.have.length(1);
        expect(current.data[0].name).to.equal('config.yaml');
        expect(current.config).to.equal(yaml);
    });

    it('clears the config mirror in the same claimed delete that removes config.yaml', async () => {
        const yaml = 'type: default\n';
        stored.set(configPath, Buffer.from(yaml));
        current.config = yaml;
        current.data = [{ _id: 'config.yaml', name: 'config.yaml', size: Buffer.byteLength(yaml) }];
        current.aclWriteClaim = { ...claim, operation: 'files-delete', requestId: 'managed-config-delete' };

        await ProblemModel.delTestdataWithClaim(current.aclWriteClaim, 'config.yaml', 2);

        expect(stored.has(configPath)).to.equal(false);
        expect(current.data).to.deep.equal([]);
        expect(current.config).to.equal('');
    });

    it('moves the config mirror atomically when a claimed rename enters or leaves the config filename', async () => {
        const yaml = 'type: default\n';
        const textPath = 'problem/system/3050/testdata/judge.txt';
        const yamlPath = 'problem/system/3050/testdata/config.yml';
        stored.set(configPath, Buffer.from(yaml));
        current.config = yaml;
        current.data = [{ _id: 'config.yaml', name: 'config.yaml', size: Buffer.byteLength(yaml) }];
        current.aclWriteClaim = { ...claim, operation: 'files-rename', requestId: 'managed-config-rename' };

        await ProblemModel.renameTestdataWithClaim(current.aclWriteClaim, 'config.yaml', 'judge.txt', 2);

        expect(stored.has(configPath)).to.equal(false);
        expect(stored.get(textPath)?.toString()).to.equal(yaml);
        expect(current.data[0].name).to.equal('judge.txt');
        expect(current.config).to.equal('');

        await ProblemModel.renameTestdataWithClaim(current.aclWriteClaim, 'judge.txt', 'config.yml', 2);

        expect(stored.has(textPath)).to.equal(false);
        expect(stored.get(yamlPath)?.toString()).to.equal(yaml);
        expect(current.data[0].name).to.equal('config.yml');
        expect(current.config).to.equal(yaml);
    });

    it('rejects path traversal and separator filenames in addTestdata, addTestdataWithClaim, and addAdditionalFile', async () => {
        delete current.authoringMode;
        delete current.problemKind;
        for (const bad of ['../secret.txt', 'dir/file.in', 'dir\\file.in', 'bad\0name.in']) {
            await rejects(ProblemModel.addTestdata('system', 3050, bad, Buffer.from('x'), 2), StubError);
            await rejects(ProblemModel.addAdditionalFile('system', 3050, bad, Buffer.from('x'), 2), StubError);
        }
        current.authoringMode = 'managed';
        current.problemKind = 'programming';
        current.aclWriteClaim = { ...claim };
        for (const bad of ['../secret.txt', 'dir/file.in', 'dir\\file.in', 'bad\0name.in']) {
            await rejects(ProblemModel.addTestdataWithClaim(claim, bad, Buffer.from('x'), 2), StubError);
        }
        expect(stored.size).to.equal(0);
    });

    it('passes confirmationOperation: files-upload from saveStructuredCodeCases to withAuthorizedDataWriteClaim', async (t) => {
        const receivedOps: any[] = [];
        current = {
            domainId: 'system',
            docType: 10,
            docId: 3050,
            pid: 'P5035',
            problemKind: 'function',
            codeEvaluationStatus: 'ready',
            structureRevision: 1,
            hidden: true,
            config: {
                type: 'function',
                score: 100,
                langs: ['cc'],
                template: { lang: 'cc', source: 'int f() {}', publicRanges: [], regions: [{ id: 'r1', startLine: 0, endLine: 1 }] },
                cases: [{ input: '1.in', output: '1.out' }],
            },
            data: [
                { _id: '1.in', name: '1.in', size: 1 },
                { _id: '1.out', name: '1.out', size: 1 },
            ],
            aclWriteClaim: { ...claim, operation: 'structured-cases-save' },
        };
        const now = Date.now();
        const facts = [
            {
                domainId: 'other-domain',
                id: 'c-active',
                title: 'Active Contest',
                rule: 'oi',
                beginAt: new Date(now - 60_000),
                endAt: new Date(now + 60_000),
            },
        ];
        const fingerprint = createHash('sha256')
            .update(
                JSON.stringify({
                    domainId: 'system',
                    pid: 3050,
                    containers: facts.map((item) => ({
                        domainId: item.domainId,
                        id: item.id,
                        title: item.title,
                        rule: item.rule,
                        beginAt: item.beginAt.toISOString(),
                        endAt: item.endAt.toISOString(),
                    })),
                }),
            )
            .digest('hex');
        const confirmation = {
            domainId: 'system',
            pid: 3050,
            actor: 2,
            operation: 'files-upload' as const,
            containerFingerprint: fingerprint,
            issuedAt: now,
            requestId: 'confirm-1',
        };
        t.mock.method(ProblemModel, 'withAuthorizedDataWriteClaim', async (_d: any, _p: any, _u: any, op: any, _work: any, opts: any) => {
            receivedOps.push({ op, confirmationOperation: opts?.confirmationOperation, activeContainerConfirmation: opts?.activeContainerConfirmation });
            if ((opts?.confirmationOperation || op) !== confirmation.operation) {
                throw new StubError('ProblemDataActiveContainerError');
            }
            return current as any;
        });
        await ProblemModel.saveStructuredCodeCases({
            domainId: 'system',
            pid: 3050,
            actor: 2,
            user: { _id: 2, hasPriv: () => true } as any,
            problemKind: 'function',
            expectedStructureRevision: 1,
            cases: [{ input: '1.in', output: '1.out', score: 100 }],
            activeContainerConfirmation: confirmation,
        });
        expect(receivedOps).to.have.lengthOf(1);
        expect(receivedOps[0].confirmationOperation).to.equal('files-upload');
    });
});
