import { strict as assert } from 'node:assert';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import { createDraftConfig, SET_DEFAULT_PERMISSIONS, SET_EXPERIENCE_DEFAULTS } from '@hydrooj/common';
import type { Tdoc } from '../src/interface';
import type { TeachActor } from '../src/lib/teach-permissions';

const groupId = new ObjectId('64b000000000000000000001');
let groupIds: ObjectId[] = [];
let lookups = 0;
let activeExtendedRound = false;
const examControlId = require.resolve('../src/model/exam-control.ts');
const prevExamControl = require.cache[examControlId];
require.cache[examControlId] = {
    id: examControlId,
    filename: examControlId,
    loaded: true,
    exports: { hasActiveExtendedRoundForUser: async () => activeExtendedRound },
} as NodeModule;
after(() => {
    if (prevExamControl) require.cache[examControlId] = prevExamControl;
    else delete require.cache[examControlId];
});
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function load(request: string, parent: NodeModule, main: boolean) {
    if (request === '../service/student-directory' && parent.filename.endsWith('/set-permissions.ts')) {
        return {
            studentDirectory: () => ({
                findStudentByUserId: async (domainId: string, uid: number) => {
                    lookups++;
                    assert.equal(domainId, 'system');
                    assert.equal(uid, 7);
                    return { groupIds };
                },
            }),
        };
    }
    return originalLoad.call(this, request, parent, main);
};
let policy: typeof import('../src/lib/set-permissions');
try {
    policy = require('../src/lib/set-permissions');
} finally {
    Module._load = originalLoad;
}

const student: TeachActor = { _id: 7, own: () => false, hasPerm: () => false, hasPriv: () => false };
let doc: Tdoc;
beforeEach(() => {
    const setConfig = createDraftConfig('exam');
    setConfig.publication = 'published';
    setConfig.settings.authorization = {
        defaults: { ...SET_DEFAULT_PERMISSIONS },
        groups: [{ groupId: groupId.toHexString(), problems: 'view', records: 'list', scoreboard: false, afterEnd: false }],
    };
    doc = {
        _id: new ObjectId(),
        docId: new ObjectId(),
        docType: 30,
        domainId: 'system',
        owner: 1,
        title: 'Exam',
        content: '',
        rule: 'exam',
        pids: [1],
        duration: 0,
        attend: 1,
        beginAt: new Date('2099-01-01T10:00:00Z'),
        endAt: new Date('2099-01-01T12:00:00Z'),
        setConfig,
    };
    groupIds = [groupId];
    lookups = 0;
    activeExtendedRound = false;
});

describe('canonical set group authorization', () => {
    it('parses once per decision, skips unneeded lookups and enforces discussion visibility', async () => {
        const config = doc.setConfig;
        const authorization = config.settings.authorization!;
        let parses = 0;
        Object.defineProperty(config.settings, 'authorization', { enumerable: true, get: () => {
            parses++;
            return authorization;
        } });
        authorization.groups[0].problems = 'hidden';
        await assert.rejects(policy.assertSetDiscussion(doc, student), (error: Error & { params: unknown[] }) =>
            error.name === 'ValidationError' && error.params[0] === 'authorization');
        assert.equal(parses, 1);
        assert.equal(lookups, 1);
        assert.equal(await policy.canUseSetCapability(doc, { ...student, hasPriv: () => true }, 'answer'), true);
        assert.equal(lookups, 1);
        authorization.groups = [];
        assert.equal(await policy.canUseSetCapability(doc, student, 'answer'), true);
        assert.equal(lookups, 1);
        assert.equal(parses, 3);
    });
    it('distinguishes viewing, answering, listing others and reading their code', async () => {
        assert.equal(await policy.canUseSetCapability(doc, student, 'view'), true);
        assert.equal(await policy.canUseSetCapability(doc, student, 'answer'), false);
        assert.equal(await policy.canUseSetCapability(doc, student, 'recordsList'), true);
        assert.equal(await policy.canUseSetCapability(doc, student, 'recordDetails'), false);
        assert.equal(await policy.canUseSetCapability(doc, student, 'scoreboard'), false);
        doc.setConfig.settings.authorization!.groups[0].records = 'details';
        assert.equal(await policy.canUseSetCapability(doc, student, 'recordDetails'), true);
    });
    it('closes every capability at the deadline when post-end access is disabled, unless the student has an active extended round', async () => {
        for (const capability of ['view', 'answer', 'selfRecords', 'recordsList', 'recordDetails', 'scoreboard'] as const) {
            assert.equal(await policy.canUseSetCapability(doc, student, capability, doc.endAt), false);
        }
        activeExtendedRound = true;
        assert.equal(await policy.canUseSetCapability(doc, student, 'view', doc.endAt), true);
        assert.equal(await policy.canUseSetCapability(doc, student, 'answer', doc.endAt), false);
        assert.equal(await policy.canUseSetCapability(doc, student, 'recordsList', doc.endAt), true);
        assert.equal(await policy.canUseSetCapability(doc, student, 'scoreboard', doc.endAt), false);
    });
    it('uses default permissions after canonical group removal and preserves manager access', async () => {
        groupIds = [];
        assert.equal(await policy.canUseSetCapability(doc, student, 'answer'), true);
        assert.equal(await policy.canUseSetCapability(doc, student, 'recordsList'), false);
        assert.equal(await policy.canUseSetCapability(doc, { ...student, hasPriv: () => true }, 'answer', doc.endAt), true);
    });
    it('blocks disabled discussion at its server boundary', async () => {
        doc.setConfig.settings.experience = { ...SET_EXPERIENCE_DEFAULTS, discussion: false };
        await assert.rejects(policy.assertSetDiscussion(doc, student));
        await policy.assertSetDiscussion(doc, { ...student, hasPriv: () => true });
    });
});
