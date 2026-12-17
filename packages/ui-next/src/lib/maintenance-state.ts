import { useSyncExternalStore } from 'react';

export interface MaintenanceSnapshot {
  active: boolean;
  recovered: boolean;
  dismissed: boolean;
  message: string | null;
}

const DEFAULT_MAINTENANCE_MESSAGE = 'OJ 正在短时升级重启，请稍等几秒再提交或刷新，当前页面草稿不会丢失。';
const PROBE_BASE_DELAY_MS = 3000;
const PROBE_JITTER_MS = 800;
const PROBE_TIMEOUT_MS = 2500;
const RECOVERED_AUTO_HIDE_MS = 4000;

let snapshot: MaintenanceSnapshot = {
  active: false,
  recovered: false,
  dismissed: false,
  message: null,
};

export type HealthProbeFn = (signal: AbortSignal) => Promise<{ status: number; isMaintenance: boolean }>;

const listeners = new Set<() => void>();
let probeTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let activeAbort: AbortController | null = null;
let probeEpoch = 0;
let customProbeFn: HealthProbeFn | null = null;

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

function stopProbing() {
  probeEpoch += 1;
  if (probeTimer !== null) {
    clearTimeout(probeTimer);
    probeTimer = null;
  }
  if (activeAbort !== null) {
    activeAbort.abort();
    activeAbort = null;
  }
}

function clearHideTimer() {
  if (hideTimer !== null) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function setSnapshot(next: MaintenanceSnapshot) {
  if (
    snapshot.active === next.active
    && snapshot.recovered === next.recovered
    && snapshot.dismissed === next.dismissed
    && snapshot.message === next.message
  ) {
    return;
  }
  snapshot = next;
  emit();
}

function scheduleProbe(epoch: number) {
  if (probeTimer !== null || epoch !== probeEpoch || !snapshot.active || !customProbeFn) {
    return;
  }
  const delay = PROBE_BASE_DELAY_MS + Math.floor(Math.random() * PROBE_JITTER_MS);
  probeTimer = setTimeout(() => {
    probeTimer = null;
    void runHealthProbe(epoch);
  }, delay);
}

async function runHealthProbe(epoch: number) {
  if (epoch !== probeEpoch || !snapshot.active || !customProbeFn) {
    return;
  }
  const controller = new AbortController();
  activeAbort = controller;
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, PROBE_TIMEOUT_MS);

  try {
    const result = await customProbeFn(controller.signal);
    if (epoch !== probeEpoch || !snapshot.active) return;
    if (result.status === 200 && !result.isMaintenance) {
      markRecovered();
      return;
    }
  } catch {
    // Keep polling softly until the backend finishes restarting or user dismisses.
  } finally {
    clearTimeout(timeoutId);
    if (activeAbort === controller) {
      activeAbort = null;
    }
  }

  if (epoch === probeEpoch && snapshot.active) {
    scheduleProbe(epoch);
  }
}

export function registerMaintenanceHealthProbe(probe: HealthProbeFn): void {
  customProbeFn = probe;
}

function markRecovered() {
  stopProbing();
  clearHideTimer();
  setSnapshot({
    active: false,
    recovered: true,
    dismissed: false,
    message: snapshot.message,
  });
  hideTimer = setTimeout(() => {
    hideTimer = null;
    setSnapshot({
      active: false,
      recovered: false,
      dismissed: false,
      message: null,
    });
  }, RECOVERED_AUTO_HIDE_MS);
}

export function isMaintenanceResponse(response: Response): boolean {
  return response.status === 503 && response.headers.get('x-krypton-maintenance') === '1';
}

export function notifyMaintenanceActive(message?: string): void {
  clearHideTimer();
  const nextMessage = message && message.trim() ? message.trim() : snapshot.message || DEFAULT_MAINTENANCE_MESSAGE;
  const alreadyProbing = snapshot.active;
  setSnapshot({
    active: true,
    recovered: false,
    dismissed: false,
    message: nextMessage,
  });
  if (!alreadyProbing || (probeTimer === null && activeAbort === null)) {
    scheduleProbe(probeEpoch);
  }
}

export function notifyServiceHealthy(): void {
  if (!snapshot.active) return;
  markRecovered();
}

export function dismissMaintenanceBanner(): void {
  stopProbing();
  clearHideTimer();
  setSnapshot({
    ...snapshot,
    dismissed: true,
    recovered: false,
  });
}

export function getMaintenanceSnapshot(): MaintenanceSnapshot {
  return snapshot;
}

export function subscribeMaintenance(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMaintenanceState(): MaintenanceSnapshot {
  return useSyncExternalStore(subscribeMaintenance, getMaintenanceSnapshot, getMaintenanceSnapshot);
}

export function resetMaintenanceStateForTest(): void {
  stopProbing();
  clearHideTimer();
  snapshot = {
    active: false,
    recovered: false,
    dismissed: false,
    message: null,
  };
  emit();
}
