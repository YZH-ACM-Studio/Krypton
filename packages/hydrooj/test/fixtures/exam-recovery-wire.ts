import { ObjectId } from 'mongodb';
import { parseRecoveryRequest, type RecoveryScope } from '../../src/lib/exam-recovery-contract';
import { readRecovery, writeRecovery, type RecoveryRow, type RecoveryStore } from '../../src/model/exam-recovery-draft';

/** Exercise the real parser, target checks, compare-and-swap and read projection in memory. */
export function createRecoveryServer() {
    const scope: RecoveryScope = {
        roundId: 'round-1', mode: 'regular', bindingEpoch: 1, domainId: 'd', tid: new ObjectId(), uid: 7, maxCode: 2048, controlVersion: 3,
        deadline: new Date(Date.now() + 60000), sessionId: 'session', paperRev: 'p1',
        problems: new Map([[1, { problemKind: 'programming', config: { type: 'default' }, problemRev: 'v1', answerRev: 'c0' }]]),
        recheck: async () => {},
    };
    let row: RecoveryRow | undefined;
    const store: RecoveryStore = {
        async load() { return row ? [row] : []; },
        async save(next, expected) {
            if ((row?.revision ?? 0) !== expected) return false;
            row = next;
            return true;
        },
    };
    return {
        read: (pid?: number) => readRecovery(scope, store, pid),
        write: (message: unknown) => writeRecovery(scope, parseRecoveryRequest(message), store),
        stored: () => row,
    };
}
