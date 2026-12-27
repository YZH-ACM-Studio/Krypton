import type { TeachExportProblem, TeachExportStudent, TeachStudentExport } from '@hydrooj/common';
import type { XlsxSheet } from '@/lib/xlsx';
import { TEACH_KIND_LABEL } from './model';

const ROUND_STATES: Record<TeachExportStudent['state'], string> = {
  unstarted: '未开始',
  open: '作答中',
  closed: '已结束',
};

const ANSWER_STATES: Record<TeachExportProblem['status'], string> = {
  unanswered: '未答',
  answered: '已答',
  judging: '待评测',
  grading: '待批改',
};

/** The export response has one entry per UID, including students in multiple groups. */
export function studentGradeSheets(data: TeachStudentExport): XlsxSheet[] {
  if (data.kind !== 'grades' || data.round !== 'scored') {
    throw new TypeError('成绩单需要计分轮的成绩数据。');
  }
  const identity = ['学号', '姓名', '用户名', '用户组', '计分轮次'];
  const widths = [20, 16, 20, 30, 12];
  const summary: XlsxSheet = {
    name: '成绩汇总',
    rows: [[...identity, '状态', '得分', '满分']],
    columnWidths: [...widths, 12, 12, 12],
  };
  const detail: XlsxSheet = {
    name: '逐题明细',
    rows: [[...identity, '卷内题号', '题库编号', '题型', '题名', '得分', '满分', '作答状态']],
    columnWidths: [...widths, 12, 18, 16, 42, 12, 12, 12],
  };

  const groups = new Map(data.groups.map(({ id, name }) => [id, name]));
  for (const student of data.students) {
    const names = [...new Set(student.groupIds)].map((id) => {
      const name = groups.get(id);
      if (name === undefined) throw new TypeError(`成绩单中有未知用户组 ${id}。`);
      return name;
    });
    const person = [student.studentId, student.realName, student.uname, names.join('、'), student.roundNo];
    summary.rows.push([...person, ROUND_STATES[student.state], student.total, student.maxScore]);
    if (student.state === 'unstarted') continue;

    student.problems.forEach((problem, index) => {
      detail.rows.push([
        ...person, problem.label ?? index + 1, problem.displayPid ?? String(problem.pid), TEACH_KIND_LABEL[problem.kind],
        problem.title, problem.score, problem.maxScore, `${problem.withdrawn ? '已剔除 · ' : ''}${ANSWER_STATES[problem.status]}`,
      ]);
    });
  }
  return [summary, detail];
}
