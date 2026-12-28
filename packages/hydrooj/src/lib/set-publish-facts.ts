import {
    activePaperPids, assertSetDrawPools, drawnPaperRange, examPaperQuotasEqual, formatSetDrawShortages, isRecord, paperProblemMaximum,
    readStoredSetConfig, roundPaperPoints, setAudienceConfirmed, setDrawShortages,
    type ProblemKind, type SetConfig, type SetDrawShortage, type SetPublishFacts,
} from '@hydrooj/common';
import type { Tdoc } from '../interface';
import type { RoundDoc } from '../model/set-round';
import { localizedErrorText, ValidationError } from '../error';
import ProblemModel from '../model/problem';
import { loadPaperProblemFacts } from './set-paper-facts';

type IssuedPaper = Pick<RoundDoc, 'participantKey' | 'roundNo' | 'paperPids'>;

interface PublishedEdit {
    previous: Tdoc;
    known?: Awaited<ReturnType<typeof loadPaperProblemFacts>>;
    issued?: readonly IssuedPaper[];
    appendedFixedPids?: readonly number[];
}

function preservesPublishedQuotas(previous: Tdoc, config: SetConfig, active: number[]) {
    const { draw, retake } = config.settings;
    if (config.publication !== 'published' || !draw.quotas) return false;
    const before = readStoredSetConfig(previous);
    const old = before.settings.draw;
    if (before.publication !== 'published' || !examPaperQuotasEqual(old.quotas, draw.quotas)
        || old.redrawEachRound !== draw.redrawEachRound || old.allowRepeatAcrossRounds !== draw.allowRepeatAcrossRounds
        || before.settings.retake.extra !== retake.extra) return false;
    const previousPids = activePaperPids(previous.pids, previous.setPoints);
    return previousPids.length === active.length && previousPids.every((pid, index) => pid === active[index]);
}

/** A smaller new quota may still leave students who drew the old quota short. Report the worst deficit in each pool. */
function checkDrawCapacity(config: SetConfig, active: number[], kinds: Map<number, ProblemKind>, issued: readonly IssuedPaper[]) {
    const { settings } = config;
    if (!settings.draw.enabled) return;
    const shortages = new Map<string, SetDrawShortage>();
    for (const shortage of setDrawShortages(settings, active, kinds)) shortages.set(shortage.id, shortage);
    if (settings.draw.redrawEachRound && !settings.draw.allowRepeatAcrossRounds && settings.retake.extra > 0) {
        const histories = new Map<string, IssuedPaper[]>();
        for (const round of issued) {
            const history = histories.get(round.participantKey);
            if (history) history.push(round);
            else histories.set(round.participantKey, [round]);
        }
        for (const rounds of histories.values()) {
            for (const shortage of setDrawShortages(settings, active, kinds, rounds)) {
                if (shortage.missing > (shortages.get(shortage.id)?.missing ?? 0)) shortages.set(shortage.id, shortage);
            }
        }
    }
    if (shortages.size) {
        const message = formatSetDrawShortages([...shortages.values()]);
        throw new ValidationError('setConfig', null, localizedErrorText`${message}`);
    }
}

/** Publishing and editing a published set validate the paper that will actually be issued. */
export async function loadSetPublishFacts(doc: Tdoc, config: SetConfig = readStoredSetConfig(doc), edit?: PublishedEdit): Promise<SetPublishFacts> {
    if (!Array.isArray(doc.pids) || new Set(doc.pids).size !== doc.pids.length
        || doc.pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)) throw new ValidationError('pids');
    const pids = activePaperPids(doc.pids, doc.setPoints);
    const { draw } = config.settings;
    const facts = edit?.known ?? await loadPaperProblemFacts(ProblemModel, doc.domainId, draw.pools ? doc.pids : pids);
    if (draw.pools) {
        const fullKinds = new Map(doc.pids.map((pid) => [pid, facts.get(pid)!.kind]));
        const fullScores = Object.fromEntries(doc.pids.map((pid) => [pid, paperProblemMaximum(doc, pid, facts.get(pid)!.rawMax)]));
        assertSetDrawPools(draw.pools, doc.pids, fullKinds, fullScores);
    }
    const problems = pids.map((pid) => {
        const fact = facts.get(pid);
        if (!fact) throw new ValidationError('pids');
        return fact;
    });
    const poolKinds = new Map<number, ProblemKind>(pids.map((pid, i) => [pid, problems[i].kind]));
    const score = Object.fromEntries(pids.map((pid, i) => [pid, paperProblemMaximum(doc, pid, problems[i].rawMax)]));
    let appendedActivePids: number[] = [];
    const appendCount = isRecord(doc) && typeof doc.midExamAppendCount === 'number' && Number.isSafeInteger(doc.midExamAppendCount)
        ? doc.midExamAppendCount : 0;
    if (edit?.appendedFixedPids) {
        const activeSet = new Set(pids);
        appendedActivePids = [...new Set(edit.appendedFixedPids.filter((pid) => activeSet.has(pid)))];
    } else if (appendCount > 0) {
        const { appendedFixedPidsFromBatches, listMidExamAppendBatches } = require('../model/set-round') as typeof import('../model/set-round');
        const batches = await listMidExamAppendBatches(doc.domainId, doc.docId, { midExamAppendCount: appendCount });
        appendedActivePids = appendedFixedPidsFromBatches(batches, pids);
    }
    const appendedSet = new Set(appendedActivePids);
    const hasQuotaAppended = Boolean(draw.enabled && draw.quotas && !draw.pools && appendedActivePids.length > 0);
    const capacityPids = hasQuotaAppended ? pids.filter((pid) => !appendedSet.has(pid)) : pids;
    const capacityKinds = hasQuotaAppended ? new Map(capacityPids.map((pid) => [pid, poolKinds.get(pid)!])) : poolKinds;
    const previousBaseActive = hasQuotaAppended
        ? activePaperPids(edit?.previous.pids ?? [], edit?.previous.setPoints).filter((pid) => !appendedSet.has(pid))
        : null;
    const unchangedPublishedQuotas = Boolean(edit && (
        preservesPublishedQuotas(edit.previous, config, pids)
        || (
            hasQuotaAppended
            && previousBaseActive !== null
            && previousBaseActive.length === capacityPids.length
            && previousBaseActive.every((pid, index) => pid === capacityPids[index])
            && preservesPublishedQuotas(
                { ...edit.previous, pids: previousBaseActive },
                config,
                capacityPids,
            )
        )
    ));
    if (!unchangedPublishedQuotas) checkDrawCapacity(config, capacityPids, capacityKinds, edit?.issued ?? []);
    let paperRange: ReturnType<typeof drawnPaperRange>;
    if (hasQuotaAppended) {
        const baseItems = capacityPids.map((pid) => ({ pid, kind: poolKinds.get(pid)!, points: score[pid] }));
        const baseRange = drawnPaperRange(baseItems, draw.quotas, undefined);
        const appendedPoints = roundPaperPoints(appendedActivePids.reduce((sum, pid) => sum + score[pid], 0));
        paperRange = baseRange
            ? { min: roundPaperPoints(baseRange.min + appendedPoints), max: roundPaperPoints(baseRange.max + appendedPoints) }
            : null;
    } else {
        paperRange = drawnPaperRange(problems.map((problem, i) => ({
            pid: pids[i], kind: problem.kind, points: score[pids[i]],
        })), draw.quotas, draw.pools);
    }
    const maximum = config.settings.codePolicy === 'acm' ? pids.length
        : paperRange && paperRange.min === paperRange.max ? paperRange.min : null;
    const participantScopeMode = doc.participantScopeMode === 'groups'
        || doc.participantScopeMode === 'schools'
        || doc.participantScopeMode === 'none'
        ? doc.participantScopeMode
        : undefined;
    const participantGroupIds = Array.isArray(doc.participantGroupIds)
        ? (doc.participantGroupIds as ReadonlyArray<unknown>)
            .map((groupId) => (typeof groupId === 'string' ? groupId.trim() : groupId != null ? String(groupId) : ''))
            .filter((groupId) => groupId.length > 0)
        : undefined;
    return {
        beginAt: doc.beginAt, endAt: doc.endAt, problemCount: pids.length,
        audienceConfirmed: setAudienceConfirmed(doc),
        ...(participantScopeMode !== undefined ? { participantScopeMode } : {}),
        ...(participantGroupIds !== undefined ? { participantGroupIds } : {}),
        problems, poolPids: capacityPids, poolKinds: capacityKinds, score, paperRange: config.settings.codePolicy === 'acm' ? undefined : paperRange,
        ...(unchangedPublishedQuotas ? { unchangedPublishedQuotas: true } : {}),
        ...(draw.pools ? { excludedPids: doc.pids.filter((pid) => doc.setPoints?.[pid]?.excluded) } : {}),
        paperMax: maximum === null ? null : roundPaperPoints(maximum),
    };
}
