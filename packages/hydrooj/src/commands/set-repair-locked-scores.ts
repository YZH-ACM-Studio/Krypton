import fs from 'node:fs/promises';
import path from 'node:path';
import type { CAC } from 'cac';
import { BSON, ObjectId } from 'mongodb';
import {
    applyLockedRoundRepair,
    assertLockedRepairPlan,
    connectLockedRepairStore,
    planLockedRoundRepair,
    verifyLockedRoundRepair,
    type LockedRepairPlan,
    type LockedRepairStore,
} from '../lib/set-locked-rejudge-repair';
import { assertMigrationConnection } from '../lib/set-migrate-tool';

export interface SetRepairLockedScoresOptions {
    uri?: string;
    database?: string;
    domain?: string;
    tids?: string;
    fingerprint?: string;
    confirm?: string;
    backupConfirmed?: string;
    serviceStopped?: boolean;
    actor?: string;
}

interface ClosableStore extends LockedRepairStore {
    close(): Promise<void>;
}

export interface SetRepairLockedScoresDependencies {
    connect(uri: string, database: string): Promise<ClosableStore>;
    now(): Date;
}

const defaults: SetRepairLockedScoresDependencies = {
    connect: connectLockedRepairStore,
    now: () => new Date(),
};

/** Offline repair CLI for legacy scoreLocked rounds drifted by whole-problem rejudges. Never loads Hydro runtime. */
export async function runSetRepairLockedScoresCommand(
    stage: string,
    reportInput: string,
    options: SetRepairLockedScoresOptions,
    dependencies = defaults,
) {
    if (!['plan', 'apply', 'verify'].includes(stage)) throw new Error('set_locked_repair_stage_invalid');
    const uri = options.uri ?? '';
    const database = options.database ?? '';
    const connectionFingerprint = assertMigrationConnection(uri, database);
    const reportPath = path.resolve(reportInput);
    let plan: LockedRepairPlan | undefined;
    if (stage !== 'plan') {
        plan = BSON.EJSON.parse(await fs.readFile(reportPath, 'utf8'), { relaxed: false }) as LockedRepairPlan;
        assertLockedRepairPlan(plan);
        if (plan.databaseName !== database || plan.connectionFingerprint !== connectionFingerprint) {
            throw new Error('set_locked_repair_connection_mismatch');
        }
    }
    if (stage === 'apply' && (!Number.isSafeInteger(Number(options.actor)) || Number(options.actor) < 1)) {
        throw new Error('set_locked_repair_actor_required');
    }
    const store = await dependencies.connect(uri, database);
    try {
        if (stage === 'plan') {
            const tidStrings = (options.tids ?? '').split(',').map((tid) => tid.trim()).filter(Boolean);
            if (!options.domain || !tidStrings.length || tidStrings.some((tid) => !/^[a-fA-F0-9]{24}$/.test(tid))) {
                throw new Error('set_locked_repair_explicit_scope_required');
            }
            const scope = { domainId: options.domain, tids: tidStrings.map((tid) => new ObjectId(tid)) };
            const now = dependencies.now();
            const first = await planLockedRoundRepair(await store.snapshot(scope), scope, store, now);
            const second = await planLockedRoundRepair(await store.snapshot(scope), scope, store, now);
            if (first.fingerprint !== second.fingerprint) throw new Error('set_locked_repair_source_changed_during_plan');
            await fs.writeFile(reportPath, BSON.EJSON.stringify(second, { relaxed: false }), { mode: 0o600, flag: 'wx' });
            return {
                stage,
                ok: second.diagnostics.length === 0,
                reportPath,
                fingerprint: second.fingerprint,
                targets: second.mutations.length,
                participants: second.participants,
                unchangedLockedRounds: second.unchangedLockedRounds,
                diagnostics: second.diagnostics,
            };
        }
        if (!plan) throw new Error('set_locked_repair_plan_missing');
        if (stage === 'apply') {
            await fs.appendFile(`${reportPath}.events.jsonl`, `${JSON.stringify({
                stage, phase: 'started', at: dependencies.now().toISOString(), database,
                fingerprint: plan.fingerprint, actor: options.actor,
            })}\n`, { mode: 0o600 });
        }
        const result = stage === 'apply'
            ? await applyLockedRoundRepair(store, plan, {
                fingerprint: options.fingerprint ?? '',
                confirm: options.confirm ?? '',
                backupConfirmed: options.backupConfirmed ?? '',
                serviceStopped: options.serviceStopped === true,
            })
            : await verifyLockedRoundRepair(store, plan);
        const event = {
            stage, phase: 'complete', ok: true, at: dependencies.now().toISOString(), database,
            fingerprint: plan.fingerprint, actor: options.actor ?? null, result,
        };
        await fs.appendFile(`${reportPath}.events.jsonl`, `${JSON.stringify(event)}\n`, { mode: 0o600 });
        return { ...event, reportPath };
    } finally {
        await store.close();
    }
}

export function register(cli: CAC, dependencies = defaults): void {
    cli.command('set:repair-locked-scores <stage> <report>')
        .option('--uri <uri>', 'Explicit MongoDB URI including the database path')
        .option('--database <name>', 'Exact database name; must match URI and report')
        .option('--domain <id>', 'Domain included by the read-only plan')
        .option('--tids <ids>', 'Comma-separated exact contest ids included by plan')
        .option('--fingerprint <sha256>', 'Exact plan fingerprint required by apply')
        .option('--confirm <token>', 'APPLY:set-repair-locked-scores:<database>:<fingerprint>')
        .option('--backup-confirmed <sha256>', 'Plan fingerprint acknowledging full database backup')
        .option('--service-stopped', 'Acknowledge Hydro and judging writers are stopped')
        .option('--actor <uid>', 'Operator uid recorded in the apply audit')
        .action(async (stage: string, report: string, options: SetRepairLockedScoresOptions) => {
            const result = await runSetRepairLockedScoresCommand(stage, report, options, dependencies);
            process.stdout.write(`${JSON.stringify(result)}\n`);
            if (!result.ok) throw new Error('set_locked_repair_plan_has_diagnostics');
        });
}
