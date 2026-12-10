// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { TeachBankItem } from '../../src/pages/teach/model';
import {
  paperChangeCount,
  paperFromPayload,
  paperStagesForSave,
  type PaperState,
} from '../../src/pages/teach/paper';
import {
  addPracticeStage,
  computePracticeTotals,
  deletePracticeStage,
  describePracticeChanges,
  matchBankItemToToken,
  parsePastedProblemTokens,
  setPracticeStagePrereqs,
  sortPracticeStageItems,
  transferPracticeItems,
  wouldCreateStageCycle,
} from '../../src/pages/teach/practice-model';
import {
  initialPracticeDraftState,
  practiceDraftReducer,
} from '../../src/pages/teach/practice-draft';

function makePracticePaper(): PaperState {
  return paperFromPayload({
    stages: [
      { id: 1, title: '线性表', requireIds: [], pids: [101, 102] },
      { id: 2, title: '栈与队列', requireIds: [1], pids: [102, 103] },
      { id: 3, title: '树与图', requireIds: [2], pids: [104] },
    ],
    problems: [
      { docId: 101, pid: 'P101', title: '顺序表', kind: 'programming', score: null, hidden: false, mine: true, difficulty: 4 },
      { docId: 102, pid: 'P102', title: '链表反转', kind: 'programming', score: null, hidden: true, mine: true, difficulty: 2 },
      { docId: 102, pid: 'P102', title: '链表反转', kind: 'programming', score: null, hidden: true, mine: true, difficulty: 2 },
      { docId: 103, pid: 'P103', title: '括号匹配', kind: 'single', score: null, hidden: false, mine: false, difficulty: 1 },
      { docId: 104, pid: 'P104', title: '最短路径', kind: 'programming', score: null, hidden: false, mine: true, difficulty: 5 },
    ],
    examPaperQuotas: null,
  }, { type: 'practice', rule: 'problem_set' });
}

function bankItem(docId: number, pid: string, title: string): TeachBankItem {
  return {
    docId,
    pid,
    title,
    kind: 'programming',
    difficulty: 2,
    tags: [],
    nSubmit: 10,
    nAccept: 5,
    hidden: false,
    mine: true,
    schoolShared: false,
    ownerName: '老师',
    courseId: null,
    nodePath: [],
  };
}

describe('practice model & draft state', () => {
  it('computes unique, reference, duplicate and hidden counts accurately', () => {
    const paper = makePracticePaper();
    const totals = computePracticeTotals(paper);
    expect(totals.stageCount).toBe(3);
    expect(totals.refCount).toBe(5);
    expect(totals.uniqueCount).toBe(4);
    expect(totals.duplicateCount).toBe(1);
    expect(totals.hiddenCount).toBe(1);
    expect(totals.occurrences.get(102)?.map((entry) => entry.stageIndex)).toEqual([1, 2]);
  });

  it('detects direct and transitive prerequisite cycles while allowing valid predecessors', () => {
    const stages = makePracticePaper().stages ?? [];
    expect(wouldCreateStageCycle(1, 1, stages)).toBe(true);
    expect(wouldCreateStageCycle(1, 2, stages)).toBe(true);
    expect(wouldCreateStageCycle(1, 3, stages)).toBe(true);
    expect(wouldCreateStageCycle(3, 1, stages)).toBe(false);
    expect(() => setPracticeStagePrereqs(makePracticePaper(), 1, [3])).toThrow('practice_prereq_cycle');
  });

  it('migrates or drops items on stage deletion, cleans prerequisite references, and forbids deleting last stage', () => {
    const paper = makePracticePaper();
    // Delete stage 2 and migrate its items into stage 1 (102 is deduplicated, 103 is appended)
    const migrated = deletePracticeStage(paper, 2, 1);
    expect(paperStagesForSave(migrated)).toEqual([
      { id: 1, title: '线性表', requireIds: [], pids: [101, 102, 103] },
      { id: 3, title: '树与图', requireIds: [], pids: [104] },
    ]);

    // Delete stage 2 and drop its items
    const dropped = deletePracticeStage(paper, 2, null);
    expect(paperStagesForSave(dropped)).toEqual([
      { id: 1, title: '线性表', requireIds: [], pids: [101, 102] },
      { id: 3, title: '树与图', requireIds: [], pids: [104] },
    ]);

    // Last remaining stage cannot be deleted
    const oneStage = deletePracticeStage(dropped, 3, null);
    expect(() => deletePracticeStage(oneStage, 1, null)).toThrow('practice_last_stage');
  });

  it('transfers and sorts stage items cleanly', () => {
    const paper = makePracticePaper();
    const copied = transferPracticeItems(paper, [101, 102], 1, 2, 'copy');
    expect(paperStagesForSave(copied)[1]?.pids).toEqual([102, 103, 101]);

    const sortedDiff = sortPracticeStageItems(copied, 2, 'diff_asc');
    expect(paperStagesForSave(sortedDiff)[1]?.pids).toEqual([103, 102, 101]);
  });

  it('parses pasted tokens and matches pid, numeric docId, or P-prefixed docId without false positives', () => {
    const parsed = parsePastedProblemTokens('g1656, P2001\n999 P2001；3005', 3);
    expect(parsed.tokens).toEqual(['g1656', 'P2001', '999']);
    expect(parsed.truncated).toBe(1);

    const pool = [
      bankItem(1656, 'G1656', '正整数A+B'),
      bankItem(2001, 'M2001', '字符串'),
      bankItem(99, 'X099', '数字匹配'),
    ];
    expect(matchBankItemToToken(pool, 'g1656')?.docId).toBe(1656);
    expect(matchBankItemToToken(pool, '2001')?.docId).toBe(2001);
    expect(matchBankItemToToken(pool, 'P99')?.docId).toBe(99);
    expect(matchBankItemToToken(pool, 'P100')).toBeNull();
  });

  it('counts and describes stage edits and supports multi-step undo in draft reducer', () => {
    const base = makePracticePaper();
    let draft = initialPracticeDraftState(base, 2);
    expect(draft.activeStageId).toBe(2);
    expect(draft.targetStageId).toBe(2);

    draft = practiceDraftReducer(draft, { type: 'addStage', title: '动态规划' });
    expect(draft.activeStageId).toBe(4);
    expect(draft.targetStageId).toBe(4);
    expect(paperChangeCount(draft.base, draft.current)).toBeGreaterThan(0);

    draft = practiceDraftReducer(draft, { type: 'renameStage', stageId: 4, title: 'DP 进阶', recordHistory: false });
    expect(describePracticeChanges(draft.base, draft.current)).toContain('新建阶段「DP 进阶」（0 题）');

    draft = practiceDraftReducer(draft, { type: 'undo' });
    expect(draft.current.stages?.length).toBe(3);
    expect(paperChangeCount(draft.base, draft.current)).toBe(0);

    const { next } = addPracticeStage(base, '附加阶段');
    expect(paperChangeCount(base, next)).toBe(1);
  });
});
