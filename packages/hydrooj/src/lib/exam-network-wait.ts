import { resolveNetworkWaitState, type NetworkWaitState } from '@hydrooj/common';
import type { ParticipantControlView } from '../model/exam-control';

export function cloneDateSafe(value: Date | string | null | undefined): Date | null {
    if (value === null || value === undefined) return null;
    const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(String(value));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function computeEffectiveNetworkWait(
    control: Pick<ParticipantControlView, 'networkWait' | 'networkWindow' | 'pendingReleaseEndpoints'>,
    effectiveDeadline: Date | null,
    now: Date,
): NetworkWaitState {
    const oldPending =
        control.networkWait.oldEndpointReleasePending === true
        || (Array.isArray(control.pendingReleaseEndpoints) && control.pendingReleaseEndpoints.length > 0);
    const win = control.networkWindow;
    if (effectiveDeadline && now.getTime() >= effectiveDeadline.getTime()) {
        return {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: win?.confirmedLockUntil
                ? new Date(win.confirmedLockUntil.getTime())
                : (control.networkWait.confirmedLockUntil
                    ? new Date(control.networkWait.confirmedLockUntil.getTime())
                    : null),
            endpointId: win?.endpointId ?? control.networkWait.endpointId ?? null,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const isSwitchPending =
        control.networkWait.waiting
        && control.networkWait.reason === 'switch_machine_lock_pending';
    if (!win || !effectiveDeadline) {
        const rawConfirmed = cloneDateSafe(control.networkWait.confirmedLockUntil);
        if (
            !control.networkWait.waiting
            && rawConfirmed !== null
            && effectiveDeadline !== null
            && rawConfirmed.getTime() < effectiveDeadline.getTime()
            && now.getTime() >= rawConfirmed.getTime()
        ) {
            return resolveNetworkWaitState({
                networkLockActive: true,
                switchPendingConfirmation: false,
                confirmedLockUntil: rawConfirmed,
                effectiveDeadline,
                now,
                lastApplyFailed: control.networkWait.reason === 'lock_apply_failed',
                endpointId: control.networkWait.endpointId ?? null,
                oldEndpointReleasePending: oldPending,
            });
        }
        return {
            ...control.networkWait,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    if (
        isSwitchPending
        && control.networkWait.endpointId
        && win.endpointId !== control.networkWait.endpointId
    ) {
        return {
            ...control.networkWait,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const lastApplyFailed =
        win.executionStatus === 'failed' || win.executionStatus === 'capability_not_supported';
    // Q10: After machine switch (roster or qualified spare), student MUST wait & obscure paper
    // until the new machine genuinely confirms network lock enforcement (clientConfirmed === true),
    // even if now < baseHardEndAt!
    const requiresSwitchConfirm = isSwitchPending || win.switchPending === true;
    if (requiresSwitchConfirm && !win.clientConfirmed) {
        return {
            waiting: true,
            reason: lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending',
            obscurePaper: true,
            confirmedLockUntil: win.confirmedLockUntil ? new Date(win.confirmedLockUntil.getTime()) : null,
            endpointId: win.endpointId,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    if (win.confirmedLockUntil === null) {
        if (!win.clientConfirmed) {
            return {
                waiting: true,
                reason: requiresSwitchConfirm
                    ? (lastApplyFailed ? 'lock_apply_failed' : 'switch_machine_lock_pending')
                    : (lastApplyFailed ? 'lock_apply_failed' : 'extend_lock_expired_pending'),
                obscurePaper: true,
                confirmedLockUntil: null,
                endpointId: win.endpointId,
                ...(oldPending ? { oldEndpointReleasePending: true } : {}),
            };
        }
        return {
            waiting: false,
            reason: 'none',
            obscurePaper: false,
            confirmedLockUntil: null,
            endpointId: win.endpointId,
            ...(oldPending ? { oldEndpointReleasePending: true } : {}),
        };
    }
    const resolved = resolveNetworkWaitState({
        networkLockActive: true,
        confirmedLockUntil: win.confirmedLockUntil,
        effectiveDeadline,
        now,
        lastApplyFailed,
        endpointId: win.endpointId,
        oldEndpointReleasePending: oldPending,
    });
    if (resolved.waiting && requiresSwitchConfirm && !lastApplyFailed) {
        return {
            ...resolved,
            reason: 'switch_machine_lock_pending',
        };
    }
    return resolved;
}
