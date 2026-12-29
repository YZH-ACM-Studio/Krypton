/**
 * Fresh-install consistency verification only.
 * Existing single-tree deployments must run the offline mindmap:migrate-v3 migration.
 */
import { Logger } from '@hydrooj/utils';
import type { Context } from 'hydrooj';
import { oncePerSetting } from 'hydrooj';
import { verifyEmptyOrMigratedOnInstall } from './db';

const logger = new Logger('mindmap.migration');
const MIGRATION_FLAG = 'mindmap.migration_v1_done';

async function migrateV1(_ctx: Context): Promise<boolean> {
    await oncePerSetting(MIGRATION_FLAG, async () => {
        await verifyEmptyOrMigratedOnInstall();
        logger.info('verified fresh mindmap collections for multi-map dual-track model');
    });
    return true;
}

export const migrationScripts = [migrateV1];
