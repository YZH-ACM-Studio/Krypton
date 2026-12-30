import { rankingDate, rankingDay, rankingWindow, type ActivityBoard, type ActivityRankingPage } from '@hydrooj/common/activity-ranking';
import type { Context } from '../context';
import { ValidationError } from '../error';
import { SUPERADMIN_UID } from '../lib/admin-account';
import { normalizeStoredRp } from '../lib/user-record-statistics';
import avatar from '../lib/avatar';
import { hasRankingFilters, rankingPublicRatings, rankingQuery, RankingQueryError, selectRankingPage, type RankingEntry } from '../lib/domain-ranking';
import { activityStandings } from '../lib/activity-ranking';
import { readPublicActivity } from '../model/activity-ranking';
import { Logger } from '../logger';
import { PERM, PRIV } from '../model/builtin';
import domain from '../model/domain';
import user from '../model/user';
import { Handler, query, Types } from '../service/server';
import { studentDirectory, type StudentDirectoryStudent } from '../service/student-directory';

const logger = new Logger('ranking');

function isVirtualUser(udoc: unknown): boolean {
    if (!udoc || typeof udoc !== 'object') return false;
    const candidate = udoc as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return candidate.isVirtual === true || candidate._udoc?.isVirtual === true;
}

async function listExcludedVirtualUids(): Promise<number[]> {
    const virtualModel = (global as any).Hydro?.model?.virtualAccount;
    if (typeof virtualModel?.listVirtualAccountUids !== 'function') return [];
    const uids = await virtualModel.listVirtualAccountUids();
    return Array.isArray(uids) ? uids.filter((uid): uid is number => typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) : [];
}

interface DomainRankRow {
    uid: number;
    rp: number;
    rank?: number;
    rpInfo?: Record<string, unknown>;
    nAccept?: number;
    nSubmit?: number;
}

const RANKING_DOMAIN_USER_PROJECTION = {
    uid: 1,
    rp: 1,
    rank: 1,
    rpInfo: 1,
    nAccept: 1,
    nSubmit: 1,
} as const;

function rankingStudentDict(uids: number[], students: Record<string, StudentDirectoryStudent>) {
    return Object.fromEntries(uids.flatMap((uid) => {
        const student = students[uid];
        return student ? [[uid, { studentId: student.studentId, realName: student.realName }]] : [];
    }));
}

function projectRankingUserRow(
    hydrated: Record<string, any>,
    handler: Handler,
    extra: Record<string, unknown>,
): Record<string, unknown> {
    const base = typeof hydrated.serialize === 'function'
        ? (hydrated.serialize(handler) as Record<string, unknown>)
        : hydrated;
    const avatarUrl = typeof base.avatarUrl === 'string' && base.avatarUrl
        ? base.avatarUrl
        : typeof hydrated.avatar === 'string' && hydrated.avatar
          ? avatar(hydrated.avatar, 64)
          : undefined;
    return {
        ...base,
        ...(hydrated._udoc !== undefined ? { _udoc: hydrated._udoc } : {}),
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
        ...extra,
    };
}

export class DomainRankHandler extends Handler {
    @query('page', Types.PositiveInt, true)
    async get(domainId: string, page = 1) {
        this.response.addHeader('Cache-Control', 'private, no-store');
        const canFilterRanking = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        const rpDefinitions = Object.fromEntries(
            Object.entries(global.Hydro.model.rp || {}).map(([key, def]) => [key, { hidden: !!def.hidden }]),
        );
        let filters: ReturnType<typeof rankingQuery>;
        try {
            filters = rankingQuery(this.args, canFilterRanking, Object.keys(rpDefinitions).filter((key) => !rpDefinitions[key].hidden));
        } catch (error) {
            if (!(error instanceof RankingQueryError)) throw error;
            logger.warn('Ranking query rejected domain=%s uid=%d field=%s forbidden=%s', domainId, this.user._id, error.field, error.forbidden);
            if (error.forbidden) this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
            throw new ValidationError(error.field);
        }
        // Existing bookmarked sort and directory-filter links belong to the RP standings.
        const legacyQuery = ['sort', 'order', 'q', 'schoolId', 'groupId', 'binding'].some((key) => this.args[key] !== undefined);
        const board = this.args.board ?? (legacyQuery ? 'rp' : 'solves');
        if (board !== 'rp') {
            if (board !== 'solves' && board !== 'newcomers' && board !== 'consistency') throw new ValidationError('board');
            if (legacyQuery) throw new ValidationError('board');
            return await this.activity(domainId, page, board, canFilterRanking);
        }
        if (this.args.period !== undefined || this.args.date !== undefined) throw new ValidationError('period');
        const pageSize = Number(this.ctx.setting.get('pagination.ranking') || 20);
        if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new ValidationError('pagination.ranking');
        if (!Number.isSafeInteger(page) || page < 1) throw new ValidationError('page');

        const [schools, groups] = canFilterRanking
            ? await Promise.all([
                  studentDirectory().listSchools(domainId),
                  studentDirectory().listUserGroups(domainId),
              ])
            : [[], []];
        const activeGroups = groups.filter((group) => !group.archivedAt);
        if (filters.schoolId && !schools.some((school) => school._id.toHexString() === filters.schoolId)) throw new ValidationError('schoolId');
        if (filters.groupId && !activeGroups.some((group) => group._id.toHexString() === filters.groupId
            && (!filters.schoolId || group.schoolId.toHexString() === filters.schoolId))) throw new ValidationError('groupId');

        const virtualUids = await listExcludedVirtualUids();
        const eligibleUidFilter: Record<string, unknown> = { $gt: SUPERADMIN_UID };
        if (virtualUids.length) eligibleUidFilter.$nin = virtualUids;
        const eligibleFilter = { uid: eligibleUidFilter, rp: { $gt: 0 }, join: true };
        // Earlier RP snapshots counted root. A tie with root keeps its rank. Lower ranks move up one.
        const rootRowPromise = domain.collUser.findOne<{ rank?: number }>(
            { domainId, uid: SUPERADMIN_UID, rank: { $gt: 0 } },
            { projection: { rank: 1 } },
        );

        let udocs: Array<Record<string, unknown>>;
        let ucount: number;
        let upcount: number;
        let self: Record<string, unknown> | null = null;
        let studentDict: Record<string, { studentId: string; realName: string }> = {};

        if (!hasRankingFilters(filters) && filters.sort === 'rp') {
            // Fast path: paginate directly in MongoDB using { domainId: 1, rp: -1, uid: 1 }
            // and fetch user/student details strictly for the selected page (+ off-page self).
            const sortDirection = filters.order === 'asc' ? 1 : -1;
            const wantsSelf =
                this.user._id > SUPERADMIN_UID
                && !isVirtualUser(this.user)
                && this.user.hasPriv(PRIV.PRIV_USER_PROFILE)
                && filters.order === 'desc';
            const [rootRow, pageRows, totalCount, selfRow] = await Promise.all([
                rootRowPromise,
                domain.getMultiUserInDomain(domainId, eligibleFilter)
                    .project<DomainRankRow>(RANKING_DOMAIN_USER_PROJECTION)
                    .sort({ rp: sortDirection, uid: 1 })
                    .skip((page - 1) * pageSize)
                    .limit(pageSize)
                    .toArray(),
                domain.collUser.countDocuments({ domainId, ...eligibleFilter }),
                wantsSelf
                    ? domain.collUser.findOne<{ rp: number; rank?: number }>(
                          { domainId, uid: this.user._id, rp: { $gt: 0 }, join: true },
                          { projection: { rp: 1, rank: 1 } },
                      )
                    : Promise.resolve(null),
            ]);
            const oldRootRank = typeof rootRow?.rank === 'number' && rootRow.rank > 0 ? rootRow.rank : 0;
            const publicRank = (rank: number) => oldRootRank > 0 && rank > oldRootRank ? rank - 1 : rank;
            const showSelf = wantsSelf && !pageRows.some((row) => row.uid === this.user._id);
            const needFallbackRps = new Set<number>();
            for (const row of pageRows) {
                if (typeof row.rank !== 'number' || row.rank <= 0) needFallbackRps.add(row.rp);
            }
            if (showSelf && selfRow && (typeof selfRow.rank !== 'number' || selfRow.rank <= 0)) {
                needFallbackRps.add(selfRow.rp);
            }
            const fallbackRankByRp = new Map<number, number>();
            if (needFallbackRps.size) {
                await Promise.all(
                    [...needFallbackRps].map(async (rpValue) => {
                        const ahead = await domain.collUser.countDocuments({ domainId, ...eligibleFilter, rp: { $gt: rpValue } });
                        fallbackRankByRp.set(rpValue, ahead + 1);
                    }),
                );
            }
            const resolveRank = (row: { rp: number; rank?: number }) =>
                typeof row.rank === 'number' && row.rank > 0 ? publicRank(row.rank) : fallbackRankByRp.get(row.rp)!;
            const pageUids = pageRows.map((row) => row.uid);
            self = showSelf
                ? projectRankingUserRow(this.user as Record<string, any>, this, {
                      rp: normalizeStoredRp(this.user.rp),
                      rpInfo: this.user.rpInfo,
                      nAccept: this.user.nAccept,
                      rank: selfRow ? resolveRank(selfRow) : undefined,
                      bio: this.user.bio,
                  })
                : null;
            const visibleUids = [...pageUids, ...(self ? [this.user._id] : [])];
            const [udict, students] = await Promise.all([
                pageUids.length ? user.getList(domainId, pageUids) : Promise.resolve({} as Record<number, any>),
                canFilterRanking && visibleUids.length
                    ? studentDirectory().findStudentsByUserIds(domainId, visibleUids)
                    : Promise.resolve({} as Record<string, StudentDirectoryStudent>),
            ]);
            udocs = pageRows.map((row) => {
                const hydrated = udict[row.uid];
                if (!hydrated || hydrated._id !== row.uid) throw new Error(`Ranking user missing: domain=${domainId} uid=${row.uid}`);
                return projectRankingUserRow(hydrated, this, {
                    rp: row.rp,
                    rpInfo: row.rpInfo,
                    rank: resolveRank(row),
                    nAccept: row.nAccept ?? 0,
                    nSubmit: row.nSubmit ?? 0,
                });
            });
            ucount = totalCount;
            upcount = Math.ceil(totalCount / pageSize);
            studentDict = canFilterRanking ? rankingStudentDict(visibleUids, students) : {};
        } else {
            // General path: load only the fields required by active filters/sorts across the domain.
            // Full renderable User objects and un-filtered student identities are fetched for the selected page only.
            const [rootRow, candidates] = await Promise.all([
                rootRowPromise,
                domain.getMultiUserInDomain(domainId, eligibleFilter)
                    .project<DomainRankRow>(RANKING_DOMAIN_USER_PROJECTION)
                    .sort({ rp: -1, uid: 1 })
                    .toArray(),
            ]);
            const oldRootRank = typeof rootRow?.rank === 'number' && rootRow.rank > 0 ? rootRow.rank : 0;
            const publicRank = (rank: number) => oldRootRank > 0 && rank > oldRootRank ? rank - 1 : rank;
            const uids = candidates.map((row) => row.uid);
            const needsExternalRating = filters.sort === 'codeforces' || filters.sort === 'nowcoder';
            const needsUserPrePagination = Boolean(filters.q) || filters.sort === 'user' || filters.sort === 'bio' || needsExternalRating;
            const needsStudentPrePagination = canFilterRanking && (
                Boolean(filters.q || filters.schoolId || filters.groupId || filters.binding) || filters.sort === 'student'
            );
            const userProjection: Record<string, 1> = { _id: 1 };
            if (filters.q || filters.sort === 'user') userProjection.uname = 1;
            if (filters.sort === 'bio') userProjection.bio = 1;
            if (needsExternalRating) userProjection.externalRating = 1;
            const [rawUsers, prePaginationStudents] = await Promise.all([
                needsUserPrePagination && uids.length
                    ? user.getMulti({ _id: { $in: uids } }).project<{
                          _id: number; uname?: string; bio?: string; externalRating?: unknown;
                      }>(userProjection).toArray()
                    : Promise.resolve([]),
                needsStudentPrePagination && uids.length
                    ? studentDirectory().findStudentsByUserIds(domainId, uids)
                    : Promise.resolve({} as Record<string, StudentDirectoryStudent>),
            ]);
            const userById = new Map(rawUsers.map((row) => [row._id, row]));
            let fallbackRank = 1;
            const entries: RankingEntry[] = candidates.map((row, index) => {
                if (index === 0 || row.rp !== candidates[index - 1].rp) fallbackRank = index + 1;
                const raw = needsUserPrePagination ? userById.get(row.uid) : undefined;
                if (needsUserPrePagination && !raw) throw new Error(`Ranking user missing: domain=${domainId} uid=${row.uid}`);
                const student = needsStudentPrePagination ? prePaginationStudents[row.uid] : undefined;
                return {
                    ...row,
                    rank: typeof row.rank === 'number' && row.rank > 0 ? publicRank(row.rank) : fallbackRank,
                    uname: raw?.uname || '',
                    bio: raw?.bio || '',
                    nAccept: row.nAccept ?? 0,
                    ratings: needsExternalRating ? rankingPublicRatings(raw?.externalRating) : {},
                    student: student ? {
                        studentId: student.studentId,
                        realName: student.realName,
                        schoolId: student.schoolId.toHexString(),
                        groupIds: student.groupIds.map((id) => id.toHexString()),
                    } : undefined,
                };
            });
            const selected = selectRankingPage(entries, filters, page, pageSize);
            const selectedUids = selected.rows.map((row) => row.uid);
            const [udict, pageStudents] = await Promise.all([
                selectedUids.length ? user.getList(domainId, selectedUids) : Promise.resolve({} as Record<number, any>),
                canFilterRanking && !needsStudentPrePagination && selectedUids.length
                    ? studentDirectory().findStudentsByUserIds(domainId, selectedUids)
                    : Promise.resolve(prePaginationStudents),
            ]);
            udocs = selected.rows.map((row) => {
                const hydrated = udict[row.uid];
                if (!hydrated || hydrated._id !== row.uid) throw new Error(`Ranking user missing: domain=${domainId} uid=${row.uid}`);
                return projectRankingUserRow(hydrated, this, {
                    rp: row.rp,
                    rpInfo: row.rpInfo,
                    rank: row.rank,
                    nAccept: row.nAccept,
                    nSubmit: row.nSubmit ?? 0,
                });
            });
            ucount = selected.count;
            upcount = selected.pages;
            studentDict = canFilterRanking ? rankingStudentDict(selectedUids, pageStudents) : {};
        }

        this.response.template = 'ranking.html';
        this.response.body = {
            udocs,
            upcount,
            ucount,
            page,
            pageSize,
            rpDefinitions,
            board: 'rp',
            self,
            studentDict,
            sort: filters.sort,
            order: filters.order,
            canFilterRanking,
            ...(canFilterRanking ? {
                filters: { q: filters.q, schoolId: filters.schoolId, groupId: filters.groupId, binding: filters.binding },
                schools: schools.map((school) => ({ id: school._id.toHexString(), name: school.name })),
                groups: activeGroups.map((group) => ({ id: group._id.toHexString(), schoolId: group.schoolId.toHexString(), name: group.name })),
            } : {}),
        };
    }

    private async activity(domainId: string, page: number, board: ActivityBoard, canFilterRanking: boolean) {
        const period = this.args.period ?? 'week';
        if (period !== 'day' && period !== 'week' && period !== 'month') throw new ValidationError('period');
        if (board === 'consistency' && period === 'day') throw new ValidationError('period');
        const today = rankingDate(rankingDay(new Date()));
        const date = this.args.date ?? today;
        if (typeof date !== 'string' || date > today) throw new ValidationError('date');
        let window: ReturnType<typeof rankingWindow>;
        try { window = rankingWindow(period, date); } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            throw new ValidationError('date');
        }
        const pageSize = Number(this.ctx.setting.get('pagination.ranking') || 20);
        if (!Number.isSafeInteger(pageSize) || pageSize < 1) throw new ValidationError('pagination.ranking');
        const [{ users, updatedAt }, members, virtualUids] = await Promise.all([
            readPublicActivity(domainId),
            domain.getMultiUserInDomain(domainId, { uid: { $gt: SUPERADMIN_UID }, join: true }).project<{ uid: number }>({ uid: 1 }).toArray(),
            listExcludedVirtualUids(),
        ]);
        const virtualUidSet = new Set(virtualUids);
        const eligibleMembers = new Set(members.map((member) => member.uid).filter((uid) => !virtualUidSet.has(uid)));
        const { rows, earliest } = activityStandings(users, board, window, eligibleMembers);
        const pages = Math.ceil(rows.length / pageSize);
        if (page > Math.max(1, pages)) throw new ValidationError('page');
        const selected = rows.slice((page - 1) * pageSize, page * pageSize);
        const uids = selected.map((row) => row.uid);
        const [profiles, students] = await Promise.all([
            user.getMulti({ _id: { $in: uids }, isVirtual: { $ne: true } }, ['_id', 'uname', 'avatar']).toArray(),
            canFilterRanking && uids.length ? studentDirectory().findStudentsByUserIds(domainId, uids) : {},
        ]);
        const names = new Map(profiles.map((profile) => [profile._id, profile]));
        const activity: ActivityRankingPage = {
            board, period, date, window, today, updatedAt: updatedAt.toISOString(),
            earliest: earliest === null ? null : rankingDate(earliest),
            page, pages, count: rows.length,
            mine: rows.find((row) => row.uid === this.user._id) ?? null,
            rows: selected.map((row) => {
                const profile = names.get(row.uid);
                if (!profile) throw new Error(`Ranking user missing: domain=${domainId} uid=${row.uid}`);
                return { ...row, uname: profile.uname, ...(profile.avatar ? { avatarUrl: avatar(profile.avatar, 64) } : {}) };
            }),
        };
        this.response.template = 'ranking.html';
        this.response.body = {
            activity,
            ...(canFilterRanking ? { canFilterRanking, studentDict: rankingStudentDict(uids, students) } : {}),
        };
    }
}

export function apply(ctx: Context) {
    ctx.Route('ranking', '/ranking', DomainRankHandler, PERM.PERM_VIEW_RANKING);
}
