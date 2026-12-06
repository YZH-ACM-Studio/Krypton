import type { Readable } from 'stream';
import fs from 'fs-extra';
import yaml from 'js-yaml';
import { localizedErrorText, ValidationError } from '../error';
import { isProblemConfigFilename } from './problem-config';

function isMissingUploadFile(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    if ((error as { code?: unknown }).code === 'ENOENT') return true;
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' && message.startsWith('ENOENT:');
}

function distributeDefaultSubtaskScores(total: number, count: number): number[] {
    if (count <= 0) return [];
    const base = Math.floor(total / count);
    const remainder = total - base * count;
    return Array.from({ length: count }, (_, idx) => (idx < count - remainder ? base : base + 1));
}

/**
 * Guard against writing per-case `score` values that differ from `subtask.score`
 * inside bundled (`type: min`, or omitted type defaulting to `min`) subtasks.
 * HydroJudge scores `min` subtasks as `Math.min(subtask.score, ...caseScores)`,
 * so splitting subtask score across cases caps even 100% AC submissions at a
 * single case's score.
 */
export function assertValidSubtaskScoring(parsed: Record<string, unknown>): void {
    const subtasks = parsed.subtasks;
    if (!Array.isArray(subtasks) || subtasks.length === 0) return;

    let explicitTotal = 0;
    let implicitCount = 0;
    for (const item of subtasks) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const score = (item as { score?: unknown }).score;
        if (typeof score === 'number' && Number.isFinite(score) && score > 0) {
            explicitTotal += score;
        } else {
            implicitCount++;
        }
    }
    const implicitScores = distributeDefaultSubtaskScores(Math.max(100 - explicitTotal, 0), implicitCount);
    let implicitIdx = 0;

    for (let i = 0; i < subtasks.length; i++) {
        const item = subtasks[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const subtask = item as { id?: unknown; type?: unknown; score?: unknown; cases?: unknown };
        const effectiveScore =
            typeof subtask.score === 'number' && Number.isFinite(subtask.score) && subtask.score > 0
                ? subtask.score
                : (implicitScores[implicitIdx++] ?? 0);
        const effectiveType = subtask.type === undefined || subtask.type === null || subtask.type === '' ? 'min' : subtask.type;
        if (effectiveType !== 'min') continue;
        if (!Array.isArray(subtask.cases) || subtask.cases.length === 0) continue;

        const subtaskLabel = typeof subtask.id === 'number' || typeof subtask.id === 'string' ? String(subtask.id) : String(i + 1);
        for (let j = 0; j < subtask.cases.length; j++) {
            const rawCase = subtask.cases[j];
            if (!rawCase || typeof rawCase !== 'object' || Array.isArray(rawCase)) continue;
            const caseScore = (rawCase as { score?: unknown }).score;
            if (caseScore === undefined || caseScore === null) continue;
            if (typeof caseScore !== 'number' || !Number.isFinite(caseScore) || caseScore <= 0 || caseScore !== effectiveScore) {
                throw new ValidationError(
                    'config',
                    null,
                    localizedErrorText`子任务 ${subtaskLabel} 使用捆绑计分（type: min），测试点 #${j + 1} 不能设置与子任务分值（${effectiveScore}）不同的 score（当前为 ${String(caseScore)}）；请删除测试点中的 score 字段，或将子任务改为 type: sum`,
                );
            }
        }
    }
}

/**
 * P3.13 removes the legacy multi-question objective/fill-function authoring
 * model. Validate config.yaml at the model boundary so HTTP, zip, Hydro import,
 * FPS import, and plugin callers cannot recreate it through different paths.
 */
export async function normalizeProblemTestdataUpload(name: string, source: Readable | Buffer | string): Promise<Readable | Buffer | string> {
    if (!isProblemConfigFilename(name)) return source;
    const readStream = async (stream: Readable) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return Buffer.concat(chunks);
    };
    let content: Buffer;
    try {
        content = Buffer.isBuffer(source) ? source : typeof source === 'string' ? await fs.readFile(source) : await readStream(source);
    } catch (error) {
        if (typeof source === 'string' && isMissingUploadFile(error)) {
            throw new ValidationError('file', null, localizedErrorText`The uploaded file is no longer available. Choose it again and retry.`);
        }
        throw error;
    }
    let parsed: any;
    try {
        parsed = yaml.load(content.toString('utf8'));
    } catch (error) {
        throw new ValidationError('config', null, localizedErrorText`配置 YAML 无法解析：${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ValidationError('config', null, localizedErrorText`配置 YAML 必须是对象`);
    }
    if (['objective', 'fill_function', 'program_fill', 'function'].includes(parsed.type)) {
        throw new ValidationError(
            'config',
            null,
            localizedErrorText`复合客观题与结构化代码题配置不能通过 config.yaml 创建，请从创建题目页选择独立题型`,
        );
    }
    assertValidSubtaskScoring(parsed);
    return content;
}
