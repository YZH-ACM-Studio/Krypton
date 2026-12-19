import { cloneDeep } from 'lodash';
import { ObjectId } from 'mongodb';
import type { Context } from '../context';
import { OplogDoc } from '../interface';
import { isCredentialSecretKey } from '../lib/credential-sanitizer';
import bus from '../service/bus';
import db from '../service/db';
import type { ConnectionHandler, Handler } from '../service/server';

export const coll = db.collection('oplog');

export async function add(data: Partial<OplogDoc> & { type: string }): Promise<ObjectId> {
    const _data = { ...data };
    if (_data._id) {
        _data.id = _data._id;
        delete _data._id;
    }
    const res = await coll.insertOne({ _id: new ObjectId(), ..._data });
    return res.insertedId;
}

function safeKeys(data: any) {
    if (['string', 'number', 'boolean'].includes(typeof data)) return data;
    if (data instanceof Array) for (const d of data) safeKeys(d);
    else if (data instanceof ObjectId) return data;
    else if (data instanceof Object) {
        for (const key in data) {
            // Handler args are copied into the generic oplog. Keep the list
            // exact (so harmless metadata such as tokenType remains useful),
            // but cover every credential spelling used by account/security
            // handlers. `__*` remains the convention for secret-bearing bulk
            // payloads such as account imports.
            if (isCredentialSecretKey(key)) {
                delete data[key];
                continue;
            }
            safeKeys(data[key]);
            if (key.includes('$') || key.includes('.')) {
                data[key.replace(/[$.]/g, '_')] = data[key];
                delete data[key];
            }
        }
    }
    return data;
}

export async function log<T extends Handler | ConnectionHandler>(handler: T, type: string, data: any) {
    const args = safeKeys(cloneDeep(handler.args));
    await bus.parallel('oplog/log', type, handler, args, data);
    const res = await coll.insertOne({
        ...data,
        _id: new ObjectId(),
        type,
        time: new Date(),
        domainId: handler.args.domainId,
        ua: handler.request.headers?.['user-agent'],
        referer: handler.request.headers?.referer,
        path: handler.request.path,
        args,
        operator: handler.user?._id,
        operateIp: handler.request.ip,
        json: safeKeys(cloneDeep(handler.request.json)),
    });
    return res.insertedId;
}

export async function get(id: ObjectId) {
    return await coll.findOne({ _id: id });
}

export async function apply(ctx?: Context) {
    await (ctx?.db || db).ensureIndexes(
        coll,
        {
            key: { type: 1, uid: 1, time: -1 },
            name: 'typeUidTime',
            partialFilterExpression: { uid: { $exists: true } },
        },
        {
            key: { targetUid: 1, time: -1, type: 1 },
            name: 'targetUidTime',
            partialFilterExpression: { targetUid: { $exists: true } },
        },
        {
            key: { targetUids: 1, time: -1, type: 1 },
            name: 'targetUidsTime',
            partialFilterExpression: { targetUids: { $exists: true } },
        },
        {
            key: { domainId: 1, namespaceId: 1, time: -1, _id: -1 },
            name: 'domainNamespaceTime',
            partialFilterExpression: { namespaceId: { $exists: true } },
        },
        {
            key: { domainId: 1, rid: 1, type: 1 },
            name: 'domainRidType',
            partialFilterExpression: { rid: { $exists: true } },
        },
        {
            key: { domainId: 1, batchId: 1, type: 1 },
            name: 'domainBatchType',
            partialFilterExpression: { batchId: { $exists: true } },
        },
    );
}

global.Hydro.model.oplog = {
    apply,
    coll,
    add,
    get,
    log,
};
