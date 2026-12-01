import type { Tdoc } from '../interface';

export type PracticeSettingLangs = Record<string, {
    disabled?: boolean;
    hidden?: boolean;
    remote?: unknown;
    validAs?: Record<string, unknown>;
    pretest?: string | boolean;
    display?: string;
} | undefined>;

export function parseDomainLangs(langs: unknown): string[] {
    return typeof langs === 'string'
        ? langs.split(',').map((name) => name.trim()).filter(Boolean)
        : [];
}

function matchesLangRange(lang: string, language: { validAs?: Record<string, unknown> }, range: readonly string[]): boolean {
    return range.some((name) => name === lang || lang.startsWith(`${name}.`) || Boolean(language.validAs?.[name]));
}

export function practiceLangAllowed(
    lang: string,
    settingLangs: PracticeSettingLangs,
    cfg: Record<string, any> | null | undefined,
    tdoc: Pick<Tdoc, 'langs'>,
    domainDoc: object | null | undefined,
    structured = false,
): boolean {
    const language = settingLangs[lang];
    if (!language || language.disabled) return false;
    const domainLangs = parseDomainLangs(domainDoc && 'langs' in domainDoc ? domainDoc.langs : undefined);
    if (Array.isArray(cfg?.langs) && cfg.langs.length && !matchesLangRange(lang, language, cfg.langs)) return false;
    if (Array.isArray(tdoc.langs) && tdoc.langs.length && !matchesLangRange(lang, language, tdoc.langs)) return false;
    if (domainLangs.length && !matchesLangRange(lang, language, domainLangs)) return false;
    if (!structured && cfg?.type === 'remote_judge') {
        const sub = cfg.subType;
        if (typeof sub !== 'string' || !sub || (lang !== sub && !lang.startsWith(`${sub}.`) && !language.validAs?.[sub])) return false;
    } else if (language.remote) {
        return false;
    }
    if (language.hidden) {
        const explicitProblem = Array.isArray(cfg?.langs) && cfg.langs.includes(lang);
        const explicitSet = Array.isArray(tdoc.langs) && tdoc.langs.includes(lang);
        const explicitDomain = domainLangs.includes(lang);
        if (!explicitProblem && !explicitSet && !explicitDomain) return false;
    }
    return true;
}
