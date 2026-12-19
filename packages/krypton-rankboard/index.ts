/**
 * @hydrooj/krypton-rankboard — ranking honor board.
 *
 * Loaded as a built-in addon — see packages/hydrooj/src/loader.ts.
 */
import { Context } from 'hydrooj';
import { ensureIndexes, seedAwardTypesIfEmpty } from './src/db';
import { applyHandlers } from './src/handler';
import { migrationScripts } from './src/migration';

export * from './src/types';

export async function apply(ctx: Context) {
    await ensureIndexes();
    await seedAwardTypesIfEmpty();
    applyHandlers(ctx);

    ctx.inject(['migration'], (c) => {
        c.migration.registerChannel('rankboard', migrationScripts);
    });
}
