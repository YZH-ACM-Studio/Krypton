// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getJson,
  postForm,
  postJson,
  teachApi,
  type TeachBankQuery,
} from '@/pages/teach/api';
import {
  effectiveTeachCapabilities,
  formatTeachWindow,
  OI_RULE_LABEL,
  parseTeachBankPage,
  parseTeachBankPreview,
  parseTeachComposePayload,
  parseTeachCopySource,
  parseTeachKnowledgeTree,
  parseTeachListPayload,
  parseTeachNewPayload,
  parseTeachParticipants,
  parseTeachShareState,
  parseTeachWorkbenchPayload,
  TEACH_KIND_LABEL,
  TEACH_STATUS_LABEL,
  TEACH_TYPE_LABEL,
  TEACH_TYPE_NOUN,
} from '@/pages/teach/model';

process.env.TZ = 'Asia/Shanghai';

const DENIED = '你不能管理这个题目集。';
const LOAD_FAILED = '加载题目集失败';
const PARSE_FAILED = '服务器返回了无法解析的响应';
const CONTAINER_ID = '64b8000000000000000000a1';
const SHANGHAI_NOW = new Date('2026-10-16T12:00:00Z');

const PARSERS: ReadonlyArray<readonly [string, (raw: unknown) => unknown]> = [
  ['parseTeachListPayload', parseTeachListPayload],
  ['parseTeachNewPayload', parseTeachNewPayload],
  ['parseTeachCopySource', parseTeachCopySource],
  ['parseTeachWorkbenchPayload', parseTeachWorkbenchPayload],
  ['parseTeachComposePayload', parseTeachComposePayload],
  ['parseTeachShareState', parseTeachShareState],
  ['parseTeachKnowledgeTree', parseTeachKnowledgeTree],
  ['parseTeachBankPage', parseTeachBankPage],
  ['parseTeachBankPreview', parseTeachBankPreview],
  ['parseTeachParticipants', parseTeachParticipants],
];

function typeErrorMessage(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    if (!(error instanceof TypeError)) throw new TypeError('expected TypeError');
    return error.message;
  }
  throw new Error('expected TypeError');
}

async function rejectedError(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new TypeError('expected Error');
    return error;
  }
  throw new Error('expected a rejection');
}

function workbenchFixture(): Record<string, unknown> {
  return {
    container: {
      type: 'exam',
      id: CONTAINER_ID,
      rule: 'exam',
      title: '期中考试',
      status: 'running',
      beginAt: '2026-10-24T06:00:00.000Z',
      endAt: '2026-10-24T08:00:00.000Z',
      durationMinutes: 90,
      penaltySince: null,
      lockAt: null,
      audience: {
        mode: 'groups',
        groupNames: ['高一一班'],
        schoolNames: [],
        boundStudentCount: 36,
      },
      owner: { uid: 7, name: '张老师' },
      maintainers: [{ uid: 8, name: '赵老师' }],
      createdAt: '2026-10-01T01:02:03.000Z',
      schoolShared: { sharedAt: '2026-10-02T01:02:03.000Z', sharedByName: '李老师' },
      copiedFrom: {
        type: 'homework',
        id: '64b8000000000000000000b2',
        title: '上次作业',
        ownerName: '王老师',
      },
      examPassScore: 60,
      examAttemptLimit: 2,
      participationMode: 'individual',
      vigilEnabled: false,
      entryMode: 'open',
      links: {
        studentView: `/contest/${CONTAINER_ID}`,
        scoreboard: `/contest/${CONTAINER_ID}/scoreboard`,
        manage: `/contest/${CONTAINER_ID}/management`,
        users: `/contest/${CONTAINER_ID}/user`,
        clarification: `/contest/${CONTAINER_ID}/clarification`,
        grading: `/manage/grading/${CONTAINER_ID}`,
        teams: null,
        balloon: null,
        print: null,
        code: null,
        files: `/contest/${CONTAINER_ID}/management`,
        redemption: null,
      },
      setPublication: null,
      setPurpose: null,
      setSummary: null,
      setCodePolicy: null,
    },
    paper: {
      problems: [
        {
          docId: 101,
          pid: 'P1001',
          title: '两数之和',
          kind: 'programming',
          score: 20,
          hidden: true,
          mine: false,
          difficulty: 3,
        },
        {
          docId: 102,
          pid: 'P1002',
          title: '判断正误',
          kind: 'single',
          score: null,
          hidden: false,
          mine: true,
          difficulty: null,
        },
      ],
      stages: null,
      examPaperQuotas: { single: 2 },
    },
    stats: {
      participantCount: 30,
      startedCount: 12,
      finalizedCount: null,
      submittedCount: 20,
      recordCount: 40,
      audienceCount: 36,
      problemStats: [{ docId: 101, accepted: 5, attempted: 9 }],
    },
    capabilities: {
      canDelete: false,
      canShare: true,
      canGrade: false,
      canManageTeamBatches: false,
      isSystemAdmin: false,
      canPin: true,
    },
  };
}

function withoutContainerLinks(payload: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(payload);
  const container = copy.container;
  if (typeof container !== 'object' || container === null) throw new TypeError('fixture container');
  Reflect.deleteProperty(container, 'links');
  return copy;
}

function bankPage(kind: string): Record<string, unknown> {
  return {
    items: [
      {
        docId: 3,
        pid: 'P1003',
        title: '判断正误',
        kind,
        difficulty: null,
        tags: ['入门'],
        nSubmit: 8,
        nAccept: 3,
        hidden: false,
        mine: true,
        schoolShared: true,
        ownerName: '张老师',
        courseId: null,
        nodePath: ['第一章'],
      },
    ],
    page: 1,
    pageCount: 1,
    total: 1,
  };
}

function hydroDenied(message: string): Response {
  return new Response(JSON.stringify({
    error: {
      name: 'PermissionError',
      errorCode: 'PermissionError',
      code: 403,
      status: 403,
      params: [],
      message,
    },
  }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  });
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
  fetchMock.mockResolvedValue(response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function expectJsonRequest(init: RequestInit | undefined, method?: string): void {
  expect(init?.credentials).toBe('same-origin');
  expect(new Headers(init?.headers).get('accept')).toBe('application/json');
  if (method !== undefined) expect(init?.method?.toUpperCase()).toBe(method);
}

function serializedBody(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new TypeError('teach request body must be a string or URLSearchParams');
}

function expectShanghaiClock(): void {
  process.env.TZ = 'Asia/Shanghai';
  expect(new Date('2026-10-24T06:00:00Z').getHours(), 'test clock must be Asia/Shanghai').toBe(14);
}

describe('teach model and api', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses a complete workbench payload and rejects a missing links field', () => {
    const fixture = workbenchFixture();

    expect(parseTeachWorkbenchPayload(fixture)).toEqual(fixture);

    const message = typeErrorMessage(() => {
      parseTeachWorkbenchPayload(withoutContainerLinks(fixture));
    });
    expect(message).toContain('teach_payload_invalid:');
    expect(message).toContain('container.links');
  });

  it('only enables individual student papers with explicit permission and access to all three data sources', () => {
    const legacy = parseTeachWorkbenchPayload(workbenchFixture());
    expect(effectiveTeachCapabilities(legacy.capabilities).canExportStudentPapers).toBe(false);
    const capabilities = {
      ...legacy.capabilities,
      canExportAnswers: false,
      canViewGrades: true,
      canViewRoster: true,
      canViewCode: true,
      canExportStudentPapers: true,
    };
    const parsed = parseTeachWorkbenchPayload({ ...legacy, capabilities });
    expect(effectiveTeachCapabilities(parsed.capabilities).canExportStudentPapers).toBe(true);
    for (const flag of ['canExportStudentPapers', 'canViewGrades', 'canViewRoster', 'canViewCode']) {
      expect(effectiveTeachCapabilities({ ...capabilities, canExportAnswers: true, [flag]: false }).canExportStudentPapers).toBe(false);
    }
    expect(() => parseTeachWorkbenchPayload({
      ...legacy, capabilities: { ...capabilities, canExportStudentPapers: 1 },
    })).toThrow('capabilities.canExportStudentPapers');
  });

  it('parses a bank page and rejects a kind that is not a problem kind', () => {
    const fixture = bankPage('single');

    expect(parseTeachBankPage(fixture)).toEqual(fixture);
    expect(() => parseTeachBankPage(bankPage('essay'))).toThrow(TypeError);
  });

  it('rejects a non-object from every teach payload parser', () => {
    for (const [name, parse] of PARSERS) {
      const message = typeErrorMessage(() => {
        parse(null);
      });
      expect(message, name).toContain('teach_payload_invalid:');
    }
  });

  it('formats the shanghai exam window with a personal limit', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'exam',
      beginAt: '2026-10-24T06:00:00Z',
      endAt: '2026-10-24T08:00:00Z',
      durationMinutes: 90,
    }, SHANGHAI_NOW)).toBe('10-24 14:00 → 16:00 · 限时 90 分钟');
  });

  it('formats a homework window with null dates as unset', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'homework',
      beginAt: null,
      endAt: null,
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('时间未设置');
  });

  it('formats practice as unlimited and omits a missing personal limit', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'practice',
      beginAt: '2026-10-24T06:00:00Z',
      endAt: '2026-10-24T08:00:00Z',
      durationMinutes: 90,
    }, SHANGHAI_NOW)).toBe('不限时');
    expect(formatTeachWindow({
      type: 'exam',
      beginAt: '2026-10-24T06:00:00Z',
      endAt: '2026-10-24T08:00:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('10-24 14:00 → 16:00');
  });

  it('formats a window that crosses days', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'acm',
      beginAt: '2026-10-13T00:00:00Z',
      endAt: '2026-10-20T15:59:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('10-13 08:00 → 10-20 23:59');
  });

  it('writes the year when the window is outside the current year', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'oi',
      beginAt: '2025-10-24T06:00:00Z',
      endAt: '2025-10-24T08:00:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('2025-10-24 14:00 → 16:00');
  });

  it('uses the locked teach labels', () => {
    expect(TEACH_STATUS_LABEL).toEqual({
      upcoming: '即将开始',
      running: '进行中',
      ended: '已结束',
      open: '不限时',
    });
    expect(TEACH_TYPE_LABEL).toEqual({
      practice: '练习',
      homework: '作业',
      exam: '考试',
      acm: '比赛',
      oi: '比赛',
    });
    expect(TEACH_TYPE_NOUN).toEqual({
      practice: '练习',
      homework: '作业',
      exam: '考试',
      acm: '比赛',
      oi: '比赛',
    });
    expect(TEACH_KIND_LABEL).toEqual({
      true_false: '判断题',
      single: '单选题',
      multi: '多选题',
      blank: '填空题',
      program_fill: '程序填空题',
      function: '函数题',
      programming: '编程题',
      subjective: '主观题',
    });
    expect(OI_RULE_LABEL).toEqual({
      oi: 'OI',
      ioi: 'IOI',
      strictioi: '严格 IOI',
      ledo: 'Ledo',
    });
  });

  it('returns the hydro chinese message for a forbidden response', async () => {
    const fetchMock = stubFetch(hydroDenied(DENIED));
    const error = await rejectedError(() => getJson('/teach/exam/1', LOAD_FAILED));

    expect(error.message).toBe(DENIED);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/teach/exam/1');
    expectJsonRequest(fetchMock.mock.calls[0]?.[1]);
  });

  it('rejects a 200 response that is not json', async () => {
    stubFetch(textResponse('not-json'));
    const error = await rejectedError(() => getJson('/teach', LOAD_FAILED));

    expect(error.message).toBe(PARSE_FAILED);
  });

  it('returns parsed json and posts form and json bodies', async () => {
    const payload = { shared: true };
    const form = new URLSearchParams();
    form.set('operation', 'update');
    form.set('title', '期中考试');

    const getMock = stubFetch(jsonResponse({ ok: true, total: 1 }));
    await expect(getJson('/teach', LOAD_FAILED)).resolves.toEqual({ ok: true, total: 1 });
    expectJsonRequest(getMock.mock.calls[0]?.[1]);

    const postJsonMock = stubFetch(jsonResponse({ ok: true }));
    await expect(postJson('/teach/exam/1/share', payload, '保存失败')).resolves.toEqual({ ok: true });
    expect(postJsonMock.mock.calls[0]?.[0]).toBe('/teach/exam/1/share');
    expectJsonRequest(postJsonMock.mock.calls[0]?.[1], 'POST');
    expect(serializedBody(postJsonMock.mock.calls[0]?.[1]?.body)).toBe(JSON.stringify(payload));

    const postFormMock = stubFetch(jsonResponse({ ok: true }));
    await expect(postForm('/contest/1/edit', form, '保存失败')).resolves.toEqual({ ok: true });
    expect(postFormMock.mock.calls[0]?.[0]).toBe('/contest/1/edit');
    expectJsonRequest(postFormMock.mock.calls[0]?.[1], 'POST');
    expect(serializedBody(postFormMock.mock.calls[0]?.[1]?.body)).toBe(form.toString());
  });

  it('shares the get error contract for form and json posts', async () => {
    const form = new URLSearchParams();
    form.set('operation', 'update');

    stubFetch(hydroDenied(DENIED));
    const deniedForm = await rejectedError(() => postForm('/contest/1/edit', form, '保存失败'));
    expect(deniedForm.message).toBe(DENIED);

    stubFetch(hydroDenied(DENIED));
    const deniedJson = await rejectedError(() => postJson('/teach/exam/1/share', { shared: false }, '保存失败'));
    expect(deniedJson.message).toBe(DENIED);

    stubFetch(textResponse('not-json'));
    const badForm = await rejectedError(() => postForm('/contest/1/edit', form, '保存失败'));
    expect(badForm.message).toBe(PARSE_FAILED);

    stubFetch(textResponse('not-json'));
    const badJson = await rejectedError(() => postJson('/teach/exam/1/share', { shared: false }, '保存失败'));
    expect(badJson.message).toBe(PARSE_FAILED);
  });

  it('builds a bank query whose all and exclude values round-trip', () => {
    const url = teachApi.bank({
      type: 'homework',
      course: 'all',
      node: 'all',
      source: 'school',
      kind: 'all',
      difficulty: 'all',
      q: 'graph',
      exclude: [3, 4],
      page: 2,
    });
    const parsed = new URL(url, 'https://teach.local');

    expect(parsed.pathname).toBe('/teach-api/bank');
    expect(parsed.searchParams.get('type')).toBe('homework');
    expect(parsed.searchParams.get('course')).toBe('all');
    expect(parsed.searchParams.get('node')).toBe('all');
    expect(parsed.searchParams.get('source')).toBe('school');
    expect(parsed.searchParams.get('kind')).toBe('all');
    expect(parsed.searchParams.get('difficulty')).toBe('all');
    expect(parsed.searchParams.get('q')).toBe('graph');
    expect(parsed.searchParams.get('exclude')).toBe('3,4');
    expect(parsed.searchParams.get('page')).toBe('2');
  });

  it('builds the other teach api paths', () => {
    const params = new URLSearchParams();
    params.set('scope', 'mine');
    params.set('type', 'quiz');

    expect(teachApi.list(params)).toBe(`/teach?${params.toString()}`);
    expect(teachApi.copyable('exam', CONTAINER_ID)).toBe(`/teach/exam/${CONTAINER_ID}/copyable`);
    expect(teachApi.provenance('practice', CONTAINER_ID)).toBe(`/teach/practice/${CONTAINER_ID}/provenance`);
    expect(teachApi.share('homework', CONTAINER_ID)).toBe(`/teach/homework/${CONTAINER_ID}/share`);
    expect(teachApi.participants('acm', CONTAINER_ID)).toBe(`/teach/acm/${CONTAINER_ID}/participants`);
    expect(teachApi.knowledgeTree('oi')).toBe('/teach-api/knowledge-tree?type=oi');
    expect(teachApi.bankPreview('exam', 12)).toBe('/teach-api/bank/12?type=exam');
    expect(teachApi.schoolBank).toBe('/problem/school-bank');
  });

  it('writes the year on both ends when only one end is outside this year', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'acm',
      beginAt: '2025-10-13T00:00:00Z',
      endAt: '2026-10-20T15:59:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('2025-10-13 08:00 → 2026-10-20 23:59');
  });

  it('prints both dates when the same month and day fall in different years', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'exam',
      beginAt: '2025-10-24T06:00:00Z',
      endAt: '2026-10-24T08:00:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('2025-10-24 14:00 → 2026-10-24 16:00');
  });

  it('rejects a bank difficulty outside 0 to 10', () => {
    const query: TeachBankQuery = {
      type: 'homework',
      course: 'all',
      node: 'all',
      source: 'all',
      kind: 'all',
      difficulty: 10,
      q: '',
      exclude: [],
      page: 1,
    };

    expect(new URL(teachApi.bank({ ...query, difficulty: 0 }), 'https://teach.local').searchParams.get('difficulty')).toBe('0');
    expect(new URL(teachApi.bank(query), 'https://teach.local').searchParams.get('difficulty')).toBe('10');
    const message = typeErrorMessage(() => {
      teachApi.bank({ ...query, difficulty: 11 });
    });
    expect(message).toContain('teach_payload_invalid:bank.difficulty');
  });

  it('pads a single-digit month in the window', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'homework',
      beginAt: '2026-01-05T00:30:00Z',
      endAt: '2026-01-05T02:00:00Z',
      durationMinutes: null,
    }, SHANGHAI_NOW)).toBe('01-05 08:30 → 10:00');
  });

  it('keeps a zero-minute personal limit in the window text', () => {
    expectShanghaiClock();
    expect(formatTeachWindow({
      type: 'homework',
      beginAt: '2026-10-24T06:00:00Z',
      endAt: '2026-10-24T08:00:00Z',
      durationMinutes: 0,
    }, SHANGHAI_NOW)).toBe('10-24 14:00 → 16:00 · 限时 0 分钟');
  });

  it('parses optional legacyRawMaxDrift boolean on paper problems and rejects non-boolean values', () => {
    const raw = workbenchFixture();
    const paper = raw.paper as { problems: Array<Record<string, unknown>> };
    paper.problems[0]!.rawMax = 100;
    paper.problems[0]!.currentRawMax = 20;
    paper.problems[0]!.legacyRawMaxDrift = true;
    const parsed = parseTeachWorkbenchPayload(raw);
    expect(parsed.paper.problems[0]?.legacyRawMaxDrift).toBe(true);
    expect(parsed.paper.problems[1]?.legacyRawMaxDrift).toBeUndefined();

    const invalid = workbenchFixture();
    const badPaper = invalid.paper as { problems: Array<Record<string, unknown>> };
    badPaper.problems[0]!.legacyRawMaxDrift = 'yes';
    expect(typeErrorMessage(() => parseTeachWorkbenchPayload(invalid))).toContain('paper.problems[0].legacyRawMaxDrift');
  });
});
