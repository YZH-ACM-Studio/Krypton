import { ObjectId } from 'mongodb';
import {
    isRecord,
    assertSetCreateAllowed,
    isContestPurpose,
    teachTypeOfContestRule,
    type SetPaperPoints,
    type SetProblemPoints,
    type SetPurpose,
    type TeachType,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { ContestNotFoundError, localizedErrorText, ValidationError } from '../error';
import { rejectSetConfigError } from '../lib/set-config-error';
import type { TeachActor } from '../lib/teach-access';
import { canReadTeachCopyInDomain, loadUsableDocIds } from '../lib/teach-copy';
import { copiedDraftUpdate, selectCopiedDraftFields } from '../lib/set-publication';
import { PERM, PRIV } from '../model/builtin';
import * as contest from '../model/contest';
import { assertProblemBankSelection, type ProblemAclUser } from '../model/problem-access';
import { Handler } from '../service/server';

const logger = new Logger('set-draft');

function actorOf(handler: Handler): TeachActor {
    const actor = handler.user as TeachActor | undefined;
    if (!actor || typeof actor._id !== 'number' || typeof actor.hasPerm !== 'function' || typeof actor.hasPriv !== 'function' || typeof actor.own !== 'function') {
        throw new ValidationError('user', null, localizedErrorText`用户无效。`);
    }
    return actor;
}

function sourceTeachType(rule: unknown): TeachType {
    if (rule === 'contest') return 'exam';
    try {
        return teachTypeOfContestRule(rule);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'teach_rule_unsupported') {
            missingSource();
        }
        throw error;
    }
}

function missingSource(): never {
    throw new ValidationError('sourceId', null, localizedErrorText`要复制的题目集不存在。`);
}

function targetTeachType(kind: SetPurpose): TeachType {
    return kind === 'contest' ? 'exam' : kind;
}

function isExcludedPointEntry(sourceSetPoints: unknown, pid: number): boolean {
    if (!isRecord(sourceSetPoints)) return false;
    const entry = sourceSetPoints[String(pid)];
    return isRecord(entry) && entry.excluded === true;
}

function sanitizeCopiedSetPoints(sourceSetPoints: unknown, pids: readonly number[]): SetPaperPoints | undefined {
    if (!isRecord(sourceSetPoints) || pids.length === 0) return undefined;
    const entries: Array<[number, SetProblemPoints]> = [];
    for (const pid of pids) {
        const raw = sourceSetPoints[String(pid)];
        if (!isRecord(raw) || raw.excluded === true) continue;
        if (typeof raw.points !== 'number' || !Number.isFinite(raw.points) || raw.points < 0) continue;
        if (typeof raw.rawMax !== 'number' || !Number.isFinite(raw.rawMax) || raw.rawMax < 0) continue;
        if (raw.rawMax === 0 && raw.points !== 0) continue;
        entries.push([
            pid,
            {
                points: raw.points,
                rawMax: raw.rawMax,
                ...(raw.fromLegacyWeight === true ? { fromLegacyWeight: true as const } : {}),
            },
        ]);
    }
    if (entries.length === 0 || entries.length !== pids.length) return undefined;
    return Object.fromEntries(entries);
}

class SetDraftCreateHandler extends Handler {
    async post(raw: unknown) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        if (!isRecord(raw)) throw new ValidationError('query', null, localizedErrorText`请求参数无效。`);
        const domainId = this.domain?._id;
        if (typeof domainId !== 'string' || !domainId) throw new ValidationError('domainId', null, localizedErrorText`域无效。`);
        let kind;
        try {
            kind = assertSetCreateAllowed(
                {
                    privEditSystem: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                    createHomework: this.user.hasPerm(PERM.PERM_CREATE_HOMEWORK),
                    createExam: this.user.hasPerm(PERM.PERM_CREATE_CONTEST),
                    createPractice: this.user.hasPerm(PERM.PERM_CREATE_TRAINING),
                },
                raw.kind,
            );
        } catch (error) {
            rejectSetConfigError('set', error);
        }
        if (!isContestPurpose(kind)) {
            throw new ValidationError('kind', null, localizedErrorText`练习仍从练习入口创建。`);
        }
        const sourceId = raw.sourceId;
        if (sourceId !== undefined) {
            if (typeof sourceId !== 'string' || !/^[0-9a-f]{24}$/i.test(sourceId)) {
                missingSource();
            }
            const sourceObjectId = new ObjectId(sourceId);
            let source;
            try {
                source = await contest.get(domainId, sourceObjectId);
            } catch (error) {
                if (error instanceof ContestNotFoundError) missingSource();
                throw error;
            }
            if (!source) missingSource();
            const actor = actorOf(this);
            const sourceType = sourceTeachType(source.rule);
            if (!(await canReadTeachCopyInDomain(domainId, actor, sourceType, source))) missingSource();
            let copied: ReturnType<typeof copiedDraftUpdate>;
            try {
                copied = copiedDraftUpdate(source, kind);
            } catch (error) {
                if (error instanceof TypeError && error.message === 'set_copy_purpose_mismatch') {
                    throw new ValidationError('kind', null, localizedErrorText`不能把这种题目集复制成所选类型。`);
                }
                if (error instanceof TypeError && error.message === 'set_copy_score_invalid') {
                    throw new ValidationError('score', null, localizedErrorText`题目分值无法复制。`);
                }
                rejectSetConfigError('set', error);
            }
            const usable = await loadUsableDocIds(domainId, actor, copied.pids);
            const unusable = new Set<number>(
                copied.pids.filter((pid) => !usable.has(pid) || isExcludedPointEntry(source.setPoints, pid)),
            );
            if (typeof source.title !== 'string' || typeof source.owner !== 'number') missingSource();
            const statement = typeof raw.statement === 'string'
                ? raw.statement.trim()
                : (typeof source.content === 'string' ? source.content : '');
            let fields;
            try {
                fields = selectCopiedDraftFields({
                    pids: copied.pids,
                    score: copied.score,
                    unusable,
                    statement,
                    sourceType,
                    sourceId: sourceObjectId,
                    sourceTitle: source.title,
                    ownerUid: source.owner,
                    copiedBy: actor._id,
                    copiedAt: new Date(),
                });
            } catch (error) {
                rejectSetConfigError('set', error);
            }
            if (targetTeachType(kind) !== sourceType && kind !== 'contest') missingSource();
            if (fields.pids.length > 0) {
                await assertProblemBankSelection(domainId, fields.pids, actor as ProblemAclUser, []);
            }
            const cleanedSetPoints = sanitizeCopiedSetPoints(source.setPoints, fields.pids);
            let docId;
            try {
                docId = await contest.addDraft(domainId, this.user._id, kind, raw.title);
            } catch (error) {
                rejectSetConfigError('set', error);
            }
            await contest.edit(domainId, docId, {
                pids: fields.pids,
                setConfig: copied.setConfig,
                ...(cleanedSetPoints ? { setPoints: cleanedSetPoints } : {}),
                ...(source.setTargetScore != null && (cleanedSetPoints !== undefined || !source.setPoints)
                    ? { setTargetScore: source.setTargetScore }
                    : {}),
                content: fields.content,
                copiedFrom: fields.copiedFrom,
                ...(fields.score ? { score: fields.score } : {}),
            });
            logger.info('problem set copied as draft domain=%s tid=%s source=%s', domainId, String(docId), sourceId);
            this.response.body = { id: String(docId), kind };
            return;
        }
        let docId;
        try {
            docId = await contest.addDraft(domainId, this.user._id, kind, raw.title);
        } catch (error) {
            rejectSetConfigError('set', error);
        }
        this.response.body = { id: String(docId), kind };
    }
}

export async function apply(ctx: { Route: (name: string, path: string, HandlerClass: typeof Handler, priv?: number) => void }) {
    ctx.Route('set_draft_create', '/teach/draft', SetDraftCreateHandler, PRIV.PRIV_USER_PROFILE);
}
