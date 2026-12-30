// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  contestFormBody,
  DEFAULT_PENALTY_RULES,
  homeworkFormBody,
  legacyEditPath,
  parseContestSnapshot,
  parseHomeworkSnapshot,
  parsePracticeSnapshot,
  practiceFormBody,
  type ContestFormState,
  type ContestVigilFields,
  type HomeworkFormState,
} from '@/pages/teach/legacy-forms';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const BEGIN_ISO = '2026-10-16T06:30:00.000Z';
const CONTEST_ID = '64b7c3a2e4b0f96d1a2c3d4e';
const PLANNED_BATCH_ID = '64b7c3a2e4b0f96d1a2c3d4f';
const FINAL_BATCH_ID = '64b7c3a2e4b0f96d1a2c3d40';
const COURSE_ID = '64b7c3a2e4b0f96d1a2c3d41';

const EXAM_FIELD_NAMES = ['examShowVerdict', 'examPassScore', 'examAttemptLimit', 'examPaperQuotas', 'examScores'] as const;

const VIGIL: ContestVigilFields = {
  vigilEnabled: false,
  entryMode: 'open',
  approvalMode: 'strict',
  lockdownMode: false,
  networkLockdownMode: false,
  networkLockdownFailurePolicy: 'off',
  networkWhitelistHosts: '',
  networkWhitelistIps: '',
  networkWhitelistPorts: '',
  pauseOnDisconnect: false,
  screenshotIntervalMs: 60000,
  clientLoginBlockBeforeMinutes: 60,
  clientLoginBlockAfterMinutes: 30,
  liveEnabled: true,
  recordEnabled: false,
  cameraEnabled: true,
  screenshotJitterMs: 30000,
  vigilProcessWhitelist: '',
};

function sourceText(relativePath: string): string {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

function postUpdateParamNames(source: string, className: string): string[] {
  const classAt = source.indexOf(`class ${className}`);
  expect(classAt, className).toBeGreaterThanOrEqual(0);
  const postAt = source.indexOf('async postUpdate(', classAt);
  expect(postAt, `${className}.postUpdate`).toBeGreaterThan(classAt);
  const beforeUpdate = source.slice(classAt, postAt);
  const decorators = beforeUpdate.slice(beforeUpdate.lastIndexOf('\n    }') + 6);
  const names = [...decorators.matchAll(/@param\('([A-Za-z]+)'/g)].flatMap((match) => {
    const name = match[1];
    return name ? [name] : [];
  });
  expect(names.length, className).toBeGreaterThan(0);
  return [...new Set(names)];
}

function requiredParam(body: URLSearchParams, name: string): string {
  const value = body.get(name);
  expect(value, name).not.toBeNull();
  if (value === null) throw new Error(`${name} is missing`);
  return value;
}

function contestState(patch: Partial<ContestFormState> = {}): ContestFormState {
  return {
    rule: 'acm',
    title: '周赛',
    content: '说明',
    beginDate: '2026-10-16',
    beginTime: '14:00',
    windowHours: 3,
    personalHours: null,
    pids: [8, 9],
    scores: null,
    examPaperQuotas: null,
    rated: true,
    code: '',
    autoHide: false,
    assign: ['class-a', 'class-b'],
    hidden: false,
    lockMinutes: null,
    maintainer: [3, 4],
    allowViewCode: true,
    allowPrint: false,
    keepScoreboardHidden: false,
    allowVirtual: null,
    allowPostContestPractice: null,
    allowPostContestView: null,
    allowPostContestSubmit: null,
    langs: [],
    participantScopeMode: 'groups',
    participantSchoolIds: [],
    participantGroupIds: ['g1', 'g2'],
    participationMode: 'individual',
    participationRevision: 4,
    teamModeClearConfirmation: '',
    plannedTeamBatchId: null,
    examShowVerdict: null,
    examPassScore: null,
    examAttemptLimit: null,
    ...patch,
    vigil: { ...VIGIL, ...patch.vigil },
  };
}

function examBodyState(): ContestFormState {
  return contestState({
    rule: 'exam',
    legacyPaperVersion: 'a'.repeat(64),
    rated: true,
    hidden: false,
    scores: { 8: 10, 9: 20 },
    examPaperQuotas: { single: 2 },
    examShowVerdict: true,
    examPassScore: null,
    examAttemptLimit: 1,
    allowVirtual: false,
    allowPostContestPractice: false,
    allowPostContestView: true,
    allowPostContestSubmit: false,
    plannedTeamBatchId: '',
    code: '',
    langs: [],
    vigil: {
      ...VIGIL,
      liveEnabled: false,
      cameraEnabled: false,
      networkWhitelistHosts: 'judge.example',
    },
  });
}

function homeworkState(patch: Partial<HomeworkFormState> = {}): HomeworkFormState {
  return {
    title: '一次函数作业',
    content: '请写出过程',
    beginDate: '2026-10-17',
    beginTime: '08:00',
    deadlineDate: '2026-10-24',
    deadlineTime: '23:59',
    extensionDays: 0,
    penaltyRules: [
      { hours: 1, coefficient: 0.9 },
      { hours: 3, coefficient: 0.8 },
    ],
    personalMinutes: 90,
    pids: [3, 4],
    scores: null,
    rated: true,
    maintainer: [7, 8],
    assign: ['class-a'],
    langs: ['cc.cc14o2'],
    participantScopeMode: 'groups',
    participantGroupIds: ['g1', 'g2'],
    fromCourse: null,
    homeworkShowObjectiveVerdict: true,
    hidden: false,
    ...patch,
  };
}

function localDateAndTime(iso: string): { date: string; time: string } {
  const date = new Date(iso);
  const pad = (value: number) => String(value).padStart(2, '0');
  return {
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
  };
}

function thrownMessage(run: () => unknown): string {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(TypeError);
  if (!(thrown instanceof Error)) return '';
  return thrown.message;
}

function editPayload(
  participationRevision: number,
  tdocPatch: Record<string, unknown> = {},
  inviteCode: unknown = 'abc123',
): Record<string, unknown> {
  return {
    page_name: 'contest_edit',
    inviteCode,
    rules: { exam: '考试', acm: 'ACM' },
    pdict: {},
    files: [],
    duration: 3,
    pids: '8,9',
    beginAt: BEGIN_ISO,
    participationRevision,
    teamModeClearConfirmation: 'clear-token',
    scopeSchools: [{ _id: 'school-1', name: '一中' }],
    scopeGroups: [
      { _id: 'group-open', name: '一班', schoolId: 'school-1' },
      { _id: 'group-old', name: '旧班', archivedAt: '2020-01-01T00:00:00.000Z' },
    ],
    canAutoHideProblems: true,
    activeTeamCount: 2,
    recordCount: 6,
    canManageTeamBatches: true,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [
      {
        batchId: '64b7c3a2e4b0f96d1a2c3d42',
        name: '第一批',
        status: 'open',
        teamCount: 2,
        memberCount: 5,
        closedAt: null,
      },
    ],
    tdoc: {
      _id: CONTEST_ID,
      title: '期末考试',
      content: '闭卷',
      rule: 'exam',
      beginAt: BEGIN_ISO,
      endAt: '2026-10-16T09:30:00.000Z',
      duration: 1.5,
      pids: [8, 9],
      score: { 8: 10, 9: 20 },
      rated: true,
      autoHide: false,
      assign: ['class-a'],
      hidden: true,
      maintainer: [3],
      allowViewCode: false,
      allowPrint: false,
      keepScoreboardHidden: false,
      allowVirtual: false,
      allowPostContestPractice: true,
      allowPostContestView: false,
      allowPostContestSubmit: true,
      langs: ['py.py3'],
      vigilEnabled: true,
      entryMode: 'client_required',
      approvalMode: 'auto',
      lockdownMode: true,
      networkLockdownMode: true,
      networkLockdownFailurePolicy: 'report_only',
      networkWhitelistHosts: ['judge.example', 'cdn.example'],
      networkWhitelistIps: ['10.0.0.8'],
      networkWhitelistPorts: ['443'],
      pauseOnDisconnect: true,
      screenshotIntervalMs: 15000,
      exclusive: true,
      clientLoginBlockBeforeMinutes: 20,
      clientLoginBlockAfterMinutes: 10,
      liveEnabled: false,
      recordEnabled: true,
      cameraEnabled: false,
      screenshotJitterMs: 5000,
      vigilProcessWhitelist: ['Code.exe', 'python.exe'],
      participantScopeMode: 'groups',
      participantSchoolIds: [],
      participantGroupIds: ['group-open'],
      participationMode: 'individual',
      examShowVerdict: false,
      examPassScore: 60,
      examAttemptLimit: 3,
      examPaperQuotas: { single: 2 },
      ...tdocPatch,
    },
  };
}

function createPayload(duration: number, canAutoHideProblems: boolean): Record<string, unknown> {
  return {
    page_name: 'contest_create',
    rules: { exam: '考试', acm: 'ACM', oi: 'OI' },
    pdict: {},
    files: [],
    duration,
    pids: '',
    beginAt: BEGIN_ISO,
    participationRevision: 0,
    teamModeClearConfirmation: '',
    scopeSchools: [],
    scopeGroups: [],
    canAutoHideProblems,
    activeTeamCount: 0,
    recordCount: 0,
    canManageTeamBatches: false,
    canUpdatePlannedTeamBatch: false,
    teamBatches: [],
  };
}

describe('contest form body', () => {
  it('round trips a legacy paper version without rewriting question overrides', () => {
    const legacyPaperVersion = 'a'.repeat(64);
    const exam = parseContestSnapshot({ ...editPayload(0), legacyPaperVersion });
    const homework = parseHomeworkSnapshot({
      page_name: 'homework_edit', legacyPaperVersion, extensionDays: 0, scopeGroups: [], penaltyRules: null,
      dateBeginText: '2026-10-16', timeBeginText: '08:00', datePenaltyText: '2026-10-18', timePenaltyText: '23:59',
      tdoc: { docId: CONTEST_ID, pids: [8] },
    });
    for (const body of [contestFormBody(exam.state), homeworkFormBody(homework.state)]) {
      expect(body.get('legacyPaperVersion')).toBe(legacyPaperVersion);
      expect(body.has('hintOverrides')).toBe(false);
    }
  });

  it('includes the edit version in both native forms', () => {
    for (const name of ['contest', 'homework']) {
      const html = sourceText(`packages/ui-default/templates/${name}_edit.html`);
      expect(html).toContain('name="legacyPaperVersion" value="{{ legacyPaperVersion }}"');
    }
  });

  it('posts every contest update field for an exam snapshot', () => {
    const state = examBodyState();
    const body = contestFormBody(state);
    const names = postUpdateParamNames(sourceText('packages/hydrooj/src/handler/contest.ts'), 'ContestEditHandler').filter(
      (name) => name !== 'tid' && name !== 'assign',
    );
    // Only the paper editor sends per-question overrides. Settings saves must preserve them.
    expect(names).toContain('hintOverrides');
    expect(names).toContain('plannedTeamBatchId');
    expect(names).toContain('examScores');
    for (const name of names) {
      expect(body.has(name), name).toBe(name !== 'hintOverrides' && name !== 'exclusive');
    }
    expect(body.has('exclusive')).toBe(false);
    expect(body.get('lockdownMode')).toBe('false');
    expect(body.get('networkLockdownMode')).toBe('false');
    expect(body.has('assign')).toBe(false);
    expect(body.get('operation')).toBe('update');
    expect(body.get('audienceOnly')).toBe('false');
    expect(body.get('rule')).toBe('exam');
    expect(body.get('beginAtDate')).toBe(state.beginDate);
    expect(body.get('beginAtTime')).toBe(state.beginTime);
    expect(body.get('duration')).toBe(String(state.windowHours));
    expect(body.get('lock')).toBe('');
    expect(body.get('contestDuration')).toBe('');
    expect(body.get('plannedTeamBatchId')).toBe('');
    expect(body.get('teamModeClearConfirmation')).toBe('');
    expect(body.get('code')).toBe('');
    expect(body.get('langs')).toBe('');
    expect(body.get('pids')).toBe('8,9');
    expect(body.getAll('pids')).toEqual(['8,9']);
    expect(body.get('maintainer')).toBe('3,4');
    expect(body.get('participantGroupIds')).toBe('g1,g2');
    expect(body.get('participantSchoolIds')).toBe('');
    expect(body.getAll('rated')).toEqual(['true']);
    expect(body.getAll('hidden')).toEqual(['false']);
    expect(body.get('networkWhitelistHosts')).toBe('judge.example');
    expect(JSON.parse(requiredParam(body, 'examScores'))).toEqual({ 8: 10, 9: 20 });
  });

  it('omits exam-only fields from an acm snapshot', () => {
    const body = contestFormBody(contestState());
    for (const name of EXAM_FIELD_NAMES) {
      expect(body.has(name), name).toBe(false);
    }
  });

  it('omits exam scores for acm even when scores are set', () => {
    const body = contestFormBody(contestState({ scores: { 8: 10, 9: 20 } }));
    expect(body.has('examScores')).toBe(false);
  });

  it('ignores legacy tdoc.exclusive and never serializes exclusive while keeping lockdownMode and networkLockdownMode', () => {
    const parsed = parseContestSnapshot(editPayload(4, {
      exclusive: true,
      lockdownMode: true,
      networkLockdownMode: true,
    }));
    expect('exclusive' in parsed.state.vigil).toBe(false);
    expect(parsed.state.vigil.lockdownMode).toBe(true);
    expect(parsed.state.vigil.networkLockdownMode).toBe(true);
    const body = contestFormBody(parsed.state);
    expect(body.has('exclusive')).toBe(false);
    expect(body.get('lockdownMode')).toBe('true');
    expect(body.get('networkLockdownMode')).toBe('true');

    const created = parseContestSnapshot(createPayload(2, true), 'acm');
    expect('exclusive' in created.state.vigil).toBe(false);
    expect(contestFormBody(created.state).has('exclusive')).toBe(false);
  });

  it('sends live and camera flags even when they are false', () => {
    const body = contestFormBody(examBodyState());
    expect(body.getAll('liveEnabled')).toEqual(['false']);
    expect(body.getAll('cameraEnabled')).toEqual(['false']);
  });

  it('omits a null allowVirtual and sends an explicit false', () => {
    const omitted = contestFormBody(contestState({ allowVirtual: null }));
    const sent = contestFormBody(contestState({ allowVirtual: false }));
    expect(omitted.has('allowVirtual')).toBe(false);
    expect(sent.get('allowVirtual')).toBe('false');
    const omittedPost = contestFormBody(contestState({ allowPostContestPractice: null }));
    const sentPost = contestFormBody(contestState({ allowPostContestPractice: false }));
    expect(omittedPost.has('allowPostContestPractice')).toBe(false);
    expect(sentPost.get('allowPostContestPractice')).toBe('false');
  });

  it('omits null post-contest view and submit switches', () => {
    const omitted = contestFormBody(contestState({
      allowPostContestView: null,
      allowPostContestSubmit: null,
    }));
    expect(omitted.has('allowPostContestView')).toBe(false);
    expect(omitted.has('allowPostContestSubmit')).toBe(false);
    const sent = contestFormBody(contestState({
      allowPostContestView: false,
      allowPostContestSubmit: false,
    }));
    expect(sent.get('allowPostContestView')).toBe('false');
    expect(sent.get('allowPostContestSubmit')).toBe('false');
  });

  it('encodes an exam attempt limit of one as empty and quotas as json', () => {
    const body = contestFormBody(examBodyState());
    expect(body.get('examAttemptLimit')).toBe('');
    expect(body.get('examPassScore')).toBe('');
    expect(body.get('examPaperQuotas')).toBe('{"single":2}');
    expect(body.get('examShowVerdict')).toBe('true');
  });

  it('clears a missing exam attempt limit and sends a higher limit', () => {
    const missing = contestFormBody({ ...examBodyState(), examAttemptLimit: null });
    const twice = contestFormBody({ ...examBodyState(), examAttemptLimit: 2 });
    expect(missing.get('examAttemptLimit')).toBe('');
    expect(twice.get('examAttemptLimit')).toBe('2');
  });

  it('sends an empty exam paper quota string when quotas are null', () => {
    const body = contestFormBody({ ...examBodyState(), examPaperQuotas: null });
    expect(body.has('examPaperQuotas')).toBe(true);
    expect(body.get('examPaperQuotas')).toBe('');
  });

  it('writes personal hours into contest duration without converting them again', () => {
    const body = contestFormBody(contestState({ personalHours: 2 }));
    expect(body.get('contestDuration')).toBe('2');
  });

  it('clears a planned batch for an individual contest and keeps one for a team', () => {
    const individual = contestFormBody(contestState({
      participationMode: 'individual',
      plannedTeamBatchId: PLANNED_BATCH_ID,
    }));
    expect(individual.get('plannedTeamBatchId')).toBe('');
    const individualUnset = contestFormBody(contestState({
      participationMode: 'individual',
      plannedTeamBatchId: null,
    }));
    expect(individualUnset.get('plannedTeamBatchId')).toBe('');
    const team = contestFormBody(contestState({
      participationMode: 'team',
      plannedTeamBatchId: PLANNED_BATCH_ID,
    }));
    expect(team.get('plannedTeamBatchId')).toBe(PLANNED_BATCH_ID);
    const teamUnset = contestFormBody(contestState({
      participationMode: 'team',
      plannedTeamBatchId: null,
    }));
    expect(teamUnset.has('plannedTeamBatchId')).toBe(false);
  });
});

describe('homework form body', () => {
  it('turns off penalty rules when extension days are zero and converts personal minutes', () => {
    const state = homeworkState();
    const body = homeworkFormBody(state);
    expect(body.get('penaltyRules')).toBe('{}');
    expect(body.get('contestDuration')).toBe('1.5');
    expect(body.get('operation')).toBe('update');
    expect(body.has('problemScores')).toBe(false);
    expect(body.has('fromCourse')).toBe(false);
    expect(body.has('chapter')).toBe(false);
    expect(body.get('hidden')).toBe('false');
  });

  it('writes penalty rules as yaml lines when late submission is allowed', () => {
    const body = homeworkFormBody(
      homeworkState({
        extensionDays: 2,
        personalMinutes: null,
        penaltyRules: [
          { hours: 1, coefficient: 0.9 },
          { hours: 12, coefficient: 0.75 },
        ],
      }),
    );
    expect(body.get('penaltyRules')).toBe('1: 0.9\n12: 0.75');
    expect(body.get('contestDuration')).toBe('');
  });

  it('posts problem scores json only when scores are present', () => {
    const body = homeworkFormBody(homeworkState({ scores: { 3: 5, 4: 8 }, personalMinutes: 90 }));
    expect(JSON.parse(requiredParam(body, 'problemScores'))).toEqual({ 3: 5, 4: 8 });
  });

  it('posts course chapter fields only for a course quiz', () => {
    const body = homeworkFormBody(homeworkState({ fromCourse: { courseId: COURSE_ID, chapterId: 2 } }));
    expect(body.get('fromCourse')).toBe(COURSE_ID);
    expect(body.get('chapter')).toBe('2');
  });

  it('posts the legacy homework update fields without configured end dates, course links, or null scores', () => {
    const state = homeworkState({ deadlineRevision: 0, deadlinePractice: false, legacyPaperVersion: 'a'.repeat(64) });
    const body = homeworkFormBody(state);
    expect(body.get('deadlinePractice')).toBe('false');
    expect(body.get('deadlineRevision')).toBe('0');
    const old = homeworkFormBody(homeworkState());
    expect(old.has('deadlineRevision')).toBe(false);
    expect(old.has('deadlinePractice')).toBe(false);
    const names = postUpdateParamNames(sourceText('packages/hydrooj/src/handler/homework.ts'), 'HomeworkEditHandler').filter(
      (name) => !['tid', 'fromCourse', 'chapter', 'endAtDate', 'endAtTime', 'assign'].includes(name) && (name !== 'problemScores' || state.scores !== null),
    );
    expect(names).toContain('penaltyRules');
    expect(names).toContain('participantGroupIds');
    expect(names).toContain('hintOverrides');
    for (const name of names) {
      expect(body.has(name), name).toBe(name !== 'hintOverrides');
    }
    expect(body.has('assign')).toBe(false);
    expect(body.get('beginAtDate')).toBe(state.beginDate);
    expect(body.get('beginAtTime')).toBe(state.beginTime);
    expect(body.get('penaltySinceDate')).toBe(state.deadlineDate);
    expect(body.get('penaltySinceTime')).toBe(state.deadlineTime);
    expect(body.get('extensionDays')).toBe('0');
    expect(body.get('title')).toBe(state.title);
    expect(body.get('content')).toBe(state.content);
    expect(body.get('pids')).toBe('3,4');
    expect(body.get('maintainer')).toBe('7,8');
    expect(body.get('langs')).toBe('cc.cc14o2');
    expect(body.get('participantScopeMode')).toBe('groups');
    expect(body.get('participantGroupIds')).toBe('g1,g2');
    expect(body.getAll('rated')).toEqual(['true']);
  });
});

describe('practice form body', () => {
  it('serializes stage ids and prerequisite ids into dag', () => {
    const body = practiceFormBody({
      title: '入门练习',
      content: '正文',
      description: '简介',
      pin: true,
      pinRank: 1,
      audiencePublic: false,
      audienceGroupIds: ['g1', 'g2'],
      stages: [
        { id: 1, title: '入门', requireIds: [], pids: [11, 12] },
        { id: 4, title: '进阶', requireIds: [1], pids: [13] },
      ],
    });
    const parsed: unknown = JSON.parse(requiredParam(body, 'dag'));
    expect(Array.isArray(parsed)).toBe(true);
    if (!Array.isArray(parsed)) return;
    expect(parsed[0]).toEqual({ _id: 1, title: '入门', requireNids: [], pids: [11, 12] });
    expect(parsed[1]).toEqual({ _id: 4, title: '进阶', requireNids: [1], pids: [13] });
    expect(body.get('pin')).toBe('1');
    expect(body.get('audiencePublic')).toBe('0');
    expect(body.get('audienceGroupIds')).toBe('g1,g2');
    expect(body.get('title')).toBe('入门练习');
    expect(body.get('description')).toBe('简介');
    expect(body.has('operation')).toBe(false);
  });

  it('keeps a sort rank above one until the pin switch is turned off', () => {
    const parsed = parsePracticeSnapshot({
      page_name: 'problem_set_edit',
      groups: [],
      audience: { public: true, groupIds: [] },
      dag: [{ _id: 1, title: '阶段', requireNids: [], pids: [11] }],
      tdoc: {
        _id: '64b7c3a2e4b0f96d1a2c3d4f',
        title: '题单',
        content: '',
        description: '',
        pin: 7,
      },
    });
    expect(parsed.state.pin).toBe(true);
    expect(parsed.state.pinRank).toBe(7);
    expect(practiceFormBody(parsed.state).get('pin')).toBe('7');
    expect(practiceFormBody({ ...parsed.state, pin: false }).get('pin')).toBe('0');
    expect(practiceFormBody({ ...parsed.state, pin: true, pinRank: 0 }).get('pin')).toBe('1');
  });

  it('rejects a pin that is not a whole rank', () => {
    const raw = {
      page_name: 'problem_set_edit',
      groups: [],
      dag: [{ _id: 1, title: '阶段', requireNids: [], pids: [11] }],
      tdoc: {
        _id: '64b7c3a2e4b0f96d1a2c3d4f',
        title: '题单',
        content: '',
        description: '',
        pin: 1.5,
      },
    };
    expect(() => parsePracticeSnapshot(raw)).toThrow(TypeError);
    expect(() => parsePracticeSnapshot({
      ...raw,
      tdoc: { ...raw.tdoc, pin: -3 },
    })).toThrow(TypeError);
  });

  it('starts a new practice on one stage with no problems', () => {
    const parsed = parsePracticeSnapshot({
      page_name: 'problem_set_create',
      groups: [],
    });
    expect(parsed.tid).toBeNull();
    expect(parsed.state.stages).toHaveLength(1);
    const stage = parsed.state.stages[0];
    if (!stage) throw new Error('create snapshot has no stage');
    expect(stage.id).toBe(1);
    expect(stage.requireIds).toEqual([]);
    expect(stage.pids).toEqual([]);
  });
});

describe('contest snapshot parser', () => {
  it('rejects an edit payload that omits participationRevision', () => {
    const raw = editPayload(4);
    const parsed = parseContestSnapshot(raw, 'acm');
    expect(parsed.tid).toBe(CONTEST_ID);
    expect(parsed.state.rule).toBe('exam');
    expect(parsed.state.participationRevision).toBe(4);
    expect(parsed.state.teamModeClearConfirmation).toBe('');
    expect(parsed.extras.teamModeClearToken).toBe('clear-token');
    expect(parsed.state.windowHours).toBe(3);
    expect(parsed.state.personalHours).toBe(1.5);
    const local = localDateAndTime(BEGIN_ISO);
    expect(parsed.state.beginDate).toBe(local.date);
    expect(parsed.state.beginTime).toBe(local.time);
    expect(parsed.state.vigil.liveEnabled).toBe(false);
    expect(parsed.state.vigil.cameraEnabled).toBe(false);
    expect(parsed.state.vigil.entryMode).toBe('client_required');
    expect(parsed.state.vigil.screenshotIntervalMs).toBe(15000);
    expect(parsed.state.vigil.networkWhitelistHosts.split(/[\s,;]+/).filter(Boolean)).toEqual(['judge.example', 'cdn.example']);
    expect(parsed.state.vigil.vigilProcessWhitelist.split(/[\s,;]+/).filter(Boolean)).toEqual(['Code.exe', 'python.exe']);
    expect(parsed.state.pids).toEqual([8, 9]);
    expect(parsed.state.scores).toEqual({ 8: 10, 9: 20 });
    expect(parsed.state.plannedTeamBatchId).toBeNull();
    expect(parsed.extras.teamBatchId).toBeNull();
    expect(parsed.extras.activeTeamCount).toBe(2);
    expect(parsed.extras.recordCount).toBe(6);
    expect(parsed.extras.canAutoHideProblems).toBe(true);
    expect(parsed.extras.canManageTeamBatches).toBe(true);
    expect(parsed.extras.canUpdatePlannedTeamBatch).toBe(false);
    expect(parsed.extras.teamBatches[0]).toEqual({
      batchId: '64b7c3a2e4b0f96d1a2c3d42',
      name: '第一批',
      status: 'open',
      teamCount: 2,
      memberCount: 5,
    });
    expect(parsed.catalogs.schools).toEqual([{ id: 'school-1', name: '一中' }]);
    expect(parsed.catalogs.groups).toEqual([
      { id: 'group-open', name: '一班', schoolName: null, state: 'active', kind: 'unknown', attachable: true },
      { id: 'group-old', name: '旧班', schoolName: null, state: 'archived', kind: 'unknown', attachable: true },
    ]);
    const { participationRevision: _dropped, ...broken } = raw;
    expect(() => parseContestSnapshot(broken)).toThrow(TypeError);
  });

  it('accepts participation revision zero on an edit payload', () => {
    const parsed = parseContestSnapshot(editPayload(0));
    expect(parsed.state.participationRevision).toBe(0);
  });

  it('rejects a payload that is not an object', () => {
    expect(() => parseContestSnapshot(null)).toThrow(TypeError);
  });

  it('reads a string invite code when the document has no code fields', () => {
    const parsed = parseContestSnapshot(editPayload(4));
    expect(parsed.tid).not.toBeNull();
    expect(parsed.state.code).toBe('abc123');
    expect(contestFormBody(parsed.state).get('code')).toBe('abc123');
  });

  it('reads the top-level invite code and ignores document code fields', () => {
    const parsed = parseContestSnapshot(editPayload(4, { _code: 'from-private', code: 'from-public' }));
    expect(parsed.tid).toBe(CONTEST_ID);
    expect(parsed.state.code).toBe('abc123');
    expect(contestFormBody(parsed.state).get('code')).toBe('abc123');
  });

  it('rejects an edit snapshot without a string invite code', () => {
    const missing = editPayload(4);
    delete missing.inviteCode;
    expect(thrownMessage(() => parseContestSnapshot(missing))).toBe('teach_payload_invalid:inviteCode');
  });

  it('decouples omitted networkLockdownMode from lockdownMode and parses global whitelist + linked ExamEvents', () => {
    const raw = editPayload(4, { lockdownMode: true, networkLockdownMode: undefined });
    delete (raw.tdoc as Record<string, unknown>).networkLockdownMode;
    raw.vigilGlobalProcessWhitelist = ['Code.exe', 'helper.exe'];
    raw.vigilLinkedExamEvents = [{ id: '66b800000000000000000101', title: '春季机考' }];
    const parsed = parseContestSnapshot(raw);
    expect(parsed.networkLockdownModePresent).toBe(false);
    expect(parsed.state.vigil.lockdownMode).toBe(true);
    expect(parsed.state.vigil.networkLockdownMode).toBe(false);
    expect(parsed.extras.globalProcessWhitelist).toEqual(['Code.exe', 'helper.exe']);
    expect(parsed.extras.linkedExamEvents).toEqual([{ id: '66b800000000000000000101', title: '春季机考' }]);
    const minimal = parseContestSnapshot(editPayload(4));
    expect(minimal.extras.globalProcessWhitelist).toEqual([]);
    expect(minimal.extras.linkedExamEvents).toEqual([]);
    expect(thrownMessage(() => parseContestSnapshot(editPayload(4, {}, 12)))).toBe('teach_payload_invalid:inviteCode');
    const blank = parseContestSnapshot(editPayload(4, {}, ''));
    expect(blank.state.code).toBe('');
    expect(contestFormBody(blank.state).get('code')).toBe('');
  });

  it('uses an empty invite code when a new contest omits it', () => {
    const parsed = parseContestSnapshot(createPayload(2, true), 'acm');
    expect(parsed.tid).toBeNull();
    expect(parsed.state.code).toBe('');
    const named = createPayload(2, true);
    named.inviteCode = 'fresh-code';
    expect(parseContestSnapshot(named, 'acm').state.code).toBe('fresh-code');
  });

  it('does not resubmit a finalized roster as a planned batch', () => {
    const finalized = parseContestSnapshot(
      editPayload(4, { participationMode: 'team', teamBatchId: FINAL_BATCH_ID }),
    );
    expect(finalized.state.plannedTeamBatchId).toBeNull();
    expect(finalized.extras.teamBatchId).toBe(FINAL_BATCH_ID);
    const finalizedBody = contestFormBody(finalized.state);
    expect(finalizedBody.has('plannedTeamBatchId')).toBe(false);

    const both = parseContestSnapshot(
      editPayload(4, {
        participationMode: 'team',
        teamBatchId: FINAL_BATCH_ID,
        plannedTeamBatchId: PLANNED_BATCH_ID,
      }),
    );
    expect(both.state.plannedTeamBatchId).toBe(PLANNED_BATCH_ID);
    expect(both.extras.teamBatchId).toBe(FINAL_BATCH_ID);
    expect(contestFormBody(both.state).get('plannedTeamBatchId')).toBe(PLANNED_BATCH_ID);
  });

  it('uses exam create defaults and the returned window', () => {
    const parsed = parseContestSnapshot(createPayload(5, true), 'exam');
    const local = localDateAndTime(BEGIN_ISO);
    expect(parsed.tid).toBeNull();
    expect(parsed.state.rule).toBe('exam');
    expect(parsed.state.windowHours).toBe(5);
    expect(parsed.state.personalHours).toBeNull();
    expect(parsed.state.beginDate).toBe(local.date);
    expect(parsed.state.beginTime).toBe(local.time);
    expect(parsed.state.rated).toBe(false);
    expect(parsed.state.autoHide).toBe(false);
    expect(parsed.state.allowViewCode).toBe(false);
    expect(parsed.state.allowVirtual).toBe(false);
    expect(parsed.state.keepScoreboardHidden).toBe(false);
    expect(parsed.state.allowPrint).toBe(false);
    expect(parsed.state.vigil.vigilEnabled).toBe(false);
    expect(parsed.state.vigil.entryMode).toBe('open');
    expect(parsed.state.participationMode).toBe('individual');
    expect(parsed.catalogs.groups).toEqual([]);
    expect(parsed.catalogs.schools).toEqual([]);
  });

  it('uses the old acm create defaults, including rated', () => {
    const parsed = parseContestSnapshot(createPayload(2, true), 'acm');
    expect(parsed.tid).toBeNull();
    expect(parsed.state.rule).toBe('acm');
    expect(parsed.state.windowHours).toBe(2);
    expect(parsed.state.rated).toBe(true);
    expect(parsed.state.autoHide).toBe(true);
    expect(parsed.state.allowViewCode).toBe(true);
    expect(parsed.state.allowVirtual).toBe(true);
    expect(parsed.state.allowPrint).toBe(false);
    expect(parsed.state.keepScoreboardHidden).toBe(false);
    expect(parsed.state.vigil.vigilEnabled).toBe(false);
    expect(parsed.state.vigil.entryMode).toBe('open');
    expect(parsed.state.participationMode).toBe('individual');
    expect(parsed.state.personalHours).toBeNull();
  });
});

describe('legacy edit paths', () => {
  it('points contest, homework, and practice at the old edit endpoints', () => {
    const rule = new URLSearchParams({ rule: 'oi' });
    expect(legacyEditPath('exam', null)).toBe('/contest/create');
    expect(legacyEditPath('acm', CONTEST_ID)).toBe(`/contest/${CONTEST_ID}/edit`);
    expect(legacyEditPath('oi', null, rule)).toBe('/contest/create?rule=oi');
    expect(legacyEditPath('homework', null)).toBe('/homework/create');
    expect(legacyEditPath('homework', CONTEST_ID)).toBe(`/homework/${CONTEST_ID}/edit`);
    expect(legacyEditPath('practice', null)).toBe('/problem-sets/create');
    expect(legacyEditPath('practice', CONTEST_ID)).toBe(`/problem-sets/${CONTEST_ID}/edit`);
  });
});

describe('homework penalty defaults', () => {
  it('copies the homework editor default penalty rows', () => {
    expect(DEFAULT_PENALTY_RULES).toEqual([
      { hours: 1, coefficient: 0.9 },
      { hours: 3, coefficient: 0.8 },
      { hours: 12, coefficient: 0.75 },
      { hours: 9999, coefficient: 0.5 },
    ]);
  });
});
