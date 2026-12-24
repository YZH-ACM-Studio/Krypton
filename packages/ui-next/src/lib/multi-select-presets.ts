/**
 * Shared language presets for `<MultiSelect>` consumers.
 *
 * Languages are the Hydro submit ids used by contest, homework, and problem
 * editors. O2 entries match `setting.yaml` (`cc.cc20o2` and the older
 * standards, including C++98). Labels match `getLangEntry`.
 */

export interface LangOption {
  value: string;
  label: string;
}

export const COMMON_LANG_OPTIONS: LangOption[] = [
  { value: 'cc.cc20', label: 'C++20' },
  { value: 'cc.cc20o2', label: 'C++20 (O2)' },
  { value: 'cc.cc17', label: 'C++17' },
  { value: 'cc.cc17o2', label: 'C++17 (O2)' },
  { value: 'cc.cc14', label: 'C++14' },
  { value: 'cc.cc14o2', label: 'C++14 (O2)' },
  { value: 'cc.cc11', label: 'C++11' },
  { value: 'cc.cc11o2', label: 'C++11 (O2)' },
  { value: 'cc.cc98o2', label: 'C++98 (O2)' },
  { value: 'cc', label: 'C++ (default)' },
  { value: 'c', label: 'C' },
  { value: 'py.py3', label: 'Python 3' },
  { value: 'py.pypy3', label: 'PyPy3' },
  { value: 'py', label: 'Python' },
  { value: 'java', label: 'Java' },
  { value: 'kt.jvm', label: 'Kotlin/JVM' },
  { value: 'go', label: 'Go' },
  { value: 'rs', label: 'Rust' },
  { value: 'js', label: 'JavaScript' },
  { value: 'pas', label: 'Pascal' },
  { value: 'cs', label: 'C#' },
  { value: 'php', label: 'PHP' },
  { value: 'rb', label: 'Ruby' },
  { value: 'hs', label: 'Haskell' },
  { value: 'bash', label: 'Bash' },
];

export const LANG_LABEL_MAP = Object.fromEntries(COMMON_LANG_OPTIONS.map((o) => [o.value, o.label])) as Record<string, string>;

/** Resolve a list of lang ids to LangOption — unknown ids fall back to id-as-label. */
export function resolveLangs(ids: string[]): LangOption[] {
  return ids.filter(Boolean).map((id) => ({ value: id, label: LANG_LABEL_MAP[id] || id }));
}
