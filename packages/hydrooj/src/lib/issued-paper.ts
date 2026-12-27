import { createHash } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import { isPlainObject, type ProblemKind, type TeachExportProblem } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { settleDomainCleanupOperations } from '../model/domain-lifecycle-boundary';
import db from '../service/db';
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

function invalid(tdoc: Tdoc, pid: number): never {
    logger.error('missing or inconsistent statement domain=%s tid=%s pid=%d', tdoc.domainId, tdoc.docId, pid);
    throw new ValidationError('pid', null, localizedErrorText`题目 ${pid} 的原卷题面版本缺失或不一致，请联系老师核对试卷。`);
}

export type IssuedViews = ReadonlyMap<number, { title: string; kind: ProblemKind; view: IssuedView }>;

/** A workspace only restores questions already authorized for that student and round. */
export async function loadIssuedViews(tdoc: Tdoc, versions: Record<number, string>, pids: number[]): Promise<IssuedViews> {
    const ids = pids.map((pid) => {
        const id = isPlainObject(versions) && versions[pid];
        if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) invalid(tdoc, pid);
        return id;
    });
    const docs = await collection().find({ domainId: tdoc.domainId, tid: tdoc.docId, _id: { $in: ids } }).toArray();
    const byId = new Map(docs.map((doc) => [doc._id, doc]));
    // Earlier editions only contain Word text. Reuse live descriptors only when the whole
    // visible statement, option order and file versions still match.
    const older = docs.filter((doc) => doc.view === undefined).map((doc) => doc.pid);
    const live = older.length ? await loadExportProblems(tdoc, older, true, true) : null;
    return new Map(pids.map((pid, i) => {
        const doc = byId.get(ids[i]);
        if (!doc || doc.pid !== pid || editionId(doc) !== ids[i]) invalid(tdoc, pid);
        const current = live?.get(pid);
        const view = doc.view ?? (current && current.kind === doc.kind && current.statement === doc.statement
            && JSON.stringify(current.options) === JSON.stringify(doc.options) ? current.view : undefined);
        if (!view || typeof view.content !== 'string') invalid(tdoc, pid);
        return [pid, { title: doc.title, kind: doc.kind, view }];
    }));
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
            const id = isPlainObject(issuedStatements) && issuedStatements[problem.pid];
            if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) invalid(tdoc, problem.pid);
            const uses = requests.get(id) ?? [];
            uses.push(problem);
            requests.set(id, uses);
        }
    }
    if (!requests.size) return;
    const docs = await collection().find({
        domainId: tdoc.domainId, tid: tdoc.docId, _id: { $in: [...requests.keys()] },
    }, withContent ? {} : { projection: { _id: 1, pid: 1, kind: 1, title: 1, displayPid: 1 } }).toArray();
    const byId = new Map(docs.map((doc) => [doc._id, doc]));
    for (const [id, uses] of requests) {
        const doc = byId.get(id);
        if (!doc || typeof doc.title !== 'string' || (withContent && editionId(doc) !== id)) invalid(tdoc, uses[0].pid);
        for (const problem of uses) {
            if (doc.pid !== problem.pid || doc.kind !== problem.kind) invalid(tdoc, problem.pid);
            problem.title = doc.title;
            if (doc.displayPid) problem.displayPid = doc.displayPid;
            else delete problem.displayPid;
            if (!problem.paper) continue;
            problem.paper.statement = doc.statement;
            problem.paper.options = doc.options;
            problem.paper.statementSource = 'issued';
        }
    }
}
