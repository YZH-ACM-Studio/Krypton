import { createHash } from 'node:crypto';
import { type Collection, type Document, MongoServerError, ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { NO_NETWORK_WAIT, parseVigilSitting, type SetSettings, type VigilCheck, type VigilSitting } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc, VigilClientSessionDoc } from '../interface';
import { participantKey, withSetParticipantBoundary } from '../lib/set-participant-boundary';
import { withContestEditReadBoundary } from '../lib/contest-edit-boundary';
import { computeEffectiveNetworkWait } from '../lib/exam-network-wait';
import { isActiveSupplementRound } from '../lib/set-round-supplement';
import type { RoundDoc } from './set-round';
import type { ParticipantControlView } from './exam-control';
import type { ExamEventDoc } from './exam-event';
import type { EndpointSeatBindingDoc } from './endpoint-seat-binding';
import {
    admissionFor, approveChecks, decideReadiness, parseChecks, readReadinessFrame, withReadiness,
    type Admission, type GateApproval, type GateIntent, type GatePolicy, type ReadinessContext, type ReadinessFrame,
} from './exam-readiness';

const logger = new Logger('vigil-readiness');

interface Database {
    collection<T extends Document = Document>(name: string): Collection<T>;
}

export type ReadinessMode = 'workspace' | 'status' | 'open' | 'resource' | 'finish';

interface Owner {
    domainId: string;
    tid: ObjectId;
    uid: number;
    sessionId: string;
    sid?: string;
}

interface PolicyTarget {
    domainId: string;
    tid: ObjectId;
    schoolId: ObjectId;
    eventId: ObjectId;
}

interface PolicyRow extends PolicyTarget, GatePolicy {
    _id: ObjectId;
    updatedAt: Date;
    actorUid: number;
}

interface ApprovalRow extends GateApproval {
    _id: string;
    key: string;
    fingerprint: string;
}

interface AdmissionRow extends Admission {
    _id: string;
    updatedAt: Date;
}

type RoundRow = Pick<RoundDoc, '_id' | 'domainId' | 'tid' | 'participantKey' | 'roundNo' | 'state' | 'closeReason'
    | 'supplementPids' | 'baseDeadlineAt' | 'effectiveDeadlineAt' | 'startedAt' | 'legacy'>;
export interface ReadinessReads {
    contest?: Promise<Tdoc>;
    uids?: number[];
    statuses?: Promise<Map<number, unknown>>;
}
type Schedule = (domainId: string, tid: ObjectId, reads?: ReadinessReads) => Promise<{ settings: SetSettings; endAt: Date }>;

export type ApprovalCommand = Omit<GateApproval, 'approvedAt'>;
export interface Prepared extends ReadinessContext {
    owner: Owner;
    participant: string;
    version: string;
}

function fingerprint(parts: unknown) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function changed(): never {
    throw new ValidationError('target_changed', null, localizedErrorText`考生、座位或规则已经变化，请刷新后重试。`);
}

function isVigilTargetChangedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { status?: unknown; detailReason?: unknown; detail?: unknown };
    return record.status === 409 && (record.detailReason === 'target_changed' || record.detail === 'target_changed');
}

async function intentOf(row: RoundRow, schedule: Schedule, now: Date, reads?: ReadinessReads): Promise<GateIntent> {
    let continuing = row.state === 'open';
    if (row.state === 'closed' && row.supplementPids?.length) {
        const { settings, endAt } = await schedule(row.domainId, row.tid, reads);
        continuing = isActiveSupplementRound(row, settings, endAt, now);
    }
    return continuing ? { roundId: row._id.toHexString(), roundNo: row.roundNo } : { roundId: null, roundNo: row.roundNo + 1 };
}

function sameIntent(a: GateIntent, b: GateIntent) {
    return a.roundId === b.roundId && a.roundNo === b.roundNo;
}

function stalePolicy(): never {
    throw new ValidationError('expectedRevision', null, localizedErrorText`检查规则已更新，请重新核对。`);
}

type FrameSource = (target: VigilSitting, revision: number) => Promise<unknown>;
type LegacySource = (domainId: string, tid: ObjectId, uid: number, reads?: ReadinessReads) => Promise<(GateIntent & { issued?: boolean }) | null>;

interface PollRequest {
    owner: Owner;
    inspect: (row: VigilClientSessionDoc) => void;
    resolve: (value: Prepared | null) => void;
    reject: (reason: unknown) => void;
}

interface PollSnapshot extends ReadinessReads {
    sessions: VigilClientSessionDoc[];
    policies: PolicyRow[];
    seats: EndpointSeatBindingDoc[];
    events: ExamEventDoc[];
    controls: (ParticipantControlView & { uid: number })[];
    rounds: RoundRow[];
}

type PollFacts = (requests: { target: VigilSitting; policyRev: number }[]) => Promise<unknown[]>;

interface GateLocal {
    version: string;
    key: string;
    target: VigilSitting;
    participant: string;
    policy: GatePolicy;
    controlVersion: number;
    intent: GateIntent;
    hardStop?: ReadinessContext['current']['hardStop'];
}

function approvalQuery({ key, policy, intent, target }: GateLocal) {
    return { key, policyRev: policy.revision, 'intent.roundNo': intent.roundNo,
        'target.machineId': target.machineId, 'target.bindingRev': target.bindingRev };
}

/** Run alongside contest edits and policy writes inside the same contest boundary. */
export async function assertVigilMediaChange(
    db: Database, domainId: string, tid: ObjectId,
    media: { vigilEnabled?: boolean; liveEnabled?: boolean; recordEnabled?: boolean },
) {
    if (media.vigilEnabled && media.recordEnabled && media.liveEnabled !== false) return;
    const policies = await db.collection<PolicyRow>('exam.readiness.policies').find({
        domainId, tid, required: 'recording',
    }, { projection: { eventId: 1, schoolId: 1 } }).toArray();
    if (!policies.length) return;
    const active = await db.collection<ExamEventDoc>('exam.events').findOne({
        domainId, type: 'krypton', contestId: tid, lifecycle: { $in: ['draft', 'scheduled'] },
        $or: policies.map((p) => ({ _id: p.eventId, schoolId: p.schoolId })),
    }, { projection: { _id: 1 } });
    if (active) {
        throw new ValidationError('recordEnabled', null,
            localizedErrorText`关联考试要求录像就绪。请先取消这项必过要求，再关闭监看或录像。`);
    }
}

export class ReadinessRepository {
    private polls = new Map<string, { requests: PollRequest[]; timer: ReturnType<typeof setTimeout> }>();

    constructor(
        private db: Database, private facts: FrameSource, private legacy: LegacySource, private schedule: Schedule,
        private pollFacts?: PollFacts,
    ) {}

    private get policies() { return this.db.collection<PolicyRow>('exam.readiness.policies'); }
    private get approvals() { return this.db.collection<ApprovalRow>('exam.readiness.approvals'); }
    private get admissions() { return this.db.collection<AdmissionRow>('exam.readiness.admissions'); }
    private get events() { return this.db.collection<ExamEventDoc>('exam.events'); }
    private get sessions() { return this.db.collection<VigilClientSessionDoc>('vigil.client_sessions'); }

    async indexes() {
        await this.sessions.createIndex({ domainId: 1, contestId: 1, active: 1, _id: -1 }, { name: 'exam_gate_candidates' });
        await this.policies.createIndex({ domainId: 1, tid: 1, schoolId: 1 }, { name: 'exam_gate_by_school' });
        await this.approvals.createIndex({ key: 1, policyRev: 1, 'intent.roundNo': 1, approvedAt: -1 }, { name: 'exam_gate_grants' });
    }

    async activeCandidates(domainId: string, tid: ObjectId, before?: ObjectId, uid?: number) {
        const rows = await this.sessions.find({
            domainId, contestId: tid, active: true, expiresAt: { $gt: new Date() },
            bindingEpoch: { $gt: 0 }, bindingRevision: { $gt: 0 },
            ...(before && { _id: { $lt: before } }), ...(uid && { uid }),
        }, { projection: { uid: 1, machineId: 1, vigilSessionId: 1, bindingEpoch: 1 } }).sort({ _id: -1 }).limit(51).toArray();
        const page = rows.slice(0, 50);
        return {
            items: page.map(({ uid: student, machineId, vigilSessionId: sessionId, bindingEpoch }) => ({
                uid: student, machineId, sessionId, bindingEpoch,
            })),
            nextBefore: rows.length > 50 ? page[49]._id.toHexString() : null,
        };
    }

    async readPolicy(target: PolicyTarget): Promise<GatePolicy> {
        const { eventId, domainId, tid, schoolId } = target;
        const row = await this.policies.findOne({ _id: eventId, domainId, tid, schoolId });
        return row ? { revision: row.revision, required: parseChecks(row.required, true) } : { revision: 0, required: [] };
    }

    async policy(input: PolicyTarget & { expectedRevision: number; actorUid: number; required: VigilCheck[] }) {
        const { domainId, tid, schoolId, eventId, actorUid, expectedRevision } = input;
        const required = parseChecks(input.required, true);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !Number.isSafeInteger(actorUid) || actorUid <= 0) stalePolicy();
        const event = await this.events.findOne({
            _id: eventId, domainId, schoolId, type: 'krypton', contestId: tid, lifecycle: { $in: ['draft', 'scheduled'] },
        });
        if (!event) changed();
        const values = { domainId, tid, schoolId, eventId, required, actorUid, updatedAt: new Date(), revision: expectedRevision + 1 };
        if (expectedRevision === 0) {
            try {
                await this.policies.insertOne({ _id: eventId, ...values });
            } catch (error) {
                if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
                const old = await this.policies.findOne({ _id: eventId, domainId });
                if (!old || (old.tid.equals(tid) && old.schoolId.equals(schoolId))) stalePolicy();
                // Rebinding an event starts with an empty policy; old grants retain an earlier revision.
                values.revision = old.revision + 1;
                const replaced = await this.policies.updateOne({
                    _id: eventId, domainId, tid: old.tid, schoolId: old.schoolId, revision: old.revision,
                }, { $set: values });
                if (!replaced.matchedCount) stalePolicy();
            }
        } else {
            const result = await this.policies.updateOne({ _id: eventId, domainId, tid, schoolId, revision: expectedRevision }, { $set: values });
            if (!result.matchedCount) stalePolicy();
        }
        logger.info('policy event=%s revision=%d actor=%d required=%d', eventId, values.revision, actorUid, required.length);
        return values;
    }

    private async local(owner: Owner, inspect?: (row: VigilClientSessionDoc) => void, batch?: PollSnapshot): Promise<GateLocal | null> {
        const { domainId, tid, uid, sessionId } = owner;
        const row = batch ? batch.sessions.find((s) => s.uid === uid && s.vigilSessionId === sessionId
            && s.sid === owner.sid && s.expiresAt > new Date()) : await this.sessions.findOne({
            domainId, uid, contestId: tid, vigilSessionId: sessionId, active: true, expiresAt: { $gt: new Date() },
            ...(owner.sid && { sid: owner.sid }),
        });
        if (!row) changed();
        inspect?.(row);
        const candidates = batch ? batch.policies : await this.policies.find({ domainId, tid }).limit(201).toArray();
        if (!candidates.length) return null;
        if (candidates.length > 200) throw new Error('exam_gate_policy_limit');
        const seat = batch ? batch.seats.find((s) => s.endpointId === row.machineId)
            : await this.db.collection<EndpointSeatBindingDoc>('exam.endpointSeatBindings').findOne({
                domainId, status: 'active', endpointId: row.machineId,
            }, { projection: { schoolId: 1, revision: 1 } });
        if (!seat || seat.revision !== row.bindingRevision) changed();
        const events = batch ? batch.events.filter((e) => e.schoolId.equals(seat.schoolId)) : await this.events.find({
            domainId, type: 'krypton', contestId: tid, lifecycle: 'scheduled', schoolId: seat.schoolId,
            _id: { $in: candidates.map((policy) => policy.eventId) },
        }, { projection: { revision: 1 } }).limit(2).toArray();
        if (!events.length) return null;
        if (events.length !== 1) throw new ValidationError('eventId', null, localizedErrorText`本校同一题集关联了多份开卷检查规则，请联系考务核对。`);
        const [event] = events;
        const policy = candidates.find((item) => item.eventId.equals(event._id));
        if (!policy || !policy.schoolId.equals(seat.schoolId)) changed();
        const target = parseVigilSitting({
            domainId, tid: tid.toHexString(), uid, sessionId, machineId: row.machineId,
            bindingRev: seat.revision, bindingEpoch: row.bindingEpoch, eventId: event._id.toHexString(),
        });
        const participant = participantKey(uid, row.participationMode === 'team' ? row.teamId : null);
        const [control, round] = batch ? [batch.controls.find((c) => c.uid === uid),
            batch.rounds.find((r) => r.participantKey === participant)] as const : await Promise.all([
            this.db.collection<ParticipantControlView>('contest.examControls').findOne({ domainId, tid, uid }, {
                projection: { controlVersion: 1, paused: 1, networkWait: 1, networkWindow: 1 },
            }),
            this.db.collection<RoundRow>('contest.rounds').findOne({ domainId, tid, participantKey: participant }, {
                sort: { roundNo: -1 },
                projection: { domainId: 1, tid: 1, roundNo: 1, state: 1, closeReason: 1, supplementPids: 1,
                    baseDeadlineAt: 1, effectiveDeadlineAt: 1, startedAt: 1, 'legacy.scoreLocked': 1 },
            }),
        ]);
        const controlVersion = control?.controlVersion ?? 0;
        if (!Number.isSafeInteger(controlVersion) || controlVersion < 0) changed();
        const now = new Date();
        const { roundId, roundNo } = round ? await intentOf(round, this.schedule, now, batch)
            : await this.legacy(domainId, tid, uid, batch) ?? { roundId: null, roundNo: 1 };
        const intent = { roundId, roundNo };
        const roundDeadline = round ? (round.effectiveDeadlineAt ?? round.baseDeadlineAt ?? null) : null;
        const network = computeEffectiveNetworkWait({
            networkWait: control?.networkWait ?? NO_NETWORK_WAIT, networkWindow: control?.networkWindow ?? null, pendingReleaseEndpoints: [],
        }, roundDeadline ?? control?.networkWindow?.desiredHardEndAt ?? null, now);
        const hardStop = control?.paused ? 'paused' as const : network.waiting ? 'network' as const
            : round?.state === 'open' && roundDeadline && roundDeadline <= now ? 'deadline' as const : undefined;
        const version = fingerprint([target, participant, event.revision, policy.revision, controlVersion, hardStop]);
        const key = fingerprint([domainId, tid, uid, event._id]);
        return { version, key, target, participant, policy: { revision: policy.revision, required: parseChecks(policy.required, true) }, controlVersion, intent, hardStop };
    }

    private async fetch(target: VigilSitting, revision: number): Promise<ReadinessFrame | null> {
        let response: unknown;
        try {
            response = await this.facts(target, revision);
        } catch (error) {
            if (isVigilTargetChangedError(error)) changed();
            logger.warn('readiness missing event=%s epoch=%d revision=%d error=%s',
                target.eventId, target.bindingEpoch, revision, error instanceof Error ? error.name : 'unknown');
            return null;
        }
        return readReadinessFrame(response, target, revision);
    }

    /** Share reads only for concurrent status requests. Never cache a decision between polls. */
    private poll(owner: Owner, inspect: PollRequest['inspect']): Promise<Prepared | null> {
        const key = JSON.stringify([owner.domainId, owner.tid]);
        return new Promise((resolve, reject) => {
            let group = this.polls.get(key);
            const flush = () => {
                if (!group || this.polls.get(key) !== group) return;
                clearTimeout(group.timer);
                this.polls.delete(key);
                const { requests } = group;
                this.resolvePolls(requests).catch((error) => {
                    logger.error('readiness poll failed tid=%s count=%d error=%s',
                        owner.tid, requests.length, error instanceof Error ? error.name : 'unknown');
                    for (const request of requests) request.reject(error);
                });
            };
            if (!group) {
                group = { requests: [], timer: setTimeout(flush, 40) };
                this.polls.set(key, group);
            }
            group.requests.push({ owner, inspect, resolve, reject });
            if (group.requests.length === 64) flush();
        });
    }

    private async pollSnapshot(requests: PollRequest[]): Promise<PollSnapshot> {
        const { domainId, tid } = requests[0].owner;
        const [sessions, policies] = await Promise.all([
            this.sessions.find({
                domainId, contestId: tid, active: true, expiresAt: { $gt: new Date() },
                sid: { $in: requests.map(({ owner }) => owner.sid!) },
            }, { projection: { uid: 1, sid: 1, machineId: 1, vigilSessionId: 1, expiresAt: 1, participationMode: 1,
                bindingEpoch: 1, bindingRevision: 1, teamId: 1, teamRevision: 1 } }).toArray(),
            this.policies.find({ domainId, tid }).limit(201).toArray(),
        ]);
        if (!policies.length || !sessions.length || policies.length > 200) {
            return { sessions, policies, seats: [], events: [], controls: [], rounds: [] };
        }
        const participants = sessions.map((s) => participantKey(s.uid, s.participationMode === 'team' ? s.teamId : null));
        const [seats, events, controls, rounds] = await Promise.all([
            this.db.collection<EndpointSeatBindingDoc>('exam.endpointSeatBindings').find({
                domainId, status: 'active', endpointId: { $in: sessions.map((s) => s.machineId) },
            }, { projection: { schoolId: 1, revision: 1, endpointId: 1 } }).toArray(),
            this.events.find({
                domainId, type: 'krypton', contestId: tid, lifecycle: 'scheduled',
                _id: { $in: policies.map((p) => p.eventId) },
            }, { projection: { schoolId: 1, revision: 1 } }).toArray(),
            this.db.collection<ParticipantControlView & { uid: number }>('contest.examControls').find({
                domainId, tid, uid: { $in: sessions.map((s) => s.uid) },
            }, { projection: { uid: 1, controlVersion: 1, paused: 1, networkWait: 1, networkWindow: 1 } }).toArray(),
            this.db.collection<RoundRow>('contest.rounds').aggregate<RoundRow>([
                { $match: { domainId, tid, participantKey: { $in: participants } } },
                { $sort: { participantKey: 1, roundNo: -1 } },
                { $project: { domainId: 1, tid: 1, participantKey: 1, roundNo: 1, state: 1, closeReason: 1,
                    supplementPids: 1, baseDeadlineAt: 1, effectiveDeadlineAt: 1, startedAt: 1, 'legacy.scoreLocked': 1 } },
                { $group: { _id: '$participantKey', latest: { $first: '$$ROOT' } } },
                { $replaceRoot: { newRoot: '$latest' } },
            ]).toArray(),
        ]);
        return { sessions, policies, seats, events, controls, rounds, uids: [...new Set(sessions.map((s) => s.uid))] };
    }

    private async resolvePolls(requests: PollRequest[]) {
        const snapshot = await this.pollSnapshot(requests);
        const rows = await Promise.allSettled(requests.map((r) => this.local(r.owner, r.inspect, snapshot)));
        const live: { request: PollRequest; local: GateLocal }[] = [];
        for (const [index, row] of rows.entries()) {
            const request = requests[index];
            if (row.status === 'rejected') request.reject(row.reason);
            else if (!row.value) request.resolve(null);
            else live.push({ request, local: row.value });
        }
        if (!live.length) return;
        if (!this.pollFacts) throw new Error('readiness_poll_source_missing');
        const [frames, admitted, grants] = await Promise.all([
            this.pollFacts(live.map(({ local }) => ({ target: local.target, policyRev: local.policy.revision })))
                .catch((error) => {
                    logger.warn('readiness facts missing count=%d error=%s', live.length, error instanceof Error ? error.name : 'unknown');
                    return null;
                }),
            this.admissions.find({ _id: { $in: live.map(({ local }) => local.key) } }).toArray(),
            this.approvals.aggregate<{ rows: ApprovalRow[] }>([
                { $match: { $or: live.map(({ local }) => approvalQuery(local)) } },
                { $sort: { approvedAt: -1, _id: -1 } },
                { $group: { _id: { key: '$key', policyRev: '$policyRev', roundNo: '$intent.roundNo',
                    machineId: '$target.machineId', bindingRev: '$target.bindingRev' }, rows: { $push: '$$ROOT' } } },
                { $project: { rows: { $slice: ['$rows', 32] } } },
            ]).toArray(),
        ]);
        if (frames && frames.length !== live.length) throw new Error('invalid_readiness_count');
        for (const [i, { request, local }] of live.entries()) {
            try {
                if (frames?.[i] === null) changed();
                const { target, policy, key, intent } = local;
                const frame = frames ? readReadinessFrame(frames[i], target, policy.revision) : null;
                const approval = grants.find(({ rows: [a] }) => a.key === key && a.policyRev === policy.revision
                    && a.intent.roundNo === intent.roundNo && a.target.machineId === target.machineId && a.target.bindingRev === target.bindingRev);
                request.resolve(this.prepared(request.owner, local, frame, admitted.find((a) => a._id === key) ?? null, approval?.rows ?? []));
            } catch (error) {
                request.reject(error);
            }
        }
    }

    /** Fetch remote facts before entering contest/team/participant boundaries. */
    async prepare(owner: Owner, inspect?: (row: VigilClientSessionDoc) => void): Promise<Prepared | null> {
        const local = await this.local(owner, inspect);
        if (!local) return null;
        const { key, target, policy } = local;
        const [frame, admission, approvals] = await Promise.all([
            this.fetch(target, policy.revision),
            this.admissions.findOne({ _id: key }),
            this.approvals.find(approvalQuery(local))
                .sort({ approvedAt: -1, _id: -1 }).limit(32).toArray(),
        ]);
        return this.prepared(owner, local, frame, admission, approvals);
    }

    private prepared(
        owner: Owner, local: GateLocal, frame: ReadinessFrame | null, admission: AdmissionRow | null, approvals: ApprovalRow[],
    ): Prepared {
        const { version, key, target, participant, policy, controlVersion, intent } = local;
        let previous = admission?.updatedAt;
        const current: ReadinessContext['current'] = { target, policy, controlVersion, intent, hardStop: local.hardStop, frame, admission, approvals, now: Date.now() };
        const revalidate = async () => {
            const live = await this.local(owner);
            return live?.version === version && sameIntent(live.intent, current.intent);
        };
        return {
            current, version, owner, participant, revalidate,
            remember: async (accepted) => {
                const live = await this.local(owner);
                if (live?.version !== version || live.hardStop || !sameIntent(live.intent, accepted.intent)) changed();
                const updatedAt = new Date(Math.max(Date.now(), (previous?.getTime() ?? 0) + 1));
                let applied = false;
                try {
                    const result = await this.admissions.updateOne({
                        _id: key, ...(previous ? { updatedAt: previous } : { updatedAt: { $exists: false } }),
                    }, { $set: { ...accepted, updatedAt } }, { upsert: !previous });
                    applied = !!(result.matchedCount || result.upsertedCount);
                } catch (error) {
                    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
                }
                if (applied) previous = updatedAt;
                else {
                    // Two readiness polls may observe the same successful resume.
                    const existing = await this.admissions.findOne({ _id: key });
                    if (!existing || !sameIntent(existing.intent, accepted.intent)
                        || fingerprint(existing.target) !== fingerprint(accepted.target)
                        || existing.policyRev !== accepted.policyRev || existing.bootId !== accepted.bootId
                        || existing.processId !== accepted.processId || fingerprint(existing.approvals) !== fingerprint(accepted.approvals)) changed();
                    previous = existing.updatedAt;
                }
                Object.assign(current, { intent: accepted.intent, admission: accepted });
                logger.info('admitted event=%s epoch=%d revision=%d round=%d exceptions=%d',
                    target.eventId, target.bindingEpoch, policy.revision, accepted.intent.roundNo, accepted.approvals.length);
            },
        };
    }

    async withStudent<T>(owner: Owner & { sid: string }, mode: ReadinessMode, next: () => Promise<T>) {
        const { domainId, tid, uid } = owner;
        if (!owner.sid || !owner.sessionId) changed();
        let identity: string;
        let participant: string;
        const inspect = (row: VigilClientSessionDoc) => {
            if (row.participationMode === 'team' && !row.teamId) changed();
            const key = participantKey(uid, row.participationMode === 'team' ? row.teamId : null);
            const current = fingerprint([row._id, row.machineId, row.bindingRevision, row.bindingEpoch, key, row.teamRevision]);
            if (identity && current !== identity) changed();
            identity = current;
            participant = key;
        };
        const scope = mode === 'status' ? await this.poll(owner, inspect) : await this.prepare(owner, inspect);
        if ((mode === 'workspace' || mode === 'status') && scope) await this.admitResume(scope);
        const recheck = async (domain: string, id: string, user: number) => {
            if (domain !== domainId || id !== tid.toHexString() || user !== uid || await this.local(owner, inspect)) changed();
        };
        return withReadiness(scope, async () => {
            if (mode === 'resource' && !scope?.current.intent.roundId) {
                const issued = await this.db.collection<RoundRow>('contest.rounds').findOne({
                    domainId, tid, participantKey: participant,
                }, { projection: { _id: 1 } });
                if (!issued) {
                    const legacy = await this.legacy(domainId, tid, uid);
                    if (!legacy?.roundId && !legacy?.issued) {
                        throw new ValidationError('startAt', null, localizedErrorText`请先在候考页开始作答。`);
                    }
                }
            }
            if ((mode === 'open' || mode === 'resource') && scope && !decideReadiness({ ...scope.current, now: Date.now() }).mayResume) {
                throw new ValidationError('exam_control_readiness_wait', null, localizedErrorText`这台电脑还有必过项未通过，请等待复测或联系监考教师。`);
            }
            return next();
        }, recheck);
    }

    async admitResume(scope: Prepared) {
        const { current, owner, participant } = scope;
        if (!current.intent.roundId || !current.frame?.bootId || Date.parse(current.frame.validUntil) <= Date.now()) return;
        const decision = decideReadiness({ ...current, now: Date.now() });
        if (!decision.mayResume || decision.action === 'reconnect') return;
        await withSetParticipantBoundary(owner.domainId, owner.tid, participant, async () => {
            if (!await scope.revalidate()) changed();
            const admission = admissionFor({ ...current, now: Date.now() }, current.intent);
            await scope.remember(admission);
            current.admission = admission;
        });
    }

    async approve(scope: Prepared, request: ApprovalCommand, authorize: () => Promise<void>) {
        const { owner, current, participant } = scope;
        const { domainId, tid, uid } = owner;
        const key = fingerprint([domainId, tid, uid, new ObjectId(current.target.eventId)]);
        const commandId = fingerprint([domainId, tid, request.operationId]);
        const id = fingerprint([request.actorUid, request.confirmed, request.target, request.intent.roundId, request.intent.roundNo,
            request.policyRev, request.controlVersion, request.reason, request.items]);
        return withContestEditReadBoundary(domainId, tid, () => withSetParticipantBoundary(domainId, tid, participant, async () => {
            await authorize();
            if (request.policyRev !== current.policy.revision || request.controlVersion !== current.controlVersion
                || fingerprint(request.target) !== fingerprint(current.target)
                || !sameIntent(request.intent, current.intent) || !await scope.revalidate()) changed();
            const existing = await this.approvals.findOne({ _id: commandId });
            if (existing) {
                if (existing.fingerprint !== id) changed();
                return existing;
            }
            const latest = await this.approvals.find({ key, policyRev: request.policyRev, 'intent.roundNo': current.intent.roundNo,
                'target.machineId': current.target.machineId, 'target.bindingRev': current.target.bindingRev })
                .sort({ approvedAt: -1, _id: -1 }).limit(32).toArray();
            const fresh = { ...current, approvals: latest, now: Date.now() };
            if (!request.items.every((item) => decideReadiness(fresh).blocking.includes(item))) changed();
            const grant = approveChecks(fresh, request);
            await this.approvals.insertOne({ ...grant, _id: commandId, key, fingerprint: id });
            logger.info('exception operation=%s actor=%d revision=%d round=%d items=%s',
                grant.operationId, grant.actorUid, grant.policyRev, grant.intent.roundNo, grant.items.join(','));
            return grant;
        }));
    }
}
