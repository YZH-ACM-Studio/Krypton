/**
 * @hydrooj/krypton-tasks — training-task system for contest eligibility.
 *
 * Loaded as a built-in addon. See packages/hydrooj/src/loader.ts:BUILTIN_ADDONS.
 *
 * Surface:
 *   - User pages:    /tasks, /tasks/my, /tasks/:tid
 *   - Admin pages:   /admin/tasks (list, edit, assign, stats), /admin/tasks/scores,
 *                    /admin/tasks/settings
 *   - Domain perms:  PERM_VIEW_TASKS, PERM_CREATE_TASK, PERM_MANAGE_TASKS
 *
 * Required dependency: @hydrooj/krypton-userbind (for school/group lookups)
 */
import type { Context } from 'hydrooj';
import { Logger } from '@hydrooj/utils';
import { registerCommands } from './src/cli';
import {
    assignGroupOpsColl,
    assignmentsColl,
    auditColl,
    caccScoreColl,
    cspScoreColl,
    ensureIndexes,
    gpltScoreColl,
    patScoreColl,
    settingsColl,
    stayEventsColl,
    tasksColl,
} from './src/db';
import { applyHandlers } from './src/handler';
import { attachHooks } from './src/hooks';
import { i18n_en, i18n_zh } from './src/i18n';
import { migrationScripts } from './src/migration';
import { taskModel } from './src/model';

const logger = new Logger('krypton-tasks');
const TASK_DOMAIN_COLLECTIONS = [
    tasksColl,
    assignmentsColl,
    assignGroupOpsColl,
    auditColl,
    settingsColl,
    patScoreColl,
    gpltScoreColl,
    cspScoreColl,
    caccScoreColl,
    stayEventsColl,
] as const;

export { canCreateTask, canManageAllTasks, canModifyTask } from './src/auth';
export { taskModel } from './src/model';
export { presetSummaries, runChecker, taskPointPresets } from './src/presets';
export * from './src/types';

export async function apply(ctx: Context) {
    await ensureIndexes();
    applyHandlers(ctx);
    attachHooks(ctx);

    ctx.on('domain/delete', async (domainId) => {
        if (!domainId) return;
        const results = await Promise.allSettled(TASK_DOMAIN_COLLECTIONS.map((coll) => coll.deleteMany({ domainId })));
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failures.length) {
            logger.error(
                'domain/delete task cleanup failed domain=%s count=%d',
                domainId,
                failures.length,
                failures.map((failure) => failure.reason),
            );
            throw failures[0].reason instanceof Error ? failures[0].reason : new Error(String(failures[0].reason));
        }
    });

    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('tasks', migrationScripts);
    });

    ctx.i18n.load('zh', i18n_zh);
    ctx.i18n.load('en', i18n_en);

    registerCommands(ctx);

    // Side-effect: expose model on global Hydro.model.tasks for cli access.
    if (global.Hydro?.model) (global.Hydro.model as any).tasks = taskModel;
}
