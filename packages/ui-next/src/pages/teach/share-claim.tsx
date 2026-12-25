import {
  isRecord,
  isTeachCollaboratorCapability,
  isTeachCollaboratorPreset,
  parseProblemKind,
  parseTeachType,
  type ProblemKind,
  type SetPurpose,
  type TeachCollaboratorCapability,
  type TeachCollaboratorPreset,
  type TeachType,
} from '@hydrooj/common';
import { Copy, KeyRound, ShieldCheck, Users } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { postJson, teachApi } from './api';
import { TEACH_KIND_LABEL } from './model';
import { teachSetTypeLabel } from './shared-preview-dialog';
import {
  TEACH_COLLAB_CAPABILITY_LABELS,
  TEACH_COLLAB_PRESET_LABELS,
} from './teach-collab-panel';

interface PreviewProblem {
  docId: number;
  pid: string;
  title: string;
  kind: ProblemKind;
  hidden: boolean;
  willGrant: boolean;
  unusable: boolean;
}

interface CopyPreviewData {
  mode: 'copy';
  hint: string;
  type: TeachType;
  rule: string;
  setPurpose: SetPurpose | null;
  title: string;
  ownerName: string;
  createdByName: string;
  note: string;
  expiresAt: string | null;
  remainingUses: number;
  alreadyClaimed: boolean;
  canCreate: boolean;
  problemCount: number;
  problems: PreviewProblem[];
  willGrantHiddenPids: number[];
  unusablePids: number[];
}

interface CollaboratePreviewData {
  mode: 'collaborate';
  hint: string;
  type: TeachType;
  rule: string;
  setPurpose: SetPurpose | null;
  title: string;
  ownerName: string;
  createdByName: string;
  note: string;
  expiresAt: string | null;
  remainingUses: number;
  alreadyClaimed: boolean;
  isOwner: boolean;
  isExistingCollaborator: boolean;
  existingCapabilities: TeachCollaboratorCapability[];
  collabConfig: {
    preset: TeachCollaboratorPreset;
    capabilities: TeachCollaboratorCapability[];
    syncProblemVerify: boolean;
  };
  resultingPreset: TeachCollaboratorPreset;
  resultingCapabilities: TeachCollaboratorCapability[];
  resultingSyncProblemVerify: boolean;
}

type ShareCodePreviewData = CopyPreviewData | CollaboratePreviewData;

interface ShareCodeClaimOutcome {
  ok: true;
  mode: 'copy' | 'collaborate';
  redirectUrl: string;
  title: string;
}

const PREVIEW_FAILED = '分享码无效或已失效';
const CLAIM_FAILED = '领取分享码失败。';

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw new TypeError(`share_preview_invalid:${key}`);
  return value;
}

function readInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`share_preview_invalid:${key}`);
  }
  return value;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== 'boolean') throw new TypeError(`share_preview_invalid:${key}`);
  return value;
}

function readSetPurpose(raw: unknown): SetPurpose | null {
  if (raw === null || raw === undefined) return null;
  if (raw === 'homework' || raw === 'exam' || raw === 'contest') return raw;
  throw new TypeError('share_preview_invalid:setPurpose');
}

function readCapabilities(raw: unknown, key: string): TeachCollaboratorCapability[] {
  if (!Array.isArray(raw)) throw new TypeError(`share_preview_invalid:${key}`);
  return raw.map((item) => {
    if (!isTeachCollaboratorCapability(item)) throw new TypeError(`share_preview_invalid:${key}`);
    return item;
  });
}

function readInts(raw: unknown, key: string): number[] {
  if (!Array.isArray(raw)) throw new TypeError(`share_preview_invalid:${key}`);
  return raw.map((item) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
      throw new TypeError(`share_preview_invalid:${key}`);
    }
    return item;
  });
}

function parsePreviewResponse(raw: unknown): ShareCodePreviewData {
  if (!isRecord(raw)) throw new TypeError('share_preview_invalid');
  const mode = raw.mode;
  const type = parseTeachType(raw.type);
  const base = {
    hint: readString(raw, 'hint'),
    type,
    rule: readString(raw, 'rule'),
    setPurpose: readSetPurpose(raw.setPurpose),
    title: readString(raw, 'title'),
    ownerName: readString(raw, 'ownerName'),
    createdByName: readString(raw, 'createdByName'),
    note: typeof raw.note === 'string' ? raw.note : '',
    expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : null,
    remainingUses: readInteger(raw, 'remainingUses'),
    alreadyClaimed: readBoolean(raw, 'alreadyClaimed'),
  };

  if (mode === 'copy') {
    if (!Array.isArray(raw.problems)) throw new TypeError('share_preview_invalid:problems');
    const problems: PreviewProblem[] = raw.problems.map((entry) => {
      if (!isRecord(entry)) throw new TypeError('share_preview_invalid:problem');
      return {
        docId: readInteger(entry, 'docId'),
        pid: readString(entry, 'pid'),
        title: readString(entry, 'title'),
        kind: parseProblemKind(entry.kind),
        hidden: readBoolean(entry, 'hidden'),
        willGrant: readBoolean(entry, 'willGrant'),
        unusable: readBoolean(entry, 'unusable'),
      };
    });
    return {
      mode: 'copy',
      ...base,
      canCreate: readBoolean(raw, 'canCreate'),
      problemCount: readInteger(raw, 'problemCount'),
      problems,
      willGrantHiddenPids: readInts(raw.willGrantHiddenPids, 'willGrantHiddenPids'),
      unusablePids: readInts(raw.unusablePids, 'unusablePids'),
    };
  }

  if (mode === 'collaborate') {
    if (!isRecord(raw.collabConfig)) throw new TypeError('share_preview_invalid:collabConfig');
    const cfgPreset = raw.collabConfig.preset;
    const resultPreset = raw.resultingPreset;
    if (!isTeachCollaboratorPreset(cfgPreset) || !isTeachCollaboratorPreset(resultPreset)) {
      throw new TypeError('share_preview_invalid:preset');
    }
    return {
      mode: 'collaborate',
      ...base,
      isOwner: readBoolean(raw, 'isOwner'),
      isExistingCollaborator: readBoolean(raw, 'isExistingCollaborator'),
      existingCapabilities: readCapabilities(raw.existingCapabilities, 'existingCapabilities'),
      collabConfig: {
        preset: cfgPreset,
        capabilities: readCapabilities(raw.collabConfig.capabilities, 'collabConfig.capabilities'),
        syncProblemVerify: readBoolean(raw.collabConfig, 'syncProblemVerify'),
      },
      resultingPreset: resultPreset,
      resultingCapabilities: readCapabilities(raw.resultingCapabilities, 'resultingCapabilities'),
      resultingSyncProblemVerify: readBoolean(raw, 'resultingSyncProblemVerify'),
    };
  }

  throw new TypeError('share_preview_invalid:mode');
}

function parseClaimOutcome(raw: unknown): ShareCodeClaimOutcome {
  if (!isRecord(raw) || raw.ok !== true) throw new TypeError('share_claim_invalid');
  const mode = raw.mode;
  if (mode !== 'copy' && mode !== 'collaborate') throw new TypeError('share_claim_invalid:mode');
  return {
    ok: true,
    mode,
    redirectUrl: readString(raw, 'redirectUrl'),
    title: readString(raw, 'title'),
  };
}

function parseLandingPayload(raw: unknown): { initialCode: string } {
  if (!isRecord(raw)) return { initialCode: '' };
  return {
    initialCode: typeof raw.initialCode === 'string' ? raw.initialCode.trim() : '',
  };
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return fallback;
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return fallback;
}

function formatExpiry(iso: string | null): string {
  if (!iso) return '长期有效';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function ShareClaimFlow({
  initialCode = '',
  autoPreview = false,
  onSuccess,
}: {
  initialCode?: string;
  autoPreview?: boolean;
  onSuccess?: (outcome: ShareCodeClaimOutcome) => void;
}): ReactElement {
  const [codeInput, setCodeInput] = useState(initialCode);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ShareCodePreviewData | null>(null);
  const [customTitle, setCustomTitle] = useState('');
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  const runPreview = useCallback(async (rawCode: string) => {
    const trimmed = rawCode.trim();
    if (!trimmed) {
      setPreviewError('请输入分享码。');
      setPreview(null);
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    setClaimError(null);
    try {
      const raw = await postJson(teachApi.shareCodePreview, { code: trimmed }, PREVIEW_FAILED);
      const parsed = parsePreviewResponse(raw);
      setPreview(parsed);
      setCustomTitle(parsed.title);
    } catch (error) {
      setPreview(null);
      setPreviewError(messageOf(error, PREVIEW_FAILED));
    } finally {
      setPreviewBusy(false);
    }
  }, []);

  useEffect(() => {
    if (autoPreview && initialCode.trim() !== '') {
      void runPreview(initialCode);
    }
  }, [autoPreview, initialCode, runPreview]);

  const handlePreviewSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runPreview(codeInput);
  };

  const handleClaim = async () => {
    if (!preview || claimBusy) return;
    setClaimBusy(true);
    setClaimError(null);
    try {
      const body: Record<string, unknown> = { code: codeInput.trim() };
      if (preview.mode === 'copy' && customTitle.trim() !== '') {
        body.title = customTitle.trim();
      }
      const raw = await postJson(teachApi.shareCodeClaim, body, CLAIM_FAILED);
      const outcome = parseClaimOutcome(raw);
      toast.success(outcome.mode === 'copy' ? '已复制为我的题目集草稿' : '已加入题目集协作');
      if (onSuccess) {
        onSuccess(outcome);
      } else {
        window.location.assign(domainPath(outcome.redirectUrl));
      }
    } catch (error) {
      setClaimError(messageOf(error, CLAIM_FAILED));
      setClaimBusy(false);
    }
  };

  const canSubmitClaim = preview !== null
    && !preview.alreadyClaimed
    && (preview.mode === 'copy' ? preview.canCreate : !preview.isOwner);

  return (
    <div className="flex flex-col gap-4">
      <form className="flex flex-wrap items-center gap-2" onSubmit={handlePreviewSubmit}>
        <Input
          aria-label="分享码"
          placeholder="输入题目集分享码，例如 KT-XXXX-XXXX-XXXX-XXXX-XXXX"
          value={codeInput}
          disabled={previewBusy || claimBusy}
          className="min-w-0 flex-1 font-mono"
          onChange={(event) => {
            setCodeInput(event.target.value);
            if (preview) setPreview(null);
            if (previewError) setPreviewError(null);
          }}
        />
        <Button type="submit" variant="secondary" loading={previewBusy} disabled={claimBusy}>
          <KeyRound className="size-4" aria-hidden="true" />
          预览内容
        </Button>
      </form>

      {previewError ? <Alert tone="danger">{previewError}</Alert> : null}

      {preview ? (
        <div className="flex flex-col gap-4 rounded-lg border border-line bg-surface-sunken/30 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="soft" tone={preview.mode === 'copy' ? 'info' : 'brand'}>
                  {preview.mode === 'copy' ? '复制为独立草稿' : '邀请加入协作者'}
                </Badge>
                <Badge variant="outline">
                  {teachSetTypeLabel(preview.type, preview.rule, preview.setPurpose)}
                </Badge>
              </div>
              <h3 className="text-base font-semibold text-fg">{preview.title}</h3>
              <p className="text-xs text-fg-subtle">
                {`所有者：${preview.ownerName} · 分享者：${preview.createdByName} · 剩余可用 ${preview.remainingUses} 次 · 有效期：${formatExpiry(preview.expiresAt)}`}
              </p>
              {preview.note ? <p className="text-xs text-fg-muted">{`附言：${preview.note}`}</p> : null}
            </div>
          </div>

          {preview.alreadyClaimed ? (
            <Alert tone="warning">您已经领取过这个分享码，不能重复领取。</Alert>
          ) : null}

          {preview.mode === 'copy' ? (
            <div className="flex flex-col gap-3">
              {!preview.canCreate ? (
                <Alert tone="danger">您没有创建此类型题目集的权限，无法通过该分享码复制。</Alert>
              ) : null}

              {preview.willGrantHiddenPids.length > 0 ? (
                <Alert tone="info">
                  {`确认复制后，分享者将向您定向授权 ${preview.willGrantHiddenPids.length} 道非托管隐藏题（仅限查看题面与在本题集选用，不入学校题库且不可二次分享）。`}
                </Alert>
              ) : null}

              {preview.unusablePids.length > 0 ? (
                <Alert tone="warning">
                  {`有 ${preview.unusablePids.length} 道题目您当前无权选用或尚未就绪，复制草稿时将自动跳过。`}
                </Alert>
              ) : null}

              <div className="space-y-1.5">
                <label htmlFor="share-claim-copy-title" className="text-xs font-medium text-fg">
                  新草稿标题
                </label>
                <Input
                  id="share-claim-copy-title"
                  maxLength={64}
                  value={customTitle}
                  disabled={!canSubmitClaim || claimBusy}
                  onChange={(event) => setCustomTitle(event.target.value)}
                />
              </div>

              <div className="space-y-1.5">
                <p className="text-xs font-medium text-fg">{`题单预览（共 ${preview.problemCount} 题）`}</p>
                {preview.problems.length === 0 ? (
                  <p className="text-xs text-fg-subtle">该题目集暂未添加题目。</p>
                ) : (
                  <ul className="max-h-56 divide-y divide-line-subtle overflow-y-auto rounded-md border border-line-subtle bg-surface px-3">
                    {preview.problems.map((problem) => (
                      <li key={problem.docId} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                        <span className="min-w-0 flex-1 truncate">
                          <span className="mr-1.5 font-mono text-fg-subtle">{problem.pid || `#${problem.docId}`}</span>
                          <span className="text-fg">{problem.title}</span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <Badge variant="outline" size="sm">{TEACH_KIND_LABEL[problem.kind]}</Badge>
                          {problem.willGrant ? (
                            <Badge variant="soft" tone="info" size="sm">随码定向授权</Badge>
                          ) : null}
                          {problem.unusable ? (
                            <Badge variant="soft" tone="warning" size="sm">无权使用 · 将跳过</Badge>
                          ) : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {preview.isOwner ? (
                <Alert tone="warning">您是这个题目集的所有者，无需通过协作分享码加入。</Alert>
              ) : null}
              {!preview.isOwner && preview.isExistingCollaborator ? (
                <Alert tone="info">
                  您已是该题目集的协作者，确认后将按权限并集升级，不会降级您原有的高权限。
                </Alert>
              ) : null}
              <div className="rounded-md border border-line-subtle bg-surface p-3 space-y-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <ShieldCheck className="size-4 text-fg-subtle" aria-hidden="true" />
                  <span className="font-medium text-fg">
                    {`加入后角色档位：${TEACH_COLLAB_PRESET_LABELS[preview.resultingPreset]}`}
                  </span>
                  {preview.resultingSyncProblemVerify ? (
                    <Badge variant="soft" tone="info" size="sm">同步授予赛内题目验题权</Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {preview.resultingCapabilities.map((cap) => (
                    <Badge key={cap} variant="secondary" size="sm">
                      {TEACH_COLLAB_CAPABILITY_LABELS[cap]}
                    </Badge>
                  ))}
                </div>
              </div>
            </div>
          )}

          {claimError ? <Alert tone="danger">{claimError}</Alert> : null}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="primary"
              disabled={!canSubmitClaim}
              loading={claimBusy}
              onClick={() => { void handleClaim(); }}
            >
              {preview.mode === 'copy' ? (
                <>
                  <Copy className="size-4" aria-hidden="true" />
                  确认复制为我的草稿
                </>
              ) : (
                <>
                  <Users className="size-4" aria-hidden="true" />
                  确认加入协作
                </>
              )}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ShareClaimDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactElement {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>通过分享码导入 / 加入</DialogTitle>
          <DialogDescription>
            输入其他老师发送的题目集分享码，先只读预览内容或权限，再确认复制草稿或加入协作。
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {open ? (
            <ShareClaimFlow
              onSuccess={(outcome) => {
                onOpenChange(false);
                window.location.assign(domainPath(outcome.redirectUrl));
              }}
            />
          ) : null}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

export function TeachShareClaimPage(): ReactElement {
  const bootstrap = useBootstrap();
  const { initialCode } = parseLandingPayload(bootstrap.page.data);

  return (
    <Page width="form">
      <PageHeader
        title="题目集分享码"
        description="先预览题目集信息与将获得的权限，确认后再复制草稿或加入协作。"
      />
      <Panel title="领取分享码">
        <ShareClaimFlow initialCode={initialCode} autoPreview={initialCode !== ''} />
      </Panel>
    </Page>
  );
}
