import { expect } from 'chai';
import { afterEach, describe, it } from 'node:test';

const Module = require('module');
const hooksPath = require.resolve('../src/hooks.ts');
const originalLoad = Module._load;

const clearVerifierCalls: Array<{ domainId: string; pid: number; opts: Record<string, unknown> }> = [];

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === hooksPath) {
        if (request === 'hydrooj') return {};
        if (request === './model') {
            return {
                permitsModel: {
                    async clearVerifiersForProblem(domainId: string, pid: number, opts: Record<string, unknown>) {
                        clearVerifierCalls.push({ domainId, pid, opts });
                        return 0;
                    },
                },
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

let isLegacyPublishTransition: (
    pdoc: { authoringMode?: string; hidden?: boolean } | null | undefined,
    previous?: { hidden?: boolean },
) => boolean;
let resolveLegacyPublishActor: (
    previous?: { hidden?: boolean; actor?: unknown },
    checkVirtualUid?: (uid: number) => Promise<boolean>,
) => Promise<number>;
let attachHooks: (ctx: { on: (event: string, cb: (...args: any[]) => Promise<void> | void) => void }) => void;
try {
    delete require.cache[hooksPath];
    ({ isLegacyPublishTransition, resolveLegacyPublishActor, attachHooks } = require(hooksPath));
} finally {
    Module._load = originalLoad;
}

describe('permit lifecycle hook transitions', () => {
    const originalHydro = (globalThis as { Hydro?: unknown }).Hydro;

    afterEach(() => {
        clearVerifierCalls.length = 0;
        if (originalHydro === undefined) delete (globalThis as { Hydro?: unknown }).Hydro;
        else (globalThis as { Hydro?: unknown }).Hydro = originalHydro;
    });

    it('clears legacy verifiers only for a real hidden-to-visible publication', () => {
        expect(isLegacyPublishTransition({ hidden: false }, { hidden: true })).to.equal(true);
        expect(isLegacyPublishTransition({ hidden: false }, { hidden: false })).to.equal(false);
        expect(isLegacyPublishTransition({ hidden: false })).to.equal(false);
        expect(isLegacyPublishTransition({ hidden: true }, { hidden: true })).to.equal(false);
        expect(isLegacyPublishTransition({ hidden: false, authoringMode: 'managed' }, { hidden: true })).to.equal(false);
    });

    it('uses prevState.actor for legacy publish cleanup and falls back to 0 for missing or virtual actors instead of pdoc.owner', async () => {
        const virtualUids = new Set([500]);
        (globalThis as { Hydro?: unknown }).Hydro = {
            model: {
                virtualAccount: {
                    getVirtualAccountByUid: async (uid: number) => (virtualUids.has(uid) ? { uid } : null),
                },
            },
        };

        expect(await resolveLegacyPublishActor({ hidden: true, actor: 2 })).to.equal(2);
        expect(await resolveLegacyPublishActor({ hidden: true })).to.equal(0);
        expect(await resolveLegacyPublishActor({ hidden: true, actor: 500 })).to.equal(0);
        expect(await resolveLegacyPublishActor({ hidden: true, actor: -1 })).to.equal(0);

        const listeners = new Map<string, (...args: any[]) => Promise<void>>();
        attachHooks({
            on(event, cb) {
                listeners.set(event, cb as (...args: any[]) => Promise<void>);
            },
        });
        const onEdit = listeners.get('problem/edit')!;
        expect(onEdit).to.be.a('function');

        // 1. Authorized publish of a problem owned by a virtual account: passes real prevState.actor + writeClaimRequestId
        await onEdit({ domainId: 'system', docId: 42, owner: 500, hidden: false }, 'claim-req-1', { hidden: true, actor: 2 });
        expect(clearVerifierCalls).to.have.lengthOf(1);
        expect(clearVerifierCalls[0]).to.deep.equal({
            domainId: 'system',
            pid: 42,
            opts: {
                requestId: 'problem-publish:system:42',
                actor: 2,
                writeClaimRequestId: 'claim-req-1',
            },
        });

        // 2. System auto-unhide (no prevState.actor): falls back to 0 and never passes virtual pdoc.owner (500)
        clearVerifierCalls.length = 0;
        await onEdit({ domainId: 'system', docId: 43, owner: 500, hidden: false }, undefined, { hidden: true });
        expect(clearVerifierCalls).to.have.lengthOf(1);
        expect(clearVerifierCalls[0].opts.actor).to.equal(0);
        expect(clearVerifierCalls[0].opts.writeClaimRequestId).to.equal(undefined);

        // 3. Even if a virtual UID were supplied as prevState.actor, falls back to 0
        clearVerifierCalls.length = 0;
        await onEdit({ domainId: 'system', docId: 44, owner: 500, hidden: false }, undefined, { hidden: true, actor: 500 });
        expect(clearVerifierCalls).to.have.lengthOf(1);
        expect(clearVerifierCalls[0].opts.actor).to.equal(0);
    });
});
