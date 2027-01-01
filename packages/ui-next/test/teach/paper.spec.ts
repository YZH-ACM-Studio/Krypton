// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ProblemKind, TeachType } from '@hydrooj/common';
import type { TeachPaper, TeachPaperProblem } from '@/pages/teach/model';
import {
  DEFAULT_KIND_SCORE,
  defaultScoreFor,
  insertItems,
  itemHasRawMaxDrift,
  moveItem,
  normalizePaper,
  paperChangeCount,
  paperFromPayload,
  paperFullScore,
  paperIsScored,
  paperIssues,
  paperNumbering,
  paperPids,
  paperQuotas,
  paperScores,
  paperStagesForSave,
  paperSummary,
  removeItem,
  setDraw,
  setGroupScore,
  setItemScore,
  setQuota,
  type PaperIssue,
  type PaperItem,
  type PaperState,
  type PaperTarget,
} from '@/pages/teach/paper';

const KIND_ORDER: readonly ProblemKind[] = [
  'true_false',
  'single',
  'multi',
  'blank',
  'program_fill',
  'subjective',
  'function',
  'programming',
];

const DEFAULT_SCORES: Record<ProblemKind, number> = {
  true_false: 2,
  single: 2,
  multi: 4,
  blank: 2,
  program_fill: 10,
  function: 10,
  programming: 20,
  subjective: 10,
};

type TeachStageInput = NonNullable<TeachPaper['stages']>[number];

const nowhere: PaperTarget = { beforeDocId: null, stageId: null };

function problem(
  docId: number,
  kind: ProblemKind,
  score: number | null,
  hidden = false,
): TeachPaperProblem {
  return {
    docId,
    pid: `P${docId}`,
    title: `题目 ${docId}`,
    kind,
    score,
    hidden,
    mine: docId % 2 === 0,
    difficulty: null,
  };
}

function incoming(
  docId: number,
  kind: ProblemKind,
  score: number | null = null,
  stageId: number | null = null,
): PaperItem {
  return {
    docId,
    pid: `P${docId}`,
    title: `题目 ${docId}`,
    kind,
    score,
    hidden: false,
    stageId,
  };
}

function makePaper(
  type: TeachType,
  rule: string,
  problems: TeachPaperProblem[],
  stages: TeachStageInput[] | null = null,
  quotas: Partial<Record<ProblemKind, number>> | null = null,
): PaperState {
  return paperFromPayload({
    problems,
    stages,
    examPaperQuotas: quotas,
  }, { type, rule });
}

function docIds(state: PaperState): number[] {
  return state.items.map((item) => item.docId);
}

function itemOf(state: PaperState, docId: number): PaperItem {
  const found = state.items.find((item) => item.docId === docId);
  expect(found, `missing doc ${docId}`).toBeTruthy();
  if (!found) throw new TypeError(`missing doc ${docId}`);
  return found;
}

function numbering(state: PaperState): Map<number, string> {
  const labels = paperNumbering(state);
  expect(labels, 'paperNumbering').toBeInstanceOf(Map);
  if (!(labels instanceof Map)) throw new TypeError('paperNumbering must return a Map');
  return labels;
}

function issueKeys(issues: PaperIssue[]): string[] {
  return issues.map((issue) => `${issue.kind ?? 'null'}:${issue.issue}`).sort();
}

function expectRangeError(run: () => unknown, message: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RangeError);
    if (!(error instanceof RangeError)) throw new TypeError('expected RangeError');
    expect(error.message).toBe(message);
    return;
  }
  throw new Error(`expected RangeError ${message}`);
}

function summary(parts: string[]): string {
  return parts.join(' \u00B7 ');
}

describe('teach paper model', () => {
  it('keeps configured score and PTA capabilities through edits to a migrated ACM container', () => {
    const paper = paperFromPayload({ problems: [problem(1, 'programming', 20), problem(2, 'single', 5)], stages: null, examPaperQuotas: { single: 1, programming: 1 } }, { type: 'acm', rule: 'acm', setCodePolicy: 'highest' });
    expect(paperIsScored(paper)).toBe(true);
    const edited = setItemScore(paper, 1, 30);
    expect(edited.setCodePolicy).toBe('highest');
    expect(paperScores(edited)).toEqual({ 1: 30, 2: 5 });
    expect(paperNumbering(edited).get(2)).toBe('2-1');
    expect(paperFullScore(edited)).toBe(35);
    expect(paperIsScored({ ...edited, setCodePolicy: 'acm' })).toBe(false);
  });
  it('exports the default kind scores', () => {
    expect(DEFAULT_KIND_SCORE).toEqual(DEFAULT_SCORES);
    const empty = makePaper('exam', 'exam', []);
    for (const kind of KIND_ORDER) {
      expect(defaultScoreFor(empty, kind), kind).toBe(DEFAULT_SCORES[kind]);
    }
  });

  it('scores homework, exam, and oi rules but not acm, practice, or ledo', () => {
    const one = [problem(1, 'programming', 10)];

    expect(paperIsScored(makePaper('homework', 'homework', one))).toBe(true);
    expect(paperIsScored(makePaper('exam', 'exam', one))).toBe(true);
    expect(paperIsScored(makePaper('oi', 'oi', one))).toBe(true);
    expect(paperIsScored(makePaper('oi', 'ioi', one))).toBe(true);
    expect(paperIsScored(makePaper('oi', 'strictioi', one))).toBe(true);
    expect(paperIsScored(makePaper('acm', 'acm', one))).toBe(false);
    expect(paperIsScored(makePaper('practice', 'practice', one))).toBe(false);
    expect(paperIsScored(makePaper('oi', 'ledo', one))).toBe(false);
  });

  it('keeps flat payload order and reads practice order from chapter references', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'programming', 20, true),
      problem(2, 'single', 5),
    ], null, { single: 2 });

    expect(docIds(exam)).toEqual([1, 2]);
    expect(itemOf(exam, 1).hidden).toBe(true);
    expect(itemOf(exam, 1).stageId).toBeNull();
    expect(itemOf(exam, 2).score).toBe(5);
    expect(exam.draw).toBe(true);
    expect(exam.quotas).toEqual({ single: 2 });
    expect(exam.stages).toBeNull();

    const closed = makePaper('exam', 'exam', [problem(1, 'single', 2)], null, null);
    expect(closed.draw).toBe(false);
    expect(closed.quotas).toEqual({});

    const practice = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'single', null),
    ], [
      { id: 1, title: '基础', requireIds: [], pids: [2] },
      { id: 2, title: '进阶', requireIds: [1], pids: [1] },
    ]);
    expect(docIds(practice)).toEqual([2, 1]);
    expect(itemOf(practice, 1).stageId).toBe(2);
    expect(itemOf(practice, 2).stageId).toBe(1);
    expect(practice.draw).toBe(false);
    expect(practice.stages).toEqual([
      { id: 1, title: '基础', requireIds: [] },
      { id: 2, title: '进阶', requireIds: [1] },
    ]);
  });

  it('sorts grouped kinds and practice stages without shuffling equals', () => {
    const grouped = makePaper('exam', 'exam', [
      problem(1, 'programming', 20),
      problem(2, 'single', 2),
      problem(3, 'programming', 20),
    ]);

    expect(docIds(grouped)).toEqual([1, 2, 3]);
    expect(docIds(normalizePaper(grouped))).toEqual([2, 1, 3]);

    const practice = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
      problem(3, 'programming', null),
    ], [
      { id: 2, title: '后写', requireIds: [], pids: [2, 3] },
      { id: 1, title: '先写', requireIds: [], pids: [1] },
    ]);
    // Normalize can also receive an explicitly reordered draft.
    practice.items.sort((left, right) => left.docId - right.docId);
    expect(docIds(practice)).toEqual([1, 2, 3]);
    expect(docIds(normalizePaper(practice))).toEqual([2, 3, 1]);
    expect(itemOf(normalizePaper(practice), 2).stageId).toBe(2);
    expect(itemOf(normalizePaper(practice), 1).stageId).toBe(1);
  });

  it('inserts a true-false into an exam ahead of later kinds and scores it 2', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 5),
      problem(2, 'programming', 20),
    ]);
    const next = insertItems(exam, [incoming(3, 'true_false')], nowhere);

    expect(docIds(next)).toEqual([3, 1, 2]);
    expect(itemOf(next, 3).score).toBe(2);
    expect(itemOf(next, 3).kind).toBe('true_false');
    expect(itemOf(next, 1).score).toBe(5);
    expect(itemOf(next, 2).score).toBe(20);
    const labels = numbering(next);
    expect(labels.get(3)).toBe('1-1');
    expect(labels.get(1)).toBe('2-1');
    expect(labels.get(2)).toBe('7-1');
  });

  it('numbers two true-false items, one single, and one programming by kind', () => {
    const groupedTypes: Array<'exam' | 'homework'> = ['exam', 'homework'];
    for (const type of groupedTypes) {
      const paper = makePaper(type, type, [
        problem(1, 'true_false', 2),
        problem(2, 'true_false', 2),
        problem(3, 'single', 5),
        problem(4, 'programming', 20),
      ]);
      const labels = numbering(paper);
      expect(labels.get(1), type).toBe('1-1');
      expect(labels.get(2), type).toBe('1-2');
      expect(labels.get(3), type).toBe('2-1');
      expect(labels.get(4), type).toBe('7-1');
    }
  });

  it('inserts a multi after the singles and before programming', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 5),
      problem(2, 'single', 5),
      problem(3, 'programming', 20),
    ]);
    const next = insertItems(exam, [incoming(4, 'multi')], nowhere);

    expect(docIds(next)).toEqual([1, 2, 4, 3]);
  });

  it('defaults a new homework single to the existing single score', () => {
    const homework = makePaper('homework', 'homework', [problem(1, 'single', 5)]);

    expect(defaultScoreFor(homework, 'single')).toBe(5);
    expect(defaultScoreFor(homework, 'programming')).toBe(20);
    const next = insertItems(homework, [incoming(2, 'single')], nowhere);

    expect(docIds(next)).toEqual([1, 2]);
    expect(itemOf(next, 2).score).toBe(5);
    expect(itemOf(next, 1).score).toBe(5);
  });

  it('inserts an acm problem with a null score and letters A B C', () => {
    const acm = makePaper('acm', 'acm', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
    ]);
    const next = insertItems(acm, [incoming(3, 'programming')], nowhere);

    expect(docIds(next)).toEqual([1, 2, 3]);
    expect(next.items.map((item) => item.score)).toEqual([null, null, null]);
    const labels = numbering(next);
    expect(labels.get(1)).toBe('A');
    expect(labels.get(2)).toBe('B');
    expect(labels.get(3)).toBe('C');
    expect(paperSummary(next)).toBe(summary(['共 3 道', 'A\u2013C']));
    expect(paperFullScore(next)).toBeNull();
  });

  it('appends a practice problem to stage 2 and numbers the whole paper', () => {
    const stages: TeachStageInput[] = [
      { id: 1, title: '基础', requireIds: [], pids: [1] },
      { id: 2, title: '进阶', requireIds: [1], pids: [2, 3] },
    ];
    const practice = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
      problem(3, 'single', null),
    ], stages);
    const next = insertItems(practice, [incoming(4, 'programming')], {
      beforeDocId: null,
      stageId: 2,
    });

    expect(docIds(next)).toEqual([1, 2, 3, 4]);
    expect(itemOf(next, 4).stageId).toBe(2);
    expect(itemOf(next, 4).score).toBeNull();
    expect(next.items.filter((item) => item.stageId === 2).map((item) => item.docId)).toEqual([2, 3, 4]);
    const labels = numbering(next);
    expect(labels.get(1)).toBe('1');
    expect(labels.get(2)).toBe('2');
    expect(labels.get(3)).toBe('3');
    expect(labels.get(4)).toBe('4');
    expect(paperSummary(next)).toBe(summary(['共 4 道', '2 个阶段']));
    expect(paperStagesForSave(next)).toEqual([
      { id: 1, title: '基础', requireIds: [], pids: [1] },
      { id: 2, title: '进阶', requireIds: [1], pids: [2, 3, 4] },
    ]);
    expect(paperFullScore(next)).toBeNull();
  });

  it('leaves a single at the end of its group when moved before a programming problem', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 5),
      problem(2, 'single', 5),
      problem(3, 'programming', 20),
    ]);
    const moved = moveItem(exam, 1, { beforeDocId: 3, stageId: null });

    expect(docIds(moved)).toEqual([2, 1, 3]);
    expect(itemOf(moved, 1).kind).toBe('single');
    expect(itemOf(moved, 1).score).toBe(5);
    expect(docIds(moved).slice(0, 2)).toEqual([2, 1]);

    const reordered = moveItem(exam, 2, { beforeDocId: 1, stageId: null });
    expect(docIds(reordered)).toEqual([2, 1, 3]);

    const flat = makePaper('acm', 'acm', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
      problem(3, 'programming', null),
    ]);
    expect(docIds(moveItem(flat, 3, { beforeDocId: 1, stageId: null }))).toEqual([3, 1, 2]);
    expect(docIds(moveItem(flat, 1, nowhere))).toEqual([2, 3, 1]);
  });

  it('flags mixed draw scores and a quota larger than the pool', () => {
    const mixed = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'single', 4),
    ], null, { single: 2 });

    expect(mixed.draw).toBe(true);
    expect(issueKeys(paperIssues(mixed))).toEqual(['single:mixed_scores_in_draw']);
    expect(paperFullScore(mixed)).toBeNull();
    expect(paperSummary(mixed)).toBe(summary(['题库 3 道', '每人 2 道', '满分 \u2014']));

    const exceeded = setQuota(mixed, 'single', 4);
    expect(issueKeys(paperIssues(exceeded))).toEqual([
      'single:mixed_scores_in_draw',
      'single:quota_exceeds_pool',
    ]);
    expect(paperFullScore(exceeded)).toBeNull();
    expect(paperChangeCount(mixed, exceeded)).toBe(1);

    const uniform = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'single', 2),
    ], null, { single: 2 });
    expect(paperIssues(uniform)).toEqual([]);
    expect(paperFullScore(uniform)).toBe(4);
    expect(paperSummary(uniform)).toBe(summary(['题库 3 道', '每人 2 道', '满分 4']));

    const closed = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 4),
    ], null, null);
    expect(paperIssues(closed)).toEqual([]);
    expect(paperFullScore(closed)).toBe(6);
    expect(paperSummary(closed)).toBe(summary(['共 2 道', '满分 6']));
  });

  it('returns exam draw quotas only for kinds that have questions and a positive quota', () => {
    const drawn = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'single', 2),
      problem(4, 'true_false', 2),
    ], null, { single: 2, true_false: 0 });

    expect(paperQuotas(drawn)).toEqual({ single: 2 });
    expect(paperIssues(drawn)).toEqual([]);
    expect(paperFullScore(drawn)).toBe(4);
    expect(paperSummary(drawn)).toBe(summary(['题库 4 道', '每人 2 道', '满分 4']));

    const off = makePaper('exam', 'exam', drawn.items.map((item) => problem(item.docId, item.kind, item.score)), null, null);
    expect(off.draw).toBe(false);
    expect(paperQuotas(off)).toBeNull();

    const cleared = setQuota(drawn, 'single', 0);
    expect(paperQuotas(cleared)).toBeNull();
    expect(issueKeys(paperIssues(cleared))).toEqual(['null:quota_invalid']);
    expect(paperFullScore(cleared)).toBe(0);

    const homework = makePaper('homework', 'homework', [problem(1, 'single', 5)], null, { single: 2 });
    expect(homework.draw).toBe(true);
    expect(paperQuotas(homework)).toBeNull();
    expect(paperIssues(homework)).toEqual([]);
    expect(paperSummary(homework)).toBe(summary(['共 1 道', '满分 5']));
  });

  it('counts one added problem, one score change, and one reorder as 3', () => {
    const base = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
    ]);
    const added = insertItems(base, [incoming(3, 'programming')], nowhere);
    const rescored = setItemScore(added, 1, 5);
    const reordered = moveItem(rescored, 1, nowhere);

    expect(docIds(added)).toEqual([1, 2, 3]);
    expect(paperChangeCount(base, added)).toBe(1);
    expect(paperChangeCount(base, rescored)).toBe(2);
    expect(docIds(reordered)).toEqual([2, 1, 3]);
    expect(itemOf(reordered, 1).score).toBe(5);
    expect(itemOf(reordered, 2).score).toBe(2);
    expect(itemOf(reordered, 3).score).toBe(20);
    expect(paperChangeCount(base, reordered)).toBe(3);
    expect(paperChangeCount(base, base)).toBe(0);
    expect(paperChangeCount(reordered, reordered)).toBe(0);

    const removed = removeItem(reordered, 3);
    expect(docIds(removed)).toEqual([2, 1]);
    expect(paperChangeCount(reordered, removed)).toBe(1);

    const quotaBase = makePaper('exam', 'exam', [problem(1, 'single', 2)], null, { single: 1 });
    expect(paperChangeCount(quotaBase, setQuota(quotaBase, 'single', 1))).toBe(0);
    const stopped = setDraw(quotaBase, false);
    expect(stopped.draw).toBe(false);
    expect(stopped.quotas).toEqual({ single: 1 });
    expect(paperQuotas(stopped)).toBeNull();
    expect(paperIssues(stopped)).toEqual([]);
    expect(paperChangeCount(quotaBase, stopped)).toBe(1);
    expect(paperQuotas(setDraw(stopped, true))).toEqual({ single: 1 });
  });

  it('rejects an item score of 0', () => {
    const exam = makePaper('exam', 'exam', [problem(1, 'single', 2)]);

    expectRangeError(() => {
      setItemScore(exam, 1, 0);
    }, 'paper_score_invalid');
    expect(itemOf(exam, 1).score).toBe(2);
  });

  it('accepts scores from 1 through 1000 and rejects other numbers', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'programming', 20),
    ]);

    expect(itemOf(setItemScore(exam, 1, 1), 1).score).toBe(1);
    expect(itemOf(setItemScore(exam, 1, 1000), 1).score).toBe(1000);
    const grouped = setGroupScore(exam, 'single', 8);
    expect(itemOf(grouped, 1).score).toBe(8);
    expect(itemOf(grouped, 2).score).toBe(8);
    expect(itemOf(grouped, 3).score).toBe(20);
    expect(paperChangeCount(exam, grouped)).toBe(2);
    expect(itemOf(setGroupScore(exam, 'single', 1000), 2).score).toBe(1000);

    for (const score of [0, 1001, 1.5, -1, Number.NaN]) {
      expectRangeError(() => {
        setItemScore(exam, 1, score);
      }, 'paper_score_invalid');
      expectRangeError(() => {
        setGroupScore(exam, 'single', score);
      }, 'paper_score_invalid');
    }
  });

  it('rejects an invalid quota and treats 0 as do not draw', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
    ], null, { single: 2 });

    expect(paperQuotas(setQuota(exam, 'single', 0))).toBeNull();
    expect(setQuota(exam, 'single', 0).quotas.single).toBe(0);
    for (const count of [-1, 1.5, Number.NaN]) {
      expectRangeError(() => {
        setQuota(exam, 'single', count);
      }, 'paper_quota_invalid');
    }
    expect(exam.quotas).toEqual({ single: 2 });
  });

  it('draws every occupied kind when draw is turned on with empty quotas', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'programming', 20),
    ]);

    expect(exam.draw).toBe(false);
    expect(exam.quotas).toEqual({});
    const drawn = setDraw(exam, true);

    expect(drawn.draw).toBe(true);
    expect(drawn.quotas).toEqual({ single: 2, programming: 1 });
    expect(paperQuotas(drawn)).toEqual({ single: 2, programming: 1 });
    expect(paperIssues(drawn)).toEqual([]);
    expect(paperFullScore(drawn)).toBe(24);
    expect(paperSummary(drawn)).toBe(summary(['题库 3 道', '每人 3 道', '满分 24']));
    expect(paperChangeCount(exam, drawn)).toBe(3);
  });

  it('sums full scores and formats the summary from the paper rules', () => {
    expect(paperSummary(makePaper('exam', 'exam', []))).toBe('还没有题目');
    expect(paperSummary(makePaper('practice', 'practice', [], [
      { id: 1, title: '基础', requireIds: [], pids: [] },
    ]))).toBe('还没有题目');
    expect(paperSummary(makePaper('acm', 'acm', []))).toBe('还没有题目');
    expect(paperFullScore(makePaper('exam', 'exam', []))).toBe(0);
    expect(paperFullScore(makePaper('acm', 'acm', []))).toBeNull();

    const homework = makePaper('homework', 'homework', [
      problem(1, 'single', 5),
      problem(2, 'programming', 20),
    ]);
    expect(paperFullScore(homework)).toBe(25);
    expect(paperSummary(homework)).toBe(summary(['共 2 道', '满分 25']));

    const oi = makePaper('oi', 'oi', [
      problem(1, 'programming', 30),
      problem(2, 'programming', 70),
    ]);
    expect(paperFullScore(oi)).toBe(100);
    expect(paperSummary(oi)).toBe(summary(['共 2 道', '满分 100']));
    expect(numbering(oi).get(1)).toBe('A');
    expect(numbering(oi).get(2)).toBe('B');

    const ledo = makePaper('oi', 'ledo', [problem(1, 'programming', 100)]);
    expect(paperFullScore(ledo)).toBeNull();

    const oneStage = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
    ], [
      { id: 1, title: '基础', requireIds: [], pids: [1, 2] },
    ]);
    expect(paperSummary(oneStage)).toBe('共 2 道');
    expect(paperScores(oneStage)).toBeNull();
    expect(paperScores(makePaper('acm', 'acm', [problem(1, 'programming', null)]))).toBeNull();
  });

  it('numbers a flat paper A through Z and then AA AB', () => {
    const problems = Array.from({ length: 28 }, (_, index) => problem(index + 1, 'programming', null));
    const acm = makePaper('acm', 'acm', problems);
    const labels = numbering(acm);

    expect(labels.size).toBe(28);
    expect(labels.get(1)).toBe('A');
    expect(labels.get(26)).toBe('Z');
    expect(labels.get(27)).toBe('AA');
    expect(labels.get(28)).toBe('AB');
    expect(paperSummary(acm)).toBe(summary(['共 28 道', 'A\u2013AB']));
  });

  it('places inserted problems by kind, stage, and skipped doc id', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'programming', 20),
    ]);

    const beforeSame = insertItems(exam, [incoming(4, 'single')], { beforeDocId: 1, stageId: null });
    expect(docIds(beforeSame)).toEqual([4, 1, 2, 3]);
    expect(itemOf(beforeSame, 4).score).toBe(2);

    const otherKind = insertItems(exam, [incoming(5, 'programming')], { beforeDocId: 1, stageId: null });
    expect(docIds(otherKind)).toEqual([1, 2, 3, 5]);

    const kept = insertItems(exam, [incoming(6, 'true_false', 7)], nowhere);
    expect(itemOf(kept, 6).score).toBe(7);

    const skipped = insertItems(exam, [incoming(7, 'single'), incoming(1, 'programming', 99)], nowhere);
    expect(docIds(skipped)).toEqual([1, 2, 7, 3]);
    expect(itemOf(skipped, 1).kind).toBe('single');
    expect(itemOf(skipped, 1).score).toBe(2);
    expect(itemOf(skipped, 7).score).toBe(2);
    expect(paperChangeCount(exam, skipped)).toBe(1);
    expect(paperChangeCount(exam, insertItems(exam, [incoming(1, 'programming', 99)], nowhere))).toBe(0);

    const flat = makePaper('oi', 'strictioi', [
      problem(1, 'programming', 10),
      problem(2, 'programming', 20),
      problem(3, 'programming', 30),
    ]);
    expect(docIds(insertItems(flat, [incoming(4, 'function', 15)], { beforeDocId: 2, stageId: null }))).toEqual([1, 4, 2, 3]);
    expect(paperFullScore(insertItems(flat, [incoming(4, 'function', 15)], nowhere))).toBe(75);

    const stages: TeachStageInput[] = [
      { id: 1, title: '基础', requireIds: [], pids: [1] },
      { id: 2, title: '进阶', requireIds: [1], pids: [2] },
    ];
    const practice = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
    ], stages);
    const intoFirst = insertItems(practice, [incoming(3, 'programming')], { beforeDocId: 1, stageId: null });
    expect(docIds(intoFirst)).toEqual([3, 1, 2]);
    expect(itemOf(intoFirst, 3).stageId).toBe(1);

    const stageWins = insertItems(practice, [incoming(4, 'programming')], { beforeDocId: 2, stageId: 1 });
    expect(docIds(stageWins)).toEqual([1, 4, 2]);
    expect(itemOf(stageWins, 4).stageId).toBe(1);

    const lastStage = insertItems(practice, [incoming(5, 'programming')], nowhere);
    expect(docIds(lastStage)).toEqual([1, 2, 5]);
    expect(itemOf(lastStage, 5).stageId).toBe(2);

    const movedStage = moveItem(practice, 1, { beforeDocId: null, stageId: 2 });
    expect(docIds(movedStage)).toEqual([2, 1]);
    expect(itemOf(movedStage, 1).stageId).toBe(2);
  });

  it('counts a stage-only move that keeps the doc id order', () => {
    const stages: TeachStageInput[] = [
      { id: 1, title: '基础', requireIds: [], pids: [1, 2] },
      { id: 2, title: '进阶', requireIds: [1], pids: [] },
    ];
    const practice = makePaper('practice', 'practice', [
      problem(1, 'programming', null),
      problem(2, 'programming', null),
    ], stages);
    const moved = moveItem(practice, 2, { beforeDocId: null, stageId: 2 });

    expect(docIds(practice)).toEqual([1, 2]);
    expect(docIds(moved)).toEqual([1, 2]);
    expect(itemOf(moved, 1).stageId).toBe(1);
    expect(itemOf(moved, 2).stageId).toBe(2);
    expect(paperStagesForSave(moved)).toEqual([
      { id: 1, title: '基础', requireIds: [], pids: [1] },
      { id: 2, title: '进阶', requireIds: [1], pids: [2] },
    ]);
    expect(paperChangeCount(practice, moved)).toBe(1);
  });

  it('saves pids and scores from the normalized paper', () => {
    const exam = normalizePaper(makePaper('exam', 'exam', [
      problem(1, 'programming', 20),
      problem(2, 'single', 5),
    ]));

    expect(paperPids(exam)).toEqual([2, 1]);
    expect(paperScores(exam)).toEqual({ 2: 5, 1: 20 });
    expect(paperScores(makePaper('homework', 'homework', [problem(8, 'blank', 2)]))).toEqual({ 8: 2 });

    const scoredAcm = setItemScore(makePaper('acm', 'acm', [problem(1, 'programming', null)]), 1, 10);
    expect(itemOf(scoredAcm, 1).score).toBe(10);
    expect(paperFullScore(scoredAcm)).toBeNull();
    expect(paperSummary(scoredAcm)).toBe(summary(['共 1 道', 'A\u2013A']));
  });

  it('treats an empty quota object as drawing with no per-kind quotas', () => {
    const drawn = makePaper('exam', 'exam', [problem(1, 'single', 2)], null, {});

    expect(drawn.draw).toBe(true);
    expect(drawn.quotas).toEqual({});
    expect(paperQuotas(drawn)).toBeNull();
    expect(issueKeys(paperIssues(drawn))).toEqual(['null:quota_invalid']);
  });

  it('keeps saved quotas when draw is turned off and back on', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
      problem(3, 'single', 2),
    ], null, { single: 1 });
    const stopped = setDraw(exam, false);
    const again = setDraw(stopped, true);

    expect(stopped.draw).toBe(false);
    expect(stopped.quotas).toEqual({ single: 1 });
    expect(again.draw).toBe(true);
    expect(again.quotas).toEqual({ single: 1 });
    expect(paperQuotas(again)).toEqual({ single: 1 });
    expect(paperFullScore(again)).toBe(2);
    expect(paperSummary(again)).toBe(summary(['题库 3 道', '每人 1 道', '满分 2']));
    expect(paperIssues(again)).toEqual([]);
  });

  it('ignores a positive quota on a kind that has no questions', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
    ], null, { single: 1, programming: 5 });

    expect(paperQuotas(exam)).toEqual({ single: 1 });
    expect(issueKeys(paperIssues(exam))).toEqual(['programming:quota_exceeds_pool']);
    const parts = paperSummary(exam).split(' \u00B7 ');
    expect(parts[0]).toBe('题库 2 道');
    expect(parts[1]).toBe('每人 1 道');
  });

  it('does not treat the only positive quota on an empty kind as quota_invalid', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', 2),
      problem(2, 'single', 2),
    ], null, { programming: 2 });

    expect(issueKeys(paperIssues(exam))).toEqual(['programming:quota_exceeds_pool']);
  });

  it('defaults a new oi problem to 100 even when that kind already has a score', () => {
    const oi = makePaper('oi', 'oi', [problem(1, 'programming', 30)]);
    const ioi = makePaper('oi', 'ioi', []);
    const strict = makePaper('oi', 'strictioi', [problem(1, 'function', 40)]);
    const ledo = makePaper('oi', 'ledo', [problem(1, 'programming', 100)]);

    expect(defaultScoreFor(oi, 'programming')).toBe(100);
    expect(defaultScoreFor(oi, 'function')).toBe(100);
    expect(defaultScoreFor(ioi, 'programming')).toBe(100);
    expect(defaultScoreFor(strict, 'function')).toBe(100);
    expect(defaultScoreFor(ledo, 'programming')).toBeNull();

    const inserted = insertItems(oi, [incoming(2, 'function')], nowhere);
    expect(docIds(inserted)).toEqual([1, 2]);
    expect(itemOf(inserted, 1).score).toBe(30);
    expect(itemOf(inserted, 2).score).toBe(100);
  });

  it('does not report quota_invalid when a drawn exam has no questions', () => {
    const drawn = setDraw(makePaper('exam', 'exam', []), true);

    expect(drawn.draw).toBe(true);
    expect(drawn.quotas).toEqual({});
    expect(drawn.items).toEqual([]);
    expect(paperIssues(drawn)).toEqual([]);
    expect(paperQuotas(drawn)).toBeNull();
    expect(paperSummary(drawn)).toBe('还没有题目');
  });

  it('counts filling in a missing score as one score change', () => {
    const exam = makePaper('exam', 'exam', [
      problem(1, 'single', null),
      problem(2, 'single', 2),
    ]);
    const scored = setItemScore(exam, 1, 5);

    expect(docIds(scored)).toEqual([1, 2]);
    expect(itemOf(scored, 1).score).toBe(5);
    expect(itemOf(scored, 2).score).toBe(2);
    expect(paperChangeCount(exam, scored)).toBe(1);
  });

  it('defaults newly added code problems in configured scored sets to same-kind or DEFAULT_KIND_SCORE instead of rawMax', () => {
    const base: PaperState = {
      ...makePaper('oi', 'oi', [problem(1, 'programming', 20)]),
      setCodePolicy: 'highest',
      revision: 3,
    };
    const next = insertItems(base, [
      { ...incoming(2, 'programming'), rawMax: 100, currentRawMax: 100 },
      { ...incoming(3, 'function'), rawMax: 100, currentRawMax: 100 },
      { ...incoming(4, 'program_fill'), rawMax: 100, currentRawMax: 100 },
      { ...incoming(5, 'single'), rawMax: 100, currentRawMax: 100 },
    ], nowhere);

    expect(itemOf(next, 2).score).toBe(20);
    expect(itemOf(next, 3).score).toBe(DEFAULT_KIND_SCORE.function);
    expect(itemOf(next, 4).score).toBe(DEFAULT_KIND_SCORE.program_fill);
    expect(itemOf(next, 5).score).toBe(DEFAULT_KIND_SCORE.single);

    const emptyPaper: PaperState = {
      ...makePaper('oi', 'oi', []),
      setCodePolicy: 'highest',
      revision: 1,
    };
    const firstAdded = insertItems(emptyPaper, [
      { ...incoming(10, 'programming'), rawMax: 100, currentRawMax: 100 },
    ], nowhere);
    expect(itemOf(firstAdded, 10).score).toBe(DEFAULT_KIND_SCORE.programming);
  });

  it('only flags itemHasRawMaxDrift when legacyRawMaxDrift is explicitly true on an active code problem', () => {
    expect(itemHasRawMaxDrift({ kind: 'programming', rawMax: 100, currentRawMax: 20 })).toBe(false);
    expect(itemHasRawMaxDrift({ kind: 'programming', rawMax: 100, currentRawMax: 20, legacyRawMaxDrift: false })).toBe(false);
    expect(itemHasRawMaxDrift({ kind: 'programming', rawMax: 100, currentRawMax: 20, legacyRawMaxDrift: true })).toBe(true);
    expect(itemHasRawMaxDrift({ kind: 'programming', rawMax: 100, currentRawMax: 20, legacyRawMaxDrift: true, excluded: true })).toBe(false);
    expect(itemHasRawMaxDrift({ kind: 'single', rawMax: 100, currentRawMax: 20, legacyRawMaxDrift: true })).toBe(false);
    expect(itemHasRawMaxDrift({ kind: 'programming', rawMax: 20, currentRawMax: 20, legacyRawMaxDrift: true })).toBe(false);
  });
});
