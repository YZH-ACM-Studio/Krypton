import { describe, expect, it, vi } from 'vitest';
import { RecoverySync, type RecoveryWrite } from '@/pages/set-workspace/recovery-drafts';

vi.mock('../../../hydrooj/src/error', () => ({ ValidationError: Error }));

// Type-check the in-memory endpoint inside HydroOJ. The workspace consumes its wire responses.
interface RecoveryServer {
  read(pid?: number): Promise<unknown>;
  write(message: RecoveryWrite): Promise<unknown>;
  stored(): unknown;
}

const servers = import.meta.glob<{ createRecoveryServer: () => RecoveryServer }>(
  '../../../hydrooj/test/fixtures/exam-recovery-wire.ts', { eager: true },
);

describe('workspace and OJ recovery protocol', () => {
  it.each(['before', 'during', 'after', 'foreign'] as const)('discard fences a timed-out write arriving %s revalidation', async (arrival) => {
    const identity = { url: '/drafts', tag: 'a'.repeat(64), bindingEpoch: 1, roundId: 'round-1', mode: 'regular' as const };
    const server = Object.values(servers)[0].createRecoveryServer();
    let reject!: (error: Error) => void;
    let delayed: RecoveryWrite | undefined;
    const deliver = (message: RecoveryWrite) => server.write(message);
    const sync = new RecoverySync(identity, {
      read: async (pid) => JSON.parse(JSON.stringify(await server.read(pid))),
      write: async (message) => {
        if (delayed) {
          if (!server.stored() && (arrival === 'during' || arrival === 'foreign')) {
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
    if (arrival === 'after') expect(await deliver(delayed!)).toMatchObject([{ status: 'draft_conflict' }]);
    const current = await server.read(1);
    if (arrival === 'foreign') {
      expect(current).toMatchObject({ items: [{ status: 'saved', lastOperationId: 'foreign-1' }] });
    } else {
      expect(current).toMatchObject({ items: [{ status: 'discarded', body: undefined }] });
      expect(server.stored()).not.toHaveProperty('bodyJson');
    }
  });
});
