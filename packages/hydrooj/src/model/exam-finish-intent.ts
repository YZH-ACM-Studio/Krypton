import { isDeepStrictEqual } from 'node:util';
import { MongoServerError, type Collection } from 'mongodb';
import { isRecord, parseVigilFinishResult, type VigilFinishResult } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { revisionOf } from '../lib/exam-recovery-contract';

const logger = new Logger('exam-finish');
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
export interface FinishTarget {
    operationId: string;
    sessionId: string;
    machineId: string;
    domainId: string;
    uid: number;
    tid: string;
    bindingEpoch: number;
}

export type FinishIntent = FinishTarget & { controlVersion: number } & (
    | { action: 'leave' | 'end' | 'member' }
    | {
        action: 'handIn'; roundId: string; roundNo: number; mode: 'regular' | 'supplement';
        paperRev: string; answerRev: string; editRev: string;
    }
);

type FinishRequest = { bindingEpoch: number; sessionTag: string } & (
    | { phase: 'preview'; editRev: string }
    | { phase: 'status'; operationId: string; revision: string }
    | { phase: 'fence'; operationId: string; revision: string; editRev: string }
    | { phase: 'confirm'; operationId: string; revision: string; editRev: string; attempt: 0 | 1 }
);

export interface FinishClosure { closeReason: 'student_hand_in' | 'timeout'; closedAt: string }
export interface FinishFact {
    result: { operationId: string; state: 'accepted'; next: 'exit' | 'overview' | 'supplement' }
        | { operationId: string; state: 'rejected'; reason: string };
    closure?: FinishClosure;
}
export interface FinishSnapshot {
    intent: FinishIntent;
    revision: string;
}
export interface FinishRecord extends FinishSnapshot {
    _id: string;
    version: number;
    status: 'reserved' | 'pending' | 'accepted' | 'rejected';
    createdAt: Date;
    settledAt?: Date;
    fact?: FinishFact;
    synchronized?: boolean;
}
export type MirrorRequest = { intent: FinishIntent } & (
    { phase: 'begin' | 'status' } | ({ phase: 'settle' } & FinishFact)
);
type Disposition = 'unknown' | 'pending' | 'rejected' | 'ended' | 'left' | 'continue' | 'revoked' | 'superseded';
export interface MirrorResponse {
    result: VigilFinishResult;
    disposition: Disposition;
}
export interface FinishHooks {
    preview: () => Promise<FinishSnapshot | null>;
    commit: (expected: FinishSnapshot) => Promise<FinishFact>;
    recover: (intent: FinishIntent) => Promise<FinishFact | null>;
    mirror: (message: MirrorRequest) => Promise<MirrorResponse>;
}

function invalid(): never {
    throw new Error('invalid_finish_operation');
}

function keys(row: Record<string, unknown>, expected: string) {
    if (Object.keys(row).sort().join(' ') !== expected.split(' ').sort().join(' ')) invalid();
}

function id(input: unknown, pattern = identifier) {
    if (typeof input !== 'string' || !pattern.test(input)) invalid();
    return input;
}

function integer(input: unknown, min = 1) {
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min) invalid();
    return input;
}

export function parseFinishRequest(value: unknown): FinishRequest {
    if (!isRecord(value)) invalid();
    const { phase } = value;
    const owner = { bindingEpoch: integer(value.bindingEpoch), sessionTag: id(value.sessionTag, digest) };
    const base = 'bindingEpoch sessionTag phase';
    if (phase === 'preview') {
        keys(value, `${base} editRev`);
        return { ...owner, phase, editRev: id(value.editRev) };
    }
    const request = { ...owner, operationId: id(value.operationId), revision: id(value.revision, digest) };
    const expected = `${base} operationId revision`;
    if (phase === 'status') {
        keys(value, expected);
        return { ...request, phase };
    }
    const editRev = id(value.editRev);
    if (phase === 'fence') {
        keys(value, `${expected} editRev`);
        return { ...request, phase, editRev };
    }
    if (phase !== 'confirm' || (value.attempt !== 0 && value.attempt !== 1)) invalid();
    keys(value, `${expected} editRev attempt`);
    return { ...request, phase, editRev, attempt: value.attempt };
}

export function parseFinishIntent(input: unknown): FinishIntent {
    if (!isRecord(input)) invalid();
    const { action } = input;
    const base = 'operationId sessionId machineId domainId uid tid bindingEpoch controlVersion action';
    const identity = {
        operationId: id(input.operationId), sessionId: id(input.sessionId), machineId: id(input.machineId),
        domainId: id(input.domainId), uid: integer(input.uid), bindingEpoch: integer(input.bindingEpoch),
        tid: input.tid === '' && action === 'leave' ? '' : id(input.tid, /^[a-f0-9]{24}$/),
        controlVersion: integer(input.controlVersion, 0),
    };
    if (action === 'leave' || action === 'end' || action === 'member') {
        keys(input, base);
        return { ...identity, action };
    }
    if (action !== 'handIn' || (input.mode !== 'regular' && input.mode !== 'supplement')) invalid();
    keys(input, `${base} roundId roundNo mode answerRev paperRev editRev`);
    return {
        ...identity, action, mode: input.mode, roundId: id(input.roundId), roundNo: integer(input.roundNo),
        paperRev: id(input.paperRev), answerRev: id(input.answerRev), editRev: id(input.editRev),
    };
}

export function sameIntent(intent: FinishIntent, other: unknown) {
    return isDeepStrictEqual(intent, other);
}

export function parseMirror(raw: unknown, operationId: string): MirrorResponse {
    if (!isRecord(raw)) invalid();
    keys(raw, 'result disposition');
    const result = parseVigilFinishResult(raw.result);
    if (result.operationId !== operationId) invalid();
    const { disposition } = raw;
    if (result.state === 'accepted') {
        if (disposition === 'superseded' || disposition === 'revoked') return { result, disposition };
        if (result.next === 'exit') {
            if (disposition === 'ended' || disposition === 'left') return { result, disposition };
        } else if (disposition === 'continue') return { result, disposition };
    } else if ((disposition === 'unknown' || disposition === 'pending' || disposition === 'rejected')
        && disposition === result.state) return { result, disposition };
    return invalid();
}

export function finishSnapshot(raw: FinishIntent, versions: unknown): FinishSnapshot {
    const intent = parseFinishIntent(raw);
    return { intent, revision: revisionOf([intent, versions]) };
}

export interface FinishStore {
    read(operationId: string): Promise<FinishRecord | null>;
    insert(row: FinishRecord): Promise<boolean>;
    replace(operationId: string, version: number, next: FinishRecord): Promise<boolean>;
}

/** The unique operation key serializes a late first delivery against a retry reservation. */
export function mongoFinishStore(collection: Collection<FinishRecord>): FinishStore {
    return {
        read: (_id) => collection.findOne({ _id }),
        async insert(row) {
            try {
                await collection.insertOne(row);
                return true;
            } catch (error) {
                if (error instanceof MongoServerError && error.code === 11000) return false;
                throw error;
            }
        },
        async replace(_id, version, next) {
            const result = await collection.replaceOne({ _id, version }, next);
            return result.matchedCount === 1;
        },
    };
}

function matches(owner: FinishTarget, row: FinishIntent) {
    return owner.operationId === row.operationId && owner.domainId === row.domainId
        && owner.tid === row.tid && owner.uid === row.uid && owner.bindingEpoch === row.bindingEpoch
        && owner.sessionId === row.sessionId && owner.machineId === row.machineId;
}

function rejected(operationId: string, reason = 'target_changed'): FinishFact {
    return { result: { operationId, state: 'rejected', reason } };
}

function busy(operationId: string): VigilFinishResult {
    return { operationId, state: 'pending' };
}

function record(snapshot: FinishSnapshot, status: 'reserved' | 'pending'): FinishRecord {
    return { ...snapshot, _id: snapshot.intent.operationId, version: 1, createdAt: new Date(), status };
}

function report(operationId: string, stage: string, error: unknown) {
    logger.error('operation=%s stage=%s reason=%s', operationId, stage, error instanceof Error ? error.name : 'unknown');
}

// The OJ process owns the formal participant locks. A running operation holds this
// claim until its durable outcome is written. After restart only the stored proof can settle it.
const running = new Set<string>();

export class FinishJournal {
    constructor(private readonly store: FinishStore) {}

    private async load(target: FinishTarget, revision: string) {
        const row = await this.store.read(target.operationId);
        if (row && (!matches(target, row.intent) || revision !== row.revision)) invalid();
        return row;
    }

    private async change(row: FinishRecord, update: Partial<FinishRecord>) {
        const next = { ...row, ...update, version: row.version + 1 };
        if (!await this.store.replace(row._id, row.version, next)) throw new Error('finish_version_conflict');
        return next;
    }

    private async save(row: FinishRecord, fact: FinishFact) {
        if (fact.result.operationId !== row._id || (fact.result.state === 'accepted'
            && ((row.intent.action === 'handIn') !== !!fact.closure
                || (row.intent.action !== 'handIn' && fact.result.next !== 'exit')))) invalid();
        const next = await this.change(row, {
            fact, status: fact.result.state, settledAt: new Date(), synchronized: row.status === 'reserved',
        });
        logger.info('operation=%s stage=settled action=%s state=%s epoch=%d',
            row._id, row.intent.action, next.status, row.intent.bindingEpoch);
        return next;
    }

    private async resolve(row: FinishRecord, recover: FinishHooks['recover']) {
        if (row.status !== 'pending' || running.has(row._id)) return row;
        running.add(row._id);
        try {
            const current = await this.store.read(row._id);
            if (!current || !sameIntent(row.intent, current.intent)) invalid();
            if (current.status !== 'pending') return current;
            const fact = await recover(current.intent);
            return await this.save(current, fact ?? rejected(row._id, 'interrupted'));
        } finally {
            running.delete(row._id);
        }
    }

    async lookup(intent: FinishIntent, recover: FinishHooks['recover']): Promise<FinishFact | { result: VigilFinishResult }> {
        const row = await this.store.read(intent.operationId);
        if (!row || !sameIntent(row.intent, intent) || row.status === 'reserved') {
            return { result: { operationId: intent.operationId, state: 'unknown' } };
        }
        return (await this.resolve(row, recover)).fact ?? { result: busy(row._id) };
    }

    private async sync(row: FinishRecord, mirror: FinishHooks['mirror']): Promise<VigilFinishResult> {
        const { fact, intent, _id } = row;
        if (!fact) return busy(_id);
        if (row.synchronized) return fact.result;
        try {
            const response = await mirror({ phase: 'settle', intent, ...fact });
            if (!isDeepStrictEqual(response.result, fact.result)) invalid();
            if (response.disposition === 'superseded' || response.disposition === 'revoked') {
                return rejected(_id, 'target_changed').result;
            }
            await this.change(row, { synchronized: true });
            return fact.result;
        } catch (error) {
            report(_id, 'settle', error);
            return fact.result.state === 'rejected' ? fact.result : busy(_id);
        }
    }

    async status(target: FinishTarget, revision: string, hooks: FinishHooks): Promise<VigilFinishResult> {
        const row = await this.load(target, revision);
        if (!row) return { operationId: target.operationId, state: 'unknown' };
        if (row.status === 'reserved') return { operationId: row._id, state: 'notDelivered' };
        if (running.has(row._id)) return busy(row._id);
        return this.sync(await this.resolve(row, hooks.recover), hooks.mirror);
    }

    async fence(target: FinishTarget, revision: string, hooks: FinishHooks): Promise<VigilFinishResult> {
        const { operationId } = target;
        if (running.has(operationId)) return busy(operationId);
        const row = await this.load(target, revision);
        if (!row) {
            const fresh = await hooks.preview();
            if (!fresh || !matches(target, fresh.intent) || revision !== fresh.revision) return rejected(operationId).result;
            await this.store.insert(record(fresh, 'reserved'));
        }
        return this.status(target, revision, hooks);
    }

    async confirm(target: FinishTarget, revision: string, attempt: 0 | 1, hooks: FinishHooks): Promise<VigilFinishResult> {
        const { operationId } = target;
        if (running.has(operationId)) return busy(operationId);
        running.add(operationId);
        let ownsClaim = true;
        try {
            let row = await this.load(target, revision);
            if ((row && (row.status !== 'reserved' || !attempt)) || (!row && attempt)) {
                ownsClaim = false;
                running.delete(operationId);
                return await this.status(target, revision, hooks);
            }
            const fresh = await hooks.preview();
            if (!fresh || fresh.revision !== revision || !matches(target, fresh.intent) || (row && !sameIntent(row.intent, fresh.intent))) {
                const denied = rejected(operationId);
                if (row) await this.save(row, denied);
                return denied.result;
            }
            if (row) row = await this.change(row, { status: 'pending' });
            else {
                row = record(fresh, 'pending');
                if (!await this.store.insert(row)) {
                    ownsClaim = false;
                    running.delete(operationId);
                    return await this.status(target, revision, hooks);
                }
            }
            let fact: FinishFact;
            let began = false;
            try {
                const response = await hooks.mirror({ phase: 'begin', intent: row.intent });
                if (response.disposition !== 'pending' || response.result.operationId !== operationId) invalid();
                began = true;
                fact = await hooks.commit(fresh);
            } catch (error) {
                report(operationId, began ? 'write' : 'begin', error);
                fact = (began && await hooks.recover(row.intent)) || rejected(operationId, began ? 'write_rejected' : 'registration_failed');
            }
            return await this.sync(await this.save(row, fact), hooks.mirror);
        } finally {
            if (ownsClaim) running.delete(operationId);
        }
    }
}
