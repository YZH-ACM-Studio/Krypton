import { writeHeapSnapshot } from 'v8';
import { pick } from 'lodash';
import { lookup } from 'mime-types';
import { Context } from '../context';
import {
    localizeError,
    AccessDeniedError,
    FileExistsError,
    FileLimitExceededError,
    FileUploadError,
    NotFoundError,
    PrivilegeError,
    UserNotFoundError,
    ValidationError,
} from '../error';
import { PRIV } from '../model/builtin';
import * as oplog from '../model/oplog';
import storage from '../model/storage';
import system from '../model/system';
import user, { User } from '../model/user';
import { Handler, param, post, Types } from '../service/server';
import { encodeRFC5987ValueChars } from '../service/storage';
import { sortFiles } from '../utils';

class SwitchLanguageHandler extends Handler {
    noCheckPermView = true;

    @param('lang', Types.Name)
    async get(domainId: string, lang: string) {
        if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) {
            this.session.viewLang = lang;
            await user.setById(this.user._id, { viewLang: lang });
        } else this.session.viewLang = lang;
        this.back();
    }
}

export class FilesHandler extends Handler {
    noCheckPermView = true;
    udoc: User;

    private assertAuthenticatedUser() {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (!this.user?._id || this.user._id <= 0) throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
    }

    private assertFileOwnerAccess(): User {
        this.assertAuthenticatedUser();
        const target = this.udoc || this.user;
        if (!target?._id || target._id <= 0) throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
        if (target._id !== this.user._id) this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        return target;
    }

    @param('uid', Types.Int, true)
    async prepare({ domainId }, uid?: number) {
        this.assertAuthenticatedUser();
        if (uid !== undefined) {
            if (uid <= 0) throw new UserNotFoundError(uid);
            if (uid !== this.user._id) {
                this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
                const target = await user.getById(domainId, uid);
                if (!target) throw new UserNotFoundError(uid);
                this.udoc = await target.private();
            } else {
                this.udoc = this.user;
            }
        } else {
            this.udoc = this.user;
        }
    }

    async get({}) {
        const target = this.assertFileOwnerAccess();
        if (!target._files?.length) this.checkPriv(PRIV.PRIV_CREATE_FILE);
        this.response.body = {
            files: sortFiles(target._files || []),
            urlForFile: (filename: string) => this.url('fs_download', { uid: target._id, filename }),
        };
        this.response.pjax = 'partials/files.html';
        this.response.template = 'home_files.html';
    }

    @post('filename', Types.Filename)
    async postUploadFile({}, filename: string) {
        const target = this.assertFileOwnerAccess();
        this.checkPriv(PRIV.PRIV_CREATE_FILE);
        if (target._id !== this.user._id) throw new AccessDeniedError();
        const currentFiles = this.user._files || [];
        if (currentFiles.length >= system.get('limit.user_files')) {
            if (!this.user.hasPriv(PRIV.PRIV_UNLIMITED_QUOTA)) throw new FileLimitExceededError('count');
        }
        const file = this.request.files?.file;
        if (!file) throw new ValidationError('file');
        const size = Math.sum(currentFiles.map((i) => i.size)) + file.size;
        if (size >= system.get('limit.user_files_size')) {
            if (!this.user.hasPriv(PRIV.PRIV_UNLIMITED_QUOTA)) throw new FileLimitExceededError('size');
        }
        if (currentFiles.find((i) => i.name === filename)) throw new FileExistsError(filename);
        await storage.put(`user/${this.user._id}/${filename}`, file.filepath, this.user._id);
        const meta = await storage.getMeta(`user/${this.user._id}/${filename}`);
        const payload = { name: filename, ...pick(meta, ['size', 'lastModified', 'etag']) };
        if (!meta) throw new FileUploadError();
        this.user._files = [...currentFiles, { _id: filename, ...payload }];
        await user.setById(this.user._id, { _files: this.user._files });
        this.back();
    }

    @post('files', Types.ArrayOf(Types.Filename))
    async postDeleteFiles({}, files: string[]) {
        const target = this.assertFileOwnerAccess();
        const currentFiles = target._files || [];
        if (!currentFiles.length) this.checkPriv(PRIV.PRIV_CREATE_FILE);
        await Promise.all([
            storage.del(
                files.map((t) => `user/${target._id}/${t}`),
                this.user._id,
            ),
            user.setById(target._id, { _files: currentFiles.filter((i) => !files.includes(i.name)) }),
        ]);
        this.back();
    }
}

export class FSDownloadHandler extends Handler {
    noCheckPermView = true;

    @param('uid', Types.Int)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean)
    async get(domainId: string, uid: number, filename: string, noDisposition = false) {
        const target = `user/${uid}/${filename}`;
        const file = await storage.getMeta(target);
        await oplog.log(this, 'download.file.user', {
            target,
            size: file?.size || 0,
        });
        try {
            this.response.redirect = await storage.signDownloadLink(target, noDisposition ? undefined : filename, false, 'user');
            this.response.addHeader('Cache-Control', 'public');
        } catch (e) {
            if (e.message.includes('Invalid path')) throw localizeError(new NotFoundError(filename), 'Resource {0} not found.', filename);
            throw e;
        }
    }
}

export class StorageHandler extends Handler {
    noCheckPermView = true;
    notUsage = true;

    @param('target', Types.Name)
    @param('filename', Types.Filename, true)
    @param('expire', Types.UnsignedInt)
    @param('secret', Types.String)
    async get({}, target: string, filename = '', expire: number, secret: string) {
        if (expire < Date.now()) throw new AccessDeniedError();
        if (!(await this.ctx.get('storage')?.isLinkValid?.(`${target}/${expire}/${secret}`))) throw new AccessDeniedError();
        try {
            this.response.body = await storage.get(target);
        } catch (e) {
            const message = typeof e?.message === 'string' ? e.message : '';
            if (message.includes('Invalid path') || message.startsWith('File not found:')) {
                throw localizeError(new NotFoundError(target), 'Resource {0} not found.', target);
            }
            throw e;
        }
        this.response.type = target.endsWith('.out') || target.endsWith('.ans') ? 'text/plain' : lookup(target) || 'application/octet-stream';
        this.response.disposition = filename
            ? `attachment; filename="${encodeRFC5987ValueChars(filename)}"`
            : /html|script|xml|svg/i.test(this.response.type)
              ? 'attachment'
              : '';
        this.response.addHeader('X-Content-Type-Options', 'nosniff');
    }
}

export class SwitchAccountHandler extends Handler {
    @param('uid', Types.Int)
    async get({}, uid: number) {
        // Compatibility entry only. The actual identity switch is a POST on
        // /admin/accounts with current-admin password re-authentication,
        // protected-target checks and a dedicated audit trail.
        this.response.redirect = this.url('admin_accounts', { query: { uid, action: 'impersonate' } });
    }
}

class HeapSnapshotHandler extends Handler {
    @param('worker', Types.Int)
    async post({}, worker: number) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        if (worker && process.env.NODE_APP_INSTANCE !== worker.toString()) {
            this.response.body = { error: 'Not current worker' };
            return;
        }
        this.response.body = {
            worker: process.env.NODE_APP_INSTANCE,
            filename: writeHeapSnapshot(),
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('switch_language', '/language/:lang', SwitchLanguageHandler);
    ctx.Route('home_files', '/file', FilesHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('fs_download', '/file/:uid/:filename', FSDownloadHandler);
    ctx.Route('storage', '/storage', StorageHandler);
    ctx.Route('switch_account', '/account/:uid', SwitchAccountHandler, PRIV.PRIV_EDIT_SYSTEM);
    if (process.argv.includes('--enable-heap-snapshot')) {
        ctx.Route('heap_snapshot', '/heap-snapshot', HeapSnapshotHandler, PRIV.PRIV_EDIT_SYSTEM);
    }
}
