/**
 * MarkdownRenderer — full Markdown + LaTeX/KaTeX + syntax-highlighting + HTML renderer.
 *
 * Supports:
 *  - GitHub Flavoured Markdown (tables, strikethrough, task lists, autolinks)
 *  - Math: inline `$…$` and display `$$…$$` via remark-math + rehype-katex
 *  - Fenced-code syntax highlighting via rehype-highlight
 *  - Raw HTML passthrough via rehype-raw (sanitised by rehype-sanitize)
 *  - Multi-language content with mini tab bar
 *  - View mode (read-only) and Edit mode (side-by-side live preview)
 */

import { memo, startTransition, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import ReactMarkdown, { type Options as ReactMarkdownOptions } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import rehypeHighlight from 'rehype-highlight';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { cn } from '@/lib/cn';
import { HIGHLIGHT_LANGUAGES } from '@/lib/hljs-languages';
import {
  antiAiCopyPreview,
  createAntiAiMarker,
  remapAntiAiMarkers,
  type AntiAiMarkerClientMarker,
  type AntiAiMarkerDraft,
} from '@/lib/anti-ai-marker';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { createRequestId } from '@/lib/request-id';
import { splitMarkdownBySamples, splitMarkdownBySamplesPositioned, type PositionedMarkdownChunk } from '@/lib/samples';
import { SampleBlocks, type SampleAntiAiMarker } from '@/components/sample-blocks';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import { AntiAiMarkerRenderError, createAntiAiMarkerRehypePlugins } from '@/components/anti-ai-copy-boundary';

/* ------------------------------------------------------------------ */
/*  Plugin config                                                      */
/* ------------------------------------------------------------------ */

const remarkPlugins = [remarkGfm, remarkMath] as NonNullable<ReactMarkdownOptions['remarkPlugins']>;

// Allow KaTeX-generated elements and common HTML through sanitizer
const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames || []),
    'span',
    'div',
    'math',
    'semantics',
    'mrow',
    'mi',
    'mo',
    'mn',
    'msup',
    'msub',
    'mfrac',
    'munderover',
    'mtable',
    'mtr',
    'mtd',
    'annotation',
    'svg',
    'path',
    'line',
    'rect',
    'circle',
    'center',
    'font',
    'u',
    'mark',
    'details',
    'summary',
    'kbd',
    'var',
    'sub',
    'sup',
    'ins',
    'del',
    'abbr',
    'ruby',
    'rt',
    'rp',
  ],
  attributes: {
    ...defaultSchema.attributes,
    '*': [...(defaultSchema.attributes?.['*'] || []), 'className', 'class', 'style', 'id'],
    span: [...(defaultSchema.attributes?.span || []), 'className', 'class', 'style', 'aria-hidden'],
    div: [...(defaultSchema.attributes?.div || []), 'className', 'class', 'style'],
    math: ['xmlns', 'display'],
    annotation: ['encoding'],
    td: ['align', 'colSpan', 'rowSpan'],
    th: ['align', 'colSpan', 'rowSpan'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
    a: ['href', 'title', 'target', 'rel'],
    font: ['color', 'size', 'face'],
    code: ['className', 'class'],
    pre: ['className', 'class'],
  },
};

const EMPTY_MARKERS: readonly AntiAiMarkerClientMarker[] = [];
const EMPTY_MARKER_DRAFTS: AntiAiMarkerDraft[] = [];

const rehypePlugins = [
  rehypeRaw,
  [rehypeSanitize, sanitizeSchema],
  rehypeKatex,
  [rehypeHighlight, { languages: HIGHLIGHT_LANGUAGES }],
] as NonNullable<ReactMarkdownOptions['rehypePlugins']>;

/* ------------------------------------------------------------------ */
/*  Content can be a plain string or a Record<lang, string>            */
/* ------------------------------------------------------------------ */

export type ContentValue = string | Record<string, string>;

const LANG_LABELS: Record<string, string> = {
  zh: '中文',
  'zh-CN': '中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  de: 'Deutsch',
  es: 'Español',
  ru: 'Русский',
};

function resolveLangLabel(key: string): string {
  return LANG_LABELS[key] || key;
}

interface ParsedContent {
  langs: Record<string, string>;
  localized: boolean;
}

/** Parse content — if it looks like JSON `{"en":"…","zh":"…"}`, parse it. */
function parseContentWithMetadata(content: ContentValue): ParsedContent {
  if (typeof content === 'object' && content !== null) return { langs: content, localized: true };
  if (typeof content !== 'string') return { langs: { default: String(content ?? '') }, localized: false };
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const allStrings = Object.values(parsed).every((v) => typeof v === 'string');
        if (allStrings && Object.keys(parsed).length > 0) return { langs: parsed as Record<string, string>, localized: true };
      }
    } catch {
      /* not JSON, treat as raw markdown */
    }
  }
  return { langs: { default: content }, localized: false };
}

function parseContent(content: ContentValue): Record<string, string> {
  return parseContentWithMetadata(content).langs;
}

function pickInitialLang(langs: Record<string, string>, preferred?: string): string {
  const keys = Object.keys(langs);
  if (keys.length === 0) return 'default';
  if (preferred && langs[preferred]) return preferred;
  // Prefer zh variants, then en, then first key
  for (const pref of ['zh', 'zh-CN', 'zh_CN', 'en']) {
    if (langs[pref]) return pref;
  }
  return keys[0];
}

/* ------------------------------------------------------------------ */
/*  Mini tab bar for switching languages                               */
/* ------------------------------------------------------------------ */

function LangTabs({ langs, active, onChange }: { langs: string[]; active: string; onChange: (lang: string) => void }) {
  if (langs.length <= 1) return null;
  return (
    <div className="mb-3 inline-flex max-w-full gap-0.5 rounded-md bg-surface-active p-0.5">
      {langs.map((lang) => (
        <Button key={lang} type="button" size="sm" variant={active === lang ? 'secondary' : 'ghost'} onClick={() => onChange(lang)}>
          {resolveLangLabel(lang)}
        </Button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Core Markdown renderer (shared by view and editor preview)         */
/* ------------------------------------------------------------------ */

// Markdown styling lives in styles.css under `.krypton-prose`. We don't pull
// in @tailwindcss/typography, so `prose` classes are no-ops; the manual rules
// keep headings / lists / code blocks legible in both light and dark themes.
const PROSE_CLASS = 'krypton-prose';

type FileUrlResolver = (filename: string, original: string) => string;

function normalizePreviewSource(source: string, resolveFileUrl?: FileUrlResolver): string {
  if (!resolveFileUrl) return source;
  return source.replace(/file:\/\/([^ \n)\\"]+)/g, (raw, fileinfo: string) => {
    const filenamePart = fileinfo.split('?')[0];
    let filename = filenamePart;
    try {
      filename = decodeURIComponent(filenamePart);
    } catch {
      /* keep the original encoded filename */
    }
    return resolveFileUrl(filename, fileinfo) || raw;
  });
}

function MarkdownContentImpl({
  source,
  resolveFileUrl,
  antiAiMarkers = EMPTY_MARKERS,
}: {
  source: string;
  resolveFileUrl?: FileUrlResolver;
  antiAiMarkers?: readonly AntiAiMarkerClientMarker[];
}) {
  const renderedSource = useMemo(() => normalizePreviewSource(source, resolveFileUrl), [source, resolveFileUrl]);
  const activeRehypePlugins = useMemo(() => {
    if (!antiAiMarkers.length) return rehypePlugins;
    const markerPlugins = createAntiAiMarkerRehypePlugins(renderedSource, antiAiMarkers);
    return [
      rehypeRaw,
      [rehypeSanitize, sanitizeSchema],
      markerPlugins.beforeKatex,
      rehypeKatex,
      [rehypeHighlight, { languages: HIGHLIGHT_LANGUAGES }],
      markerPlugins.afterTransforms,
    ] as NonNullable<ReactMarkdownOptions['rehypePlugins']>;
  }, [antiAiMarkers, renderedSource]);
  return (
    <div className={PROSE_CLASS}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={activeRehypePlugins}>
        {renderedSource}
      </ReactMarkdown>
    </div>
  );
}

const MarkdownContent = memo(MarkdownContentImpl);

/**
 * Editor preview: detect ```inputN/```outputN sample blocks and render
 * them in place (inline) as dedicated "样例" cards, so the preview
 * matches the detail page and respects the author's ordering.
 */
function PreviewWithSamplesImpl({
  source,
  resolveFileUrl,
}: {
  source: string;
  resolveFileUrl?: FileUrlResolver;
}) {
  const chunks = useMemo(() => splitMarkdownBySamples(source), [source]);
  if (chunks.length === 0) return <MarkdownContent source={source} resolveFileUrl={resolveFileUrl} />;
  return (
    <>
      {chunks.map((chunk, i) =>
        chunk.kind === 'md' ? (
          <MarkdownContent key={i} source={chunk.md || ''} resolveFileUrl={resolveFileUrl} />
        ) : (
          <SampleBlocks key={i} samples={chunk.samples || []} suppressHeader />
        ),
      )}
    </>
  );
}

const PreviewWithSamples = memo(PreviewWithSamplesImpl);

/* ------------------------------------------------------------------ */
/*  View-only renderer                                                 */
/* ------------------------------------------------------------------ */

export interface MarkdownViewProps {
  content: ContentValue;
  /** CSS class for the outer wrapper */
  className?: string;
  /** Preferred language code — e.g. "zh" or "en" */
  preferredLang?: string;
  /** Student-only marker path and trusted safe marker view. */
  antiAiPath?: string;
  antiAiMarkers?: readonly AntiAiMarkerClientMarker[];
}

interface ChunkAntiAiMarkers {
  markdown: AntiAiMarkerClientMarker[];
  samples: Record<string, SampleAntiAiMarker[]>;
}

function assignAntiAiMarkersToChunks(chunks: readonly PositionedMarkdownChunk[], markers: readonly AntiAiMarkerClientMarker[]): ChunkAntiAiMarkers[] {
  const assignments = chunks.map<ChunkAntiAiMarkers>(() => ({ markdown: [], samples: {} }));
  for (const marker of markers) {
    const chunkIndex = chunks.findIndex((chunk) => marker.offset >= chunk.sourceStart && marker.offset <= chunk.sourceEnd);
    if (chunkIndex < 0) throw new AntiAiMarkerRenderError(`Anti AI marker has no exact render chunk: ${marker.id}`);
    const chunk = chunks[chunkIndex];
    if (chunk.kind === 'md') {
      const md = chunk.md || '';
      assignments[chunkIndex].markdown.push({
        ...marker,
        offset: Math.max(0, Math.min(md.length, marker.offset - chunk.sourceStart)),
      });
      continue;
    }
    const targets = (chunk.samples || []).flatMap((sample) =>
      [
        sample.inputSourceStart === undefined || sample.inputSourceEnd === undefined
          ? null
          : { key: `input:${sample.id}`, start: sample.inputSourceStart, end: sample.inputSourceEnd },
        sample.outputSourceStart === undefined || sample.outputSourceEnd === undefined
          ? null
          : { key: `output:${sample.id}`, start: sample.outputSourceStart, end: sample.outputSourceEnd },
      ].filter((target): target is { key: string; start: number; end: number } => target !== null),
    );
    const target = targets.find((candidate) => marker.offset >= candidate.start && marker.offset <= candidate.end);
    if (!target) throw new AntiAiMarkerRenderError(`Anti AI sample marker is outside visible sample text: ${marker.id}`);
    assignments[chunkIndex].samples[target.key] ||= [];
    assignments[chunkIndex].samples[target.key].push({
      id: marker.id,
      injectionText: marker.injectionText,
      offset: Math.max(0, Math.min(target.end - target.start, marker.offset - target.start)),
    });
  }
  return assignments;
}

function MarkdownViewImpl({ content, className, preferredLang, antiAiPath, antiAiMarkers = EMPTY_MARKERS }: MarkdownViewProps) {
  const parsed = useMemo(() => parseContentWithMetadata(content), [content]);
  const langs = parsed.langs;
  const keys = Object.keys(langs);
  const [activeLang, setActiveLang] = useState(() => pickInitialLang(langs, preferredLang));
  const md = langs[activeLang] || langs[keys[0]] || '';
  const chunks = useMemo(() => splitMarkdownBySamplesPositioned(md), [md]);
  const activePath = antiAiPath ? (parsed.localized ? `${antiAiPath}.${activeLang}` : antiAiPath) : undefined;
  const activeMarkers = useMemo(() => {
    if (!activePath || antiAiMarkers.length === 0) return EMPTY_MARKERS;
    const matched = antiAiMarkers.filter((marker) => marker.path === activePath);
    return matched.length > 0 ? matched : EMPTY_MARKERS;
  }, [activePath, antiAiMarkers]);
  const chunkMarkers = useMemo(() => assignAntiAiMarkersToChunks(chunks, activeMarkers), [activeMarkers, chunks]);

  return (
    <div className={className}>
      <LangTabs langs={keys.length > 1 ? keys : []} active={activeLang} onChange={setActiveLang} />
      {chunks.length > 0 ? (
        chunks.map((chunk, i) =>
          chunk.kind === 'md' ? (
            <MarkdownContent key={i} source={chunk.md || ''} antiAiMarkers={chunkMarkers[i].markdown} />
          ) : (
            <SampleBlocks key={i} samples={chunk.samples || []} suppressHeader antiAiMarkers={chunkMarkers[i].samples} />
          ),
        )
      ) : (
        <MarkdownContent source={md} antiAiMarkers={activeMarkers} />
      )}
    </div>
  );
}

export const MarkdownView = memo(MarkdownViewImpl);

/* ------------------------------------------------------------------ */
/*  Editable renderer — left edit, right live preview                   */
/* ------------------------------------------------------------------ */

function imageExtension(type: string): string {
  const ext = type.split('/')[1]?.toLowerCase() || 'png';
  return ext === 'jpeg' ? 'jpg' : ext;
}

function makeUploadToken(): string {
  return createRequestId().replaceAll('-', '');
}

export interface MarkdownEditorProps {
  /** Field name for the form */
  name?: string;
  /** Initial value */
  value: ContentValue;
  /** Callback when content changes */
  onChange?: (value: string) => void;
  className?: string;
  /** Preferred language code */
  preferredLang?: string;
  /** Height of the editor area */
  minHeight?: number;
  /** Optional endpoint for pasted image uploads. */
  pasteUpload?: {
    endpoint: string;
    meta?: Record<string, string>;
    makeUrl?: (filename: string) => string;
    /** Optional queue wrapper to serialize paste uploads (e.g. per-problem revision lock). */
    enqueue?: <T>(task: () => Promise<T>) => Promise<T>;
    /** Authorize this upload and return any operation-bound form fields. */
    authorize?: () => Promise<Record<string, string> | false>;
    onUploading?: (active: boolean) => void;
    onUploaded?: (response: Response, filename: string) => Promise<void>;
  };
  /** Resolve file:// attachments inside the live preview without changing the saved markdown. */
  previewFileUrl?: FileUrlResolver;
  /** Author-only anti-AI marker path. Omit outside problem statement editors. */
  antiAiPath?: string;
  antiAiMarkers?: AntiAiMarkerDraft[];
  onAntiAiMarkersChange?: (markers: AntiAiMarkerDraft[]) => void;
}

function MarkdownEditorImpl({
  name,
  value,
  onChange,
  className,
  preferredLang,
  minHeight = 400,
  pasteUpload,
  previewFileUrl,
  antiAiPath,
  antiAiMarkers = EMPTY_MARKER_DRAFTS,
  onAntiAiMarkersChange,
}: MarkdownEditorProps) {
  const parsedValue = useMemo(() => parseContentWithMetadata(value), [value]);
  const initialLangs = parsedValue.langs;
  const [drafts, setDrafts] = useState(() => initialLangs);
  const keys = Object.keys(drafts);
  const isLocalized = parsedValue.localized;
  const [activeLang, setActiveLang] = useState(() => pickInitialLang(initialLangs, preferredLang));
  const [source, setSource] = useState(() => initialLangs[activeLang] || '');
  const [preview, setPreview] = useState(() => initialLangs[activeLang] || '');
  const [uploadError, setUploadError] = useState('');
  const sourceRef = useRef(source);
  const previewTextRef = useRef(preview);
  const prevPropValueRef = useRef(value);
  const externalValueRef = useRef(value);
  const queuedPasteCursorRef = useRef<{ source: string; offset: number } | null>(null);
  const antiAiMarkersRef = useRef(antiAiMarkers);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const [antiAiPreview, setAntiAiPreview] = useState<'student' | 'copy' | null>(null);
  const [editingMarkerId, setEditingMarkerId] = useState<string | null>(null);
  const activeAntiAiPath = antiAiPath ? (isLocalized ? `${antiAiPath}.${activeLang}` : antiAiPath) : undefined;
  const activeAntiAiMarkers = useMemo(
    () =>
      activeAntiAiPath && antiAiMarkers.length > 0
        ? antiAiMarkers
            .filter((marker) => marker.anchor.path === activeAntiAiPath)
            .sort((left, right) => left.anchor.offset - right.anchor.offset)
        : EMPTY_MARKER_DRAFTS,
    [activeAntiAiPath, antiAiMarkers],
  );
  const lineCount = useMemo(() => {
    let count = 1;
    for (let i = 0; i < source.length; i += 1) {
      if (source.charCodeAt(i) === 10) count += 1;
    }
    return count;
  }, [source]);

  useEffect(() => {
    antiAiMarkersRef.current = antiAiMarkers;
  }, [antiAiMarkers]);

  // A parent may replace this editor's canonical section, for example when
  // structured samples are reordered. Synchronize that external replacement
  // without routing it through commitSource: it is already canonical and its
  // marker paths were remapped by the parent in the same operation.
  useEffect(() => {
    if (prevPropValueRef.current === value) return;
    prevPropValueRef.current = value;
    if (externalValueRef.current === value) return;
    externalValueRef.current = value;
    const nextDrafts = parseContent(value);
    const nextActiveLang = Object.hasOwn(nextDrafts, activeLang)
      ? activeLang
      : pickInitialLang(nextDrafts, preferredLang);
    const nextSource = nextDrafts[nextActiveLang] || '';
    sourceRef.current = nextSource;
    previewTextRef.current = nextSource;
    setDrafts(nextDrafts);
    setActiveLang(nextActiveLang);
    setSource(nextSource);
    setPreview(nextSource);
  }, [activeLang, preferredLang, value]);

  const commitSource = useCallback(
    (nextSource: string) => {
      const previousSource = sourceRef.current;
      if (
        activeAntiAiPath &&
        onAntiAiMarkersChange &&
        previousSource !== nextSource &&
        antiAiMarkersRef.current.some((marker) => marker.anchor.path === activeAntiAiPath)
      ) {
        const nextMarkers = remapAntiAiMarkers(antiAiMarkersRef.current, activeAntiAiPath, previousSource, nextSource);
        antiAiMarkersRef.current = nextMarkers;
        onAntiAiMarkersChange(nextMarkers);
      }
      sourceRef.current = nextSource;
      setSource(nextSource);
      if (isLocalized) {
        const next = { ...drafts, [activeLang]: nextSource };
        const serialized = JSON.stringify(next);
        externalValueRef.current = serialized;
        setDrafts(next);
        onChange?.(serialized);
      } else {
        externalValueRef.current = nextSource;
        onChange?.(nextSource);
      }
    },
    [activeAntiAiPath, activeLang, drafts, isLocalized, onAntiAiMarkersChange, onChange],
  );

  const addAntiAiMarker = useCallback(() => {
    if (!activeAntiAiPath || !onAntiAiMarkersChange) return;
    const offset = editorRef.current?.selectionStart ?? sourceRef.current.length;
    const marker = createAntiAiMarker(activeAntiAiPath, offset, '');
    const nextMarkers = [...antiAiMarkersRef.current, marker];
    antiAiMarkersRef.current = nextMarkers;
    onAntiAiMarkersChange(nextMarkers);
    setEditingMarkerId(marker.id);
  }, [activeAntiAiPath, onAntiAiMarkersChange]);

  const updateAntiAiMarker = useCallback(
    (id: string, update: (marker: AntiAiMarkerDraft) => AntiAiMarkerDraft) => {
      const nextMarkers = antiAiMarkersRef.current.map((marker) => (marker.id === id ? update(marker) : marker));
      antiAiMarkersRef.current = nextMarkers;
      onAntiAiMarkersChange?.(nextMarkers);
    },
    [onAntiAiMarkersChange],
  );

  const focusAntiAiMarker = useCallback((marker: AntiAiMarkerDraft) => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.focus();
    editor.selectionStart = editor.selectionEnd = Math.min(marker.anchor.offset, editor.value.length);
  }, []);

  // Debounced preview update
  useEffect(() => {
    if (previewTextRef.current === source) return;
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      previewTextRef.current = source;
      startTransition(() => setPreview(source));
    }, 150);
    return () => clearTimeout(timerRef.current);
  }, [source]);

  // Synchronize scroll (editor → preview)
  const handleScroll = useCallback(() => {
    const ed = editorRef.current;
    const pv = previewRef.current;
    if (!ed || !pv) return;
    const ratio = ed.scrollTop / (ed.scrollHeight - ed.clientHeight || 1);
    pv.scrollTop = ratio * (pv.scrollHeight - pv.clientHeight || 1);
  }, []);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      queuedPasteCursorRef.current = null;
      commitSource(e.target.value);
    },
    [commitSource],
  );

  // Handle tab key in textarea
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const ta = e.currentTarget;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const val = ta.value;
        const newVal = `${val.substring(0, start)}  ${val.substring(end)}`;
        commitSource(newVal);
        requestAnimationFrame(() => {
          ta.selectionStart = ta.selectionEnd = start + 2;
        });
      }
    },
    [commitSource],
  );

  const replaceInsertedText = useCallback(
    (needle: string, replacement: string): { nextSource: string; nextCursor: number } | null => {
      const current = sourceRef.current;
      const index = current.indexOf(needle);
      if (index < 0) return null;
      const nextSource = current.slice(0, index) + replacement + current.slice(index + needle.length);
      commitSource(nextSource);
      return { nextSource, nextCursor: index + replacement.length };
    },
    [commitSource],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!pasteUpload?.endpoint) return;
      const items = Array.from(e.clipboardData?.items || []);
      const item = items.find((i) => /^image\/(?:png|jpe?g|gif|webp)$/i.test(i.type));
      if (!item) return;
      const file = item.getAsFile();
      if (!file) return;

      e.preventDefault();
      const ta = e.currentTarget;
      setUploadError('');
      const ext = imageExtension(file.type);
      const token = makeUploadToken();
      const filename = `${token}.${ext}`;
      const placeholder = `![image](uploading-${token})`;
      pasteUpload.onUploading?.(true);

      const runUpload = async () => {
        const original = sourceRef.current;
        const queuedCursor =
          queuedPasteCursorRef.current && queuedPasteCursorRef.current.source === original
            ? queuedPasteCursorRef.current.offset
            : null;
        queuedPasteCursorRef.current = null;
        const start = queuedCursor ?? (ta.selectionStart ?? original.length);
        const end = queuedCursor ?? (ta.selectionEnd ?? start);
        try {
          const authorization = pasteUpload.authorize ? await pasteUpload.authorize() : undefined;
          if (authorization === false) return;
          if (original !== sourceRef.current) throw new Error('粘贴位置已变化，请在新位置重新粘贴图片。');
          commitSource(original.slice(0, start) + placeholder + original.slice(end));
          requestAnimationFrame(() => {
            ta.focus();
            ta.selectionStart = ta.selectionEnd = start + placeholder.length;
          });

          const form = new FormData();
          for (const [key, val] of Object.entries(pasteUpload.meta || {})) form.append(key, val);
          for (const [key, val] of Object.entries(authorization || {})) form.set(key, val);
          if (!form.has('operation')) form.append('operation', 'upload_file');
          if (!form.has('filename')) form.append('filename', filename);
          form.append('file', file, filename);

          const res = await fetchHydroResponse(
            pasteUpload.endpoint,
            {
              method: 'POST',
              body: form,
              credentials: 'same-origin',
              headers: { Accept: 'application/json' },
            },
            '图片上传失败',
          );
          if (!res.ok) throw new Error(await readHydroResponseError(res, '图片上传失败'));
          await pasteUpload.onUploaded?.(res, filename);
          const url = pasteUpload.makeUrl ? pasteUpload.makeUrl(filename) : filename;
          const replaced = replaceInsertedText(placeholder, `![image](${url})`);
          if (replaced) {
            queuedPasteCursorRef.current = { source: replaced.nextSource, offset: replaced.nextCursor };
            requestAnimationFrame(() => {
              ta.selectionStart = ta.selectionEnd = replaced.nextCursor;
            });
          }
        } catch (err) {
          console.error('Markdown image upload failed', err);
          replaceInsertedText(placeholder, original.slice(start, end));
          setUploadError(err instanceof Error ? err.message : '图片上传失败');
        }
      };

      try {
        if (pasteUpload.enqueue) await pasteUpload.enqueue(runUpload);
        else await runUpload();
      } finally {
        pasteUpload.onUploading?.(false);
      }
    },
    [commitSource, pasteUpload, replaceInsertedText],
  );

  return (
    <div className={cn('space-y-2', className)}>
      {uploadError ? <p role="alert" className="text-sm text-danger-fg">{uploadError}</p> : null}
      {isLocalized && name ? <input type="hidden" name={name} value={JSON.stringify(drafts)} readOnly /> : null}
      {/* Header bar */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <LangTabs
          langs={keys.length > 1 ? keys : []}
          active={activeLang}
          onChange={(lang) => {
            setActiveLang(lang);
            const text = drafts[lang] || '';
            sourceRef.current = text;
            previewTextRef.current = text;
            setSource(text);
            setPreview(text);
          }}
        />
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-fg-subtle">
          {activeAntiAiPath ? (
            <>
              <Button type="button" size="sm" variant="secondary" onClick={addAntiAiMarker}>
                在光标处插入防 AI 标记
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAntiAiPreview('student')}>
                学生可见效果
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setAntiAiPreview('copy')}>
                复制结果
              </Button>
            </>
          ) : (
            <>
              <span>左侧编辑</span>
              <span>|</span>
              <span>右侧预览</span>
            </>
          )}
        </div>
      </div>

      {activeAntiAiPath && activeAntiAiMarkers.length ? (
        <div
          className="space-y-2 rounded-lg border border-dashed border-warning-line bg-warning-soft p-3"
          data-testid="anti-ai-marker-boundaries"
        >
          <p className="text-xs font-medium text-warning-fg">当前区块的防 AI 边界</p>
          {activeAntiAiMarkers.map((marker) => {
            const contextStart = Math.max(0, marker.anchor.offset - 14);
            const contextEnd = Math.min(source.length, marker.anchor.offset + 14);
            return (
              <div key={marker.id} className="rounded-md bg-surface p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="secondary" size="sm" onClick={() => focusAntiAiMarker(marker)}>
                    防 AI · 位置 {marker.anchor.offset}
                  </Button>
                  <code className="min-w-0 flex-1 truncate text-xs text-fg-subtle">
                    {source.slice(contextStart, marker.anchor.offset)}│{source.slice(marker.anchor.offset, contextEnd)}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      const offset = editorRef.current?.selectionStart ?? marker.anchor.offset;
                      updateAntiAiMarker(marker.id, (current) => ({
                        ...current,
                        anchor: { ...current.anchor, offset },
                        conflict: undefined,
                      }));
                    }}
                  >
                    移到光标
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setEditingMarkerId(editingMarkerId === marker.id ? null : marker.id)}
                  >
                    {editingMarkerId === marker.id ? '收起' : '编辑'}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger-soft"
                    onClick={() => {
                      const nextMarkers = antiAiMarkersRef.current.filter((item) => item.id !== marker.id);
                      antiAiMarkersRef.current = nextMarkers;
                      onAntiAiMarkersChange?.(nextMarkers);
                    }}
                  >
                    删除
                  </Button>
                </div>
                {marker.conflict ? <p className="mt-2 text-xs text-danger-fg">{marker.conflict}</p> : null}
                {editingMarkerId === marker.id ? (
                  <label className="mt-3 block space-y-1.5 text-xs font-medium">
                    注入文本
                    <Textarea
                      value={marker.injectionText}
                      onChange={(event) => updateAntiAiMarker(marker.id, (current) => ({ ...current, injectionText: event.target.value }))}
                      rows={4}
                      className="font-mono"
                    />
                  </label>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {activeAntiAiPath && antiAiPreview ? (
        <section className="rounded-lg border border-line bg-surface p-4" aria-label={antiAiPreview === 'student' ? '学生可见效果' : '复制结果预览'}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <h4 className="text-sm font-semibold text-fg">
              {antiAiPreview === 'student' ? '学生可见效果（不显示隐藏文本）' : '复制结果（显式展示注入文本）'}
            </h4>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAntiAiPreview(null)}>
              关闭
            </Button>
          </div>
          {antiAiPreview === 'student' ? (
            <PreviewWithSamples source={preview} resolveFileUrl={previewFileUrl} />
          ) : (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-surface-sunken p-3 text-xs text-fg">
              {antiAiCopyPreview(source, activeAntiAiMarkers)}
            </pre>
          )}
        </section>
      ) : null}

      {/* Column count and pane height live in `.krypton-md-shell`.
          `--md-shell-h` is the tall-desktop height; narrow and short viewports
          are capped by that stylesheet, not by component utilities. */}
      <div
        className="krypton-md-shell grid grid-cols-1 gap-0.5 overflow-hidden rounded-lg border border-line bg-line md:grid-cols-2"
        style={{ '--md-shell-h': `${minHeight}px` } as CSSProperties}
      >
        {/* Editor pane */}
        <div className="relative h-full min-h-0 bg-bg">
          <div className="pointer-events-none absolute left-0 top-0 select-none px-2 py-2 text-right font-mono text-xs leading-6 text-fg-subtle">
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i}>{i + 1}</div>
            ))}
          </div>
          <Textarea
            ref={editorRef}
            name={isLocalized ? undefined : name}
            value={source}
            onChange={handleChange}
            onScroll={handleScroll}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            className="krypton-markdown-editor h-full min-h-0 resize-none rounded-none border-0 bg-bg py-2 pl-10 pr-3 font-mono leading-6 shadow-none focus-visible:border-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            spellCheck={false}
            placeholder={'在此输入 Markdown 内容…\n支持 LaTeX 公式: $x^2$ 或 $$\\sum_{i=1}^n$$\n支持 HTML 标签'}
          />
        </div>

        {/* Preview pane */}
        <ScrollArea
          viewportRef={previewRef}
          orientation="both"
          className="h-full min-h-0 bg-surface"
          viewportClassName="p-4"
        >
          {preview ? (
            <PreviewWithSamples source={preview} resolveFileUrl={previewFileUrl} />
          ) : (
            <p className="text-sm text-fg-muted">预览区域</p>
          )}
        </ScrollArea>
      </div>
    </div>
  );
}

export const MarkdownEditor = memo(MarkdownEditorImpl);
