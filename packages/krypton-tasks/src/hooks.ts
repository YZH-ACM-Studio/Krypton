import { STATUS_CODES, type Context, type RecordDoc } from 'hydrooj';
import { taskModel } from './model';

async function invalidate(event: 'record/change' | 'record/judge', record: RecordDoc) {
    const { domainId, uid, _id: rid } = record;
    try {
        await taskModel.markUserAssignmentsStale(domainId, uid);
    } catch (error) {
        console.error('[krypton-tasks] Progress invalidation failed', { event, domainId, uid, rid }, error);
        throw error;
    }
}

export function attachHooks(ctx: Context) {
    // New submissions, rejudges, manual grades and cancellations have no judge callback body.
    ctx.on('record/change', (record, _set, _push, body) => {
        if (!record || body?.key === 'next' || body?.key === 'end' || STATUS_CODES[record.status] === 'progress') return;
        return invalidate('record/change', record);
    });
    // Judge 'end' is broadcast before the problem and contest statuses are written.
    ctx.on('record/judge', (record) => invalidate('record/judge', record));
}
