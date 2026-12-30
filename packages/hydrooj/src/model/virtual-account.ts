import { randomBytes } from 'node:crypto';
import { PRIV } from '@hydrooj/common/permission';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, PrivilegeError, ValidationError } from '../error';
import type { Udoc } from '../interface';
import db from '../service/db';
import * as oplog from './oplog';

export const VIRTUAL_ACCOUNT_EMAIL_DOMAIN = 'virtual.krypton.invalid';
export const VIRTUAL_ACCOUNT_HASH_TYPE = 'virtual-disabled';
const MAX_UNAME_LENGTH = 60;
const MAX_BIO_LENGTH = 2000;
const MAX_UID_ALLOC_RETRIES = 32;
const POSITIVE_INT_STRING = /^[1-9]\d*$/;
const logger = new Logger('virtual-account');

export interface VirtualAccountSummary {
    uid: number;
    uname: string;
    bio: string;
    active: boolean;
}

export interface VirtualAccountView extends VirtualAccountSummary {
    revision: number;
    createdAt: string;
    updatedAt: string;
    disabledAt: string | null;
}

export interface VirtualAccountActor {
    _id: number;
    hasPriv: (...privs: number[]) => boolean;
}

export interface VirtualAccountAuditMeta {
    ip?: string;
    operateIp?: string;
    ua?: string;
    referer?: string;
    path?: string;
}

function userColl() {
    return db.collection<Udoc>('user');
}

function invalidateUserCache(target: unknown): void {
    const del = (global as any).Hydro?.model?.user?._deleteUserCache;
    if (typeof del === 'function') del(target);
}

function isDuplicateKeyError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 11000);
}

function duplicateKeyFields(error: unknown): string[] {
    if (!isDuplicateKeyError(error)) return [];
    const candidate = error as { keyPattern?: Record<string, unknown>; keyValue?: Record<string, unknown> };
    if (candidate.keyPattern && typeof candidate.keyPattern === 'object') {
        const keys = Object.keys(candidate.keyPattern);
        if (keys.length) return keys;
    }
    if (candidate.keyValue && typeof candidate.keyValue === 'object') {
        const keys = Object.keys(candidate.keyValue);
        if (keys.length) return keys;
    }
    return [];
}

function isRetryableUidAllocDuplicateKey(error: unknown): boolean {
    const keys = duplicateKeyFields(error);
    return keys.length === 1 && (keys[0] === '_id' || keys[0] === 'mailLower');
}

function isUnameDuplicateKey(error: unknown): boolean {
    const keys = duplicateKeyFields(error);
    return keys.includes('unameLower') || keys.includes('uname');
}

function buildVirtualAccountAuditFields(input: {
    ip?: string;
    ua?: string;
    audit?: VirtualAccountAuditMeta;
}): Record<string, unknown> {
    const operateIp =
        typeof input.audit?.operateIp === 'string' && input.audit.operateIp
            ? input.audit.operateIp
            : typeof input.audit?.ip === 'string' && input.audit.ip
              ? input.audit.ip
              : typeof input.ip === 'string' && input.ip
                ? input.ip
                : undefined;
    const ua =
        typeof input.audit?.ua === 'string' && input.audit.ua
            ? input.audit.ua
            : typeof input.ua === 'string' && input.ua
              ? input.ua
              : undefined;
    const referer = typeof input.audit?.referer === 'string' && input.audit.referer ? input.audit.referer : undefined;
    const path = typeof input.audit?.path === 'string' && input.audit.path ? input.audit.path : undefined;
    return {
        result: 'success',
        ...(operateIp !== undefined ? { operateIp } : {}),
        ...(ua !== undefined ? { ua } : {}),
        ...(referer !== undefined ? { referer } : {}),
        ...(path !== undefined ? { path } : {}),
    };
}

function requireSystemAdmin(actor: VirtualAccountActor | null | undefined): VirtualAccountActor {
    if (
        !actor ||
        typeof actor._id !== 'number' ||
        !Number.isSafeInteger(actor._id) ||
        actor._id <= 0 ||
        typeof actor.hasPriv !== 'function' ||
        !actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
    ) {
        throw new PrivilegeError(PRIV.PRIV_EDIT_SYSTEM);
    }
    return actor;
}

function requirePositiveRevision(raw: unknown): number {
    const parsed = typeof raw === 'string' && POSITIVE_INT_STRING.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`虚拟账号版本号无效`);
    }
    return parsed;
}

export function isVirtualAccountDoc(udoc: unknown): boolean {
    if (!udoc || typeof udoc !== 'object') return false;
    const candidate = udoc as { isVirtual?: unknown; _udoc?: { isVirtual?: unknown } };
    return candidate.isVirtual === true || candidate._udoc?.isVirtual === true;
}

export function canonicalVirtualAccountName(raw: unknown): { uname: string; unameLower: string } {
    if (typeof raw !== 'string') {
        throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称必须是字符串`);
    }
    const uname = raw.trim();
    if (!uname) {
        throw new ValidationError('uname', null, localizedErrorText`请填写虚拟账号名称`);
    }
    if (uname.length > MAX_UNAME_LENGTH) {
        throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称不能超过 60 个字符`);
    }
    if (/\p{Cc}/u.test(uname)) {
        throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称不能包含控制字符`);
    }
    return { uname, unameLower: uname.toLowerCase() };
}

export function canonicalVirtualAccountBio(raw: unknown): string {
    if (raw === undefined || raw === null) return '';
    if (typeof raw !== 'string') {
        throw new ValidationError('bio', null, localizedErrorText`虚拟账号简介必须是字符串`);
    }
    const bio = raw.replace(/\r\n?/g, '\n').trim();
    if (bio.length > MAX_BIO_LENGTH) {
        throw new ValidationError('bio', null, localizedErrorText`虚拟账号简介不能超过 2000 个字符`);
    }
    if (/[^\n\t]/.test(bio) && Array.from(bio).some((ch) => ch !== '\n' && ch !== '\t' && /\p{Cc}/u.test(ch))) {
        throw new ValidationError('bio', null, localizedErrorText`虚拟账号简介不能包含控制字符`);
    }
    return bio;
}

export function parseVirtualAccountUid(raw: unknown, field = 'virtualOwnerUid'): number | null {
    if (raw === undefined || raw === null || raw === '') return null;
    let parsed: number;
    if (typeof raw === 'number') {
        parsed = raw;
    } else if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (!POSITIVE_INT_STRING.test(trimmed)) {
            throw new ValidationError(field, null, localizedErrorText`虚拟账号 UID 无效`);
        }
        parsed = Number(trimmed);
    } else {
        throw new ValidationError(field, null, localizedErrorText`虚拟账号 UID 无效`);
    }
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ValidationError(field, null, localizedErrorText`虚拟账号 UID 无效`);
    }
    return parsed;
}

function requireVirtualAccountUid(raw: unknown, field = 'uid'): number {
    const parsed = parseVirtualAccountUid(raw, field);
    if (parsed === null) {
        throw new ValidationError(field, null, localizedErrorText`虚拟账号 UID 无效`);
    }
    return parsed;
}

export function virtualAccountPlaceholderEmail(uid: number): string {
    return `virtual-${uid}@${VIRTUAL_ACCOUNT_EMAIL_DOMAIN}`;
}

export function isReservedVirtualAccountEmail(mail: unknown): boolean {
    if (typeof mail !== 'string') return false;
    const trimmed = mail.trim().toLowerCase();
    const at = trimmed.lastIndexOf('@');
    if (at <= 0) return false;
    const domain = trimmed.slice(at + 1);
    return domain === VIRTUAL_ACCOUNT_EMAIL_DOMAIN || domain.endsWith(`.${VIRTUAL_ACCOUNT_EMAIL_DOMAIN}`);
}

function serializeVirtualAccountDoc(doc: Udoc): VirtualAccountView {
    if (
        doc.isVirtual !== true ||
        typeof doc._id !== 'number' ||
        !Number.isSafeInteger(doc._id) ||
        doc._id <= 0 ||
        typeof doc.uname !== 'string' ||
        !doc.uname.trim() ||
        doc.priv !== PRIV.PRIV_NONE ||
        !(doc.regat instanceof Date)
    ) {
        throw new TypeError(`virtual account document is malformed uid=${String(doc?._id)}`);
    }
    if (doc.virtualDisabledAt !== undefined && doc.virtualDisabledAt !== null && !(doc.virtualDisabledAt instanceof Date)) {
        throw new TypeError(`virtual account virtualDisabledAt is malformed uid=${doc._id}`);
    }
    const revision =
        typeof doc.virtualRevision === 'number' && Number.isSafeInteger(doc.virtualRevision) && doc.virtualRevision >= 1
            ? doc.virtualRevision
            : 1;
    const disabledAt = doc.virtualDisabledAt instanceof Date ? doc.virtualDisabledAt : null;
    const updatedAt = doc.virtualUpdatedAt instanceof Date ? doc.virtualUpdatedAt : doc.regat;
    return {
        uid: doc._id,
        uname: doc.uname,
        bio: typeof doc.bio === 'string' ? doc.bio : '',
        active: disabledAt === null,
        revision,
        createdAt: doc.regat.toISOString(),
        updatedAt: updatedAt.toISOString(),
        disabledAt: disabledAt ? disabledAt.toISOString() : null,
    };
}

export function toVirtualAccountSummary(view: VirtualAccountView): VirtualAccountSummary {
    return {
        uid: view.uid,
        uname: view.uname,
        bio: view.bio,
        active: view.active,
    };
}

export async function ensureVirtualAccountIndexes(): Promise<void> {
    const coll = userColl();
    const indexDef = {
        key: { isVirtual: 1 as const, unameLower: 1 as const, _id: 1 as const },
        name: 'virtualAccountLookup',
        partialFilterExpression: { isVirtual: true },
    };
    if (typeof (db as any).ensureIndexes === 'function') {
        await (db as any).ensureIndexes(coll, indexDef);
    } else if (typeof coll.createIndex === 'function') {
        await coll.createIndex(indexDef.key, {
            name: indexDef.name,
            partialFilterExpression: indexDef.partialFilterExpression,
        });
    }
}

export async function listVirtualAccountUids(): Promise<number[]> {
    const docs = await userColl()
        .find({ isVirtual: true }, { projection: { _id: 1 } })
        .toArray();
    return docs
        .map((doc) => doc._id)
        .filter((uid): uid is number => typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0);
}

export async function listVirtualAccounts(options: { includeInactive?: boolean } = {}): Promise<VirtualAccountView[]> {
    const filter =
        options.includeInactive === true
            ? { isVirtual: true }
            : { isVirtual: true, $or: [{ virtualDisabledAt: null }, { virtualDisabledAt: { $exists: false } }] };
    const docs = await userColl().find(filter).sort({ unameLower: 1, _id: 1 }).toArray();
    const views = docs.map(serializeVirtualAccountDoc);
    views.sort((left, right) => {
        if (left.active !== right.active) return left.active ? -1 : 1;
        return left.uname.localeCompare(right.uname, 'zh-CN') || left.uid - right.uid;
    });
    return views;
}

export async function getVirtualAccountByUid(uid: unknown): Promise<VirtualAccountView | null> {
    const parsed = parseVirtualAccountUid(uid, 'uid');
    if (parsed === null) return null;
    const doc = await userColl().findOne({ _id: parsed, isVirtual: true });
    return doc ? serializeVirtualAccountDoc(doc) : null;
}

export async function getVirtualAccountsByUids(
    uids: ReadonlyArray<number | string | null | undefined>,
): Promise<Map<number, VirtualAccountView>> {
    const unique = new Set<number>();
    for (const raw of uids) {
        if (raw === undefined || raw === null || raw === '') continue;
        const parsed = parseVirtualAccountUid(raw, 'uid');
        if (parsed !== null) unique.add(parsed);
    }
    const result = new Map<number, VirtualAccountView>();
    if (!unique.size) return result;
    const docs = await userColl()
        .find({ _id: { $in: [...unique] }, isVirtual: true })
        .toArray();
    for (const doc of docs) {
        const view = serializeVirtualAccountDoc(doc);
        result.set(view.uid, view);
    }
    return result;
}

export async function requireAssignableVirtualAccount(uid: unknown, field = 'ownerUid'): Promise<VirtualAccountView> {
    const parsed = requireVirtualAccountUid(uid, field);
    const doc = await userColl().findOne({ _id: parsed, isVirtual: true });
    if (!doc) {
        throw new ValidationError(field, null, localizedErrorText`虚拟账号不存在，请刷新后重试`);
    }
    const view = serializeVirtualAccountDoc(doc);
    if (!view.active) {
        throw new ValidationError(field, null, localizedErrorText`虚拟账号已停用，不能用于新的归属`);
    }
    return view;
}

export async function createVirtualAccount(input: {
    domainId: string;
    actor: VirtualAccountActor;
    uname: unknown;
    bio?: unknown;
    ip?: string;
    ua?: string;
    audit?: VirtualAccountAuditMeta;
}): Promise<VirtualAccountView> {
    const actor = requireSystemAdmin(input.actor);
    const { uname, unameLower } = canonicalVirtualAccountName(input.uname);
    const bio = canonicalVirtualAccountBio(input.bio);
    const coll = userColl();

    const existing = await coll.findOne({ unameLower }, { projection: { _id: 1 } });
    if (existing) {
        throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称已被占用`);
    }

    const latestRows = await coll.find({}).sort({ _id: -1 }).limit(1).toArray();
    let uid = Math.max((typeof latestRows[0]?._id === 'number' ? latestRows[0]._id : 0) + 1, 3);
    const now = new Date();
    const salt = `virtual-disabled-${randomBytes(24).toString('hex')}`;
    const hash = `!virtual-no-login-${randomBytes(32).toString('hex')}`;

    let insertedDoc: Udoc | null = null;
    for (let attempt = 0; attempt < MAX_UID_ALLOC_RETRIES; attempt++) {
        const mail = virtualAccountPlaceholderEmail(uid);
        const doc: Udoc = {
            _id: uid,
            mail,
            mailLower: mail,
            uname,
            unameLower,
            salt,
            hash,
            hashType: VIRTUAL_ACCOUNT_HASH_TYPE,
            priv: PRIV.PRIV_NONE,
            regat: now,
            loginat: new Date(0),
            ip: [],
            loginip: '',
            avatar: '',
            bio,
            isVirtual: true,
            virtualDisabledAt: null,
            virtualRevision: 1,
            virtualCreatedBy: actor._id,
            virtualUpdatedBy: actor._id,
            virtualUpdatedAt: now,
        };
        try {
            await coll.insertOne(doc);
            insertedDoc = doc;
            break;
        } catch (error) {
            if (isRetryableUidAllocDuplicateKey(error)) {
                uid++;
                continue;
            }
            if (isUnameDuplicateKey(error)) {
                throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称已被占用`);
            }
            throw error;
        }
    }
    if (!insertedDoc) {
        throw new Error('Failed to allocate UID for virtual account after retries');
    }

    invalidateUserCache(insertedDoc);
    await oplog.add({
        type: 'virtual_account.create',
        domainId: input.domainId,
        operator: actor._id,
        targetUid: insertedDoc._id,
        after: { uid: insertedDoc._id, uname: insertedDoc.uname, bio, active: true, revision: 1 },
        time: now,
        ...buildVirtualAccountAuditFields(input),
    });
    logger.info(
        'Virtual account created domain=%s actor=%d uid=%d revision=1 result=success',
        input.domainId,
        actor._id,
        insertedDoc._id,
    );
    return serializeVirtualAccountDoc(insertedDoc);
}

export async function updateVirtualAccount(input: {
    domainId: string;
    actor: VirtualAccountActor;
    uid: unknown;
    uname?: unknown;
    bio?: unknown;
    expectedRevision: unknown;
    ip?: string;
    ua?: string;
    audit?: VirtualAccountAuditMeta;
}): Promise<VirtualAccountView> {
    const actor = requireSystemAdmin(input.actor);
    const uid = requireVirtualAccountUid(input.uid, 'uid');
    const expectedRevision = requirePositiveRevision(input.expectedRevision);
    const hasUname = input.uname !== undefined;
    const hasBio = input.bio !== undefined;
    if (!hasUname && !hasBio) {
        throw new ValidationError('uname', null, localizedErrorText`请提供需要修改的名称或简介`);
    }

    const parsedName = hasUname ? canonicalVirtualAccountName(input.uname) : null;
    const parsedBio = hasBio ? canonicalVirtualAccountBio(input.bio) : null;

    const coll = userColl();
    const current = await coll.findOne({ _id: uid, isVirtual: true });
    if (!current) {
        throw new ValidationError('uid', null, localizedErrorText`虚拟账号不存在，请刷新后重试`);
    }
    const currentView = serializeVirtualAccountDoc(current);
    if (currentView.revision !== expectedRevision) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`虚拟账号已被其他操作修改，请刷新后重试`);
    }

    const nextUname = parsedName ? parsedName.uname : currentView.uname;
    const nextUnameLower = parsedName ? parsedName.unameLower : current.unameLower;
    const nextBio = parsedBio !== null ? parsedBio : currentView.bio;
    if (nextUname === currentView.uname && nextBio === currentView.bio) {
        throw new ValidationError('uname', null, localizedErrorText`虚拟账号信息未发生变化`);
    }

    if (parsedName) {
        const duplicate = await coll.findOne({ unameLower: nextUnameLower, _id: { $ne: uid } }, { projection: { _id: 1 } });
        if (duplicate) {
            throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称已被占用`);
        }
    }

    const now = new Date();
    const revisionFilter =
        current.virtualRevision === undefined
            ? { $or: [{ virtualRevision: { $exists: false } }, { virtualRevision: expectedRevision }] }
            : { virtualRevision: expectedRevision };
    let updated: Udoc | null;
    try {
        updated = await coll.findOneAndUpdate(
            { _id: uid, isVirtual: true, ...revisionFilter },
            {
                $set: {
                    uname: nextUname,
                    unameLower: nextUnameLower,
                    bio: nextBio,
                    priv: PRIV.PRIV_NONE,
                    virtualUpdatedBy: actor._id,
                    virtualUpdatedAt: now,
                    virtualRevision: expectedRevision + 1,
                },
            },
            { returnDocument: 'after' },
        );
    } catch (error) {
        if (isUnameDuplicateKey(error)) {
            throw new ValidationError('uname', null, localizedErrorText`虚拟账号名称已被占用`);
        }
        throw error;
    }
    if (!updated) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`虚拟账号已被其他操作修改，请刷新后重试`);
    }

    invalidateUserCache([current, updated]);
    const updatedView = serializeVirtualAccountDoc(updated);
    await oplog.add({
        type: 'virtual_account.update',
        domainId: input.domainId,
        operator: actor._id,
        targetUid: uid,
        before: { uname: currentView.uname, bio: currentView.bio, revision: currentView.revision },
        after: { uname: updatedView.uname, bio: updatedView.bio, revision: updatedView.revision },
        time: now,
        ...buildVirtualAccountAuditFields(input),
    });
    logger.info(
        'Virtual account updated domain=%s actor=%d uid=%d revision=%d result=success',
        input.domainId,
        actor._id,
        uid,
        updatedView.revision,
    );
    return updatedView;
}

export async function setVirtualAccountActive(input: {
    domainId: string;
    actor: VirtualAccountActor;
    uid: unknown;
    active: unknown;
    expectedRevision: unknown;
    ip?: string;
    ua?: string;
    audit?: VirtualAccountAuditMeta;
}): Promise<VirtualAccountView> {
    const actor = requireSystemAdmin(input.actor);
    const uid = requireVirtualAccountUid(input.uid, 'uid');
    if (typeof input.active !== 'boolean') {
        throw new ValidationError('active', null, localizedErrorText`启停状态必须是布尔值`);
    }
    const active = input.active;
    const expectedRevision = requirePositiveRevision(input.expectedRevision);

    const coll = userColl();
    const current = await coll.findOne({ _id: uid, isVirtual: true });
    if (!current) {
        throw new ValidationError('uid', null, localizedErrorText`虚拟账号不存在，请刷新后重试`);
    }
    const currentView = serializeVirtualAccountDoc(current);
    if (currentView.revision !== expectedRevision) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`虚拟账号已被其他操作修改，请刷新后重试`);
    }
    if (currentView.active === active) {
        if (active) throw new ValidationError('active', null, localizedErrorText`该虚拟账号当前已启用`);
        throw new ValidationError('active', null, localizedErrorText`该虚拟账号当前已停用`);
    }

    const now = new Date();
    const revisionFilter =
        current.virtualRevision === undefined
            ? { $or: [{ virtualRevision: { $exists: false } }, { virtualRevision: expectedRevision }] }
            : { virtualRevision: expectedRevision };
    const stateFilter = active
        ? { virtualDisabledAt: { $type: 'date' as const } }
        : { $or: [{ virtualDisabledAt: null }, { virtualDisabledAt: { $exists: false } }] };
    const updateDoc = active
        ? {
              $set: {
                  virtualDisabledAt: null,
                  priv: PRIV.PRIV_NONE,
                  virtualUpdatedBy: actor._id,
                  virtualUpdatedAt: now,
                  virtualRevision: expectedRevision + 1,
              },
              $unset: { virtualDisabledBy: '' as const },
          }
        : {
              $set: {
                  virtualDisabledAt: now,
                  virtualDisabledBy: actor._id,
                  priv: PRIV.PRIV_NONE,
                  virtualUpdatedBy: actor._id,
                  virtualUpdatedAt: now,
                  virtualRevision: expectedRevision + 1,
              },
          };

    const updated = await coll.findOneAndUpdate(
        { $and: [{ _id: uid, isVirtual: true }, revisionFilter, stateFilter] },
        updateDoc,
        { returnDocument: 'after' },
    );
    if (!updated) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`虚拟账号已被其他操作修改，请刷新后重试`);
    }

    invalidateUserCache(updated);
    const updatedView = serializeVirtualAccountDoc(updated);
    await oplog.add({
        type: 'virtual_account.toggle',
        domainId: input.domainId,
        operator: actor._id,
        targetUid: uid,
        before: { uname: currentView.uname, active: currentView.active, revision: currentView.revision },
        after: { uname: updatedView.uname, active: updatedView.active, revision: updatedView.revision },
        time: now,
        ...buildVirtualAccountAuditFields(input),
    });
    logger.info(
        'Virtual account toggled domain=%s actor=%d uid=%d active=%s revision=%d result=success',
        input.domainId,
        actor._id,
        uid,
        String(active),
        updatedView.revision,
    );
    return updatedView;
}

export const virtualAccountModel = {
    VIRTUAL_ACCOUNT_EMAIL_DOMAIN,
    VIRTUAL_ACCOUNT_HASH_TYPE,
    ensureVirtualAccountIndexes,
    isVirtualAccountDoc,
    canonicalVirtualAccountName,
    canonicalVirtualAccountBio,
    parseVirtualAccountUid,
    virtualAccountPlaceholderEmail,
    isReservedVirtualAccountEmail,
    toVirtualAccountSummary,
    listVirtualAccountUids,
    listVirtualAccounts,
    getVirtualAccountByUid,
    getVirtualAccountsByUids,
    requireAssignableVirtualAccount,
    createVirtualAccount,
    updateVirtualAccount,
    setVirtualAccountActive,
};

export async function apply(): Promise<void> {
    if ((global as any).Hydro?.model) {
        (global as any).Hydro.model.virtualAccount = virtualAccountModel;
    }
    await ensureVirtualAccountIndexes();
}

export default virtualAccountModel;
if ((global as any).Hydro?.model) {
    (global as any).Hydro.model.virtualAccount = virtualAccountModel;
}
