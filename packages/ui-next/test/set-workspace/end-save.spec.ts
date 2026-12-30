import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acknowledgeCodeSubmission,
  codeDraftScope,
  endSaveDue,
  flushEndCodeDrafts,
  hasPendingEndCodeDrafts,
  readEndCodeDrafts,
  rememberCodeSubmission,
  rememberEndCode,
  saveEndCodeDrafts,
  scheduleRememberEndCode,
} from '../../src/pages/set-workspace/end-save';
import type { SetWorkspace } from '../../src/pages/set-workspace/model';

const owner = { domain: { id: 'system' }, user: { id: 7 } };

function workspace(): SetWorkspace {
  return {
    kind: 'paper',
    flavor: 'paper',
    tid: 'set-1',
    title: '考试',
    description: '',
    mode: 'browser',
    phase: 'answering',
    locked: null,
    numbering: 'pta',
    rules: { autoSaveBeforeEnd: true, prohibitCodePaste: false, showDifficulty: false, discussion: false },
    officialRound: { id: 'round-1', roundNo: 1, startedAt: '2099-01-01T10:00:00Z', closedAt: null },
    window: {
      beginAt: '2099-01-01T10:00:00Z',
      endAt: '2099-01-01T12:00:00Z',
      personalEndAt: '2099-01-01T11:00:00Z',
      startAt: '2099-01-01T10:00:00Z',
      durationMinutes: 60,
      dueAt: null,
      lockAt: null,
    },
    groups: [
      {
        kind: 'programming',
        no: 1,
        name: '编程',
        scoreEach: 100,
        items: [{ pid: 1, label: '1-1', title: '题', kind: 'programming', score: 100, state: 'empty', submits: 0, lastScore: null }],
      },
    ],
    totals: { problemCount: 1, maxScore: 100, answered: 0, score: null, accepted: null, showScore: false },
    verdictVisible: false,
    objectiveVerdictVisible: false,
    team: null,
    paper: null,
    announcements: [],
    clarifications: [],
    info: [],
    student: { name: '学生', studentId: null },
    action: { canStart: false, canFinalize: true, canAttend: false, canUnrank: false, canSubmit: true, attended: true, canRetake: false },
    urls: {
      back: null,
      manage: null,
      overview: '/paper/set-1',
      problem: null,
      submit: null,
      pretest: null,
      submitCode: '/paper/set-1/submit/__PID__',
      recordDetail: '/record/__RID__',
      records: '/record',
      ranking: null,
      clarify: null,
      print: null,
      start: null,
      attend: null,
      draftList: null,
      draftUpsert: null,
      submitKind: null,
      lockKind: null,
      finalize: null,
      virtual: null,
      practice: null,
      teamProblem: null,
    },
  };
}
beforeEach(() => {
  flushEndCodeDrafts();
  sessionStorage.clear();
});

afterEach(() => {
  flushEndCodeDrafts();
  vi.useRealTimers();
});

describe('optional end-of-round code saving', () => {
  it('uses the personal deadline, excludes the deadline itself and does nothing when disabled', () => {
    const ws = workspace();
    expect(endSaveDue(ws, Date.parse('2099-01-01T10:59:29Z'))).toBe(false);
    expect(endSaveDue(ws, Date.parse('2099-01-01T10:59:30Z'))).toBe(true);
    expect(endSaveDue(ws, Date.parse('2099-01-01T11:00:00Z'))).toBe(false);
    ws.rules!.autoSaveBeforeEnd = false;
    rememberEndCode(ws, owner, 1, 'answer', 'cc');
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
    expect(endSaveDue(ws, Date.parse('2099-01-01T10:59:59Z'))).toBe(false);
  });

  it('shares an idempotency key with manual submission and reuses it after uncertain results over HTTP', async () => {
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const ws = workspace();
    const id = rememberEndCode(ws, owner, 1, 'answer', 'cc');
    expect(id).toBeTruthy();
    expect(rememberEndCode(ws, owner, 1, 'answer', 'cc')).toBe(id);
    const post = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ rid: 'record-1' });
    await expect(saveEndCodeDrafts(ws, owner, post)).rejects.toThrow('offline');
    await saveEndCodeDrafts(ws, owner, post);
    expect(post.mock.calls[0][1]).toEqual({ code: 'answer', lang: 'cc', roundId: 'round-1', autoSaveId: id });
    expect(post.mock.calls[1][1]).toEqual(post.mock.calls[0][1]);
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });

  it('renews a pending manual operation on code or language changes without enabling deadline saves', async () => {
    const ws = workspace();
    ws.rules!.autoSaveBeforeEnd = false;
    const first = rememberCodeSubmission(ws, owner, 1, 'first', 'cc');
    const changed = rememberCodeSubmission(ws, owner, 1, 'second', 'cc');
    const switched = rememberCodeSubmission(ws, owner, 1, 'second', 'py');
    expect(new Set([first, changed, switched]).size).toBe(3);
    acknowledgeCodeSubmission(ws, owner, 1, changed);
    expect(rememberCodeSubmission(ws, owner, 1, 'second', 'py')).toBe(switched);
    const post = vi.fn();
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).not.toHaveBeenCalled();
    acknowledgeCodeSubmission(ws, owner, 1, switched);
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });

  it('keeps page-local retries separate from unreadable session data', () => {
    const ws = workspace();
    ws.officialRound!.id = 'unreadable-round';
    const key = 'set-end-save:["system",7,"set-1","unreadable-round",false]';
    sessionStorage.setItem(key, 'corrupt');
    const warn = vi.fn();
    const first = rememberCodeSubmission(ws, owner, 1, 'answer', 'cc', warn);
    expect(warn).toHaveBeenCalledWith(expect.any(SyntaxError));
    expect(rememberCodeSubmission(ws, owner, 1, 'answer', 'cc', warn)).toBe(first);
    acknowledgeCodeSubmission(ws, owner, 1, first, warn);
    expect(rememberCodeSubmission(ws, owner, 1, 'answer', 'cc', warn)).not.toBe(first);
    expect(() => rememberEndCode(ws, owner, 1, 'edited', 'cc')).toThrow(SyntaxError);
    expect(readEndCodeDrafts(ws, owner)[0].code).toBe('edited');
    expect(sessionStorage.getItem(key)).toBe('corrupt');
  });

  it('does not erase edits made in flight or submit an already acknowledged draft', async () => {
    const ws = workspace();
    rememberEndCode(ws, owner, 1, 'first', 'cc');
    const first = readEndCodeDrafts(ws, owner)[0];
    rememberEndCode(ws, owner, 1, 'second', 'cc');
    acknowledgeCodeSubmission(ws, owner, 1, first.autoSaveId);
    expect(readEndCodeDrafts(ws, owner)[0]).toMatchObject({ code: 'second' });
    expect(readEndCodeDrafts(ws, owner)[0].autoSaveId).not.toBe(first.autoSaveId);
    acknowledgeCodeSubmission(ws, owner, 1, readEndCodeDrafts(ws, owner)[0].autoSaveId);
    const post = vi.fn();
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).not.toHaveBeenCalled();
  });

  it('saves only the scheduled edits and skips a queued operation acknowledged while waiting for another problem', async () => {
    const ws = workspace();
    ws.groups[0].items.push({ ...ws.groups[0].items[0], pid: 2 }, { ...ws.groups[0].items[0], pid: 3 });
    rememberEndCode(ws, owner, 1, 'first', 'cc');
    const manual = rememberCodeSubmission(ws, owner, 2, 'already sent', 'cc');
    const atTrigger = rememberEndCode(ws, owner, 3, 'scheduled', 'cc');
    const first = Promise.withResolvers<{ rid: string }>();
    const post = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ rid: 'third' });
    const saving = saveEndCodeDrafts(ws, owner, post);
    acknowledgeCodeSubmission(ws, owner, 2, manual);
    const after = rememberEndCode(ws, owner, 3, 'unsaved', 'py');
    first.resolve({ rid: 'first' });
    await saving;
    expect(post.mock.calls.map(([url]) => url)).toEqual(['/paper/set-1/submit/1', '/paper/set-1/submit/3']);
    expect(post.mock.calls[1][1]).toEqual({ code: 'scheduled', lang: 'cc', autoSaveId: atTrigger, roundId: 'round-1' });
    expect(readEndCodeDrafts(ws, owner)).toEqual([{ pid: 3, code: 'unsaved', lang: 'py', autoSaveId: after }]);
  });

  it('keeps legacy attempts distinct by their journal boundary or opening time and ignores unscoped code', () => {
    const ws = workspace();
    delete ws.officialRound;
    const older = codeDraftScope(ws, owner);
    expect(older).not.toBe(JSON.stringify([owner.domain.id, owner.user.id, ws.tid, null, false]));
    ws.window.startAt = '2099-01-01T11:30:00Z';
    expect(codeDraftScope(ws, owner)).not.toBe(older);
    ws.examJournalAfter = '656f10000000000000000001';
    const first = codeDraftScope(ws, owner);
    ws.examJournalAfter = '656f10000000000000000002';
    expect(codeDraftScope(ws, owner)).not.toBe(first);
  });

  it('skips blank buffers, rejects foreign questions and retains drafts on malformed responses', async () => {
    const ws = workspace();
    const post = vi.fn().mockResolvedValue({ rid: 'record-1' });
    rememberEndCode(ws, owner, 1, '  ', 'cc');
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).not.toHaveBeenCalled();
    rememberEndCode(ws, owner, 1, 'answer', 'cc');
    post.mockResolvedValue({ ok: true });
    await expect(saveEndCodeDrafts(ws, owner, post)).rejects.toThrow('提交记录');
    expect(readEndCodeDrafts(ws, owner)).toHaveLength(1);
    sessionStorage.clear();
    rememberEndCode(ws, owner, 2, 'foreign', 'cc');
    post.mockClear();
    await expect(saveEndCodeDrafts(ws, owner, post)).rejects.toThrow('当前试卷');
    expect(post).not.toHaveBeenCalled();
  });

  it('handles empty structured regions and keeps rounds separate', async () => {
    const ws = workspace();
    ws.groups[0].items[0].kind = 'function';
    rememberEndCode(ws, owner, 1, '{"region":""}', 'cc');
    const post = vi.fn();
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).not.toHaveBeenCalled();
    rememberEndCode(ws, owner, 1, '{"region":"return 1;"}', 'cc');
    ws.officialRound!.id = 'round-2';
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
  });

  it('submits and acknowledges only this account’s drafts in this domain', async () => {
    const ws = workspace();
    const otherAccount = { ...owner, user: { id: 8 } };
    const otherDomain = { ...owner, domain: { id: 'class-a' } };
    const legacy = 'set-end-save:set-1:round-1';
    sessionStorage.setItem(legacy, JSON.stringify([{ pid: 1, code: 'old', lang: 'cc', autoSaveId: 'old-id' }]));
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
    const id = rememberEndCode(ws, owner, 1, 'first', 'cc');
    const post = vi.fn().mockResolvedValue({ rid: 'record-1' });
    await saveEndCodeDrafts(ws, otherAccount, post);
    await saveEndCodeDrafts(ws, otherDomain, post);
    expect(post).not.toHaveBeenCalled();
    rememberEndCode(ws, otherAccount, 1, 'second', 'cc');
    rememberEndCode(ws, otherDomain, 1, 'third', 'cc');
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toEqual({ code: 'first', lang: 'cc', roundId: 'round-1', autoSaveId: id });
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);
    expect(readEndCodeDrafts(ws, otherAccount)[0].code).toBe('second');
    expect(readEndCodeDrafts(ws, otherDomain)[0].code).toBe('third');
    expect(sessionStorage.getItem(legacy)).toContain('old-id');
  });

  it('batches rapid keystrokes with a 350ms debounce and avoids redundant JSON.parse via in-memory mirror', () => {
    vi.useFakeTimers();
    const ws = workspace();
    ws.officialRound!.id = 'debounced-round';
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const parseSpy = vi.spyOn(JSON, 'parse');

    scheduleRememberEndCode(ws, owner, 1, 'a', 'cc');
    scheduleRememberEndCode(ws, owner, 1, 'ab', 'cc');
    scheduleRememberEndCode(ws, owner, 1, 'abc', 'cc');
    expect(setItemSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(349);
    expect(setItemSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(setItemSpy).toHaveBeenCalledTimes(1);

    parseSpy.mockClear();
    expect(readEndCodeDrafts(ws, owner)).toHaveLength(1);
    expect(readEndCodeDrafts(ws, owner)[0]?.code).toBe('abc');
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('flushes pending debounced edits synchronously before manual submit, deadline save, or pagehide', async () => {
    vi.useFakeTimers();
    const ws = workspace();
    ws.officialRound!.id = 'flush-consistency-round';

    scheduleRememberEndCode(ws, owner, 1, 'latest-before-submit', 'cc');
    const manualId = rememberCodeSubmission(ws, owner, 1, 'latest-before-submit', 'cc');
    const post = vi.fn().mockResolvedValue({ rid: 'record-flush-1' });
    await saveEndCodeDrafts(ws, owner, post);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[1]).toEqual({
      code: 'latest-before-submit',
      lang: 'cc',
      roundId: 'flush-consistency-round',
      autoSaveId: manualId,
    });
    expect(readEndCodeDrafts(ws, owner)).toEqual([]);

    scheduleRememberEndCode(ws, owner, 1, 'before-pagehide', 'cc');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    window.dispatchEvent(new Event('pagehide'));
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(readEndCodeDrafts(ws, owner)[0]?.code).toBe('before-pagehide');

    scheduleRememberEndCode(ws, owner, 1, 'scoped-flush', 'cc');
    flushEndCodeDrafts(codeDraftScope(ws, owner));
    expect(readEndCodeDrafts(ws, owner)[0]?.code).toBe('scoped-flush');
  });

  it('preserves corrupted sessionStorage isolation when flushing debounced edits', () => {
    vi.useFakeTimers();
    const ws = workspace();
    ws.officialRound!.id = 'corrupt-debounce-round';
    const scopeKey = `set-end-save:${codeDraftScope(ws, owner)}`;
    sessionStorage.setItem(scopeKey, 'corrupt');

    const onError = vi.fn();
    scheduleRememberEndCode(ws, owner, 1, 'new-code', 'cc', onError);
    vi.advanceTimersByTime(350);

    expect(onError).toHaveBeenCalledWith(expect.any(SyntaxError));
    expect(sessionStorage.getItem(scopeKey)).toBe('corrupt');
  });

  it('forwards expectedControlVersion on saveEndCodeDrafts and detects pending non-empty drafts', async () => {
    const ws = workspace();
    expect(hasPendingEndCodeDrafts(ws, owner)).toBe(false);
    rememberEndCode(ws, owner, 1, '   ', 'cc');
    expect(hasPendingEndCodeDrafts(ws, owner)).toBe(false);
    const autoSaveId = rememberEndCode(ws, owner, 1, 'int main(){}', 'cc');
    expect(hasPendingEndCodeDrafts(ws, owner)).toBe(true);
    const post = vi.fn().mockResolvedValue({ rid: 'rid-cv-1' });
    const onAccepted = vi.fn();
    await saveEndCodeDrafts(ws, owner, post, { expectedControlVersion: 7, onAccepted });
    expect(onAccepted).toHaveBeenCalledWith({ pid: 1, code: 'int main(){}', lang: 'cc', autoSaveId }, 'rid-cv-1');
    expect(post).toHaveBeenCalledWith(
      '/paper/set-1/submit/1',
      { code: 'int main(){}', lang: 'cc', autoSaveId, roundId: 'round-1', expectedControlVersion: 7 },
      '结束前保存代码失败。',
    );
    expect(hasPendingEndCodeDrafts(ws, owner)).toBe(false);
  });
});
