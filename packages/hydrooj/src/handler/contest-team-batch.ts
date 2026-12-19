import { ObjectId } from 'mongodb';
import { Logger } from '@hydrooj/utils';
import { Context } from '../context';
import { PermissionError, UserNotFoundError, ValidationError } from '../error';
import { getPublicTeamUsers, type PublicTeamUser, searchPublicTeamUsers } from '../lib/team-user';
import { PERM, PRIV } from '../model/builtin';
import * as teamBatch from '../model/contest-team-batch';
import message from '../model/message';
import { Handler, param, Types } from '../service/server';

const logger = new Logger('contest-team-batch');

interface BatchActor {
    _id: number;
    hasPerm(perm: bigint): boolean;
    hasPriv(priv: number): boolean;
}

function seesEveryTeamBatch(user: BatchActor): boolean {
    return user.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || user.hasPerm(PERM.PERM_EDIT_CONTEST);
}

function canManageBatch(user: BatchActor, batch: { createdBy: number }): boolean {
    if (seesEveryTeamBatch(user)) return true;
    return user.hasPerm(PERM.PERM_CREATE_CONTEST) && batch.createdBy === user._id;
}

function parseMemberUids(value: string): number[] {
    const tokens = String(value || '')
        .split(/[\s,;，]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    const memberUids = tokens.map((item) => Number(item));
    if (memberUids.some((uid) => !Number.isSafeInteger(uid) || uid <= 1)) throw new ValidationError('memberUids');
    return global.Hydro.model.contestTeam.normalizeMemberUids(memberUids);
}

function teamNameSearch(value: string): RegExp {
    const query = value.trim();
    if (!query || query.length > 64) throw new ValidationError('teamSearch');
    return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

function publicBatch(batch: teamBatch.TeamBatchDoc) {
    return {
        batchId: batch.batchId,
        name: batch.name,
        description: batch.description,
        status: batch.status,
        revision: batch.revision,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
        closedAt: batch.closedAt,
        copiedFromBatchId: batch.copiedFromBatchId,
    };
}

function publicTeam(team: teamBatch.TeamBatchTeamDoc) {
    return {
        teamId: team.teamId,
        name: team.name,
        description: team.description,
        captainUid: team.captainUid,
        memberUids: team.memberUids,
        managementMode: team.managementMode,
        revision: team.revision,
        active: team.active,
        createdAt: team.createdAt,
        updatedAt: team.updatedAt,
    };
}

export class TeamBatchListHandler extends Handler {
    private domainId(): string {
        return String(this.domain?._id);
    }

    @param('page', Types.PositiveInt, true)
    async get(_domainId: string, page = 1) {
        if (!teamBatch.canManageTeamBatches(this.user)) {
            logger.info(
                'team-batch list denied domain=%s uid=%d batch=%s stage=authorize result=redirect',
                this.domainId(),
                this.user._id,
                '-',
            );
            this.response.redirect = this.url('training_main');
            return;
        }
        const query = seesEveryTeamBatch(this.user) ? {} : { createdBy: this.user._id };
        const [batches, pageCount, total] = await this.paginate(teamBatch.getMultiBatch(this.domainId(), query), page, 20);
        const creators = await getPublicTeamUsers(
            this.domainId(),
            batches.map((batch) => batch.createdBy),
        );
        const batchIds = batches.map((batch) => batch.batchId);
        const openBatchIds = batches.filter((batch) => batch.status === 'open').map((batch) => batch.batchId);
        let statsByBatch: Map<string, { teamCount: number; memberCount: number }>;
        let ownTeamByBatch: Map<string, teamBatch.TeamBatchTeamDoc>;
        let pendingInvitesByBatch: Map<string, number>;
        if (
            typeof teamBatch.countBatchesStats === 'function' &&
            typeof teamBatch.getTeamsByMemberForBatches === 'function' &&
            typeof teamBatch.countPendingInvitesForBatches === 'function'
        ) {
            [statsByBatch, ownTeamByBatch, pendingInvitesByBatch] = await Promise.all([
                teamBatch.countBatchesStats(this.domainId(), batchIds),
                teamBatch.getTeamsByMemberForBatches(this.domainId(), batchIds, this.user._id),
                teamBatch.countPendingInvitesForBatches(this.domainId(), openBatchIds, this.user._id),
            ]);
        } else {
            const perBatch = await Promise.all(
                batches.map(async (batch) => {
                    const [teamCount, memberCount, ownTeam, pendingInvites] = await Promise.all([
                        teamBatch.countBatchTeams(this.domainId(), batch.batchId),
                        teamBatch.countBatchMembers(this.domainId(), batch.batchId),
                        teamBatch.getTeamByMember(this.domainId(), batch.batchId, this.user._id),
                        batch.status === 'open'
                            ? teamBatch.inviteColl.countDocuments({
                                  domainId: this.domainId(),
                                  batchId: batch.batchId,
                                  inviteeUid: this.user._id,
                                  status: 'pending',
                              })
                            : Promise.resolve(0),
                    ]);
                    return { key: batch.batchId.toHexString(), teamCount, memberCount, ownTeam, pendingInvites };
                }),
            );
            statsByBatch = new Map(perBatch.map((row) => [row.key, { teamCount: row.teamCount, memberCount: row.memberCount }]));
            ownTeamByBatch = new Map(perBatch.flatMap((row) => (row.ownTeam ? [[row.key, row.ownTeam] as const] : [])));
            pendingInvitesByBatch = new Map(perBatch.map((row) => [row.key, row.pendingInvites]));
        }
        const summaries = batches.map((batch) => {
            const key = batch.batchId.toHexString();
            const stats = statsByBatch.get(key);
            const ownTeam = ownTeamByBatch.get(key) || null;
            return {
                ...publicBatch(batch),
                createdBy: batch.createdBy,
                creatorName: creators[String(batch.createdBy)]?.displayName || `UID ${batch.createdBy}`,
                teamCount: stats?.teamCount ?? 0,
                memberCount: stats?.memberCount ?? 0,
                ownTeam: ownTeam ? { teamId: ownTeam.teamId, name: ownTeam.name, captainUid: ownTeam.captainUid } : null,
                pendingInviteCount: pendingInvitesByBatch.get(key) ?? 0,
            };
        });
        this.response.template = 'team_batches.html';
        this.response.body = {
            batches: summaries,
            page,
            pageCount,
            total,
            capabilities: { canManage: teamBatch.canManageTeamBatches(this.user) },
        };
    }

    @param('name', Types.String)
    @param('description', Types.Content, true)
    async postCreate(_domainId: string, name: string, description = '') {
        const batch = await teamBatch.createBatch(this.domainId(), { user: this.user }, { name, description });
        this.response.redirect = this.url('team_batch_detail', { batchId: batch.batchId });
    }
}

export class TeamBatchDetailHandler extends Handler {
    batch: teamBatch.TeamBatchDoc;
    canManage = false;

    protected domainId(): string {
        return String(this.domain?._id);
    }

    private actor(): teamBatch.TeamBatchActor {
        if (this.canManage || !teamBatch.canManageTeamBatches(this.user)) return { user: this.user };
        const user = Object.create(this.user);
        user.hasPerm = (...perms: bigint[]) => {
            const forwarded = perms.filter((perm) => perm !== PERM.PERM_CREATE_CONTEST && perm !== PERM.PERM_EDIT_CONTEST);
            if (!forwarded.length) return false;
            return this.user.hasPerm(...forwarded);
        };
        user.hasPriv = (...privs: number[]) => {
            const forwarded = privs.filter((priv) => priv !== PRIV.PRIV_EDIT_SYSTEM);
            if (!forwarded.length) return false;
            return this.user.hasPriv(...forwarded);
        };
        return { user };
    }

    private redirectDetail(batchId: ObjectId) {
        this.response.redirect = this.url('team_batch_detail', { batchId });
    }

    private redirectManage(batchId: ObjectId) {
        this.response.redirect = this.url('team_batch_manage', { batchId });
    }

    protected requireManager() {
        if (this.canManage) return;
        logger.info(
            'team-batch manage denied domain=%s uid=%d batch=%s stage=authorize result=denied',
            this.domainId(),
            this.user._id,
            this.batch?.batchId?.toHexString() || 'missing',
        );
        throw new PermissionError(PERM.PERM_EDIT_CONTEST);
    }

    @param('batchId', Types.ObjectId)
    async prepare(_domainId: string, batchId: ObjectId) {
        const batch = await teamBatch.getBatch(this.domainId(), batchId);
        if (!batch) throw new ValidationError('batchId');
        this.batch = batch;
        this.canManage = canManageBatch(this.user, batch);
        if (!this.canManage) this.checkPerm(PERM.PERM_VIEW_CONTEST);
    }

    protected async searchEligibleUsers(batchId: ObjectId, query: string): Promise<PublicTeamUser[]> {
        const q = query.trim();
        if (!q) return [];
        if (q.length > 64) throw new ValidationError('search');
        const ownTeam = await teamBatch.getTeamByMember(this.domainId(), batchId, this.user._id);
        const canInvite =
            this.batch.status === 'open' &&
            ownTeam?.managementMode === 'self' &&
            ownTeam.captainUid === this.user._id &&
            ownTeam.memberUids.length < 3;
        if (!this.canManage && !canInvite) throw new PermissionError(PERM.PERM_EDIT_CONTEST_SELF);

        const candidates = await searchPublicTeamUsers(this.domainId(), q, 20);
        const uids = Array.from(new Set(candidates.map((candidate) => candidate._id)));
        const assigned = uids.length ? await teamBatch.getMultiTeam(this.domainId(), batchId, { memberUids: { $in: uids } }).toArray() : [];
        const assignedUids = new Set(assigned.flatMap((team) => team.memberUids));
        const result: PublicTeamUser[] = [];
        for (const candidate of candidates) {
            if (assignedUids.has(candidate._id)) continue;
            try {
                await teamBatch.assertTeamBatchMemberEligibility(this.domainId(), candidate._id);
            } catch (error) {
                if (error instanceof PermissionError || error instanceof UserNotFoundError) continue;
                throw error;
            }
            result.push(candidate);
        }
        return result;
    }

    private async loadParticipation(batchId: ObjectId) {
        const ownTeam = await teamBatch.getTeamByMember(this.domainId(), batchId, this.user._id);
        const pendingInvites =
            ownTeam || this.batch.status === 'closed'
                ? []
                : await teamBatch.getPendingInvitesForUser(this.domainId(), batchId, this.user._id).toArray();
        const inviteTeams = await Promise.all(pendingInvites.map((invite) => teamBatch.getTeam(this.domainId(), batchId, invite.teamId)));
        const invitationViews = pendingInvites.map((invite, index) => {
            const team = inviteTeams[index];
            return {
                inviteId: invite.inviteId,
                teamId: invite.teamId,
                teamName: team?.name || '已失效队伍',
                inviterUid: invite.inviterUid,
                teamRevision: invite.teamRevision,
                currentRevision: team?.revision ?? null,
                memberUids: team?.memberUids || [],
                captainUid: team?.captainUid ?? null,
                createdAt: invite.createdAt,
                canAccept:
                    this.batch.status === 'open' &&
                    !!team &&
                    team.managementMode === 'self' &&
                    team.revision === invite.teamRevision &&
                    team.memberUids.length < 3,
            };
        });
        let eligible = false;
        try {
            await teamBatch.assertTeamBatchMemberEligibility(this.domainId(), this.user._id);
            eligible = true;
        } catch (error) {
            if (!(error instanceof PermissionError) && !(error instanceof UserNotFoundError)) throw error;
        }
        return { ownTeam, invitationViews, eligible, closed: this.batch.status === 'closed' };
    }

    private participationCapabilities(
        ownTeam: teamBatch.TeamBatchTeamDoc | null,
        eligible: boolean,
        closed: boolean,
    ) {
        return {
            canManage: this.canManage,
            canCreate: eligible && !closed && !ownTeam,
            canInvite:
                !closed && ownTeam?.managementMode === 'self' && ownTeam.captainUid === this.user._id && ownTeam.memberUids.length < 3,
            canEditOwn: !closed && !!ownTeam && (this.canManage || ownTeam.captainUid === this.user._id),
            canLeave: !closed && !!ownTeam && ownTeam.managementMode === 'self',
        };
    }

    @param('batchId', Types.ObjectId)
    @param('page', Types.PositiveInt, true)
    @param('search', Types.String, true)
    @param('teamSearch', Types.String, true)
    async get(_domainId: string, batchId: ObjectId, page = 1, search = '', teamSearch = '') {
        if (this.request.json && search) {
            this.response.body = { users: await this.searchEligibleUsers(batchId, search) };
            return;
        }
        const { ownTeam, invitationViews, eligible, closed } = await this.loadParticipation(batchId);
        const directoryQuery = teamSearch ? { nameKey: { $regex: teamNameSearch(teamSearch) } } : {};
        const [directoryTeams, directoryPageCount, directoryTotal] = await this.paginate(
            teamBatch.getMultiTeam(this.domainId(), batchId, directoryQuery),
            page,
            20,
        );
        const rows = directoryTeams.map((team) => ({
            teamId: team.teamId.toHexString(),
            name: team.name,
            captainUid: team.captainUid,
            memberCount: team.memberUids.length,
        }));
        const allUids = new Set<number>();
        if (ownTeam) ownTeam.memberUids.forEach((uid) => allUids.add(uid));
        for (const invitation of invitationViews) {
            allUids.add(invitation.inviterUid);
            invitation.memberUids.forEach((uid) => allUids.add(uid));
        }
        for (const team of directoryTeams) allUids.add(team.captainUid);
        const users = await getPublicTeamUsers(this.domainId(), [...allUids]);
        this.response.template = 'team_batch_detail.html';
        this.response.body = {
            batch: publicBatch(this.batch),
            ownTeam: ownTeam ? publicTeam(ownTeam) : null,
            pendingInvites: invitationViews,
            users,
            capabilities: this.participationCapabilities(ownTeam, eligible, closed),
            directory: {
                rows,
                page,
                pageCount: directoryPageCount,
                total: directoryTotal,
                search: teamSearch.trim(),
            },
            manageUrl: this.canManage ? this.url('team_batch_manage', { batchId }) : null,
        };
    }

    protected async renderManageWorkspace(batchId: ObjectId, page: number, teamSearch: string) {
        const { ownTeam, invitationViews, eligible, closed } = await this.loadParticipation(batchId);
        const query = teamSearch ? { nameKey: { $regex: teamNameSearch(teamSearch) } } : {};
        const [teams, teamPageCount, teamCount] = await this.paginate(teamBatch.getMultiTeam(this.domainId(), batchId, query), page, 20);
        const [batchStats, copiedFromBatch] = await Promise.all([
            typeof teamBatch.countBatchesStats === 'function'
                ? teamBatch.countBatchesStats(this.domainId(), [batchId]).then((stats) => {
                      const row = stats.get(batchId.toHexString());
                      return { teamCount: row?.teamCount ?? 0, memberCount: row?.memberCount ?? 0 };
                  })
                : Promise.all([
                      teamBatch.countBatchTeams(this.domainId(), batchId),
                      teamBatch.countBatchMembers(this.domainId(), batchId),
                  ]).then(([btCount, mCount]) => ({ teamCount: btCount, memberCount: mCount })),
            this.batch.copiedFromBatchId ? teamBatch.getBatch(this.domainId(), this.batch.copiedFromBatchId) : Promise.resolve(null),
        ]);
        const batchTeamCount = batchStats.teamCount;
        const memberCount = batchStats.memberCount;
        const allUids = new Set<number>();
        if (ownTeam) ownTeam.memberUids.forEach((uid) => allUids.add(uid));
        for (const invitation of invitationViews) {
            allUids.add(invitation.inviterUid);
            invitation.memberUids.forEach((uid) => allUids.add(uid));
        }
        for (const team of teams) team.memberUids.forEach((uid) => allUids.add(uid));
        const users = await getPublicTeamUsers(this.domainId(), [...allUids]);
        const canReopen = closed ? await teamBatch.canReopenBatch(this.domainId(), batchId) : false;
        this.response.template = 'team_batch_manage.html';
        this.response.body = {
            workspaceKind: 'batch',
            workspaceUrl: this.url('team_batch_manage', { batchId }),
            batch: publicBatch(this.batch),
            ownTeam: ownTeam ? publicTeam(ownTeam) : null,
            pendingInvites: invitationViews,
            users,
            capabilities: {
                ...this.participationCapabilities(ownTeam, eligible, closed),
                canClose: !closed,
                canCopy: this.canManage,
                canReopen,
                canEmergencyEdit: false,
                started: closed,
            },
            copiedFromBatch: copiedFromBatch ? { batchId: copiedFromBatch.batchId, name: copiedFromBatch.name } : null,
            teams: teams.map(publicTeam),
            teamPage: page,
            teamPageCount,
            teamCount,
            batchTeamCount,
            memberCount,
            teamSearch: teamSearch.trim(),
        };
    }

    @param('batchId', Types.ObjectId)
    @param('name', Types.String)
    @param('description', Types.Content, true)
    async postCopy(_domainId: string, batchId: ObjectId, name: string, description = '') {
        this.requireManager();
        const result = await teamBatch.copyBatch(this.domainId(), batchId, this.actor(), { name, description });
        this.redirectManage(result.batch.batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    async postClose(_domainId: string, batchId: ObjectId, expectedRevision: number) {
        this.requireManager();
        await teamBatch.closeBatch(this.domainId(), batchId, expectedRevision, this.actor());
        this.redirectManage(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    async postReopen(_domainId: string, batchId: ObjectId, expectedRevision: number) {
        this.requireManager();
        await teamBatch.reopenBatch(this.domainId(), batchId, expectedRevision, this.actor());
        this.redirectManage(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('name', Types.String)
    @param('description', Types.Content, true)
    async postCreateSelf(_domainId: string, batchId: ObjectId, name: string, description = '') {
        await teamBatch.createTeam(this.domainId(), batchId, this.actor(), {
            name,
            description,
            captainUid: this.user._id,
            memberUids: [this.user._id],
            managementMode: 'self',
        });
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    async postCreateSolo(_domainId: string, batchId: ObjectId) {
        await teamBatch.createTeam(this.domainId(), batchId, this.actor(), {
            name: `${this.user.uname} · 单人队`,
            description: '',
            captainUid: this.user._id,
            memberUids: [this.user._id],
            managementMode: 'self',
        });
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('inviteeUid', Types.UnsignedInt)
    async postInvite(_domainId: string, batchId: ObjectId, inviteeUid: number) {
        const invite = await teamBatch.createInvite(this.domainId(), batchId, this.actor(), inviteeUid);
        const ownTeam = await teamBatch.getTeam(this.domainId(), batchId, invite.teamId);
        try {
            await message.send(
                1,
                inviteeUid,
                JSON.stringify({
                    message: 'You were invited to join team {0} in team batch {1}.',
                    params: [ownTeam?.name || 'Team', this.batch.name],
                    url: this.url('team_batch_detail', { batchId }),
                }),
                message.FLAG_I18N | message.FLAG_UNREAD,
            );
        } catch (error) {
            console.error(
                '[contest-team-batch] invitation persisted but notification failed',
                { domainId: this.domainId(), batchId, teamId: invite.teamId, inviteId: invite.inviteId, inviteeUid },
                error,
            );
            throw error;
        }
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('inviteId', Types.ObjectId)
    async postAcceptInvite(_domainId: string, batchId: ObjectId, inviteId: ObjectId) {
        await teamBatch.acceptInvite(this.domainId(), batchId, inviteId, this.actor());
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('inviteId', Types.ObjectId)
    async postDeclineInvite(_domainId: string, batchId: ObjectId, inviteId: ObjectId) {
        await teamBatch.declineInvite(this.domainId(), batchId, inviteId, this.actor());
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    @param('name', Types.String)
    @param('description', Types.Content, true)
    async postUpdateInfo(_domainId: string, batchId: ObjectId, teamId: ObjectId, expectedRevision: number, name: string, description = '') {
        await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), { expectedRevision, name, description });
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    @param('captainUid', Types.UnsignedInt)
    async postTransferCaptain(_domainId: string, batchId: ObjectId, teamId: ObjectId, expectedRevision: number, captainUid: number) {
        await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), { expectedRevision, captainUid });
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    @param('memberUid', Types.UnsignedInt)
    async postRemoveMember(_domainId: string, batchId: ObjectId, teamId: ObjectId, expectedRevision: number, memberUid: number) {
        const team = await teamBatch.getTeam(this.domainId(), batchId, teamId);
        if (!team) throw new ValidationError('teamId');
        await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), {
            expectedRevision,
            memberUids: team.memberUids.filter((uid) => uid !== memberUid),
            captainUid: team.captainUid,
        });
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    async postLeave(_domainId: string, batchId: ObjectId, teamId: ObjectId, expectedRevision: number) {
        const team = await teamBatch.getTeam(this.domainId(), batchId, teamId);
        if (!team || !team.memberUids.includes(this.user._id)) throw new PermissionError(PERM.PERM_EDIT_CONTEST_SELF);
        if (team.memberUids.length === 1) {
            await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), { expectedRevision, active: false });
        } else {
            await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), {
                expectedRevision,
                memberUids: team.memberUids.filter((uid) => uid !== this.user._id),
                captainUid: team.captainUid,
            });
        }
        this.redirectDetail(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('name', Types.String)
    @param('description', Types.Content, true)
    @param('memberUids', Types.String)
    @param('captainUid', Types.UnsignedInt)
    async postCreateAdmin(_domainId: string, batchId: ObjectId, name: string, description: string, memberUids: string, captainUid: number) {
        this.requireManager();
        await teamBatch.createTeam(this.domainId(), batchId, this.actor(), {
            name,
            description,
            captainUid,
            memberUids: parseMemberUids(memberUids),
            managementMode: 'admin',
        });
        this.redirectManage(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    @param('memberUids', Types.String)
    @param('captainUid', Types.UnsignedInt)
    @param('name', Types.String, true)
    @param('description', Types.Content, true)
    @param('managementMode', Types.Range(['self', 'admin']), true)
    async postUpdateAdmin(
        _domainId: string,
        batchId: ObjectId,
        teamId: ObjectId,
        expectedRevision: number,
        memberUids: string,
        captainUid: number,
        name: string = null,
        description: string = null,
        managementMode: teamBatch.TeamBatchManagementMode = null,
    ) {
        this.requireManager();
        await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), {
            expectedRevision,
            memberUids: parseMemberUids(memberUids),
            captainUid,
            name,
            description,
            managementMode,
        });
        this.redirectManage(batchId);
    }

    @param('batchId', Types.ObjectId)
    @param('teamId', Types.ObjectId)
    @param('expectedRevision', Types.UnsignedInt)
    async postDeactivate(_domainId: string, batchId: ObjectId, teamId: ObjectId, expectedRevision: number) {
        this.requireManager();
        await teamBatch.updateTeam(this.domainId(), batchId, teamId, this.actor(), { expectedRevision, active: false });
        this.redirectManage(batchId);
    }
}

export class TeamBatchManageHandler extends TeamBatchDetailHandler {
    @param('batchId', Types.ObjectId)
    override async prepare(_domainId: string, batchId: ObjectId) {
        const batch = await teamBatch.getBatch(this.domainId(), batchId);
        if (!batch) throw new ValidationError('batchId');
        this.batch = batch;
        this.canManage = canManageBatch(this.user, batch);
        this.requireManager();
    }

    @param('batchId', Types.ObjectId)
    @param('page', Types.PositiveInt, true)
    @param('search', Types.String, true)
    @param('teamSearch', Types.String, true)
    override async get(_domainId: string, batchId: ObjectId, page = 1, search = '', teamSearch = '') {
        this.requireManager();
        if (this.request.json && search) {
            this.response.body = { users: await this.searchEligibleUsers(batchId, search) };
            return;
        }
        await this.renderManageWorkspace(batchId, page, teamSearch);
    }
}

export async function apply(ctx: Context) {
    ctx.Route('team_batches', '/teams', TeamBatchListHandler);
    ctx.Route('team_batch_manage', '/teams/:batchId/manage', TeamBatchManageHandler);
    ctx.Route('team_batch_detail', '/teams/:batchId', TeamBatchDetailHandler);
}
