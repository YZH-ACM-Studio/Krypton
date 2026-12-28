import { isRecord } from '@hydrooj/common';
import { Network } from 'lucide-react';
import { type JSX, memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { alertDialog, confirmDialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField } from '@/components/ui/form';
import { SearchInput } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { CourseNodeEditor } from '../node-editor/editor';
import type { CourseNodeVisibility } from '../../mindmap/types';
import type { ChapterDraft } from '../types';
import { type CourseEditorPageData, initialChapterDrafts } from './model';

type MindmapSaveState = 'idle' | 'dirty';

export interface CourseMindmapTabProps {
  data: CourseEditorPageData;
  chapters: ChapterDraft[];
  dirty?: boolean;
  onDirty: () => void;
  active: boolean;
  onChaptersReplaced: (next: ChapterDraft[]) => void;
  onOpenChapter?: (chapterId: number, sectionId: number | null) => void;
  /**
   * Element outside the course form. Outline buttons omit type, so they submit
   * any ancestor form. `null` waits for that element; omit it to render in place.
   */
  editorHost?: HTMLElement | null;
}

interface EditorCourseNode {
  id: string;
  title: string;
  visibility: CourseNodeVisibility;
  canEdit: boolean;
}

interface BoundCourseNode {
  id: string;
  title: string;
  canEdit: boolean;
}

const PANEL_DESCRIPTION = '绑定一个课程节点后，可以用它的知识点生成章节，学生在课程页看到这门课的知识点导图。';
const UNBOUND_LABEL = '不绑定';
const HIDDEN_HINT = '隐藏';
const PRIVATE_HINT = '私人';
const GENERATE_LABEL = '从知识点生成章节';
const BIND_HINT = '换节点随课程一起保存';
const EMPTY_TITLE = '这门课还没绑定课程节点';
const EMPTY_DESCRIPTION = '选择课程节点并保存课程后，可以在这里编辑知识点，也可以用它生成章节。';
const SAVE_BEFORE_EDIT = '保存课程后才能编辑新的课程节点。';
const SEARCH_PLACEHOLDER = '搜索知识点';

function readNodeId(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} must be a node id`);
  return value;
}

function readTitle(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} must be a string`);
  return value;
}

function readEditorCourseNode(value: unknown, index: number): EditorCourseNode {
  if (!isRecord(value)) throw new TypeError(`courseNodes[${index}] must be an object`);
  const field = `courseNodes[${index}]`;
  const visibility = value.visibility;
  if (visibility !== 'public' && visibility !== 'hidden' && visibility !== 'private') throw new TypeError(`${field}.visibility is invalid`);
  if (typeof value.canEdit !== 'boolean') throw new TypeError(`${field}.canEdit must be a boolean`);
  return {
    id: readNodeId(value.id, `${field}.id`),
    title: readTitle(value.title, `${field}.title`),
    visibility,
    canEdit: value.canEdit,
  };
}

function readCourseNodes(value: unknown): EditorCourseNode[] {
  if (!Array.isArray(value)) throw new TypeError('courseNodes must be an array');
  const nodes = value.map((node, index) => readEditorCourseNode(node, index));
  if (new Set(nodes.map((node) => node.id)).size !== nodes.length) throw new TypeError('courseNodes contains a duplicate id');
  return nodes;
}

function readBoundCourseNode(value: unknown): BoundCourseNode | null {
  if (value === null) return null;
  if (!isRecord(value)) throw new TypeError('boundCourseNode must be an object');
  if (typeof value.canEdit !== 'boolean') throw new TypeError('boundCourseNode.canEdit must be a boolean');
  return {
    id: readNodeId(value.id, 'boundCourseNode.id'),
    title: readTitle(value.title, 'boundCourseNode.title'),
    canEdit: value.canEdit,
  };
}

function hasBindingKeys(value: Record<string, unknown>): boolean {
  return Object.hasOwn(value, 'courseNodes') && Object.hasOwn(value, 'boundCourseNode');
}

/**
 * Props win when they already carry the editor GET fields. Otherwise the course
 * editor parser dropped them, and the raw page payload on window still has them.
 * A missing key is not "unbound": unbound is `boundCourseNode: null`.
 * When both sources omit the keys, return null so the tab does not submit an empty binding.
 */
function editorBindingSource(data: CourseEditorPageData): Record<string, unknown> | null {
  const props = data as CourseEditorPageData & Record<string, unknown>;
  if (hasBindingKeys(props)) return props;
  const pageData = window.__KRYPTON_BOOTSTRAP__?.page?.data;
  if (isRecord(pageData) && hasBindingKeys(pageData)) return pageData;
  return null;
}

function courseId(data: CourseEditorPageData): string {
  const course = data.tdoc;
  const raw = course?.docId ?? course?._id ?? '';
  return String(raw);
}

function actionMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  if (isRecord(error) && typeof error.message === 'string' && error.message) return error.message;
  return fallback;
}

/** Same summary rules as the previous course editor. */
function readGenerateResult(body: unknown): { summary: string; notices: string[] } {
  if (!isRecord(body)) return { summary: '章节已按导图更新。', notices: [] };
  const notices = Array.isArray(body.notices) && body.notices.every((item) => typeof item === 'string') ? body.notices : [];
  if (typeof body.createdChapters !== 'number' || typeof body.createdSections !== 'number') {
    return { summary: '章节已按导图更新。', notices };
  }
  if (body.createdChapters === 0 && body.createdSections === 0) return { summary: '已按导图更新现有章节。', notices };
  return { summary: `已新增 ${body.createdChapters} 章、${body.createdSections} 节。`, notices };
}

/**
 * The live generate response has counts and notices only. Replace drafts when a
 * future payload actually includes them; otherwise the caller keeps the old reload.
 */
function readReplacedChapters(body: unknown): ChapterDraft[] | null {
  if (!isRecord(body) || !Object.hasOwn(body, 'chapters')) return null;
  const raw = body.chapters;
  const serialized = typeof raw === 'string' ? raw : Array.isArray(raw) ? JSON.stringify(raw) : null;
  if (!serialized) throw new TypeError('Invalid course chapter payload');
  const next = initialChapterDrafts(serialized);
  if (next.length === 0) throw new TypeError('Invalid course chapter payload');
  return next;
}

async function postCourseOperation(tid: string, body: URLSearchParams, fallback: string): Promise<Response> {
  if (!tid) throw new TypeError('课程编号无效');
  const response = await fetchHydroResponse(`/course/${tid}/edit`, {
    method: 'POST',
    body,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(await readHydroResponseError(response, fallback));
  return response;
}

function reportActionError(courseIdValue: string, action: string, error: unknown, fallback: string): string {
  console.error(`course mindmap ${action} failed`, { courseId: courseIdValue, error });
  return actionMessage(error, fallback);
}

/** Stable picture of the course form. Files use name:size:type; other fields use name plus the string. */
function formSignature(form: HTMLFormElement): string {
  const parts: string[] = [];
  for (const [name, value] of new FormData(form).entries()) {
    if (typeof value === 'string') parts.push(`${name}=${value}`);
    else parts.push(`${name}:${value.size}:${value.type}`);
  }
  return parts.join('\u0000');
}

function areMindmapTabPropsEqual(prev: CourseMindmapTabProps, next: CourseMindmapTabProps): boolean {
  if (!prev.active && !next.active) {
    return prev.data === next.data && prev.editorHost === next.editorHost;
  }
  return (
    prev.data === next.data &&
    prev.chapters === next.chapters &&
    prev.dirty === next.dirty &&
    prev.onDirty === next.onDirty &&
    prev.active === next.active &&
    prev.onChaptersReplaced === next.onChaptersReplaced &&
    prev.onOpenChapter === next.onOpenChapter &&
    prev.editorHost === next.editorHost
  );
}

function CourseMindmapTabImpl({
  data,
  chapters,
  dirty,
  onDirty,
  active,
  onChaptersReplaced,
  onOpenChapter,
  editorHost,
}: CourseMindmapTabProps): JSX.Element {
  const tid = courseId(data);
  const isEdit = data.page_name === 'course_edit';
  const bindingSource = editorBindingSource(data);
  const courseNodes = bindingSource ? readCourseNodes(bindingSource.courseNodes) : [];
  const bound = bindingSource ? readBoundCourseNode(bindingSource.boundCourseNode) : null;
  const savedNodeId = bound ? bound.id : '';
  const [selectedNodeId, setSelectedNodeId] = useState(savedNodeId);
  const [search, setSearch] = useState('');
  const [saveState, setSaveState] = useState<MindmapSaveState>('idle');
  const [formDirty, setFormDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  // Stay mounted after the first open so a save can finish after the tab is hidden.
  // The portal host carries the hidden attribute; do not remount on the way back.
  const [editorOpened, setEditorOpened] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const baselineRef = useRef<string | null>(null);
  const pendingRef = useRef(false);
  const choiceChanged = selectedNodeId !== savedNodeId;
  const unsaved = saveState === 'dirty' || dirty === true || formDirty;
  const locked = unsaved || busy;

  const formChangedNow = (): boolean => {
    const form = rootRef.current?.closest('form');
    const baseline = baselineRef.current;
    if (!(form instanceof HTMLFormElement) || baseline === null) return false;
    return formSignature(form) !== baseline;
  };

  // Capture a baseline once only in standalone renders where parent `dirty` is not provided.
  useEffect(() => {
    if (dirty !== undefined || baselineRef.current !== null) return;
    const form = rootRef.current?.closest('form');
    if (form instanceof HTMLFormElement) {
      baselineRef.current = formSignature(form);
    }
  }, [dirty]);

  useEffect(() => {
    if (active && bound !== null && !choiceChanged) setEditorOpened(true);
  }, [active, bound, choiceChanged]);

  const claim = (): boolean => {
    const changed = dirty === undefined ? formChangedNow() : dirty;
    if (saveState !== 'idle' || formDirty || changed || pendingRef.current) {
      if (changed) setFormDirty(true);
      return false;
    }
    pendingRef.current = true;
    setBusy(true);
    return true;
  };

  const release = () => {
    pendingRef.current = false;
    setBusy(false);
  };

  const generateChaptersFromMindmap = async () => {
    if (!isEdit || !bound || !claim()) return;
    try {
      const accepted = await confirmDialog('根节点的下一层会变成章，再下一层变成小节，更深的内容写进小节正文。已有视频、题目或收集的章节会保留。', {
        title: '从知识点生成章节',
        confirmLabel: '生成',
      });
      if (!accepted) {
        release();
        return;
      }
      setActionError('');
      const response = await postCourseOperation(tid, new URLSearchParams({ operation: 'generate_chapters' }), '从知识点生成章节失败');
      const body: unknown = await response.json();
      const replaced = readReplacedChapters(body);
      if (replaced) onChaptersReplaced(replaced);
      const { summary, notices } = readGenerateResult(body);
      await alertDialog([summary, ...notices].join('\n'), { title: '章节已按导图更新', confirmLabel: '查看章节' });
      window.location.assign(`/course/${tid}/edit`);
    } catch (error) {
      setActionError(reportActionError(tid, 'generate', error, '从知识点生成章节失败'));
      release();
    }
  };

  if (!bindingSource) {
    return (
      <div ref={rootRef} id="course-mindmap-settings" hidden={!active}>
        <Panel title="知识点" description={PANEL_DESCRIPTION}>
          <Alert tone="danger">课程编辑页缺少课程节点</Alert>
        </Panel>
      </div>
    );
  }

  const showEditor = editorOpened && bound !== null && !choiceChanged;
  const editorNode = bound && showEditor ? (
    <CourseNodeEditor
      nodeId={bound.id}
      chapters={chapters}
      search={search}
      onOpenChapter={onOpenChapter}
    />
  ) : null;
  const editor = editorHost
    ? (editorNode ? createPortal(editorNode, editorHost) : null)
    : editorHost === null
      ? null
      : editorNode;

  return (
    <div ref={rootRef} id="course-mindmap-settings" hidden={!active} className="flex min-h-0 flex-1 flex-col gap-4">
      <Panel title="知识点" description={PANEL_DESCRIPTION}>
        <div className="flex flex-col gap-3">
          {!bound && !choiceChanged ? (
            <EmptyState icon={<Network />} title={EMPTY_TITLE} description={EMPTY_DESCRIPTION} />
          ) : null}
          <FormField label="课程节点" htmlFor="course-knowledge-node" hint={BIND_HINT}>
            <SimpleSelect
              id="course-knowledge-node"
              name="knowledgeCourseNodeId"
              value={selectedNodeId}
              onValueChange={(value) => {
                setSelectedNodeId(value);
                setSaveState(value === savedNodeId ? 'idle' : 'dirty');
                onDirty();
              }}
              options={[
                { value: '', label: UNBOUND_LABEL },
                ...courseNodes.map((node) => ({
                  value: node.id,
                  label: node.title,
                  ...(node.visibility === 'hidden'
                    ? { hint: HIDDEN_HINT }
                    : node.visibility === 'private'
                      ? { hint: PRIVATE_HINT }
                      : {}),
                })),
              ]}
              ariaLabel="课程节点"
            />
          </FormField>
          {showEditor ? (
            <SearchInput
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault();
              }}
              placeholder={SEARCH_PLACEHOLDER}
              aria-label={SEARCH_PLACEHOLDER}
              size="sm"
              autoComplete="off"
            />
          ) : null}
          {isEdit && bound ? (
            <div className="flex flex-col items-start gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={locked}
                title={unsaved ? '请先保存课程' : GENERATE_LABEL}
                onClick={() => void generateChaptersFromMindmap()}
              >
                {GENERATE_LABEL}
              </Button>
            </div>
          ) : null}
          {actionError ? <Alert tone="danger">{actionError}</Alert> : null}
        </div>
      </Panel>
      {editor}
      {choiceChanged ? (
        <Panel>
          <p className="text-sm text-fg">{SAVE_BEFORE_EDIT}</p>
        </Panel>
      ) : null}
    </div>
  );
}

export const CourseMindmapTab = memo(CourseMindmapTabImpl, areMindmapTabPropsEqual);
