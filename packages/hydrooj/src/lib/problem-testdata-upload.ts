import type { Readable } from 'stream';
import fs from 'fs-extra';
import yaml from 'js-yaml';
import { assignCaseScores, assignSubtaskScores, isRecord, orderSubtasksByDependency, SubtaskDependencyError, SubtaskIdError } from '@hydrooj/common';
import { localizedErrorText, ValidationError } from '../error';
import { assertCaseHintFields, isProblemConfigFilename } from './problem-config';

function isMissingUploadFile(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    if ((error as { code?: unknown }).code === 'ENOENT') return true;
    const message = (error as { message?: unknown }).message;
    return typeof message === 'string' && message.startsWith('ENOENT:');
}

/** Validate hint permissions and declared scores for uploads and batch imports. */
export function assertValidSubtaskConfig(parsed: Record<string, unknown>): void {
    const hasSubtasks = Array.isArray(parsed.subtasks) && parsed.subtasks.length > 0;
    const hasCases = Array.isArray(parsed.cases) && parsed.cases.length > 0;
    if (hasSubtasks && hasCases) {
        throw new ValidationError('config', null, localizedErrorText`配置不能同时包含非空的 cases 与 subtasks，请仅保留其中一种`);
    }
    const subtasks = hasSubtasks ? parsed.subtasks : hasCases ? [{ type: 'sum', cases: parsed.cases }] : [];
    if (!Array.isArray(subtasks) || subtasks.length === 0) return;

    const inputs = subtasks.map((item: unknown, index) => {
        if (!isRecord(item)) throw new ValidationError('config', null, localizedErrorText`子任务 #${index + 1} 必须是对象`);
        const label = String(item.id ?? index + 1);
        const score = item.score ?? 0;
        if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
            throw new ValidationError('config', null, localizedErrorText`子任务 ${label} 的分值必须是非负数`);
        }
        return { id: item.id, if: item.if, score, label, item };
    });

    let scored: typeof inputs;
    try {
        scored = orderSubtasksByDependency(assignSubtaskScores(inputs));
    } catch (error) {
        if (error instanceof SubtaskDependencyError) {
            if (error.reason === 'invalid') throw new ValidationError('config', null, localizedErrorText`子任务 ${error.subtaskId} 的依赖必须是整数编号列表`);
            if (error.reason === 'unknown') throw new ValidationError('config', null, localizedErrorText`子任务 ${error.subtaskId} 依赖未定义的子任务 ${error.requiredId}`);
            throw new ValidationError('config', null, localizedErrorText`子任务 ${error.subtaskId} 存在循环依赖`);
        }
        if (!(error instanceof SubtaskIdError)) throw error;
        if (error.duplicateId === undefined) {
            throw new ValidationError('config', null, localizedErrorText`子任务 #${error.position} 的编号必须是安全整数`);
        }
        throw new ValidationError('config', null, localizedErrorText`子任务 #${error.position} 的编号 ${error.duplicateId} 重复`);
    }
    for (const { item: subtask, label: subtaskLabel, score: effectiveScore } of scored) {
        const effectiveType = subtask.type === undefined || subtask.type === null || subtask.type === '' ? 'min' : subtask.type;
        if (!Array.isArray(subtask.cases) || subtask.cases.length === 0) continue;

        for (const [index, testcase] of subtask.cases.entries()) {
            // Legacy YAML can contain non-boolean flags. Keep it unchanged until the author chooses a visibility option.
            if (isRecord(testcase) && testcase.hintTeacher !== undefined) {
                assertCaseHintFields(testcase, hasSubtasks ? `${subtaskLabel}-${index + 1}` : index + 1, 'config');
            }
        }

        if (effectiveType === 'sum' || effectiveType === 'max') {
            const cases = subtask.cases.map((entry: unknown, index: number) => {
                const score = isRecord(entry) ? entry.score ?? 0 : undefined;
                if (typeof score !== 'number' || !Number.isFinite(score) || score < 0) {
                    throw new ValidationError('config', null, localizedErrorText`子任务 ${subtaskLabel} 的测试点 #${index + 1} 分值必须是非负数`);
                }
                return { score };
            });
            const { maximum, matchesBudget } = assignCaseScores(effectiveType, effectiveScore, cases);
            if (subtask.score && !matchesBudget) {
                if (effectiveType === 'sum') {
                    throw new ValidationError('config', null, localizedErrorText`子任务 ${subtaskLabel} 的测试点合计 ${maximum} 分，与设定的 ${effectiveScore} 分不符。请修改分值或留空子任务分数。`);
                }
                throw new ValidationError('config', null, localizedErrorText`子任务 ${subtaskLabel} 的最高测试点分值为 ${maximum} 分，与设定的 ${effectiveScore} 分不符。请修改分值或留空子任务分数。`);
            }
            continue;
        }
        if (effectiveType !== 'min') continue;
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
    return (await readProblemTestdataConfig(source)).content;
}

export const MAX_TESTDATA_CONFIG_BYTES = 2 * 1024 * 1024;

function configTooLargeError() {
    return new ValidationError('config', null, localizedErrorText`配置文件过大，上限为 2 MiB`);
}

export async function readProblemTestdataConfig(source: Readable | Buffer | string) {
    const readStream = async (stream: Readable) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of stream) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > MAX_TESTDATA_CONFIG_BYTES) {
                if (stream.listenerCount('error') === 0) stream.once('error', () => {});
                stream.destroy();
                throw configTooLargeError();
            }
            chunks.push(buf);
        }
        return Buffer.concat(chunks, totalBytes);
    };
    let content: Buffer;
    try {
        if (Buffer.isBuffer(source)) {
            if (source.byteLength > MAX_TESTDATA_CONFIG_BYTES) throw configTooLargeError();
            content = source;
        } else if (typeof source === 'string') {
            const stat = await fs.stat(source);
            if (stat.size > MAX_TESTDATA_CONFIG_BYTES) throw configTooLargeError();
            content = await fs.readFile(source);
            if (content.byteLength > MAX_TESTDATA_CONFIG_BYTES) throw configTooLargeError();
        } else {
            content = await readStream(source);
        }
    } catch (error) {
        if (typeof source === 'string' && isMissingUploadFile(error)) {
            throw new ValidationError('file', null, localizedErrorText`The uploaded file is no longer available. Choose it again and retry.`);
        }
        throw error;
    }
    let parsed: unknown;
    try {
        parsed = yaml.load(content.toString('utf8'));
    } catch (error) {
        throw new ValidationError('config', null, localizedErrorText`配置 YAML 无法解析：${error.message}`);
    }
    if (!isRecord(parsed)) {
        throw new ValidationError('config', null, localizedErrorText`配置 YAML 必须是对象`);
    }
    if (typeof parsed.type === 'string' && ['objective', 'fill_function', 'program_fill', 'function'].includes(parsed.type)) {
        throw new ValidationError(
            'config',
            null,
            localizedErrorText`复合客观题与结构化代码题配置不能通过 config.yaml 创建，请从创建题目页选择独立题型`,
        );
    }
    assertValidSubtaskConfig(parsed);
    return { content, config: parsed };
}
