import { describe, expect, it, vi } from 'vitest';
import { RecoverySync, type RecoveryWrite } from '@/pages/set-workspace/recovery-drafts';
import { parseRecoveryRequest, type RecoveryScope } from '../../../hydrooj/src/lib/exam-recovery-contract';
import { readRecovery, writeRecovery, type RecoveryRow, type RecoveryStore } from '../../../hydrooj/src/model/exam-recovery-draft';
import { ObjectId } from 'mongodb';

vi.mock('../../../hydrooj/src/error', () => ({ ValidationError: Error }));

describe('workspace and OJ recovery protocol', () => {
  it.each(['before', 'during', 'after', 'foreign'] as const)('discard fences a timed-out write arriving %s revalidation', async (arrival) => {
    const identity = { url: '/drafts', tag: 'a'.repeat(64), bindingEpoch: 1, roundId: 'round-1', mode: 'regular' as const };
    const scope: RecoveryScope = {
      ...identity, domainId: 'd', tid: new ObjectId(), uid: 7, maxCode: 2048, controlVersion: 3,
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
    let reject!: (error: Error) => void;
    let delayed: RecoveryWrite | undefined;
    const deliver = (message: RecoveryWrite) => writeRecovery(scope, parseRecoveryRequest(message), store);
    const sync = new RecoverySync(identity, {
      read: async (pid) => JSON.parse(JSON.stringify(await readRecovery(scope, store, pid))),
      write: async (message) => {
        if (delayed) {
          if (!row && (arrival === 'during' || arrival === 'foreign')) {
            const old = delayed.items[0];
            await deliver(arrival === 'during' ? delayed : { ...delayed, items: [{ ...old, operationId: 'foreign-1' }] });
          }
          return { items: await deliver(message) };
        }
        delayed = message;
        return new Promise((_, fail) => { reject = fail; });
      },
    });
    try {
      await sync.configure(true, 3);
      sync.edit(1, { kind: 'program', body: 'int main(){}', language: 'cc' });
      const request = sync.flush();
      sync.discard([1]);
      const leave = sync.beforeNavigation();
      if (arrival === 'before') await deliver(delayed!);
      reject(new Error('request timed out'));
      await request;
      await leave;
      expect(sync.needsSettlement()).toBe(false);
    } finally {
      sync.dispose();
    }
    if (arrival === 'after') expect((await deliver(delayed!))[0].status).toBe('draft_conflict');
    const current = (await readRecovery(scope, store, 1)).items[0];
    if (arrival === 'foreign') expect(current).toMatchObject({ status: 'saved', lastOperationId: 'foreign-1' });
    else {
      expect(current.status).toBe('discarded');
      expect(current.body).toBeUndefined();
      expect(row).not.toHaveProperty('bodyJson');
    }
  });
});
