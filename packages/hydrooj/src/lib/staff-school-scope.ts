import { ObjectId } from 'mongodb';
import { studentDirectory, type StudentDirectorySchool, type StudentDirectoryStudent } from '../service/student-directory';

export interface StaffScopeActor {
    _id: number;
    parentSchoolId?: ObjectId[];
    _udoc?: { _id?: number; parentSchoolId?: unknown };
}

export interface ResolveStaffSchoolScopeOptions {
    student?: Pick<StudentDirectoryStudent, 'schoolId'> | null;
    schools?: readonly StudentDirectorySchool[];
}

function hexOf(schoolId: ObjectId): string {
    return schoolId.toHexString();
}

function compareHex(left: ObjectId, right: ObjectId): number {
    const leftHex = hexOf(left);
    const rightHex = hexOf(right);
    if (leftHex < rightHex) return -1;
    if (leftHex > rightHex) return 1;
    return 0;
}

/** 老师学校范围唯一口径：parentSchoolId ∪ 本人学生记录学校 ∪ staffUids 含本人的学校；只返回仍存在的学校，按 hex 去重。 */
export async function resolveStaffSchoolScope(
    domainId: string,
    actor: StaffScopeActor,
    options?: ResolveStaffSchoolScopeOptions,
): Promise<ObjectId[]> {
    const directory = studentDirectory();
    const [schools, student] = await Promise.all([
        options?.schools !== undefined ? Promise.resolve(options.schools) : directory.listSchools(domainId),
        options?.student !== undefined ? Promise.resolve(options.student) : directory.findStudentByUserId(domainId, actor._id),
    ]);
    const existing = new Set<string>();
    for (const school of schools) existing.add(hexOf(school._id));

    const selected: ObjectId[] = [];
    const seen = new Set<string>();
    const addIfExists = (schoolId: unknown) => {
        if (!(schoolId instanceof ObjectId)) return;
        const hex = hexOf(schoolId);
        if (!existing.has(hex)) return;
        if (seen.has(hex)) return;
        seen.add(hex);
        selected.push(schoolId);
    };

    const parentSchoolIds = Array.isArray(actor.parentSchoolId)
        ? actor.parentSchoolId
        : Array.isArray(actor._udoc?.parentSchoolId)
          ? actor._udoc.parentSchoolId
          : [];
    for (const schoolId of parentSchoolIds) addIfExists(schoolId);
    addIfExists(student?.schoolId);
    for (const school of schools) {
        if (school.staffUids?.includes(actor._id)) addIfExists(school._id);
    }
    selected.sort(compareHex);
    return selected;
}

export async function isSchoolInStaffScope(domainId: string, actor: StaffScopeActor, schoolId: ObjectId): Promise<boolean> {
    const scope = await resolveStaffSchoolScope(domainId, actor);
    return scope.some((candidate) => candidate.equals(schoolId));
}
