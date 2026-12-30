import {
    parseProctorAuthorization, parseVigilDiagnosticView, parseVigilNoticeList, parseVigilNoticeSummary, parseVigilProctorRequest,
    parseVigilWallRequest, parseVigilWallScope, parseVigilWallView, PRIV, type VigilProctorRequest,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { Context, Handler, OplogModel, PermissionError, requireServiceToken, UserModel, ValidationError } from 'hydrooj';
import { ObjectId } from 'mongodb';
import * as document from '../model/document';
import { proctorOnVigil, VigilHttpError } from '../service/vigil-bridge';

const logger = new Logger('vigil-proctor');

function contestId(raw: unknown) {
    if (typeof raw !== 'string' || !/^[a-f0-9]{24}$/u.test(raw)) throw new ValidationError('tid');
    return raw;
}

async function proctorExam(domainId: string, tid: string, siteDashboard: boolean) {
    const filter = { docType: document.TYPE_CONTEST, docId: new ObjectId(contestId(tid)) };
    const options = { projection: { domainId: 1, vigilEnabled: 1, liveEnabled: 1, cameraEnabled: 1 } };
    // Only the site-wide administrator dashboard links across domains.
    const local = await document.coll.findOne({ ...filter, domainId }, options);
    const doc = local ?? (siteDashboard ? await document.coll.findOne(filter, options) : null);
    return doc?.vigilEnabled ? doc : null;
}

export async function authorizeWall(raw: unknown) {
    const scope = parseVigilWallScope(raw);
    const [doc, actor] = await Promise.all([
        proctorExam(scope.domainId, scope.tid, false),
        UserModel.getById(scope.domainId, scope.viewerUid),
    ]);
    const allowed = !!(doc && doc.domainId === scope.domainId && doc.liveEnabled !== false && actor && !actor.isVirtual
        && actor._id === scope.viewerUid && actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM));
    return { ...scope, allowed };
}

export class VigilWallHandler extends Handler {
    async post() {
        if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.isVirtual) throw new PermissionError();
        const tid = contestId(this.request.params.tid);
        let request: ReturnType<typeof parseVigilWallRequest>;
        try {
            request = parseVigilWallRequest(this.request.body);
        } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            throw new ValidationError('selection');
        }
        const doc = await proctorExam(this.domain._id, tid, true);
        if (!doc || (request.action !== 'release' && doc.liveEnabled === false)) throw new PermissionError();
        if ('selection' in request && doc.cameraEnabled === false && request.selection.some((track) => track.kind === 'camera')) {
            throw new PermissionError();
        }
        const scope = { domainId: doc.domainId, tid, viewerUid: this.user._id };
        this.response.addHeader('Cache-Control', 'private, no-store');
        try {
            const view = parseVigilWallView(await proctorOnVigil('wall', { ...scope, ...request }));
            if (request.action === 'replace' || request.action === 'release') {
                await OplogModel.log(this, 'vigil.wall', {
                    ...scope, action: request.action, local: view.local, used: view.used, pageId: request.pageId,
                });
            }
            this.response.body = view;
        } catch (error) {
            logger.warn('wall action=%s tid=%s uid=%d page=%s failure=%s',
                request.action, tid, this.user._id, request.pageId, error instanceof VigilHttpError ? error.detailReason : 'unknown');
            if (!(error instanceof VigilHttpError)) throw error;
            if (error.status === 403) throw new PermissionError();
            if (error.status !== 409) throw error;
            this.response.status = 409;
            this.response.body = { reason: error.detailReason, remaining: error.remaining };
        }
    }
}

export async function authorizeProctor(raw: unknown) {
    const scope = parseProctorAuthorization(raw);
    const [doc, actor] = await Promise.all([
        proctorExam(scope.domainId, scope.tid, false),
        UserModel.getById(scope.domainId, scope.actorUid),
    ]);
    return {
        ...scope, allowed: !!(doc && doc.domainId === scope.domainId && actor && !actor.isVirtual
            && actor._id === scope.actorUid && actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)),
    };
}

class NoticeAuthorizationHandler extends Handler {
    noCheckPermView = true;

    async prepare() {
        requireServiceToken(this, 'vigil');
    }

    async post() {
        this.response.body = await authorizeProctor(this.request.body);
    }
}

export class VigilProctorHandler extends Handler {
    async post() {
        if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || this.user.isVirtual) throw new PermissionError();
        const tid = contestId(this.request.params.tid);
        let request: VigilProctorRequest;
        try {
            request = parseVigilProctorRequest(this.request.body, tid, Date.now());
        } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            throw new ValidationError('proctor');
        }
        const doc = await proctorExam(this.domain._id, tid, true);
        if (!doc) throw new PermissionError();
        const scope = { domainId: doc.domainId, tid, actorUid: this.user._id };
        const key = 'notice' in request ? request.notice.noticeId : 'noticeId' in request ? request.noticeId
            : 'machineId' in request ? request.machineId : '-';
        this.response.addHeader('Cache-Control', 'private, no-store');
        try {
            const result = await proctorOnVigil('proctor', { ...scope, ...request });
            const view = request.action === 'notices' ? parseVigilNoticeList(result, tid)
                : request.action === 'collect' || request.action === 'diagnostic' ? parseVigilDiagnosticView(result)
                    : parseVigilNoticeSummary(result, tid, key);
            if (request.action === 'send' || request.action === 'retry' || request.action === 'collect') {
                await OplogModel.log(this, 'vigil.proctor', {
                    tid, targetDomainId: scope.domainId, action: request.action, key,
                    targets: 'counts' in view ? view.counts.targets : 1,
                });
            }
            this.response.body = view;
        } catch (error) {
            logger.warn('proctor action=%s tid=%s uid=%d target=%s failure=%s',
                request.action, tid, scope.actorUid, key, error instanceof VigilHttpError ? error.detailReason : 'invalid_response');
            if (!(error instanceof VigilHttpError)) throw error;
            if (error.status === 403) throw new PermissionError();
            if (error.status !== 409 && error.status !== 404) throw error;
            this.response.status = error.status;
            this.response.body = { reason: error.detailReason };
        }
    }
}

class WallAuthorizationHandler extends Handler {
    noCheckPermView = true;
    async prepare() {
        requireServiceToken(this, 'vigil');
    }

    async post() {
        this.response.body = await authorizeWall(this.request.body);
    }
}

export async function apply(ctx: Context) {
    ctx.Route('admin_vigil_proctor', '/api/admin/vigil/exams/:tid/proctor', VigilProctorHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('vigil_notice_authorize', '/api/vigil/notice-authorize', NoticeAuthorizationHandler);
    ctx.Route('admin_vigil_wall', '/api/admin/vigil/exams/:tid/wall', VigilWallHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('vigil_wall_authorize', '/api/vigil/wall-authorize', WallAuthorizationHandler);
}
