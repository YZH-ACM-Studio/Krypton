/**
 * Vigil event-type and severity translation tables.
 *
 * The client (Krypton VigilClient) writes event categories as opaque
 * snake_case strings — easy for greps and grafana, ugly for end-user
 * proctor UI. Translate them here on the way to the screen; fall back
 * to the original token if we ever ship a new event type the UI hasn't
 * been updated for. **Never throw** — proctor UI must keep rendering
 * even when faced with unknown tokens.
 */

import type { BadgeTone } from '@/components/ui/badge';

const EVENT_TYPE_ZH: Record<string, string> = {
  // 8-class detection (PROCTOR_MONITORING_DESIGN §7.1)
  process_started_unauthorized: '未授权进程启动',
  usb_storage_changed: 'USB 存储设备插拔',
  monitor_changed: '显示器配置变化',
  session_locked: '系统会话锁定',
  session_unlocked: '系统会话解锁',
  camera_lost: '摄像头掉线',
  network_adapter_changed: '网卡配置变化',
  print_initiated: '打印任务启动',
  clipboard_external_paste: '外部剪贴板粘贴',

  // Legacy / SystemMonitor categories
  'window.foreground_changed': '前台窗口切换',
  'input.hotkey': '可疑热键',
  'clipboard.changed': '剪贴板内容变化',

  // Telemetry
  'telemetry.screenshot_failed': '截屏失败',
  'telemetry.screenshot_queued': '截屏待重传',
  'telemetry.device_snapshot': '设备遥测',
  'telemetry.media_snapshot': '媒体设备遥测',
  'telemetry.monitor_snapshot': '监控遥测',

  // Endpoint Service activity monitoring (P2.8)
  'monitoring.usb_storage_detected': '检测到可移动存储设备',
  'monitoring.usb_storage_removed': '可移动存储设备已移除',
  'monitoring.forbidden_process_detected': '检测到禁用进程',
  'monitoring.forbidden_process_cleared': '禁用进程已退出',
  'monitoring.forbidden_window_detected': '检测到可疑前台窗口',
  'monitoring.forbidden_window_cleared': '可疑前台窗口已离开',
  'monitoring.monitoring_detector_failed': '终端检测器不可用',
  'monitoring.monitoring_detector_recovered': '终端检测器已恢复',

  // Client lifecycle
  'client.connected': '客户端已连接',
  'client.disconnected': '客户端已断开',
  client_disconnected: '客户端已断开',

  // Lockdown / network lock
  lockdown_failed: '客户端锁屏失败',
  'network.lock_failed': '网络锁定失败',
  'network.lock_engaged': '网络已锁定',
  'network.lock_renew_failed': '网络锁续约失败',
  'network.unlock_failed': '网络解锁失败',
  'network.blocked_navigation': '已拦截导航',
  'network.blocked_resource': '已拦截资源加载',

  // RTMP / streaming
  stream_failed: '推流失败',
  ffmpeg_missing: 'ffmpeg 缺失',
};

const SEVERITY_ZH: Record<string, string> = {
  info: '提示',
  low: '低',
  medium: '中',
  warning: '警告',
  high: '高',
  error: '错误',
  critical: '严重',
};

/**
 * Translate an event category token. Falls back to a humanised version of
 *  the original token if unknown (replace `_` and `.` with spaces).
 */
export function translateEventType(token: string | null | undefined): string {
  if (!token) return '未知事件';
  const hit = EVENT_TYPE_ZH[token];
  if (hit) return hit;
  // Humanise unknown tokens: `foo.bar_baz` → `foo bar baz`.
  return token.replace(/[._]+/g, ' ');
}

/** Translate a severity token. Unknown severities pass through verbatim. */
export function translateSeverity(token: string | null | undefined): string {
  if (!token) return '提示';
  return SEVERITY_ZH[token.toLowerCase()] || token;
}

export interface VigilSeverityPresentation {
  tone: BadgeTone;
  badgeVariant: 'soft' | 'outline' | 'solid';
  dotClass: string;
  label: string;
}

const SEVERITY_PRESENTATION: Record<string, Omit<VigilSeverityPresentation, 'label'>> = {
  info: { tone: 'neutral', badgeVariant: 'outline', dotClass: 'bg-fg-subtle' },
  low: { tone: 'neutral', badgeVariant: 'outline', dotClass: 'bg-fg-subtle' },
  warning: { tone: 'warning', badgeVariant: 'solid', dotClass: 'bg-warning' },
  medium: { tone: 'warning', badgeVariant: 'solid', dotClass: 'bg-warning' },
  error: { tone: 'orange', badgeVariant: 'soft', dotClass: 'bg-orange' },
  high: { tone: 'orange', badgeVariant: 'soft', dotClass: 'bg-orange' },
  critical: { tone: 'danger', badgeVariant: 'soft', dotClass: 'bg-danger' },
};

const DEFAULT_SEVERITY_PRESENTATION: Omit<VigilSeverityPresentation, 'label'> = {
  tone: 'neutral',
  badgeVariant: 'outline',
  dotClass: 'bg-fg-subtle',
};

/**
 * Shared severity styling and label mapping across Vigil event table, student
 * detail sheet, and event detail dialog. Covers both legacy GUI watcher enums
 * (`warning`/`error`) and canonical ExamShell enums (`medium`/`high`/`critical`).
 */
export function getVigilSeverityPresentation(severity: string | null | undefined): VigilSeverityPresentation {
  const key = (severity ?? '').toLowerCase();
  const base = SEVERITY_PRESENTATION[key] ?? DEFAULT_SEVERITY_PRESENTATION;
  return { ...base, label: translateSeverity(severity) };
}

const ROUND_CLOSE_REASON_ZH: Record<string, string> = {
  timeout: '自然超时',
  student_hand_in: '学生主动交卷',
  admin_force_hand_in: '管理员强制交卷',
  legacy_unknown: '原因未知',
};

export function translateRoundCloseReason(token: string | null | undefined): string {
  if (!token) return '—';
  return ROUND_CLOSE_REASON_ZH[token] ?? '已结束';
}

export interface VigilCardSyncBadgePresentation {
  label: string;
  tone: BadgeTone;
}

export function describeVigilCardSyncBadge(
  syncStatus: string | null | undefined,
  clientConfirmed: boolean | undefined,
): VigilCardSyncBadgePresentation | null {
  if (!syncStatus || syncStatus === 'not_required') return null;
  if (syncStatus === 'failed') return { label: '同步失败', tone: 'danger' };
  if (syncStatus === 'pending') return { label: '待同步', tone: 'warning' };
  if (syncStatus === 'synced' && clientConfirmed === false) {
    return { label: '待终端确认', tone: 'info' };
  }
  return null;
}

const NETWORK_WINDOW_FAILURE_REASON_ZH: Record<string, string> = {
  endpoint_offline: '终端当前离线，等待重新上线后重试。',
  endpoint_offline_before_send: '下发前终端已离线，等待重新上线后重试。',
  endpoint_connection_changed_before_send: '终端连接状态变化，等待重试确认。',
  dispatch_cancelled_before_transport: '命令发送已中断，等待重试。',
  transport_send_failed_delivery_unknown: '投递结果未知，正在核对终端实际状态。',
  capability_not_supported: '终端客户端版本不支持单机网络锁调整，请升级客户端。',
  endpoint_capability_missing: '终端未上报单机网络锁调整能力，请升级客户端。',
  endpoint_capability_version_mismatch: '终端单机网络锁协议版本不匹配，请升级客户端。',
  window_intent_expired: '已超过该生有效截止时间，不再补发续锁命令。',
  endpoint_window_state_drifted: '终端实际锁状态与预期不一致，系统将自动重发。',
  release_blocked_endpoint_occupied: '旧机当前仍有其他考生或活动占用，已保留锁定未误解除。',
  endpoint_rpc_timeout: '终端执行超时，正在等待自动重试。',
};

export function translateNetworkWindowFailureReason(reason: string | null | undefined): string {
  if (!reason) return '终端网络锁执行异常，请核对终端连接状态。';
  const mapped = NETWORK_WINDOW_FAILURE_REASON_ZH[reason];
  if (mapped) return mapped;
  return '终端网络锁执行异常，请核对终端连接状态。';
}

export interface NetworkWindowBadgePresentation {
  label: string;
  detail: string | null;
  tone: BadgeTone;
}

export function describeNetworkWindowBadge(input: {
  status?: string | null;
  clientConfirmed?: boolean;
  confirmedLockUntil?: string | null;
  failureReason?: string | null;
  nowMs?: number;
}): NetworkWindowBadgePresentation | null {
  const status = input.status ?? null;
  if (!status) return null;
  if (status === 'capability_not_supported') {
    return {
      label: '旧客户端不支持',
      detail: translateNetworkWindowFailureReason('capability_not_supported'),
      tone: 'danger',
    };
  }
  if (status === 'applied' && input.clientConfirmed === true) {
    return {
      label: '本机网络锁已生效',
      detail: '终端已返回网络锁生效回执。',
      tone: 'success',
    };
  }
  if (status === 'released' && input.clientConfirmed === true) {
    return {
      label: '网络锁已解除',
      detail: '终端已确认解除该生额外网络锁。',
      tone: 'neutral',
    };
  }
  if (status === 'awaiting_release') {
    const nowMs = input.nowMs ?? Date.now();
    const cutoffMs = input.confirmedLockUntil ? Date.parse(input.confirmedLockUntil) : Number.NaN;
    if (Number.isFinite(cutoffMs) && cutoffMs <= nowMs && input.clientConfirmed !== true) {
      return {
        label: '旧机等待解除（本机硬截止已到，未确认）',
        detail: '本机最后确认的硬截止时间已到，但尚未收到终端解除回执。',
        tone: 'warning',
      };
    }
    return {
      label: '旧机等待解除',
      detail: '旧机当前离线，重新上线并核对占用情况后将自动解除。',
      tone: 'warning',
    };
  }
  if (status === 'failed') {
    return {
      label: '网络锁执行失败',
      detail: translateNetworkWindowFailureReason(input.failureReason),
      tone: 'danger',
    };
  }
  if (status === 'unknown') {
    return {
      label: '等锁中（投递未知）',
      detail: translateNetworkWindowFailureReason('transport_send_failed_delivery_unknown'),
      tone: 'warning',
    };
  }
  if (status === 'sent' || status === 'not_sent') {
    return {
      label: status === 'sent' ? '已发送 · 等锁中' : '未发送 · 等锁中',
      detail: '已下发单机网络锁策略，等待终端返回本机生效回执。',
      tone: 'warning',
    };
  }
  return null;
}

const APPROVAL_ERROR_REASON_ZH: Record<string, string> = {
  endpoint_school_mismatch: '该终端不属于本场考试所属学校，禁止跨校换机。',
  endpoint_not_registered: '该终端未在本域完成有效登记或凭据已吊销，不能作为本场考试终端。',
  endpoint_seat_binding_required: '该终端未绑定有效座位，请先完成机房座位绑定后再审批。',
  endpoint_seat_binding_unavailable: '当前无法核验终端座位绑定状态，请稍后重试。',
  endpoint_eligibility_unavailable: '当前无法向 OJ 核验该终端的换机资格，请稍后重试。',
  endpoint_ineligible: '该终端不符合本场考试的换机准入条件。',
  exam_network_execution_ambiguous: '本场考试存在冲突的网络锁执行计划，已阻断换机，请联系管理员核查。',
  exam_network_lock_unavailable: '无法读取本场网络锁考试配置，已阻断入场，请稍后重试。',
  exam_network_lock_reconcile_failed: '单机网络锁同步前置失败，已阻断入场并遮蔽试卷。',
  contest_ended: '本场考试及该生有效截止时间已过，该审批申请已失效。',
  takeover_target_changed: '原终端会话状态已变化或已结束，请刷新名单后重新确认换机。',
  student_finished: '该考生已主动结束本场考试，请先重置主动结束状态后再审批。',
  student_finish_pending: '该考生正在主动结束考试，等待交卷确认期间不能审批进入。',
  active_team_required: '该考生不在本场团队赛的有效队伍中，无法审批入场。',
  already_approved: '该审批已被其他监考员通过，请刷新列表。',
  already_rejected: '该审批已被其他监考员驳回，请刷新列表。',
  already_claimed: '该审批正在由其他监考员处理，请稍后刷新。',
  not_found: '未找到该审批申请，可能已被处理或刷新。',
  invalid_as_temporary: '临时账号审批参数无效，请刷新页面后重试。',
  oj_unreachable: '暂时无法连接 OJ 完成核验，请稍后重试。',
  oj_not_configured: '监考服务端尚未配置 OJ 连接，请联系管理员检查。',
};

function hasCjk(text: string): boolean {
  return /[\u4E00-\u9FFF]/.test(text);
}

function tryExtractApprovalReasonAndMessage(raw: string): { reason: string | null; message: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { reason: null, message: null };
  // FastAPI JSON error body: {"detail": "code"} or {"detail": {"reason": "code", "message": "..."}}
  const jsonStart = trimmed.indexOf('{');
  const candidateJson = jsonStart >= 0 ? trimmed.slice(jsonStart) : '';
  if (candidateJson.startsWith('{')) {
    try {
      const parsed = JSON.parse(candidateJson) as unknown;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        const detail = obj.detail;
        if (typeof detail === 'string' && detail.trim()) {
          return { reason: detail.trim(), message: null };
        }
        if (detail && typeof detail === 'object') {
          const d = detail as Record<string, unknown>;
          return {
            reason: typeof d.reason === 'string' && d.reason.trim()
              ? d.reason.trim()
              : (typeof d.error === 'string' && d.error.trim() ? d.error.trim() : null),
            message: typeof d.message === 'string' && d.message.trim() ? d.message.trim() : null,
          };
        }
        const reason = typeof obj.reason === 'string' && obj.reason.trim()
          ? obj.reason.trim()
          : (typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : null);
        const message = typeof obj.message === 'string' && obj.message.trim() ? obj.message.trim() : null;
        if (reason || message) return { reason, message };
      }
    } catch {
      // Fall through to plain-code lookup below.
    }
  }
  return { reason: trimmed, message: null };
}

export function translateApprovalActionError(err: unknown): string {
  const rawDetail =
    err && typeof err === 'object' && 'detail' in err && typeof (err as { detail?: unknown }).detail === 'string'
      ? (err as { detail: string }).detail
      : (err instanceof Error ? err.message : (typeof err === 'string' ? err : ''));
  const { reason, message } = tryExtractApprovalReasonAndMessage(rawDetail);
  if (message && hasCjk(message) && !message.includes('{')) {
    return message;
  }
  if (reason) {
    const direct = APPROVAL_ERROR_REASON_ZH[reason];
    if (direct) return direct;
    for (const [code, zh] of Object.entries(APPROVAL_ERROR_REASON_ZH)) {
      if (reason.includes(code)) return zh;
    }
    if (hasCjk(reason) && !reason.includes('{') && !/\b[a-z]+_[a-z_]+\b/.test(reason)) {
      return reason;
    }
  }
  return '审批操作失败，请刷新状态后重试。';
}
