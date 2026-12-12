import { type ProblemConfigFile, ProblemType } from '@hydrooj/common';
import { builtinCheckerPath, isProblemConfigFilename, selectProblemConfigFilename, sourceLanguageIds } from '@hydrooj/common/cases';
import { localizedErrorText, ValidationError } from '../error';

interface NamedFile {
    name: string;
}

export function testdataConfigName(files: readonly NamedFile[]): string | undefined {
    return selectProblemConfigFilename(files.map((file) => file.name), (names) =>
        new ValidationError('config', null, localizedErrorText`测试数据中存在多份配置，请只保留一份：${names.join('、')}`));
}

/** Config uploads replace the current file, including a legacy spelling. */
export function testdataUploadName(files: readonly NamedFile[], name: string): string {
    return isProblemConfigFilename(name) ? testdataConfigName(files) ?? 'config.yaml' : name;
}

export function assertProblemFileRename(files: readonly NamedFile[], from: string[], to: string[], type: 'testdata' | 'additional_file') {
    // Renames run in order. A target must never replace a later source.
    const reserved = new Set(from);
    if (reserved.size !== from.length) throw new ValidationError('files');
    for (const file of files) reserved.add(file.name);
    const configs = type === 'testdata' ? files.filter((file) => isProblemConfigFilename(file.name)) : [];
    for (const [index, name] of to.entries()) {
        if (!name) throw new ValidationError('newNames');
        if (name === from[index]) continue;
        if (reserved.has(name)) throw new ValidationError('newNames', null, localizedErrorText`目标文件名已存在：${name}`);
        reserved.add(name);
        if (type === 'testdata' && isProblemConfigFilename(name)) {
            configs.push({ name });
            testdataConfigName(configs.filter((file) => file.name !== from[index]));
        }
    }
}

/** Compare final storage paths, retaining both source names for the importer. */
export function assertDistinctFileTargets(files: readonly { name: string; source: string }[]) {
    const targets = new Map<string, string>();
    for (const { name, source } of files) {
        const target = name.trim();
        if (!target) throw new ValidationError('filename');
        const existing = targets.get(target);
        if (existing !== undefined) {
            throw new ValidationError('files', null, localizedErrorText`文件 ${existing} 与 ${source} 的保存名称相同：${target}`);
        }
        targets.set(target, source);
    }
}

export function applyImportedValidator(
    config: ProblemConfigFile,
    role: 'checker' | 'interactor',
    files: readonly string[],
    testdata: readonly NamedFile[],
    langs: Record<string, unknown>,
) {
    const declared = config[role];
    if (declared !== undefined) {
        const name = typeof declared === 'string' ? declared : declared?.file;
        const builtin = role === 'checker' && typeof name === 'string' && builtinCheckerPath(name);
        if (!builtin && !testdata.some((file) => file.name === name)) {
            throw new ValidationError('config', null, localizedErrorText`配置指定的 ${role} 入口文件不存在：${name}`);
        }
    } else {
        const candidates = files.filter((name) =>
            sourceLanguageIds(name).some((lang) => Object.hasOwn(langs, lang) || (lang === 'cpp' && Object.hasOwn(langs, 'cc'))));
        if (candidates.length !== 1) {
            throw new ValidationError('config', null, localizedErrorText`无法唯一确定 ${role} 入口，请在配置中指定。文件：${files.join('、')}`);
        }
        config[role] = candidates[0];
    }
    if (role === 'checker') config.checker_type ??= 'testlib';
    else config.type ??= ProblemType.Interactive;
    const headers = files.filter((name) => /\.(?:h|hpp|hh|hxx|inc|inl)$/i.test(name));
    if (headers.length) config.judge_extra_files = [...new Set([...(config.judge_extra_files ?? []), ...headers])];
}
