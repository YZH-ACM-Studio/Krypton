import { isRecord } from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import type { IssuedViews } from './issued-paper';
import { projectStudentPdict } from './student-pdict';
import { mapStatementLanguages, rewriteProblemFileLinks } from './teach-paper-statement';

interface FileHost {
    url(name: string, params: Record<string, unknown>): string;
    domain?: { _id: string };
}

/** The URL names the question on this paper. Only the download handler may resolve the underlying source and version. */
export function projectWorkspaceFileUrls(
    host: FileHost, pdoc: Record<string, unknown>, tid: ObjectId | string, practice = false, views?: IssuedViews,
) {
    const docId = Number(pdoc.docId);
    const issued = views?.get(docId);
    const source = {
        docId,
        domainId: host.domain?._id ?? (typeof pdoc.domainId === 'string' ? pdoc.domainId : undefined),
        displayPid: issued ? issued.displayPid : typeof pdoc.pid === 'string' ? pdoc.pid : undefined,
        attachments: issued?.fileEditions
            ? Array.from(issued.fileEditions.keys(), (name) => ({ name }))
            : Array.isArray(pdoc.additional_file) ? pdoc.additional_file : [],
        origins: issued?.origins,
    };
    let base: string | undefined;
    const rewrite = (text: string) => rewriteProblemFileLinks(text, source, (url, filename) => {
        if (!base) {
            const placeholder = 'KRYPTONFILEPH';
            const path = practice
                ? host.url('set_practice_file', { tid, pid: docId, filename: placeholder })
                : host.url('problem_file_download', { pid: docId, filename: placeholder });
            if (!path.endsWith(placeholder)) throw new TypeError('workspace_file_route_invalid');
            base = path.slice(0, -placeholder.length);
        }
        // Encode the decoded name once, including Markdown delimiters and HTML quotes.
        const file = base + encodeURIComponent(filename).replace(/['()]/g, (ch) => `%${ch.charCodeAt(0).toString(16)}`);
        const hash = url.indexOf('#');
        const beforeHash = hash === -1 ? url : url.slice(0, hash);
        const question = beforeHash.indexOf('?');
        const query = new URLSearchParams(question === -1 ? '' : beforeHash.slice(question + 1));
        for (const key of ['domainId', 'pid', 'filename', 'type', 'virtual', 'tid', 'issued']) query.delete(key);
        if (!practice) query.set('tid', String(tid));
        // After a contest, the original workspace and the correction page can coexist under the same tid.
        if (issued) query.set('issued', '1');
        return file + (query.size ? `?${query}` : '') + (hash === -1 ? '' : url.slice(hash));
    });

    // Issued descriptors may be shared by multiple views. Only change the response copy.
    const fields = (item: Record<string, unknown>, keys: string[]) => {
        const next = { ...item };
        for (const key of keys) if (typeof item[key] === 'string') next[key] = rewrite(item[key]);
        return next;
    };
    if (typeof pdoc.content === 'string') pdoc.content = mapStatementLanguages(pdoc.content, rewrite);
    if (isRecord(pdoc.programmingStatementView)) {
        const view = { ...pdoc.programmingStatementView };
        for (const key of ['background', 'description', 'input', 'output', 'hints']) {
            if (isRecord(view[key])) view[key] = fields(view[key], ['content']);
        }
        if (isRecord(view.examples) && Array.isArray(view.examples.items)) {
            view.examples = { ...view.examples, items: view.examples.items.map((item) => fields(item, ['note'])) };
        }
        pdoc.programmingStatementView = view;
    }
    if (isRecord(pdoc.config)) {
        const config = { ...pdoc.config };
        if (Array.isArray(config.questions)) {
            config.questions = config.questions.map((question) => ({
                ...fields(question, ['prompt']),
                ...(question.choices ? { choices: question.choices.map(rewrite) } : {}),
            }));
        }
        if (isRecord(config.options)) {
            config.options = Object.fromEntries(Object.entries(config.options).map(([key, choices]) =>
                [key, Array.isArray(choices) ? choices.map(rewrite) : choices]));
        }
        if (isRecord(config.template) && Array.isArray(config.template.surface)) {
            config.template = { ...config.template, surface: config.template.surface.map((item) =>
                item.type === 'region' ? fields(item, ['title', 'description', 'prompt']) : item) };
        }
        pdoc.config = config;
    }
    if (issued) {
        delete pdoc.reference;
        delete pdoc.additional_file;
        delete pdoc.data;
    }
}

export function projectAndAbsolutizeStudentPdict(
    handler: FileHost, pdict: Record<string | number, Record<string, unknown>>, tid: ObjectId | string, practice = false, views?: IssuedViews,
) {
    const projected = projectStudentPdict(pdict, views);
    for (const pdoc of Object.values(projected)) projectWorkspaceFileUrls(handler, pdoc, tid, practice, views);
    return projected;
}
