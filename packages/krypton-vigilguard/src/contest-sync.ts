import type { ObjectId, Tdoc } from 'hydrooj';
import { buildContestMediaSyncPayload } from '@hydrooj/common';
import system from 'hydrooj/src/model/system';
import { buildContestNetworkSyncPayload, deleteExamFromVigilStrict, pushExamToVigilStrict } from 'hydrooj/src/service/vigil-bridge';

export async function syncContestMirror(domainId: string, tid: ObjectId, tdoc: Tdoc): Promise<void> {
    if (!tdoc.vigilEnabled) return deleteExamFromVigilStrict(tid.toString());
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
        screenshotIntervalMs: tdoc.screenshotIntervalMs || 60000,
        exclusive: false,
        clientLoginBlockBeforeMinutes: tdoc.clientLoginBlockBeforeMinutes ?? 60,
        clientLoginBlockAfterMinutes: tdoc.clientLoginBlockAfterMinutes ?? 30,
        ...buildContestMediaSyncPayload(tdoc, system.get('vigil.processWhitelistGlobal')),
    });
}
