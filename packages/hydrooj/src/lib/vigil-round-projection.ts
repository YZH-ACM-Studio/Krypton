import type { ObjectId } from 'mongodb';
import type { VigilPersonalDeadlineSyncPayload, syncStudentPersonalDeadlineOnVigil } from '../service/vigil-bridge';

export function participantsFor(uids: readonly number[], teams: readonly { teamId: ObjectId; memberUids: number[] }[] | null) {
    const wanted = new Set(uids);
    const keys = new Map<string, number[]>();
    if (!teams) {
        for (const uid of wanted) keys.set(`u:${uid}`, [uid]);
        return keys;
    }
    const seen = new Set<number>();
    for (const team of teams) {
        const members = team.memberUids.filter((uid) => wanted.has(uid));
        if (!members.length) continue;
        for (const uid of members) {
            if (seen.has(uid)) throw new Error('duplicate_vigil_team_member');
            seen.add(uid);
        }
        keys.set(`t:${team.teamId.toHexString()}`, members);
    }
    return keys;
}

export function memberRounds<T extends { participantKey?: string }>(keys: Map<string, number[]>, rows: T[]) {
    const result = new Map<number, T[]>();
    for (const row of rows) {
        for (const uid of keys.get(row.participantKey ?? '') ?? []) {
            const bucket = result.get(uid);
            if (bucket) bucket.push(row);
            else result.set(uid, [row]);
        }
    }
    return result;
}

interface Identity { domainId: string; contestId: string; ojUserId: number; expectedSessionId: string }
type Projection = Pick<VigilPersonalDeadlineSyncPayload, 'controlVersion' | 'roundNo' | 'paused' | 'effectiveDeadlineAt'
    | 'baseDeadlineAt' | 'closeReason' | 'finishRevocation'>;

export async function publishOpenedRound(
    identity: Identity, opened: number, current: Projection, sync: typeof syncStudentPersonalDeadlineOnVigil,
) {
    const { roundNo, controlVersion, paused, effectiveDeadlineAt, baseDeadlineAt, closeReason, finishRevocation } = current;
    if (!identity.expectedSessionId || roundNo !== opened || !effectiveDeadlineAt || closeReason) throw new Error('vigil_open_round_changed');
    const receipt = await sync({
        ...identity, action: 'round_opened', roundNo, controlVersion, paused, effectiveDeadlineAt, baseDeadlineAt, closeReason,
        ...(finishRevocation && { finishRevocation }),
    });
    if (!receipt.synced || receipt.sessionId !== identity.expectedSessionId || receipt.deliveryState !== 'session_updated'
        || receipt.controlVersion !== controlVersion || !receipt.appliedPersonalEndAt
        || Date.parse(receipt.appliedPersonalEndAt) !== Date.parse(effectiveDeadlineAt)) throw new Error('vigil_round_unconfirmed');
}
