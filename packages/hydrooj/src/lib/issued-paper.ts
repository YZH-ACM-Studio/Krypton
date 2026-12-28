import { createHash } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import { isPlainObject, teachTypeOfContestRule, type ProblemKind, type TeachExportProblem } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { settleDomainCleanupOperations } from '../model/domain-lifecycle-boundary';
import type { RoundDoc } from '../model/set-round';
import db from '../service/db';
import { readPaperFileEditions, restorePaperFileLinks } from './issued-paper-files';
import { participantKey } from './set-participant-boundary';
import { hasAbsolutePaperLink, paperFileBase, paperFileOrigins } from './teach-paper-statement';
import { loadExportProblems, type IssuedView } from './teach-student-export-content';

const logger = new Logger('issued-paper');
const collection = () => db.collection<Statement>('contest.issuedStatements');

export async function registerIssuedStatements(ctx: Context) {
    const archive = collection();
    await ctx.db.ensureIndexes(archive, { key: { domainId: 1, tid: 1 }, name: 'issuedStatementsBySet' });
    ctx.on('contest/del', async (domainId, tid) => {
        const { deletedCount } = await archive.deleteMany({ domainId, tid });
        logger.info('removed editions domain=%s tid=%s count=%d', domainId, tid, deletedCount);
    });
    ctx.on('domain/delete', (domainId: string) => settleDomainCleanupOperations(domainId, [() => archive.deleteMany({ domainId })]));
}

interface Statement {
    _id: string;
    domainId: string;
    tid: ObjectId;
    pid: number;
    kind: ProblemKind;
    title: string;
    displayPid?: string;
    statement: string;
    options: string[] | null;
    view?: IssuedView;
}

function editionId(doc: Omit<Statement, '_id'>) {
    return createHash('sha256').update(JSON.stringify([
        doc.domainId, doc.tid, doc.pid, doc.kind, doc.title, doc.displayPid, doc.statement, doc.options, ...(doc.view ? [doc.view] : []),
    ])).digest('hex');
}

/** One immutable, student-visible edition per question and set. Only its key travels with the round. */
export async function captureIssuedStatements(tdoc: Tdoc, pids: number[]): Promise<Record<number, string>> {
    const questions = await loadExportProblems(tdoc, pids, true, true);
    const versions: Record<number, string> = {};
    const editions = Array.from(questions, ([pid, question]) => {
        const { kind, title, displayPid, statement, options, view } = question;
        if (!view) invalid(tdoc, pid);
        const edition = {
            domainId: tdoc.domainId, tid: tdoc.docId, pid, kind, title, ...(displayPid ? { displayPid } : {}), statement, options, view,
        };
        const _id = editionId(edition);
        versions[pid] = _id;
        return { updateOne: { filter: { _id }, update: { $setOnInsert: edition }, upsert: true } };
    });
    if (!editions.length) throw new ValidationError('pids');
    // A class normally shares the same editions. Avoid sending their full text back to storage on each start.
    const archive = collection();
    const known = new Set((await archive.find({
        domainId: tdoc.domainId, tid: tdoc.docId, _id: { $in: Object.values(versions) },
    }, { projection: { _id: 1 } }).toArray()).map((doc) => doc._id));
    const writes = editions.filter(({ updateOne }) => !known.has(updateOne.filter._id));
    if (writes.length) {
        const result = await archive.bulkWrite(writes, { ordered: false });
        if (result.matchedCount + result.upsertedCount !== writes.length) throw new Error('issued_statement_write_incomplete');
        logger.info('issued domain=%s tid=%s questions=%d new=%d', tdoc.domainId, tdoc.docId, editions.length, result.upsertedCount);
    }
    return versions;
}

interface IssuedPaper {
    issuedStatements?: Record<number, string>;
    problems: TeachExportProblem[];
}

function invalid(tdoc: Tdoc, pid: number, reason = 'edition'): never {
    logger.error('missing or inconsistent statement domain=%s tid=%s pid=%d reason=%s', tdoc.domainId, tdoc.docId, pid, reason);
    throw new ValidationError('pid', null, localizedErrorText`题目 ${pid} 的原卷题面版本缺失或不一致，请联系老师核对试卷。`);
}

export type IssuedViews = ReadonlyMap<number, {
    title: string;
    kind: ProblemKind;
    view: IssuedView;
    displayPid?: string;
    statement?: string;
    options?: string[] | null;
    fileEditions?: ReadonlyMap<string, string>;
    origins?: readonly string[];
}>;

function issuedId(tdoc: Tdoc, versions: Record<number, string>, pid: number): string {
    const id = isPlainObject(versions) && versions[pid];
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) invalid(tdoc, pid);
    return id;
}

async function issuedDocuments(tdoc: Tdoc, ids: string[], withContent: boolean) {
    const docs = await collection().find({
        domainId: tdoc.domainId, tid: tdoc.docId, _id: { $in: ids },
    }, withContent ? {} : { projection: { _id: 1, pid: 1, kind: 1, title: 1, displayPid: 1 } }).toArray();
    return new Map(docs.map((doc) => [doc._id, doc]));
}

export async function loadIssuedTitles(tdoc: Tdoc, versions: Record<number, string>, pids: number[]) {
    const ids = pids.map((pid) => issuedId(tdoc, versions, pid));
    const byId = await issuedDocuments(tdoc, ids, false);
    return new Map(pids.map((pid, i) => {
        const doc = byId.get(ids[i]);
        if (!doc || doc.pid !== pid || typeof doc.title !== 'string') invalid(tdoc, pid, 'title');
        return [pid, { title: doc.title }] as const;
    }));
}

/** A submission can belong to an earlier round even when the same question is on today's paper. */
export async function issuedRecordTitle(tdoc: Tdoc, roundId: ObjectId, uid: number, pid: number) {
    const round = await db.collection<RoundDoc>('contest.rounds').findOne({
        _id: roundId, domainId: tdoc.domainId, tid: tdoc.docId, participantKey: participantKey(uid),
    }, { projection: { paperPids: 1, issuedStatements: 1 } });
    if (!round) invalid(tdoc, pid, 'record_round');
    if (round.issuedStatements === undefined) return undefined;
    if (!round.paperPids.includes(pid)) invalid(tdoc, pid, 'record_pid');
    return (await loadIssuedTitles(tdoc, round.issuedStatements, [pid])).get(pid)!.title;
}

/** A workspace only restores questions already authorized for that student and round. */
export async function loadIssuedViews(tdoc: Tdoc, versions: Record<number, string>, pids: number[]): Promise<IssuedViews> {
    const ids = pids.map((pid) => issuedId(tdoc, versions, pid));
    const byId = await issuedDocuments(tdoc, ids, true);
    const editions = pids.map((pid, i) => {
        const doc = byId.get(ids[i]);
        if (!doc || doc.pid !== pid || editionId(doc) !== ids[i]) invalid(tdoc, pid, 'integrity');
        return doc;
    });
    // Rebuild the old projection in memory. Its formatting and attachment versions predate the interactive view.
    const older = editions.filter((doc) => doc.view === undefined).map((doc) => doc.pid);
    const live = older.length ? await loadExportProblems(tdoc, older, true, 'word-only') : null;
    const restored = editions.map(({ pid, title, kind, displayPid, statement, options, view }) => {
        if (view === undefined) {
            const current = live?.get(pid);
            if (!current || current.kind !== kind || current.statement !== statement) invalid(tdoc, pid, 'word-statement');
            if (JSON.stringify(current.options) !== JSON.stringify(options)) invalid(tdoc, pid, 'word-options');
            view = current.view;
        }
        if (!view || typeof view.content !== 'string') invalid(tdoc, pid, 'view');
        const base = paperFileBase({ type: teachTypeOfContestRule(tdoc.rule), id: tdoc.docId.toHexString() }, pid);
        const fileEditions = statement.includes(base) || options?.some((option) => option.includes(base))
            ? readPaperFileEditions(statement, options, base) : new Map<string, string>();
        return { pid, title, kind, displayPid, statement, options, fileEditions, view };
    });
    const origins = restored.some(({ view }) => hasAbsolutePaperLink(view)) ? await paperFileOrigins(tdoc.domainId) : undefined;
    return new Map(restored.map(({ pid, ...entry }) => [pid, { ...entry, origins }]));
}

/** Both exports use issued titles. A grade-only query never reads a statement, options or code. */
export async function restoreIssuedStatements(tdoc: Tdoc, papers: IssuedPaper[]) {
    const requests = new Map<string, TeachExportProblem[]>();
    const withContent = papers.some(({ problems }) => problems.some((item) => !!item.paper));
    for (const { issuedStatements, problems } of papers) {
        for (const problem of problems) {
            if (issuedStatements === undefined) {
                if (problem.paper) problem.paper.statementSource = 'current';
                continue;
            }
            const id = issuedId(tdoc, issuedStatements, problem.pid);
            const uses = requests.get(id) ?? [];
            uses.push(problem);
            requests.set(id, uses);
        }
    }
    if (!requests.size) return;
    const byId = await issuedDocuments(tdoc, [...requests.keys()], withContent);
    let origins: string[] | undefined;
    for (const [id, uses] of requests) {
        const doc = byId.get(id);
        if (!doc || typeof doc.title !== 'string' || (withContent && editionId(doc) !== id)) invalid(tdoc, uses[0].pid);
        let content: ReturnType<typeof restorePaperFileLinks> | undefined;
        for (const problem of uses) {
            if (doc.pid !== problem.pid || doc.kind !== problem.kind) invalid(tdoc, problem.pid);
            problem.title = doc.title;
            if (doc.displayPid) problem.displayPid = doc.displayPid;
            else delete problem.displayPid;
            if (!problem.paper) continue;
            if (!content) {
                if (!origins && hasAbsolutePaperLink([doc.statement, doc.options])) origins = await paperFileOrigins(tdoc.domainId);
                content = restorePaperFileLinks({
                    type: teachTypeOfContestRule(tdoc.rule), id: tdoc.docId.toHexString(), domainId: tdoc.domainId,
                    displayPid: doc.displayPid, origins,
                }, doc.pid, doc);
            }
            problem.paper.statement = content.statement;
            problem.paper.options = content.options;
            problem.paper.statementSource = 'issued';
        }
    }
}
