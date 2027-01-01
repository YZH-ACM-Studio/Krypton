import {
    isRecord,
    assertSetPublishable,
    contestBufferEndAt,
    currentDeadlineTerms,
    deadlineMode,
    parseSetConfig,
    readDeadlineTerms,
    type TeachType,
} from '@hydrooj/common';
import { randomUUID } from 'node:crypto';
import { Logger } from '@hydrooj/utils';
import { ObjectId } from 'mongodb';
import { localizedErrorText, PermissionError, ValidationError } from '../error';
import { allowsPostContestSubmit, allowsPostContestView } from '../lib/contest-correction';
import { assertUnrankRosterCanEnable, readUnrankRoster } from '../lib/contest-unrank-roster';
import { rejectSetConfigError } from '../lib/set-config-error';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import {
    deadlineAfterSwitch,
    legacyDeadlineSettings,
    planLegacyDeadline,
    parseSetBasicInfo,
    planSetSettingsUpdate,
    postedSetBufferOptions,
    postedSetContestOptions,
    setBasicInfo,
    setContestOptions,
    setPostExamBufferOptions,
} from '../lib/set-settings-edit';
import { loadSetPublishFacts } from '../lib/set-publish-facts';
import { liveRawMaxFromPublishFacts, refreshSetPointsRawMax } from '../lib/set-publication';
import { withContestTeamBoundary } from '../model/contest-team-gate';
import { getParticipationMode, teamModeClearConfirmation } from '../model/contest-participation';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import { assertTeachCapability, assertTeachView } from '../lib/teach-access';
import {
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    parseGroupIdList,
    type GroupRefView,
} from '../lib/user-group-attach';
import { resolveStaffSchoolScope } from '../lib/staff-school-scope';
import { studentDirectory, StudentDirectoryUnavailableError } from '../service/student-directory';
import type { Tdoc } from '../interface';
import type { RoundDoc } from '../model/set-round';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import * as document from '../model/document';
import * as oplog from '../model/oplog';
import db from '../service/db';
import * as setting from '../model/setting';
import { Handler, param, Types } from '../service/server';
import { saveContestVisibility } from './contest';

const logger = new Logger('set-settings');

function examControlModel() {
    return require('../model/exam-control') as typeof import('../model/exam-control');
}

const AUDIENCE_KEYS = [
    'participantScopeMode',
    'participantGroupIds',
    'participantSchoolIds',
    '_code',
    'participationMode',
    'participationRevision',
    'teamModeClearConfirmation',
] as const;

export interface SetSettingsSchoolOption {
    _id: string;
    name: string;
    attachable: boolean;
}

export interface SetSettingsAudienceView {
    participantScopeMode: 'none' | 'groups' | 'schools';
    participantGroupIds: string[];
    participantSchoolIds: string[];
    _code: string;
    participationMode: 'individual' | 'team';
    participationRevision: number;
    activeTeamCount: number;
    teamModeClearConfirmation: string;
}

function setGroupsUnrestricted(
    actor: { hasPriv(...priv: number[]): boolean; hasPerm?: (...perm: bigint[]) => boolean },
    type: TeachType,
): boolean {
    if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return true;
    if (typeof actor.hasPerm !== 'function') return false;
    if (type === 'homework') return actor.hasPerm(PERM.PERM_EDIT_HOMEWORK);
    return actor.hasPerm(PERM.PERM_EDIT_CONTEST);
}

function readLegacyAssign(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

function storedParticipantGroupIds(raw: unknown): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
    return raw.map((groupId) => {
        if (groupId instanceof ObjectId) return groupId;
        throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
    });
}

function storedParticipantSchoolIds(raw: unknown): ObjectId[] {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
    return raw.map((schoolId) => {
        if (schoolId instanceof ObjectId) return schoolId;
        throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
    });
}

function storedScopeMode(tdoc: Pick<Tdoc, 'participantScopeMode'>): 'none' | 'groups' | 'schools' {
    if (tdoc.participantScopeMode === 'groups' || tdoc.participantScopeMode === 'schools') return tdoc.participantScopeMode;
    return 'none';
}

function parseSchoolIdList(field: string, raw: unknown): ObjectId[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
    const seen = new Set<string>();
    const ids: ObjectId[] = [];
    for (const value of raw) {
        if (typeof value !== 'string') throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
        const trimmed = value.trim();
        if (!trimmed) continue;
        if (!ObjectId.isValid(trimmed) || new ObjectId(trimmed).toHexString() !== trimmed.toLowerCase()) {
            throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
        }
        const id = new ObjectId(trimmed);
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        ids.push(id);
    }
    return ids;
}

function dedupeObjectIds(ids: readonly ObjectId[]): ObjectId[] {
    const seen = new Set<string>();
    const result: ObjectId[] = [];
    for (const id of ids) {
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        result.push(id);
    }
    return result;
}

function mergeGroupViews(available: readonly GroupRefView[], referenced: readonly GroupRefView[]): GroupRefView[] {
    return [...new Map([...available, ...referenced].map((group) => [group._id, group])).values()];
}

async function loadEditableSchools(
    domainId: string,
    actor: { _id: number; parentSchoolId?: ObjectId[] },
    savedSchoolIds: readonly ObjectId[],
    unrestricted: boolean,
    required: boolean,
): Promise<SetSettingsSchoolOption[]> {
    let schools;
    try {
        schools = await studentDirectory().listSchools(domainId);
    } catch (error) {
        if (error instanceof StudentDirectoryUnavailableError && !required) return [];
        throw error;
    }
    if (unrestricted) {
        return schools.map((school) => ({
            _id: school._id.toHexString(),
            name: school.name,
            attachable: true,
        }));
    }
    const scopeIds = await resolveStaffSchoolScope(domainId, actor, { schools });
    const scopeSet = new Set(scopeIds.map((id) => id.toHexString()));
    const savedSet = new Set(savedSchoolIds.map((id) => id.toHexString()));
    return schools
        .filter((school) => {
            const hex = school._id.toHexString();
            return scopeSet.has(hex) || savedSet.has(hex);
        })
        .map((school) => {
            const hex = school._id.toHexString();
            return {
                _id: hex,
                name: school.name,
                attachable: scopeSet.has(hex),
            };
        });
}

async function assertSchoolsAttachable(
    domainId: string,
    actor: { _id: number; parentSchoolId?: ObjectId[] },
    opts: { field: string; previous: readonly ObjectId[]; next: readonly ObjectId[]; unrestricted: boolean },
): Promise<void> {
    if (!opts.next.length) return;
    const schools = await studentDirectory().listSchools(domainId);
    const existing = new Map(schools.map((school) => [school._id.toHexString(), school]));
    const previousSet = new Set(opts.previous.map((id) => id.toHexString()));
    const scopeSet = opts.unrestricted
        ? null
        : new Set((await resolveStaffSchoolScope(domainId, actor, { schools })).map((id) => id.toHexString()));
    for (const id of opts.next) {
        const hex = id.toHexString();
        if (!existing.has(hex)) {
            throw new ValidationError(opts.field, null, localizedErrorText`所选学校不存在或已被删除，请先移除后再保存`);
        }
        if (previousSet.has(hex)) continue;
        if (scopeSet !== null && !scopeSet.has(hex)) {
            throw new ValidationError(opts.field, null, localizedErrorText`你只能选择自己所属的学校`);
        }
    }
}

async function loadActiveTeamCount(domainId: string, tid: ObjectId, participationMode: 'individual' | 'team'): Promise<number> {
    if (participationMode !== 'team') return 0;
    return db.collection('contest.teams').countDocuments({ domainId, contestId: tid, active: true });
}

function buildAudienceView(tdoc: Tdoc, activeTeamCount: number): SetSettingsAudienceView {
    const participationMode = getParticipationMode(tdoc);
    const participationRevision = tdoc.participationRevision ?? 0;
    return {
        participantScopeMode: storedScopeMode(tdoc),
        participantGroupIds: storedParticipantGroupIds(tdoc.participantGroupIds).map((id) => id.toHexString()),
        participantSchoolIds: storedParticipantSchoolIds(tdoc.participantSchoolIds).map((id) => id.toHexString()),
        _code: tdoc._code ?? '',
        participationMode,
        participationRevision,
        activeTeamCount,
        teamModeClearConfirmation: activeTeamCount > 0 ? teamModeClearConfirmation(tdoc.docId, participationRevision) : '',
    };
}

function parsePostedAudience(
    raw: unknown,
    type: TeachType,
    tdoc: Tdoc,
): {
    participantScopeMode: 'none' | 'groups' | 'schools';
    participantGroupIds: ObjectId[];
    participantSchoolIds: ObjectId[];
    _code?: string;
    participationMode?: 'individual' | 'team';
    expectedParticipationRevision?: number;
    teamModeClearConfirmation?: string;
} {
    if (!isRecord(raw)) {
        throw new ValidationError('audience', null, localizedErrorText`参与范围参数无效。`);
    }
    for (const key of Object.keys(raw)) {
        if (!(AUDIENCE_KEYS as readonly string[]).includes(key)) {
            throw new ValidationError('audience', null, localizedErrorText`参与范围包含未知字段。`);
        }
    }
    const mode = raw.participantScopeMode;
    if (mode !== 'none' && mode !== 'groups' && mode !== 'schools') {
        throw new ValidationError('participantScopeMode', null, localizedErrorText`参与范围模式无效。`);
    }
    if (type === 'homework' && mode !== 'groups') {
        throw new ValidationError('participantScopeMode', null, localizedErrorText`作业必须指定至少一个用户组`);
    }
    let participantGroupIds: ObjectId[] = [];
    let participantSchoolIds: ObjectId[] = [];
    if (mode === 'groups') {
        if (raw.participantGroupIds !== undefined && !Array.isArray(raw.participantGroupIds)) {
            throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
        }
        const rawGroupIds = (raw.participantGroupIds ?? []) as string[];
        participantGroupIds = parseGroupIdList('participantGroupIds', rawGroupIds);
        if (type === 'homework' && participantGroupIds.length === 0) {
            throw new ValidationError('participantGroupIds', null, localizedErrorText`作业必须指定至少一个用户组`);
        }
        if (type !== 'homework' && rawGroupIds.length > 0 && participantGroupIds.length === 0) {
            throw new ValidationError('participantGroupIds', null, localizedErrorText`用户组参数无效`);
        }
    } else if (mode === 'schools') {
        participantSchoolIds = parseSchoolIdList('participantSchoolIds', raw.participantSchoolIds);
        if (Array.isArray(raw.participantSchoolIds) && raw.participantSchoolIds.length > 0 && participantSchoolIds.length === 0) {
            throw new ValidationError('participantSchoolIds', null, localizedErrorText`学校参数无效`);
        }
    }
    let _code: string | undefined;
    if (Object.hasOwn(raw, '_code')) {
        if (typeof raw._code !== 'string') {
            throw new ValidationError('_code', null, localizedErrorText`邀请码必须是文本。`);
        }
        if (type === 'homework' && raw._code !== '') {
            throw new ValidationError('_code', null, localizedErrorText`作业不支持邀请码。`);
        }
        _code = raw._code;
    }
    let participationMode: 'individual' | 'team' | undefined;
    let expectedParticipationRevision: number | undefined;
    let clearConfirmation: string | undefined;
    if (Object.hasOwn(raw, 'participationMode') && raw.participationMode !== undefined) {
        if (raw.participationMode !== 'individual' && raw.participationMode !== 'team') {
            throw new ValidationError('participationMode', null, localizedErrorText`参赛方式无效。`);
        }
        if (type === 'homework' && raw.participationMode !== 'individual') {
            throw new ValidationError('participationMode', null, localizedErrorText`作业不支持组队参赛。`);
        }
        participationMode = raw.participationMode;
        if (Object.hasOwn(raw, 'participationRevision') && raw.participationRevision !== undefined) {
            if (typeof raw.participationRevision !== 'number' || !Number.isSafeInteger(raw.participationRevision) || raw.participationRevision < 0) {
                throw new ValidationError('participationRevision', null, localizedErrorText`参赛方式版本无效。`);
            }
            expectedParticipationRevision = raw.participationRevision;
        } else {
            expectedParticipationRevision = tdoc.participationRevision ?? 0;
        }
        if (Object.hasOwn(raw, 'teamModeClearConfirmation') && raw.teamModeClearConfirmation !== undefined) {
            if (typeof raw.teamModeClearConfirmation !== 'string') {
                throw new ValidationError('teamModeClearConfirmation', null, localizedErrorText`清空队伍确认码无效。`);
            }
            clearConfirmation = raw.teamModeClearConfirmation;
        }
    }
    return {
        participantScopeMode: mode,
        participantGroupIds,
        participantSchoolIds,
        ...(_code !== undefined ? { _code } : {}),
        ...(participationMode !== undefined ? { participationMode, expectedParticipationRevision, teamModeClearConfirmation: clearConfirmation } : {}),
    };
}

function postedSettings(handler: Handler, fallback?: unknown): unknown {
    const body = handler.request?.body;
    if (isRecord(body) && Object.hasOwn(body, 'settings')) return body.settings;
    if (isRecord(handler.args) && Object.hasOwn(handler.args, 'settings')) return handler.args.settings;
    if (fallback !== undefined) return fallback;
    throw new ValidationError('settings', null, localizedErrorText`请求参数无效。`);
}

function storedConfig(doc: unknown): unknown {
    if (!isRecord(doc)) return undefined;
    return doc.setConfig;
}

function parsePostedBufferOptions(
    body: Record<string, unknown>,
    doc: Pick<Tdoc, 'entryMode' | 'postExamBufferMinutes' | 'clientLoginBlockAfterMinutes' | 'endAt'>,
) {
    let bufferOptions;
    try {
        bufferOptions = postedSetBufferOptions(body, doc.entryMode);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        if (error.message.startsWith('exam_control_buffer_mode_mismatch:web_on_client')) {
            throw new ValidationError(
                'postExamBufferMinutes',
                null,
                localizedErrorText`要求使用考试客户端的场次请直接设置「考后封锁与缓冲（分钟）」。`,
            );
        }
        if (error.message.startsWith('exam_control_buffer_mode_mismatch:client_on_web')) {
            throw new ValidationError(
                'clientLoginBlockAfterMinutes',
                null,
                localizedErrorText`普通网页场次请设置「考后缓冲（分钟）」。`,
            );
        }
        if (error.message === 'exam_control_buffer_invalid') {
            throw new ValidationError('postExamBufferMinutes', null, localizedErrorText`考后缓冲或封锁时长必须是非负整数分钟。`);
        }
        if (error.message === 'exam_control_buffer_overflow') {
            throw new ValidationError('postExamBufferMinutes', null, localizedErrorText`考后缓冲或封锁时长过大，已超出有效时间范围。`);
        }
        throw error;
    }
    if (doc.endAt instanceof Date) {
        try {
            contestBufferEndAt(doc.endAt, {
                entryMode: doc.entryMode,
                postExamBufferMinutes: bufferOptions.postExamBufferMinutes ?? doc.postExamBufferMinutes,
                clientLoginBlockAfterMinutes: bufferOptions.clientLoginBlockAfterMinutes ?? doc.clientLoginBlockAfterMinutes,
            });
        } catch (error) {
            if (error instanceof TypeError && (error.message === 'exam_control_time_invalid' || error.message === 'exam_control_buffer_invalid')) {
                throw new ValidationError('postExamBufferMinutes', null, localizedErrorText`考后缓冲或封锁时长过大，已超出有效时间范围。`);
            }
            throw error;
        }
    }
    return bufferOptions;
}

class SetSettingsHandler extends Handler {
    private async writeSettings(loaded: { domainId: string; id: ObjectId; tdoc: Tdoc }, patch: Partial<Tdoc>, options?: Parameters<typeof contest.edit>[3]) {
        const { domainId, id, tdoc } = loaded;
        const endAt = patch.endAt ?? tdoc.endAt;
        const persist = async (visibility: Partial<Tdoc>) => {
            await contest.edit(domainId, id, { ...patch, ...visibility }, options);
            return id;
        };
        if (tdoc.autoHide && endAt instanceof Date && (patch.endAt || tdoc.autoHidePendingPids?.length)) {
            await saveContestVisibility(this, tdoc, tdoc.pids, persist, { autoHide: true, endAt });
        } else {
            await persist({});
        }
    }

    async load(typeRaw: string, idRaw: string, mode: 'view' | 'edit' = 'edit') {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        if (type === 'practice') throw new ValidationError('type', null, localizedErrorText`练习不能在这里改设置。`);
        const id = teachRouteId(idRaw);
        const tdoc = mode === 'view'
            ? (await assertTeachView(domainId, this.user, type, id)).doc as Tdoc
            : await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有修改这个题目集设置的权限。') as Tdoc;
        return { domainId, type, id, tdoc };
    }

    async clearLegacyAssign(typeRaw: string, idRaw: string) {
        const loaded = await this.load(typeRaw, idRaw, 'edit');
        const previousAssign = readLegacyAssign(loaded.tdoc.assign);
        await contest.edit(loaded.domainId, loaded.id, { assign: [] });
        await oplog.log(this, 'teach.clear_legacy_assign', {
            domainId: loaded.domainId,
            tid: loaded.id,
            teachType: loaded.type,
            previousAssign,
        });
        logger.info(
            'legacy assign cleared domain=%s tid=%s type=%s actor=%d count=%d',
            loaded.domainId,
            loaded.id.toHexString(),
            loaded.type,
            this.user._id,
            previousAssign.length,
        );
        this.response.template = null;
        this.response.body = { legacyAssign: [], clearedCount: previousAssign.length };
    }

    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const loaded = await this.load(typeRaw, idRaw, 'view');
        const legacyAssign = readLegacyAssign(loaded.tdoc.assign);
        if (loaded.tdoc.setConfig === undefined && (loaded.type === 'homework' || loaded.type === 'exam')) {
            const { revision, late } = legacyDeadlineSettings(loaded.tdoc);
            const buffer = setPostExamBufferOptions(loaded.tdoc);
            this.response.template = null;
            this.response.body = {
                revision,
                pending: !!loaded.tdoc.statusRecalcToken,
                late: currentDeadlineTerms(late),
                beginAt: loaded.tdoc.beginAt,
                endAt: loaded.tdoc.endAt,
                legacyAssign,
                ...buffer,
                allowPostContestView: allowsPostContestView(loaded.tdoc),
                allowPostContestSubmit: allowsPostContestSubmit(loaded.tdoc),
            };
            return;
        }
        let config;
        try {
            config = parseSetConfig(storedConfig(loaded.tdoc));
        } catch (error) {
            rejectSetConfigError('setConfig', error);
        }
        this.response.template = null;
        const unrestricted = setGroupsUnrestricted(this.user, loaded.type);
        const participantGroupIds = storedParticipantGroupIds(loaded.tdoc.participantGroupIds);
        const authGroupIds = (config.settings.authorization?.groups ?? []).map((group) => new ObjectId(group.groupId));
        const referencedGroupIds = dedupeObjectIds([...participantGroupIds, ...authGroupIds]);
        const storedSchoolIds = storedParticipantSchoolIds(loaded.tdoc.participantSchoolIds);
        const participationMode = getParticipationMode(loaded.tdoc);
        const [available, referenced, schools, activeTeamCount] = await Promise.all([
            listAttachableGroups(loaded.domainId, this.user, { unrestricted }),
            describeGroupRefs(loaded.domainId, this.user, referencedGroupIds, { unrestricted }),
            loaded.type === 'homework'
                ? Promise.resolve<SetSettingsSchoolOption[]>([])
                : loadEditableSchools(
                      loaded.domainId,
                      this.user,
                      storedSchoolIds,
                      unrestricted,
                      loaded.tdoc.participantScopeMode === 'schools',
                  ),
            loadActiveTeamCount(loaded.domainId, loaded.id, participationMode),
        ]);
        const groups = mergeGroupViews(available, referenced);
        const buffer = setPostExamBufferOptions({
            ...loaded.tdoc,
            entryMode: participationMode === 'team' ? 'client_required' : loaded.tdoc.entryMode,
        });
        this.response.body = {
            basic: setBasicInfo(loaded.tdoc),
            settings: config.settings,
            revision: config.revision,
            purpose: config.purpose,
            rule: loaded.tdoc.rule,
            langs: loaded.tdoc.langs ?? [],
            languageOptions: Object.entries(setting.langs)
                .filter(([, lang]) => !lang.disabled && !lang.hidden)
                .map(([value, lang]) => ({ value, label: lang.display || value })),
            groups,
            schools,
            audience: buildAudienceView(loaded.tdoc, activeTeamCount),
            legacyAssign,
            lockAt: loaded.tdoc.lockAt?.toISOString() ?? null,
            ...buffer,
            ...setContestOptions(loaded.tdoc),
        };
    }

    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const tid = teachRouteId(idRaw);
        const body = isRecord(this.request?.body) ? this.request.body : this.args;
        if (isRecord(body) && body.operation === 'clear_legacy_assign') {
            return withContestEditBoundary(this.domain._id, tid, () =>
                withContestTeamBoundary(this.domain._id, tid, () => this.clearLegacyAssign(typeRaw, idRaw)),
            );
        }
        return withContestEditBoundary(this.domain._id, tid, () =>
            withContestTeamBoundary(this.domain._id, tid, () => this.saveSettings(typeRaw, idRaw)),
        );
    }

    async saveSettings(typeRaw: string, idRaw: string) {
        const loaded = await this.load(typeRaw, idRaw);
        const body = isRecord(this.request.body) ? this.request.body : this.args;
        const expectedRevision = body.expectedRevision;
        if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision)) {
            throw new ValidationError('expectedRevision', null, localizedErrorText`设置版本无效，请刷新后再保存。`);
        }
        const now = new Date();
        if (loaded.tdoc.setConfig === undefined && (loaded.type === 'homework' || loaded.type === 'exam')) {
            const before = legacyDeadlineSettings(loaded.tdoc);
            const pending = loaded.tdoc.statusRecalcToken;
            const bufferOptions = parsePostedBufferOptions(body, loaded.tdoc);
            let contestOptions;
            try {
                contestOptions = postedSetContestOptions(body);
            } catch (error) {
                if (!(error instanceof TypeError)) throw error;
                throw new ValidationError('contestOptions', null, localizedErrorText`比赛设置必须是布尔值。`);
            }
            let changes: ReturnType<typeof planLegacyDeadline>;
            try {
                const next = Object.hasOwn(body, 'late') ? readDeadlineTerms(body.late) : currentDeadlineTerms(before.late);
                const hasExtraEdits = Object.keys(bufferOptions).length > 0 || Object.keys(contestOptions).length > 0;
                const retry = pending && !hasExtraEdits && before.revision === expectedRevision + 1
                    && JSON.stringify(currentDeadlineTerms(before.late)) === JSON.stringify(next);
                changes = retry ? { legacyDeadline: before, endAt: loaded.tdoc.endAt }
                    : planLegacyDeadline(loaded.tdoc, next, expectedRevision, now);
            } catch (error) { rejectSetConfigError('setConfig', error); }
            const regrade = before.late.enabled && changes.legacyDeadline.late.enabled
                && JSON.stringify(currentDeadlineTerms(before.late)) !== JSON.stringify(currentDeadlineTerms(changes.legacyDeadline.late));
            const token = pending ?? (regrade ? randomUUID() : undefined);
            const legacyPatch: Partial<Tdoc> = {
                ...changes,
                ...contestOptions,
                ...bufferOptions,
                ...(token ? { statusRecalcToken: token } : {}),
            };
            const savedLegacyDoc: Tdoc = { ...loaded.tdoc, ...legacyPatch };
            if (changes.legacyDeadline.revision !== before.revision || Object.keys(bufferOptions).length > 0 || Object.keys(contestOptions).length > 0) {
                await examControlModel().latchContestFeedbackBeforeSettingsChange(loaded.domainId, loaded.id, loaded.tdoc, now);
                await this.writeSettings(loaded, legacyPatch);
                await examControlModel().latchContestFeedbackAfterSettingsChange(loaded.domainId, loaded.id, savedLegacyDoc, now);
            }
            logger.info(
                'legacy deadline updated domain=%s tid=%s mode=%s revision=%d buffer=%j options=%j',
                loaded.domainId,
                loaded.id,
                deadlineMode(changes.legacyDeadline.late),
                changes.legacyDeadline.revision,
                bufferOptions,
                Object.keys(contestOptions),
            );
            if (token) {
                await contest.recalcStatus(loaded.domainId, loaded.id);
                await document.coll.updateOne({ domainId: loaded.domainId, docType: document.TYPE_CONTEST, docId: loaded.id, statusRecalcToken: token },
                    { $unset: { statusRecalcToken: '' } });
            }
            this.response.template = null;
            this.response.body = {
                revision: changes.legacyDeadline.revision,
                late: currentDeadlineTerms(changes.legacyDeadline.late),
                beginAt: loaded.tdoc.beginAt,
                endAt: changes.endAt,
                legacyAssign: readLegacyAssign(loaded.tdoc.assign),
                ...setPostExamBufferOptions(savedLegacyDoc),
                allowPostContestView: allowsPostContestView(savedLegacyDoc),
                allowPostContestSubmit: allowsPostContestSubmit(savedLegacyDoc),
            };
            return;
        }
        const beforeConfig = parseSetConfig(storedConfig(loaded.tdoc));
        const before = beforeConfig.settings;
        const hasAudience = Object.hasOwn(body, 'audience');
        const settings = postedSettings(this, hasAudience ? before : undefined);
        const unrestricted = setGroupsUnrestricted(this.user, loaded.type);
        const basic = Object.hasOwn(body, 'basic') ? parseSetBasicInfo(body.basic) : null;
        const basicPatch: Partial<Tdoc> = {};
        if (basic) {
            const existingMaintainer = Array.isArray(loaded.tdoc.maintainer) ? loaded.tdoc.maintainer : [];
            const maintainerChanged = basic.maintainer.length !== existingMaintainer.length
                || basic.maintainer.some((uid, index) => uid !== existingMaintainer[index]);
            if (maintainerChanged) {
                throw new ValidationError('maintainer', null, localizedErrorText`题目集的维护者无效。`);
            }
            const { beginAt, endAt, maintainer: _omitMaintainer, ...metadata } = basic;
            Object.assign(basicPatch, metadata);
            if (beginAt !== null && endAt !== null) {
                basicPatch.beginAt = new Date(beginAt);
                basicPatch.endAt = new Date(endAt);
            } else if (loaded.tdoc.beginAt || loaded.tdoc.endAt || beforeConfig.publication === 'published') {
                throw new ValidationError('beginAt', 'endAt', localizedErrorText`请填写完整的开放和结束时间。`);
            }
        }
        let parsedAudience: ReturnType<typeof parsePostedAudience> | null = null;
        const audiencePatch: Partial<Tdoc> = {};
        if (hasAudience) {
            parsedAudience = parsePostedAudience(body.audience, loaded.type, loaded.tdoc);
            if (parsedAudience.participantScopeMode === 'groups') {
                const previousGroups = storedParticipantGroupIds(loaded.tdoc.participantGroupIds);
                await assertGroupsAttachable(loaded.domainId, this.user, {
                    field: 'participantGroupIds',
                    previous: previousGroups,
                    next: parsedAudience.participantGroupIds,
                    unrestricted,
                });
            } else if (parsedAudience.participantScopeMode === 'schools') {
                const previousSchools = storedParticipantSchoolIds(loaded.tdoc.participantSchoolIds);
                await assertSchoolsAttachable(loaded.domainId, this.user, {
                    field: 'participantSchoolIds',
                    previous: previousSchools,
                    next: parsedAudience.participantSchoolIds,
                    unrestricted,
                });
            }
            audiencePatch.participantScopeMode = parsedAudience.participantScopeMode;
            audiencePatch.participantGroupIds = parsedAudience.participantGroupIds;
            audiencePatch.participantSchoolIds = parsedAudience.participantSchoolIds;
            if (parsedAudience._code !== undefined) audiencePatch._code = parsedAudience._code;
            if (parsedAudience.participationMode !== undefined) audiencePatch.participationMode = parsedAudience.participationMode;
            audiencePatch.setAudienceConfirmed = true;
        }
        const candidate: Tdoc = { ...loaded.tdoc, ...basicPatch, ...audiencePatch };
        const effectiveParticipationMode = getParticipationMode(candidate);
        const effectiveEntryMode: Tdoc['entryMode'] = effectiveParticipationMode === 'team' ? 'client_required' : candidate.entryMode;
        const bufferOptions = parsePostedBufferOptions(body, { ...candidate, entryMode: effectiveEntryMode });
        let lockAt = loaded.tdoc.lockAt ?? null;
        if (Object.hasOwn(body, 'lockAt')) {
            if (body.lockAt === null) lockAt = null;
            else if (typeof body.lockAt === 'string') {
                lockAt = new Date(body.lockAt);
                if (!Number.isFinite(lockAt.getTime()) || !(candidate.beginAt instanceof Date) || !(candidate.endAt instanceof Date)
                    || lockAt < candidate.beginAt || lockAt >= candidate.endAt) {
                    throw new ValidationError('lockAt', null, localizedErrorText`封榜时间必须在开放时间内。`);
                }
            } else throw new ValidationError('lockAt');
        }
        if (lockAt && (!(candidate.beginAt instanceof Date) || !(candidate.endAt instanceof Date)
            || lockAt < candidate.beginAt || lockAt >= candidate.endAt)) {
            throw new ValidationError('lockAt', null, localizedErrorText`封榜时间必须在开放时间内。`);
        }
        let contestOptions;
        try {
            contestOptions = postedSetContestOptions(body);
        } catch (error) {
            if (!(error instanceof TypeError)) throw error;
            throw new ValidationError('contestOptions', null, localizedErrorText`比赛设置必须是布尔值。`);
        }
        const roundCount = await db.collection('contest.rounds').countDocuments({ domainId: loaded.domainId, tid: loaded.id });
        let clearPoints = false;
        let refreshedSetPoints: Tdoc['setPoints'];
        let result;
        try {
            result = planSetSettingsUpdate(storedConfig(loaded.tdoc), settings, roundCount, expectedRevision,
                { beginAt: candidate.beginAt, endAt: candidate.endAt, participationMode: effectiveParticipationMode }, now);
            if (candidate.entryMode !== 'client_required' && candidate.endAt && result.setConfig.purpose !== 'contest' && before.late.enabled && !result.setConfig.settings.late.enabled
                && candidate.endAt.getTime() === loaded.tdoc.endAt.getTime()) {
                candidate.endAt = deadlineAfterSwitch(before.late, result.setConfig.settings.late, candidate.endAt, now);
                basicPatch.endAt = candidate.endAt;
                if (lockAt && lockAt >= candidate.endAt) {
                    if (+lockAt !== loaded.tdoc.lockAt?.getTime()) throw new ValidationError('lockAt', null, localizedErrorText`封榜时间必须早于截止时间。`);
                    lockAt = null;
                }
            }
            clearPoints = before.codePolicy !== 'acm' && result.setConfig.settings.codePolicy === 'acm';
            if (clearPoints) {
                // The exclusion flags live in setPoints. Dropping them would put withdrawn questions back on the paper.
                if (candidate.pids.some((pid) => candidate.setPoints?.[pid]?.excluded)) {
                    throw new ValidationError('setPoints', null, localizedErrorText`请先在组卷页恢复已剔除的题目，或将其移出题单，再切换到 ACM 计分。`);
                }
                if ((candidate.pids.length || candidate.setTargetScore != null) && body.confirmClearPointsRevision !== beforeConfig.revision) {
                    throw new ValidationError('confirmClearPointsRevision', null, localizedErrorText`请核对当前试卷并确认清除配分和目标总分，再切换到 ACM 计分。`);
                }
                delete candidate.setPoints;
                delete candidate.setTargetScore;
            }
            if (result.setConfig.publication === 'published') {
                const { draw, retake } = result.setConfig.settings;
                const issued = roundCount > 0 && draw.enabled && draw.redrawEachRound && !draw.allowRepeatAcrossRounds
                    && retake.extra !== before.retake.extra && retake.extra > 0
                    ? await db.collection<RoundDoc>('contest.rounds').find({ domainId: loaded.domainId, tid: loaded.id },
                        { projection: { participantKey: 1, roundNo: 1, paperPids: 1 } }).toArray()
                    : [];
                const publishFacts = await loadSetPublishFacts(candidate, result.setConfig, { previous: loaded.tdoc, issued });
                assertSetPublishable(result.setConfig, publishFacts);
                if (roundCount === 0 && !clearPoints && result.setConfig.settings.codePolicy !== 'acm' && candidate.setPoints) {
                    const nextPoints = refreshSetPointsRawMax(candidate.setPoints, liveRawMaxFromPublishFacts(candidate, publishFacts));
                    if (nextPoints) {
                        refreshedSetPoints = nextPoints;
                        candidate.setPoints = nextPoints;
                    }
                }
            }
        } catch (error) {
            rejectSetConfigError('setConfig', error);
        }
        const after = result.setConfig.settings;
        const authChanged = JSON.stringify(before.authorization) !== JSON.stringify(after.authorization);
        if (authChanged) {
            await assertGroupsAttachable(loaded.domainId, this.user, {
                field: 'authorization.groups',
                unrestricted,
                previous: (before.authorization?.groups ?? []).map((group) => new ObjectId(group.groupId)),
                next: (after.authorization?.groups ?? []).map((group) => new ObjectId(group.groupId)),
            });
        }
        const effectiveScopeMode = storedScopeMode(candidate);
        if ((hasAudience || authChanged) && effectiveScopeMode === 'groups' && after.authorization?.groups?.length) {
            const allowedScopeSet = new Set(storedParticipantGroupIds(candidate.participantGroupIds).map((id) => id.toHexString()));
            const stray = after.authorization.groups.find((entry) => !allowedScopeSet.has(entry.groupId));
            if (stray) {
                throw new ValidationError(
                    'authorization.groups',
                    null,
                    localizedErrorText`分组权限中包含不在参与范围内的用户组，请先清理后再保存。`,
                );
            }
        }
        let langs = loaded.tdoc.langs ?? [];
        if (Object.hasOwn(body, 'langs')) {
            if (!Array.isArray(body.langs) || body.langs.some((value) => typeof value !== 'string' || !setting.langs[value] || setting.langs[value].disabled || setting.langs[value].hidden)
                || new Set(body.langs).size !== body.langs.length) throw new ValidationError('langs', null, localizedErrorText`编译器选择无效。`);
            langs = body.langs;
        }
        const scheduleChanged = candidate.beginAt?.getTime() !== loaded.tdoc.beginAt?.getTime()
            || candidate.endAt?.getTime() !== loaded.tdoc.endAt?.getTime();
        const needsRecalc = Boolean(loaded.tdoc.statusRecalcToken) || (roundCount > 0 && (scheduleChanged || JSON.stringify(before.late) !== JSON.stringify(after.late)
            || before.retake.pick !== after.retake.pick || before.retake.passScore !== after.retake.passScore));
        const lockChanged = (loaded.tdoc.lockAt?.getTime() ?? null) !== (lockAt?.getTime() ?? null);
        const participationChanged = parsedAudience?.participationMode !== undefined
            && parsedAudience.participationMode !== getParticipationMode(loaded.tdoc);
        if (readUnrankRoster(loaded.tdoc).kind !== 'off') {
            let effectiveRosterRule: string = result.setConfig.purpose;
            if (result.setConfig.purpose === 'contest') {
                effectiveRosterRule = result.setConfig.settings.codePolicy === 'acm'
                    ? 'acm'
                    : result.setConfig.settings.codePolicy === 'highest'
                        ? 'ioi'
                        : result.setConfig.purpose;
            }
            try {
                assertUnrankRosterCanEnable(effectiveRosterRule, effectiveParticipationMode);
            } catch (error) {
                if (error instanceof ValidationError) {
                    throw new ValidationError('rule', null, localizedErrorText`这场比赛已打开指定打星名单，请先关闭后再修改赛制或参赛方式。`);
                }
                throw error;
            }
        }
        const existingTeamBatchId = loaded.tdoc.teamBatchId ? new ObjectId(loaded.tdoc.teamBatchId) : null;
        const existingPlannedTeamBatchId = loaded.tdoc.plannedTeamBatchId ? new ObjectId(loaded.tdoc.plannedTeamBatchId) : null;
        const shouldUnbindPlannedTeamBatch = Boolean(
            participationChanged
            && parsedAudience?.participationMode === 'individual'
            && !existingTeamBatchId
            && existingPlannedTeamBatchId,
        );
        if (shouldUnbindPlannedTeamBatch) {
            const contestTeamBatch = require('../model/contest-team-batch') as typeof import('../model/contest-team-batch');
            if (!contestTeamBatch.canManageTeamBatches(this.user)) {
                throw new PermissionError(PERM.PERM_EDIT_CONTEST);
            }
        }
        const patch = {
            ...basicPatch,
            ...audiencePatch,
            lockAt,
            langs,
            ...result,
            ...(refreshedSetPoints ? { setPoints: refreshedSetPoints } : {}),
            ...contestOptions,
            ...bufferOptions,
            ...(lockChanged ? { unlocked: false } : {}),
            ...(needsRecalc ? { statusRecalcToken: randomUUID() } : {}),
        };
        const editOptions = {
            ...(clearPoints ? { unset: { setPoints: true as const, setTargetScore: true as const } } : {}),
            ...(participationChanged
                ? {
                      actor: this.user,
                      expectedParticipationRevision: parsedAudience!.expectedParticipationRevision ?? (loaded.tdoc.participationRevision ?? 0),
                      teamModeClearConfirmation: parsedAudience!.teamModeClearConfirmation ?? '',
                  }
                : {}),
        };
        const shouldLatchBefore = beforeConfig.publication === 'published';
        const shouldLatchAfter = result.setConfig.publication === 'published';
        if (shouldLatchBefore) {
            await examControlModel().latchContestFeedbackBeforeSettingsChange(loaded.domainId, loaded.id, loaded.tdoc, now);
        }
        await this.writeSettings(loaded, patch, editOptions);
        const savedDoc: Tdoc = {
            ...candidate,
            ...patch,
            ...(participationChanged ? { participationRevision: (loaded.tdoc.participationRevision ?? 0) + 1 } : {}),
        };
        if (shouldLatchAfter) {
            await examControlModel().latchContestFeedbackAfterSettingsChange(loaded.domainId, loaded.id, savedDoc, now);
        }
        if (participationChanged && parsedAudience?.participationMode === 'individual') {
            if (existingTeamBatchId) {
                const contestTeamBatch = require('../model/contest-team-batch') as typeof import('../model/contest-team-batch');
                await contestTeamBatch.clearContestTeamBatchPointers(loaded.domainId, loaded.id, { user: this.user });
            } else if (existingPlannedTeamBatchId) {
                const contestTeamBatch = require('../model/contest-team-batch') as typeof import('../model/contest-team-batch');
                await contestTeamBatch.setContestPlannedBatch(loaded.domainId, loaded.id, null, existingPlannedTeamBatchId, {
                    user: this.user,
                });
            }
        }
        if (needsRecalc) await contest.recalcConfiguredSet(savedDoc);
        const activeTeamCount = await loadActiveTeamCount(loaded.domainId, loaded.id, getParticipationMode(savedDoc));
        logger.info(
            'problem set settings updated domain=%s tid=%s type=%s rounds=%d revision=%d basic=%s audience=%s deadline=%s buffer=%j options=%j draw=%s->%s policy=%s->%s',
            loaded.domainId,
            loaded.id.toHexString(),
            loaded.type,
            roundCount,
            result.setConfig.revision,
            Boolean(basic),
            hasAudience,
            deadlineMode(after.late),
            bufferOptions,
            Object.keys(contestOptions),
            before.draw.enabled,
            after.draw.enabled,
            before.codePolicy,
            after.codePolicy,
        );
        this.response.template = null;
        this.response.body = {
            basic: setBasicInfo(savedDoc),
            settings: result.setConfig.settings,
            revision: result.setConfig.revision,
            purpose: result.setConfig.purpose,
            rule: savedDoc.rule,
            langs,
            lockAt: lockAt?.toISOString() ?? null,
            audience: buildAudienceView(savedDoc, activeTeamCount),
            legacyAssign: readLegacyAssign(savedDoc.assign),
            ...setPostExamBufferOptions({
                ...savedDoc,
                entryMode: getParticipationMode(savedDoc) === 'team' ? 'client_required' : savedDoc.entryMode,
            }),
            ...setContestOptions(savedDoc),
        };
    }
}

class ClearLegacyAssignHandler extends SetSettingsHandler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const tid = teachRouteId(idRaw);
        return withContestEditBoundary(this.domain._id, tid, () =>
            withContestTeamBoundary(this.domain._id, tid, () => this.clearLegacyAssign(typeRaw, idRaw)),
        );
    }
}

export async function apply(ctx: { Route: (name: string, path: string, HandlerClass: typeof Handler, priv?: number) => void }) {
    ctx.Route('teach_clear_legacy_assign', '/teach/:type/:id/clear-legacy-assign', ClearLegacyAssignHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('set_settings', '/teach/:type/:id/set-settings', SetSettingsHandler, PRIV.PRIV_USER_PROFILE);
}
