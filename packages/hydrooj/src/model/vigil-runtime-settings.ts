import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type Collection, type Document, MongoServerError, ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import {
    isRecord, parseVigilSitting, resolveVigilLayers, validateVigilLayer, VIGIL_CHECKS, vigilScopeMatches,
    type VigilCheck, type VigilLayer, type VigilOperation, type VigilRuntimeView, type VigilScope, type VigilSitting,
} from '@hydrooj/common';
import { localizedErrorText, PermissionError, ValidationError } from '../error';
import type { VigilClientSessionDoc } from '../interface';
import type { EndpointSeatBindingDoc } from './endpoint-seat-binding';
import type { ExamEventDoc } from './exam-event';
import { parseChecks } from './exam-readiness';
import { projectChecks, projectMachines, projectVigilOperation, type RuntimeSeat } from './vigil-runtime-projection';

const log = new Logger('vigil-runtime');
const day = 86400000;

export interface RuntimeSnapshot {
    domainId: string;
    eventId: string;
    eventRev: number;
    tid: string;
    schoolId: string;
    endsAt: number;
    record: boolean;
    live: boolean;
    legacyMs: number;
    rights: VigilRuntimeView['rights'];
    seats: RuntimeSeat[];
    policy: VigilRuntimeView['policy'];
}

export type RuntimeCall = 'preflight/submit' | 'preflight/status' | 'preflight/current' | 'preflight/cancel'
    | 'settings/preview' | 'settings/control' | 'settings/status' | 'settings/current';

interface Database {
    collection<T extends Document = Document>(name: string): Collection<T>;
}

interface Profile {
    _id: string;
    scope: VigilScope;
    revision: number;
    operationId: string;
    actorUid: number;
    updatedAt: Date;
    // Fields such as screen.width are opaque setting names, never MongoDB paths.
    definition: string;
}

interface Operation {
    _id: string;
    domainId: string;
    eventId: string;
    tid: string;
    eventRev: number;
    policyRev: number;
    type: 'settings' | 'preflight' | 'baseline';
    actorUid: number;
    reason: string;
    createdAt: Date;
    expiresAt: Date;
    seats: RuntimeSeat[];
    remote: boolean;
    requestJson: string;
    phase: 'new' | 'preview' | 'confirming' | 'rolling' | 'active' | 'cancelled';
    edit?: {
        key: string;
        definition: string;
        previous: number;
        environment: string;
        seatEnvironments?: Record<string, string>;
        selection: string;
        restart: boolean;
        denied: boolean;
        limited?: boolean;
        eligible?: string[];
        previewUntil: number;
    };
}

interface Loaded extends RuntimeSnapshot {
    version: string;
    profiles: Profile[];
    layers: VigilLayer[];
}

function invalid(): never {
    throw new ValidationError('settings', null, localizedErrorText`请核对检查项、作用范围、参数和操作原因。`);
}

function changed(): never {
    throw new ValidationError('target_changed', null, localizedErrorText`活动、座位、会话或配置已变化，请刷新后重新预览。`);
}

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function id(value: unknown): string {
    return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value) ? value : invalid();
}

function positive(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}

export function parseBaselineRequest(body: unknown) {
    if (!isRecord(body)) invalid();
    const { resetTransfer, ...raw } = body;
    if ('resetTransfer' in body && resetTransfer !== true) invalid();
    return { sitting: parseVigilSitting(raw), resetTransfer: resetTransfer === true };
}

export function runtimeDeadline(endsAt: number, window: {
    roundState: string | null; canEnterAfterContestEnd: boolean; effectiveDeadlineAt: string | null;
}, now: number) {
    if (window.roundState !== 'open' || !window.canEnterAfterContestEnd || !window.effectiveDeadlineAt) return endsAt;
    const personal = Date.parse(window.effectiveDeadlineAt);
    if (!Number.isFinite(personal)) changed();
    return personal > now ? Math.max(endsAt, personal) : endsAt;
}

async function lookupSitting(db: Database, candidate: Omit<VigilSitting, 'eventId'>) {
    const { domainId, uid, tid, machineId, sessionId, bindingEpoch, bindingRev } = candidate;
    if (!/^[a-f0-9]{24}$/.test(tid)) invalid();
    const contestId = new ObjectId(tid);
    const session = await db.collection<VigilClientSessionDoc>('vigil.client_sessions').findOne({
        domainId, contestId, machineId, uid, vigilSessionId: sessionId, bindingEpoch, bindingRevision: bindingRev,
        active: true, expiresAt: { $gt: new Date() },
    }, { projection: { _id: 1 } });
    if (!session) return { state: 'pending' as const };
    const seat = await db.collection<EndpointSeatBindingDoc>('exam.endpointSeatBindings').findOne({
        domainId, status: 'active', endpointId: machineId, revision: bindingRev,
    }, { projection: { schoolId: 1, classroomId: 1, sourceSeatId: 1 } });
    if (!seat) changed();
    const events = await db.collection<ExamEventDoc>('exam.events').find({
        domainId, type: 'krypton', contestId, lifecycle: 'scheduled', schoolId: seat.schoolId,
    }, { projection: { ownerUid: 1, revision: 1 } }).limit(2).toArray();
    if (!events.length) return { state: 'unmanaged' as const };
    if (events.length !== 1) {
        log.error('ambiguous runtime activity domain=%s tid=%s school=%s', domainId, tid, seat.schoolId);
        changed();
    }
    const [event] = events;
    return { state: 'active' as const, seat, event };
}

export async function discoverRuntimeTarget(db: Database, body: unknown) {
    if (!isRecord(body) || 'eventId' in body) invalid();
    const target = parseVigilSitting({ ...body, eventId: 'pending' });
    const found = await lookupSitting(db, target);
    if (found.state !== 'active') return found;
    return {
        state: found.state, ownerUid: positive(found.event.ownerUid),
        target: { ...target, eventId: found.event._id.toHexString() },
    };
}

export async function scopedRuntimeSeat(db: Database, event: ExamEventDoc, target: VigilSitting): Promise<RuntimeSeat | null> {
    if (event.domainId !== target.domainId || event.contestId?.toHexString() !== target.tid
        || event._id.toHexString() !== target.eventId) return null;
    const found = await lookupSitting(db, target);
    if (found.state !== 'active' || !event._id.equals(found.event._id) || event.revision !== found.event.revision
        || !event.schoolId.equals(found.seat.schoolId) || event.ownerUid !== found.event.ownerUid) return null;
    return {
        machineId: target.machineId, bindingRev: target.bindingRev, sitting: target,
        roomId: found.seat.classroomId.toHexString(), seatId: found.seat._id.toHexString(), label: found.seat.sourceSeatId,
    };
}

function why(body: Record<string, unknown>): string {
    const reason = body.reason;
    return typeof reason === 'string' && reason.trim() && reason.length <= 256 && !reason.includes('\0') ? reason.trim() : invalid();
}

function fields(body: Record<string, unknown>, allowed: string[]) {
    if (Object.keys(body).some((key) => !['action', 'reason', 'version', ...allowed].includes(key))) invalid();
}

function permanent(scope: VigilScope) {
    return scope === 'platform' || scope === 'machine' || scope === 'room';
}

function mayEdit(s: RuntimeSnapshot, scope: VigilScope) {
    if (scope === 'platform') return s.rights.system;
    return permanent(scope) ? s.rights.infrastructure : s.rights.adjust;
}

function keyOf(s: RuntimeSnapshot, scope: VigilScope, key?: string) {
    if (scope === 'platform') return 'platform';
    return JSON.stringify([scope, s.domainId, ...(!permanent(scope) ? [s.eventId, s.tid, s.schoolId] : []), key]);
}

function profileIds(s: RuntimeSnapshot) {
    const ids = new Set(['platform', keyOf(s, 'event')]);
    for (const seat of s.seats) {
        ids.add(keyOf(s, 'room', seat.roomId));
        ids.add(keyOf(s, 'machine', seat.machineId));
        ids.add(keyOf(s, 'eventRoom', seat.roomId));
        ids.add(keyOf(s, 'eventMachine', seat.machineId));
    }
    return Array.from(ids);
}

function profileLayers(profiles: Profile[]) {
    return profiles.map((profile) => ({
        profile,
        layer: validateVigilLayer(JSON.parse(profile.definition)),
    }));
}

function environment(
    s: RuntimeSnapshot, profiles: Profile[], omit?: string, seats?: RuntimeSeat[],
    parsed = seats ? profileLayers(profiles) : [],
) {
    const matching = seats
        ? parsed.filter(({ profile, layer }) => profile._id !== omit
            && (layer.scope === 'platform' || layer.scope === 'event'
                || seats.some((seat) => vigilScopeMatches(layer, seat))))
            .map(({ profile }) => [profile._id, profile.revision])
        : profiles.filter((p) => p._id !== omit).map((p) => [p._id, p.revision]);
    return digest([s.eventRev, s.tid, s.schoolId, s.live, s.record, s.legacyMs, s.endsAt, matching]);
}

function targetVersion(seats: RuntimeSeat[], sessions: boolean) {
    return digest(seats.map((s) => [s.machineId, s.roomId, s.seatId, s.bindingRev, sessions && s.sitting]));
}

function materialize(s: Loaded, layer: VigilLayer) {
    const key = keyOf(s, layer.scope, layer.key);
    const layers = s.layers.filter((entry) => entry.scope !== layer.scope || entry.key !== layer.key);
    const seats = s.seats.filter((seat) => vigilScopeMatches(layer, seat));
    if (!seats.length && layer.scope !== 'platform' && layer.scope !== 'event') invalid();
    if (Object.keys(layer.values).length || layer.bounds || layer.protection) layers.push(layer);
    return { layers, seats, key, previous: s.profiles.find((d) => d._id === key)?.revision ?? 0 };
}

function orderScope(op: Operation) {
    return { operationId: op._id, domainId: op.domainId, eventId: op.eventId };
}

function taskTarget({ machineId, seatId, bindingRev }: RuntimeSeat) {
    return { machineId, seatId, bindingRev };
}

export function preflightSteps() {
    return VIGIL_CHECKS.filter((v) => v !== 'recording').flatMap((item) => [
        { id: item, item, kind: 'check', when: 'always', attempts: 1, timeoutMs: 15000 },
        { id: `${item}_retry`, item, kind: 'retry', when: 'failed', attempts: 1, timeoutMs: 15000 },
    ]);
}

// The activity revision guards dispatch. Measurement reuse follows each check's
// inputs, plus the live build, boot and hardware counters evaluated by Vigil.
export function preflightSources(steps: ReturnType<typeof preflightSteps>) {
    return Object.fromEntries(VIGIL_CHECKS.filter((item) => item !== 'recording').map((item) => [
        item, Number.parseInt(digest(steps.filter((step) => step.item === item)).slice(0, 12), 16) + 1,
    ]));
}

function planRequest(op: Operation, layers: VigilLayer[]) {
    const platform = layers.find((l) => l.scope === 'platform');
    return {
        ...orderScope(op), tid: op.tid, actorUid: op.actorUid, reason: op.reason, policyRev: op.policyRev,
        expiresAt: op.expiresAt.toISOString(),
        targets: op.seats.map(({ machineId, roomId, bindingRev, sitting }) => ({
            machineId, roomId, bindingRev, expectedSessionId: sitting?.sessionId ?? changed(),
        })),
        layers: layers.filter((l) => Object.keys(l.values).length && op.seats.some((t) => vigilScopeMatches(l, t)))
            .map(({ scope, key, values }) => ({ scope, ...(key && { key }), values })),
        ...(platform?.bounds && { bounds: platform.bounds }),
        ...(platform?.protection && { protection: platform.protection }),
    };
}

function localPlan(s: Loaded, layer: VigilLayer, op: Operation): VigilOperation {
    const { seats, layers: all } = materialize(s, layer);
    const isPermanent = permanent(layer.scope);
    const layers = isPermanent ? all.filter((l) => permanent(l.scope)) : all;
    const legacyMs = isPermanent ? 60000 : s.legacyMs;
    const resolveFor = (target: { machineId: string; roomId: string }) => {
        const base = resolveVigilLayers(layers, target, legacyMs, s.record);
        if (!isPermanent) return base;
        const other = resolveVigilLayers(layers, target, legacyMs, !s.record);
        return {
            ...base,
            denied: Array.from(new Set([...base.denied, ...other.denied])),
        };
    };
    const machines = seats.map((seat) => ({
        machineId: seat.machineId, state: 'deferred', restart: [], batch: 0, actual: {},
        ...resolveFor(seat),
    }));
    if (!machines.length) {
        machines.push({
            machineId: 'default', state: 'deferred', restart: [], batch: 0, actual: {},
            ...resolveFor({ machineId: '', roomId: '' }),
        });
    }
    return {
        operationId: op._id, state: op.phase === 'active' ? 'saved' : op.phase, revision: 1, layer, machines, seats: [],
        previewUntil: new Date(op.createdAt.getTime() + 180000).toISOString(), deferred: seats.length,
    };
}

export interface RuntimeLoadScope {
    single?: VigilSitting;
    skipSeats?: boolean;
    machineIds?: string[];
}

export function normalizeRuntimeLoadScope(scope?: VigilSitting | RuntimeLoadScope): RuntimeLoadScope {
    if (!scope) return {};
    return 'sessionId' in scope ? { single: scope } : scope;
}

type Load = (domain: string, event: string, actor: number, single?: VigilSitting, loadScope?: RuntimeLoadScope) => Promise<RuntimeSnapshot | null>;
type SavePolicy = (s: RuntimeSnapshot, actor: number, required: VigilCheck[]) => Promise<VigilRuntimeView['policy']>;
type Boundary = <T>(domain: string, event: string, work: () => Promise<T>) => Promise<T>;

export class RuntimeRepository {
    constructor(
        private db: Database, private snapshot: Load,
        private call: (path: RuntimeCall, message: Record<string, unknown>) => Promise<unknown>,
        private savePolicy?: SavePolicy,
        private boundary?: Boundary,
    ) {}

    private withBoundary<T>(domain: string, event: string, work: () => Promise<T>): Promise<T> {
        return this.boundary ? this.boundary(domain, event, work) : work();
    }

    private get profiles() { return this.db.collection<Profile>('vigil.runtimeProfiles'); }
    private get operations() { return this.db.collection<Operation>('vigil.runtimeOperations'); }

    async indexes() {
        await this.db.collection('vigil.client_sessions').createIndex(
            { domainId: 1, contestId: 1, machineId: 1, active: 1 }, { name: 'vigil_runtime_sitting' },
        );
        await this.operations.createIndex({ domainId: 1, eventId: 1, tid: 1, type: 1, createdAt: -1 }, { name: 'vigil_operation_history' });
    }

    private async load(domain: string, event: string, actor: number, scope?: VigilSitting | RuntimeLoadScope): Promise<Loaded> {
        const loadScope = normalizeRuntimeLoadScope(scope);
        const s = await this.snapshot(domain, event, actor, loadScope.single, loadScope);
        if (!s || s.domainId !== domain || s.eventId !== event || !Object.values(s.rights).some(Boolean)) throw new PermissionError();
        if (s.seats.length > 1000 || new Set(s.seats.map((v) => v.machineId)).size !== s.seats.length) changed();
        const profiles = loadScope.skipSeats || loadScope.machineIds
            ? []
            : await this.profiles.find({ _id: { $in: profileIds(s) } }).sort({ _id: 1 }).toArray();
        const layers = profiles.map((p) => {
            const layer = validateVigilLayer(JSON.parse(p.definition));
            if (p._id !== keyOf(s, layer.scope, layer.key)) throw new Error('settings_scope_mismatch');
            return layer;
        }).filter((l) => Object.keys(l.values).length || l.protection || l.bounds);
        const version = digest([environment(s, profiles), s.policy.revision, targetVersion(s.seats, true)]);
        return { ...s, profiles, layers, version };
    }

    async read(domainId: string, eventId: string, actor: number): Promise<VigilRuntimeView> {
        const { tid, version, seats, rights, policy, record, live, legacyMs, layers } = await this.load(domainId, eventId, actor);
        const last = async (type: Operation['type']) => (await this.operations.findOne({
            domainId, eventId, tid, type, remote: true, expiresAt: { $gt: new Date() },
            $or: [
                { phase: { $in: ['active', 'rolling'] } },
                { phase: { $in: ['preview', 'confirming'] }, actorUid: actor, 'edit.previewUntil': { $gt: Date.now() } },
            ],
        }, { sort: { createdAt: -1 }, projection: { _id: 1 } }))?._id;
        const [preflightId, settingsId] = await Promise.all([rights.prepare && last('preflight'), rights.adjust && last('settings')]);
        return {
            version, rights, policy, record, live, legacyMs,
            seats: seats.map(({ machineId, label, roomId, sitting }) => ({ machineId, label, roomId, occupied: !!sitting })),
            layers: rights.adjust || rights.infrastructure || rights.system ? layers : [],
            ...(preflightId && { preflightId }), ...(settingsId && { settingsId }),
        };
    }

    private order(s: Loaded, actorUid: number, reason: string, type: Operation['type']): Operation {
        const createdAt = new Date();
        const limit = type === 'preflight' ? day : 7 * day;
        const expiresAt = new Date(Math.min(createdAt.getTime() + limit - 5000, s.endsAt));
        if (expiresAt <= createdAt) changed();
        return {
            _id: new ObjectId().toHexString(), domainId: s.domainId, eventId: s.eventId, tid: s.tid,
            eventRev: s.eventRev, policyRev: s.policy.revision, actorUid, reason, type, createdAt, expiresAt,
            seats: [], remote: true, phase: 'new', requestJson: '{}',
        };
    }

    private async check(s: Loaded, actor: number, input: Record<string, unknown>): Promise<VigilOperation> {
        if (!s.rights.prepare) throw new PermissionError();
        if (input.action === 'policy') {
            fields(input, ['required']);
            if (!this.savePolicy) throw new Error('missing_readiness_writer');
            let required: VigilCheck[];
            try {
                required = parseChecks(input.required, true);
            } catch (error) {
                if (error instanceof TypeError) invalid();
                throw error;
            }
            if (required.includes('recording') && (!s.live || !s.record)) {
                throw new ValidationError('recording', null, localizedErrorText`请先在本场开启实时监看和候考录像，再将录像就绪设为必过。`);
            }
            const result = await this.withBoundary(s.domainId, s.eventId, () => this.savePolicy!(s, actor, required));
            return { operationId: s.eventId, state: 'saved', revision: result.revision, machines: [], seats: [] };
        }
        fields(input, ['machineId', 'roomId']);
        const op = this.order(s, actor, why(input), 'preflight');
        const machine = 'machineId' in input && id(input.machineId);
        const room = 'roomId' in input && id(input.roomId);
        op.seats = s.seats.filter((seat) => (!machine || seat.machineId === machine) && (!room || seat.roomId === room));
        if (!op.seats.length || (machine && room)) invalid();
        const message = await this.withBoundary(s.domainId, s.eventId, async () => {
            if (!s.policy.revision) {
                if (!this.savePolicy) throw new Error('missing_readiness_writer');
                op.policyRev = (await this.savePolicy(s, actor, [])).revision;
            }
            const steps = preflightSteps();
            const payload = {
                ...orderScope(op), actorUid: actor, reason: op.reason, policyRev: op.policyRev, expiresAt: op.expiresAt.toISOString(),
                targets: op.seats.map(taskTarget), steps, force: !!machine, sourceVersions: preflightSources(steps),
            };
            op.requestJson = JSON.stringify(payload);
            await this.operations.insertOne(op);
            return payload;
        });
        const result = projectVigilOperation(await this.call('preflight/submit', message), op);
        await this.withBoundary(s.domainId, s.eventId, () => this.phase(op, 'active'));
        return result;
    }

    private async phase(op: Operation, phase: Operation['phase']) {
        const change = await this.operations.updateOne({ _id: op._id, phase: op.phase }, { $set: { phase } });
        if (!change.matchedCount && !await this.operations.findOne({ _id: op._id, phase })) changed();
        op.phase = phase;
        log.info('operation=%s type=%s event=%s actor=%d phase=%s machines=%d', op._id, op.type, op.eventId, op.actorUid, phase, op.seats.length);
    }

    private async preview(s: Loaded, actor: number, body: Record<string, unknown>, eligible?: Set<string>) {
        fields(body, ['layer']);
        let layer: VigilLayer;
        try {
            layer = validateVigilLayer(body.layer);
        } catch (error) {
            if (error instanceof TypeError) invalid();
            throw error;
        }
        if (!mayEdit(s, layer.scope)) throw new PermissionError();
        const { seats, key, layers, previous } = materialize(s, layer);
        const op = this.order(s, actor, why(body), 'settings');
        op.seats = seats.filter((t) => t.sitting && !permanent(layer.scope) && (!eligible || eligible.has(t.machineId)));
        if (eligible && (!eligible.size || eligible.size !== op.seats.length)) changed();
        op.remote = !!op.seats.length;
        op.phase = 'preview';
        op.policyRev = previous + 1;
        const message = op.remote ? { ...planRequest(op, layers), publishProfile: !eligible } : {};
        op.requestJson = JSON.stringify(message);
        const result = op.remote ? projectVigilOperation(await this.call('settings/preview', message), op) : localPlan(s, layer, op);
        if (result.state !== 'preview' || !result.previewUntil) throw new Error('invalid_settings_preview');
        result.layer = layer;
        if (eligible) result.limited = true;
        result.deferred = eligible ? 0 : seats.length - op.seats.length;
        const targetSeats = op.remote ? op.seats : seats;
        const parsed = profileLayers(s.profiles);
        const seatEnvironments = Object.fromEntries(
            targetSeats.map((seat) => [seat.machineId, environment(s, s.profiles, key, [seat], parsed)]),
        );
        op.edit = {
            key, previous, definition: JSON.stringify(layer), selection: targetVersion(seats, !permanent(layer.scope)),
            environment: environment(s, s.profiles, key, targetSeats, parsed),
            seatEnvironments,
            restart: result.machines.some((m) => m.restart.length > 0), denied: result.machines.some((m) => m.denied.length > 0),
            previewUntil: Date.parse(result.previewUntil),
            ...(eligible && { limited: true }),
            ...(op.remote && { eligible: result.machines.filter((m) => !m.denied.length).map((m) => m.machineId) }),
        };
        await this.withBoundary(s.domainId, s.eventId, () => this.operations.insertOne(op));
        log.info('preview operation=%s event=%s actor=%d scope=%s online=%d deferred=%d restart=%s denied=%s',
            op._id, op.eventId, actor, layer.scope, op.seats.length, result.deferred, op.edit.restart, op.edit.denied);
        return result;
    }

    private opValid(s: Loaded, op: Operation, layer: VigilLayer, before: boolean) {
        const e = op.edit;
        if (!e || s.tid !== op.tid || op.expiresAt.getTime() <= Date.now() || s.eventRev !== op.eventRev
            || e.key !== keyOf(s, layer.scope, layer.key)) return false;
        const row = s.profiles.find((p) => p._id === e.key);
        if (!before) return row?.operationId === op._id || (op.phase === 'rolling' && (row?.revision ?? 0) === e.previous);
        const seats = s.seats.filter((seat) => vigilScopeMatches(layer, seat));
        return (row?.revision ?? 0) === e.previous && targetVersion(seats, !permanent(layer.scope)) === e.selection;
    }

    private seatEnvValid(s: Loaded, op: Operation, seat: RuntimeSeat, parsed: ReturnType<typeof profileLayers>) {
        const e = op.edit!;
        if (!e.seatEnvironments) return e.environment === environment(s, s.profiles, e.key);
        const expected = e.seatEnvironments[seat.machineId];
        return expected !== undefined && expected === environment(s, s.profiles, e.key, [seat], parsed);
    }

    private current(s: Loaded, op: Operation, layer: VigilLayer, before: boolean) {
        if (!this.opValid(s, op, layer, before)) return false;
        const e = op.edit!;
        if (!e.seatEnvironments) return e.environment === environment(s, s.profiles, e.key);
        const seats = op.remote ? op.seats : s.seats.filter((seat) => vigilScopeMatches(layer, seat));
        const parsed = profileLayers(s.profiles);
        if (!seats.length) return e.environment === environment(s, s.profiles, e.key, [], parsed);
        return seats.every((seat) => this.seatEnvValid(s, op, seat, parsed));
    }

    /** Only an authenticated, fully verified rollout can replace a live event profile. */
    private async commit(s: Loaded, op: Operation, layer: VigilLayer) {
        const liveOp = await this.operations.findOne({ _id: op._id, domainId: op.domainId, eventId: op.eventId });
        if (!liveOp?.edit || liveOp.edit.limited || liveOp.remote !== op.remote
            || liveOp.phase !== (op.remote ? 'rolling' : 'confirming')) changed();
        if (!s.profiles.some((p) => p._id === liveOp.edit!.key && p.operationId === liveOp._id)) {
            if (!this.current(s, liveOp, layer, !liveOp.remote)) changed();
            const { key, previous, definition } = liveOp.edit;
            const row = {
                scope: layer.scope, definition, operationId: liveOp._id, revision: previous + 1, actorUid: liveOp.actorUid, updatedAt: new Date(),
            };
            let saved = false;
            if (previous) {
                saved = !!(await this.profiles.updateOne({ _id: key, revision: previous }, { $set: row })).matchedCount;
            } else {
                try {
                    await this.profiles.insertOne({ _id: key, ...row });
                    saved = true;
                } catch (error) {
                    if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
                }
            }
            if (!saved && !await this.profiles.findOne({ _id: key, operationId: liveOp._id })) changed();
        }
        await this.phase(liveOp, 'active');
        op.phase = liveOp.phase;
    }

    async promote(raw: unknown) {
        if (!isRecord(raw) || !Array.isArray(raw.targets) || !raw.targets.length || raw.targets.length > 1000) invalid();
        const operationId = id(raw.operationId);
        const domainId = id(raw.domainId);
        const eventId = id(raw.eventId);
        const policyRev = positive(raw.policyRev);
        const actorUid = positive(raw.actorUid);
        const receipt = { operationId, policyRev, saved: false };
        const op = await this.operations.findOne({ _id: operationId, domainId, eventId, policyRev, actorUid, type: 'settings' });
        if (!op?.edit || op.edit.limited || !op.remote || op.tid !== raw.tid || !['rolling', 'active'].includes(op.phase)
            || op.seats.length !== raw.targets.length) return receipt;
        const confirmed = new Map(op.seats.map((seat) => [seat.machineId, seat.sitting]));
        for (const item of raw.targets) {
            const target = parseVigilSitting(item);
            if (!isDeepStrictEqual(confirmed.get(target.machineId), target)) return receipt;
            confirmed.delete(target.machineId);
        }
        const layer = validateVigilLayer(JSON.parse(op.edit.definition));
        let s: Loaded;
        try {
            s = await this.load(domainId, eventId, actorUid);
        } catch (error) {
            if (error instanceof PermissionError) return receipt;
            throw error;
        }
        const liveOp = await this.operations.findOne({ _id: operationId, domainId, eventId, policyRev, actorUid, type: 'settings' });
        if (!mayEdit(s, layer.scope) || !liveOp?.edit || liveOp.edit.limited || !liveOp.remote || liveOp.tid !== raw.tid
            || !['rolling', 'active'].includes(liveOp.phase) || !this.current(s, liveOp, layer, false)) return receipt;
        if (liveOp.phase !== 'active') {
            const seats = new Map(s.seats.map((seat) => [seat.machineId, seat]));
            if (liveOp.seats.some((seat) => !isDeepStrictEqual(seats.get(seat.machineId)?.sitting, seat.sitting)
                || seats.get(seat.machineId)?.roomId !== seat.roomId)) return receipt;
            await this.commit(s, liveOp, layer);
        }
        return { ...receipt, saved: true };
    }

    private async manage(s: Loaded, actor: number, body: Record<string, unknown>): Promise<VigilOperation> {
        fields(body, ['operationId', 'revision', 'confirmRestart']);
        const op = await this.operations.findOne({ _id: id(body.operationId), domainId: s.domainId, eventId: s.eventId, tid: s.tid });
        if (!op || op.type === 'baseline') changed();
        const { action } = body;
        if (op.type === 'preflight') {
            if (!s.rights.prepare) throw new PermissionError();
            if (action === 'status') return projectVigilOperation(await this.call('preflight/status', orderScope(op)), op);
            if (action !== 'cancel') invalid();
            const request = { ...orderScope(op), actorUid: actor, reason: why(body) };
            const result = projectVigilOperation(await this.call('preflight/cancel', request), op);
            if (result.state !== 'cancelled') changed();
            await this.withBoundary(s.domainId, s.eventId, () => this.phase(op, 'cancelled'));
            return result;
        }
        const edit = op.edit ?? changed();
        const layer = validateVigilLayer(JSON.parse(edit.definition));
        if (!mayEdit(s, layer.scope)) throw new PermissionError();
        if (!['active', 'rolling'].includes(op.phase) && op.actorUid !== actor) throw new PermissionError();
        if (action === 'previewEligible') {
            if (!op.remote || op.phase !== 'preview' || !edit.denied || !edit.eligible?.length
                || edit.previewUntil <= Date.now() || !this.current(s, op, layer, true)) changed();
            const next = await this.preview(s, actor, { layer, reason: op.reason }, new Set(edit.eligible));
            return { ...next, sourceOperationId: op._id };
        }
        if (action === 'status') {
            if (!op.remote) return localPlan(s, layer, op);
            const result = projectVigilOperation(await this.call('settings/status', orderScope(op)), op);
            result.layer = layer;
            if (edit.limited) result.limited = true;
            if (op.phase === 'confirming' && result.state !== 'preview' && result.state !== 'cancelled' && actor === op.actorUid) {
                await this.withBoundary(s.domainId, s.eventId, () => this.phase(op, 'rolling'));
            }
            return result;
        }
        if (action !== 'confirm' && action !== 'pause' && action !== 'resume' && action !== 'cancel') invalid();
        const revision = positive(body.revision);
        if (op.phase === 'cancelled') changed();
        const reason = why(body);
        const confirmRestart = body.confirmRestart === true;
        if (action === 'confirm' || action === 'resume') {
            const before = action === 'confirm';
            if (before ? (revision !== 1 || !['preview', 'confirming'].includes(op.phase) || edit.previewUntil <= Date.now()) : !['active', 'rolling'].includes(op.phase)) changed();
            if (!this.current(s, op, layer, before)) changed();
            if (edit.denied || (before && edit.restart && !confirmRestart)) invalid();
            if (op.remote && before && op.phase === 'preview') await this.withBoundary(s.domainId, s.eventId, () => this.phase(op, 'confirming'));
        }
        let result: VigilOperation;
        if (op.remote) {
            result = projectVigilOperation(await this.call('settings/control', {
                ...orderScope(op), actorUid: actor, reason, action, revision, confirmRestart,
            }), op);
            if (edit.limited) result.limited = true;
            if (result.revision <= revision || result.state === 'preview' || (result.state === 'cancelled') !== (action === 'cancel')) changed();
        } else {
            if (revision !== 1 || (action !== 'cancel' && action !== 'confirm') || op.phase === 'active') invalid();
            result = localPlan(s, layer, op);
            result.state = action === 'cancel' ? 'cancelled' : 'saved';
        }
        if (action === 'confirm') {
            await this.withBoundary(s.domainId, s.eventId, async () => {
                const fresh = await this.load(s.domainId, s.eventId, actor);
                if (!mayEdit(fresh, layer.scope)) throw new PermissionError();
                if (op.remote) await this.phase(op, 'rolling');
                else {
                    const liveOp = await this.operations.findOne({ _id: op._id, domainId: op.domainId, eventId: op.eventId });
                    if (!liveOp?.edit || liveOp.remote !== op.remote || !['preview', 'confirming'].includes(liveOp.phase)
                        || liveOp.edit.previewUntil <= Date.now()) changed();
                    if (liveOp.phase === 'preview') await this.phase(liveOp, 'confirming');
                    await this.commit(fresh, liveOp, layer);
                }
            });
        } else if (action === 'cancel') await this.withBoundary(s.domainId, s.eventId, () => this.phase(op, 'cancelled'));
        return result;
    }

    async run(domain: string, event: string, actor: number, body: unknown): Promise<VigilOperation> {
        if (!isRecord(body)) invalid();
        const s = await this.load(domain, event, actor);
        const { action } = body;
        if (action === 'effective') {
            fields(body, ['machineId', 'expectedSessionId', 'bindingEpoch']);
            if (!s.rights.adjust) throw new PermissionError();
            const mid = id(body.machineId);
            const seat = s.seats.find((item) => item.machineId === mid);
            if (!seat?.sitting || seat.sitting.sessionId !== id(body.expectedSessionId)
                || seat.sitting.bindingEpoch !== positive(body.bindingEpoch)) changed();
            const raw = await this.call('settings/current', { target: seat.sitting });
            const fresh = await this.load(domain, event, actor);
            if (!fresh.rights.adjust || !isDeepStrictEqual(fresh.seats.find((item) => item.machineId === mid), seat)) changed();
            return { operationId: event, revision: s.policy.revision, state: 'effective', seats: [], machines: projectMachines([raw], [seat]) };
        }
        if (action === 'current') {
            if (!s.rights.prepare) throw new PermissionError();
            fields(body, []);
            const raw = await this.call('preflight/current', {
                domainId: domain, eventId: event, policyRev: s.policy.revision, targets: s.seats.map(taskTarget),
            });
            if (!isRecord(raw) || raw.policyRev !== s.policy.revision) changed();
            return { operationId: event, revision: s.policy.revision, state: 'preflight', seats: projectChecks(raw.seats, s.seats), machines: [] };
        }
        if (action !== 'status' && action !== 'pause' && action !== 'cancel' && action !== 'resume' && body.version !== s.version) changed();
        if (action === 'check' || action === 'policy') return this.check(s, actor, body);
        if (action === 'preview') return this.preview(s, actor, body);
        return this.manage(s, actor, body);
    }

    async authorize(type: 'preflight' | 'settings', raw: unknown) {
        if (!isRecord(raw) || !Array.isArray(raw.targets) || !raw.targets.length || raw.targets.length > 1000) invalid();
        const operationId = id(raw.operationId);
        const policyRev = positive(raw.policyRev);
        const domainId = id(raw.domainId);
        const eventId = id(raw.eventId);
        const actor = positive(raw.actorUid);
        const response = { operationId, policyRev, allowed: [] as string[] };
        const op = await this.operations.findOne({ _id: operationId, domainId, eventId, policyRev });
        if (!op || op.phase === 'cancelled' || (op.type === 'baseline' ? type !== 'settings' : op.type !== type)) return response;
        const command = type === 'settings' ? raw.action ?? 'apply' : 'check';
        const stopping = command === 'pause' || command === 'cancel';
        if (!stopping && op.expiresAt.getTime() <= Date.now()) return response;
        let s: Loaded;
        try {
            let scope: VigilSitting | RuntimeLoadScope | undefined;
            if (op.type === 'baseline') {
                scope = op.seats[0]?.sitting ?? changed();
            } else if (stopping) {
                scope = { skipSeats: true };
            } else if (type === 'preflight') {
                scope = {
                    machineIds: Array.from(new Set(raw.targets.map((item) => {
                        if (!isRecord(item)) invalid();
                        return id(item.machineId);
                    }))),
                };
            }
            s = await this.load(domainId, eventId, actor, scope);
        } catch (error) {
            if (error instanceof PermissionError) return response;
            throw error;
        }
        if (s.tid !== op.tid || (!stopping && op.eventRev !== s.eventRev)) return response;
        let parsedProfiles: ReturnType<typeof profileLayers> | null = null;
        if (type === 'preflight') {
            const original = JSON.parse(op.requestJson);
            if (!s.rights.prepare || op.actorUid !== actor || s.policy.revision !== policyRev
                || !isDeepStrictEqual({ ...original, targets: raw.targets }, raw)) return response;
        } else {
            if (raw.tid !== s.tid || !['apply', 'confirm', 'resume', 'pause', 'cancel'].includes(String(command))) return response;
            if (op.type === 'baseline') {
                if (actor !== op.actorUid || op.phase !== 'active' || op.expiresAt.getTime() > s.endsAt
                    || op.requestJson !== JSON.stringify(planRequest(op, s.layers))) return response;
            } else {
                const layer = validateVigilLayer(JSON.parse(op.edit?.definition ?? changed()));
                if (!mayEdit(s, layer.scope)) return response;
                if (command === 'confirm') {
                    if (op.phase !== 'confirming' || actor !== op.actorUid || !this.current(s, op, layer, true)) return response;
                } else if (!stopping) {
                    if (command === 'apply' && actor !== op.actorUid) return response;
                    if (command === 'apply' && op.phase === 'confirming') {
                        if (!this.current(s, op, layer, true) && !this.current(s, op, layer, false)) return response;
                        await this.phase(op, 'rolling');
                    } else if (!['active', 'rolling'].includes(op.phase) || !this.opValid(s, op, layer, false)) {
                        return response;
                    } else {
                        parsedProfiles = profileLayers(s.profiles);
                    }
                }
            }
        }
        const original = new Map(op.seats.map((t) => [t.machineId, t]));
        const current = stopping ? null : new Map(s.seats.map((t) => [t.machineId, t]));
        for (const item of raw.targets) {
            if (!isRecord(item)) invalid();
            const mid = id(item.machineId);
            const saved = original.get(mid);
            const now = current?.get(mid);
            if (!saved || response.allowed.includes(mid)) continue;
            if (type === 'preflight') {
                if (now && isDeepStrictEqual(item, taskTarget(saved)) && isDeepStrictEqual(item, taskTarget(now))) response.allowed.push(mid);
            } else if (isDeepStrictEqual(item, saved.sitting) && (stopping || (now && now.roomId === saved.roomId
                && isDeepStrictEqual(item, now.sitting) && (!parsedProfiles || this.seatEnvValid(s, op, saved, parsedProfiles))))) {
                response.allowed.push(mid);
            }
        }
        return response;
    }

    /** Create a server-owned plan only after the OJ has bound this exact seat to the sitting. */
    async baseline(target: unknown, owner: number, resetTransfer = false) {
        const sitting = parseVigilSitting(target);
        const s = await this.load(sitting.domainId, sitting.eventId, owner, sitting);
        const seat = s.seats.find((v) => isDeepStrictEqual(v.sitting, sitting));
        if (!seat || s.tid !== sitting.tid) changed();
        if (!resetTransfer && !s.layers.some((l) => vigilScopeMatches(l, seat))) return null;
        const op = this.order(s, owner, '入场时加载已保存的客户端参数', 'baseline');
        op.seats = [seat];
        op.policyRev = Math.max(1, ...s.profiles.map((p) => p.revision));
        op.phase = 'active';
        const message = planRequest(op, s.layers);
        op.requestJson = JSON.stringify(message);
        await this.operations.insertOne(op);
        return message;
    }
}
