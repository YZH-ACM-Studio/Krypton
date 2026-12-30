import {
  isRecord, parseVigilDiagnosticView, parseVigilNoticeList, parseVigilNoticeSummary, parseVigilProctorRequest,
  type ProctorSelection, type VigilProctorRequest,
} from '@hydrooj/common';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse } from '@/lib/error-presenter';
import type { VigilStudentCard } from '@/lib/vigil-api';

const reasons: Record<string, string> = {
  expired: '通知已过有效期。',
  target_changed: '学生或机位已变化，请刷新名单并重新选择。',
  unsupported_capability: '当前机器不支持该操作，请核对安装版本与连接状态。',
  runtime_offline: '客户端当前离线，请在重连后操作。',
  not_found: '暂时没有查到这条通知的记录。',
  notice_conflict: '通知内容或发送者与原记录不符，请刷新后核对。',
};

export class ProctorRefused extends Error {
  constructor(readonly status: number, reason?: string) {
    super(status === 401 || status === 403 ? '当前账号已无本场监考操作权限。'
      : (reason && Object.hasOwn(reasons, reason) && reasons[reason]) || '操作未受理，请核对本场最新状态。');
  }
}

export function proctorError(error: unknown) {
  return error instanceof ProctorRefused ? error.message : '未取得有效的监考记录，请刷新重试。';
}

type DiagnosticTarget = Pick<VigilStudentCard, 'bindingEpoch' | 'machineId' | 'examSessionId' | 'status'>;

export function selectedSitting(student: DiagnosticTarget): ProctorSelection {
  const { bindingEpoch, machineId, examSessionId: expectedSessionId } = student;
  if (student.status === 'ended' || !bindingEpoch || bindingEpoch < 1 || !Number.isSafeInteger(bindingEpoch)
    || !machineId || !expectedSessionId) throw new ProctorRefused(409, 'target_changed');
  return { machineId, expectedSessionId, bindingEpoch };
}

async function request(tid: string, change: VigilProctorRequest, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw new DOMException('已关闭本场监考', 'AbortError');
  const requestBody = parseVigilProctorRequest(change, tid, Date.now());
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const deadline = window.setTimeout(cancel, 18000);
  try {
    const response = await fetchHydroResponse(domainPath(`/api/admin/vigil/exams/${encodeURIComponent(tid)}/proctor`), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(requestBody),
    }, '未能连接监考服务');
    if (response.status === 403 || response.status === 401) throw new ProctorRefused(response.status);
    if (response.status === 409 || response.status === 404 || response.status === 400) {
      const data: unknown = await response.json();
      throw new ProctorRefused(response.status, isRecord(data) && typeof data.reason === 'string' ? data.reason : undefined);
    }
    if (!response.ok) throw new Error(`proctor_http_${response.status}`);
    return await response.json();
  } finally {
    window.clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}

type NoticeChange = Extract<VigilProctorRequest, { action: 'send' | 'summary' | 'retry' }>;

export async function proctorNotice(tid: string, change: NoticeChange, signal?: AbortSignal) {
  const id = change.action === 'send' ? change.notice.noticeId : change.noticeId;
  return parseVigilNoticeSummary(await request(tid, change, signal), tid, id);
}

export async function noticeHistory(tid: string, before: string | undefined, signal: AbortSignal) {
  return parseVigilNoticeList(await request(tid, { action: 'notices', ...(before && { before }) }, signal), tid);
}

export async function readDiagnostic(tid: string, student: DiagnosticTarget, collect: boolean, signal?: AbortSignal) {
  const target = selectedSitting(student);
  const change = collect
    ? { action: 'collect' as const, reason: '监考台获取本机诊断报告', ...target }
    : { action: 'diagnostic' as const, ...target };
  return parseVigilDiagnosticView(await request(tid, change, signal));
}
