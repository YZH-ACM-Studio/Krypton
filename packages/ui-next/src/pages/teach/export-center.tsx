import { Download, RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { MiniTabs } from '@/components/ui/mini-tabs';
import {
  downloadTeachingFiles, individualScores, loadExportPreview, selectionCounts, selectPreview,
  type ExportOptions, type ExportPreview, type GradeFilter,
} from './export-center-model';
import { effectiveTeachCapabilities, type TeachWorkbenchPayload } from './model';
import { redrawPaperSample } from './paper-export-actions';

function errorMessage(cause: unknown): string {
  return cause instanceof Error && cause.message ? cause.message : '导出失败，请重试。';
}

function ExportDialog({ payload, random, filter, close }: {
  payload: TeachWorkbenchPayload;
  random: boolean;
  filter: GradeFilter | null;
  close: () => void;
}) {
  const { container } = payload;
  const caps = effectiveTeachCapabilities(payload.capabilities);
  const individual = individualScores(payload);
  const practice = container.type === 'practice';
  const [blank, setBlank] = useState(false);
  const [answers, setAnswers] = useState(false);
  const [reference, setReference] = useState(false);
  const [grades, setGrades] = useState(false);
  const [papers, setPapers] = useState(false);
  const [round, setRound] = useState<ExportOptions['round']>('scored');
  const [scope, setScope] = useState<'sample' | 'pool'>('sample');
  const [redrawn, setRedrawn] = useState(false);
  const [useFilter, setUseFilter] = useState(Boolean(filter));
  // null is an explicit all-students selection. Clearing the last group must leave the download disabled.
  const [groups, setGroups] = useState<string[] | null>(null);
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const busy = useRef(false);
  const needsStudents = grades || papers;

  useEffect(() => {
    if (!needsStudents) return;
    let cancelled = false;
    setLoadError('');
    setPreview(null);
    loadExportPreview(payload).then((result) => {
      if (!cancelled) setPreview(result);
    }).catch((cause: unknown) => {
      if (!cancelled) setLoadError(errorMessage(cause));
    });
    return () => { cancelled = true; };
  }, [needsStudents, payload, retry]);

  const lockedGroup = useFilter && filter ? filter.groupId : null;
  const groupIds = lockedGroup ? [lockedGroup] : groups ?? [];
  const emptyScope = !lockedGroup && groups?.length === 0;
  const staleGroups = preview && groupIds.some((id) => !preview.data.groups.some((group) => group.id === id));
  const filtered = preview && useFilter && filter && !staleGroups
    ? selectPreview(preview, filter, lockedGroup ? [lockedGroup] : []) : preview;
  const staleFilter = useFilter && filter && filtered && !staleGroups && selectionCounts(filtered).total !== filter.keys.size;
  const selection = filtered && !emptyScope && !staleGroups && !staleFilter
    ? (lockedGroup || !groupIds.length ? filtered : selectPreview(filtered, null, groupIds)) : null;
  const count = selection && selectionCounts(selection);
  const canSubmit = Boolean(blank || answers || needsStudents)
    && (!needsStudents || Boolean(count?.total && (!papers || count.started)));
  const zip = papers || Number(blank) + Number(answers) + Number(grades) > 1;
  const unit = container.participationMode === 'team' ? '支队伍' : '人';

  async function submit() {
    if (!canSubmit || busy.current) return;
    busy.current = true;
    setError('');
    setProgress('正在准备文件…');
    try {
      await downloadTeachingFiles(payload, {
        blank, answers, grades, papers, round, paper: { scope: random ? scope : 'sample', referenceCode: answers && reference },
      }, selection, groupIds, setProgress);
      close();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      busy.current = false;
      setProgress('');
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy.current) close(); }}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>导出题目集资料</DialogTitle>
          <DialogDescription>{container.title}</DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <fieldset className="flex min-w-0 flex-col gap-4" disabled={Boolean(progress)}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Checkbox label="空白卷" description="Word · 不含答案" checked={blank} onCheckedChange={setBlank} />
              {caps.canExportAnswers ? (
                <Checkbox label="标准答案卷" description="Word · 默认附客观题答案" checked={answers} onCheckedChange={setAnswers} />
              ) : null}
              {caps.canViewGrades ? (
                <Checkbox
                  label={practice ? '练习进度' : '成绩单'}
                  description={individual ? 'Excel · 成绩汇总和逐题明细'
                    : caps.canViewRoster ? 'Excel · 按成绩页各列导出'
                      : container.participationMode === 'team' ? 'Excel · 按队伍导出，不含花名册' : 'Excel · 仅含已参加的账号和成绩'}
                  checked={grades}
                  onCheckedChange={setGrades}
                />
              ) : null}
              {individual && caps.canExportStudentPapers ? (
                <Checkbox label="学生答卷" description="Word · 按用户组打包" checked={papers} onCheckedChange={setPapers} />
              ) : null}
            </div>
            {answers ? (
              <Checkbox
                label="附参考代码"
                description="逐题检查查看权限。函数题和程序填空只附作答区答案。"
                checked={reference}
                onCheckedChange={setReference}
              />
            ) : null}
            {random && (blank || answers) ? (
              <div className="space-y-2 border-t border-line pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <MiniTabs
                    aria-label="试卷范围"
                    value={scope}
                    onValueChange={setScope}
                    items={[
                      { value: 'sample', label: '正式规则样卷' }, { value: 'pool', label: '完整题池' },
                    ]}
                  />
                  {scope === 'sample' ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        redrawPaperSample(container.type, container.id);
                        setRedrawn(true);
                        setError('');
                      }}
                    >
                      <RefreshCw />重新抽取样卷
                    </Button>
                  ) : null}
                </div>
                <p role="status" className="text-sm text-fg-muted">
                  {scope === 'pool' ? '列出全部候选题和各池抽取数量。'
                    : `${redrawn ? '已切换到新样卷。' : ''}空白卷与答案卷共用同一套题，不占用学生作答次数。`}
                </p>
              </div>
            ) : null}
            {papers ? (
              <div className="space-y-2 border-t border-line pt-3">
                <MiniTabs
                  aria-label="答卷轮次"
                  value={round}
                  onValueChange={setRound}
                  items={[
                    { value: 'scored', label: '计分轮' }, { value: 'latest', label: '最后一次作答' },
                  ]}
                />
                <p className="text-sm text-fg-muted">{round === 'latest'
                  ? '按最后一轮导出。末次代码另列提交得分，保留该轮实际成绩，Excel 仍取计分轮。'
                  : '与成绩单的计分轮一致。作答中仅含已保存的答案和正式提交的代码，标注暂计成绩。'}</p>
              </div>
            ) : null}
            {needsStudents ? (
              <div className="space-y-3 border-t border-line pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium">导出范围</span>
                  {filter ? (
                    <Checkbox
                      label="沿用成绩页筛选（全部分页）"
                      checked={useFilter}
                      onCheckedChange={(checked) => {
                        setUseFilter(checked);
                        setGroups(null);
                      }}
                    />
                  ) : null}
                </div>
                {loadError ? (
                  <Alert tone="danger" action={<Button type="button" size="sm" variant="secondary" onClick={() => setRetry((n) => n + 1)}>重试</Button>}>
                    {loadError}
                  </Alert>
                ) : !preview ? <p role="status">正在读取名单…</p> : (
                  <>
                    {staleGroups ? <Alert tone="warning">所选用户组不在当前名单中，请重新选择范围。</Alert> : null}
                    {staleFilter ? <Alert tone="warning">成绩名单已变化，请刷新成绩页或取消沿用筛选后重新选择。</Alert> : null}
                    {preview.data.groups.length && !lockedGroup ? (
                      <div className="grid max-h-40 grid-cols-2 gap-2 overflow-auto">
                        <Checkbox label="全部用户组及未分组" checked={groups === null} onCheckedChange={(checked) => setGroups(checked ? null : [])} />
                        {preview.data.groups.map((group) => (
                          <Checkbox
                            key={group.id}
                            label={group.name}
                            checked={groups?.includes(group.id) ?? false}
                            onCheckedChange={(checked) =>
                              setGroups((ids) => checked ? [...(ids ?? []), group.id] : (ids ?? []).filter((id) => id !== group.id))}
                          />
                        ))}
                      </div>
                    ) : null}
                    {emptyScope ? <p role="status">请选择导出范围。</p> : null}
                    {count ? (
                      <div role="status" className="rounded-lg bg-surface-sunken px-3 py-2 text-sm tabular">
                        {lockedGroup ? `${preview.data.groups.find(({ id }) => id === lockedGroup)?.name} · ` : ''}
                        {count.total} {unit}
                        {papers ? ` · 已开卷 ${count.started} 人 · 分组后 ${count.files} 份答卷` : ''}
                        {papers && !count.started ? '，当前没有可导出的答卷' : ''}
                      </div>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </fieldset>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          {progress ? <p className="text-sm text-fg-muted" role="status">{progress}</p> : null}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={Boolean(progress)} onClick={close}>取消</Button>
          <Button type="button" variant="primary" loading={Boolean(progress)} disabled={!canSubmit} onClick={() => void submit()}>
            <Download />{zip ? '下载 ZIP' : '下载文件'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function TeachExportButton({ payload, filter }: {
  payload: TeachWorkbenchPayload;
  filter: { current: GradeFilter | null };
}) {
  const [dialog, setDialog] = useState<{ filter: GradeFilter | null } | null>(null);
  const { container: { type, id }, paper } = payload;
  const random = Boolean(paper.examPaperQuotas || paper.drawPools?.length);
  // Word and print share the same sample even when the export dialog is closed.
  useLayoutEffect(() => {
    if (!random) redrawPaperSample(type, id);
  }, [type, id, random]);
  return (
    <>
      <Button type="button" variant="secondary" onClick={() => setDialog({ filter: filter.current })}>
        <Download />导出
      </Button>
      {dialog ? <ExportDialog payload={payload} random={random} filter={dialog.filter} close={() => setDialog(null)} /> : null}
    </>
  );
}
