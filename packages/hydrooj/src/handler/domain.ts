import { load } from 'js-yaml';
import { omit } from 'lodash';
import moment from 'moment-timezone';
import Schema from 'schemastery';
import type { Context } from '../context';
import {
    localizedErrorText,
    localizeError,
    CannotDeleteSystemDomainError,
    DomainJoinAlreadyMemberError,
    DomainJoinForbiddenError,
    ForbiddenError,
    InvalidJoinInvitationCodeError,
    NotFoundError,
    OnlyOwnerCanDeleteDomainError,
    PermissionError,
    ValidationError,
} from '../error';
import type { DomainDoc } from '../interface';
import avatar from '../lib/avatar';
import { buildLocalizedDomainPermissionFamilies } from '../lib/domain-permission-catalog';
import {
    createDomainRole,
    deleteDomainRole,
    loadDomainPermissionWorkspace,
    resolveCurrentDomainId,
    updateDomainRolePermissions,
} from '../lib/domain-role-permission';
import { Logger } from '../logger';
import { PERM, PERMS_BY_FAMILY, PRIV } from '../model/builtin';
import * as discussion from '../model/discussion';
import domain from '../model/domain';
import MessageModel from '../model/message';
import * as oplog from '../model/oplog';
import * as setting from '../model/setting';
import system from '../model/system';
import user from '../model/user';
import { Handler, Mutation, param, post, Query, requireSudo, Types } from '../service/server';

const logger = new Logger('domain-permission');

function isVirtualUser(udoc: unknown): boolean {
    if (!udoc || typeof udoc !== 'object') return false;
    const candidate = udoc as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return candidate.isVirtual === true || candidate._udoc?.isVirtual === true;
}

async function assertNoVirtualDomainTargets(domainId: string, uids: readonly number[]): Promise<void> {
    const ids = [...new Set(uids)].filter((id) => Number.isSafeInteger(id) && id > 0);
    if (!ids.length) return;
    if (typeof user.coll?.findOne === 'function') {
        const virtual = await user.coll.findOne({ _id: { $in: ids }, isVirtual: true }, { projection: { _id: 1 } });
        if (virtual) {
            throw new ForbiddenError(localizedErrorText`虚拟账号不可参与域成员或用户组操作`);
        }
        return;
    }
    if (typeof user.getList === 'function') {
        const udict = await user.getList(domainId, ids);
        for (const id of ids) {
            if (isVirtualUser(udict[id])) {
                throw new ForbiddenError(localizedErrorText`虚拟账号不可参与域成员或用户组操作`);
            }
        }
    }
}

class ManageHandler extends Handler {
    async prepare({ domainId }) {
        const authoritativeDomainId = resolveCurrentDomainId(domainId, this.domain?._id);
        this.checkPerm(PERM.PERM_EDIT_DOMAIN);
        this.domain = await domain.get(authoritativeDomainId);
    }
}

function canEditDomainSetting(item: { flag?: number } | undefined, actor: Handler['user']): boolean {
    if (!item) return false;
    const flag = Number(item.flag || 0);
    const flagDisabled = setting.FLAG_DISABLED ?? 2;
    const flagSecret = setting.FLAG_SECRET ?? 4;
    const flagHidden = setting.FLAG_HIDDEN ?? 1;
    if (flag & (flagDisabled | flagSecret)) return false;
    if (flag & flagHidden) return Boolean(actor?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM));
    return true;
}

export class DomainEditHandler extends ManageHandler {
    async get() {
        this.response.template = 'domain_edit.html';
        this.response.body = { current: this.domain, settings: setting.DOMAIN_SETTINGS };
    }

    async post(args) {
        if (args.operation) return;
        const domainSettingsByKey = setting.DOMAIN_SETTINGS_BY_KEY || {};
        const $set: Record<string, any> = {};
        const booleanKeys = args.booleanKeys && typeof args.booleanKeys === 'object' ? args.booleanKeys : {};
        delete args.booleanKeys;
        for (const key of Object.keys(booleanKeys)) {
            if (args[key]) continue;
            if (!Object.hasOwn(domainSettingsByKey, key)) continue;
            const item = domainSettingsByKey[key];
            if (!item || item.type !== 'boolean' || !canEditDomainSetting(item, this.user)) continue;
            $set[key] = false;
        }
        for (const key of Object.keys(args)) {
            if (!Object.hasOwn(domainSettingsByKey, key)) continue;
            const item = domainSettingsByKey[key];
            if (!canEditDomainSetting(item, this.user)) continue;
            $set[key] = args[key];
        }
        if (Object.keys($set).length) await domain.edit(this.domain._id, $set);
        this.response.redirect = this.url('domain_dashboard');
    }
}

class DomainDashboardHandler extends ManageHandler {
    async get() {
        const owner = await user.getById(this.domain._id, this.domain.owner);
        this.response.template = 'domain_dashboard.html';
        this.response.body = {
            domain: this.domain,
            owner,
            canDeleteDomain: this.domain.owner === this.user._id && this.domain._id !== 'system',
        };
    }

    async postInitDiscussionNode({ domainId }) {
        const nodes = load(system.get('discussion.nodes'));
        await discussion.flushNodes(domainId);
        for (const category of Object.keys(nodes)) {
            for (const item of nodes[category]) {
                const curr = await discussion.getNode(domainId, item.name);

                if (!curr) await discussion.addNode(domainId, item.name, category, item.pic ? { pic: item.pic } : undefined);
            }
        }
        this.back();
    }

    @requireSudo
    async postDelete({ domainId }) {
        if (domainId === 'system') throw new CannotDeleteSystemDomainError();
        if (this.domain.owner !== this.user._id) throw new OnlyOwnerCanDeleteDomainError();
        await Promise.all([domain.del(domainId), oplog.log(this, 'domain.delete', {})]);
        this.response.redirect = this.url('home_domain', { domainId: 'system' });
    }
}

class DomainUserHandler extends ManageHandler {
    @requireSudo
    @param('format', Types.Range(['default', 'raw']), true)
    async get({ domainId }, format = 'default') {
        const showDefault = system.get('server.showDefaultRole') || domainId !== 'system';
        const [dudocs, roles] = await Promise.all([
            domain.collUser
                .aggregate([
                    {
                        $match: {
                            role: showDefault
                                ? { $ne: 'guest' }
                                : {
                                      $nin: ['default', 'guest'],
                                      $ne: null,
                                  },
                            domainId,
                        },
                    },
                    {
                        $lookup: {
                            from: 'user',
                            let: { uid: '$uid' },
                            pipeline: [
                                {
                                    $match: {
                                        $expr: { $eq: ['$_id', '$$uid'] },
                                        priv: { $bitsAllSet: PRIV.PRIV_USER_PROFILE },
                                    },
                                },
                                {
                                    $project: {
                                        _id: 1,
                                        uname: 1,
                                        avatar: 1,
                                    },
                                },
                            ],
                            as: 'user',
                        },
                    },
                    { $unwind: '$user' },
                    {
                        $project: {
                            user: 1,
                            role: 1,
                            join: 1,
                            ...(this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO) ? { displayName: 1 } : {}),
                        },
                    },
                ])
                .toArray(),
            domain.getRoles(domainId),
        ]);
        const users = dudocs.map((dudoc) => {
            const u = {
                ...dudoc,
                ...dudoc.user,
            };
            delete u.user;
            return u;
        });
        const rudocs = {};
        for (const role of roles) rudocs[role._id] = users.filter((udoc) => (udoc.role || 'default') === role._id);
        this.response.template = format === 'raw' ? 'domain_user_raw.html' : 'domain_user.html';
        this.response.body = {
            roles,
            rudocs,
            domain: this.domain,
        };
    }

    @param('uids', Types.NumericArray)
    async post({}, uids: number[]) {
        if (uids.includes(this.domain.owner)) throw new ForbiddenError();
    }

    @requireSudo
    @param('uids', Types.NumericArray)
    @param('role', Types.Role)
    @param('join', Types.Boolean)
    async postSetUsers(domainId: string, uid: number[], role: string, join = false) {
        if (join && !system.get('server.allowInvite')) this.checkPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN);
        await assertNoVirtualDomainTargets(domainId, uid);
        await Promise.all([domain.setUserRole(domainId, uid, role), oplog.log(this, 'domain.setRole', { uid, role, join })]);
        if (join) await domain.setJoin(domainId, uid, true);
        this.back();
    }

    @requireSudo
    @param('uids', Types.NumericArray)
    async postKick({ domainId }, uids: number[]) {
        await assertNoVirtualDomainTargets(domainId, uids);
        const original = await domain.getMultiUserInDomain(domainId, { uid: { $in: uids } }).toArray();
        const needUpdate = uids.filter((uid) => original.find((i) => i.uid === uid)?.join);
        if (!needUpdate.length) return;
        const target = needUpdate.length > 1 ? needUpdate : needUpdate[0];
        await Promise.all([
            domain.setJoin(domainId, target, false),
            domain.setUserRole(domainId, target, 'guest'),
            oplog.log(this, 'domain.kick', { uids: needUpdate }),
        ]);
        const msg = JSON.stringify({
            message: 'You have been kicked from domain {0} by {1}.',
            params: [this.domain.name, this.user.uname],
        });
        await Promise.all(needUpdate.map((i) => MessageModel.send(1, i, msg, MessageModel.FLAG_RICHTEXT | MessageModel.FLAG_UNREAD)));
        this.back();
    }
}

class DomainPermissionHandler extends ManageHandler {
    respondMutation(body: Record<string, unknown>) {
        const accept = String(this.request.headers.accept || '').toLowerCase();
        if (accept.includes('application/json')) this.response.body = body;
        else this.response.redirect = this.url('domain_permission');
    }

    @requireSudo
    async get({ domainId }) {
        const roles = await loadDomainPermissionWorkspace(domain, domainId);
        this.response.template = 'domain_permission.html';
        this.response.body = {
            roles,
            permissionFamilies: buildLocalizedDomainPermissionFamilies(PERMS_BY_FAMILY, this.translate.bind(this)),
            domain: this.domain,
            permissionEndpoint: this.url('domain_permission'),
        };
    }

    @requireSudo
    @param('role', Types.Role)
    @param('expectedMask', Types.String)
    @param('mask', Types.String)
    async postUpdate(domainId: string, role: string, expectedMask: string, mask: string) {
        try {
            const result = await updateDomainRolePermissions(domain, {
                domainId,
                role,
                expectedMask,
                submittedMask: mask,
                permissions: this.request.body.permissions,
            });
            const audit = {
                domainId,
                actor: this.user._id,
                role,
                added: result.added,
                removed: result.removed,
                affectedUsers: result.affectedUsers,
                result: 'success',
            };
            logger.info('Domain role permissions updated %o', audit);
            await oplog.log(this, 'domain.role.permissions.update', audit);
            this.respondMutation({ ok: true, operation: 'update', ...result });
        } catch (error) {
            logger.warn('Domain role permissions update rejected %o', {
                domainId,
                actor: this.user._id,
                role,
                result: 'rejected',
                error: error instanceof Error ? error.name : String(error),
            });
            throw error;
        }
    }

    @requireSudo
    @param('role', Types.Role)
    async postAdd(domainId: string, role: string) {
        try {
            const created = await createDomainRole(domain, domainId, role);
            const audit = {
                domainId,
                actor: this.user._id,
                role,
                inheritedFrom: 'default',
                permissionMask: created.perm,
                affectedUsers: 0,
                result: 'success',
            };
            logger.info('Domain role created %o', audit);
            await oplog.log(this, 'domain.role.create', audit);
            this.respondMutation({ ok: true, operation: 'add', role: created });
        } catch (error) {
            logger.warn('Domain role creation rejected %o', {
                domainId,
                actor: this.user._id,
                role,
                result: 'rejected',
                error: error instanceof Error ? error.name : String(error),
            });
            throw error;
        }
    }

    @requireSudo
    @param('role', Types.Role)
    async postDelete(domainId: string, role: string) {
        try {
            const deleted = await deleteDomainRole(domain, domainId, role);
            const audit = {
                domainId,
                actor: this.user._id,
                role,
                fallbackRole: deleted.fallbackRole,
                added: [],
                removed: [],
                affectedUsers: deleted.affectedUsers,
                result: 'success',
            };
            logger.info('Domain role deleted %o', audit);
            await oplog.log(this, 'domain.role.delete', audit);
            this.respondMutation({ ok: true, operation: 'delete', ...deleted });
        } catch (error) {
            logger.warn('Domain role deletion rejected %o', {
                domainId,
                actor: this.user._id,
                role,
                result: 'rejected',
                error: error instanceof Error ? error.name : String(error),
            });
            throw error;
        }
    }
}

class DomainRoleHandler extends ManageHandler {
    async get() {
        this.response.redirect = this.url('domain_permission');
    }
}

class DomainJoinApplicationsHandler extends ManageHandler {
    async get() {
        const r = await domain.getRoles(this.domain);
        const roles = r.map((role) => role._id).sort();
        this.response.body.rolesWithText = roles.filter((i) => i !== 'guest').map((role) => [role, role]);
        const joinSettings = domain.getJoinSettings(this.domain, roles);
        this.response.body.joinSettings = joinSettings;
        this.response.body.expirations = { ...domain.JOIN_EXPIRATION_RANGE };
        if (!this.response.body.joinSettings) {
            delete this.response.body.expirations[domain.JOIN_EXPIRATION_KEEP_CURRENT];
        }
        const rawPrefix = (this.domain.host || [])[0] || system.get('server.url');
        const urlPrefix = rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`;
        this.response.body.url_prefix = urlPrefix;
        const joinPath = this.domain.host?.length || this.domain._id === 'system'
            ? 'domain/join'
            : `d/${encodeURIComponent(this.domain._id)}/domain/join`;
        const joinCodeQuery = joinSettings?.method === domain.JOIN_METHOD_CODE && joinSettings.code
            ? `?code=${encodeURIComponent(joinSettings.code)}`
            : '';
        this.response.body.joinUrl = `${urlPrefix}${joinPath}${joinCodeQuery}`;
        this.response.template = 'domain_join_applications.html';
    }

    @requireSudo
    @post('method', Types.Range([domain.JOIN_METHOD_NONE, domain.JOIN_METHOD_ALL, domain.JOIN_METHOD_CODE]))
    @post('role', Types.Role, true)
    @post('group', Types.Name, true)
    @post('expire', Types.Int, true)
    @post('invitationCode', Types.Content, true)
    async post(domainId: string, method: number, role: string, group = '', expire: number, invitationCode = '') {
        const r = await domain.getRoles(this.domain);
        const roles = r.map((rl) => rl._id);
        const current = domain.getJoinSettings(this.domain, roles);
        let joinSettings;
        if (method === domain.JOIN_METHOD_NONE) joinSettings = null;
        else {
            if (!roles.includes(role)) throw new ValidationError('role');
            if (!current && expire === domain.JOIN_EXPIRATION_KEEP_CURRENT) throw new ValidationError('expire');
            joinSettings = { method, role, group };
            if (expire === domain.JOIN_EXPIRATION_KEEP_CURRENT) joinSettings.expire = current.expire;
            else if (expire === domain.JOIN_EXPIRATION_UNLIMITED) joinSettings.expire = null;
            else if (!domain.JOIN_EXPIRATION_RANGE[expire]) throw new ValidationError('expire');
            else joinSettings.expire = moment().add(expire, 'hours').toDate();
            if (method === domain.JOIN_METHOD_CODE) joinSettings.code = invitationCode;
        }
        await domain.edit(domainId, { _join: joinSettings });
        this.back();
    }
}

class DomainUserGroupHandler extends ManageHandler {
    async get({ domainId }) {
        this.response.template = 'domain_group.html';
        this.response.body = {
            domain: this.domain,
            groups: await user.listGroup(domainId),
        };
    }

    @param('name', Types.Name)
    async postDel(domainId: string, name: string) {
        await user.delGroup(domainId, name);
        this.back();
    }

    @param('name', Types.Name)
    @param('uids', Types.NumericArray)
    async postUpdate(domainId: string, name: string, uids: number[]) {
        await assertNoVirtualDomainTargets(domainId, uids);
        await user.updateGroup(domainId, name, uids);
        this.back();
    }
}

function safeRedirect(redirect: unknown, fallback: string): string {
    return typeof redirect === 'string' && /^\/(?:[^/\\]|$)/.test(redirect) ? redirect : fallback;
}

export class DomainJoinHandler extends Handler {
    joinSettings: any;
    noCheckPermView = true;

    @param('target', Types.DomainId, true)
    async prepare({ domainId }, target: string = domainId) {
        const [ddoc, dudoc] = await Promise.all([domain.get(target), domain.collUser.findOne({ domainId: target, uid: this.user._id })]);
        if (!ddoc) throw localizeError(new NotFoundError(target), 'Resource {0} not found.', target);
        const assignedRole = this.user.hasPriv(PRIV.PRIV_MANAGE_ALL_DOMAIN) ? 'root' : dudoc?.role || 'default';
        if (dudoc?.join) throw new DomainJoinAlreadyMemberError(target, this.user._id);
        const r = await domain.getRoles(ddoc);
        const roles = r.map((role) => role._id);
        this.joinSettings = domain.getJoinSettings(ddoc, roles);
        if (assignedRole !== 'default') delete this.joinSettings;
        else if (!this.joinSettings) throw new DomainJoinForbiddenError(target, localizedErrorText`The link is either invalid or expired.`);
        if (assignedRole === 'guest') throw new DomainJoinForbiddenError(target, localizedErrorText`You are banned by the domain moderator.`);
    }

    @param('code', Types.Content, true)
    @param('target', Types.DomainId, true)
    @param('redirect', Types.Content, true)
    async get({ domainId }, code: string, target: string = domainId, redirect: string = '') {
        this.response.template = 'domain_join.html';
        const ddoc = await domain.get(target);
        const domainInfo = {
            name: ddoc.name,
            owner: await user.getById(domainId, ddoc.owner),
            avatar: ddoc.avatar,
            bulletin: ddoc.showBulletin ? ddoc.bulletin : '',
        };
        this.response.body = {
            joinSettings: this.joinSettings ? omit(this.joinSettings, ['code']) : this.joinSettings,
            code,
            redirect: safeRedirect(redirect, ''),
            target,
            domainInfo,
        };
    }

    @param('code', Types.Content, true)
    @param('target', Types.DomainId, true)
    @param('redirect', Types.Content, true)
    async post({ domainId }, code: string, target: string = domainId, redirect: string = '') {
        if (this.joinSettings?.method === domain.JOIN_METHOD_CODE) {
            if (this.joinSettings.code !== code) {
                throw new InvalidJoinInvitationCodeError(target);
            }
        }
        if (this.joinSettings?.group) {
            await user.addUserToGroup(target, this.joinSettings.group, this.user._id);
        }
        await Promise.all([
            domain.setUserInDomain(target, this.user._id, {
                join: true,
                ...(this.joinSettings ? { role: this.joinSettings.role } : {}),
            }),
            oplog.log(this, 'domain.join', {}),
        ]);
        this.response.redirect = safeRedirect(
            redirect,
            this.url('homepage', { domainId: target, query: { notification: 'Successfully joined domain.' } }),
        );
    }
}

class DomainSearchHandler extends Handler {
    @param('q', Types.Content, true)
    async get(domainId: string, q: string = '') {
        let ddocs: DomainDoc[] = [];
        if (!q) {
            const dudict = await domain.getDictUserByDomainId(this.user._id);
            const dids = Object.keys(dudict);
            ddocs = await domain.getMulti({ _id: { $in: dids } }).toArray();
        } else ddocs = await domain.getPrefixSearch(q, 20);
        for (let i = 0; i < ddocs.length; i++) {
            ddocs[i].avatarUrl = ddocs[i].avatar ? avatar(ddocs[i].avatar, 64) : '/img/team_avatar.png';
        }
        this.response.body = ddocs;
    }
}

export const DomainApi = {
    domain: Query(
        Schema.object({
            id: Schema.string(),
        }),
        async (ctx, args) => {
            const ddoc = args.id ? await domain.get(args.id) : ctx.domain;
            if (!ddoc) return null;
            const udoc = await user.getById(ddoc._id, ctx.user._id);
            if (!udoc.hasPerm(PERM.PERM_VIEW) && !udoc.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) return null;
            return ddoc;
        },
    ),
    groups: Query(
        Schema.object({
            domainId: Schema.string().required(),
            uid: Schema.number().step(1),
            names: Schema.array(Schema.string()),
            search: Schema.string(),
            limit: Schema.number().step(1).max(100),
        }),
        async (ctx, args) => {
            if (!ctx.user.hasPerm(PERM.PERM_VIEW) && !ctx.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) throw new PermissionError(PERM.PERM_VIEW);
            return user.listGroup(args.domainId, args.uid, args.names, args.search, args.limit || (args.search ? 20 : undefined));
        },
    ),
    'domain.group': Mutation(
        Schema.object({
            name: Schema.string().required(),
            uids: Schema.array(Schema.number()),
        }),
        async (ctx, args) => {
            if (!ctx.user.hasPerm(PERM.PERM_EDIT_DOMAIN)) throw new PermissionError(PERM.PERM_EDIT_DOMAIN);
            if (args.uids?.length) {
                await assertNoVirtualDomainTargets(ctx.domain._id, args.uids);
                const res = await user.updateGroup(ctx.domain._id, args.name, args.uids);
                return res.upsertedCount > 0;
            }
            const res = await user.delGroup(ctx.domain._id, args.name);
            return res.deletedCount > 0;
        },
    ),
} as const;

declare module '@hydrooj/framework' {
    interface Apis {
        domain: typeof DomainApi;
    }
}

export async function apply(ctx: Context) {
    ctx.Route('domain_dashboard', '/domain/dashboard', DomainDashboardHandler);
    ctx.Route('domain_edit', '/domain/edit', DomainEditHandler);
    ctx.Route('domain_user', '/domain/user', DomainUserHandler);
    ctx.Route('domain_permission', '/domain/permission', DomainPermissionHandler);
    ctx.Route('domain_role', '/domain/role', DomainRoleHandler);
    ctx.Route('domain_group', '/domain/group', DomainUserGroupHandler);
    ctx.Route('domain_join_applications', '/domain/join_applications', DomainJoinApplicationsHandler);
    ctx.Route('domain_join', '/domain/join', DomainJoinHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('domain_search', '/domain/search', DomainSearchHandler, PRIV.PRIV_USER_PROFILE);
    await ctx.inject(['api'], ({ api }) => {
        api.provide(DomainApi);
    });
}
