import { ObjectId } from 'mongodb';
import { SolutionNotFoundError } from '../error';
import { nextSolutionVote } from '../lib/solution-vote';
import bus from '../service/bus';
import * as document from './document';

class SolutionModel {
    static add(domainId: string, pid: number, owner: number, content: string) {
        return document.add(domainId, content, owner, document.TYPE_PROBLEM_SOLUTION, null, document.TYPE_PROBLEM, pid, { reply: [], vote: 0 });
    }

    static async get(domainId: string, psid: ObjectId, parentId?: number) {
        const psdoc = await document.get(domainId, document.TYPE_PROBLEM_SOLUTION, psid);
        if (!psdoc || (parentId !== undefined && psdoc.parentId !== parentId)) throw new SolutionNotFoundError(domainId, psid);
        return psdoc;
    }

    static getMany(domainId: string, query: any, sort: any, page: number, limit: number) {
        return document
            .getMulti(domainId, document.TYPE_PROBLEM_SOLUTION, query)
            .sort(sort)
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray();
    }

    static async edit(domainId: string, psid: ObjectId, content: string, parentId?: number) {
        if (parentId !== undefined) {
            await bus.parallel('document/set', domainId, document.TYPE_PROBLEM_SOLUTION, psid, { content }, undefined);
            const updated = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM_SOLUTION,
                    docId: psid,
                    parentType: document.TYPE_PROBLEM,
                    parentId,
                },
                { $set: { content } },
                { returnDocument: 'after' },
            );
            if (!updated) throw new SolutionNotFoundError(domainId, psid);
            return updated;
        }
        return document.set(domainId, document.TYPE_PROBLEM_SOLUTION, psid, { content });
    }

    static async del(domainId: string, psid: ObjectId, parentId?: number) {
        if (parentId !== undefined) {
            const deleted = await document.coll.deleteOne({
                domainId,
                docType: document.TYPE_PROBLEM_SOLUTION,
                docId: psid,
                parentType: document.TYPE_PROBLEM,
                parentId,
            });
            if (deleted.deletedCount === 0) throw new SolutionNotFoundError(domainId, psid);
            const statusDeleted = await document.deleteMultiStatus(domainId, document.TYPE_PROBLEM_SOLUTION, { docId: psid });
            return [deleted, statusDeleted];
        }
        return await Promise.all([
            document.deleteOne(domainId, document.TYPE_PROBLEM_SOLUTION, psid),
            document.deleteMultiStatus(domainId, document.TYPE_PROBLEM_SOLUTION, { docId: psid }),
        ]);
    }

    static count(domainId: string, query: any) {
        return document.count(domainId, document.TYPE_PROBLEM_SOLUTION, query);
    }

    static getMulti(domainId: string, pid: number, query: any = {}) {
        return document
            .getMulti(domainId, document.TYPE_PROBLEM_SOLUTION, { parentType: document.TYPE_PROBLEM, parentId: pid, ...query })
            .sort({ vote: -1 });
    }

    static getByUser(domainId: string, uid: number, query: Record<string, any> = {}) {
        return document
            .getMulti(domainId, document.TYPE_PROBLEM_SOLUTION, { parentType: document.TYPE_PROBLEM, owner: uid, ...query })
            .sort({ _id: -1 });
    }

    static async getParentIdsByUser(domainId: string, uid: number): Promise<number[]> {
        const docs = await document
            .getMulti(domainId, document.TYPE_PROBLEM_SOLUTION, { parentType: document.TYPE_PROBLEM, owner: uid }, ['parentId'])
            .toArray();
        return docs.map((doc) => doc.parentId);
    }

    static async reply(domainId: string, psid: ObjectId, owner: number, content: string, parentId?: number) {
        if (parentId !== undefined) {
            const _id = new ObjectId();
            const doc = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM_SOLUTION,
                    docId: psid,
                    parentType: document.TYPE_PROBLEM,
                    parentId,
                },
                { $push: { reply: { _id, content, owner } } } as any,
                { returnDocument: 'after' },
            );
            if (!doc) throw new SolutionNotFoundError(domainId, psid);
            return [doc, _id];
        }
        return document.push(domainId, document.TYPE_PROBLEM_SOLUTION, psid, 'reply', content, owner);
    }

    static getReply(domainId: string, psid: ObjectId, psrid: ObjectId) {
        return document.getSub(domainId, document.TYPE_PROBLEM_SOLUTION, psid, 'reply', psrid);
    }

    static async editReply(domainId: string, psid: ObjectId, psrid: ObjectId, content: string, parentId?: number) {
        if (parentId !== undefined) {
            const doc = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM_SOLUTION,
                    docId: psid,
                    parentType: document.TYPE_PROBLEM,
                    parentId,
                    'reply._id': psrid,
                },
                { $set: { 'reply.$.content': content } },
                { returnDocument: 'after' },
            );
            if (!doc) throw new SolutionNotFoundError(domainId, psid);
            return doc;
        }
        return document.setSub(domainId, document.TYPE_PROBLEM_SOLUTION, psid, 'reply', psrid, { content });
    }

    static async delReply(domainId: string, psid: ObjectId, psrid: ObjectId, parentId?: number) {
        if (parentId !== undefined) {
            const doc = await document.coll.findOneAndUpdate(
                {
                    domainId,
                    docType: document.TYPE_PROBLEM_SOLUTION,
                    docId: psid,
                    parentType: document.TYPE_PROBLEM,
                    parentId,
                    'reply._id': psrid,
                },
                { $pull: { reply: { _id: psrid } } } as any,
                { returnDocument: 'after' },
            );
            if (!doc) throw new SolutionNotFoundError(domainId, psid);
            return doc;
        }
        return document.deleteSub(domainId, document.TYPE_PROBLEM_SOLUTION, psid, 'reply', psrid);
    }

    static async vote(domainId: string, psid: ObjectId, uid: number, value: 1 | -1, parentId?: number) {
        const doc = await document.get(domainId, document.TYPE_PROBLEM_SOLUTION, psid);
        if (!doc || (parentId !== undefined && doc.parentId !== parentId)) throw new SolutionNotFoundError(domainId, psid);
        const status = await document.getStatus(domainId, document.TYPE_PROBLEM_SOLUTION, psid, uid);
        const next = nextSolutionVote(status?.vote, value);
        const before = await document.setStatus(domainId, document.TYPE_PROBLEM_SOLUTION, psid, uid, { vote: next }, 'before');
        let inc = next;
        if (before?.vote) inc -= before.vote;
        const psdoc = inc
            ? parentId !== undefined
                ? await document.coll.findOneAndUpdate(
                      {
                          domainId,
                          docType: document.TYPE_PROBLEM_SOLUTION,
                          docId: psid,
                          parentType: document.TYPE_PROBLEM,
                          parentId,
                      },
                      { $inc: { vote: inc } },
                      { returnDocument: 'after' },
                  )
                : await document.inc(domainId, document.TYPE_PROBLEM_SOLUTION, psid, 'vote', inc)
            : doc;
        if (!psdoc) throw new SolutionNotFoundError(domainId, psid);
        return { ...psdoc, userVote: next };
    }

    static async getListStatus(domainId: string, psids: ObjectId[], uid: number) {
        const result: Record<string, { docId: ObjectId; vote: number }> = {};
        const res = await document
            .getMultiStatus(domainId, document.TYPE_PROBLEM_SOLUTION, { uid, docId: { $in: psids } })
            .project<any>({ docId: 1, vote: 1 })
            .toArray();
        for (const i of res) result[i.docId] = i;
        return result;
    }
}

bus.on('problem/delete', async (domainId, docId) => {
    const psids = await document
        .getMulti(domainId, document.TYPE_PROBLEM_SOLUTION, { parentType: document.TYPE_PROBLEM, parentId: docId })
        .project({ docId: 1 })
        .map((psdoc) => psdoc.docId)
        .toArray();
    return await Promise.all([
        document.deleteMulti(domainId, document.TYPE_PROBLEM_SOLUTION, { docId: { $in: psids } }),
        document.deleteMultiStatus(domainId, document.TYPE_PROBLEM_SOLUTION, { docId: { $in: psids } }),
    ]);
});

export default SolutionModel;
global.Hydro.model.solution = SolutionModel;
