import type { ObjectId, Tdoc } from 'hydrooj';
import system from 'hydrooj/src/model/system';
import { buildContestNetworkSyncPayload, deleteExamFromVigilStrict, pushExamToVigilStrict } from '../../hydrooj/src/service/vigil-bridge';

function parseList(value: unknown): string[] {
    return String(value || '')
        .split(/[\s,;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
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
        ...buildContestNetworkSyncPayload(tdoc),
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
