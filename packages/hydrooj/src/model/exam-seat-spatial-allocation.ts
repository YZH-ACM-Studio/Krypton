import type {
    ExamSeatAssignmentParticipantFact,
    ExamSeatAssignmentRiskEdge,
    ExamSeatAssignmentStrategy,
    ExamSeatAssignmentV2Explanation,
    ExamSeatAssignmentV2Mapping,
    ExamSeatAssignmentV2SeatFact,
    ExamSeatIdentity,
} from './exam-seat-assignment';
import type { ExamSeatPlanClassroomRef } from './exam-seat-plan';

const SHA256_K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_IV = new Int32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const HMAC_W = new Int32Array(64);
const HMAC_STATE = new Int32Array(8);
const HMAC_OUTER_BLOCK = new Uint8Array(64);
HMAC_OUTER_BLOCK[32] = 0x80;
HMAC_OUTER_BLOCK[62] = 0x03; // (64 + 32) * 8 = 768 = 0x0300
let hmacScratch = new Uint8Array(512);
const utf8Encoder = new TextEncoder();

function sha256Compress(state: Int32Array, block: Uint8Array, offset: number): void {
    const w = HMAC_W;
    for (let i = 0; i < 16; i++) {
        const j = offset + i * 4;
        w[i] = (block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3];
    }
    for (let i = 16; i < 64; i++) {
        const x = w[i - 15];
        const y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) | 0;
        h = g;
        g = f;
        f = e;
        e = (d + temp1) | 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) | 0;
    }
    state[0] = (state[0] + a) | 0;
    state[1] = (state[1] + b) | 0;
    state[2] = (state[2] + c) | 0;
    state[3] = (state[3] + d) | 0;
    state[4] = (state[4] + e) | 0;
    state[5] = (state[5] + f) | 0;
    state[6] = (state[6] + g) | 0;
    state[7] = (state[7] + h) | 0;
}

function sha256Finalize(initState: Int32Array, data: Uint8Array, dataLen: number, prefixBytes: number): void {
    const state = HMAC_STATE;
    state.set(initState);
    const fullBlocksEnd = dataLen & ~63;
    for (let off = 0; off < fullBlocksEnd; off += 64) {
        sha256Compress(state, data, off);
    }
    const rem = dataLen - fullBlocksEnd;
    const needed = rem >= 56 ? 128 : 64;
    const padOffset = fullBlocksEnd;
    data[padOffset + rem] = 0x80;
    data.fill(0, padOffset + rem + 1, padOffset + needed - 8);
    const totalBits = (prefixBytes + dataLen) * 8;
    const hi = Math.floor(totalBits / 0x100000000);
    const lo = totalBits >>> 0;
    const lenOff = padOffset + needed - 8;
    data[lenOff] = (hi >>> 24) & 0xff;
    data[lenOff + 1] = (hi >>> 16) & 0xff;
    data[lenOff + 2] = (hi >>> 8) & 0xff;
    data[lenOff + 3] = hi & 0xff;
    data[lenOff + 4] = (lo >>> 24) & 0xff;
    data[lenOff + 5] = (lo >>> 16) & 0xff;
    data[lenOff + 6] = (lo >>> 8) & 0xff;
    data[lenOff + 7] = lo & 0xff;
    sha256Compress(state, data, padOffset);
    if (needed === 128) sha256Compress(state, data, padOffset + 64);
}

interface PrekeyedHmacSha256 {
    innerState: Int32Array;
    outerState: Int32Array;
}

function createPrekeyedHmacSha256(keyBytes: Uint8Array): PrekeyedHmacSha256 {
    const keyBlock = new Uint8Array(64);
    if (keyBytes.length > 64) {
        const scratch = new Uint8Array(keyBytes.length + 128);
        scratch.set(keyBytes);
        sha256Finalize(SHA256_IV, scratch, keyBytes.length, 0);
        for (let i = 0; i < 8; i++) {
            const word = HMAC_STATE[i];
            keyBlock[i * 4] = (word >>> 24) & 0xff;
            keyBlock[i * 4 + 1] = (word >>> 16) & 0xff;
            keyBlock[i * 4 + 2] = (word >>> 8) & 0xff;
            keyBlock[i * 4 + 3] = word & 0xff;
        }
    } else {
        keyBlock.set(keyBytes);
    }
    const pad = new Uint8Array(64);
    for (let i = 0; i < 64; i++) pad[i] = keyBlock[i] ^ 0x36;
    const innerState = new Int32Array(SHA256_IV);
    sha256Compress(innerState, pad, 0);
    for (let i = 0; i < 64; i++) pad[i] = keyBlock[i] ^ 0x5c;
    const outerState = new Int32Array(SHA256_IV);
    sha256Compress(outerState, pad, 0);
    return { innerState, outerState };
}

function ensureScratch(minBytes: number): Uint8Array {
    if (hmacScratch.length < minBytes) {
        let next = hmacScratch.length;
        while (next < minBytes) next *= 2;
        hmacScratch = new Uint8Array(next);
    }
    return hmacScratch;
}

function hmacDigestIntoState(hmac: PrekeyedHmacSha256, data: Uint8Array, dataLen: number): void {
    sha256Finalize(hmac.innerState, data, dataLen, 64);
    for (let i = 0; i < 8; i++) {
        const word = HMAC_STATE[i];
        HMAC_OUTER_BLOCK[i * 4] = (word >>> 24) & 0xff;
        HMAC_OUTER_BLOCK[i * 4 + 1] = (word >>> 16) & 0xff;
        HMAC_OUTER_BLOCK[i * 4 + 2] = (word >>> 8) & 0xff;
        HMAC_OUTER_BLOCK[i * 4 + 3] = word & 0xff;
    }
    HMAC_STATE.set(hmac.outerState);
    sha256Compress(HMAC_STATE, HMAC_OUTER_BLOCK, 0);
}

function stateToHex(): string {
    let hex = '';
    for (let i = 0; i < 8; i++) {
        hex += (HMAC_STATE[i] >>> 0).toString(16).padStart(8, '0');
    }
    return hex;
}

function seededRankHmac(hmac: PrekeyedHmacSha256, stream: string, value: string): string {
    const text = `${stream}\u0000${value}`;
    const maxLen = text.length * 3 + 128;
    const buf = ensureScratch(maxLen);
    const { written } = utf8Encoder.encodeInto(text, buf);
    hmacDigestIntoState(hmac, buf, written);
    return stateToHex();
}

function computeSeatRankWords(hmac: PrekeyedHmacSha256, prefixBytes: Uint8Array, valueBytes: Uint8Array, out: Uint32Array, outOffset: number): void {
    const totalLen = prefixBytes.length + valueBytes.length;
    const buf = ensureScratch(totalLen + 128);
    buf.set(prefixBytes, 0);
    buf.set(valueBytes, prefixBytes.length);
    hmacDigestIntoState(hmac, buf, totalLen);
    for (let i = 0; i < 8; i++) out[outOffset + i] = HMAC_STATE[i] >>> 0;
}

function compareRankWords(words: Uint32Array, leftOffset: number, rightOffset: number): number {
    for (let i = 0; i < 8; i++) {
        const lv = words[leftOffset + i];
        const rv = words[rightOffset + i];
        if (lv !== rv) return lv < rv ? -1 : 1;
    }
    return 0;
}

const RISK_RADIUS = 1.6;
export const EXAM_SEAT_RISK_NEIGHBORS_PER_SEAT = 8;
export const EXAM_SEAT_MAX_RISK_EDGES = 500 * EXAM_SEAT_RISK_NEIGHBORS_PER_SEAT;
const GREEDY_ATTEMPTS = 4;
const CLASSROOM_SET_CANDIDATES = 4;
const CROSS_CLASSROOM_TEAM_DISTANCE = 1_000;

const LEVEL_NONE = 0;
const LEVEL_MEDIUM = 1;
const LEVEL_HIGH = 2;

const REASON_NONE = 0;
const REASON_UNSET = 1;
const REASON_SAME = 2;
const REASON_PERP = 3;
const REASON_BY_CODE: readonly (ExamSeatAssignmentRiskEdge['reason'] | null)[] = [
    null,
    'unset_facing',
    'same_facing',
    'perpendicular_facing',
];

interface RoomPairTable {
    seatCount: number;
    distance: Float64Array;
    level: Uint8Array;
    reason: Uint8Array;
    highDelta: Float64Array;
    medDelta: Float64Array;
    spaceDelta: Float64Array;
}

interface SpatialIndex {
    seatFacts: ExamSeatAssignmentV2SeatFact[];
    seatCount: number;
    seatKeys: string[];
    seatKeyBytes: Uint8Array[];
    seatKeyToIdx: Map<string, number>;
    seatClassroomIdx: Int32Array;
    seatRoomLocalIdx: Int32Array;
    seatEligible: Uint8Array;
    classroomIds: string[];
    classroomIdToIdx: Map<string, number>;
    roomSeats: number[][];
    roomTables: RoomPairTable[];
}

interface ParticipantIndex {
    participants: ExamSeatAssignmentParticipantFact[];
    uidToPIdx: Map<number, number>;
    teamIds: string[];
    teamIdToIdx: Map<string, number>;
    participantTeamIdx: Int32Array;
}

interface PrecomputedUnit {
    key: string;
    teamId: string | null;
    teamIdx: number;
    pIndices: number[];
    unitRank: string;
}

interface BestSeatResult {
    seatIdx: number;
    s0: number;
    s1: number;
    s2: number;
    s3: number;
    s4: number;
}

interface AllocationCandidate {
    assignedSeatByPIdx: Int32Array;
    score: [number, number, number, number, number];
}

export interface SpatialAllocationInput {
    classrooms: ExamSeatPlanClassroomRef[];
    participants: ExamSeatAssignmentParticipantFact[];
    seatFacts: ExamSeatAssignmentV2SeatFact[];
    strategy: ExamSeatAssignmentStrategy;
    seed: string;
    fixedAssignments: ExamSeatAssignmentV2Mapping[];
}

export interface SpatialExplanationInput {
    classrooms: ExamSeatPlanClassroomRef[];
    participants: ExamSeatAssignmentParticipantFact[];
    seatFacts: ExamSeatAssignmentV2SeatFact[];
    assignments: ExamSeatAssignmentV2Mapping[];
}

function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function seatKey(seat: ExamSeatIdentity): string {
    return `${seat.classroomId.toHexString()}\u0000${seat.sourceSeatId}`;
}

function identity(seat: ExamSeatIdentity): ExamSeatIdentity {
    return { classroomId: seat.classroomId, sourceSeatId: seat.sourceSeatId };
}

function rounded(value: number): number {
    return Math.round(value * 1_000_000) / 1_000_000;
}

function median(values: number[]): number {
    if (!values.length) return 1;
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function oppositeFacing(left: ExamSeatAssignmentV2SeatFact['facing'], right: ExamSeatAssignmentV2SeatFact['facing']): boolean {
    return (
        (left === 'left' && right === 'right') ||
        (left === 'right' && right === 'left') ||
        (left === 'up' && right === 'down') ||
        (left === 'down' && right === 'up')
    );
}

function riskReasonCode(
    left: ExamSeatAssignmentV2SeatFact['facing'],
    right: ExamSeatAssignmentV2SeatFact['facing'],
): { level: number; reason: number } {
    if (left === 'unset' || right === 'unset') return { level: LEVEL_HIGH, reason: REASON_UNSET };
    if (oppositeFacing(left, right)) return { level: LEVEL_NONE, reason: REASON_NONE };
    if (left === right) return { level: LEVEL_HIGH, reason: REASON_SAME };
    return { level: LEVEL_MEDIUM, reason: REASON_PERP };
}

function eligible(seat: ExamSeatAssignmentV2SeatFact): boolean {
    return seat.enabled && (seat.layoutStatus === 'active' || seat.layoutStatus === 'empty') && seat.bindingId !== null && seat.endpointId !== null;
}

function buildSpatialIndex(seatFacts: ExamSeatAssignmentV2SeatFact[]): SpatialIndex {
    const seatCount = seatFacts.length;
    const seatKeys: string[] = Array.from({ length: seatCount });
    const seatKeyBytes: Uint8Array[] = Array.from({ length: seatCount });
    const seatKeyToIdx = new Map<string, number>();
    const seatClassroomIdx = new Int32Array(seatCount);
    const seatRoomLocalIdx = new Int32Array(seatCount);
    const seatEligible = new Uint8Array(seatCount);
    const classroomIds: string[] = [];
    const classroomIdToIdx = new Map<string, number>();
    const roomSeats: number[][] = [];

    for (let s = 0; s < seatCount; s++) {
        const seat = seatFacts[s];
        const cid = seat.classroomId.toHexString();
        let c = classroomIdToIdx.get(cid);
        if (c === undefined) {
            c = classroomIds.length;
            classroomIds.push(cid);
            classroomIdToIdx.set(cid, c);
            roomSeats.push([]);
        }
        seatClassroomIdx[s] = c;
        seatRoomLocalIdx[s] = roomSeats[c].length;
        roomSeats[c].push(s);
        const key = `${cid}\u0000${seat.sourceSeatId}`;
        seatKeys[s] = key;
        seatKeyBytes[s] = utf8Encoder.encode(key);
        seatKeyToIdx.set(key, s);
        seatEligible[s] = eligible(seat) ? 1 : 0;
    }

    const roomTables: RoomPairTable[] = Array.from({ length: classroomIds.length });
    for (let c = 0; c < classroomIds.length; c++) {
        const seats = roomSeats[c];
        const m = seats.length;
        const cx = new Float64Array(m);
        const cy = new Float64Array(m);
        const footprints: number[] = [];
        for (let i = 0; i < m; i++) {
            const seat = seatFacts[seats[i]];
            cx[i] = seat.x + (seat.width === null ? 0 : seat.width / 2);
            cy[i] = seat.y + (seat.height === null ? 0 : seat.height / 2);
            if (
                seat.width !== null &&
                seat.height !== null &&
                seat.width > 0 &&
                seat.height > 0 &&
                Number.isFinite(seat.width) &&
                Number.isFinite(seat.height)
            ) {
                footprints.push(Math.hypot(seat.width, seat.height));
            }
        }
        const rawDist = new Float64Array(m * m);
        const nearest: number[] = [];
        for (let i = 0; i < m; i++) {
            let best = Number.POSITIVE_INFINITY;
            const xi = cx[i];
            const yi = cy[i];
            for (let j = 0; j < m; j++) {
                if (i === j) continue;
                const d = j > i ? Math.hypot(xi - cx[j], yi - cy[j]) : rawDist[j * m + i];
                if (j > i) rawDist[i * m + j] = d;
                if (d > 0 && d < best) best = d;
            }
            if (Number.isFinite(best)) nearest.push(best);
        }
        const nearestSpacing = nearest.length ? median(nearest) : null;
        const footprintSpacing = footprints.length ? median(footprints) : null;
        const spacing =
            nearestSpacing !== null && footprintSpacing !== null
                ? Math.min(nearestSpacing, footprintSpacing)
                : nearestSpacing !== null
                  ? nearestSpacing
                  : footprintSpacing !== null
                    ? footprintSpacing
                    : 1;

        const size = m * m;
        const distance = new Float64Array(size);
        const rawLevel = new Uint8Array(size);
        const level = new Uint8Array(size);
        const reason = new Uint8Array(size);
        const highDelta = new Float64Array(size);
        const medDelta = new Float64Array(size);
        const spaceDelta = new Float64Array(size);

        for (let i = 0; i < m; i++) {
            const leftFacing = seatFacts[seats[i]].facing;
            const rowI = i * m;
            for (let j = i + 1; j < m; j++) {
                const idx = rowI + j;
                const sym = j * m + i;
                const d = rounded(rawDist[idx] / spacing);
                distance[idx] = d;
                distance[sym] = d;
                const r = riskReasonCode(leftFacing, seatFacts[seats[j]].facing);
                rawLevel[idx] = r.level;
                rawLevel[sym] = r.level;
                reason[idx] = r.reason;
                reason[sym] = r.reason;
                if (r.reason !== REASON_NONE) {
                    const sd = 1 / (1 + d);
                    spaceDelta[idx] = sd;
                    spaceDelta[sym] = sd;
                }
            }
        }

        const isLocal = new Uint8Array(size);
        if (m > 1) {
            const neighborIndices: number[] = Array.from({ length: m - 1 });
            for (let i = 0; i < m; i++) {
                let pos = 0;
                for (let j = 0; j < m; j++) {
                    if (j !== i) neighborIndices[pos++] = j;
                }
                const rowI = i * m;
                const keyI = seatKeys[seats[i]];
                neighborIndices.sort((a, b) => {
                    const diff = distance[rowI + a] - distance[rowI + b];
                    if (diff !== 0) return diff;
                    const keyA = seatKeys[seats[a]];
                    const keyB = seatKeys[seats[b]];
                    const pairA = keyI < keyA ? `${keyI}\u0001${keyA}` : `${keyA}\u0001${keyI}`;
                    const pairB = keyI < keyB ? `${keyI}\u0001${keyB}` : `${keyB}\u0001${keyI}`;
                    return compareText(pairA, pairB);
                });
                const take = Math.min(EXAM_SEAT_RISK_NEIGHBORS_PER_SEAT, neighborIndices.length);
                for (let k = 0; k < take; k++) {
                    const j = neighborIndices[k];
                    isLocal[rowI + j] = 1;
                    isLocal[j * m + i] = 1;
                }
            }
        }

        for (let i = 0; i < m; i++) {
            const rowI = i * m;
            for (let j = i + 1; j < m; j++) {
                const idx = rowI + j;
                if (distance[idx] <= RISK_RADIUS && isLocal[idx] === 1) {
                    const lv = rawLevel[idx];
                    if (lv !== LEVEL_NONE) {
                        const sym = j * m + i;
                        level[idx] = lv;
                        level[sym] = lv;
                        const att = Math.max(0, RISK_RADIUS - distance[idx] + 0.1);
                        if (lv === LEVEL_HIGH) {
                            highDelta[idx] = att;
                            highDelta[sym] = att;
                        } else {
                            medDelta[idx] = att;
                            medDelta[sym] = att;
                        }
                    }
                }
            }
        }

        roomTables[c] = { seatCount: m, distance, level, reason, highDelta, medDelta, spaceDelta };
    }

    return {
        seatFacts,
        seatCount,
        seatKeys,
        seatKeyBytes,
        seatKeyToIdx,
        seatClassroomIdx,
        seatRoomLocalIdx,
        seatEligible,
        classroomIds,
        classroomIdToIdx,
        roomSeats,
        roomTables,
    };
}

function buildParticipantIndex(participants: ExamSeatAssignmentParticipantFact[]): ParticipantIndex {
    const uidToPIdx = new Map<number, number>();
    const teamIds: string[] = [];
    const teamIdToIdx = new Map<string, number>();
    const participantTeamIdx = new Int32Array(participants.length);
    for (let i = 0; i < participants.length; i++) {
        const participant = participants[i];
        uidToPIdx.set(participant.boundUserId, i);
        if (participant.teamId === null) {
            participantTeamIdx[i] = -1;
        } else {
            let tIdx = teamIdToIdx.get(participant.teamId);
            if (tIdx === undefined) {
                tIdx = teamIds.length;
                teamIds.push(participant.teamId);
                teamIdToIdx.set(participant.teamId, tIdx);
            }
            participantTeamIdx[i] = tIdx;
        }
    }
    return { participants, uidToPIdx, teamIds, teamIdToIdx, participantTeamIdx };
}

function compareScore(left: readonly number[], right: readonly number[]): number {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const difference = (left[index] || 0) - (right[index] || 0);
        if (Math.abs(difference) > 1e-9) return difference < 0 ? -1 : 1;
    }
    return 0;
}

function compareScore5(
    a0: number,
    a1: number,
    a2: number,
    a3: number,
    a4: number,
    b0: number,
    b1: number,
    b2: number,
    b3: number,
    b4: number,
): number {
    let diff = a0 - b0;
    if (Math.abs(diff) > 1e-9) return diff < 0 ? -1 : 1;
    diff = a1 - b1;
    if (Math.abs(diff) > 1e-9) return diff < 0 ? -1 : 1;
    diff = a2 - b2;
    if (Math.abs(diff) > 1e-9) return diff < 0 ? -1 : 1;
    diff = a3 - b3;
    if (Math.abs(diff) > 1e-9) return diff < 0 ? -1 : 1;
    diff = a4 - b4;
    if (Math.abs(diff) > 1e-9) return diff < 0 ? -1 : 1;
    return 0;
}

function selectMinimizedClassroomCandidates(
    input: SpatialAllocationInput,
    index: SpatialIndex,
    allEligibleSeatIndices: number[],
    hmac: PrekeyedHmacSha256,
): Set<number>[] {
    const capacity = new Map<number, number>();
    for (let i = 0; i < allEligibleSeatIndices.length; i++) {
        const c = index.seatClassroomIdx[allEligibleSeatIndices[i]];
        capacity.set(c, (capacity.get(c) || 0) + 1);
    }
    const fixedClassrooms = new Set<number>();
    for (const mapping of input.fixedAssignments) {
        const cid = mapping.seat.classroomId.toHexString();
        const c = index.classroomIdToIdx.get(cid);
        if (c !== undefined) fixedClassrooms.add(c);
    }
    const selected = new Set<number>(fixedClassrooms);
    let total = 0;
    for (const c of selected) total += capacity.get(c) || 0;

    const remainingRanked = [...capacity.keys()]
        .filter((c) => !selected.has(c))
        .map((c) => ({
            c,
            cid: index.classroomIds[c],
            cap: capacity.get(c) || 0,
            rank: seededRankHmac(hmac, 'classroom', index.classroomIds[c]),
        }))
        .sort((left, right) => right.cap - left.cap || compareText(left.rank, right.rank) || compareText(left.cid, right.cid));

    for (const item of remainingRanked) {
        if (total >= input.participants.length) break;
        selected.add(item.c);
        total += item.cap;
    }

    const capacityOf = (classrooms: Set<number>) => {
        let count = 0;
        for (const c of classrooms) count += capacity.get(c) || 0;
        return count;
    };
    const selectionKey = (classrooms: Set<number>) =>
        [...classrooms]
            .map((c) => index.classroomIds[c])
            .sort(compareText)
            .join('\u0000');

    const altRanks = new Map<number, string>();
    for (const c of capacity.keys()) {
        altRanks.set(c, seededRankHmac(hmac, 'classroom-alternative', index.classroomIds[c]));
    }

    const candidates = [selected];
    const seen = new Set([selectionKey(selected)]);
    for (let candidateIndex = 0; candidateIndex < candidates.length && candidates.length < CLASSROOM_SET_CANDIDATES; candidateIndex++) {
        const current = candidates[candidateIndex];
        const replaceable = [...current]
            .filter((c) => !fixedClassrooms.has(c))
            .sort((left, right) => compareText(index.classroomIds[left], index.classroomIds[right]));
        const alternatives = [...capacity.keys()]
            .filter((c) => !current.has(c))
            .sort(
                (left, right) =>
                    compareText(altRanks.get(left)!, altRanks.get(right)!) ||
                    compareText(index.classroomIds[left], index.classroomIds[right]),
            );
        for (const removed of replaceable) {
            for (const added of alternatives) {
                const alternative = new Set(current);
                alternative.delete(removed);
                alternative.add(added);
                if (capacityOf(alternative) < input.participants.length) continue;
                const key = selectionKey(alternative);
                if (seen.has(key)) continue;
                seen.add(key);
                candidates.push(alternative);
                if (candidates.length >= CLASSROOM_SET_CANDIDATES) break;
            }
            if (candidates.length >= CLASSROOM_SET_CANDIDATES) break;
        }
    }
    return candidates;
}

function precomputeAttemptUnits(
    pIndex: ParticipantIndex,
    hmac: PrekeyedHmacSha256,
    attempt: number,
): PrecomputedUnit[] {
    const units = new Map<string, { teamId: string | null; teamIdx: number; pIndices: number[] }>();
    for (let pIdx = 0; pIdx < pIndex.participants.length; pIdx++) {
        const participant = pIndex.participants[pIdx];
        const key = participant.teamId === null ? `solo:${participant.boundUserId}` : `team:${participant.teamId}`;
        let unit = units.get(key);
        if (!unit) {
            unit = { teamId: participant.teamId, teamIdx: pIndex.participantTeamIdx[pIdx], pIndices: [] };
            units.set(key, unit);
        }
        unit.pIndices.push(pIdx);
    }
    const memberStream = `member:${attempt}`;
    const unitStream = `unit:${attempt}`;
    const result: PrecomputedUnit[] = [];
    for (const [key, unit] of units.entries()) {
        let sortedPIndices: number[];
        if (unit.pIndices.length <= 1) {
            sortedPIndices = unit.pIndices;
        } else {
            const ranked = unit.pIndices.map((pIdx) => {
                const p = pIndex.participants[pIdx];
                return {
                    pIdx,
                    captain: p.teamRole === 'captain' ? 1 : 0,
                    uid: p.boundUserId,
                    rank: seededRankHmac(hmac, memberStream, String(p.boundUserId)),
                };
            });
            ranked.sort((left, right) => right.captain - left.captain || compareText(left.rank, right.rank) || left.uid - right.uid);
            sortedPIndices = ranked.map((item) => item.pIdx);
        }
        result.push({
            key,
            teamId: unit.teamId,
            teamIdx: unit.teamIdx,
            pIndices: sortedPIndices,
            unitRank: seededRankHmac(hmac, unitStream, key),
        });
    }
    return result;
}

function sortAttemptUnits(baseUnits: PrecomputedUnit[], plannedTeamRooms: Map<number, number>): PrecomputedUnit[] {
    return [...baseUnits].sort(
        (left, right) =>
            Number(right.teamIdx !== -1 && plannedTeamRooms.has(right.teamIdx)) -
                Number(left.teamIdx !== -1 && plannedTeamRooms.has(left.teamIdx)) ||
            right.pIndices.length - left.pIndices.length ||
            compareText(left.unitRank, right.unitRank) ||
            compareText(left.key, right.key),
    );
}

interface TeamPackPrecomputed {
    threePersonTeams: Array<{ teamId: string; teamIdx: number }>;
    twoPersonTeams: Array<{ teamId: string; teamIdx: number }>;
    roomRanks: Map<number, string>;
    partialFixedTeamsByRoom: Array<{ classroomIdx: number; cid: string; candidates: Array<{ teamId: string; teamIdx: number; required: number }> }>;
    alreadyFullFixedTeams: Array<{ teamIdx: number; classroomIdx: number }>;
    fixedCountByRoom: Map<number, number>;
}

function prepareTeamPackFacts(
    input: SpatialAllocationInput,
    index: SpatialIndex,
    pIndex: ParticipantIndex,
    hmac: PrekeyedHmacSha256,
): TeamPackPrecomputed {
    const fixedByUid = new Map<number, number>();
    const fixedCountByRoom = new Map<number, number>();
    for (const mapping of input.fixedAssignments) {
        const cid = mapping.seat.classroomId.toHexString();
        const c = index.classroomIdToIdx.get(cid);
        if (c !== undefined) {
            fixedByUid.set(mapping.boundUserId, c);
            fixedCountByRoom.set(c, (fixedCountByRoom.get(c) || 0) + 1);
        }
    }

    const teams = new Map<string, { teamIdx: number; members: ExamSeatAssignmentParticipantFact[] }>();
    for (let i = 0; i < pIndex.participants.length; i++) {
        const participant = pIndex.participants[i];
        if (participant.teamId === null) continue;
        let entry = teams.get(participant.teamId);
        if (!entry) {
            entry = { teamIdx: pIndex.participantTeamIdx[i], members: [] };
            teams.set(participant.teamId, entry);
        }
        entry.members.push(participant);
    }

    const alreadyFullFixedTeams: Array<{ teamIdx: number; classroomIdx: number }> = [];
    const flexibleTeams: Array<{ teamId: string; teamIdx: number; size: 2 | 3 }> = [];
    const partialFixedMap = new Map<number, Array<{ teamId: string; teamIdx: number; required: number }>>();

    for (const [teamId, { teamIdx, members }] of [...teams.entries()].sort(([left], [right]) => compareText(left, right))) {
        const fixedRooms = new Set<number>();
        for (const member of members) {
            const room = fixedByUid.get(member.boundUserId);
            if (room !== undefined) fixedRooms.add(room);
        }
        if (fixedRooms.size > 1) continue;
        if (fixedRooms.size === 1) {
            const classroomIdx = [...fixedRooms][0];
            let required = 0;
            for (const member of members) {
                if (!fixedByUid.has(member.boundUserId)) required++;
            }
            if (!required) {
                alreadyFullFixedTeams.push({ teamIdx, classroomIdx });
            } else {
                const rows = partialFixedMap.get(classroomIdx) || [];
                rows.push({ teamId, teamIdx, required });
                partialFixedMap.set(classroomIdx, rows);
            }
            continue;
        }
        if (members.length >= 2) flexibleTeams.push({ teamId, teamIdx, size: members.length as 2 | 3 });
    }

    const partialFixedTeamsByRoom = [...partialFixedMap.entries()]
        .map(([classroomIdx, candidates]) => {
            const cid = index.classroomIds[classroomIdx];
            const ranked = candidates
                .map((candidate) => ({
                    ...candidate,
                    rank: seededRankHmac(hmac, `partial-team-pack:${cid}`, candidate.teamId),
                }))
                .sort(
                    (left, right) =>
                        left.required - right.required ||
                        compareText(left.rank, right.rank) ||
                        compareText(left.teamId, right.teamId),
                )
                .map(({ teamId, teamIdx, required }) => ({ teamId, teamIdx, required }));
            return { classroomIdx, cid, candidates: ranked };
        })
        .sort((left, right) => compareText(left.cid, right.cid));

    const threePersonTeams = flexibleTeams
        .filter((team) => team.size === 3)
        .map((team) => ({ ...team, rank: seededRankHmac(hmac, 'team-pack-3', team.teamId) }))
        .sort((left, right) => compareText(left.rank, right.rank) || compareText(left.teamId, right.teamId))
        .map(({ teamId, teamIdx }) => ({ teamId, teamIdx }));

    const twoPersonTeams = flexibleTeams
        .filter((team) => team.size === 2)
        .map((team) => ({ ...team, rank: seededRankHmac(hmac, 'team-pack-2', team.teamId) }))
        .sort((left, right) => compareText(left.rank, right.rank) || compareText(left.teamId, right.teamId))
        .map(({ teamId, teamIdx }) => ({ teamId, teamIdx }));

    const roomRanks = new Map<number, string>();
    for (let c = 0; c < index.classroomIds.length; c++) {
        roomRanks.set(c, seededRankHmac(hmac, 'team-pack-room', index.classroomIds[c]));
    }

    return {
        threePersonTeams,
        twoPersonTeams,
        roomRanks,
        partialFixedTeamsByRoom,
        alreadyFullFixedTeams,
        fixedCountByRoom,
    };
}

function planWholeTeamRooms(
    index: SpatialIndex,
    eligibleRoomSeats: Map<number, Int32Array>,
    precomputed: TeamPackPrecomputed,
): Map<number, number> {
    const residualCapacity = new Map<number, number>();
    for (const [c, seats] of eligibleRoomSeats.entries()) {
        residualCapacity.set(c, seats.length);
    }
    for (const [c, fixedCount] of precomputed.fixedCountByRoom.entries()) {
        residualCapacity.set(c, (residualCapacity.get(c) || 0) - fixedCount);
    }

    const roomByTeam = new Map<number, number>();
    for (const { teamIdx, classroomIdx } of precomputed.alreadyFullFixedTeams) {
        roomByTeam.set(teamIdx, classroomIdx);
    }
    for (const { classroomIdx, candidates } of precomputed.partialFixedTeamsByRoom) {
        let capacity = Math.max(0, residualCapacity.get(classroomIdx) || 0);
        for (const candidate of candidates) {
            if (candidate.required > capacity) continue;
            roomByTeam.set(candidate.teamIdx, classroomIdx);
            capacity -= candidate.required;
        }
        residualCapacity.set(classroomIdx, capacity);
    }

    const { threePersonTeams, twoPersonTeams, roomRanks } = precomputed;
    const rooms = [...residualCapacity.entries()]
        .filter(([, capacity]) => capacity > 0)
        .sort(
            ([left], [right]) =>
                compareText(roomRanks.get(left)!, roomRanks.get(right)!) ||
                compareText(index.classroomIds[left], index.classroomIds[right]),
        );

    interface PackingStep {
        previousThree: number;
        threeInRoom: number;
        twoCapacity: number;
    }
    const layers: Array<Map<number, PackingStep>> = [new Map([[0, { previousThree: 0, threeInRoom: 0, twoCapacity: 0 }]])];
    for (const [, capacity] of rooms) {
        const previous = layers[layers.length - 1];
        const next = new Map<number, PackingStep>();
        for (const [usedThree, state] of previous) {
            const remainingThree = threePersonTeams.length - usedThree;
            const maxThree = Math.min(Math.floor(capacity / 3), remainingThree);
            for (let threeInRoom = 0; threeInRoom <= maxThree; threeInRoom++) {
                const totalThree = usedThree + threeInRoom;
                const twoCapacity = Math.min(
                    twoPersonTeams.length,
                    state.twoCapacity + Math.floor((capacity - threeInRoom * 3) / 2),
                );
                const current = next.get(totalThree);
                if (!current || twoCapacity > current.twoCapacity) {
                    next.set(totalThree, { previousThree: usedThree, threeInRoom, twoCapacity });
                }
            }
        }
        layers.push(next);
    }

    let selectedThree = 0;
    let selectedTwo = 0;
    for (const [usedThree, state] of layers[layers.length - 1]) {
        const usedTwo = Math.min(state.twoCapacity, twoPersonTeams.length);
        const selectedTeamCount = selectedThree + selectedTwo;
        const candidateTeamCount = usedThree + usedTwo;
        const selectedMemberCount = selectedThree * 3 + selectedTwo * 2;
        const candidateMemberCount = usedThree * 3 + usedTwo * 2;
        if (candidateTeamCount > selectedTeamCount || (candidateTeamCount === selectedTeamCount && candidateMemberCount > selectedMemberCount)) {
            selectedThree = usedThree;
            selectedTwo = usedTwo;
        }
    }

    const threeCounts = new Int32Array(rooms.length);
    let usedThree = selectedThree;
    for (let roomIndex = rooms.length - 1; roomIndex >= 0; roomIndex--) {
        const step = layers[roomIndex + 1].get(usedThree)!;
        threeCounts[roomIndex] = step.threeInRoom;
        usedThree = step.previousThree;
    }
    let threeIndex = 0;
    let twoIndex = 0;
    for (let roomIndex = 0; roomIndex < rooms.length; roomIndex++) {
        const [classroomIdx, capacity] = rooms[roomIndex];
        for (let count = 0; count < threeCounts[roomIndex]; count++) {
            roomByTeam.set(threePersonTeams[threeIndex++].teamIdx, classroomIdx);
        }
        const availableForTwo = Math.floor((capacity - threeCounts[roomIndex] * 3) / 2);
        for (let count = 0; count < availableForTwo && twoIndex < selectedTwo; count++) {
            roomByTeam.set(twoPersonTeams[twoIndex++].teamIdx, classroomIdx);
        }
    }
    return roomByTeam;
}

const EMPTY_TEAMMATES: readonly number[] = [];

interface SeatRankWordCache {
    offsets: Map<number, number>;
    words: Uint32Array;
    nextOffset: number;
}

function createSeatRankWordCache(): SeatRankWordCache {
    return { offsets: new Map(), words: new Uint32Array(4096), nextOffset: 0 };
}

function getOrComputeSeatRankOffset(
    cache: SeatRankWordCache,
    cacheKey: number,
    hmac: PrekeyedHmacSha256,
    prefixBytes: Uint8Array,
    seatKeyBytes: Uint8Array,
): number {
    const existing = cache.offsets.get(cacheKey);
    if (existing !== undefined) return existing;
    const offset = cache.nextOffset;
    if (offset + 8 > cache.words.length) {
        const grown = new Uint32Array(cache.words.length * 2);
        grown.set(cache.words);
        cache.words = grown;
    }
    computeSeatRankWords(hmac, prefixBytes, seatKeyBytes, cache.words, offset);
    cache.offsets.set(cacheKey, offset);
    cache.nextOffset = offset + 8;
    return offset;
}

function bestSeatDense(
    candidateSeats: Int32Array,
    occupied: Uint8Array,
    index: SpatialIndex,
    pIdx: number,
    participantUid: number,
    teammates: readonly number[],
    aggHigh: Float64Array,
    aggMed: Float64Array,
    aggSpace: Float64Array,
    hmac: PrekeyedHmacSha256,
    attempt: number,
    seatRankCache: SeatRankWordCache,
): BestSeatResult {
    let bestSeatIdx = -1;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let bestRankOffset = -1;
    let prefixBytes: Uint8Array | null = null;
    const { seatClassroomIdx, seatRoomLocalIdx, roomTables, seatKeys, seatKeyBytes, seatCount } = index;
    const cacheBase = pIdx * seatCount;
    const rankOffsetOfSeat = (seatIdx: number): number => {
        if (prefixBytes === null) prefixBytes = utf8Encoder.encode(`seat:${attempt}:${participantUid}\u0000`);
        return getOrComputeSeatRankOffset(seatRankCache, cacheBase + seatIdx, hmac, prefixBytes, seatKeyBytes[seatIdx]);
    };
    const mateCount = teammates.length;

    for (let i = 0; i < candidateSeats.length; i++) {
        const seatIdx = candidateSeats[i];
        if (occupied[seatIdx]) continue;
        let splitTeam = 0;
        let teamDistance = 0;
        let highRisk = aggHigh[seatIdx];
        let mediumRisk = aggMed[seatIdx];
        let spacingPenalty = aggSpace[seatIdx];
        if (mateCount > 0) {
            const candRoom = seatClassroomIdx[seatIdx];
            const candLocal = seatRoomLocalIdx[seatIdx];
            const table = roomTables[candRoom];
            const rowOff = candLocal * table.seatCount;
            for (let m = 0; m < mateCount; m++) {
                const mateSeat = teammates[m];
                if (seatClassroomIdx[mateSeat] !== candRoom) {
                    splitTeam = 1;
                    teamDistance += CROSS_CLASSROOM_TEAM_DISTANCE;
                    continue;
                }
                const cell = rowOff + seatRoomLocalIdx[mateSeat];
                teamDistance += table.distance[cell];
                highRisk -= table.highDelta[cell];
                mediumRisk -= table.medDelta[cell];
                spacingPenalty -= table.spaceDelta[cell];
            }
        }
        const s0 = splitTeam;
        const s1 = teamDistance;
        const s2 = rounded(highRisk);
        const s3 = rounded(mediumRisk);
        const s4 = rounded(spacingPenalty);

        if (bestSeatIdx === -1) {
            bestSeatIdx = seatIdx;
            b0 = s0;
            b1 = s1;
            b2 = s2;
            b3 = s3;
            b4 = s4;
            bestRankOffset = -1;
            continue;
        }
        const cmp = compareScore5(s0, s1, s2, s3, s4, b0, b1, b2, b3, b4);
        if (cmp < 0) {
            bestSeatIdx = seatIdx;
            b0 = s0;
            b1 = s1;
            b2 = s2;
            b3 = s3;
            b4 = s4;
            bestRankOffset = -1;
            continue;
        }
        if (cmp === 0) {
            const candidateOffset = rankOffsetOfSeat(seatIdx);
            const currentBestOffset = bestRankOffset === -1 ? rankOffsetOfSeat(bestSeatIdx) : bestRankOffset;
            const rankCmp = compareRankWords(seatRankCache.words, candidateOffset, currentBestOffset);
            if (rankCmp < 0 || (rankCmp === 0 && compareText(seatKeys[seatIdx], seatKeys[bestSeatIdx]) < 0)) {
                bestSeatIdx = seatIdx;
                b0 = s0;
                b1 = s1;
                b2 = s2;
                b3 = s3;
                b4 = s4;
                bestRankOffset = candidateOffset;
            } else {
                bestRankOffset = currentBestOffset;
            }
        }
    }
    if (bestSeatIdx === -1) throw new Error('spatial allocation exhausted its eligible seat pool');
    return { seatIdx: bestSeatIdx, s0: b0, s1: b1, s2: b2, s3: b3, s4: b4 };
}

function chooseTeamClassroomDense(
    unit: PrecomputedUnit,
    pIndex: ParticipantIndex,
    index: SpatialIndex,
    selectedRoomOrder: number[],
    eligibleRoomSeats: Map<number, Int32Array>,
    roomRemainingCount: Int32Array,
    occupied: Uint8Array,
    assignedSeatByPIdx: Int32Array,
    assignedTeamSeats: number[][],
    aggHigh: Float64Array,
    aggMed: Float64Array,
    aggSpace: Float64Array,
    hmac: PrekeyedHmacSha256,
    attempt: number,
    seatRankCache: SeatRankWordCache,
    teamRoomRankCache: Map<number, string>,
): number {
    if (unit.teamIdx === -1 || unit.teamId === null) return -1;
    let firstFixedRoom = -1;
    let multipleFixedRooms = false;
    let firstUnassignedPIdx = -1;
    let unassignedCount = 0;
    for (let i = 0; i < unit.pIndices.length; i++) {
        const pIdx = unit.pIndices[i];
        const seatIdx = assignedSeatByPIdx[pIdx];
        if (seatIdx !== -1) {
            const c = index.seatClassroomIdx[seatIdx];
            if (firstFixedRoom === -1) firstFixedRoom = c;
            else if (firstFixedRoom !== c) multipleFixedRooms = true;
        } else {
            if (firstUnassignedPIdx === -1) firstUnassignedPIdx = pIdx;
            unassignedCount++;
        }
    }
    if (!unassignedCount) return -1;
    if (multipleFixedRooms) return -1;
    if (firstFixedRoom !== -1) {
        return roomRemainingCount[firstFixedRoom] >= unassignedCount ? firstFixedRoom : -1;
    }

    const leadUid = pIndex.participants[firstUnassignedPIdx].boundUserId;
    const teammates = assignedTeamSeats[unit.teamIdx];
    const roomStream = `team-room:${attempt}:${unit.teamId}`;
    const roomCacheBase = unit.teamIdx * index.classroomIds.length;
    const rankOfRoom = (roomIdx: number): string => {
        const cacheKey = roomCacheBase + roomIdx;
        let value = teamRoomRankCache.get(cacheKey);
        if (value === undefined) {
            value = seededRankHmac(hmac, roomStream, index.classroomIds[roomIdx]);
            teamRoomRankCache.set(cacheKey, value);
        }
        return value;
    };
    let bestRoom = -1;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let bestRank: string | null = null;

    for (let i = 0; i < selectedRoomOrder.length; i++) {
        const c = selectedRoomOrder[i];
        if (roomRemainingCount[c] < unassignedCount) continue;
        const roomSeatArray = eligibleRoomSeats.get(c)!;
        const res = bestSeatDense(
            roomSeatArray,
            occupied,
            index,
            firstUnassignedPIdx,
            leadUid,
            teammates,
            aggHigh,
            aggMed,
            aggSpace,
            hmac,
            attempt,
            seatRankCache,
        );
        if (bestRoom === -1) {
            bestRoom = c;
            b0 = res.s0;
            b1 = res.s1;
            b2 = res.s2;
            b3 = res.s3;
            b4 = res.s4;
            bestRank = null;
            continue;
        }
        const cmp = compareScore5(res.s0, res.s1, res.s2, res.s3, res.s4, b0, b1, b2, b3, b4);
        if (cmp < 0) {
            bestRoom = c;
            b0 = res.s0;
            b1 = res.s1;
            b2 = res.s2;
            b3 = res.s3;
            b4 = res.s4;
            bestRank = null;
            continue;
        }
        if (cmp === 0) {
            const cid = index.classroomIds[c];
            const bestCid = index.classroomIds[bestRoom];
            const candidateRank = rankOfRoom(c);
            const currentBestRank = bestRank ?? rankOfRoom(bestRoom);
            if (
                compareText(candidateRank, currentBestRank) < 0 ||
                (candidateRank === currentBestRank && compareText(cid, bestCid) < 0)
            ) {
                bestRoom = c;
                b0 = res.s0;
                b1 = res.s1;
                b2 = res.s2;
                b3 = res.s3;
                b4 = res.s4;
                bestRank = candidateRank;
            } else {
                bestRank = currentBestRank;
            }
        }
    }
    return bestRoom;
}

function allocationScoreDense(
    index: SpatialIndex,
    pIndex: ParticipantIndex,
    assignedSeatByPIdx: Int32Array,
    assignedTeamSeats: number[][],
): [number, number, number, number, number] {
    const { seatClassroomIdx, seatRoomLocalIdx, roomTables } = index;
    const { participantTeamIdx, participants } = pIndex;
    const numRooms = index.classroomIds.length;

    let splitTeamCount = 0;
    let teamDistance = 0;
    for (let t = 0; t < assignedTeamSeats.length; t++) {
        const seats = assignedTeamSeats[t];
        const len = seats.length;
        if (len <= 1) continue;
        const firstRoom = seatClassroomIdx[seats[0]];
        let split = false;
        for (let a = 0; a < len; a++) {
            const seatA = seats[a];
            const roomA = seatClassroomIdx[seatA];
            if (roomA !== firstRoom) split = true;
            for (let b = a + 1; b < len; b++) {
                const seatB = seats[b];
                const roomB = seatClassroomIdx[seatB];
                if (roomA !== roomB) {
                    teamDistance += CROSS_CLASSROOM_TEAM_DISTANCE;
                } else {
                    const table = roomTables[roomA];
                    teamDistance += table.distance[seatRoomLocalIdx[seatA] * table.seatCount + seatRoomLocalIdx[seatB]];
                }
            }
        }
        if (split) splitTeamCount++;
    }

    const roomAssigned: number[][] = Array.from({ length: numRooms }, () => []);
    for (let pIdx = 0; pIdx < participants.length; pIdx++) {
        const seatIdx = assignedSeatByPIdx[pIdx];
        roomAssigned[seatClassroomIdx[seatIdx]].push(pIdx);
    }

    let highRisk = 0;
    let mediumRisk = 0;
    let spacingPenalty = 0;
    for (let c = 0; c < numRooms; c++) {
        const list = roomAssigned[c];
        const len = list.length;
        if (len <= 1) continue;
        const table = roomTables[c];
        const m = table.seatCount;
        const highRow = table.highDelta;
        const medRow = table.medDelta;
        const spaceRow = table.spaceDelta;
        for (let i = 0; i < len; i++) {
            const pA = list[i];
            const tA = participantTeamIdx[pA];
            const rowOff = seatRoomLocalIdx[assignedSeatByPIdx[pA]] * m;
            for (let j = i + 1; j < len; j++) {
                const pB = list[j];
                if (tA !== -1 && tA === participantTeamIdx[pB]) continue;
                const cell = rowOff + seatRoomLocalIdx[assignedSeatByPIdx[pB]];
                highRisk += highRow[cell];
                mediumRisk += medRow[cell];
                spacingPenalty += spaceRow[cell];
            }
        }
    }

    return [splitTeamCount, rounded(teamDistance), rounded(highRisk), rounded(mediumRisk), rounded(spacingPenalty)];
}

function explanationForDense(
    classrooms: ExamSeatPlanClassroomRef[],
    index: SpatialIndex,
    pIndex: ParticipantIndex,
    assignedSeatByPIdx: Int32Array,
): ExamSeatAssignmentV2Explanation {
    const { seatFacts, seatKeys, seatClassroomIdx, seatRoomLocalIdx, seatEligible, roomTables, classroomIds, classroomIdToIdx } = index;
    const { participants, participantTeamIdx, teamIds } = pIndex;
    const numRooms = classroomIds.length;

    const assignedMask = new Uint8Array(index.seatCount);
    const roomAssignedCount = new Int32Array(numRooms);
    const roomEligibleCount = new Int32Array(numRooms);
    const roomAssigned: number[][] = Array.from({ length: numRooms }, () => []);
    const teamFirstRoom = new Int32Array(teamIds.length).fill(-1);
    const teamSplit = new Uint8Array(teamIds.length);

    for (let s = 0; s < index.seatCount; s++) {
        if (seatEligible[s]) roomEligibleCount[seatClassroomIdx[s]]++;
    }

    for (let pIdx = 0; pIdx < participants.length; pIdx++) {
        const seatIdx = assignedSeatByPIdx[pIdx];
        if (seatIdx === -1) continue;
        assignedMask[seatIdx] = 1;
        const c = seatClassroomIdx[seatIdx];
        roomAssignedCount[c]++;
        roomAssigned[c].push(pIdx);
        const tIdx = participantTeamIdx[pIdx];
        if (tIdx !== -1) {
            if (teamFirstRoom[tIdx] === -1) teamFirstRoom[tIdx] = c;
            else if (teamFirstRoom[tIdx] !== c) teamSplit[tIdx] = 1;
        }
    }

    const highRiskKeyed: Array<{ sortKey: string; edge: ExamSeatAssignmentRiskEdge }> = [];
    const mediumRiskKeyed: Array<{ sortKey: string; edge: ExamSeatAssignmentRiskEdge }> = [];

    for (let c = 0; c < numRooms; c++) {
        const list = roomAssigned[c];
        const len = list.length;
        if (len <= 1) continue;
        const table = roomTables[c];
        const m = table.seatCount;
        for (let i = 0; i < len; i++) {
            const pA = list[i];
            const tA = participantTeamIdx[pA];
            const seatA = assignedSeatByPIdx[pA];
            const rowOff = seatRoomLocalIdx[seatA] * m;
            for (let j = i + 1; j < len; j++) {
                const pB = list[j];
                if (tA !== -1 && tA === participantTeamIdx[pB]) continue;
                const seatB = assignedSeatByPIdx[pB];
                const cell = rowOff + seatRoomLocalIdx[seatB];
                const lv = table.level[cell];
                const rc = table.reason[cell];
                if (lv === LEVEL_NONE || rc === REASON_NONE) continue;
                const reason = REASON_BY_CODE[rc]!;
                const keyA = seatKeys[seatA];
                const keyB = seatKeys[seatB];
                const leftIdx = compareText(keyA, keyB) <= 0 ? seatA : seatB;
                const rightIdx = leftIdx === seatA ? seatB : seatA;
                const sortKey = `${seatKeys[leftIdx]}\u0001${seatKeys[rightIdx]}\u0001${reason}`;
                const edge: ExamSeatAssignmentRiskEdge = {
                    left: identity(seatFacts[leftIdx]),
                    right: identity(seatFacts[rightIdx]),
                    distance: table.distance[cell],
                    reason,
                };
                if (lv === LEVEL_HIGH) highRiskKeyed.push({ sortKey, edge });
                else mediumRiskKeyed.push({ sortKey, edge });
            }
        }
    }

    highRiskKeyed.sort((left, right) => compareText(left.sortKey, right.sortKey));
    mediumRiskKeyed.sort((left, right) => compareText(left.sortKey, right.sortKey));

    const skippedKeyed: Array<{ key: string; item: { seat: ExamSeatIdentity; reason: 'disabled' | 'layout_status' | 'unbound' } }> = [];
    const offlineKeyed: Array<{ key: string; seat: ExamSeatIdentity }> = [];
    const unsetFacingKeyed: Array<{ key: string; seat: ExamSeatIdentity }> = [];

    for (let s = 0; s < index.seatCount; s++) {
        const seat = seatFacts[s];
        const key = seatKeys[s];
        if (!seatEligible[s]) {
            const reason = !seat.enabled
                ? 'disabled'
                : seat.layoutStatus !== 'active' && seat.layoutStatus !== 'empty'
                  ? 'layout_status'
                  : 'unbound';
            skippedKeyed.push({ key, item: { seat: identity(seat), reason } });
        }
        if (assignedMask[s]) {
            if (seat.endpointOnline !== true) offlineKeyed.push({ key, seat: identity(seat) });
            if (seat.facing === 'unset') unsetFacingKeyed.push({ key, seat: identity(seat) });
        }
    }

    skippedKeyed.sort((left, right) => compareText(left.key, right.key));
    offlineKeyed.sort((left, right) => compareText(left.key, right.key));
    unsetFacingKeyed.sort((left, right) => compareText(left.key, right.key));

    const splitTeamIds: string[] = [];
    for (let t = 0; t < teamIds.length; t++) {
        if (teamSplit[t]) splitTeamIds.push(teamIds[t]);
    }
    splitTeamIds.sort(compareText);

    return {
        classrooms: classrooms.map((classroom) => {
            const c = classroomIdToIdx.get(classroom.classroomId.toHexString());
            return {
                classroomId: classroom.classroomId,
                assignedCount: c === undefined ? 0 : roomAssignedCount[c],
                eligibleSeatCount: c === undefined ? 0 : roomEligibleCount[c],
            };
        }),
        highRiskEdges: highRiskKeyed.map((entry) => entry.edge),
        mediumRiskEdges: mediumRiskKeyed.map((entry) => entry.edge),
        splitTeamIds,
        skippedSeats: skippedKeyed.map((entry) => entry.item),
        offlineSeats: offlineKeyed.map((entry) => entry.seat),
        unsetFacingSeats: unsetFacingKeyed.map((entry) => entry.seat),
    };
}

function greedyAttemptDense(
    index: SpatialIndex,
    pIndex: ParticipantIndex,
    eligibleSeatIndices: Int32Array,
    eligibleRoomSeats: Map<number, Int32Array>,
    selectedRoomOrder: number[],
    eligibleSeatMask: Uint8Array,
    fixedPairs: Array<{ pIdx: number; seatIdx: number }>,
    plannedTeamRooms: Map<number, number>,
    baseUnits: PrecomputedUnit[],
    hmac: PrekeyedHmacSha256,
    attempt: number,
    seatRankCache: SeatRankWordCache,
    teamRoomRankCache: Map<number, string>,
): AllocationCandidate {
    const seatCount = index.seatCount;
    const numRooms = index.classroomIds.length;
    const occupied = new Uint8Array(seatCount);
    const aggHigh = new Float64Array(seatCount);
    const aggMed = new Float64Array(seatCount);
    const aggSpace = new Float64Array(seatCount);
    const assignedSeatByPIdx = new Int32Array(pIndex.participants.length).fill(-1);
    const assignedTeamSeats: number[][] = Array.from({ length: pIndex.teamIds.length }, () => []);
    const roomRemainingCount = new Int32Array(numRooms);
    for (const [c, seats] of eligibleRoomSeats.entries()) {
        roomRemainingCount[c] = seats.length;
    }

    const { seatClassroomIdx, seatRoomLocalIdx, roomTables } = index;
    const { participantTeamIdx, participants } = pIndex;

    const addAssignedSeat = (pIdx: number, seatIdx: number) => {
        assignedSeatByPIdx[pIdx] = seatIdx;
        occupied[seatIdx] = 1;
        const c = seatClassroomIdx[seatIdx];
        roomRemainingCount[c]--;
        const tIdx = participantTeamIdx[pIdx];
        if (tIdx !== -1) assignedTeamSeats[tIdx].push(seatIdx);

        const roomEligible = eligibleRoomSeats.get(c);
        if (!roomEligible) return;
        const table = roomTables[c];
        const rowOff = seatRoomLocalIdx[seatIdx] * table.seatCount;
        const highRow = table.highDelta;
        const medRow = table.medDelta;
        const spaceRow = table.spaceDelta;
        for (let i = 0; i < roomEligible.length; i++) {
            const candIdx = roomEligible[i];
            if (candIdx === seatIdx || occupied[candIdx]) continue;
            const cell = rowOff + seatRoomLocalIdx[candIdx];
            aggHigh[candIdx] += highRow[cell];
            aggMed[candIdx] += medRow[cell];
            aggSpace[candIdx] += spaceRow[cell];
        }
    };

    for (let i = 0; i < fixedPairs.length; i++) {
        const { pIdx, seatIdx } = fixedPairs[i];
        if (!eligibleSeatMask[seatIdx]) throw new Error('spatial allocation received a non-eligible fixed seat');
        addAssignedSeat(pIdx, seatIdx);
    }

    const orderedUnits = sortAttemptUnits(baseUnits, plannedTeamRooms);
    for (let u = 0; u < orderedUnits.length; u++) {
        const unit = orderedUnits[u];
        const plannedRoom = unit.teamIdx === -1 ? undefined : plannedTeamRooms.get(unit.teamIdx);
        const teamClassroomIdx =
            plannedRoom !== undefined
                ? plannedRoom
                : chooseTeamClassroomDense(
                      unit,
                      pIndex,
                      index,
                      selectedRoomOrder,
                      eligibleRoomSeats,
                      roomRemainingCount,
                      occupied,
                      assignedSeatByPIdx,
                      assignedTeamSeats,
                      aggHigh,
                      aggMed,
                      aggSpace,
                      hmac,
                      attempt,
                      seatRankCache,
                      teamRoomRankCache,
                  );

        for (let m = 0; m < unit.pIndices.length; m++) {
            const pIdx = unit.pIndices[m];
            if (assignedSeatByPIdx[pIdx] !== -1) continue;
            const candidates =
                (teamClassroomIdx !== -1 && roomRemainingCount[teamClassroomIdx] > 0
                    ? eligibleRoomSeats.get(teamClassroomIdx)
                    : undefined) || eligibleSeatIndices;
            const tIdx = participantTeamIdx[pIdx];
            const teammates = tIdx === -1 ? EMPTY_TEAMMATES : assignedTeamSeats[tIdx];
            const chosen = bestSeatDense(
                candidates,
                occupied,
                index,
                pIdx,
                participants[pIdx].boundUserId,
                teammates,
                aggHigh,
                aggMed,
                aggSpace,
                hmac,
                attempt,
                seatRankCache,
            );
            addAssignedSeat(pIdx, chosen.seatIdx);
        }
    }

    return {
        assignedSeatByPIdx,
        score: allocationScoreDense(index, pIndex, assignedSeatByPIdx, assignedTeamSeats),
    };
}

export function allocateExamSeatsSpatially(input: SpatialAllocationInput): {
    assignments: ExamSeatAssignmentV2Mapping[];
    explanation: ExamSeatAssignmentV2Explanation;
} {
    const index = buildSpatialIndex(input.seatFacts);
    const pIndex = buildParticipantIndex(input.participants);

    const fixedPairs: Array<{ pIdx: number; seatIdx: number }> = [];
    for (const mapping of input.fixedAssignments) {
        const seatIdx = index.seatKeyToIdx.get(seatKey(mapping.seat));
        if (seatIdx === undefined || !index.seatEligible[seatIdx]) {
            throw new Error('spatial allocation received a non-eligible fixed seat');
        }
        const pIdx = pIndex.uidToPIdx.get(mapping.boundUserId);
        if (pIdx !== undefined) fixedPairs.push({ pIdx, seatIdx });
    }

    if (fixedPairs.length === input.participants.length) {
        const assignedSeatByPIdx = new Int32Array(input.participants.length).fill(-1);
        for (const { pIdx, seatIdx } of fixedPairs) assignedSeatByPIdx[pIdx] = seatIdx;
        let allCovered = true;
        for (let pIdx = 0; pIdx < assignedSeatByPIdx.length; pIdx++) {
            if (assignedSeatByPIdx[pIdx] === -1) {
                allCovered = false;
                break;
            }
        }
        if (allCovered) {
            const assignments = input.participants.map((participant, pIdx) => ({
                boundUserId: participant.boundUserId,
                seat: identity(index.seatFacts[assignedSeatByPIdx[pIdx]]),
            }));
            return {
                assignments,
                explanation: explanationForDense(input.classrooms, index, pIndex, assignedSeatByPIdx),
            };
        }
    }

    const hmac = createPrekeyedHmacSha256(Buffer.from(input.seed, 'hex'));
    const allEligibleSeatIndices: number[] = [];
    for (let s = 0; s < index.seatCount; s++) {
        if (index.seatEligible[s]) allEligibleSeatIndices.push(s);
    }

    const selectedClassroomCandidates =
        input.strategy === 'minimizeClassrooms'
            ? selectMinimizedClassroomCandidates(input, index, allEligibleSeatIndices, hmac)
            : [new Set(allEligibleSeatIndices.map((s) => index.seatClassroomIdx[s]))];

    const teamPackPrecomputed = prepareTeamPackFacts(input, index, pIndex, hmac);
    const attemptBaseUnits = Array.from({ length: GREEDY_ATTEMPTS }, (_, attempt) => precomputeAttemptUnits(pIndex, hmac, attempt));
    const seatRankCaches = Array.from({ length: GREEDY_ATTEMPTS }, () => createSeatRankWordCache());
    const teamRoomRankCaches = Array.from({ length: GREEDY_ATTEMPTS }, () => new Map<number, string>());
    const emptyTeamRooms = new Map<number, number>();

    let best: AllocationCandidate | null = null;
    for (const selectedClassrooms of selectedClassroomCandidates) {
        const eligibleSeatList: number[] = [];
        const roomBuckets = new Map<number, number[]>();
        const selectedRoomOrder: number[] = [];
        const eligibleSeatMask = new Uint8Array(index.seatCount);

        for (let i = 0; i < allEligibleSeatIndices.length; i++) {
            const s = allEligibleSeatIndices[i];
            const c = index.seatClassroomIdx[s];
            if (!selectedClassrooms.has(c)) continue;
            eligibleSeatList.push(s);
            eligibleSeatMask[s] = 1;
            let bucket = roomBuckets.get(c);
            if (!bucket) {
                bucket = [];
                roomBuckets.set(c, bucket);
                selectedRoomOrder.push(c);
            }
            bucket.push(s);
        }

        const eligibleSeatIndices = Int32Array.from(eligibleSeatList);
        const eligibleRoomSeats = new Map<number, Int32Array>();
        for (const [c, bucket] of roomBuckets.entries()) {
            eligibleRoomSeats.set(c, Int32Array.from(bucket));
        }

        const plannedTeamRooms = planWholeTeamRooms(index, eligibleRoomSeats, teamPackPrecomputed);
        const teamRoomCandidates = plannedTeamRooms.size ? [plannedTeamRooms, emptyTeamRooms] : [plannedTeamRooms];

        for (const teamRooms of teamRoomCandidates) {
            for (let attempt = 0; attempt < GREEDY_ATTEMPTS; attempt++) {
                const candidate = greedyAttemptDense(
                    index,
                    pIndex,
                    eligibleSeatIndices,
                    eligibleRoomSeats,
                    selectedRoomOrder,
                    eligibleSeatMask,
                    fixedPairs,
                    teamRooms,
                    attemptBaseUnits[attempt],
                    hmac,
                    attempt,
                    seatRankCaches[attempt],
                    teamRoomRankCaches[attempt],
                );
                if (!best || compareScore(candidate.score, best.score) < 0) best = candidate;
            }
        }
    }

    if (!best) throw new Error('spatial allocation produced no deterministic candidate');
    const assignments = input.participants.map((participant, pIdx) => ({
        boundUserId: participant.boundUserId,
        seat: identity(index.seatFacts[best!.assignedSeatByPIdx[pIdx]]),
    }));
    const explanation = explanationForDense(input.classrooms, index, pIndex, best.assignedSeatByPIdx);
    return { assignments, explanation };
}

export function explainExamSeatSpatialAllocation(input: SpatialExplanationInput): ExamSeatAssignmentV2Explanation {
    const index = buildSpatialIndex(input.seatFacts);
    const pIndex = buildParticipantIndex(input.participants);
    const assignedSeatByPIdx = new Int32Array(input.participants.length).fill(-1);
    for (const assignment of input.assignments) {
        const pIdx = pIndex.uidToPIdx.get(assignment.boundUserId);
        const seatIdx = index.seatKeyToIdx.get(seatKey(assignment.seat));
        if (pIdx !== undefined && seatIdx !== undefined) {
            assignedSeatByPIdx[pIdx] = seatIdx;
        }
    }
    return explanationForDense(input.classrooms, index, pIndex, assignedSeatByPIdx);
}
