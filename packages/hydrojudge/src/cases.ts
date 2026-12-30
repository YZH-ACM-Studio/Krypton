import path from 'path';
import { convertIniConfig, DetailType, LangConfig, normalizeSubtasks, ProblemConfigFile, readSubtasksFromFiles, SubtaskDependencyError, SubtaskIdError } from '@hydrooj/common';
import { readYamlCases, selectProblemConfigFilename } from '@hydrooj/common/cases';
import { changeErrorType, fs, yaml } from '@hydrooj/utils';
import { getConfig } from './config';
import { FormatError, SystemError } from './error';
import { NextFunction, ParsedConfig } from './interface';
import { ensureFile, parseMemoryMB } from './utils';

const DETAIL_RANK: Readonly<Record<DetailType, number>> = {
    none: 0,
    case: 1,
    full: 2,
};

export function normalizeDetail(value: unknown): DetailType | undefined {
    if (value === true) return 'full';
    if (value === false) return 'case';
    if (value === 'none' || value === 'case' || value === 'full') return value;
    return undefined;
}

export function strictestDetail(first: unknown, second: unknown): DetailType | undefined {
    const a = normalizeDetail(first);
    const b = normalizeDetail(second);
    if (a && b) return DETAIL_RANK[a] <= DETAIL_RANK[b] ? a : b;
    return a ?? b;
}

function isValidConfig(config) {
    if (config.type !== 'objective' && config.count > (getConfig('testcases_max') || 100)) {
        throw new FormatError('Too many testcases. Cancelled.');
    }
    if (config.type === 'communication') {
        config.num_processes ??= 2;
        if (!Number.isInteger(config.num_processes) || config.num_processes <= 0) {
            throw new FormatError('Number of processes must be a positive integer for communication type.');
        }
        if (config.num_processes > getConfig('processLimit')) {
            throw new FormatError('Number of processes larger than processLimit');
        }
    }
    const time = (config.num_processes || 1) * Math.sum(...config.subtasks.flatMap((subtask) => subtask.cases.map((c) => c.time)));
    if (time > (getConfig('total_time_limit') || 60) * 1000) {
        throw new FormatError('Total time limit longer than {0}s. Cancelled.', [+getConfig('total_time_limit') || 60]);
    }
    const memMax = Math.max(...config.subtasks.flatMap((subtask) => subtask.cases.map((c) => c.memory)));
    if (memMax > parseMemoryMB(getConfig('memoryMax'))) throw new FormatError('Memory limit larger than memory_max');
    if (!['default', 'strict'].includes(config.checker_type || 'default') && !config.checker) {
        throw new FormatError('You did not specify a checker.');
    }
    if (config.type === 'interactive' && !config.interactor) {
        throw new FormatError('Interactive problems require an interactor.');
    }
    if (config.multi_pass) {
        const problemType = config.type || 'default';
        if (!Number.isInteger(config.multi_pass) || config.multi_pass < 2 || config.multi_pass > 20) {
            throw new FormatError('Multi Pass must be between 2 and 20.');
        }
        if (!['default', 'interactive'].includes(problemType)) {
            throw new FormatError('Multi Pass only supported on default and interactive problems.');
        }
        if (problemType === 'default' && !['testlib', 'kattis'].includes(config.checker_type)) {
            throw new FormatError('Multi Pass on default problems requires a testlib or kattis checker.');
        }
    }
}

async function collectFiles(folder: string, files: string[]) {
    await Promise.all(
        ['input', 'output'].map(async (t) => {
            if (await fs.pathExists(path.resolve(folder, t))) {
                const f = await fs.readdir(path.resolve(folder, t));
                files.push(...f.map((i) => `${t}/${i}`));
            }
        }),
    );
    return files;
}

interface Args {
    next: NextFunction;
    key: string;
    isSelfSubmission: boolean;
    trusted: boolean;
    lang: string;
    langConfig?: LangConfig;
}

export default async function readCases(folder: string, cfg: ProblemConfigFile = {}, args: Args): Promise<ParsedConfig> {
    const iniConfig = path.resolve(folder, 'config.ini');
    const files = await fs.readdir(folder);
    const yamlConfig = selectProblemConfigFilename(files, (names) => new FormatError('Multiple testdata configurations: {0}', [names.join(', ')]));
    const callerDetail = normalizeDetail(cfg.detail);
    const config: Record<string, any> = {
        checker_type: 'default',
        count: 0,
        subtasks: [],
        judge_extra_files: [],
        user_extra_files: [],
        ...cfg,
    };
    try {
        if (yamlConfig) {
            Object.assign(config, yaml.load(await fs.readFile(path.resolve(folder, yamlConfig), 'utf-8')));
        } else if (fs.existsSync(iniConfig)) {
            Object.assign(config, convertIniConfig(await fs.readFile(iniConfig, 'utf-8')));
        }
    } catch (e) {
        throw changeErrorType(e, FormatError);
    }
    const timeRate = +(config.time_limit_rate?.[args.lang] || args.langConfig?.time_limit_rate || 1) || 1;
    const memoryRate = +(config.memory_limit_rate?.[args.lang] || args.langConfig?.memory_limit_rate || 1) || 1;
    const checkFile = ensureFile(folder);
    const result = await readYamlCases(config, checkFile).catch((e) => {
        throw changeErrorType(e, FormatError);
    });
    result.count = Object.keys(result.answers || {}).length || Math.sum((result.subtasks || []).map((s) => s.cases?.length ?? 0));
    if (!result.count) {
        try {
            result.subtasks = readSubtasksFromFiles(await collectFiles(folder, files), result);
            result.count = Math.sum(result.subtasks.map((i) => i.cases.length));
            if (args.isSelfSubmission) args.next?.({ message: { message: 'Found {0} testcases.', params: [result.count] } });
        } catch (e) {
            if (e instanceof SubtaskIdError) throw changeErrorType(e, FormatError);
            throw new SystemError('Cannot parse testdata.', [e.message, ...(e.params || [])]);
        }
    }
    result.detail = strictestDetail(callerDetail, result.detail) ?? 'full';
    try {
        result.subtasks = normalizeSubtasks(result.subtasks || [], checkFile, config.time, config.memory, false, timeRate, memoryRate);
    } catch (error) {
        if (error instanceof SubtaskIdError || error instanceof SubtaskDependencyError) throw changeErrorType(error, FormatError);
        throw error;
    }
    if (result.key && args.key !== result.key) throw new FormatError('Incorrect secret key');
    if (!result.key && !args.trusted) isValidConfig(result);
    return result;
}
