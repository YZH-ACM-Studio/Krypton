import { UserModel } from 'hydrooj';

/**
 * Evict `UserModel.cache` entries for every affected UID after direct
 * `UserModel.coll.updateOne` / `updateMany` mutations bypass `UserModel.setById`.
 */
export async function invalidateUserCacheByUids(uids: readonly number[], domainId?: string): Promise<void> {
    if (typeof UserModel._deleteUserCache !== 'function') return;
    const uniqueUids = Array.from(new Set(uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0)));
    if (uniqueUids.length === 0) return;

    const coll = UserModel.coll as unknown as {
        find?: (
            query: unknown,
            options: unknown,
        ) => {
            toArray: () => Promise<Array<{
                _id: number;
                uname?: unknown;
                mail?: unknown;
                unameLower?: unknown;
                mailLower?: unknown;
            }>>;
        };
    };

    if (typeof coll?.find === 'function') {
        const users = await coll
            .find(
                { _id: { $in: uniqueUids } },
                { projection: { _id: 1, uname: 1, mail: 1, unameLower: 1, mailLower: 1 } },
            )
            .toArray();
        const foundIds = new Set<number>();
        for (const user of users) {
            if (!user || typeof user._id !== 'number') continue;
            foundIds.add(user._id);
            UserModel._deleteUserCache({
                _id: user._id,
                ...(typeof user.uname === 'string' ? { uname: user.uname } : {}),
                ...(typeof user.mail === 'string' ? { mail: user.mail } : {}),
                ...(typeof user.unameLower === 'string' ? { unameLower: user.unameLower } : {}),
                ...(typeof user.mailLower === 'string' ? { mailLower: user.mailLower } : {}),
            });
        }
        if (domainId && foundIds.size < uniqueUids.length) {
            UserModel._deleteUserCache(domainId);
        }
        return;
    }

    if (domainId) {
        UserModel._deleteUserCache(domainId);
    } else {
        for (const uid of uniqueUids) UserModel._deleteUserCache({ _id: uid });
    }
}
