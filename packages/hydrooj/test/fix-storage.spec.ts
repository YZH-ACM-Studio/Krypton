import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

describe('fixStorage script safety (#219:G01-01)', () => {
    it('skips non-directory root entries and lowercases link in-place when _id is already lowercase', async () => {
        const storageDir = mkdtempSync(join(tmpdir(), 'fix-storage-test-'));
        try {
            // Regular file at storage root must not throw ENOTDIR
            writeFileSync(join(storageDir, '.DS_Store'), 'junk');
            mkdirSync(join(storageDir, 'AbC'), { recursive: true });
            writeFileSync(join(storageDir, 'AbC', 'Data.TXT'), 'hello');

            const docs: Array<{ _id: string; link?: string; size?: number }> = [
                { _id: 'abc/123.txt', link: 'AbC/456.txt', size: 5 },
                { _id: 'XyZ/789.txt', link: 'XyZ/789.txt', size: 9 },
            ];
            const updateCalls: Array<{ filter: any; update: any }> = [];
            const insertCalls: any[] = [];
            const deleteCalls: any[] = [];

            const matchesUpper = (val?: string) => typeof val === 'string' && /[A-Z]/.test(val);
            const storageColl = {
                find() {
                    const snapshot = docs.filter((d) => matchesUpper(d._id) || matchesUpper(d.link)).map((d) => ({ ...d }));
                    return {
                        async *[Symbol.asyncIterator]() {
                            for (const item of snapshot) yield item;
                        },
                    };
                },
                async insertOne(doc: { _id: string; link?: string; size?: number }) {
                    insertCalls.push(doc);
                    if (docs.some((d) => d._id === doc._id)) {
                        const err = new Error(`E11000 duplicate key error: ${doc._id}`) as Error & { code?: number };
                        err.code = 11000;
                        throw err;
                    }
                    docs.push({ ...doc });
                },
                async deleteOne(filter: { _id: string }) {
                    deleteCalls.push(filter);
                    const idx = docs.findIndex((d) => d._id === filter._id);
                    if (idx >= 0) docs.splice(idx, 1);
                },
                async updateOne(filter: { _id: string }, update: { $set: Record<string, unknown> }) {
                    updateCalls.push({ filter, update });
                    const row = docs.find((d) => d._id === filter._id);
                    if (row) Object.assign(row, update.$set);
                },
            };

            let registeredFn!: (arg: Record<string, unknown>, report: (ev: unknown) => void) => Promise<boolean>;
            const { apply } = require('../src/script/fixStorage') as typeof import('../src/script/fixStorage');
            apply({
                addScript(_name: string, _desc: string, _schema: unknown, fn: typeof registeredFn) {
                    registeredFn = fn;
                },
                get(name: string) {
                    if (name === 'storage') return { status: async () => ({ type: 'Local', dir: storageDir }) };
                    if (name === 'db') return { collection: (c: string) => (c === 'storage' ? storageColl : null) };
                    return null;
                },
            } as any);

            const ok = await registeredFn({}, () => {});
            assert.equal(ok, true);
            assert.equal(existsSync(join(storageDir, 'abc', 'data.txt')), true);
            assert.equal(existsSync(join(storageDir, '.DS_Store')), true);
            assert.deepEqual(
                docs.sort((a, b) => a._id.localeCompare(b._id)),
                [
                    { _id: 'abc/123.txt', link: 'abc/456.txt', size: 5 },
                    { _id: 'xyz/789.txt', link: 'xyz/789.txt', size: 9 },
                ],
            );
            assert.equal(updateCalls.length, 1);
            assert.deepEqual(updateCalls[0], { filter: { _id: 'abc/123.txt' }, update: { $set: { link: 'abc/456.txt' } } });
            assert.equal(insertCalls.length, 1);
            assert.equal(insertCalls[0]._id, 'xyz/789.txt');
            assert.equal(deleteCalls.length, 1);
            assert.equal(deleteCalls[0]._id, 'XyZ/789.txt');
        } finally {
            rmSync(storageDir, { recursive: true, force: true });
        }
    });
});
