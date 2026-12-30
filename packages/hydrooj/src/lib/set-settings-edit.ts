import {
    assertSetCombination, changeDeadlinePolicy, currentDeadlineTerms, deadlineMode,
    DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES, DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES,
    effectivePostExamBufferMinutes, examPaperQuotasEqual, legacyHomeworkLate, parseSetConfig, parseSetSettings,
    readDeadlineTerms, readLate,
    type SetDeadlineTerms, type SetLatePolicy,
} from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { allowsPostContestPractice, allowsPostContestSubmit, allowsPostContestView } from './contest-correction';
import { contestAllowsVirtual } from './virtual-contest';

export function legacyDeadlineSettings(doc: Pick<Tdoc, 'rule' | 'legacyDeadline' | 'penaltySince' | 'penaltyRules' | 'endAt'>) {
    if (doc.rule !== 'homework' && doc.rule !== 'exam') throw new TypeError('set_config_late_invalid');
    if (!doc.legacyDeadline) return { revision: 1, late: doc.rule === 'homework' ? legacyHomeworkLate({ ...doc }) : { enabled: false } as const };
    const { revision, late } = doc.legacyDeadline;
    if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('set_config_revision_invalid');
    return { revision, late: readLate(late) };
}

export function deadlineAfterSwitch(previous: SetLatePolicy, next: SetDeadlineTerms, endAt: Date, now: Date) {
    if (previous.enabled && !next.enabled) {
        return new Date(Math.min(endAt.getTime(), Math.max(previous.onTimeAt.getTime(), now.getTime())));
    }
    return endAt;
}

function practiceSubmitOption(previous: SetLatePolicy, next: SetDeadlineTerms) {
    return deadlineMode(previous) !== 'practice' && deadlineMode(next) === 'practice'
        ? { allowPostContestSubmit: true }
        : {};
}

export function planLegacyDeadline(doc: Pick<Tdoc, 'rule' | 'legacyDeadline' | 'penaltySince' | 'penaltyRules' | 'beginAt' | 'endAt' | 'entryMode'>, posted: unknown, expectedRevision: number, now: Date, requestedEnd = doc.endAt, keepRequestedEnd = requestedEnd.getTime() !== doc.endAt.getTime()) {
    const current = legacyDeadlineSettings(doc);
    if (current.revision !== expectedRevision) throw new TypeError('set_config_revision_conflict');
    const next = readDeadlineTerms(posted);
    if (next.enabled && (next.onTimeAt < doc.beginAt || next.onTimeAt >= requestedEnd)) throw new TypeError('set_config_late_outside_window');
    const endAt = !keepRequestedEnd && current.late.enabled && !next.enabled
        ? doc.entryMode === 'client_required' ? doc.endAt : deadlineAfterSwitch(current.late, next, doc.endAt, now) : requestedEnd;
    const late = changeDeadlinePolicy(current.late, next, current.revision, doc, now);
    return { ...practiceSubmitOption(current.late, next), legacyDeadline: { revision: current.revision + 1, late }, endAt,
        ...(doc.rule === 'homework' ? { penaltySince: next.enabled ? next.onTimeAt : endAt, penaltyRules: next.enabled ? next.rules : {} } : {}) };
}

export function planSetSettingsUpdate(current: unknown, nextSettings: unknown, roundCount: number, expectedRevision?: number,
    schedule: { beginAt?: Date; endAt?: Date; participationMode?: string } = {}, now = new Date()) {
    const currentConfig = parseSetConfig(current);
    if (expectedRevision !== undefined && expectedRevision !== currentConfig.revision) throw new TypeError('set_config_revision_conflict');
    const parsed = parseSetSettings(nextSettings);
    if (((currentConfig.purpose !== 'homework' && currentConfig.purpose !== 'exam') || schedule.participationMode === 'team')
        && deadlineMode(parsed.late) === 'practice') {
        throw new TypeError('set_config_late_invalid');
    }
    const next = currentDeadlineTerms(parsed.late);
    parsed.late = currentConfig.purpose === 'contest' ? next : changeDeadlinePolicy(currentConfig.settings.late, next, currentConfig.revision,
        currentConfig.publication === 'published' ? schedule : {}, now);
    if (
        roundCount > 0
        && (
            currentConfig.settings.codePolicy !== parsed.codePolicy
            || JSON.stringify(currentConfig.settings.draw) !== JSON.stringify(parsed.draw)
        )
    ) {
        throw new TypeError('set_structure_locked');
    }
    const draw = currentConfig.settings.draw;
    // An old ACM draft can have hidden, stale pool membership. Require explicit removal before editing it.
    if (currentConfig.publication === 'draft' && currentConfig.settings.codePolicy === 'acm' && draw.enabled) {
        if (parsed.codePolicy !== 'acm' || parsed.draw.enabled) {
            throw new ValidationError('setConfig', null, localizedErrorText`这份 ACM 草稿保留了抽题配置，请先确认关闭抽题。`);
        }
    } else if (parsed.draw.enabled !== draw.enabled || !examPaperQuotasEqual(parsed.draw.quotas, draw.quotas)
        || JSON.stringify(parsed.draw.pools) !== JSON.stringify(draw.pools)) {
        throw new ValidationError('setConfig', null, localizedErrorText`请在「编辑题目」中修改抽题开关、题池及抽题数量。`);
    }
    assertSetCombination(parsed);
    if (parsed.retake.extra > 0 && parsed.retake.onlyAfterFail && parsed.retake.passScore === null) {
        throw new ValidationError('retake', null, localizedErrorText`开启「只有不及格才能重做」前请先设置及格线。`);
    }
    return { ...practiceSubmitOption(currentConfig.settings.late, next), setConfig: { ...currentConfig, settings: parsed, revision: currentConfig.revision + 1 } };
}

export const SET_CONTEST_OPTION_KEYS = [
    'allowVirtual', 'allowPostContestView', 'allowPostContestPractice', 'allowPostContestSubmit', 'allowViewCode', 'allowPrint',
] as const;

export type SetContestOptions = Record<(typeof SET_CONTEST_OPTION_KEYS)[number], boolean>;

/** These defaults match the existing contest runtime gates. */
export function setContestOptions(doc: Partial<SetContestOptions>): SetContestOptions {
    for (const key of SET_CONTEST_OPTION_KEYS) {
        if (doc[key] !== undefined && typeof doc[key] !== 'boolean') throw new TypeError(`invalid contest option: ${key}`);
    }
    return {
        allowVirtual: contestAllowsVirtual(doc),
        allowPostContestView: allowsPostContestView(doc),
        allowPostContestPractice: allowsPostContestPractice(doc),
        allowPostContestSubmit: allowsPostContestSubmit(doc),
        allowViewCode: doc.allowViewCode === true,
        allowPrint: doc.allowPrint === true,
    };
}

export function postedSetContestOptions(body: Record<string, unknown>): Partial<SetContestOptions> {
    const result: Partial<SetContestOptions> = {};
    for (const key of SET_CONTEST_OPTION_KEYS) {
        if (!Object.hasOwn(body, key)) continue;
        if (typeof body[key] !== 'boolean') throw new TypeError(`invalid contest option: ${key}`);
        result[key] = body[key];
    }
    return result;
}

export const MAX_POST_EXAM_BUFFER_MINUTES = 525_600;

export interface SetPostExamBufferOptions {
    entryMode: 'open' | 'client_required';
    postExamBufferMinutes: number;
    clientLoginBlockAfterMinutes: number;
}

export type PostedSetBufferOptions = Partial<Pick<SetPostExamBufferOptions, 'postExamBufferMinutes' | 'clientLoginBlockAfterMinutes'>>;

function readNonNegativeBufferInt(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('exam_control_buffer_invalid');
    }
    return value;
}

function readPostedBufferInt(value: unknown): number {
    const minutes = readNonNegativeBufferInt(value);
    if (minutes > MAX_POST_EXAM_BUFFER_MINUTES) {
        throw new TypeError('exam_control_buffer_overflow');
    }
    return minutes;
}

export function setPostExamBufferOptions(
    doc: Pick<Partial<Tdoc>, 'entryMode' | 'postExamBufferMinutes' | 'clientLoginBlockAfterMinutes'>,
): SetPostExamBufferOptions {
    const entryMode = doc.entryMode === 'client_required' ? 'client_required' : 'open';
    const postExamBufferMinutes = doc.postExamBufferMinutes === undefined || doc.postExamBufferMinutes === null
        ? DEFAULT_WEB_POST_EXAM_BUFFER_MINUTES
        : readNonNegativeBufferInt(doc.postExamBufferMinutes);
    const clientLoginBlockAfterMinutes = doc.clientLoginBlockAfterMinutes === undefined || doc.clientLoginBlockAfterMinutes === null
        ? DEFAULT_CLIENT_POST_EXAM_BUFFER_MINUTES
        : readNonNegativeBufferInt(doc.clientLoginBlockAfterMinutes);
    effectivePostExamBufferMinutes({ entryMode, postExamBufferMinutes, clientLoginBlockAfterMinutes });
    return { entryMode, postExamBufferMinutes, clientLoginBlockAfterMinutes };
}

export function postedSetBufferOptions(
    body: Record<string, unknown>,
    entryMode: Tdoc['entryMode'],
): PostedSetBufferOptions {
    const isClient = entryMode === 'client_required';
    const hasWeb = Object.hasOwn(body, 'postExamBufferMinutes');
    const hasClient = Object.hasOwn(body, 'clientLoginBlockAfterMinutes');
    if (isClient && hasWeb) throw new TypeError('exam_control_buffer_mode_mismatch:web_on_client');
    if (!isClient && hasClient) throw new TypeError('exam_control_buffer_mode_mismatch:client_on_web');
    const result: PostedSetBufferOptions = {};
    if (hasWeb) result.postExamBufferMinutes = readPostedBufferInt(body.postExamBufferMinutes);
    if (hasClient) result.clientLoginBlockAfterMinutes = readPostedBufferInt(body.clientLoginBlockAfterMinutes);
    return result;
}

export interface SetBasicInfo {
    title: string;
    content: string;
    beginAt: string | null;
    endAt: string | null;
    maintainer: number[];
    hidden: boolean;
}

export function parseSetBasicInfo(raw: unknown): SetBasicInfo {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ValidationError('basic', null, localizedErrorText`基本信息无效。`);
    const value = raw as Record<string, unknown>;
    const keys = ['title', 'content', 'beginAt', 'endAt', 'maintainer', 'hidden'];
    if (Object.keys(value).some((key) => !keys.includes(key)) || keys.some((key) => !Object.hasOwn(value, key))) {
        throw new ValidationError('basic', null, localizedErrorText`基本信息字段不完整或包含未知字段。`);
    }
    if (typeof value.title !== 'string' || !/^.{1,64}$/.test(value.title.trim())) {
        throw new ValidationError('title', null, localizedErrorText`标题须为 1 到 64 个字符。`);
    }
    if (typeof value.content !== 'string' || value.content.length >= 65536) {
        throw new ValidationError('content', null, localizedErrorText`说明须少于 65536 个字符。`);
    }
    const unscheduled = value.beginAt === null && value.endAt === null;
    if (!unscheduled && (typeof value.beginAt !== 'string' || typeof value.endAt !== 'string'
        || !Number.isFinite(Date.parse(value.beginAt)) || !Number.isFinite(Date.parse(value.endAt))
        || Date.parse(value.beginAt) >= Date.parse(value.endAt))) {
        throw new ValidationError('beginAt', 'endAt', localizedErrorText`结束时间须晚于开放时间。`);
    }
    if (!Array.isArray(value.maintainer) || value.maintainer.some((uid) => !Number.isSafeInteger(uid) || uid <= 0)
        || new Set(value.maintainer).size !== value.maintainer.length) {
        throw new ValidationError('maintainer', null, localizedErrorText`协作者编号必须是互不重复的正整数。`);
    }
    if (typeof value.hidden !== 'boolean') throw new ValidationError('hidden', null, localizedErrorText`列表显示设置无效。`);
    return {
        title: value.title.trim(), content: value.content.trim(),
        beginAt: unscheduled ? null : new Date(value.beginAt as string).toISOString(),
        endAt: unscheduled ? null : new Date(value.endAt as string).toISOString(),
        maintainer: value.maintainer, hidden: value.hidden,
    };
}

export function setBasicInfo(doc: Tdoc): SetBasicInfo {
    return parseSetBasicInfo({
        title: doc.title, content: doc.content, beginAt: doc.beginAt?.toISOString() ?? null, endAt: doc.endAt?.toISOString() ?? null,
        maintainer: doc.maintainer ?? [], hidden: doc.hidden ?? false,
    });
}
