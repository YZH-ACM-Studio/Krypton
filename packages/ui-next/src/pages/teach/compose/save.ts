/** Only practice and legacy competitions need the full settings form. */
import { contestProblemScoreWeight, isRecord, parseProblemKind, TEACH_SCORED_CONTEST_RULES } from '@hydrooj/common';
import type { ProblemKind, TeachType } from '@hydrooj/common';
import { promptDialog } from '@/components/ui/dialog';
import { getJson, postForm, postJson } from '../api';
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
  const syncRawMax = paper.items.filter((item) => item.syncRawMax && !item.excluded).map((item) => item.docId);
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
    if (syncRawMax.length) lines.push(`将同步 ${syncRawMax.length} 道题的历史评测满分基数。`);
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

export interface MidExamAppendItemPayload {
  pid: number;
  points?: number;
  hintOverride?: 'on' | 'off';
}

export interface MidExamAppendBatchProblemSummary {
  docId: number;
  pid: string;
  title: string;
  kind: ProblemKind;
  score: number | null;
  rawMax?: number;
  hidden: boolean;
}

export interface MidExamAppendBatchSummary {
  batchId: string;
  order: number;
  addedAt: string;
  pids: number[];
  items: MidExamAppendItemPayload[];
  problems?: MidExamAppendBatchProblemSummary[];
  completedAt: string | null;
  affectedRoundCount: number;
  supplementRoundCount: number;
  skippedForcedCount: number;
  paperVersion: string;
}

export interface MidExamAppendContextMeta {
  linkedToExamEvent: boolean;
  startedRoundCount: number;
  revision: number | null;
  eligible: boolean;
  blockedReason: string | null;
  batches: MidExamAppendBatchSummary[];
  pendingBatch: MidExamAppendBatchSummary | null;
}

export interface MidExamAppendPreviewData {
  eligible: true;
  revision: number;
  fingerprint: string;
  items: Array<{ pid: number; kind: ProblemKind; rawMax: number; points: number }>;
  addedPoints: number | null;
  answeringCount: number;
  closedSupplementableCount: number;
  forcedSkippedCount: number;
  lockedSkippedCount: number;
  totalExistingParticipants: number;
  maxScoreChanges: string[];
  newPaperMaxBefore: number | null;
  newPaperMaxAfter: number | null;
  passScore: number | null;
}

export type MidExamAppendApplyResponse =
  | {
    ok: true;
    idempotentReplay: boolean;
    resumed: boolean;
    revision: number;
    batch: MidExamAppendBatchSummary;
  }
  | {
    ok: false;
    confirmation: MidExamAppendPreviewData;
  };

const HEX_BYTES: readonly string[] = Array.from({ length: 256 }, (_v, idx) => idx.toString(16).padStart(2, '0'));

/** Generate an RFC 4122 v4 UUID using crypto.getRandomValues (Chrome 86+ safe). */
export function createMidExamBatchId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return `${HEX_BYTES[bytes[0]!]!}${HEX_BYTES[bytes[1]!]!}${HEX_BYTES[bytes[2]!]!}${HEX_BYTES[bytes[3]!]!}`
    + `-${HEX_BYTES[bytes[4]!]!}${HEX_BYTES[bytes[5]!]!}`
    + `-${HEX_BYTES[bytes[6]!]!}${HEX_BYTES[bytes[7]!]!}`
    + `-${HEX_BYTES[bytes[8]!]!}${HEX_BYTES[bytes[9]!]!}`
    + `-${HEX_BYTES[bytes[10]!]!}${HEX_BYTES[bytes[11]!]!}${HEX_BYTES[bytes[12]!]!}${HEX_BYTES[bytes[13]!]!}${HEX_BYTES[bytes[14]!]!}${HEX_BYTES[bytes[15]!]!}`;
}

function readSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error(`服务器返回的 ${field} 无效。`);
  return value;
}

function readOptionalFiniteNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`服务器返回的 ${field} 无效。`);
  return value;
}

function parseAppendItemPayload(raw: unknown): MidExamAppendItemPayload | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0) return null;
  const points = typeof raw.points === 'number' && Number.isFinite(raw.points) ? raw.points : undefined;
  const hintOverride = raw.hintOverride === 'on' || raw.hintOverride === 'off' ? raw.hintOverride : undefined;
  return {
    pid: raw.pid,
    ...(points === undefined ? {} : { points }),
    ...(hintOverride === undefined ? {} : { hintOverride }),
  };
}

function parseBatchProblemSummary(raw: unknown): MidExamAppendBatchProblemSummary | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.docId !== 'number' || !Number.isSafeInteger(raw.docId) || raw.docId <= 0) return null;
  if (typeof raw.pid !== 'string' || !raw.pid.trim()) return null;
  if (typeof raw.title !== 'string') return null;
  if (typeof raw.hidden !== 'boolean') return null;
  let kind: ProblemKind;
  try {
    kind = parseProblemKind(raw.kind);
  } catch {
    return null;
  }
  const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? raw.score : null;
  const rawMax = typeof raw.rawMax === 'number' && Number.isFinite(raw.rawMax) ? raw.rawMax : undefined;
  return {
    docId: raw.docId,
    pid: raw.pid,
    title: raw.title,
    kind,
    score,
    ...(rawMax === undefined ? {} : { rawMax }),
    hidden: raw.hidden,
  };
}

function parseBatchSummary(raw: unknown): MidExamAppendBatchSummary | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.batchId !== 'string' || !raw.batchId) return null;
  if (typeof raw.order !== 'number' || !Number.isSafeInteger(raw.order)) return null;
  if (typeof raw.addedAt !== 'string') return null;
  if (!Array.isArray(raw.pids) || !raw.pids.every((pid) => typeof pid === 'number' && Number.isSafeInteger(pid))) return null;
  if (raw.completedAt !== null && typeof raw.completedAt !== 'string') return null;
  if (typeof raw.affectedRoundCount !== 'number' || !Number.isSafeInteger(raw.affectedRoundCount)) return null;
  if (typeof raw.supplementRoundCount !== 'number' || !Number.isSafeInteger(raw.supplementRoundCount)) return null;
  if (typeof raw.skippedForcedCount !== 'number' || !Number.isSafeInteger(raw.skippedForcedCount)) return null;
  if (typeof raw.paperVersion !== 'string') return null;
  const items: MidExamAppendItemPayload[] = Array.isArray(raw.items)
    ? raw.items.map(parseAppendItemPayload).filter((entry): entry is MidExamAppendItemPayload => entry !== null)
    : raw.pids.map((pid) => ({ pid }));
  const problems = Array.isArray(raw.problems)
    ? raw.problems.map(parseBatchProblemSummary).filter((entry): entry is MidExamAppendBatchProblemSummary => entry !== null)
    : undefined;
  return {
    batchId: raw.batchId,
    order: raw.order,
    addedAt: raw.addedAt,
    pids: raw.pids.slice(),
    items,
    ...(problems !== undefined ? { problems } : {}),
    completedAt: raw.completedAt,
    affectedRoundCount: raw.affectedRoundCount,
    supplementRoundCount: raw.supplementRoundCount,
    skippedForcedCount: raw.skippedForcedCount,
    paperVersion: raw.paperVersion,
  };
}

/** Narrow optional midExamAppend metadata from bootstrap.page.data without using any. */
export function parseMidExamAppendContext(rawBootstrapData: unknown): MidExamAppendContextMeta | null {
  if (!isRecord(rawBootstrapData) || !isRecord(rawBootstrapData.midExamAppend)) return null;
  const raw = rawBootstrapData.midExamAppend;
  if (typeof raw.linkedToExamEvent !== 'boolean' || typeof raw.eligible !== 'boolean') return null;
  const startedRoundCount = typeof raw.startedRoundCount === 'number' && Number.isSafeInteger(raw.startedRoundCount)
    ? raw.startedRoundCount : 0;
  const revision = typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) ? raw.revision : null;
  const blockedReason = typeof raw.blockedReason === 'string' && raw.blockedReason.trim() ? raw.blockedReason : null;
  const batches = Array.isArray(raw.batches)
    ? raw.batches.map(parseBatchSummary).filter((entry): entry is MidExamAppendBatchSummary => entry !== null)
    : [];
  const pendingBatch = raw.pendingBatch ? parseBatchSummary(raw.pendingBatch) : null;
  return {
    linkedToExamEvent: raw.linkedToExamEvent,
    startedRoundCount,
    revision,
    eligible: raw.eligible,
    blockedReason,
    batches,
    pendingBatch,
  };
}

function parsePreviewData(raw: unknown): MidExamAppendPreviewData {
  if (!isRecord(raw) || raw.eligible !== true || typeof raw.fingerprint !== 'string' || !raw.fingerprint) {
    throw new Error('服务器返回的追加影响预览无效。');
  }
  if (!Array.isArray(raw.items)) throw new Error('服务器返回的追加题目预览无效。');
  const items = raw.items.map((entry) => {
    if (!isRecord(entry)) throw new Error('服务器返回的追加题目项无效。');
    const pid = readSafeInt(entry.pid, 'items.pid');
    const kind = parseProblemKind(entry.kind);
    if (typeof entry.rawMax !== 'number' || !Number.isFinite(entry.rawMax)) throw new Error('服务器返回的题目原满分无效。');
    if (typeof entry.points !== 'number' || !Number.isFinite(entry.points)) throw new Error('服务器返回的题目分值无效。');
    return { pid, kind, rawMax: entry.rawMax, points: entry.points };
  });
  if (!Array.isArray(raw.maxScoreChanges) || !raw.maxScoreChanges.every((item) => typeof item === 'string')) {
    throw new Error('服务器返回的满分变动无效。');
  }
  return {
    eligible: true,
    revision: readSafeInt(raw.revision, 'revision'),
    fingerprint: raw.fingerprint,
    items,
    addedPoints: readOptionalFiniteNumber(raw.addedPoints, 'addedPoints'),
    answeringCount: readSafeInt(raw.answeringCount, 'answeringCount'),
    closedSupplementableCount: readSafeInt(raw.closedSupplementableCount, 'closedSupplementableCount'),
    forcedSkippedCount: readSafeInt(raw.forcedSkippedCount, 'forcedSkippedCount'),
    lockedSkippedCount: readSafeInt(raw.lockedSkippedCount, 'lockedSkippedCount'),
    totalExistingParticipants: readSafeInt(raw.totalExistingParticipants, 'totalExistingParticipants'),
    maxScoreChanges: raw.maxScoreChanges.slice(),
    newPaperMaxBefore: readOptionalFiniteNumber(raw.newPaperMaxBefore, 'newPaperMaxBefore'),
    newPaperMaxAfter: readOptionalFiniteNumber(raw.newPaperMaxAfter, 'newPaperMaxAfter'),
    passScore: readOptionalFiniteNumber(raw.passScore, 'passScore'),
  };
}

export async function previewMidExamAppendRequest(args: {
  type: TeachType;
  id: string;
  expectedRevision: number;
  items: readonly MidExamAppendItemPayload[];
}): Promise<MidExamAppendPreviewData> {
  const path = `/teach/${encodeURIComponent(args.type)}/${encodeURIComponent(args.id)}/mid-exam-append/preview`;
  const result = await postJson(
    path,
    { expectedRevision: args.expectedRevision, items: args.items.slice() },
    '考中追加预检失败',
  );
  if (result.ok !== true) throw new Error('服务器返回的追加预检状态无效。');
  return parsePreviewData(result.preview);
}

export async function applyMidExamAppendRequest(args: {
  type: TeachType;
  id: string;
  batchId: string;
  expectedRevision: number;
  items: readonly MidExamAppendItemPayload[];
  confirmFingerprint?: string;
}): Promise<MidExamAppendApplyResponse> {
  const path = `/teach/${encodeURIComponent(args.type)}/${encodeURIComponent(args.id)}/mid-exam-append`;
  const body: Record<string, unknown> = {
    batchId: args.batchId,
    expectedRevision: args.expectedRevision,
    items: args.items.slice(),
    ...(args.confirmFingerprint ? { confirmFingerprint: args.confirmFingerprint } : {}),
  };
  const result = await postJson(path, body, '考中追加失败');
  if (result.ok === false) {
    return { ok: false, confirmation: parsePreviewData(result.confirmation) };
  }
  if (result.ok !== true) throw new Error('服务器返回的追加结果无效。');
  const batch = parseBatchSummary(result.batch);
  if (!batch) throw new Error('服务器返回的追加批次信息无效。');
  return {
    ok: true,
    idempotentReplay: result.idempotentReplay === true,
    resumed: result.resumed === true,
    revision: readSafeInt(result.revision, 'revision'),
    batch,
  };
}
