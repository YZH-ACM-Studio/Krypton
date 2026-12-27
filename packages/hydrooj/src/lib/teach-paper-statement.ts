import { isRecord, letterLabel, type TeachType } from '@hydrooj/common';
import type { ProblemConfig } from '../interface';

export interface TeachPaperScope {
    type: TeachType;
    id: string;
    pathDomain?: string;
}

// HTML print links include their path domain. The Word renderer adds it to domain-neutral stored statements.
export function paperFileBase(scope: TeachPaperScope, pid: number) {
    const root = scope.pathDomain ? `/d/${encodeURIComponent(scope.pathDomain)}` : '';
    return `${root}/teach/${scope.type}/${scope.id}/paper/${pid}/`;
}

export function paperStatementFiles(scope: TeachPaperScope, pid: number) {
    const prefix = `${paperFileBase(scope, pid)}file/`;
    return (text: string) => text.replaceAll('file://', prefix)
        .replaceAll(`](./${pid}/file/`, `](${prefix}`)
        .replaceAll(`](/p/${pid}/file/`, `](${prefix}`);
}

/** Render only student-visible descriptors. Keep code literals intact when resolving statement attachments. */
export function publicStatement(
    pid: number, content: string, config: Pick<ProblemConfig, 'questions' | 'template'>, scope: TeachPaperScope, showRegionIds = true,
) {
    if (typeof content !== 'string') throw new TypeError(`teach_export_statement_invalid:${pid}`);
    const files = paperStatementFiles(scope, pid);
    const sections: string[] = [];
    const questions = config.questions ?? [];
    const options = questions.length === 1 ? questions[0].choices?.map(files) ?? null : null;
    for (const question of questions) {
        if (question.prompt) sections.push(files(questions.length === 1 ? question.prompt : `${question.key}  ${question.prompt}`));
        if (questions.length > 1 && question.choices) {
            if (!question.prompt) sections.push(question.key);
            sections.push(...question.choices.map((choice, i) => files(`${letterLabel(i)}. ${choice}`)));
        }
    }
    let index = 0;
    for (const block of config.template?.surface ?? []) {
        if (block.type === 'code') sections.push(`\u0060\u0060\u0060\n${block.code}\n\u0060\u0060\u0060`);
        else {
            index++;
            const label = showRegionIds ? block.id : `作答区 ${index}`;
            sections.push(files([`【${label}】`, block.title, block.description, block.prompt].filter(Boolean).join(' ')));
        }
    }
    // Content can be a language map. Keep the language selector in the Word renderer.
    const append = (text: string) => [files(text), ...sections].filter(Boolean).join('\n\n');
    if (sections.length && content.trim().startsWith('{') && content.trim().endsWith('}')) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(content);
        } catch (error) {
            // A brace-delimited Markdown statement can also be plain text.
            if (!(error instanceof SyntaxError)) throw error;
        }
        if (isRecord(parsed) && Object.keys(parsed).length && Object.values(parsed).every((value) => typeof value === 'string')) {
            return { statement: JSON.stringify(Object.fromEntries(Object.entries(parsed).map(([lang, text]) => [lang, append(String(text))]))), options };
        }
    }
    return { statement: append(content), options };
}
