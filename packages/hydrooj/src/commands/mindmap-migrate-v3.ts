import fs from 'node:fs/promises';
import path from 'node:path';
import type { CAC } from 'cac';

import {
    applyMindmapV3MigrationPlan,
    buildMindmapV3MigrationPlan,
    createMongoMindmapV3MigrationRepository,
    deserializeMindmapV3Plan,
    formatOrphanSchoolBankCsv,
    MINDMAP_V3_CONFIRM_PREFIX,
    MindmapV3MigrationError,
    serializeMindmapV3Plan,
    summarizeMindmapV3Plan,
    verifyMindmapV3Migration,
    writeFileAtomic,
    writeJsonAtomic,
    type MindmapV3ApplyGates,
    type MindmapV3ApplyReport,
    type MindmapV3MigrationPlan,
    type MindmapV3MigrationRepository,
    type MindmapV3PlanOptions,
    type MindmapV3VerifyReport,
} from '../lib/mindmap-v3-migration';

const originalStdoutWrite = process.stdout.write.bind(process.stdout);

export interface MindmapMigrateV3CommandOptions {
    out?: string;
    plan?: string;
    orphanOut?: string;
    orphanCsv?: string;
    privateOwnerMap?: string;
    actor?: string;
    backupConfirmed?: string;
    backupMeta?: string;
    confirm?: string;
    fingerprint?: string;
    serviceStopped?: boolean;
}

export interface MindmapMigrateV3CommandDependencies {
    loadRepository: () => Promise<MindmapV3MigrationRepository>;
}

async function defaultLoadRepository(): Promise<MindmapV3MigrationRepository> {
    return createMongoMindmapV3MigrationRepository();
}

function positiveInteger(value: string | undefined, field: string): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new MindmapV3MigrationError(`${field} must be a positive integer`, 'MINDMAP_V3_CONFIRMATION_REQUIRED');
    }
    return parsed;
}

async function withRepository<T>(
    dependencies: MindmapMigrateV3CommandDependencies,
    callback: (repository: MindmapV3MigrationRepository) => Promise<T>,
): Promise<T> {
    const repository = await dependencies.loadRepository();
    try {
        return await callback(repository);
    } finally {
        await repository.close?.();
    }
}

async function readPlanReport(filename: string): Promise<MindmapV3MigrationPlan> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fs.readFile(filename, 'utf8'));
    } catch (error) {
        throw new MindmapV3MigrationError(
            `cannot read mindmap v3 plan report: ${filename}`,
            'MINDMAP_V3_PLAN_UNREADABLE',
            [],
            error,
        );
    }
    return deserializeMindmapV3Plan(parsed);
}

async function readPrivateOwnerOverrides(filename: string | undefined): Promise<MindmapV3PlanOptions> {
    if (!filename) return {};
    const resolved = path.resolve(filename);
    let parsed: unknown;
    try {
        parsed = JSON.parse(await fs.readFile(resolved, 'utf8'));
    } catch (error) {
        throw new MindmapV3MigrationError(
            `cannot read --private-owner-map file: ${resolved}`,
            'MINDMAP_V3_INVALID_OPTIONS',
            [],
            error,
        );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new MindmapV3MigrationError(
            '--private-owner-map must be a JSON object mapping nodeId (or domainId:nodeId) to ownerUid',
            'MINDMAP_V3_INVALID_OPTIONS',
        );
    }
    return { privateOwnerOverrides: parsed as Record<string, number> };
}

async function readBackupMetadata(raw: string | undefined): Promise<Record<string, unknown> | undefined> {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch (error) {
            throw new MindmapV3MigrationError('--backup-meta JSON is invalid', 'MINDMAP_V3_BACKUP_REQUIRED', [], error);
        }
        throw new MindmapV3MigrationError('--backup-meta must be a JSON object', 'MINDMAP_V3_BACKUP_REQUIRED');
    }
    const resolved = path.resolve(trimmed);
    try {
        const parsed = JSON.parse(await fs.readFile(resolved, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new MindmapV3MigrationError('--backup-meta file must contain a JSON object', 'MINDMAP_V3_BACKUP_REQUIRED');
        }
        return parsed as Record<string, unknown>;
    } catch (error) {
        if (error instanceof MindmapV3MigrationError) throw error;
        throw new MindmapV3MigrationError(`cannot read --backup-meta file: ${resolved}`, 'MINDMAP_V3_BACKUP_REQUIRED', [], error);
    }
}

async function writeOrphanExports(
    plan: MindmapV3MigrationPlan,
    options: MindmapMigrateV3CommandOptions,
): Promise<{ jsonPath?: string; csvPath?: string }> {
    const written: { jsonPath?: string; csvPath?: string } = {};
    if (options.orphanOut) {
        const target = path.resolve(options.orphanOut);
        if (target.toLowerCase().endsWith('.csv')) {
            await writeFileAtomic(target, formatOrphanSchoolBankCsv(plan.orphanSchoolBankProblems));
            written.csvPath = target;
        } else {
            await writeJsonAtomic(target, {
                schemaVersion: plan.schemaVersion,
                fingerprint: plan.fingerprint,
                count: plan.orphanSchoolBankProblems.length,
                problems: plan.orphanSchoolBankProblems,
            });
            written.jsonPath = target;
        }
    }
    if (options.orphanCsv) {
        const target = path.resolve(options.orphanCsv);
        await writeFileAtomic(target, formatOrphanSchoolBankCsv(plan.orphanSchoolBankProblems));
        written.csvPath = target;
    }
    return written;
}

function assertCliApplyGates(
    plan: MindmapV3MigrationPlan,
    options: MindmapMigrateV3CommandOptions,
    backupMetadata?: Record<string, unknown>,
): MindmapV3ApplyGates {
    if (options.serviceStopped !== true) {
        throw new MindmapV3MigrationError(
            '--service-stopped is required; stop Hydro before applying mindmap:migrate-v3',
            'MINDMAP_V3_SERVICE_RUNNING',
        );
    }
    const fingerprint = String(options.fingerprint || '').trim();
    const confirm = String(options.confirm || '').trim();
    const backupConfirmed = String(options.backupConfirmed || '').trim();
    if (!fingerprint || !confirm) {
        throw new MindmapV3MigrationError('--fingerprint and --confirm are required', 'MINDMAP_V3_CONFIRMATION_REQUIRED');
    }
    if (backupConfirmed !== plan.fingerprint) {
        throw new MindmapV3MigrationError(
            '--backup-confirmed must equal the exact plan fingerprint after completing full and collection backups',
            'MINDMAP_V3_BACKUP_REQUIRED',
        );
    }
    if (fingerprint !== plan.fingerprint) {
        throw new MindmapV3MigrationError(
            'provided --fingerprint does not match the plan fingerprint',
            'MINDMAP_V3_FINGERPRINT_MISMATCH',
        );
    }
    if (confirm !== `${MINDMAP_V3_CONFIRM_PREFIX}${plan.fingerprint}`) {
        throw new MindmapV3MigrationError(
            `--confirm must equal ${MINDMAP_V3_CONFIRM_PREFIX}${plan.fingerprint}`,
            'MINDMAP_V3_CONFIRMATION_REQUIRED',
        );
    }
    return {
        actor: positiveInteger(options.actor, '--actor'),
        fingerprint,
        confirm,
        backupConfirmed: true,
        serviceStopped: true,
        ...(backupMetadata ? { backupMetadata } : {}),
    };
}

function resolveReportPath(stage: string, positional: string | undefined, options: MindmapMigrateV3CommandOptions): string | null {
    const raw = stage === 'plan'
        ? (positional || options.out || options.plan)
        : (positional || options.plan || options.out);
    if (!raw || !raw.trim()) return null;
    return path.resolve(raw);
}

function structuredError(error: unknown): Error {
    const payload = {
        ok: false,
        error: {
            code: error instanceof MindmapV3MigrationError ? error.code : 'MINDMAP_V3_MIGRATION_FAILED',
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof MindmapV3MigrationError && error.issues.length > 0 ? { issues: error.issues } : {}),
            ...(error instanceof MindmapV3MigrationError && error.details !== undefined ? { details: error.details } : {}),
        },
    };
    const wrapped = new Error(payload.error.message);
    wrapped.stack = JSON.stringify(payload);
    return wrapped;
}

export interface MindmapMigrateV3PlanCommandResult {
    ok: true;
    stage: 'plan';
    reportPath: string;
    orphanExports: { jsonPath?: string; csvPath?: string };
    summary: ReturnType<typeof summarizeMindmapV3Plan>;
}

export interface MindmapMigrateV3ApplyCommandResult {
    ok: true;
    stage: 'apply';
    reportPath: string;
    orphanExports: { jsonPath?: string; csvPath?: string };
    fingerprint: string;
    applied: MindmapV3ApplyReport;
}

export interface MindmapMigrateV3VerifyCommandResult {
    ok: true;
    stage: 'verify';
    reportPath?: string;
    verified: MindmapV3VerifyReport;
}

export type MindmapMigrateV3CommandResult =
    | MindmapMigrateV3PlanCommandResult
    | MindmapMigrateV3ApplyCommandResult
    | MindmapMigrateV3VerifyCommandResult;

export async function runMindmapMigrateV3Command(
    stage: 'plan',
    reportInput: string | undefined,
    options?: MindmapMigrateV3CommandOptions,
    dependencies?: MindmapMigrateV3CommandDependencies,
): Promise<MindmapMigrateV3PlanCommandResult>;
export async function runMindmapMigrateV3Command(
    stage: 'apply',
    reportInput: string | undefined,
    options?: MindmapMigrateV3CommandOptions,
    dependencies?: MindmapMigrateV3CommandDependencies,
): Promise<MindmapMigrateV3ApplyCommandResult>;
export async function runMindmapMigrateV3Command(
    stage: 'verify',
    reportInput: string | undefined,
    options?: MindmapMigrateV3CommandOptions,
    dependencies?: MindmapMigrateV3CommandDependencies,
): Promise<MindmapMigrateV3VerifyCommandResult>;
export async function runMindmapMigrateV3Command(
    stage: string,
    reportInput: string | undefined,
    options?: MindmapMigrateV3CommandOptions,
    dependencies?: MindmapMigrateV3CommandDependencies,
): Promise<MindmapMigrateV3CommandResult>;
export async function runMindmapMigrateV3Command(
    stage: string,
    reportInput: string | undefined,
    options: MindmapMigrateV3CommandOptions = {},
    dependencies: MindmapMigrateV3CommandDependencies = { loadRepository: defaultLoadRepository },
): Promise<MindmapMigrateV3CommandResult> {
    if (stage !== 'plan' && stage !== 'apply' && stage !== 'verify') {
        throw new MindmapV3MigrationError(`unsupported stage: ${stage}`, 'MINDMAP_V3_STAGE_INVALID');
    }

    const reportPath = resolveReportPath(stage, reportInput, options);

    if (stage === 'plan') {
        if (!reportPath) {
            throw new MindmapV3MigrationError(
                'plan stage requires an output path via <report> or --out <path>',
                'MINDMAP_V3_REPORT_PATH_REQUIRED',
            );
        }
        const planOptions = await readPrivateOwnerOverrides(options.privateOwnerMap);
        return withRepository(dependencies, async (repository) => {
            const first = buildMindmapV3MigrationPlan(await repository.snapshot(), planOptions);
            const second = buildMindmapV3MigrationPlan(await repository.snapshot(), planOptions);
            if (first.fingerprint !== second.fingerprint) {
                throw new MindmapV3MigrationError(
                    'database changed while the read-only migration plan was loading',
                    'MINDMAP_V3_PLAN_DRIFT',
                );
            }
            await writeJsonAtomic(reportPath, serializeMindmapV3Plan(second));
            const orphanExports = await writeOrphanExports(second, options);
            if (second.blockers.length > 0) {
                throw new MindmapV3MigrationError(
                    `mindmap:migrate-v3 plan found ${second.blockers.length} blocker(s); inspect ${reportPath} and resolve before apply`,
                    'MINDMAP_V3_PLAN_BLOCKED',
                    second.blockers.map((b) => `[${b.code}] ${b.message}`),
                    { reportPath, fingerprint: second.fingerprint, blockers: second.blockers, orphanExports },
                );
            }
            return {
                ok: true as const,
                stage: 'plan' as const,
                reportPath,
                orphanExports,
                summary: summarizeMindmapV3Plan(second),
            };
        });
    }

    if (stage === 'apply') {
        if (!reportPath) {
            throw new MindmapV3MigrationError(
                'apply stage requires a plan path via <report> or --plan <path>',
                'MINDMAP_V3_REPORT_PATH_REQUIRED',
            );
        }
        const plan = await readPlanReport(reportPath);
        const backupMetadata = await readBackupMetadata(options.backupMeta);
        const gates = assertCliApplyGates(plan, options, backupMetadata);
        return withRepository(dependencies, async (repository) => {
            const applied = await applyMindmapV3MigrationPlan(repository, plan, gates);
            const orphanExports = await writeOrphanExports(plan, options);
            return {
                ok: true as const,
                stage: 'apply' as const,
                reportPath,
                orphanExports,
                fingerprint: applied.fingerprint,
                applied,
            };
        });
    }

    // verify stage (plan file optional: cross-checked when provided, full standalone verification otherwise)
    const plan = reportPath ? await readPlanReport(reportPath) : undefined;
    return withRepository(dependencies, async (repository) => {
        const verified = await verifyMindmapV3Migration(repository, plan);
        return {
            ok: true as const,
            stage: 'verify' as const,
            ...(reportPath ? { reportPath } : {}),
            verified,
        };
    });
}

export function register(
    cli: CAC,
    dependencies: MindmapMigrateV3CommandDependencies = { loadRepository: defaultLoadRepository },
): void {
    cli.command('mindmap:migrate-v3 <stage> [report]')
        .option('--out <path>', 'Output path for read-only plan EJSON report (plan stage)')
        .option('--plan <path>', 'Path to read-only plan EJSON report (apply/verify stages)')
        .option('--orphan-out <path>', 'Output path for orphan schoolBank JSON (or .csv) export')
        .option('--orphan-csv <path>', 'Output path for orphan schoolBank CSV export')
        .option('--private-owner-map <path>', 'Optional JSON file mapping private course nodeId (or domainId:nodeId) to ownerUid')
        .option('--fingerprint <sha256>', 'Exact read-only plan SHA-256 fingerprint required by apply')
        .option('--confirm <token>', 'Exact APPLY:mindmap-migrate-v3:<fingerprint> token required by apply')
        .option('--actor <uid>', 'System administrator UID recorded in migration audit')
        .option('--backup-confirmed <sha256>', 'Exact plan fingerprint acknowledging completed full and collection backups')
        .option('--backup-meta <jsonOrPath>', 'Optional backup metadata JSON or JSON file recorded in audit')
        .option('--service-stopped', 'Required acknowledgement that Hydro is stopped')
        .action(async (stage: string, report: string | undefined, options: MindmapMigrateV3CommandOptions) => {
            try {
                const result = await runMindmapMigrateV3Command(stage, report, options, dependencies);
                originalStdoutWrite(`${JSON.stringify(result)}\n`);
            } catch (error) {
                throw structuredError(error);
            }
        });
}

export const mindmapMigrateV3CommandInternals = { runMindmapMigrateV3Command };
