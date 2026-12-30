/**
 * DTO types, bootstrap narrowing, and API helpers for problem reference solutions
 * and author self-check (`/p/:pid/self-check`).
 */

import { isRecord } from '@hydrooj/common';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import type { SampleCase } from '@/lib/samples';

export const SELF_CHECK_POLL_INTERVAL_MS = 1500;

export type SelfCheckOverallStatus = 'not_run' | 'running' | 'passed' | 'failed' | 'stale' | 'incomplete';
export type SelfCheckCheckerMode = 'default' | 'strict' | 'custom';
export type SelfCheckTestdataState = 'missing' | 'skipped' | 'running' | 'passed' | 'failed';
export type SelfCheckSamplesState = 'no_samples' | 'skipped' | 'running' | 'passed' | 'failed' | 'manual_review';
export type SelfCheckSolutionSource = 'reference_solution' | 'structured_template';
export type SelfCheckScope = 'all' | 'testdata' | 'samples';

export interface ProblemSelfCheckSummaryView {
  status: SelfCheckOverallStatus;
  staleReasons: string[];
  lastRunAt?: string;
  lastRunBy?: number;
  lastRunByName?: string;
  hasReferenceSolution: boolean;
  hasTestdata: boolean;
  sampleCount: number;
  checkerMode: SelfCheckCheckerMode;
  testdataState?: SelfCheckTestdataState;
  samplesState?: SelfCheckSamplesState;
}

export interface ProblemSelfCheckLangOption {
  id: string;
  display: string;
}

export interface ProblemSelfCheckReferenceSolution {
  lang: string;
  code: string;
  updatedAt?: string;
  updatedBy?: number;
  updatedByName?: string;
}

export interface ProblemSelfCheckTemplateRegion {
  id: string;
  title?: string;
  description?: string;
  prompt?: string;
  startLine: number;
  endLine: number;
  code: string;
}

export interface ProblemSelfCheckStructuredTemplate {
  lang: string;
  regions: ProblemSelfCheckTemplateRegion[];
}

export interface ProblemSelfCheckTestdataCodeFile {
  name: string;
  size: number;
}

export interface ProblemSelfCheckTestdataCase {
  id?: number;
  subtaskId?: number;
  status: number;
  score?: number;
  timeMs?: number;
  memoryKb?: number;
  message?: string;
}

export interface ProblemSelfCheckTestdataDetail {
  state: SelfCheckTestdataState;
  rid?: string;
  status?: number;
  score?: number;
  passedCount?: number;
  totalCount?: number;
  compilerTexts?: string[];
  cases?: ProblemSelfCheckTestdataCase[];
  message?: string;
}

export interface ProblemSelfCheckSampleItem {
  id: number;
  input: string;
  expectedOutput: string;
  actualOutput?: string;
  stderr?: string;
  status?: number;
  timeMs?: number;
  memoryKb?: number;
  passed?: boolean;
  manualReview?: boolean;
}

export interface ProblemSelfCheckSamplesDetail {
  state: SelfCheckSamplesState;
  rid?: string;
  status?: number;
  message?: string;
  compilerTexts?: string[];
  items: ProblemSelfCheckSampleItem[];
}

export interface ProblemSelfCheckDetailView {
  testdata: ProblemSelfCheckTestdataDetail;
  samples: ProblemSelfCheckSamplesDetail;
}

export interface ProblemSelfCheckPayload {
  supported: boolean;
  unsupportedReason?: string;
  problemKind: string;
  solutionSource: SelfCheckSolutionSource;
  langOptions: ProblemSelfCheckLangOption[];
  referenceSolution: ProblemSelfCheckReferenceSolution | null;
  structuredTemplate: ProblemSelfCheckStructuredTemplate | null;
  testdataCodeFiles: ProblemSelfCheckTestdataCodeFile[];
  currentSamples: SampleCase[];
  hasTestdata: boolean;
  testdataCount: number;
  checkerMode: SelfCheckCheckerMode;
  checkerType: string;
  summary: ProblemSelfCheckSummaryView;
  detail: ProblemSelfCheckDetailView;
}

export interface ProblemSelfCheckCapabilities {
  canEditContent: boolean;
  canEditTags: boolean;
  canEditMetadataTags: boolean;
  canEditDraftMetadata: boolean;
  canViewData: boolean;
  canEditData: boolean;
  canSubmitProblem: boolean;
  canManageCollaborators: boolean;
  canManageContributions: boolean;
  canPublish: boolean;
  canViewSelfCheck: boolean;
  canEditReferenceSolution: boolean;
  canRunSelfCheck: boolean;
}

export interface ProblemSelfCheckPageDocument {
  docId?: string | number;
  pid?: string | number;
  title?: string;
  problemKind?: string;
  authoringMode?: string;
  managedAuthoring?: {
    metadataStatus?: string;
    workingTitle?: string;
  };
}

export interface ProblemSelfCheckPageBootstrap {
  pdoc: ProblemSelfCheckPageDocument;
  capabilities: ProblemSelfCheckCapabilities;
  selfCheck: ProblemSelfCheckPayload;
}

export interface ProblemSelfCheckStatusResponse {
  ok: true;
  summary: ProblemSelfCheckSummaryView;
  detail: ProblemSelfCheckDetailView;
  hasTestdata: boolean;
  testdataCount: number;
  currentSamples: SampleCase[];
  checkerMode: SelfCheckCheckerMode;
  checkerType: string;
}

export interface LoadFromTestdataResult {
  filename: string;
  code: string;
  suggestedLang?: string;
}

export interface SaveReferenceSolutionResult {
  referenceSolution: ProblemSelfCheckReferenceSolution | null;
  summary?: ProblemSelfCheckSummaryView;
  detail?: ProblemSelfCheckDetailView;
}

export interface RunSelfCheckResult {
  summary: ProblemSelfCheckSummaryView;
  detail: ProblemSelfCheckDetailView;
  referenceSolution?: ProblemSelfCheckReferenceSolution | null;
  hasTestdata?: boolean;
  testdataCount?: number;
  currentSamples?: SampleCase[];
  checkerMode?: SelfCheckCheckerMode;
  checkerType?: string;
}

const OVERALL_STATUSES = new Set<SelfCheckOverallStatus>(['not_run', 'running', 'passed', 'failed', 'stale', 'incomplete']);
const CHECKER_MODES = new Set<SelfCheckCheckerMode>(['default', 'strict', 'custom']);
const TESTDATA_STATES = new Set<SelfCheckTestdataState>(['missing', 'skipped', 'running', 'passed', 'failed']);
const SAMPLES_STATES = new Set<SelfCheckSamplesState>(['no_samples', 'skipped', 'running', 'passed', 'failed', 'manual_review']);

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function asIdString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (isRecord(value) && typeof value.$oid === 'string' && value.$oid.trim()) return value.$oid;
  return undefined;
}

function asCheckerMode(value: unknown): SelfCheckCheckerMode {
  return typeof value === 'string' && CHECKER_MODES.has(value as SelfCheckCheckerMode) ? (value as SelfCheckCheckerMode) : 'default';
}

function asTestdataState(value: unknown): SelfCheckTestdataState | undefined {
  return typeof value === 'string' && TESTDATA_STATES.has(value as SelfCheckTestdataState) ? (value as SelfCheckTestdataState) : undefined;
}

function asSamplesState(value: unknown): SelfCheckSamplesState | undefined {
  return typeof value === 'string' && SAMPLES_STATES.has(value as SelfCheckSamplesState) ? (value as SelfCheckSamplesState) : undefined;
}

function unwrapEnvelope(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.page) && isRecord(payload.page.data) && !('ok' in payload) && !('summary' in payload)) {
    return payload.page.data;
  }
  return payload;
}

export function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError';
}

export function isSelfCheckRunning(summary: ProblemSelfCheckSummaryView | null | undefined): boolean {
  return summary?.status === 'running';
}

export function parseSelfCheckSummary(raw: unknown): ProblemSelfCheckSummaryView | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.status !== 'string' || !OVERALL_STATUSES.has(raw.status as SelfCheckOverallStatus)) {
    return null;
  }
  const testdataState = asTestdataState(raw.testdataState);
  const samplesState = asSamplesState(raw.samplesState);
  const lastRunAt = asNonEmptyString(raw.lastRunAt);
  const lastRunBy = asFiniteNumber(raw.lastRunBy);
  const lastRunByName = asNonEmptyString(raw.lastRunByName);
  return {
    status: raw.status as SelfCheckOverallStatus,
    staleReasons: asStringArray(raw.staleReasons),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastRunBy !== undefined ? { lastRunBy } : {}),
    ...(lastRunByName !== undefined ? { lastRunByName } : {}),
    hasReferenceSolution: raw.hasReferenceSolution === true,
    hasTestdata: raw.hasTestdata === true,
    sampleCount: asFiniteNumber(raw.sampleCount) ?? 0,
    checkerMode: asCheckerMode(raw.checkerMode),
    ...(testdataState !== undefined ? { testdataState } : {}),
    ...(samplesState !== undefined ? { samplesState } : {}),
  };
}

export function parseSelfCheckSummaryMap(raw: unknown): Record<string, ProblemSelfCheckSummaryView> {
  if (!isRecord(raw)) return {};
  const result: Record<string, ProblemSelfCheckSummaryView> = {};
  for (const [docId, value] of Object.entries(raw)) {
    const parsed = parseSelfCheckSummary(value);
    if (parsed) result[docId] = parsed;
  }
  return result;
}

function parseSamples(raw: unknown): SampleCase[] {
  if (!Array.isArray(raw)) return [];
  const items: SampleCase[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) continue;
    items.push({
      id: asFiniteNumber(item.id) ?? index + 1,
      input: asString(item.input) ?? '',
      output: asString(item.output) ?? '',
    });
  }
  return items;
}

function parseReferenceSolution(raw: unknown): ProblemSelfCheckReferenceSolution | null {
  if (!isRecord(raw)) return null;
  const lang = asString(raw.lang) ?? '';
  const code = asString(raw.code) ?? '';
  const updatedAt = asNonEmptyString(raw.updatedAt);
  const updatedBy = asFiniteNumber(raw.updatedBy);
  const updatedByName = asNonEmptyString(raw.updatedByName);
  return {
    lang,
    code,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(updatedBy !== undefined ? { updatedBy } : {}),
    ...(updatedByName !== undefined ? { updatedByName } : {}),
  };
}

function parseStructuredTemplate(raw: unknown): ProblemSelfCheckStructuredTemplate | null {
  if (!isRecord(raw)) return null;
  const regions: ProblemSelfCheckTemplateRegion[] = [];
  if (Array.isArray(raw.regions)) {
    for (let index = 0; index < raw.regions.length; index += 1) {
      const region = raw.regions[index];
      if (!isRecord(region)) continue;
      const title = asNonEmptyString(region.title);
      const description = asNonEmptyString(region.description);
      const prompt = asNonEmptyString(region.prompt);
      regions.push({
        id: asString(region.id) ?? `region-${index + 1}`,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        startLine: asFiniteNumber(region.startLine) ?? 0,
        endLine: asFiniteNumber(region.endLine) ?? 0,
        code: asString(region.code) ?? '',
      });
    }
  }
  return {
    lang: asString(raw.lang) ?? '',
    regions,
  };
}

function parseLangOptions(raw: unknown): ProblemSelfCheckLangOption[] {
  if (!Array.isArray(raw)) return [];
  const options: ProblemSelfCheckLangOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = asNonEmptyString(item.id);
    if (!id) continue;
    options.push({
      id,
      display: asNonEmptyString(item.display) ?? id,
    });
  }
  return options;
}

function parseTestdataCodeFiles(raw: unknown): ProblemSelfCheckTestdataCodeFile[] {
  if (!Array.isArray(raw)) return [];
  const files: ProblemSelfCheckTestdataCodeFile[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = asNonEmptyString(item.name);
    if (!name) continue;
    files.push({
      name,
      size: asFiniteNumber(item.size) ?? 0,
    });
  }
  return files;
}

function parseTestdataCases(raw: unknown): ProblemSelfCheckTestdataCase[] {
  if (!Array.isArray(raw)) return [];
  const cases: ProblemSelfCheckTestdataCase[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const status = asFiniteNumber(item.status);
    if (status === undefined) continue;
    const id = asFiniteNumber(item.id);
    const subtaskId = asFiniteNumber(item.subtaskId);
    const score = asFiniteNumber(item.score);
    const timeMs = asFiniteNumber(item.timeMs) ?? asFiniteNumber(item.time);
    const memoryKb = asFiniteNumber(item.memoryKb) ?? asFiniteNumber(item.memory);
    const message = asString(item.message);
    cases.push({
      ...(id !== undefined ? { id } : {}),
      ...(subtaskId !== undefined ? { subtaskId } : {}),
      status,
      ...(score !== undefined ? { score } : {}),
      ...(timeMs !== undefined ? { timeMs } : {}),
      ...(memoryKb !== undefined ? { memoryKb } : {}),
      ...(message !== undefined ? { message } : {}),
    });
  }
  return cases;
}

function parseSampleItems(raw: unknown): ProblemSelfCheckSampleItem[] {
  if (!Array.isArray(raw)) return [];
  const items: ProblemSelfCheckSampleItem[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isRecord(item)) continue;
    const actualOutput = asString(item.actualOutput);
    const stderr = asString(item.stderr);
    const status = asFiniteNumber(item.status);
    const timeMs = asFiniteNumber(item.timeMs) ?? asFiniteNumber(item.time);
    const memoryKb = asFiniteNumber(item.memoryKb) ?? asFiniteNumber(item.memory);
    items.push({
      id: asFiniteNumber(item.id) ?? index + 1,
      input: asString(item.input) ?? '',
      expectedOutput: asString(item.expectedOutput) ?? '',
      ...(actualOutput !== undefined ? { actualOutput } : {}),
      ...(stderr !== undefined ? { stderr } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(timeMs !== undefined ? { timeMs } : {}),
      ...(memoryKb !== undefined ? { memoryKb } : {}),
      ...(typeof item.passed === 'boolean' ? { passed: item.passed } : {}),
      ...(typeof item.manualReview === 'boolean' ? { manualReview: item.manualReview } : {}),
    });
  }
  return items;
}

export function parseSelfCheckDetail(raw: unknown): ProblemSelfCheckDetailView {
  const rec = isRecord(raw) ? raw : {};
  const td = isRecord(rec.testdata) ? rec.testdata : {};
  const sp = isRecord(rec.samples) ? rec.samples : {};

  const tdRid = asIdString(td.rid);
  const tdStatus = asFiniteNumber(td.status);
  const tdScore = asFiniteNumber(td.score);
  const tdPassed = asFiniteNumber(td.passedCount);
  const tdTotal = asFiniteNumber(td.totalCount);
  const tdCompilerTexts = Array.isArray(td.compilerTexts) ? asStringArray(td.compilerTexts) : undefined;
  const tdCases = Array.isArray(td.cases) ? parseTestdataCases(td.cases) : undefined;
  const tdMessage = asString(td.message);

  const spRid = asIdString(sp.rid);
  const spStatus = asFiniteNumber(sp.status);
  const spMessage = asString(sp.message);
  const spCompilerTexts = Array.isArray(sp.compilerTexts) ? asStringArray(sp.compilerTexts) : undefined;

  return {
    testdata: {
      state: asTestdataState(td.state) ?? 'skipped',
      ...(tdRid !== undefined ? { rid: tdRid } : {}),
      ...(tdStatus !== undefined ? { status: tdStatus } : {}),
      ...(tdScore !== undefined ? { score: tdScore } : {}),
      ...(tdPassed !== undefined ? { passedCount: tdPassed } : {}),
      ...(tdTotal !== undefined ? { totalCount: tdTotal } : {}),
      ...(tdCompilerTexts !== undefined ? { compilerTexts: tdCompilerTexts } : {}),
      ...(tdCases !== undefined ? { cases: tdCases } : {}),
      ...(tdMessage !== undefined ? { message: tdMessage } : {}),
    },
    samples: {
      state: asSamplesState(sp.state) ?? 'skipped',
      ...(spRid !== undefined ? { rid: spRid } : {}),
      ...(spStatus !== undefined ? { status: spStatus } : {}),
      ...(spMessage !== undefined ? { message: spMessage } : {}),
      ...(spCompilerTexts !== undefined ? { compilerTexts: spCompilerTexts } : {}),
      items: parseSampleItems(sp.items),
    },
  };
}

function defaultSummary(): ProblemSelfCheckSummaryView {
  return {
    status: 'not_run',
    staleReasons: [],
    hasReferenceSolution: false,
    hasTestdata: false,
    sampleCount: 0,
    checkerMode: 'default',
  };
}

export function parseSelfCheckCapabilities(raw: unknown): ProblemSelfCheckCapabilities {
  const rec = isRecord(raw) ? raw : {};
  return {
    canEditContent: rec.canEditContent === true,
    canEditTags: rec.canEditTags === true,
    canEditMetadataTags: rec.canEditMetadataTags === true,
    canEditDraftMetadata: rec.canEditDraftMetadata === true,
    canViewData: rec.canViewData === true,
    canEditData: rec.canEditData === true,
    canSubmitProblem: rec.canSubmitProblem === true,
    canManageCollaborators: rec.canManageCollaborators === true,
    canManageContributions: rec.canManageContributions === true,
    canPublish: rec.canPublish === true,
    canViewSelfCheck: rec.canViewSelfCheck === true,
    canEditReferenceSolution: rec.canEditReferenceSolution === true,
    canRunSelfCheck: rec.canRunSelfCheck === true,
  };
}

function parsePageDocument(raw: unknown): ProblemSelfCheckPageDocument {
  if (!isRecord(raw)) return {};
  const managed = isRecord(raw.managedAuthoring) ? raw.managedAuthoring : null;
  return {
    ...(typeof raw.docId === 'string' || typeof raw.docId === 'number' ? { docId: raw.docId } : {}),
    ...(typeof raw.pid === 'string' || typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.problemKind === 'string' ? { problemKind: raw.problemKind } : {}),
    ...(typeof raw.authoringMode === 'string' ? { authoringMode: raw.authoringMode } : {}),
    ...(managed
      ? {
          managedAuthoring: {
            ...(typeof managed.metadataStatus === 'string' ? { metadataStatus: managed.metadataStatus } : {}),
            ...(typeof managed.workingTitle === 'string' ? { workingTitle: managed.workingTitle } : {}),
          },
        }
      : {}),
  };
}

export function parseSelfCheckPageData(raw: unknown): ProblemSelfCheckPageBootstrap {
  const rec = isRecord(raw) ? raw : {};
  const sc = isRecord(rec.selfCheck) ? rec.selfCheck : {};
  const unsupportedReason = asNonEmptyString(sc.unsupportedReason);
  const solutionSource: SelfCheckSolutionSource =
    sc.solutionSource === 'structured_template' ? 'structured_template' : 'reference_solution';
  const summary = parseSelfCheckSummary(sc.summary) ?? defaultSummary();
  const detail = parseSelfCheckDetail(sc.detail);
  const currentSamples = parseSamples(sc.currentSamples);
  return {
    pdoc: parsePageDocument(rec.pdoc),
    capabilities: parseSelfCheckCapabilities(rec.problemAuthoringCapabilities),
    selfCheck: {
      supported: sc.supported === true,
      ...(unsupportedReason !== undefined ? { unsupportedReason } : {}),
      problemKind: asString(sc.problemKind) ?? '',
      solutionSource,
      langOptions: parseLangOptions(sc.langOptions),
      referenceSolution: parseReferenceSolution(sc.referenceSolution),
      structuredTemplate: parseStructuredTemplate(sc.structuredTemplate),
      testdataCodeFiles: parseTestdataCodeFiles(sc.testdataCodeFiles),
      currentSamples,
      hasTestdata: sc.hasTestdata === true,
      testdataCount: asFiniteNumber(sc.testdataCount) ?? 0,
      checkerMode: asCheckerMode(sc.checkerMode),
      checkerType: asString(sc.checkerType) ?? 'default',
      summary,
      detail,
    },
  };
}

const AUTH_REDIRECT_PATH = /^(?:\/d\/[^/]+)?\/(?:login|domain\/join)(?:\/|$)/;

function isAuthRedirectUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    return AUTH_REDIRECT_PATH.test(pathname);
  } catch {
    return false;
  }
}

async function readSelfCheckOkBody(response: Response, fallback: string): Promise<Record<string, unknown>> {
  if (!response.ok) {
    throw new Error(await readHydroResponseError(response, fallback));
  }
  if (response.redirected || (response.url && isAuthRedirectUrl(response.url))) {
    throw new Error('登录状态已失效，请重新登录后重试');
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error(fallback);
  }
  const body = unwrapEnvelope(raw);
  if (!body) {
    throw new Error(fallback);
  }
  if (typeof body.url === 'string' && isAuthRedirectUrl(body.url)) {
    throw new Error('登录状态已失效，请重新登录后重试');
  }
  if (body.ok !== true) {
    throw new Error(fallback);
  }
  return body;
}

export async function fetchSelfCheckStatus(
  selfCheckUrl: string,
  signal?: AbortSignal,
): Promise<ProblemSelfCheckStatusResponse> {
  const response = await fetchHydroResponse(
    `${selfCheckUrl}/status`,
    {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal,
    },
    '自测记录加载失败',
  );
  const body = await readSelfCheckOkBody(response, '自测记录加载失败');
  const summary = parseSelfCheckSummary(body.summary);
  if (!summary) {
    throw new Error('自测记录加载失败');
  }
  return {
    ok: true,
    summary,
    detail: parseSelfCheckDetail(body.detail),
    hasTestdata: body.hasTestdata === true,
    testdataCount: asFiniteNumber(body.testdataCount) ?? 0,
    currentSamples: parseSamples(body.currentSamples),
    checkerMode: asCheckerMode(body.checkerMode),
    checkerType: asString(body.checkerType) ?? 'default',
  };
}

export async function saveReferenceSolution(
  selfCheckUrl: string,
  input: { lang: string; code: string },
): Promise<SaveReferenceSolutionResult> {
  const response = await fetchHydroResponse(
    selfCheckUrl,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        operation: 'save_reference_solution',
        lang: input.lang,
        code: input.code,
      }),
    },
    '保存失败',
  );
  const body = await readSelfCheckOkBody(response, '保存失败');
  const summary = parseSelfCheckSummary(body.summary) ?? undefined;
  const detail = isRecord(body.detail) ? parseSelfCheckDetail(body.detail) : undefined;
  const referenceSolution =
    'referenceSolution' in body
      ? parseReferenceSolution(body.referenceSolution)
      : input.code.trim().length > 0
        ? { lang: input.lang, code: input.code }
        : null;
  return {
    referenceSolution,
    ...(summary ? { summary } : {}),
    ...(detail ? { detail } : {}),
  };
}

export async function loadReferenceSolutionFromTestdata(
  selfCheckUrl: string,
  filename: string,
): Promise<LoadFromTestdataResult> {
  const response = await fetchHydroResponse(
    selfCheckUrl,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        operation: 'load_from_testdata',
        filename,
      }),
    },
    '测试数据文件加载失败',
  );
  const body = await readSelfCheckOkBody(response, '测试数据文件加载失败');
  if (typeof body.code !== 'string') {
    throw new TypeError('测试数据文件加载失败');
  }
  const suggestedLang = asNonEmptyString(body.suggestedLang) ?? asNonEmptyString(body.lang);
  return {
    filename: asNonEmptyString(body.filename) ?? filename,
    code: body.code,
    ...(suggestedLang !== undefined ? { suggestedLang } : {}),
  };
}

export async function runSelfCheck(
  selfCheckUrl: string,
  input: { scope: SelfCheckScope; lang?: string; code?: string },
): Promise<RunSelfCheckResult> {
  const payload: Record<string, string> = {
    operation: 'run_self_check',
    scope: input.scope,
  };
  if (input.lang !== undefined) payload.lang = input.lang;
  if (input.code !== undefined) payload.code = input.code;

  const response = await fetchHydroResponse(
    selfCheckUrl,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    },
    '自测提交失败',
  );
  const body = await readSelfCheckOkBody(response, '自测提交失败');
  const summary = parseSelfCheckSummary(body.summary);
  if (!summary) {
    throw new Error('自测提交失败');
  }
  const hasRefKey = 'referenceSolution' in body;
  const hasSamples = Array.isArray(body.currentSamples);
  const testdataCount = asFiniteNumber(body.testdataCount);
  const checkerType = asString(body.checkerType);
  return {
    summary,
    detail: parseSelfCheckDetail(body.detail),
    ...(hasRefKey ? { referenceSolution: parseReferenceSolution(body.referenceSolution) } : {}),
    ...(typeof body.hasTestdata === 'boolean' ? { hasTestdata: body.hasTestdata } : {}),
    ...(testdataCount !== undefined ? { testdataCount } : {}),
    ...(hasSamples ? { currentSamples: parseSamples(body.currentSamples) } : {}),
    ...('checkerMode' in body ? { checkerMode: asCheckerMode(body.checkerMode) } : {}),
    ...(checkerType !== undefined ? { checkerType } : {}),
  };
}
