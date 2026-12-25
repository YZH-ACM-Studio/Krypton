import { ObjectId } from 'mongodb';
import { isRecord, effectiveProblemKind, type TeachType } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import {
    localizeError,
    localizeErrorParameter,
    localizedErrorText,
    type LocalizedErrorText,
    NotFoundError,
    PermissionError,
    ProblemNotFoundError,
    ValidationError,
} from '../error';
import { assertTeachPaperCapability, type TeachActor, type TeachDoc } from '../lib/teach-access';
import { teachRouteId, teachRouteType } from '../lib/teach-route';
import {
    getProblemConfigErrorText,
    parseProblemConfigObject,
    parseStructuredRegionSubmission,
} from '../lib/problem-config';
import { gradeVerifyObjective, resolveVerifySubmitLanguage } from '../lib/teach-verify';
import domain from '../model/domain';
import problem from '../model/problem';
import record from '../model/record';
import * as setting from '../model/setting';
import system from '../model/system';
import { Handler } from '../service/server';

const logger = new Logger('teach-verify');
const verifyLog = 'teach verify domain=%s uid=%d type=%s id=%s pid=%d kind=%s result=%s';

interface Attempt {
    domainId: string;
    uid: number;
    type: string;
    id: string;
    pid: number;
    kind: string;
    logged: boolean;
}

function begin(handler: Handler): Attempt {
    const domainRaw = handler.domain?._id;
    const uidRaw = handler.user?._id;
    return {
        domainId: typeof domainRaw === 'string' && domainRaw ? domainRaw : '-',
        uid: typeof uidRaw === 'number' ? uidRaw : 0,
        type: '-',
        id: '-',
        pid: 0,
        kind: '-',
        logged: false,
    };
}

function logAttempt(attempt: Attempt, result: string): void {
    if (attempt.logged) return;
    attempt.logged = true;
    logger.info(verifyLog, attempt.domainId, attempt.uid, attempt.type, attempt.id, attempt.pid, attempt.kind, result);
}

function actorOf(handler: Handler): TeachActor {
    const user = handler.user as Partial<TeachActor> | undefined;
    if (!user || typeof user._id !== 'number' || typeof user.hasPerm !== 'function' || typeof user.hasPriv !== 'function' || typeof user.own !== 'function') {
        throw new PermissionError();
    }
    return user as TeachActor;
}

function readRaw(raw: unknown): Record<string, unknown> {
    if (!isRecord(raw)) throw new ValidationError('query', null, localizedErrorText`请求参数无效。`);
    return raw;
}

function parsePid(value: unknown): number {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
        const pid = Number(value);
        if (Number.isSafeInteger(pid)) return pid;
    }
    throw new ValidationError('pid', null, localizedErrorText`题目编号无效。`);
}

function positivePid(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readPidList(raw: unknown, field: string): number[] {
    if (!Array.isArray(raw)) throw new ValidationError(field, null, localizedErrorText`题目列表无效。`);
    const pids: number[] = [];
    for (const item of raw) {
        if (!positivePid(item)) throw new ValidationError(field, null, localizedErrorText`题目列表无效。`);
        pids.push(item);
    }
    return pids;
}

function practicePids(dag: unknown): number[] {
    if (!Array.isArray(dag)) throw new ValidationError('dag', null, localizedErrorText`练习的阶段数据无效。`);
    const pids: number[] = [];
    for (const node of dag) {
        if (!isRecord(node)) throw new ValidationError('dag', null, localizedErrorText`练习的阶段数据无效。`);
        pids.push(...readPidList(node.pids, 'dag'));
        if (node.sections == null) continue;
        if (!Array.isArray(node.sections)) throw new ValidationError('dag', null, localizedErrorText`练习的阶段数据无效。`);
        for (const section of node.sections) {
            if (!isRecord(section)) throw new ValidationError('dag', null, localizedErrorText`练习的阶段数据无效。`);
            if (section.pids == null) continue;
            pids.push(...readPidList(section.pids, 'dag'));
        }
    }
    return pids;
}

/** Exam draws still verify against the whole pool, not one student's frozen paper. */
function containerPids(type: TeachType, doc: TeachDoc): number[] {
    if (type === 'practice') return practicePids('dag' in doc ? doc.dag : undefined);
    if (doc.pids == null) return [];
    return readPidList(doc.pids, 'pids');
}

function parseAnswers(value: unknown): Record<string, unknown> {
    if (typeof value !== 'string') throw new ValidationError('answers', null, localizedErrorText`答案必须是 JSON 文本。`);
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        throw new ValidationError('answers', null, localizedErrorText`答案不是合法的 JSON。`);
    }
    if (!isRecord(parsed)) throw new ValidationError('answers', null, localizedErrorText`答案必须是对象。`);
    return parsed;
}

function invalidCode(detail: LocalizedErrorText): never {
    throw new ValidationError('code', null, detail);
}

function parseCode(value: unknown): string {
    if (typeof value !== 'string' || !value) invalidCode(localizedErrorText`请填写代码。`);
    return value.replace(/\r\n/g, '\n');
}

function parseLang(value: unknown): string {
    if (typeof value !== 'string' || !value) throw new ValidationError('lang', null, localizedErrorText`请选择语言。`);
    return value;
}

function problemKindOf(pdoc: { problemKind?: unknown }) {
    try {
        return effectiveProblemKind(pdoc);
    } catch (error) {
        if (error instanceof TypeError) throw new ValidationError('pid', null, localizedErrorText`这道题的题型无效。`);
        throw error;
    }
}

function domainLangs(handler: Handler): unknown {
    return (handler.domain as { langs?: unknown } | undefined)?.langs;
}

function sourceReference(pdoc: { reference?: unknown }): { domainId: string; pid: string | number } | null {
    if (pdoc.reference == null) return null;
    if (!isRecord(pdoc.reference)) throw localizeError(new NotFoundError(), '题目不存在');
    const sourceDomain = pdoc.reference.domainId;
    const sourcePid = pdoc.reference.pid;
    const pidOk = (typeof sourcePid === 'number' && Number.isSafeInteger(sourcePid) && sourcePid > 0)
        || (typeof sourcePid === 'string' && sourcePid.length > 0);
    if (typeof sourceDomain !== 'string' || !sourceDomain || !pidOk) throw localizeError(new NotFoundError(), '题目不存在');
    return { domainId: sourceDomain, pid: sourcePid };
}

interface LoadedVerifyProblem {
    pdoc: { config?: unknown; problemKind?: unknown };
    /** Present only for a referenced problem. '' means the source domain sets no limit. */
    sourceDomainLangs?: unknown;
}

/** Config lives on the referenced problem. Source-domain langs join the current domain, as in problem prepare. */
async function problemForVerify(domainId: string, pid: number): Promise<LoadedVerifyProblem> {
    const local = await problem.get(domainId, pid, undefined, true);
    if (!local) throw localizeError(new NotFoundError(), '题目不存在');
    const reference = sourceReference(local);
    if (!reference) return { pdoc: local };
    const sourceDomain = await domain.get(reference.domainId);
    const source = await problem.get(reference.domainId, reference.pid, undefined, true);
    if (!sourceDomain || !source) throw new ProblemNotFoundError(reference.domainId, reference.pid);
    return {
        pdoc: { ...local, config: source.config },
        sourceDomainLangs: sourceDomain.langs,
    };
}

function rejectStructuredCode(error: unknown, stage: 'parse' | 'record'): never {
    if (error instanceof ValidationError) throw error;
    const text = getProblemConfigErrorText(error);
    if (text) invalidCode(text);
    if (stage === 'record' && (!(error instanceof Error) || !error.message.includes('submission language mismatch'))) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw localizeErrorParameter(
        new ValidationError('code', null, message),
        2,
        'The structured answer is invalid: {0}',
        message,
    );
}

async function loadVerifyProblem(handler: Handler, attempt: Attempt, raw: Record<string, unknown>) {
    if (attempt.domainId === '-') throw new ValidationError('domainId', null, localizedErrorText`域无效。`);
    if (!attempt.uid) throw new PermissionError();
    const actor = actorOf(handler);
    const type = teachRouteType(raw.type);
    const id = teachRouteId(raw.id);
    const pid = parsePid(raw.pid);
    attempt.type = type;
    attempt.id = id.toHexString();
    attempt.pid = pid;
    const { doc } = await assertTeachPaperCapability(attempt.domainId, actor, type, id, 'verify_set', '你没有这个题目集的验题权限。');
    if (!containerPids(type, doc).includes(pid)) {
        throw new ValidationError('pid', null, localizedErrorText`这道题不在这个题目集里。`);
    }
    const loaded = await problemForVerify(attempt.domainId, pid);
    const kind = problemKindOf(loaded.pdoc);
    attempt.kind = kind;
    return { doc, loaded, actor, pid, kind };
}

async function runObjective(handler: Handler, attempt: Attempt, raw: Record<string, unknown>): Promise<void> {
    const { loaded } = await loadVerifyProblem(handler, attempt, raw);
    const graded = gradeVerifyObjective(loaded.pdoc, parseAnswers(raw.answers));
    logAttempt(attempt, 'graded');
    handler.response.body = { results: graded.results, skipped: graded.skipped };
}

async function runSubmit(handler: Handler, attempt: Attempt, raw: Record<string, unknown>): Promise<void> {
    const { doc, loaded, actor, pid, kind } = await loadVerifyProblem(handler, attempt, raw);
    const config = parseProblemConfigObject(loaded.pdoc);
    const lang = resolveVerifySubmitLanguage({ kind, config }, parseLang(raw.lang), setting.langs, {
        contestLangs: doc.langs,
        domainLangs: domainLangs(handler),
        sourceDomainLangs: loaded.sourceDomainLangs,
    });
    const code = parseCode(raw.code);
    const lengthLimit = system.get('limit.codelength') || 128 * 1024;
    if (code.length > lengthLimit) invalidCode(localizedErrorText`代码超过长度限制。`);
    const structured = kind === 'function' || kind === 'program_fill';
    if (structured) {
        try {
            parseStructuredRegionSubmission(kind, config.template, code);
        } catch (error) {
            rejectStructuredCode(error, 'parse');
        }
    }
    await handler.limitRate('add_record', 60, system.get('limit.submission_user'), '{{user}}');
    await handler.limitRate('add_record', 60, system.get('limit.submission'));
    let rid: unknown;
    try {
        rid = await record.add(attempt.domainId, pid, actor._id, lang, code, true, { type: 'verify' });
    } catch (error) {
        if (structured) rejectStructuredCode(error, 'record');
        throw error;
    }
    if (!(rid instanceof ObjectId)) throw new ValidationError('rid', null, localizedErrorText`验题记录没有创建。`);
    logAttempt(attempt, 'submitted');
    handler.response.body = { rid: rid.toHexString() };
}

class TeachVerifyObjectiveHandler extends Handler {
    async post(raw: unknown) {
        const attempt = begin(this);
        try {
            await runObjective(this, attempt, readRaw(raw));
        } catch (error) {
            logAttempt(attempt, error instanceof Error ? error.name : 'error');
            throw error;
        }
    }
}

class TeachVerifySubmitHandler extends Handler {
    async post(raw: unknown) {
        const attempt = begin(this);
        try {
            await runSubmit(this, attempt, readRaw(raw));
        } catch (error) {
            logAttempt(attempt, error instanceof Error ? error.name : 'error');
            throw error;
        }
    }
}

export async function apply(ctx: {
    Route: (name: string, path: string, HandlerClass: new (...args: unknown[]) => Handler) => void;
}): Promise<void> {
    ctx.Route('teach_verify_objective', '/teach/:type/:id/verify/objective', TeachVerifyObjectiveHandler);
    ctx.Route('teach_verify_submit', '/teach/:type/:id/verify/submit', TeachVerifySubmitHandler);
}
