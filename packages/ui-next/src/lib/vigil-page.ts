import { fetchHydroResponse } from '@/lib/error-presenter';
import { isRecord } from '@hydrooj/common';
import { useEffect } from 'react';
import { domainPath } from '@/lib/domain-path';

export function visibleTarget(raw: unknown, domainId: string, uid: number, tid: string, path: string): raw is {
  sessionTag: string; bindingEpoch: number; page: number; trace: string;
} {
  if (!isRecord(raw) || raw.domainId !== domainId || raw.uid !== uid || raw.tid !== tid
      || typeof raw.sessionTag !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sessionTag)
      || typeof raw.trace !== 'string' || !/^[a-f0-9]{16}$/.test(raw.trace)
      || !Number.isSafeInteger(raw.page) || !Number.isSafeInteger(raw.bindingEpoch)) return false;
  const prefix = path.match(/^\/d\/([^/]+)(?=\/)/)?.[1];
  if (prefix && prefix !== encodeURIComponent(domainId)) return false;
  const local = path.replace(/^\/d\/[^/]+/, '').replace(/\/$/, '');
  if (!tid) return local === '/exam-mode' && raw.stage === 'selectorVisible';
  const exam = `/exam-mode/${tid}`;
  const section = local.startsWith(`${exam}/`) && /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(local.slice(exam.length + 1));
  return (local === `/paper/${tid}` || local === exam || section)
    && (raw.stage === 'waitingVisible' || raw.stage === 'roundOpened');
}

/** Mounted inside the content boundary. A successful navigation alone says nothing about the visible exam. */
export function useVigilPage(data: unknown, domainId: string, uid: number, tid: string) {
  const target = isRecord(data) ? data.vigilPage : null;
  useEffect(() => {
    const path = window.location.pathname;
    if (!isRecord(target) || !visibleTarget(target, domainId, uid, tid, path)) return;
    const proof = JSON.stringify(target);
    const root = document.documentElement;
    let disposed = false;
    let retries = 0;
    let retry: number | undefined;
    let frame: number | undefined;
    let request: AbortController | undefined;
    const live = () => !disposed && !document.hidden && window.location.pathname === path;
    const publish = async () => {
      if (!live() || request || root.dataset.vigilVisible === proof) return;
      request = new AbortController();
      const current = request;
      const timeout = window.setTimeout(() => current.abort(), 6000);
      try {
        const result = await fetchHydroResponse(domainPath('/api/exam-mode/visible'), {
          method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: current.signal,
          body: proof, headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        }, '考试页面确认未完成');
        if (!result.ok) throw new Error('page_confirmation_rejected');
        const response: unknown = await result.json();
        if (!isRecord(response) || response.confirmed !== true || response.page !== target.page || response.trace !== target.trace) {
          throw new Error('page_confirmation_mismatch');
        }
        if (live() && !current.signal.aborted) root.dataset.vigilVisible = proof;
      } catch {
        if (!live()) return;
        console.warn('考试页面确认未完成', { trace: target.trace, page: target.page, retry: retries });
        if (retries < 3) retry = window.setTimeout(() => { void publish(); }, 1000 * 2 ** retries++);
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    };
    const paint = () => {
      if (!live()) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => { void publish(); });
      });
    };
    const release = () => {
      disposed = true;
      request?.abort();
      window.clearTimeout(retry);
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (root.dataset.vigilVisible === proof) delete root.dataset.vigilVisible;
    };
    paint();
    document.addEventListener('visibilitychange', paint);
    window.addEventListener('pagehide', release, { once: true });
    return () => {
      release();
      document.removeEventListener('visibilitychange', paint);
      window.removeEventListener('pagehide', release);
    };
  }, [target, domainId, uid, tid]);
}
