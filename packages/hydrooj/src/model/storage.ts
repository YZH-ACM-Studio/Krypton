import { extname } from 'path';
import { escapeRegExp, omit } from 'lodash';
import moment from 'moment-timezone';
import type { Filter, ObjectId } from 'mongodb';
import { nanoid } from 'nanoid';
import type { Readable } from 'stream';
import { Logger } from '@hydrooj/utils';
import { Context } from '../context';
import { FileNode } from '../interface';
import { allSettledOrThrow } from '../lib/all-settled';
import mime from '../lib/mime';
import { replaceStoredObject } from '../lib/storage-replacement';
import db from '../service/db';
import storage, { encodeRFC5987ValueChars } from '../service/storage';
import ScheduleModel from './schedule';
import system from './system';

const logger = new Logger('storage');

export const STORAGE_PRUNE_BATCH_SIZE = 100;
export const STORAGE_PRUNE_MAX_BATCHES = 100;
export const STORAGE_PRUNE_MAX_FAILURES = 50;

export interface StorageDeleteOptions {
    excludeIds?: ReadonlyArray<string | ObjectId>;
}

export { encodeRFC5987ValueChars };

function assertStorageMetaRecord(metaData: unknown): asserts metaData is Record<string, string | number> {
    if (typeof metaData !== 'object' || metaData === null || Array.isArray(metaData)) {
        throw new TypeError('storage metadata must be a record of string or number');
    }
    const prototype = Object.getPrototypeOf(metaData);
    if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError('storage metadata must be a record of string or number');
    }
    if (Object.getOwnPropertySymbols(metaData).length > 0) {
        throw new TypeError('storage metadata must be a record of string or number');
    }
    for (const key of Object.getOwnPropertyNames(metaData)) {
        const descriptor = Object.getOwnPropertyDescriptor(metaData, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
            throw new TypeError(`storage metadata field ${key} must be a string or number`);
        }
        const value: unknown = descriptor.value;
        if (typeof value !== 'string' && typeof value !== 'number') {
            throw new TypeError(`storage metadata field ${key} must be a string or number`);
        }
    }
}

export class StorageModel {
    static coll = db.collection('storage');

    static generateId(ext: string) {
        return `${nanoid(3).replace(/[_-]/g, '0')}/${nanoid().replace(/[_-]/g, '0')}${ext}`.toLowerCase();
    }

    static async put(path: string, file: string | Buffer | Readable, owner?: number) {
        const meta = {};
        meta['Content-Type'] = mime(path);
        let _id = StorageModel.generateId(extname(path));
        // Make sure id is not used

        while (await StorageModel.coll.findOne({ _id })) _id = StorageModel.generateId(extname(path));
        await replaceStoredObject(
            file,
            () => storage.put(_id, file, meta),
            () => storage.getMeta(_id),
            async ({ metaData, size, etag }) => {
                assertStorageMetaRecord(metaData);
                await StorageModel.coll.insertOne({
                    _id,
                    meta: metaData,
                    path,
                    size,
                    etag,
                    lastModified: new Date(),
                    owner,
                });
            },
            () => StorageModel.del([path], owner, { excludeIds: [_id] }),
            () => storage.del(_id),
        );
        return path;
    }

    static get(path: string): Promise<Readable>;
    static get(path: string, savePath: string): Promise<null>;
    static get(path: string, savePath?: string): Promise<Readable | null>;
    static async get(path: string, savePath?: string): Promise<Readable | null> {
        const value = await StorageModel.coll.findOneAndUpdate(
            { path, autoDelete: null },
            { $set: { lastUsage: new Date() } },
            { returnDocument: 'after' },
        );
        const target = value?.link || value?._id || path;
        if (savePath !== undefined) return await storage.get(target, savePath);
        return await storage.get(target);
    }

    /** Select and open one exact storage object, even if another upload replaces the path during the read. */
    static async getByEtag(path: string, etag: string) {
        if (typeof etag !== 'string' || !etag.trim()) throw new TypeError('storage_file_version_required');
        const value = await StorageModel.coll.findOneAndUpdate(
            { path, autoDelete: null, etag },
            { $set: { lastUsage: new Date() } },
            { returnDocument: 'after', projection: { _id: 1, link: 1, size: 1 } },
        );
        if (!value) return null;
        return { size: value.size, body: await storage.get(value.link || value._id) };
    }

    static async getRange(path: string, start: number, end: number) {
        const value = await StorageModel.coll.findOneAndUpdate(
            { path, autoDelete: null },
            { $set: { lastUsage: new Date() } },
            { returnDocument: 'after' },
        );
        if (!value) throw new Error(`File not found: ${path}`);
        return await storage.getRange(value.link || value._id, start, end);
    }

    static async rename(path: string, newPath: string, operator: null | number = 1) {
        return await StorageModel.coll.updateOne(
            { path, autoDelete: null },
            { $set: { path: newPath }, ...(operator !== null ? { $push: { operator } } : {}) },
        );
    }

    private static async _swapId(fileA: FileNode, fileB: FileNode) {
        // try to swap the two file with same content to make sure the first file is no longer being referenced
        // Example
        // _id: A, path: C, meta: R
        // _id: B, path: D, link: A, meta: P
        // and we want to delete path=B, the result should be
        // _id: A, path: D, meta: P
        // _id: B, path: C, link: A, meta: R
        await allSettledOrThrow(
            [
                () => StorageModel.coll.updateOne({ _id: fileA._id }, { $set: omit(fileB, ['_id', 'link']) }),
                () => StorageModel.coll.updateOne({ _id: fileB._id }, { $set: omit(fileA, ['_id', 'link']) }),
            ],
            `Storage link swap failed for ${fileA._id} and ${fileB._id}`,
        );
    }

    static async del(path: string[], operator = 1, options?: StorageDeleteOptions) {
        if (!path.length) return;
        const excludeIds = options?.excludeIds?.length ? [...options.excludeIds] : undefined;
        // files pending to be deleted
        const pendingFilter: Filter<FileNode> = {
            path: { $in: path },
            autoDelete: null,
            ...(excludeIds ? { _id: { $nin: excludeIds as unknown as string[] } } : {}),
        };
        const pendingDelete = await StorageModel.coll.find(pendingFilter).toArray();
        if (!pendingDelete.length) return;
        // all files not going to be deleted but affected (referencing to the files to be deleted)
        const pendingIds = pendingDelete.map((i) => i._id);
        const linked = await StorageModel.coll
            .find({ link: { $in: pendingIds }, path: { $nin: path }, autoDelete: null })
            .toArray();
        const linkedByTarget = new Map<string, FileNode[]>();
        for (const row of linked) {
            if (!row.link) continue;
            const bucket = linkedByTarget.get(row.link);
            if (bucket) bucket.push(row);
            else linkedByTarget.set(row.link, [row]);
        }
        const fileIds: string[] = [];
        for (const i of pendingDelete) {
            const affected = linkedByTarget.get(i._id);
            if (!affected?.length) {
                fileIds.push(i._id);
                continue;
            }
            await StorageModel._swapId(i, affected[0]);
            fileIds.push(affected[0]._id); // we already swapped the two files, so we need to delete the other one
        }
        const autoDelete = moment().add(7, 'day').toDate();
        await StorageModel.coll.updateMany({ _id: { $in: fileIds } }, { $set: { autoDelete }, $push: { operator } });
    }

    static async list(target: string, recursive = true) {
        if (target.includes('..') || target.includes('//')) throw new Error('Invalid path');
        if (target.length && !target.endsWith('/')) target += '/';
        const results = await StorageModel.coll
            .find({
                path: { $regex: `^${escapeRegExp(target)}${recursive ? '' : '[^/]+$'}` },
                autoDelete: null,
            })
            .toArray();
        return results.map((i) => ({
            ...i,
            name: i.path.split(target)[1],
        }));
    }

    static async getMeta(path: string) {
        const value = await StorageModel.coll.findOneAndUpdate(
            { path, autoDelete: null },
            { $set: { lastUsage: new Date() } },
            { returnDocument: 'after' },
        );
        if (!value) return null;
        return {
            ...value.meta,
            size: value.size,
            lastModified: value.lastModified,
            etag: value.etag,
        };
    }

    static async signDownloadLink(target: string, filename?: string, noExpire = false, useAlternativeEndpointFor?: 'user' | 'judge') {
        const res = await StorageModel.coll.findOneAndUpdate({ path: target, autoDelete: null }, { $set: { lastUsage: new Date() } });
        return await storage.signDownloadLink(res?.link || res?._id || target, filename, noExpire, useAlternativeEndpointFor);
    }

    static async signDownloadLinks(
        targets: Array<{ path: string; filename?: string }>,
        noExpire = false,
        useAlternativeEndpointFor?: 'user' | 'judge',
    ): Promise<string[]> {
        if (!targets.length) return [];
        const uniquePaths = Array.from(new Set(targets.map((item) => item.path)));
        const docs = await StorageModel.coll
            .find({ path: { $in: uniquePaths }, autoDelete: null }, { projection: { _id: 1, path: 1, link: 1 } })
            .toArray();
        const byPath = new Map<string, { _id: string; link?: string }>();
        for (const doc of docs) {
            if (!byPath.has(doc.path)) byPath.set(doc.path, doc);
        }
        if (docs.length) {
            await StorageModel.coll.updateMany(
                { path: { $in: uniquePaths }, autoDelete: null },
                { $set: { lastUsage: new Date() } },
            );
        }
        const results = Array.from<string>({ length: targets.length });
        const concurrency = Math.min(16, targets.length);
        let cursor = 0;
        const worker = async () => {
            while (cursor < targets.length) {
                const index = cursor++;
                const { path: targetPath, filename } = targets[index];
                const doc = byPath.get(targetPath);
                results[index] = await storage.signDownloadLink(
                    doc?.link || doc?._id || targetPath,
                    filename,
                    noExpire,
                    useAlternativeEndpointFor,
                );
            }
        };
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        return results;
    }

    static async move(src: string, dst: string) {
        const res = await StorageModel.coll.findOneAndUpdate({ path: src, autoDelete: null }, { $set: { path: dst } });
        return !!res;
    }

    static async exists(path: string) {
        const value = await StorageModel.coll.findOne({ path, autoDelete: null });
        return !!value;
    }

    static async copy(src: string, dst: string) {
        const value = await StorageModel.coll.findOneAndUpdate(
            { path: src, autoDelete: null },
            { $set: { lastUsage: new Date() } },
            { returnDocument: 'after' },
        );
        if (!value) throw new Error(`Original file ${src} not found`);
        const meta = {};
        await StorageModel.del([dst]);
        meta['Content-Type'] = mime(dst);
        let _id = StorageModel.generateId(extname(dst));
        // Make sure id is not used

        while (await StorageModel.coll.findOne({ _id })) _id = StorageModel.generateId(extname(dst));
        await StorageModel.coll.insertOne({
            ...value,
            _id,
            path: dst,
            link: value.link || value._id,
            lastModified: new Date(),
            owner: value.owner || 1,
        });
        return _id;
    }
}

export async function cleanFiles() {
    const submissionKeepDate = system.get('submission.saveDays');
    if (submissionKeepDate) {
        const shouldDelete = moment().subtract(submissionKeepDate, 'day').toDate();
        const res = await StorageModel.coll
            .find({
                path: /^submission\//,
                lastModified: { $lt: shouldDelete },
                autoDelete: null,
            })
            .toArray();
        const paths = res.map((i) => i.path);
        await StorageModel.del(paths);
    }
    if (system.get('server.keepFiles')) return;
    const now = new Date();
    const failedIds: string[] = [];
    for (let batchIndex = 0; batchIndex < STORAGE_PRUNE_MAX_BATCHES; batchIndex++) {
        const filter: Filter<FileNode> = {
            autoDelete: { $type: 'date', $lte: now },
            ...(failedIds.length ? { _id: { $nin: failedIds } } : {}),
        };
        const batch = await StorageModel.coll
            .find(filter)
            .sort({ autoDelete: 1, _id: 1 })
            .limit(STORAGE_PRUNE_BATCH_SIZE)
            .toArray();
        if (!batch.length) break;

        const deletableIds: string[] = [];
        let hitFailureCap = false;
        for (const doc of batch) {
            if (!doc.link) {
                try {
                    await storage.del(doc._id);
                } catch (error) {
                    failedIds.push(doc._id);
                    logger.error('Failed to delete expired storage blob id=%s path=%s: %s', doc._id, doc.path, error);
                    if (failedIds.length >= STORAGE_PRUNE_MAX_FAILURES) {
                        hitFailureCap = true;
                        break;
                    }
                    continue;
                }
            }
            deletableIds.push(doc._id);
        }

        if (deletableIds.length) {
            await StorageModel.coll.deleteMany({
                _id: { $in: deletableIds },
                autoDelete: { $type: 'date', $lte: now },
            });
        }

        if (hitFailureCap) {
            logger.warn('Aborted remaining storage prune batches after %d blob deletion failures', failedIds.length);
            break;
        }
        if (batch.length < STORAGE_PRUNE_BATCH_SIZE) break;
    }
}

export async function apply(ctx: Context) {
    ctx.on('domain/delete', async (domainId) => {
        const [problemFiles, contestFiles, trainingFiles, courseFiles] = await Promise.all([
            StorageModel.list(`problem/${domainId}`),
            StorageModel.list(`contest/${domainId}`),
            StorageModel.list(`training/${domainId}`),
            StorageModel.list(`course/${domainId}`),
        ]);
        await StorageModel.del(
            problemFiles
                .concat(contestFiles)
                .concat(trainingFiles)
                .concat(courseFiles)
                .map((i) => i.path),
        );
    });
    await ctx.inject(['worker'], (c) => {
        c.worker.addHandler('storage.prune', cleanFiles);
    });
    if (process.env.NODE_APP_INSTANCE !== '0') return;
    await db.ensureIndexes(
        StorageModel.coll,
        { key: { path: 1 }, name: 'path' },
        { key: { path: 1, autoDelete: 1 }, sparse: true, name: 'autoDelete' },
        { key: { autoDelete: 1 }, name: 'autoDeleteAt', partialFilterExpression: { autoDelete: { $type: 'date' } } },
        { key: { link: 1 }, sparse: true, name: 'link' },
    );
    if (!(await ScheduleModel.count({ type: 'schedule', subType: 'storage.prune' }))) {
        await ScheduleModel.add({
            type: 'schedule',
            subType: 'storage.prune',
            executeAfter: moment().startOf('hour').toDate(),
            interval: [1, 'hour'],
        });
    }
}

global.Hydro.model.storage = StorageModel;
export default StorageModel;
