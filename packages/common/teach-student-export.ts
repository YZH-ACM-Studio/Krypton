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
    maxScore: number;
    status: 'unanswered' | 'answered' | 'judging' | 'grading';
    /** Returned exclusively for an authorized student paper export. */
    paper?: {
        statement: string;
        options: string[] | null;
        answer: string | null;
        submissions: TeachExportSubmission[];
    };
}

export interface TeachExportStudent {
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
