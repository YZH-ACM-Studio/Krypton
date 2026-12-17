import { load } from 'js-yaml';
import { addJudgeScores, normalizeSubtasks, ProblemConfigFile, readSubtasksFromFiles } from '@hydrooj/common';
import { readYamlCases } from '@hydrooj/common/cases';
import { parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import type { ProblemConfig } from '../interface';
import { clientProblemConfig, clientQuestions } from './problem-config';

export async function parseConfig(config: string | ProblemConfigFile = {}, files: string[]) {
    const cfg: ProblemConfigFile =
        typeof config === 'string' ? await readYamlCases(load(config || '{}') as Record<string, any>) : await readYamlCases(config);
    const result: ProblemConfig = {
        count: Object.keys(cfg.answers || {}).length || Math.sum((cfg.subtasks || []).map((s) => s.cases?.length ?? 0)),
        memoryMin: Number.MAX_SAFE_INTEGER,
        memoryMax: 0,
        timeMin: Number.MAX_SAFE_INTEGER,
        timeMax: 0,
        type: cfg.type || 'default',
        maxScore: 100,
        hackable: cfg.validator && cfg.checker && !['default', 'strict'].includes(cfg.checker_type),
    };
    if (cfg.time != null) result.time = cfg.time as unknown as number;
    if (cfg.memory != null) result.memory = cfg.memory as unknown as number;
    if (cfg.time_limit_rate && typeof cfg.time_limit_rate === 'object') {
        const rates: Record<string, number> = {};
        for (const [key, value] of Object.entries(cfg.time_limit_rate)) {
            const rate = Number(value);
            if (Number.isFinite(rate) && rate > 0) rates[key] = rate;
        }
        if (Object.keys(rates).length) result.time_limit_rate = rates;
    }
    if (cfg.memory_limit_rate && typeof cfg.memory_limit_rate === 'object') {
        const rates: Record<string, number> = {};
        for (const [key, value] of Object.entries(cfg.memory_limit_rate)) {
            const rate = Number(value);
            if (Number.isFinite(rate) && rate > 0) rates[key] = rate;
        }
        if (Object.keys(rates).length) result.memory_limit_rate = rates;
    }
    if (cfg.subType) result.subType = cfg.subType;
    if (cfg.target) result.target = cfg.target;
    if (result.type === 'objective') {
        // 学生端结构化渲染用的题目描述符（**无标准答案**，PLAN P3.2 Rev.11）；
        // options 兼容既有考试页消费点 pdoc.config.options[questionKey]。
        result.questions = clientQuestions(cfg);
        const options: Record<string, string[]> = {};
        for (const q of result.questions) if (q.choices) options[q.key] = q.choices;
        if (Object.keys(options).length) result.options = options;
    } else if (['program_fill', 'function'].includes(result.type)) {
        const client = clientProblemConfig(cfg);
        result.template = client.template;
        if (result.type === 'program_fill') result.mode = client.mode;
    }
    const subtasks = result.count ? cfg.subtasks || [] : readSubtasksFromFiles(files, cfg);
    result.count ||= Math.sum(subtasks.map((i) => i.cases.length));
    const normalizedSubtasks = normalizeSubtasks(subtasks as any, (i) => i, cfg.time, cfg.memory);
    if (normalizedSubtasks.length) {
        result.maxScore = normalizedSubtasks.reduce((sum, subtask) => addJudgeScores(sum, subtask.score), 0);
        for (const subtask of normalizedSubtasks) {
            result.memoryMax = Math.max(result.memoryMax, ...subtask.cases.map((i) => parseMemoryMB(i.memory)));
            result.memoryMin = Math.min(result.memoryMin, ...subtask.cases.map((i) => parseMemoryMB(i.memory)));
            result.timeMax = Math.max(result.timeMax, ...subtask.cases.map((i) => parseTimeMS(i.time)));
            result.timeMin = Math.min(result.timeMin, ...subtask.cases.map((i) => parseTimeMS(i.time)));
        }
    } else if (result.type === 'objective' && result.questions?.length) {
        result.maxScore = Math.sum(result.questions.map((question) => question.score));
    } else {
        if (cfg.time) result.timeMax = result.timeMin = cfg.time as unknown as number;
        if (cfg.memory) result.memoryMax = result.memoryMin = cfg.memory as unknown as number;
    }
    if (result.memoryMax < result.memoryMin) result.memoryMax = result.memoryMin = 256;
    if (result.timeMax < result.timeMin) result.timeMax = result.timeMin = 1000;
    if (cfg.langs) result.langs = cfg.langs;
    if (cfg.redirect) result.redirect = cfg.redirect.split('/', 2) as any;
    if (cfg.filename && result.type === 'default') result.subType = cfg.filename;
    return result;
}
