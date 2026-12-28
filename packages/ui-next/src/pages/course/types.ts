import { isRecord } from '@hydrooj/common';
import { groupRefPlainLabel, type GroupRefOption } from '@/components/teach/group-ref-picker';
import type { CourseNodeVisibility } from '../mindmap/types';

export type CourseExamGate = 'percent' | 'chapter' | 'all';

export interface CourseExamBinding {
  contestId?: string;
  gate?: CourseExamGate;
  percent?: number;
  chapterId?: number;
}

export interface CourseExamContestPreview {
  docId: string;
  title: string;
  endAt?: string;
  beginAt?: string;
  startAt?: string;
  paperFinalizedAt?: string;
  duration?: number;
  attend?: boolean;
  complete?: boolean;
  missing?: boolean;
  examPassScore?: number;
  examAttemptLimit?: number;
  examAttemptsUsed?: number;
  examScore?: number;
  examJudging?: boolean;
  examPassed?: boolean;
  canRetake?: boolean;
  formalRoundEntry?: FormalCourseRoundEntry;
}

export interface FormalCourseRoundEntry {
  canEnter: boolean;
  closesAt: string | null;
  nextStartUntil: string | null;
  windowClosed: boolean;
}

export interface CourseRecord {
  _id?: string | number;
  docId?: string | number;
  owner?: number;
  maintainer?: number[];
  title?: string;
  term?: string;
  description?: string;
  content?: string;
  courseGroupIds?: Array<string | number>;
  courseHidden?: boolean;
  courseExam?: CourseExamBinding;
  courseVideoDueAt?: string | Date | null;
  dag?: unknown[];
  enroll?: boolean;
  pid?: string | number;
  rule?: string;
  uname?: string;
  /** Course editor parser still copies this. The mindmap tab submits knowledgeCourseNodeId. */
  mindmapId?: string | number;
  knowledgeCourseNodeId?: string | number;
}

export function courseAssignsUserGroups(course: Pick<CourseRecord, 'courseGroupIds'>): boolean {
  return (course.courseGroupIds || []).length > 0;
}

export interface GroupRefView {
  _id: string;
  name: string | null;
  schoolName: string | null;
  state: 'active' | 'archived' | 'deleted';
  kind: 'own' | 'school' | 'other-teacher' | 'unknown';
  attachable: boolean;
  origin?: 'local' | 'classsignin';
}

export function toGroupRefOption(group: GroupRefView): GroupRefOption {
  return {
    id: group._id,
    name: group.name,
    schoolName: group.schoolName,
    state: group.state,
    kind: group.kind,
    attachable: group.attachable,
    ...(group.origin !== undefined ? { origin: group.origin } : {}),
  };
}

/** Server fields only. This does not decide whether the actor may attach the group. */
export function courseGroupOptionLabel(group: GroupRefView, attached: boolean): string {
  return groupRefPlainLabel(toGroupRefOption(group), { attached });
}

/** `groupOptions` ∪ `attachedGroups`, one row per `_id`. The attached view wins on a collision. */
export function mergeCourseGroupOptions(groupOptions: readonly GroupRefView[], attachedGroups: readonly GroupRefView[]): GroupRefView[] {
  const attachedById = new Map(attachedGroups.map((group) => [group._id, group]));
  const seen = new Set<string>();
  const merged: GroupRefView[] = [];
  for (const group of groupOptions) {
    if (seen.has(group._id)) continue;
    seen.add(group._id);
    merged.push(attachedById.get(group._id) ?? group);
  }
  for (const group of attachedGroups) {
    if (seen.has(group._id)) continue;
    seen.add(group._id);
    merged.push(group);
  }
  return merged;
}

/** Accept a hex string or Mongo extended-JSON `{ $oid }`. */
export function readCourseExamDocumentId(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (isRecord(value) && typeof value.$oid === 'string' && value.$oid.trim()) return value.$oid.trim();
  throw new TypeError('缺少有效 id');
}

export function readCourseExam(value: unknown): CourseExamBinding | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError('courseExam must be an object');
  const contestId = readCourseExamDocumentId(value.contestId);
  const gate = value.gate;
  if (gate !== 'percent' && gate !== 'chapter' && gate !== 'all') {
    throw new TypeError('courseExam.gate is invalid');
  }
  if (gate === 'percent') {
    const percent = value.percent;
    if (typeof percent !== 'number' || !Number.isInteger(percent) || percent < 1 || percent > 100) {
      throw new TypeError('courseExam.percent is invalid');
    }
    return { contestId, gate, percent };
  }
  if (gate === 'chapter') {
    const chapterId = value.chapterId;
    if (typeof chapterId !== 'number' || !Number.isSafeInteger(chapterId)) {
      throw new TypeError('courseExam.chapterId is invalid');
    }
    return { contestId, gate, chapterId };
  }
  return { contestId, gate };
}

export function readCourseExamContest(value: unknown): CourseExamContestPreview | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError('courseExamContest must be an object');
  const docId = readCourseExamDocumentId(value.docId ?? value._id);
  const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim() : '结业考试';
  const endAt = typeof value.endAt === 'string' && value.endAt.trim() ? value.endAt.trim() : undefined;
  const beginAt = typeof value.beginAt === 'string' && value.beginAt.trim() ? value.beginAt.trim() : undefined;
  const startAt = typeof value.startAt === 'string' && value.startAt.trim() ? value.startAt.trim() : undefined;
  const paperFinalizedAt = typeof value.paperFinalizedAt === 'string' && value.paperFinalizedAt.trim() ? value.paperFinalizedAt.trim() : undefined;
  if (value.duration !== undefined && typeof value.duration !== 'number') {
    throw new TypeError('courseExamContest.duration is invalid');
  }
  const duration = typeof value.duration === 'number' && value.duration > 0 ? value.duration : undefined;
  const attend = value.attend === true;
  const complete = value.complete === true;
  const missing = value.missing === true;
  const examPassScore = readOptionalExamInt(value.examPassScore, 'examPassScore', 1);
  const examAttemptLimit = readOptionalExamInt(value.examAttemptLimit, 'examAttemptLimit', 1);
  const examAttemptsUsed = readOptionalExamInt(value.examAttemptsUsed, 'examAttemptsUsed', 0);
  const examScore = readOptionalExamScore(value.examScore);
  const examJudging = value.examJudging === true;
  const examPassed = value.examPassed === true;
  const canRetake = value.canRetake === true;
  const formalRoundEntry = readFormalRoundEntry(value.formalRoundEntry);
  return {
    docId,
    title,
    ...(endAt ? { endAt } : {}),
    ...(beginAt ? { beginAt } : {}),
    ...(startAt ? { startAt } : {}),
    ...(paperFinalizedAt ? { paperFinalizedAt } : {}),
    ...(duration ? { duration } : {}),
    ...(attend ? { attend: true } : {}),
    ...(complete ? { complete: true } : {}),
    ...(missing ? { missing: true } : {}),
    ...(examPassScore !== undefined ? { examPassScore } : {}),
    ...(examAttemptLimit !== undefined ? { examAttemptLimit } : {}),
    ...(examAttemptsUsed !== undefined ? { examAttemptsUsed } : {}),
    ...(examScore !== undefined ? { examScore } : {}),
    ...(examJudging ? { examJudging: true } : {}),
    ...(examPassed ? { examPassed: true } : {}),
    ...(canRetake ? { canRetake: true } : {}),
    ...(formalRoundEntry ? { formalRoundEntry } : {}),
  };
}

function readFormalRoundEntry(value: unknown): FormalCourseRoundEntry | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || typeof value.canEnter !== 'boolean' || typeof value.windowClosed !== 'boolean') {
    throw new TypeError('courseExamContest.formalRoundEntry is invalid');
  }
  const { closesAt, nextStartUntil } = value;
  if ((closesAt !== null && (typeof closesAt !== 'string' || !Number.isFinite(Date.parse(closesAt))))
    || (nextStartUntil !== null && (typeof nextStartUntil !== 'string' || !Number.isFinite(Date.parse(nextStartUntil))))) {
    throw new TypeError('courseExamContest.formalRoundEntry clock is invalid');
  }
  return { canEnter: value.canEnter, windowClosed: value.windowClosed, closesAt, nextStartUntil };
}

function readOptionalExamInt(value: unknown, field: string, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isSafeInteger(value) || value < min) {
    throw new TypeError(`courseExamContest.${field} is invalid`);
  }
  return value;
}

function readOptionalExamScore(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('courseExamContest.examScore is invalid');
  }
  return value;
}

export interface CourseFile {
  name: string;
  size?: number;
}

export interface CourseStudentVideo {
  id: string;
  title: string;
  durationMs: number;
  contentRevision: number;
  playUrl: string;
  lastPosition: number;
  coverageRatio: number;
  completed: boolean;
  completedAt: string | null;
}

export interface CourseAuthorVideo {
  id: string;
  title: string;
  filename: string;
  ext: 'mp4' | 'webm';
  size: number;
  durationMs: number;
  confirmed: boolean;
  contentRevision: number;
}

export interface CourseSection {
  _id: number;
  title: string;
  content: string;
  pids: number[];
  videos?: CourseStudentVideo[];
  completedPids: number[];
  progress: number;
  doneCount: number;
  totalCount: number;
}

export interface CourseChapter {
  _id: number;
  title: string;
  content: string;
  pids: number[];
  /** Unsectioned chapter problems plus live-referenced set members. */
  loosePids: number[];
  videos?: CourseStudentVideo[];
  sections: CourseSection[];
  /**
   * Chapter problems the viewer has finished, from the same scoped source
   * that produced `doneCount`. Under a published integrity policy this is
   * the contextual completion set, never global `ProblemStatus`.
   */
  completedPids: number[];
  tids: string[];
  files?: CourseFile[];
  problemSetId?: string;
  stageIds?: number[];
  progress: number;
  doneCount: number;
  totalCount: number;
}

export interface SectionDraft {
  _id: number;
  title: string;
  content: string;
  pids: string[];
  videos: CourseAuthorVideo[];
  sourceMindmapNodeId?: string;
  sourceMindmapBody?: string;
}

export interface ChapterDraft {
  _id: number;
  title: string;
  content: string;
  pids: string[];
  videos: CourseAuthorVideo[];
  files?: CourseFile[];
  sections: SectionDraft[];
  tids: string;
  problemSetId?: string;
  stageIds?: string;
  sourceMindmapNodeId?: string;
  sourceMindmapBody?: string;
}

export interface CourseMindmapProblem {
  domainId: string;
  docId: number;
  pid: string;
  title: string;
  nodeIds: string[];
  chapters: Array<{ id: number; title: string }>;
}

/** Course-node subtree node from courseMindmapForView. First-layer parentId is null. */
export interface CourseMindmapNode {
  id: string;
  parentId: string | null;
  title: string;
  order: number;
  description?: string;
}

export interface CourseMindmapCourseNode {
  id: string;
  title: string;
  visibility: CourseNodeVisibility;
}

/** Student course mindmap. No map config; the course node is the subtree root. */
export interface CourseMindmapData {
  courseNode: CourseMindmapCourseNode;
  nodes: CourseMindmapNode[];
  problems: CourseMindmapProblem[];
  usedNodeIds: string[];
}

function readMindmapText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`);
  return value;
}

function readMindmapNodeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} must be a node id`);
  return value;
}

function readCourseMindmapCourseNode(value: unknown): CourseMindmapCourseNode {
  if (!isRecord(value)) throw new TypeError('courseNode must be an object');
  const visibility = value.visibility;
  if (visibility !== 'public' && visibility !== 'hidden' && visibility !== 'private') throw new TypeError('courseNode.visibility is invalid');
  const title = readMindmapText(value.title, 'courseNode.title');
  if (title.trim() === '') throw new TypeError('courseNode.title must be a string');
  return {
    id: readMindmapNodeId(value.id, 'courseNode.id'),
    title,
    visibility,
  };
}

function readCourseMindmapNode(value: unknown, index: number): CourseMindmapNode {
  if (!isRecord(value)) throw new TypeError(`nodes[${index}] must be an object`);
  const field = `nodes[${index}]`;
  let parentId: string | null;
  if (value.parentId === null) parentId = null;
  else parentId = readMindmapNodeId(value.parentId, `${field}.parentId`);
  const title = readMindmapText(value.title, `${field}.title`);
  const order = value.order;
  if (typeof order !== 'number' || !Number.isFinite(order)) throw new TypeError(`${field}.order is invalid`);
  let description: string | undefined;
  if (Object.hasOwn(value, 'description') && value.description !== undefined) {
    description = readMindmapText(value.description, `${field}.description`);
  }
  return {
    id: readMindmapNodeId(value.id, `${field}.id`),
    parentId,
    title,
    order,
    ...(description !== undefined ? { description } : {}),
  };
}

function readCourseMindmapProblem(value: unknown, index: number): CourseMindmapProblem {
  if (!isRecord(value)) throw new TypeError(`problems[${index}] must be an object`);
  const field = `problems[${index}]`;
  const docId = value.docId;
  if (typeof docId !== 'number' || !Number.isSafeInteger(docId)) throw new TypeError(`${field}.docId is invalid`);
  if (!Array.isArray(value.nodeIds)) throw new TypeError(`${field}.nodeIds must be an array`);
  const nodeIds = value.nodeIds.map((id, nodeIndex) => readMindmapNodeId(id, `${field}.nodeIds[${nodeIndex}]`));
  if (!Array.isArray(value.chapters)) throw new TypeError(`${field}.chapters must be an array`);
  const chapters = value.chapters.map((chapter, chapterIndex) => {
    if (!isRecord(chapter)) throw new TypeError(`${field}.chapters[${chapterIndex}] must be an object`);
    const id = chapter.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new TypeError(`${field}.chapters[${chapterIndex}].id is invalid`);
    return { id, title: readMindmapText(chapter.title, `${field}.chapters[${chapterIndex}].title`) };
  });
  return {
    domainId: readMindmapText(value.domainId, `${field}.domainId`),
    docId,
    pid: readMindmapText(value.pid, `${field}.pid`),
    title: readMindmapText(value.title, `${field}.title`),
    nodeIds,
    chapters,
  };
}

/** Fail closed on the student mindmap payload from courseMindmapForView. */
export function readCourseMindmapData(value: unknown): CourseMindmapData {
  if (!isRecord(value)) throw new TypeError('课程导图数据无效');
  const courseNode = readCourseMindmapCourseNode(value.courseNode);
  if (!Array.isArray(value.nodes)) throw new TypeError('nodes must be an array');
  const nodes = value.nodes.map((node, index) => readCourseMindmapNode(node, index));
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) throw new TypeError('课程导图节点 id 重复');
  if (nodes.some((node) => node.id === courseNode.id)) throw new TypeError('课程导图包含课程节点自身');
  if (!Array.isArray(value.problems)) throw new TypeError('problems must be an array');
  const problems = value.problems.map((problem, index) => readCourseMindmapProblem(problem, index));
  if (!Array.isArray(value.usedNodeIds)) throw new TypeError('usedNodeIds must be an array');
  const usedNodeIds = value.usedNodeIds.map((id, index) => readMindmapNodeId(id, `usedNodeIds[${index}]`));
  return { courseNode, nodes, problems, usedNodeIds };
}
