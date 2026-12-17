/**
 * Pure lightweight language metadata and record entry types shared by
 * problem detail, records, and KryptonIDE without pulling in CodeMirror.
 */

export type IdeLangGrammar =
  | 'cpp'
  | 'python'
  | 'java'
  | 'javascript'
  | 'rust'
  | 'go'
  | 'yaml'
  | 'json'
  | 'plain';

export interface LangEntry {
  label: string;
  grammar: IdeLangGrammar;
}

export interface RecordEntry {
  rid: string;
  url: string;
  lang: string;
  status: number;
  time?: number;
  memory?: number;
  score?: number;
  timestamp: number;
}

const LANGUAGES: Record<string, LangEntry> = {
  // Non-submission "config / data" languages used by file editing dialogs.
  // These don't correspond to Hydro submit langs; passing the id to KryptonIDE
  // simply enables syntax highlighting.
  yaml: { label: 'YAML', grammar: 'yaml' },
  yml: { label: 'YAML', grammar: 'yaml' },
  json: { label: 'JSON', grammar: 'json' },
  txt: { label: 'Text', grammar: 'plain' },
  // Submission languages below
  'cc.cc20': { label: 'C++20', grammar: 'cpp' },
  'cc.cc17': { label: 'C++17', grammar: 'cpp' },
  'cc.cc14': { label: 'C++14', grammar: 'cpp' },
  'cc.cc11': { label: 'C++11', grammar: 'cpp' },
  cc: { label: 'C++', grammar: 'cpp' },
  c: { label: 'C', grammar: 'cpp' },
  py3: { label: 'Python 3', grammar: 'python' },
  py: { label: 'Python', grammar: 'python' },
  java: { label: 'Java', grammar: 'java' },
  js: { label: 'JavaScript', grammar: 'javascript' },
  go: { label: 'Go', grammar: 'go' },
  rs: { label: 'Rust', grammar: 'rust' },
  pas: { label: 'Pascal', grammar: 'plain' },
  rb: { label: 'Ruby', grammar: 'plain' },
  cs: { label: 'C#', grammar: 'plain' },
  hs: { label: 'Haskell', grammar: 'plain' },
  php: { label: 'PHP', grammar: 'plain' },
  kt: { label: 'Kotlin', grammar: 'plain' },
};

export const IDE_LANGUAGE_IDS: readonly string[] = Object.keys(LANGUAGES);

/**
 * Cached longest-first key list for `getLangEntry`'s prefix fallback.
 * Computed once on first access — `LANGUAGES` is module-scoped const.
 */
let LANG_KEYS_DESC: string[] | null = null;
function langKeysDesc(): string[] {
  LANG_KEYS_DESC ||= Object.keys(LANGUAGES).sort((a, b) => b.length - a.length);
  return LANG_KEYS_DESC;
}

/**
 * Pretty labels for the Hydro language-id "modifier" suffix — the bit
 * tacked onto a base variant id to indicate a compile flag or toolchain.
 * `cc.cc14o2` → base `cc.cc14` + modifier `o2` → label "C++14 (O2)".
 */
const MODIFIER_LABELS: Record<string, string> = {
  o2: ' (O2)',
  o3: ' (O3)',
  gcc: ' (GCC)',
  clang: ' (Clang)',
  msvc: ' (MSVC)',
  fpc: ' (Free Pascal)',
  pp: ' (Free Pascal)',
};

function decorateLabel(baseLabel: string, modifier: string): string {
  if (!modifier) return baseLabel;
  const key = modifier.toLowerCase().replace(/^[._-]+/, '');
  return baseLabel + (MODIFIER_LABELS[key] ?? ` (${key})`);
}

/**
 * Look up the display label and grammar family for a Hydro language id.
 *
 * Hydro uses `{family}.{variant}[modifier]` naming. The `variant` may
 * carry a compile-flag suffix appended directly to the version token,
 * e.g. `cc.cc14o2` (C++14 with -O2) or `cc.cc20gcc` (force g++).
 * The `LANGUAGES` registry only lists the bare versions because the
 * compile flag doesn't change the *grammar*. To get a useful menu
 * label we inherit the base entry's grammar but synthesise the label
 * as `{base.label} ({modifier})`, so listing `cc.cc14` and `cc.cc14o2`
 * side by side shows "C++14" and "C++14 (O2)" respectively.
 */
export function getLangEntry(id: string): LangEntry {
  if (LANGUAGES[id]) return LANGUAGES[id];
  for (const key of langKeysDesc()) {
    if (id.startsWith(key) && id !== key) {
      const base = LANGUAGES[key];
      const modifier = id.slice(key.length);
      return {
        label: decorateLabel(base.label, modifier),
        grammar: base.grammar,
      };
    }
  }
  // Last-ditch: try the `{family}` segment (e.g. an unknown variant
  // like `cc.something_exotic` still picks up the cc highlighter).
  const dotIdx = id.indexOf('.');
  if (dotIdx > 0) {
    const family = id.slice(0, dotIdx);
    if (LANGUAGES[family]) {
      return {
        label: id, // unknown variant — show the raw id so the user can tell which
        grammar: LANGUAGES[family].grammar,
      };
    }
  }
  return { label: id, grammar: 'plain' };
}
