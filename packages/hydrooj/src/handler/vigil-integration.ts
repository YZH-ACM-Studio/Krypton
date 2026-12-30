/**
 * Vigil ↔ OJ HTTP integration — OJ side.
 *
 * All `/api/vigil/*` endpoints require `X-Service-Token` matching the Vigil
 * accepted-tokens list. `/api/admin/vigil/dashboard-token` is the only
 * route consumed by the OJ admin (a logged-in human, not Vigil) — it issues
 * a short-lived Vigil dashboard token bound to the OJ admin's session.
 *
 * Phase 3 wires this to:
 *   - userBindModel.lookupStudent (Phase 1)
 *   - UserModel.create (temporary user creation)
 *   - vigil-bridge.verifyAccessTokenWithVigil (outbound)
 */
import {
    buildContestMediaSyncPayload,
    contestSupportsExamAnswerControl as sharedContestSupportsExamAnswerControl,
    effectiveRoundDeadline,
    examAttemptsUsed,
    examPaperBasePersonalEnd,
    examPaperCloseReason,
    examPaperPersonalEnd,
    findLatestOpenedRound,
    formalSetEnd,
    isExamPaperFinalized,
    isExamPaperStarted,
    NO_NETWORK_WAIT,
    resolveRoundCloseReason,
    roundPersonalEnd,
    storedSetConfigOrNull,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { createHash, randomBytes } from 'node:crypto';
import { escape, escapeRegExp } from 'lodash';
import { type Collection, ObjectId } from 'mongodb';
import {
    LocalizedErrorText,
    localizedErrorText,
    Context,
    DomainModel,
    Handler,
    NotFoundError,
    OplogModel,
    param,
    post,
    PRIV,
    requireServiceToken,
    type Tdoc,
    Types,
    UserFacingError,
    UserModel,
    ValidationError,
    type VigilClientSessionDoc,
} from 'hydrooj';
import {
    effectiveStudentLockoutWindow,
    type LockoutRoundRecord,
} from '../lib/contest-lockout';
import {
    resolveTeachCapabilitiesForContestDoc,
    teachTypeForContestDoc,
} from '../lib/teach-permissions';
import * as contestModel from '../model/contest';
import * as contestTeam from '../model/contest-team';
import * as document from '../model/document';
import {
    computeEffectiveNetworkWait,
    getParticipantControl,
    latchMachineSwitchLockApplyFailed,
    listParticipantControls,
    reconcileParticipantNetworkWindowProjection,
    reconcileStudentMachineSwitchNetworkLock,
    verifyContestSwitchEndpointEligibility,
    type ExamControlNetworkWindowRecord,
    type ExamControlVigilSyncRecord,
    type ParticipantControlView,
} from '../model/exam-control';
import { buildVigilContestRoleResolution, type VigilContestRoleResolution } from '../model/vigil-contest-role';
import system from '../model/system';
import db from '../service/db';
import {
    buildContestNetworkSyncPayload,
    classifyVigilBridgeFailure,
    closeSessionOnVigil,
    executeRecordingDelete,
    parseVigilExamNetworkProjection,
    parseVigilSingleMachineWindowProjection,
    previewRecordingDelete,
    sameConfirmedControl,
    syncStudentPersonalDeadlineOnVigil,
    unbindContestOnVigil,
    type VerifiedVigilSession,
    type VigilSingleMachineWindowExecutionStatus,
    type VigilUnbindContestResult,
    verifyAccessTokenWithVigil,
    vigilProtocolLocalizedMessage,
} from '../service/vigil-bridge';
import { studentDirectory } from '../service/student-directory';
import { withVigilIdentity } from '../lib/set-participant-boundary';
import { memberRounds, participantsFor, publishOpenedRound } from '../lib/vigil-round-projection';
import { ensureVigilContestParticipation } from '../lib/vigil-integration-attendance';
import { logExamLaunch } from '../lib/exam-load';
import {
    ExamNetworkExecutionError,
    examNetworkExecutionService,
} from '../model/exam-network-execution';

export interface VigilStudentControlSyncProjection {
    syncStatus: 'not_required' | 'synced' | 'pending' | 'failed';
    stage: 'not_required' | 'synced' | 'session_mismatch' | 'vigil_sync_failed';
    expectedControlVersion: number;
    sessionId: string | null;
    machineId: string | null;
    clientConfirmed: false;
    deliveryState: 'session_updated' | 'no_active_session_cached' | 'stale_ignored' | null;
    conflictDetail: string | null;
    errorReason: string | null;
    httpStatus: number | null;
    updatedAt: string;
}

export interface VigilStudentNetworkWindowProjection {
    activityId: string;
    endpointId: string;
    desiredOperation: 'adjust' | 'release';
    desiredWindowRevision: number;
    confirmedWindowRevision: number;
    baseHardEndAt: string;
    desiredHardEndAt: string;
    confirmedLockUntil: string | null;
    executionStatus: VigilSingleMachineWindowExecutionStatus;
    clientConfirmed: boolean;
    failureReason: string | null;
    retryCount: number;
    alertSuppressedCount: number;
    projectionRevision: number;
    updatedAt: string;
}

export interface VigilStudentControlProjection {
    finishRevocation?: ParticipantControlView['finishRevocation'];
    contestId: string;
    domainId: string;
    uid: number;
    effectiveDeadlineAt: string | null;
    baseDeadlineAt: string | null;
    contestEndAt: string | null;
    browserUnlockAt: string | null;
    paused: boolean;
    controlVersion: number;
    roundNo: number | null;
    roundState: 'open' | 'closed' | null;
    closeReason: string | null;
    entryStage: string;
    clientFinished: boolean;
    seatLabel: string | null;
    classroomName: string | null;
    sourceSeatId: string | null;
    canEnterAfterContestEnd: boolean;
    vigilSync: VigilStudentControlSyncProjection | null;
    networkWait: {
        waiting: boolean;
        reason: string;
        obscurePaper: boolean;
        confirmedLockUntil: string | null;
        endpointId: string | null;
        oldEndpointReleasePending: boolean;
    };
    networkWindow: VigilStudentNetworkWindowProjection | null;
}

const logger = new Logger('vigil-integration');

function invalidateVigilLockoutForUser(domainId: string, uid: number): void {
    const guard = (global as {
        Hydro?: { model?: { vigilguard?: { invalidateLockoutCache?: (d?: string, u?: number) => void } } };
    }).Hydro?.model?.vigilguard;
    guard?.invalidateLockoutCache?.(domainId, uid);
}

function contestSupportsExamAnswerControl(tdoc: any): boolean {
    if (!tdoc) return false;
    const participationMode = typeof contestModel.getParticipationMode === 'function'
        ? contestModel.getParticipationMode(tdoc)
        : (tdoc.participationMode || 'individual');
    return sharedContestSupportsExamAnswerControl({
        ...tdoc,
        participationMode,
    });
}

type RoundProjectionRow = LockoutRoundRecord & {
    tid?: ObjectId;
    participantKey?: string;
    state?: 'open' | 'closed';
    closeReason?: string | null;
    closedAt?: Date | null;
    supplementPids?: number[];
    legacy?: { scoreLocked?: boolean };
};

const ROUND_PROJECTION_FIELDS = {
    tid: 1,
    participantKey: 1,
    roundNo: 1,
    state: 1,
    startedAt: 1,
    baseDeadlineAt: 1,
    effectiveDeadlineAt: 1,
    closeReason: 1,
    closedAt: 1,
    supplementPids: 1,
    'legacy.scoreLocked': 1,
} as const;

async function loadOptionalRoundsForUser(
    domainId: string,
    tid: ObjectId,
    uid: number,
    teamMode: boolean,
): Promise<RoundProjectionRow[]> {
    const coll = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('contest.rounds') as {
        find?: (query: Record<string, unknown>) => {
            project?: (spec: Record<string, 0 | 1>) => { toArray?: () => Promise<unknown[]> };
            toArray?: () => Promise<unknown[]>;
        };
    } | undefined;
    if (!coll || typeof coll.find !== 'function') return [];
    const team = teamMode ? await contestTeam.getTeamByMember(domainId, tid, uid) : null;
    if (teamMode && !team) return [];
    const cursor = coll.find({ domainId, tid, participantKey: team ? `t:${team.teamId}` : `u:${uid}` });
    if (!cursor) return [];
    const projected = typeof cursor.project === 'function' ? cursor.project(ROUND_PROJECTION_FIELDS) : cursor;
    if (!projected || typeof projected.toArray !== 'function') return [];
    return (await projected.toArray()) as RoundProjectionRow[];
}

async function loadOptionalRoundsForUsersBatch(
    domainId: string,
    tid: ObjectId,
    uids: readonly number[],
    teamMode: boolean,
): Promise<Map<number, RoundProjectionRow[]>> {
    const map = new Map<number, RoundProjectionRow[]>();
    if (!uids.length) return map;
    const coll = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('contest.rounds') as {
        find?: (query: Record<string, unknown>) => {
            project?: (spec: Record<string, 0 | 1>) => { toArray?: () => Promise<unknown[]> };
            toArray?: () => Promise<unknown[]>;
        };
    } | undefined;
    if (!coll || typeof coll.find !== 'function') return map;
    const keys = participantsFor(uids, teamMode ? await contestTeam.listTeams(domainId, tid, { memberUids: { $in: [...uids] } }) : null);
    const participantKeys = [...keys.keys()];
    const cursor = coll.find({ domainId, tid, participantKey: { $in: participantKeys } });
    if (!cursor) return map;
    const projected = typeof cursor.project === 'function' ? cursor.project(ROUND_PROJECTION_FIELDS) : cursor;
    if (!projected || typeof projected.toArray !== 'function') return map;
    return memberRounds(keys, (await projected.toArray()) as RoundProjectionRow[]);
}

async function loadContestStatusesBatch(
    domainId: string,
    tid: ObjectId,
    uids: readonly number[],
): Promise<Map<number, Record<string, unknown>>> {
    const map = new Map<number, Record<string, unknown>>();
    if (!uids.length) return map;
    let rows: Array<Record<string, unknown>> = [];
    if (typeof contestModel.getMultiStatus === 'function') {
        const cursor = contestModel.getMultiStatus(domainId, { docId: tid, uid: { $in: [...uids] } });
        if (cursor && typeof cursor.toArray === 'function') {
            rows = (await cursor.toArray()) as Array<Record<string, unknown>>;
        }
    } else {
        const statusColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('document.status') as {
            find?: (query: Record<string, unknown>) => { toArray?: () => Promise<unknown[]> };
        } | undefined;
        if (statusColl && typeof statusColl.find === 'function') {
            const cursor = statusColl.find({
                domainId,
                docType: document.TYPE_CONTEST,
                docId: tid,
                uid: { $in: [...uids] },
            });
            if (cursor && typeof cursor.toArray === 'function') {
                rows = (await cursor.toArray()) as Array<Record<string, unknown>>;
            }
        }
    }
    for (const row of rows) {
        const uid = Number(row?.uid);
        if (Number.isSafeInteger(uid) && uid > 0) map.set(uid, row);
    }
    return map;
}

interface VigilSeatInfo {
    seatLabel: string | null;
    classroomName: string | null;
    sourceSeatId: string | null;
}

function buildSeatByUidMap(
    roster: import('../model/exam-roster-resolver').PublishedContestSeatRosterResult | null | undefined,
): Map<number, VigilSeatInfo> {
    const seatByUid = new Map<number, VigilSeatInfo>();
    if (roster?.status !== 'published') return seatByUid;
    for (const entry of roster.entries) {
        if (!seatByUid.has(entry.uid)) {
            seatByUid.set(entry.uid, {
                seatLabel: entry.seatLabel || entry.sourceSeatId || null,
                classroomName: entry.classroomName || null,
                sourceSeatId: entry.sourceSeatId || null,
            });
        }
    }
    return seatByUid;
}

async function tryLoadPublishedSeatRoster(
    domainId: string,
    tid: ObjectId,
): Promise<import('../model/exam-roster-resolver').PublishedContestSeatRosterResult | null> {
    const eventsColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('exam.events') as {
        find?: unknown;
    } | undefined;
    if (!eventsColl || typeof eventsColl.find !== 'function') return null;
    const resolverPath = require.resolve('../model/exam-roster-resolver');
    const isHydroBooted = Boolean((globalThis as { Hydro?: { ui?: unknown } }).Hydro?.ui);
    if (!isHydroBooted && !require.cache[resolverPath]) return null;
    try {
        const resolver = require('../model/exam-roster-resolver') as typeof import('../model/exam-roster-resolver');
        if (typeof resolver?.resolvePublishedExamSeatRosterForContest !== 'function') return null;
        return await resolver.resolvePublishedExamSeatRosterForContest(domainId, tid);
    } catch (error) {
        const name = error instanceof Error ? error.name : '';
        if (name === 'ExamSeatPlanError' || error instanceof ReferenceError) return null;
        throw error;
    }
}

/**
 * Targeted single-UID seat lookup (XSVC-06): reads only the student's matched
 * assignment entry (`$elemMatch`) and at most one classroom document instead of
 * rebuilding a 500-student roster across every classroom.
 */
async function tryLoadPublishedSeatForSingleUid(
    domainId: string,
    tid: ObjectId,
    uid: number,
): Promise<VigilSeatInfo | null> {
    const getColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection;
    if (typeof getColl !== 'function') return null;
    const eventsColl = getColl.call(db, 'exam.events') as {
        find?: (query: Record<string, unknown>) => {
            project?: (spec: Record<string, 0 | 1>) => { toArray?: () => Promise<unknown[]> };
            toArray?: () => Promise<unknown[]>;
        };
    } | undefined;
    const publicationsColl = getColl.call(db, 'exam.seatAssignmentPublications') as {
        findOne?: (query: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
        find?: (query: Record<string, unknown>) => {
            limit?: (n: number) => { toArray?: () => Promise<unknown[]> };
            toArray?: () => Promise<unknown[]>;
        };
    } | undefined;
    const assignmentsColl = getColl.call(db, 'exam.seatAssignments') as {
        findOne?: (
            query: Record<string, unknown>,
            options?: { projection?: Record<string, unknown> },
        ) => Promise<Record<string, unknown> | null>;
    } | undefined;
    const classroomsColl = getColl.call(db, 'exam.classrooms') as {
        findOne?: (
            query: Record<string, unknown>,
            options?: { projection?: Record<string, unknown> },
        ) => Promise<Record<string, unknown> | null>;
    } | undefined;
    if (
        !eventsColl || typeof eventsColl.find !== 'function'
        || !publicationsColl || typeof publicationsColl.findOne !== 'function'
        || !assignmentsColl || typeof assignmentsColl.findOne !== 'function'
    ) {
        return null;
    }

    const eventsCursor = eventsColl.find({
        domainId,
        type: 'krypton',
        contestId: tid,
        lifecycle: { $ne: 'archived' },
    });
    const projectedEvents = typeof eventsCursor?.project === 'function'
        ? eventsCursor.project({ _id: 1, domainId: 1, type: 1, contestId: 1, lifecycle: 1 })
        : eventsCursor;
    const rawEvents = (projectedEvents && typeof projectedEvents.toArray === 'function'
        ? await projectedEvents.toArray()
        : []) as Array<Record<string, unknown>>;
    const linkedEvents = rawEvents.filter((event) => (
        event?.domainId === domainId
        && event?.type === 'krypton'
        && event?.contestId instanceof ObjectId
        && event.contestId.equals(tid)
        && event?.lifecycle !== 'archived'
        && event?._id instanceof ObjectId
    ));
    if (linkedEvents.length !== 1) return null;

    const eventId = linkedEvents[0]._id as ObjectId;
    const publication = await publicationsColl.findOne({ domainId, eventId });
    const pubAssignment = publication?.assignment as {
        assignmentId?: ObjectId;
        revision?: number;
        fingerprint?: string;
    } | undefined;
    if (
        !pubAssignment
        || !(pubAssignment.assignmentId instanceof ObjectId)
        || !Number.isSafeInteger(pubAssignment.revision)
        || typeof pubAssignment.fingerprint !== 'string'
    ) {
        return null;
    }

    const assignment = await assignmentsColl.findOne(
        {
            domainId,
            eventId,
            revision: pubAssignment.revision,
        },
        {
            projection: {
                _id: 1,
                schemaVersion: 1,
                fingerprint: 1,
                classroomId: 1,
                layoutRevision: 1,
                assignments: { $elemMatch: { boundUserId: uid } },
                seatFacts: 1,
            },
        },
    );
    if (
        !assignment
        || !(assignment._id instanceof ObjectId)
        || !assignment._id.equals(pubAssignment.assignmentId)
        || assignment.fingerprint !== pubAssignment.fingerprint
        || !Array.isArray(assignment.assignments)
    ) {
        return null;
    }

    const matchedRow = (assignment.assignments as Array<Record<string, unknown>>).find(
        (row) => row?.boundUserId === uid,
    );
    if (!matchedRow) return null;

    if (assignment.schemaVersion === 2) {
        const seat = matchedRow.seat as { classroomId?: ObjectId; sourceSeatId?: string } | undefined;
        if (!(seat?.classroomId instanceof ObjectId) || typeof seat.sourceSeatId !== 'string') return null;
        const sourceSeatId = seat.sourceSeatId;
        const seatFacts = Array.isArray(assignment.seatFacts)
            ? (assignment.seatFacts as Array<{ classroomId?: ObjectId; sourceSeatId?: string; label?: string }>)
            : [];
        const fact = seatFacts.find(
            (item) => item?.classroomId instanceof ObjectId && item.classroomId.equals(seat.classroomId!) && item.sourceSeatId === sourceSeatId,
        );
        const seatLabel = typeof fact?.label === 'string' && fact.label.trim() ? fact.label : sourceSeatId;
        let classroomName: string | null = null;
        if (classroomsColl && typeof classroomsColl.findOne === 'function') {
            const room = await classroomsColl.findOne(
                { domainId, _id: seat.classroomId },
                { projection: { name: 1 } },
            );
            if (typeof room?.name === 'string' && room.name) classroomName = room.name;
        }
        return {
            seatLabel: seatLabel || sourceSeatId || null,
            classroomName,
            sourceSeatId: sourceSeatId || null,
        };
    }

    // Legacy v1 seat assignment
    const sourceSeatId = typeof matchedRow.sourceSeatId === 'string' ? matchedRow.sourceSeatId : '';
    const classroomId = assignment.classroomId instanceof ObjectId ? assignment.classroomId : null;
    if (!sourceSeatId) return null;
    let seatLabel = sourceSeatId;
    let classroomName: string | null = null;
    if (classroomId && classroomsColl && typeof classroomsColl.findOne === 'function') {
        const room = await classroomsColl.findOne({ domainId, _id: classroomId });
        if (room) {
            if (typeof room.name === 'string' && room.name) classroomName = room.name;
            try {
                const classroomMod = require('../model/exam-classroom') as typeof import('../model/exam-classroom');
                if (typeof classroomMod?.examClassroomService?.seat === 'function' && Number.isSafeInteger(assignment.layoutRevision)) {
                    const resolved = classroomMod.examClassroomService.seat(
                        room as unknown as import('../lib/classsignin-classroom-migration').ExamClassroomDoc,
                        Number(assignment.layoutRevision),
                        sourceSeatId,
                    ).label;
                    if (typeof resolved === 'string' && resolved.trim()) seatLabel = resolved;
                }
            } catch {
                // Keep sourceSeatId when classroom layout metadata is unavailable.
            }
        }
    }
    return {
        seatLabel: seatLabel || sourceSeatId || null,
        classroomName,
        sourceSeatId,
    };
}

async function resolveSeatInfoForStudent(
    domainId: string,
    tid: ObjectId,
    uid: number,
    options: {
        machineId?: string;
        seatRoster?: import('../model/exam-roster-resolver').PublishedContestSeatRosterResult | null;
        seatByUid?: ReadonlyMap<number, VigilSeatInfo>;
    } = {},
): Promise<VigilSeatInfo> {
    if (options.seatByUid) {
        const mapped = options.seatByUid.get(uid);
        if (mapped) return mapped;
    } else if (options.seatRoster !== undefined) {
        if (options.seatRoster?.status === 'published') {
            const matched = options.seatRoster.entries.find((entry) => entry.uid === uid);
            if (matched) {
                return {
                    seatLabel: matched.seatLabel || matched.sourceSeatId || null,
                    classroomName: matched.classroomName || null,
                    sourceSeatId: matched.sourceSeatId || null,
                };
            }
        }
    } else {
        const single = await tryLoadPublishedSeatForSingleUid(domainId, tid, uid);
        if (single) return single;
    }
    const machineId = options.machineId?.trim();
    if (machineId) {
        for (const collName of ['exam.endpointSeatBindings', 'endpoint.seatBindings'] as const) {
            const bindingsColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.(collName) as {
                findOne?: (query: Record<string, unknown>) => Promise<{ sourceSeatId?: string } | null>;
            } | undefined;
            if (bindingsColl && typeof bindingsColl.findOne === 'function') {
                const binding = await bindingsColl.findOne({ domainId, endpointId: machineId, status: 'active' });
                if (binding && typeof binding.sourceSeatId === 'string' && binding.sourceSeatId.trim()) {
                    return {
                        seatLabel: binding.sourceSeatId.trim(),
                        classroomName: null,
                        sourceSeatId: binding.sourceSeatId.trim(),
                    };
                }
            }
        }
    }
    return { seatLabel: null, classroomName: null, sourceSeatId: null };
}

interface ControlProjectionInput {
    finishRevocation?: ParticipantControlView['finishRevocation'];
    firstEnteredAt: Date | null;
    paused: boolean;
    controlVersion: number;
    pendingReleaseEndpoints: string[];
    networkWait: ParticipantControlView['networkWait'];
    networkWindow: ExamControlNetworkWindowRecord | null;
    vigilSync: ExamControlVigilSyncRecord | null;
}

function defaultControlProjectionInput(): ControlProjectionInput {
    return {
        firstEnteredAt: null,
        paused: false,
        controlVersion: 0,
        pendingReleaseEndpoints: [],
        networkWait: { ...NO_NETWORK_WAIT },
        networkWindow: null,
        vigilSync: null,
    };
}

function normalizeControlProjectionInput(ctrl: Partial<ParticipantControlView> | null | undefined): ControlProjectionInput {
    if (!ctrl) return defaultControlProjectionInput();
    return {
        firstEnteredAt: ctrl.firstEnteredAt ?? null,
        paused: Boolean(ctrl.paused),
        controlVersion: Number(ctrl.controlVersion ?? 0),
        ...(ctrl.finishRevocation && { finishRevocation: ctrl.finishRevocation }),
        pendingReleaseEndpoints: ctrl.pendingReleaseEndpoints ?? [],
        networkWait: ctrl.networkWait ?? { ...NO_NETWORK_WAIT },
        networkWindow: ctrl.networkWindow ?? null,
        vigilSync: ctrl.vigilSync ?? null,
    };
}

async function loadOptionalParticipantControl(
    domainId: string,
    tid: ObjectId,
    uid: number,
): Promise<ControlProjectionInput> {
    const ctrl = await getParticipantControl(domainId, tid, uid);
    return normalizeControlProjectionInput(ctrl);
}

function serializeNetworkWindow(
    record: ExamControlNetworkWindowRecord | null,
): VigilStudentNetworkWindowProjection | null {
    if (!record) return null;
    return {
        activityId: record.activityId,
        endpointId: record.endpointId,
        desiredOperation: record.desiredOperation,
        desiredWindowRevision: record.desiredWindowRevision,
        confirmedWindowRevision: record.confirmedWindowRevision,
        baseHardEndAt: record.baseHardEndAt.toISOString(),
        desiredHardEndAt: record.desiredHardEndAt.toISOString(),
        confirmedLockUntil: record.confirmedLockUntil ? record.confirmedLockUntil.toISOString() : null,
        executionStatus: record.executionStatus,
        clientConfirmed: record.clientConfirmed,
        failureReason: record.failureReason,
        retryCount: record.retryCount,
        alertSuppressedCount: record.alertSuppressedCount,
        projectionRevision: record.projectionRevision,
        updatedAt: record.updatedAt.toISOString(),
    };
}

function serializeVigilSync(record: ExamControlVigilSyncRecord | null): VigilStudentControlSyncProjection | null {
    if (!record) return null;
    return {
        syncStatus: record.syncStatus,
        stage: record.stage,
        expectedControlVersion: record.expectedControlVersion,
        sessionId: record.sessionId ?? null,
        machineId: record.machineId ?? null,
        clientConfirmed: false,
        deliveryState: record.deliveryState ?? null,
        conflictDetail: record.conflictDetail ?? null,
        errorReason: record.errorReason ?? null,
        httpStatus: record.httpStatus ?? null,
        updatedAt: record.updatedAt instanceof Date ? record.updatedAt.toISOString() : String(record.updatedAt),
    };
}

function computeStudentDeadlineSummary(
    tdoc: any,
    config: ReturnType<typeof storedSetConfigOrNull>,
    formalEnd: Date | null,
    contestEndAtDate: Date | null,
    now: Date,
    rounds: readonly RoundProjectionRow[],
    statusDoc: Record<string, unknown> | null,
) {
    const clientFinished = typeof contestModel.isClientFinished === 'function'
        ? contestModel.isClientFinished(statusDoc as any)
        : Boolean(statusDoc?.clientFinishedAt);

    let baseDeadline: Date | null = formalEnd;
    let effectiveDeadline: Date | null = formalEnd;
    let roundNo: number | null = null;
    let roundState: 'open' | 'closed' | null = null;
    let closeReason: string | null = null;

    if (config && formalEnd) {
        const latest = findLatestOpenedRound(rounds);
        if (latest) {
            roundNo = latest.roundNo;
            baseDeadline = latest.baseDeadlineAt instanceof Date && !Number.isNaN(latest.baseDeadlineAt.getTime())
                ? new Date(latest.baseDeadlineAt.getTime())
                : roundPersonalEnd(config.settings, formalEnd, latest.startedAt);
            effectiveDeadline = effectiveRoundDeadline(baseDeadline, latest.effectiveDeadlineAt);
            const supplement = latest.closeReason === 'student_hand_in' && latest.supplementPids?.length
                && !latest.legacy?.scoreLocked && now < effectiveDeadline;
            if (latest.state === 'closed' && !supplement) {
                roundState = 'closed';
                closeReason = resolveRoundCloseReason(latest.closeReason as any);
            } else if (now.getTime() >= effectiveDeadline.getTime()) {
                roundState = 'closed';
                closeReason = 'timeout';
            } else {
                roundState = 'open';
                closeReason = null;
            }
        }
    } else if (tdoc.rule === 'exam' && formalEnd && statusDoc) {
        const formalDoc = { ...tdoc, endAt: formalEnd };
        const started = isExamPaperStarted(statusDoc);
        const hasOverride = statusDoc.effectiveDeadlineAt instanceof Date
            && !Number.isNaN((statusDoc.effectiveDeadlineAt as Date).getTime());
        if (started || hasOverride) {
            const finalized = isExamPaperFinalized(statusDoc);
            const used = examAttemptsUsed(statusDoc);
            roundNo = started ? (finalized ? Math.max(1, used) : used + 1) : null;
            baseDeadline = examPaperBasePersonalEnd(formalDoc, statusDoc);
            effectiveDeadline = examPaperPersonalEnd(formalDoc, statusDoc);
            if (finalized) {
                roundState = 'closed';
                closeReason = examPaperCloseReason(statusDoc);
            } else if (now.getTime() >= effectiveDeadline.getTime()) {
                roundState = 'closed';
                closeReason = 'timeout';
            } else {
                roundState = 'open';
                closeReason = null;
            }
        }
    }

    if (!config && tdoc.rule !== 'exam' && formalEnd && statusDoc?.startAt instanceof Date) {
        const duration = typeof tdoc.duration === 'number' && tdoc.duration > 0 ? tdoc.duration * 3600000 : null;
        baseDeadline = duration ? new Date(Math.min(formalEnd.getTime(), statusDoc.startAt.getTime() + duration)) : formalEnd;
        effectiveDeadline = effectiveRoundDeadline(baseDeadline,
            statusDoc.effectiveDeadlineAt instanceof Date ? statusDoc.effectiveDeadlineAt : null);
        roundNo = 1;
        roundState = now < effectiveDeadline ? 'open' : 'closed';
        closeReason = roundState === 'closed' ? 'timeout' : null;
    }
    const canEnterAfterContestEnd = Boolean(
        !clientFinished
        && effectiveDeadline !== null
        && now.getTime() < effectiveDeadline.getTime()
        && (roundState === 'open' || (roundState === null && contestEndAtDate !== null && now.getTime() < contestEndAtDate.getTime())),
    );

    return {
        clientFinished,
        baseDeadline,
        effectiveDeadline,
        roundNo,
        roundState,
        closeReason,
        canEnterAfterContestEnd,
    };
}

function buildVigilStudentControlProjection(input: {
    resolvedDomainId: string;
    tid: ObjectId;
    tdoc: any;
    config: ReturnType<typeof storedSetConfigOrNull>;
    formalEnd: Date | null;
    contestEndAtDate: Date | null;
    uid: number;
    now: Date;
    statusDoc: Record<string, unknown> | null;
    rounds: readonly RoundProjectionRow[];
    control: ControlProjectionInput;
    seat: VigilSeatInfo;
}): VigilStudentControlProjection {
    const {
        resolvedDomainId,
        tid,
        tdoc,
        config,
        formalEnd,
        contestEndAtDate,
        uid,
        now,
        statusDoc,
        rounds,
        control,
        seat,
    } = input;

    const summary = computeStudentDeadlineSummary(
        tdoc,
        config,
        formalEnd,
        contestEndAtDate,
        now,
        rounds,
        statusDoc,
    );

    let browserUnlockAt: string | null = null;
    if (
        tdoc.entryMode === 'client_required'
        && tdoc.beginAt instanceof Date
        && !Number.isNaN(tdoc.beginAt.getTime())
        && contestEndAtDate
        && tdoc.beginAt < contestEndAtDate
    ) {
        const win = effectiveStudentLockoutWindow(tdoc, summary.effectiveDeadline);
        browserUnlockAt = win ? win.blockEnd.toISOString() : null;
    }

    const entryStage = summary.roundState === 'open'
        ? 'answering'
        : summary.roundState === 'closed'
            ? 'closed'
            : (control.firstEnteredAt ? 'waiting' : 'not_entered');

    const dynamicNetworkWait = typeof computeEffectiveNetworkWait === 'function'
        ? computeEffectiveNetworkWait(control, summary.effectiveDeadline, now)
        : control.networkWait;

    return {
        contestId: tid.toHexString(),
        domainId: resolvedDomainId,
        uid,
        effectiveDeadlineAt: summary.effectiveDeadline ? summary.effectiveDeadline.toISOString() : null,
        baseDeadlineAt: summary.baseDeadline ? summary.baseDeadline.toISOString() : null,
        contestEndAt: contestEndAtDate ? contestEndAtDate.toISOString() : null,
        browserUnlockAt,
        paused: control.paused,
        controlVersion: control.controlVersion,
        ...(control.finishRevocation && { finishRevocation: control.finishRevocation }),
        roundNo: summary.roundNo,
        roundState: summary.roundState,
        closeReason: summary.closeReason,
        entryStage,
        clientFinished: summary.clientFinished,
        seatLabel: seat.seatLabel,
        classroomName: seat.classroomName,
        sourceSeatId: seat.sourceSeatId,
        canEnterAfterContestEnd: summary.canEnterAfterContestEnd,
        vigilSync: serializeVigilSync(control.vigilSync),
        networkWait: {
            waiting: dynamicNetworkWait.waiting,
            reason: dynamicNetworkWait.reason,
            obscurePaper: dynamicNetworkWait.obscurePaper,
            confirmedLockUntil: dynamicNetworkWait.confirmedLockUntil
                ? dynamicNetworkWait.confirmedLockUntil.toISOString()
                : null,
            endpointId: dynamicNetworkWait.endpointId ?? null,
            oldEndpointReleasePending: dynamicNetworkWait.oldEndpointReleasePending === true,
        },
        networkWindow: serializeNetworkWindow(control.networkWindow),
    };
}

function resolveContestDeadlineBounds(tdoc: any) {
    const contestEndAtDate = tdoc.endAt instanceof Date && !Number.isNaN(tdoc.endAt.getTime())
        ? tdoc.endAt
        : null;
    const config = storedSetConfigOrNull(tdoc);
    const formalEnd = contestEndAtDate
        ? (config
            ? formalSetEnd(config.settings.late, contestEndAtDate)
            : (tdoc.legacyDeadline ? formalSetEnd(tdoc.legacyDeadline.late, contestEndAtDate) : contestEndAtDate))
        : null;
    return { contestEndAtDate, config, formalEnd };
}

export async function resolveRuntimeStudentWindow(tdoc: Tdoc, uid: number, now: Date) {
    const { contestEndAtDate, config, formalEnd } = resolveContestDeadlineBounds(tdoc);
    const { domainId, docId } = tdoc;
    const [status, rounds] = await Promise.all([
        contestModel.getStatus(domainId, docId, uid),
        config && formalEnd ? loadOptionalRoundsForUser(domainId, docId, uid, tdoc.participationMode === 'team') : [],
    ]);
    const summary = computeStudentDeadlineSummary(tdoc, config, formalEnd, contestEndAtDate, now, rounds, status);
    return {
        roundState: summary.roundState, canEnterAfterContestEnd: summary.canEnterAfterContestEnd,
        effectiveDeadlineAt: summary.effectiveDeadline?.toISOString() ?? null,
    };
}

export async function resolveVigilStudentControlProjection(
    domainId: string,
    tdoc: any,
    uid: number,
    options: {
        now?: Date;
        preloadedStatus?: Record<string, unknown> | null;
        preloadedRounds?: readonly RoundProjectionRow[];
        machineId?: string;
        seatRoster?: import('../model/exam-roster-resolver').PublishedContestSeatRosterResult | null;
        seatByUid?: ReadonlyMap<number, VigilSeatInfo>;
    } = {},
): Promise<VigilStudentControlProjection> {
    const now = options.now ?? new Date();
    const tid = tdoc.docId instanceof ObjectId ? tdoc.docId : new ObjectId(String(tdoc.docId));
    const resolvedDomainId = tdoc.domainId || domainId || 'system';
    const { contestEndAtDate, config, formalEnd } = resolveContestDeadlineBounds(tdoc);

    const [statusDoc, rounds, control, seat] = await Promise.all([
        options.preloadedStatus !== undefined
            ? Promise.resolve(options.preloadedStatus)
            : (typeof contestModel.getStatus === 'function'
                ? ((contestModel.getStatus(resolvedDomainId, tid, uid)) as Promise<Record<string, unknown> | null>)
                : Promise.resolve(null)),
        options.preloadedRounds !== undefined
            ? Promise.resolve([...options.preloadedRounds])
            : (config && formalEnd ? loadOptionalRoundsForUser(resolvedDomainId, tid, uid, tdoc.participationMode === 'team') : Promise.resolve([])),
        loadOptionalParticipantControl(resolvedDomainId, tid, uid),
        resolveSeatInfoForStudent(resolvedDomainId, tid, uid, {
            machineId: options.machineId,
            seatRoster: options.seatRoster,
            seatByUid: options.seatByUid,
        }),
    ]);

    return buildVigilStudentControlProjection({
        resolvedDomainId,
        tid,
        tdoc,
        config,
        formalEnd,
        contestEndAtDate,
        uid,
        now,
        statusDoc,
        rounds,
        control,
        seat,
    });
}

/** The round is already durable. Keep the remote sync outside participant and team locks. */
export async function syncOpenedVigilRound(handler: Handler, tid: ObjectId, roundNo: number) {
    const sessionId = handler.session?.examSessionId;
    if (!sessionId) return;
    const domainId = handler.domain._id;
    const uid = handler.user._id;
    const contestId = tid.toHexString();
    const identity = { contestId, domainId, ojUserId: uid, expectedSessionId: sessionId };
    const tdoc = await contestModel.get(domainId, tid);
    if (!tdoc || tdoc.domainId !== domainId || handler.session.examContestId !== contestId) throw new ValidationError('target_changed');
    const current = await resolveVigilStudentControlProjection(domainId, tdoc, uid, { seatRoster: null });
    try {
        await publishOpenedRound(identity, roundNo, current, syncStudentPersonalDeadlineOnVigil);
        logger.info('opened round synchronized domain=%s tid=%s uid=%d round=%d version=%d', domainId, tid, uid, roundNo, current.controlVersion);
    } catch (error) {
        logger.warn('opened round sync failed domain=%s tid=%s uid=%d round=%d version=%d error=%s',
            domainId, tid, uid, roundNo, current.controlVersion, error instanceof Error ? error.name : 'unknown');
        throw new ValidationError('vigil_round', null, localizedErrorText`试卷已开启，计时已开始。暂时无法确认监考状态，请刷新并通知监考教师。`);
    }
}

export async function resolveVigilStudentControlProjectionsBatch(
    domainId: string,
    tdoc: any,
    uids: readonly number[],
    options: {
        now?: Date;
        seatRoster?: import('../model/exam-roster-resolver').PublishedContestSeatRosterResult | null;
    } = {},
): Promise<Record<string, VigilStudentControlProjection>> {
    const uniqueUids = Array.from(new Set(uids.filter((u) => Number.isSafeInteger(u) && u > 0)));
    const result: Record<string, VigilStudentControlProjection> = {};
    if (!uniqueUids.length) return result;

    const now = options.now ?? new Date();
    const tid = tdoc.docId instanceof ObjectId ? tdoc.docId : new ObjectId(String(tdoc.docId));
    const resolvedDomainId = tdoc.domainId || domainId || 'system';
    const { contestEndAtDate, config, formalEnd } = resolveContestDeadlineBounds(tdoc);

    const [seatRoster, controlsMap, statusMap, roundsMap] = await Promise.all([
        options.seatRoster !== undefined
            ? Promise.resolve(options.seatRoster)
            : tryLoadPublishedSeatRoster(resolvedDomainId, tid),
        listParticipantControls(resolvedDomainId, tid, uniqueUids),
        loadContestStatusesBatch(resolvedDomainId, tid, uniqueUids),
        config && formalEnd
            ? loadOptionalRoundsForUsersBatch(resolvedDomainId, tid, uniqueUids, tdoc.participationMode === 'team')
            : Promise.resolve(new Map<number, RoundProjectionRow[]>()),
    ]);

    const seatByUid = buildSeatByUidMap(seatRoster);
    const emptySeat: VigilSeatInfo = { seatLabel: null, classroomName: null, sourceSeatId: null };

    for (const uid of uniqueUids) {
        result[String(uid)] = buildVigilStudentControlProjection({
            resolvedDomainId,
            tid,
            tdoc,
            config,
            formalEnd,
            contestEndAtDate,
            uid,
            now,
            statusDoc: statusMap.get(uid) ?? null,
            rounds: roundsMap.get(uid) ?? [],
            control: normalizeControlProjectionInput(controlsMap.get(uid)),
            seat: seatByUid.get(uid) ?? emptySeat,
        });
    }
    return result;
}

interface VigilClientSessionWriteHelpers {
    persistVigilClientSession: (
        input: {
            sid: string;
            vigilSessionId: string;
            domainId: string;
            contestId: ObjectId | string | null;
            uid: number;
            machineId: string;
            clientProtocolVersion?: number;
            clientVersion?: string;
            bindingEpoch?: number;
            bindingRevision?: number | null;
            participationMode: 'individual' | 'team';
            isTemporary: boolean;
            scopeOverride: boolean;
            scopeOverrideContestId?: ObjectId | string | null;
            scopeOverrideContestIds?: ReadonlyArray<ObjectId | string> | null;
            now?: Date;
        },
        coll?: Collection<VigilClientSessionDoc>,
    ) => Promise<void>;
    activateVigilClientSession: (
        input: {
            sessionId: string;
            domainId: string;
            contestId: ObjectId | string;
            uid: number;
            machineId: string;
            clientProtocolVersion: number;
            clientVersion: string;
            role: VigilContestRoleResolution;
            now?: Date;
        },
        coll?: Collection<VigilClientSessionDoc>,
    ) => Promise<void>;
    rollbackActivatedVigilClientSession: (
        input: {
            sessionId: string;
            domainId: string;
            contestId: ObjectId | string;
            uid: number;
            priorTargetSession?: {
                vigilSessionId: string;
                active: boolean;
                expiresAt: Date;
                machineId?: string;
                updatedAt?: Date;
            } | null;
            priorActiveSessions: ReadonlyArray<{
                vigilSessionId: string;
                active: boolean;
                expiresAt: Date;
                machineId?: string;
                updatedAt?: Date;
            }>;
            now?: Date;
        },
        coll?: Collection<VigilClientSessionDoc>,
    ) => Promise<{ restoredPriorCount: number }>;
    deleteClientSessionByVigilSessionId: (
        vigilSessionId: string,
        coll?: Collection<VigilClientSessionDoc>,
    ) => Promise<number>;
}

let cachedVigilClientSessionHelpers: VigilClientSessionWriteHelpers | null = null;
function loadVigilClientSessionHelpers(): VigilClientSessionWriteHelpers {
    if (!cachedVigilClientSessionHelpers) {
        cachedVigilClientSessionHelpers = require('@hydrooj/krypton-vigilguard/src/helpers') as VigilClientSessionWriteHelpers;
    }
    return cachedVigilClientSessionHelpers;
}

function resolveVerifiedScopeOverrideContestIds(result: VerifiedVigilSession): ObjectId[] {
    const out: ObjectId[] = [];
    const seen = new Set<string>();
    const pushHex = (raw: string | null | undefined) => {
        if (!raw || !ObjectId.isValid(raw)) return;
        const oid = new ObjectId(raw);
        const hex = oid.toHexString();
        if (!seen.has(hex)) {
            seen.add(hex);
            out.push(oid);
        }
    };
    if (Array.isArray(result.scopeOverrideContestIds)) {
        for (const item of result.scopeOverrideContestIds) pushHex(item);
    }
    if (result.scopeOverride && result.ojContestId) {
        pushHex(result.ojContestId);
    }
    return out;
}

function verifiedHasScopeOverrideForContest(result: VerifiedVigilSession, tid: ObjectId): boolean {
    if (result.scopeOverride) return true;
    return resolveVerifiedScopeOverrideContestIds(result).some((id) => id.equals(tid));
}

async function persistVigilClientSession(
    sid: string,
    result: VerifiedVigilSession,
    vigilSessionId: string,
    boundContest: { contestId: ObjectId; role: VigilContestRoleResolution } | null,
) {
    const clientSessionsColl = db.collection('vigil.client_sessions');
    const contestId = boundContest ? boundContest.contestId : null;
    const participationMode = boundContest ? boundContest.role.participationMode : 'individual';
    const scopeOverrideContestIds = resolveVerifiedScopeOverrideContestIds(result);
    const hasAnyOverride = scopeOverrideContestIds.length > 0;
    const scopeOverrideContestId = contestId && hasAnyOverride && scopeOverrideContestIds.some((id) => id.equals(contestId))
        ? contestId
        : (scopeOverrideContestIds[0] ?? null);
    await withVigilIdentity(result.ojDomainId, result.ojUserId, () => loadVigilClientSessionHelpers().persistVigilClientSession(
        {
            sid,
            vigilSessionId,
            domainId: result.ojDomainId,
            contestId,
            uid: result.ojUserId,
            machineId: result.machineId,
            clientProtocolVersion: result.clientProtocolVersion,
            clientVersion: result.clientVersion,
            bindingEpoch: result.bindingEpoch,
            bindingRevision: result.bindingRevision,
            participationMode,
            isTemporary: result.isTemporary,
            scopeOverride: hasAnyOverride,
            scopeOverrideContestId,
            scopeOverrideContestIds,
        },
        clientSessionsColl,
    ));
}

export async function resolveVigilContestRole(domainId: string, contestId: string, uid: number): Promise<VigilContestRoleResolution> {
    if (!ObjectId.isValid(contestId) || !Number.isSafeInteger(uid) || uid <= 0) throw new ValidationError('contestId');
    const tdoc = await contestModel.get(domainId, new ObjectId(contestId));
    return resolveRoleForContest(domainId, tdoc, uid);
}

async function resolveRoleForContest(domainId: string, tdoc: Tdoc, uid: number): Promise<VigilContestRoleResolution> {
    contestModel.requirePublishedForStudent(tdoc, false);
    if (contestModel.getParticipationMode(tdoc) !== 'team') {
        return buildVigilContestRoleResolution(tdoc, null, uid);
    }
    if (!contestModel.usesAcmScoring(tdoc) || !tdoc.vigilEnabled || tdoc.entryMode !== 'client_required' || tdoc.rated) {
        throw new ValidationError('participationMode');
    }
    if (contestModel.isTeamBatchFinalizationPending(tdoc)) {
        return buildVigilContestRoleResolution(tdoc, null, uid, 'team_batch_not_finalized');
    }
    try {
        await contestTeam.assertContestTeamEligibility(domainId, tdoc, uid);
    } catch (error) {
        if (!(error instanceof UserFacingError) || error.code >= 500) throw error;
        return buildVigilContestRoleResolution(tdoc, null, uid, error.message || 'ineligible');
    }
    const team = await contestTeam.getTeamByMember(domainId, tdoc.docId, uid);
    return buildVigilContestRoleResolution(tdoc, team, uid);
}

async function activateVigilClientSession(
    sessionId: string,
    domainId: string,
    contestId: string,
    uid: number,
    machineId: string,
    clientProtocolVersion: number,
    clientVersion: string,
    role: VigilContestRoleResolution,
) {
    const coll = db.collection('vigil.client_sessions');
    await withVigilIdentity(domainId, uid, () => loadVigilClientSessionHelpers().activateVigilClientSession(
        {
            sessionId,
            domainId,
            contestId,
            uid,
            machineId,
            clientProtocolVersion,
            clientVersion,
            role,
        },
        coll,
    ));
}

async function rollbackActivatedVigilClientSession(
    sessionId: string,
    domainId: string,
    contestId: string,
    uid: number,
    priorTargetSession: {
        vigilSessionId: string;
        active: boolean;
        expiresAt: Date;
        machineId?: string;
        updatedAt?: Date;
    } | null,
    priorActiveSessions: ReadonlyArray<{
        vigilSessionId: string;
        active: boolean;
        expiresAt: Date;
        machineId?: string;
        updatedAt?: Date;
    }>,
) {
    const coll = db.collection('vigil.client_sessions');
    return await withVigilIdentity(domainId, uid, () => loadVigilClientSessionHelpers().rollbackActivatedVigilClientSession(
        {
            sessionId,
            domainId,
            contestId,
            uid,
            priorTargetSession,
            priorActiveSessions,
        },
        coll,
    ));
}

function roleAccessError(role: VigilContestRoleResolution, clientProtocolVersion: number): { status: number; error: string } | null {
    if (!role.eligible) return { status: 403, error: role.reason || 'team_role_ineligible' };
    if (role.participationMode === 'team' && clientProtocolVersion < role.minClientProtocolVersion) {
        return { status: 426, error: `client_protocol_${clientProtocolVersion}_requires_${role.minClientProtocolVersion}` };
    }
    return null;
}

async function deleteLocalClientSession(vigilSessionId: string) {
    if (!vigilSessionId) return 0;
    const coll = db.collection('vigil.client_sessions');
    const owner = await coll.findOne({ vigilSessionId }, { projection: { domainId: 1, uid: 1 } });
    if (!owner) return 0;
    return withVigilIdentity(owner.domainId, owner.uid, () =>
        loadVigilClientSessionHelpers().deleteClientSessionByVigilSessionId(vigilSessionId, coll));
}

async function verifyStudentFinishIdentity(
    _domainId: string,
    _uid: number,
    studentIdInput: string,
    realNameInput: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
    // Active finish is a misfire guard, not an authority check. The
    // authoritative identity verification happens at login / approval time,
    // where the proctor has already vetted the student. By that point three
    // layers re-verify identity and they must share one baseline — the
    // login-time snapshot the student typed:
    //   - Qt Client (exam_shell.cpp) compares lastStudentId_/lastRealName_.
    //   - Vigil Server (routes.py _verify_finish_identity) compares
    //     ExamSession.extra.studentIdInput/realNameInput.
    // OJ used to compare the userbind/OJ profile instead, so a login name
    // with a stray space or variant character (which login/approval already
    // accepted) would be rejected here. We now align OJ with the other two:
    // this is a service-token-only internal call and Vigil has already
    // checked the login snapshot, so OJ only requires non-empty inputs.
    const gotStudentId = String(studentIdInput || '').trim();
    const gotRealName = String(realNameInput || '').trim();
    if (!gotStudentId || !gotRealName) return { ok: false, message: '请填写学号和姓名确认结束。' };
    return { ok: true };
}

class VigilApiHandler extends Handler {
    noCheckPermView = true;
    async prepare() {
        requireServiceToken(this, 'vigil');
    }
}

function localizedErrorTextFromMessage(message: string): LocalizedErrorText {
    // `{` in producer text is literal, not a catalog placeholder.
    if (message && !message.includes('{') && !message.includes('}')) {
        const strings = [message] as unknown as TemplateStringsArray;
        Object.defineProperty(strings, 'raw', { value: [message] });
        return new LocalizedErrorText(strings, []);
    }
    const strings = ['', ''] as unknown as TemplateStringsArray;
    Object.defineProperty(strings, 'raw', { value: ['', ''] });
    return new LocalizedErrorText(strings, [message]);
}

function throwProjectionValidationError(detail: LocalizedErrorText): never {
    throw new ValidationError('projection', null, detail);
}

function examNetworkProjectionParseDetail(error: unknown): LocalizedErrorText {
    const protocolMessage = vigilProtocolLocalizedMessage(error);
    if (protocolMessage) return protocolMessage;
    return localizedErrorTextFromMessage(error instanceof Error ? error.message : 'invalid_projection');
}

class VigilExamNetworkProjectionHandler extends VigilApiHandler {
    async post() {
        let projection;
        try {
            projection = parseVigilExamNetworkProjection(this.request.body);
        } catch (error) {
            throwProjectionValidationError(examNetworkProjectionParseDetail(error));
        }
        try {
            const applied = await examNetworkExecutionService.applyProjection(projection);
            await OplogModel.log(this, 'exam.network.execution.callback', {
                eventId: new ObjectId(projection.eventId),
                executionId: new ObjectId(projection.executionId),
                executionRevision: projection.executionRevision,
                auditRef: applied.execution.auditRef,
                requestId: projection.requestId,
                projectionRevision: projection.projectionRevision,
                changed: applied.changed,
                stage: 'callback',
            });
            this.response.body = { ok: true, changed: applied.changed };
        } catch (error) {
            if (!(error instanceof ExamNetworkExecutionError)) throw error;
            throwProjectionValidationError(error.localizedMessage);
        }
    }
}

class VigilExamNetworkWindowProjectionHandler extends VigilApiHandler {
    async post() {
        let projection;
        try {
            projection = parseVigilSingleMachineWindowProjection(this.request.body);
        } catch (error) {
            throwProjectionValidationError(examNetworkProjectionParseDetail(error));
        }
        try {
            const applied = await reconcileParticipantNetworkWindowProjection(projection);
            await OplogModel.log(this, 'exam.network.window.callback', {
                eventId: new ObjectId(projection.eventId),
                executionId: new ObjectId(projection.executionId),
                activityId: projection.activityId,
                endpointId: projection.endpointId,
                desiredWindowRevision: projection.desiredWindowRevision,
                confirmedWindowRevision: projection.confirmedWindowRevision,
                executionStatus: projection.executionStatus,
                clientConfirmed: projection.clientConfirmed,
                projectionRevision: projection.projectionRevision,
                changed: applied.changed,
                stage: 'window_callback',
            });
            this.response.body = { ok: true, changed: applied.changed };
        } catch (error) {
            if (!(error instanceof ExamNetworkExecutionError)) throw error;
            throwProjectionValidationError(error.localizedMessage);
        }
    }
}

function resolveVigilTargetDomain(
    handler: Handler,
    domainId: string | undefined,
    targetDomainId: string | undefined,
    fallbackDomainId: unknown,
): string {
    if (targetDomainId !== undefined) return targetDomainId;
    if (domainId !== undefined) return domainId;
    const body = handler.request?.body;
    if (body && typeof body === 'object' && (Object.hasOwn(body, 'targetDomainId') || Object.hasOwn(body, 'domainId'))) {
        throw new ValidationError('domainId');
    }
    if (typeof fallbackDomainId === 'string' && fallbackDomainId) return fallbackDomainId;
    throw new ValidationError('domainId');
}

// ─── POST /api/vigil/resolve-contest-role ────────────────────────────────

class VigilResolveContestRoleHandler extends VigilApiHandler {
    @post('domainId', Types.String, true)
    @param('contestId', Types.String)
    @param('uid', Types.Int)
    @param('machineId', Types.String, true)
    @param('sessionId', Types.String, true)
    @post('targetDomainId', Types.String, true)
    async post(
        _args: any,
        domainId: string | undefined,
        contestId: string,
        uid: number,
        machineId = '',
        sessionId = '',
        targetDomainId?: string,
    ) {
        const resolvedDomainId = resolveVigilTargetDomain(this, domainId, targetDomainId, _args?.domainId);
        const role = await resolveVigilContestRole(resolvedDomainId, contestId, uid);
        const trimmedMachineId = machineId.trim();
        if (trimmedMachineId && ObjectId.isValid(contestId) && typeof verifyContestSwitchEndpointEligibility === 'function') {
            const elig = await verifyContestSwitchEndpointEligibility({
                domainId: resolvedDomainId,
                tid: new ObjectId(contestId),
                endpointId: trimmedMachineId,
            });
            if (!elig.eligible) {
                await OplogModel.log(this as any, 'vigil.contest_role_resolved', {
                    domainId: resolvedDomainId,
                    contestId,
                    uid,
                    machineId: trimmedMachineId,
                    sessionId,
                    participationMode: role.participationMode,
                    eligible: false,
                    stage: 'resolve_role_endpoint_gate',
                    reason: elig.reason,
                });
                this.response.status = 403;
                this.response.body = { error: elig.reason, message: elig.message };
                return;
            }
        }
        await OplogModel.log(this as any, 'vigil.contest_role_resolved', {
            domainId: resolvedDomainId,
            contestId,
            uid,
            machineId,
            sessionId,
            participationMode: role.participationMode,
            teamId: role.teamId,
            role: role.role,
            teamRevision: role.teamRevision,
            eligible: role.eligible,
            stage: 'resolve_role',
            reason: role.reason,
        });
        this.response.body = role;
    }
}

// ─── POST /api/vigil/lookup-student ───────────────────────────────────────

class VigilLookupStudentHandler extends VigilApiHandler {
    @post('domainId', Types.String, true)
    @param('studentId', Types.String)
    @param('realName', Types.String)
    @param('contestId', Types.String, true)
    @param('ojContestId', Types.String, true)
    @param('tid', Types.String, true)
    @post('targetDomainId', Types.String, true)
    async post(
        _args: any,
        domainId: string | undefined,
        studentId: string,
        realName: string,
        contestId?: string,
        ojContestId?: string,
        tid?: string,
        targetDomainId?: string,
    ) {
        const resolvedDomainId = resolveVigilTargetDomain(this, domainId, targetDomainId, _args?.domainId);
        const result = await studentDirectory().lookupStudent(resolvedDomainId, studentId, realName, {
            contestId: contestId || ojContestId || tid,
        });

        // Hydrate eligibleContestIds → full contest payload (all rules, with
        // the fields Vigil wants for the OjContest cache).
        //
        // Field name change (vs v1): `eligibleExams` → `eligibleContests`.
        // The shape change reflects the design's pivot from exam-only to
        // any-rule client-required contests (DESIGN §5.1). Each entry now
        // includes the `rule` so the Qt Client can render different
        // workspace templates (paper for `exam`; scoreboard for `acm`).
        const eligibleContests: any[] = [];
        if (result.found && result.userId) {
            const now = new Date();
            const matchedDomainId = result.domainId || resolvedDomainId;
            const requestedCid = contestId || ojContestId || tid;
            const seenIds = new Set<string>();
            const candidateDocs: any[] = [];

            if (result.eligibleContestIds.length > 0) {
                const tdocs = await db
                    .collection('document')
                    .find({ docType: document.TYPE_CONTEST, docId: { $in: result.eligibleContestIds }, vigilEnabled: true })
                    .toArray();
                for (const t of tdocs) {
                    if (t.vigilEnabled !== true) continue;
                    const hex = String(t.docId);
                    if (seenIds.has(hex)) continue;
                    seenIds.add(hex);
                    candidateDocs.push({ tdoc: t, fromExtensionScan: false });
                }
            }

            // Q3 / A03 / X14: Discover post-T Vigil contests where this specific student
            // holds an active personal deadline extension (`now < effectiveDeadlineAt`) so
            // they can re-login into a fresh session without altering global `contest.endAt`.
            // XSVC-06: Pre-filter ended contests via batched rounds/status checks BEFORE
            // querying participant controls or seat tables so unextended students never
            // pay per-contest seat/control lookups across 7 days of ended exams.
            const postEndFilter: Record<string, unknown> = {
                domainId: matchedDomainId,
                docType: document.TYPE_CONTEST,
                vigilEnabled: true,
                endAt: { $lt: now, $gte: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) },
            };
            if (requestedCid && ObjectId.isValid(requestedCid)) {
                postEndFilter.docId = new ObjectId(requestedCid);
            }
            const postEndDocs = await db.collection('document').find(postEndFilter).toArray();
            const postEndCandidates: any[] = [];
            for (const t of postEndDocs) {
                if (t.vigilEnabled !== true) continue;
                const hex = String(t.docId);
                if (seenIds.has(hex)) continue;
                if (!contestSupportsExamAnswerControl(t)) continue;
                seenIds.add(hex);
                postEndCandidates.push(t);
            }

            if (postEndCandidates.length > 0) {
                const configPostEnd: any[] = [];
                const legacyPostEnd: any[] = [];
                for (const t of postEndCandidates) {
                    if (storedSetConfigOrNull(t)) configPostEnd.push(t);
                    else if (t.rule === 'exam') legacyPostEnd.push(t);
                }

                const roundsByTid = new Map<string, RoundProjectionRow[]>();
                if (configPostEnd.length > 0) {
                    const roundsColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('contest.rounds') as {
                        find?: (query: Record<string, unknown>) => {
                            project?: (spec: Record<string, 0 | 1>) => { toArray?: () => Promise<unknown[]> };
                            toArray?: () => Promise<unknown[]>;
                        };
                    } | undefined;
                    if (roundsColl && typeof roundsColl.find === 'function') {
                        const configTids = configPostEnd.map((t) => (t.docId instanceof ObjectId ? t.docId : new ObjectId(String(t.docId))));
                        const cursor = roundsColl.find({
                            domainId: matchedDomainId,
                            tid: { $in: configTids },
                            participantKey: `u:${result.userId}`,
                        });
                        const projected = typeof cursor?.project === 'function' ? cursor.project(ROUND_PROJECTION_FIELDS) : cursor;
                        const rows = (projected && typeof projected.toArray === 'function'
                            ? await projected.toArray()
                            : []) as RoundProjectionRow[];
                        const fallbackSingleTidHex = configTids.length === 1 ? configTids[0].toHexString() : null;
                        for (const row of rows) {
                            const tidHex = row?.tid !== undefined && row?.tid !== null
                                ? String(row.tid)
                                : fallbackSingleTidHex;
                            if (!tidHex) continue;
                            const bucket = roundsByTid.get(tidHex);
                            if (bucket) bucket.push(row);
                            else roundsByTid.set(tidHex, [row]);
                        }
                    }
                }

                const statusByTid = new Map<string, Record<string, unknown> | null>();
                const postEndTids = postEndCandidates.map((t) => (t.docId instanceof ObjectId ? t.docId : new ObjectId(String(t.docId))));
                if (typeof contestModel.getMultiStatus === 'function') {
                    const cursor = contestModel.getMultiStatus(matchedDomainId, {
                        docId: { $in: postEndTids },
                        uid: result.userId,
                    });
                    if (cursor && typeof cursor.toArray === 'function') {
                        for (const tidObj of postEndTids) {
                            statusByTid.set(tidObj.toHexString(), null);
                        }
                        const rows = (await cursor.toArray()) as Array<Record<string, unknown>>;
                        for (const row of rows) {
                            if (row?.docId !== undefined && row?.docId !== null) {
                                statusByTid.set(String(row.docId), row);
                            }
                        }
                    }
                } else if (typeof contestModel.getStatus === 'function') {
                    for (const t of legacyPostEnd) {
                        const tidObj = t.docId instanceof ObjectId ? t.docId : new ObjectId(String(t.docId));
                        statusByTid.set(
                            tidObj.toHexString(),
                            (await contestModel.getStatus(t.domainId || matchedDomainId, tidObj, result.userId)) as Record<string, unknown> | null,
                        );
                    }
                }

                for (const t of postEndCandidates) {
                    const tidObj = t.docId instanceof ObjectId ? t.docId : new ObjectId(String(t.docId));
                    const tidHex = tidObj.toHexString();
                    const { contestEndAtDate, config, formalEnd } = resolveContestDeadlineBounds(t);
                    const preloadedRounds = config ? (roundsByTid.get(tidHex) ?? []) : [];
                    if (config && preloadedRounds.length === 0) continue;
                    const preloadedStatus = statusByTid.has(tidHex)
                        ? (statusByTid.get(tidHex) ?? null)
                        : (typeof contestModel.getStatus === 'function'
                            ? ((await contestModel.getStatus(t.domainId || matchedDomainId, tidObj, result.userId)) as Record<string, unknown> | null)
                            : null);
                    const summary = computeStudentDeadlineSummary(
                        t,
                        config,
                        formalEnd,
                        contestEndAtDate,
                        now,
                        preloadedRounds,
                        preloadedStatus,
                    );
                    if (!summary.canEnterAfterContestEnd) continue;
                    candidateDocs.push({
                        tdoc: t,
                        fromExtensionScan: true,
                        preloadedRounds,
                        preloadedStatus,
                    });
                }
            }

            for (const { tdoc: t, fromExtensionScan, preloadedRounds, preloadedStatus } of candidateDocs) {
                const studentControl = await resolveVigilStudentControlProjection(
                    t.domainId || matchedDomainId,
                    t,
                    result.userId,
                    {
                        now,
                        ...(preloadedRounds !== undefined ? { preloadedRounds } : {}),
                        ...(preloadedStatus !== undefined ? { preloadedStatus } : {}),
                    },
                );
                if (fromExtensionScan && !studentControl.canEnterAfterContestEnd) continue;
                eligibleContests.push({
                    ojContestId: t.docId.toString(),
                    ojDomainId: t.domainId,
                    title: t.title,
                    rule: t.rule,
                    entryMode: t.entryMode || 'open',
                    beginAt: t.beginAt,
                    // Preserve global contest endAt (T); personal deadline lives in studentControl / personalEndAt.
                    endAt: t.endAt,
                    approvalMode: t.approvalMode || 'strict',
                    lockdownMode: !!t.lockdownMode,
                    ...buildContestNetworkSyncPayload(t),
                    screenshotIntervalMs: t.screenshotIntervalMs || 60000,
                    exclusive: false,
                    clientLoginBlockBeforeMinutes: t.clientLoginBlockBeforeMinutes ?? 60,
                    clientLoginBlockAfterMinutes: t.clientLoginBlockAfterMinutes ?? 30,
                    ...buildContestMediaSyncPayload(t, system.get('vigil.processWhitelistGlobal')),
                    personalEndAt: studentControl.effectiveDeadlineAt,
                    baseDeadlineAt: studentControl.baseDeadlineAt,
                    paused: studentControl.paused,
                    controlVersion: studentControl.controlVersion,
                    roundNo: studentControl.roundNo,
                    closeReason: studentControl.closeReason,
                    seatLabel: studentControl.seatLabel,
                    studentControl,
                });
            }
        }
        this.response.body = {
            found: result.found,
            ojUserId: result.userId,
            matchedDomainId: result.domainId,
            eligibleContests,
            // Back-compat alias for Vigil servers pinned to the v1 API
            // shape. Will be removed once Vigil server is updated.
            eligibleExams: eligibleContests,
            reason: result.reason,
        };
    }
}

// ─── POST /api/vigil/verify-switch-endpoint ──────────────────────────────

class VigilVerifySwitchEndpointHandler extends VigilApiHandler {
    @post('domainId', Types.String, true)
    @param('contestId', Types.String)
    @param('uid', Types.Int)
    @param('machineId', Types.String)
    @param('stage', Types.String, true)
    @post('targetDomainId', Types.String, true)
    async post(
        _args: any,
        domainId: string | undefined,
        contestId: string,
        uid: number,
        machineId: string,
        stage = 'approval',
        targetDomainId?: string,
    ) {
        if (!ObjectId.isValid(contestId) || !Number.isSafeInteger(uid) || uid <= 0 || !machineId.trim()) {
            this.response.status = 400;
            this.response.body = { ok: false, error: 'invalid_switch_endpoint_query' };
            return;
        }
        const resolvedDomainId = resolveVigilTargetDomain(this, domainId, targetDomainId, _args?.domainId || 'system');
        const tid = new ObjectId(contestId);
        const elig = await verifyContestSwitchEndpointEligibility({
            domainId: resolvedDomainId,
            tid,
            endpointId: machineId.trim(),
        });
        await OplogModel.log(this as any, 'vigil.switch_endpoint_verified', {
            domainId: resolvedDomainId,
            contestId,
            uid,
            machineId: machineId.trim(),
            stage: stage === 'activation' ? 'activation' : 'approval',
            networkLockActive: elig.networkLockActive,
            isSpare: elig.isSpare,
            eligible: elig.eligible,
            reason: elig.reason,
        });
        this.response.body = {
            ok: true,
            eligible: elig.eligible,
            networkLockActive: elig.networkLockActive,
            isSpare: elig.isSpare,
            reason: elig.reason,
            message: elig.message,
        };
    }
}

// ─── POST /api/vigil/notify-session-opened ────────────────────────────────

class VigilNotifySessionOpenedHandler extends VigilApiHandler {
    @param('sessionId', Types.String)
    @param('ojUserId', Types.Int)
    @post('domainId', Types.String, true)
    @param('tid', Types.String)
    @param('machineId', Types.String)
    @param('clientProtocolVersion', Types.Int, true)
    @param('clientVersion', Types.String, true)
    @post('targetDomainId', Types.String, true)
    async post(
        _args: any,
        sessionId: string,
        ojUserId: number,
        domainId: string | undefined,
        tid: string,
        machineId: string,
        clientProtocolVersion = 0,
        clientVersion = '',
        targetDomainId?: string,
    ) {
        const resolvedDomainId = resolveVigilTargetDomain(this, domainId, targetDomainId, _args?.domainId);
        const role = await resolveVigilContestRole(resolvedDomainId, tid, ojUserId);
        const denied = roleAccessError(role, clientProtocolVersion);
        if (denied) {
            this.response.status = denied.status;
            this.response.body = denied;
            return;
        }
        const tidObj = new ObjectId(tid);
        let switchElig: Awaited<ReturnType<typeof verifyContestSwitchEndpointEligibility>> | null = null;
        if (typeof verifyContestSwitchEndpointEligibility === 'function') {
            switchElig = await verifyContestSwitchEndpointEligibility({
                domainId: resolvedDomainId,
                tid: tidObj,
                endpointId: machineId,
            });
            if (!switchElig.eligible) {
                await OplogModel.log(this as any, 'vigil.session_opened_rejected', {
                    sessionId,
                    ojUserId,
                    domainId: resolvedDomainId,
                    tid,
                    machineId,
                    stage: 'activation_endpoint_gate',
                    reason: switchElig.reason,
                });
                this.response.status = 403;
                this.response.body = { error: switchElig.reason, message: switchElig.message };
                return;
            }
        }
        const hasActiveNetworkLock = Boolean(switchElig?.networkLockActive);
        let tdocForProjection: Tdoc | null = null;
        if (hasActiveNetworkLock) {
            try {
                tdocForProjection = await contestModel.get(resolvedDomainId, tidObj);
            } catch (contestLoadErr) {
                await OplogModel.log(this as any, 'vigil.session_opened_rejected', {
                    sessionId,
                    ojUserId,
                    domainId: resolvedDomainId,
                    tid,
                    machineId,
                    stage: 'active_network_lock_contest_load_failed',
                    reason: contestLoadErr instanceof Error ? contestLoadErr.message : String(contestLoadErr),
                });
                this.response.status = 503;
                this.response.body = {
                    error: 'exam_network_lock_unavailable',
                    message: '无法读取本场网络锁考试配置，已阻断入场。',
                };
                return;
            }
            if (!tdocForProjection) {
                await OplogModel.log(this as any, 'vigil.session_opened_rejected', {
                    sessionId,
                    ojUserId,
                    domainId: resolvedDomainId,
                    tid,
                    machineId,
                    stage: 'active_network_lock_contest_missing',
                    reason: 'contest_not_found',
                });
                this.response.status = 503;
                this.response.body = {
                    error: 'exam_network_lock_unavailable',
                    message: '未找到本场网络锁考试配置，已阻断入场。',
                };
                return;
            }
            // XSVC-04: Pre-load and verify the frozen network policy BEFORE calling
            // `activateVigilClientSession` so a policy-store outage fails closed with 503
            // without deactivating M1's active session or mutating examControls.
            if (switchElig?.execution?.policyRef && switchElig.execution.schoolId) {
                const netConfig = require('../model/exam-network-config') as typeof import('../model/exam-network-config');
                if (typeof netConfig?.loadExamPolicyRevisionByFrozenRef === 'function') {
                    try {
                        await netConfig.loadExamPolicyRevisionByFrozenRef({
                            domainId: resolvedDomainId,
                            schoolId: switchElig.execution.schoolId,
                            reference: switchElig.execution.policyRef,
                        });
                    } catch (policyLoadErr) {
                        await OplogModel.log(this as any, 'vigil.session_opened_rejected', {
                            sessionId,
                            ojUserId,
                            domainId: resolvedDomainId,
                            tid,
                            machineId,
                            stage: 'active_network_lock_policy_load_failed',
                            reason: policyLoadErr instanceof Error ? policyLoadErr.message : String(policyLoadErr),
                        });
                        this.response.status = 503;
                        this.response.body = {
                            error: 'exam_network_lock_unavailable',
                            message: '无法读取本场网络锁策略，已阻断入场。',
                        };
                        return;
                    }
                }
            }
        } else {
            tdocForProjection = await contestModel.get(resolvedDomainId, tidObj).catch(() => null);
        }
        // Snapshot prior machineIds and active sessions before activation updates vigil.client_sessions.
        let previousMachineIds: string[] = [];
        let priorActiveSessions: Array<{
            vigilSessionId: string;
            active: boolean;
            expiresAt: Date;
            machineId?: string;
            updatedAt?: Date;
        }> = [];
        let priorTargetSession: {
            vigilSessionId: string;
            active: boolean;
            expiresAt: Date;
            machineId?: string;
            updatedAt?: Date;
        } | null = null;
        try {
            const priorSessions = await db
                .collection('vigil.client_sessions')
                .find({ domainId: resolvedDomainId, contestId: tidObj, uid: ojUserId })
                .toArray();
            previousMachineIds = Array.from(
                new Set(
                    priorSessions
                        .map((row: any) => (typeof row?.machineId === 'string' ? row.machineId.trim() : ''))
                        .filter((mid: string) => Boolean(mid) && mid !== machineId.trim()),
                ),
            );
            for (const row of priorSessions as Array<Record<string, unknown>>) {
                const vigilSid = typeof row?.vigilSessionId === 'string' ? row.vigilSessionId : '';
                if (!vigilSid) continue;
                const expiresAt = row.expiresAt instanceof Date && !Number.isNaN(row.expiresAt.getTime())
                    ? new Date(row.expiresAt.getTime())
                    : new Date(Date.now() + 12 * 60 * 60 * 1000);
                const snapshot = {
                    vigilSessionId: vigilSid,
                    active: row.active !== false,
                    expiresAt,
                    ...(typeof row.machineId === 'string' ? { machineId: row.machineId } : {}),
                    ...(row.updatedAt instanceof Date ? { updatedAt: new Date(row.updatedAt.getTime()) } : {}),
                };
                if (vigilSid === sessionId) {
                    priorTargetSession = snapshot;
                } else if (row.active !== false) {
                    priorActiveSessions.push(snapshot);
                }
            }
        } catch {
            previousMachineIds = [];
            priorActiveSessions = [];
            priorTargetSession = null;
        }
        await activateVigilClientSession(sessionId, resolvedDomainId, tid, ojUserId, machineId, clientProtocolVersion, clientVersion, role);
        if (tdocForProjection && typeof reconcileStudentMachineSwitchNetworkLock === 'function') {
            try {
                await reconcileStudentMachineSwitchNetworkLock({
                    domainId: resolvedDomainId,
                    tid: tidObj,
                    tdoc: tdocForProjection,
                    uid: ojUserId,
                    sessionId,
                    newMachineId: machineId,
                    previousMachineIds,
                });
            } catch (switchError) {
                const reason = switchError instanceof Error ? switchError.message : String(switchError);
                if (hasActiveNetworkLock) {
                    let restoredPriorCount = 0;
                    let rollbackError: string | null = null;
                    try {
                        const rollback = await rollbackActivatedVigilClientSession(
                            sessionId,
                            resolvedDomainId,
                            tid,
                            ojUserId,
                            priorTargetSession,
                            priorActiveSessions,
                        );
                        restoredPriorCount = rollback.restoredPriorCount;
                    } catch (err) {
                        rollbackError = err instanceof Error ? err.message : String(err);
                    }
                    if (typeof latchMachineSwitchLockApplyFailed === 'function') {
                        await latchMachineSwitchLockApplyFailed({
                            domainId: resolvedDomainId,
                            tid: tidObj,
                            uid: ojUserId,
                            endpointId: machineId,
                            failureReason: reason,
                            activityId: switchElig?.execution?.activityId,
                            eventId: switchElig?.event?._id?.toHexString(),
                            executionId: switchElig?.execution?._id?.toHexString(),
                            networkPolicyRevision: switchElig?.execution?.networkPolicyRevision,
                            baseHardEndAt: switchElig?.execution?.hardEndAt,
                        }).catch(() => undefined);
                    }
                    await OplogModel.log(this as any, 'vigil.session_opened_network_switch_failed', {
                        sessionId,
                        ojUserId,
                        domainId: resolvedDomainId,
                        tid,
                        machineId,
                        stage: 'switch_network_reconcile_failed',
                        reason,
                        restoredPriorCount,
                        ...(rollbackError ? { rollbackError } : {}),
                    });
                    this.response.status = 503;
                    this.response.body = {
                        error: 'exam_network_lock_reconcile_failed',
                        message: '单机网络锁同步前置失败，已阻断入场并遮蔽试卷。',
                    };
                    return;
                }
                void OplogModel.log(this as any, 'vigil.session_opened_network_switch_warn', {
                    sessionId,
                    ojUserId,
                    domainId: resolvedDomainId,
                    tid,
                    machineId,
                    reason,
                });
            }
        }
        await OplogModel.log(this as any, 'vigil.session_opened', {
            sessionId,
            ojUserId,
            domainId: resolvedDomainId,
            tid,
            machineId,
            clientProtocolVersion,
            clientVersion,
            participationMode: role.participationMode,
            teamId: role.teamId,
            role: role.role,
            teamRevision: role.teamRevision,
        });
        // Persist last-seen machine id on the user doc only after switch reconciliation succeeds.
        try {
            await UserModel.coll.updateOne({ _id: ojUserId }, { $set: { vigilLastSeenMachineId: machineId, vigilLastSessionAt: new Date() } as any });
        } catch {
            /* best-effort */
        }
        const studentControl = tdocForProjection
            ? await resolveVigilStudentControlProjection(resolvedDomainId, tdocForProjection, ojUserId, { machineId })
            : null;
        this.response.body = { ok: true, role, ...(studentControl ? { studentControl } : {}) };
    }
}

// ─── POST /api/vigil/student-control-state ────────────────────────────────

class VigilStudentControlStateHandler extends VigilApiHandler {
    @post('domainId', Types.String, true)
    @param('contestId', Types.String)
    @param('ojUserId', Types.Int)
    @param('machineId', Types.String, true)
    @post('targetDomainId', Types.String, true)
    async post(
        _args: any,
        domainId: string | undefined,
        contestId: string,
        ojUserId: number,
        machineId = '',
        targetDomainId?: string,
    ) {
        if (!ObjectId.isValid(contestId) || !Number.isSafeInteger(ojUserId) || ojUserId <= 0) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_student_control_query' };
            return;
        }
        const resolvedDomainId = resolveVigilTargetDomain(this, domainId, targetDomainId, _args?.domainId || 'system');
        const tid = new ObjectId(contestId);
        const tdoc: any =
            (await contestModel.get(resolvedDomainId, tid).catch(() => null))
            || (await db.collection('document').findOne({ docType: document.TYPE_CONTEST, docId: tid }));
        if (!tdoc) {
            this.response.status = 404;
            this.response.body = { error: 'contest_not_found' };
            return;
        }
        const studentControl = await resolveVigilStudentControlProjection(
            tdoc.domainId || resolvedDomainId,
            tdoc,
            ojUserId,
            { machineId },
        );
        this.response.body = { ok: true, studentControl };
    }
}

// ─── POST /api/vigil/student-control-states-batch ─────────────────────────

const STUDENT_CONTROL_BATCH_MAX_UIDS = 1000;
const STUDENT_CONTROL_BATCH_MAX_RAW_UIDS = 5000;

class VigilStudentControlStatesBatchHandler extends VigilApiHandler {
    async post(_args: any) {
        const body = this.request?.body as Record<string, unknown> | undefined;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_student_control_batch_query' };
            return;
        }
        const contestId = typeof body.contestId === 'string' ? body.contestId.trim() : '';
        if (!ObjectId.isValid(contestId) || !Array.isArray(body.uids)) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_student_control_batch_query' };
            return;
        }
        if (body.uids.length > STUDENT_CONTROL_BATCH_MAX_RAW_UIDS) {
            this.response.status = 400;
            this.response.body = { error: 'student_control_batch_limit_exceeded' };
            return;
        }

        const rawTargetDomain = body.targetDomainId;
        const rawDomain = body.domainId;
        let resolvedDomainId = typeof _args?.domainId === 'string' && _args.domainId ? _args.domainId : 'system';
        if (rawTargetDomain !== undefined && rawTargetDomain !== null && rawTargetDomain !== '') {
            if (typeof rawTargetDomain !== 'string' || !rawTargetDomain.trim()) {
                this.response.status = 400;
                this.response.body = { error: 'invalid_student_control_batch_query' };
                return;
            }
            resolvedDomainId = rawTargetDomain.trim();
        } else if (rawDomain !== undefined && rawDomain !== null && rawDomain !== '') {
            if (typeof rawDomain !== 'string' || !rawDomain.trim()) {
                this.response.status = 400;
                this.response.body = { error: 'invalid_student_control_batch_query' };
                return;
            }
            resolvedDomainId = rawDomain.trim();
        }

        const uniqueUidSet = new Set<number>();
        for (const item of body.uids) {
            const parsed = typeof item === 'number'
                ? item
                : (typeof item === 'string' && /^\d+$/.test(item.trim()) ? Number(item.trim()) : Number.NaN);
            if (!Number.isSafeInteger(parsed) || parsed <= 0) {
                this.response.status = 400;
                this.response.body = { error: 'invalid_student_control_batch_query' };
                return;
            }
            uniqueUidSet.add(parsed);
            if (uniqueUidSet.size > STUDENT_CONTROL_BATCH_MAX_UIDS) {
                this.response.status = 400;
                this.response.body = { error: 'student_control_batch_limit_exceeded' };
                return;
            }
        }

        const tid = new ObjectId(contestId);
        const tdoc: any =
            (await contestModel.get(resolvedDomainId, tid).catch(() => null))
            || (await db.collection('document').findOne({ docType: document.TYPE_CONTEST, docId: tid }));
        if (!tdoc) {
            this.response.status = 404;
            this.response.body = { error: 'contest_not_found' };
            return;
        }
        const states = await resolveVigilStudentControlProjectionsBatch(
            tdoc.domainId || resolvedDomainId,
            tdoc,
            Array.from(uniqueUidSet),
        );
        this.response.body = { ok: true, states };
    }
}

// ─── POST /api/vigil/notify-session-closed ────────────────────────────────

class VigilNotifySessionClosedHandler extends VigilApiHandler {
    @param('sessionId', Types.String)
    @param('closeReason', Types.String, true)
    async post(_args: any, sessionId: string, closeReason?: string) {
        const deletedLocalClientSessions = await deleteLocalClientSession(sessionId);
        await OplogModel.log(this as any, 'vigil.session_closed', {
            sessionId,
            closeReason,
            deletedLocalClientSessions,
        });
        this.response.body = { ok: true };
    }
}

// ─── POST /api/vigil/student-finish ──────────────────────────────────────

function examModeSelectorUrl(handler: Handler, domainId: string): string {
    const resolvedDomain = domainId || String((handler as any).domain?._id || (handler as any).args?.domainId || 'system');
    if (typeof (handler as any).url === 'function') {
        try {
            const url = (handler as any).url('exam_mode_home', { domainId: resolvedDomain });
            if (typeof url === 'string' && url.startsWith('/')) return url;
        } catch {
            // Fall through to deterministic path computation when router is not booted (unit tests).
        }
    }
    if (!resolvedDomain || resolvedDomain === 'system') return '/exam-mode';
    const domain = (handler as any).domain as { _id?: unknown; host?: string | string[] } | undefined;
    const reqHost = (handler as any).request?.host;
    const host = domain?.host;
    const matchesCustomHost = Boolean(
        reqHost
        && String(domain?._id || (handler as any).args?.domainId || '') === resolvedDomain
        && (Array.isArray(host) ? host.includes(reqHost) : Boolean(host) && reqHost === host),
    );
    if (matchesCustomHost) return '/exam-mode';
    return `/d/${encodeURIComponent(resolvedDomain)}/exam-mode`;
}

function isPublishedVisibleVigilContest(tdoc: any, domainId: string, excludedTid: ObjectId): boolean {
    if (!tdoc || tdoc.vigilEnabled !== true || tdoc.hidden === true) return false;
    const docId = tdoc.docId instanceof ObjectId ? tdoc.docId : (ObjectId.isValid(String(tdoc.docId || '')) ? new ObjectId(String(tdoc.docId)) : null);
    if (!docId || docId.equals(excludedTid)) return false;
    if ((tdoc.domainId || 'system') !== domainId) return false;
    const cfg = storedSetConfigOrNull(tdoc);
    if (cfg && cfg.publication !== 'published') return false;
    return true;
}

/**
 * Bounded O(1)-batched probe used ONLY on `/vigil-launch` when the verified
 * initial `ojContestId` is already `isClientFinished` for a non-temporary
 * student. Returns remaining active/upcoming eligible Vigil contest IDs in the
 * same domain so `/vigil-launch` can explicitly unbind on Vigil Server before
 * landing in an unbound selector session (`contestId: null`).
 */
async function findOtherActiveVigilContestIdsForLaunch(
    domainId: string,
    finishedTid: ObjectId,
    uid: number,
    now: Date,
): Promise<string[]> {
    const docColl = (db as { collection?: (name: string) => unknown } | undefined)?.collection?.('document') as {
        find?: (query: Record<string, unknown>) => {
            limit?: (n: number) => { toArray?: () => Promise<any[]> };
            toArray?: () => Promise<any[]>;
        };
    } | undefined;
    if (!docColl || typeof docColl.find !== 'function') return [];

    const nowMs = now.getTime();
    const dayMs = 24 * 60 * 60 * 1000;
    const horizon = new Date(nowMs + dayMs);
    const guard = (global as any).Hydro?.model?.vigilguard;
    const userbind = (global as any).Hydro?.model?.userbind;

    let candidates: any[] = [];
    let preCheckedEligibility = false;
    if (typeof userbind?.computeEligibleContests === 'function') {
        const eligibleIds = (await userbind.computeEligibleContests(domainId, uid)) as ObjectId[];
        const otherIds = (Array.isArray(eligibleIds) ? eligibleIds : []).filter(
            (id) => id instanceof ObjectId && !id.equals(finishedTid),
        );
        if (!otherIds.length) return [];
        const cursor = docColl.find({
            domainId,
            docType: document.TYPE_CONTEST,
            docId: { $in: otherIds },
            vigilEnabled: true,
        });
        const rawDocs = (await cursor?.toArray?.()) || [];
        candidates = rawDocs.filter((doc) => {
            if (!isPublishedVisibleVigilContest(doc, domainId, finishedTid)) return false;
            const endMs = doc.endAt instanceof Date ? doc.endAt.getTime() : Number.NaN;
            return Number.isFinite(endMs) && endMs > nowMs;
        });
        preCheckedEligibility = true;
    } else {
        const cursor = docColl.find({
            domainId,
            docType: document.TYPE_CONTEST,
            vigilEnabled: true,
            docId: { $ne: finishedTid },
            endAt: { $gt: now },
            beginAt: { $lte: horizon },
        });
        const limited = typeof cursor?.limit === 'function' ? cursor.limit(50) : cursor;
        const rawDocs = (await limited?.toArray?.()) || [];
        candidates = rawDocs.filter((doc) => {
            if (!isPublishedVisibleVigilContest(doc, domainId, finishedTid)) return false;
            const beginMs = doc.beginAt instanceof Date ? doc.beginAt.getTime() : Number.NaN;
            const endMs = doc.endAt instanceof Date ? doc.endAt.getTime() : Number.NaN;
            return Number.isFinite(beginMs) && Number.isFinite(endMs) && endMs > nowMs && beginMs <= nowMs + dayMs;
        });
    }
    if (!candidates.length) return [];

    const candidateTids = candidates.map((doc) => (doc.docId instanceof ObjectId ? doc.docId : new ObjectId(String(doc.docId))));
    const statusByTid = new Map<string, Record<string, unknown> | null>();
    if (typeof contestModel.getMultiStatus === 'function') {
        const cursor = contestModel.getMultiStatus(domainId, { docId: { $in: candidateTids }, uid });
        const rows = (cursor && typeof cursor.toArray === 'function' ? await cursor.toArray() : []) as Array<Record<string, unknown>>;
        for (const row of rows) {
            if (row?.docId !== undefined && row?.docId !== null) {
                statusByTid.set(String(row.docId), row);
            }
        }
    } else if (typeof contestModel.getStatus === 'function') {
        for (const candidateTid of candidateTids) {
            statusByTid.set(
                candidateTid.toHexString(),
                (await contestModel.getStatus(domainId, candidateTid, uid)) as Record<string, unknown> | null,
            );
        }
    }

    const remainingIds: string[] = [];
    const seen = new Set<string>();
    let cachedGroupNames: string[] | null = null;
    for (let i = 0; i < candidates.length; i += 1) {
        const doc = candidates[i];
        const candidateTid = candidateTids[i];
        const candidateHex = candidateTid.toHexString();
        if (seen.has(candidateHex)) continue;
        const statusDoc = statusByTid.get(candidateHex) ?? null;
        const finished = typeof contestModel.isClientFinished === 'function'
            ? contestModel.isClientFinished(statusDoc as any)
            : Boolean(statusDoc?.clientFinishedAt);
        if (finished) continue;
        if (doc._code && !statusDoc?.attend) continue;
        if (!preCheckedEligibility) {
            if (typeof contestModel.hasParticipantScope === 'function' && contestModel.hasParticipantScope(doc)) {
                if (!guard?.hitsParticipantScope || !(await guard.hitsParticipantScope(domainId, doc, uid))) continue;
            }
            if (Array.isArray(doc.assign) && doc.assign.length > 0) {
                if (typeof UserModel?.listGroup !== 'function') continue;
                if (cachedGroupNames === null) {
                    const groups = await UserModel.listGroup(domainId, uid);
                    cachedGroupNames = (Array.isArray(groups) ? groups : []).map((g: any) => String(g?.name || ''));
                }
                const groupNames = cachedGroupNames;
                if (!doc.assign.some((name: string) => groupNames.includes(name))) continue;
            }
            if (typeof contestModel.getParticipationMode === 'function' && contestModel.getParticipationMode(doc) === 'team') {
                try {
                    const role = await resolveRoleForContest(domainId, doc, uid);
                    if (!role.eligible) continue;
                } catch {
                    continue;
                }
            }
        }
        seen.add(candidateHex);
        remainingIds.push(candidateHex);
    }
    return remainingIds;
}

class VigilFinishStatusHandler extends VigilApiHandler {
    async post() {
        const { lookupClientFinishes } = require('./exam-finish-intent') as typeof import('./exam-finish-intent');
        this.response.body = await lookupClientFinishes(this.request.body);
    }
}

class VigilStudentFinishHandler extends VigilApiHandler {
    @param('sessionId', Types.String)
    @param('ojUserId', Types.Int)
    @param('ojContestId', Types.String)
    @param('closeReason', Types.String, true)
    @param('machineId', Types.String, true)
    @param('studentIdInput', Types.String, true)
    @param('realNameInput', Types.String, true)
    async post(
        _args: any,
        sessionId: string,
        ojUserId: number,
        ojContestId: string,
        closeReason = 'student_exit',
        machineId = '',
        studentIdInput = '',
        realNameInput = '',
    ) {
        const requestedAt = new Date();
        if (!ObjectId.isValid(ojContestId)) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_contest_id' };
            return;
        }
        const tid = new ObjectId(ojContestId);
        const tdoc: any =
            (await contestModel.get('system', tid).catch(() => null)) ||
            (await db.collection('document').findOne({ docType: document.TYPE_CONTEST, docId: tid }));
        if (!tdoc) {
            this.response.status = 404;
            this.response.body = { error: 'contest_not_found' };
            return;
        }
        const domainId = tdoc.domainId || 'system';
        const identity = await verifyStudentFinishIdentity(domainId, ojUserId, studentIdInput, realNameInput);
        if (!identity.ok) {
            const failedIdentity = identity as { ok: false; message: string };
            this.response.status = 403;
            this.response.body = { error: 'identity_mismatch', message: failedIdentity.message };
            return;
        }

        const before = await contestModel.getStatus(domainId, tid, ojUserId);
        const alreadyFinished = contestModel.isClientFinished(before);
        const hasPaper = tdoc.setConfig !== undefined || tdoc.rule === 'exam';
        const markFinished = async () => {
            await contestModel.markClientFinished(domainId, tid, ojUserId, {
                reason: closeReason || (hasPaper ? 'student_submit' : 'student_exit'),
                sessionId,
                machineId,
                studentIdInput,
                realNameInput,
            });
        };
        let rids: ObjectId[] = [];
        if (!alreadyFinished && hasPaper) {
            const { finalizePaperForUser } = require('./paper') as typeof import('./paper');
            rids = await finalizePaperForUser(domainId, tid, ojUserId, {
                tdoc,
                requestedAt,
                expectedAttempt: before,
                markClientFinished: markFinished,
                closeReason: 'student_hand_in',
                source: 'vigil_student_finish',
                meta: {
                    clientFinished: true,
                    sessionId,
                    closeReason,
                },
            });
        } else if (!alreadyFinished) {
            await markFinished();
        }

        // Qt Client's active finish button closes the Vigil session on Vigil Server;
        // always delete the local client session here so OJ and Vigil never diverge.
        // Multi-contest web paper submission unbinding lives in PaperFinalizeHandler.
        const deletedLocalClientSessions = await deleteLocalClientSession(sessionId);
        invalidateVigilLockoutForUser(domainId, ojUserId);
        const studentControl = await resolveVigilStudentControlProjection(domainId, tdoc, ojUserId, { machineId });
        await OplogModel.log(this as any, 'vigil.student_finish', {
            sessionId,
            ojUserId,
            ojContestId,
            closeReason,
            machineId,
            finalizedRecords: rids.length,
            alreadyFinished,
            deletedLocalClientSessions,
        });
        this.response.body = {
            ok: true,
            alreadyFinished,
            rids,
            count: rids.length,
            rule: tdoc.rule,
            deletedLocalClientSessions,
            studentControl,
        };
    }
}

// ─── POST /api/vigil/reset-student-finish ────────────────────────────────

class VigilResetStudentFinishHandler extends VigilApiHandler {
    @param('sessionId', Types.String, true)
    @param('ojUserId', Types.Int)
    @param('ojContestId', Types.String)
    @param('proctorOjUserId', Types.Int, true)
    async post(_args: any, sessionId: string | undefined, ojUserId: number, ojContestId: string, proctorOjUserId?: number) {
        if (!ObjectId.isValid(ojContestId)) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_contest_id' };
            return;
        }
        const tid = new ObjectId(ojContestId);
        const tdoc: any = await db.collection('document').findOne({ docType: document.TYPE_CONTEST, docId: tid });
        if (!tdoc) {
            this.response.status = 404;
            this.response.body = { error: 'contest_not_found' };
            return;
        }
        if (contestSupportsExamAnswerControl(tdoc)) {
            this.response.status = 409;
            this.response.body = {
                error: 'use_exam_control_undo_hand_in',
                message: '当前比赛/考试由考中作答控制管理，请前往考生详情「作答控制」使用「撤回交卷」。',
            };
            return;
        }
        const domainId = tdoc.domainId || 'system';
        await contestModel.clearClientFinished(domainId, tid, ojUserId);
        invalidateVigilLockoutForUser(domainId, ojUserId);
        const studentControl = await resolveVigilStudentControlProjection(domainId, tdoc, ojUserId);
        await OplogModel.log(this as any, 'vigil.student_finish_reset', {
            sessionId,
            ojUserId,
            ojContestId,
            proctorOjUserId,
        });
        this.response.body = { ok: true, studentControl };
    }
}

// ─── POST /api/vigil/exchange-access-token ────────────────────────────────

function entryFailure(status: number, error: string | { error: string; status?: number }, title: string, message: string) {
    const body = typeof error === 'string' ? { error, message } : error;
    return { ok: false as const, status, title, message, body };
}

async function enterVigilSession(handler: Handler, sessionId: string, accessToken: string) {
    let stage = 'verify';
    const phases: Record<string, number> = {};
    let started = performance.now();
    const nextStage = (next: string) => {
        const now = performance.now();
        phases[stage] = Math.round(now - started);
        started = now;
        stage = next;
    };
    let verified: VerifiedVigilSession | undefined;
    try {
        const result = await verifyAccessTokenWithVigil(sessionId, accessToken);
        if (!result.valid) {
            return entryFailure(401, { error: 'invalid token' }, '会话已过期或无效', '此考试启动链接已失效。请联系考务重新发起登录。');
        }
        verified = result;
        const { ojDomainId: domainId, ojContestId: contestId, ojUserId: uid } = result;
        const targetUser = await UserModel.getById(domainId, uid);
        if (targetUser && ((targetUser as any).isVirtual === true || (targetUser as any)._udoc?.isVirtual === true)) {
            return entryFailure(403, 'virtual_account_forbidden', '不允许使用虚拟账号登录', '虚拟账号不可登录考试客户端。');
        }
        const redirect = examModeSelectorUrl(handler, domainId);

        if (!contestId) {
            nextStage('bind');
            const sid = randomBytes(16).toString('hex');
            await persistVigilClientSession(sid, result, sessionId, null);
            handler.session.sessionId = sid;
            handler.session.examSessionId = sessionId;
            delete handler.session.examContestId;
            handler.session.uid = uid;
            nextStage('redirect');
            logExamLaunch(handler.session, sid, result.clientVersion, phases);
            return { ok: true as const, redirect };
        }

        nextStage('role');
        const tid = new ObjectId(contestId);
        const tdoc = await contestModel.get(domainId, tid);
        const role = await resolveRoleForContest(domainId, tdoc, uid);
        const denied = roleAccessError(role, result.clientProtocolVersion);
        if (denied) {
            const title = denied.status === 426 ? '客户端版本过低' : '无权进入团队比赛';
            return entryFailure(denied.status, denied, title, denied.error);
        }

        nextStage('scope');
        const guard = (global as any).Hydro?.model?.vigilguard;
        if (!guard?.hitsParticipantScope && typeof contestModel.hasParticipantScope === 'function' && contestModel.hasParticipantScope(tdoc)) {
            throw new Error('Vigil participant scope service is unavailable');
        }
        if (
            guard?.hitsParticipantScope
            && !(await guard.hitsParticipantScope(domainId, tdoc, uid))
            && !verifiedHasScopeOverrideForContest(result, tid)
        ) {
            const message = '你不在当前比赛允许的学校或用户组范围内。';
            await OplogModel.log(handler, 'vigilguard.scope_miss', { sessionId, ojContestId: contestId, uid, message });
            return entryFailure(403, 'scope_miss', '无权进入比赛', message);
        }

        nextStage('status');
        const statusDoc = (await contestModel.getStatus(domainId, tid, uid)) as Record<string, unknown> | null;
        if (contestModel.isClientRequired(tdoc) && contestModel.isClientFinished(statusDoc as any)) {
            const remainingContestIds = result.isTemporary
                ? []
                : await findOtherActiveVigilContestIdsForLaunch(domainId, tid, uid, new Date());
            if (!remainingContestIds.length) {
                return entryFailure(
                    403,
                    'student_finished',
                    '已主动结束',
                    '你已在客户端主动结束本场比赛/考试，不能再次进入。请联系监考老师重置主动结束状态。',
                );
            }
            let unbindResult: VigilUnbindContestResult;
            try {
                unbindResult = await unbindContestOnVigil({
                    sessionId,
                    ojDomainId: domainId,
                    expectedContestId: contestId,
                    ojUserId: uid,
                    remainingContestIds,
                });
            } catch (unbindError) {
                await OplogModel.log(handler, 'vigilguard.finished_launch_unbind_failed', {
                    sessionId,
                    ojContestId: contestId,
                    uid,
                    remainingContestIds,
                    ...classifyVigilBridgeFailure(unbindError),
                });
                return entryFailure(
                    403,
                    'student_finished',
                    '已主动结束',
                    '你已在客户端主动结束本场比赛/考试，且监考端未能解绑至考试选择页，不能再次进入。请联系监考老师处理。',
                );
            }
            if (unbindResult.status !== 'unbound') {
                await OplogModel.log(handler, 'vigilguard.finished_launch_unbind_rejected', {
                    sessionId,
                    ojContestId: contestId,
                    uid,
                    remainingContestIds,
                    reason: unbindResult.reason,
                    httpStatus: unbindResult.httpStatus ?? null,
                });
                return entryFailure(
                    403,
                    'student_finished',
                    '已主动结束',
                    '你已在客户端主动结束本场比赛/考试，且监考端拒绝解绑至考试选择页，不能再次进入。请联系监考老师处理。',
                );
            }
            nextStage('bind');
            const sid = randomBytes(16).toString('hex');
            await persistVigilClientSession(sid, {
                ...result, bindingEpoch: unbindResult.bindingEpoch ?? result.bindingEpoch,
            }, sessionId, null);
            handler.session.sessionId = sid;
            handler.session.examSessionId = sessionId;
            delete handler.session.examContestId;
            handler.session.uid = uid;
            nextStage('redirect');
            logExamLaunch(handler.session, sid, result.clientVersion, phases);
            return { ok: true as const, redirect };
        }

        nextStage('attend');
        await ensureVigilContestParticipation(handler, domainId, contestId, uid);

        nextStage('bind');
        const sid = randomBytes(16).toString('hex');
        await persistVigilClientSession(sid, result, sessionId, { contestId: tid, role });
        handler.session.sessionId = sid;
        handler.session.examSessionId = sessionId;
        handler.session.examContestId = contestId;
        handler.session.uid = uid;

        const studentControl = await resolveVigilStudentControlProjection(domainId, tdoc, uid, {
            preloadedStatus: statusDoc,
            machineId: result.machineId,
        });
        const hasNonDefaultControl = Boolean(
            studentControl.roundNo !== null
            || studentControl.controlVersion > 0
            || studentControl.paused
            || studentControl.seatLabel !== null
            || (
                studentControl.effectiveDeadlineAt !== null
                && tdoc.endAt instanceof Date
                && Date.parse(studentControl.effectiveDeadlineAt) > tdoc.endAt.getTime()
            ),
        );
        if (tdoc.vigilEnabled && (hasNonDefaultControl || result.controlSnapshot) && !sameConfirmedControl(result.controlSnapshot, studentControl)) {
            await syncStudentPersonalDeadlineOnVigil({
                domainId,
                contestId,
                ojUserId: uid,
                expectedSessionId: sessionId,
                effectiveDeadlineAt: studentControl.effectiveDeadlineAt,
                baseDeadlineAt: studentControl.baseDeadlineAt,
                paused: studentControl.paused,
                controlVersion: studentControl.controlVersion,
                finishRevocation: studentControl.finishRevocation,
                roundNo: studentControl.roundNo,
                closeReason: studentControl.closeReason,
                seatLabel: studentControl.seatLabel,
            }).catch((syncError) => {
                void OplogModel.log(handler, 'vigilguard.personal_deadline_sync_warn', {
                    sessionId,
                    ojContestId: contestId,
                    uid,
                    controlVersion: studentControl.controlVersion,
                    ...classifyVigilBridgeFailure(syncError),
                });
            });
        }

        nextStage('redirect');
        logExamLaunch(handler.session, sid, result.clientVersion, phases);
        const destination = result.directedContestId === contestId ? `${redirect}/${contestId}` : redirect;
        return { ok: true as const, redirect: destination, role, studentControl };
    } catch (error) {
        if (stage === 'role' && error instanceof UserFacingError && error.code < 500) {
            return entryFailure(403, 'role_resolution_failed', '无法确认比赛角色', '请联系考务确认比赛设置和参赛资格。');
        }
        const event = stage === 'attend' ? 'vigilguard.attend_fail' : stage === 'bind' ? 'vigilguard.write_fail' : 'vigilguard.entry_fail';
        await OplogModel.log(handler, event, {
            sessionId,
            stage,
            ojContestId: verified?.ojContestId ?? null,
            uid: verified?.ojUserId,
            ...(stage === 'verify' ? classifyVigilBridgeFailure(error) : { error: error instanceof Error ? error.message : String(error) }),
        });
        if (stage === 'attend') {
            return entryFailure(500, 'contest_attend_failed', '无法参加比赛', '客户端认证已通过，但 OJ 自动参加比赛失败，请联系考务。');
        }
        if (stage === 'bind') {
            return entryFailure(503, 'client_session_bind_failed', '无法绑定客户端会话', 'OJ 无法绑定当前 Vigil 会话，请重新登录。');
        }
        return entryFailure(503, 'client_entry_unavailable', '无法确认考试会话', '暂时无法核对考试会话或参赛状态，请联系考务重新发起登录。');
    }
}

class VigilExchangeAccessTokenHandler extends Handler {
    noCheckPermView = true;

    @param('sessionId', Types.String)
    @param('accessToken', Types.String)
    async post(_args: any, sessionId: string, accessToken: string) {
        const result = await enterVigilSession(this, sessionId, accessToken);
        if (result.ok === false) {
            this.response.status = result.status;
            this.response.body = result.body;
            return;
        }
        this.response.body = result;
    }
}

// ─── GET /vigil-launch ────────────────────────────────────────────────────

class VigilExamModeLaunchHandler extends Handler {
    noCheckPermView = true;

    async post() {
        const { session, token } = this.request.body || {};
        if (typeof session !== 'string' || typeof token !== 'string' || !session || !token || session.length > 128 || token.length > 512) {
            throw new ValidationError('session');
        }
        const result = await enterVigilSession(this, session, token);
        if (result.ok === false) {
            this.response.status = result.status;
            this.response.body = { error: result.message };
            return;
        }
        this.session.recreate = true;
        delete this.session.vigilEntry;
        this.response.redirect = result.redirect;
    }

    @param('session', Types.String)
    @param('token', Types.String)
    async get(_args: any, sessionId: string, accessToken: string) {
        const renderError = (title: string, message: string, status = 401) => {
            this.response.status = status;
            this.response.body = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)} — Krypton</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; overflow: hidden; }
  body { margin:0; font-family: -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
    background:#0f172a; color:#e2e8f0; min-height:100vh; display:flex; align-items:center;
    justify-content:center; padding:2rem; }
  main { max-width: 480px; text-align:center; }
  h1 { font-size:1.5rem; margin:0 0 1rem; color:#f87171; }
  p { line-height:1.6; color:#cbd5e1; }
</style></head>
<body><main><h1>${escape(title)}</h1><p>${escape(message)}</p></main></body></html>`;
            this.response.type = 'text/html';
        };

        if (!sessionId || !accessToken) {
            renderError('链接无效', '该启动链接缺少 session 或 token 参数。请联系考务。');
            return;
        }
        const result = await enterVigilSession(this, sessionId, accessToken);
        if (result.ok === false) {
            renderError(result.title, result.message, result.status);
            return;
        }
        this.response.redirect = result.redirect;
    }
}

// ─── POST /api/vigil/temporary-user ───────────────────────────────────────

/**
 * Create an `isTemporary` OJ user for a proctor-approved unknown student.
 * A Vigil approval identifies one temporary account across retries.
 *
 * The temporary user persists post-exam (records preserved for audit) but is
 * disabled (priv=0) after the contest ends. PRD §3.6 covers claim/recovery.
 */
class VigilTemporaryUserHandler extends VigilApiHandler {
    @param('studentIdInput', Types.String)
    @param('realNameInput', Types.String)
    @param('machineId', Types.String)
    @param('tid', Types.String)
    @param('approvedByOjUserId', Types.Int)
    @param('approvalId', Types.String, true)
    async post(_args: unknown, studentIdInput: string, realNameInput: string, machineId: string, tid: string, approvedByOjUserId: number, approvalId?: string) {
        if (approvalId !== undefined && !/^app_[a-f0-9]{24}$/.test(approvalId)) throw new ValidationError('approvalId');
        const suffix = approvalId
            ? createHash('sha256').update(approvalId).digest('hex').slice(0, 24)
            : `${tid.slice(-8)}_${randomBytes(3).toString('hex')}`;
        const username = `temp_${suffix}`;
        const email = `${username}@temp.krypton.local`;
        const binding = {
            tempStudentIdInput: studentIdInput,
            tempRealNameInput: realNameInput,
            tempMachineId: machineId,
            tempContestId: tid,
            ...(approvalId ? { tempApprovalId: approvalId } : {}),
        };
        if (approvalId) {
            // User creation already enforces unique mail and username. Only reuse the exact original binding.
            const existing = await UserModel.coll.findOne({ mailLower: email });
            if (existing) {
                if (existing.isTemporary !== true || existing.priv !== PRIV.PRIV_USER_PROFILE
                    || Object.entries(binding).some(([key, value]) => existing[key] !== value)) {
                    throw new ValidationError('approvalId');
                }
                // Complete an interrupted first insert without rejoining a removed member.
                const member = await DomainModel.collUser.findOneAndUpdate(
                    { uid: existing._id, domainId: 'system' }, { $setOnInsert: { join: true } }, { upsert: true, returnDocument: 'after' },
                );
                if (member?.join !== true) throw new ValidationError('approvalId');
                UserModel._deleteUserCache(existing);
                await OplogModel.log(this, 'vigil.temporary_user_reused', { tempUid: existing._id, approvalId, tid, approvedByOjUserId });
                this.response.body = { tempUserId: existing._id };
                return;
            }
        }
        const password = randomBytes(32).toString('hex'); // unguessable; user can't log in via password anyway
        const ip = this.request.ip || '0.0.0.0';

        const uid = await UserModel.create(email, username, password, undefined, ip, PRIV.PRIV_USER_PROFILE, {
            ...binding, tempApprovedBy: approvedByOjUserId, displayName: `[临时] ${realNameInput}`,
        });
        await OplogModel.log(this, 'vigil.temporary_user_created', {
            tempUid: uid,
            approvalId,
            studentIdInput,
            realNameInput,
            tid,
            approvedByOjUserId,
        });

        this.response.body = { tempUserId: uid };
    }
}

// ─── GET /api/admin/vigil/dashboard-token ─────────────────────────────────

/**
 * Issue a short-lived Vigil dashboard token to the current OJ admin.
 * The token is what ui-next's `/admin/vigil/*` pages use to call Vigil.
 *
 * We don't actually mint a Vigil-side token here — instead we return one of
 * the configured `KVS_DASHBOARD_TOKEN` values (admin would normally hand-share
 * this; this endpoint is convenience). Production deployments would invoke a
 * Vigil-side mint endpoint here.
 */
class VigilDashboardTokenHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get() {
        const token = system.get('vigil.dashboardToken') || '';
        const vigilBaseUrl = system.get('vigil.baseUrl') || '';
        const vigilWsUrl = `${vigilBaseUrl.replace(/^http/, 'ws')}/api/ws/dashboard`;
        this.response.body = {
            token,
            vigilBaseUrl,
            vigilWsUrl,
            expiresAt: Date.now() + 3600_000, // hint — actual TTL is Vigil-side
        };
    }
}

// ─── POST /api/vigil/force-finalize ──────────────────────────────────────

/**
 * Server-to-server hook invoked by Vigil's proctor force_submit command. We
 * look up the contest + user, then drive the same draft-fanout-finalize path
 * as the regular student finalize endpoint — but bypassing the student auth
 * + contest time-window checks (this is privileged path).
 */
class VigilForceFinalizeHandler extends VigilApiHandler {
    @param('sessionId', Types.String)
    @param('ojUserId', Types.Int)
    @param('ojContestId', Types.String)
    async post(_args: any, sessionId: string, ojUserId: number, ojContestId: string) {
        const requestedAt = new Date();
        if (!ObjectId.isValid(ojContestId)) throw new ValidationError('ojContestId');
        const tid = new ObjectId(ojContestId);

        // We don't know which OJ domain — pull it from the contest doc.
        const tdoc: any = await db.collection('document').findOne({ docId: tid, docType: document.TYPE_CONTEST });
        if (!tdoc) {
            this.response.status = 404;
            this.response.body = { error: 'contest not found' };
            return;
        }
        const domainId = tdoc.domainId;
        const { finalizePaperForUser } = require('./paper') as typeof import('./paper');
        const rids = await finalizePaperForUser(domainId, tid, ojUserId, {
            tdoc,
            requestedAt,
            closeReason: 'admin_force_hand_in',
            source: 'vigil_force_finalize',
            meta: { proctorForced: true, sessionId },
        });

        // Close the session via the outbound bridge.
        await closeSessionOnVigil(ojContestId, sessionId, 'force_finalize');
        await deleteLocalClientSession(sessionId);

        this.response.body = { ok: true, rids, count: rids.length };
    }
}

// ─── Admin dashboard shell handlers ──────────────────────────────────────

class VigilAdminOverviewHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get() {
        const now = new Date();
        // Include contests that have not started yet but are within the
        // 24-hour upcoming window — students legitimately log in early
        // (审批 / scope / time-window pre-check is on Vigil's side) and
        // the dashboard's "进行中" bucket needs to surface them so the
        // approval rows aren't misfiled into "已结束".
        const upcomingHorizon = new Date(now.getTime() + 24 * 60 * 60 * 1000);
        const activeVigilContests = await document.coll
            .find({
                docType: document.TYPE_CONTEST,
                vigilEnabled: true,
                beginAt: { $lte: upcomingHorizon },
                endAt: { $gt: now },
            })
            .project({
                domainId: 1,
                docId: 1,
                title: 1,
                beginAt: 1,
                endAt: 1,
                rule: 1,
                entryMode: 1,
            })
            .sort({ beginAt: -1 })
            .toArray();
        this.response.template = 'admin_vigil_overview.html';
        this.response.body = {
            activeVigilContests: activeVigilContests.map((tdoc: any) => ({
                domainId: tdoc.domainId,
                examId: String(tdoc.docId),
                title: tdoc.title || String(tdoc.docId),
                beginAt: tdoc.beginAt,
                endAt: tdoc.endAt,
                rule: tdoc.rule || '',
                entryMode: tdoc.entryMode || 'open',
            })),
        };
    }
}

const VIGIL_CONTESTS_PAGE_SIZE = 20;

class VigilAdminContestsHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    async get(_domainId: string, page = 1, q = '') {
        const filter: any = { docType: document.TYPE_CONTEST };
        const query = q.trim();
        if (query) filter.title = { $regex: new RegExp(escapeRegExp(query), 'i') };
        const [items, total] = await Promise.all([
            document.coll
                .find(filter)
                .project({ domainId: 1, docId: 1, title: 1, beginAt: 1, endAt: 1, rule: 1, vigilEnabled: 1 })
                .sort({ beginAt: -1, docId: -1 })
                .skip((page - 1) * VIGIL_CONTESTS_PAGE_SIZE)
                .limit(VIGIL_CONTESTS_PAGE_SIZE)
                .toArray(),
            document.coll.countDocuments(filter),
        ]);
        this.response.body = {
            page,
            pageSize: VIGIL_CONTESTS_PAGE_SIZE,
            total,
            items: items.map((tdoc: any) => ({
                domainId: tdoc.domainId,
                examId: String(tdoc.docId),
                title: tdoc.title || String(tdoc.docId),
                beginAt: tdoc.beginAt,
                endAt: tdoc.endAt,
                rule: tdoc.rule || '',
                vigilEnabled: !!tdoc.vigilEnabled,
            })),
        };
    }
}

function recordingDeleteScope(cid: ObjectId, ojUserId?: number, examSessionId?: string, recordingId?: string) {
    const selectors = [ojUserId, examSessionId, recordingId].filter((value) => value !== undefined && value !== '').length;
    if (selectors > 1) throw new ValidationError('recordingScope', null, localizedErrorText`Choose only one recording deletion scope`);
    return {
        cid: String(cid),
        ...(ojUserId ? { ojUserId } : {}),
        ...(examSessionId ? { examSessionId } : {}),
        ...(recordingId ? { recordingId } : {}),
    };
}

async function recordingDeleteContest(cid: ObjectId) {
    const tdoc = await document.coll.findOne({ docType: document.TYPE_CONTEST, docId: cid }, { projection: { title: 1 } });
    if (!tdoc) throw new NotFoundError(localizedErrorText`Contest`);
    return tdoc;
}

class VigilRecordingDeletePreviewHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('cid', Types.ObjectId)
    @param('ojUserId', Types.PositiveInt, true)
    @param('examSessionId', Types.String, true)
    @param('recordingId', Types.String, true)
    async get(_domainId: string, cid: ObjectId, ojUserId?: number, examSessionId?: string, recordingId?: string) {
        const contest = await recordingDeleteContest(cid);
        const scope = recordingDeleteScope(cid, ojUserId, examSessionId, recordingId);
        const preview = await previewRecordingDelete(scope, { uid: this.user._id, uname: this.user.uname });
        if (preview.contestTitle !== contest.title) {
            throw new ValidationError('cid', null, localizedErrorText`OJ and Vigil contest titles differ; synchronize before deleting recordings`);
        }
        this.response.body = preview;
    }
}

class VigilRecordingDeleteHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('cid', Types.ObjectId)
    @param('intent', Types.String)
    @param('confirmTitle', Types.String, true)
    @param('ojUserId', Types.PositiveInt, true)
    @param('examSessionId', Types.String, true)
    @param('recordingId', Types.String, true)
    async post(
        _domainId: string,
        cid: ObjectId,
        intent: string,
        confirmTitle?: string,
        ojUserId?: number,
        examSessionId?: string,
        recordingId?: string,
    ) {
        const contest = await recordingDeleteContest(cid);
        const scope = recordingDeleteScope(cid, ojUserId, examSessionId, recordingId);
        const isContestScope = !ojUserId && !examSessionId && !recordingId;
        if (isContestScope && confirmTitle !== contest.title) {
            throw new ValidationError('confirmTitle', null, localizedErrorText`Contest title confirmation mismatch`);
        }
        try {
            const result = await executeRecordingDelete(scope, { uid: this.user._id, uname: this.user.uname }, intent, confirmTitle);
            await OplogModel.log(this as any, 'vigil.recordings.delete', { ...scope, ...result });
            this.response.body = result;
        } catch (error: any) {
            await OplogModel.log(this as any, 'vigil.recordings.delete_failed', { ...scope, error: error?.message || String(error) });
            throw error;
        }
    }
}

// Exam-scoped detail handler — all sub-views (sessions / approvals / events
// / overview) for one Hydro contest. The React page reads :examId and
// filters client-side.
class VigilAdminExamDetailHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get({ domainId, examId }: { domainId: string; examId: string }) {
        let contest: Pick<Tdoc, 'title' | 'liveEnabled' | 'recordEnabled' | 'cameraEnabled'> | null = null;
        if (ObjectId.isValid(examId)) {
            // The site-wide dashboard links to exams in other domains. Prefer a
            // local match and only search other domains if the contest is absent.
            const filter = { docType: document.TYPE_CONTEST, docId: new ObjectId(examId) };
            const options = { projection: { title: 1, liveEnabled: 1, recordEnabled: 1, cameraEnabled: 1 } };
            contest = (await document.coll.findOne({ ...filter, domainId }, options)) ?? (await document.coll.findOne(filter, options));
        }
        this.response.template = 'admin_vigil_exam_detail.html';
        this.response.body = {
            examId,
            examTitle: contest?.title || null,
            liveEnabled: contest?.liveEnabled !== false,
            recordEnabled: !!contest?.recordEnabled,
            cameraEnabled: contest?.cameraEnabled !== false,
        };
    }
}

class VigilAdminExamStudentControlsHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('uids', Types.CommaSeperatedArray, true)
    async get({ domainId, examId }: { domainId: string; examId: string }, uids: string[] = []) {
        if (!ObjectId.isValid(examId)) {
            this.response.status = 400;
            this.response.body = { error: 'invalid_exam_id' };
            return;
        }
        const tid = new ObjectId(examId);
        const filter = { docType: document.TYPE_CONTEST, docId: tid };
        const contest: any = (await document.coll.findOne({ ...filter, domainId })) ?? (await document.coll.findOne(filter));
        if (!contest) {
            this.response.status = 404;
            this.response.body = { error: 'contest_not_found' };
            return;
        }
        const contestDomainId = contest.domainId || domainId;
        const access = await resolveTeachCapabilitiesForContestDoc(contestDomainId, this.user, contest);
        const examControlSupported = contestSupportsExamAnswerControl(contest);
        const canManageExamAnswers = examControlSupported && access.canManageExamAnswers;
        const seatRoster = await tryLoadPublishedSeatRoster(contestDomainId, tid);
        const requestedUids = new Set<number>(
            (uids || [])
                .map((raw) => Number(String(raw).trim()))
                .filter((u) => Number.isSafeInteger(u) && u > 0),
        );
        if (requestedUids.size === 0 && seatRoster?.status === 'published') {
            for (const entry of seatRoster.entries) requestedUids.add(entry.uid);
        }
        const byUid = await resolveVigilStudentControlProjectionsBatch(
            contestDomainId,
            contest,
            Array.from(requestedUids),
            { now: new Date(), seatRoster },
        );
        this.response.body = {
            examId,
            contestDomainId,
            contestType: teachTypeForContestDoc(contest),
            contestRule: contest.rule || null,
            contestEndAt: contest.endAt instanceof Date ? contest.endAt.toISOString() : null,
            entryMode: contest.entryMode || null,
            clientLoginBlockAfterMinutes: contest.clientLoginBlockAfterMinutes ?? 30,
            canManageExamAnswers,
            examControlSupported,
            canAdjustClientPerformance: access.canAdjustClientPerformance,
            canApproveOpenException: access.canApproveOpenException,
            seatRosterStatus: seatRoster?.status ?? 'none',
            byUid,
        };
    }
}

/**
 * Bulk resolve Hydro contest titles for a list of contest ids. Used by the
 * vigil overview React page to render readable names on the exam cards /
 * ended table instead of bare ObjectId hex strings.
 *
 *   POST /api/admin/vigil/resolve-contests { ids: ["507f1f...", ...] }
 *   →   { "507f1f...": "期末考试 A", "608a2b...": "周赛 #12", ... }
 *
 * Unknown / malformed ids are silently dropped from the response so the
 * caller can treat the map as "best effort" and fall back to the id.
 */
class VigilResolveContestsHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('ids', Types.CommaSeperatedArray, true)
    async post({ domainId: _domainId }: { domainId: string }, ids: string[] = []) {
        const validIds = (ids || [])
            .map((s) => String(s).trim())
            .filter((s) => ObjectId.isValid(s))
            .map((s) => new ObjectId(s));
        const map: Record<string, string> = {};
        if (validIds.length) {
            // Hydro contests are stored in the `document` collection with the
            // contest's tid living in `docId`, not `_id`. We don't filter
            // by `domainId` here on purpose — the vigil dashboard is a
            // system-wide admin view and the proctored exam may live in any
            // domain. Caller already gated to PRIV_EDIT_SYSTEM.
            const tdocs = await document.coll
                .find({
                    docType: document.TYPE_CONTEST,
                    docId: { $in: validIds },
                })
                .project({ docId: 1, title: 1 })
                .toArray();
            for (const tdoc of tdocs) {
                if (tdoc.docId && tdoc.title) map[String(tdoc.docId)] = tdoc.title;
            }
        }
        this.response.body = map;
    }
}

// ─── GET /api/admin/vigil/check-hls-access ────────────────────────────────

/**
 * Forward-auth target for Caddy's `/vigil-hls/*` reverse proxy.
 *
 * Caddy calls this with the OJ session cookie attached, before proxying any
 * HLS request to oj-vigil's SRS. We respond 200 to allow, 403 to deny.
 *
 * URL pattern: `?path=/vigil-hls/<live-record|live-manual|live-nodvr>/{contestId}_{machineId}_{screen|camera}.m3u8`
 *            or `?path=/vigil-hls/<live-record|live-manual|live-nodvr>/{contestId}_{machineId}_{screen|camera}-N.ts`
 *            or `?path=/vigil-hls/recordings/{contestId}_{machineId}_{screen|camera}_{ts}.mp4`
 *            or `?path=/vigil-flv/<live-record|live-manual|live-nodvr>/{contestId}_{machineId}_{screen|camera}.flv`
 *
 * Auth: PRIV_EDIT_SYSTEM (same gate as `/admin/vigil` page itself). The
 * contest-id parsed from the path is currently used only for logging — any
 * site admin can watch any vigil-enabled contest's stream. If finer-grained
 * proctor permission is added later, validate contestId here.
 */
class VigilCheckHlsAccessHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get() {
        const path = String((this.request.query as any).path || '');
        // Path shapes:
        //   /vigil-hls/{live-record|live-manual|live-nodvr}/{contestId}_{machineId}_{type}.m3u8|ts
        //   /vigil-hls/recordings/{contestId}_{machineId}_{type}_{ts}.mp4
        //
        // contestId is the OJ contest's Mongo ObjectId (24 hex chars).
        // machineId is whatever the Krypton client picked — current scheme
        // is `m_<20-hex>` which contains both lowercase letters and an
        // underscore, so the middle segment regex must accept those.
        // Use `.+?` (non-greedy) so the trailing `_screen|_camera`
        // anchor wins; otherwise greedy `.+` would swallow the type.
        const liveMatch = path.match(/^\/vigil-hls\/(live-record|live-manual|live-nodvr)\/([0-9a-f]{24})_(.+?)_(screen|camera)(?:-\d+)?\.(m3u8|ts)$/);
        const recMatch = path.match(/^\/vigil-hls\/recordings\/([0-9a-f]{24})_(.+?)_(screen|camera)(?:_\d{8}_\d{6})?\.mp4$/);
        // Low-latency HTTP-FLV live path (mpegts.js), proxied by Caddy's
        // /vigil-flv/*: /vigil-flv/{live-record|live-manual|live-nodvr}/{contestId}_{machineId}_{type}.flv
        const flvMatch = path.match(/^\/vigil-flv\/(live-record|live-manual|live-nodvr)\/([0-9a-f]{24})_(.+?)_(screen|camera)\.flv$/);
        if (!liveMatch && !recMatch && !flvMatch) {
            this.response.status = 403;
            this.response.body = { error: 'invalid path' };
            return;
        }
        // PRIV_EDIT_SYSTEM was already checked in prepare(). Allow.
        this.response.status = 200;
        this.response.body = { ok: true };
    }
}

// ─── Route registration ───────────────────────────────────────────────────

export async function apply(ctx: Context) {
    ctx.Route('admin_vigil_overview', '/admin/vigil', VigilAdminOverviewHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_vigil_contests', '/api/admin/vigil/contests', VigilAdminContestsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route(
        'admin_vigil_recordings_delete_preview',
        '/api/admin/vigil/recordings/delete-preview',
        VigilRecordingDeletePreviewHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
    ctx.Route('admin_vigil_recordings_delete', '/api/admin/vigil/recordings/delete', VigilRecordingDeleteHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_vigil_exam_detail', '/admin/vigil/exams/:examId', VigilAdminExamDetailHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route(
        'admin_vigil_exam_student_controls',
        '/api/admin/vigil/exams/:examId/student-controls',
        VigilAdminExamStudentControlsHandler,
        PRIV.PRIV_EDIT_SYSTEM,
    );
    ctx.Route('admin_vigil_resolve_contests', '/api/admin/vigil/resolve-contests', VigilResolveContestsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('vigil_lookup_student', '/api/vigil/lookup-student', VigilLookupStudentHandler);
    ctx.Route('vigil_resolve_contest_role', '/api/vigil/resolve-contest-role', VigilResolveContestRoleHandler);
    ctx.Route('vigil_verify_switch_endpoint', '/api/vigil/verify-switch-endpoint', VigilVerifySwitchEndpointHandler);
    ctx.Route('vigil_notify_session_opened', '/api/vigil/notify-session-opened', VigilNotifySessionOpenedHandler);
    ctx.Route('vigil_notify_session_closed', '/api/vigil/notify-session-closed', VigilNotifySessionClosedHandler);
    ctx.Route('vigil_student_control_state', '/api/vigil/student-control-state', VigilStudentControlStateHandler);
    ctx.Route('vigil_student_control_states_batch', '/api/vigil/student-control-states-batch', VigilStudentControlStatesBatchHandler);
    ctx.Route('vigil_exam_network_projection', '/api/vigil/exam-network/projection', VigilExamNetworkProjectionHandler);
    ctx.Route(
        'vigil_exam_network_window_projection',
        '/api/vigil/exam-network/window-projection',
        VigilExamNetworkWindowProjectionHandler,
    );
    ctx.Route('vigil_finish_status', '/api/vigil/finish-status', VigilFinishStatusHandler);
    ctx.Route('vigil_student_finish', '/api/vigil/student-finish', VigilStudentFinishHandler);
    ctx.Route('vigil_reset_student_finish', '/api/vigil/reset-student-finish', VigilResetStudentFinishHandler);
    ctx.Route('vigil_exchange_access_token', '/api/vigil/exchange-access-token', VigilExchangeAccessTokenHandler);
    // Public — no PRIV gate. Bootstrap a session from a Vigil-issued token.
    // Path lives outside `/exam-mode/*` because the `:tid` ObjectId validator
    // would reject the string "launch" before this handler ever ran.
    ctx.Route('vigil_launch', '/vigil-launch', VigilExamModeLaunchHandler);
    ctx.Route('vigil_temporary_user', '/api/vigil/temporary-user', VigilTemporaryUserHandler);
    ctx.Route('vigil_force_finalize', '/api/vigil/force-finalize', VigilForceFinalizeHandler);
    ctx.Route('vigil_dashboard_token', '/api/admin/vigil/dashboard-token', VigilDashboardTokenHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('vigil_check_hls_access', '/api/admin/vigil/check-hls-access', VigilCheckHlsAccessHandler, PRIV.PRIV_EDIT_SYSTEM);
}
