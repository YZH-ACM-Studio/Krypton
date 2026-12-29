import { PRIV } from '@hydrooj/common/permission';
import { ForbiddenError, localizedErrorText } from '../error';
import virtualAccountModel, {
    createVirtualAccount,
    listVirtualAccounts,
    setVirtualAccountActive,
    toVirtualAccountSummary,
    updateVirtualAccount,
} from '../model/virtual-account';
import { Handler, param, post, Types } from '../service/server';

export class VirtualAccountApiHandler extends Handler {
    noCheckPermView = true;

    @param('includeInactive', Types.Boolean, true)
    async get(_domainId: string, includeInactive = false) {
        const isSignedIn = Boolean(this.user?.hasPriv?.(PRIV.PRIV_USER_PROFILE));
        const canManage = Boolean(isSignedIn && this.user?.hasPriv?.(PRIV.PRIV_EDIT_SYSTEM));
        const effectiveIncludeInactive = isSignedIn && includeInactive === true;
        const views = await listVirtualAccounts({ includeInactive: effectiveIncludeInactive });
        this.response.template = null;
        this.response.body = {
            items: canManage ? views : views.map(toVirtualAccountSummary),
            canManage,
        };
    }
}

export class AdminVirtualAccountHandler extends Handler {
    noCheckPermView = true;

    async prepare() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (this.session?.sudoUid) {
            throw new ForbiddenError(localizedErrorText`请先退出代理身份再管理虚拟账号`);
        }
    }

    async get() {
        const items = await listVirtualAccounts({ includeInactive: true });
        this.response.template = null;
        this.response.body = {
            items,
            canManage: true,
        };
    }

    @post('uname', Types.String)
    @post('bio', Types.String, true)
    async postCreate(_domainId: string, uname: string, bio = '') {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const item = await createVirtualAccount({
            domainId,
            actor: this.user,
            uname,
            bio,
            ip: this.request?.ip,
            ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
            audit: {
                operateIp: this.request?.ip,
                ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
                referer: typeof this.request?.headers?.referer === 'string' ? this.request.headers.referer : undefined,
                path: this.request?.path,
            },
        });
        const items = await listVirtualAccounts({ includeInactive: true });
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }

    @post('uid', Types.PositiveInt)
    @post('expectedRevision', Types.PositiveInt)
    @post('uname', Types.String, true)
    @post('bio', Types.String, true)
    async postUpdate(_domainId: string, uid: number, expectedRevision: number, uname?: string, bio?: string) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const rawBody = this.request?.body && typeof this.request.body === 'object' ? (this.request.body as Record<string, unknown>) : {};
        const hasExplicitBio = bio !== undefined || Object.hasOwn(rawBody, 'bio');
        const resolvedBio = bio !== undefined ? bio : rawBody.bio === undefined ? '' : rawBody.bio;
        const item = await updateVirtualAccount({
            domainId,
            actor: this.user,
            uid,
            ...(uname !== undefined ? { uname } : {}),
            ...(hasExplicitBio ? { bio: resolvedBio } : {}),
            expectedRevision,
            ip: this.request?.ip,
            ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
            audit: {
                operateIp: this.request?.ip,
                ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
                referer: typeof this.request?.headers?.referer === 'string' ? this.request.headers.referer : undefined,
                path: this.request?.path,
            },
        });
        const items = await listVirtualAccounts({ includeInactive: true });
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }

    @post('uid', Types.PositiveInt)
    @post('active', Types.Boolean)
    @post('expectedRevision', Types.PositiveInt)
    async postToggle(_domainId: string, uid: number, active: boolean, expectedRevision: number) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const domainId = String(this.domain?._id || 'system');
        const item = await setVirtualAccountActive({
            domainId,
            actor: this.user,
            uid,
            active,
            expectedRevision,
            ip: this.request?.ip,
            ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
            audit: {
                operateIp: this.request?.ip,
                ua: typeof this.request?.headers?.['user-agent'] === 'string' ? this.request.headers['user-agent'] : undefined,
                referer: typeof this.request?.headers?.referer === 'string' ? this.request.headers.referer : undefined,
                path: this.request?.path,
            },
        });
        const items = await listVirtualAccounts({ includeInactive: true });
        this.response.template = null;
        this.response.body = { ok: true, item, items };
    }
}

export async function apply(ctx: {
    Route: (name: string, path: string, HandlerClass: typeof Handler, ...privs: number[]) => void;
}) {
    if ((global as any).Hydro?.model) {
        (global as any).Hydro.model.virtualAccount = virtualAccountModel;
    }
    ctx.Route('virtual_account_api', '/api/virtual-accounts', VirtualAccountApiHandler);
    ctx.Route('admin_virtual_accounts', '/admin/accounts/virtual', AdminVirtualAccountHandler, PRIV.PRIV_EDIT_SYSTEM);
}
