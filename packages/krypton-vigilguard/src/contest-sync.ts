import type { ObjectId, Tdoc } from 'hydrooj';
import system from 'hydrooj/src/model/system';
import { deleteExamFromVigilStrict, pushExamToVigilStrict } from '../../hydrooj/src/service/vigil-bridge';

function parseList(value: unknown): string[] {
    return String(value || '')
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
}

function parsePorts(value: unknown): number[] {
    return parseList(value)
        .map((item) => Number(item))
        .filter((port) => Number.isInteger(port) && port > 0 && port <= 65535);
}

function networkFields(tdoc: Tdoc) {
    const defaultPolicy = system.get('vigil.networkLockFailurePolicy') || 'strict';
    return {
        networkLockdownMode: !!tdoc.networkLockdownMode,
        networkLockdownFailurePolicy: tdoc.networkLockdownFailurePolicy || (tdoc.networkLockdownMode ? defaultPolicy : 'off'),
        networkWhitelistHosts: [...parseList(system.get('vigil.networkLockDefaultHosts')), ...(tdoc.networkWhitelistHosts || [])],
        networkWhitelistIps: [...parseList(system.get('vigil.networkLockDefaultIps')), ...(tdoc.networkWhitelistIps || [])],
        networkWhitelistPorts: [...parsePorts(system.get('vigil.networkLockDefaultPorts')), ...(tdoc.networkWhitelistPorts || [])],
    };
}

export async function syncContestMirror(domainId: string, tid: ObjectId, tdoc: Tdoc): Promise<void> {
    if (!tdoc.vigilEnabled) return deleteExamFromVigilStrict(tid.toString());
    const globalWhitelist = parseList(system.get('vigil.processWhitelistGlobal'));
    const processWhitelist = [...new Set([...globalWhitelist, ...(tdoc.vigilProcessWhitelist || [])])];
    await pushExamToVigilStrict({
        ojContestId: tid.toString(),
        ojDomainId: domainId,
        title: tdoc.title,
        rule: tdoc.rule || '',
        beginAt: tdoc.beginAt.toISOString(),
        endAt: tdoc.endAt.toISOString(),
        entryMode: tdoc.entryMode || 'open',
        approvalMode: tdoc.approvalMode || 'strict',
        lockdownMode: !!tdoc.lockdownMode,
        ...networkFields(tdoc),
        pauseOnDisconnect: !!tdoc.pauseOnDisconnect,
        screenshotIntervalMs: tdoc.screenshotIntervalMs || 60000,
        exclusive: !!tdoc.exclusive,
        clientLoginBlockBeforeMinutes: tdoc.clientLoginBlockBeforeMinutes ?? 60,
        clientLoginBlockAfterMinutes: tdoc.clientLoginBlockAfterMinutes ?? 30,
        liveEnabled: tdoc.liveEnabled !== false,
        recordEnabled: !!tdoc.recordEnabled,
        cameraEnabled: tdoc.cameraEnabled !== false,
        screenshotJitterMs: tdoc.screenshotJitterMs ?? 30000,
        processWhitelist,
    });
}
