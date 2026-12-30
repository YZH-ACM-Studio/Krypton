import {
  isRecord, validateVigilLayer, VIGIL_CHECKS, VIGIL_FIELDS, type VigilOperation, type VigilRuntimeView,
} from '@hydrooj/common';
import { examDomainPath } from '@/lib/domain-path';
import { apiObject, postJson } from '@/lib/exam-infra-api';

function positiveOrZero(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function word(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function names(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(word);
}

function mapOf(value: unknown, predicate: (entry: unknown) => boolean) {
  return isRecord(value) && Object.values(value).every(predicate);
}

function isView(value: unknown): value is VigilRuntimeView {
  if (!isRecord(value) || !word(value.version) || !isRecord(value.rights) || !isRecord(value.policy)) return false;
  const { rights, policy } = value;
  return ['prepare', 'adjust', 'infrastructure', 'system'].every((key) => typeof rights[key] === 'boolean')
    && typeof value.record === 'boolean' && typeof value.live === 'boolean' && positiveOrZero(value.legacyMs)
    && positiveOrZero(policy.revision) && names(policy.required) && policy.required.every((key) => (VIGIL_CHECKS as readonly string[]).includes(key))
    && Array.isArray(value.seats) && value.seats.length <= 1000 && value.seats.every((seat: unknown) => isRecord(seat)
      && word(seat.machineId) && word(seat.roomId) && word(seat.label) && typeof seat.occupied === 'boolean')
    && Array.isArray(value.layers) && value.layers.every((layer: unknown) => validateVigilLayer(layer))
    && (value.preflightId === undefined || word(value.preflightId)) && (value.settingsId === undefined || word(value.settingsId));
}

function isMachine(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return word(value.machineId) && word(value.state) && positiveOrZero(value.batch)
    && [value.requested, value.actual].every((row) => mapOf(row, positiveOrZero)
      && isRecord(row) && Object.keys(row).every((k) => (VIGIL_FIELDS as string[]).includes(k)))
    && mapOf(value.source, word) && names(value.restart) && names(value.denied)
    && (value.reason === undefined || word(value.reason))
    && (value.recovery === undefined || mapOf(value.recovery, word))
    && (value.stages === undefined || mapOf(value.stages, word))
    && (value.bounds === undefined || mapOf(value.bounds, (pair) => Array.isArray(pair) && pair.length === 2 && pair.every(positiveOrZero)))
    && (value.lastVerified === undefined || names(value.lastVerified)) && (value.protected === undefined || names(value.protected))
    && (value.desiredRevision === undefined || positiveOrZero(value.desiredRevision))
    && (value.actualRevision === undefined || positiveOrZero(value.actualRevision))
    && (value.samples === undefined || mapOf(value.samples, (v) => isRecord(v) && positiveOrZero(v.usage)
      && positiveOrZero(v.bytes) && positiveOrZero(v.elapsedMs) && v.elapsedMs > 0));
}

function isOperation(value: unknown): value is VigilOperation {
  return isRecord(value) && word(value.operationId) && word(value.state) && positiveOrZero(value.revision)
    && Array.isArray(value.seats) && value.seats.length <= 1000 && value.seats.every((s: unknown) => isRecord(s)
      && word(s.machineId) && word(s.state) && (s.reason === undefined || word(s.reason))
      && mapOf(s.items, (item) => isRecord(item) && word(item.state) && (item.reason === undefined || word(item.reason))
        && (item.validUntil === undefined || word(item.validUntil))))
    && Array.isArray(value.machines) && value.machines.length <= 1000 && value.machines.every(isMachine)
    && (value.limited === undefined || typeof value.limited === 'boolean')
    && (value.layer === undefined || !!validateVigilLayer(value.layer))
    && (value.reason === undefined || word(value.reason)) && (value.deferred === undefined || positiveOrZero(value.deferred))
    && (value.batch === undefined || positiveOrZero(value.batch)) && (value.expiresAt === undefined || word(value.expiresAt))
    && (value.previewUntil === undefined || word(value.previewUntil));
}

function path(eventId: string, domainId?: string) {
  return examDomainPath(`/api/admin/exam-events/${encodeURIComponent(eventId)}/runtime`, domainId);
}

export async function runtimeView(eventId: string, signal?: AbortSignal, domainId?: string) {
  const data: unknown = await apiObject(path(eventId, domainId), { signal }, '读取考试设备失败');
  if (!isView(data)) throw new Error('设备配置响应格式不正确，请刷新。');
  return data;
}

export async function runtimeOperation(eventId: string, body: Record<string, unknown>, domainId?: string) {
  const data: unknown = await postJson(path(eventId, domainId), body, '设备操作未确认');
  if (!isOperation(data) || (body.action === 'previewEligible'
    ? !data.limited || data.sourceOperationId !== body.operationId || data.operationId === body.operationId || data.state !== 'preview'
    : body.operationId && body.operationId !== data.operationId)) {
    throw new Error('设备操作响应格式不正确，请刷新任务状态。');
  }
  return data;
}
