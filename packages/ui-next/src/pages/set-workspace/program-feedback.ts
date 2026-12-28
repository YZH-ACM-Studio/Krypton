import { isRecord } from '@hydrooj/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { scheduleClockTarget, type ExamServerClock } from '@/lib/exam-server-clock';
import { getJson } from '@/pages/teach/api';
import { isContestPostPractice, parseFeedback, type SetWorkspace, type WsItem } from './model';

/** The timer asks the server for a new visibility decision. */
export function useProgramFeedback(ws: SetWorkspace, initial: WsItem, clock?: ExamServerClock) {
  const [checked, setChecked] = useState<WsItem['feedback']>();
  const [recordCheckAt, setRecordCheckAt] = useState<string>();
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const item = checked ? { ...initial, feedback: checked } : initial;
  const { pid, feedbackRefreshAt, feedbackOnRelease } = item;
  const url = ws.urls.draftList;
  const roundId = ws.officialRound?.id;
  const formal = ws.mode !== 'preview' && !ws.practice && !isContestPostPractice(ws);
  const active = formal && !!roundId && !!url && item.feedback?.details === false;
  const legacyHomework = formal && ws.kind === 'homework' && ws.officialRound === undefined
    && item.kind === 'program_fill' && !!feedbackRefreshAt;

  const refresh = useCallback(async () => {
    if (!active || !url || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setChecking(true);
    setError('');
    try {
      const target = new URL(url, window.location.origin);
      target.searchParams.set('feedbackPid', String(pid));
      const data = await getJson(target.pathname + target.search, '读取评测反馈失败。', { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!isRecord(data) || data.pid !== pid || data.roundId !== roundId) throw new Error('作答轮次已变化，请重新进入本题。');
      setChecked(parseFeedback(data.feedback, 'feedback'));
    } catch (cause) {
      if (controller.signal.aborted) return;
      console.error('Workspace feedback refresh failed', { roundId, pid, cause });
      setError(cause instanceof Error ? cause.message : '读取评测反馈失败。');
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setChecking(false);
      }
    }
  }, [active, pid, roundId, url]);

  useEffect(() => {
    if (!active && !legacyHomework) return;
    const check = () => { void refresh(); };
    if (feedbackRefreshAt && !clock) throw new TypeError('工作台缺少服务器时钟。');
    const stop = feedbackRefreshAt && clock && scheduleClockTarget(clock, Date.parse(feedbackRefreshAt), () => {
      // Legacy homework has no round endpoint. Its record detail owns the hint decision.
      if (legacyHomework) {
        setRecordCheckAt(feedbackRefreshAt);
        return;
      }
      // A focus check started before the deadline can return a stale visibility decision.
      pending.current?.abort();
      pending.current = null;
      check();
    });
    if (feedbackOnRelease) {
      check();
      window.addEventListener('focus', check);
    }
    return () => {
      if (stop) stop();
      window.removeEventListener('focus', check);
      pending.current?.abort();
      pending.current = null;
    };
  }, [active, clock, feedbackOnRelease, feedbackRefreshAt, legacyHomework, refresh]);
  return { item, recordCheckAt, checking, error, refresh: active && (feedbackOnRelease || checked || error) ? refresh : null };
}
