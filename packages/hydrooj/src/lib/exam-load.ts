import { createHash } from 'node:crypto';
import { isRecord } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import type { Handler } from '@hydrooj/framework';

const logger = new Logger('exam-load');

// Sessions are request-local objects. Timing markers must never be persisted in the token or cookie.
const sessionWrites = new WeakMap<object, { trace: string; page?: number }>();

/** Correlates one launch and its reloads without retaining the client session key. */
export function examLoadTrace(sid: string) {
    return createHash('sha256').update('exam-load:').update(sid).digest('hex').slice(0, 16);
}

export function logExamLaunch(session: object, sid: string, version: string, phases: Record<string, number>) {
    const client = /^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) ? version : 'unknown';
    const trace = examLoadTrace(sid);
    sessionWrites.set(session, { trace });
    logger.info('trace=%s stage=launch client=%s ms=%s', trace, client, JSON.stringify(phases));
}

export function beginExamSessionWrite(session: object) {
    const marker = sessionWrites.get(session);
    if (!marker) return undefined;
    sessionWrites.delete(session);
    const start = performance.now();
    let saved: number | undefined;
    return {
        persisted() { saved = performance.now(); },
        finish(success: boolean) {
            const end = performance.now();
            const result = success ? 'ok' : saved === undefined ? 'session_failed' : 'cookie_failed';
            logger.info('trace=%s page=%s stage=session result=%s persistMs=%d cookieMs=%s',
                marker.trace, marker.page ?? 'launch', result, Math.round((saved ?? end) - start),
                saved === undefined ? 'none' : Math.round(end - saved));
        },
    };
}

class ExamPageTiming {
    constructor(readonly trace: string, readonly page: number) {}

    async measureRender(render: () => Promise<string>) {
        const start = performance.now();
        let result = 'failed';
        try {
            const html = await render();
            result = 'ok';
            return html;
        } finally {
            logger.info('trace=%s page=%d stage=render result=%s renderMs=%d totalMs=%d',
                this.trace, this.page, result, Math.round(performance.now() - start), Date.now() - this.page);
        }
    }
}

/** Use the existing per-request framework clocks. Keep the marker outside the student's workspace data. */
export function logExamWorkspace(handler: Handler, route: 'entry' | 'paper') {
    const { request, response, args, session } = handler;
    if (request.method !== 'get' || request.json || request.querystring || !session?.sessionId
        || session.examContestId !== request.params?.tid || typeof session.sessionId !== 'string') return undefined;
    const trace = examLoadTrace(session.sessionId);
    const page: number = args.__start;
    const result = response.redirect ? 'redirect' : 'workspace';
    sessionWrites.set(session, { trace, page });
    logger.info('trace=%s page=%d stage=%s result=%s gateMs=%d prepareMs=%d handlerMs=%d beforeRenderMs=%d',
        trace, page, route, result, args.__prepare - page, args.__prepareDone - args.__prepare, args.__methodDone - args.__method, Date.now() - page);
    return !response.redirect && response.body?.workspace?.mode === 'client' ? new ExamPageTiming(trace, page) : undefined;
}

const browserPhases = ['waiting', 'left', 'visible', 'entry_error', 'module_error', 'render_error', 'runtime_error', 'rejection'];
const metrics = [
    'redirect', 'request', 'response', 'received', 'probe', 'entry', 'load', 'contentPaint',
    'assetMax', 'assetEnd', 'workspace', 'elapsed',
] as const;

/** A browser report is diagnostic only. Never forward arbitrary fields or strings to the logger. */
export function readExamLoad(raw: unknown, sid: string) {
    if (!isRecord(raw) || !sid || Object.keys(raw).length !== metrics.length + 6) return null;
    const { trace, page, phase, navigation, release, assetErrors } = raw;
    if (trace !== examLoadTrace(sid) || typeof page !== 'number' || !Number.isSafeInteger(page) || page <= 0
        || typeof phase !== 'string' || !browserPhases.includes(phase)
        || typeof navigation !== 'string' || !['navigate', 'reload', 'back_forward', 'unknown'].includes(navigation)
        || typeof release !== 'string' || !/^(?:local|[0-9a-f]{40})$/.test(release)
        || typeof assetErrors !== 'number' || !Number.isSafeInteger(assetErrors) || assetErrors < 0 || assetErrors > 10000) {
        return null;
    }
    const ms: Record<string, number | null> = {};
    for (const key of metrics) {
        const value = raw[key];
        if (value === null) ms[key] = null;
        else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 86_400_000) ms[key] = value;
        else return null;
    }
    if (ms.elapsed === null || ms.probe === null || (phase === 'visible' && ms.workspace === null)) return null;
    return { trace, page, phase, navigation, release, assetErrors, ms };
}
