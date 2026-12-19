import fs from 'node:fs';
import path from 'node:path';
import { findFileSync, parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import { CompilableSource, ProblemConfigFile } from './types';

let builtinCheckerMap: ReadonlyMap<string, string> | null = null;

function getBuiltinCheckerMap(): ReadonlyMap<string, string> {
    if (builtinCheckerMap) return builtinCheckerMap;
    const entries = new Map<string, string>();
    const dir = findFileSync('@hydrooj/hydrojudge/vendor/testlib/checkers', false);
    if (dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.name.endsWith('.cpp')) continue;
            const fullPath = path.resolve(dir, entry.name);
            if (!entry.isFile() && (!entry.isSymbolicLink() || !fs.statSync(fullPath).isFile())) continue;
            const checkerName = entry.name.slice(0, -4);
            if (checkerName && !checkerName.includes('.') && !checkerName.includes('/') && !checkerName.includes('\\')) {
                entries.set(checkerName, fullPath);
            }
        }
    }
    builtinCheckerMap = entries;
    return builtinCheckerMap;
}

export function isProblemConfigFilename(name: string): boolean {
    return /^config\.ya?ml$/i.test(name);
}

export function selectProblemConfigFilename(names: readonly string[], conflict: (names: string[]) => Error): string | undefined {
    const configs = names.filter(isProblemConfigFilename);
    if (configs.length > 1) throw conflict(configs);
    return configs[0];
}

export function builtinCheckerPath(name: string): string | null {
    if (typeof name !== 'string' || !name || name.includes('.') || name.includes('/') || name.includes('\\')) {
        return null;
    }
    return getBuiltinCheckerMap().get(name) ?? null;
}

export function sourceLanguageIds(file: string): string[] {
    const parts = file.replace('@', '.').split('.');
    return parts.slice(1).map((_, i) => parts.slice(i + 1).join('.')).reverse();
}

// eslint-disable-next-line ts/no-unused-vars
export async function readYamlCases(cfg: ProblemConfigFile = {}, checkFile = (s: CompilableSource, errMsg: string) => s) {
    const config: any = {
        checker_type: cfg.checker_type || 'default',
        judge_extra_files: [],
        user_extra_files: [],
    };
    const checkFileWithLang = (s: CompilableSource, errMsg: string) => {
        if (typeof s === 'string') return { lang: 'auto', file: checkFile(s, errMsg) };
        return { lang: s.lang || 'auto', file: checkFile(s.file, errMsg) };
    };
    if (cfg.type === 'objective') {
        if (cfg.checker || cfg.interactor || cfg.validator) {
            throw new Error('You cannot use checker, interactor or validator for objective questions');
        }
    } else {
        if (cfg.checker) {
            const checker = typeof cfg.checker === 'string' ? { file: cfg.checker, lang: 'auto' } : cfg.checker;
            const builtin = builtinCheckerPath(checker.file);
            config.checker = builtin ? { lang: checker.lang || 'auto', file: builtin } : checkFileWithLang(checker, 'Cannot find checker {0}.');
        }
        if (cfg.interactor) config.interactor = checkFileWithLang(cfg.interactor, 'Cannot find interactor {0}.');
        if (cfg.manager) config.manager = checkFileWithLang(cfg.manager, 'Cannot find Manager {0}.');
        if (cfg.validator) config.validator = checkFileWithLang(cfg.validator, 'Cannot find validator {0}.');
        for (const n of ['judge', 'user']) {
            const conf = cfg[`${n}_extra_files`];
            if (!conf) continue;
            if (conf instanceof Array) {
                config[`${n}_extra_files`] = conf.map((file) => checkFile(file, `Cannot find ${n} extra file {0}.`));
            } else throw new Error(`Invalid ${n}_extra_files config.`);
        }
    }
    if (cfg.cases?.length) {
        config.subtasks = [
            {
                cases: cfg.cases,
                type: 'sum',
            },
        ];
    }
    if (cfg.time) config.time = parseTimeMS(cfg.time);
    if (cfg.memory) config.memory = parseMemoryMB(cfg.memory);
    return Object.assign(cfg, config);
}
