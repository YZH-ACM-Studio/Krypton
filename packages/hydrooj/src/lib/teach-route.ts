import { isTeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { localizeError, localizedErrorText, NotFoundError, PermissionError, ValidationError } from '../error';
import type { ResolvedTeachAccess } from './teach-permissions';

/** A refreshed grade request must still have every permission used by its preview. */
export function gradeRosterRequested(mode: string, access: Pick<ResolvedTeachAccess, 'canView' | 'canViewGrades' | 'canViewRoster'>) {
    if (mode !== 'roster' && mode !== 'accounts') throw new ValidationError('grades');
    if (!access.canView || !access.canViewGrades) throw localizeError(new PermissionError(), '你没有查看本场成绩的权限。');
    if (mode === 'roster' && !access.canViewRoster) throw localizeError(new PermissionError(), '你没有查看本场花名册的权限。');
    return mode === 'roster';
}

export function teachMissing(): never {
    throw localizeError(new NotFoundError(), '题目集不存在');
}

export function teachRouteType(value: unknown) {
    if (!isTeachType(value)) teachMissing();
    return value;
}

export function teachRouteId(value: unknown) {
    if (typeof value !== 'string' || !/^[0-9a-f]{24}$/i.test(value)) teachMissing();
    return new ObjectId(value);
}

export function teachDomainId(handler: { domain?: { _id?: unknown } }): string {
    const id = handler.domain?._id;
    if (typeof id !== 'string' || !id) throw new ValidationError('domainId', null, localizedErrorText`域无效。`);
    return id;
}
