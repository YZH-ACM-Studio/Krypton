import { equal, rejects } from 'node:assert/strict';
import { it } from 'node:test';
import { createDraftConfig, DEFAULT_RAPID_PASS_RULE, PERM, PRIV } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import * as teachCollaborator from '../src/model/teach-collaborator';

it('restricts both rapid pass operations to scoped view_roster / edit_content access in the current domain', async () => {
    const tid = new ObjectId();
    const doc = { docId: tid, owner: 7, docType: 30, rule: 'exam', setConfig: createDraftConfig('exam') };
    const collabRows: Array<Record<string, unknown>> = [
        {
            _id: new ObjectId(),
            domainId: 'school',
            docType: 30,
            docId: tid,
            uid: 11,
            active: true,
            preset: 'viewer',
            capabilities: ['view_set', 'view_grades', 'view_roster'],
            syncProblemVerify: false,
            source: 'direct',
            revision: 1,
            grantedBy: 7,
            grantedAt: new Date(),
            updatedBy: 7,
            updatedAt: new Date(),
        },
        {
            _id: new ObjectId(),
            domainId: 'school',
            docType: 30,
            docId: tid,
            uid: 12,
            active: true,
            preset: 'verifier',
            capabilities: ['view_set', 'verify_set'],
            syncProblemVerify: false,
            source: 'direct',
            revision: 1,
            grantedBy: 7,
            grantedAt: new Date(),
            updatedBy: 7,
            updatedAt: new Date(),
        },
        {
            _id: new ObjectId(),
            domainId: 'school',
            docType: 30,
            docId: tid,
            uid: 13,
            active: true,
            preset: 'custom',
            capabilities: ['view_set', 'edit_content'],
            syncProblemVerify: false,
            source: 'direct',
            revision: 1,
            grantedBy: 7,
            grantedAt: new Date(),
            updatedBy: 7,
            updatedAt: new Date(),
        },
        {
            _id: new ObjectId(),
            domainId: 'school',
            docType: 30,
            docId: tid,
            uid: 14,
            active: true,
            preset: 'custom',
            capabilities: ['view_set', 'edit_content', 'view_roster'],
            syncProblemVerify: false,
            source: 'direct',
            revision: 1,
            grantedBy: 7,
            grantedAt: new Date(),
            updatedBy: 7,
            updatedAt: new Date(),
        },
    ];
    teachCollaborator.setTeachCollaboratorCollectionForTest({
        async findOne(filter: Record<string, unknown>) {
            return collabRows.find((r) =>
                r.domainId === filter.domainId
                && r.docType === filter.docType
                && (filter.docId instanceof ObjectId && r.docId instanceof ObjectId ? r.docId.equals(filter.docId) : r.docId === filter.docId)
                && r.uid === filter.uid
                && (filter.active === undefined || r.active === filter.active)) || null;
        },
    } as never);
    const Module = require('node:module');
    const original = Module._load;
    const host = globalThis as unknown as { Hydro?: { model: Record<string, unknown> } };
    host.Hydro ||= { model: {} };
    const rules: string[] = [];
    let writes = 0;
    let reads = 0;
    const route = require.resolve('../src/handler/teach-rapid-pass');
    const access = require.resolve('../src/lib/teach-access');
    // Only replace I/O. The route and its parent container authorization run normally.
    Module._load = (name: string, parent: NodeModule, main: boolean) => {
        if (parent?.filename === access && name === '../model/training') return {};
        if (parent?.filename === access && name === '../model/contest') {
            return {
                RULES: { exam: {}, contest: {} },
                get: async (domain: string) => {
                    rules.push(domain);
                    return doc;
                },
            };
        }
        if (parent?.filename === route) {
            if (name === '../model/document') return { TYPE_CONTEST: 30 };
            if (name === '../service/db') return {};
            if (name === '../service/server') return { Handler: class {}, Types: {}, param: () => () => {} };
            if (name === '../lib/teach-rapid-pass') {
                return {
                    loadRapidPassPolicy: async () => { reads++; return { rule: DEFAULT_RAPID_PASS_RULE, revision: 1 }; },
                    loadRapidPassEvidence: async () => ({}),
                    writeRapidPassPolicy: async () => { writes++; return true; },
                };
            }
        }
        return original.call(Module, name, parent, main);
    };
    let HandlerClass;
    try {
        require(route).apply({ Route: (_name, _path, handler, priv) => {
            equal(priv, PRIV.PRIV_USER_PROFILE);
            HandlerClass = handler;
        }, on() {} });
    } finally {
        Module._load = original;
    }
    try {
        const handler = (uid: number, perms: bigint[]) => Object.assign(new HandlerClass(), {
            domain: { _id: 'school' }, request: { body: { revision: 1, rule: DEFAULT_RAPID_PASS_RULE } }, response: {},
            user: { _id: uid, hasPriv: () => false, hasPerm: (perm: bigint) => perms.includes(perm), own: () => doc.owner === uid },
        });
        for (const forbidden of [
            handler(9, []),
            handler(9, [PERM.PERM_USERBIND_MANAGE_STUDENTS]),
            handler(12, []),
        ]) {
            await rejects(forbidden.get({ domainId: 'another' }, 'exam', tid), { name: 'PermissionError' });
            await rejects(forbidden.post({ domainId: 'another' }, 'exam', tid), { name: 'PermissionError' });
        }
        equal(reads, 0);
        equal(writes, 0);

        // Student TA with view_roster only (no global perms) can GET rapid-pass evidence, but cannot POST rule edits
        const viewerTa = handler(11, []);
        await viewerTa.get({}, 'exam', tid);
        equal(reads, 1);
        await rejects(viewerTa.post({}, 'exam', tid), { name: 'PermissionError' });
        equal(writes, 0);

        // #107:T05-B-04: edit_content-only collaborator without view_roster MUST be rejected on both GET and POST (0 writes, no signals)
        const editOnly = handler(13, []);
        await rejects(editOnly.get({}, 'exam', tid), { name: 'PermissionError' });
        await rejects(editOnly.post({}, 'exam', tid), { name: 'PermissionError' });
        equal(editOnly.response.body, undefined);
        equal(reads, 1);
        equal(writes, 0);

        // Collaborator with BOTH edit_content and view_roster can GET and POST
        const editWithRoster = handler(14, []);
        await editWithRoster.get({}, 'exam', tid);
        await editWithRoster.post({}, 'exam', tid);
        equal(reads, 3);
        equal(writes, 1);

        // Owner with PERM_EDIT_CONTEST_SELF alone (no global PERM_USERBIND_MANAGE_STUDENTS) can GET and POST
        const teacher = handler(7, [PERM.PERM_EDIT_CONTEST_SELF]);
        await teacher.get({}, 'exam', tid);
        await teacher.post({}, 'exam', tid);
        equal(writes, 2);
        equal(reads, 5);
        equal(rules.every((domain) => domain === 'school'), true);
        doc.rule = 'contest';
        doc.setConfig = createDraftConfig('contest');
        await rejects(teacher.get({}, 'exam', tid), { name: 'NotFoundError' });
        await rejects(teacher.post({}, 'practice', tid), { name: 'NotFoundError' });
        equal(writes, 2);
        equal(reads, 5);
    } finally {
        teachCollaborator.setTeachCollaboratorCollectionForTest(null);
    }
});
