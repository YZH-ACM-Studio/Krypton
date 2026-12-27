import type { ProblemKind } from './problem-kind';

export interface TeachStudentExportRequest {
    kind: 'grades' | 'papers';
    round: 'scored' | 'latest';
    uids?: number[];
}

export interface TeachExportSubmission {
    rid: string;
    lang: string;
    code: string;
    score: number | null;
    subtasks: string[];
}

export interface TeachExportProblem {
    pid: number;
    displayPid?: string;
    label?: string;
    title: string;
    kind: ProblemKind;
    score: number | null;
    /** Locked historical scores can lack a provable maximum. */
    maxScore: number | null;
    withdrawn?: true;
    status: 'unanswered' | 'answered' | 'judging' | 'grading';
    /** Returned exclusively for an authorized student paper export. */
    paper?: {
        statementSource?: 'issued' | 'current';
        statement: string;
        options: string[] | null;
        answer: string | null;
        submissions: TeachExportSubmission[];
    };
}

export interface TeachExportStudent {
    /** Server read completion time of this student's batch. */
    exportedAt?: string;
    uid: number;
    uname: string;
    studentId: string;
    realName: string;
    groupIds: string[];
    roundNo: number | null;
    state: 'unstarted' | 'open' | 'closed';
    total: number | null;
    maxScore: number | null;
    problems: TeachExportProblem[];
}

export interface TeachStudentExport {
    kind: TeachStudentExportRequest['kind'];
    round: TeachStudentExportRequest['round'];
    title: string;
    exportedAt: string;
    groups: Array<{ id: string; name: string }>;
    students: TeachExportStudent[];
}

/** Preview the roster and opening state. Scores and answers are read for the chosen students at download time. */
export interface TeachStudentExportRoster {
    title: string;
    groups: TeachStudentExport['groups'];
    students: Pick<TeachExportStudent, 'uid' | 'uname' | 'studentId' | 'realName' | 'groupIds' | 'state'>[];
}
