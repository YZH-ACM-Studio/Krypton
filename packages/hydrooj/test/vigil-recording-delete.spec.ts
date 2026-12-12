import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { before, describe, it } from 'node:test';
import { ValidationError } from '@hydrooj/framework';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

const cid = new ObjectId();
const contest = { title: 'Final', liveEnabled: false, recordEnabled: true, cameraEnabled: false };
const audits: string[] = [];
const documents = {
    async findOne(query: { domainId?: string }, _options: { projection: Record<string, number> }) {
        return query.domainId ? null : contest;
    },
};
const bridgeStub = {
    previewRecordingDelete: async () => ({ contestTitle: 'Other' }),
    executeRecordingDelete: async (...args: unknown[]) => ({ args }),
};

class Handler {
    response: { body?: unknown } = {};
    user = { _id: 2, uname: 'admin' };
    checkPriv(priv: number) {
        expect(priv).to.equal(42);
    }
}

interface AdminHandler extends Handler {
    prepare(): Promise<void>;
    get(...args: unknown[]): Promise<void>;
    post(...args: unknown[]): Promise<void>;
}

const routes = new Map<string, { path: string; ctor: new () => AdminHandler; priv: number }>();

before(async () => {
    const Module = require('module');
    const handlerPath = require.resolve('../src/handler/vigil-integration.ts');
    const original = Module._load;
    Module._load = function load(request: string, parent: NodeModule, main: boolean) {
        if (parent?.filename === handlerPath) {
            if (request === 'hydrooj') {
                return {
                    ...require('@hydrooj/framework'), Handler, PRIV: { PRIV_EDIT_SYSTEM: 42 },
                    OplogModel: { log: async (_handler: Handler, key: string) => audits.push(key) },
                };
            }
            if (request === '../model/document') return { TYPE_CONTEST: 30, coll: documents };
            if (request === '../service/vigil-bridge') return bridgeStub;
            if ([
                '../model/contest', '../model/contest-team', '../model/vigil-contest-role', '../model/system',
                '../service/db', '../service/student-directory', '../lib/vigil-integration-attendance', '../model/exam-network-execution',
            ].includes(request)) return {};
        }
        return original.call(this, request, parent, main);
    };
    try {
        await require(handlerPath).apply({
            Route(name: string, path: string, ctor: new () => AdminHandler, priv: number) {
                routes.set(name, { path, ctor, priv });
            },
        });
    } finally {
        Module._load = original;
        delete require.cache[handlerPath];
    }
});

async function admin(name: string, path: string) {
    const route = routes.get(name)!;
    expect(route.path).to.equal(path);
    expect(route.priv).to.equal(42);
    const HandlerClass = route.ctor;
    const handler = new HandlerClass();
    await handler.prepare();
    return handler;
}

describe('Vigil admin contest lookup', () => {
    it('loads only display fields and tries other domains only on a miss', async (t) => {
        const find = t.mock.method(documents, 'findOne');
        const handler = await admin('admin_vigil_exam_detail', '/admin/vigil/exams/:examId');
        const args = { domainId: 'school', examId: cid.toHexString() };
        await handler.get(args);
        expect(handler.response.body).to.deep.equal({
            examId: args.examId, examTitle: contest.title, liveEnabled: false, recordEnabled: true, cameraEnabled: false,
        });
        const filter = { docType: 30, docId: cid };
        const options = { projection: { title: 1, liveEnabled: 1, recordEnabled: 1, cameraEnabled: 1 } };
        expect(find.mock.calls.map((call) => call.arguments)).to.deep.equal([
            [{ ...filter, domainId: 'school' }, options],
            [filter, options],
        ]);
        find.mock.mockImplementation(async () => contest);
        await handler.get(args);
        expect(find.mock.callCount()).to.equal(3);
        find.mock.mockImplementation(async () => null);
        await handler.get(args);
        expect(handler.response.body).to.deep.equal({
            examId: args.examId, examTitle: null, liveEnabled: true, recordEnabled: false, cameraEnabled: true,
        });
    });

    it('propagates a failed lookup without displaying default media settings', async (t) => {
        const failure = new Error('read failed');
        const find = t.mock.method(documents, 'findOne', async () => { throw failure; });
        const handler = await admin('admin_vigil_exam_detail', '/admin/vigil/exams/:examId');
        await assert.rejects(handler.get({ domainId: 'school', examId: cid.toHexString() }), failure);
        expect(find.mock.callCount()).to.equal(1);
    });
});

describe('Vigil recording deletion contracts', () => {
    it('requires matching titles in the preview and the request before forwarding the confirmation', async (t) => {
        const preview = await admin('admin_vigil_recordings_delete_preview', '/api/admin/vigil/recordings/delete-preview');
        const handler = await admin('admin_vigil_recordings_delete', '/api/admin/vigil/recordings/delete');
        const execute = t.mock.method(bridgeStub, 'executeRecordingDelete');
        await assert.rejects(preview.get('system', cid), ValidationError);
        await assert.rejects(handler.post('system', cid, 'intent', 'Other'), ValidationError);
        expect(execute.mock.callCount()).to.equal(0);
        await handler.post('system', cid, 'intent', contest.title);
        expect(execute.mock.calls[0].arguments).to.deep.equal([{ cid: cid.toHexString() }, { uid: 2, uname: 'admin' }, 'intent', contest.title]);
        const failure = new Error('Vigil unavailable');
        execute.mock.mockImplementation(async () => { throw failure; });
        await assert.rejects(handler.post('system', cid, 'intent', contest.title), failure);
        expect(audits).to.deep.equal(['vigil.recordings.delete', 'vigil.recordings.delete_failed']);
    });

    it('disables automatic retries for one-time deletion intents', () => {
        const bridge = read('packages/hydrooj/src/service/vigil-bridge.ts');
        const section = bridge.slice(bridge.indexOf('export interface RecordingDeleteScope'));

        expect(section).to.include('body: { ...scope, actor, intent, confirmTitle }');
        expect(section).to.match(/delete-preview[\s\S]*retries: 1/);
        expect(section).to.match(/recordings\/delete`[\s\S]*retries: 1/);
    });

    it('exposes contest, student, and file controls without bypassing the preview dialog', () => {
        const page = read('packages/ui-next/src/pages/vigil/index.tsx');
        const playback = read('packages/ui-next/src/pages/vigil/recording-playback-dialog.tsx');
        const dialog = read('packages/ui-next/src/pages/vigil/recording-delete-dialog.tsx');

        expect(page).to.include('删除整场录像');
        expect(page).to.include('删该生');
        expect(page).to.include('删本段');
        expect(playback).to.include('删除当前录像分段');
        expect(page).to.include('<RecordingDeleteDialog');
        expect(playback).to.include('<RecordingDeleteDialog');
        expect(dialog).to.include('previewRecordingDelete(scope)');
        expect(dialog).to.include('confirmation === preview?.contestTitle');
    });
});
