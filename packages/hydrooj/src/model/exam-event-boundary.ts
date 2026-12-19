import { AsyncLocalStorage } from 'node:async_hooks';
import type { ObjectId } from 'mongodb';
import { withDomainLifecycleMutation } from './domain-lifecycle-boundary';

export type ExamDomainExistsCheck = (domainId: string) => Promise<boolean>;

export class ExamDomainNotFoundError extends Error {
    readonly reason = 'domain_not_found' as const;

    constructor(public readonly domainId: string) {
        super('domain_not_found');
        this.name = 'ExamDomainNotFoundError';
    }
}

const examEventBoundaryTails = new Map<string, Promise<void>>();
const ownedExamDomainMutations = new AsyncLocalStorage<ReadonlyMap<string, boolean>>();
let registeredDomainExistsCheck: ExamDomainExistsCheck | undefined;

export function registerExamDomainExistsCheck(check: ExamDomainExistsCheck): () => void {
    const previous = registeredDomainExistsCheck;
    registeredDomainExistsCheck = check;
    return () => {
        if (registeredDomainExistsCheck === check) registeredDomainExistsCheck = previous;
    };
}

export async function withExamDomainMutation<T>(
    domainId: string,
    work: () => Promise<T>,
    options?: {
        domainExists?: ExamDomainExistsCheck;
        onMissingDomain?: () => never;
    },
): Promise<T> {
    const inherited = ownedExamDomainMutations.getStore();
    const check = options?.domainExists ?? registeredDomainExistsCheck;
    const verifyDomain = async () => {
        if (!check) return false;
        if (!(await check(domainId))) {
            if (options?.onMissingDomain) options.onMissingDomain();
            throw new ExamDomainNotFoundError(domainId);
        }
        return true;
    };
    if (inherited?.has(domainId)) {
        const alreadyVerified = inherited.get(domainId) === true;
        if (!alreadyVerified || options?.domainExists) {
            await verifyDomain();
        }
        return work();
    }
    return withDomainLifecycleMutation(domainId, async () => {
        const verified = await verifyDomain();
        const next = new Map(inherited);
        next.set(domainId, verified);
        return ownedExamDomainMutations.run(next, work);
    });
}

/**
 * Serializes the short cross-collection invariant boundary for one ExamEvent
 * inside the domain lifecycle mutation fence.
 *
 * This site runs one Hydro process. Event scope/lifecycle changes and their
 * network assignment/config writes share this gate so Mongo document-level
 * CAS cannot leave a new-school event pointing at old-school network facts or
 * write orphan exam.* documents after DomainModel.del.
 */
export async function withExamEventBoundary<T>(
    domainId: string,
    eventId: ObjectId,
    work: () => Promise<T>,
    options?: {
        domainExists?: ExamDomainExistsCheck;
        onMissingDomain?: () => never;
    },
): Promise<T> {
    return withExamDomainMutation(
        domainId,
        async () => {
            const key = `${domainId}\0${eventId.toHexString()}`;
            const previous = examEventBoundaryTails.get(key) || Promise.resolve();
            let release!: () => void;
            const current = new Promise<void>((resolve) => {
                release = resolve;
            });
            examEventBoundaryTails.set(key, current);
            await previous;
            try {
                return await work();
            } finally {
                release();
                if (examEventBoundaryTails.get(key) === current) examEventBoundaryTails.delete(key);
            }
        },
        options,
    );
}
