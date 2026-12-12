import { isTeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import { localizeError, localizedErrorText, NotFoundError, ValidationError } from '../error';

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
