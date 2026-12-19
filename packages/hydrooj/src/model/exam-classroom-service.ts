import type { Collection } from 'mongodb';
import { ObjectId } from 'mongodb';
import {
    assertExamClassroomIntegrity,
    ClassSigninClassroomMigrationError,
    type ExamClassroomDoc,
    type ExamClassroomLayoutRevision,
} from '../lib/classsignin-classroom-migration';

type ClassroomCollection = Pick<Collection<ExamClassroomDoc>, 'createIndex' | 'find' | 'findOne'>;

const VERIFIED_CLASSROOM_CACHE_LIMIT = 512;

function cloneClassroomValue<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value) as T;
    if (value instanceof Date) return new Date(value.getTime()) as T;
    if (Array.isArray(value)) return value.map(cloneClassroomValue) as T;
    if (value && typeof value === 'object') {
        const result: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value)) result[key] = cloneClassroomValue(item);
        return result as T;
    }
    return value;
}

function deepEqualStrict(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (left instanceof ObjectId || right instanceof ObjectId) {
        return left instanceof ObjectId && right instanceof ObjectId && left.equals(right);
    }
    if (left instanceof Date || right instanceof Date) {
        return left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime());
    }
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
        for (let index = 0; index < left.length; index++) {
            if (!deepEqualStrict(left[index], right[index])) return false;
        }
        return true;
    }
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    const leftRec = left as Record<string, unknown>;
    const rightRec = right as Record<string, unknown>;
    for (let index = 0; index < leftKeys.length; index++) {
        const key = leftKeys[index];
        if (!Object.hasOwn(rightRec, key) || !deepEqualStrict(leftRec[key], rightRec[key])) return false;
    }
    return true;
}

function classroomCacheKey(classroom: ExamClassroomDoc): string | null {
    if (
        !classroom ||
        typeof classroom !== 'object' ||
        typeof classroom.domainId !== 'string' ||
        !(classroom._id instanceof ObjectId) ||
        !Number.isSafeInteger(classroom.revision) ||
        !Number.isSafeInteger(classroom.layoutRevision) ||
        typeof classroom.sourceFingerprint !== 'string'
    ) {
        return null;
    }
    return `${classroom.domainId}\0${classroom._id.toHexString()}\0${classroom.revision}\0${classroom.layoutRevision}\0${classroom.sourceFingerprint}`;
}

export class ExamClassroomService {
    private indexesPromise?: Promise<void>;
    private readonly verifiedClassrooms = new Map<string, ExamClassroomDoc>();

    constructor(private readonly classrooms: ClassroomCollection) {}

    private verifyClassroomIntegrity(classroom: ExamClassroomDoc): void {
        const key = classroomCacheKey(classroom);
        if (key) {
            const cached = this.verifiedClassrooms.get(key);
            if (cached && deepEqualStrict(cached, classroom)) {
                this.verifiedClassrooms.delete(key);
                this.verifiedClassrooms.set(key, cached);
                return;
            }
        }
        assertExamClassroomIntegrity(classroom);
        if (key) {
            if (this.verifiedClassrooms.size >= VERIFIED_CLASSROOM_CACHE_LIMIT) {
                const oldestKey = this.verifiedClassrooms.keys().next().value;
                if (oldestKey !== undefined) this.verifiedClassrooms.delete(oldestKey);
            }
            this.verifiedClassrooms.set(key, cloneClassroomValue(classroom));
        }
    }

    ensureIndexes(): Promise<void> {
        this.indexesPromise ||= Promise.all([
            this.classrooms.createIndex(
                { domainId: 1, sourceSystem: 1, sourceClassroomId: 1 },
                { name: 'examClassroomSourceIdentity', unique: true },
            ),
            this.classrooms.createIndex({ domainId: 1, schoolId: 1, status: 1, name: 1 }, { name: 'examClassroomSchoolStatus' }),
        ]).then(() => undefined);
        return this.indexesPromise;
    }

    async get(domainId: string, classroomId: ObjectId, includeArchived = false): Promise<ExamClassroomDoc | null> {
        if (!domainId || domainId.length > 64) throw new TypeError('domainId is invalid');
        if (!(classroomId instanceof ObjectId)) throw new TypeError('classroomId must be an ObjectId');
        const classroom = await this.classrooms.findOne({ domainId, _id: classroomId, ...(includeArchived ? {} : { status: 'active' }) });
        if (classroom) this.verifyClassroomIntegrity(classroom);
        return classroom;
    }

    list(domainId: string, schoolId: ObjectId, includeArchived = false, limit = 500) {
        if (!domainId || domainId.length > 64) throw new TypeError('domainId is invalid');
        if (!(schoolId instanceof ObjectId)) throw new TypeError('schoolId must be an ObjectId');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('limit is invalid');
        return this.classrooms
            .find({ domainId, schoolId, ...(includeArchived ? {} : { status: 'active' }) })
            .sort({ name: 1, _id: 1 })
            .limit(limit)
            .map((classroom) => {
                this.verifyClassroomIntegrity(classroom);
                return classroom;
            });
    }

    listDomain(domainId: string, includeArchived = false, limit = 500) {
        if (!domainId || domainId.length > 64) throw new TypeError('domainId is invalid');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('limit is invalid');
        return this.classrooms
            .find({ domainId, ...(includeArchived ? {} : { status: 'active' }) })
            .sort({ name: 1, _id: 1 })
            .limit(limit)
            .map((classroom) => {
                this.verifyClassroomIntegrity(classroom);
                return classroom;
            });
    }

    layout(classroom: ExamClassroomDoc, revision = classroom.layoutRevision): ExamClassroomLayoutRevision {
        if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('layout revision is invalid');
        const matches = classroom.layoutRevisions.filter((candidate) => candidate.revision === revision);
        if (matches.length !== 1) {
            throw new ClassSigninClassroomMigrationError(
                `classroom ${classroom._id.toHexString()} has no unique layout revision ${revision}`,
                'CLASSSIGNIN_CLASSROOM_LAYOUT_REVISION_INVALID',
            );
        }
        return matches[0];
    }

    seat(classroom: ExamClassroomDoc, revision: number, sourceSeatId: string) {
        const matches = this.layout(classroom, revision).snapshot.seats.filter((seat) => seat.sourceSeatId === sourceSeatId);
        if (matches.length !== 1) {
            throw new ClassSigninClassroomMigrationError(
                `classroom ${classroom._id.toHexString()} layout ${revision} has no unique seat ${sourceSeatId}`,
                'CLASSSIGNIN_CLASSROOM_SEAT_INVALID',
            );
        }
        return matches[0];
    }
}
