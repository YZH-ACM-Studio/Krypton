// @vitest-environment node
import type { TeachExportStudent, TeachStudentExport } from '@hydrooj/common';
import { describe, expect, it } from 'vitest';
import { buildXlsx } from '@/lib/xlsx';
import { studentGradeSheets } from '@/pages/teach/student-grade-sheets';
import { readZip } from '../lib/read-zip';

const scored: TeachExportStudent = {
  uid: 5,
  uname: '007',
  studentId: '00123456789012345678',
  realName: '甲',
  groupIds: ['class', 'lab'],
  state: 'closed',
  roundNo: 2,
  total: 7.5,
  maxScore: 20,
  problems: [
    { pid: 104, displayPid: 'P5012', title: 'A < B', kind: 'programming', score: 7.5, maxScore: 10, status: 'answered' },
    { pid: 12, title: '判断', kind: 'true_false', score: 0, maxScore: 5, status: 'answered' },
    { pid: 39, title: '选择', kind: 'single', score: 0, maxScore: 5, status: 'unanswered' },
  ],
};

const open: TeachExportStudent = {
  uid: 4,
  uname: 'beta',
  studentId: '0004',
  realName: '乙',
  groupIds: [],
  state: 'open',
  roundNo: 1,
  total: 0,
  maxScore: 20,
  problems: [
    { pid: 18, title: '=1+1', kind: 'subjective', score: null, maxScore: 10, status: 'grading' },
    { pid: 104, displayPid: 'P5012', title: 'A < B', kind: 'programming', score: null, maxScore: 10, status: 'judging' },
  ],
};

const unstarted: TeachExportStudent = {
  uid: 9,
  uname: 'gamma',
  studentId: '0009',
  realName: '丙',
  groupIds: ['class'],
  state: 'unstarted',
  roundNo: null,
  total: null,
  maxScore: null,
  problems: [],
};

const grades: TeachStudentExport = {
  kind: 'grades',
  round: 'scored',
  title: '期末考试',
  exportedAt: '2026-12-27T08:00:00.000Z',
  groups: [{ id: 'class', name: '一班' }, { id: 'lab', name: '实验组' }],
  students: [scored, open, unstarted],
};

describe('studentGradeSheets', () => {
  it('keeps issued labels and blank score cells for withdrawn questions and unknown historical maxima', () => {
    const problems = [
      { ...scored.problems[1], label: '2-1', score: null, maxScore: null, withdrawn: true as const },
      { ...scored.problems[2], label: '2-2', score: 30, maxScore: null },
    ];
    const [, detail] = studentGradeSheets({ ...grades, students: [{ ...scored, problems }] });
    expect(detail.rows[1].slice(-3)).toEqual([null, null, '已剔除 · 已答']);
    expect(detail.rows[2][5]).toBe('2-2');
    expect(detail.rows[2].slice(-3)).toEqual([30, null, '未答']);
  });

  it('counts each roster member once and numbers only that student’s drawn questions in issued order', () => {
    const [summary, detail] = studentGradeSheets(grades);
    expect(summary.rows).toEqual([
      ['学号', '姓名', '用户名', '用户组', '计分轮次', '状态', '得分', '满分'],
      [scored.studentId, '甲', '007', '一班、实验组', 2, '已结束', 7.5, 20],
      ['0004', '乙', 'beta', '', 1, '作答中', 0, 20],
      ['0009', '丙', 'gamma', '一班', null, '未开始', null, null],
    ]);
    expect(detail.rows).toEqual([
      ['学号', '姓名', '用户名', '用户组', '计分轮次', '卷内题号', '题库编号', '题型', '题名', '得分', '满分', '作答状态'],
      [scored.studentId, '甲', '007', '一班、实验组', 2, 1, 'P5012', '编程题', 'A < B', 7.5, 10, '已答'],
      [scored.studentId, '甲', '007', '一班、实验组', 2, 2, '12', '判断题', '判断', 0, 5, '已答'],
      [scored.studentId, '甲', '007', '一班、实验组', 2, 3, '39', '单选题', '选择', 0, 5, '未答'],
      ['0004', '乙', 'beta', '', 1, 1, '18', '主观题', '=1+1', null, 10, '待批改'],
      ['0004', '乙', 'beta', '', 1, 2, 'P5012', '编程题', 'A < B', null, 10, '待评测'],
    ]);
  });

  it('uses only the filtered roster, with two header rows when nobody matches', () => {
    const [summary, detail] = studentGradeSheets({ ...grades, students: [open] });
    expect(summary.rows.slice(1).map((row) => row[0])).toEqual(['0004']);
    expect(detail.rows.slice(1).map((row) => row[0])).toEqual(['0004', '0004']);
    expect(studentGradeSheets({ ...grades, students: [] }).map((sheet) => sheet.rows.length)).toEqual([1, 1]);
  });

  it('preserves literal IDs, numeric scores, blank pending cells and escaped titles inside the workbook', async () => {
    const file = await buildXlsx(studentGradeSheets(grades));
    const entries = readZip(new Uint8Array(await file.arrayBuffer()));
    const summary = entries.get('xl/worksheets/sheet1.xml');
    const detail = entries.get('xl/worksheets/sheet2.xml');
    expect(entries.get('xl/workbook.xml')).toMatch(/name="成绩汇总" sheetId="1".*name="逐题明细" sheetId="2"/);
    expect(summary).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">00123456789012345678</t>');
    expect(summary).toContain('<c r="G2"><v>7.5</v></c>');
    expect(summary).toContain('<c r="G3"><v>0</v></c>');
    expect(summary).not.toContain('r="G4"');
    expect(detail).toContain('<c r="J3"><v>0</v></c>');
    expect(detail).not.toContain('r="J5"');
    expect(detail).toContain('A &lt; B');
    expect(detail).toContain('<t xml:space="preserve">=1+1</t>');
    expect(detail).not.toContain('<f>');
  });

  it.each(['1-1', 'A', '001'])('keeps the original paper label %s as text', async (label) => {
    const student = { ...scored, problems: [{ ...scored.problems[0], label }] };
    const file = await buildXlsx(studentGradeSheets({ ...grades, students: [student] }));
    const detail = readZip(new Uint8Array(await file.arrayBuffer())).get('xl/worksheets/sheet2.xml');
    expect(detail).toContain(`<c r="F2" t="inlineStr"><is><t xml:space="preserve">${label}</t>`);
  });

  it('rejects the Word response, the latest round and an unresolved group', () => {
    expect(() => studentGradeSheets({ ...grades, kind: 'papers' })).toThrow('计分轮');
    expect(() => studentGradeSheets({ ...grades, round: 'latest' })).toThrow('计分轮');
    expect(() => studentGradeSheets({ ...grades, groups: [] })).toThrow('未知用户组 class');
  });
});
