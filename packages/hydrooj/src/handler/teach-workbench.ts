import type { ObjectId } from 'mongodb';
import {
    isRecord,
    publishDraftConfig,
    SET_CREATE_TEXT,
    setAudienceConfirmed,
    setConfigMessage,
    storedSetConfigOrNull,
    type TeachType,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import { teachDomainId, teachRouteId, teachRouteType } from '../lib/teach-route';
import type { Tdoc } from '../interface';
import { withContestEditBoundary } from '../lib/contest-edit-boundary';
import type { MidExamAppendItemInput } from '../lib/set-paper-edit';
import { loadSetPublishFacts } from '../lib/set-publish-facts';
import { liveRawMaxFromPublishFacts, refreshSetPointsRawMax } from '../lib/set-publication';
import { assertTeachCapability, assertTeachView } from '../lib/teach-access';
import { buildTeachComposePayload, buildTeachWorkbenchPayload } from '../lib/teach-workbench';
import * as contest from '../model/contest';
import { Handler, param, Types } from '../service/server';

class TeachWorkbenchHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const { doc, access } = await assertTeachView(domainId, this.user, type, id);
        this.response.body = await buildTeachWorkbenchPayload(domainId, this.user, type, doc, access);
        this.response.template = 'teach_workbench.html';
    }
}

class TeachPublishHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        return withContestEditBoundary(domainId, id, () => this.publish(domainId, type, id));
    }

    async publish(domainId: string, type: TeachType, id: ObjectId) {
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习仍从练习入口发布。`);
        }
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有发布这个题目集的权限。') as Tdoc;
        const body = isRecord(this.request.body) ? this.request.body : this.args;
        if (
            type === 'homework'
            && (
                doc.participantScopeMode !== 'groups'
                || !Array.isArray(doc.participantGroupIds)
                || doc.participantGroupIds.length === 0
            )
        ) {
            throw new ValidationError('audience', null, localizedErrorText`作业发布前必须指定至少一个用户组。`);
        }
        const confirmed = setAudienceConfirmed(doc) || body.confirmAudience === true;
        if (!confirmed) throw new ValidationError('audience', null, localizedErrorText`请先确认给谁做。`);
        let next;
        let refreshedSetPoints: Tdoc['setPoints'];
        try {
            const confirmedDoc = { ...doc, setAudienceConfirmed: true };
            const publishFacts = await loadSetPublishFacts(confirmedDoc);
            next = publishDraftConfig(confirmedDoc, publishFacts);
            if (next.settings.codePolicy !== 'acm' && doc.setPoints) {
                refreshedSetPoints = refreshSetPointsRawMax(doc.setPoints, liveRawMaxFromPublishFacts(confirmedDoc, publishFacts));
            }
        } catch (error) {
            if (error instanceof TypeError) {
                let text = '题目集还不能发布。';
                try {
                    text = setConfigMessage(error.message);
                } catch {
                    const created = SET_CREATE_TEXT[error.message as keyof typeof SET_CREATE_TEXT];
                    if (created) text = created.zh;
                }
                throw new ValidationError('set', null, localizedErrorText`${text}`);
            }
            throw error;
        }
        await contest.edit(domainId, id, {
            setConfig: next,
            setAudienceConfirmed: true,
            ...(refreshedSetPoints ? { setPoints: refreshedSetPoints } : {}),
        });
        this.response.body = { publication: next.publication };
    }
}

class TeachComposeHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async get(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        const id = teachRouteId(idRaw);
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有编辑这个题目集题单的权限。');
        this.response.body = await buildTeachComposePayload(domainId, this.user, type, doc);
        this.response.template = 'teach_compose.html';
    }
}

function parseMidExamAppendBody(raw: unknown): {
    expectedRevision: number;
    items: MidExamAppendItemInput[];
    batchId?: string;
    confirmFingerprint?: string;
} {
    if (!isRecord(raw)) {
        throw new ValidationError('body', null, localizedErrorText`请求参数无效。`);
    }
    const rawRev = raw.expectedRevision;
    const expectedRevision = typeof rawRev === 'number'
        ? rawRev
        : typeof rawRev === 'string' && /^\d+$/.test(rawRev.trim())
            ? Number(rawRev.trim())
            : Number.NaN;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new ValidationError('expectedRevision', null, localizedErrorText`试卷版本号无效，请刷新后再试。`);
    }
    if (!Array.isArray(raw.items) || raw.items.length === 0) {
        throw new ValidationError('items', null, localizedErrorText`请至少选择 1 道要追加的固定题。`);
    }
    const items: MidExamAppendItemInput[] = raw.items.map((entry) => {
        if (!isRecord(entry)) {
            throw new ValidationError('items', null, localizedErrorText`追加题目参数格式无效。`);
        }
        const pid = typeof entry.pid === 'number'
            ? entry.pid
            : typeof entry.pid === 'string' && /^\d+$/.test(entry.pid.trim())
                ? Number(entry.pid.trim())
                : Number.NaN;
        if (!Number.isSafeInteger(pid) || pid <= 0) {
            throw new ValidationError('items', null, localizedErrorText`追加的题目编号无效。`);
        }
        let points: number | undefined;
        if (entry.points !== undefined && entry.points !== null && entry.points !== '') {
            points = typeof entry.points === 'number' ? entry.points : Number(entry.points);
            if (!Number.isFinite(points)) {
                throw new ValidationError('points', null, localizedErrorText`题目 ${pid} 的分值无效。`);
            }
        }
        let hintOverride: 'on' | 'off' | undefined;
        if (entry.hintOverride !== undefined && entry.hintOverride !== null && entry.hintOverride !== '') {
            if (entry.hintOverride !== 'on' && entry.hintOverride !== 'off') {
                throw new ValidationError('hintOverrides', null, localizedErrorText`题目 ${pid} 的提示设置无效。`);
            }
            hintOverride = entry.hintOverride;
        }
        return { pid, ...(points === undefined ? {} : { points }), ...(hintOverride === undefined ? {} : { hintOverride }) };
    });
    const batchId = typeof raw.batchId === 'string' && raw.batchId.trim() ? raw.batchId.trim() : undefined;
    if (raw.confirmFingerprint !== undefined && raw.confirmFingerprint !== null && typeof raw.confirmFingerprint !== 'string') {
        throw new ValidationError('confirmFingerprint', null, localizedErrorText`确认指纹格式无效，请重新预览后再试。`);
    }
    const confirmFingerprint = typeof raw.confirmFingerprint === 'string' && raw.confirmFingerprint.trim()
        ? raw.confirmFingerprint.trim() : undefined;
    return { expectedRevision, items, ...(batchId ? { batchId } : {}), ...(confirmFingerprint ? { confirmFingerprint } : {}) };
}

class TeachMidExamAppendPreviewHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习不支持考中追加固定题。`);
        }
        const id = teachRouteId(idRaw);
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有编辑这个题目集题单的权限。') as Tdoc;
        const parsed = parseMidExamAppendBody(this.request.body);
        const nextPids = [...(doc.pids ?? []), ...parsed.items.map((item) => item.pid)];
        const { assertProblemBankSelection } = require('../model/problem-access') as typeof import('../model/problem-access');
        const { assertContainerProblemKinds } = require('../lib/container-problem-kinds') as typeof import('../lib/container-problem-kinds');
        const { previewMidExamAppend } = require('../lib/set-paper-edit') as typeof import('../lib/set-paper-edit');
        await assertProblemBankSelection(domainId, nextPids, this.user, doc.pids ?? []);
        await assertContainerProblemKinds(domainId, storedSetConfigOrNull(doc) ? 'exam' : type, nextPids, doc.pids ?? []);
        const preview = await previewMidExamAppend({
            domainId,
            tdoc: doc,
            expectedRevision: parsed.expectedRevision,
            items: parsed.items,
        });
        this.response.body = { ok: true, preview };
    }
}

class TeachMidExamAppendHandler extends Handler {
    @param('type', Types.String)
    @param('id', Types.String)
    async post(_domainId: string, typeRaw: string, idRaw: string) {
        const domainId = teachDomainId(this);
        const type = teachRouteType(typeRaw);
        if (type === 'practice') {
            throw new ValidationError('type', null, localizedErrorText`练习不支持考中追加固定题。`);
        }
        const id = teachRouteId(idRaw);
        const doc = await assertTeachCapability(domainId, this.user, type, id, 'edit_content', '你没有编辑这个题目集题单的权限。') as Tdoc;
        const parsed = parseMidExamAppendBody(this.request.body);
        if (!parsed.batchId) {
            throw new ValidationError('batchId', null, localizedErrorText`追加批次编号无效，请刷新页面后重试。`);
        }
        if (!parsed.confirmFingerprint) {
            const { midExamAppendBatches } = require('../model/set-round') as typeof import('../model/set-round');
            const existingBatch = await midExamAppendBatches.findOne({ domainId, tid: id, batchId: parsed.batchId });
            if (!existingBatch) {
                throw new ValidationError('confirmFingerprint', null, localizedErrorText`请先预览追加影响并确认后再提交。`);
            }
        }
        const nextPids = [...(doc.pids ?? []), ...parsed.items.map((item) => item.pid)];
        const { assertProblemBankSelection } = require('../model/problem-access') as typeof import('../model/problem-access');
        const { assertContainerProblemKinds } = require('../lib/container-problem-kinds') as typeof import('../lib/container-problem-kinds');
        const { applyMidExamAppend, loadMidExamBatchProblemSummaries, summarizeMidExamBatch } = require('../lib/set-paper-edit') as typeof import('../lib/set-paper-edit');
        await assertProblemBankSelection(domainId, nextPids, this.user, doc.pids ?? []);
        await assertContainerProblemKinds(domainId, storedSetConfigOrNull(doc) ? 'exam' : type, nextPids, doc.pids ?? []);
        const { saveContestVisibility } = require('./contest') as typeof import('./contest');
        const result = await applyMidExamAppend({
            domainId,
            tid: id,
            actorUid: this.user._id,
            batchId: parsed.batchId,
            expectedRevision: parsed.expectedRevision,
            items: parsed.items,
            confirmFingerprint: parsed.confirmFingerprint,
            persistVisibility: (liveTdoc, pids, persist) => saveContestVisibility(this, liveTdoc, pids, persist),
        });
        if (result.ok) {
            const problems = await loadMidExamBatchProblemSummaries(domainId, result.batch, doc);
            this.response.body = { ...result, batch: summarizeMidExamBatch(result.batch, problems) };
        } else {
            this.response.body = result;
        }
    }
}

export async function apply(ctx) {
    ctx.Route('teach_publish', '/teach/:type/:id/publish', TeachPublishHandler);
    ctx.Route('teach_compose', '/teach/:type/:id/compose', TeachComposeHandler);
    ctx.Route('teach_mid_exam_append_preview', '/teach/:type/:id/mid-exam-append/preview', TeachMidExamAppendPreviewHandler);
    ctx.Route('teach_mid_exam_append', '/teach/:type/:id/mid-exam-append', TeachMidExamAppendHandler);
    ctx.Route('teach_workbench', '/teach/:type/:id', TeachWorkbenchHandler);
}
