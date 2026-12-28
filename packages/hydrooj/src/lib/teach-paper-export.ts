import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import {
    isRecord,
    activePaperPids, type SetPaperPoints, paperProblemMaximum, roundPaperPoints,
    drawnPaperRange,
    drawSetPaperPids,
    effectiveProblemKind,
    formatSetDrawShortages,
    groupByPta,
    hasTeachPaperScores,
    isBasicObjectiveKind,
    isTeachGroupedByKind,
    letterLabel,
    PTA_KIND_ORDER,
    ptaKindName,
    ptaLabel,
    readExamPaperQuotas,
    SetDrawShortageError,
    type ProblemKind,
    type TeachType,
    type SetDraw,
    validateStructuredCodeTemplate,
} from '@hydrooj/common';
import { Logger } from '@hydrooj/utils';
import { type LocalizedErrorText, localizedErrorText, ValidationError } from '../error';
import type { User } from '../interface';
import problem, { type ProblemDoc } from '../model/problem';
import { loadPaperProblemFacts } from './set-paper-facts';
import { storedSetConfigOrNull } from './set-publication';
import { clientProblemConfig, parsePracticeConfigObject, parseProblemConfigObject } from './problem-config';
import { hasAbsolutePaperLink, paperFileOrigins, paperStatementFiles, publicStatement, type TeachPaperScope } from './teach-paper-statement';

const logger = new Logger('teach-paper-export');
const SECTION_ORDINALS = ['一', '二', '三', '四', '五', '六', '七', '八'] as const;

export type TeachObjectivePreview =
    | { kind: 'single'; options: string[]; answerIndex: number }
    | { kind: 'multi'; options: string[]; answerIndexes: number[] }
    | { kind: 'true_false'; answer: boolean }
    | { kind: 'blank'; answer: string };

interface PaperContainer {
    docId?: unknown;
    title?: unknown;
    rule?: unknown;
    pids?: unknown;
    score?: unknown;
    setPoints?: SetPaperPoints;
    examPaperQuotas?: unknown;
    setConfig?: unknown;
    dag?: unknown;
}

export interface TeachPaperExportItem {
    label: string;
    pid: number;
    title: string;
    score: number | null;
    kind: ProblemKind;
    statement: string;
    options: string[] | null;
    answer: string | null;
    reference?: { status: 'denied' | 'missing' } | { status: 'available'; snippets: string[] };
}

export interface TeachPaperExportSection {
    kind: ProblemKind | null;
    heading: string;
    drawNote: string | null;
    items: TeachPaperExportItem[];
}

export interface TeachPaperExport {
    title: string;
    type: TeachType;
    answers: boolean;
    grouped: boolean;
    sections: TeachPaperExportSection[];
    sampleId?: string;
}

interface PaperExportOptions {
    pathDomain?: boolean;
    scope?: 'sample' | 'pool';
    sampleSeed?: number;
    sampleId?: string;
    referenceActor?: User;
}

interface PreparedProblem {
    docId: number;
    title: string;
    kind: ProblemKind;
    score: number | null;
    statement: string;
    options: string[] | null;
    answer: string | null;
}

function invalid(field: string, text: LocalizedErrorText): never {
    throw new ValidationError(field, null, text);
}

function positiveInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readOptions(value: unknown): string[] {
    if (!Array.isArray(value) || value.some((option) => typeof option !== 'string')) invalid('config', localizedErrorText`题目选项无效。`);
    return [...value];
}

export function objectiveOf(kind: ProblemKind, config: unknown): TeachObjectivePreview | null {
    if (!isBasicObjectiveKind(kind)) return null;
    const parsed: unknown = parseProblemConfigObject({ config });
    if (!isRecord(parsed) || !isRecord(parsed.main)) return null;
    const main = parsed.main;
    if (kind === 'single') {
        const options = readOptions(main.options);
        if (typeof main.answerIndex !== 'number' || !Number.isSafeInteger(main.answerIndex) || main.answerIndex < 0 || main.answerIndex >= options.length) {
            invalid('config', localizedErrorText`单选题答案无效。`);
        }
        return { kind: 'single', options, answerIndex: main.answerIndex };
    }
    if (kind === 'multi') {
        const options = readOptions(main.options);
        if (
            !Array.isArray(main.answerIndexes)
            || !main.answerIndexes.length
            || main.answerIndexes.some((index) => typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= options.length)
        ) invalid('config', localizedErrorText`多选题答案无效。`);
        return { kind: 'multi', options, answerIndexes: [...main.answerIndexes] };
    }
    if (kind === 'true_false') {
        if (typeof main.answer !== 'boolean') invalid('config', localizedErrorText`判断题答案无效。`);
        return { kind: 'true_false', answer: main.answer };
    }
    if (typeof main.answer !== 'string') invalid('config', localizedErrorText`填空题答案无效。`);
    return { kind: 'blank', answer: main.answer };
}

export function readContent(doc: { content?: unknown }): string {
    if (doc.content === undefined || doc.content === null) return '';
    if (typeof doc.content !== 'string') throw new TypeError('teach bank content is invalid');
    return doc.content;
}

function readTitle(raw: unknown): string {
    if (typeof raw !== 'string') invalid('title', localizedErrorText`题目集标题无效。`);
    return raw;
}

function readRule(type: TeachType, doc: PaperContainer): string {
    if (type === 'practice') return 'problem_set';
    if (typeof doc.rule !== 'string' || !doc.rule) invalid('rule', localizedErrorText`题目集的赛制无效。`);
    return doc.rule;
}

function readPids(raw: unknown): number[] {
    if (raw == null) return [];
    if (!Array.isArray(raw) || raw.some((pid) => !positiveInt(pid))) invalid('pids', localizedErrorText`题目列表无效。`);
    return raw.slice();
}

function practicePids(doc: PaperContainer): number[] {
    const dag = doc.dag;
    if (!Array.isArray(dag)) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
    const pids: number[] = [];
    for (const node of dag) {
        if (!isRecord(node) || !Array.isArray(node.pids)) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
        for (const pid of node.pids) {
            if (!positiveInt(pid)) invalid('dag', localizedErrorText`练习的阶段数据无效。`);
            pids.push(pid);
        }
    }
    return pids;
}

export function containerPids(type: TeachType, doc: PaperContainer): number[] {
    if (type === 'practice') return practicePids(doc);
    return readPids(doc.pids);
}

function quotasFor(type: TeachType, raw: unknown): Partial<Record<ProblemKind, number>> | null {
    if (type !== 'exam') return null;
    try {
        return readExamPaperQuotas(raw);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'exam_paper_quotas_invalid') invalid('examPaperQuotas', localizedErrorText`抽题设置无效。`);
        throw error;
    }
}

function containerKey(doc: PaperContainer): string {
    if (!(doc.docId instanceof ObjectId)) invalid('id', localizedErrorText`题目集编号无效。`);
    return doc.docId.toHexString();
}

function formatPoints(value: number): string {
    if (!Number.isFinite(value)) invalid('score', localizedErrorText`题目分值无效。`);
    return String(roundPaperPoints(value));
}

function sectionHeading(index: number, kind: ProblemKind, scores: readonly (number | null)[]): string {
    const ordinal = SECTION_ORDINALS[index];
    if (!ordinal) invalid('sections', localizedErrorText`试卷分组无效。`);
    const name = ptaKindName(kind);
    if (scores.every((score) => score === null)) return `${ordinal}、${name}`;
    const first = scores[0];
    const uniform = typeof first === 'number' && scores.every((score) => score === first);
    if (uniform) {
        return `${ordinal}、${name}（每题 ${formatPoints(first)} 分，共 ${formatPoints(first * scores.length)} 分）`;
    }
    let total = 0;
    for (const score of scores) {
        if (typeof score === 'number') total += score;
    }
    return `${ordinal}、${name}（共 ${formatPoints(total)} 分）`;
}

function kindOf(doc: { problemKind?: unknown }, docId: number): ProblemKind {
    try {
        return effectiveProblemKind(doc);
    } catch (error) {
        if (error instanceof TypeError) {
            logger.error('teach paper export kind rejected docId=%d', docId);
            invalid('problemKind', localizedErrorText`题目的题型无效。`);
        }
        throw error;
    }
}

function statementOf(docId: number, doc: ProblemDoc, kind: ProblemKind, scope: TeachPaperScope): string {
    let content: string;
    try {
        content = readContent(doc);
    } catch (error) {
        if (error instanceof TypeError) invalid('content', localizedErrorText`题目题面无效。`);
        throw error;
    }
    const structured = kind === 'function' || kind === 'program_fill';
    const config = structured ? clientProblemConfig(parseProblemConfigObject(doc)) : {};
    return publicStatement(docId, content, config, scope, false).statement;
}

function objectiveAnswer(objective: TeachObjectivePreview): string {
    if (objective.kind === 'true_false') return objective.answer ? '对' : '错';
    if (objective.kind === 'blank') return objective.answer;
    if (objective.kind === 'single') return letterLabel(objective.answerIndex);
    const indexes = [...new Set(objective.answerIndexes)].sort((left, right) => left - right);
    return indexes.map((index) => letterLabel(index)).join(', ');
}

function objectiveFields(kind: ProblemKind, config: unknown, answers: boolean): { options: string[] | null; answer: string | null } {
    const objective = objectiveOf(kind, config);
    if (isBasicObjectiveKind(kind) && !objective) invalid('config', localizedErrorText`题目答案无效。`);
    const options = objective && (objective.kind === 'single' || objective.kind === 'multi') ? [...objective.options] : null;
    const answer = answers && objective ? objectiveAnswer(objective) : null;
    return { options, answer };
}

function missingProblem(domainId: string, containerId: string, docId: number, score: number | null): PreparedProblem {
    logger.error('teach paper export problem missing domain=%s id=%s docId=%d', domainId, containerId, docId);
    return {
        docId,
        title: '（题目已删除）',
        kind: 'programming',
        score,
        statement: '',
        options: null,
        answer: null,
    };
}

function prepareProblem(
    domainId: string,
    scope: TeachPaperScope,
    docId: number,
    doc: ProblemDoc | null,
    score: number | null,
    answers: boolean,
): PreparedProblem {
    if (!doc || doc.docId !== docId) return missingProblem(domainId, scope.id, docId, score);
    if (typeof doc.title !== 'string') invalid('title', localizedErrorText`题目数据无效。`);
    const kind = kindOf(doc, docId);
    const objective = objectiveFields(kind, doc.config, answers);
    const problemScope = { ...scope, domainId, displayPid: doc.pid, attachments: doc.additional_file };
    return {
        docId,
        title: doc.title,
        kind,
        score,
        statement: statementOf(docId, doc, kind, problemScope),
        options: objective.options?.map(paperStatementFiles(problemScope, docId)) ?? null,
        answer: objective.answer,
    };
}

function toItem(item: PreparedProblem, label: string): TeachPaperExportItem {
    return {
        label,
        pid: item.docId,
        title: item.title,
        score: item.score,
        kind: item.kind,
        statement: item.statement,
        options: item.options,
        answer: item.answer,
    };
}

function groupedSections(items: readonly PreparedProblem[]): TeachPaperExportSection[] {
    const groups = groupByPta(items.map((item) => ({ ...item, pid: item.docId })));
    return groups.map((group, index) => ({
        kind: group.kind,
        heading: sectionHeading(index, group.kind, group.items.map((item) => item.score)),
        drawNote: null,
        items: group.items.map((item, indexInKind) => toItem(item, ptaLabel(group.kind, indexInKind))),
    }));
}

/** A candidate list can be longer than the paper, and legacy pools can have unequal weights. */
function poolNote(kind: ProblemKind, items: readonly PreparedProblem[], count: number) {
    const note = `候选 ${items.length} 道，每人抽 ${count} 道`;
    if (items.length < count) return `${note}，还缺 ${count - items.length} 道题`;
    const weights = items.flatMap((item) => item.score === null ? [] : [{ kind, points: item.score }]);
    if (weights.length !== items.length) return note;
    const range = drawnPaperRange(weights, { [kind]: count });
    if (range === null) invalid('score', localizedErrorText`题池分值无效。`);
    const points = range.min === range.max ? formatPoints(range.max) : `${formatPoints(range.min)}–${formatPoints(range.max)}`;
    return `${note}，卷面共 ${points} 分`;
}

function fullPoolSections(
    items: readonly PreparedProblem[],
    draw: SetDraw,
    appendedFixedPids: ReadonlySet<number> = new Set(),
): TeachPaperExportSection[] {
    const sections: TeachPaperExportSection[] = [];
    const assigned = new Set(draw.pools?.flatMap((pool) => pool.pids));
    const byPid = new Map(items.map((item) => [item.docId, item]));
    const groups = new Map(groupByPta(items.map((item) => ({ ...item, pid: item.docId }))).map((group) => [group.kind, group.items]));
    // A draft can still have an empty named pool or a quota with no remaining candidates.
    const kinds = PTA_KIND_ORDER.filter((kind) => groups.has(kind) || draw.quotas?.[kind] || draw.pools?.some((pool) => pool.kind === kind));
    for (const [index, kind] of kinds.entries()) {
        const candidates = groups.get(kind) ?? [];
        let offset = 0;
        const label = (item: PreparedProblem) => toItem(item, ptaLabel(kind, offset++));
        const heading = `${SECTION_ORDINALS[index]}、${ptaKindName(kind)}`;
        if (!draw.pools) {
            const fixedAppended = appendedFixedPids.size > 0
                ? candidates.filter((item) => appendedFixedPids.has(item.docId))
                : [];
            const quotaCandidates = appendedFixedPids.size > 0
                ? candidates.filter((item) => !appendedFixedPids.has(item.docId))
                : candidates;
            const quota = draw.quotas?.[kind] ?? 0;
            if (quota > 0 || quotaCandidates.length > 0 || fixedAppended.length === 0) {
                sections.push({
                    kind,
                    heading: fixedAppended.length > 0 ? `${heading} · 随机抽题` : heading,
                    drawNote: poolNote(kind, quotaCandidates, quota),
                    items: quotaCandidates.map(label),
                });
            }
            if (fixedAppended.length > 0) {
                const total = fixedAppended.reduce((sum, item) => sum + (item.score ?? 0), 0);
                const score = fixedAppended.every((item) => item.score !== null) ? `，卷面共 ${formatPoints(total)} 分` : '';
                sections.push({
                    kind,
                    heading: `${heading} · 固定题`,
                    drawNote: `每人必答 ${fixedAppended.length} 道${score}`,
                    items: fixedAppended.map(label),
                });
            }
            continue;
        }
        const fixed = candidates.filter((item) => !assigned.has(item.docId));
        if (fixed.length) {
            const total = fixed.reduce((sum, item) => sum + (item.score ?? 0), 0);
            const score = fixed.every((item) => item.score !== null) ? `，卷面共 ${formatPoints(total)} 分` : '';
            sections.push({
                kind,
                heading: `${heading} · 固定题`,
                drawNote: `每人必答 ${fixed.length} 道${score}`,
                items: fixed.map(label),
            });
        }
        for (const pool of draw.pools.filter((entry) => entry.kind === kind)) {
            const members = pool.pids.flatMap((pid) => {
                const item = byPid.get(pid);
                if (item && item.kind !== kind) invalid('draw', localizedErrorText`随机池内题型不一致。`);
                return item ? [item] : [];
            });
            sections.push({
                kind,
                heading: `${heading} · ${pool.name}`,
                drawNote: poolNote(kind, members, pool.count),
                items: members.map(label),
            });
        }
    }
    return sections;
}

/** A seed belongs only to the teacher's preview. It is never an input to student issuance. */
function sampleRandom(seed: number | string): (maximum: number) => number {
    let counter = 0;
    return (maximum) => {
        const value = createHash('sha256').update(`${seed}/${counter++}`).digest().readUInt32BE();
        return Math.floor((value / 0x100000000) * maximum);
    };
}

function sampleItems(
    items: readonly PreparedProblem[],
    draw: SetDraw,
    seed: number | string,
    appendedFixedPids: ReadonlySet<number> = new Set(),
): PreparedProblem[] {
    const byPid = new Map(items.map((item) => [item.docId, item]));
    const kinds = new Map(items.map((item) => [item.docId, item.kind]));
    const stripAppended = !draw.pools && appendedFixedPids.size > 0;
    const drawPoolPids = stripAppended
        ? items.filter((item) => !appendedFixedPids.has(item.docId)).map((item) => item.docId)
        : items.map((item) => item.docId);
    try {
        const drawnPids = drawSetPaperPids(draw, drawPoolPids, kinds, sampleRandom(seed));
        const finalPids = stripAppended
            ? [...drawnPids, ...items.filter((item) => appendedFixedPids.has(item.docId) && !drawnPids.includes(item.docId)).map((item) => item.docId)]
            : drawnPids;
        return finalPids.map((pid) => {
            const item = byPid.get(pid);
            if (!item) invalid('draw', localizedErrorText`样卷取到的题目不在题池中。`);
            return item;
        });
    } catch (error) {
        if (error instanceof SetDrawShortageError) invalid('draw', localizedErrorText`${formatSetDrawShortages(error.shortages)}`);
        throw error;
    }
}

async function referenceFor(domainId: string, item: TeachPaperExportItem, actor: User): Promise<TeachPaperExportItem['reference']> {
    if (item.kind !== 'programming' && item.kind !== 'function' && item.kind !== 'program_fill') return undefined;
    const doc = await problem.getSelfCheckAuthorized(
        domainId, item.pid, actor, ['docId', 'problemKind', 'reference', 'config', 'referenceSolution'], true,
    );
    if (!doc) return { status: 'denied' };
    if (doc.docId !== item.pid || kindOf(doc, item.pid) !== item.kind) invalid('pid', localizedErrorText`题目已变更，请重新导出。`);
    if (doc.reference) return { status: 'missing' };
    const config = parsePracticeConfigObject(doc);
    if (!config) invalid('config', localizedErrorText`题目的评测配置无效。`);
    // teach-bank also imports this module. Only a permitted reference read needs the self-check models.
    const { extractStructuredTemplateSolution, inspectProblemSelfCheckSupport } =
        require('./problem-self-check') as typeof import('./problem-self-check');
    if (item.kind === 'programming') {
        const support = inspectProblemSelfCheckSupport(doc, config);
        if (!support.supported || support.solutionSource !== 'reference_solution' || !doc.referenceSolution) return { status: 'missing' };
        const { code, lang } = doc.referenceSolution;
        if (typeof code !== 'string' || !code.trim() || typeof lang !== 'string' || !lang.trim()) {
            invalid('referenceSolution', localizedErrorText`题目标程数据无效。`);
        }
        return { status: 'available', snippets: [code] };
    }
    if (!config.template) return { status: 'missing' };
    validateStructuredCodeTemplate(config.template, item.kind);
    const solution = extractStructuredTemplateSolution(config);
    if (!solution?.regions.length) invalid('config', localizedErrorText`题目的作答区配置无效。`);
    return { status: 'available', snippets: solution.regions.map((region) => region.code) };
}

function ungroupedSection(type: TeachType, items: readonly PreparedProblem[]): TeachPaperExportSection {
    return {
        kind: null,
        heading: '',
        drawNote: null,
        items: items.map((item, index) => toItem(item, type === 'practice' ? String(index + 1) : letterLabel(index))),
    };
}

async function loadProblems(domainId: string, pids: readonly number[]): Promise<Map<number, ProblemDoc | null>> {
    const unique = [...new Set(pids)];
    // getList rewrites config into the student view and drops objective answers.
    const pairs = await Promise.all(unique.map(async (docId) => {
        const doc = await problem.get(domainId, docId, problem.PROJECTION_PUBLIC, true);
        return [docId, doc] as const;
    }));
    return new Map(pairs);
}

export async function buildTeachPaperExport(
    domainId: string, type: TeachType, doc: PaperContainer, answers: boolean, options: PaperExportOptions = {},
): Promise<TeachPaperExport> {
    const title = readTitle(doc.title);
    const rule = readRule(type, doc);
    const pids = activePaperPids(containerPids(type, doc), doc.setPoints);
    const config = type === 'practice' ? null : storedSetConfigOrNull(doc);
    const scored = hasTeachPaperScores(rule, config?.settings.codePolicy);
    const quotas = config ? null : quotasFor(type, doc.examPaperQuotas);
    const draw: SetDraw = config?.settings.draw ?? {
        enabled: !!quotas, quotas, redrawEachRound: true, allowRepeatAcrossRounds: true,
    };
    const full = draw.enabled && options.scope === 'pool';
    const grouped = config !== null || isTeachGroupedByKind(type);
    const loaded = await loadProblems(domainId, pids);
    // Legacy weights scale the judge maximum, including in fixed papers and complete pools.
    const facts = scored && !doc.setPoints
        ? await loadPaperProblemFacts(problem, domainId, pids.filter((pid) => loaded.get(pid))) : null;
    const containerId = containerKey(doc);
    const origins = [...loaded.values()].some((item) => hasAbsolutePaperLink([item?.content, item?.config]))
        ? await paperFileOrigins(domainId) : undefined;
    const prepared = pids.map((docId) => prepareProblem(
        domainId,
        { type, id: containerId, pathDomain: options.pathDomain ? domainId : undefined, origins },
        docId,
        loaded.get(docId) ?? null,
        scored && (doc.setPoints || facts?.has(docId)) ? paperProblemMaximum(doc, docId, facts?.get(docId)?.rawMax ?? 0) : null,
        answers,
    ));
    let appendedFixedPids = new Set<number>();
    const appendCount = isRecord(doc) && typeof doc.midExamAppendCount === 'number' && Number.isSafeInteger(doc.midExamAppendCount)
        ? doc.midExamAppendCount : 0;
    if (draw.enabled && !draw.pools && appendCount > 0 && doc.docId instanceof ObjectId) {
        const setRound = require('../model/set-round') as typeof import('../model/set-round');
        const batches = (await setRound.listMidExamAppendBatches(domainId, doc.docId, { midExamAppendCount: appendCount }))
            .filter((batch) => setRound.isMidExamBatchCommittedToContest(batch, { pids }));
        appendedFixedPids = new Set(setRound.appendedFixedPidsFromBatches(batches, pids));
    }
    const sample = draw.enabled && !full;
    // Legacy print links have no seed. Both of those links select the same preview for this set.
    const items = sample ? sampleItems(prepared, draw, options.sampleSeed ?? containerId, appendedFixedPids) : prepared;
    const sections = full ? fullPoolSections(prepared, draw, appendedFixedPids) : grouped ? groupedSections(items) : [ungroupedSection(type, items)];
    // Keep the fingerprint independent of the requested answers and of any private code.
    const sampleId = sample ? createHash('sha256').update(JSON.stringify([
        title, draw, prepared.map((item) => [item.docId, item.kind, item.title, item.score, item.statement, item.options]),
        items.map((item) => item.docId),
    ])).digest('hex') : undefined;
    if (options.sampleId && options.sampleId !== sampleId) invalid('sampleId', localizedErrorText`组卷内容已变化，请重新抽取样卷。`);
    if (answers && options.referenceActor) {
        // Stable ACL reads refresh per-actor state. Keep them sequential.
        const refs = new Map<number, TeachPaperExportItem['reference']>();
        for (const section of sections) {
            for (const item of section.items) {
                if (!refs.has(item.pid)) refs.set(item.pid, await referenceFor(domainId, item, options.referenceActor));
                const reference = refs.get(item.pid);
                if (reference) item.reference = reference;
            }
        }
    }
    return { title, type, answers, grouped, sections, ...(sampleId ? { sampleId } : {}) };
}
