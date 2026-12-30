import { INITIAL_SOURCE_TEMPLATES, type SourceTemplateDefinition } from '@hydrooj/common';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, before, describe, it } from 'node:test';
import {
    applyProblemTagBackfill,
    assertProblemTagBackfillReport,
    createProblemTagBackfillSnapshot,
    type ProblemTagBackfillApplyResult,
    type ProblemTagBackfillPlanEntry,
    type ProblemTagBackfillProblemSnapshot,
    type ProblemTagBackfillReport,
    type ProblemTagBackfillRuntimeAdapter,
    type ProblemTagBackfillVerificationItem,
    planProblemTagBackfill,
    ProblemTagBackfillError,
    refreshProblemTagBackfillOutcomeGroups,
    renderProblemTagBackfillMarkdown,
    verifyProblemTagBackfill,
} from '../src/lib/problem-tag-backfill';
import {
    knowledgeMindmapOptionsFromFacts,
    normalizeProblemTagBackfillMindmapFacts,
    previewProblemTagNormalizationFromFacts,
    problemTagBackfillMindmapFingerprint,
    type ProblemTagBackfillMindmapFact,
} from '../src/lib/problem-tag-backfill-facts';
import { sha256 } from '../src/lib/problem-batch-import';
import { ReadonlyProblemTagBackfillAdapter } from '../src/commands/adapters/problem-tag-backfill-readonly-adapter';

const rootId = '64b000000000000000000001';
const mapId = '64a000000000000000000001';
const mapTitle = '算法知识图谱';
const uniqueId = '64b000000000000000000002';
const ambiguousAId = '64b000000000000000000003';
const ambiguousBId = '64b000000000000000000004';
const brokenId = '64b000000000000000000005';
const secondLeafId = '64b000000000000000000006';
const missingParentId = '64b000000000000000000099';
const missingNodeId = '64b000000000000000000098';

const mindmapFacts = normalizeProblemTagBackfillMindmapFacts([
    { _id: rootId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: null, topic: '算法', tags: ['基础算法'], updatedAt: '2026-07-01T00:00:00.000Z' },
    { _id: uniqueId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: rootId, topic: '二分', tags: ['二分'], updatedAt: '2026-07-02T00:00:00.000Z' },
    { _id: secondLeafId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: rootId, topic: '动态规划', tags: ['动态规划'], updatedAt: '2026-07-02T01:00:00.000Z' },
    { _id: ambiguousAId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: rootId, topic: '图论甲', tags: ['共享标签'], updatedAt: '2026-07-03T00:00:00.000Z' },
    { _id: ambiguousBId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: rootId, topic: '图论乙', tags: ['共享标签'], updatedAt: '2026-07-04T00:00:00.000Z' },
    { _id: brokenId, mapId, mapTitle, mapRootNodeId: rootId, mapVisibility: 'public', parentId: missingParentId, topic: '坏路径', tags: ['坏路径'], updatedAt: '2026-07-05T00:00:00.000Z' },
]);

function snapshot(docId: number, patch: Record<string, unknown> = {}, structureRevision: number | null = 3): ProblemTagBackfillProblemSnapshot {
    const pdoc: Record<string, unknown> = {
        _id: `problem-${docId}`,
        domainId: 'system',
        docType: 10,
        docId,
        pid: `T${docId}`,
        title: `Problem ${docId}`,
        owner: 2,
        tag: ['二分'],
        hidden: false,
        config: { time: '1s', memory: '256m' },
        data: [{ name: '1.in' }, { name: '1.out' }],
        additional_file: [],
        content: `statement-${docId}`,
        html: false,
        ...patch,
    };
    if (structureRevision !== null) pdoc.structureRevision = structureRevision;
    return createProblemTagBackfillSnapshot(pdoc, 1);
}

class FixturePlanAdapter {
    constructor(
        readonly problems: ProblemTagBackfillProblemSnapshot[],
        readonly facts: ProblemTagBackfillMindmapFact[] = mindmapFacts,
        readonly sourceTemplatesByDomain: Record<string, readonly SourceTemplateDefinition[]> = { system: INITIAL_SOURCE_TEMPLATES },
    ) {}

    async loadPlanFacts() {
        return {
            problems: this.problems,
            mindmapOptions: knowledgeMindmapOptionsFromFacts(this.facts),
            mindmapFingerprint: problemTagBackfillMindmapFingerprint(this.facts),
            sourceTemplatesByDomain: this.sourceTemplatesByDomain,
        };
    }

    async preview(problem: ProblemTagBackfillProblemSnapshot, selectedNodeIds: string[]) {
        return previewProblemTagNormalizationFromFacts(
            problem,
            selectedNodeIds,
            this.facts,
            this.sourceTemplatesByDomain[problem.domainId],
        );
    }
}

type ApplyBehavior = (entry: ProblemTagBackfillPlanEntry, actor: number, planFingerprint: string) => Promise<ProblemTagBackfillApplyResult>;

class FixtureRuntimeAdapter extends FixturePlanAdapter implements ProblemTagBackfillRuntimeAdapter {
    prepared = 0;
    applyCalls: number[] = [];
    inspectCalls: number[] = [];

    constructor(
        problems: ProblemTagBackfillProblemSnapshot[],
        private readonly applyBehavior: ApplyBehavior,
        private readonly verifyBehavior?: (
            entry: ProblemTagBackfillPlanEntry,
            execution: Parameters<ProblemTagBackfillRuntimeAdapter['verifyEntry']>[1],
        ) => Promise<ProblemTagBackfillVerificationItem>,
    ) {
        super(problems);
    }

    async prepareActor() {
        this.prepared++;
    }

    async loadMindmapFingerprint() {
        return problemTagBackfillMindmapFingerprint(this.facts);
    }

    async inspectEntryStateFingerprint(entry: ProblemTagBackfillPlanEntry) {
        this.inspectCalls.push(entry.docId);
        return entry.snapshot.stateFingerprint;
    }

    async applyReady(entry: ProblemTagBackfillPlanEntry, actor: number, planFingerprint: string) {
        this.applyCalls.push(entry.docId);
        return this.applyBehavior(entry, actor, planFingerprint);
    }

    async verifyEntry(
        entry: ProblemTagBackfillPlanEntry,
        execution: Parameters<ProblemTagBackfillRuntimeAdapter['verifyEntry']>[1],
    ): Promise<ProblemTagBackfillVerificationItem> {
        if (this.verifyBehavior) return this.verifyBehavior(entry, execution);
        return {
            domainId: entry.domainId,
            docId: entry.docId,
            pid: entry.pid,
            ok: true,
            state: execution?.status || entry.decision,
            reason: 'fixture-verified',
            currentStateFingerprint: execution?.observedStateFingerprint || entry.snapshot.stateFingerprint,
        };
    }
}

async function readyReport(count = 2): Promise<ProblemTagBackfillReport> {
    const problems = [snapshot(101, { tag: ['PAT乙级', '二分'] }), snapshot(102, { tag: ['动态规划'] })].slice(0, count);
    return planProblemTagBackfill(new FixturePlanAdapter(problems), new Date('2026-07-18T00:00:00.000Z'));
}

async function rejectWithCode(work: Promise<unknown>, code: string) {
    try {
        await work;
    } catch (error) {
        expect(error).to.be.instanceOf(ProblemTagBackfillError);
        expect(error).to.have.property('code', code);
        return error as ProblemTagBackfillError;
    }
    expect.fail(`expected ${code}`);
}

async function rejectWithMessage(work: Promise<unknown>, message: string) {
    try {
        await work;
    } catch (error) {
        expect(error).to.have.property('message').that.includes(message);
        return error as Error;
    }
    expect.fail(`expected rejection containing ${message}`);
}

describe('P2.26 canonical programming tag backfill', () => {
    it('plans from real problem and mindmap fixtures with strict exact classification', async () => {
        const report = await planProblemTagBackfill(
            new FixturePlanAdapter([
                snapshot(1, { tag: ['PAT乙级', '二分'] }),
                snapshot(2, { tag: ['PAT乙级', '基础算法', '二分'], knowledgeNodeIds: [uniqueId] }),
                snapshot(3, {
                    tag: ['PAT乙级', '基础算法', '二分'],
                    authoringMode: 'managed',
                    managedAuthoring: { selectedMindmapNodeIds: [uniqueId] },
                }),
                snapshot(4, { tag: [] }),
                snapshot(5, { tag: ['PAT乙级'] }),
                snapshot(6, { tag: ['不存在'] }),
                snapshot(7, { tag: ['共享标签'] }),
                snapshot(8, { tag: '二分' }),
                snapshot(9, { tag: ['二分'], knowledgeNodeIds: [missingNodeId] }),
                snapshot(10, { tag: ['二分'] }, 0),
                snapshot(11, { tag: ['坏路径'] }),
                snapshot(12, { tag: ['二分'], authoringMode: 'legacy' }),
                snapshot(13, {
                    tag: ['PAT乙级', '基础算法', '二分'],
                    authoringMode: 'managed',
                    managedAuthoring: { selectedMindmapNodeIds: [uniqueId] },
                    knowledgeNodeIds: [uniqueId],
                }),
                snapshot(14, {
                    tag: ['PAT乙级', '基础算法', '二分'],
                    authoringMode: 'managed',
                    managedAuthoring: { selectedMindmapNodeIds: [uniqueId] },
                    knowledgeNodeIds: [ambiguousAId],
                }),
            ]),
            new Date('2026-07-18T00:00:00.000Z'),
        );
        const byPid = new Map(report.entries.map((entry) => [entry.pid, entry]));

        expect(byPid.get('T1')).to.deep.include({ decision: 'ready', reason: 'strict-unique-match' });
        expect(byPid.get('T1')?.nextTags).to.deep.equal(['PAT乙级', '基础算法', '二分']);
        expect(byPid.get('T1')?.selectedNodeIds).to.deep.equal([uniqueId]);
        expect(byPid.get('T2')).to.deep.include({ decision: 'already-canonical', reason: 'canonical-pair-validated' });
        expect(byPid.get('T3')).to.deep.include({ decision: 'already-canonical', reason: 'canonical-pair-validated' });
        expect(byPid.get('T4')?.reason).to.equal('empty-tags');
        expect(byPid.get('T5')?.reason).to.equal('source-tags-only');
        expect(byPid.get('T6')).to.deep.include({ decision: 'skipped', reason: 'unknown-tags' });
        expect(byPid.get('T6')?.unknownTags).to.deep.equal(['不存在']);
        expect(byPid.get('T7')).to.deep.include({ decision: 'skipped', reason: 'ambiguous-tags' });
        expect(byPid.get('T7')?.ambiguousTags[0].candidates).to.have.length(2);
        expect(byPid.get('T8')?.reason).to.equal('malformed-tags');
        expect(byPid.get('T9')?.reason).to.equal('invalid-canonical-mindmap');
        expect(byPid.get('T10')?.reason).to.equal('malformed-structure-revision');
        expect(byPid.get('T11')).to.deep.include({ decision: 'skipped', reason: 'invalid-mindmap-path' });
        expect(byPid.get('T11')?.detail).to.include('ancestor is missing');
        expect(byPid.get('T12')?.reason).to.equal('malformed-authoring-mode');
        expect(byPid.get('T13')).to.deep.include({ decision: 'already-canonical', reason: 'canonical-pair-validated' });
        expect(byPid.get('T14')).to.deep.include({
            decision: 'skipped',
            reason: 'canonical-fact-conflict',
            selectedNodeIds: [uniqueId],
        });
        expect(byPid.get('T14')?.detail).to.include('managedAuthoring.selectedMindmapNodeIds');
        expect(report.confirmationToken).to.equal(`APPLY:problem-tag-backfill:${report.fingerprint}`);
        expect(assertProblemTagBackfillReport(JSON.parse(JSON.stringify(report)))).to.deep.equal(JSON.parse(JSON.stringify(report)));
    });

    it('fingerprints archival state as a protected non-tag fact', () => {
        const active = snapshot(15);
        const archived = snapshot(15, { archivedAt: new Date('2026-07-18T02:00:00.000Z') });

        expect(active.nonTagFacts.archivedAtPresent).to.equal(false);
        expect(archived.nonTagFacts.archivedAtPresent).to.equal(true);
        expect(archived.nonTagFacts.archivedAtFingerprint).to.match(/^[a-f0-9]{64}$/);
        expect(archived.nonTagFingerprint).not.to.equal(active.nonTagFingerprint);
        expect(archived.stateFingerprint).not.to.equal(active.stateFingerprint);
    });

    it('rejects tampered plan facts and invalid execution rows before any write', async () => {
        const report = await readyReport(1);
        const tamperedPlan = structuredClone(report);
        tamperedPlan.entries[0].snapshot.nonTagFacts.owner = 99;
        expect(() => assertProblemTagBackfillReport(tamperedPlan)).to.throw(ProblemTagBackfillError);

        const tamperedExecution = structuredClone(report);
        tamperedExecution.execution = {
            planFingerprint: report.fingerprint,
            actor: 2,
            state: 'applied',
            startedAt: '2026-07-18T00:00:00.000Z',
            updatedAt: '2026-07-18T00:00:01.000Z',
            results: [
                {
                    domainId: 'system',
                    docId: 999,
                    pid: 'FORGED',
                    status: 'applied',
                    reason: 'forged',
                    observedStateFingerprint: 'a'.repeat(64),
                    at: '2026-07-18T00:00:01.000Z',
                },
            ],
        };
        expect(() => assertProblemTagBackfillReport(tamperedExecution)).to.throw(ProblemTagBackfillError);
    });

    it('requires the exact fingerprint, token, and actor before preparing the runtime adapter', async () => {
        const report = await readyReport(1);
        const adapter = new FixtureRuntimeAdapter([report.entries[0].snapshot], async () => {
            throw new Error('must not write');
        });
        await rejectWithCode(
            applyProblemTagBackfill({
                report,
                adapter,
                actor: 2,
                fingerprint: '0'.repeat(64),
                confirmationToken: report.confirmationToken,
                persistReport: async () => undefined,
            }),
            'PROBLEM_TAG_BACKFILL_CONFIRMATION_REQUIRED',
        );
        expect(adapter.prepared).to.equal(0);
        expect(adapter.applyCalls).to.deep.equal([]);
    });

    it('requires verify before resuming an interrupted applying report', async () => {
        const report = await readyReport(1);
        report.execution = {
            planFingerprint: report.fingerprint,
            actor: 2,
            state: 'applying',
            startedAt: '2026-07-18T00:00:00.000Z',
            updatedAt: '2026-07-18T00:00:01.000Z',
            results: [],
        };
        refreshProblemTagBackfillOutcomeGroups(report);
        const adapter = new FixtureRuntimeAdapter([report.entries[0].snapshot], async () => {
            throw new Error('must not write');
        });

        await rejectWithCode(
            applyProblemTagBackfill({
                report,
                adapter,
                actor: 2,
                fingerprint: report.fingerprint,
                confirmationToken: report.confirmationToken,
                persistReport: async () => undefined,
            }),
            'PROBLEM_TAG_BACKFILL_RECOVERY_VERIFY_REQUIRED',
        );
        expect(adapter.prepared).to.equal(0);
        expect(adapter.applyCalls).to.deep.equal([]);
    });

    it('persists every ready result, continues after a business stale result, and reruns as no-op', async () => {
        const report = await readyReport(2);
        const adapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async (entry) => ({
                status: entry.docId === 101 ? 'applied' : 'stale',
                reason: entry.docId === 101 ? 'canonical-tags-written' : 'problem-facts-drift',
                observedStateFingerprint: sha256(`state-${entry.docId}`),
            }),
        );
        const persisted: ProblemTagBackfillReport[] = [];
        const summary = await applyProblemTagBackfill({
            report,
            adapter,
            actor: 2,
            fingerprint: report.fingerprint,
            confirmationToken: report.confirmationToken,
            persistReport: async (next) => void persisted.push(structuredClone(next)),
        });

        expect(adapter.applyCalls).to.deep.equal([101, 102]);
        expect(summary.execution).to.deep.equal({ applied: 1, 'no-op': 0, stale: 1 });
        expect(report.execution?.state).to.equal('applied');
        expect(persisted).to.have.length(4);
        expect(persisted[1].execution?.results).to.have.length(1);
        expect(persisted[2].execution?.results).to.have.length(2);
        expect(() => assertProblemTagBackfillReport(report)).not.to.throw();
        expect(
            report.outcomeGroups
                .find((group) => group.state === 'stale' && group.reason === 'problem-facts-drift')
                ?.entries.map((entry) => entry.pid),
        ).to.deep.equal(['T102']);
        expect(renderProblemTagBackfillMarkdown(report)).to.include('## stale / problem-facts-drift (1)');

        report.verification = {
            verifiedAt: '2026-07-18T00:00:00.000Z',
            ok: false,
            items: [
                { domainId: '*', docId: 0, pid: 'MINDMAP', ok: false, state: 'mindmap', reason: 'old-result' },
                ...report.entries.map((entry) => ({
                    domainId: entry.domainId,
                    docId: entry.docId,
                    pid: entry.pid,
                    ok: false,
                    state: 'old',
                    reason: 'old-result',
                })),
            ],
        };
        const rerun = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async (entry) => ({ status: 'no-op', reason: 'already-applied-with-audit', observedStateFingerprint: sha256(`rerun-${entry.docId}`) }),
        );
        const rerunSummary = await applyProblemTagBackfill({
            report,
            adapter: rerun,
            actor: 2,
            fingerprint: report.fingerprint,
            confirmationToken: report.confirmationToken,
            persistReport: async () => undefined,
        });
        expect(rerunSummary.execution).to.deep.equal({ applied: 0, 'no-op': 2, stale: 0 });
        expect(report.verification).to.equal(undefined);
    });

    it('marks every remaining ready entry stale when the global mindmap fingerprint has drifted', async () => {
        const report = await readyReport(2);
        const adapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async () => {
                throw new Error('applyReady must not run after global mindmap drift');
            },
        );
        adapter.loadMindmapFingerprint = async () => 'f'.repeat(64);

        const summary = await applyProblemTagBackfill({
            report,
            adapter,
            actor: 2,
            fingerprint: report.fingerprint,
            confirmationToken: report.confirmationToken,
            persistReport: async () => undefined,
        });

        expect(adapter.applyCalls).to.deep.equal([]);
        expect(adapter.inspectCalls).to.deep.equal([101, 102]);
        expect(summary.execution).to.deep.equal({ applied: 0, 'no-op': 0, stale: 2 });
        expect(report.execution?.results.every((result) => result.reason === 'global-mindmap-drift')).to.equal(true);
    });

    it('aborts on an observer-style system failure and durably marks the partial report failed', async () => {
        const report = await readyReport(2);
        const adapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async (entry) => {
                if (entry.docId === 102) throw new Error('observer unavailable');
                return { status: 'applied', reason: 'canonical-tags-written', observedStateFingerprint: sha256('first-applied') };
            },
        );
        const persisted: ProblemTagBackfillReport[] = [];
        await rejectWithMessage(
            applyProblemTagBackfill({
                report,
                adapter,
                actor: 2,
                fingerprint: report.fingerprint,
                confirmationToken: report.confirmationToken,
                persistReport: async (next) => void persisted.push(structuredClone(next)),
            }),
            'observer unavailable',
        );

        expect(adapter.applyCalls).to.deep.equal([101, 102]);
        expect(report.execution).to.deep.include({ state: 'failed', lastError: 'Error: observer unavailable' });
        expect(report.execution?.results).to.have.length(1);
        expect(persisted.at(-1)?.execution?.state).to.equal('failed');

        const recovery = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async (entry) => ({
                status: entry.docId === 101 ? 'no-op' : 'applied',
                reason: entry.docId === 101 ? 'already-applied-with-audit' : 'canonical-tags-written',
                observedStateFingerprint: sha256(`recovered-${entry.docId}`),
            }),
        );
        await rejectWithCode(
            applyProblemTagBackfill({
                report,
                adapter: recovery,
                actor: 2,
                fingerprint: report.fingerprint,
                confirmationToken: report.confirmationToken,
                persistReport: async () => undefined,
            }),
            'PROBLEM_TAG_BACKFILL_RECOVERY_VERIFY_REQUIRED',
        );
        expect(recovery.prepared).to.equal(0);

        const verifyAdapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async () => {
                throw new Error('apply is not used by verify');
            },
        );
        await verifyProblemTagBackfill({
            report,
            adapter: verifyAdapter,
            persistReport: async () => undefined,
            now: new Date(Date.parse(report.execution!.updatedAt) + 1),
        });
        const recovered = await applyProblemTagBackfill({
            report,
            adapter: recovery,
            actor: 2,
            fingerprint: report.fingerprint,
            confirmationToken: report.confirmationToken,
            persistReport: async () => undefined,
        });
        expect(recovered.execution).to.deep.equal({ applied: 1, 'no-op': 1, stale: 0 });
    });

    it('records a failed verify when any non-tag fact is reported changed', async () => {
        const report = await readyReport(1);
        const applyAdapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async (entry) => ({
                status: 'applied',
                reason: 'canonical-tags-written',
                observedStateFingerprint: sha256(`applied-${entry.docId}`),
            }),
        );
        await applyProblemTagBackfill({
            report,
            adapter: applyAdapter,
            actor: 2,
            fingerprint: report.fingerprint,
            confirmationToken: report.confirmationToken,
            persistReport: async () => undefined,
        });
        const verifyAdapter = new FixtureRuntimeAdapter(
            report.entries.map((entry) => entry.snapshot),
            async () => {
                throw new Error('apply is not used by verify');
            },
            async (entry) => ({
                domainId: entry.domainId,
                docId: entry.docId,
                pid: entry.pid,
                ok: false,
                state: 'applied',
                reason: 'non-tag-fingerprint-drift',
                currentStateFingerprint: sha256('changed-content'),
            }),
        );
        let persisted = 0;
        await rejectWithCode(
            verifyProblemTagBackfill({
                report,
                adapter: verifyAdapter,
                persistReport: async () => void persisted++,
                now: new Date('2026-07-18T01:00:00.000Z'),
            }),
            'PROBLEM_TAG_BACKFILL_VERIFY_FAILED',
        );
        expect(persisted).to.equal(1);
        expect(report.verification).to.deep.include({ ok: false, verifiedAt: '2026-07-18T01:00:00.000Z' });
        expect(report.verification?.items.some((item) => item.reason === 'non-tag-fingerprint-drift')).to.equal(true);
    });

    it('keeps the production adapter on the narrow claimed CAS, observer, and per-problem audit path', () => {
        const adapterSource = fs.readFileSync(path.resolve(__dirname, '../src/commands/adapters/problem-tag-backfill-adapter.ts'), 'utf8');
        const applyStart = adapterSource.indexOf('async applyReady(');
        const verifyStart = adapterSource.indexOf('async verifyEntry(', applyStart);
        const applySource = adapterSource.slice(applyStart, verifyStart);
        expect(applyStart).to.be.greaterThan(-1);
        expect(verifyStart).to.be.greaterThan(applyStart);
        expect(applySource).to.include('ProblemModel.withAuthorizedWriteClaim(');
        expect(applySource).to.include("reason: 'problem-archived'");
        expect(applySource).to.include("reason: 'problem-archived-inside-claim'");
        expect(applySource.indexOf("reason: 'problem-archived'")).to.be.lessThan(applySource.indexOf('ProblemModel.withAuthorizedWriteClaim('));
        expect(applySource).to.include("{ requestId, capability: 'tag' }");
        expect(applySource).to.include('expectedStructureRevisionAbsent: true');
        expect(applySource).to.include('allowHistoricalStructureLock: true');
        expect(applySource).to.include("await parallelAllSettled('problem/edit'");
        expect(applySource).to.include('await this.ensureAudit(');
        expect(applySource.indexOf("await parallelAllSettled('problem/edit'")).to.be.lessThan(applySource.indexOf('await this.ensureAudit('));
        expect(applySource).not.to.include('ProblemModel.edit(');

        const readonlySource = fs.readFileSync(path.resolve(__dirname, '../src/commands/adapters/problem-tag-backfill-readonly-adapter.ts'), 'utf8');
        expect(readonlySource).to.include('.find({ active: { $in: [true, null] } }');
        expect(readonlySource).to.include("readPreference: 'primary'");
    });
});

describe('P2.26 tag backfill CLI protocol', () => {
    let tempRoot: string;
    let harnessPath: string;
    let reportPath: string;

    before(async () => {
        tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'problem-tag-backfill-'));
        harnessPath = path.join(tempRoot, 'command-harness.cjs');
        reportPath = path.join(tempRoot, 'report.json');
        await fsp.writeFile(
            harnessPath,
            `
const cacModule = require(${JSON.stringify(require.resolve('cac'))});
const cac = cacModule.default || cacModule;
const { register } = require(${JSON.stringify(require.resolve('../src/commands/problem-tag-backfill.ts'))});
const { createProblemTagBackfillSnapshot } = require(${JSON.stringify(require.resolve('../src/lib/problem-tag-backfill.ts'))});
const factsLib = require(${JSON.stringify(require.resolve('../src/lib/problem-tag-backfill-facts.ts'))});
const { INITIAL_SOURCE_TEMPLATES } = require(${JSON.stringify(require.resolve('@hydrooj/common'))});
const facts = factsLib.normalizeProblemTagBackfillMindmapFacts([
  { _id: ${JSON.stringify(rootId)}, mapId: ${JSON.stringify(mapId)}, mapTitle: ${JSON.stringify(mapTitle)}, mapRootNodeId: ${JSON.stringify(rootId)}, mapVisibility: 'public', parentId: null, topic: '算法', tags: ['基础算法'], updatedAt: '2026-07-01T00:00:00.000Z' },
  { _id: ${JSON.stringify(uniqueId)}, mapId: ${JSON.stringify(mapId)}, mapTitle: ${JSON.stringify(mapTitle)}, mapRootNodeId: ${JSON.stringify(rootId)}, mapVisibility: 'public', parentId: ${JSON.stringify(rootId)}, topic: '二分', tags: ['二分'], updatedAt: '2026-07-02T00:00:00.000Z' },
]);
const problem = createProblemTagBackfillSnapshot({
  _id: 'fixture', domainId: 'system', docType: 10, docId: 501, pid: 'T501', title: 'CLI fixture', owner: 2,
  tag: ['二分'], structureRevision: 2, hidden: false, config: {}, data: [], additional_file: [], content: 'statement', html: false,
}, 0);
const mindmapFingerprint = factsLib.problemTagBackfillMindmapFingerprint(facts);
const adapter = {
  async loadPlanFacts() { return { problems: [problem], mindmapOptions: factsLib.knowledgeMindmapOptionsFromFacts(facts), mindmapFingerprint, sourceTemplatesByDomain: { system: INITIAL_SOURCE_TEMPLATES } }; },
  async preview(snapshot, ids) { return factsLib.previewProblemTagNormalizationFromFacts(snapshot, ids, facts, INITIAL_SOURCE_TEMPLATES); },
  async prepareActor() {},
  async loadMindmapFingerprint() { return mindmapFingerprint; },
  async inspectEntryStateFingerprint(entry) { return entry.snapshot.stateFingerprint; },
  async applyReady() { return { status: 'applied', reason: 'canonical-tags-written', observedStateFingerprint: 'a'.repeat(64) }; },
  async verifyEntry(entry, execution) { return { domainId: entry.domainId, docId: entry.docId, pid: entry.pid, ok: true, state: execution ? execution.status : entry.decision, reason: 'verified', currentStateFingerprint: execution ? execution.observedStateFingerprint : entry.snapshot.stateFingerprint }; },
  async close() { process.stdout.write('runtime-close\\n'); },
};
const cli = cac();
register(cli, { loadRuntimeAdapter: async () => { process.stdout.write('runtime-load\\n'); return adapter; } });
cli.parse(process.argv, { run: false });
Promise.resolve(cli.runMatchedCommand()).catch((error) => {
  process.stderr.write(String(error && (error.stack || error.message) || error) + '\\n', () => process.exit(1));
});
`,
        );
    });

    after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

    it('keeps stdout as one JSON record and preserves exact plan/apply/verify arguments and exit codes', () => {
        const run = (stage: string, args: string[] = []) =>
            childProcess.spawnSync(process.execPath, ['-r', '@hydrooj/register', harnessPath, 'problem:tag-backfill', stage, reportPath, ...args], {
                cwd: path.resolve(__dirname, '../../..'),
                encoding: 'utf8',
                timeout: 5000,
            });

        const planned = run('plan');
        expect(planned.status, planned.stderr || planned.stdout).to.equal(0);
        const planOutput = JSON.parse(planned.stdout);
        expect(planOutput).to.deep.include({ ok: true, stage: 'plan', reportPath });
        expect(planned.stderr).to.include('runtime-load');
        expect(planned.stderr).to.include('runtime-close');
        expect(fs.existsSync(reportPath)).to.equal(true);
        expect(fs.existsSync(reportPath.replace(/\.json$/, '.md'))).to.equal(true);

        const refused = run('apply', ['--actor', '2', '--fingerprint', '0'.repeat(64), '--confirm', `APPLY:problem-tag-backfill:${'0'.repeat(64)}`]);
        expect(refused.status).not.to.equal(0);
        expect(refused.stdout).to.equal('');
        expect(JSON.parse(refused.stderr).error.code).to.equal('PROBLEM_TAG_BACKFILL_CONFIRMATION_REQUIRED');

        const persisted = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
        const applied = run('apply', ['--actor', '2', '--fingerprint', persisted.fingerprint, '--confirm', persisted.confirmationToken]);
        expect(applied.status, applied.stderr || applied.stdout).to.equal(0);
        expect(JSON.parse(applied.stdout)).to.deep.include({ ok: true, stage: 'apply', reportPath });

        const verified = run('verify');
        expect(verified.status, verified.stderr || verified.stdout).to.equal(0);
        const verifyOutput = JSON.parse(verified.stdout);
        expect(verifyOutput).to.deep.include({ ok: true, stage: 'verify', reportPath });
        expect(verifyOutput.summary.verificationOk).to.equal(true);
    });
});

describe('ARCH-002 ReadonlyProblemTagBackfillAdapter -> HydroProblemTagBackfillAdapter end-to-end', { concurrency: false }, () => {
    function sameId(left: unknown, right: unknown): boolean {
        if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
        return left === right;
    }

    function matchesFilter(doc: Record<string, any>, filter: Record<string, any> = {}): boolean {
        return Object.entries(filter).every(([key, cond]) => {
            const actual = doc[key];
            if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof ObjectId)) {
                if ('$in' in cond) return (cond.$in as unknown[]).some((item) => sameId(actual, item));
                if ('$exists' in cond) return cond.$exists ? actual !== undefined : actual === undefined;
            }
            return sameId(actual, cond);
        });
    }

    function makeInMemoryDb(collections: Record<string, Array<Record<string, any>>>) {
        const coll = (name: string) => {
            const rows = () => {
                if (!collections[name]) collections[name] = [];
                return collections[name];
            };
            return {
                find(filter: Record<string, any> = {}) {
                    let items = rows().filter((doc) => matchesFilter(doc, filter));
                    const cursor = {
                        sort() {
                            return cursor;
                        },
                        limit(n: number) {
                            items = items.slice(0, n);
                            return cursor;
                        },
                        toArray: async () => items.map((doc) => ({ ...doc })),
                    };
                    return cursor;
                },
                async findOne(filter: Record<string, any> = {}) {
                    const found = rows().find((doc) => matchesFilter(doc, filter));
                    return found ? { ...found } : null;
                },
                async countDocuments(filter: Record<string, any> = {}) {
                    return rows().filter((doc) => matchesFilter(doc, filter)).length;
                },
                async insertOne(doc: Record<string, any>) {
                    rows().push({ ...doc });
                    return { insertedId: doc._id };
                },
            };
        };
        return { collection: coll };
    }

    it('fails closed when domain source template catalog is missing without static fallback', async () => {
        const mapObjectId = new ObjectId(mapId);
        const rootObjectId = new ObjectId(rootId);
        const leafObjectId = new ObjectId(uniqueId);
        const now = new Date('2026-07-01T00:00:00.000Z');
        const memDb = makeInMemoryDb({
            'mindmap.maps': [
                {
                    _id: mapObjectId,
                    kind: 'public',
                    publicVisibility: 'public',
                    title: mapTitle,
                    rootNodeId: rootObjectId,
                    layoutDirection: 'RIGHT',
                    createdAt: now,
                    updatedAt: now,
                },
            ],
            'mindmap.nodes': [
                { _id: rootObjectId, mapId: mapObjectId, parentId: null, topic: '算法', tags: ['基础算法'], updatedAt: now },
                { _id: leafObjectId, mapId: mapObjectId, parentId: rootObjectId, topic: '二分', tags: ['二分'], updatedAt: now },
            ],
            document: [
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    docType: 10,
                    docId: 1,
                    pid: 'P1',
                    title: 'Legacy',
                    owner: 2,
                    tag: ['PAT乙级', '二分'],
                    hidden: false,
                    config: {},
                    data: [],
                    additional_file: [],
                    content: 'c',
                    html: false,
                },
            ],
            'problem.permits': [],
            'problem.source_templates': [],
        });
        const readonlyAdapter = new ReadonlyProblemTagBackfillAdapter(memDb as any);
        await rejectWithCode(planProblemTagBackfill(readonlyAdapter), 'PROBLEM_TAG_BACKFILL_SOURCE_TEMPLATES_MISSING');
    });

    it('rejects hidden maps and nodes detached from map.rootNodeId during readonly planning', async () => {
        const publicMapId = new ObjectId('64a000000000000000000021');
        const hiddenMapId = new ObjectId('64a000000000000000000022');
        const publicRootId = new ObjectId('64b000000000000000000021');
        const detachedRootId = new ObjectId('64b000000000000000000022');
        const detachedLeafId = new ObjectId('64b000000000000000000023');
        const hiddenRootId = new ObjectId('64b000000000000000000024');
        const hiddenLeafId = new ObjectId('64b000000000000000000025');
        const teacherMapId = new ObjectId('64a000000000000000000023');
        const teacherRootId = new ObjectId('64b000000000000000000026');
        const teacherLeafId = new ObjectId('64b000000000000000000027');
        const now = new Date('2026-07-01T00:00:00.000Z');
        const memDb = makeInMemoryDb({
            'mindmap.maps': [
                { _id: publicMapId, kind: 'public', publicVisibility: 'public', title: '公开图', rootNodeId: publicRootId, layoutDirection: 'RIGHT', createdAt: now, updatedAt: now },
                { _id: hiddenMapId, kind: 'public', publicVisibility: 'draft', title: '草稿图', rootNodeId: hiddenRootId, layoutDirection: 'RIGHT', createdAt: now, updatedAt: now },
                { _id: teacherMapId, kind: 'teacher', domainId: 'system', ownerUid: 2, title: '教师私人图', rootNodeId: teacherRootId, layoutDirection: 'RIGHT', createdAt: now, updatedAt: now },
            ],
            'mindmap.nodes': [
                { _id: publicRootId, mapId: publicMapId, parentId: null, topic: '根', tags: ['根'], updatedAt: now },
                { _id: detachedRootId, mapId: publicMapId, parentId: null, topic: '孤立根', tags: ['孤立根'], updatedAt: now },
                { _id: detachedLeafId, mapId: publicMapId, parentId: detachedRootId, topic: '孤立叶', tags: ['孤立叶'], updatedAt: now },
                { _id: hiddenRootId, mapId: hiddenMapId, parentId: null, topic: '隐藏根', tags: ['隐藏根'], updatedAt: now },
                { _id: hiddenLeafId, mapId: hiddenMapId, parentId: hiddenRootId, topic: '隐藏叶', tags: ['隐藏叶'], updatedAt: now },
                { _id: teacherRootId, mapId: teacherMapId, parentId: null, topic: '教师根', tags: [], updatedAt: now },
                { _id: teacherLeafId, mapId: teacherMapId, parentId: teacherRootId, topic: '教师叶', tags: ['教师标签'], updatedAt: now },
            ],
            document: [
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    docType: 10,
                    docId: 11,
                    pid: 'P11',
                    title: 'Detached',
                    owner: 2,
                    tag: ['孤立叶'],
                    hidden: false,
                    config: {},
                    data: [],
                    additional_file: [],
                    content: 'c',
                    html: false,
                },
                {
                    _id: new ObjectId(),
                    domainId: 'system',
                    docType: 10,
                    docId: 12,
                    pid: 'P12',
                    title: 'DraftMap',
                    owner: 2,
                    tag: ['隐藏叶'],
                    knowledgeNodeIds: [hiddenLeafId],
                    hidden: false,
                    config: {},
                    data: [],
                    additional_file: [],
                    content: 'c',
                    html: false,
                },
            ],
            'problem.permits': [],
            'problem.source_templates': [
                {
                    _id: 'system',
                    revision: 1,
                    templates: INITIAL_SOURCE_TEMPLATES.map((t) => ({ ...t, revision: 1 })),
                    updatedAt: now,
                },
            ],
        });
        const readonlyAdapter = new ReadonlyProblemTagBackfillAdapter(memDb as any);
        const report = await planProblemTagBackfill(readonlyAdapter, now);
        const byPid = new Map(report.entries.map((entry) => [entry.pid, entry]));
        expect(byPid.get('P11')).to.deep.include({ decision: 'skipped', reason: 'invalid-mindmap-path' });
        expect(byPid.get('P11')?.detail).to.include('does not belong to map root');
        expect(byPid.get('P12')).to.deep.include({ decision: 'skipped', reason: 'invalid-canonical-mindmap' });
    });

    it('plans with ReadonlyProblemTagBackfillAdapter and applies/verifies with HydroProblemTagBackfillAdapter for default and custom templates', async () => {
        const Module = require('node:module') as {
            _load: (request: string, parent: NodeModule | null | undefined, isMain: boolean) => unknown;
        };
        const mapObjectId = new ObjectId(mapId);
        const rootObjectId = new ObjectId(rootId);
        const leafObjectId = new ObjectId(uniqueId);
        const now = new Date('2026-07-01T00:00:00.000Z');
        const customTemplate: SourceTemplateDefinition = {
            id: 'custom-cup',
            label: '校赛',
            enabled: true,
            fields: ['year'],
            fixedTags: ['校赛'],
            trainingAnchorTag: '校赛',
            pidNamespaceId: 'custom:cup',
            yearTagSuffix: '年',
        };
        // Keep PAT乙级 (default: pat_basic) and custom-cup, omit hdu (deleted default) to prove no static fallback.
        const persistedTemplates = [
            ...INITIAL_SOURCE_TEMPLATES.filter((t) => t.id === 'pat_basic'),
            customTemplate,
        ].map((t) => ({ ...t, revision: 1 }));

        const secondMapId = new ObjectId('64a000000000000000000002');
        const secondRootId = new ObjectId('64b000000000000000000010');
        const secondMapLeafId = new ObjectId('64b000000000000000000011');
        const draftMapId = new ObjectId('64a000000000000000000003');
        const draftRootId = new ObjectId('64b000000000000000000012');
        const draftLeafId = new ObjectId('64b000000000000000000013');
        const teacherMapId = new ObjectId('64a000000000000000000004');
        const teacherRootId = new ObjectId('64b000000000000000000014');
        const teacherLeafId = new ObjectId('64b000000000000000000015');

        const store: Record<string, Array<Record<string, any>>> = {
            system: [{ _id: 'mindmap.migration_v3_done', done: true }],
            'mindmap.maps': [
                {
                    _id: mapObjectId,
                    kind: 'public',
                    publicVisibility: 'public',
                    title: mapTitle,
                    rootNodeId: rootObjectId,
                    layoutDirection: 'RIGHT',
                    order: 10,
                    createdAt: now,
                    updatedAt: now,
                },
                {
                    _id: secondMapId,
                    kind: 'public',
                    publicVisibility: 'teachers_only',
                    title: '进阶图谱',
                    rootNodeId: secondRootId,
                    layoutDirection: 'RIGHT',
                    order: 20,
                    createdAt: now,
                    updatedAt: now,
                },
                {
                    _id: draftMapId,
                    kind: 'public',
                    publicVisibility: 'draft',
                    title: '草稿图谱',
                    rootNodeId: draftRootId,
                    layoutDirection: 'RIGHT',
                    order: 30,
                    createdAt: now,
                    updatedAt: now,
                },
                {
                    _id: teacherMapId,
                    kind: 'teacher',
                    domainId: 'system',
                    ownerUid: 2,
                    title: '教师图谱',
                    rootNodeId: teacherRootId,
                    layoutDirection: 'RIGHT',
                    order: 40,
                    createdAt: now,
                    updatedAt: now,
                },
            ],
            'mindmap.nodes': [
                { _id: rootObjectId, mapId: mapObjectId, parentId: null, topic: '算法', tags: ['基础算法'], order: 0, createdAt: now, updatedAt: now },
                { _id: leafObjectId, mapId: mapObjectId, parentId: rootObjectId, topic: '二分', tags: ['二分'], order: 1, createdAt: now, updatedAt: now },
                { _id: secondRootId, mapId: secondMapId, parentId: null, topic: '图论', tags: [], order: 0, createdAt: now, updatedAt: now },
                { _id: secondMapLeafId, mapId: secondMapId, parentId: secondRootId, topic: '最短路', tags: ['最短路'], order: 1, createdAt: now, updatedAt: now },
                { _id: draftRootId, mapId: draftMapId, parentId: null, topic: '草稿根', tags: [], order: 0, createdAt: now, updatedAt: now },
                { _id: draftLeafId, mapId: draftMapId, parentId: draftRootId, topic: '草稿叶', tags: ['二分'], order: 1, createdAt: now, updatedAt: now },
                { _id: teacherRootId, mapId: teacherMapId, parentId: null, topic: '教师根', tags: [], order: 0, createdAt: now, updatedAt: now },
                { _id: teacherLeafId, mapId: teacherMapId, parentId: teacherRootId, topic: '教师叶', tags: ['二分'], order: 1, createdAt: now, updatedAt: now },
            ],
            document: [
                {
                    _id: new ObjectId('64c000000000000000000001'),
                    domainId: 'system',
                    docType: 10,
                    docId: 101,
                    pid: 'P101',
                    title: 'Default template problem',
                    owner: 2,
                    tag: ['PAT乙级', '二分'],
                    knowledgeMapId: mapObjectId,
                    structureRevision: 4,
                    hidden: false,
                    config: { time: '1s', memory: '256m' },
                    data: [],
                    additional_file: [],
                    content: 'default-stmt',
                    html: false,
                },
                {
                    _id: new ObjectId('64c000000000000000000002'),
                    domainId: 'system',
                    docType: 10,
                    docId: 102,
                    pid: 'P102',
                    title: 'Custom template problem',
                    owner: 2,
                    tag: ['校赛', '2026年', '二分'],
                    hidden: false,
                    config: { time: '1s', memory: '256m' },
                    data: [],
                    additional_file: [],
                    content: 'custom-stmt',
                    html: false,
                },
                {
                    _id: new ObjectId('64c000000000000000000003'),
                    domainId: 'system',
                    docType: 10,
                    docId: 103,
                    pid: 'P103',
                    title: 'Deleted default template problem',
                    owner: 2,
                    tag: ['HDU', '二分'],
                    hidden: false,
                    config: { time: '1s', memory: '256m' },
                    data: [],
                    additional_file: [],
                    content: 'deleted-stmt',
                    html: false,
                },
                {
                    _id: new ObjectId('64c000000000000000000004'),
                    domainId: 'system',
                    docType: 10,
                    docId: 104,
                    pid: 'P104',
                    title: 'V3 multi-map canonical problem without knowledgeMapId',
                    owner: 2,
                    tag: ['PAT乙级', '基础算法', '二分', '最短路'],
                    knowledgeNodeIds: [leafObjectId, secondMapLeafId],
                    structureRevision: 2,
                    hidden: false,
                    config: { time: '1s', memory: '256m' },
                    data: [],
                    additional_file: [],
                    content: 'canonical-stmt',
                    html: false,
                },
            ],
            'problem.permits': [],
            'problem.source_templates': [
                {
                    _id: 'system',
                    revision: 1,
                    templates: persistedTemplates,
                    updatedAt: now,
                },
            ],
            oplog: [],
        };

        const memDb = makeInMemoryDb(store);
        const readonlyAdapter = new ReadonlyProblemTagBackfillAdapter(memDb as any);
        const report = await planProblemTagBackfill(readonlyAdapter, new Date('2026-07-18T00:00:00.000Z'));

        const byPid = new Map(report.entries.map((entry) => [entry.pid, entry]));
        expect(byPid.get('P101')).to.deep.include({
            decision: 'ready',
            reason: 'strict-unique-match',
            sourceTags: ['PAT乙级'],
            nextTags: ['PAT乙级', '基础算法', '二分'],
            selectedNodeIds: [uniqueId],
            expectedStructureRevisionAfterApply: 5,
        });
        expect(byPid.get('P102')).to.deep.include({
            decision: 'ready',
            reason: 'strict-unique-match',
            sourceTags: ['校赛', '2026年'],
            nextTags: ['校赛', '2026年', '基础算法', '二分'],
            selectedNodeIds: [uniqueId],
            expectedStructureRevisionAfterApply: 1,
        });
        expect(byPid.get('P103')).to.deep.include({
            decision: 'skipped',
            reason: 'unknown-tags',
            unknownTags: ['HDU'],
        });
        expect(byPid.get('P104')).to.deep.include({
            decision: 'already-canonical',
            reason: 'canonical-pair-validated',
        });

        // Now wire HydroProblemTagBackfillAdapter -> real previewProgrammingTagNormalization -> real krypton-mindmap materialize
        const originalLoad = Module._load;
        const previousHydro = (globalThis as any).Hydro;
        const cacheBefore = new Set(Object.keys(require.cache));
        const adapterPath = require.resolve('../src/commands/adapters/problem-tag-backfill-adapter.ts');
        const authoringPath = require.resolve('../src/model/managed-problem-authoring.ts');
        const sourceTemplatePath = require.resolve('../src/model/problem-source-template.ts');
        const mindmapModelPath = require.resolve('../../krypton-mindmap/src/model.ts');
        const mindmapDbPath = require.resolve('../../krypton-mindmap/src/db.ts');
        const editedEvents: Array<{ docId: number; requestId: string }> = [];

        const documentStub = {
            TYPE_PROBLEM: 10,
            TYPE_TRAINING: 20,
            coll: memDb.collection('document'),
        };
        const oplogStub = {
            coll: memDb.collection('oplog'),
            async add(doc: Record<string, any>) {
                const _id = new ObjectId();
                store.oplog.push({ _id, ...doc });
                return _id;
            },
        };
        const problemAccessStub = {
            async inspectProblemWriteClaim() {
                return null;
            },
            async commitProblemWriteClaimUpdate(
                claim: { domainId: string; docId: number },
                $set: Record<string, any>,
                _unset: Record<string, any>,
                _capability: string,
                cas: { expectedStructureRevision?: number; expectedStructureRevisionAbsent?: boolean; expectedTag?: string[] },
            ) {
                const idx = store.document.findIndex((doc) => doc.domainId === claim.domainId && doc.docType === 10 && doc.docId === claim.docId);
                if (idx === -1) return null;
                const current = store.document[idx];
                if (cas.expectedStructureRevision !== undefined && current.structureRevision !== cas.expectedStructureRevision) return null;
                if (cas.expectedStructureRevisionAbsent && current.structureRevision !== undefined) return null;
                const next = {
                    ...current,
                    ...$set,
                    structureRevision: (current.structureRevision ?? 0) + 1,
                };
                for (const key of Object.keys(_unset || {})) {
                    delete next[key];
                }
                store.document[idx] = next;
                return { ...next };
            },
        };
        const problemModelStub = {
            isProblemBankAdmin: (user: { _id: number }) => user._id === 2,
            async withAuthorizedWriteClaim(
                domainId: string,
                docId: number,
                _user: unknown,
                _reason: string,
                callback: (claim: { domainId: string; docId: number; requestId: string }) => Promise<void>,
                options: { requestId: string },
            ) {
                await callback({ domainId, docId, requestId: options.requestId });
            },
        };
        const userModelStub = {
            async getById(_domainId: string, uid: number) {
                return { _id: uid };
            },
        };
        const busStub = {
            async parallelAllSettled(_event: string, doc: { docId: number }, requestId: string) {
                editedEvents.push({ docId: doc.docId, requestId });
            },
        };

        const hydroError = require('../src/error') as Record<string, unknown>;
        const mindmapSrcDir = path.resolve(__dirname, '../../krypton-mindmap/src');
        const mindmapHydroStub = {
            ...hydroError,
            db: memDb,
            ObjectId,
            PRIV: { PRIV_EDIT_SYSTEM: -1 },
        };

        Module._load = function load(request: string, parent: NodeModule | null | undefined, isMain: boolean) {
            const p = parent?.filename;
            if (request === '../../service/db' || request === '../service/db') {
                if (p === adapterPath || p === authoringPath || p === sourceTemplatePath) return { __esModule: true, default: memDb };
            }
            if (p && p.startsWith(mindmapSrcDir) && request === 'hydrooj') {
                return mindmapHydroStub;
            }
            if (p === adapterPath) {
                if (request === '../../model/document') return documentStub;
                if (request === '../../model/oplog') return oplogStub;
                if (request === '../../model/problem-access') return problemAccessStub;
                if (request === '../../model/problem') return { __esModule: true, default: problemModelStub };
                if (request === '../../model/user') return { __esModule: true, default: userModelStub };
                if (request === '../../service/bus') return busStub;
            }
            if (p === authoringPath) {
                if (request === './document') return documentStub;
            }
            if (p === sourceTemplatePath) {
                if (request === './document') return documentStub;
                if (request === './oplog') return oplogStub;
                if (request === './problem-pid-namespace') return {};
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            for (const key of [adapterPath, authoringPath, sourceTemplatePath, mindmapModelPath, mindmapDbPath]) {
                delete require.cache[key];
            }
            // Wire real krypton-mindmap v3 services backed by the same memDb
            const mindmapModel = require(mindmapModelPath) as {
                materializeKnowledgeMindmapTags: unknown;
                listPublishedPublicNodeOptions: unknown;
                hasPublishedPublicMindmapNode: unknown;
            };
            (globalThis as any).Hydro = {
                ...(previousHydro || {}),
                model: {
                    ...(previousHydro?.model || {}),
                    mindmap: {
                        materializeKnowledgeMindmapTags: mindmapModel.materializeKnowledgeMindmapTags,
                        listPublishedPublicNodeOptions: mindmapModel.listPublishedPublicNodeOptions,
                        hasPublishedPublicMindmapNode: mindmapModel.hasPublishedPublicMindmapNode,
                    },
                },
            };

            const { default: HydroProblemTagBackfillAdapter } = require(adapterPath) as {
                default: new () => ProblemTagBackfillRuntimeAdapter;
            };
            const runtimeAdapter = new HydroProblemTagBackfillAdapter();

            const applySummary = await applyProblemTagBackfill({
                report,
                adapter: runtimeAdapter,
                actor: 2,
                fingerprint: report.fingerprint,
                confirmationToken: report.confirmationToken,
                persistReport: async () => undefined,
            });
            expect(applySummary.execution).to.deep.equal({ applied: 2, 'no-op': 0, stale: 0 });
            expect(editedEvents.map((e) => e.docId)).to.deep.equal([101, 102]);
            expect(store.document.find((d) => d.docId === 101)?.tag).to.deep.equal(['PAT乙级', '基础算法', '二分']);
            expect(store.document.find((d) => d.docId === 101)?.knowledgeMapId).to.equal(undefined);
            expect(store.document.find((d) => d.docId === 102)?.tag).to.deep.equal(['校赛', '2026年', '基础算法', '二分']);
            expect(store.document.find((d) => d.docId === 103)?.tag).to.deep.equal(['HDU', '二分']);

            const verifySummary = await verifyProblemTagBackfill({
                report,
                adapter: runtimeAdapter,
                persistReport: async () => undefined,
                now: new Date('2026-07-18T01:00:00.000Z'),
            });
            expect(verifySummary.verificationOk).to.equal(true);
            expect(report.verification?.items.every((item) => item.ok)).to.equal(true);
        } finally {
            Module._load = originalLoad;
            (globalThis as any).Hydro = previousHydro;
            for (const key of Object.keys(require.cache)) {
                if (!cacheBefore.has(key)) delete require.cache[key];
            }
        }
    });
});
