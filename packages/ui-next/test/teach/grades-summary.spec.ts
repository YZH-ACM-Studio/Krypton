// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { gradesSheet, type ReadyGrades } from '../../src/pages/teach/grades-load.ts';
import type { GradeColumn, GradeRow } from '../../src/pages/teach/grades-model.ts';
import { summarySheets } from '../../src/pages/teach/grades-summary.ts';

const DASH = '\u2014';

const COLUMNS: GradeColumn[] = [
  { key: 'studentId', header: '学号', align: 'left' },
  { key: 'name', header: '姓名', align: 'left' },
  { key: 'group', header: '用户组', align: 'left' },
  { key: 'total', header: '总分', align: 'right' },
];

function gradeRow(uid: number, studentId: string, name: string, total: number | string, group = ''): GradeRow {
  return {
    key: `user:${uid}`,
    totalScore: typeof total === 'number' ? total : null,
    studentId,
    name,
    groupNames: group,
    groupIds: [],
    searchText: `${studentId}\n${name}`,
    cells: {
      studentId, name, group, total: String(total),
    },
    tones: {},
    attempts: {},
  };
}

function ready(rows: GradeRow[], columns: GradeColumn[] = COLUMNS): ReadyGrades {
  return {
    columns,
    rows,
    groups: [],
    truncated: false,
    practice: null,
  };
}

describe('teach grades summary sheets', () => {
  it('builds the union summary in student-id order and one sheet per set', () => {
    const titleA = 'A';
    const titleB = 'B';
    const rowsA = [gradeRow(2024003, 'S2024003', '张三', 90, '计科 2401'), gradeRow(2024001, 'S2024001', '李四', 80, '计科 2401')];
    const rowsB = [gradeRow(2024002, 'S2024002', '王五', 60, '软工 2501'), gradeRow(2024003, 'S2024003', '张三', 70, '计科 2401')];

    const sheets = summarySheets([
      { title: titleA, grades: ready(rowsA) },
      { title: titleB, grades: ready(rowsB) },
    ]);

    expect(sheets).toEqual([
      {
        name: '总表',
        rows: [
          ['学号', '姓名', titleA, titleB, '合计'],
          ['S2024001', '李四', 80, null, 80],
          ['S2024002', '王五', null, 60, 60],
          ['S2024003', '张三', 90, 70, 160],
        ],
      },
      gradesSheet(titleA, COLUMNS, rowsA),
      gradesSheet(titleB, COLUMNS, rowsB),
    ]);
  });

  it('sorts people by student id even when names would sort the other way', () => {
    const rows = [gradeRow(2, 'S2', '李四', 20), gradeRow(1, 'S1', '张三', 10)];
    const sheets = summarySheets([{ title: 'A', grades: ready(rows) }]);
    expect(sheets[0]?.rows).toEqual([
      ['学号', '姓名', 'A', '合计'],
      ['S1', '张三', 10, 10],
      ['S2', '李四', 20, 20],
    ]);
  });

  it('merges the same account without a student id and sorts names in zh-CN order', () => {
    // 陈一 / 李一 share a pinyin order that is the reverse of their code points.
    const rowsA = [
      gradeRow(15, '', '王五', 5),
      gradeRow(13, '', '张三', 7),
      gradeRow(14, '', '李四', 6),
      gradeRow(11, '', '李一', 3),
      gradeRow(12, '', '陈一', 2),
    ];
    const rowsB = [gradeRow(14, '', '李四', 4), gradeRow(15, '', '王五', 1)];
    const sheets = summarySheets([
      { title: 'A', grades: ready(rowsA) },
      { title: 'B', grades: ready(rowsB) },
    ]);
    expect(sheets[0]?.rows).toEqual([
      ['学号', '姓名', 'A', 'B', '合计'],
      ['', '陈一', 2, null, 2],
      ['', '李四', 6, 4, 10],
      ['', '李一', 3, null, 3],
      ['', '王五', 5, 1, 6],
      ['', '张三', 7, null, 7],
    ]);
  });

  it('leaves a non-numeric total blank and counts it as zero', () => {
    const rowsA = [
      gradeRow(1, 'S1', '甲', 87.5),
      gradeRow(2, 'S2', '乙', '未提交'),
      gradeRow(3, 'S3', '丙', DASH),
    ];
    const rowsB = [
      gradeRow(2, 'S2', '乙', 40),
      gradeRow(3, 'S3', '丙', ''),
    ];
    const sheets = summarySheets([
      { title: 'A', grades: ready(rowsA) },
      { title: 'B', grades: ready(rowsB) },
    ]);
    expect(sheets[0]?.rows).toEqual([
      ['学号', '姓名', 'A', 'B', '合计'],
      ['S1', '甲', 87.5, null, 87.5],
      ['S2', '乙', null, 40, 40],
      ['S3', '丙', null, null, 0],
    ]);
  });

  it('adds decimal totals as exact tenths instead of a binary residue', () => {
    const sheets = summarySheets([
      { title: 'A', grades: ready([gradeRow(1, 'S1', '甲', 0.1)]) },
      { title: 'B', grades: ready([gradeRow(1, 'S1', '甲', 0.2)]) },
    ]);
    const total = sheets[0]?.rows[1]?.[4];
    expect(total).toBe(0.3);
    expect(total).not.toBe(0.30000000000000004);
  });

  it('keeps the raw title on the summary header and the grades sheet name on the detail sheet', () => {
    const title = '第一章：循环/数组[期中]';
    const rows = [gradeRow(1, 'S1', '张三', 95, '计科 2401')];
    const sheets = summarySheets([{ title, grades: ready(rows) }]);
    expect(sheets[0]?.rows[0]?.[2]).toBe(title);
    expect(sheets[1]).toEqual(gradesSheet(title, COLUMNS, rows));
    expect(sheets[1]?.name).toBe('第一章循环数组期中');
  });

  it('lists people with a student id before people who only have a name', () => {
    const rows = [
      gradeRow(15, '', '王五', 5),
      gradeRow(2, 'S2', '张三', 20),
      gradeRow(14, '', '李四', 6),
      gradeRow(1, 'S1', '赵六', 10),
    ];
    const sheets = summarySheets([{ title: 'A', grades: ready(rows) }]);
    expect(sheets[0]?.rows).toEqual([
      ['学号', '姓名', 'A', '合计'],
      ['S1', '赵六', 10, 10],
      ['S2', '张三', 20, 20],
      ['', '李四', 6, 6],
      ['', '王五', 5, 5],
    ]);
  });

  it('keeps students who share a name but not a student id on separate rows', () => {
    const sheets = summarySheets([
      { title: 'A', grades: ready([gradeRow(1, 'S1', '张三', 90)]) },
      { title: 'B', grades: ready([gradeRow(2, 'S2', '张三', 80)]) },
    ]);
    expect(sheets[0]?.rows).toEqual([
      ['学号', '姓名', 'A', 'B', '合计'],
      ['S1', '张三', 90, null, 90],
      ['S2', '张三', null, 80, 80],
    ]);
  });

  it('matches accounts across papers after a rename and separates identical display identities', () => {
    const [summary] = summarySheets([
      { title: 'A', grades: ready([gradeRow(41, '001', '甲', 50), gradeRow(71, '', '同名', 10)]) },
      { title: 'B', grades: ready([gradeRow(93, '001', '乙', 60), gradeRow(72, '', '同名', 20)]) },
      { title: 'C', grades: ready([gradeRow(41, '123', '新名字', 70)]) },
    ]);
    expect(summary.rows.slice(1)).toEqual([
      ['001', '甲', 50, null, 70, 120],
      ['001', '乙', null, 60, null, 60],
      ['', '同名', 10, null, null, 10],
      ['', '同名', null, 20, null, 20],
    ]);
  });

  it('keeps contest-specific teams separate from personal results and other teams', () => {
    const team = { ...gradeRow(10, '', '红队', 50), key: 'team:0:10,11' };
    const [summary] = summarySheets([
      { title: 'A', grades: ready([team, gradeRow(7, '', '红队', 20)]) },
      { title: 'B', grades: ready([team]) },
    ]);
    expect(summary.rows.slice(1)).toEqual([
      ['', '红队', 50, null, 50],
      ['', '红队', 20, null, 20],
      ['', '红队', null, 50, 50],
    ]);
  });

  it('uses the student directory label when only a later paper has it for the same account', () => {
    const [summary] = summarySheets([
      { title: 'A', grades: ready([gradeRow(41, '', 'account41', 50)]) },
      { title: 'B', grades: ready([gradeRow(41, '001', '甲', 60)]) },
    ]);
    expect(summary.rows[1]).toEqual(['001', '甲', 50, 60, 110]);
  });

  it('rejects a missing participant identity and invalid numeric totals with the set name', () => {
    const row = gradeRow(10, '001', '甲', 25);
    expect(() => summarySheets([{ title: '期末', grades: ready([{ ...row, key: '' }]) }])).toThrow('期末');
    expect(() => summarySheets([{ title: '期末', grades: ready([{ ...row, totalScore: Number.NaN }]) }])).toThrow('期末');
  });

  it('suffixes detail sheet names that repeat a title or the summary name', () => {
    const rows = [gradeRow(1, 'S1', '张三', 90)];
    const duplicated = summarySheets([
      { title: '期中作业', grades: ready(rows) },
      { title: '期中作业', grades: ready(rows) },
    ]);
    expect(duplicated.map((sheet) => sheet.name)).toEqual(['总表', '期中作业', '期中作业 (2)']);
    expect(new Set(duplicated.map((sheet) => sheet.name)).size).toBe(duplicated.length);

    const clashes = summarySheets([
      { title: '总表', grades: ready(rows) },
    ]);
    expect(clashes.map((sheet) => sheet.name)).toEqual(['总表', '总表 (2)']);
    expect(new Set(clashes.map((sheet) => sheet.name)).size).toBe(clashes.length);
  });

  it('rejects one set that lists the same student twice instead of keeping a single score', () => {
    const rows = [gradeRow(1, 'S1', '张三', 90), gradeRow(1, 'S1', '张三', 10)];
    expect(() => summarySheets([{ title: 'A', grades: ready(rows) }])).toThrow(TypeError);
  });
});
