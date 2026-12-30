/**
 * Teacher user-group pages. Route privilege is PRIV_USER_PROFILE;
 * prepare requires PERM_MANAGE_OWN_USER_GROUP.
 */
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, Handler, ObjectId, OplogModel, param, PERM, PRIV, Types, ValidationError } from 'hydrooj';
import type { Context, StaffScopeActor } from 'hydrooj';
import {
    addToTeacherGroup,
    archiveTeacherGroup,
    buildTeacherGroupDetail,
    buildTeacherGroupList,
    clearTeacherGroupMembers,
    copyFromSyncedGroup,
    createTeacherGroup,
    deleteOwnStudent,
    deleteTeacherGroup,
    importToTeacherGroup,
    loadOwnedGroup,
    removeFromTeacherGroup,
    renameTeacherGroup,
    toggleTeacherGroupSync,
    unarchiveTeacherGroup,
} from './teacher-groups';

const logger = new Logger('userbind.teacher-groups');
const RECORD_ID_RE = /^[a-f0-9]{24}$/i;

function parseToggleBoolean(value: unknown, field: string): boolean {
    if (value === true || value === 'true' || value === '1' || value === 'on') return true;
    if (value === false || value === 'false' || value === '0' || value === 'off') return false;
    throw new ValidationError(field, null, localizedErrorText`布尔参数无效`);
}

function actorOf(handler: Handler): StaffScopeActor {
    const user = handler.user as { _id: number; parentSchoolId?: ObjectId[]; _udoc?: { parentSchoolId?: unknown } };
    return {
        _id: user._id,
        ...(Array.isArray(user.parentSchoolId)
            ? { parentSchoolId: user.parentSchoolId }
            : user._udoc
              ? { _udoc: user._udoc }
              : {}),
    };
}

function recordObjectIds(domainId: string, uid: number, stage: string, field: string, raw: string[]): ObjectId[] {
    const ids: ObjectId[] = [];
    for (const value of raw) {
        if (!RECORD_ID_RE.test(value)) {
            logger.warn('domain=%s uid=%s stage=%s reason=%s', domainId, uid, stage, 'bad_student_record_id');
            throw new ValidationError(field, null, localizedErrorText`学生记录参数无效`);
        }
        ids.push(new ObjectId(value));
    }
    return ids;
}

class TeacherUserGroupsHandler extends Handler {
    async prepare() {
        try {
            this.checkPerm(PERM.PERM_MANAGE_OWN_USER_GROUP);
        } catch (error) {
            logger.warn('domain=%s uid=%s stage=%s reason=%s', this.args.domainId, this.user._id, 'prepare', 'missing_permission');
            throw error;
        }
    }

    async get({ domainId }: { domainId: string }) {
        this.response.template = 'teacher_user_groups.html';
        this.response.body = await buildTeacherGroupList(domainId, actorOf(this));
    }

    @param('schoolId', Types.ObjectId)
    @param('name', Types.String)
    async postCreate({ domainId }: { domainId: string }, schoolId: ObjectId, name: string) {
        const actor = actorOf(this);
        const group = await createTeacherGroup(domainId, actor, schoolId, name);
        await OplogModel.log(this, 'userbind.teacher_group.create', {
            uid: actor._id,
            groupId: group._id.toHexString(),
            schoolId: group.schoolId.toHexString(),
        });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId: group._id });
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.Any, true)
    async postCopyFromSynced({ domainId }: { domainId: string }, groupId: ObjectId, name?: unknown) {
        const actor = actorOf(this);
        const copied = await copyFromSyncedGroup(domainId, actor, groupId, typeof name === 'string' ? name : undefined);
        await OplogModel.log(this, 'userbind.teacher_group.copy_from_synced', {
            uid: actor._id,
            sourceGroupId: groupId.toHexString(),
            groupId: copied._id.toHexString(),
            schoolId: copied.schoolId.toHexString(),
        });
        this.response.body = { ok: true, groupId: copied._id.toHexString() };
        this.response.redirect = this.url('teacher_user_group_detail', { groupId: copied._id });
    }

    @param('groupId', Types.ObjectId)
    @param('enabled', Types.Any)
    async postToggleSync({ domainId }: { domainId: string }, groupId: ObjectId, enabled: unknown) {
        const normalized = parseToggleBoolean(enabled, 'enabled');
        const actor = actorOf(this);
        const updated = await toggleTeacherGroupSync(domainId, actor, groupId, normalized);
        await OplogModel.log(this, 'userbind.teacher_group.toggle_sync', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            enabled: normalized,
        });
        this.response.body = {
            ok: true,
            groupId: groupId.toHexString(),
            syncToClassSignin: updated.syncToClassSignin === true,
        };
        this.response.redirect = this.url('teacher_user_groups');
    }
}

class TeacherUserGroupDetailHandler extends Handler {
    async prepare() {
        try {
            this.checkPerm(PERM.PERM_MANAGE_OWN_USER_GROUP);
        } catch (error) {
            logger.warn('domain=%s uid=%s stage=%s reason=%s', this.args.domainId, this.user._id, 'prepare', 'missing_permission');
            throw error;
        }
    }

    @param('groupId', Types.ObjectId)
    @param('q', Types.String, true)
    async get({ domainId }: { domainId: string }, groupId: ObjectId, q?: string) {
        this.response.template = 'teacher_user_group_detail.html';
        this.response.body = await buildTeacherGroupDetail(domainId, actorOf(this), groupId, q || '', null);
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.String)
    async postRename({ domainId }: { domainId: string }, groupId: ObjectId, name: string) {
        const actor = actorOf(this);
        await renameTeacherGroup(domainId, actor, groupId, name);
        await OplogModel.log(this, 'userbind.teacher_group.rename', { uid: actor._id, groupId: groupId.toHexString() });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    async postArchive({ domainId }: { domainId: string }, groupId: ObjectId) {
        const actor = actorOf(this);
        await archiveTeacherGroup(domainId, actor, groupId);
        await OplogModel.log(this, 'userbind.teacher_group.archive', { uid: actor._id, groupId: groupId.toHexString() });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    async postUnarchive({ domainId }: { domainId: string }, groupId: ObjectId) {
        const actor = actorOf(this);
        await unarchiveTeacherGroup(domainId, actor, groupId);
        await OplogModel.log(this, 'userbind.teacher_group.unarchive', { uid: actor._id, groupId: groupId.toHexString() });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    async postClearMembers({ domainId }: { domainId: string }, groupId: ObjectId) {
        const actor = actorOf(this);
        const count = await clearTeacherGroupMembers(domainId, actor, groupId);
        await OplogModel.log(this, 'userbind.teacher_group.clear', { uid: actor._id, groupId: groupId.toHexString(), count });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('studentRecordIds', Types.CommaSeperatedArray)
    async postAdd({ domainId }: { domainId: string }, groupId: ObjectId, studentRecordIds: string[]) {
        const actor = actorOf(this);
        const recordIds = recordObjectIds(domainId, actor._id, 'add', 'studentRecordIds', studentRecordIds);
        const report = await addToTeacherGroup(domainId, actor, groupId, recordIds);
        await OplogModel.log(this, 'userbind.teacher_group.add', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            count: report.attached,
            alreadyMember: report.alreadyMember,
            failed: report.failed.length,
        });
        if (report.failed.length) {
            this.response.template = 'teacher_user_group_detail.html';
            this.response.body = await buildTeacherGroupDetail(domainId, actor, groupId, '', report);
            return;
        }
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('studentRecordIds', Types.CommaSeperatedArray)
    async postRemove({ domainId }: { domainId: string }, groupId: ObjectId, studentRecordIds: string[]) {
        const actor = actorOf(this);
        const recordIds = recordObjectIds(domainId, actor._id, 'remove', 'studentRecordIds', studentRecordIds);
        await removeFromTeacherGroup(domainId, actor, groupId, recordIds);
        await OplogModel.log(this, 'userbind.teacher_group.remove', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            count: recordIds.length,
        });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('text', Types.Content)
    async postImportText({ domainId }: { domainId: string }, groupId: ObjectId, text: string) {
        const actor = actorOf(this);
        const importReport = await importToTeacherGroup(domainId, actor, groupId, text);
        // OplogModel.log stores a clone of handler.args. The pasted roster is not an audit field.
        delete this.args.text;
        await OplogModel.log(this, 'userbind.teacher_group.import', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            created: importReport.created,
            attached: importReport.attached,
            alreadyMember: importReport.alreadyMember,
            autoBound: importReport.autoBound,
            alreadyBound: importReport.alreadyBound,
            failed: importReport.failed.length,
            autoBindSkipped: importReport.autoBindSkipped.length,
        });
        this.response.template = 'teacher_user_group_detail.html';
        this.response.body = await buildTeacherGroupDetail(domainId, actor, groupId, '', importReport);
    }

    @param('groupId', Types.ObjectId)
    @param('studentRecordId', Types.String)
    async postDeleteStudent({ domainId }: { domainId: string }, groupId: ObjectId, studentRecordId: string) {
        const actor = actorOf(this);
        await loadOwnedGroup(domainId, actor, groupId, 'delete_student');
        const [recordId] = recordObjectIds(domainId, actor._id, 'delete_student', 'studentRecordId', [studentRecordId]);
        await deleteOwnStudent(domainId, actor, recordId);
        await OplogModel.log(this, 'userbind.teacher_group.delete_student', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            recordId: recordId.toHexString(),
        });
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    async postDelete({ domainId }: { domainId: string }, groupId: ObjectId) {
        const actor = actorOf(this);
        await deleteTeacherGroup(domainId, actor, groupId);
        await OplogModel.log(this, 'userbind.teacher_group.delete', { uid: actor._id, groupId: groupId.toHexString() });
        this.response.redirect = this.url('teacher_user_groups');
    }

    @param('groupId', Types.ObjectId)
    @param('enabled', Types.Any)
    async postToggleSync({ domainId }: { domainId: string }, groupId: ObjectId, enabled: unknown) {
        const normalized = parseToggleBoolean(enabled, 'enabled');
        const actor = actorOf(this);
        const updated = await toggleTeacherGroupSync(domainId, actor, groupId, normalized);
        await OplogModel.log(this, 'userbind.teacher_group.toggle_sync', {
            uid: actor._id,
            groupId: groupId.toHexString(),
            enabled: normalized,
        });
        this.response.body = {
            ok: true,
            groupId: groupId.toHexString(),
            syncToClassSignin: updated.syncToClassSignin === true,
        };
        this.response.redirect = this.url('teacher_user_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.Any, true)
    async postCopyFromSynced({ domainId }: { domainId: string }, groupId: ObjectId, name?: unknown) {
        const actor = actorOf(this);
        const copied = await copyFromSyncedGroup(domainId, actor, groupId, typeof name === 'string' ? name : undefined);
        await OplogModel.log(this, 'userbind.teacher_group.copy_from_synced', {
            uid: actor._id,
            sourceGroupId: groupId.toHexString(),
            groupId: copied._id.toHexString(),
            schoolId: copied.schoolId.toHexString(),
        });
        this.response.body = { ok: true, groupId: copied._id.toHexString() };
        this.response.redirect = this.url('teacher_user_group_detail', { groupId: copied._id });
    }
}

export function applyTeacherGroupHandlers(ctx: Context) {
    ctx.Route('teacher_user_groups', '/user-groups', TeacherUserGroupsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teacher_user_group_detail', '/user-groups/:groupId', TeacherUserGroupDetailHandler, PRIV.PRIV_USER_PROFILE);
}
