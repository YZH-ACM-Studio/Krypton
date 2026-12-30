import { Filter } from 'mongodb';
import { Context } from '../context';
import { TokenDoc } from '../interface';
import db from '../service/db';
import { ArgMethod, randomstring } from '../utils';

class TokenModel {
    static coll = db.collection('token');
    static TYPE_SESSION = 0;
    static TYPE_REGISTRATION = 2;
    static TYPE_CHANGEMAIL = 3;
    static TYPE_OAUTH = 4;
    static TYPE_LOSTPASS = 5;
    static TYPE_EXPORT = 6;
    static TYPE_IMPORT = 7;
    static TYPE_WEBAUTHN = 8;
    static TYPE_PROBLEM_STATEMENT_CONFIRMATION = 9;
    static TYPE_TEXTS = {
        [TokenModel.TYPE_SESSION]: 'Session',
        [TokenModel.TYPE_REGISTRATION]: 'Registration',
        [TokenModel.TYPE_CHANGEMAIL]: 'Change Email',
        [TokenModel.TYPE_OAUTH]: 'OAuth',
        [TokenModel.TYPE_LOSTPASS]: 'Lost Password',
        [TokenModel.TYPE_EXPORT]: 'Export',
        [TokenModel.TYPE_IMPORT]: 'Import',
        [TokenModel.TYPE_WEBAUTHN]: 'WebAuthn',
        [TokenModel.TYPE_PROBLEM_STATEMENT_CONFIRMATION]: 'Problem Statement Confirmation',
    };

    static async add(tokenType: number, expireSeconds: number, data: any, id = randomstring(32)): Promise<[string, TokenDoc]> {
        const now = new Date();
        const payload = {
            ...data,
            _id: id,
            tokenType,
            createAt: now,
            updateAt: now,
            expireAt: new Date(now.getTime() + expireSeconds * 1000),
        };
        await TokenModel.coll.insertOne(payload);
        return [id, payload];
    }

    @ArgMethod
    static async get(tokenId: string, tokenType: number): Promise<TokenDoc | null> {
        if (typeof tokenId !== 'string' || !tokenId) return null;
        return await TokenModel.coll.findOne({ _id: tokenId, tokenType, expireAt: { $gt: new Date() } });
    }

    static getMulti(tokenType: number, query: Filter<TokenDoc> = {}) {
        return TokenModel.coll.find({ tokenType, ...query });
    }

    static async consume(tokenId: string, tokenType: number, scope: Filter<TokenDoc>) {
        if (typeof tokenId !== 'string' || !tokenId) return null;
        return await TokenModel.coll.findOneAndDelete({ ...scope, _id: tokenId, tokenType, expireAt: { $gt: new Date() } });
    }

    static async update(tokenId: string, tokenType: number, expireSeconds: number, data: object) {
        if (typeof tokenId !== 'string' || !tokenId) return null;
        const now = new Date();
        const res = await TokenModel.coll.findOneAndUpdate(
            { _id: tokenId, tokenType, expireAt: { $gt: now } },
            {
                $set: {
                    ...data,
                    updateAt: now,
                    expireAt: new Date(now.getTime() + expireSeconds * 1000),
                    tokenType,
                },
            },
            { returnDocument: 'after' },
        );
        return res;
    }

    @ArgMethod
    static async del(tokenId: string, tokenType: number) {
        if (typeof tokenId !== 'string' || !tokenId) return false;
        const result = await TokenModel.coll.deleteOne({ _id: tokenId, tokenType });
        return !!result.deletedCount;
    }

    static async createOrUpdate(tokenType: number, expireSeconds: number, data: any): Promise<string> {
        const d = await TokenModel.coll.findOne({ tokenType, ...data, expireAt: { $gt: new Date() } });
        if (d) {
            const updated = await TokenModel.update(d._id, tokenType, expireSeconds, data);
            if (updated) return d._id;
        }
        const res = await TokenModel.add(tokenType, expireSeconds, data);
        return res[0];
    }

    @ArgMethod
    static getSessionListByUid(uid: number) {
        return TokenModel.coll.find({ uid, tokenType: TokenModel.TYPE_SESSION }).sort('updateAt', -1).limit(100).toArray();
    }

    /** Include sessions where this account is the original actor currently using proxy identity. */
    static getAccountSessionListByUid(uid: number) {
        return TokenModel.coll.find({
            tokenType: TokenModel.TYPE_SESSION,
            $or: [{ uid }, { sudoUid: uid }],
        }).sort('updateAt', -1).limit(100).toArray();
    }

    @ArgMethod
    static async getMostRecentSessionByUid(uid: number, projection: string[]) {
        return await TokenModel.coll.findOne(
            { uid, tokenType: TokenModel.TYPE_SESSION },
            { projection: { _id: 0, ...Object.fromEntries(projection.map((i) => [i, 1])) }, sort: { updateAt: -1 } },
        );
    }

    @ArgMethod
    static delByUid(uid: number, tokenType?: number) {
        const filter: Filter<TokenDoc> = { uid };
        if (tokenType !== undefined) filter.tokenType = tokenType;
        return TokenModel.coll.deleteMany(filter);
    }

    /** Revoke owned tokens plus any proxy session whose original actor is this account. */
    static delAccountAccessByUid(uid: number) {
        return TokenModel.coll.deleteMany({
            $or: [
                { uid },
                { tokenType: TokenModel.TYPE_SESSION, sudoUid: uid },
            ],
        });
    }
}

export async function apply(ctx: Context) {
    await ctx.db.ensureIndexes(
        TokenModel.coll,
        { key: { uid: 1, tokenType: 1, updateAt: -1 }, name: 'basic', sparse: true },
        {
            key: { sudoUid: 1, tokenType: 1, updateAt: -1 },
            name: 'sudoSession',
            partialFilterExpression: { sudoUid: { $exists: true } },
        },
        { key: { expireAt: -1 }, name: 'expire', expireAfterSeconds: 0 },
    );
}
export default TokenModel;
global.Hydro.model.token = TokenModel;
