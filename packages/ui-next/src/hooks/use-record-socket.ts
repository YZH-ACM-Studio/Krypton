/**
 * useRecordSocket — opens a WebSocket to Hydro's `/record-conn` (list)
 * or `/record-detail-conn` (single) endpoint and pushes `rdoc` updates
 * to the caller.
 *
 * Hydro sends two payload shapes:
 *   - `{ rdoc }` when `noTemplate=true` is in the URL — we always pass it.
 *   - `{ rdoc, html }` otherwise — ignored, never requested.
 *
 * Auto-reconnect with exponential backoff capped at 30 s. Closes cleanly
 * on unmount or filter change.
 */
import { useEffect, useRef } from 'react';
import { domainPath } from '@/lib/domain-path';

// The wire document is intentionally open-ended, but its values remain
// untrusted until each consumer narrows them.
export type Rdoc = Record<string, unknown>;
export type RecordSocketPath = '/record-conn' | '/record-detail-conn' | '/exam-mode/team-role-conn';

/**
 * Untrusted wire message pushed over the record sockets. Every field is
 * validated/coerced at its use site; `rdoc` stays loose by design (see Rdoc).
 */
interface RecordSocketMessage {
  teamRoleChanged?: unknown;
  teamRevision?: unknown;
  teamCodeAvailable?: unknown;
  snapshotId?: unknown;
  rdoc?: Rdoc | null;
  testHints?: unknown;
  recordScoreAction?: Record<string, unknown> | null;
}

export interface UseRecordSocketOptions {
  /** WS endpoint base path, default `/record-conn`. */
  path?: RecordSocketPath;
  /** Query params to attach to the WS URL (tid, pid, uidOrName, rid, status, …). */
  filters?: Record<string, string | number | boolean | undefined>;
  /** Called whenever a new rdoc snapshot arrives. */
  onRdoc: (rdoc: Rdoc) => void;
  /** Read the rows still on this page when the list connects or reconnects. */
  visibleRecordIds?: () => string[];
  /** Server-issued score-management capability paired with the rdoc snapshot. */
  onRecordScoreAction?: (action: Record<string, unknown> | null, rid: string) => void;
  /** Only an explicit hint snapshot replaces the last one. An empty map withdraws it. */
  onTestHints?: (value: unknown) => void;
  /** Optional error callback for diagnostics. */
  onError?: (e: unknown) => void;
  /** Team roster/captain revision changed; callers must refresh server capabilities. */
  onTeamRoleChange?: (revision: number | null) => void;
  /** A virtual-print snapshot was persisted for this team member. */
  onTeamCodeAvailable?: (snapshotId: string) => void;
  /** Disable connection entirely (e.g. when user is signed out). */
  disabled?: boolean;
}

export function dispatchRecordSocketPayload(
  payload: unknown,
  onRdoc: (rdoc: Rdoc) => void,
  onTeamRoleChange?: (revision: number | null) => void,
  onTeamCodeAvailable?: (snapshotId: string) => void,
  onRecordScoreAction?: (action: Record<string, unknown> | null, rid: string) => void,
  onTestHints?: (value: unknown) => void,
) {
  const msg = payload as RecordSocketMessage | null | undefined;
  if (msg?.teamRoleChanged === true) {
    const revision = Number(msg.teamRevision);
    onTeamRoleChange?.(Number.isSafeInteger(revision) && revision >= 0 ? revision : null);
    return;
  }
  if (msg?.teamCodeAvailable === true) {
    const snapshotId = String(msg.snapshotId || '');
    if (/^[0-9a-f]{24}$/.test(snapshotId)) onTeamCodeAvailable?.(snapshotId);
    return;
  }
  if (msg?.rdoc) {
    onRdoc(msg.rdoc);
    if ('testHints' in msg) onTestHints?.(msg.testHints);
    if ('recordScoreAction' in msg) onRecordScoreAction?.(msg.recordScoreAction || null, String(msg.rdoc._id || ''));
  }
}

export function isTerminalRecordSocketClose(path: RecordSocketPath, code: number): boolean {
  return code === 4003 || (path === '/record-detail-conn' && code === 4001);
}

export function useRecordSocket({
  path = '/record-conn',
  filters,
  onRdoc,
  visibleRecordIds,
  onRecordScoreAction,
  onTestHints,
  onError,
  onTeamRoleChange,
  onTeamCodeAvailable,
  disabled,
}: UseRecordSocketOptions) {
  // Latest callbacks captured in refs so re-renders don't re-open the
  // socket merely because the closure changed.
  const onRdocRef = useRef(onRdoc);
  const visibleRecordIdsRef = useRef(visibleRecordIds);
  const onRecordScoreActionRef = useRef(onRecordScoreAction);
  const onTestHintsRef = useRef(onTestHints);
  const onErrorRef = useRef(onError);
  const onTeamRoleChangeRef = useRef(onTeamRoleChange);
  const onTeamCodeAvailableRef = useRef(onTeamCodeAvailable);
  useEffect(() => {
    onRdocRef.current = onRdoc;
  }, [onRdoc]);
  useEffect(() => {
    visibleRecordIdsRef.current = visibleRecordIds;
  }, [visibleRecordIds]);
  useEffect(() => {
    onRecordScoreActionRef.current = onRecordScoreAction;
  }, [onRecordScoreAction]);
  useEffect(() => {
    onTestHintsRef.current = onTestHints;
  }, [onTestHints]);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);
  useEffect(() => {
    onTeamRoleChangeRef.current = onTeamRoleChange;
  }, [onTeamRoleChange]);
  useEffect(() => {
    onTeamCodeAvailableRef.current = onTeamCodeAvailable;
  }, [onTeamCodeAvailable]);

  // Stringify filters into a stable dep so React knows when to reconnect.
  const filterKey = stableFilterKey(filters);
  const endpoint = domainPath(path);

  useEffect(() => {
    if (disabled) return;
    if (typeof window === 'undefined') return;

    let ws: WebSocket | null = null;
    let closed = false;
    let teamInvalidated = false;
    let retryMs = 1000;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      if (closed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = new URL(`${proto}//${window.location.host}${endpoint}`);
      url.searchParams.set('noTemplate', 'true');
      for (const [k, v] of Object.entries(filters || {})) {
        if (v == null) continue;
        url.searchParams.set(k, String(v));
      }
      try {
        ws = new WebSocket(url.toString());
      } catch (err) {
        onErrorRef.current?.(err);
        scheduleRetry();
        return;
      }
      const socket = ws;
      socket.onopen = () => {
        if (closed || ws !== socket) return;
        retryMs = 1000;
        if (path !== '/record-conn' || !visibleRecordIdsRef.current) return;
        const ids = visibleRecordIdsRef.current();
        // RecordMainConnectionHandler accepts at most 100 IDs per request.
        for (let i = 0; i < ids.length; i += 100) {
          socket.send(JSON.stringify({ rids: ids.slice(i, i + 100) }));
        }
      };
      socket.onmessage = (e) => {
        if (closed || ws !== socket) return;
        if (e.data === 'pong') return;
        if (e.data === 'ping') {
          socket.send('pong');
          return;
        }
        let payload: RecordSocketMessage | null;
        try {
          payload = JSON.parse(e.data);
        } catch {
          return;
        }
        if (payload?.teamRoleChanged === true) teamInvalidated = true;
        dispatchRecordSocketPayload(
          payload,
          onRdocRef.current,
          onTeamRoleChangeRef.current,
          onTeamCodeAvailableRef.current,
          onRecordScoreActionRef.current,
          onTestHintsRef.current,
        );
      };
      socket.onerror = (err) => {
        onErrorRef.current?.(err);
      };
      socket.onclose = (event) => {
        if (closed || ws !== socket) return;
        ws = null;
        if (isTerminalRecordSocketClose(path, event.code)) {
          closed = true;
          if (path === '/exam-mode/team-role-conn' && !teamInvalidated) onTeamRoleChangeRef.current?.(null);
          return;
        }
        scheduleRetry();
      };
    };

    const scheduleRetry = () => {
      if (closed) return;
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
    };

    connect();
    return () => {
      closed = true;
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, [path, endpoint, filterKey, disabled]);
}

function stableFilterKey(filters?: Record<string, string | number | boolean | undefined>): string {
  if (!filters) return '';
  return Object.keys(filters)
    .sort()
    .map((k) => `${k}=${String(filters[k] ?? '')}`)
    .join('&');
}
