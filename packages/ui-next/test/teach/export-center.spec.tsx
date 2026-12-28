import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeachExportStudent, TeachStudentExport, TeachStudentExportRequest } from '@hydrooj/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TeachExportButton } from '@/pages/teach/export-center';
import { downloadTeachingFiles, individualScores, selectPreview, selectionCounts, type ExportOptions } from '@/pages/teach/export-center-model';
import { loadSelectedStudents, parseStudentExport } from '@/pages/teach/student-export-client';
import type { TeachWorkbenchPayload } from '@/pages/teach/model';
import { buildPaperWords, redrawPaperSample } from '@/pages/teach/paper-export-actions';
import { buildZipBlob, downloadBlob } from '@/lib/download-zip';
import { buildXlsx } from '@/lib/xlsx';

vi.mock('@/pages/teach/paper-export-actions', () => ({ buildPaperWords: vi.fn(), redrawPaperSample: vi.fn() }));
vi.mock('@/lib/download-zip', () => ({ buildZipBlob: vi.fn(), downloadBlob: vi.fn() }));
vi.mock('@/lib/xlsx', () => ({ buildXlsx: vi.fn() }));
vi.mock('@/lib/docx', () => ({ buildDocx: vi.fn(async () => new Blob(['word'])) }));

const title = '数组练习';
const target = '64b7c3a2e4b0f96d1a2c3d53';
function payload(): TeachWorkbenchPayload {
  return {
    container: {
      type: 'exam', rule: 'contest', setCodePolicy: 'highest', id: target, title, status: 'ended',
      beginAt: null, endAt: null, durationMinutes: null, penaltySince: null, lockAt: null,
      audience: { mode: 'groups', groupNames: ['一班', '实验组'], schoolNames: [], boundStudentCount: 3 },
      owner: { uid: 2, name: '老师' }, maintainers: [], createdAt: '2026-12-01T00:00:00Z',
      schoolShared: null, copiedFrom: null, examPassScore: null, examAttemptLimit: null,
      participationMode: 'individual', vigilEnabled: false, entryMode: 'open',
      links: {
        studentView: '/', scoreboard: null, manage: null, users: null, clarification: null, grading: null,
        teams: null, balloon: null, print: null, code: null, files: '/', redemption: null,
      },
    },
    paper: { problems: [], stages: null, examPaperQuotas: { single: 1 } },
    stats: {
      participantCount: 3, startedCount: 2, finalizedCount: 1, submittedCount: 1, recordCount: 2,
      audienceCount: 3, problemStats: null,
    },
    capabilities: {
      canDelete: false, canShare: false, canGrade: false, canManageTeamBatches: false, isSystemAdmin: false, canPin: false,
      canViewGrades: true, canViewRoster: true, canViewCode: true, canExportStudentPapers: true, canExportAnswers: true,
    },
  };
}

const scored: TeachStudentExportRequest = { kind: 'grades', round: 'scored' };
const previewRequest = { kind: 'preview' } as const;
function result(request = scored, uids = [11, 12, 13]): TeachStudentExport {
  const latest = request.round === 'latest';
  return {
    title, kind: request.kind, round: request.round, exportedAt: '2026-12-27T07:00:00Z',
    groups: [{ id: 'a', name: '一班' }, { id: 'b', name: '实验组' }],
    students: uids.map((uid): TeachExportStudent => ({
      uid, uname: `s${uid}`, realName: '同名', studentId: `00${uid}`, groupIds: uid === 11 ? ['a', 'b'] : [],
      roundNo: uid === 13 ? null : latest ? 2 : 1,
      total: uid === 13 ? null : latest ? 7 : 9, maxScore: uid === 13 ? null : 10,
      state: uid === 13 ? 'unstarted' : latest ? 'open' : 'closed',
      problems: uid === 13 ? [] : [{
        pid: 8, title: '选择', kind: 'single', score: latest ? 7 : 9, maxScore: 10, status: 'answered',
        ...(request.kind === 'papers' ? { paper: { statement: '选择哪一个', options: ['甲', '乙'], answer: 'A', submissions: [] } } : {}),
      }],
    })),
  };
}
function roster() {
  const { groups, students } = result();
  return {
    kind: 'preview', title, groups,
    students: students.map(({ uid, uname, realName, studentId, groupIds, state }) =>
      ({ uid, uname, realName, studentId, groupIds, state })),
  };
}
const selected = { kind: 'individual' as const, data: result() };
const all: ExportOptions = { blank: true, answers: true, grades: true, papers: true, round: 'latest', paper: { scope: 'sample' } };
type RequestBody = TeachStudentExportRequest | (typeof previewRequest & { uids?: never });
const requests: RequestBody[] = [];
const serve = vi.fn<(request: RequestBody) => Response>();

beforeEach(() => {
  requests.length = 0;
  vi.mocked(buildXlsx).mockResolvedValue(new Blob(['xlsx']));
  vi.mocked(buildZipBlob).mockResolvedValue(new Blob(['zip']));
  vi.mocked(buildPaperWords).mockImplementation(async (_type, _id, variant) => [
    ...(variant === 'answers' ? [] : [{ filename: '空白.docx', blob: new Blob(['blank']) }]),
    ...(variant === 'blank' ? [] : [{ filename: '答案.docx', blob: new Blob(['answers']) }]),
  ]);
  serve.mockImplementation((request) => Response.json(request.kind === 'preview' ? roster() : result(request, request.uids)));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    expect(url).toBe(`/teach/exam/${target}/student-export`);
    expect(init?.method).toBe('POST');
    const request: RequestBody = JSON.parse(String(init?.body));
    requests.push(request);
    return serve(request);
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('unified workbench export', () => {
  it('lets a teacher export one group while a different group has a pending save', async () => {
    serve.mockImplementation((request) => {
      if (request.kind === 'preview') {
        const data = roster();
        data.students[1].groupIds = ['b'];
        return Response.json(data);
      }
      if (!request.uids || request.uids.includes(12)) {
        return Response.json({ error: {
          name: 'ValidationError', message: '保存尚未完成', code: 400, status: 400, params: [],
        } }, { status: 400 });
      }
      return Response.json(result(request, request.uids));
    });
    const user = userEvent.setup();
    render(<TeachExportButton payload={payload()} filter={{ current: null }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    await user.click(screen.getByRole('checkbox', { name: '成绩单' }));
    await user.click(await screen.findByRole('checkbox', { name: '一班' }));
    await user.click(screen.getByRole('button', { name: '下载文件' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(requests).toEqual([previewRequest, { ...scored, uids: [11] }]);
  });

  it('requires a new selection if a grade filter loses a member before preview', async () => {
    const user = userEvent.setup();
    render(<TeachExportButton payload={payload()} filter={{ current: { groupId: 'a', keys: new Set(['user:11', 'user:12']) } }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    await user.click(screen.getByRole('checkbox', { name: '成绩单' }));
    expect(await screen.findByText(/成绩名单已变化/)).toBeVisible();
    expect(screen.getByRole('button', { name: '下载文件' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '沿用成绩页筛选（全部分页）' }));
    expect(screen.getByRole('button', { name: '下载文件' })).toBeEnabled();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('preserves the server timestamp of each batch when the class exceeds 32 students', async () => {
    const large = result(scored, Array.from({ length: 33 }, (_, i) => i + 20));
    const later = '2026-12-27T07:05:00Z';
    serve.mockImplementationOnce((req) => Response.json(result({ kind: 'papers', round: 'scored' }, req.uids)))
      .mockImplementationOnce((req) => Response.json({ ...result({ kind: 'papers', round: 'scored' }, req.uids), exportedAt: later }));
    const response = await loadSelectedStudents({ id: target, type: 'exam' }, { kind: 'papers', round: 'scored' }, large, []);
    expect(response.students[31].exportedAt).toBe(large.exportedAt);
    expect(response.students[32].exportedAt).toBe(later);
    expect(response.exportedAt).toBe(later);
  });

  it.each([20, 52])('stops the whole legacy ZIP when student %i retakes between the Word and Excel reads', async (uid) => {
    const p = payload();
    p.container.rule = 'exam';
    p.container.setCodePolicy = null;
    const selection = result(scored, Array.from({ length: 33 }, (_, i) => i + 20));
    serve.mockImplementation((req) => {
      if (req.kind === 'preview') throw new Error('Unexpected preview');
      const data = result(req, req.uids);
      for (const row of data.students) {
        row.roundNo = req.kind === 'grades' && row.uid === uid ? 2 : 1;
        row.state = 'closed';
      }
      return Response.json({ ...data, students: data.students.reverse() });
    });
    await expect(downloadTeachingFiles(p, all, { kind: 'individual', data: selection }, [], vi.fn()))
      .rejects.toThrow(/作答轮次.*变化/);
    expect(requests.map((req) => req.kind === 'preview' ? req.kind : [req.kind, req.round, req.uids?.length])).toEqual([
      ['papers', 'latest', 32], ['papers', 'latest', 1], ['grades', 'scored', 33],
    ]);
    expect(buildXlsx).not.toHaveBeenCalled();
    expect(buildZipBlob).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('allows a configured exam to have a newer Word round than its scoring round', async () => {
    const p = payload();
    p.container.rule = 'exam';
    await downloadTeachingFiles(p, all, selected, [], vi.fn());
    expect(requests.map((req) => req.kind)).toEqual(['papers', 'grades']);
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows[1][4]).toBe(1);
    expect(downloadBlob).toHaveBeenCalledOnce();
  });

  it('matches legacy Word and Excel rounds per student including unstarted students', async () => {
    const p = payload();
    p.container.rule = 'exam';
    p.container.setCodePolicy = null;
    serve.mockImplementation((req) => {
      if (req.kind === 'preview') throw new Error('Unexpected preview');
      const data = result(req, req.uids);
      data.students[0].roundNo = 1;
      data.students[1].roundNo = 2;
      if (req.kind === 'grades') data.students.reverse();
      return Response.json(data);
    });
    await downloadTeachingFiles(p, all, selected, [], vi.fn());
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows.slice(1).map((row) => row[4])).toEqual([1, 2, null]);
    expect(downloadBlob).toHaveBeenCalledOnce();
  });

  it('checks actual participation, rule and explicit permissions', async () => {
    const p = payload();
    expect(individualScores(p)).toBe(true);
    expect(individualScores({ ...p, container: { ...p.container, participationMode: 'team' } })).toBe(false);
    expect(individualScores({ ...p, container: { ...p.container, setCodePolicy: 'acm' } })).toBe(false);
    expect(individualScores({ ...p, container: { ...p.container, type: 'practice' } })).toBe(false);
    p.capabilities.canViewCode = false;
    p.capabilities.canExportAnswers = false;
    const user = userEvent.setup();
    render(<TeachExportButton payload={p} filter={{ current: null }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    expect(screen.queryByRole('checkbox', { name: '学生答卷' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: '标准答案卷' })).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: '空白卷' }));
    await user.click(screen.getByRole('button', { name: '重新抽取样卷' }));
    expect(redrawPaperSample).toHaveBeenCalledWith('exam', target);
    await user.click(screen.getByRole('button', { name: '下载文件' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledWith('空白.docx', expect.any(Blob)));
    expect(requests).toEqual([]);
  });

  it('drops the sample and pool choice when the paper becomes fixed with the export dialog open', async () => {
    const user = userEvent.setup();
    const source = payload();
    const { rerender } = render(<TeachExportButton payload={source} filter={{ current: null }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    await user.click(screen.getByRole('checkbox', { name: '空白卷' }));
    await user.click(screen.getByRole('tab', { name: '完整题池' }));
    expect(redrawPaperSample).not.toHaveBeenCalled();
    const fixed = { ...source, paper: { ...source.paper, examPaperQuotas: null } };
    rerender(<TeachExportButton payload={fixed} filter={{ current: null }} />);
    expect(screen.queryByRole('tab', { name: '完整题池' })).toBeNull();
    expect(redrawPaperSample).toHaveBeenCalledWith('exam', target);
    await user.click(screen.getByRole('button', { name: '下载文件' }));
    expect(buildPaperWords).toHaveBeenCalledWith('exam', target, 'blank', { scope: 'sample', referenceCode: false });
  });

  it('does not include the whole class when the last group is cleared', async () => {
    const user = userEvent.setup();
    render(<TeachExportButton payload={payload()} filter={{ current: null }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    await user.click(screen.getByRole('checkbox', { name: '学生答卷' }));
    const group = await screen.findByRole('checkbox', { name: '一班' });
    await user.click(group);
    expect(screen.getByText(/已开卷 1 人 · 分组后 1 份答卷/)).toBeVisible();
    await user.click(group);
    expect(screen.getByRole('button', { name: '下载 ZIP' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '全部用户组及未分组' }));
    expect(screen.getByText(/已开卷 2 人 · 分组后 3 份答卷/)).toBeVisible();
    expect(screen.getByRole('button', { name: '下载 ZIP' })).toBeEnabled();
  });

  it('reuses a filter across pages and keeps the Excel on the scoring round when downloading latest papers', async () => {
    const user = userEvent.setup();
    render(<TeachExportButton payload={payload()} filter={{ current: { groupId: 'b', keys: new Set(['user:11']) } }} />);
    await user.click(screen.getByRole('button', { name: '导出' }));
    for (const label of ['空白卷', '标准答案卷', '附参考代码', '成绩单', '学生答卷']) {
      await user.click(screen.getByRole('checkbox', { name: label }));
    }
    expect(await screen.findByText(/已开卷 1 人 · 分组后 1 份答卷/)).toBeVisible();
    await user.click(screen.getByText('最后一次作答'));
    await user.click(screen.getByRole('button', { name: '下载 ZIP' }));
    await waitFor(() => expect(downloadBlob).toHaveBeenCalledTimes(1));
    expect(requests).toEqual([previewRequest, { kind: 'papers', round: 'latest', uids: [11] }, { ...scored, uids: [11] }]);
    expect(vi.mocked(buildXlsx).mock.calls[0][0][0].rows[1]).toEqual(['0011', '同名', 's11', '实验组', 1, '已结束', 9, 10]);
    expect(vi.mocked(buildZipBlob).mock.calls[0][0].map(({ name }) => name)).toEqual([
      '数组练习-成绩.xlsx', '学生答卷/实验组/0011-同名-11.docx', '空白.docx', '答案.docx',
    ]);
    expect(buildPaperWords).toHaveBeenCalledTimes(1);
    expect(buildPaperWords).toHaveBeenCalledWith('exam', target, 'both', { scope: 'sample', referenceCode: true });
  });

  it('counts the union once, preserves every matching copy and never rewrites the preview', async () => {
    const preview = selectPreview(selected, null, ['a', 'b']);
    expect(selectionCounts(preview)).toEqual({ total: 1, started: 1, files: 2 });
    expect(selectionCounts(selected)).toEqual({ total: 3, started: 2, files: 3 });
    await downloadTeachingFiles(payload(), { ...all, round: 'scored' }, selected, [], vi.fn());
    expect(requests).toEqual([{ kind: 'papers', round: 'scored', uids: [11, 12, 13] }]);
    expect(vi.mocked(buildZipBlob).mock.calls[0][0].map(({ name }) => name)).toContain('学生答卷/未分组/0012-同名-12.docx');
    expect(vi.mocked(buildXlsx).mock.calls[0][0].map((sheet) => sheet.rows.length)).toEqual([4, 3]);
  });

  it('rejects a wrong round, duplicate student, injected paper, missing score and missing member', () => {
    const r = result();
    expect(() => parseStudentExport({ ...r, round: 'latest' }, scored)).toThrow();
    expect(() => parseStudentExport({ ...r, students: [...r.students, r.students[0]] }, scored)).toThrow();
    expect(() => parseStudentExport({ ...r, students: [{ ...r.students[0], groupIds: ['a', 'a'] }] }, scored)).toThrow();
    expect(() => parseStudentExport({ ...result({ kind: 'papers', round: 'scored' }), kind: 'grades' }, scored)).toThrow();
    expect(() => parseStudentExport(r, { ...scored, uids: [11, 12, 15] })).toThrow();
    Reflect.deleteProperty(r.students[0].problems[0], 'score');
    expect(() => parseStudentExport(r, scored)).toThrow();
  });

  it('refuses partial downloads on a roster change, a failed document or revoked permission in a later batch', async () => {
    serve.mockImplementationOnce((req) => {
      const changed = result({ kind: 'papers', round: 'latest' }, req.uids);
      changed.students[0].groupIds = ['a'];
      return Response.json(changed);
    });
    await expect(downloadTeachingFiles(payload(), all, selected, [], vi.fn())).rejects.toThrow('名单');
    vi.mocked(buildPaperWords).mockRejectedValueOnce(new Error('题面图片加载失败'));
    await expect(downloadTeachingFiles(payload(), all, selected, [], vi.fn())).rejects.toThrow('题面图片');
    const large = result(scored, Array.from({ length: 40 }, (_, i) => i + 10));
    serve.mockImplementationOnce((req) => Response.json(result({ kind: 'papers', round: 'latest' }, req.uids)))
      .mockImplementationOnce(() => Response.json({ error: {
        name: 'PermissionError', message: '已撤销', errorCode: 'PermissionError', code: 403, status: 403, params: [],
      } }, { status: 403 }));
    await expect(downloadTeachingFiles(payload(), all, { ...selected, data: large }, [], vi.fn())).rejects.toThrow('已撤销');
    expect(requests.slice(-2).map((row) => row.uids?.length)).toEqual([32, 8]);
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});
