import {
    isExamControlAction,
    isRecord,
    PRIV,
    type ExamControlAction,
} from '@hydrooj/common';
import type { Context } from '../context';
import { localizedErrorText, ValidationError } from '../error';
import { assertTeachAccess } from '../lib/teach-access';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import {
    applyExamControlAction,
    readStudentControlSnapshot,
} from '../model/exam-control';
import { Handler } from '../service/server';

const ACTION_ALIASES: Readonly<Record<string, ExamControlAction>> = Object.freeze({
    extend: 'extend_deadline',
    reduce: 'reduce_deadline',
    reopen_timeout: 'reopen_timeout_round',
});

function parsePositiveUid(raw: unknown, field = 'targetUid'): number {
    const parsed = typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ValidationError(field, null, localizedErrorText`目标学生编号无效。`);
    }
    return parsed;
}

function parseControlAction(raw: unknown): ExamControlAction {
    if (typeof raw !== 'string') {
        throw new ValidationError('action', null, localizedErrorText`作答控制操作无效。`);
    }
    const trimmed = raw.trim();
    const mapped = ACTION_ALIASES[trimmed] ?? trimmed;
    if (!isExamControlAction(mapped)) {
        throw new ValidationError('action', null, localizedErrorText`作答控制操作无效。`);
    }
    return mapped;
}

function parseExpectedControlVersion(raw: unknown): number {
    const parsed = typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new ValidationError('expectedControlVersion', null, localizedErrorText`控制版本号无效。`);
    }
    return parsed;
}

function parseExpectedRoundNo(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    const parsed = typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ValidationError('expectedRoundNo', null, localizedErrorText`轮次编号无效。`);
    }
    return parsed;
}

function parseOptionalExtendMinutes(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const parsed = typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && /^-?\d+$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new ValidationError('extendMinutes', null, localizedErrorText`延时分钟数必须是大于 0 的整数。`);
    }
    return parsed;
}

function parseOptionalTargetDeadline(raw: unknown): Date | undefined {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
    if (typeof raw === 'string' || typeof raw === 'number') {
        const parsed = new Date(raw);
        if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    throw new ValidationError('targetDeadline', null, localizedErrorText`目标截止时间无效。`);
}

function parseOptionalSessionId(raw: unknown): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || raw === '') return null;
    if (typeof raw !== 'string' || raw.trim().length > 128) {
        throw new ValidationError('expectedSessionId', null, localizedErrorText`监考会话标识无效。`);
    }
    return raw.trim();
}

export class TeachExamControlReadHandler extends Handler {
    async get() {
        const domainId = teachDomainId(this);
        const type = teachRouteType(this.request.params.type);
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习不支持单人作答控制。`);
        }
        const id = teachRouteId(this.request.params.id);
        const targetUid = parsePositiveUid(this.request.params.uid, 'uid');
        await assertTeachAccess(domainId, this.user, type, id, 'manage_exam_answers', {
            message: '你没有管理本场考生作答的权限。',
        });
        this.response.body = await readStudentControlSnapshot(domainId, id, targetUid);
    }
}

export class TeachExamControlActionHandler extends Handler {
    async post() {
        const domainId = teachDomainId(this);
        const type = teachRouteType(this.request.params.type);
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习不支持单人作答控制。`);
        }
        const id = teachRouteId(this.request.params.id);
        await assertTeachAccess(domainId, this.user, type, id, 'manage_exam_answers', {
            message: '你没有管理本场考生作答的权限。',
        });

        const body: unknown = this.request.body;
        if (!isRecord(body)) {
            throw new ValidationError('body', null, localizedErrorText`请求参数无效。`);
        }
        const operationId = typeof body.operationId === 'string' ? body.operationId.trim() : '';
        if (!operationId || operationId.length > 128) {
            throw new ValidationError('operationId', null, localizedErrorText`操作标识无效，请刷新页面后重试。`);
        }
        const targetUid = parsePositiveUid(body.targetUid ?? body.uid, 'targetUid');
        const action = parseControlAction(body.action);
        const expectedControlVersion = parseExpectedControlVersion(body.expectedControlVersion);
        const expectedRoundNo = parseExpectedRoundNo(body.expectedRoundNo);
        const extendMinutes = parseOptionalExtendMinutes(body.extendMinutes);
        const targetDeadline = parseOptionalTargetDeadline(body.targetDeadline);
        const expectedSessionId = parseOptionalSessionId(body.expectedSessionId);

        const result = await applyExamControlAction({
            domainId,
            tid: id,
            actor: this.user,
            targetUid,
            operationId,
            action,
            expectedControlVersion,
            expectedRoundNo,
            extendMinutes,
            targetDeadline,
            expectedSessionId,
            oplogHandler: this,
        });

        this.response.body = {
            ok: true,
            result,
            ...(result.vigilSync !== undefined ? { vigilSync: result.vigilSync } : {}),
        };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('teach_exam_control_get', '/teach/:type/:id/exam-control/:uid', TeachExamControlReadHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('teach_exam_control_action', '/teach/:type/:id/exam-control', TeachExamControlActionHandler, PRIV.PRIV_USER_PROFILE);
}
