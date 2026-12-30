/**
 * HTTP handlers + route registration for krypton-userbind.
 *
 * Templates set on `this.response.template` are consumed by ui-next's PAGE_MAP
 * (see packages/ui-next/src/pages/resolver.tsx).
 */
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, Context, Handler, isSchoolInStaffScope, NotFoundError, ObjectId, OplogModel, param, PRIV, Types, UserModel, ValidationError } from 'hydrooj';
import { collectSigningReturnFromPath, parseCollectSigningReturn, withCollectSigningReturn } from 'hydrooj/src/lib/collect-signing-return';
import type { CollectSigningReturn } from 'hydrooj/src/lib/collect-signing-return';
import type { ListInviteTokensFilter, ListInviteTokensPageOptions, ListInviteTokensPageResult } from './binding';
import { bindingRequestsColl, bindTokensColl, schoolsColl, studentsColl, userGroupsColl } from './db';
import { getClassSigninConfig, getStudentBindSyncStatus, isSchoolSynced, listSyncedSchoolIds } from './classsignin/store';
import { BindingRequiredError } from './errors';
import { decideForceBind, isForceBindEnabled, shouldForceBindSubject, wantsForceBindHtml, type ForceBindSubject } from './force-bind';
import { buildBoundStudentView, stripLegacyProfileIdentity } from './identity-view';
import { userBindModel, type ImportGroupReport, type ParsedRosterRow } from './model';
import type { ParsedStudentFilterQuery } from './student-filter';
import { parseStudentFilterQuery } from './student-filter';
import { parseAdminStudentFilters } from './student-filter-http';

type ForceBindHandler = Handler & { forceBindRequired?: boolean };

function userIsTemporary(user: Handler['user'] | undefined): boolean {
    if (!user) return false;
    const rec = user as Handler['user'] & { isTemporary?: unknown; _udoc?: { isTemporary?: unknown } };
    return rec.isTemporary === true || rec._udoc?.isTemporary === true;
}

function userIsVirtual(user: Handler['user'] | undefined): boolean {
    if (!user) return false;
    const rec = user as Handler['user'] & { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return rec.isVirtual === true || rec._udoc?.isVirtual === true;
}

async function currentCanonicalBindingWithSchool(domainId: string, userId: number) {
    const student = await userBindModel.findStudentByUserId(domainId, userId);
    return {
        binding: {
            alreadyBound: !!student,
            currentStudentId: student?.studentId || null,
            currentRealName: student?.realName || null,
        },
        lockedSchoolId: student?.schoolId || null,
    };
}

async function currentCanonicalBinding(domainId: string, userId: number) {
    return (await currentCanonicalBindingWithSchool(domainId, userId)).binding;
}

export function safeUserbindReturnTo(raw: string | undefined, fallback: string, expectedDomainId?: string): string {
    const value = (raw || '').trim();
    if (!value || value.startsWith('//')) return fallback;
    if (value.includes('://') || value.includes('\\') || value.includes('\n') || value.includes('\r') || value.includes('\0')) {
        return fallback;
    }
    const pathOnly = value.split(/[?#]/, 1)[0] || '';
    if (pathOnly.split('/').includes('..')) return fallback;

    const prefixed = /^\/d\/([^/?#]+)\/admin\/userbind(?:\/|\?|$)/.exec(value);
    if (prefixed) {
        let targetDomain: string;
        try {
            targetDomain = decodeURIComponent(prefixed[1]);
        } catch {
            return fallback;
        }
        const fallbackPrefix = /^\/d\/([^/?#]+)\//.exec(fallback);
        let expected = expectedDomainId;
        if (!expected && fallbackPrefix) {
            try {
                expected = decodeURIComponent(fallbackPrefix[1]);
            } catch {
                return fallback;
            }
        }
        if (!expected || targetDomain !== expected) return fallback;
        return value;
    }

    if (!/^\/admin\/userbind(?:\/|\?|$)/.test(value)) return fallback;
    if (/^\/d\/[^/]+\//.test(fallback)) return fallback;
    return value;
}

// ─── Admin handlers ───────────────────────────────────────────────────────

class UserbindAdminHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }
}

const logger = new Logger('userbind.admin');

function warnAdminRejection(domainId: string, uid: number, stage: string, reason: string): void {
    logger.warn('domain=%s uid=%s stage=%s reason=%s', domainId, uid, stage, reason);
}

async function loadUsernames(domainId: string, uids: readonly number[]): Promise<Map<number, string>> {
    const names = new Map<number, string>();
    await Promise.all(
        [...new Set(uids)].map(async (uid) => {
            const user = await UserModel.getById(domainId, uid);
            if (user && typeof user.uname === 'string') names.set(uid, user.uname);
        }),
    );
    return names;
}

// 响应投影。缺字段保持数据库原样，不回填。
function projectAdminGroup<
    T extends {
        ownerUid?: number;
        teacherAttachable?: boolean;
        origin?: string;
        syncToClassSignin?: boolean;
    },
>(group: T, names: ReadonlyMap<number, string>) {
    const ownerUid = typeof group.ownerUid === 'number' ? group.ownerUid : null;
    const origin = group.origin === 'classsignin' ? 'classsignin' : 'local';
    return {
        ...group,
        ownerUid,
        ownerName: ownerUid === null ? null : (names.get(ownerUid) ?? null),
        teacherAttachable: group.teacherAttachable === true,
        origin,
        readonly: origin === 'classsignin',
        syncToClassSignin: origin !== 'classsignin' && group.syncToClassSignin === true,
    };
}

function projectSchoolStaff(staffUids: readonly number[] | undefined, names: ReadonlyMap<number, string>) {
    if (!staffUids) return [];
    return staffUids.map((uid) => ({ uid, uname: names.get(uid) ?? '' }));
}

async function buildSchoolDetailData(
    domainId: string,
    schoolId: ObjectId,
    options: {
        tab?: string;
        studentQuery?: string;
        studentPage?: number;
        studentFilters?: ParsedStudentFilterQuery;
        groupQuery?: string;
        groupPage?: number;
        importQuery?: string;
        importReport?: any;
    } = {},
) {
    const school = await userBindModel.getSchool(domainId, schoolId);
    if (!school) throw new NotFoundError(localizedErrorText`School`);

    const studentLimit = 50;
    const groupLimit = 20;
    const studentPage = Math.max(1, options.studentPage || 1);
    const groupPage = Math.max(1, options.groupPage || 1);
    const studentQuery = (options.studentQuery || '').trim();
    const studentFilters = options.studentFilters || parseStudentFilterQuery({});
    const groupQuery = (options.groupQuery || '').trim();
    const importQuery = (options.importQuery || '').trim();
    const tab = ['students', 'import', 'groups', 'links'].includes(options.tab || '') ? options.tab : 'students';
    const staffIds = (school.staffUids || []).filter((uid): uid is number => typeof uid === 'number');

    const [allGroups, { docs: students, total: studentTotal }, schoolTokens, groupCounts, importSearchResults, staffNames, classsigninSynced] = await Promise.all([
        userBindModel.listUserGroups(domainId, schoolId),
        userBindModel.listStudents(domainId, {
            schoolId,
            query: studentQuery,
            studentLevel: studentFilters.studentLevel,
            enrollmentYear: studentFilters.enrollmentYear,
            bindingStatus: studentFilters.bindingStatus,
            timeField: studentFilters.timeField,
            from: studentFilters.from,
            to: studentFilters.to,
            limit: studentLimit,
            skip: (studentPage - 1) * studentLimit,
        }),
        userBindModel.listInviteTokens(domainId, { schoolId, kind: 'school' }),
        studentsColl
            .aggregate<{
                _id: ObjectId;
                count: number;
            }>([{ $match: { domainId, schoolId } }, { $unwind: '$groupIds' }, { $group: { _id: '$groupIds', count: { $sum: 1 } } }])
            .toArray(),
        importQuery ? userBindModel.searchBindableUsers(domainId, schoolId, importQuery, 50) : Promise.resolve([]),
        loadUsernames(domainId, staffIds),
        isSchoolSynced(domainId, schoolId),
    ]);

    const groupMemberCount: Record<string, number> = {};
    for (const r of groupCounts) groupMemberCount[r._id.toString()] = r.count;
    const groupsWithCount = allGroups.map((g) => ({
        _id: g._id,
        name: g.name,
        memberCount: groupMemberCount[g._id.toString()] || 0,
    }));
    const groupMetaById: Record<string, { origin: 'local' | 'classsignin'; courseName: string | null; semester: string | null }> = {};
    for (const g of allGroups) {
        groupMetaById[g._id.toString()] = {
            origin: g.origin === 'classsignin' ? 'classsignin' : 'local',
            courseName: g.sourceBinding?.courseName ?? null,
            semester: g.sourceBinding?.semester ?? null,
        };
    }
    const filteredGroups = groupQuery ? groupsWithCount.filter((g) => g.name.toLowerCase().includes(groupQuery.toLowerCase())) : groupsWithCount;
    const groups = filteredGroups.slice((groupPage - 1) * groupLimit, groupPage * groupLimit);

    return {
        school,
        tab,
        groups,
        groupMetaById,
        classsigninSynced,
        groupTotal: filteredGroups.length,
        groupPage,
        groupLimit,
        groupQuery,
        students,
        studentTotal,
        studentPage,
        studentLimit,
        studentQuery,
        studentFilters: studentFilters.values,
        schoolTokens,
        importSearchResults,
        importQ: importQuery,
        importReport: options.importReport || null,
        staff: projectSchoolStaff(school.staffUids, staffNames),
    };
}

class AdminOverviewHandler extends UserbindAdminHandler {
    // The overview card was redundant with the per-section pages, so /admin/userbind
    // just redirects to the schools list now. The handler still exists so old
    // bookmarks don't 404.
    async get() {
        this.response.redirect = this.url('admin_userbind_schools');
    }
}

class AdminSchoolsHandler extends UserbindAdminHandler {
    async get({ domainId }: { domainId: string }) {
        const schools = await userBindModel.listSchools(domainId);
        this.response.template = 'admin_userbind_schools.html';
        this.response.body = { schools };
    }

    @param('name', Types.String)
    @param('initialRoster', Types.Content, true)
    async postCreate({ domainId }: { domainId: string }, name: string, initialRoster?: string) {
        const school = await userBindModel.createSchool(domainId, name, this.user._id);
        await OplogModel.log(this, 'userbind.school.create', { schoolId: school._id, name });

        // Optional initial roster — if rows are present and any are valid, import them.
        let importReport: any = null;
        if (initialRoster && initialRoster.trim()) {
            const parsed = userBindModel
                .parseRosterText(initialRoster)
                .filter((r) => r.status === 'ok')
                .map((r) => ({ studentId: r.studentId, realName: r.realName }));
            if (parsed.length > 0) {
                importReport = await userBindModel.importStudents(domainId, school._id, parsed, this.user._id);
            }
        }

        await OplogModel.log(this, 'userbind.school.create_initial_import', { schoolId: school._id, inserted: importReport?.inserted || 0 });
        this.response.redirect = this.url('admin_userbind_school_detail', { schoolId: school._id });
    }

    @param('schoolId', Types.ObjectId)
    @param('name', Types.String)
    async postRename({ domainId }: { domainId: string }, schoolId: ObjectId, name: string) {
        await userBindModel.updateSchool(domainId, schoolId, { name });
        await OplogModel.log(this, 'userbind.school.rename', { schoolId, name });
        this.response.redirect = this.url('admin_userbind_schools');
    }

    @param('schoolId', Types.ObjectId)
    async postDelete({ domainId }: { domainId: string }, schoolId: ObjectId) {
        await userBindModel.deleteSchool(domainId, schoolId);
        await OplogModel.log(this, 'userbind.school.delete', { schoolId });
        this.response.redirect = this.url('admin_userbind_schools');
    }
}

export class AdminSchoolDetailHandler extends UserbindAdminHandler {
    @param('schoolId', Types.ObjectId)
    @param('tab', Types.String, true)
    @param('q', Types.String, true)
    @param('enrollmentYear', Types.String, true)
    @param('bindingStatus', Types.String, true)
    @param('timeField', Types.String, true)
    @param('from', Types.String, true)
    @param('to', Types.String, true)
    @param('page', Types.PositiveInt, true)
    @param('groupQ', Types.String, true)
    @param('groupPage', Types.PositiveInt, true)
    @param('importQ', Types.String, true)
    @param('studentLevel', Types.String, true)
    async get(
        { domainId }: { domainId: string },
        schoolId: ObjectId,
        tab?: string,
        q?: string,
        enrollmentYear?: string,
        bindingStatus?: string,
        timeField?: string,
        from?: string,
        to?: string,
        page = 1,
        groupQ?: string,
        groupPage = 1,
        importQ?: string,
        studentLevel?: string,
    ) {
        const studentFilters = parseAdminStudentFilters({
            studentLevel,
            enrollmentYear,
            bindingStatus,
            timeField,
            from,
            to,
        });
        this.response.template = 'admin_userbind_school_detail.html';
        this.response.body = await buildSchoolDetailData(domainId, schoolId, {
            tab,
            studentQuery: q,
            studentPage: page,
            studentFilters,
            groupQuery: groupQ,
            groupPage,
            importQuery: importQ,
        });
    }

    @param('schoolId', Types.ObjectId)
    @param('ttlDays', Types.UnsignedInt, true)
    async postGenerateLink({ domainId }: { domainId: string }, schoolId: ObjectId, ttlDays = 0) {
        const ttlMs = ttlDays > 0 ? ttlDays * 86400 * 1000 : undefined;
        const token = await userBindModel.generateSchoolInviteToken(domainId, schoolId, this.user._id, ttlMs);
        await OplogModel.log(this, 'userbind.token.school.create', { schoolId, tokenId: token._id });
        this.response.redirect = this.url('admin_userbind_school_detail', { schoolId });
    }

    @param('schoolId', Types.ObjectId)
    @param('text', Types.Content, true)
    @param('userIds', Types.CommaSeperatedArray, true)
    async postImportText({ domainId }: { domainId: string }, schoolId: ObjectId, text?: string, userIds?: string[]) {
        let importReport: any = null;
        let preflightInvalid: any[] = [];
        if (text && text.trim()) {
            const parsed = userBindModel.parseRosterText(text);
            const rows = parsed.filter((r) => r.status === 'ok').map((r) => ({ studentId: r.studentId, realName: r.realName }));
            importReport = await userBindModel.importStudents(domainId, schoolId, rows, this.user._id);
            preflightInvalid = parsed.filter((r) => r.status !== 'ok');
            await OplogModel.log(this, 'userbind.student.import_school', {
                schoolId,
                attempted: parsed.length,
                inserted: importReport.inserted,
                autoBound: importReport.autoBound || 0,
            });
        } else if (userIds && userIds.length > 0) {
            const ids = userIds.map((s) => Number(s)).filter((id) => Number.isSafeInteger(id) && id > 0);
            importReport = await userBindModel.importUsersToSchool(domainId, schoolId, ids, this.user._id);
            await OplogModel.log(this, 'userbind.student.import_school_pick', {
                schoolId,
                picked: ids.length,
                inserted: importReport.inserted,
                autoBound: importReport.autoBound || 0,
            });
        } else {
            throw new ValidationError('input', null, localizedErrorText`请输入名单或选择用户`);
        }
        this.response.template = 'admin_userbind_school_detail.html';
        this.response.body = await buildSchoolDetailData(domainId, schoolId, {
            tab: 'import',
            importReport: { ...importReport, preflightInvalid },
        });
    }

    @param('schoolId', Types.ObjectId)
    @param('uid', Types.Int)
    async postAddStaff({ domainId }: { domainId: string }, schoolId: ObjectId, uid: number) {
        const user = await UserModel.getById(domainId, uid);
        if (!user) {
            warnAdminRejection(domainId, this.user._id, 'add_staff', 'user_not_found');
            throw new ValidationError('uid', null, localizedErrorText`用户不存在`);
        }
        if (userIsVirtual(user)) {
            warnAdminRejection(domainId, this.user._id, 'add_staff', 'virtual_account');
            throw new ValidationError('uid', null, localizedErrorText`虚拟账号不能添加为学校教职工`);
        }
        try {
            await userBindModel.addSchoolStaff(domainId, schoolId, uid);
        } catch (error) {
            warnAdminRejection(domainId, this.user._id, 'add_staff', 'model_rejected');
            throw error;
        }
        await OplogModel.log(this, 'userbind.admin.add_staff', {
            uid: this.user._id,
            schoolId,
            staffUid: uid,
        });
        this.response.redirect = this.url('admin_userbind_school_detail', { schoolId });
    }

    @param('schoolId', Types.ObjectId)
    @param('uid', Types.Int)
    async postRemoveStaff({ domainId }: { domainId: string }, schoolId: ObjectId, uid: number) {
        const school = await userBindModel.getSchool(domainId, schoolId);
        if (!school) {
            warnAdminRejection(domainId, this.user._id, 'remove_staff', 'school_not_found');
            throw new ValidationError('schoolId', null, localizedErrorText`School not found`);
        }
        await userBindModel.removeSchoolStaff(domainId, schoolId, uid);
        await OplogModel.log(this, 'userbind.admin.remove_staff', {
            uid: this.user._id,
            schoolId,
            staffUid: uid,
        });
        this.response.redirect = this.url('admin_userbind_school_detail', { schoolId });
    }
}

export class AdminGroupsHandler extends UserbindAdminHandler {
    @param('schoolId', Types.ObjectId, true)
    async get({ domainId }: { domainId: string }, schoolId?: ObjectId) {
        const [groups, schools, syncedSchoolIds] = await Promise.all([
            userBindModel.listUserGroups(domainId, schoolId),
            userBindModel.listSchools(domainId),
            listSyncedSchoolIds(domainId),
        ]);
        const ownerIds = groups.flatMap((group) => (typeof group.ownerUid === 'number' ? [group.ownerUid] : []));
        const ownerNames = await loadUsernames(domainId, ownerIds);
        const config = getClassSigninConfig();
        this.response.template = 'admin_userbind_groups.html';
        this.response.body = {
            groups: groups.map((group) => projectAdminGroup(group, ownerNames)),
            schools,
            filterSchoolId: schoolId,
            syncedSchoolIds: syncedSchoolIds.map((id) => id.toHexString()),
            classsigninPushEnabled: config.mode === 'enabled' && config.pushEnabled,
        };
    }

    @param('schoolId', Types.ObjectId)
    @param('name', Types.String)
    @param('initialRoster', Types.Content, true)
    @param('initialMemberIds', Types.CommaSeperatedArray, true)
    async postCreate({ domainId }: { domainId: string }, schoolId: ObjectId, name: string, initialRoster?: string, initialMemberIds?: string[]) {
        const group = await userBindModel.createUserGroup(domainId, schoolId, name, this.user._id);
        await OplogModel.log(this, 'userbind.group.create', { groupId: group._id, name });

        // Optional initial roster — text import.
        if (initialRoster && initialRoster.trim()) {
            const parsed = userBindModel
                .parseRosterText(initialRoster)
                .filter((r) => r.status === 'ok')
                .map((r) => ({ studentId: r.studentId, realName: r.realName }));
            if (parsed.length > 0) {
                await userBindModel.importStudentsToGroup(domainId, group._id, parsed, this.user._id);
            }
        }
        // Optional initial members — by ObjectId list (from search-pick UI).
        if (initialMemberIds && initialMemberIds.length > 0) {
            const report = await assignGroupSelection(this, domainId, group._id, initialMemberIds);
            if (report.failed.length) return showGroupImport(this, domainId, group._id, report);
        }

        this.response.redirect = this.url('admin_userbind_group_detail', { groupId: group._id });
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.String)
    async postRename({ domainId }: { domainId: string }, groupId: ObjectId, name: string) {
        await userBindModel.updateUserGroup(domainId, groupId, { name });
        await OplogModel.log(this, 'userbind.group.rename', { groupId, name });
        this.response.redirect = this.url('admin_userbind_groups');
    }

    @param('groupId', Types.ObjectId)
    async postArchive({ domainId }: { domainId: string }, groupId: ObjectId) {
        await userBindModel.archiveUserGroup(domainId, groupId);
        await OplogModel.log(this, 'userbind.group.archive', { groupId });
        this.response.redirect = this.url('admin_userbind_groups');
    }

    @param('groupId', Types.ObjectId)
    async postUnarchive({ domainId }: { domainId: string }, groupId: ObjectId) {
        await userBindModel.unarchiveUserGroup(domainId, groupId);
        await OplogModel.log(this, 'userbind.group.unarchive', { groupId });
        this.response.redirect = this.url('admin_userbind_groups');
    }

    @param('groupId', Types.ObjectId)
    async postDelete({ domainId }: { domainId: string }, groupId: ObjectId) {
        // Guarded: must be archived + no members + no task/course references
        // (throws ValidationError with the blocker otherwise).
        await userBindModel.deleteUserGroup(domainId, groupId);
        await OplogModel.log(this, 'userbind.group.delete', { groupId });
        this.response.redirect = this.url('admin_userbind_groups');
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.Any, true)
    async postCopyToLocal({ domainId }: { domainId: string }, groupId: ObjectId, name?: unknown) {
        const trimmed = typeof name === 'string' && name.trim() ? name.trim() : undefined;
        const copied = await userBindModel.copyGroupToLocal(domainId, groupId, this.user._id, {
            ...(trimmed ? { name: trimmed } : {}),
        });
        await OplogModel.log(this, 'userbind.group.copy_to_local', {
            sourceGroupId: groupId,
            groupId: copied._id,
            schoolId: copied.schoolId,
        });
        this.response.body = { ok: true, groupId: copied._id.toHexString() };
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId: copied._id });
    }
}

type GroupDetailTab = 'overview' | 'members' | 'add';

async function assignGroupSelection(handler: Handler, domainId: string, groupId: ObjectId, studentIds: string[]) {
    const ids = studentIds.map((s) => new ObjectId(s));
    const report = await userBindModel.assignStudentsToGroup(domainId, groupId, ids);
    await OplogModel.log(handler, 'userbind.student.import_group_pick', {
        groupId,
        picked: ids.length,
        attached: report.attached,
        alreadyMember: report.alreadyMember,
        failed: report.failed.length,
    });
    return report;
}

async function showGroupImport(handler: Handler, domainId: string, groupId: ObjectId, report: ImportGroupReport, preflightInvalid: ParsedRosterRow[] = []) {
    handler.response.template = 'admin_userbind_group_detail.html';
    handler.response.body = await buildGroupDetailData(domainId, groupId, {
        tab: 'add',
        importReport: { kind: 'user_group', ...report, preflightInvalid },
    });
}

function normalizeGroupDetailTab(tab?: string): GroupDetailTab {
    return tab === 'members' || tab === 'add' ? tab : 'overview';
}

async function buildGroupDetailData(
    domainId: string,
    groupId: ObjectId,
    options: {
        tab?: string;
        query?: string;
        memberPage?: number;
        importReport?: any;
    } = {},
) {
    const group = await userBindModel.getUserGroup(domainId, groupId);
    if (!group) throw new NotFoundError(localizedErrorText`Group`);

    const tab = normalizeGroupDetailTab(options.tab);
    const membersLimit = 50;
    const page = Math.max(1, options.memberPage || 1);
    const membersSkip = (page - 1) * membersLimit;
    const q = (options.query || '').trim();
    const [{ docs: rawMembers, total: memberTotal }, groupTokens, school, unboundMemberCount, ownerNames, candidates, classsigninSynced] = await Promise.all([
        userBindModel.listStudents(domainId, {
            groupId,
            skip: membersSkip,
            limit: membersLimit,
        }),
        userBindModel.listInviteTokens(domainId, { userGroupId: groupId, kind: 'user_group' }),
        userBindModel.getSchool(domainId, group.schoolId),
        studentsColl.countDocuments({
            domainId,
            groupIds: groupId,
            $or: [{ boundUserId: null }, { boundUserId: { $exists: false } }],
        } as any),
        loadUsernames(domainId, typeof group.ownerUid === 'number' ? [group.ownerUid] : []),
        userBindModel.searchGroupCandidates(group, q),
        isSchoolSynced(domainId, group.schoolId),
    ]);

    const boundUids = Array.from(new Set(rawMembers.map((m) => m.boundUserId).filter((uid): uid is number => typeof uid === 'number')));
    const boundUsers = boundUids.length
        ? await UserModel.coll.find({ _id: { $in: boundUids } }, { projection: { _id: 1, uname: 1, studentId: 1, realName: 1 } }).toArray()
        : [];
    const userByUid = new Map(boundUsers.map((u: any) => [u._id, u]));
    const members = rawMembers.map((m) => ({
        ...m,
        boundUser: m.boundUserId ? userByUid.get(m.boundUserId) || null : null,
    }));
    const config = getClassSigninConfig();

    return {
        group: projectAdminGroup(group, ownerNames),
        members,
        groupTokens,
        school,
        memberTotal,
        page,
        membersLimit,
        searchResults: candidates.map(({ _id, studentId, realName, boundUserId }) => ({ _id, studentId, realName, boundUserId })),
        q,
        tab,
        unboundMemberCount,
        importReport: options.importReport || null,
        classsigninSynced,
        classsigninPushEnabled: config.mode === 'enabled' && config.pushEnabled,
    };
}

export class AdminGroupDetailHandler extends UserbindAdminHandler {
    @param('groupId', Types.ObjectId)
    @param('tab', Types.String, true)
    @param('q', Types.String, true)
    @param('page', Types.PositiveInt, true)
    async get({ domainId }: { domainId: string }, groupId: ObjectId, tab?: string, q?: string, page = 1) {
        this.response.template = 'admin_userbind_group_detail.html';
        this.response.body = await buildGroupDetailData(domainId, groupId, {
            tab,
            query: q,
            memberPage: page,
        });
    }

    @param('groupId', Types.ObjectId)
    @param('studentIds', Types.CommaSeperatedArray)
    async postAssign({ domainId }: { domainId: string }, groupId: ObjectId, studentIds: string[]) {
        const report = await assignGroupSelection(this, domainId, groupId, studentIds);
        if (report.failed.length) return showGroupImport(this, domainId, groupId, report);
        this.response.redirect = `${this.url('admin_userbind_group_detail', { groupId })}?tab=members`;
    }

    @param('groupId', Types.ObjectId)
    @param('studentIds', Types.CommaSeperatedArray)
    async postRemove({ domainId }: { domainId: string }, groupId: ObjectId, studentIds: string[]) {
        const ids = studentIds.map((s) => new ObjectId(s));
        await userBindModel.removeStudentsFromGroup(domainId, groupId, ids);
        await OplogModel.log(this, 'userbind.group.remove_members', { groupId, count: ids.length });
        this.response.redirect = `${this.url('admin_userbind_group_detail', { groupId })}?tab=members`;
    }

    @param('groupId', Types.ObjectId)
    @param('ttlDays', Types.UnsignedInt, true)
    async postGenerateLink({ domainId }: { domainId: string }, groupId: ObjectId, ttlDays = 0) {
        const ttlMs = ttlDays > 0 ? ttlDays * 86400 * 1000 : undefined;
        const token = await userBindModel.generateUserGroupInviteToken(domainId, groupId, this.user._id, ttlMs);
        await OplogModel.log(this, 'userbind.token.user_group.create', { groupId, tokenId: token._id });
        this.response.redirect = `${this.url('admin_userbind_group_detail', { groupId })}?tab=overview`;
    }

    @param('groupId', Types.ObjectId)
    async postRetryBind({ domainId }: { domainId: string }, groupId: ObjectId) {
        const report = await userBindModel.retryAutoBindStudentsInGroup(domainId, groupId);
        await OplogModel.log(this, 'userbind.student.retry_group_auto_bind', {
            groupId,
            scanned: report.unboundScanned,
            autoBound: report.autoBound,
        });
        this.response.template = 'admin_userbind_group_detail.html';
        this.response.body = await buildGroupDetailData(domainId, groupId, {
            tab: 'members',
            importReport: {
                kind: 'user_group',
                retry: true,
                created: 0,
                attached: 0,
                alreadyMember: 0,
                failed: [],
                ...report,
            },
        });
    }

    @param('groupId', Types.ObjectId)
    @param('text', Types.Content, true)
    @param('studentIds', Types.CommaSeperatedArray, true)
    async postImportText({ domainId }: { domainId: string }, groupId: ObjectId, text?: string, studentIds?: string[]) {
        if (text && text.trim()) {
            const parsed = userBindModel.parseRosterText(text);
            const rows = parsed.filter((r) => r.status === 'ok').map((r) => ({ studentId: r.studentId, realName: r.realName }));
            const importReport = await userBindModel.importStudentsToGroup(domainId, groupId, rows, this.user._id);
            const preflightInvalid = parsed.filter((r) => r.status !== 'ok');
            await OplogModel.log(this, 'userbind.student.import_group_text', {
                groupId,
                attempted: parsed.length,
                created: importReport.created,
                attached: importReport.attached,
                alreadyMember: importReport.alreadyMember,
                failed: importReport.failed.length + preflightInvalid.length,
            });
            return showGroupImport(this, domainId, groupId, importReport, preflightInvalid);
        }
        if (!studentIds?.length) throw new ValidationError('input', null, localizedErrorText`请输入名单或选择学生`);
        const report = await assignGroupSelection(this, domainId, groupId, studentIds);
        return showGroupImport(this, domainId, groupId, report);
    }

    @param('groupId', Types.ObjectId)
    @param('value', Types.Any)
    async postSetTeacherAttachable({ domainId }: { domainId: string }, groupId: ObjectId, value: unknown) {
        // 表单提交字符串 true/false。Types.Boolean 会把布尔 false 当成缺省丢掉。
        let normalized: boolean | undefined;
        if (value === true || value === 'true') normalized = true;
        else if (value === false || value === 'false') normalized = false;
        if (normalized === undefined) {
            warnAdminRejection(domainId, this.user._id, 'set_teacher_attachable', 'invalid_value');
            throw new ValidationError('value');
        }
        const group = await userBindModel.getUserGroup(domainId, groupId);
        try {
            await userBindModel.setGroupTeacherAttachable(domainId, groupId, normalized);
        } catch (error) {
            warnAdminRejection(domainId, this.user._id, 'set_teacher_attachable', 'model_rejected');
            throw error;
        }
        await OplogModel.log(this, 'userbind.admin.set_teacher_attachable', {
            uid: this.user._id,
            groupId,
            schoolId: group?.schoolId,
            value: normalized,
        });
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('ownerUid', Types.Int)
    async postTransferOwner({ domainId }: { domainId: string }, groupId: ObjectId, ownerUid: number) {
        const group = await userBindModel.getUserGroup(domainId, groupId);
        if (!group) {
            warnAdminRejection(domainId, this.user._id, 'transfer_owner', 'group_not_found');
            throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
        }
        const user = await UserModel.getById(domainId, ownerUid);
        if (!user) {
            warnAdminRejection(domainId, this.user._id, 'transfer_owner', 'user_not_found');
            throw new ValidationError('ownerUid', null, localizedErrorText`用户不存在`);
        }
        if (userIsVirtual(user)) {
            warnAdminRejection(domainId, this.user._id, 'transfer_owner', 'virtual_account');
            throw new ValidationError('ownerUid', null, localizedErrorText`虚拟账号不能作为用户组负责人`);
        }
        // 范围 actor 只带目标用户的 _id，不带 parentSchoolId，也不是当前管理员。
        const inScope = await isSchoolInStaffScope(domainId, { _id: ownerUid }, group.schoolId);
        if (!inScope) {
            warnAdminRejection(domainId, this.user._id, 'transfer_owner', 'school_out_of_scope');
            throw new ValidationError('ownerUid', null, localizedErrorText`目标用户不在该学校的教师范围内`);
        }
        await userBindModel.setGroupOwner(domainId, groupId, ownerUid);
        await OplogModel.log(this, 'userbind.admin.transfer_owner', {
            uid: this.user._id,
            groupId,
            schoolId: group.schoolId,
            ownerUid,
        });
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    async postClearOwner({ domainId }: { domainId: string }, groupId: ObjectId) {
        const group = await userBindModel.getUserGroup(domainId, groupId);
        if (!group) {
            warnAdminRejection(domainId, this.user._id, 'clear_owner', 'group_not_found');
            throw new ValidationError('groupId', null, localizedErrorText`用户组不存在`);
        }
        // 只清 ownerUid。不写 teacherAttachable。
        await userBindModel.clearGroupOwner(domainId, groupId);
        await OplogModel.log(this, 'userbind.admin.clear_owner', {
            uid: this.user._id,
            groupId,
            schoolId: group.schoolId,
        });
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId });
    }

    @param('groupId', Types.ObjectId)
    @param('name', Types.Any, true)
    async postCopyToLocal({ domainId }: { domainId: string }, groupId: ObjectId, name?: unknown) {
        const trimmed = typeof name === 'string' && name.trim() ? name.trim() : undefined;
        const copied = await userBindModel.copyGroupToLocal(domainId, groupId, this.user._id, {
            ...(trimmed ? { name: trimmed } : {}),
        });
        await OplogModel.log(this, 'userbind.group.copy_to_local', {
            sourceGroupId: groupId,
            groupId: copied._id,
            schoolId: copied.schoolId,
        });
        this.response.body = { ok: true, groupId: copied._id.toHexString() };
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId: copied._id });
    }
}

class AdminStudentsHandler extends UserbindAdminHandler {
    @param('schoolId', Types.ObjectId, true)
    @param('groupId', Types.ObjectId, true)
    @param('q', Types.String, true)
    @param('enrollmentYear', Types.String, true)
    @param('bindingStatus', Types.String, true)
    @param('timeField', Types.String, true)
    @param('from', Types.String, true)
    @param('to', Types.String, true)
    @param('page', Types.PositiveInt, true)
    @param('studentLevel', Types.String, true)
    async get(
        { domainId }: { domainId: string },
        schoolId?: ObjectId,
        groupId?: ObjectId,
        q?: string,
        enrollmentYear?: string,
        bindingStatus?: string,
        timeField?: string,
        from?: string,
        to?: string,
        page = 1,
        studentLevel?: string,
    ) {
        const limit = 50;
        const studentQuery = (q || '').trim();
        const studentFilters = parseAdminStudentFilters({
            studentLevel,
            enrollmentYear,
            bindingStatus,
            timeField,
            from,
            to,
        });
        const { docs: students, total } = await userBindModel.listStudents(domainId, {
            schoolId,
            groupId,
            query: studentQuery,
            studentLevel: studentFilters.studentLevel,
            enrollmentYear: studentFilters.enrollmentYear,
            bindingStatus: studentFilters.bindingStatus,
            timeField: studentFilters.timeField,
            from: studentFilters.from,
            to: studentFilters.to,
            limit,
            skip: (page - 1) * limit,
        });
        const [schools, syncedSchoolIds] = await Promise.all([userBindModel.listSchools(domainId), listSyncedSchoolIds(domainId)]);
        this.response.template = 'admin_userbind_students.html';
        this.response.body = {
            students,
            total,
            page,
            pageSize: limit,
            schools,
            filterSchoolId: schoolId,
            filterGroupId: groupId,
            q: studentQuery,
            studentFilters: studentFilters.values,
            syncedSchoolIds: syncedSchoolIds.map((id) => id.toHexString()),
        };
    }

    @param('studentRecordId', Types.ObjectId)
    @param('ttlDays', Types.UnsignedInt, true)
    async postGenerateStudentToken({ domainId }: { domainId: string }, studentRecordId: ObjectId, ttlDays = 0) {
        const ttlMs = ttlDays > 0 ? ttlDays * 86400 * 1000 : undefined;
        const token = await userBindModel.generateStudentInviteToken(domainId, studentRecordId, this.user._id, ttlMs);
        await OplogModel.log(this, 'userbind.token.student.create', { studentRecordId, tokenId: token._id });
        this.response.redirect = this.url('admin_userbind_tokens');
    }

    /**
     * Inline edit a student record's mutable fields. Empty `enrollmentYear`
     * clears it to null. `realName` is optional; omitted or blank leaves it unchanged.
     */
    @param('studentRecordId', Types.ObjectId)
    @param('enrollmentYear', Types.String, true)
    @param('clearEnrollmentYear', Types.Boolean, true)
    @param('realName', Types.String, true)
    @param('returnTo', Types.String, true)
    async postUpdateStudent(
        { domainId }: { domainId: string },
        studentRecordId: ObjectId,
        enrollmentYear: string,
        clearEnrollmentYear: boolean,
        realName: string,
        returnTo?: string,
    ) {
        const patch: {
            enrollmentYear?: number | null;
            realName?: string;
        } = {};
        if (clearEnrollmentYear) {
            patch.enrollmentYear = null;
        } else if (enrollmentYear !== undefined) {
            const trimmed = (enrollmentYear || '').trim();
            patch.enrollmentYear = Number.parseInt(trimmed, 10);
        }
        if (realName) patch.realName = realName;
        await userBindModel.updateStudent(domainId, studentRecordId, patch);
        await OplogModel.log(this, 'userbind.student.update', {
            studentRecordId,
            fields: Object.keys(patch),
        });
        this.response.redirect = safeUserbindReturnTo(returnTo, this.url('admin_userbind_students'), domainId);
    }

    @param('studentRecordId', Types.ObjectId)
    @param('expectedBoundUserId', Types.Int)
    @param('returnTo', Types.String, true)
    async postUnbind(
        { domainId }: { domainId: string },
        studentRecordId: ObjectId,
        expectedBoundUserId: number,
        returnTo?: string,
    ) {
        const result = await userBindModel.unbindStudent(domainId, studentRecordId, expectedBoundUserId);
        await OplogModel.log(this, 'userbind.student.unbind', {
            studentRecordId: result.studentRecordId,
            unboundUserId: result.unboundUserId,
        });
        this.response.redirect = safeUserbindReturnTo(returnTo, this.url('admin_userbind_students'), domainId);
    }

    @param('studentRecordId', Types.ObjectId)
    @param('returnTo', Types.String, true)
    async postDeleteStudent({ domainId }: { domainId: string }, studentRecordId: ObjectId, returnTo?: string) {
        await userBindModel.deleteStudent(domainId, studentRecordId);
        await OplogModel.log(this, 'userbind.student.delete', { studentRecordId });
        this.response.redirect = safeUserbindReturnTo(returnTo, this.url('admin_userbind_students'), domainId);
    }
}

class AdminStudentImportHandler extends UserbindAdminHandler {
    async get({ domainId }: { domainId: string }) {
        const [schools, groups, syncedSchoolIds] = await Promise.all([
            userBindModel.listSchools(domainId),
            userBindModel.listUserGroups(domainId),
            listSyncedSchoolIds(domainId),
        ]);
        this.response.template = 'admin_userbind_students_import.html';
        this.response.body = {
            schools,
            groups,
            report: null,
            preflightInvalid: null,
            targetKind: 'school',
            syncedSchoolIds: syncedSchoolIds.map((id) => id.toHexString()),
        };
    }

    /**
     * POST /admin/userbind/students/import
     * Accepts targetKind=school or targetKind=user_group plus a text roster.
     */
    @param('targetKind', Types.String)
    @param('schoolId', Types.ObjectId, true)
    @param('groupId', Types.ObjectId, true)
    @param('text', Types.Content)
    async post({ domainId }: { domainId: string }, targetKind: string, schoolId: ObjectId | undefined, groupId: ObjectId | undefined, text: string) {
        const parsed = userBindModel.parseRosterText(text);
        const validRows = parsed.filter((r) => r.status === 'ok').map((r) => ({ studentId: r.studentId, realName: r.realName }));
        const invalidRows = parsed.filter((r) => r.status !== 'ok');

        let report: any;
        if (targetKind === 'user_group') {
            if (!groupId) throw new ValidationError('groupId', null, localizedErrorText`请选择用户组`);
            report = await userBindModel.importStudentsToGroup(domainId, groupId, validRows, this.user._id);
            report.kind = 'user_group';
        } else {
            if (!schoolId) throw new ValidationError('schoolId', null, localizedErrorText`请选择学校`);
            report = await userBindModel.importStudents(domainId, schoolId, validRows, this.user._id);
            report.kind = 'school';
        }
        await OplogModel.log(this, 'userbind.student.import', {
            targetKind,
            schoolId,
            groupId,
            attempted: validRows.length,
        });
        const [schools, groups, syncedSchoolIds] = await Promise.all([
            userBindModel.listSchools(domainId),
            userBindModel.listUserGroups(domainId),
            listSyncedSchoolIds(domainId),
        ]);
        this.response.template = 'admin_userbind_students_import.html';
        this.response.body = {
            schools,
            groups,
            report,
            preflightInvalid: invalidRows,
            targetKind,
            syncedSchoolIds: syncedSchoolIds.map((id) => id.toHexString()),
        };
    }
}

export class AdminTokensHandler extends UserbindAdminHandler {
    @param('kind', Types.String, true)
    @param('unusedOnly', Types.Boolean, true)
    @param('page', Types.PositiveInt, true)
    async get({ domainId }: { domainId: string }, kind?: string, unusedOnly = false, page = 1) {
        const validKind = kind === 'student' || kind === 'school' || kind === 'user_group' ? kind : undefined;
        const listPaginated = (userBindModel as typeof userBindModel & {
            listInviteTokensPaginated?: (
                domainId: string,
                filter?: ListInviteTokensFilter,
                options?: ListInviteTokensPageOptions,
            ) => Promise<ListInviteTokensPageResult>;
        }).listInviteTokensPaginated ?? (require('./binding') as typeof import('./binding')).listInviteTokensPaginated;
        const { tokens, total, page: currentPage, pageCount } = await listPaginated(
            domainId,
            { kind: validKind, unusedOnly },
            { page, limit: 50 },
        );

        // Batch-resolve target names for display with at most 3 parallel $in queries.
        const studentIds = new Map<string, ObjectId>();
        const schoolIds = new Map<string, ObjectId>();
        const groupIds = new Map<string, ObjectId>();
        for (const t of tokens) {
            if (t.kind === 'student' && t.studentRecordId) {
                studentIds.set(t.studentRecordId.toString(), t.studentRecordId);
            } else if (t.kind === 'school' && t.schoolId) {
                schoolIds.set(t.schoolId.toString(), t.schoolId);
            } else if (t.kind === 'user_group' && t.userGroupId) {
                groupIds.set(t.userGroupId.toString(), t.userGroupId);
            }
        }

        const [students, schools, groups] = await Promise.all([
            studentIds.size > 0
                ? studentsColl
                    .find(
                        { _id: { $in: [...studentIds.values()] } },
                        { projection: { _id: 1, studentId: 1, realName: 1 } },
                    )
                    .toArray()
                : Promise.resolve([]),
            schoolIds.size > 0
                ? schoolsColl
                    .find(
                        { _id: { $in: [...schoolIds.values()] } },
                        { projection: { _id: 1, name: 1 } },
                    )
                    .toArray()
                : Promise.resolve([]),
            groupIds.size > 0
                ? userGroupsColl
                    .find(
                        { _id: { $in: [...groupIds.values()] } },
                        { projection: { _id: 1, name: 1 } },
                    )
                    .toArray()
                : Promise.resolve([]),
        ]);

        const studentLabelById = new Map(students.map((s) => [s._id.toString(), `${s.studentId} ${s.realName}`]));
        const schoolLabelById = new Map(schools.map((s) => [s._id.toString(), s.name]));
        const groupLabelById = new Map(groups.map((g) => [g._id.toString(), g.name]));

        const tokenInfos = tokens.map((t) => {
            let targetLabel = '';
            if (t.kind === 'student' && t.studentRecordId) {
                targetLabel = studentLabelById.get(t.studentRecordId.toString()) ?? '(已删除)';
            } else if (t.kind === 'school' && t.schoolId) {
                targetLabel = schoolLabelById.get(t.schoolId.toString()) ?? '(已删除)';
            } else if (t.kind === 'user_group' && t.userGroupId) {
                targetLabel = groupLabelById.get(t.userGroupId.toString()) ?? '(已删除)';
            }
            return { ...t, targetLabel };
        });

        this.response.template = 'admin_userbind_tokens.html';
        this.response.body = {
            tokens: tokenInfos,
            kind: validKind,
            unusedOnly,
            page: currentPage,
            pageCount,
            total,
        };
    }

    @param('tokenId', Types.String)
    async postRevoke(_: any, tokenId: string) {
        await userBindModel.revokeInviteToken(tokenId);
        this.response.redirect = this.url('admin_userbind_tokens');
    }
}

class AdminRequestsHandler extends UserbindAdminHandler {
    @param('status', Types.String, true)
    @param('page', Types.PositiveInt, true)
    async get({ domainId }: { domainId: string }, status?: string, page = 1) {
        const limit = 30;
        const validStatus = (['pending', 'approved', 'rejected'] as const).includes(status as any)
            ? (status as 'pending' | 'approved' | 'rejected')
            : undefined;
        const { docs, total } = await userBindModel.listBindingRequests(domainId, {
            status: validStatus,
            limit,
            skip: (page - 1) * limit,
        });
        // Resolve school names for each request.
        const schoolIds = Array.from(new Set(docs.map((d) => d.schoolId.toString())));
        const schools = await schoolsColl
            .find({
                _id: { $in: schoolIds.map((id) => new ObjectId(id)) },
            })
            .toArray();
        const schoolMap: Record<string, string> = {};
        for (const s of schools) schoolMap[s._id.toString()] = s.name;

        const requests = await Promise.all(
            docs.map(async (req) => {
                if (req.status !== 'pending') return { ...req, approvalIssue: null };
                const issue = await userBindModel.diagnoseBindingRequestApproval(req);
                return {
                    ...req,
                    approvalIssue: issue
                        ? {
                              kind: issue.kind,
                              studentRecordId: issue.studentRecordId,
                              rosterRealName: issue.rosterRealName,
                              boundUserId: issue.boundUserId,
                          }
                        : null,
                };
            }),
        );

        const syncedSchoolIds = await listSyncedSchoolIds(domainId);
        this.response.template = 'admin_userbind_requests.html';
        this.response.body = {
            requests,
            total,
            page,
            pageSize: limit,
            status: validStatus,
            schoolMap,
            syncedSchoolIds: syncedSchoolIds.map((id) => id.toHexString()),
        };
    }

    @param('requestId', Types.ObjectId)
    async postApprove(_: any, requestId: ObjectId) {
        await userBindModel.approveBindingRequest(requestId, this.user._id);
        await OplogModel.log(this, 'userbind.request.approve', { requestId });
        this.response.redirect = this.url('admin_userbind_requests');
    }

    @param('requestId', Types.ObjectId)
    @param('reason', Types.String)
    async postReject(_: any, requestId: ObjectId, reason: string) {
        // Reason required — model enforces too, but check here for early feedback.
        if (!reason || !reason.trim()) {
            throw new ValidationError('reason', null, localizedErrorText`驳回理由必填`);
        }
        await userBindModel.rejectBindingRequest(requestId, this.user._id, reason);
        await OplogModel.log(this, 'userbind.request.reject', { requestId, reason });
        this.response.redirect = this.url('admin_userbind_requests');
    }
}

// ─── Student-facing handlers ──────────────────────────────────────────────

/**
 * /user/bind — apply form (manual application, e.g. no token in hand).
 * Roster hits bind immediately; otherwise the request is queued for review.
 */
class UserBindHandler extends Handler {
    signingReturn: CollectSigningReturn | null = null;

    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        this.signingReturn = parseCollectSigningReturn(this.args.collectSign, this.args.domainId);
    }

    async signingContext(domainId: string) {
        if (!this.signingReturn) return null;
        const collect = global.Hydro.model.collect;
        if (typeof collect?.getSigningBindingContext !== 'function') throw new TypeError('collect signing binding is unavailable');
        return collect.getSigningBindingContext(domainId, this.signingReturn.requestId);
    }

    async get({ domainId }: { domainId: string }) {
        const signing = await this.signingContext(domainId);
        const schools = signing ? [await userBindModel.getSchool(domainId, signing.schoolId)] : await userBindModel.listSchools(domainId);
        if (signing && !schools[0]) throw new NotFoundError(localizedErrorText`School`);
        const binding = await currentCanonicalBinding(domainId, this.user._id);
        if (signing && (binding.alreadyBound || this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM))) {
            this.response.redirect = this.signingReturn.path;
            return;
        }
        const [pendingApplication, classsigninSync] = await Promise.all([
            bindingRequestsColl.findOne({
                domainId,
                userId: this.user._id,
                status: 'pending',
            }),
            getStudentBindSyncStatus(domainId, signing?.schoolId),
        ]);
        this.response.template = 'user_bind.html';
        this.response.body = {
            schools,
            ...binding,
            hasPending: !!pendingApplication,
            classsigninSync,
            ...(signing ? { signing: { title: signing.title, schoolId: String(signing.schoolId), returnTo: this.signingReturn.path } } : {}),
        };
    }

    @param('schoolId', Types.ObjectId)
    @param('studentId', Types.String)
    @param('realName', Types.String)
    async post({ domainId }: { domainId: string }, schoolId: ObjectId, studentId: string, realName: string) {
        const signing = await this.signingContext(domainId);
        if (signing && this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            this.response.redirect = this.signingReturn.path;
            return;
        }
        if (signing && !signing.schoolId.equals(schoolId)) throw new ValidationError('schoolId', null, localizedErrorText`请选择本次签署活动的学校。`);
        const result = signing
            ? await userBindModel.bindByRosterOnly(domainId, schoolId, this.user._id, studentId, realName, signing.groupIds)
            : await userBindModel.bindByRosterOrQueue(domainId, schoolId, this.user._id, studentId, realName);
        if (result.kind === 'queued') {
            await OplogModel.log(this, 'userbind.request.create', {
                schoolId,
                studentId,
                requestId: result.request._id,
            });
            this.response.redirect = this.url('user_bind_applications');
            return;
        }
        await OplogModel.log(this, 'userbind.bind.roster_match', {
            studentRecordId: result.studentRecord._id,
            schoolId,
            kind: result.kind,
            ...(signing ? { collectRequestId: signing.requestId } : {}),
        });
        if (signing) {
            this.response.redirect = this.signingReturn.path;
            return;
        }
        this.response.template = 'user_bind_success.html';
        this.response.body = {
            studentRecord: result.studentRecord,
            school: result.school,
            wasAlreadyBound: result.kind === 'already_bound',
        };
    }
}

/**
 * /user/bind/applications — "我的申请" — student's full application history.
 * Includes reject reasons and links back to bind paths.
 */
class UserBindApplicationsHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    async get({ domainId }: { domainId: string }) {
        const { docs: requests } = await userBindModel.listBindingRequests(domainId, {
            userId: this.user._id,
            limit: 50,
        });
        const schoolIds = Array.from(new Set(requests.map((r) => r.schoolId.toString())));
        const groupIds = Array.from(new Set(requests.filter((r) => r.targetUserGroupId).map((r) => r.targetUserGroupId!.toString())));
        const [schools, groups] = await Promise.all([
            schoolsColl.find({ _id: { $in: schoolIds.map((s) => new ObjectId(s)) } }).toArray(),
            groupIds.length > 0 ? userGroupsColl.find({ _id: { $in: groupIds.map((s) => new ObjectId(s)) } }).toArray() : Promise.resolve([]),
        ]);
        const schoolMap: Record<string, string> = {};
        for (const s of schools) schoolMap[s._id.toString()] = s.name;
        const groupMap: Record<string, string> = {};
        for (const g of groups) groupMap[g._id.toString()] = g.name;

        this.response.template = 'user_bind_applications.html';
        this.response.body = {
            requests,
            schoolMap,
            groupMap,
            ...(await currentCanonicalBinding(domainId, this.user._id)),
        };
    }
}

/**
 * /bind/:token — invite landing.
 * Branches on token kind:
 *   - student     → show student info card + confirm-bind button
 *   - school      → show school name + form to collect studentId/realName
 *   - user_group  → show group + school + form
 *
 * Anonymous viewers are allowed to SEE the basic info (no roster), but
 * actions require sign-in.
 */
class BindLandingHandler extends Handler {
    @param('token', Types.String)
    async get({ domainId }: { domainId: string }, token: string) {
        const invitation = await bindTokensColl.findOne({ _id: token });
        this.response.template = 'user_bind_landing.html';
        const page = { token, signedIn: this.user._id !== 0 };
        if (!invitation || invitation.domainId !== domainId) {
            this.response.body = { ...page, kind: null, error: 'invalid_token', errorMessage: '邀请链接无效或已过期。' };
            return;
        }
        const { kind, createdAt, expiresAt, createdBy, used } = invitation;
        if (expiresAt && expiresAt < new Date()) {
            this.response.body = { ...page, kind, error: 'expired', errorMessage: '邀请链接已过期。' };
            return;
        }
        if (kind === 'student' && used) {
            this.response.body = { ...page, kind, error: 'used', errorMessage: '邀请链接已被使用。' };
            return;
        }
        if (kind !== 'student' && kind !== 'school' && kind !== 'user_group') {
            this.response.body = { ...page, kind: null, error: 'unknown_kind', errorMessage: '邀请链接类型未知。' };
            return;
        }

        const group = kind === 'user_group' ? await userGroupsColl.findOne({ _id: invitation.userGroupId }) : null;
        if (group?.archivedAt) {
            this.response.body = { ...page, kind, error: 'group_archived', errorMessage: '该邀请对应的用户组已归档，无法加入。' };
            return;
        }
        if (group?.origin === 'classsignin') {
            this.response.body = { ...page, kind, error: 'group_readonly', errorMessage: '该邀请对应的用户组来自签到系统（只读），无法通过邀请加入。' };
            return;
        }
        const student = kind === 'student' ? await studentsColl.findOne({ _id: invitation.studentRecordId }) : null;
        const schoolId = kind === 'school' ? invitation.schoolId : student?.schoolId ?? group?.schoolId;
        const [school, inviter, groups] = await Promise.all([
            schoolId ? schoolsColl.findOne({ _id: schoolId }) : null,
            UserModel.getById(domainId, createdBy),
            student?.groupIds.length ? userGroupsColl.find({ _id: { $in: student.groupIds } }).toArray() : [],
        ]);
        const common = {
            ...page,
            kind,
            school: school ? { _id: school._id, name: school.name } : null,
            inviter: inviter ? { uid: inviter._id, uname: inviter.uname } : null,
            tokenInfo: { createdAt, expiresAt },
        };
        if (kind === 'student') {
            this.response.body = {
                ...common,
                student: student
                    ? { _id: student._id, studentId: student.studentId, realName: student.realName, boundUserId: student.boundUserId }
                    : null,
                groups: groups.map(({ _id, name }) => ({ _id, name })),
                tokenInfo: { ...common.tokenInfo, used },
            };
        } else if (kind === 'user_group') {
            this.response.body = { ...common, group: group ? { _id: group._id, name: group.name, schoolId: group.schoolId } : null };
        } else {
            this.response.body = common;
        }
    }

    /**
     * POST behavior by kind:
     *   - student    → direct consume (legacy "one-click bind")
     *   - school     → expect studentId/realName in body; do roster lookup, branch:
     *                    matched_unbound → bind
     *                    matched_self    → already bound (no-op + show success)
     *                    matched_other   → error
     *                    no_match        → redirect to /user/bind/apply with prefill
     *   - user_group → same as school + add user to group
     */
    @param('token', Types.String)
    @param('studentId', Types.String, true)
    @param('realName', Types.String, true)
    async post({ domainId }: { domainId: string }, token: string, studentIdInput?: string, realNameInput?: string) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const tokenDoc = await bindTokensColl.findOne({ _id: token });
        if (!tokenDoc || tokenDoc.domainId !== domainId) throw new NotFoundError(localizedErrorText`Bind token`);
        if (tokenDoc.expiresAt && tokenDoc.expiresAt < new Date()) {
            throw new ValidationError('token', null, localizedErrorText`Token expired`);
        }

        if (tokenDoc.kind === 'student') {
            const { studentRecord, school } = await userBindModel.consumeStudentInviteToken(token, this.user._id);
            await OplogModel.log(this, 'userbind.bind.student_invite', {
                token,
                studentRecordId: studentRecord._id,
                schoolId: school._id,
            });
            this.response.template = 'user_bind_success.html';
            this.response.body = { studentRecord, school };
            return;
        }

        if (!studentIdInput || !realNameInput) {
            throw new ValidationError('input', null, localizedErrorText`请填写学号和姓名`);
        }

        let targetSchoolId: ObjectId;
        let targetGroupId: ObjectId | undefined;
        if (tokenDoc.kind === 'school') {
            targetSchoolId = tokenDoc.schoolId;
        } else if (tokenDoc.kind === 'user_group') {
            const group = await userGroupsColl.findOne({ _id: tokenDoc.userGroupId });
            if (!group) throw new NotFoundError(localizedErrorText`UserGroup`);
            // POST 侧同样提前拦（GET 已拦，但直接构造 POST 也走不进来；
            // bindMatchedStudent 内还有最后一道防线）。
            if (group.archivedAt) {
                throw new ValidationError('token', null, localizedErrorText`该邀请对应的用户组已归档，无法加入`);
            }
            if (group.origin === 'classsignin') {
                throw new ValidationError('token', null, localizedErrorText`该邀请对应的用户组来自签到系统（只读），无法通过邀请加入`);
            }
            targetSchoolId = group.schoolId;
            targetGroupId = group._id;
        } else {
            throw new ValidationError('token', null, localizedErrorText`Unknown token kind`);
        }

        const outcome = await userBindModel.rosterLookup(domainId, targetSchoolId, studentIdInput, realNameInput, this.user._id);

        if (outcome.kind === 'matched_unbound') {
            const { studentRecord, school } = await userBindModel.bindMatchedStudent(outcome.studentRecord, this.user._id, targetGroupId);
            await OplogModel.log(this, 'userbind.bind.shared_link', {
                token,
                kind: tokenDoc.kind,
                studentRecordId: studentRecord._id,
                schoolId: school._id,
                groupId: targetGroupId,
            });
            this.response.template = 'user_bind_success.html';
            this.response.body = {
                studentRecord,
                school,
                joinedGroupId: targetGroupId || null,
            };
            return;
        }
        if (outcome.kind === 'matched_self') {
            // Same user, possibly just joining group now.
            if (targetGroupId) {
                await userBindModel.joinUserGroup(this.user._id, outcome.studentRecord, targetGroupId);
                await OplogModel.log(this, 'userbind.join.user_group', {
                    token,
                    groupId: targetGroupId,
                });
            }
            const school = await schoolsColl.findOne({ _id: outcome.studentRecord.schoolId });
            this.response.template = 'user_bind_success.html';
            this.response.body = {
                studentRecord: outcome.studentRecord,
                school,
                joinedGroupId: targetGroupId || null,
                wasAlreadyBound: true,
            };
            return;
        }
        if (outcome.kind === 'matched_other') {
            this.response.template = 'user_bind_landing.html';
            this.response.body = {
                token,
                signedIn: true,
                kind: tokenDoc.kind,
                school:
                    tokenDoc.kind === 'school'
                        ? await schoolsColl.findOne({ _id: tokenDoc.schoolId })
                        : (await userGroupsColl.findOne({ _id: tokenDoc.userGroupId })) && (await schoolsColl.findOne({ _id: targetSchoolId })),
                group: tokenDoc.kind === 'user_group' ? await userGroupsColl.findOne({ _id: tokenDoc.userGroupId }) : undefined,
                error: 'matched_other',
                errorMessage: `该学生身份已被其他账号绑定（UID ${outcome.boundToUid}）。如有错误请联系管理员。`,
            };
            return;
        }
        // no_match → submit a binding request automatically
        const req = await userBindModel.submitBindingRequest(domainId, this.user._id, targetSchoolId, studentIdInput, realNameInput, {
            sourceTokenId: token,
            targetUserGroupId: targetGroupId,
        });
        await OplogModel.log(this, 'userbind.request.from_token', {
            token,
            requestId: req._id,
            kind: tokenDoc.kind,
        });
        this.response.redirect = this.url('user_bind_applications');
    }
}

/**
 * /user/bind/claim — temp account claim, 2-step.
 *
 * Step 1 (GET / POST with action=lookup):
 *   - User enters studentId + realName
 *   - Server returns list of matching temp accounts + school candidates
 * Step 2 (POST with action=submit):
 *   - User picks one temp UID + school from dropdowns
 *   - Server creates a BindingRequest with claimTempUserId
 */
class UserBindClaimHandler extends Handler {
    async prepare() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
    }

    async get({ domainId }: { domainId: string }) {
        // Show step 1 form (no candidates yet).
        const { binding, lockedSchoolId } = await currentCanonicalBindingWithSchool(domainId, this.user._id);
        const lockedSchool = lockedSchoolId ? await userBindModel.getSchool(domainId, lockedSchoolId) : null;
        const schools = lockedSchoolId ? (lockedSchool ? [lockedSchool] : []) : await userBindModel.listSchools(domainId);
        this.response.template = 'user_bind_claim.html';
        this.response.body = {
            step: 1,
            schools,
            schoolLocked: !!lockedSchoolId,
            candidates: null,
            ...binding,
        };
    }

    @param('action', Types.String)
    @param('studentId', Types.String, true)
    @param('realName', Types.String, true)
    @param('tempUserId', Types.Int, true)
    @param('schoolId', Types.ObjectId, true)
    async post(
        { domainId }: { domainId: string },
        action: string,
        studentIdInput?: string,
        realNameInput?: string,
        tempUserId?: number,
        schoolId?: ObjectId,
    ) {
        if (action === 'lookup') {
            const sid = (studentIdInput || '').trim();
            const name = (realNameInput || '').trim();
            if (!sid || !name) throw new ValidationError('input', null, localizedErrorText`请填写学号和姓名`);
            const [candidates, { binding, lockedSchoolId }] = await Promise.all([
                userBindModel.findClaimCandidates(domainId, sid, name),
                currentCanonicalBindingWithSchool(domainId, this.user._id),
            ]);
            const lockedSchool = lockedSchoolId ? await userBindModel.getSchool(domainId, lockedSchoolId) : null;
            const schools = lockedSchoolId ? (lockedSchool ? [lockedSchool] : []) : await userBindModel.listSchools(domainId);
            this.response.template = 'user_bind_claim.html';
            this.response.body = {
                step: 2,
                schools,
                schoolLocked: !!lockedSchoolId,
                candidates,
                studentIdInput: sid,
                realNameInput: name,
                ...binding,
            };
            return;
        }
        if (action === 'submit') {
            if (!tempUserId || !schoolId || !studentIdInput || !realNameInput) {
                throw new ValidationError('input', null, localizedErrorText`请补全所有字段`);
            }
            const { lockedSchoolId } = await currentCanonicalBindingWithSchool(domainId, this.user._id);
            if (lockedSchoolId && !schoolId.equals(lockedSchoolId)) {
                throw new ValidationError('schoolId', null, localizedErrorText`学校参数无效`);
            }
            const req = await userBindModel.submitBindingRequest(domainId, this.user._id, schoolId, studentIdInput, realNameInput, {
                claimTempUserId: tempUserId,
            });
            await OplogModel.log(this, 'userbind.claim.submit', {
                requestId: req._id,
                tempUserId,
                schoolId,
            });
            this.response.redirect = this.url('user_bind_applications');
            return;
        }
        throw new ValidationError('action');
    }
}

// ─── Route registration ───────────────────────────────────────────────────

export function applyHandlers(ctx: Context) {
    // Admin
    ctx.Route('admin_userbind', '/admin/userbind', AdminOverviewHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_schools', '/admin/userbind/schools', AdminSchoolsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_school_detail', '/admin/userbind/schools/:schoolId', AdminSchoolDetailHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_groups', '/admin/userbind/groups', AdminGroupsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_group_detail', '/admin/userbind/groups/:groupId', AdminGroupDetailHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_students', '/admin/userbind/students', AdminStudentsHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_students_import', '/admin/userbind/students/import', AdminStudentImportHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_tokens', '/admin/userbind/tokens', AdminTokensHandler, PRIV.PRIV_EDIT_SYSTEM);
    ctx.Route('admin_userbind_requests', '/admin/userbind/requests', AdminRequestsHandler, PRIV.PRIV_EDIT_SYSTEM);

    // Student-facing — paths under /userbind/* to avoid clashing with /user/:uid (hydrooj core).
    ctx.Route('user_bind', '/userbind', UserBindHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_bind_applications', '/userbind/applications', UserBindApplicationsHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_bind_claim', '/userbind/claim', UserBindClaimHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('user_bind_landing', '/bind/:token', BindLandingHandler);

    // The pending count uses the exact same privilege gate as the approval
    // route. It is injected only into administrator HTML bootstraps so ordinary
    // users do not gain a request-volume side channel.
    ctx.on('handler/after', async (h) => {
        const handler = h as Handler;
        if (!handler.user?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM)) return;
        if (!h.response?.template || !h.response.body || typeof h.response.body !== 'object') return;
        const domainId = (h.args as any)?.domainId || (handler.domain as any)?._id || 'system';
        h.response.body.pendingBindingRequests = await bindingRequestsColl.countDocuments({
            domainId,
            status: 'pending',
        });
    });

    // 学号/姓名/学校只认 userbind。绑定状态对所有访客可见；
    // 身份字段仅登录用户可见，避免未登录爬成花名册。
    ctx.on('handler/after/UserDetail#get', async (h) => {
        if (
            h.response?.body?.isVirtualAccount === true ||
            (h.response?.body?.udoc as { isVirtual?: unknown } | undefined)?.isVirtual === true
        ) {
            return;
        }
        const uid = h.response?.body?.udoc?._id;
        if (typeof uid !== 'number') return;
        const domainId = (h.args as any)?.domainId || (h as Handler).domain?._id || 'system';
        const signedIn = !!(h as Handler).user?.hasPriv?.(PRIV.PRIV_USER_PROFILE);
        if (h.response.body.udoc && typeof h.response.body.udoc === 'object') {
            const udoc = h.response.body.udoc as { serialize: (handler: unknown) => Record<string, unknown> };
            h.response.body.udoc = stripLegacyProfileIdentity(udoc.serialize(h));
        }
        const student = await userBindModel.findStudentByUserId(domainId, uid);
        const school = signedIn && student ? await userBindModel.getSchool(domainId, student.schoolId) : null;
        h.response.body.studentBinding = buildBoundStudentView(student, school, signedIn);
    });

    ctx.on('handler/after/HomeSettings#get', async (h) => {
        const uid = (h as Handler).user?._id;
        if (typeof uid !== 'number' || uid <= 0) return;
        const domainId = (h.args as any)?.domainId || (h as Handler).domain?._id || 'system';
        if (h.response.body?.current && typeof h.response.body.current === 'object') {
            const current = h.response.body.current as { serialize: (handler: unknown) => Record<string, unknown> };
            h.response.body.current = stripLegacyProfileIdentity(current.serialize(h));
        }
        const student = await userBindModel.findStudentByUserId(domainId, uid);
        const school = student ? await userBindModel.getSchool(domainId, student.schoolId) : null;
        h.response.body.studentBinding = buildBoundStudentView(student, school, true);
    });

    ctx.on('handler/before-prepare', async (h) => {
        const handler = h as ForceBindHandler;
        const enabled = isForceBindEnabled(global.Hydro.model.system.get('userbind.forceBind'));
        const user = handler.user;
        const subject: ForceBindSubject = {
            uid: user?._id || 0,
            role: user?.role || 'default',
            isTemporary: userIsTemporary(user),
            isVirtual: userIsVirtual(user),
            hasEditSystem: !!user?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM),
            bound: false,
        };
        if (enabled && shouldForceBindSubject(subject)) {
            const domainId = handler.args?.domainId || handler.domain?._id || 'system';
            const student = await userBindModel.findStudentByUserId(domainId, subject.uid);
            subject.bound = !!student;
        }
        handler.forceBindRequired = enabled && shouldForceBindSubject(subject);
        const method = handler.request.method || 'GET';
        const accept = String(handler.request.headers?.accept || '');
        const action = decideForceBind({
            enabled,
            subject,
            path: handler.request.path || '/',
            method,
            wantsHtml: wantsForceBindHtml(method, accept, !!handler.request.json),
        });
        if (action === 'allow') return;
        if (action === 'redirect') {
            handler.response.status = 302;
            handler.response.template = null;
            handler.response.body = {};
            const domainId = handler.args?.domainId || handler.domain?._id || 'system';
            const signing = collectSigningReturnFromPath(handler.request.path || '/', domainId);
            const signingUrl = signing ? handler.url('collect_sign', { id: signing.path.split('/').at(-2) }) : undefined;
            handler.response.redirect = withCollectSigningReturn(handler.url('user_bind'), signingUrl);
            return 'cleanup';
        }
        throw new BindingRequiredError();
    });
}
