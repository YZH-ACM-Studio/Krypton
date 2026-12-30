import { isPlainObject } from './object-guards';
import { parseVigilNotice, type VigilNotice } from './vigil-runtime';
import { bool, choice, distinct, fail, id, int, label, list, record } from './vigil-wire';

export interface ProctorSelection {
    machineId: string;
    expectedSessionId: string;
    bindingEpoch: number;
}

export type VigilProctorRequest =
    | { action: 'send'; notice: VigilNotice; reason: string } & Partial<ProctorSelection>
    | { action: 'summary' | 'retry'; noticeId: string }
    | { action: 'notices'; before?: string }
    | { action: 'diagnostic' } & ProctorSelection
    | { action: 'collect'; reason: string } & ProctorSelection;

function selected(row: Record<string, unknown>): ProctorSelection {
    return { machineId: id(row.machineId), expectedSessionId: id(row.expectedSessionId), bindingEpoch: int(row.bindingEpoch) };
}

function noticeFor(value: unknown, tid: string, now = 0) {
    const notice = parseVigilNotice(value, now);
    if (notice.tid !== tid) return fail();
    return notice;
}

export function parseVigilProctorRequest(raw: unknown, tid: string, now: number): VigilProctorRequest {
    if (!isPlainObject(raw)) return fail();
    const target = 'machineId expectedSessionId bindingEpoch';
    const action = choice(raw.action, ['send', 'summary', 'retry', 'notices', 'diagnostic', 'collect']);
    if (action === 'notices') {
        const row = record(raw, 'action', 'before');
        return { action, ...('before' in row && { before: id(row.before) }) };
    }
    if (action === 'summary' || action === 'retry') return { action, noticeId: id(record(raw, 'action noticeId').noticeId) };
    if (action === 'diagnostic') return { action, ...selected(record(raw, `action ${target}`)) };
    if (action === 'collect') {
        const row = record(raw, `action reason ${target}`);
        return { action, reason: label(row.reason, 256), ...selected(row) };
    }
    const notice = noticeFor(raw.notice, tid, now);
    const one = notice.audience === 'one';
    const row = record(raw, one ? `action notice reason ${target}` : 'action notice reason');
    return { action, notice, reason: label(row.reason, 256), ...(one && selected(row)) };
}

export function parseProctorAuthorization(raw: unknown) {
    const row = record(raw, 'actorUid domainId tid noticeId');
    return { actorUid: int(row.actorUid), domainId: id(row.domainId), tid: id(row.tid), noticeId: id(row.noticeId) };
}

function moment(raw: unknown) {
    if (typeof raw !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(raw)
        || !Number.isFinite(Date.parse(raw))) return fail();
    return raw;
}

export function parseVigilNoticeList(raw: unknown, tid: string) {
    const data = record(raw, 'items nextBefore');
    const items = distinct(list(data.items, (item) => {
        const entry = record(item, 'notice createdAt');
        return { notice: noticeFor(entry.notice, tid), createdAt: moment(entry.createdAt) };
    }, 30, 0), (row) => row.notice.noticeId);
    const nextBefore = data.nextBefore === null ? null : id(data.nextBefore);
    if (nextBefore && nextBefore !== items.at(-1)?.notice.noticeId) return fail();
    return { items, nextBefore };
}

const transports = ['sent', 'offline', 'unsupported', 'unknown', 'failed', 'queued'] as const;
const receipts = [...transports, 'displayed', 'closed', 'acknowledged', 'answered', 'expired'] as const;

function participant(raw: unknown) {
    const row = record(raw, 'uid machineId sessionId state transport optionId displayed closed retryable', 'name studentId');
    const state = choice(row.state, receipts);
    const transport = choice(row.transport, transports);
    const retryable = bool(row.retryable);
    const displayed = bool(row.displayed);
    const closed = bool(row.closed);
    const optionId = row.optionId === null ? null : id(row.optionId);
    if ((state === 'answered') !== !!optionId || (state === 'closed' && !closed)
        || (!displayed && (state === 'displayed' || state === 'answered' || state === 'acknowledged'))) return fail();
    const machineId = row.machineId === null ? null : id(row.machineId);
    const sessionId = row.sessionId === null ? null : id(row.sessionId);
    if (retryable && (displayed || closed || !machineId || !sessionId || state !== transport
        || !['offline', 'failed', 'unsupported'].includes(transport))) return fail();
    if (transport !== 'unsupported' && (!machineId || !sessionId)) return fail();
    return {
        uid: int(row.uid), state, transport, retryable, displayed, closed, optionId, machineId, sessionId,
        ...('name' in row && { name: label(row.name, 256) }), ...('studentId' in row && { studentId: label(row.studentId, 256) }),
    };
}

export function parseVigilNoticeSummary(raw: unknown, tid: string, noticeId: string) {
    const data = record(raw, 'notice students counts options');
    const notice = noticeFor(data.notice, tid);
    if (notice.noticeId !== noticeId || !isPlainObject(data.options)) return fail();
    const students = distinct(list(data.students, participant, 100000, 0), (row) => String(row.uid));
    const stats = { targets: students.length, sent: 0, offline: 0, unsupported: 0, unknown: 0, failed: 0, queued: 0,
        unread: 0, displayed: 0, closed: 0, acknowledged: 0, answered: 0, expired: 0 };
    const options: Record<string, number> = Object.fromEntries((notice.options ?? []).map((row) => [row.id, 0]));
    for (const student of students) {
        stats[student.transport]++;
        if (student.displayed) stats.displayed++;
        else if (student.transport === 'sent') stats.unread++;
        if (student.closed) stats.closed++;
        if (student.state === 'answered') {
            if (!student.optionId || !Object.hasOwn(options, student.optionId)) return fail();
            options[student.optionId]++;
            stats.answered++;
        } else if (student.state === 'acknowledged') {
            if (notice.kind !== 'confirm') return fail();
            stats.acknowledged++;
        } else if (student.state === 'expired') stats.expired++;
        if (student.state === 'failed' && student.transport !== 'failed') stats.failed++;
    }
    const counts = record(data.counts, Object.keys(stats).join(' '));
    const results = data.options;
    if (Object.keys(results).length !== Object.keys(options).length
        || Object.entries(options).some(([key, n]) => results[key] !== n)
        || Object.entries(stats).some(([key, n]) => counts[key] !== n)) return fail('inconsistent_vigil_notice');
    return { notice, students, counts: stats, options };
}

export type VigilNoticeSummary = ReturnType<typeof parseVigilNoticeSummary>;
export type VigilNoticeList = ReturnType<typeof parseVigilNoticeList>;

function report(raw: unknown, manual: boolean) {
    const row = record(raw, 'buildId policyRev trigger stage errorCode durationMs queued queuedAt memoryMiB firstAt lastAt occurrences');
    const trigger = choice(row.trigger, ['manual', 'first_paint_timeout', 'stream_failures', 'abnormal_exit']);
    const stage = choice(row.stage, ['boot', 'entry', 'workspace', 'screen', 'camera', 'upload', 'runtime']);
    const errorCode = choice(row.errorCode, ['ok', 'first_paint_timeout', 'encoder_failed', 'publish_failed',
        'unexpected_exit', 'oom', 'watchdog', 'renderer_crash', 'transfer_stalled']);
    const firstAt = moment(row.firstAt);
    if ((row.queued === null) !== (row.queuedAt === null)) return fail();
    const lastAt = moment(row.lastAt);
    if ((trigger === 'manual') !== manual || (!manual && errorCode === 'ok') || Date.parse(lastAt) < Date.parse(firstAt)) return fail();
    return {
        buildId: id(row.buildId), policyRev: int(row.policyRev), stage, trigger, errorCode,
        durationMs: int(row.durationMs, 604800000, 0), queued: row.queued === null ? null : int(row.queued, 10000000, 0),
        queuedAt: row.queuedAt === null ? null : moment(row.queuedAt),
        memoryMiB: int(row.memoryMiB, 1048576, 0), occurrences: int(row.occurrences), firstAt, lastAt,
    };
}

export function parseVigilDiagnosticView(raw: unknown) {
    const row = record(raw, 'state faults', 'summary');
    const state = choice(row.state, ['idle', 'queued', 'accepted', 'unknown', 'sent', 'offline', 'failed', 'no_data', 'received']);
    if ((state === 'received') !== ('summary' in row)) return fail();
    return {
        state, faults: list(row.faults, (item) => report(item, false), 12, 0),
        ...(state === 'received' && { summary: report(row.summary, true) }),
    };
}

export type VigilDiagnosticView = ReturnType<typeof parseVigilDiagnosticView>;
