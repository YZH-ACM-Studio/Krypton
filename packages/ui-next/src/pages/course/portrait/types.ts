import {
  isPortraitArchetypeId,
  isPortraitAwardId,
  isPortraitKPreference,
  isPortraitObjectIdHex,
  PORTRAIT_FEATURE_KEYS,
  type CoursePortraitEmptyReason,
  type CoursePortraitMode,
  type CoursePortraitRosterSource,
  type FeatureVector7,
  type PortraitArchetypeId,
  type PortraitArchetypeOverride,
  type PortraitAwardView,
  type PortraitCandidateSource,
  type PortraitClusterView,
  type PortraitKPreference,
  type PortraitSignatureDimension,
  type PortraitSourceItem,
  type PortraitSourcePurpose,
  type PortraitStudentRawMetrics,
  type SerializedCoursePortraitConfig,
  type SerializedCoursePortraitSummary,
  type SpeedBurstFact,
  type StudentPortraitClusterView,
  type StudentPortraitResponse,
  type StudentPortraitScatterPoint,
  type StudentPortraitSelfView,
  type TeacherPortraitResponse,
  type TeacherPortraitStudentRow,
} from '@hydrooj/common';
import type { BadgeTone } from '@/components/ui/badge';

export type {
  CoursePortraitEmptyReason,
  CoursePortraitMode,
  CoursePortraitRosterSource,
  FeatureVector7,
  PortraitArchetypeId,
  PortraitArchetypeOverride,
  PortraitAwardView,
  PortraitCandidateSource,
  PortraitClusterView,
  PortraitKPreference,
  PortraitSignatureDimension,
  PortraitSourceItem,
  PortraitSourcePurpose,
  PortraitStudentRawMetrics,
  SerializedCoursePortraitConfig,
  SerializedCoursePortraitSummary,
  SpeedBurstFact,
  StudentPortraitClusterView,
  StudentPortraitResponse,
  StudentPortraitScatterPoint,
  StudentPortraitSelfView,
  TeacherPortraitResponse,
  TeacherPortraitStudentRow,
};

export const ARCHETYPE_BADGE_TONES: Readonly<Record<PortraitArchetypeId, BadgeTone>> = {
  steady_pioneer: 'brand',
  deadline_sprinter: 'orange',
  midnight_debugger: 'violet',
  grit_climber: 'success',
  one_shot_ace: 'info',
  challenge_hunter: 'warning',
  rising_star: 'success',
  steady_explorer: 'neutral',
  warming_up: 'neutral',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(path: string): never {
  throw new TypeError(`portrait_payload_invalid:${path}`);
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') invalid(path);
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') invalid(path);
  return value;
}

function readFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path);
  return value;
}

function readSafeInt(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(path);
  return value;
}

function readTuple2(value: unknown, path: string): [number, number] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length !== 2) invalid(path);
  return [readFiniteNumber(value[0], `${path}[0]`), readFiniteNumber(value[1], `${path}[1]`)];
}

function readFeatureKey(value: unknown, path: string): keyof FeatureVector7 {
  if (typeof value !== 'string' || !(PORTRAIT_FEATURE_KEYS as readonly string[]).includes(value)) {
    invalid(path);
  }
  return value as keyof FeatureVector7;
}

export function readFeatureVector7(value: unknown, path: string): FeatureVector7 {
  if (!isRecord(value)) invalid(path);
  return {
    responsiveness: readFiniteNumber(value.responsiveness, `${path}.responsiveness`),
    deadlineRush: readFiniteNumber(value.deadlineRush, `${path}.deadlineRush`),
    nightOwl: readFiniteNumber(value.nightOwl, `${path}.nightOwl`),
    completionScore: readFiniteNumber(value.completionScore, `${path}.completionScore`),
    grit: readFiniteNumber(value.grit, `${path}.grit`),
    extension: readFiniteNumber(value.extension, `${path}.extension`),
    growthTrend: readFiniteNumber(value.growthTrend, `${path}.growthTrend`),
  };
}

function readRawMetrics(value: unknown, path: string): PortraitStudentRawMetrics {
  if (!isRecord(value)) invalid(path);
  return {
    closedRequiredCount: readSafeInt(value.closedRequiredCount, `${path}.closedRequiredCount`),
    participatedRequiredCount: readSafeInt(value.participatedRequiredCount, `${path}.participatedRequiredCount`),
    avgScoreRatio: readFiniteNumber(value.avgScoreRatio, `${path}.avgScoreRatio`),
    firstTryAcRate: readFiniteNumber(value.firstTryAcRate, `${path}.firstTryAcRate`),
    recoveryAcRate: readFiniteNumber(value.recoveryAcRate, `${path}.recoveryAcRate`),
    avgAttemptsPerProblem: readFiniteNumber(value.avgAttemptsPerProblem, `${path}.avgAttemptsPerProblem`),
    deadlineRushRatio: readFiniteNumber(value.deadlineRushRatio, `${path}.deadlineRushRatio`),
    nightSubmitRatio: readFiniteNumber(value.nightSubmitRatio, `${path}.nightSubmitRatio`),
    optionalParticipatedCount: readSafeInt(value.optionalParticipatedCount, `${path}.optionalParticipatedCount`),
    practiceAcCount: readSafeInt(value.practiceAcCount, `${path}.practiceAcCount`),
    totalSubmits: readSafeInt(value.totalSubmits, `${path}.totalSubmits`),
  };
}

function readSpeedBurst(value: unknown, path: string): SpeedBurstFact | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) invalid(path);
  return {
    hitSetCount: readSafeInt(value.hitSetCount, `${path}.hitSetCount`),
    maxOneShotInWindow: readSafeInt(value.maxOneShotInWindow, `${path}.maxOneShotInWindow`),
    fastestSpanSec: readSafeInt(value.fastestSpanSec, `${path}.fastestSpanSec`),
    sampleChars: readSafeInt(value.sampleChars, `${path}.sampleChars`),
  };
}

function readAward(value: unknown, path: string): PortraitAwardView {
  if (!isRecord(value)) invalid(path);
  if (!isPortraitAwardId(value.id)) invalid(`${path}.id`);
  return {
    id: value.id,
    title: readString(value.title, `${path}.title`),
    detail: readString(value.detail, `${path}.detail`),
    metricValue: readFiniteNumber(value.metricValue, `${path}.metricValue`),
  };
}

function readSignatureDim(value: unknown, path: string): PortraitSignatureDimension {
  if (!isRecord(value)) invalid(path);
  return {
    key: readFeatureKey(value.key, `${path}.key`),
    zScore: readFiniteNumber(value.zScore, `${path}.zScore`),
  };
}

function readClusterView(value: unknown, path: string): PortraitClusterView {
  if (!isRecord(value)) invalid(path);
  if (!isPortraitArchetypeId(value.archetypeId)) invalid(`${path}.archetypeId`);
  if (!Array.isArray(value.signatureDimensions)) invalid(`${path}.signatureDimensions`);
  return {
    clusterId: readString(value.clusterId, `${path}.clusterId`),
    archetypeId: value.archetypeId,
    name: readString(value.name, `${path}.name`),
    tagline: readString(value.tagline, `${path}.tagline`),
    isLowActivity: readBoolean(value.isLowActivity, `${path}.isLowActivity`),
    count: readSafeInt(value.count, `${path}.count`),
    ratio: readFiniteNumber(value.ratio, `${path}.ratio`),
    centroid: readFeatureVector7(value.centroid, `${path}.centroid`),
    centroid2d: readTuple2(value.centroid2d, `${path}.centroid2d`),
    signatureDimensions: value.signatureDimensions.map((item, idx) => readSignatureDim(item, `${path}.signatureDimensions[${idx}]`)),
  };
}

function readStudentClusterView(value: unknown, path: string): StudentPortraitClusterView {
  if (!isRecord(value)) invalid(path);
  if (!isPortraitArchetypeId(value.archetypeId)) invalid(`${path}.archetypeId`);
  return {
    clusterId: readString(value.clusterId, `${path}.clusterId`),
    archetypeId: value.archetypeId,
    name: readString(value.name, `${path}.name`),
    tagline: readString(value.tagline, `${path}.tagline`),
    isLowActivity: readBoolean(value.isLowActivity, `${path}.isLowActivity`),
    count: readSafeInt(value.count, `${path}.count`),
    ratio: readFiniteNumber(value.ratio, `${path}.ratio`),
    centroid2d: readTuple2(value.centroid2d, `${path}.centroid2d`),
  };
}

function readMode(value: unknown, path: string): CoursePortraitMode {
  if (value === 'clustered' || value === 'individual_only' || value === 'empty') return value;
  invalid(path);
}

function readEmptyReason(value: unknown, path: string): CoursePortraitEmptyReason | undefined {
  if (value === undefined) return undefined;
  if (value === 'no_sources' || value === 'no_students' || value === 'no_submissions') return value;
  invalid(path);
}

function readRosterSource(value: unknown, path: string): CoursePortraitRosterSource {
  if (value === 'course_groups' || value === 'source_participants') return value;
  invalid(path);
}

function readPurpose(value: unknown, path: string): PortraitSourcePurpose {
  if (value === 'homework' || value === 'exam' || value === 'contest') return value;
  invalid(path);
}

function readSourceItem(value: unknown, path: string): PortraitSourceItem {
  if (!isRecord(value)) invalid(path);
  const tid = readString(value.tid, `${path}.tid`).toLowerCase();
  if (!isPortraitObjectIdHex(tid)) invalid(`${path}.tid`);
  return {
    tid,
    optional: readBoolean(value.optional, `${path}.optional`),
  };
}

function readOverrides(value: unknown, path: string): Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) invalid(path);
  const out: Partial<Record<PortraitArchetypeId, PortraitArchetypeOverride>> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isPortraitArchetypeId(key)) invalid(`${path}.${key}`);
    if (item === undefined || item === null) continue;
    if (!isRecord(item)) invalid(`${path}.${key}`);
    const entry: PortraitArchetypeOverride = {};
    if (item.name !== undefined) entry.name = readString(item.name, `${path}.${key}.name`);
    if (item.tagline !== undefined) entry.tagline = readString(item.tagline, `${path}.${key}.tagline`);
    out[key] = entry;
  }
  return out;
}

function readConfig(value: unknown, path: string): SerializedCoursePortraitConfig {
  if (!isRecord(value)) invalid(path);
  if (!Array.isArray(value.sources)) invalid(`${path}.sources`);
  if (!isPortraitKPreference(value.requestedK)) invalid(`${path}.requestedK`);
  return {
    sources: value.sources.map((item, idx) => readSourceItem(item, `${path}.sources[${idx}]`)),
    requestedK: value.requestedK,
    published: readBoolean(value.published, `${path}.published`),
    showSpeedBurstAward: readBoolean(value.showSpeedBurstAward, `${path}.showSpeedBurstAward`),
    archetypeOverrides: readOverrides(value.archetypeOverrides, `${path}.archetypeOverrides`),
    revision: readSafeInt(value.revision, `${path}.revision`),
    updatedAt: value.updatedAt === null || value.updatedAt === undefined ? null : readString(value.updatedAt, `${path}.updatedAt`),
  };
}

function readResultSummary(value: unknown, path: string): SerializedCoursePortraitSummary {
  if (!isRecord(value)) invalid(path);
  if (value.schemaVersion !== 1) invalid(`${path}.schemaVersion`);
  if (!Array.isArray(value.invalidSourceTids)) invalid(`${path}.invalidSourceTids`);
  if (!Array.isArray(value.clusters)) invalid(`${path}.clusters`);
  const emptyReason = readEmptyReason(value.emptyReason, `${path}.emptyReason`);
  return {
    schemaVersion: 1,
    computedAt: readString(value.computedAt, `${path}.computedAt`),
    configRevision: readSafeInt(value.configRevision, `${path}.configRevision`),
    mode: readMode(value.mode, `${path}.mode`),
    ...(emptyReason ? { emptyReason } : {}),
    rosterSource: readRosterSource(value.rosterSource, `${path}.rosterSource`),
    totalStudents: readSafeInt(value.totalStudents, `${path}.totalStudents`),
    activeStudents: readSafeInt(value.activeStudents, `${path}.activeStudents`),
    lowActivityStudents: readSafeInt(value.lowActivityStudents, `${path}.lowActivityStudents`),
    closedSourceCount: readSafeInt(value.closedSourceCount, `${path}.closedSourceCount`),
    ongoingSourceCount: readSafeInt(value.ongoingSourceCount, `${path}.ongoingSourceCount`),
    invalidSourceTids: value.invalidSourceTids.map((id, idx) => readString(id, `${path}.invalidSourceTids[${idx}]`)),
    selectedK: readSafeInt(value.selectedK, `${path}.selectedK`),
    silhouette: value.silhouette === null || value.silhouette === undefined ? null : readFiniteNumber(value.silhouette, `${path}.silhouette`),
    pcaExplainedVariance: readTuple2(value.pcaExplainedVariance, `${path}.pcaExplainedVariance`),
    classMeans: readFeatureVector7(value.classMeans, `${path}.classMeans`),
    clusters: value.clusters.map((c, idx) => readClusterView(c, `${path}.clusters[${idx}]`)),
    narratorId: readString(value.narratorId, `${path}.narratorId`),
  };
}

function readTeacherStudentRow(value: unknown, path: string): TeacherPortraitStudentRow {
  if (!isRecord(value)) invalid(path);
  if (!isPortraitArchetypeId(value.archetypeId)) invalid(`${path}.archetypeId`);
  if (!Array.isArray(value.highlights)) invalid(`${path}.highlights`);
  if (!Array.isArray(value.awards)) invalid(`${path}.awards`);
  return {
    uid: readSafeInt(value.uid, `${path}.uid`),
    studentId: readString(value.studentId, `${path}.studentId`),
    realName: readString(value.realName, `${path}.realName`),
    uname: readString(value.uname, `${path}.uname`),
    clusterId: readString(value.clusterId, `${path}.clusterId`),
    archetypeId: value.archetypeId,
    lowActivity: readBoolean(value.lowActivity, `${path}.lowActivity`),
    point2d: readTuple2(value.point2d, `${path}.point2d`),
    features: readFeatureVector7(value.features, `${path}.features`),
    rawMetrics: readRawMetrics(value.rawMetrics, `${path}.rawMetrics`),
    speedBurst: readSpeedBurst(value.speedBurst, `${path}.speedBurst`),
    highlights: value.highlights.map((h, idx) => readString(h, `${path}.highlights[${idx}]`)),
    awards: value.awards.map((a, idx) => readAward(a, `${path}.awards[${idx}]`)),
  };
}

function readCandidateSource(value: unknown, path: string): PortraitCandidateSource {
  if (!isRecord(value)) invalid(path);
  const tid = readString(value.tid, `${path}.tid`).toLowerCase();
  if (!isPortraitObjectIdHex(tid)) invalid(`${path}.tid`);
  return {
    tid,
    title: readString(value.title, `${path}.title`),
    purpose: readPurpose(value.purpose, `${path}.purpose`),
    beginAt: readString(value.beginAt, `${path}.beginAt`),
    endAt: readString(value.endAt, `${path}.endAt`),
    closed: readBoolean(value.closed, `${path}.closed`),
    problemCount: readSafeInt(value.problemCount, `${path}.problemCount`),
    inCourseDag: readBoolean(value.inCourseDag, `${path}.inCourseDag`),
    hasSubmissions: readBoolean(value.hasSubmissions, `${path}.hasSubmissions`),
  };
}

export function parseTeacherPortraitResponse(raw: unknown): TeacherPortraitResponse {
  if (!isRecord(raw) || raw.role !== 'teacher') invalid('role');
  if (!Array.isArray(raw.students)) invalid('students');
  if (!Array.isArray(raw.candidateSources)) invalid('candidateSources');
  return {
    role: 'teacher',
    courseId: readString(raw.courseId, 'courseId'),
    courseTitle: readString(raw.courseTitle, 'courseTitle'),
    persisted: readBoolean(raw.persisted, 'persisted'),
    config: readConfig(raw.config, 'config'),
    result: readResultSummary(raw.result, 'result'),
    students: raw.students.map((s, idx) => readTeacherStudentRow(s, `students[${idx}]`)),
    candidateSources: raw.candidateSources.map((c, idx) => readCandidateSource(c, `candidateSources[${idx}]`)),
  };
}

function readScatterPoint(value: unknown, path: string): StudentPortraitScatterPoint {
  if (!isRecord(value)) invalid(path);
  return {
    x: readFiniteNumber(value.x, `${path}.x`),
    y: readFiniteNumber(value.y, `${path}.y`),
    clusterId: readString(value.clusterId, `${path}.clusterId`),
  };
}

function readStudentSelfView(value: unknown, path: string): StudentPortraitSelfView | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) invalid(path);
  if (!isPortraitArchetypeId(value.archetypeId)) invalid(`${path}.archetypeId`);
  if (!Array.isArray(value.highlights)) invalid(`${path}.highlights`);
  if (!Array.isArray(value.awards)) invalid(`${path}.awards`);
  return {
    clusterId: readString(value.clusterId, `${path}.clusterId`),
    archetypeId: value.archetypeId,
    lowActivity: readBoolean(value.lowActivity, `${path}.lowActivity`),
    features: readFeatureVector7(value.features, `${path}.features`),
    rawMetrics: readRawMetrics(value.rawMetrics, `${path}.rawMetrics`),
    highlights: value.highlights.map((h, idx) => readString(h, `${path}.highlights[${idx}]`)),
    awards: value.awards.map((a, idx) => readAward(a, `${path}.awards[${idx}]`)),
  };
}

export function parseStudentPortraitResponse(raw: unknown): StudentPortraitResponse {
  if (!isRecord(raw) || raw.role !== 'student') invalid('role');
  if (!Array.isArray(raw.clusters)) invalid('clusters');
  if (!Array.isArray(raw.scatter)) invalid('scatter');
  const myPointIndex = raw.myPointIndex === null || raw.myPointIndex === undefined
    ? null
    : readSafeInt(raw.myPointIndex, 'myPointIndex');
  return {
    role: 'student',
    courseId: readString(raw.courseId, 'courseId'),
    courseTitle: readString(raw.courseTitle, 'courseTitle'),
    computedAt: readString(raw.computedAt, 'computedAt'),
    mode: readMode(raw.mode, 'mode'),
    totalStudents: readSafeInt(raw.totalStudents, 'totalStudents'),
    activeStudents: readSafeInt(raw.activeStudents, 'activeStudents'),
    sourceCount: readSafeInt(raw.sourceCount, 'sourceCount'),
    closedSourceCount: readSafeInt(raw.closedSourceCount, 'closedSourceCount'),
    ongoingSourceCount: readSafeInt(raw.ongoingSourceCount, 'ongoingSourceCount'),
    pcaExplainedVariance: readTuple2(raw.pcaExplainedVariance, 'pcaExplainedVariance'),
    clusters: raw.clusters.map((c, idx) => readStudentClusterView(c, `clusters[${idx}]`)),
    classMeans: readFeatureVector7(raw.classMeans, 'classMeans'),
    scatter: raw.scatter.map((p, idx) => readScatterPoint(p, `scatter[${idx}]`)),
    myPointIndex,
    me: readStudentSelfView(raw.me, 'me'),
  };
}
