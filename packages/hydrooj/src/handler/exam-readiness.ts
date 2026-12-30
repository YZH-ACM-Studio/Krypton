import { ObjectId } from 'mongodb';
import { PRIV, readStoredSetConfig, storedSetConfigOrNull } from '@hydrooj/common';
import type { Context } from '../context';
import { localizeError, localizedErrorText, PermissionError, ValidationError } from '../error';
import { examAttemptsUsed, isExamPaperFinalized, legacyExamRoundId } from '../lib/exam-paper';
import { assertTeachAccess } from '../lib/teach-access';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import * as contest from '../model/contest';
import { decideReadiness, parseApproval } from '../model/exam-readiness';
import { type ReadinessMode, type ReadinessReads, ReadinessRepository } from '../model/exam-readiness-store';
import db from '../service/db';
import { Handler } from '../service/server';
import { readinessOnVigil, readinessPollOnVigil } from '../service/vigil-bridge';

function contestForCheck(domain: string, tid: ObjectId, reads: ReadinessReads = {}) {
    reads.contest ??= contest.get(domain, tid);
    return reads.contest;
}

export const readiness = new ReadinessRepository(db, readinessOnVigil, async (domainId, tid, uid, reads) => {
    const doc = await contestForCheck(domainId, tid, reads);
    if (!doc || storedSetConfigOrNull(doc)) return null;
    let status: Awaited<ReturnType<typeof contest.getStatus>> | null;
    if (reads?.uids?.length) {
        reads.statuses ??= (async () => {
            const rows = await contest.getMultiStatus(domainId, { docId: tid, uid: { $in: reads.uids } }).toArray();
            return new Map(rows.map((row) => [row.uid, row]));
        })();
        status = ((await reads.statuses).get(uid) as typeof status) ?? null;
    } else {
        status = await contest.getStatus(domainId, tid, uid);
    }
    if (doc.rule !== 'exam') return { roundId: legacyExamRoundId(status), roundNo: 1 };
    return {
        issued: !!status?.startAt,
        roundId: isExamPaperFinalized(status) ? null : legacyExamRoundId(status),
        roundNo: examAttemptsUsed(status) + 1,
    };
}, async (domainId, tid, reads) => {
    const doc = await contestForCheck(domainId, tid, reads);
    if (!doc) throw new ValidationError('target_changed', null, localizedErrorText`考试已变更，请刷新后重试。`);
    return { settings: readStoredSetConfig(doc).settings, endAt: doc.endAt };
}, readinessPollOnVigil);

/** The bound HTTP session is authenticated before entering this scope. */
export async function withStudentReadiness(
    owner: { domainId: string; tid: ObjectId; uid: number; sid: string; sessionId: string },
    mode: ReadinessMode, next: () => Promise<void>,
) {
    return readiness.withStudent(owner, mode, next);
}

function accessFor(handler: Handler) {
    const domainId = teachDomainId(handler);
    const type = teachRouteType(handler.request.params.type);
    const tid = teachRouteId(handler.request.params.id);
    if (type === 'practice') throw new ValidationError('type', null, localizedErrorText`练习没有开卷检查。`);
    const authorize = async () => {
        const { access } = await assertTeachAccess(domainId, handler.user, type, tid, 'approve_open_exception', {
            message: '你没有本场批准例外开卷的权限。',
        });
        if (!access.canApproveOpenException) throw localizeError(new PermissionError(), '批准例外开卷需要本场查看权限。');
    };
    return { domainId, tid, authorize };
}

function unavailable(): never {
    throw new ValidationError('target_changed', null, localizedErrorText`当前考生没有可审批的检查，请刷新名单。`);
}

export class ReadinessViewHandler extends Handler {
    async get() {
        const { domainId, tid, authorize } = accessFor(this);
        await authorize();
        const uid = Number(this.request.params.uid);
        const sessionId: unknown = this.request.query.sessionId;
        if (!Number.isSafeInteger(uid) || uid < 1 || typeof sessionId !== 'string' || !/^[\w.:-]{1,128}$/.test(sessionId)) unavailable();
        const scope = await readiness.prepare({ domainId, tid, uid, sessionId });
        if (!scope || !await scope.revalidate()) unavailable();
        await authorize();
        const { target, policy, intent, controlVersion, frame } = scope.current;
        const decision = decideReadiness({ ...scope.current, now: Date.now() });
        this.response.body = {
            target, intent, policyRev: policy.revision, controlVersion, required: policy.required, items: frame?.items ?? [],
            action: decision.action, blocking: decision.blocking, warnings: decision.warnings, excepted: decision.excepted,
        };
    }
}

export class ReadinessApprovalHandler extends Handler {
    async get() {
        const { domainId, tid, authorize } = accessFor(this);
        await authorize();
        const { before, uid } = this.request.query;
        if (before !== undefined && (typeof before !== 'string' || !/^[a-f0-9]{24}$/.test(before))) throw new ValidationError('before');
        if (uid !== undefined && (typeof uid !== 'string' || !/^[1-9][0-9]*$/.test(uid) || !Number.isSafeInteger(Number(uid)))) {
            throw new ValidationError('uid');
        }
        const page = await readiness.activeCandidates(domainId, tid, before ? new ObjectId(before) : undefined, uid ? Number(uid) : undefined);
        await authorize();
        this.response.body = page;
    }

    async post() {
        const { domainId, tid, authorize } = accessFor(this);
        await authorize();
        const command = parseApproval(this.request.body, this.user._id);
        const { uid, sessionId } = command.target;
        if (command.target.domainId !== domainId || command.target.tid !== tid.toHexString()) unavailable();
        const scope = await readiness.prepare({ domainId, tid, uid, sessionId });
        if (!scope) unavailable();
        const grant = await readiness.approve(scope, command, authorize);
        this.response.body = { operationId: grant.operationId, approvedAt: grant.approvedAt, items: grant.items };
    }
}

export async function apply(ctx: Context) {
    await readiness.indexes();
    ctx.Route('teach_readiness', '/teach/:type/:id/readiness/:uid', ReadinessViewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_readiness_approval', '/teach/:type/:id/readiness', ReadinessApprovalHandler, PRIV.PRIV_USER_PROFILE);
}
