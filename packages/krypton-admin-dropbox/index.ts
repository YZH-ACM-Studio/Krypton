/**
 * @hydrooj/krypton-admin-dropbox — system-admin temporary file cabinet.
 *
 * Loaded as a built-in addon. See packages/hydrooj/src/loader.ts:BUILTIN_ADDONS.
 */
import type { Context } from 'hydrooj';
import { ensureIndexes } from './src/db';
import { applyHandlers } from './src/handler';
import {
    ADMIN_DROPBOX_MAX_FILE_BYTES_SETTING,
    ADMIN_DROPBOX_PURGE_BATCH_LIMIT,
    ADMIN_DROPBOX_PURGE_INTERVAL_MS,
    configuredMaxFileBytes,
    purgeExpired,
    registerAdminDropboxPurgeSchedule,
    registerAdminDropboxSettings,
    runScheduledPurgeSweep,
} from './src/model';

export { canUseAdminDropbox } from './src/auth';
export {
    ADMIN_DROPBOX_MAX_FILE_BYTES_SETTING,
    ADMIN_DROPBOX_PURGE_BATCH_LIMIT,
    ADMIN_DROPBOX_PURGE_INTERVAL_MS,
    configuredMaxFileBytes,
    purgeExpired,
    registerAdminDropboxPurgeSchedule,
    registerAdminDropboxSettings,
    runScheduledPurgeSweep,
};
export * from './src/types';

export async function apply(ctx: Context) {
    await ensureIndexes();
    registerAdminDropboxSettings(ctx);
    registerAdminDropboxPurgeSchedule(ctx);
    applyHandlers(ctx);
}
