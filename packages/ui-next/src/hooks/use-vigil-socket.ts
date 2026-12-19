/**
 * useVigilSocket — opens a WebSocket to Vigil's dashboard endpoint and
 * dispatches the typed message stream defined by the server.
 *
 * Message types (server → client):
 *   - { type: 'dashboard.snapshot', clients, recent_events, recent_commands, recent_screenshots }
 *   - { type: 'approval_request', approval: {...} }
 *   - { type: 'approval_resolved', approvalId, status, sessionId }
 *   - { type: 'session_opened' | 'session_closed' | 'session_transferred', sessionId, payload }
 *   - { type: 'client_event', event: {...} }
 *
 * Phase 1 monitoring extensions (CLIENT_PROCTOR_MONITORING_DESIGN §9.2):
 *   - { type: 'student_status_update', contestId, machineId, examSessionId, status, ... }
 *   - { type: 'screenshot_added', contestId, machineId, screenshotId, eventId?, ts, thumbUrl }
 *   - { type: 'event_added', contestId, machineId, eventId, severity, type, summary, ts }
 *   - { type: 'command_result', contestId, commandId, machineId, result, errorMessage? }
 *   - { type: 'stream_status_change', contestId, machineId, streamType, status }
 *
 * Contest subscription:
 *   After WS opens, callers can call `subscribeContest({ contestId, page, machineIds })`
 *   to tell the server "I'm watching contest X, page Y, these are the 30 machineIds
 *   I have on screen". The server filters per-page deltas to that subset while
 *   status updates (which drive the cards' green/orange dot) are streamed for
 *   the whole contest. The hook re-sends the subscription automatically on
 *   reconnect.
 *
 * Auto-reconnects with exponential backoff. Token comes from the same
 * `/api/admin/vigil/dashboard-token` endpoint used by lib/vigil-api.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getVigilDashboardCredentials,
  isAbortError,
  VigilOfflineError,
  type VigilEventSeverity,
  type VigilStudentStatus,
} from '@/lib/vigil-api';

/* ─── Message types ────────────────────────────────────────────────────── */

export interface SnapshotMsg {
  type: 'dashboard.snapshot';
  sent_at: string;
  clients: unknown[];
  recent_events: unknown[];
  recent_commands: unknown[];
  recent_screenshots: unknown[];
}

interface ApprovalRequestMsg {
  type: 'approval_request';
  approval: unknown;
  oj_contest_id?: string;
  contestId?: string;
}

interface ApprovalResolvedMsg {
  type: 'approval_resolved';
  approvalId: string;
  status: 'approved' | 'rejected';
  sessionId: string | null;
  oj_contest_id?: string;
  contestId?: string;
}

interface SessionLifecycleMsg {
  type: 'session_opened' | 'session_closed' | 'session_transferred';
  sessionId: string;
  payload: { oj_contest_id?: string; machine_id?: string; [k: string]: unknown };
}

interface ClientEventMsg {
  type: 'client_event';
  event: unknown;
}

/* New Phase 1 messages */

export interface StudentStatusUpdateMsg {
  type: 'student_status_update';
  contestId: string;
  machineId: string;
  examSessionId: string;
  status: VigilStudentStatus;
  lastHeartbeat?: string | null;
  eventCount?: number;
  lockedAt?: string | null;
  lockedBy?: number | null;
}

export interface ScreenshotAddedMsg {
  type: 'screenshot_added';
  contestId: string;
  machineId: string;
  screenshotId: string;
  eventId?: string | null;
  ts: string;
  thumbUrl?: string;
}

export interface EventAddedMsg {
  type: 'event_added';
  contestId: string;
  machineId: string;
  eventId: string;
  severity: VigilEventSeverity;
  eventType: string;
  summary: string;
  ts: string;
  screenshotId?: string | null;
}

export interface CommandResultMsg {
  type: 'command_result';
  contestId: string;
  commandId: string;
  machineId: string;
  result: 'ok' | 'client_offline' | 'timeout' | 'error';
  errorMessage?: string | null;
  data?: unknown;
}

export interface StreamStatusChangeMsg {
  type: 'stream_status_change';
  contestId: string;
  machineId: string;
  streamType: 'screen' | 'camera';
  status: 'started' | 'stopped' | 'failed';
}

export type VigilEventMessage =
  | SnapshotMsg
  | ApprovalRequestMsg
  | ApprovalResolvedMsg
  | SessionLifecycleMsg
  | ClientEventMsg
  | StudentStatusUpdateMsg
  | ScreenshotAddedMsg
  | EventAddedMsg
  | CommandResultMsg
  | (ContestSubscription & { type: 'subscription_ack' })
  | StreamStatusChangeMsg;

/* ─── Hook API ─────────────────────────────────────────────────────────── */

export interface ContestSubscription {
  contestId: string;
  page: number;
  pageSize?: number;
  machineIds: string[];
}

interface UseVigilSocketOptions {
  onMessage?: (msg: VigilEventMessage) => void;
  onReconnect?: () => void;
  /** Pass false to disable connecting (e.g. on demand). Default true. */
  enabled?: boolean;
}

export interface UseVigilSocket {
  connected: boolean;
  lastSnapshot: SnapshotMsg | null;
  /**
   * Subscribe (or update the subscription) for a contest. Sent immediately if
   * the socket is open; queued otherwise and resent after reconnect.
   *
   * Pass `null` to clear the subscription (e.g. when leaving the page).
   */
  subscribeContest: (sub: ContestSubscription | null) => void;
}

export function useVigilSocket(opts: UseVigilSocketOptions = {}): UseVigilSocket {
  const { enabled = true } = opts;
  const wsRef = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const [lastSnapshot, setLastSnapshot] = useState<SnapshotMsg | null>(null);
  const reconnectAttempt = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Latest subscription request — re-sent on every (re)connect so the server
  // doesn't lose track of which page we're looking at after a brief drop.
  const subscriptionRef = useRef<ContestSubscription | null>(null);

  // Keep `onMessage` callable from inside the WS callbacks without re-running
  // the connect effect every render (callers often pass an inline lambda).
  const handlers = useRef(opts);
  useEffect(() => {
    handlers.current = opts;
  }, [opts]);

  const sendSubscription = useCallback((sub: ContestSubscription | null) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (sub) {
      ws.send(
        JSON.stringify({
          subscribe: {
            contestId: sub.contestId,
            page: sub.page,
            pageSize: sub.pageSize ?? 30,
            machineIds: sub.machineIds,
          },
        }),
      );
    } else {
      ws.send(JSON.stringify({ unsubscribe: true }));
    }
  }, []);

  const subscribeContest = useCallback(
    (sub: ContestSubscription | null) => {
      subscriptionRef.current = sub;
      sendSubscription(sub);
    },
    [sendSubscription],
  );

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let opened = false;
    const controller = new AbortController();
    const { signal } = controller;

    function isTerminalCredentialFailure(error: unknown): boolean {
      return error instanceof VigilOfflineError && (error.reason === 'not_configured' || error.reason === 'auth_error');
    }

    function retry() {
      if (cancelled || signal.aborted) return;
      const backoff = Math.min(1000 * 2 ** reconnectAttempt.current, 30_000);
      reconnectAttempt.current += 1;
      reconnectTimer.current = setTimeout(connect, backoff);
    }

    async function connect() {
      try {
        const tk = await getVigilDashboardCredentials(signal);
        if (cancelled || signal.aborted) return;
        const url = `${tk.vigilWsUrl}?token=${encodeURIComponent(tk.token)}`;
        const ws = new WebSocket(url);
        wsRef.current = ws;
        ws.onopen = () => {
          if (cancelled || signal.aborted) return;
          setConnected(true);
          reconnectAttempt.current = 0;
          if (subscriptionRef.current) sendSubscription(subscriptionRef.current);
          if (opened) handlers.current.onReconnect?.();
          opened = true;
        };
        ws.onclose = () => {
          if (cancelled || signal.aborted) return;
          setConnected(false);
          retry();
        };
        ws.onmessage = (ev) => {
          if (cancelled || signal.aborted) return;
          let msg: VigilEventMessage;
          try {
            msg = JSON.parse(ev.data) as VigilEventMessage;
          } catch {
            console.error('[vigil] 监考连接收到无法解析的消息');
            return;
          }
          if (msg.type === 'dashboard.snapshot') setLastSnapshot(msg);
          handlers.current.onMessage?.(msg);
        };
      } catch (error) {
        if (cancelled || signal.aborted || isAbortError(error)) return;
        if (isTerminalCredentialFailure(error)) {
          console.error('[vigil] 监考连接已停止自动重连', {
            reason: error instanceof VigilOfflineError ? error.reason : 'terminal',
            status: error instanceof VigilOfflineError ? error.status : undefined,
          });
          return;
        }
        console.error('[vigil] 监考连接建立失败，将重试', {
          attempt: reconnectAttempt.current + 1,
          reason: error instanceof VigilOfflineError ? error.reason : error instanceof Error ? error.name : 'unknown',
        });
        retry();
      }
    }
    void connect();
    return () => {
      cancelled = true;
      controller.abort();
      if (reconnectTimer.current) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [enabled, sendSubscription]);

  return { connected, lastSnapshot, subscribeContest };
}
