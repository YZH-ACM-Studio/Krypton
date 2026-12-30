/**
 * @hydrooj/krypton-collect — teacher file collection.
 *
 * Loaded as a built-in addon. See packages/hydrooj/src/loader.ts:BUILTIN_ADDONS.
 */
import { StorageModel, type Context } from 'hydrooj';
import { ensureIndexes, filesColl, requestsColl, submissionsColl } from './src/db';
import { applyHandlers } from './src/handler';
import { migrationScripts } from './src/migration';
import { getSigningBindingContext } from './src/model';
import { applySigningHandlers } from './src/signing-handler';

export { canCreateCollect, canEditCollect, canViewCollect } from './src/auth';
export { existsByCourse, existsRequiringCourseExam, listByCourse, listByCourseChapter } from './src/course-query';
export {
    COLLECT_DEFAULT_FILE_NAME_TEMPLATE,
    COLLECT_DEFAULT_PACK_LAYOUT,
    COLLECT_NAME_TOKENS,
} from './src/name-format';
export * from './src/types';

export async function apply(ctx: Context) {
    await ensureIndexes();
    global.Hydro.model.collect = { getSigningBindingContext };
    applyHandlers(ctx);
    applySigningHandlers(ctx);
    ctx.on('domain/delete', async (domainId: string) => {
        const storagePaths = new Set<string>();
        if (typeof StorageModel.list === 'function') {
            const listed = await StorageModel.list(`collect/${domainId}`);
            for (const item of listed || []) {
                if (item?.path) storagePaths.add(item.path);
            }
        }
        const [fileRows, requestRows] = await Promise.all([
            filesColl.find({ domainId }, { projection: { storagePath: 1 } }).toArray(),
            requestsColl
                .find({ domainId, 'signing.templateAsset.storagePath': { $exists: true } }, { projection: { 'signing.templateAsset.storagePath': 1 } })
                .toArray(),
        ]);
        for (const file of fileRows) {
            if (file?.storagePath) storagePaths.add(file.storagePath);
        }
        for (const req of requestRows) {
            const signing = req?.signing as { templateAsset?: { storagePath?: string } } | undefined;
            const tplPath = signing?.templateAsset?.storagePath;
            if (tplPath) storagePaths.add(tplPath);
        }
        const operations: Array<() => unknown> = [
            () => filesColl.deleteMany({ domainId }),
            () => submissionsColl.deleteMany({ domainId }),
            () => requestsColl.deleteMany({ domainId }),
        ];
        if (storagePaths.size) {
            operations.unshift(() => StorageModel.del([...storagePaths]));
        }
        const settled = await Promise.allSettled(operations.map((op) => Promise.resolve().then(op)));
        const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (rejected.length === 1) throw rejected[0].reason;
        if (rejected.length > 1) {
            throw new AggregateError(
                rejected.map((entry) => entry.reason),
                `Multiple cleanup operations failed for domain ${domainId}`,
            );
        }
    });
    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('collect', migrationScripts);
    });
}
