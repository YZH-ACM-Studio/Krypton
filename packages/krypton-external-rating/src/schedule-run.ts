import type { Context } from 'hydrooj';
import type { Filter } from 'mongodb';
import { refreshExternalRatingBatch, type ScheduledExternalRatingDeps, type ScheduledExternalRatingUser } from './schedule';

const SCHEDULED_EXTERNAL_RATING_BATCH_SIZE = 10;

async function* iterateScheduledExternalRatingUsers(
    ctx: Context,
    signal: AbortSignal,
): AsyncGenerator<ScheduledExternalRatingUser> {
    const userColl = ctx.db.collection<ScheduledExternalRatingUser>('user');
    let lastUid: number | undefined;
    while (!signal.aborted) {
        const filter: Filter<ScheduledExternalRatingUser> = {
            $or: [
                { 'externalRating.codeforces.handle': { $type: 'string', $gt: '' } },
                { 'externalRating.nowcoder.handle': { $type: 'string', $gt: '' } },
            ],
        };
        if (lastUid !== undefined) {
            filter._id = { $gt: lastUid };
        }
        const batch = await userColl
            .find(filter, { projection: { _id: 1, externalRating: 1 } })
            .sort({ _id: 1 })
            .limit(SCHEDULED_EXTERNAL_RATING_BATCH_SIZE)
            .toArray();
        if (!batch.length) break;
        for (const user of batch) {
            if (signal.aborted) return;
            lastUid = user._id;
            yield user;
        }
        if (batch.length < SCHEDULED_EXTERNAL_RATING_BATCH_SIZE) break;
    }
}

export function applyExternalRatingSchedule(ctx: Context, refresh: ScheduledExternalRatingDeps['refresh']) {
    const controller = new AbortController();
    let running: Promise<void> | undefined;

    async function run() {
        const users = iterateScheduledExternalRatingUsers(ctx, controller.signal);
        await refreshExternalRatingBatch(users, () => new Date(), { refresh, signal: controller.signal });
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
