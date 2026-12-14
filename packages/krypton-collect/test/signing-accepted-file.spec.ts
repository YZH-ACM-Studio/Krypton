import { expect } from 'chai';
import { beforeEach, describe, it } from 'node:test';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const signingModelPath = require.resolve('../src/signing-model.ts');
const dbPath = require.resolve('../src/db.ts');
const modelPath = require.resolve('../src/model.ts');
const errorsPath = require.resolve('../src/errors.ts');
const authPath = require.resolve('../src/auth.ts');

let getCalls = 0;
let getMetaCalls = 0;
let currentMeta: { size: number } | null = null;
let currentRequest: any = null;
let currentFile: any = null;
let currentSubmission: any = null;

const storageMock = {
    async get() {
        getCalls += 1;
        throw new Error('StorageModel.get must not be called by acceptedSigningFile');
    },
    async getMeta() {
        getMetaCalls += 1;
        return currentMeta;
    },
};

const filesCollMock = {
    async findOne() {
        return currentFile;
    },
};

const submissionsCollMock = {
    async findOne() {
        return currentSubmission;
    },
};

const hydroojStub = {
    ...framework,
    ObjectId: class MockObjectId {
        constructor(public value = '66c000000000000000000001') {}
        toString() {
            return this.value;
        }
    },
    PRIV: { PRIV_EDIT_SYSTEM: 1 << 20 },
    StorageModel: storageMock,
};

const originalLoad = Module._load;
const prevSigningCache = require.cache[signingModelPath];
const prevDbCache = require.cache[dbPath];
const prevModelCache = require.cache[modelPath];
const prevErrorsCache = require.cache[errorsPath];
const prevAuthCache = require.cache[authPath];

let acceptedSigningFile: typeof import('../src/signing-model').acceptedSigningFile;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj') return hydroojStub;
    if (parent?.filename === signingModelPath) {
        if (request === './db') {
            return { filesColl: filesCollMock, requestsColl: {}, submissionsColl: submissionsCollMock };
        }
        if (request === './model') {
            return {
                getRequest: async () => currentRequest,
                resolveSigningAudience: async () => [],
                studentMatchesAudience: () => false,
                userbindOrThrow: async () => ({}),
            };
        }
        if (request === './signing-pdf') {
            return {
                cleanSignature: () => '',
                prepareSigningPdf: async () => ({}),
                renderSignedPdf: async () => Buffer.alloc(0),
                sha256: () => '',
                signingFont: async () => Buffer.alloc(0),
                validateSigningTextLayout: async () => {},
                withSigningWorker: async (fn: () => Promise<unknown>) => fn(),
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    delete require.cache[signingModelPath];
    delete require.cache[errorsPath];
    delete require.cache[authPath];
    ({ acceptedSigningFile } = require(signingModelPath));
} finally {
    Module._load = originalLoad;
    if (prevSigningCache) require.cache[signingModelPath] = prevSigningCache;
    else delete require.cache[signingModelPath];
    if (prevDbCache) require.cache[dbPath] = prevDbCache;
    if (prevModelCache) require.cache[modelPath] = prevModelCache;
    if (prevErrorsCache) require.cache[errorsPath] = prevErrorsCache;
    else delete require.cache[errorsPath];
    if (prevAuthCache) require.cache[authPath] = prevAuthCache;
    else delete require.cache[authPath];
}

const adminActor = {
    _id: 1,
    hasPerm: () => true,
    hasPriv: () => true,
};

describe('acceptedSigningFile (F25)', () => {
    beforeEach(() => {
        getCalls = 0;
        getMetaCalls = 0;
        currentMeta = { size: 4096 };
        currentRequest = {
            _id: 'req1',
            domainId: 'system',
            kind: 'signing',
            ownerUid: 1,
            collaboratorUids: [],
        };
        currentFile = {
            fileId: 'file-1',
            storagePath: 'collect/system/req1/signing/results/file-1.pdf',
            size: 4096,
            sha256: 'a'.repeat(64),
            originalName: 'signed.pdf',
        };
        currentSubmission = { _id: 'sub1', signing: { acceptedFileIds: ['file-1'] } };
    });

    it('verifies asset existence and size via StorageModel.getMeta without calling StorageModel.get', async () => {
        const result = await acceptedSigningFile('system', 'req1' as any, adminActor, 'file-1');
        expect(result).to.equal(currentFile);
        expect(getMetaCalls).to.equal(1);
        expect(getCalls).to.equal(0);
    });

    it('fails closed when storage metadata is missing', async () => {
        currentMeta = null;
        let caught: unknown = null;
        try {
            await acceptedSigningFile('system', 'req1' as any, adminActor, 'file-1');
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.include('Signing asset missing');
        expect(getMetaCalls).to.equal(1);
        expect(getCalls).to.equal(0);
    });

    it('fails closed when storage metadata size does not match file.size', async () => {
        currentMeta = { size: 4095 };
        let caught: unknown = null;
        try {
            await acceptedSigningFile('system', 'req1' as any, adminActor, 'file-1');
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.include('Signing asset size mismatch');
        expect(getMetaCalls).to.equal(1);
        expect(getCalls).to.equal(0);
    });
});
