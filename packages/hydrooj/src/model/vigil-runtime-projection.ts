import { isDeepStrictEqual } from 'node:util';
import {
    isRecord, parseVigilSitting, VIGIL_CHECKS, VIGIL_FIELDS, VIGIL_LIMITS, type VigilMachineResult, type VigilOperation, type VigilSeatResult,
    type VigilSitting, type VigilValues,
} from '@hydrooj/common';

export interface RuntimeSeat {
    machineId: string;
    roomId: string;
    seatId: string;
    bindingRev: number;
    label: string;
    sitting?: VigilSitting;
}

function broken(): never {
    throw new Error('vigil_runtime_response_mismatch');
}

function text(value: unknown): string {
    return typeof value === 'string' && value.length > 0 && value.length <= 512 ? value : broken();
}

function time(value: unknown): string {
    return typeof value === 'string' && new Date(value).toISOString() === value ? value : broken();
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : broken();
}

function names(value: unknown): string[] {
    return Array.isArray(value) && value.length <= 64 ? value.map(text) : broken();
}

function values(value: unknown): VigilValues {
    if (!isRecord(value) || Object.keys(value).some((key) => !Object.hasOwn(VIGIL_LIMITS, key))) broken();
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, count(v)]));
}

function labels(value: unknown, keys: readonly string[]) {
    if (!isRecord(value)) broken();
    return Object.fromEntries(Object.entries(value).map(([k, v]) => keys.includes(k) ? [k, text(v)] : broken()));
}

export function projectChecks(data: unknown, seats: RuntimeSeat[]): VigilSeatResult[] {
    if (!Array.isArray(data) || data.length > seats.length) broken();
    const current = new Map(seats.map((s) => [s.machineId, s]));
    return data.map((r) => {
        if (!isRecord(r) || !isRecord(r.items)) broken();
        const seat = current.get(text(r.machineId));
        if (!seat || r.seatId !== seat.seatId || r.bindingRev !== seat.bindingRev) broken();
        current.delete(seat.machineId);
        const items: VigilSeatResult['items'] = {};
        for (const [key, v] of Object.entries(r.items)) {
            const item = VIGIL_CHECKS.find((k) => k === key);
            if (!item || !isRecord(v) || v.item !== item) broken();
            const state = text(v.state);
            if (!['passed', 'failed', 'expired', 'unknown', 'waiting'].includes(state)) broken();
            items[item] = { state, ...(v.reason != null && { reason: text(v.reason) }), ...(v.validUntil && { validUntil: time(v.validUntil) }) };
        }
        return { machineId: seat.machineId, state: text(r.state), items, ...(r.reason != null && { reason: text(r.reason) }) };
    });
}

export function projectMachines(data: unknown, seats: RuntimeSeat[]): VigilMachineResult[] {
    if (!Array.isArray(data) || data.length !== seats.length) broken();
    const current = new Map(seats.map((s) => [s.machineId, s]));
    return data.map((r) => {
        if (!isRecord(r)) broken();
        const target = parseVigilSitting(r.target);
        if (!isDeepStrictEqual(current.get(target.machineId)?.sitting, target)) broken();
        current.delete(target.machineId);
        const row: VigilMachineResult = {
            machineId: target.machineId, state: text(r.state), batch: r.batch == null ? 0 : count(r.batch),
            requested: values(r.requested), actual: values(r.actual), source: labels(r.source, VIGIL_FIELDS),
            denied: names(r.denied), restart: names(r.restart),
        };
        if (r.reason != null) row.reason = text(r.reason);
        if (r.protected != null) row.protected = names(r.protected);
        if (r.stages != null) row.stages = labels(r.stages, ['capture', 'transfer', 'screen', 'camera']);
        if (r.recovery != null) row.recovery = labels(r.recovery, ['screen', 'camera']);
        if (r.actualRevision != null) row.actualRevision = count(r.actualRevision);
        if (r.desiredRevision != null) row.desiredRevision = count(r.desiredRevision);
        if (isRecord(r.lastVerified)) row.lastVerified = Object.keys(r.lastVerified).filter((k) => ['screen', 'camera'].includes(k));
        if (isRecord(r.bounds)) {
            row.bounds = {};
            for (const field of VIGIL_FIELDS) {
                const pair = r.bounds[field];
                if (pair === undefined) continue;
                if (!Array.isArray(pair) || pair.length !== 2) broken();
                row.bounds[field] = [count(pair[0]), count(pair[1])];
            }
        }
        if (isRecord(r.samples)) {
            row.samples = {};
            for (const [key, v] of Object.entries(r.samples)) {
                if (!isRecord(v) || !['capture', 'transfer'].includes(key)) broken();
                row.samples[key] = { bytes: count(v.bytes), elapsedMs: count(v.elapsedMs), usage: count(v.usage) };
            }
        }
        return row;
    });
}

/** The viewer needs machine state, not the student identity, service envelope or any raw payload. */
export function projectVigilOperation(
    raw: unknown, op: { _id: string; policyRev: number; seats: RuntimeSeat[]; type: 'preflight' | 'settings' | 'baseline' },
): VigilOperation {
    if (!isRecord(raw) || raw.operationId !== op._id || raw.policyRev !== op.policyRev) broken();
    const operationId = op._id;
    const expiresAt = time(raw.expiresAt);
    if (op.type === 'preflight') {
        const seats = projectChecks(raw.seats, op.seats);
        if (seats.length !== op.seats.length || typeof raw.cancelled !== 'boolean') broken();
        return { operationId, expiresAt, state: raw.cancelled ? 'cancelled' : 'preflight', revision: 1, seats, machines: [] };
    }
    return {
        operationId, expiresAt, state: text(raw.state), revision: count(raw.revision), batch: count(raw.batch),
        previewUntil: time(raw.previewUntil), machines: projectMachines(raw.machines, op.seats), seats: [],
        ...(raw.reason != null && { reason: text(raw.reason) }),
    };
}
