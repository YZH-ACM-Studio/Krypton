import { createDraftConfig } from '@hydrooj/common';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { describe, it } from 'node:test';
import { ValidationError } from '../src/error';
import {
    assertAddedRosterUids,
    assertUnrankRosterCanEnable,
    canonicalizeRosterUids,
    publicUnrankRoster,
    readUnrankRoster,
    resolveAttendUnrank,
    rosterUidChanges,
    unrankUpdatesForRoster,
} from '../src/lib/contest-unrank-roster';

const Module = require('module');
(global as any).Hydro ||= { model: {}, module: {}, ui: {}, error: {}, locales: {}, script: {} };

describe('contest unrank roster', () => {
    it('keeps a missing switch off and rejects a list without the switch', () => {
        expect(readUnrankRoster({}).kind).to.equal('off');
        expect(readUnrankRoster({ unrankRosterEnabled: false }).kind).to.equal('off');
        expect(() => readUnrankRoster({ unrankRosterUids: [] })).to.throw(ValidationError);
    });

    it('reads an opened but unsaved switch separately from a saved list', () => {
        expect(readUnrankRoster({ unrankRosterEnabled: true }).kind).to.equal('unlocked');
        expect(readUnrankRoster({ unrankRosterEnabled: true, unrankRosterUids: [] })).to.deep.equal({ kind: 'locked', uids: [] });
        expect(readUnrankRoster({ unrankRosterEnabled: true, unrankRosterUids: [2, 9] }).kind).to.equal('locked');
        expect(() => readUnrankRoster({ unrankRosterEnabled: true, unrankRosterUids: [9, 2] })).to.throw(ValidationError);
    });

    it('only allows the switch on an individual ACM or IOI contest', () => {
        expect(() => assertUnrankRosterCanEnable('acm', 'individual')).to.not.throw();
        expect(() => assertUnrankRosterCanEnable('IOI', undefined)).to.not.throw();
        expect(() => assertUnrankRosterCanEnable('oi', 'individual')).to.throw(ValidationError);
        expect(() => assertUnrankRosterCanEnable('acm', 'team')).to.throw(ValidationError);
    });

    it('sorts and dedupes a submitted list, and only checks newly added accounts', () => {
        expect(canonicalizeRosterUids([4, 2, 4, 9])).to.deep.equal([2, 4, 9]);
        expect(rosterUidChanges([2, 4], [4, 9])).to.deep.equal({ added: [9], removed: [2] });
        expect(() => assertAddedRosterUids([9], new Set([9]), true)).to.not.throw();
        expect(() => assertAddedRosterUids([8], new Set([9]), true)).to.throw(ValidationError);
        expect(() => assertAddedRosterUids([9], new Set([9]), false)).to.throw(ValidationError);
        expect(() => assertAddedRosterUids([], new Set(), false)).to.not.throw();
    });

    it('ignores a self-star request after the list is saved', () => {
        const locked = readUnrankRoster({ unrankRosterEnabled: true, unrankRosterUids: [7] });
        expect(resolveAttendUnrank(locked, 7, false)).to.equal(true);
        expect(resolveAttendUnrank(locked, 8, true)).to.equal(false);
        expect(resolveAttendUnrank({ kind: 'unlocked' }, 8, true)).to.equal(true);
        expect(resolveAttendUnrank({ kind: 'off' }, 8, false)).to.equal(undefined);
    });

    it('rewrites existing attendance to match the saved list', () => {
        expect(unrankUpdatesForRoster([
            { uid: 7, unrank: false },
            { uid: 8, unrank: true },
            { uid: 9, unrank: true },
        ], new Set([7, 9]))).to.deep.equal([
            { uid: 7, unrank: true },
            { uid: 8, unrank: false },
        ]);
    });

    it('tells the current user whether the saved list includes them without exposing the list', () => {
        expect(publicUnrankRoster({ unrankRosterEnabled: true, unrankRosterUids: [7] }, 7)).to.deep.equal({
            enabled: true,
            saved: true,
            viewerIncluded: true,
        });
        expect(publicUnrankRoster({ unrankRosterEnabled: true }, 7).saved).to.equal(false);
    });
});

describe('ContestUserHandler unrankRoster & canStar on configured sets', () => {
    function loadContestHandler(doc: Record<string, unknown>, statusDoc: Record<string, unknown> | null = null) {
        const contestPath = require.resolve('../src/handler/contest.ts');
        const originalLoad = Module._load;
        (global as any).Hydro ||= {};
        (global as any).Hydro.model ||= {};
        (global as any).Hydro.module ||= {};
        (global as any).Hydro.module.hash ||= {};
        (global as any).Hydro.ui ||= {};
        (global as any).Hydro.error ||= {};
        (global as any).Hydro.locales ||= {};
        const { PERM, PRIV, STATUS } = require('../src/model/builtin');
        const edits: Array<unknown[]> = [];
        const statusUpdates: Array<unknown[]> = [];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === contestPath) {
                if (request === '../context') return { Context: class {}, Service: class {} };
                if (request === '../service/server') {
                    return {
                        Handler: class {
                            domain = { _id: 'system' };
                            user = { _id: 1, hasPerm: () => true, hasPriv: () => true, own: () => true };
                            response: { body?: any; pjax?: string; template?: string } = { body: {} };
                            back() {}
                        },
                        param: () => () => undefined,
                        post: () => () => undefined,
                        Types: new Proxy({}, { get: () => () => ({}) }),
                    };
                }
                if (request === '../model/builtin') return { PERM, PRIV, STATUS };
                if (request === '../model/contest') {
                    return {
                        RULES: { acm: { hidden: false }, ioi: { hidden: false }, oi: { hidden: false }, exam: { hidden: false }, homework: { hidden: false } },
                        get: async () => doc,
                        getStatus: async () => statusDoc,
                        getMultiStatus: () => ({ project() { return this; }, toArray: async () => [] }),
                        getParticipationMode: (tdoc: { participationMode?: string }) => tdoc.participationMode || 'individual',
                        usesAcmScoring: (tdoc: { setConfig?: { settings?: { codePolicy?: string } }; rule?: string }) =>
                            tdoc.setConfig ? tdoc.setConfig.settings?.codePolicy === 'acm' : tdoc.rule === 'acm',
                        edit: async (...args: unknown[]) => {
                            edits.push(args);
                        },
                        rewriteUnrankFromRoster: async () => ({ updated: 0 }),
                        setStatus: async (...args: unknown[]) => {
                            statusUpdates.push(args);
                        },
                    };
                }
                if (request === '../model/user') {
                    return { __esModule: true, default: { getListForRender: async () => ({}) } };
                }
                if (request === '../service/bus' || request === '../service/db') {
                    return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}) } };
                }
                if (request.startsWith('../model/') || request.startsWith('../service/')) return { __esModule: true, default: {} };
            }
            if (request === '../service/bus' || request === '../service/db') {
                return { __esModule: true, default: { parallel: async () => undefined, on: () => undefined, collection: () => ({}) } };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let ContestUserHandlerCtor: new () => {
            tdoc: Record<string, unknown>;
            response: { body: Record<string, any> };
            get: (domainId: string, tid: ObjectId) => Promise<void>;
            postUnrankRosterSwitch: (domainId: string, tid: ObjectId, enabled: boolean) => Promise<void>;
            postRank: (domainId: string, tid: ObjectId, uid: number) => Promise<void>;
        };
        try {
            delete require.cache[contestPath];
            ({ ContestUserHandler: ContestUserHandlerCtor } = require(contestPath));
        } finally {
            Module._load = originalLoad;
        }
        const handler = new ContestUserHandlerCtor();
        handler.tdoc = doc;
        return { handler, edits, statusUpdates };
    }

    it('rejects unrank roster and hides canStar for configured exam and homework sets', async () => {
        for (const purpose of ['exam', 'homework'] as const) {
            const cfg = createDraftConfig(purpose);
            cfg.publication = 'published';
            cfg.settings.codePolicy = 'highest';
            const doc = {
                domainId: 'system',
                docId: new ObjectId(),
                owner: 1,
                rule: 'contest',
                setConfig: cfg,
            };
            const { handler } = loadContestHandler(doc, { uid: 7, attend: 1, unrank: false });
            await handler.get('system', doc.docId);
            expect(handler.response.body.unrankRoster.applicable, purpose).to.equal(false);
            expect(handler.response.body.canStar, purpose).to.equal(false);

            let switchErr: unknown = null;
            try {
                await handler.postUnrankRosterSwitch('system', doc.docId, true);
            } catch (err) {
                switchErr = err;
            }
            expect(switchErr, `${purpose} switch`).to.be.instanceOf(ValidationError);

            let rankErr: unknown = null;
            try {
                await handler.postRank('system', doc.docId, 7);
            } catch (err) {
                rankErr = err;
            }
            expect(rankErr, `${purpose} postRank`).to.be.instanceOf(ValidationError);
        }
    });

    it('enables unrank roster and exposes canStar for configured individual ACM/IOI contests and rejects codePolicy last', async () => {
        for (const policy of ['highest', 'acm'] as const) {
            const cfg = createDraftConfig('contest');
            cfg.publication = 'published';
            cfg.settings.codePolicy = policy;
            const doc = {
                domainId: 'system',
                docId: new ObjectId(),
                owner: 1,
                rule: 'contest',
                setConfig: cfg,
            };
            const { handler, edits } = loadContestHandler(doc);
            await handler.get('system', doc.docId);
            expect(handler.response.body.unrankRoster.applicable, policy).to.equal(true);
            expect(handler.response.body.canStar, policy).to.equal(true);
            await handler.postUnrankRosterSwitch('system', doc.docId, true);
            expect(edits).to.have.length(1);
        }

        const lastCfg = createDraftConfig('contest');
        lastCfg.publication = 'published';
        lastCfg.settings.codePolicy = 'last';
        const lastDoc = {
            domainId: 'system',
            docId: new ObjectId(),
            owner: 1,
            rule: 'contest',
            setConfig: lastCfg,
        };
        const { handler: lastHandler } = loadContestHandler(lastDoc);
        await lastHandler.get('system', lastDoc.docId);
        expect(lastHandler.response.body.unrankRoster.applicable).to.equal(false);
        expect(lastHandler.response.body.canStar).to.equal(false);
    });
});
