/**
 * KryptonIDE — Full-featured code editor built on CodeMirror 6.
 *
 * Features:
 *  - Syntax highlighting for C/C++, Python, Java, JavaScript, Go, Rust
 *  - Language selector with per-problem filtering
 *  - Submit (F10) and Run/Pretest (F9) with inline fetch
 *  - Collapsible pretest input panel
 *  - Pretest result dialog
 *  - Settings dialog (left-right category split)
 *  - Code caching to localStorage
 *  - Fullscreen toggle
 *  - Configurable font size, tab size, word wrap, and font
 *  - Editor colors follow the app color mode
 */

import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type Ref } from 'react';

import { Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentUnit, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { lintKeymap } from '@codemirror/lint';

import {
  getLangEntry,
  IDE_LANGUAGE_IDS,
  type IdeLangGrammar,
  type LangEntry,
  type RecordEntry,
} from '@/lib/ide-langs';

import { cn } from '@/lib/cn';
import { useColorMode } from '@/lib/use-color-mode';
import { clipboardTextHasContent, readAlternatePlainText } from '@/lib/clipboard-text';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { readProblemSubmission, sameOriginSubmissionUrl, UNCONFIRMED_SUBMISSION } from '@/lib/problem-submission';
import {
  isTerminalJudgeStatus,
  parseRecordResponse,
} from '@/lib/pretest-results';
import { READ_ONLY_CODE_EXTENSIONS, resolveReadOnlyCodeLanguage } from '@/lib/readonly-code-policy';
import { Button } from '@/components/ui/button';
import { confirmDialog, Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Kbd } from '@/components/ui/display';
import { Popover } from '@/components/ui/menu';
import { MiniTabs } from '@/components/ui/mini-tabs';
import { ScrollArea } from '@/components/ui/scroll-area';
import { SimpleSelect } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  FileUp,
  History,
  Loader2,
  Maximize2,
  Minus,
  Minimize2,
  Play,
  Plus,
  Printer,
  RotateCcw,
  Send,
  Settings2,
  Terminal,
} from 'lucide-react';
import type { SampleCase } from '@/lib/samples';
import { IdePretestPanel, useIdePretest, type IdePretestHandle } from './ide-pretest-panel';
export { getStatus, PretestResultInline } from './ide-pretest-panel';
export { getLangEntry, type LangEntry, type RecordEntry };

/* ================================================================== */
/*  Dynamic CodeMirror language loaders                                */
/* ================================================================== */

const loadedLangFactories = new Map<IdeLangGrammar, () => Extension>();
const pendingLangFactories = new Map<IdeLangGrammar, Promise<() => Extension>>();

function loadLangFactory(grammar: IdeLangGrammar): Promise<() => Extension> {
  const ready = loadedLangFactories.get(grammar);
  if (ready) return Promise.resolve(ready);
  const pending = pendingLangFactories.get(grammar);
  if (pending) return pending;

  let loader: Promise<() => Extension>;
  switch (grammar) {
    case 'cpp':
      loader = import('@codemirror/lang-cpp').then((mod) => mod.cpp);
      break;
    case 'python':
      loader = import('@codemirror/lang-python').then((mod) => mod.python);
      break;
    case 'java':
      loader = import('@codemirror/lang-java').then((mod) => mod.java);
      break;
    case 'javascript':
      loader = import('@codemirror/lang-javascript').then((mod) => mod.javascript);
      break;
    case 'rust':
      loader = import('@codemirror/lang-rust').then((mod) => mod.rust);
      break;
    case 'go':
      loader = import('@codemirror/lang-go').then((mod) => mod.go);
      break;
    case 'yaml':
      loader = import('@codemirror/lang-yaml').then((mod) => mod.yaml);
      break;
    case 'json':
      loader = import('@codemirror/lang-json').then((mod) => mod.json);
      break;
    case 'plain':
      loader = Promise.resolve(() => []);
      break;
  }

  const tracked = loader
    .then((factory) => {
      loadedLangFactories.set(grammar, factory);
      if (pendingLangFactories.get(grammar) === tracked) {
        pendingLangFactories.delete(grammar);
      }
      return factory;
    })
    .catch((error: unknown) => {
      if (pendingLangFactories.get(grammar) === tracked) {
        pendingLangFactories.delete(grammar);
      }
      throw error;
    });

  pendingLangFactories.set(grammar, tracked);
  return tracked;
}

/* ================================================================== */
/*  Themes                                                             */
/* ================================================================== */

/** Syntax colors match `styles.css` `.hljs-*` tokens. */
const kryptonHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--brand-fg)' },
  { tag: [tags.string, tags.regexp, tags.special(tags.string), tags.inserted], color: 'var(--success-fg)' },
  { tag: [tags.number, tags.literal, tags.bool], color: 'var(--orange-fg)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--info-fg)' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--violet-fg)' },
  { tag: [tags.propertyName, tags.variableName, tags.attributeName], color: 'var(--warning-fg)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.quote], color: 'var(--fg-subtle)' },
  { tag: tags.meta, color: 'var(--fg-muted)' },
  { tag: [tags.deleted, tags.invalid], color: 'var(--danger-fg)' },
]);

const editorThemeCache = new Map<string, Extension>();

function supportsOklchColorMix(): boolean {
  return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('color', 'color-mix(in oklch, white, black)');
}

/** `isDark` selects CodeMirror chrome; painted colors stay on CSS variables. */
export function kryptonEditorTheme(isDark: boolean): Extension {
  const hasColorMix = supportsOklchColorMix();
  const cacheKey = `${isDark ? 'dark' : 'light'}:${hasColorMix ? 'mix' : 'fallback'}`;
  const cached = editorThemeCache.get(cacheKey);
  if (cached) return cached;
  const activeLineBackground = hasColorMix
    ? 'color-mix(in oklch, var(--surface-hover) 40%, transparent)'
    // ds-allow DS003: Chrome < 111 不支持 color-mix，降级半透明当前行高亮
    : isDark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(15, 23, 42, 0.035)';
  const theme: Extension = [
    EditorView.theme(
      {
        '&': { backgroundColor: 'var(--surface)', color: 'var(--fg)' },
        '.cm-gutters': {
          backgroundColor: 'var(--surface-sunken)',
          color: 'var(--fg-subtle)',
          borderRight: '1px solid var(--line)',
        },
        '.cm-activeLineGutter': { backgroundColor: 'var(--surface-hover)' },
        '.cm-activeLine': { backgroundColor: activeLineBackground },
        '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)' },
        '& .cm-selectionBackground, ::selection': {
          backgroundColor: 'var(--selection)',
        },
        // Base theme paints the focused selection at (0, 5, 0). Match that path so the token wins.
        '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
          backgroundColor: 'var(--selection)',
        },
        '&.cm-focused .cm-matchingBracket': { backgroundColor: 'var(--brand-soft)' },
        '& .cm-foldPlaceholder': {
          backgroundColor: 'var(--surface-sunken)',
          border: '1px solid var(--line)',
          color: 'var(--fg-subtle)',
        },
      },
      // ds-allow DS010: CodeMirror theme flag, not a Tailwind dark: variant
      { dark: isDark },
    ),
    syntaxHighlighting(kryptonHighlightStyle),
  ];
  editorThemeCache.set(cacheKey, theme);
  return theme;
}

/* ================================================================== */
/*  IDE config persistence                                             */
/* ================================================================== */

interface IdeConfig {
  fontSize: number;
  tabSize: number;
  wordWrap: boolean;
  fontFamily: string;
}

const IDE_CONFIG_KEY = 'krypton:ide-config';
const LANG_KEY = 'krypton:ide-lang';
const FONT_SIZE_OPTIONS = [12, 13, 14, 15, 16, 18, 20, 22, 24];
const FONT_OPTIONS = ['JetBrains Mono', 'Fira Code', 'Cascadia Code', 'SF Mono', 'Menlo', 'Consolas'];
const POLL_BASE_INTERVAL_MS = 1000;
const POLL_MAX_BACKOFF_MS = 16000;
const MAX_POLL_ATTEMPTS = 120;
const MAX_CONSECUTIVE_POLL_FAILURES = 5;
const FATAL_POLL_STATUSES = new Set([401, 403, 404]);

const DEFAULT_CONFIG: IdeConfig = {
  fontSize: 14,
  tabSize: 4,
  wordWrap: false,
  fontFamily: 'JetBrains Mono',
};

const editorTypographyThemeCache = new Map<string, Extension>();

function normalizeEditorFontSize(fontSize: number): number {
  if (FONT_SIZE_OPTIONS.includes(fontSize)) return fontSize;
  if (Number.isFinite(fontSize)) return Math.min(24, Math.max(12, Math.round(fontSize)));
  return DEFAULT_CONFIG.fontSize;
}

function normalizeEditorFontFamily(fontFamily: string | undefined): string {
  return typeof fontFamily === 'string' && FONT_OPTIONS.includes(fontFamily) ? fontFamily : DEFAULT_CONFIG.fontFamily;
}

function kryptonEditorTypographyTheme(fontSize: number, fontFamily: string): Extension {
  const normalizedFontSize = normalizeEditorFontSize(fontSize);
  const normalizedFontFamily = normalizeEditorFontFamily(fontFamily);
  const cacheKey = `${normalizedFontSize}:${normalizedFontFamily}`;
  const cached = editorTypographyThemeCache.get(cacheKey);
  if (cached) return cached;
  const fontCSS = `"${normalizedFontFamily}", "JetBrains Mono", "Fira Code", "SF Mono", "Cascadia Code", "Menlo", monospace`;
  /* Fix: make .cm-editor fill the container so ALL lines have background */
  const theme = EditorView.theme({
    '&': { height: '100%', fontSize: `${normalizedFontSize}px` },
    '.cm-scroller': { overflow: 'auto' },
    '.cm-content': { fontFamily: fontCSS },
    '.cm-gutters': { fontFamily: fontCSS },
  });
  editorTypographyThemeCache.set(cacheKey, theme);
  return theme;
}

function normalizeConfig(value: Partial<IdeConfig> = {}): IdeConfig {
  const fontSize = Number(value.fontSize);
  const tabSize = Number(value.tabSize);
  return {
    fontSize: FONT_SIZE_OPTIONS.includes(fontSize) ? fontSize : DEFAULT_CONFIG.fontSize,
    tabSize: [2, 4, 8].includes(tabSize) ? tabSize : DEFAULT_CONFIG.tabSize,
    wordWrap: typeof value.wordWrap === 'boolean' ? value.wordWrap : DEFAULT_CONFIG.wordWrap,
    fontFamily: normalizeEditorFontFamily(value.fontFamily),
  };
}

function loadConfig(): IdeConfig {
  try {
    const raw = localStorage.getItem(IDE_CONFIG_KEY);
    if (raw) return normalizeConfig(JSON.parse(raw));
  } catch {
    /* empty */
  }
  return { ...DEFAULT_CONFIG };
}

function saveConfig(c: IdeConfig) {
  try {
    localStorage.setItem(IDE_CONFIG_KEY, JSON.stringify(c));
  } catch {
    /* empty */
  }
}

/* ================================================================== */
/*  Status helpers                                                     */
/* ================================================================== */

/* ================================================================== */
/*  Small UI primitives (used only inside this file)                   */
/* ================================================================== */

function SettingRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <span className="text-sm">{label}</span>
      {children}
    </div>
  );
}

/* ================================================================== */
/*  Settings dialog                                                    */
/* ================================================================== */

function LanguageMenuList({
  langs,
  selectedLang,
  onSelect,
  onClose,
}: {
  langs: readonly string[];
  selectedLang: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = listRef.current;
    if (!root) return;
    const current = root.querySelector<HTMLButtonElement>('[data-selected="true"]') ?? root.querySelector('button');
    current?.focus();
  }, []);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
    const buttons = [...(listRef.current?.querySelectorAll('button') ?? [])];
    if (buttons.length === 0) return;
    event.preventDefault();
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' || (event.key === 'ArrowDown' && index < 0)
      ? 0
      : event.key === 'End' || (event.key === 'ArrowUp' && index < 0)
        ? buttons.length - 1
        : event.key === 'ArrowDown'
          ? (index + 1) % buttons.length
          : (index - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  return (
    <div ref={listRef} aria-label="编程语言" className="flex flex-col gap-0.5" onKeyDown={onKeyDown}>
      {langs.map((id) => {
        const entry = getLangEntry(id);
        const selected = id === selectedLang;
        return (
          <Button
            key={id}
            type="button"
            size="sm"
            variant={selected ? 'soft' : 'ghost'}
            data-selected={selected ? 'true' : undefined}
            onClick={() => {
              onSelect(id);
              onClose();
            }}
            className="w-full justify-start"
          >
            {selected ? <Check /> : null}
            <span className="min-w-0 truncate">{entry.label}</span>
            <span className="ml-auto shrink-0 text-2xs text-fg-subtle">{id}</span>
          </Button>
        );
      })}
    </div>
  );
}

function LanguageMenu({
  langs,
  selectedLang,
  label,
  onSelect,
}: {
  langs: readonly string[];
  selectedLang: string;
  label: string;
  onSelect: (id: string) => void;
}) {
  return (
    <Popover
      placement="bottom-start"
      className="p-1"
      trigger={({ ref, onClick, 'aria-expanded': expanded }) => (
        <Button ref={ref} type="button" variant="ghost" size="sm" aria-expanded={expanded} aria-haspopup="true" onClick={onClick}>
          <span className="max-w-24 truncate">{label}</span>
          <ChevronDown />
        </Button>
      )}
    >
      {(close) => <LanguageMenuList langs={langs} selectedLang={selectedLang} onSelect={onSelect} onClose={close} />}
    </Popover>
  );
}

function SettingsDialog({
  open,
  onOpenChange,
  config,
  onChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  config: IdeConfig;
  onChange: (c: IdeConfig) => void;
}) {
  const [tab, setTab] = useState<'editor' | 'appearance'>('editor');

  const categories = [
    { id: 'editor' as const, label: '编辑器' },
    { id: 'appearance' as const, label: '外观' },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" onClose={() => onOpenChange(false)}>
        <DialogHeader>
          <DialogTitle>IDE 设置</DialogTitle>
        </DialogHeader>
        <div className="space-y-5 p-5">
          <MiniTabs
            size="sm"
            aria-label="设置分类"
            value={tab}
            onValueChange={setTab}
            items={categories.map((cat) => ({ value: cat.id, label: cat.label }))}
          />
          <div className="space-y-5">
            {tab === 'editor' && (
              <>
                <SettingRow label="字号">
                  <SimpleSelect
                    value={String(config.fontSize)}
                    onValueChange={(v) => onChange({ ...config, fontSize: +v })}
                    size="sm"
                    className="w-auto min-w-24"
                    ariaLabel="字号"
                    options={FONT_SIZE_OPTIONS.map((s) => ({
                      value: String(s),
                      label: `${s}px`,
                    }))}
                  />
                </SettingRow>

                <SettingRow label="Tab 宽度">
                  <MiniTabs
                    size="sm"
                    aria-label="Tab 宽度"
                    value={String(config.tabSize)}
                    onValueChange={(v) => onChange({ ...config, tabSize: Number(v) })}
                    items={[2, 4, 8].map((s) => ({ value: String(s), label: String(s) }))}
                  />
                </SettingRow>

                <SettingRow label="自动换行">
                  <Switch checked={config.wordWrap} onCheckedChange={(v) => onChange({ ...config, wordWrap: v })} aria-label="自动换行" />
                </SettingRow>
              </>
            )}

            {tab === 'appearance' && (
              <SettingRow label="字体">
                <SimpleSelect
                  value={config.fontFamily}
                  onValueChange={(v) => onChange({ ...config, fontFamily: v })}
                  size="sm"
                  className="w-full min-w-0 sm:w-auto"
                  ariaLabel="字体"
                  options={FONT_OPTIONS.map((f) => ({ value: f, label: f }))}
                />
              </SettingRow>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ================================================================== */
/*  Main KryptonIDE component                                          */
/* ================================================================== */

export interface KryptonIDEProps {
  /** Available language IDs (from problem config) */
  langs: string[];
  /** Controlled selected language. Overrides internal language state and skips global language persistence. */
  lang?: string;
  /** Initial selected language */
  defaultLang?: string;
  /** Initial source code */
  defaultCode?: string;
  /** POST URL for a formal submit (e.g. /p/:pid/submit). */
  submitUrl?: string;
  /** POST URL for 自测 when formal submit uses a different endpoint. Falls back to submitUrl. */
  pretestUrl?: string;
  /** Called when the language menu changes. */
  onLanguageChange?: (lang: string) => void;
  /** Detail URL template for a submitted record, e.g. `/exam-mode/:tid/record/__RID__`. */
  recordUrlTemplate?: string;
  /** JSON polling URL template for pretest records. Pretests are not contest records. */
  pretestRecordUrlTemplate?: string;
  /** Whether pretest is available for this problem */
  canPretest?: boolean;
  /** Formal submit when submitUrl is absent. May return a promise; failures should throw. */
  onSubmit?: (lang: string, code: string) => void | Promise<void>;
  /** Custom CSS class */
  className?: string;
  /** Minimum editor height in px. Defaults to 0 when `className` includes `h-full`. */
  minHeight?: number;
  /** localStorage key suffix for code caching (e.g. "uid/domain/pid") */
  cacheKey?: string;
  /** Use scoped storage for both a workspace draft and its selected language. */
  draftStorage?: Storage;
  /** Auto-detected sample test cases from the problem statement */
  samples?: SampleCase[];
  /** Open a statement sample in the self-test drawer without running it. */
  pretestApiRef?: Ref<IdePretestHandle>;
  /** Called when records list changes (for external rendering) */
  onRecordsChange?: (records: RecordEntry[]) => void;
  /** Called when user toggles the records panel */
  onToggleRecords?: () => void;
  /** Called when a fresh submit should make the external records panel visible */
  onOpenRecords?: () => void;
  /** Whether to show the records toggle button */
  showRecordsButton?: boolean;
  /** External records panel visibility, used to style the toolbar button */
  recordsVisible?: boolean;
  /** Number of records displayed by the external panel */
  recordsCount?: number;
  /** Extra toolbar actions rendered immediately after the records toggle. */
  toolbarAfterRecords?: ReactNode;
  /** Workspace verdict and save summary, rendered in the existing status bar. */
  statusExtra?: ReactNode;
  submitLabel?: string;
  /** Reload the authoritative bootstrap after a revision/role conflict. */
  reloadOnConflict?: boolean;
  /** Team Exam Mode read-only viewer: expose zoom controls while removing file-import DOM. */
  teamReadOnlyView?: boolean;
  /** Captain-only virtual print using the current unsaved editor buffer. */
  onSendToTeammates?: (buffer: { language: string; code: string }) => void;
  /** Effective server-issued practice policy: reject paste, drop, and file import while preserving normal editing. */
  prohibitExternalCodeInjection?: boolean;
  /** Opaque server-issued context attached to IDE submit and pretest requests. */
  practiceContextId?: string;
  /** Contest id for a formal IDE submit. Pretest stays outside the contest. */
  contestId?: string;
  /** Keep the formal submit result inside the exam shell record page. */
  examShell?: boolean;
  /** Keep one draft per language inside a controlled practice identity. */
  isolateDraftByLanguage?: boolean;

  /* ── Editor modes ───────────────────────────────────────────── */

  /**
   * Editor mode.
   *  - `full` (default): submit/pretest toolbar, records, settings — full IDE.
   *  - `simple`: just the editor + syntax highlighting. No submit, no pretest,
   *    no records, no language menu. Used for embedded YAML / config editing.
   *  - `readonly`: `simple` + editor is non-editable.
   */
  mode?: 'full' | 'simple' | 'readonly';
  /**
   * Controlled value. When provided, the editor mirrors this string and
   * fires `onValueChange` on every keystroke. Required for `simple`/`readonly`
   * use because there's no submit button to flush state.
   */
  value?: string;
  /** Controlled value change handler. */
  onValueChange?: (value: string) => void;
}

function IdeCursorStatus({
  initialPos,
  listenerRef,
}: {
  initialPos: { line: number; col: number };
  listenerRef: React.RefObject<((pos: { line: number; col: number }) => void) | null>;
}) {
  const [cursorPos, setCursorPos] = useState(initialPos);
  useEffect(() => {
    listenerRef.current = setCursorPos;
    return () => {
      if (listenerRef.current === setCursorPos) listenerRef.current = null;
    };
  }, [listenerRef]);
  return (
    <span className="shrink-0 tabular">
      Ln {cursorPos.line}, Col {cursorPos.col}
    </span>
  );
}

export function KryptonIDE({
  langs,
  lang,
  defaultLang,
  defaultCode = '',
  submitUrl,
  pretestUrl,
  onLanguageChange,
  recordUrlTemplate,
  pretestRecordUrlTemplate,
  canPretest = false,
  onSubmit,
  className,
  minHeight: minHeightProp,
  cacheKey,
  draftStorage,
  samples = [],
  pretestApiRef,
  onRecordsChange,
  onToggleRecords,
  onOpenRecords,
  showRecordsButton = false,
  recordsVisible,
  recordsCount = 0,
  toolbarAfterRecords,
  statusExtra,
  submitLabel = '提交',
  reloadOnConflict = false,
  teamReadOnlyView = false,
  onSendToTeammates,
  prohibitExternalCodeInjection = false,
  practiceContextId,
  contestId,
  examShell = false,
  isolateDraftByLanguage = false,
  mode = 'full',
  value,
  onValueChange,
}: KryptonIDEProps) {
  const isSimple = mode === 'simple' || mode === 'readonly';
  const isReadOnly = mode === 'readonly';
  const fillsParentHeight = /\bh-full\b/.test(className ?? '');
  const minHeight = minHeightProp ?? (fillsParentHeight ? 0 : 400);
  const editorTheme = kryptonEditorTheme(useColorMode() === 'dark');
  /* ── refs ── */
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const compartmentRef = useRef(new Compartment());
  const langCompartmentRef = useRef(new Compartment());
  const langRequestSeqRef = useRef(0);
  const appliedLangGrammarRef = useRef<IdeLangGrammar | null>(null);
  const cacheTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const codeCacheKeyRef = useRef<string | null>(null);
  const submitRef = useRef<() => void>(() => {});
  const pretestRef = useRef<() => void>(() => {});
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTokenRef = useRef(0);

  /* ── state ── */
  const isControlledLang = lang !== undefined || isSimple;
  const langKey = draftStorage && cacheKey ? `krypton:code-lang:${cacheKey}` : LANG_KEY;
  const [selectedLang, setSelectedLang] = useState(() => {
    if (!isReadOnly && !isControlledLang) {
      try {
        const saved = (draftStorage ?? localStorage).getItem(langKey);
        if (saved && (langs.length === 0 || langs.includes(saved))) return saved;
      } catch {
        /* empty */
      }
    }
    return isReadOnly
      ? resolveReadOnlyCodeLanguage(lang ?? defaultLang, langs)
      : lang || defaultLang || langs[0] || 'cc.cc17';
  });
  const activeLang = isReadOnly
    ? resolveReadOnlyCodeLanguage(lang ?? defaultLang, langs)
    : isControlledLang
      ? lang || defaultLang || langs[0] || 'cc.cc17'
      : selectedLang;
  const [showSettings, setShowSettings] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [pasteError, setPasteError] = useState('');
  const [config, setConfig] = useState<IdeConfig>(loadConfig);
  const cursorPosRef = useRef({ line: 1, col: 1 });
  const cursorListenerRef = useRef<((pos: { line: number; col: number }) => void) | null>(null);
  const onValueChangeRef = useRef(onValueChange);
  onValueChangeRef.current = onValueChange;
  const hasValueChange = !isReadOnly && Boolean(onValueChange);
  const [submitCooldown, setSubmitCooldown] = useState(0);
  const [records, setRecords] = useState<RecordEntry[]>([]);
  const [showRecords, setShowRecords] = useState(false);

  /* ── Notify parent when records change ── */
  useEffect(() => {
    onRecordsChange?.(records);
  }, [records, onRecordsChange]);

  /* ── config persistence ── */
  const updateConfig = useCallback((c: IdeConfig) => {
    setConfig(c);
    saveConfig(c);
  }, []);

  /* ── persist selected language ── */
  useEffect(() => {
    if (isReadOnly || isControlledLang) return;
    try {
      (draftStorage ?? localStorage).setItem(langKey, selectedLang);
    } catch {
      /* empty */
    }
  }, [draftStorage, isControlledLang, isReadOnly, langKey, selectedLang]);

  /* ── helpers ── */
  const codeCacheKey =
    !isReadOnly && cacheKey ? `krypton:code:${cacheKey}${isolateDraftByLanguage ? `:${encodeURIComponent(activeLang)}` : ''}` : null;
  codeCacheKeyRef.current = codeCacheKey;
  const previousCodeCacheKey = useRef(codeCacheKey);
  const getCode = useCallback(() => viewRef.current?.state.doc.toString() || '', []);
  const getLang = useCallback(() => activeLang, [activeLang]);
  const resolvePretestRecordUrl = useCallback(
    (rid: string, fallback?: string) => {
      if (pretestRecordUrlTemplate) {
        return pretestRecordUrlTemplate.replace(/__RID__/g, encodeURIComponent(rid));
      }
      return fallback || `/record/${rid}`;
    },
    [pretestRecordUrlTemplate],
  );
  const pretest = useIdePretest({ getCode, getLang, canPretest: canPretest && !isReadOnly,
    pretestUrl, submitUrl, resolveRecordUrl: resolvePretestRecordUrl, samples, practiceContextId, reloadOnConflict });
  const { showPretest, setShowPretest, pretestLoading, pretestCooldown, handleRunAll, handleRunActive, syncPretestSource } = pretest;

  const rejectExternalCodeInjection = useCallback(() => {
    setPasteError('当前真实性训练禁止粘贴或拖入外部代码，请在编辑器中直接编写。');
  }, []);

  /* ── CodeMirror extensions ── */
  const langEntry = getLangEntry(activeLang);
  const langGrammar = langEntry.grammar;
  const extensions = useMemo((): Extension[] => {
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      foldGutter(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      bracketMatching(),
      highlightSelectionMatches(),
      ...(!isReadOnly
        ? [
            EditorView.domEventHandlers({
              paste(event, view) {
                if (prohibitExternalCodeInjection) {
                  event.preventDefault();
                  rejectExternalCodeInjection();
                  return true;
                }
                const data = event.clipboardData;
                if (!data) return false;
                if (clipboardTextHasContent(data.getData('text/plain'))) {
                  setPasteError('');
                  return false;
                }
                const alternate = readAlternatePlainText(data);
                if (!alternate) {
                  if (data.getData('text/uri-list')) {
                    setPasteError('');
                    return false;
                  }
                  const types = Array.from(data.types);
                  console.warn('[KryptonIDE] Clipboard paste rejected: no plain-text flavor', { types });
                  setPasteError('剪贴板没有可读取的纯文本代码，请在来源 IDE 中重新复制后再试。');
                  return true;
                }
                view.dispatch(view.state.replaceSelection(view.state.toText(alternate)), {
                  userEvent: 'input.paste',
                  scrollIntoView: true,
                });
                setPasteError('');
                return true;
              },
              beforeinput(event) {
                if (prohibitExternalCodeInjection && (event.inputType === 'insertFromPaste' || event.inputType === 'insertFromDrop')) {
                  event.preventDefault();
                  rejectExternalCodeInjection();
                  return true;
                }
                return false;
              },
              drop(event) {
                if (!prohibitExternalCodeInjection) return false;
                event.preventDefault();
                rejectExternalCodeInjection();
                return true;
              },
            }),
            ...(prohibitExternalCodeInjection
              ? [
                  EditorState.changeFilter.of((transaction) => {
                    const prohibited =
                      transaction.docChanged &&
                      (transaction.isUserEvent('input.paste') || transaction.isUserEvent('input.drop') || transaction.isUserEvent('move.drop'));
                    if (prohibited) rejectExternalCodeInjection();
                    return !prohibited;
                  }),
                ]
              : []),
          ]
        : []),
      ...(isReadOnly ? [] : [history(), dropCursor(), indentOnInput(), closeBrackets(), autocompletion(), rectangularSelection(), crosshairCursor()]),
      keymap.of(
        isReadOnly
          ? [...searchKeymap, ...foldKeymap]
          : [
              ...closeBracketsKeymap,
              ...defaultKeymap,
              ...searchKeymap,
              ...historyKeymap,
              ...foldKeymap,
              ...completionKeymap,
              ...lintKeymap,
              indentWithTab,
              {
                key: 'F9',
                run: () => {
                  pretestRef.current();
                  return true;
                },
              },
              {
                key: 'F10',
                run: () => {
                  submitRef.current();
                  return true;
                },
                preventDefault: true,
              },
            ],
      ),
      editorTheme,
      kryptonEditorTypographyTheme(config.fontSize, config.fontFamily),
      ...(config.wordWrap ? [EditorView.lineWrapping] : []),
      EditorState.tabSize.of(config.tabSize),
      indentUnit.of(' '.repeat(config.tabSize)),
      /* Code caching – debounced write to localStorage */
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        syncPretestSource();
        if (codeCacheKey) {
          clearTimeout(cacheTimer.current);
          const save = () => {
            try {
              (draftStorage ?? localStorage).setItem(codeCacheKey, update.state.doc.toString());
            } catch {
              /* empty */
            }
          };
          if (isolateDraftByLanguage) save();
          else cacheTimer.current = setTimeout(save, 500);
        }
      }),
      /* Cursor position tracking */
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          const pos = update.state.selection.main.head;
          const line = update.state.doc.lineAt(pos);
          const nextPos = { line: line.number, col: pos - line.from + 1 };
          cursorPosRef.current = nextPos;
          cursorListenerRef.current?.(nextPos);
        }
      }),
      /* Read-only flag for `mode='readonly'` */
      ...(isReadOnly ? READ_ONLY_CODE_EXTENSIONS : []),
      /* Controlled value: emit onValueChange on each keystroke */
      ...(hasValueChange
        ? [
            EditorView.updateListener.of((update) => {
              if (update.docChanged) onValueChangeRef.current?.(update.state.doc.toString());
            }),
          ]
        : []),
    ];
  }, [
    config,
    editorTheme,
    codeCacheKey,
    draftStorage,
    isReadOnly,
    hasValueChange,
    syncPretestSource,
    prohibitExternalCodeInjection,
    rejectExternalCodeInjection,
    isolateDraftByLanguage,
  ]);

  /* ── Create the editor once. Reconfigure keeps the cursor, selection, scroll, and undo stack. ── */
  useEffect(() => {
    const parent = containerRef.current;
    if (!parent || viewRef.current) return;

    // Controlled `value` (simple/readonly mode) wins; otherwise fall back to
    // defaultCode or the cached document.
    let initialDoc = value ?? defaultCode;
    const initialCacheKey = codeCacheKeyRef.current;
    if (value == null && initialCacheKey) {
      const cached = (draftStorage ?? localStorage).getItem(initialCacheKey);
      if (cached !== null) initialDoc = cached;
    }

    const cachedLangFactory = langGrammar === 'plain' ? () => [] : loadedLangFactories.get(langGrammar);
    appliedLangGrammarRef.current = cachedLangFactory ? langGrammar : null;
    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        compartmentRef.current.of(extensions),
        langCompartmentRef.current.of(cachedLangFactory ? cachedLangFactory() : []),
      ],
    });
    const view = new EditorView({ state, parent });
    viewRef.current = view;

    return () => {
      clearTimeout(cacheTimer.current);
      const key = codeCacheKeyRef.current;
      if (key) {
        try {
          (draftStorage ?? localStorage).setItem(key, view.state.doc.toString());
        } catch {
          /* The existing IDE cache is best-effort; submit remains available. */
        }
      }
      appliedLangGrammarRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
    // Mount only. A later extensions change must not destroy this view.
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: compartmentRef.current.reconfigure(extensions),
    });
  }, [extensions]);

  useEffect(() => {
    if (appliedLangGrammarRef.current === langGrammar) return;
    const requestId = ++langRequestSeqRef.current;
    let cancelled = false;
    const cachedFactory = langGrammar === 'plain' ? () => [] : loadedLangFactories.get(langGrammar);
    if (cachedFactory) {
      appliedLangGrammarRef.current = langGrammar;
      viewRef.current?.dispatch({
        effects: langCompartmentRef.current.reconfigure(cachedFactory()),
      });
      return;
    }
    void loadLangFactory(langGrammar)
      .then((factory) => {
        if (cancelled || langRequestSeqRef.current !== requestId) return;
        const view = viewRef.current;
        if (!view) return;
        appliedLangGrammarRef.current = langGrammar;
        view.dispatch({
          effects: langCompartmentRef.current.reconfigure(factory()),
        });
      })
      .catch((error: unknown) => {
        if (cancelled || langRequestSeqRef.current !== requestId) return;
        console.error('[KryptonIDE] Failed to load language grammar', { langGrammar, error });
      });
    return () => {
      cancelled = true;
    };
  }, [langGrammar]);

  useEffect(() => {
    if (!isolateDraftByLanguage || previousCodeCacheKey.current === codeCacheKey) return;
    previousCodeCacheKey.current = codeCacheKey;
    const view = viewRef.current;
    if (!view) return;
    let next = defaultCode;
    if (codeCacheKey) {
      try {
        next = (draftStorage ?? localStorage).getItem(codeCacheKey) ?? defaultCode;
      } catch {
        next = defaultCode;
      }
    }
    if (view.state.doc.toString() !== next) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    }
  }, [codeCacheKey, defaultCode, draftStorage, isolateDraftByLanguage]);

  /* ── External value sync (controlled mode) ──
   *  When the caller changes `value` (e.g. swapping the file being edited),
   *  replace the editor document. Skip when the change came from our own
   *  keystrokes by comparing strings. */
  useEffect(() => {
    if (value == null) return;
    const view = viewRef.current;
    if (!view) return;
    if (view.state.doc.toString() === value) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
    });
  }, [value]);

  const cancelActivePoll = useCallback(() => {
    pollTokenRef.current += 1;
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
  }, []);

  /* ── Poll a submitted record for final status ── */
  const pollRecord = useCallback(
    async (rid: string, url: string) => {
      cancelActivePoll();
      if (!mountedRef.current) return;
      const activeToken = pollTokenRef.current;
      const controller = new AbortController();
      pollAbortRef.current = controller;

      const isPollActive = () =>
        mountedRef.current && activeToken === pollTokenRef.current && !controller.signal.aborted;

      const waitPollDelay = (ms: number): Promise<boolean> =>
        new Promise((resolve) => {
          if (!isPollActive()) {
            resolve(false);
            return;
          }
          let timer: ReturnType<typeof setTimeout> | null = null;
          const onAbort = () => {
            if (timer !== null) {
              clearTimeout(timer);
              if (pollTimerRef.current === timer) pollTimerRef.current = null;
              timer = null;
            }
            resolve(false);
          };
          timer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            if (pollTimerRef.current === timer) pollTimerRef.current = null;
            timer = null;
            resolve(isPollActive());
          }, ms);
          pollTimerRef.current = timer;
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });

      let consecutiveFailures = 0;
      let nextDelayMs = POLL_BASE_INTERVAL_MS;
      try {
        for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
          const shouldContinue = await waitPollDelay(nextDelayMs);
          if (!shouldContinue || !isPollActive()) return;
          try {
            const res = await fetchHydroResponse(url, {
              headers: { Accept: 'application/json' },
              credentials: 'same-origin',
              signal: controller.signal,
            });
            if (!isPollActive()) return;
            if (!res.ok) {
              const fatal = FATAL_POLL_STATUSES.has(res.status);
              const message = await readHydroResponseError(res, '加载提交状态失败');
              if (!isPollActive()) return;
              if (fatal) {
                console.error('Problem record polling stopped on fatal status', {
                  rid,
                  url,
                  status: res.status,
                  attempt: i + 1,
                });
                setSubmitError(message);
                return;
              }
              throw new Error(message);
            }
            const payload: unknown = await res.json();
            if (!isPollActive()) return;
            const rdoc = parseRecordResponse(payload);
            consecutiveFailures = 0;
            nextDelayMs = POLL_BASE_INTERVAL_MS;
            const s = rdoc.status;
            setRecords((prev) =>
              prev.map((r) => (r.rid === rid ? { ...r, status: s, score: rdoc.score, time: rdoc.time, memory: rdoc.memory } : r)),
            );
            if (isTerminalJudgeStatus(s)) return;
          } catch (error) {
            if (!isPollActive()) return;
            if (error instanceof Error && error.name === 'AbortError') return;
            consecutiveFailures += 1;
            console.error('Problem record polling failed', {
              rid,
              url,
              attempt: i + 1,
              consecutiveFailures,
              error,
            });
            if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
              const detail = error instanceof Error && error.message ? error.message : '网络异常';
              console.error('Problem record polling stopped after consecutive failures', {
                rid,
                url,
                consecutiveFailures,
              });
              setSubmitError(`评测状态同步失败（${detail}），请打开提交记录查看最新结果。`);
              return;
            }
            nextDelayMs = Math.min(POLL_MAX_BACKOFF_MS, POLL_BASE_INTERVAL_MS * 2 ** (consecutiveFailures - 1));
          }
        }
        if (!isPollActive()) return;
        console.error('Problem record polling timed out', { rid, url, attempts: MAX_POLL_ATTEMPTS });
        setSubmitError('评测等待超时，请打开提交记录查看最新结果。');
      } finally {
        if (pollAbortRef.current === controller) pollAbortRef.current = null;
      }
    },
    [cancelActivePoll],
  );

  const resolveRecordUrl = useCallback(
    (rid: string, fallback?: string) => {
      if (recordUrlTemplate) {
        return recordUrlTemplate.replace(/__RID__/g, encodeURIComponent(rid));
      }
      return fallback || `/record/${rid}`;
    },
    [recordUrlTemplate],
  );

  /* ── Submit handler ── */
  const handleSubmit = useCallback(async () => {
    if (isReadOnly) return;
    if (submitting || submitCooldown > 0) return;
    const code = getCode();

    if (!submitUrl) {
      if (!onSubmit) return;
      setSubmitting(true);
      setSubmitError('');
      try {
        await onSubmit(activeLang, code);
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : '提交失败，请检查网络后重试';
        setSubmitError(message);
        console.error('Problem submission failed', {
          language: activeLang,
          error,
        });
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (!code.trim()) return;

    cancelActivePoll();
    setSubmitting(true);
    setSubmitError('');
    try {
      const res = await fetchHydroResponse(submitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          lang: activeLang,
          code,
          ...(contestId ? { tid: contestId } : {}),
          ...(examShell ? { examShell: true } : {}),
          ...(practiceContextId ? { practiceContextId } : {}),
        }),
        credentials: 'same-origin',
        redirect: 'manual',
      }, UNCONFIRMED_SUBMISSION);
      if (!mountedRef.current) return;
      if (res.status === 409 && reloadOnConflict) {
        window.location.reload();
        return;
      }
      const { rid, url: responseUrl } = await readProblemSubmission(res);
      if (!mountedRef.current) return;
      if (rid) {
        const url = sameOriginSubmissionUrl(resolveRecordUrl(rid, responseUrl || `/record/${rid}`));
        const entry: RecordEntry = {
          rid,
          url,
          lang: activeLang,
          status: 20,
          timestamp: Date.now(),
        };
        setRecords((prev) => [entry, ...prev]);
        setShowRecords(true);
        onOpenRecords?.();
        setSubmitCooldown(3);
        void pollRecord(rid, url);
        return;
      }
      window.location.href = responseUrl;
    } catch (error) {
      if (!mountedRef.current) return;
      const message = error instanceof Error && error.message ? error.message : '提交失败，请检查网络后重试';
      setSubmitError(message);
      console.error('Problem submission failed', {
        submitUrl,
        language: activeLang,
        error,
      });
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [
    submitUrl,
    activeLang,
    getCode,
    isReadOnly,
    onSubmit,
    onOpenRecords,
    submitting,
    submitCooldown,
    cancelActivePoll,
    pollRecord,
    reloadOnConflict,
    resolveRecordUrl,
    practiceContextId,
    contestId,
    examShell,
  ]);

  useImperativeHandle(pretestApiRef, () => ({ openSampleTab: pretest.openSampleTab }), [pretest.openSampleTab]);
  submitRef.current = handleSubmit;
  pretestRef.current = handleRunActive;

  /* ── Cleanup ── */
  useEffect(() => {
    const flushDraft = () => {
      clearTimeout(cacheTimer.current);
      if (!codeCacheKey || !viewRef.current) return;
      try {
        (draftStorage ?? localStorage).setItem(codeCacheKey, viewRef.current.state.doc.toString());
      } catch {
        /* The existing IDE cache is best-effort; submit remains available. */
      }
    };
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, [codeCacheKey, draftStorage]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelActivePoll();
    };
  }, [cancelActivePoll]);

  /* ── Escape exits fullscreen. An open language popover consumes Escape first. ── */
  useEffect(() => {
    if (!fullscreen) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [fullscreen]);

  /* ── Submit cooldown timer ── */
  useEffect(() => {
    if (submitCooldown <= 0) return;
    const t = setInterval(() => setSubmitCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(t);
  }, [submitCooldown > 0]);

  /* ── File upload handler ── */
  const handleFileUpload = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (isReadOnly || prohibitExternalCodeInjection) {
        if (prohibitExternalCodeInjection) rejectExternalCodeInjection();
        e.target.value = '';
        return;
      }
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = reader.result as string;
        if (viewRef.current) {
          viewRef.current.dispatch({
            changes: { from: 0, to: viewRef.current.state.doc.length, insert: text },
          });
        }
      };
      reader.readAsText(file);
      e.target.value = '';
    },
    [isReadOnly, prohibitExternalCodeInjection, rejectExternalCodeInjection],
  );

  /* ── Reset code handler ── */
  const handleReset = useCallback(async () => {
    if (isReadOnly) return;
    if (!(await confirmDialog('未保存的修改会被默认代码替换。', { title: '重置代码？', confirmLabel: '重置', destructive: true }))) return;
    if (viewRef.current) {
      viewRef.current.dispatch({
        changes: { from: 0, to: viewRef.current.state.doc.length, insert: defaultCode },
      });
    }
    if (codeCacheKey) {
      try {
        (draftStorage ?? localStorage).removeItem(codeCacheKey);
      } catch {
        /* empty */
      }
    }
  }, [defaultCode, codeCacheKey, draftStorage, isReadOnly]);

  const handleLanguageChange = useCallback(
    (next: string) => {
      if (next === activeLang) return;
      if (isolateDraftByLanguage && codeCacheKey) {
        clearTimeout(cacheTimer.current);
        try {
          (draftStorage ?? localStorage).setItem(codeCacheKey, getCode());
        } catch {
          /* The existing IDE cache is best-effort; submit remains available. */
        }
      }
      if (!isControlledLang) setSelectedLang(next);
      onLanguageChange?.(next);
    },
    [activeLang, codeCacheKey, draftStorage, getCode, isControlledLang, isolateDraftByLanguage, onLanguageChange],
  );

  /* ── Derived values ── */
  const availableLangs = langs.length > 0 ? langs : IDE_LANGUAGE_IDS;
  const langLabel = langEntry.label;
  const readOnlyFontIndex = Math.max(0, FONT_SIZE_OPTIONS.indexOf(config.fontSize));

  /* ── Render ── */
  return (
    <div
      className={cn(
        'relative flex flex-col overflow-hidden rounded-lg border border-line bg-surface',
        fillsParentHeight && 'min-h-0',
        fullscreen && 'fixed inset-0 z-50 h-dvh rounded-none pb-safe pb-[env(safe-area-inset-bottom)]',
        className,
      )}
    >
      {/* ── Toolbar (hidden in simple/readonly mode) ── */}
      {!isSimple ? (
        <div className="flex min-w-0 shrink-0 items-center border-b border-line bg-surface-sunken">
        <ScrollArea
          orientation="horizontal"
          viewportLayout="flex"
          className="min-w-0 flex-1"
          viewportClassName="px-2 py-1 [&>div]:items-center [&>div]:gap-1"
        >
          <LanguageMenu langs={availableLangs} selectedLang={activeLang} label={langLabel} onSelect={handleLanguageChange} />

          {/* Pretest toggle + Run */}
          {canPretest && (pretestUrl || submitUrl) && (
            <>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowPretest((p) => !p)}>
                <Terminal />
                自测
                {showPretest ? <ChevronUp /> : <ChevronDown />}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="w-[7.25rem] shrink-0" // ds-allow DS004: 倒计时把「运行全部自测」换成秒数时，间距档位没有能稳住这行文案的宽度，按钮一缩旁边的提交就会移位
                disabled={pretestLoading || pretestCooldown > 0}
                onClick={handleRunAll}
                title="一次评测所有样例和已填写的自定义 tab"
              >
                {pretestLoading ? (
                  <Loader2 className="animate-spin" />
                ) : pretestCooldown > 0 ? (
                  <Clock />
                ) : (
                  <Play />
                )}
                {pretestCooldown > 0 ? `${pretestCooldown}s` : '运行全部自测'}
              </Button>
            </>
          )}

          {onSendToTeammates ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() =>
                onSendToTeammates({
                  language: activeLang,
                  code: viewRef.current?.state.doc.toString() || '',
                })
              }
            >
              <Printer />
              发送给队友
            </Button>
          ) : null}

          {/* Records toggle */}
          {showRecordsButton && (
            <Button
              type="button"
              variant={(recordsVisible ?? showRecords) ? 'secondary' : 'ghost'}
              size="sm"
              onClick={onToggleRecords}
              aria-pressed={recordsVisible ?? showRecords}
              title={(recordsVisible ?? showRecords) ? '收起提交记录' : '展开提交记录'}
            >
              <History />
              <span>提交记录</span>
              {recordsCount > 0 ? (
                <span className="rounded-sm bg-surface-active px-1 font-mono text-2xs text-fg-subtle tabular">{recordsCount}</span>
              ) : null}
            </Button>
          )}
          {toolbarAfterRecords}

          <div className="flex-1" />

          {/* Upload file */}
          {!prohibitExternalCodeInjection ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              iconOnly
              onClick={() => fileInputRef.current?.click()}
              aria-label="上传代码文件"
              title="上传代码文件"
            >
              <FileUp />
            </Button>
          ) : null}

          {/* Reset code */}
          <Button type="button" variant="danger-soft" size="sm" iconOnly onClick={handleReset} aria-label="重置代码" title="重置代码">
            <RotateCcw />
          </Button>

          {/* Settings */}
          <Button type="button" variant="ghost" size="sm" iconOnly onClick={() => setShowSettings(true)} aria-label="设置" title="设置">
            <Settings2 />
          </Button>

          {/* Fullscreen */}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            onClick={() => setFullscreen((p) => !p)}
            aria-label={fullscreen ? '退出全屏' : '全屏'}
            title={fullscreen ? '退出全屏' : '全屏'}
          >
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
          </Button>
        </ScrollArea>
          {(submitUrl || onSubmit) && (
            <div className="flex shrink-0 items-center self-stretch border-l border-line px-2">
              <Button type="button" variant="primary" size="sm" className="shrink-0" disabled={submitting || submitCooldown > 0} onClick={handleSubmit}>
                {submitting ? <Loader2 className="animate-spin" /> : submitCooldown > 0 ? <Clock /> : <Send />}
                {submitCooldown > 0 ? `${submitCooldown}s` : submitLabel}
                <Kbd className="hidden sm:inline-flex">F10</Kbd>
              </Button>
            </div>
          )}
        </div>
      ) : isReadOnly && (teamReadOnlyView || toolbarAfterRecords || showRecordsButton) ? (
        <div data-readonly-code-toolbar className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface-sunken px-3 py-1 text-xs">
          <span className="min-w-0 truncate font-medium">{langLabel}</span>
          <span className="shrink-0 text-fg-subtle">只读</span>
          {showRecordsButton ? (
            <Button variant={recordsVisible ? 'secondary' : 'ghost'} size="sm" onClick={onToggleRecords} aria-pressed={recordsVisible}>
              <History />提交记录<span className="tabular">{recordsCount}</span>
            </Button>
          ) : null}
          {toolbarAfterRecords}
          <div className="flex-1" />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            aria-label="缩小只读代码字号"
            title="缩小字号"
            disabled={readOnlyFontIndex === 0}
            onClick={() => updateConfig({ ...config, fontSize: FONT_SIZE_OPTIONS[Math.max(0, readOnlyFontIndex - 1)] })}
          >
            <Minus />
          </Button>
          <span className="min-w-10 shrink-0 text-center font-mono text-fg-subtle tabular">{config.fontSize}px</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            aria-label="放大只读代码字号"
            title="放大字号"
            disabled={readOnlyFontIndex === FONT_SIZE_OPTIONS.length - 1}
            onClick={() => updateConfig({ ...config, fontSize: FONT_SIZE_OPTIONS[Math.min(FONT_SIZE_OPTIONS.length - 1, readOnlyFontIndex + 1)] })}
          >
            <Plus />
          </Button>
        </div>
      ) : null}

      {submitError ? (
        <div role="alert" className="shrink-0 border-b border-danger-line bg-danger-soft px-3 py-2 text-sm text-danger-fg">
          {submitError}
        </div>
      ) : null}

      {pasteError ? (
        <div role="alert" className="shrink-0 border-b border-warning-line bg-warning-soft px-3 py-2 text-sm text-warning-fg">
          {pasteError}
        </div>
      ) : null}

      {/* ── Editor area ── */}
      <div
        ref={containerRef}
        className="min-h-0 flex-1 overflow-hidden bg-surface"
        style={{
          minHeight: fullscreen ? undefined : minHeight,
        }}
      />

      {/* ── Status bar ── */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 border-t border-line bg-surface-sunken px-3 py-0.5 text-2xs text-fg-subtle">
        <IdeCursorStatus initialPos={cursorPosRef.current} listenerRef={cursorListenerRef} />
        {statusExtra}
        <div className="flex-1" />
        <span className="min-w-0 truncate">{langLabel}</span>
      </div>

      {!isSimple && canPretest && <IdePretestPanel pretest={pretest} />}

      {/* ── Dialogs ── */}
      <SettingsDialog open={showSettings} onOpenChange={setShowSettings} config={config} onChange={updateConfig} />

      {/* ── Hidden file input ── */}
      {(!isReadOnly || !teamReadOnlyView) && !prohibitExternalCodeInjection ? (
        <input
          ref={fileInputRef}
          type="file"
          accept=".c,.cc,.cpp,.cxx,.h,.hpp,.py,.java,.js,.ts,.go,.rs,.rb,.cs,.hs,.php,.kt,.pas,.txt"
          className="hidden"
          aria-label="上传代码文件"
          onChange={handleFileUpload}
        />
      ) : null}
    </div>
  );
}
