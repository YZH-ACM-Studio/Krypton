import { buildClientStructuredCodeSurface, type ClientStructuredCodeSegment } from '@hydrooj/common';
import { Archive, ArrowLeft, ArrowRight, CheckCircle2, Copy, Eye, EyeOff, FileCode2, FlaskConical, PencilLine, Plus, Save, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ProblemUnifiedCollabPanel } from '@/components/collab/unified-collab-panel';
import { MarkdownEditor, MarkdownView } from '@/components/markdown-renderer';
import {
  prepareProblemDataWrite,
  problemSaveError,
  useProblemDataWriteGuard,
  useProblemStatementGuard,
  type ProblemDataWriteGuardState,
  type ProblemDataWriteOperation,
} from '@/components/problem-data-write-guard';
import { ProblemSelfCheckBadge } from '@/components/problem-self-check-badge';
import { StructuredRegionAuthorEditor, type AuthorLineRange, type AuthorLineSelection } from '@/components/structured-region-author-editor';
import { StructuredRegionInputs } from '@/components/structured-region-inputs';
import {
  StructuredProblemMetadataPanel,
  type KnowledgeMapOption,
  type KnowledgeMindmapOption,
  type StructuredProblemMetadataState,
} from '@/components/structured-problem-metadata-panel';
import { useFormDirtyState, useUnsavedChangesGuard } from '@/components/unsaved-changes-guard';
import { FileUploader } from '@/components/uploader';
import { Button } from '@/components/ui/button';
import { confirmDialog, confirmFormSubmit } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Toolbar, Workspace } from '@/components/ui/page';
import { SimpleSelect } from '@/components/ui/select';
import { TestCaseHintScope } from '@/components/test-case-hint-scope';
import { Textarea } from '@/components/ui/textarea';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { readAntiAiMarkerDrafts, serializeAntiAiMarkerInput, type AntiAiMarkerDraft } from '@/lib/anti-ai-marker';
import { cn } from '@/lib/cn';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';
import { problemUploadRevision, saveProblemForm } from '@/lib/problem-save-response';
import { parseSelfCheckSummary } from '@/lib/problem-self-check';
import {
  markOverlappingStructuredLineRangesInvalid,
  mergePublicRanges,
  overlaps,
  subtractPublicRanges,
} from '@/lib/structured-code-ranges';
import { structuredCodeCompletionIssues, type StructuredAuthorStage, type StructuredCodeCompletionIssue } from '@/lib/structured-code-readiness';

interface StructuredEditorProblemDoc {
  antiAiMarkers?: unknown;
  archivedAt?: unknown;
  pid?: string | number;
  docId?: string | number;
  title?: string;
  content?: string;
  structureLockedAt?: unknown;
  structureRevision?: number;
  codeEvaluationStatus?: string;
  difficulty?: string | number;
  hidden?: boolean;
  schoolBank?: unknown;
  knowledgeNodeIds?: unknown[];
}
interface DraftLineRange {
  startLine?: unknown;
  endLine?: unknown;
}
interface DraftRegion extends DraftLineRange {
  id?: unknown;
  title?: unknown;
  description?: unknown;
  prompt?: unknown;
}
interface DraftCase {
  input?: unknown;
  output?: unknown;
  hint?: unknown;
  hintPublic?: unknown;
  hintTeacher?: unknown;
}
interface StructuredMainDraft {
  mode?: string;
  lang?: string;
  source?: string;
  publicRanges?: DraftLineRange[];
  regions?: DraftRegion[];
  cases?: DraftCase[];
}
interface TestdataFilePayload {
  name?: unknown;
  size?: unknown;
}
interface StructuredEditorPageData {
  page_name?: string;
  pdoc?: StructuredEditorProblemDoc;
  structuredConfig?: { main?: StructuredMainDraft };
  testdata?: TestdataFilePayload[];
  langRange?: Record<string, string>;
  knowledgeMaps?: KnowledgeMapOption[];
  knowledgeMindmapOptions?: KnowledgeMindmapOption[];
  canUseCustomPid?: unknown;
  statementWriteGuard?: ProblemDataWriteGuardState;
  dataWriteGuard?: ProblemDataWriteGuardState;
  selfCheckEnabled?: boolean;
  selfCheckSummary?: unknown;
  canToggleSchoolBank?: boolean;
  inSchoolBank?: boolean;
  hasPublishedPublicNode?: boolean;
  problemAuthoringCapabilities?: {
    canArchive?: boolean;
    canDelete?: boolean;
    canEditContent?: boolean;
    canEditData?: boolean;
    canEditDraftMetadata?: boolean;
    canEditTags?: boolean;
    canPublish?: boolean;
    canViewData?: boolean;
    canManageCollaborators?: boolean;
    canManageContributions?: boolean;
    canViewSelfCheck?: boolean;
    canEditReferenceSolution?: boolean;
    canRunSelfCheck?: boolean;
  };
}
interface RegionMeta {
  key: string;
  id: string;
  startLine: number;
  endLine: number;
  title: string;
  description: string;
  prompt: string;
  invalid: boolean;
}
interface PublicRangeMeta {
  key: string;
  startLine: number;
  endLine: number;
  invalid: boolean;
}
interface CaseMeta {
  input: string;
  output: string;
  hint?: string;
  hintPublic?: boolean;
  hintTeacher?: boolean;
}
interface TestdataFile {
  name: string;
  size?: number;
}

const EMPTY_VALUES: Record<string, string> = {};
const NOOP = () => {};

function validSourceRange(source: string, range: Pick<RegionMeta, 'startLine' | 'endLine'>) {
  return range.startLine >= 0 && range.endLine > range.startLine && range.endLine <= source.split('\n').length;
}

function caseFileOptions(files: TestdataFile[], current: string) {
  const options = [{ value: '', label: '选择已上传文件' }, ...files.map((file) => ({ value: file.name, label: file.name }))];
  if (current && !files.some((file) => file.name === current)) options.push({ value: current, label: `已缺失 · ${current}` });
  return options;
}

function proposeCasePairs(cases: CaseMeta[], files: TestdataFile[]): CaseMeta[] {
  const names = new Set(files.map((file) => file.name));
  const used = new Set(cases.flatMap((item) => [item.input, item.output]).filter(Boolean));
  const proposed = [...cases];
  for (const input of [...names].filter((name) => name.toLowerCase().endsWith('.in')).sort()) {
    const output = `${input.slice(0, -3)}.out`;
    if (!names.has(output) || used.has(input) || used.has(output)) continue;
    proposed.push({ input, output });
    used.add(input);
    used.add(output);
  }
  return proposed;
}

function CasesEditor({
  cases,
  files,
  onChange,
  disabled = false,
}: {
  cases: CaseMeta[];
  files: TestdataFile[];
  onChange: (cases: CaseMeta[]) => void;
  disabled?: boolean;
}) {
  return (
    <section className="space-y-3 border-t border-line pt-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">测试数据映射</h2>
          <p className="text-xs text-fg-subtle">输入与输出只能从当前题真实存在的文件中选择；同 basename 的 .in/.out 会自动提出配对。</p>
          <p className="text-xs text-fg-subtle">测试点分值仅决定本题内部权重比例；加入试卷后的实际卷面分在组卷页设置。</p>
        </div>
        <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => onChange([...cases, { input: '', output: '' }])}>
          <Plus className="size-3.5" />
          添加测试点
        </Button>
      </div>
      {cases.map((item, index) => (
        <div key={index} className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <SimpleSelect
            value={item.input}
            onValueChange={(value) => onChange(cases.map((row, i) => (i === index ? { ...row, input: value } : row)))}
            options={caseFileOptions(files, item.input)}
            ariaLabel={`测试点 ${index + 1} 输入文件`}
            disabled={disabled}
            className="min-w-0"
          />
          <SimpleSelect
            value={item.output}
            onValueChange={(value) => onChange(cases.map((row, i) => (i === index ? { ...row, output: value } : row)))}
            options={caseFileOptions(files, item.output)}
            ariaLabel={`测试点 ${index + 1} 输出文件`}
            disabled={disabled}
            className="min-w-0"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={disabled}
            onClick={() => onChange(cases.filter((_, i) => i !== index))}
            aria-label="删除测试点"
          >
            <Trash2 className="size-4" />
          </Button>
          <label className="space-y-1 sm:col-span-3">
            <span className="text-xs text-fg-subtle">测试点 {index + 1} 提示</span>
            <Textarea
              value={item.hint || ''}
              onChange={(event) => onChange(cases.map((row, i) => (i === index ? { ...row, hint: event.target.value || undefined } : row)))}
              placeholder="说明这个测试点需要留意的边界或计算规则"
              rows={2}
              disabled={disabled}
            />
          </label>
          <TestCaseHintScope
            label={`测试点 ${index + 1} 文字提示可见范围`}
            item={item}
            disabled={disabled}
            onChange={(flags) => onChange(cases.map((row, i) => (i === index ? { ...row, ...flags } : row)))}
          />
        </div>
      ))}
      {!cases.length ? <p className="text-sm text-fg-muted">尚未映射测试点；上传配对文件或手动添加一行。</p> : null}
      {cases.some((item) => !files.some((file) => file.name === item.input) || !files.some((file) => file.name === item.output)) ? (
        <p role="alert" className="break-words text-sm text-danger-fg">
          映射中存在缺失文件，保存或完成前必须重新选择。
        </p>
      ) : null}
    </section>
  );
}

function StructuredCodeEditor({ kind }: { kind: 'program_fill' | 'function' }) {
  const bs = useBootstrap();
  const data = bs.page.data as StructuredEditorPageData;
  const pdoc: StructuredEditorProblemDoc = data.pdoc || {};
  const initial: StructuredMainDraft = data.structuredConfig?.main || {};
  const isCreate = String(data.page_name || '').startsWith('problem_create_');
  const locked = !!pdoc.structureLockedAt;
  const pid = String(pdoc.pid || pdoc.docId || '');
  const codeEvaluationDraft = pdoc.codeEvaluationStatus === 'draft';
  const [mode, setMode] = useState<'text' | 'compile'>(initial.mode === 'compile' ? 'compile' : 'text');
  const [lang, setLang] = useState(String(initial.lang || ''));
  const [source, setSource] = useState(String(initial.source || ''));
  const [publicRanges, setPublicRanges] = useState<PublicRangeMeta[]>(() =>
    Array.isArray(initial.publicRanges)
      ? initial.publicRanges.map((item: DraftLineRange, index: number) => ({
          key: `public-${index}`,
          startLine: Number(item.startLine),
          endLine: Number(item.endLine),
          invalid: !validSourceRange(String(initial.source || ''), {
            startLine: Number(item.startLine),
            endLine: Number(item.endLine),
          }),
        }))
      : [],
  );
  const [regions, setRegions] = useState<RegionMeta[]>(() => {
    if (!Array.isArray(initial.regions)) return [];
    return initial.regions
      .map((item: DraftRegion, index: number) => {
        const startLine = Number(item.startLine);
        const endLine = Number(item.endLine);
        return {
          key: String(item.id || `new-${index}`),
          id: String(item.id || ''),
          startLine,
          endLine,
          title: String(item.title || ''),
          description: String(item.description || ''),
          prompt: String(item.prompt || ''),
          invalid: !validSourceRange(String(initial.source || ''), { startLine, endLine }),
        };
      })
      .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.key.localeCompare(b.key));
  });
  const [cases, setCases] = useState<CaseMeta[]>(() =>
    Array.isArray(initial.cases)
      ? initial.cases.map((item: DraftCase) => ({
          input: String(item.input || ''),
          output: String(item.output || ''),
          ...(typeof item.hint === 'string' ? { hint: item.hint } : {}),
          ...(typeof item.hintPublic === 'boolean' ? { hintPublic: item.hintPublic } : {}),
          ...(typeof item.hintTeacher === 'boolean' ? { hintTeacher: item.hintTeacher } : {}),
        }))
      : [],
  );
  const [testdataFiles, setTestdataFiles] = useState<TestdataFile[]>(() =>
    Array.isArray(data.testdata)
      ? data.testdata
          .map((file: TestdataFilePayload) => ({ name: String(file.name || ''), size: Number(file.size) || 0 }))
          .filter((file) => file.name)
      : [],
  );
  const structureRevision = useRef(pdoc.structureRevision);
  const [uploadConflict, setUploadConflict] = useState<ReactNode>(null);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const saveDisabled = saving || uploading || Boolean(uploadConflict);
  const [saveAction, setSaveAction] = useState<'save' | 'complete'>('save');
  const [cloning, setCloning] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<ReactNode>('');
  const persistedAntiAiMarkers = readAntiAiMarkerDrafts(pdoc.antiAiMarkers);
  const [antiAiMarkers, setAntiAiMarkers] = useState<AntiAiMarkerDraft[]>(() => persistedAntiAiMarkers);
  const [selection, setSelection] = useState<AuthorLineSelection | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const stagePanelRef = useRef<HTMLDivElement>(null);
  const compileMode = kind === 'function' || mode === 'compile';
  const draftCreation = isCreate && compileMode;
  const langOptions = Object.entries(data.langRange || {}).map(([value, label]) => ({ value, label: String(label) }));
  const cloneLangOptions = langOptions.filter((option) => option.value !== lang);
  const [cloneLang, setCloneLang] = useState('');
  const structureBlocked = regions.length === 0 || regions.some((region) => region.invalid) || publicRanges.some((range) => range.invalid);
  const [metadataState, setMetadataState] = useState<StructuredProblemMetadataState>({
    title: String(pdoc.title || ''),
    selectedKnowledgeCount: Array.isArray(pdoc.knowledgeNodeIds) ? pdoc.knowledgeNodeIds.length : 0,
    hasInvalidKnowledge: false,
    hidden: isCreate || !!pdoc.hidden,
    inSchoolBank: data.inSchoolBank === true || Boolean(pdoc.schoolBank),
  });
  const requiresPublicMindmapNode = !isCreate && (metadataState.hidden === false || metadataState.inSchoolBank === true);
  const capabilities = data.problemAuthoringCapabilities;
  const canEditContent = isCreate || capabilities?.canEditContent !== false;
  const canEditData = isCreate || capabilities?.canEditData === true;
  const canEditDraftMetadata = isCreate || (capabilities ? capabilities.canEditDraftMetadata === true : true);
  const canEditTags = isCreate || (capabilities ? capabilities.canEditTags === true : true);
  const canPublish = !isCreate && (capabilities ? capabilities.canPublish === true : true);
  const canSaveData = !isCreate && compileMode && !canEditContent && capabilities?.canEditData === true;
  const canEditMetadataOrTags = !isCreate && (canEditDraftMetadata || canEditTags);
  const canSaveMetadata = !isCreate && !canEditContent && canEditMetadataOrTags;
  const dataOnlyMode = canSaveData && !canSaveMetadata;
  const canSave = canEditContent || canSaveData || canSaveMetadata;
  const [completionIssues, setCompletionIssues] = useState<StructuredCodeCompletionIssue[]>([]);
  const [activeStage, setActiveStage] = useState<StructuredAuthorStage>(() => (dataOnlyMode ? 'testdata' : 'metadata'));
  const [casesSavedNotice, setCasesSavedNotice] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const stages = useMemo<{ id: StructuredAuthorStage; label: string }[]>(
    () =>
      draftCreation
        ? [{ id: 'metadata', label: '基础信息' }]
        : [
            { id: 'metadata', label: '题面与信息' },
            { id: 'template', label: '模板与作答区' },
            ...(compileMode ? [{ id: 'testdata' as const, label: '测试数据' }] : []),
            { id: 'review', label: '检查与完成' },
          ],
    [compileMode, draftCreation],
  );
  const activeStageIndex = Math.max(
    0,
    stages.findIndex((stage) => stage.id === activeStage),
  );
  const canDelete = !isCreate && capabilities?.canDelete === true;
  const canArchive = !isCreate && capabilities?.canArchive === true && !pdoc.archivedAt;
  const canManageCollaborators = !isCreate && capabilities?.canManageCollaborators === true;
  const canManageContributions = !isCreate && capabilities?.canManageContributions === true;
  const selfCheckEnabled =
    !isCreate &&
    compileMode &&
    data.selfCheckEnabled !== false &&
    (capabilities?.canViewSelfCheck === true || data.selfCheckEnabled === true);
  const selfCheckSummary = selfCheckEnabled ? parseSelfCheckSummary(data.selfCheckSummary) : null;

  const structuredConfig = useMemo(
    () => ({
      main: draftCreation
        ? { mode: kind === 'program_fill' ? 'compile' : 'function', lang }
        : {
            mode: kind === 'program_fill' ? mode : 'function',
            lang,
            source,
            publicRanges: publicRanges.map(({ startLine, endLine }) => ({ startLine, endLine })),
            regions: regions.map((region) => ({
              id: region.id,
              startLine: region.startLine,
              endLine: region.endLine,
              ...(kind === 'function'
                ? {
                    ...(region.title ? { title: region.title } : {}),
                    ...(region.description ? { description: region.description } : {}),
                  }
                : region.prompt
                  ? { prompt: region.prompt }
                  : {}),
            })),
            ...(compileMode ? { cases } : {}),
          },
    }),
    [cases, compileMode, draftCreation, kind, lang, mode, publicRanges, regions, source],
  );
  const readinessIssues = useMemo(
    () =>
      structuredCodeCompletionIssues({
        kind,
        compileMode,
        title: metadataState.title,
        source,
        lang,
        regions,
        publicRanges,
        selectedKnowledgeCount: requiresPublicMindmapNode
          ? metadataState.selectedKnowledgeCount
          : Math.max(1, metadataState.selectedKnowledgeCount),
        hasInvalidKnowledge: metadataState.hasInvalidKnowledge,
        cases,
        files: testdataFiles,
      }),
    [cases, compileMode, kind, lang, metadataState, publicRanges, regions, requiresPublicMindmapNode, source, testdataFiles],
  );
  useEffect(() => {
    if (completionIssues.length) setCompletionIssues(readinessIssues);
  }, [completionIssues.length, readinessIssues]);
  useEffect(() => {
    if (!stages.some((stage) => stage.id === activeStage)) setActiveStage('metadata');
  }, [activeStage, stages]);
  const previewVisible = activeStage === 'template' && previewOpen;
  const previewSurface = useMemo<ClientStructuredCodeSegment[]>(() => {
    if (!previewVisible || structureBlocked) return [];
    try {
      return buildClientStructuredCodeSurface({
        source,
        publicRanges,
        regions: regions.map((region) => ({
          id: region.id || region.key,
          startLine: region.startLine,
          endLine: region.endLine,
          ...(region.title ? { title: region.title } : {}),
          ...(region.description ? { description: region.description } : {}),
          ...(region.prompt ? { prompt: region.prompt } : {}),
        })),
      });
    } catch {
      return [];
    }
  }, [previewVisible, publicRanges, regions, source, structureBlocked]);
  const dirtyState = useFormDirtyState(formRef, JSON.stringify({ structuredConfig, antiAiMarkers }));
  const navigationGuard = useUnsavedChangesGuard(dirtyState.dirty || uploading || saving || cloning || deleting);
  const statementGuard = useProblemStatementGuard(data.statementWriteGuard);
  const filesEndpoint = domainPath(`/p/${encodeURIComponent(pid)}/files`);
  const prepareDataWrite = useCallback(
    (operation: ProblemDataWriteOperation) => prepareProblemDataWrite(filesEndpoint, operation),
    [filesEndpoint],
  );
  const dataGuard = useProblemDataWriteGuard(data.dataWriteGuard, 'data', prepareDataWrite);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadConfirmationRequestId, setUploadConfirmationRequestId] = useState('');
  const toggleUpload = async () => {
    if (uploadOpen) {
      setUploadOpen(false);
      setUploadConfirmationRequestId('');
      return;
    }
    const confirmation = await dataGuard.confirm('上传测试数据', 'files-upload');
    if (!confirmation) return;
    setUploadConfirmationRequestId(typeof confirmation === 'string' ? confirmation : '');
    setUploadOpen(true);
  };
  const localRegionCounter = useRef(0);
  const nextLocalKey = (prefix: string) => {
    localRegionCounter.current += 1;
    return `${prefix}-${localRegionCounter.current}`;
  };
  const goToStage = (stage: StructuredAuthorStage) => {
    setActiveStage(stage);
    // scrollIntoView walks every scrollable ancestor and pushes the shell toolbar off screen.
    requestAnimationFrame(() => {
      stagePanelRef.current?.scrollTo?.({ top: 0 });
    });
  };

  const updateSource = (nextSource: string, mappedRanges: AuthorLineRange[]) => {
    setSource(nextSource);
    const mappedByKey = new Map(mappedRanges.map((range) => [range.key, range]));
    const nextPublic = publicRanges.map((range) => ({ ...range, ...mappedByKey.get(range.key) }));
    const nextRegions = regions.map((region) => ({ ...region, ...mappedByKey.get(region.key) }));
    const all = [...nextPublic, ...nextRegions];
    setPublicRanges(markOverlappingStructuredLineRangesInvalid(nextPublic, all));
    setRegions(
      markOverlappingStructuredLineRangesInvalid(nextRegions, all).sort(
        (a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.key.localeCompare(b.key),
      ),
    );
  };

  const requireSelection = () => {
    if (!selection) {
      setError('请先在完整模板中框选至少一行。');
      return null;
    }
    if (!validSourceRange(source, selection)) {
      setError('所选行已超出当前模板，请重新框选。');
      return null;
    }
    return selection;
  };

  const ensureNoPartialRegion = (target: AuthorLineSelection) => {
    const partial = regions.find((region) => overlaps(region, target) && (target.startLine > region.startLine || region.endLine > target.endLine));
    if (partial) {
      setError('选择只覆盖了现有作答区的一部分；请完整选择该区域，或先删除后重新标记。');
      return false;
    }
    return true;
  };

  const markPublic = () => {
    const target = requireSelection();
    if (!target || !ensureNoPartialRegion(target)) return;
    setRegions((current) => current.filter((region) => !overlaps(region, target)));
    const key = nextLocalKey('public-new');
    setPublicRanges((current) =>
      mergePublicRanges([...subtractPublicRanges(current, target), { key, startLine: target.startLine, endLine: target.endLine, invalid: false }]),
    );
    setError('');
  };

  const markAnswer = () => {
    const target = requireSelection();
    if (!target) return;
    if (kind === 'program_fill' && target.endLine !== target.startLine + 1) {
      setError('程序填空区域只能选择一整行。');
      return;
    }
    if (regions.some((region) => overlaps(region, target))) {
      setError('所选完整行与已有作答区重叠，请重新框选。');
      return;
    }
    setPublicRanges((current) => subtractPublicRanges(current, target));
    const key = nextLocalKey('new');
    setRegions((current) =>
      [
        ...current,
        {
          key,
          id: '',
          startLine: target.startLine,
          endLine: target.endLine,
          title: '',
          description: '',
          prompt: '',
          invalid: false,
        },
      ].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine || a.key.localeCompare(b.key)),
    );
    setError('');
  };

  const markPrivate = () => {
    const target = requireSelection();
    if (!target || !ensureNoPartialRegion(target)) return;
    setPublicRanges((current) => subtractPublicRanges(current, target));
    setRegions((current) => current.filter((region) => !overlaps(region, target)));
    setError('');
  };

  const removeRegion = (index: number) => {
    setRegions((current) => current.filter((_, regionIndex) => regionIndex !== index));
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saveDisabled || cloning || deleting) return;
    if (!canSave) {
      setError('当前协作权限不可保存此题。');
      return;
    }
    const form = event.currentTarget;
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const saveCasesRequested =
      canSaveData && (submitter?.value === 'save-cases' || !canSaveMetadata || activeStage === 'testdata');
    if (saveCasesRequested) {
      if (locked) {
        setError('该题已有提交，测试点映射已锁定。');
        return;
      }
      if (!structureRevision.current) {
        setError('缺少题目版本信息，请刷新页面重试。');
        return;
      }
      const confirmation = await dataGuard.confirm('保存测试点映射', 'files-upload');
      if (!confirmation) return;
      setSaving(true);
      setError('');
      setCasesSavedNotice('');
      try {
        const body = new URLSearchParams({
          operation: 'save_structured_cases',
          editorProblemKind: kind,
          cases: JSON.stringify(cases),
          expectedStructureRevision: String(structureRevision.current),
          ...(typeof confirmation === 'string' ? { activeContainerConfirmation: confirmation } : {}),
        });
        const response = await fetchHydroResponse(window.location.pathname, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body,
        });
        if (!response.ok) throw new Error(await readHydroResponseError(response, '保存测试点映射失败'));
        const result: unknown = await response.json();
        if (result && typeof result === 'object' && 'structureRevision' in result && typeof result.structureRevision === 'number') {
          structureRevision.current = result.structureRevision;
        }
        dirtyState.markClean();
        setCasesSavedNotice('测试点映射已保存。');
      } catch (caught) {
        setError(problemSaveError(caught));
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!canEditContent && canSaveMetadata) {
      setSaving(true);
      setError('');
      try {
        const formData = new FormData();
        formData.set('metadataOnly', 'true');
        const rawForm = new FormData(form);
        if (canEditDraftMetadata) {
          const submittedTitle = rawForm.get('title');
          if (submittedTitle !== null) formData.set('title', String(submittedTitle));
          const submittedDifficulty = rawForm.get('difficulty');
          if (submittedDifficulty !== null) formData.set('difficulty', String(submittedDifficulty));
        }
        if (canEditTags) {
          for (const value of rawForm.getAll('knowledgeNodeIds')) {
            formData.append('knowledgeNodeIds', String(value));
          }
        }
        if (canPublish) {
          const submittedHidden = rawForm.get('hidden');
          if (submittedHidden !== null) formData.set('hidden', String(submittedHidden));
        }
        const { destination } = await saveProblemForm(form, formData, kind);
        dirtyState.markClean();
        navigationGuard.allowNavigation();
        window.location.assign(destination);
      } catch (caught) {
        setError(problemSaveError(caught));
      } finally {
        setSaving(false);
      }
      return;
    }
    const completing = submitter?.value === 'complete';
    const requiresCompleteConfiguration = !draftCreation && (completing || !codeEvaluationDraft);
    if (requiresCompleteConfiguration) {
      const issues = structuredCodeCompletionIssues({
        kind,
        compileMode,
        title: metadataState.title,
        source,
        lang,
        regions,
        publicRanges,
        selectedKnowledgeCount: requiresPublicMindmapNode
          ? metadataState.selectedKnowledgeCount
          : Math.max(1, metadataState.selectedKnowledgeCount),
        hasInvalidKnowledge: metadataState.hasInvalidKnowledge,
        cases,
        files: testdataFiles,
      });
      if (issues.length) {
        setCompletionIssues(issues);
        setError(`还有 ${issues.length} 项配置需要处理，已定位到第一项。`);
        goToStage(issues[0].stage);
        return;
      }
    }
    const submittedSnapshot = dirtyState.snapshot();
    if (submittedSnapshot === null) {
      setError('无法读取当前表单，未发送保存请求。');
      return;
    }
    setSaveAction(completing ? 'complete' : 'save');
    setSaving(true);
    setError('');
    try {
      const formData = new FormData(form);
      const contentChanged = !isCreate && String(formData.get('content') || '') !== String(pdoc.content || '');
      const markerChanged = JSON.stringify(antiAiMarkers) !== JSON.stringify(persistedAntiAiMarkers);
      if (!isCreate && (markerChanged || (contentChanged && persistedAntiAiMarkers.length > 0))) {
        formData.set('antiAiMarkers', JSON.stringify(serializeAntiAiMarkerInput(antiAiMarkers)));
      }
      if (!draftCreation) formData.set('structuredConfig', JSON.stringify(structuredConfig));
      if (!isCreate) {
        if (!structureRevision.current) throw new Error('缺少题目信息，请重新打开题目。');
        formData.set('expectedStructureRevision', String(structureRevision.current));
      }
      if (completing) formData.set('completeCodeEvaluationDraft', 'true');
      const statementChanged = !isCreate && (markerChanged || contentChanged);
      if (statementChanged && !(await statementGuard.confirm(formData))) {
        setSaving(false);
        setSaveAction('save');
        return;
      }
      const { destination } = await saveProblemForm(form, formData, kind);
      if (dirtyState.snapshot() !== submittedSnapshot) {
        console.warn('Structured code problem saved, but local form changed during request; navigation withheld', { destination });
        setError('已保存提交时的内容，后续修改仍保留在本页。');
        setSaving(false);
        setSaveAction('save');
        dirtyState.recompute();
        return;
      }
      dirtyState.markClean();
      navigationGuard.allowNavigation();
      window.location.assign(destination);
    } catch (caught) {
      setError(problemSaveError(caught));
      setSaving(false);
      setSaveAction('save');
    }
  };

  const acceptUploadedFile = (filename: string, responseBody?: Record<string, unknown>) => {
    const files = responseBody?.testdata;
    try {
      if (!Array.isArray(files)) throw new Error('文件已上传，但没有收到测试文件清单，请重新打开题目核对。');
      structureRevision.current = problemUploadRevision(structureRevision.current, responseBody?.structureRevision);
    } catch (cause) {
      console.error('Test file upload could not advance the editor revision', { pid, filename, cause });
      setUploadConflict(problemSaveError(cause));
      return;
    }
    const canonicalFiles = files
      .map((file: TestdataFilePayload) => ({ name: String(file?.name || ''), size: Number(file?.size) || 0 }))
      .filter((file) => file.name);
    setTestdataFiles(canonicalFiles);
    setCases((current) => proposeCasePairs(current, canonicalFiles));
    setError('');
  };

  const cloneForLanguage = async () => {
    if (!cloneLang) {
      setError('请选择克隆后的目标语言。');
      return;
    }
    setCloning(true);
    setError('');
    try {
      const response = await fetchHydroResponse(bs.urls.problems, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          operation: 'copy',
          pids: String(pdoc.docId),
          target: String(bs.domain.id),
          hidden: 'true',
          cloneLang,
        }),
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '克隆题目失败'));
      const ids = await response.json();
      if (!Array.isArray(ids) || !ids[0]) throw new Error('克隆响应缺少新题 ID');
      navigationGuard.allowNavigation();
      window.location.assign(domainPath(`/p/${encodeURIComponent(String(ids[0]))}/edit`));
    } catch (caught) {
      setError((caught as { message?: string } | null)?.message || '克隆失败');
      setCloning(false);
    }
  };

  const deleteProblem = async () => {
    if (!canDelete || deleting) return;
    setDeleting(true);
    setError('');
    try {
      const formData = new FormData();
      formData.set('operation', 'delete');
      const response = await fetchHydroResponse(window.location.pathname, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        body: new URLSearchParams(formData as unknown as URLSearchParams),
      });
      if (!response.ok) throw new Error(await readHydroResponseError(response, '删除题目失败'));
      navigationGuard.allowNavigation();
      window.location.assign(bs.urls.problems);
    } catch (caught) {
      setError((caught as { message?: string } | null)?.message || '删除题目失败');
      setDeleting(false);
    }
  };
  const confirmAndDelete = async () => {
    if (!canDelete || deleting) return;
    const confirmed = await confirmDialog('确认删除这道题？此操作不可撤销。', {
      destructive: true,
      title: '删除题目',
      confirmLabel: '删除',
    });
    if (!confirmed) return;
    await deleteProblem();
  };
  const reviewIssues = completionIssues.length ? completionIssues : readinessIssues;

  return (
    <Workspace className="w-full min-w-0">
      <Toolbar
        className="shrink-0 border-b border-line bg-surface px-4 py-2"
        end={(
          <div className="flex flex-wrap items-center gap-2">
            {selfCheckEnabled ? (
              <>
                <ProblemSelfCheckBadge summary={selfCheckSummary} compact />
                <Button asChild variant="secondary" size="sm">
                  <a href={domainPath(`/p/${encodeURIComponent(pid)}/self-check`)}>
                    <FlaskConical className="size-3.5" />
                    标程与自检
                  </a>
                </Button>
              </>
            ) : null}
            <span className="text-xs text-fg-subtle tabular">
              第 {activeStageIndex + 1} / {stages.length} 步
            </span>
          </div>
        )}
      >
        <span className="min-w-0 truncate text-sm font-semibold text-fg">
          {isCreate ? `新建${kind === 'program_fill' ? '程序填空题' : '代码实现题'}` : `编辑 ${pdoc.title || '题目'}`}
        </span>
        <Button asChild variant="ghost" size="sm" iconOnly>
          <a href={isCreate ? domainPath('/problem/create') : domainPath(`/p/${encodeURIComponent(pid)}`)} aria-label="返回">
            <ArrowLeft />
          </a>
        </Button>
      </Toolbar>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
      {locked ? (
        <p className="border-y border-warning-line bg-warning-soft px-3 py-3 text-sm text-warning-fg">
          该题已有提交：题面勘误仍可保存，私有模板、作答区域和测试映射保持锁定。
        </p>
      ) : null}
      {statementGuard.notice}
      {codeEvaluationDraft && canEditContent ? (
        <p className="border-y border-info-line bg-info-soft px-3 py-3 text-sm text-info-fg">
          草稿仅供编辑。可随时保存，配置齐全后点「完成配置」即可。
        </p>
      ) : null}
      {dataOnlyMode ? (
        <p className="border-y border-info-line bg-info-soft px-3 py-3 text-sm text-info-fg">
          当前为测试数据协作权限：可上传测试数据并保存测试点映射，题面与模板保持只读。
        </p>
      ) : !canEditContent && canSaveData && canSaveMetadata ? (
        <p className="border-y border-info-line bg-info-soft px-3 py-3 text-sm text-info-fg">
          当前为数据与元数据协作权限：可在基础信息页保存标题、难度与标签，在测试数据页保存测试点映射，题面与模板保持只读。
        </p>
      ) : !canSave ? (
        <p className="border-y border-line bg-surface-sunken px-3 py-3 text-sm text-fg-muted">
          当前协作权限仅支持只读查看题目配置。
        </p>
      ) : null}
      {casesSavedNotice ? (
        <p role="status" className="border-y border-success-line bg-success-soft px-3 py-3 text-sm text-success-fg">
          {casesSavedNotice}
        </p>
      ) : null}
      {uploadConflict || error ? (
        <p role="alert" className="break-words border-y border-danger-line bg-danger-soft px-3 py-3 text-sm text-danger-fg">
          {uploadConflict || error}
        </p>
      ) : null}

      <form
        ref={formRef}
        id="structured-code-form"
        method="post"
        onSubmit={submit}
        onChange={dirtyState.recompute}
        inert={saving || cloning || deleting}
        aria-busy={saving || cloning || deleting}
        noValidate
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <input type="hidden" name="editorProblemKind" value={kind} />
        <input type="hidden" name="structuredConfig" value={JSON.stringify(structuredConfig)} />
        {draftCreation ? <input type="hidden" name="codeEvaluationDraft" value="true" /> : null}

        <nav
          data-testid="structured-author-stage-nav"
          aria-label="出题步骤"
          className="mb-6 grid w-full min-w-0 shrink-0 auto-cols-[minmax(12rem,1fr)] grid-flow-col overflow-x-auto overscroll-x-contain border-y border-line"
        >
          {stages.map((stage, index) => (
            <Button
              key={stage.id}
              type="button"
              variant="ghost"
              className={cn(
                "relative justify-start text-left after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:content-['']",
                activeStage === stage.id ? 'text-fg after:bg-brand' : 'text-fg-muted after:bg-transparent',
              )}
              aria-current={activeStage === stage.id ? 'step' : undefined}
              onClick={() => goToStage(stage.id)}
            >
              <span
                aria-hidden="true"
                className={cn(
                  'grid size-6 shrink-0 place-items-center rounded-full border border-line text-xs tabular',
                  activeStage === stage.id ? 'border-fg bg-fg text-bg' : 'bg-surface',
                )}
              >
                {index + 1}
              </span>
              <span className="whitespace-nowrap text-sm font-medium">{stage.label}</span>
            </Button>
          ))}
        </nav>

        <div ref={stagePanelRef} data-testid="structured-author-stage-panel" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <section hidden={activeStage !== 'metadata'} data-stage="metadata" className="space-y-5">
            <fieldset disabled={!canEditContent && !canEditMetadataOrTags} className="space-y-5">
            <div>
              <h2 className="text-lg font-semibold">题面与基础信息</h2>
              <p className="mt-1 text-sm text-fg-muted">先确定题型、标题与知识归属，再编写题面；所有输入都留在当前阶段。</p>
            </div>
            {kind === 'program_fill' ? (
              <section className="max-w-md space-y-2">
                <label className="text-xs font-medium" htmlFor="structured-mode-select">
                  评测方式
                </label>
                <SimpleSelect
                  id="structured-mode-select"
                  ariaLabel="评测方式"
                  value={mode}
                  onValueChange={(value) => setMode(value as 'text' | 'compile')}
                  disabled={!isCreate}
                  options={[
                    { value: 'text', label: '文本比对' },
                    { value: 'compile', label: '拼接编译' },
                  ]}
                />
                {!isCreate ? <p className="text-xs text-fg-subtle">评测方式创建后不可切换。</p> : null}
              </section>
            ) : null}
            {draftCreation ? (
              <section className="w-full space-y-3 rounded-lg border border-line p-4">
                <div>
                  <h3 className="text-sm font-semibold">先固定评测语言</h3>
                  <p className="mt-1 text-xs leading-5 text-fg-subtle">
                    创建后立即获得真实题号，再上传测试数据并编辑模板。草稿始终隐藏，完成校验前不能提交或加入容器。
                  </p>
                </div>
                <SimpleSelect
                  value={lang}
                  onValueChange={setLang}
                  ariaLabel="评测语言"
                  options={langOptions.length ? langOptions : [{ value: '', label: '请选择语言' }]}
                />
              </section>
            ) : null}
            <div className={cn('grid min-w-0 items-start gap-6', !draftCreation && 'lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]')}>
              <StructuredProblemMetadataPanel
                pdoc={pdoc}
                isCreate={isCreate}
                locked={locked}
                knowledgeMaps={data.knowledgeMaps || []}
                mindmapOptions={data.knowledgeMindmapOptions || []}
                canUseCustomPid={data.canUseCustomPid === true}
                canToggleSchoolBank={data.canToggleSchoolBank === true}
                inSchoolBank={data.inSchoolBank === true || Boolean(pdoc.schoolBank)}
                hasPublishedPublicNode={data.hasPublishedPublicNode === true}
                canEditMetadata={canEditContent || canEditDraftMetadata}
                canEditTags={canEditContent || canEditTags}
                canPublish={canPublish}
                formDirty={dirtyState.dirty}
                onMetadataChange={dirtyState.recompute}
                onMetadataStateChange={setMetadataState}
                layout="inline"
                visibilityLockedReason={codeEvaluationDraft ? '完成题面、私有模板、区域与测试数据映射后，才能解除隐藏。' : undefined}
              />
              {!draftCreation ? (
                <section className="min-w-0 space-y-2">
                  <h3 className="text-sm font-semibold">题面</h3>
                  {!canEditContent ? (
                    <div className="rounded-lg border border-line bg-surface-sunken p-4">
                      <MarkdownView content={pdoc.content || ''} className="max-w-prose" />
                    </div>
                  ) : (
                    <MarkdownEditor
                      name="content"
                      value={pdoc.content || ''}
                      minHeight={500}
                      antiAiPath="content"
                      antiAiMarkers={antiAiMarkers}
                      onAntiAiMarkersChange={setAntiAiMarkers}
                    />
                  )}
                </section>
              ) : null}
            </div>
            </fieldset>
          </section>

          {!draftCreation ? (
            <>
              <section hidden={activeStage !== 'template'} data-stage="template" className="flex min-h-0 flex-1 flex-col gap-5">
                <fieldset disabled={!canEditContent} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
                <fieldset disabled={locked} className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
                  <div className="shrink-0">
                    <h2 className="text-lg font-semibold">{compileMode ? '语言、模板与作答区' : '模板与填空区'}</h2>
                    <p className="mt-1 text-sm text-fg-muted">
                      直接框选完整源码中的{kind === 'function' ? '一行或多行' : '一整行'}，再标记学生可见范围与作答范围。
                    </p>
                  </div>
                  <div className="max-w-md shrink-0 space-y-2">
                    <label className="text-xs font-medium" htmlFor="structured-language-select">
                      {compileMode ? '评测语言' : '高亮语言'}
                    </label>
                    <SimpleSelect
                      id="structured-language-select"
                      ariaLabel={compileMode ? '评测语言' : '高亮语言'}
                      value={lang}
                      onValueChange={setLang}
                      disabled={locked || (compileMode && !isCreate)}
                      options={
                        !compileMode
                          ? [{ value: '', label: '不指定高亮语言' }, ...langOptions]
                          : langOptions.length
                            ? langOptions
                            : [{ value: lang, label: lang || '请选择语言' }]
                      }
                    />
                    {compileMode && !isCreate ? <p className="text-xs text-fg-subtle">评测语言创建后不可修改。</p> : null}
                  </div>
                  {!canEditContent ? (
                    <StructuredRegionAuthorEditor
                      lang={lang}
                      source={source}
                      ranges={[
                        ...publicRanges.map((range) => ({ ...range, state: 'public' as const })),
                        ...regions.map((region) => ({
                          key: region.key,
                          startLine: region.startLine,
                          endLine: region.endLine,
                          state: 'answer' as const,
                          invalid: region.invalid,
                        })),
                      ]}
                      onSourceChange={updateSource}
                      onSelectionChange={setSelection}
                      readOnly
                    />
                  ) : (
                    <StructuredRegionAuthorEditor
                      lang={lang}
                      source={source}
                      ranges={[
                        ...publicRanges.map((range) => ({ ...range, state: 'public' as const })),
                        ...regions.map((region) => ({
                          key: region.key,
                          startLine: region.startLine,
                          endLine: region.endLine,
                          state: 'answer' as const,
                          invalid: region.invalid,
                        })),
                      ]}
                      onSourceChange={updateSource}
                      onSelectionChange={setSelection}
                      readOnly={locked}
                    />
                  )}
                  <div className="shrink-0 space-y-2 rounded-lg border border-line bg-surface-sunken p-3">
                    <div className="text-xs text-fg-subtle">
                      {selection ? (
                        <>
                          已选择第 {selection.startLine + 1}–{selection.endLine} 行{selection.expanded ? '（已扩展为完整行）' : ''}
                        </>
                      ) : (
                        '拖动正文或左侧行号选择连续完整行'
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2" aria-label="源码可见性操作">
                      <Button type="button" variant="secondary" size="sm" disabled={!selection} onClick={markPublic}>
                        <Eye className="size-3.5" />
                        公开给学生
                      </Button>
                      <Button type="button" variant="secondary" size="sm" disabled={!selection} onClick={markAnswer}>
                        <PencilLine className="size-3.5" />
                        设为{kind === 'function' ? '作答区' : '填空区'}
                      </Button>
                      <Button type="button" variant="secondary" size="sm" disabled={!selection} onClick={markPrivate}>
                        <EyeOff className="size-3.5" />
                        设为私有
                      </Button>
                    </div>
                    <p className="text-2xs text-fg-subtle">行号前“公 / 答 / 私 / !”与行背景同时标记状态，不只依赖颜色。</p>
                  </div>

                  <div className="flex shrink-0 flex-col gap-5">
                  <section className="space-y-3 border-t border-line pt-5">
                    <div>
                      <h3 className="text-sm font-semibold">作答区域</h3>
                      <p className="text-xs text-fg-subtle">区域 ID 由服务端生成；展示与提交顺序固定按源码位置排列。</p>
                    </div>
                    {regions.map((region, index) => (
                      <div
                        key={region.key}
                        className={cn('space-y-3 rounded-lg border border-line p-3', region.invalid && 'border-danger-line bg-danger-soft')}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium">区域 {index + 1}</span>
                          <span className="font-mono text-xs text-fg-subtle">
                            第 {region.startLine + 1}–{region.endLine} 行 · {region.id ? region.id : '保存后生成 ID'}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="ml-auto"
                            onClick={() => removeRegion(index)}
                            aria-label={`删除区域 ${index + 1}`}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                        {kind === 'function' ? (
                          <div className="grid gap-2 sm:grid-cols-2">
                            <label className="space-y-1.5">
                              <span className="text-xs font-medium">作答区标题（可选）</span>
                              <Input
                                value={region.title}
                                onChange={(event) =>
                                  setRegions((current) => current.map((item, i) => (i === index ? { ...item, title: event.target.value } : item)))
                                }
                                placeholder={`例如 作答区 ${index + 1}`}
                              />
                            </label>
                            <label className="space-y-1.5">
                              <span className="text-xs font-medium">局部要求（可选）</span>
                              <Input
                                value={region.description}
                                onChange={(event) =>
                                  setRegions((current) =>
                                    current.map((item, i) => (i === index ? { ...item, description: event.target.value } : item)),
                                  )
                                }
                                placeholder="说明输入、输出或约束"
                              />
                            </label>
                          </div>
                        ) : (
                          <Input
                            value={region.prompt}
                            onChange={(event) =>
                              setRegions((current) => current.map((item, i) => (i === index ? { ...item, prompt: event.target.value } : item)))
                            }
                            placeholder="填写提示（可选）"
                          />
                        )}
                        {region.invalid ? (
                          <p role="alert" className="break-words text-xs text-danger-fg">
                            模板修改已使这个区域坐标失效；请删除后重新框选，系统不会猜测迁移。
                          </p>
                        ) : null}
                      </div>
                    ))}
                    {!regions.length ? <p className="text-sm text-fg-muted">尚未设置作答区域。</p> : null}
                  </section>

                  <details
                    open={previewOpen}
                    onToggle={(event) => setPreviewOpen(event.currentTarget.open)}
                    className="rounded-lg border border-line p-4"
                  >
                    <summary className="min-h-12 cursor-pointer text-sm font-semibold">查看学生安全预览</summary>
                    {previewVisible ? (
                      <div className="mt-3 min-w-0">
                        {structureBlocked ? (
                          <p role="alert" className="break-words rounded-lg border border-danger-line p-3 text-sm text-danger-fg">
                            请先设置至少一个有效作答区，并修复失效或交叠区间。
                          </p>
                        ) : (
                          <StructuredRegionInputs
                            surface={previewSurface}
                            values={EMPTY_VALUES}
                            onChange={NOOP}
                            lang={lang}
                            singleLine={kind === 'program_fill'}
                            readOnly
                          />
                        )}
                      </div>
                    ) : null}
                  </details>
                  </div>
                </fieldset>
                </fieldset>
              </section>

              {compileMode ? (
                <section hidden={activeStage !== 'testdata'} data-stage="testdata" className="space-y-5">
                  <fieldset disabled={!canEditContent && !canEditData} className="space-y-5">
                  <fieldset disabled={locked} className="space-y-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <h2 className="flex items-center gap-1.5 text-lg font-semibold">
                          <FileCode2 className="size-5" />
                          测试数据
                        </h2>
                        <p className="mt-1 text-sm text-fg-muted">上传输入和输出文件后，在下方核对测试点配对。</p>
                        <p className="mt-0.5 text-xs text-fg-subtle">测试点分值仅决定本题内部权重比例，加入试卷后的卷面分在组卷页设置。</p>
                      </div>
                      <Button type="button" variant="secondary" size="sm" disabled={locked || uploading} onClick={() => void toggleUpload()}>
                        <Upload className="size-4" />
                        {uploadOpen ? '收起上传' : '上传测试数据'}
                      </Button>
                    </div>
                    {dataGuard.notice}
                    {uploadOpen ? (
                      <FileUploader
                        endpoint={filesEndpoint}
                        fieldName="file"
                        meta={{
                          type: 'testdata',
                          ...(uploadConfirmationRequestId ? { activeContainerConfirmation: uploadConfirmationRequestId } : {}),
                        }}
                        maxFileSize={null}
                        maxFiles={null}
                        uploadConcurrency={1}
                        retryOnFailure={false}
                        onUploading={setUploading}
                        onUploaded={acceptUploadedFile}
                        onBatchComplete={() => {
                          if (uploadConfirmationRequestId) {
                            setUploadOpen(false);
                            setUploadConfirmationRequestId('');
                          }
                        }}
                      />
                    ) : null}
                    {testdataFiles.length ? (
                      <div className="flex w-full min-w-0 flex-wrap gap-1.5" aria-label="已上传测试数据">
                        {testdataFiles.map((file) => (
                          <span key={file.name} className="max-w-full min-w-0 break-all rounded-md border border-line px-2 py-1 font-mono text-xs">
                            {file.name}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm text-fg-muted">尚未上传测试数据文件。</p>
                    )}
                    <CasesEditor cases={cases} files={testdataFiles} onChange={setCases} disabled={locked} />
                    <Button asChild variant="ghost" size="sm">
                      <a href={domainPath(`/p/${encodeURIComponent(pid)}/files?section=testdata`)}>打开完整文件管理</a>
                    </Button>
                  </fieldset>
                  </fieldset>
                </section>
              ) : null}

              <section hidden={activeStage !== 'review'} data-stage="review" className="space-y-5">
                <div>
                  <h2 className="text-lg font-semibold">检查并完成</h2>
                  <p className="mt-1 text-sm text-fg-muted">这里汇总服务端完成校验前可以确定的缺项；点击任一项直接回到对应阶段。</p>
                </div>
                {reviewIssues.length ? (
                  <div role="alert" className="break-words rounded-lg border border-danger-line bg-danger-soft p-4">
                    <p className="text-sm font-semibold text-danger-fg">还有 {reviewIssues.length} 项需要处理</p>
                    <ul className="mt-3 space-y-1.5">
                      {reviewIssues.map((issue, index) => (
                        <li key={`${issue.stage}:${issue.message}:${index}`}>
                          <Button
                            type="button"
                            variant="link"
                            className="h-auto min-w-0 justify-start whitespace-normal break-words text-left text-danger-fg"
                            onClick={() => goToStage(issue.stage)}
                          >
                            {issue.message}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <div className="flex items-start gap-3 rounded-lg border border-success-line bg-success-soft p-4">
                    <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success-fg" />
                    <div>
                      <p className="text-sm font-semibold">本地检查已通过</p>
                      <p className="mt-1 text-xs text-fg-subtle">检查通过后即可完成配置，无需先保存草稿。</p>
                    </div>
                  </div>
                )}

                {compileMode && !isCreate && !codeEvaluationDraft && canEditContent && cloneLangOptions.length ? (
                  <section className="w-full space-y-2 rounded-lg border border-line p-4">
                    <h3 className="text-sm font-semibold">克隆为其他语言</h3>
                    <SimpleSelect
                      value={cloneLang}
                      onValueChange={setCloneLang}
                      ariaLabel="克隆目标语言"
                      options={[{ value: '', label: '选择目标语言' }, ...cloneLangOptions]}
                    />
                    <p className="text-xs text-fg-subtle">新题保持隐藏并物理复制测试数据；进入新题后再改写目标语言模板。</p>
                    <Button type="button" variant="secondary" size="sm" disabled={cloning || !cloneLang} onClick={cloneForLanguage}>
                      <Copy className="size-3.5" />
                      {cloning ? '克隆中…' : '创建语言副本'}
                    </Button>
                  </section>
                ) : null}

                {canDelete ? (
                  <section className="rounded-lg border border-danger-line bg-danger-soft p-4" aria-labelledby="structured-danger-heading">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 id="structured-danger-heading" className="text-sm font-semibold text-danger-fg">
                          删除题目
                        </h3>
                        <p className="mt-1 text-xs text-fg-subtle">服务器会先确认题目未被比赛或考试引用，再执行永久删除。</p>
                      </div>
                      <Button type="button" variant="danger-soft" size="sm" disabled={deleting} onClick={() => void confirmAndDelete()}>
                        <Trash2 />
                        {deleting ? '删除中…' : '删除题目'}
                      </Button>
                    </div>
                  </section>
                ) : null}
              </section>
            </>
          ) : null}
        </div>
      </form>
      {!isCreate && (canManageCollaborators || canManageContributions) ? (
        <ProblemUnifiedCollabPanel
          pid={pid}
          pdocId={typeof pdoc.docId === 'number' ? pdoc.docId : Number(pdoc.docId) || undefined}
          structureRevision={pdoc.structureRevision}
          canManageCollaborators={canManageCollaborators}
          canManageContributions={canManageContributions}
        />
      ) : null}
      {!isCreate && canArchive ? (
        <form
          method="post"
          action={String(bs.urls.problems || domainPath('/p'))}
          className="rounded-lg border border-warning-line bg-warning-soft p-4"
          onSubmit={(event) => {
            void confirmFormSubmit(
              event,
              `归档题目「${pdoc.title || pid}」？归档后将强制隐藏。`,
              { destructive: true },
            );
          }}
        >
          <input type="hidden" name="operation" value="archive" />
          <input type="hidden" name="pid" value={String(pdoc.docId)} />
          <input type="hidden" name="reason" value="Archived from structured editor" />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold">归档题目</h3>
              <p className="mt-1 text-xs text-fg-subtle">归档后强制隐藏。可从题库归档列表继续查看。</p>
            </div>
            <Button type="submit" variant="danger-soft" size="sm">
              <Archive />
              归档
            </Button>
          </div>
        </form>
      ) : null}
      {statementGuard.dialog}
      {dataGuard.dialog}
      {navigationGuard.guardDialog}
      </div>
      <footer
        data-testid="structured-author-stage-actions"
        inert={saving || cloning || deleting}
        className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-surface px-4 py-2 pb-safe pb-[max(0.5rem,env(safe-area-inset-bottom))]"
      >
        <Button
          type="button"
          variant="secondary"
          className="w-full sm:w-auto"
          disabled={activeStageIndex === 0}
          onClick={() => goToStage(stages[Math.max(0, activeStageIndex - 1)].id)}
        >
          <ArrowLeft className="size-4" />
          上一步
        </Button>
        {uploading ? <span role="status" className="text-sm text-fg-muted">正在上传测试文件…</span> : null}
        {canSaveData ? (
          <Button
            type="submit"
            form="structured-code-form"
            value="save-cases"
            variant={dataOnlyMode || activeStage === 'testdata' ? 'primary' : 'secondary'}
            disabled={saveDisabled}
            className="w-full sm:w-auto"
          >
            <Save className="size-4" />
            {saving ? '保存中…' : '保存测试点映射'}
          </Button>
        ) : null}
        {canEditContent && codeEvaluationDraft && !locked && !draftCreation ? (
          <Button type="submit" form="structured-code-form" value="save" variant="secondary" disabled={saveDisabled} className="w-full sm:w-auto">
            <Save className="size-4" />
            {saving && saveAction === 'save' ? '保存中…' : '保存草稿'}
          </Button>
        ) : null}
        {canEditContent && !isCreate && !codeEvaluationDraft && activeStageIndex < stages.length - 1 ? (
          <Button
            type="submit"
            form="structured-code-form"
            value="save"
            variant="secondary"
            disabled={saveDisabled}
            className="w-full sm:w-auto"
          >
            <Save className="size-4" />
            {saving ? '保存中…' : '保存'}
          </Button>
        ) : null}
        {!canEditContent && canSaveMetadata && (!canSaveData || activeStage !== 'testdata') ? (
          <Button
            type="submit"
            form="structured-code-form"
            value="save-metadata"
            variant="primary"
            disabled={saveDisabled}
            className="w-full sm:w-auto"
          >
            <Save className="size-4" />
            {saving ? '保存中…' : '保存'}
          </Button>
        ) : null}
        {activeStageIndex < stages.length - 1 ? (
          <Button
            type="button"
            variant={!canEditContent && canSaveMetadata ? 'secondary' : 'primary'}
            className="w-full sm:w-auto"
            onClick={(event) => {
              event.preventDefault();
              goToStage(stages[activeStageIndex + 1].id);
            }}
          >
            下一步
            <ArrowRight className="size-4" />
          </Button>
        ) : !canSave ? null : draftCreation ? (
          <Button type="submit" form="structured-code-form" value="save" variant="primary" disabled={saveDisabled} className="w-full sm:w-auto">
            <Save className="size-4" />
            {saving ? '创建中…' : '创建草稿'}
          </Button>
        ) : codeEvaluationDraft && canEditContent && !locked ? (
          <Button type="submit" form="structured-code-form" value="complete" variant="primary" disabled={saveDisabled} className="w-full sm:w-auto">
            <CheckCircle2 className="size-4" />
            {saving && saveAction === 'complete' ? '校验中…' : '完成配置'}
          </Button>
        ) : canEditContent ? (
          <Button type="submit" form="structured-code-form" value="save" variant="primary" disabled={saveDisabled} className="w-full sm:w-auto">
            <Save className="size-4" />
            {saving ? '保存中…' : '保存'}
          </Button>
        ) : null}
      </footer>
    </Workspace>
  );
}

export function ProgramFillProblemEditorPage() {
  return <StructuredCodeEditor kind="program_fill" />;
}

export function FunctionProblemEditorPage() {
  return <StructuredCodeEditor kind="function" />;
}
