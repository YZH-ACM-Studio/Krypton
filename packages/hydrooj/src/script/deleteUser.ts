import Schema from 'schemastery';
import { Context } from '../context';
import { PRIV } from '../model/builtin';
import TokenModel from '../model/token';
import user from '../model/user';
import db from '../service/db';

const collDocument = db.collection('document');
const collDocumentStatus = db.collection('document.status');
const collDomainUser = db.collection('domain.user');
const collRecord = db.collection('record');
const collMessage = db.collection('message');

export async function runCleanUserEffect({ uid }: { uid: number }) {
    await collDocument.deleteMany({ owner: uid });
    await collDocumentStatus.deleteMany({ uid });
    await collRecord.deleteMany({ uid });
    await collDomainUser.deleteMany({ uid });
    await collMessage.deleteMany({ $or: [{ from: uid }, { to: uid }] });
    await TokenModel.delByUid(uid);
    await user.setPriv(uid, PRIV.PRIV_NONE);
    return true;
}

export const apply = (ctx: Context) => {
    ctx.addScript(
        'cleanUserEffect',
        'clear user effects',
        Schema.object({
            uid: Schema.number(),
        }),
        runCleanUserEffect,
    );
    ctx.inject(['worker'], (c) => {
        c.worker.addHandler('script', async (task: { _id?: unknown; id?: string; args?: { uid?: number } }) => {
            if (task?.id !== 'cleanUserEffect' || typeof task.args?.uid !== 'number') return;
            const udoc = await user.getById('system', task.args.uid);
            if (!udoc || !udoc.del) return;
            if (task._id && String(udoc.del) !== String(task._id)) return;
            await runCleanUserEffect({ uid: task.args.uid });
        });
    });
};
