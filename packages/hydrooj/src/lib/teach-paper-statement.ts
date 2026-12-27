import { isRecord, letterLabel, type TeachType } from '@hydrooj/common';
import type { ProblemConfig } from '../interface';

export interface TeachPaperScope {
    type: TeachType;
    id: string;
    domainId?: string;
    displayPid?: string;
    attachments?: readonly { name: string }[];
    pathDomain?: string;
}

// HTML print links include their path domain. The Word renderer adds it to domain-neutral stored statements.
export function paperFileBase(scope: TeachPaperScope, pid: number) {
    const root = scope.pathDomain ? `/d/${encodeURIComponent(scope.pathDomain)}` : '';
    return `${root}/teach/${scope.type}/${scope.id}/paper/${pid}/`;
}

/** Decode the filename once, as the download route does. Quoted and Markdown URLs can include spaces. */
export function paperAttachmentName(text: string, offset: number, prefix: string): string | null {
    const start = offset + prefix.length;
    const opening = text[offset - 1];
    const markdown = opening === '(';
    const quoted = opening === '"' || opening === "'";
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
        const c = text[end];
        if (/[?#"<>\\\r\n]/.test(c) || (quoted && c === opening)) break;
        if (c === '(') depth++;
        if (c === ')') {
            if (!depth) break;
            depth--;
        }
        if (!quoted && /\s/.test(c) && (!markdown || /["']/.test(text[end + 1]))) break;
    }
    try {
        return decodeURIComponent(text.slice(start, end));
    } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return null;
    }
}

export function paperStatementFiles(scope: TeachPaperScope, pid: number) {
    const prefix = `${paperFileBase(scope, pid)}file/`;
    const matches = (raw: string, expected?: string) => !!expected && (raw === expected || raw === encodeURIComponent(expected));
    // Keep inline and fenced code literal. Bank links must name this problem in this domain.
    const link = /(`+).*?\1|\bfile:\/\/(?=[^/\\\s])|(\]\(\s*|\b(?:src|href)=["'])(?:(?:\/d\/([^/\s]+))?\/p\/|\.\/)([^/\s]+)\/file\//g;
    return (text: string) => {
        let fence = '';
        return text.split('\n').map((line) => {
            const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
            if (mark && !fence) fence = mark;
            else if (fence && mark?.startsWith(fence) && line.trim() === mark) fence = '';
            if (mark || fence) return line;
            return line.replace(link, (full, code, lead, domain, name, offset: number) => {
                if (code) return full;
                if (!lead) {
                    if (/(?:\]\(\s*|\b(?:src|href)\s*=\s*["'])$/.test(line.slice(0, offset))) return prefix;
                    const file = paperAttachmentName(line, offset, full);
                    return scope.attachments?.some((item) => item.name === file) ? prefix : full;
                }
                if (domain && !matches(domain, scope.domainId)) return full;
                return name === String(pid) || matches(name, scope.displayPid) ? lead + prefix : full;
            });
        }).join('\n');
    };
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
    if (content.trim().startsWith('{') && content.trim().endsWith('}')) {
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
