import { PRIV } from '@hydrooj/common/permission';
import { Logger } from '@hydrooj/utils';
import { ObjectId } from 'mongodb';
import { localizedErrorText, PrivilegeError, ValidationError } from '../error';
import db from '../service/db';
import * as oplog from './oplog';

declare module './problem' {
    interface ProblemDoc {
        /** Independent non-login display attribution. Never alters owner, permits, or contributions. */
        virtualAttributionId?: ObjectId;
    }
}

export const VIRTUAL_ATTRIBUTIONS_COLLECTION = 'krypton.virtualAttributions';
const MAX_NAME_LENGTH = 60;
const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;
const logger = new Logger('virtual-attribution');

export interface VirtualAttributionDoc {
    _id: ObjectId;
    name: string;
    nameKey: string;
    active: boolean;
    revision: number;
    createdBy: number;
    createdAt: Date;
    updatedBy: number;
    updatedAt: Date;
    disabledBy?: number;
    disabledAt?: Date;
}

export interface VirtualAttributionView {
    id: string;
    name: string;
    active: boolean;
    revision: number;
    createdAt: string;
    updatedAt: string;
    disabledAt?: string;
}

export interface VirtualAttributionDisplay {
    id: string;
    name: string;
    active: boolean;
}

export interface VirtualAttributionActor {
    _id: number;
    hasPriv: (...privs: number[]) => boolean;
}

function collection() {
    return db.collection<VirtualAttributionDoc>(VIRTUAL_ATTRIBUTIONS_COLLECTION);
}

function isDuplicateKeyError(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 11000);
}

function requireSystemAdmin(actor: VirtualAttributionActor | null | undefined): VirtualAttributionActor {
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
    const parsed = typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : raw;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`展示署名版本号无效`);
    }
    return parsed;
}

export function canonicalVirtualAttributionName(raw: unknown): { name: string; nameKey: string } {
    if (typeof raw !== 'string') {
        throw new ValidationError('name', null, localizedErrorText`展示署名名称必须是字符串`);
    }
    const name = raw.trim();
    if (!name) {
        throw new ValidationError('name', null, localizedErrorText`请填写展示署名名称`);
    }
    if (name.length > MAX_NAME_LENGTH) {
        throw new ValidationError('name', null, localizedErrorText`展示署名名称不能超过 60 个字符`);
    }
    if (/\p{Cc}/u.test(name)) {
        throw new ValidationError('name', null, localizedErrorText`展示署名名称不能包含控制字符`);
    }
    return { name, nameKey: name.toLocaleLowerCase('zh-CN') };
}

export function parseVirtualAttributionId(raw: unknown, field = 'virtualAttributionId'): ObjectId | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (raw instanceof ObjectId) return raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        if (!OBJECT_ID_HEX.test(trimmed)) {
            throw new ValidationError(field, null, localizedErrorText`展示署名编号无效`);
        }
        return new ObjectId(trimmed.toLowerCase());
    }
    throw new ValidationError(field, null, localizedErrorText`展示署名编号无效`);
}

function requireVirtualAttributionId(raw: unknown, field = 'id'): ObjectId {
    const parsed = parseVirtualAttributionId(raw, field);
    if (!parsed) throw new ValidationError(field, null, localizedErrorText`展示署名编号无效`);
    return parsed;
}

function serializeDoc(doc: VirtualAttributionDoc): VirtualAttributionView {
    if (
        !(doc._id instanceof ObjectId) ||
        typeof doc.name !== 'string' ||
        !doc.name.trim() ||
        typeof doc.active !== 'boolean' ||
        typeof doc.revision !== 'number' ||
        !Number.isSafeInteger(doc.revision) ||
        doc.revision < 1 ||
        !(doc.createdAt instanceof Date) ||
        !(doc.updatedAt instanceof Date)
    ) {
        throw new TypeError(`virtual attribution document is malformed id=${String(doc?._id)}`);
    }
    return {
        id: doc._id.toHexString(),
        name: doc.name,
        active: doc.active,
        revision: doc.revision,
        createdAt: doc.createdAt.toISOString(),
        updatedAt: doc.updatedAt.toISOString(),
        ...(doc.disabledAt instanceof Date ? { disabledAt: doc.disabledAt.toISOString() } : {}),
    };
}

export function toVirtualAttributionDisplay(view: VirtualAttributionView): VirtualAttributionDisplay {
    return { id: view.id, name: view.name, active: view.active };
}

export async function ensureVirtualAttributionIndexes(): Promise<void> {
    const coll = collection();
    await Promise.all([
        coll.createIndex({ nameKey: 1 }, { name: 'virtual_attribution_name_uq', unique: true }),
        coll.createIndex({ active: 1, nameKey: 1 }, { name: 'virtual_attribution_active_name' }),
    ]);
}

export async function listVirtualAttributions(options: { activeOnly?: boolean } = {}): Promise<VirtualAttributionView[]> {
    const filter = options.activeOnly === true ? { active: true } : {};
    const docs = await collection()
        .find(filter)
        .sort({ active: -1, nameKey: 1, _id: 1 })
        .toArray();
    return docs.map(serializeDoc);
}

export async function getVirtualAttributionById(id: ObjectId | string | null | undefined): Promise<VirtualAttributionView | null> {
    if (id === undefined || id === null || id === '') return null;
    const oid = parseVirtualAttributionId(id);
    if (!oid) return null;
    const doc = await collection().findOne({ _id: oid });
    return doc ? serializeDoc(doc) : null;
}

export async function getVirtualAttributionsByIds(
    ids: ReadonlyArray<ObjectId | string | null | undefined>,
): Promise<Map<string, VirtualAttributionView>> {
    const unique = new Map<string, ObjectId>();
    for (const raw of ids) {
        if (raw === undefined || raw === null || raw === '') continue;
        const oid = parseVirtualAttributionId(raw);
        if (!oid) continue;
        unique.set(oid.toHexString(), oid);
    }
    const result = new Map<string, VirtualAttributionView>();
    if (!unique.size) return result;
    const docs = await collection()
        .find({ _id: { $in: [...unique.values()] } })
        .toArray();
    for (const doc of docs) {
        const view = serializeDoc(doc);
        result.set(view.id, view);
    }
    return result;
}

export async function requireAssignableVirtualAttribution(id: ObjectId | string): Promise<VirtualAttributionView> {
    const oid = requireVirtualAttributionId(id, 'virtualAttributionId');
    const doc = await collection().findOne({ _id: oid });
    if (!doc) {
        throw new ValidationError('virtualAttributionId', null, localizedErrorText`展示署名不存在，请刷新后重试`);
    }
    const view = serializeDoc(doc);
    if (!view.active) {
        throw new ValidationError('virtualAttributionId', null, localizedErrorText`展示署名已停用，不能用于新的挂名`);
    }
    return view;
}

export async function createVirtualAttribution(input: {
    domainId: string;
    actor: VirtualAttributionActor;
    name: unknown;
}): Promise<VirtualAttributionView> {
    const actor = requireSystemAdmin(input.actor);
    const { name, nameKey } = canonicalVirtualAttributionName(input.name);
    const coll = collection();
    const existing = await coll.findOne({ nameKey });
    if (existing) {
        throw new ValidationError('name', null, localizedErrorText`展示署名名称已存在`);
    }
    const now = new Date();
    const doc: VirtualAttributionDoc = {
        _id: new ObjectId(),
        name,
        nameKey,
        active: true,
        revision: 1,
        createdBy: actor._id,
        createdAt: now,
        updatedBy: actor._id,
        updatedAt: now,
    };
    try {
        await coll.insertOne(doc);
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            throw new ValidationError('name', null, localizedErrorText`展示署名名称已存在`);
        }
        throw error;
    }
    await oplog.add({
        type: 'virtual_attribution.create',
        domainId: input.domainId,
        operator: actor._id,
        attributionId: doc._id,
        after: { name: doc.name, active: true, revision: 1 },
        time: now,
    });
    logger.info(
        'Virtual attribution created domain=%s actor=%d id=%s revision=1 result=success',
        input.domainId,
        actor._id,
        doc._id.toHexString(),
    );
    return serializeDoc(doc);
}

export async function renameVirtualAttribution(input: {
    domainId: string;
    actor: VirtualAttributionActor;
    id: unknown;
    name: unknown;
    expectedRevision: unknown;
}): Promise<VirtualAttributionView> {
    const actor = requireSystemAdmin(input.actor);
    const oid = requireVirtualAttributionId(input.id, 'id');
    const { name, nameKey } = canonicalVirtualAttributionName(input.name);
    const expectedRevision = requirePositiveRevision(input.expectedRevision);
    const coll = collection();
    const current = await coll.findOne({ _id: oid });
    if (!current) {
        throw new ValidationError('id', null, localizedErrorText`展示署名不存在，请刷新后重试`);
    }
    if (current.revision !== expectedRevision) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`展示署名已被其他操作修改，请刷新后重试`);
    }
    if (current.name === name) {
        throw new ValidationError('name', null, localizedErrorText`新名称与当前名称相同`);
    }
    const duplicate = await coll.findOne({ nameKey, _id: { $ne: oid } });
    if (duplicate) {
        throw new ValidationError('name', null, localizedErrorText`展示署名名称已存在`);
    }
    const now = new Date();
    let updated: VirtualAttributionDoc | null;
    try {
        updated = await coll.findOneAndUpdate(
            { _id: oid, revision: expectedRevision },
            { $set: { name, nameKey, updatedBy: actor._id, updatedAt: now }, $inc: { revision: 1 } },
            { returnDocument: 'after' },
        );
    } catch (error) {
        if (isDuplicateKeyError(error)) {
            throw new ValidationError('name', null, localizedErrorText`展示署名名称已存在`);
        }
        throw error;
    }
    if (!updated) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`展示署名已被其他操作修改，请刷新后重试`);
    }
    await oplog.add({
        type: 'virtual_attribution.rename',
        domainId: input.domainId,
        operator: actor._id,
        attributionId: oid,
        before: { name: current.name, revision: current.revision },
        after: { name: updated.name, revision: updated.revision },
        time: now,
    });
    logger.info(
        'Virtual attribution renamed domain=%s actor=%d id=%s revision=%d result=success',
        input.domainId,
        actor._id,
        oid.toHexString(),
        updated.revision,
    );
    return serializeDoc(updated);
}

export async function disableVirtualAttribution(input: {
    domainId: string;
    actor: VirtualAttributionActor;
    id: unknown;
    expectedRevision: unknown;
}): Promise<VirtualAttributionView> {
    const actor = requireSystemAdmin(input.actor);
    const oid = requireVirtualAttributionId(input.id, 'id');
    const expectedRevision = requirePositiveRevision(input.expectedRevision);
    const coll = collection();
    const current = await coll.findOne({ _id: oid });
    if (!current) {
        throw new ValidationError('id', null, localizedErrorText`展示署名不存在，请刷新后重试`);
    }
    if (!current.active) {
        throw new ValidationError('active', null, localizedErrorText`该展示署名已停用`);
    }
    if (current.revision !== expectedRevision) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`展示署名已被其他操作修改，请刷新后重试`);
    }
    const now = new Date();
    const updated = await coll.findOneAndUpdate(
        { _id: oid, revision: expectedRevision, active: true },
        {
            $set: {
                active: false,
                disabledBy: actor._id,
                disabledAt: now,
                updatedBy: actor._id,
                updatedAt: now,
            },
            $inc: { revision: 1 },
        },
        { returnDocument: 'after' },
    );
    if (!updated) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`展示署名已被其他操作修改，请刷新后重试`);
    }
    await oplog.add({
        type: 'virtual_attribution.disable',
        domainId: input.domainId,
        operator: actor._id,
        attributionId: oid,
        before: { name: current.name, active: true, revision: current.revision },
        after: { name: updated.name, active: false, revision: updated.revision },
        time: now,
    });
    logger.info(
        'Virtual attribution disabled domain=%s actor=%d id=%s revision=%d result=success',
        input.domainId,
        actor._id,
        oid.toHexString(),
        updated.revision,
    );
    return serializeDoc(updated);
}

export const virtualAttributionModel = {
    VIRTUAL_ATTRIBUTIONS_COLLECTION,
    ensureVirtualAttributionIndexes,
    canonicalVirtualAttributionName,
    parseVirtualAttributionId,
    listVirtualAttributions,
    getVirtualAttributionById,
    getVirtualAttributionsByIds,
    requireAssignableVirtualAttribution,
    createVirtualAttribution,
    renameVirtualAttribution,
    disableVirtualAttribution,
    toVirtualAttributionDisplay,
};

export async function apply(): Promise<void> {
    if ((global as any).Hydro?.model) {
        (global as any).Hydro.model.virtualAttribution = virtualAttributionModel;
    }
    await ensureVirtualAttributionIndexes();
}

export default virtualAttributionModel;
