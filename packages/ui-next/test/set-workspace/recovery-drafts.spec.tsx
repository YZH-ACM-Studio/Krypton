import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RecoverySync, type RecoveryChange, type RecoveryValue, type RecoveryWrite,
} from '@/pages/set-workspace/recovery-drafts';

const identity = {
  url: '/exam-mode/exam/round/recovery-drafts',
  tag: 'd'.repeat(64), bindingEpoch: 2, roundId: 'round', mode: 'regular' as const,
};
const target = {
  roundId: 'round', mode: 'regular', controlVersion: 3, paperRev: 'p1',
  sessionId: 's', bindingEpoch: 2,
};
const when = '2026-12-30T03:15:11.000Z';
const code = (body: string): RecoveryValue => ({ kind: 'program', language: 'cc', body });
const answer = (value: string): RecoveryValue => ({ kind: 'answer', body: { part: value } });

function surface(pid: number, change: Record<string, unknown> = {}) {
  return { pid, problemRev: `surface.${pid}`, revision: 0, status: 'empty', updatedAt: null, answerRev: 'none', ...change };
}

function saved(change: RecoveryChange) {
  return {
    pid: change.pid, revision: change.expectedRev + 1,
    status: change.action === 'put' ? 'saved' : 'discarded', updatedAt: when,
  };
}

function deferred<T>() {
  let resolve!: (data: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { resolve, promise };
}

function fixture(size = 2) {
  const rows = Array.from({ length: size }, (_, i) => surface(i + 1));
  const subject = { ...target };
  const writes: RecoveryWrite[] = [];
  const read = vi.fn(async (pid?: number): Promise<unknown> => ({
    ...subject, items: rows.filter((r) => !pid || r.pid === pid).map((r) => ({ ...r })),
  }));
  const accept = (body: RecoveryWrite) => {
    for (const item of body.items) {
      const last = rows[item.pid - 1];
      rows[item.pid - 1] = surface(item.pid, {
        ...saved(item), answerRev: last.answerRev, lastOperationId: item.operationId,
        ...(item.action === 'put' && { kind: item.kind, baseAnswerRev: item.baseAnswerRev,
          ...(item.kind === 'program' && { language: item.language }) }),
      });
    }
    return { items: body.items.map(saved) };
  };
  const write = vi.fn(async (body: RecoveryWrite): Promise<unknown> => {
    writes.push(body);
    return accept(body);
  });
  const sync = new RecoverySync(identity, { read, write });
  return { sync, subject, rows, write, read, accept, writes };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('private recovery copies', () => {
  it('coalesces by pid, flushes after 3 idle seconds and caps continuous typing at 15 seconds', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    expect(f.read).toHaveBeenCalledOnce();
    f.sync.edit(1, code('a'));
    f.sync.edit(1, code('b'));
    f.sync.edit(2, answer('初稿'));
    await vi.advanceTimersByTimeAsync(2999);
    expect(f.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.writes[0].items).toMatchObject([
      { action: 'put', pid: 1, kind: 'program', language: 'cc', body: 'b', expectedRev: 0 },
      { action: 'put', pid: 2, kind: 'answer', body: { part: '初稿' } },
    ]);
    for (let i = 0; i < 15; i++) {
      f.sync.edit(1, code(String(i)));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(f.write).toHaveBeenCalledTimes(2);
    expect(f.writes[1].items).toMatchObject([{ pid: 1, expectedRev: 1, body: '14' }]);
    expect(f.sync.snapshot().phase).toBe('synced');
    f.sync.dispose();
  });

  it('keeps a single 32 item flight, drains the rest and never erases edits typed in flight', async () => {
    const f = fixture(70);
    await f.sync.configure(true, 3);
    const gate = deferred<void>();
    f.write.mockImplementationOnce(async (body) => {
      f.writes.push(body);
      await gate.promise;
      return f.accept(body);
    });
    for (let pid = 1; pid <= 70; pid++) f.sync.edit(pid, answer('initial'));
    await vi.advanceTimersByTimeAsync(3000);
    f.sync.edit(1, answer('newer'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(f.write).toHaveBeenCalledTimes(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(3001);
    expect(f.writes.map((req) => req.items.length)).toEqual([32, 32, 7]);
    expect(f.writes.flatMap((req) => req.items).filter((x) => x.pid === 1)).toMatchObject([
      { expectedRev: 0, body: { part: 'initial' } }, { expectedRev: 1, body: { part: 'newer' } },
    ]);
    expect(f.sync.snapshot().pending).toBe(0);
    f.sync.dispose();
  });

  it('freezes on pause, reads the latest control on resume and rejects a changed sitting', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    f.sync.edit(1, code('before pause'));
    await f.sync.configure(false, 4);
    await vi.advanceTimersByTimeAsync(20000);
    expect(f.sync.snapshot().phase).toBe('paused');
    expect(f.write).not.toHaveBeenCalled();
    f.subject.controlVersion = 5;
    await f.sync.configure(true, 5);
    await vi.advanceTimersByTimeAsync(3001);
    expect(f.writes[0]).toMatchObject({ controlVersion: 5, bindingEpoch: 2 });
    expect(f.read).toHaveBeenCalledTimes(2);
    f.sync.edit(1, code('do not transfer'));
    await f.sync.configure(false, 5);
    f.subject.bindingEpoch = 3;
    await f.sync.configure(true, 5);
    await vi.advanceTimersByTimeAsync(3001);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.sync.snapshot()).toMatchObject({ phase: 'failed', pending: 1 });
    f.sync.dispose();
  });

  it('reconciles a lost receipt without resending and blocks edits over an unseen copy', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    f.write.mockImplementationOnce(async (body) => {
      f.accept(body);
      throw new Error('receipt lost');
    });
    f.sync.edit(1, code('first'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.sync.snapshot().phase).toBe('failed');
    await f.sync.retry();
    await vi.advanceTimersByTimeAsync(3100);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.sync.snapshot()).toMatchObject({ pending: 0, available: [], phase: 'synced' });
    f.sync.edit(1, code('local'));
    await f.sync.configure(false, 3);
    f.rows[0] = surface(1, { status: 'saved', revision: 3, kind: 'program', language: 'cc', baseAnswerRev: 'none', updatedAt: when });
    await f.sync.configure(true, 3);
    await vi.advanceTimersByTimeAsync(3000);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.sync.snapshot().available).toMatchObject([{ pid: 1, revision: 3 }]);
    f.sync.dispose();
  });
});

describe('formal answer boundary and recovery choices', () => {
  const restored = (revision = 2) => surface(1, {
    revision, status: 'saved', kind: 'program', language: 'cc', baseAnswerRev: 'none', updatedAt: when, body: 'remote',
  });

  it('displays the remote revision after a machine change and restores only on explicit consent', async () => {
    const f = fixture();
    f.rows[0] = restored();
    let current = code('local');
    const release = f.sync.register(1, { current: () => current, restore: (v) => { current = v; } });
    await f.sync.configure(true, 3);
    f.sync.edit(1, current);
    await vi.advanceTimersByTimeAsync(20000);
    expect(f.write).not.toHaveBeenCalled();
    const review = await f.sync.inspect(1);
    expect(review).toMatchObject({ row: { revision: 2, value: code('remote') }, local: code('local') });
    current = code('changed');
    expect(() => f.sync.decide(review, 'restore')).toThrow();
    const second = await f.sync.inspect(1);
    expect(current).toEqual(code('changed'));
    f.sync.decide(second, 'restore');
    expect(current).toEqual(code('remote'));
    await vi.advanceTimersByTimeAsync(21000);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.sync.snapshot()).toMatchObject({ pending: 0, available: [] });
    release();
    f.sync.dispose();
  });

  it('keeps official work by discarding only the reviewed revision, and checks the control on acceptance', async () => {
    const f = fixture();
    f.rows[0] = restored();
    const restore = vi.fn();
    f.sync.register(1, { current: () => code('official'), restore });
    await f.sync.configure(true, 3);
    const review = await f.sync.inspect(1);
    await f.sync.configure(false, 4);
    expect(() => f.sync.decide(review, 'keep')).toThrow();
    f.subject.controlVersion = 5;
    await f.sync.configure(true, 5);
    f.sync.decide(await f.sync.inspect(1), 'keep');
    await vi.advanceTimersByTimeAsync(1);
    expect(f.writes[0]).toMatchObject({ controlVersion: 5, items: [{ action: 'discard', expectedRev: 2 }] });
    expect(restore).not.toHaveBeenCalled();
    f.sync.dispose();
  });

  it('consumes a matching copy only after confirmed formal save, keeps a newer edit', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    f.sync.edit(1, answer('submitted'));
    f.sync.edit(2, code('submitted'));
    await vi.advanceTimersByTimeAsync(3000);
    f.sync.edit(2, code('later'));
    Object.assign(f.rows[0], { answerRev: 'answer.1', status: 'draft_conflict' });
    Object.assign(f.rows[1], { answerRev: 'code.record', status: 'draft_conflict' });
    f.sync.official(1, answer('submitted'), 'answer.1');
    f.sync.official(2, code('submitted'), 'code.record');
    await vi.advanceTimersByTimeAsync(3200);
    expect(f.writes.flatMap((req) => req.items).slice(2)).toEqual(expect.arrayContaining([
      expect.objectContaining({ pid: 1, action: 'discard', expectedRev: 1, baseAnswerRev: 'answer.1' }),
      expect.objectContaining({ pid: 2, action: 'put', expectedRev: 1, baseAnswerRev: 'code.record', body: 'later' }),
    ]));
    f.sync.dispose();
  });

  it('keeps editing after a formal acknowledgement beats a pending recovery call to OJ', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    const gate = deferred<void>();
    f.write.mockImplementationOnce(async () => {
      await gate.promise;
      return { items: [surface(1, { status: 'draft_conflict' })] };
    });
    f.sync.edit(1, answer('first'));
    await vi.advanceTimersByTimeAsync(3000);
    Object.assign(f.rows[0], { answerRev: 'answer.1' });
    f.sync.official(1, answer('first'), 'answer.1');
    f.sync.edit(1, answer('later'));
    gate.resolve();
    await vi.advanceTimersByTimeAsync(3200);
    expect(f.writes[0]).toMatchObject({ items: [{ pid: 1, baseAnswerRev: 'answer.1', body: { part: 'later' } }] });
    f.sync.dispose();
  });

  it.each(['confirmed', 'lost', 'remote'] as const)('retires a discarded in-flight write by operation and revision (%s)', async (mode) => {
    const f = fixture();
    const gate = deferred<void>();
    await f.sync.configure(true, 3);
    f.write.mockImplementationOnce(async (body) => {
      await gate.promise;
      const result = f.accept(body);
      if (mode === 'lost') throw new Error('lost');
      if (mode === 'remote') f.rows[0] = surface(1, { status: 'saved', revision: 2, lastOperationId: 'other', updatedAt: when });
      return result;
    });
    f.sync.edit(1, answer('initial'));
    await vi.advanceTimersByTimeAsync(3000);
    f.sync.edit(1, answer('discard me'));
    f.sync.discard([1]);
    const leaving = f.sync.beforeNavigation();
    gate.resolve();
    await leaving;
    await vi.advanceTimersByTimeAsync(4000);
    if (mode === 'remote') {
      expect(f.write).toHaveBeenCalledOnce();
      expect(f.sync.snapshot().available).toMatchObject([{ pid: 1, revision: 2 }]);
    } else {
      expect(f.writes).toMatchObject([{ items: [{ action: 'discard', expectedRev: 1 }] }]);
      expect(f.sync.snapshot()).toMatchObject({ pending: 0, available: [] });
    }
    f.sync.dispose();
  });

  it('retires the synced predecessor of an accepted local edit without a timer tick', async () => {
    const f = fixture();
    await f.sync.configure(true, 3);
    f.sync.edit(1, answer('old'));
    await vi.advanceTimersByTimeAsync(3000);
    f.sync.edit(1, answer('new'));
    Object.assign(f.rows[0], { answerRev: 'answer.1', status: 'draft_conflict' });
    f.sync.official(1, answer('new'), 'answer.1');
    await f.sync.beforeNavigation();
    expect(f.writes[1]).toMatchObject({ items: [{ action: 'discard', expectedRev: 1, baseAnswerRev: 'answer.1' }] });
    f.sync.dispose();
  });

  it('refuses to clear an external copy when the student submitted the same text manually', async () => {
    const f = fixture();
    f.rows[0] = restored();
    await f.sync.configure(true, 3);
    Object.assign(f.rows[0], { answerRev: 'code.confirmed', status: 'draft_conflict' });
    await f.sync.official(1, code('remote'), 'code.confirmed');
    await vi.advanceTimersByTimeAsync(7000);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.sync.snapshot().available).toHaveLength(1);
    f.sync.dispose();
  });

  it('stops on a stale surface and splits large requests below the API byte budget', async () => {
    const f = fixture(5);
    await f.sync.configure(true, 3);
    for (let pid = 1; pid <= 5; pid++) f.sync.edit(pid, code('中'.repeat(116000)));
    await vi.advanceTimersByTimeAsync(3005);
    expect(f.writes.map((req) => req.items.length)).toEqual([3, 2]);
    f.sync.setOnline(false);
    f.sync.edit(1, code('offline'));
    expect(f.sync.snapshot().phase).toBe('offline');
    Object.assign(f.rows[0], { problemRev: 'new', status: 'draft_conflict' });
    await f.sync.setOnline(true);
    await vi.advanceTimersByTimeAsync(3001);
    expect(f.write).toHaveBeenCalledTimes(2);
    expect(f.sync.snapshot().available).toMatchObject([{ pid: 1 }]);
    f.sync.dispose();
  });
});

it('does not extend the 15 second continuous upload bound after a wall clock correction', async () => {
  const f = fixture();
  await f.sync.configure(true, 3);
  f.sync.edit(1, code('initial'));
  vi.setSystemTime(Date.now() - 600000);
  for (let i = 0; i < 15; i++) {
    f.sync.edit(1, code(String(i)));
    await vi.advanceTimersByTimeAsync(1000);
  }
  expect(f.write).toHaveBeenCalledOnce();
  f.sync.dispose();
});
