import type { Context } from 'hydrooj';
import { refreshExternalRatingBatch, type ScheduledExternalRatingDeps, type ScheduledExternalRatingUser } from './schedule';

export function applyExternalRatingSchedule(ctx: Context, refresh: ScheduledExternalRatingDeps['refresh']) {
    const controller = new AbortController();
    let running: Promise<void> | undefined;

    async function run() {
        const users = ctx.db.collection<ScheduledExternalRatingUser>('user').find(
            {
                $or: [
                    { 'externalRating.codeforces.handle': { $type: 'string', $gt: '' } },
                    { 'externalRating.nowcoder.handle': { $type: 'string', $gt: '' } },
                ],
            },
            { projection: { _id: 1, externalRating: 1 }, sort: { _id: 1 }, batchSize: 10 },
        );
        await refreshExternalRatingBatch(users, new Date(), { refresh, signal: controller.signal });
    }

    // The shared worker awaits every daily listener before it can claim a due contest.
    ctx.on('task/daily', () => {
        if (running) {
            console.info('krypton-external-rating.schedule stage=skip reason=already_running');
            return;
        }
        running = run().catch((error) => {
            console.error('krypton-external-rating.schedule stage=failed', error);
        }).finally(() => {
            running = undefined;
        });
    });
    ctx.effect(() => () => {
        controller.abort();
        return running;
    });
}
