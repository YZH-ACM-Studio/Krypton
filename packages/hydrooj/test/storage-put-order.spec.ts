import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import { replaceStoredObject } from '../src/lib/storage-replacement';

function missingUpload(): NodeJS.ErrnoException {
    const error = new Error(
        "ENOENT: no such file or directory, copyfile '/tmp/hydro/upload/0/i3ow9uwka05ubsik9xd4f70xs.in' -> '/data/file/hydro/ryn/rtaflvyliyvhchiwillzw.in'",
    ) as NodeJS.ErrnoException;
    error.code = 'ENOENT';
    return error;
}

describe('stored object replacement', () => {
    it('does not retire the live file when the upload temp is already gone', async () => {
        const events: string[] = [];
        const error = await replaceStoredObject(
            '/tmp/hydro/upload/0/missing.in',
            async () => {
                events.push('blob');
                throw missingUpload();
            },
            async () => {
                events.push('meta');
                return { metaData: {}, size: 1, etag: 'etag' };
            },
            async () => {
                events.push('insert');
            },
            async () => {
                events.push('retire');
            },
            async () => {
                events.push('cleanup');
            },
        ).catch((caught) => caught);

        expect(error?.name).to.equal('ValidationError');
        expect(events).to.deep.equal(['blob']);
    });

    it('stores and inserts the new object before retiring the previous live rows', async () => {
        const events: string[] = [];
        await replaceStoredObject(
            '/tmp/hydro/upload/0/present.in',
            async () => {
                events.push('blob');
            },
            async () => {
                events.push('meta');
                return { metaData: { 'Content-Type': 'text/plain' }, size: 4, etag: 'etag' };
            },
            async (meta) => {
                events.push('insert');
                expect(meta).to.deep.equal({ metaData: { 'Content-Type': 'text/plain' }, size: 4, etag: 'etag' });
            },
            async () => {
                events.push('retire');
            },
            async () => {
                events.push('cleanup');
            },
        );

        expect(events).to.deep.equal(['blob', 'meta', 'insert', 'retire']);
    });

    it('cleans up the orphan blob and preserves live rows when readMeta or insert fails after writeBlob', async () => {
        for (const stage of ['meta', 'insert'] as const) {
            const events: string[] = [];
            const cause = new Error(`${stage} failed`);
            const error = await replaceStoredObject(
                Buffer.from('payload'),
                async () => {
                    events.push('blob');
                },
                async () => {
                    events.push('meta');
                    if (stage === 'meta') throw cause;
                    return { metaData: { bad: {} }, size: 7, etag: 'etag' };
                },
                async () => {
                    events.push('insert');
                    if (stage === 'insert') throw cause;
                },
                async () => {
                    events.push('retire');
                },
                async () => {
                    events.push('cleanup');
                },
            ).catch((caught) => caught);

            expect(error).to.equal(cause);
            expect(events).to.deep.equal(stage === 'meta' ? ['blob', 'meta', 'cleanup'] : ['blob', 'meta', 'insert', 'cleanup']);
        }
    });

    it('still rethrows the primary error when orphan cleanup also fails', async () => {
        const events: string[] = [];
        const primary = new TypeError('invalid metadata');
        const error = await replaceStoredObject(
            Buffer.from('payload'),
            async () => {
                events.push('blob');
            },
            async () => {
                events.push('meta');
                return { metaData: null, size: 7, etag: 'etag' };
            },
            async () => {
                events.push('insert');
                throw primary;
            },
            async () => {
                events.push('retire');
            },
            async () => {
                events.push('cleanup');
                throw new Error('s3 delete failed');
            },
        ).catch((caught) => caught);

        expect(error).to.equal(primary);
        expect(events).to.deep.equal(['blob', 'meta', 'insert', 'cleanup']);
    });

    it('keeps a non-upload ENOENT as the original failure and still does not retire the live file', async () => {
        const events: string[] = [];
        const cause = missingUpload();
        const error = await replaceStoredObject(
            Buffer.from('3'),
            async () => {
                events.push('blob');
                throw cause;
            },
            async () => {
                events.push('meta');
                return { metaData: {}, size: 1, etag: 'etag' };
            },
            async () => {
                events.push('insert');
            },
            async () => {
                events.push('retire');
            },
            async () => {
                events.push('cleanup');
            },
        ).catch((caught) => caught);

        expect(error).to.equal(cause);
        expect(events).to.deep.equal(['blob']);
    });

    it('wires problem file replacement through insert-before-retire with excludeIds and orphan cleanup', () => {
        const source = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/storage.ts'), 'utf8');
        const put = source.slice(source.indexOf('static async put('), source.indexOf('static async get('));
        const writeBlob = put.indexOf('() => storage.put(_id, file, meta)');
        const insert = put.indexOf('StorageModel.coll.insertOne');
        const retire = put.indexOf('() => StorageModel.del([path], owner, { excludeIds: [_id] })');
        const cleanup = put.indexOf('() => storage.del(_id)');
        expect(writeBlob).to.be.greaterThan(-1);
        expect(insert).to.be.greaterThan(writeBlob);
        expect(retire).to.be.greaterThan(insert);
        expect(cleanup).to.be.greaterThan(retire);

        const claim = readFileSync(resolve(process.cwd(), 'packages/hydrooj/src/model/problem.ts'), 'utf8');
        expect(claim).to.include('throw problemWritePreflightFailure(error);');
    });
});
