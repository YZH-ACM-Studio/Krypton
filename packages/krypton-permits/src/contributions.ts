import { ObjectId, ProblemContributionConflictError } from 'hydrooj';
import type { ProblemContributionDoc, ProblemContributionHistoryEntry, ProblemContributionScope, ProblemContributionStatus } from './types';
import { contributionsColl } from './db';
import { mongoAclRepository } from './repository';

const SCOPES = new Set<ProblemContributionScope>(['data', 'tag']);
const STATUSES = new Set<ProblemContributionStatus>(['pending', 'completed']);

function requireScope(scope: ProblemContributionScope): ProblemContributionScope {
    if (!SCOPES.has(scope)) throw new TypeError(`unknown problem contribution scope: ${scope}`);
    return scope;
}

function requireRequestId(requestId: string): string {
    const value = requestId?.trim();
    if (!value) throw new TypeError('problem contribution requestId is required');
    return value;
}

function requireActor(actor: number, field: string): number {
    if (!Number.isSafeInteger(actor) || actor <= 0) throw new TypeError(`${field} must be a positive integer`);
    return actor;
}

async function assertContributionAdminClaim(
    domainId: string,
    pid: number,
    actor: number,
    operation: 'contribution-assign' | 'contribution-revoke',
    writeClaimRequestId: string,
): Promise<void> {
    const claim = await mongoAclRepository.getProblemWriteClaim(domainId, pid);
    if (
        !claim ||
        claim.requestId !== writeClaimRequestId ||
        claim.actor !== actor ||
        claim.operation !== operation ||
        claim.capability !== 'contributions' ||
        claim.state !== 'active'
    ) {
        throw new Error(`problem contribution mutation requires an active ${operation} claim for ${domainId}/${pid}`);
    }
}

async function assertContributionStatusClaim(
    domainId: string,
    pid: number,
    actor: number,
    uid: number,
    scope: ProblemContributionScope,
    status: ProblemContributionStatus,
    writeClaimRequestId: string,
): Promise<void> {
    if (status === 'completed' && actor !== uid) {
        throw new Error(`problem contribution completion requires actor === uid for ${domainId}/${pid}`);
    }
    const claim = await mongoAclRepository.getProblemWriteClaim(domainId, pid);
    const expectedCapability = status === 'pending' ? 'contributions' : scope;
    if (
        !claim ||
        claim.requestId !== writeClaimRequestId ||
        claim.actor !== actor ||
        claim.operation !== 'contribution-status' ||
        claim.capability !== expectedCapability ||
        claim.state !== 'active'
    ) {
        throw new Error(`problem contribution status mutation requires an active ${expectedCapability} claim for ${domainId}/${pid}`);
    }
}

async function readIdentity(domainId: string, pid: number, uid: number, scope: ProblemContributionScope) {
    return contributionsColl.findOne({ domainId, pid, uid, scope });
}

function isSameActionReplay(current: ProblemContributionDoc, { requestId, action, actor, note }: ProblemContributionHistoryEntry): boolean {
    const matching = current.history.filter((entry) => entry.requestId === requestId);
    if (!matching.length) {
        if (current.lastRequestId === requestId) throw new ProblemContributionConflictError(current.pid);
        return false;
    }
    if (matching.some((entry) => entry.action !== action || entry.actor !== actor || entry.note !== note)) {
        throw new ProblemContributionConflictError(current.pid);
    }
    return true;
}

interface ContributionWrite {
    doc: ProblemContributionDoc;
    applied: boolean;
}

async function mutateExisting(
    current: ProblemContributionDoc,
    update: Record<string, unknown>,
    history: ProblemContributionHistoryEntry,
): Promise<ContributionWrite> {
    if (isSameActionReplay(current, history)) return { doc: current, applied: false };
    const result = await contributionsColl.findOneAndUpdate(
        { _id: current._id, lastRequestId: current.lastRequestId },
        {
            $set: { ...update, lastRequestId: history.requestId },
            $push: { history },
        },
        { returnDocument: 'after' },
    );
    if (result) return { doc: result, applied: true };
    const latest = await contributionsColl.findOne({ _id: current._id });
    if (latest && isSameActionReplay(latest, history)) return { doc: latest, applied: false };
    throw new ProblemContributionConflictError(current.pid);
}

interface Assignment {
    domainId: string;
    pid: number;
    uid: number;
    scope: ProblemContributionScope;
    actor: number;
    note?: string;
    requestId: string;
    writeClaimRequestId: string;
    now?: Date;
}

export async function assignContribution(input: Assignment): Promise<ProblemContributionDoc> {
    return (await assignContributionWithResult(input)).doc;
}

export async function assignContributionWithResult(input: Assignment): Promise<ContributionWrite> {
    const scope = requireScope(input.scope);
    const actor = requireActor(input.actor, 'actor');
    const uid = requireActor(input.uid, 'uid');
    const requestId = requireRequestId(input.requestId);
    await assertContributionAdminClaim(input.domainId, input.pid, actor, 'contribution-assign', input.writeClaimRequestId);
    const now = input.now || new Date();
    const note = (input.note || '').trim();
    const current = await readIdentity(input.domainId, input.pid, uid, scope);
    const history = { action: 'assigned' as const, result: 'success' as const, actor, at: now, requestId, ...(note ? { note } : {}) };
    const assignment = {
        active: true,
        status: 'pending' as const,
        note,
        assignedBy: actor,
        assignedAt: now,
        updatedBy: actor,
        updatedAt: now,
    };
    if (current) return mutateExisting(current, assignment, history);
    const created: ProblemContributionDoc = {
        _id: new ObjectId(),
        domainId: input.domainId,
        pid: input.pid,
        uid,
        scope,
        ...assignment,
        lastRequestId: requestId,
        history: [history],
    };
    try {
        await contributionsColl.insertOne(created);
        return { doc: created, applied: true };
    } catch (error: any) {
        if (error?.code !== 11000) throw error;
        const raced = await readIdentity(input.domainId, input.pid, uid, scope);
        if (!raced) throw error;
        return mutateExisting(raced, assignment, history);
    }
}

export async function revokeContribution(input: {
    domainId: string;
    pid: number;
    uid: number;
    scope: ProblemContributionScope;
    actor: number;
    requestId: string;
    writeClaimRequestId: string;
    now?: Date;
}): Promise<ProblemContributionDoc> {
    const scope = requireScope(input.scope);
    const actor = requireActor(input.actor, 'actor');
    const uid = requireActor(input.uid, 'uid');
    const requestId = requireRequestId(input.requestId);
    await assertContributionAdminClaim(input.domainId, input.pid, actor, 'contribution-revoke', input.writeClaimRequestId);
    const current = await readIdentity(input.domainId, input.pid, uid, scope);
    if (!current) throw new ProblemContributionConflictError(input.pid);
    const now = input.now || new Date();
    const { doc } = await mutateExisting(
        current,
        { active: false, updatedBy: actor, updatedAt: now },
        { action: 'revoked', result: 'success', actor, at: now, requestId },
    );
    return doc;
}

export async function setContributionStatus(input: {
    domainId: string;
    pid: number;
    uid: number;
    scope: ProblemContributionScope;
    status: ProblemContributionStatus;
    actor: number;
    requestId: string;
    writeClaimRequestId: string;
    now?: Date;
}): Promise<ProblemContributionDoc> {
    const scope = requireScope(input.scope);
    if (!STATUSES.has(input.status)) throw new TypeError(`unknown problem contribution status: ${input.status}`);
    const actor = requireActor(input.actor, 'actor');
    const uid = requireActor(input.uid, 'uid');
    const requestId = requireRequestId(input.requestId);
    await assertContributionStatusClaim(input.domainId, input.pid, actor, uid, scope, input.status, input.writeClaimRequestId);
    const current = await readIdentity(input.domainId, input.pid, uid, scope);
    if (!current || !current.active) throw new ProblemContributionConflictError(input.pid);
    const now = input.now || new Date();
    const completed = input.status === 'completed';
    const { doc } = await mutateExisting(
        current,
        {
            status: input.status,
            updatedBy: actor,
            updatedAt: now,
            ...(completed ? { lastCompletedAt: now, ...(current.firstCompletedAt ? {} : { firstCompletedAt: now }) } : {}),
        },
        { action: completed ? 'completed' : 'reopened', result: 'success', actor, at: now, requestId },
    );
    return doc;
}

export async function listContributionsForProblem(domainId: string, pid: number): Promise<ProblemContributionDoc[]> {
    return contributionsColl.find({ domainId, pid }).sort({ scope: 1, active: -1, status: 1, assignedAt: -1 }).toArray();
}

export async function listContributionsForUser(domainId: string, uid: number): Promise<ProblemContributionDoc[]> {
    if (!uid) return [];
    return contributionsColl.find({ domainId, uid }).sort({ status: 1, assignedAt: -1 }).toArray();
}

export async function listPendingContributionsForProblems(domainId: string, pids: number[]): Promise<ProblemContributionDoc[]> {
    const uniquePids = [...new Set(pids)];
    if (!uniquePids.length) return [];
    if (uniquePids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) {
        throw new TypeError('problem contribution pids must be positive integers');
    }
    return contributionsColl
        .find({ domainId, pid: { $in: uniquePids }, active: true, status: 'pending' })
        .sort({ pid: 1, scope: 1, uid: 1 })
        .toArray();
}

export async function loadActiveContributionPids(
    domainId: string,
    uid: number,
): Promise<{
    dataContributionPids: Set<number>;
    tagContributionPids: Set<number>;
}> {
    if (!uid) return { dataContributionPids: new Set(), tagContributionPids: new Set() };
    const rows = await contributionsColl.find({ domainId, uid, active: true }).project({ pid: 1, scope: 1 }).toArray();
    return {
        dataContributionPids: new Set(rows.filter((row) => row.scope === 'data').map((row) => row.pid)),
        tagContributionPids: new Set(rows.filter((row) => row.scope === 'tag').map((row) => row.pid)),
    };
}

export async function listCompletedDataContributorUids(domainId: string, pid: number): Promise<number[]> {
    const rows = await contributionsColl
        .find({ domainId, pid, scope: 'data', firstCompletedAt: { $exists: true } })
        .project({ uid: 1, firstCompletedAt: 1 })
        .sort({ firstCompletedAt: 1, uid: 1 })
        .toArray();
    return [...new Set(rows.map((row) => row.uid))];
}

export async function clearContributionsForProblem(domainId: string, pid: number): Promise<number> {
    const result = await contributionsColl.deleteMany({ domainId, pid });
    return result.deletedCount;
}
