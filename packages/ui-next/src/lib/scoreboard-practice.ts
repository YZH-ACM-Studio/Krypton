export interface PracticeScore {
  formal: number | null;
  best: number | null;
  pending: boolean;
  onPaper?: false;
}

export function readPracticeScore(value: unknown): PracticeScore | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || !('formal' in value) || !('best' in value) || !('pending' in value)) throw new TypeError('补题成绩无效');
  const { formal, best, pending } = value;
  if ((formal !== null && (typeof formal !== 'number' || !Number.isFinite(formal)))
    || (best !== null && (typeof best !== 'number' || !Number.isFinite(best))) || typeof pending !== 'boolean') throw new TypeError('补题成绩无效');
  if ('onPaper' in value && value.onPaper !== false) throw new TypeError('补题试卷归属无效');
  return { formal, best, pending, ...('onPaper' in value && { onPaper: false as const }) };
}

export function practiceScoreText(score: PracticeScore): string {
  if (score.onPaper === false) return '—';
  return `${score.formal ?? '—'}/${score.best ?? (score.pending ? '待评测' : '—')}${score.pending && score.best !== null ? '（待评测）' : ''}`;
}
