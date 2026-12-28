import { describe, it } from 'node:test';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { parseRoundTid, parseSaveBody } from '../src/lib/set-answer-request';

describe('problem set answer request', () => {
    it('accepts a versioned save bound to one round and question kind', () => {
        const tid = new ObjectId().toHexString();
        const roundId = new ObjectId().toHexString();
        const parsed = parseSaveBody({
            domainId: 'system',
            tid,
            roundId,
            kind: 'single',
            operationId: 'save-0001',
            items: [{ pid: 3, body: { q1: 'A' }, baseVersion: 0 }],
        });
        expect(parsed.operationId).to.equal('save-0001');
        expect(parsed.items).to.deep.equal([{ pid: 3, body: { q1: 'A' }, baseVersion: 0 }]);
        expect(parsed.roundId.toHexString()).to.equal(roundId);
        expect(parsed.kind).to.equal('single');
        expect(parseRoundTid({ tid }).toHexString()).to.equal(tid);
    });

    it('rejects a stale-looking duplicate and an unknown field', () => {
        expect(() => parseSaveBody({
            operationId: 'save-0001',
            items: [{ pid: 3, body: 'A', baseVersion: 0 }, { pid: 3, body: 'B', baseVersion: 0 }],
        })).to.throw();
        expect(() => parseSaveBody({ operationId: 'save-0001', items: [], extra: true })).to.throw();
    });

    it('rejects forged scores, malformed answer values and missing round identity', () => {
        const valid = { roundId: new ObjectId().toHexString(), kind: 'single', operationId: 'save-0001',
            items: [{ pid: 3, body: { q1: 'A' }, baseVersion: 0 }] };
        expect(() => parseSaveBody({ ...valid, items: [{ ...valid.items[0], rawScore: 100 }] })).to.throw();
        expect(() => parseSaveBody({ ...valid, items: [{ ...valid.items[0], body: { q1: { score: 100 } } }] })).to.throw();
        expect(() => parseSaveBody({ ...valid, roundId: undefined })).to.throw();
        expect(() => parseSaveBody({ ...valid, kind: 'invented' })).to.throw();
    });

    it('validates expectedControlVersion consistently across body and query', () => {
        const host = globalThis as unknown as { Hydro?: Record<string, unknown>; app?: Record<string, unknown> };
        const hadHydro = Object.hasOwn(host, 'Hydro');
        const hadApp = Object.hasOwn(host, 'app');
        const prevHydro = host.Hydro;
        const prevApp = host.app;
        host.Hydro = host.Hydro ?? { model: {}, ui: { nodes: {} }, error: {}, lib: {}, service: {}, module: { hash: {} }, script: {}, handler: {} };
        host.app = host.app ?? {
            on: () => {},
            broadcast: () => {},
            inject: () => {},
            get: (key: string) => (key === 'db' ? { collection: () => ({}) } : undefined),
        };
        try {
            const { parseOptionalExpectedControlVersion } = require('../src/lib/set-student-state') as {
                parseOptionalExpectedControlVersion: (body: unknown, query?: unknown) => number | undefined;
            };
            expect(parseOptionalExpectedControlVersion({ expectedControlVersion: 0 })).to.equal(0);
            expect(parseOptionalExpectedControlVersion({ expectedControlVersion: '12' })).to.equal(12);
            expect(parseOptionalExpectedControlVersion({}, { expectedControlVersion: '9' })).to.equal(9);
            expect(parseOptionalExpectedControlVersion({ expectedControlVersion: 3 }, { expectedControlVersion: '3' })).to.equal(3);
            expect(() => parseOptionalExpectedControlVersion({ expectedControlVersion: 3 }, { expectedControlVersion: '4' })).to.throw();
            expect(() => parseOptionalExpectedControlVersion({ expectedControlVersion: 1.5 })).to.throw();
            expect(() => parseOptionalExpectedControlVersion({ expectedControlVersion: -1 })).to.throw();
        } finally {
            if (hadHydro) host.Hydro = prevHydro;
            else delete host.Hydro;
            if (hadApp) host.app = prevApp;
            else delete host.app;
        }
    });
});
