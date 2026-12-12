import { Filter, ObjectId } from 'mongodb';
import { PERM, PRIV } from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { localizedErrorText, NotAssignedError } from '../error';
import { Tdoc } from '../interface';
import { studentDirectory } from '../service/student-directory';

const logger = new Logger('homework-access');

export function canBypassHomeworkAccess(user: any, tdoc?: Tdoc): boolean {
    return (
        !!(tdoc && user.own(tdoc)) ||
        user.hasPerm(PERM.PERM_VIEW_HIDDEN_HOMEWORK) ||
        user.hasPerm(PERM.PERM_EDIT_HOMEWORK) ||
        user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)
    );
}

export async function getHomeworkUserGroupIds(domainId: string, uid: number): Promise<Set<string>> {
    try {
        const student = await studentDirectory().findStudentByUserId(domainId, uid);
        return new Set((student?.groupIds || []).map((groupId: ObjectId) => String(groupId)));
    } catch (error) {
        logger.error('Homework user-group lookup failed domain=%s uid=%d error=%o', domainId, uid, error);
        throw error;
    }
}

export function participantGroupObjectIds(groupIds: Set<string>): ObjectId[] {
    return Array.from(groupIds).map((groupId) => new ObjectId(groupId));
}

export function homeworkParticipantGroups(tdoc: Pick<Tdoc, 'participantScopeMode' | 'participantGroupIds'>): readonly ObjectId[] {
    return tdoc.participantScopeMode === 'groups' ? tdoc.participantGroupIds || [] : [];
}

export function homeworkParticipantScopeAllows(tdoc: Tdoc, groupIds: Set<string>): boolean {
    return homeworkParticipantGroups(tdoc).some((groupId) => groupIds.has(String(groupId)));
}

export async function assertHomeworkAccess(domainId: string, tdoc: Tdoc, user: any, audience: 'viewer' | 'participant' = 'viewer'): Promise<void> {
    if (audience === 'viewer' && canBypassHomeworkAccess(user, tdoc)) return;
    if (tdoc.assign?.length && !new Set(tdoc.assign).intersection(new Set(user.group || [])).size) {
        throw new NotAssignedError(localizedErrorText`homework`, tdoc.docId);
    }
    const groupIds = await getHomeworkUserGroupIds(domainId, user._id);
    if (!homeworkParticipantScopeAllows(tdoc, groupIds)) {
        logger.info(
            'Homework access denied domain=%s uid=%d docId=%s stage=participant-scope result=denied',
            domainId,
            user._id,
            String(tdoc.docId),
        );
        throw new NotAssignedError(localizedErrorText`homework`, tdoc.docId);
    }
}

export function buildHomeworkListAccessFilter(uid: number, legacyGroups: string[], participantGroupIds: ObjectId[]): Filter<Tdoc> {
    return {
        $or: [
            { maintainer: uid },
            { owner: uid },
            {
                $and: [
                    { $or: [{ assign: { $in: legacyGroups } }, { assign: { $size: 0 } }] },
                    {
                        $or: [
                            {
                                participantScopeMode: 'groups',
                                participantGroupIds: { $in: participantGroupIds },
                            },
                        ],
                    },
                    { hidden: { $ne: true } },
                ],
            },
        ],
    };
}
