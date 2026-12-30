import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { isRecord } from '@hydrooj/common';
import { examLoadTrace } from './exam-load';

interface Identity { sid: string; domainId: string; uid: number; vigilSessionId: string }
type Stage = 'selectorVisible' | 'waitingVisible' | 'roundOpened';
interface Page {
    trace: string;
    page: number;
    stage: Stage;
    domainId: string;
    uid: number;
    tid: string;
    sessionTag: string;
    bindingEpoch: number;
}

const issued = new Map<string, { view: Page; machine: string; expires: number; started: number }>();
const tag = (s: string) => createHash('sha256').update(s).digest('hex');

export function vigilSessionTag(session: string) {
    return tag(`vigil-page:${session}`);
}

export function clientPageBinding(identity: Identity, row: unknown) {
    if (!identity.sid || !identity.vigilSessionId || !identity.uid || !isRecord(row)
        || row.vigilSessionId !== identity.vigilSessionId || row.domainId !== identity.domainId || row.uid !== identity.uid
        || row.active !== true || !(row.expiresAt instanceof Date) || !(row.expiresAt.getTime() > Date.now())
        || typeof row.bindingEpoch !== 'number' || !Number.isSafeInteger(row.bindingEpoch) || row.bindingEpoch < 1
        || typeof row.machineId !== 'string' || !row.machineId) return null;
    return {
        machineId: row.machineId, bindingEpoch: row.bindingEpoch, trace: examLoadTrace(identity.sid),
        tid: row.contestId instanceof ObjectId ? row.contestId.toHexString() : '',
        sessionTag: vigilSessionTag(identity.vigilSessionId),
    };
}

/** One rendered document per launch. A new document supersedes late callbacks from its predecessor. */
export function pendingVigilPage(identity: Identity, workspace: unknown, row: unknown, started = Date.now()): Page | null {
    const target = clientPageBinding(identity, row);
    if (!target) return null;
    let stage: Stage = 'selectorVisible';
    let tid = '';
    if (workspace !== null) {
        if (!isRecord(workspace) || workspace.mode !== 'client' || !target.tid || workspace.tid !== target.tid
            || !isRecord(workspace.window) || (isRecord(workspace.locked) && workspace.locked.reason === 'client_only')) return null;
        tid = target.tid;
        const obscured = isRecord(workspace.examControl) && workspace.examControl.obscurePaper === true;
        stage = workspace.locked === null && !obscured && typeof workspace.window.startAt === 'string'
            && Number.isFinite(Date.parse(workspace.window.startAt)) ? 'roundOpened' : 'waitingVisible';
    }
    const { trace, sessionTag, bindingEpoch } = target;
    const previous = issued.get(trace);
    if (!Number.isSafeInteger(started) || (previous && started < previous.started)) return null;
    const view = {
        trace, page: Math.max(started, (previous?.view.page ?? 0) + 1), stage, domainId: identity.domainId, uid: identity.uid,
        tid, sessionTag, bindingEpoch,
    };
    issued.delete(trace);
    const now = Date.now();
    for (const [key, item] of issued) {
        if (item.expires > now && issued.size < 4096) break;
        issued.delete(key);
    }
    issued.set(trace, { view, started, machine: tag(target.machineId), expires: now + 120000 });
    return { ...view };
}

/**
 * Only an authorized exam template may replace the active document.
 * A print or discussion view alone never establishes that a round has opened.
 */
export function pendingVigilSection(identity: Identity, section: unknown, row: unknown, started = Date.now()) {
    if (!isRecord(section) || section.enabled !== true || section.previewMode !== false
        || typeof section.contentTemplate !== 'string' || !section.contentTemplate) return null;
    const control = isRecord(section.examControl) && section.examControl.tid === section.tid
        ? section.examControl : null;
    return pendingVigilPage(identity, {
        mode: 'client', tid: section.tid, locked: null, examControl: control,
        window: { startAt: control?.roundState === 'open' && control.obscurePaper === false ? control.startedAt : null },
    }, row, started);
}

export function resolveVigilPage(raw: unknown, identity: Identity, row: unknown) {
    const target = clientPageBinding(identity, row);
    if (!target || !isRecord(raw)) return null;
    const pending = issued.get(target.trace);
    if (!pending || pending.expires <= Date.now() || pending.machine !== tag(target.machineId)) return null;
    const { view } = pending;
    if (view.domainId !== identity.domainId || view.uid !== identity.uid || view.sessionTag !== target.sessionTag
        || view.bindingEpoch !== target.bindingEpoch || (view.stage !== 'selectorVisible' && view.tid !== target.tid)
        || Object.keys(raw).length !== Object.keys(view).length
        || Object.entries(view).some(([key, value]) => raw[key] !== value)) return null;
    const { trace, page, stage, domainId, uid, tid, bindingEpoch } = view;
    return { sessionId: identity.vigilSessionId, machineId: target.machineId, domainId, uid, tid, bindingEpoch, trace, page, stage };
}
