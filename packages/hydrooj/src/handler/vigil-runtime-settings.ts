import { Logger } from '@hydrooj/utils';
import { isRecord, parseVigilSitting, PRIV, type VigilSitting } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { Context, Handler, OplogModel, PermissionError, requireServiceToken, UserModel, ValidationError } from 'hydrooj';
import { localizedErrorText } from '../error';
import type { VigilClientSessionDoc } from '../interface';
import { resolveTeachCapabilitiesForContestDoc } from '../lib/teach-permissions';
import * as contest from '../model/contest';
import { withContestTeamBoundary } from '../model/contest-team-gate';
import type { EndpointSeatBindingDoc } from '../model/endpoint-seat-binding';
import { examClassroomColl } from '../model/exam-classroom';
import { type ExamEventDoc, examEventService } from '../model/exam-event';
import { assertCanManageExamEvent, isExamInfrastructureAdmin } from '../model/exam-event-access';
import { withExamEventBoundary } from '../model/exam-event-boundary';
import { examEventNetworkConfigColl, loadExamTargetRevisionByFrozenRef } from '../model/exam-network-config';
import { examSeatAssignmentService, isExamSeatAssignmentV2 } from '../model/exam-seat-assignment';
import {
    discoverRuntimeTarget, normalizeRuntimeLoadScope, parseBaselineRequest, runtimeDeadline, RuntimeRepository, scopedRuntimeSeat,
    type RuntimeLoadScope, type RuntimeSnapshot,
} from '../model/vigil-runtime-settings';
import db from '../service/db';
import { runtimeOnVigil, VigilHttpError } from '../service/vigil-bridge';
import { readiness } from './exam-readiness';
import { resolveRuntimeStudentWindow } from './vigil-integration';

const logger = new Logger('vigil-runtime-console');

function oid(value: unknown) {
    if (typeof value !== 'string' || !/^[a-f0-9]{24}$/.test(value)) throw new ValidationError('eventId');
    return new ObjectId(value);
}

async function assignedRooms(event: ExamEventDoc) {
    const { domainId, _id, schoolId } = event;
    const publication = await examSeatAssignmentService.getPublication(domainId, _id);
    if (!publication) return [];
    const ref = publication.assignment;
    const doc = await examSeatAssignmentService.getRevision(domainId, _id, ref.revision);
    if (!doc || !doc.schoolId.equals(schoolId) || !doc._id.equals(ref.assignmentId) || doc.fingerprint !== ref.fingerprint) {
        throw new ValidationError('assignment', null, localizedErrorText`请重新核对本场已经发布的排座名单。`);
    }
    return isExamSeatAssignmentV2(doc) ? doc.classrooms.map((room) => room.classroomId) : [doc.classroomId];
}

async function listedTargets({ domainId, _id: eventId, schoolId }: ExamEventDoc) {
    const config = await examEventNetworkConfigColl.findOne({ domainId, eventId });
    if (!config?.target) return [];
    return (await loadExamTargetRevisionByFrozenRef({ domainId, eventId, schoolId, reference: config.target })).endpointIds;
}

async function activeMachineSessions(domainId: string, contestId: ObjectId, machineIds?: string[]) {
    const sessions = await db.collection<VigilClientSessionDoc>('vigil.client_sessions').find({
        domainId, contestId, active: true, expiresAt: { $gt: new Date() },
        ...(machineIds && { machineId: { $in: machineIds } }),
    }, {
        projection: {
            uid: 1, machineId: 1, vigilSessionId: 1, bindingEpoch: 1, ...(!machineIds && { bindingRevision: 1 }),
        },
    }).toArray();
    const byMachine = new Map<string, VigilClientSessionDoc>();
    for (const row of sessions) {
        const previous = byMachine.get(row.machineId);
        if (previous && (previous.vigilSessionId !== row.vigilSessionId || previous.uid !== row.uid
            || previous.bindingEpoch !== row.bindingEpoch)) throw new ValidationError('vigilSessionId');
        byMachine.set(row.machineId, row);
    }
    return byMachine;
}

/** Published rooms, explicit network targets and authorized replacements are independent of the pre-login batch. */
export async function runtimeSeats(event: ExamEventDoc) {
    const { domainId, schoolId, contestId } = event;
    if (!contestId) throw new ValidationError('contestId');
    const [rooms, targets, byMachine] = await Promise.all([
        assignedRooms(event), listedTargets(event), activeMachineSessions(domainId, contestId),
    ]);
    const bindings = await db.collection<EndpointSeatBindingDoc>('exam.endpointSeatBindings').find({
        domainId, schoolId, status: 'active',
        $or: [{ classroomId: { $in: rooms } }, { endpointId: { $in: [...targets, ...byMachine.keys()] } }],
    }, { projection: { endpointId: 1, classroomId: 1, sourceSeatId: 1, revision: 1 } })
        .sort({ classroomId: 1, sourceSeatId: 1, _id: 1 }).limit(1001).toArray();
    if (bindings.length > 1000) throw new ValidationError('machines', null, localizedErrorText`单场检查最多支持 1000 台机器。`);
    const names = await examClassroomColl.find({
        domainId, schoolId, status: 'active', _id: { $in: bindings.map((b) => b.classroomId) },
    }, { projection: { name: 1 } }).toArray();
    const labels = new Map(names.map((d) => [d._id.toHexString(), d.name]));
    return bindings.map((seat) => {
        const machineId = seat.endpointId;
        const roomId = seat.classroomId.toHexString();
        if (!machineId || !labels.has(roomId)) throw new ValidationError('binding');
        const current = byMachine.get(machineId);
        const sitting = current && current.bindingRevision === seat.revision && current.bindingEpoch ? parseVigilSitting({
            machineId, domainId, eventId: event._id.toHexString(), tid: contestId.toHexString(), bindingRev: seat.revision,
            bindingEpoch: current.bindingEpoch, sessionId: current.vigilSessionId, uid: current.uid,
        }) : undefined;
        return { machineId, roomId, seatId: seat._id.toHexString(), label: `${labels.get(roomId)} · ${seat.sourceSeatId}`,
            bindingRev: seat.revision, ...(sitting && { sitting }) };
    });
}

async function scopedPreflightSeats(event: ExamEventDoc, machineIds: string[]) {
    const { domainId, schoolId, contestId } = event;
    if (!machineIds.length || !contestId) return [];
    const [rooms, targets, byMachine] = await Promise.all([
        assignedRooms(event), listedTargets(event), activeMachineSessions(domainId, contestId, machineIds),
    ]);
    const requested = new Set(machineIds);
    const directIds = [...new Set([...targets, ...byMachine.keys()])].filter((machineId) => requested.has(machineId));
    const orClauses: Array<{ classroomId: { $in: ObjectId[] } } | { endpointId: { $in: string[] } }> = [];
    if (rooms.length) orClauses.push({ classroomId: { $in: rooms } });
    if (directIds.length) orClauses.push({ endpointId: { $in: directIds } });
    if (!orClauses.length) return [];
    const bindings = await db.collection<EndpointSeatBindingDoc>('exam.endpointSeatBindings').find({
        domainId, schoolId, status: 'active', endpointId: { $in: machineIds }, $or: orClauses,
    }, { projection: { endpointId: 1, classroomId: 1, sourceSeatId: 1, revision: 1 } }).toArray();
    if (!bindings.length) return [];
    const uniqueClassroomIds = Array.from(new Map(bindings.map((b) => [b.classroomId.toHexString(), b.classroomId])).values());
    const classrooms = await examClassroomColl.find({
        domainId, schoolId, status: 'active', _id: { $in: uniqueClassroomIds },
    }, { projection: { name: 1 } }).toArray();
    const labels = new Map(classrooms.map((doc) => [doc._id.toHexString(), doc.name]));
    return bindings.flatMap((seat) => {
        const roomId = seat.classroomId.toHexString();
        const roomName = labels.get(roomId);
        if (!seat.endpointId || roomName === undefined) return [];
        return [{
            machineId: seat.endpointId,
            roomId,
            seatId: seat._id.toHexString(),
            label: `${roomName} · ${seat.sourceSeatId}`,
            bindingRev: seat.revision,
        }];
    });
}

export async function runtimeSnapshot(
    domainId: string, eventId: string, uid: number, singleOrScope?: VigilSitting | RuntimeLoadScope, extraScope?: RuntimeLoadScope,
): Promise<RuntimeSnapshot | null> {
    const baseScope = normalizeRuntimeLoadScope(singleOrScope);
    const { single, skipSeats, machineIds } = extraScope
        ? { ...baseScope, ...extraScope, single: extraScope.single ?? baseScope.single }
        : baseScope;
    const [event, actor] = await Promise.all([examEventService.get(domainId, oid(eventId)), UserModel.getById(domainId, uid)]);
    if (!event || event.type !== 'krypton' || !event.contestId || event.lifecycle === 'archived'
        || !actor || actor.isVirtual || !actor.hasPriv(PRIV.PRIV_USER_PROFILE)) return null;
    const tdoc = await contest.get(domainId, event.contestId);
    if (!tdoc || tdoc.domainId !== domainId) return null;
    let prepare = false;
    try {
        await assertCanManageExamEvent(domainId, event, actor);
        prepare = true;
    } catch (error) {
        if (!(error instanceof PermissionError)) throw error;
    }
    const adjust = (await resolveTeachCapabilitiesForContestDoc(domainId, actor, tdoc)).canAdjustClientPerformance;
    const system = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    const infrastructure = isExamInfrastructureAdmin(actor);
    if (!prepare && !adjust && !infrastructure) return null;
    if (single && (!prepare || uid !== event.ownerUid || event.lifecycle !== 'scheduled')) return null;
    const now = new Date();
    const [seats, policy, window] = await Promise.all([
        skipSeats
            ? Promise.resolve([])
            : single
                ? scopedRuntimeSeat(db, event, single).then((seat) => (seat ? [seat] : []))
                : machineIds
                    ? scopedPreflightSeats(event, machineIds)
                    : runtimeSeats(event),
        readiness.readPolicy({
            domainId, tid: event.contestId, schoolId: event.schoolId, eventId: event._id,
        }),
        single ? resolveRuntimeStudentWindow(tdoc, single.uid, now) : null,
    ]);
    const endsAt = window ? runtimeDeadline(event.endAt.getTime(), window, now.getTime()) : event.endAt.getTime();
    return {
        domainId, eventId, eventRev: event.revision, tid: event.contestId.toHexString(), schoolId: event.schoolId.toHexString(),
        seats, policy, rights: { prepare, adjust, infrastructure, system }, endsAt,
        live: !!(tdoc.vigilEnabled && tdoc.liveEnabled !== false), record: !!(tdoc.vigilEnabled && tdoc.recordEnabled), legacyMs: tdoc.screenshotIntervalMs ?? 60000,
    };
}

const runtime = new RuntimeRepository(db, runtimeSnapshot, runtimeOnVigil, async (s, actorUid, required) => {
    return withContestTeamBoundary(s.domainId, oid(s.tid), async () => {
        const fresh = await runtimeSnapshot(s.domainId, s.eventId, actorUid);
        if (!fresh?.rights.prepare || fresh.eventRev !== s.eventRev || s.tid !== fresh.tid || s.schoolId !== fresh.schoolId
            || (required.includes('recording') && (!fresh.record || !fresh.live))) throw new ValidationError('eventId');
        return readiness.policy({
            actorUid, required, expectedRevision: s.policy.revision, eventId: oid(s.eventId), domainId: s.domainId,
            schoolId: oid(s.schoolId), tid: oid(s.tid),
        });
    });
}, (domain, eventId, work) => withExamEventBoundary(domain, oid(eventId), work));

export class VigilActivitiesHandler extends Handler {
    async get() {
        const tid = oid(this.request.params.tid);
        const domainId = this.domain._id;
        const doc = await contest.get(domainId, tid);
        const access = await resolveTeachCapabilitiesForContestDoc(domainId, this.user, doc);
        if (!access.canAdjustClientPerformance && !access.canApproveOpenException) throw new PermissionError();
        const events = await examEventService.listActiveKryptonEventsForContest(domainId, tid, 200);
        this.response.body = { events: events.map((event) => ({ id: event._id.toHexString(), title: event.title })) };
    }
}

export class VigilRuntimeHandler extends Handler {
    async get() {
        const eventId = oid(this.request.params.eventId);
        this.response.body = await runtime.read(this.domain._id, eventId.toHexString(), this.user._id);
    }

    async post() {
        const { body, params } = this.request;
        const domainId = this.domain._id;
        const eventId = oid(params.eventId);
        const action = isRecord(body) && typeof body.action === 'string' ? body.action : '';
        try {
            const read = action === 'status' || action === 'current' || action === 'effective';
            const result = await runtime.run(domainId, eventId.toHexString(), this.user._id, body);
            if (!read) {
                await OplogModel.log(this, 'exam.runtime', {
                    eventId, action, operationId: result.operationId, state: result.state, revision: result.revision,
                    machines: result.machines.length, seats: result.seats.length,
                });
            }
            this.response.body = result;
        } catch (error) {
            if (!(error instanceof VigilHttpError)) throw error;
            logger.warn('runtime action=%s actor=%d event=%s http=%d reason=%s', action, this.user._id, eventId, error.status, error.detailReason || error.detail);
            if (error.status === 403) throw new PermissionError();
            if (error.status === 409) {
                if (error.detailReason === 'verification_pending') {
                    throw new ValidationError(
                        'operationId',
                        null,
                        localizedErrorText`存在失败、待核或仍在恢复/核实中的机器，暂时不能继续分批；请等待恢复与核实完成，或点击「结束后续批次」。`,
                    );
                }
                throw new ValidationError('operationId', null, localizedErrorText`设备、授权或任务状态已变化，请刷新后重新检查。`);
            }
            throw new ValidationError('vigil', null, localizedErrorText`暂时无法确认监考服务的处理结果，请刷新任务状态。`);
        }
    }
}

abstract class RuntimeCallback extends Handler {
    noCheckPermView = true;
    async prepare() {
        requireServiceToken(this, 'vigil');
    }
}

class AuthorizePreflight extends RuntimeCallback {
    async post() { this.response.body = await runtime.authorize('preflight', this.request.body); }
}

class AuthorizeSettings extends RuntimeCallback {
    async post() { this.response.body = await runtime.authorize('settings', this.request.body); }
}

class VerifiedSettings extends RuntimeCallback {
    async post() {
        const { body } = this.request;
        if (!isRecord(body) || typeof body.domainId !== 'string') throw new ValidationError('domainId');
        this.response.body = await withExamEventBoundary(body.domainId, oid(body.eventId), () => runtime.promote(body));
    }
}

class RuntimeTarget extends RuntimeCallback {
    async post() {
        this.response.body = await discoverRuntimeTarget(db, this.request.body);
    }
}

class BaselineSettings extends RuntimeCallback {
    async post() {
        const { sitting, resetTransfer } = parseBaselineRequest(this.request.body);
        const event = await examEventService.get(sitting.domainId, oid(sitting.eventId));
        if (!event || event.lifecycle !== 'scheduled' || event.contestId?.toHexString() !== sitting.tid) throw new ValidationError('eventId');
        this.response.body = { plan: await runtime.baseline(sitting, event.ownerUid, resetTransfer) };
    }
}

export async function apply(ctx: Context) {
    await runtime.indexes();
    ctx.Route('vigil_teach_activities', '/api/admin/vigil/exams/:tid/activities', VigilActivitiesHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('exam_runtime_settings', '/api/admin/exam-events/:eventId/runtime', VigilRuntimeHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('vigil_preflight_authorize', '/api/vigil/preflight-authorize', AuthorizePreflight);
    ctx.Route('vigil_settings_authorize', '/api/vigil/settings-authorize', AuthorizeSettings);
    ctx.Route('vigil_verified_settings', '/api/vigil/settings-verified', VerifiedSettings);
    ctx.Route('vigil_runtime_target', '/api/vigil/runtime-target', RuntimeTarget);
    ctx.Route('vigil_settings_baseline', '/api/vigil/settings-baseline', BaselineSettings);
}
