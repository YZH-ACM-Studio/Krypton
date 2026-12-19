import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { STATUS } from '@hydrooj/common';

const Module = require('node:module');
const documentPath = require.resolve('../src/model/document.ts');
const problemPath = require.resolve('../src/model/problem.ts');
const originalLoad = Module._load;

let statusFindOneAndUpdateImpl: (...args: any[]) => Promise<any>;

const collStatusStub = {
    findOneAndUpdate(...args: any[]) {
        return statusFindOneAndUpdateImpl(...args);
    },
};

const noopStub = new Proxy({}, { get: () => () => undefined });

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === documentPath) {
        if (request === '../service/db') {
            return {
                __esModule: true,
                default: {
                    collection: (name: string) => (name === 'document.status' ? collStatusStub : noopStub),
                },
            };
        }
        if (request === '../service/bus') return { __esModule: true, default: noopStub };
    }
    if (parent?.filename === problemPath) {
        if (request === './document') return documentModel;
        if (request === './builtin') return { PERM: {}, PRIV: {}, STATUS, STATUS_TEXTS: {} };
        if (request === '../context') return { Context: class {}, Service: class {} };
        if (request === '../error') return originalLoad.call(this, request, parent, isMain);
        if (request === '../service/db') return { __esModule: true, default: { collection: () => noopStub } };
        if (request === '../service/bus') return { __esModule: true, default: noopStub };
        if (request === '../logger') return { Logger: class { info() {} warn() {} error() {} } };
        if (request.startsWith('.')) return { __esModule: true, default: noopStub, ...noopStub };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let documentModel: typeof import('../src/model/document');
let ProblemModel: typeof import('../src/model/problem').default;
try {
    (global as any).Hydro ||= { model: {}, ui: {}, module: {}, script: {}, locale: {} };
    (global as any).Hydro.model ||= {};
    delete require.cache[documentPath];
    delete require.cache[problemPath];
    documentModel = require(documentPath);
    ProblemModel = require(problemPath).default;
} finally {
    Module._load = originalLoad;
}

beforeEach(() => {
    statusFindOneAndUpdateImpl = async () => null;
});

describe('ARCH-056 document.setStatusIfCondition error handling', () => {
    it('returns false only when MongoDB reports duplicate-key error 11000', async () => {
        statusFindOneAndUpdateImpl = async () => {
            throw Object.assign(new Error('E11000 duplicate key error collection: hydro.document.status'), { code: 11000 });
        };
        const res = await documentModel.setStatusIfCondition(
            'system',
            documentModel.TYPE_PROBLEM,
            101,
            7,
            { status: { $ne: STATUS.STATUS_ACCEPTED } },
            { status: STATUS.STATUS_WRONG_ANSWER },
            'before',
        );
        assert.equal(res, false);

        const ifNotRes = await documentModel.setIfNotStatus(
            'system',
            documentModel.TYPE_TRAINING,
            new ObjectId(),
            7,
            'enroll',
            1,
            1,
            {},
        );
        assert.equal(ifNotRes, false);
    });

    it('rethrows MongoNetworkTimeoutError and other non-11000 DB errors untouched', async () => {
        const timeoutErr = Object.assign(new Error('connection 1 to 127.0.0.1:27017 timed out'), {
            name: 'MongoNetworkTimeoutError',
        });
        statusFindOneAndUpdateImpl = async () => {
            throw timeoutErr;
        };
        await assert.rejects(
            () =>
                documentModel.setStatusIfCondition(
                    'system',
                    documentModel.TYPE_PROBLEM,
                    101,
                    7,
                    {},
                    { status: STATUS.STATUS_ACCEPTED },
                    'before',
                ),
            (err) => err === timeoutErr,
        );

        const maxTimeErr = Object.assign(new Error('operation exceeded time limit'), {
            name: 'MongoServerError',
            code: 50,
        });
        statusFindOneAndUpdateImpl = async () => {
            throw maxTimeErr;
        };
        await assert.rejects(
            () => documentModel.setIfNotStatus('system', documentModel.TYPE_TRAINING, new ObjectId(), 7, 'enroll', 1, 1, {}),
            (err) => err === maxTimeErr,
        );
    });

    it('preserves ProblemModel.updateStatus mismatch behavior on 11000 while surfacing DB timeouts on AC', async () => {
        const rid = new ObjectId();
        statusFindOneAndUpdateImpl = async () => {
            throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        };
        const waAfterAc = await ProblemModel.updateStatus('system', 101, 7, rid, STATUS.STATUS_WRONG_ANSWER, 0);
        assert.deepEqual(waAfterAc, { updated: false, firstAccepted: false });

        const networkErr = Object.assign(new Error('MongoNetworkTimeoutError: socket timeout'), {
            name: 'MongoNetworkTimeoutError',
        });
        statusFindOneAndUpdateImpl = async () => {
            throw networkErr;
        };
        await assert.rejects(
            () => ProblemModel.updateStatus('system', 101, 7, rid, STATUS.STATUS_ACCEPTED, 100),
            (err) => err === networkErr,
        );

        statusFindOneAndUpdateImpl = async () => ({
            domainId: 'system',
            docType: documentModel.TYPE_PROBLEM,
            docId: 101,
            uid: 7,
            status: STATUS.STATUS_WRONG_ANSWER,
        });
        const firstAc = await ProblemModel.updateStatus('system', 101, 7, rid, STATUS.STATUS_ACCEPTED, 100);
        assert.deepEqual(firstAc, { updated: true, firstAccepted: true });
    });
});
