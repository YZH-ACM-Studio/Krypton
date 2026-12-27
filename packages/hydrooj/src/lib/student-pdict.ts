import { effectiveProblemKind, isRecord } from '@hydrooj/common';
import type { IssuedViews } from './issued-paper';
import { localizeErrorParameter, localizedErrorText, ValidationError } from '../error';
import { clientProblemConfig } from './problem-config';
import { compileProgrammingStatement, programmingStatementClientView, ProgrammingStatementValidationError } from './programming-statement';

export function projectStudentPdoc(pdoc: Record<string, unknown>): Record<string, unknown> {
    const next = { ...pdoc };
    delete next.origStat;
    delete next.reactions;
    delete next.antiAiMarkers;
    if (next.statementFormat === 'structured-v1') {
        try {
            const view = programmingStatementClientView(next.programmingStatement, next.config);
            if (compileProgrammingStatement(next.programmingStatement) !== next.content) {
                throw new ValidationError('content', null, localizedErrorText`结构化题面投影不一致`);
            }
            next.programmingStatementView = view;
        } catch (error) {
            if (error instanceof ProgrammingStatementValidationError) {
                throw localizeErrorParameter(
                    new ValidationError(error.field, null, error.message),
                    2,
                    error.localizedMessage.template,
                    ...error.localizedMessage.params,
                );
            }
            throw error;
        }
    }
    delete next.programmingStatement;
    next.config = clientProblemConfig(next.config);
    return next;
}

export function applyIssuedView(pdoc: Record<string, unknown>, views: IssuedViews | undefined) {
    if (!views) return;
    const entry = views.get(Number(pdoc.docId));
    if (!entry || entry.kind !== effectiveProblemKind(pdoc)) {
        throw new ValidationError('pid', null, localizedErrorText`试卷题型与发卷时不一致，请联系老师核对。`);
    }
    const { view, title } = entry;
    pdoc.title = title;
    pdoc.content = view.content;
    if (view.programmingStatementView) {
        pdoc.statementFormat = 'structured-v1';
        pdoc.programmingStatementView = view.programmingStatementView;
    } else {
        delete pdoc.programmingStatementView;
        delete pdoc.statementFormat;
    }
    if (view.questions || view.surface) {
        if (!isRecord(pdoc.config)) throw new ValidationError('config');
        const config = { ...pdoc.config };
        if (view.questions) {
            config.questions = view.questions;
            const choices = view.questions.filter((q) => q.choices).map((q) => [q.key, q.choices]);
            if (choices.length) config.options = Object.fromEntries(choices);
            else delete config.options;
        }
        if (view.surface) {
            if (!isRecord(config.template)) throw new ValidationError('template');
            config.template = { ...config.template, surface: view.surface };
        }
        pdoc.config = config;
    }
}

export function projectStudentPdict(
    pdict: Record<string | number, Record<string, unknown>>, views?: IssuedViews,
): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const [pid, pdoc] of Object.entries(pdict)) {
        out[pid] = projectStudentPdoc(pdoc);
        applyIssuedView(out[pid], views);
    }
    return out;
}
