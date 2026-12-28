import {
    isRecord, judgePointMaximum, teachTypeOfContestRule,
    type ProblemKind, type TeachExportStudent,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { ProblemConfig, Tdoc } from '../interface';
import { compileProgrammingStatement, programmingStatementClientView, type ProgrammingStatementClientView } from './programming-statement';
import problem from '../model/problem';
import { bindIssuedPaperFiles } from './issued-paper-files';
import { bindWordOnlyPaperFiles, wordOnlyStatementFiles } from './issued-paper-legacy';
import { setProblemFact } from './set-problem-fact';
import { hasAbsolutePaperLink, paperFileOrigins, publicStatement, type TeachPaperScope } from './teach-paper-statement';
import type { TeachParticipant } from './teach-participants';

// Only the public descriptors returned by getList may enter an edition. The teacher document
// is formatted for Word and cannot reconstruct the interactive question keys or code regions.
export interface IssuedView {
    content: string;
    questions?: ProblemConfig['questions'];
    surface?: NonNullable<ProblemConfig['template']>['surface'];
    programmingStatementView?: ProgrammingStatementClientView;
}

export interface ExportProblemInfo {
    view?: IssuedView;
    title: string;
    displayPid?: string;
    kind: ProblemKind;
    rawMax: number;
    judged: boolean;
    statement: string;
    options: string[] | null;
}

export function exportIdentity({ uid, uname, studentId, realName, groupIds }: TeachParticipant) {
    return { uid, uname, studentId, realName, groupIds };
}

export function unstartedStudent(student: TeachParticipant): TeachExportStudent {
    return { ...exportIdentity(student), roundNo: null, state: 'unstarted', total: null, maxScore: null, problems: [] };
}

/** Match formatExportAnswer without returning answer text. Null denotes a malformed saved answer. */
export function exportAnswerPresence(field: '$answers' | '$body') {
    // MongoDB trims NUL by default and keeps BOM. Use the ECMAScript trim() whitespace set for both exports.
    const chars = '\t\n\v\f\r \u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';
    const nonblank = (input: unknown) => ({ $ne: [{ $trim: { input, chars } }, ''] });
    const value = '$$entry.v';
    const array = {
        $cond: [
            { $allElementsTrue: [{ $map: { input: value, as: 'part', in: { $eq: [{ $type: '$$part' }, 'string'] } } }] },
            // The separator in a multiple selection also survives trim().
            { $or: [{ $gt: [{ $size: value }, 1] }, nonblank({ $ifNull: [{ $arrayElemAt: [value, 0] }, ''] })] },
            null,
        ],
    };
    const flags = { $map: {
        input: { $objectToArray: field }, as: 'entry',
        in: { $switch: { branches: [
            { case: { $eq: [{ $type: value }, 'string'] }, then: nonblank(value) },
            { case: { $isArray: value }, then: array },
        ], default: null } },
    } };
    return { $switch: { branches: [
        { case: { $eq: [{ $type: field }, 'object'] }, then: { $let: {
            vars: { flags }, in: { $cond: [{ $in: [null, '$$flags'] }, null, { $in: [true, '$$flags'] }] },
        } } },
        ...(field === '$body' ? [{ case: { $eq: [{ $type: field }, 'string'] }, then: nonblank(field) }] : []),
    ], default: null } };
}

export function formatExportAnswer(kind: ProblemKind, body: unknown): string | null {
    if (kind === 'subjective' && typeof body === 'string') return body.trim() ? body : null;
    if (!isRecord(body)) throw new TypeError('teach_export_answer_invalid');
    const answers: string[] = [];
    const entries = Object.entries(body);
    for (const [key, value] of entries) {
        if (typeof value !== 'string' && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
            throw new TypeError('teach_export_answer_invalid');
        }
        let text = typeof value === 'string' ? value : value.join('、');
        if (!text.trim()) continue;
        if (kind === 'true_false') {
            if (text === 'A') text = '对';
            if (text === 'B') text = '错';
        }
        answers.push(entries.length === 1 && key === 'main' ? text : `${key}  ${text}`);
    }
    return answers.length ? answers.join('\n') : null;
}

/** A structured submission contains only student region values. Never expand these against a private template. */
export function submittedCode(kind: ProblemKind, code: string): string {
    if (kind !== 'function' && kind !== 'program_fill') return code;
    const body: unknown = JSON.parse(code);
    if (!isRecord(body) || !Object.keys(body).length || Object.values(body).some((value) => typeof value !== 'string')) {
        throw new TypeError('teach_export_regions_invalid');
    }
    return Object.entries(body).map(([id, value]) => `【${id}】\n${value}`).join('\n\n');
}

export async function loadExportProblems(
    tdoc: Tdoc, pids: number[], includePaper: boolean, capture: boolean | 'word-only' = false,
): Promise<Map<number, ExportProblemInfo>> {
    const ids = [...new Set(pids)];
    const allowed = new Set(tdoc.pids);
    for (const pid of ids) {
        if (!allowed.has(pid)) throw new ValidationError('pid', null, localizedErrorText`历史试卷中的题目 ${pid} 已不在本题目集，无法导出。`);
    }
    // getList produces the same student-safe config used by the workspace, including the public code surface.
    const scope: TeachPaperScope | null = includePaper
        ? { type: teachTypeOfContestRule(tdoc.rule), id: tdoc.docId.toHexString(), domainId: tdoc.domainId } : null;
    const docs = await problem.getList(tdoc.domainId, ids, true, true, [
        'docId', 'pid', 'title', 'problemKind', 'config',
        ...(scope ? ['content', 'additional_file'] as const : []),
        ...(scope && capture ? ['domainId', 'reference', 'statementFormat', 'programmingStatement'] as const : []),
    ], true);
    if (scope && capture !== 'word-only' && Object.values(docs).some((doc) => hasAbsolutePaperLink([doc?.content, doc?.config]))) {
        scope.origins = await paperFileOrigins(tdoc.domainId);
    }
    const result = new Map<number, ExportProblemInfo>();
    for (const pid of ids) {
        const doc = docs[pid];
        if (!doc || doc.docId !== pid || typeof doc.title !== 'string' || typeof doc.config !== 'object' || !doc.config) {
            throw new ValidationError('pid', null, localizedErrorText`题目 ${pid} 的题面或评分配置缺失，无法导出。`);
        }
        const fact = setProblemFact(doc);
        let view: IssuedView | undefined;
        if (capture && scope) {
            view = { content: doc.content };
            if (doc.config.questions) view.questions = doc.config.questions;
            if (doc.config.template) view.surface = doc.config.template.surface;
            if (doc.statementFormat === 'structured-v1') {
                if (compileProgrammingStatement(doc.programmingStatement) !== doc.content) {
                    throw new ValidationError('content', null, localizedErrorText`结构化题面投影不一致`);
                }
                view.programmingStatementView = programmingStatementClientView(doc.programmingStatement, doc.config);
            }
        }
        result.set(pid, {
            ...fact,
            ...(view ? { view } : {}),
            title: doc.title,
            ...(doc.pid ? { displayPid: doc.pid } : {}),
            rawMax: judgePointMaximum(fact.kind, doc.config),
            ...(scope ? publicStatement(
                pid, doc.content, doc.config, { ...scope, displayPid: doc.pid, attachments: doc.additional_file },
                true, capture === 'word-only' ? wordOnlyStatementFiles(scope, pid) : undefined,
            ) : { statement: '', options: null }),
        });
    }
    if (scope && capture) {
        const bind = capture === 'word-only' ? bindWordOnlyPaperFiles : bindIssuedPaperFiles;
        await bind(tdoc.domainId, scope, docs, result);
    }
    return result;
}
