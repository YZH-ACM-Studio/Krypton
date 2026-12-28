/** Only practice and legacy competitions need the full settings form. */
import { contestProblemScoreWeight, TEACH_SCORED_CONTEST_RULES } from '@hydrooj/common';
import type { TeachType } from '@hydrooj/common';
import { promptDialog } from '@/components/ui/dialog';
import { getJson, postForm } from '../api';
import {
  contestFormBody,
  legacyEditPath,
  parseContestSnapshot,
  parseHomeworkSnapshot,
  parsePracticeSnapshot,
  practiceFormBody,
} from '../legacy-forms';
import type { ContestFormState, PracticeFormState } from '../legacy-forms';
import {
  paperHintOverrides,
  paperIssues,
  paperPids,
  paperQuotas,
  paperScores,
  paperStagesForSave,
} from '../paper';
import type { PaperState } from '../paper';

const SAVE_FAILED = '保存失败';
const PAPER_BLOCKED = '试卷还有问题没解决，不能保存';

function contestState(state: ContestFormState, current: PaperState): ContestFormState {
  const { rule } = state;
  if (state.setCodePolicy !== current.setCodePolicy || (state.setCodePolicy === undefined && rule !== current.rule)) {
    throw new Error('题目集设置已变更，请刷新后重新组卷。');
  }
  if (state.setCodePolicy === undefined && (!current.legacyPaperVersion || state.legacyPaperVersion !== current.legacyPaperVersion)) {
    throw new Error('试卷已被修改，请刷新后重新组卷。');
  }
  return {
    ...state,
    pids: paperPids(current),
    scores: state.setCodePolicy === undefined ? TEACH_SCORED_CONTEST_RULES.includes(rule) ? paperScores(current) : state.scores
      : state.setCodePolicy === 'acm' ? state.scores : paperScores({ ...current, setCodePolicy: state.setCodePolicy }),
    examPaperQuotas: state.setCodePolicy === undefined && rule === 'exam' ? paperQuotas(current) : state.examPaperQuotas,
  };
}

function practiceState(state: PracticeFormState, current: PaperState): PracticeFormState {
  return {
    ...state,
    stages: paperStagesForSave(current),
  };
}

function configuredPaperBody(current: PaperState): URLSearchParams {
  const body = new URLSearchParams({ operation: 'update_problems', pids: paperPids(current).join(',') });
  const scores = paperScores(current);
  if (scores !== null) body.set('problemScores', JSON.stringify(scores));
  return body;
}

function resumeCompetitionPaper(state: ContestFormState, current: PaperState): URLSearchParams | null {
  if (state.setCodePolicy !== undefined || current.setCodePolicy !== undefined || state.rule !== current.rule
    || !state.legacyPaperVersion || !current.legacyPaperVersion || state.legacyPaperRetryVersion !== current.legacyPaperVersion) return null;
  const pids = paperPids(current);
  if (pids.length !== state.pids.length || pids.some((pid, index) => pid !== state.pids[index])) return null;
  if (TEACH_SCORED_CONTEST_RULES.includes(state.rule)) {
    const scores = paperScores(current);
    if (pids.some((pid) => scores?.[pid] !== contestProblemScoreWeight({ score: state.scores }, pid))) return null;
  }
  return new URLSearchParams({
    operation: 'resume_paper', legacyPaperVersion: current.legacyPaperVersion, savedPaperVersion: state.legacyPaperVersion,
  });
}

function formBody(type: TeachType, raw: unknown, current: PaperState): URLSearchParams {
  switch (type) {
    case 'homework': {
      if (parseHomeworkSnapshot(raw).state.setCodePolicy !== current.setCodePolicy) throw new Error('题目集设置已变更，请刷新后重新组卷。');
      return configuredPaperBody(current);
    }
    case 'practice':
      return practiceFormBody(practiceState(parsePracticeSnapshot(raw).state, current));
    case 'exam':
    case 'acm':
    case 'oi': {
      const snapshot = parseContestSnapshot(raw).state;
      const resume = resumeCompetitionPaper(snapshot, current);
      if (resume) return resume;
      const state = contestState(snapshot, current);
      return state.setCodePolicy !== undefined ? configuredPaperBody(current) : contestFormBody(state);
    }
    default: {
      const unexpected: never = type;
      throw new TypeError(`teach_type_invalid:${String(unexpected)}`);
    }
  }
}

async function savePaperPoints(path: string, paper: PaperState): Promise<number> {
  if (paper.revision === undefined) throw new Error('请刷新组卷页后保存卷内分值。');
  const syncRawMax = paper.items.filter((item) => item.syncRawMax).map((item) => item.docId);
  const edit = {
    revision: paper.revision, target: paper.target ?? null, points: paperScores(paper),
    ...(paper.draw ? { drawRounds: paper.drawRounds ?? 1 } : {}),
    ...(paper.hintEditor ? { hintOverrides: paperHintOverrides(paper) } : {}),
    excluded: paper.items.filter((item) => item.excluded).map((item) => item.docId), quotas: paperQuotas(paper),
    ...(paper.pools !== undefined ? { pools: paper.draw ? paper.pools : null } : {}),
    ...(syncRawMax.length ? { syncRawMax } : {}),
  };
  const body = new URLSearchParams({ operation: 'update_problems', pids: paperPids(paper).join(','), paperEdit: JSON.stringify(edit) });
  for (;;) {
    const result = await postForm(path, body, SAVE_FAILED);
    const preview = result.confirmation;
    if (preview === undefined) {
      if (typeof result.revision !== 'number' || !Number.isSafeInteger(result.revision)) throw new Error('服务器没有返回试卷版本。');
      if (result.revision !== paper.revision && result.revision !== paper.revision + 1) throw new Error('试卷已被修改，请刷新后再保存。');
      return result.revision;
    }
    if (!preview || typeof preview !== 'object' || !('fingerprint' in preview) || typeof preview.fingerprint !== 'string'
      || !('participants' in preview) || typeof preview.participants !== 'number' || !('changes' in preview) || !Array.isArray(preview.changes)
      || !preview.changes.every((range) => typeof range === 'string') || !('locked' in preview) || typeof preview.locked !== 'number'
      || !('passScore' in preview) || (preview.passScore !== null && typeof preview.passScore !== 'number')) throw new Error('改分影响信息无效。');
    const lines = [`将更新 ${preview.participants} 名参与者的成绩。`];
    if (syncRawMax.length) lines.push(`将同步 ${syncRawMax.length} 道题的评测满分基数。`);
    if (preview.changes.length) lines.push(`卷面满分变动为 ${preview.changes.join('、')} 分。`);
    if (preview.passScore !== null) lines.push(`及格线为 ${preview.passScore} 分。`);
    if (preview.locked) lines.push(`${preview.locked} 个锁定历史轮次保留原分。`);
    const reason = await promptDialog(lines.join(''), { title: '确认调整试卷', placeholder: '填写修改理由', confirmLabel: '确认并重算' });
    if (reason === null) throw new Error('已取消，修改保留在组卷页。');
    if (!reason.trim()) throw new Error('请填写修改理由后保存。');
    body.set('paperEdit', JSON.stringify({ ...edit, confirm: preview.fingerprint, reason: reason.trim() }));
  }
}

interface LegacyPaperSave {
  version: string;
  pending: boolean;
}

async function saveLegacyPaper(path: string, paper: PaperState): Promise<LegacyPaperSave> {
  if (!paper.legacyPaperVersion || !paper.hintEditor) throw new Error('请刷新组卷页后再保存试卷。');
  const body = new URLSearchParams({
    operation: 'update_problems', pids: paperPids(paper).join(','),
    paperEdit: JSON.stringify({ version: paper.legacyPaperVersion, scores: paperScores(paper), quotas: paperQuotas(paper) }),
    hintOverrides: JSON.stringify(paperHintOverrides(paper)),
  });
  return readLegacyPaperSave(await postForm(path, body, SAVE_FAILED));
}

function readLegacyPaperSave(result: Record<string, unknown>): LegacyPaperSave {
  if (typeof result.legacyPaperVersion !== 'string' || !result.legacyPaperVersion) throw new Error('服务器没有返回试卷版本。');
  if (result.legacyPaperPending !== undefined && typeof result.legacyPaperPending !== 'boolean') throw new Error('服务器返回的保存状态无效。');
  return { version: result.legacyPaperVersion, pending: result.legacyPaperPending === true };
}

export async function saveComposition(args: { type: TeachType; id: string; current: PaperState }): Promise<number | LegacyPaperSave | undefined> {
  const { type, id, current } = args;
  if (paperIssues(current).length > 0) throw new Error(PAPER_BLOCKED);
  if (current.type !== type) throw new TypeError('teach_compose_type_mismatch');
  const path = legacyEditPath(type, id);
  if (current.setCodePolicy === undefined && (type === 'homework' || type === 'exam')) return saveLegacyPaper(path, current);
  if (current.setCodePolicy !== undefined && current.setCodePolicy !== 'acm') return savePaperPoints(path, current);
  const raw = await getJson(path, SAVE_FAILED);
  const body = formBody(type, raw, current);
  if (current.hintEditor) {
    body.set('hintOverrides', JSON.stringify(paperHintOverrides(current)));
    if (current.setCodePolicy === 'acm') {
      if (current.hintEditor.revision === undefined) throw new Error('请刷新组卷页后再保存测试点提示。');
      body.set('hintRevision', String(current.hintEditor.revision));
    }
  }
  const result = await postForm(path, body, SAVE_FAILED);
  if (current.setCodePolicy === undefined && (type === 'oi' || type === 'acm')) return readLegacyPaperSave(result);
  if (current.hintEditor && current.setCodePolicy === 'acm') {
    if (typeof result.revision !== 'number' || !Number.isSafeInteger(result.revision)) throw new Error('服务器没有返回试卷版本。');
    return result.revision;
  }
  return undefined;
}
