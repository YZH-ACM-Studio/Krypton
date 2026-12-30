import { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import * as contestModel from './contest';
import * as contestTeam from './contest-team';
import { PERM } from './builtin';
import { examClassroomService } from './exam-classroom';
import { examPreloginTicketId, ExamPreloginBatchDoc, ExamPreloginDispatchRecovery, ExamPreloginPreparation } from './exam-prelogin';
import { compileExamPreloginPreparation, ExamPreloginEndpointPreflight } from './exam-prelogin-resolver';
import { loadCurrentExamSeatAssignmentV2Facts, loadCurrentExamSeatAssignmentV2TicketFact } from './exam-seat-assignment-readiness';
import { examSeatAssignmentService, examSeatIdentityKey, isExamSeatAssignmentV2 } from './exam-seat-assignment';
import type { ExamPreloginDiagnosticCode, ExamPreloginTicketDoc } from './exam-prelogin';
import type { ExamEventDoc } from './exam-event';
import { endpointSeatBindingService } from './endpoint-seat-binding';
import { examSeatPlanService, isExamSeatPlanV2 } from './exam-seat-plan';
import UserModel from './user';
import { studentDirectory, type StudentDirectoryStudent } from '../service/student-directory';

function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function sameStrings(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

export interface ExamPreloginRetryReadinessFailure {
    uid: number;
    endpointId: string;
    diagnostics: ExamPreloginDiagnosticCode[];
}

export class ExamPreloginRetryReadinessError extends TypeError {
    readonly reason = 'exam_prelogin_retry_blocked' as const;
    readonly failures: ExamPreloginRetryReadinessFailure[];

    constructor(
        readonly eventId: string,
        readonly batchId: string,
        failures: ExamPreloginRetryReadinessFailure[],
    ) {
        super('exam_prelogin_retry_blocked');
        this.name = 'ExamPreloginRetryReadinessError';
        this.failures = failures.map((failure) => ({ ...failure, diagnostics: [...failure.diagnostics] }));
    }
}

function hitsParticipantScopeFromStudent(
    scopeMode: string | undefined,
    wantIds: ReadonlySet<string>,
    student: StudentDirectoryStudent | null | undefined,
): boolean {
    if (scopeMode !== 'schools' && scopeMode !== 'groups') return true;
    if (!student) return false;
    if (scopeMode === 'schools') {
        const have = student.schoolId?.toString();
        return Boolean(have && wantIds.has(have));
    }
    const have = Array.isArray(student.groupIds) ? student.groupIds : [];
    return have.some((groupId) => wantIds.has(groupId.toString()));
}

async function loadStudentsMapByUids(domainId: string, uniqueUids: number[]): Promise<Map<number, StudentDirectoryStudent | null>> {
    const map = new Map<number, StudentDirectoryStudent | null>();
    if (!uniqueUids.length) return map;
    const userbind = studentDirectory();
    if (typeof userbind.findStudentsByUserIds === 'function') {
        const studentDict = await userbind.findStudentsByUserIds(domainId, uniqueUids);
        for (const uid of uniqueUids) {
            const student = studentDict[String(uid)] as StudentDirectoryStudent | undefined;
            map.set(uid, student && student.boundUserId === uid ? student : null);
        }
        return map;
    }
    const rows = await Promise.all(uniqueUids.map((uid) => userbind.findStudentByUserId(domainId, uid)));
    uniqueUids.forEach((uid, index) => {
        const student = rows[index] as StudentDirectoryStudent | null | undefined;
        map.set(uid, student && student.boundUserId === uid ? student : null);
    });
    return map;
}

async function contestEligibilityBatch(
    event: ExamEventDoc,
    uids: number[],
    studentsByUidPromise: Promise<ReadonlyMap<number, StudentDirectoryStudent | null>>,
    observedAt: Date,
): Promise<Array<{ uid: number; eligible: boolean; reason?: string }>> {
    if (!uids.length) return [];
    const allIneligible = (reason: string) => uids.map((uid) => ({ uid, eligible: false, reason }));
    if (event.type !== 'krypton' || !event.contestId) return allIneligible('external_workspace_unavailable');
    try {
        const contest = await contestModel.get(event.domainId, event.contestId);
        const contestId = contest.docId || contest._id;
        const loginBefore = contest.clientLoginBlockBeforeMinutes ?? 60;
        if (
            (contest.participationMode !== undefined && contest.participationMode !== 'individual' && contest.participationMode !== 'team') ||
            (contest._code !== undefined && typeof contest._code !== 'string') ||
            (contest.assign !== undefined && !Array.isArray(contest.assign))
        ) {
            return allIneligible('contest_audience_invalid');
        }
        const rawAssign = (contest.assign ?? []) as unknown[];
        if (
            rawAssign.some((name) => typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 64) ||
            new Set(rawAssign).size !== rawAssign.length
        ) {
            return allIneligible('contest_audience_invalid');
        }
        const assign = rawAssign as string[];
        if (
            contest.domainId !== event.domainId ||
            !(contestId instanceof ObjectId) ||
            !contestId.equals(event.contestId) ||
            contest.vigilEnabled !== true ||
            contest.entryMode !== 'client_required' ||
            !(contest.beginAt instanceof Date) ||
            !Number.isFinite(contest.beginAt.getTime()) ||
            !(contest.endAt instanceof Date) ||
            !Number.isFinite(contest.endAt.getTime()) ||
            !Number.isSafeInteger(loginBefore) ||
            loginBefore < 0 ||
            loginBefore > 24 * 60 ||
            observedAt < new Date(contest.beginAt.getTime() - loginBefore * 60_000) ||
            observedAt >= contest.endAt
        ) {
            return allIneligible('contest_not_enterable');
        }

        const uniqueUids = [...new Set(uids)];
        const isTeamMode = contestModel.getParticipationMode(contest) === 'team';
        const teamBatchPending = isTeamMode && contestModel.isTeamBatchFinalizationPending(contest);
        const scopeMode = contest.participantScopeMode as string | undefined;
        const hasScope =
            typeof contestModel.hasParticipantScope === 'function'
                ? contestModel.hasParticipantScope(contest)
                : scopeMode === 'schools' || scopeMode === 'groups';
        const vigilguard = (
            global.Hydro.model as typeof global.Hydro.model & {
                vigilguard?: { hitsParticipantScope?: (domainId: string, contest: unknown, uid: number) => Promise<boolean> };
            }
        ).vigilguard;
        const vigilguardAvailable = Boolean(vigilguard && typeof vigilguard.hitsParticipantScope === 'function');
        const wantScopeIds = new Set<string>(
            scopeMode === 'schools'
                ? (contest.participantSchoolIds || []).map((id: ObjectId) => id.toString())
                : scopeMode === 'groups'
                  ? (contest.participantGroupIds || []).map((id: ObjectId) => id.toString())
                  : [],
        );

        const loadStatuses = async () => {
            const map = new Map<number, { attend?: number; [key: string]: unknown }>();
            if (typeof contestModel.getMultiStatus === 'function') {
                const rows = await contestModel.getMultiStatus(event.domainId, { docId: event.contestId, uid: { $in: uniqueUids } }).toArray();
                for (const row of rows) {
                    if (typeof row?.uid === 'number') map.set(row.uid, row);
                }
            } else {
                const rows = await Promise.all(uniqueUids.map((uid) => contestModel.getStatus(event.domainId, event.contestId!, uid)));
                uniqueUids.forEach((uid, index) => {
                    if (rows[index]) map.set(uid, rows[index]);
                });
            }
            return map;
        };

        const loadUsers = async () => {
            const map = new Map<number, { _id?: number; hasPerm: (...perms: bigint[]) => boolean } | null>();
            if (typeof UserModel.getList === 'function') {
                const dict = await UserModel.getList(event.domainId, uniqueUids);
                for (const uid of uniqueUids) map.set(uid, dict[uid] ?? null);
            } else {
                const rows = await Promise.all(uniqueUids.map((uid) => UserModel.getById(event.domainId, uid)));
                uniqueUids.forEach((uid, index) => map.set(uid, rows[index] ?? null));
            }
            return map;
        };

        const loadAssignedUids = async () => {
            const set = new Set<number>();
            if (!assign.length) return set;
            if (UserModel.collGroup && typeof UserModel.collGroup.find === 'function') {
                const groupDocs = await UserModel.collGroup.find({ domainId: event.domainId, name: { $in: assign } }).toArray();
                for (const group of groupDocs) {
                    if (!Array.isArray(group.uids)) continue;
                    for (const memberUid of group.uids) {
                        if (typeof memberUid === 'number') set.add(memberUid);
                    }
                }
            } else {
                await Promise.all(
                    uniqueUids.map(async (uid) => {
                        const groups = await UserModel.listGroup(event.domainId, uid);
                        if (assign.some((name) => groups.some((group) => group.name === name))) set.add(uid);
                    }),
                );
            }
            return set;
        };

        const loadTeamsByUid = async () => {
            const map = new Map<number, contestTeam.ContestTeamDoc>();
            if (!isTeamMode || teamBatchPending) return map;
            if (typeof contestTeam.listTeams === 'function') {
                const teams = await contestTeam.listTeams(event.domainId, event.contestId!);
                for (const team of teams) {
                    if (!team?.active || !Array.isArray(team.memberUids)) continue;
                    for (const memberUid of team.memberUids) map.set(memberUid, team);
                }
            } else {
                const teams = await Promise.all(uniqueUids.map((uid) => contestTeam.getTeamByMember(event.domainId, event.contestId!, uid)));
                uniqueUids.forEach((uid, index) => {
                    const team = teams[index];
                    if (team?.active) map.set(uid, team);
                });
            }
            return map;
        };

        const [statusByUid, userByUid, assignedUids, teamByUid, studentsByUid] = await Promise.all([
            loadStatuses(),
            teamBatchPending ? Promise.resolve(new Map<number, { _id?: number; hasPerm: (...perms: bigint[]) => boolean } | null>()) : loadUsers(),
            teamBatchPending ? Promise.resolve(new Set<number>()) : loadAssignedUids(),
            loadTeamsByUid(),
            studentsByUidPromise,
        ]);

        const assignSet = new Set(assign);
        const evaluateUid = (uid: number): { uid: number; eligible: boolean; reason?: string } => {
            const status = statusByUid.get(uid);
            if (contestModel.isClientFinished(status)) return { uid, eligible: false, reason: 'contest_already_finished' };
            if (isTeamMode) {
                if (teamBatchPending) return { uid, eligible: false, reason: 'team_batch_not_finalized' };
                const user = userByUid.get(uid);
                if (!user?._id || !user.hasPerm(PERM.PERM_VIEW_CONTEST) || !user.hasPerm(PERM.PERM_ATTEND_CONTEST)) {
                    return { uid, eligible: false, reason: 'contest_permission_changed' };
                }
                if (assign.length && !assignSet.has(String(uid)) && !assignedUids.has(uid)) {
                    return { uid, eligible: false, reason: 'contest_assign_changed' };
                }
                if (scopeMode && !['none', 'schools', 'groups'].includes(scopeMode)) {
                    return { uid, eligible: false, reason: 'contest_scope_changed' };
                }
                if (hasScope) {
                    if (!vigilguardAvailable) return { uid, eligible: false, reason: 'participant_scope_resolver_unavailable' };
                    if (!hitsParticipantScopeFromStudent(scopeMode, wantScopeIds, studentsByUid.get(uid))) {
                        return { uid, eligible: false, reason: 'contest_scope_changed' };
                    }
                }
                if (contest._code && !status?.attend) return { uid, eligible: false, reason: 'contest_not_attended' };
                const team = teamByUid.get(uid);
                if (!team || !team.active || !team.memberUids.includes(uid)) {
                    return { uid, eligible: false, reason: 'active_team_required' };
                }
                return { uid, eligible: true };
            }
            const user = userByUid.get(uid);
            if (!user?._id || !user.hasPerm(PERM.PERM_VIEW_CONTEST) || !user.hasPerm(PERM.PERM_ATTEND_CONTEST)) {
                return { uid, eligible: false, reason: 'contest_permission_changed' };
            }
            if (assign.length && !assignSet.has(String(uid)) && !assignedUids.has(uid)) {
                return { uid, eligible: false, reason: 'contest_assign_changed' };
            }
            if (!vigilguardAvailable) {
                return { uid, eligible: false, reason: 'participant_scope_resolver_unavailable' };
            }
            if (hasScope && !hitsParticipantScopeFromStudent(scopeMode, wantScopeIds, studentsByUid.get(uid))) {
                return { uid, eligible: false, reason: 'contest_scope_changed' };
            }
            if (contest._code && status?.attend !== 1) return { uid, eligible: false, reason: 'contest_not_attended' };
            return { uid, eligible: true };
        };

        const byUid = new Map<number, { uid: number; eligible: boolean; reason?: string }>();
        for (const uid of uniqueUids) byUid.set(uid, evaluateUid(uid));
        return uids.map((uid) => byUid.get(uid)!);
    } catch (error) {
        return allIneligible(error instanceof Error ? error.message : 'contest_not_enterable');
    }
}

export async function loadExamPreloginPreparation(
    event: ExamEventDoc,
    assignmentRevision: number,
    preflightEndpoints: ExamPreloginEndpointPreflight,
    observedAt = new Date(),
): Promise<ExamPreloginPreparation> {
    if (!Number.isSafeInteger(assignmentRevision) || assignmentRevision < 1) throw new TypeError('assignmentRevision is invalid');
    if (!(observedAt instanceof Date) || !Number.isFinite(observedAt.getTime())) throw new TypeError('observedAt is invalid');
    const [assignment, publication] = await Promise.all([
        examSeatAssignmentService.getRevision(event.domainId, event._id, assignmentRevision),
        examSeatAssignmentService.getPublication(event.domainId, event._id),
    ]);
    if (!assignment) throw new TypeError('exam_prelogin_assignment_not_found');
    if (
        !publication ||
        !publication.assignment.assignmentId.equals(assignment._id) ||
        publication.assignment.revision !== assignment.revision ||
        publication.assignment.fingerprint !== assignment.fingerprint
    ) {
        throw new TypeError('exam_prelogin_assignment_not_published');
    }
    if (event.type === 'krypton' && event.contestId && typeof contestModel.get === 'function') {
        const linkedContest = await contestModel.get(event.domainId, event.contestId).catch((error: unknown) => {
            if (error instanceof Error && error.name === 'ContestNotFoundError') return null;
            throw error;
        });
        if (linkedContest && linkedContest.vigilEnabled !== false && linkedContest.networkLockdownMode === true) {
            throw new ValidationError(
                'examPrelogin',
                null,
                localizedErrorText`关联比赛已启用「考试网络锁」，与考务活动的持久网络策略冲突；请先在比赛的「高级设置 → Vigil 反作弊」关闭网络锁。`,
            );
        }
    }
    let assignments: Array<{
        uid: number;
        studentRecordId: ObjectId;
        sourceSeatId: string;
        seatKey: string;
        diagnostics: Array<{ code: 'seat_facing_changed'; severity: 'warning' }>;
    }>;
    let activeBindings: Array<{
        seatKey: string;
        sourceSeatId: string;
        bindingId: ObjectId;
        bindingRevision: number;
        endpointId: string;
        schoolId: ObjectId;
    }>;
    if (isExamSeatAssignmentV2(assignment)) {
        const current = await loadCurrentExamSeatAssignmentV2Facts(event, assignment);
        assignments = current.mappings.map((mapping) => ({
            uid: mapping.uid,
            studentRecordId: mapping.studentRecordId,
            sourceSeatId: mapping.sourceSeatId,
            seatKey: mapping.seatKey,
            diagnostics: mapping.facingChanged ? [{ code: 'seat_facing_changed', severity: 'warning' }] : [],
        }));
        activeBindings = current.mappings.map((mapping) => ({
            seatKey: mapping.seatKey,
            sourceSeatId: mapping.sourceSeatId,
            bindingId: mapping.bindingId,
            bindingRevision: mapping.bindingRevision,
            endpointId: mapping.endpointId,
            schoolId: new ObjectId(event.schoolId),
        }));
    } else {
        const [seatPlan, roster, classroom, bindings] = await Promise.all([
            examSeatPlanService.getSeatPlanRevision(event.domainId, event._id, assignment.seatPlan.revision),
            examSeatPlanService.getRosterRevision(event.domainId, event._id, assignment.roster.revision),
            examClassroomService.get(event.domainId, assignment.classroomId),
            endpointSeatBindingService.listClassroomBindings(event.domainId, assignment.classroomId),
        ]);
        if (!seatPlan || !roster || !classroom) throw new TypeError('exam_prelogin_assignment_reference_changed');
        if (isExamSeatPlanV2(seatPlan)) throw new TypeError('exam_prelogin_assignment_reference_changed');
        const rosterUids = roster.entries.map((entry) => entry.boundUserId).sort((left, right) => left - right);
        const assignmentUids = assignment.assignments.map((entry) => entry.boundUserId).sort((left, right) => left - right);
        if (
            !assignment.schoolId.equals(event.schoolId) ||
            assignment.eventRevision > event.revision ||
            !seatPlan._id.equals(assignment.seatPlan.seatPlanId) ||
            seatPlan.fingerprint !== assignment.seatPlan.fingerprint ||
            !roster._id.equals(assignment.roster.rosterId) ||
            roster.fingerprint !== assignment.roster.fingerprint ||
            !seatPlan.classroomId.equals(assignment.classroomId) ||
            seatPlan.layoutRevision !== assignment.layoutRevision ||
            seatPlan.layoutFingerprint !== assignment.layoutFingerprint ||
            !sameStrings(seatPlan.candidateSeatIds, assignment.candidateSeatIds) ||
            !sameStrings(rosterUids.map(String), assignmentUids.map(String)) ||
            !classroom.schoolId.equals(event.schoolId) ||
            classroom.layoutRevision !== assignment.layoutRevision
        ) {
            throw new TypeError('exam_prelogin_assignment_reference_changed');
        }
        const currentLayout = examClassroomService.layout(classroom, classroom.layoutRevision).snapshot;
        if (currentLayout.fingerprint !== assignment.layoutFingerprint) throw new TypeError('exam_prelogin_assignment_reference_changed');
        const rosterByUid = new Map(roster.entries.map((entry) => [entry.boundUserId, entry]));
        assignments = assignment.assignments.map((entry) => {
            const rosterEntry = rosterByUid.get(entry.boundUserId);
            if (!rosterEntry) throw new TypeError('exam_prelogin_assignment_reference_changed');
            return {
                uid: entry.boundUserId,
                studentRecordId: rosterEntry.studentRecordId,
                sourceSeatId: entry.sourceSeatId,
                seatKey: entry.sourceSeatId,
                diagnostics: [],
            };
        });
        activeBindings = bindings.flatMap((binding) =>
            binding.status === 'active' && binding.endpointId
                ? [
                      {
                          seatKey: binding.sourceSeatId,
                          sourceSeatId: binding.sourceSeatId,
                          bindingId: binding._id,
                          bindingRevision: binding.revision,
                          endpointId: binding.endpointId,
                          schoolId: binding.schoolId,
                      },
                  ]
                : [],
        );
    }
    const uids = assignments.map((entry) => entry.uid);
    const uniqueUids = [...new Set(uids)];
    const studentsByUidPromise = loadStudentsMapByUids(event.domainId, uniqueUids);
    const [studentsByUid, eligibilityRows] = await Promise.all([
        studentsByUidPromise,
        contestEligibilityBatch(event, uids, studentsByUidPromise, observedAt),
    ]);
    const studentRows = assignments.map((entry) => {
        const student = studentsByUid.get(entry.uid);
        return {
            uid: entry.uid,
            studentRecordId: student?._id instanceof ObjectId ? student._id : null,
            schoolId: student?.schoolId instanceof ObjectId ? student.schoolId : null,
        };
    });
    const bindingsBySeat = new Map(activeBindings.map((binding) => [binding.seatKey, binding]));
    const subjects = assignments
        .flatMap((assignmentEntry) => {
            const binding = bindingsBySeat.get(assignmentEntry.seatKey);
            return binding
                ? [
                      {
                          endpointId: binding.endpointId,
                          uid: assignmentEntry.uid,
                          contestId: event.contestId?.toHexString() || null,
                      },
                  ]
                : [];
        })
        .sort((left, right) => left.uid - right.uid || compareText(left.endpointId, right.endpointId));
    const endpointIds = subjects.map((subject) => subject.endpointId).sort(compareText);
    const uniqueEndpointIds = [...new Set(endpointIds)];
    const readiness = subjects.length ? await preflightEndpoints(subjects) : [];
    if (
        readiness.length !== uniqueEndpointIds.length ||
        new Set(readiness.map((item) => item.endpointId)).size !== readiness.length ||
        readiness.some((item) => !uniqueEndpointIds.includes(item.endpointId))
    ) {
        throw new TypeError('exam_prelogin_endpoint_preflight_identity_mismatch');
    }
    const workspace =
        event.type === 'krypton' && event.contestId
            ? ({ kind: 'contest', contestId: event.contestId.toHexString(), path: `/exam-mode/${event.contestId.toHexString()}` } as const)
            : null;
    return compileExamPreloginPreparation({
        domainId: event.domainId,
        eventId: event._id,
        eventRevision: event.revision,
        eventType: event.type,
        eventLifecycle: event.lifecycle,
        eventEndAt: event.endAt,
        schoolId: event.schoolId,
        assignment: { assignmentId: assignment._id, revision: assignment.revision, fingerprint: assignment.fingerprint },
        publicationRevision: publication.revision,
        workspace,
        assignments,
        students: studentRows,
        bindings: activeBindings,
        contestEligibility: eligibilityRows,
        endpointFacts: readiness.map((item) => ({
            endpointId: item.endpointId,
            online: item.online,
            serviceVersion: item.serviceVersion,
            protocolVersion: item.protocolVersion,
            capabilities: item.capabilities,
            activeSessionId: item.activeSessionId,
        })),
        observedAt,
    });
}

/**
 * Reconstructs only the frozen issue facts needed to finish a v2 batch whose
 * durable batch identity exists but whose ticket inserts were interrupted. It never
 * reads current readiness, bindings, roster membership or publication state.
 */
export async function loadExamPreloginDispatchRecovery(
    event: ExamEventDoc,
    batch: ExamPreloginBatchDoc,
): Promise<ExamPreloginDispatchRecovery | null> {
    if (batch.domainId !== event.domainId || !batch.eventId.equals(event._id) || batch.state !== 'dispatching' || !batch.workflow) {
        throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    }
    const assignment = await examSeatAssignmentService.getRevision(batch.domainId, batch.eventId, batch.assignment.revision);
    if (!assignment) throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    if (!isExamSeatAssignmentV2(assignment)) return null;
    if (
        !assignment._id.equals(batch.assignment.assignmentId) ||
        assignment.fingerprint !== batch.assignment.fingerprint ||
        assignment.eventRevision > batch.eventRevision
    ) {
        throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    }
    const roster = await examSeatPlanService.getRosterRevision(batch.domainId, batch.eventId, assignment.roster.revision);
    if (!roster) throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    if (
        !roster._id.equals(assignment.roster.rosterId) ||
        roster.fingerprint !== assignment.roster.fingerprint ||
        roster.source.kind !== 'contestAudience'
    ) {
        throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    }
    const participants = new Map(assignment.participants.map((participant) => [participant.boundUserId, participant]));
    const seatFacts = new Map(assignment.seatFacts.map((seat) => [examSeatIdentityKey(seat), seat]));
    const mappings = [...assignment.assignments].sort((left, right) => left.boundUserId - right.boundUserId);
    if (mappings.length !== batch.ticketIds.length) throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    const items = mappings.map((mapping, index) => {
        const participant = participants.get(mapping.boundUserId);
        const seat = seatFacts.get(examSeatIdentityKey(mapping.seat));
        if (
            !participant ||
            !seat ||
            !seat.enabled ||
            !seat.bindingId ||
            seat.bindingRevision === null ||
            !seat.endpointId ||
            !examPreloginTicketId(batch._id, seat.endpointId).equals(batch.ticketIds[index])
        ) {
            throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
        }
        return {
            ticketId: new ObjectId(batch.ticketIds[index]),
            uid: mapping.boundUserId,
            studentRecordId: new ObjectId(participant.studentRecordId),
            sourceSeatId: mapping.seat.sourceSeatId,
            bindingId: new ObjectId(seat.bindingId),
            bindingRevision: seat.bindingRevision,
            endpointId: seat.endpointId,
        };
    });
    const contestId = roster.source.contestId?.toHexString();
    if (!contestId) throw new TypeError('exam_prelogin_dispatch_recovery_invalid');
    return {
        schemaVersion: 1,
        workspace: { kind: 'contest', contestId, path: `/exam-mode/${contestId}` },
        items,
    };
}

async function validateSingleExamPreloginTicketReadiness(input: {
    event: ExamEventDoc;
    assignment: { assignmentId: ObjectId; revision: number; fingerprint: string };
    publicationRevision: number;
    workspace: { kind: 'contest'; contestId: string; path: string };
    ticket: ExamPreloginTicketDoc;
    seatFact: {
        studentRecordId: ObjectId;
        sourceSeatId: string;
        seatKey: string;
        bindingId: ObjectId;
        bindingRevision: number;
        endpointId: string;
        schoolId: ObjectId;
        diagnostics: Array<{ code: 'seat_facing_changed'; severity: 'warning' }>;
    };
    preflightEndpoints: ExamPreloginEndpointPreflight;
    observedAt: Date;
}): Promise<void> {
    const { event, assignment, publicationRevision, workspace, ticket, seatFact, preflightEndpoints, observedAt } = input;
    const retry =
        ticket.state === 'redeemed'
            ? { batchId: ticket.batchId.toHexString(), ticketId: ticket._id.toHexString() }
            : undefined;
    const studentsByUidPromise = loadStudentsMapByUids(event.domainId, [ticket.uid]);
    const [studentsByUid, eligibilityRows, readiness] = await Promise.all([
        studentsByUidPromise,
        contestEligibilityBatch(event, [ticket.uid], studentsByUidPromise, observedAt),
        preflightEndpoints([
            {
                endpointId: ticket.endpointId,
                uid: ticket.uid,
                contestId: event.contestId?.toHexString() || null,
                ...(retry ? { retry } : {}),
            },
        ]),
    ]);
    const student = studentsByUid.get(ticket.uid) ?? null;
    const eligibility = eligibilityRows[0];
    if (readiness.length !== 1 || readiness[0].endpointId !== ticket.endpointId) {
        throw new TypeError('exam_prelogin_endpoint_preflight_identity_mismatch');
    }
    const endpointReadiness = readiness[0];
    let effectiveActiveSessionId = endpointReadiness.activeSessionId;
    if (endpointReadiness.resumableSessionId !== null) {
        if (!retry || endpointReadiness.activeSessionId !== endpointReadiness.resumableSessionId) {
            throw new TypeError('exam_prelogin_resume_session_invalid');
        }
        effectiveActiveSessionId = null;
    }
    const preparation = compileExamPreloginPreparation({
        domainId: event.domainId,
        eventId: event._id,
        eventRevision: event.revision,
        eventType: event.type,
        eventLifecycle: event.lifecycle,
        eventEndAt: event.endAt,
        schoolId: event.schoolId,
        assignment,
        publicationRevision,
        workspace,
        assignments: [
            {
                uid: ticket.uid,
                studentRecordId: seatFact.studentRecordId,
                sourceSeatId: seatFact.sourceSeatId,
                seatKey: seatFact.seatKey,
                diagnostics: seatFact.diagnostics,
            },
        ],
        students: [
            {
                uid: ticket.uid,
                studentRecordId: student?.boundUserId === ticket.uid && student._id instanceof ObjectId ? student._id : null,
                schoolId: student?.boundUserId === ticket.uid && student.schoolId instanceof ObjectId ? student.schoolId : null,
            },
        ],
        bindings: [
            {
                sourceSeatId: seatFact.sourceSeatId,
                seatKey: seatFact.seatKey,
                bindingId: seatFact.bindingId,
                bindingRevision: seatFact.bindingRevision,
                endpointId: seatFact.endpointId,
                schoolId: seatFact.schoolId,
            },
        ],
        contestEligibility: [eligibility],
        endpointFacts: [
            {
                endpointId: endpointReadiness.endpointId,
                online: endpointReadiness.online,
                serviceVersion: endpointReadiness.serviceVersion,
                protocolVersion: endpointReadiness.protocolVersion,
                capabilities: endpointReadiness.capabilities,
                activeSessionId: effectiveActiveSessionId,
            },
        ],
        observedAt,
    });
    const item = preparation.items[0];
    if (
        !item.ready ||
        !item.studentRecordId.equals(ticket.studentRecordId) ||
        item.sourceSeatId !== ticket.sourceSeatId ||
        !item.bindingId?.equals(ticket.bindingId) ||
        item.bindingRevision !== ticket.bindingRevision ||
        item.endpointId !== ticket.endpointId
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
}

export async function validateExamPreloginTicketCurrent(
    event: ExamEventDoc,
    ticket: ExamPreloginTicketDoc,
    expectedPreparationFingerprint: string,
    preflightEndpoints: ExamPreloginEndpointPreflight,
    observedAt = new Date(),
): Promise<void> {
    if (
        event.domainId !== ticket.domainId ||
        !event._id.equals(ticket.eventId) ||
        event.revision !== ticket.eventRevision ||
        !/^[a-f0-9]{64}$/.test(expectedPreparationFingerprint)
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const [assignment, publication] = await Promise.all([
        examSeatAssignmentService.getRevision(event.domainId, event._id, ticket.assignment.revision),
        examSeatAssignmentService.getPublication(event.domainId, event._id),
    ]);
    if (!assignment) throw new TypeError('exam_prelogin_activity_changed');
    if (
        !assignment._id.equals(ticket.assignment.assignmentId) ||
        assignment.revision !== ticket.assignment.revision ||
        assignment.fingerprint !== ticket.assignment.fingerprint ||
        !publication ||
        publication.revision !== ticket.publicationRevision ||
        !publication.assignment.assignmentId.equals(ticket.assignment.assignmentId) ||
        publication.assignment.revision !== ticket.assignment.revision ||
        publication.assignment.fingerprint !== ticket.assignment.fingerprint
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const workspace =
        event.type === 'krypton' && event.contestId
            ? ({ kind: 'contest', contestId: event.contestId.toHexString(), path: `/exam-mode/${event.contestId.toHexString()}` } as const)
            : null;
    if (!workspace || JSON.stringify(workspace) !== JSON.stringify(ticket.workspace)) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const assignmentRef = { assignmentId: assignment._id, revision: assignment.revision, fingerprint: assignment.fingerprint };
    if (isExamSeatAssignmentV2(assignment)) {
        const current = await loadCurrentExamSeatAssignmentV2TicketFact(event, assignment, ticket.uid);
        if (
            !current.studentRecordId.equals(ticket.studentRecordId) ||
            current.sourceSeatId !== ticket.sourceSeatId ||
            !current.bindingId.equals(ticket.bindingId) ||
            current.bindingRevision !== ticket.bindingRevision ||
            current.endpointId !== ticket.endpointId
        ) {
            throw new TypeError('exam_prelogin_activity_changed');
        }
        await validateSingleExamPreloginTicketReadiness({
            event,
            assignment: assignmentRef,
            publicationRevision: publication.revision,
            workspace,
            ticket,
            seatFact: {
                studentRecordId: current.studentRecordId,
                sourceSeatId: current.sourceSeatId,
                seatKey: current.seatKey,
                bindingId: current.bindingId,
                bindingRevision: current.bindingRevision,
                endpointId: current.endpointId,
                schoolId: new ObjectId(event.schoolId),
                diagnostics: current.facingChanged ? [{ code: 'seat_facing_changed', severity: 'warning' }] : [],
            },
            preflightEndpoints,
            observedAt,
        });
        return;
    }
    const [seatPlan, roster, classroom, bindings] = await Promise.all([
        examSeatPlanService.getSeatPlanRevision(event.domainId, event._id, assignment.seatPlan.revision),
        examSeatPlanService.getRosterRevision(event.domainId, event._id, assignment.roster.revision),
        examClassroomService.get(event.domainId, assignment.classroomId),
        endpointSeatBindingService.listClassroomBindings(event.domainId, assignment.classroomId),
    ]);
    if (!seatPlan || !roster || !classroom || isExamSeatPlanV2(seatPlan)) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const rosterUids = roster.entries.map((entry) => entry.boundUserId).sort((left, right) => left - right);
    const assignmentUids = assignment.assignments.map((entry) => entry.boundUserId).sort((left, right) => left - right);
    if (
        !assignment.schoolId.equals(event.schoolId) ||
        assignment.eventRevision > event.revision ||
        !seatPlan._id.equals(assignment.seatPlan.seatPlanId) ||
        seatPlan.fingerprint !== assignment.seatPlan.fingerprint ||
        !roster._id.equals(assignment.roster.rosterId) ||
        roster.fingerprint !== assignment.roster.fingerprint ||
        !seatPlan.classroomId.equals(assignment.classroomId) ||
        seatPlan.layoutRevision !== assignment.layoutRevision ||
        seatPlan.layoutFingerprint !== assignment.layoutFingerprint ||
        !sameStrings(seatPlan.candidateSeatIds, assignment.candidateSeatIds) ||
        !sameStrings(rosterUids.map(String), assignmentUids.map(String)) ||
        !classroom.schoolId.equals(event.schoolId) ||
        classroom.layoutRevision !== assignment.layoutRevision
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const currentLayout = examClassroomService.layout(classroom, classroom.layoutRevision).snapshot;
    if (currentLayout.fingerprint !== assignment.layoutFingerprint) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const assignmentEntry = assignment.assignments.find((entry) => entry.boundUserId === ticket.uid);
    const rosterEntry = roster.entries.find((entry) => entry.boundUserId === ticket.uid);
    if (
        !assignmentEntry ||
        !rosterEntry ||
        !rosterEntry.studentRecordId.equals(ticket.studentRecordId) ||
        assignmentEntry.sourceSeatId !== ticket.sourceSeatId
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const activeBinding = bindings.find(
        (binding) => binding.status === 'active' && binding.sourceSeatId === ticket.sourceSeatId && Boolean(binding.endpointId),
    );
    if (
        !activeBinding ||
        !activeBinding.endpointId ||
        !activeBinding._id.equals(ticket.bindingId) ||
        activeBinding.revision !== ticket.bindingRevision ||
        activeBinding.endpointId !== ticket.endpointId ||
        !activeBinding.schoolId.equals(event.schoolId)
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    await validateSingleExamPreloginTicketReadiness({
        event,
        assignment: assignmentRef,
        publicationRevision: publication.revision,
        workspace,
        ticket,
        seatFact: {
            studentRecordId: rosterEntry.studentRecordId,
            sourceSeatId: assignmentEntry.sourceSeatId,
            seatKey: assignmentEntry.sourceSeatId,
            bindingId: activeBinding._id,
            bindingRevision: activeBinding.revision,
            endpointId: activeBinding.endpointId,
            schoolId: activeBinding.schoolId,
            diagnostics: [],
        },
        preflightEndpoints,
        observedAt,
    });
}

export async function validateExamPreloginTicketsCurrent(
    event: ExamEventDoc,
    tickets: ExamPreloginTicketDoc[],
    preflightEndpoints: ExamPreloginEndpointPreflight,
    observedAt = new Date(),
): Promise<Record<string, string | null>> {
    if (!tickets.length || tickets.length > 500) throw new TypeError('exam_prelogin_ticket_set_invalid');
    const retryByEndpoint = new Map(
        tickets
            .filter((ticket) => ticket.state === 'redeemed')
            .map((ticket) => [ticket.endpointId, { batchId: ticket.batchId.toHexString(), ticketId: ticket._id.toHexString() }]),
    );
    if (
        new Set(tickets.map((ticket) => ticket.endpointId)).size !== tickets.length ||
        new Set(tickets.map((ticket) => ticket._id.toHexString())).size !== tickets.length
    ) {
        throw new TypeError('exam_prelogin_ticket_set_invalid');
    }
    const resumeSessions = Object.fromEntries(tickets.map((ticket) => [ticket._id.toHexString(), null])) as Record<string, string | null>;
    const scopedPreflight: ExamPreloginEndpointPreflight = async (subjects) => {
        const readiness = await preflightEndpoints(
            subjects.map((subject) => {
                const retry = retryByEndpoint.get(subject.endpointId);
                return retry ? { ...subject, retry } : subject;
            }),
        );
        return readiness.map((item) => {
            const retry = retryByEndpoint.get(item.endpointId);
            if (item.resumableSessionId !== null) {
                if (!retry || item.activeSessionId !== item.resumableSessionId) {
                    throw new TypeError('exam_prelogin_resume_session_invalid');
                }
                resumeSessions[retry.ticketId] = item.resumableSessionId;
                return { ...item, activeSessionId: null };
            }
            return item;
        });
    };
    const reference = tickets[0];
    if (
        tickets.some(
            (ticket) =>
                event.domainId !== ticket.domainId ||
                !event._id.equals(ticket.eventId) ||
                event.revision !== ticket.eventRevision ||
                !ticket.batchId.equals(reference.batchId) ||
                !ticket.assignment.assignmentId.equals(reference.assignment.assignmentId) ||
                ticket.assignment.revision !== reference.assignment.revision ||
                ticket.assignment.fingerprint !== reference.assignment.fingerprint ||
                ticket.publicationRevision !== reference.publicationRevision ||
                JSON.stringify(ticket.workspace) !== JSON.stringify(reference.workspace),
        )
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const preparation = await loadExamPreloginPreparation(event, reference.assignment.revision, scopedPreflight, observedAt);
    if (
        !preparation.assignment.assignmentId.equals(reference.assignment.assignmentId) ||
        preparation.assignment.revision !== reference.assignment.revision ||
        preparation.assignment.fingerprint !== reference.assignment.fingerprint ||
        preparation.publicationRevision !== reference.publicationRevision ||
        preparation.workspace === null ||
        JSON.stringify(preparation.workspace) !== JSON.stringify(reference.workspace)
    ) {
        throw new TypeError('exam_prelogin_activity_changed');
    }
    const readinessFailures: ExamPreloginRetryReadinessFailure[] = [];
    const preparationItemByUid = new Map(preparation.items.map((candidate) => [candidate.uid, candidate]));
    for (const ticket of tickets) {
        const item = preparationItemByUid.get(ticket.uid);
        if (
            !item ||
            !item.studentRecordId.equals(ticket.studentRecordId) ||
            item.sourceSeatId !== ticket.sourceSeatId ||
            !item.bindingId?.equals(ticket.bindingId) ||
            item.bindingRevision !== ticket.bindingRevision ||
            item.endpointId !== ticket.endpointId
        ) {
            throw new TypeError('exam_prelogin_activity_changed');
        }
        if (!item.ready) {
            const diagnostics = item.diagnostics.filter((diagnostic) => diagnostic.severity === 'error').map((diagnostic) => diagnostic.code);
            if (!diagnostics.length) throw new TypeError('exam_prelogin_retry_readiness_invalid');
            readinessFailures.push({
                uid: ticket.uid,
                endpointId: ticket.endpointId,
                diagnostics,
            });
        }
    }
    if (readinessFailures.length) {
        throw new ExamPreloginRetryReadinessError(event._id.toHexString(), reference.batchId.toHexString(), readinessFailures);
    }
    return resumeSessions;
}
