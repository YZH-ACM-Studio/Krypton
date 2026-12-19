import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bell, ExternalLink, FileDown, Upload, X } from 'lucide-react';
import { ModuleWorkspace } from '@/components/management/module-workspace';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DataTable } from '@/components/ui/data-table';
import { DateTime } from '@/components/ui/datetime';
import { confirmDialog } from '@/components/ui/dialog';
import { Stat } from '@/components/ui/display';
import { EmptyState } from '@/components/ui/empty-state';
import { FormField, FormRow } from '@/components/ui/form';
import { Input, SearchInput } from '@/components/ui/input';
import { Toolbar } from '@/components/ui/page';
import { PageTabs } from '@/components/ui/page-tabs';
import { Panel } from '@/components/ui/panel';
import { SimpleSelect } from '@/components/ui/select';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { downloadZip } from '@/lib/download-zip';
import {
  filterSigningProgress,
  summarizeSigningProgress,
  type SigningBindingFilter,
  type SigningProgressRow,
  type SigningStatusFilter,
} from './signing-progress';
import {
  formatSigningTime,
  postSigning,
  SIGNING_FIELD_KINDS,
  SIGNING_FIELD_LABELS,
  signingErrorMessage,
  SigningPdfViewer,
  type SigningField,
  type SigningFieldKind,
} from './signing-viewer';

interface AdminData {
  canEdit: boolean;
  schools: Array<{ id: string; name: string }>;
  groups: Array<{ id: string; schoolId: string; name: string }>;
  request: {
    id: string;
    title: string;
    description: string;
    status: string;
    revision: number;
    schoolId: string;
    groupIds: string[];
    collaboratorUids: number[];
    dueAt: string;
    publishedAt: string | null;
  } | null;
  document: { fields: SigningField[]; confirmed: boolean; name: string } | null;
  signUrl: string | null;
  sourceUrl: string | null;
  fileBaseUrl: string | null;
  progress: {
    rows: SigningProgressRow[];
    files: Array<{
      fileId: string;
      filename: string;
      studentRecordId: string;
      studentId: string;
      realName: string;
      signedAt: string;
      version: number;
      current: boolean;
      left: boolean;
    }>;
  };
}

const SIGNING_PROGRESS_PAGE_SIZE = 50;

const signingProgressRowKey = (row: SigningProgressRow): string => row.studentRecordId;

export function AdminCollectSigningPage() {
  const bs = useBootstrap();
  const data = bs.page.data as AdminData;
  const [school, setSchool] = useState(data.request?.schoolId || data.schools[0]?.id || '');
  const [fields, setFields] = useState<SigningField[]>(data.document?.fields || []);
  const [kind, setKind] = useState<SigningFieldKind>('studentId');
  const [marking, setMarking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const draft = !data.request?.publishedAt && data.request?.status === 'draft';
  const savedFieldsJson = useMemo(() => JSON.stringify(data.document?.fields || []), [data.document?.fields]);
  const fieldsDirty = useMemo(() => JSON.stringify(fields) !== savedFieldsJson, [fields, savedFieldsJson]);
  const [tab, setTab] = useState<'settings' | 'document' | 'progress'>(!data.request ? 'settings' : draft ? 'document' : 'progress');
  const sourceFile = useRef<HTMLInputElement>(null);
  const [sourceName, setSourceName] = useState('');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [statusFilter, setStatusFilter] = useState<SigningStatusFilter>('all');
  const [bindingFilter, setBindingFilter] = useState<SigningBindingFilter>('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [progressPage, setProgressPage] = useState(1);
  const signingGroups = useMemo(() => {
    const allowedIds = new Set(data.request?.groupIds || []);
    return data.groups.filter((group) => allowedIds.has(group.id));
  }, [data.groups, data.request?.groupIds]);
  const summary = useMemo(() => summarizeSigningProgress(data.progress.rows), [data.progress.rows]);
  const filteredRows = useMemo(
    () => filterSigningProgress(data.progress.rows, deferredSearch, statusFilter, bindingFilter, groupFilter),
    [data.progress.rows, deferredSearch, statusFilter, bindingFilter, groupFilter],
  );
  useEffect(() => {
    setProgressPage(1);
  }, [deferredSearch, statusFilter, bindingFilter, groupFilter, data.progress.rows]);
  const progressPageCount = Math.max(1, Math.ceil(filteredRows.length / SIGNING_PROGRESS_PAGE_SIZE));
  const safeProgressPage = Math.min(progressPage, progressPageCount);
  const pagedRows = useMemo(() => {
    const start = (safeProgressPage - 1) * SIGNING_PROGRESS_PAGE_SIZE;
    return filteredRows.slice(start, start + SIGNING_PROGRESS_PAGE_SIZE);
  }, [filteredRows, safeProgressPage]);
  const hasFilters = !!search.trim() || statusFilter !== 'all' || bindingFilter !== 'all' || groupFilter !== 'all';
  const url = window.location.pathname;
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const action = async (operation: string, extra: Record<string, unknown> | FormData = {}) => {
    setBusy(true);
    setError('');
    try {
      const body = extra instanceof FormData ? extra : { operation, revision: data.request?.revision, ...extra };
      const response = await postSigning(url, body);
      if (operation === 'copy') {
        const result = (await response.json()) as { redirect: string };
        window.location.assign(domainPath(result.redirect));
      } else window.location.reload();
    } catch (err) {
      setError(signingErrorMessage(err));
      setBusy(false);
    }
  };
  const showPreview = async () => {
    setBusy(true);
    setError('');
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 600;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('浏览器无法创建签名预览');
      ctx.font = '52px sans-serif';
      ctx.fillText('签名示例', 30, 100);
      const response = await postSigning(`${url}/preview`, { fields, signature: canvas.toDataURL('image/png') });
      setPreview(URL.createObjectURL(await response.blob()));
    } catch (err) {
      setError(signingErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const pack = async (history: boolean, filtered = false) => {
    setBusy(true);
    setError('');
    try {
      const rows = filtered
        ? (deferredSearch === search
          ? filteredRows
          : filterSigningProgress(data.progress.rows, search, statusFilter, bindingFilter, groupFilter))
        : data.progress.rows;
      const studentIds = new Set(rows.map((row) => row.studentRecordId));
      const files = data.progress.files.filter((file) => (history || file.current) && (!filtered || studentIds.has(file.studentRecordId)));
      const lists: [string, AdminData['progress']['rows']][] = [
        ['全部名单', rows],
        ['未签署', rows.filter((row) => row.status !== 'signed')],
        ['待绑定', rows.filter((row) => row.status !== 'signed' && row.uid === null)],
      ];
      await downloadZip(`${data.request?.title || '知情书'}${filtered ? '-筛选结果' : history ? '-全部版本' : '-当前签署'}.zip`, [
        { name: '签署清单.json', content: JSON.stringify({ activity: data.request?.title, students: rows, files }, null, 2) },
        ...lists.map(([name, listRows]) => ({
          name: `${name}.csv`,
          content: `\uFEFF${[
            ['学号', '姓名', '状态', '账号绑定', '签署时间'],
            ...listRows.map((row) => [
              row.studentId,
              row.realName,
              row.status === 'signed'
                ? row.resignAllowed
                  ? '已签署，可重签'
                  : '已签署'
                : row.status === 'unbound'
                  ? '未绑定账号'
                  : row.status === 'pending'
                    ? '待完成归档'
                    : '未签署',
              row.uid === null ? '未绑定账号' : '已绑定账号',
              formatSigningTime(row.signedAt),
            ]),
          ]
            .map((cells) =>
              cells
                .map(
                  (value) =>
                    `"${String(value)
                      .replace(/^[=+\-@\t\r]/, "'$&")
                      .replace(/"/g, '""')}"`,
                )
                .join(','),
            )
            .join('\r\n')}`,
        })),
        ...files.map((file) => ({
          name: `${file.left ? '已离组/' : ''}${file.studentRecordId}/${file.filename}`,
          url: domainPath(`${data.fileBaseUrl}${file.fileId}`),
        })),
      ]);
    } catch (err) {
      setError(signingErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const due = data.request?.dueAt
    ? new Date(new Date(data.request.dueAt).getTime() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)
    : '';
  return (
    <ModuleWorkspace
      moduleTitle="文件收集"
      title={data.request ? data.request.title : '新建文档签署'}
      description="上传知情书，标定原文位置，再发布签署链接。"
      navItems={[]}
      hideNav
      bypassPrivGate
      actions={
        <Button asChild variant="secondary">
          <a href={domainPath('/admin/collect')}>
            <ArrowLeft />
            返回列表
          </a>
        </Button>
      }
    >
      {error && (
        <Alert tone="danger" title="操作失败">
          {error}
        </Alert>
      )}
      {busy && <Alert tone="info">正在处理，请稍候…</Alert>}
      {data.request && (
        <div className="border-b border-line">
          <PageTabs
            value={tab}
            onValueChange={setTab}
            aria-label="文档签署管理"
            items={[
              { value: 'progress', label: '签署进度', count: summary.signed },
              { value: 'document', label: '知情书与位置' },
              ...(data.canEdit ? [{ value: 'settings' as const, label: '活动设置' }] : []),
            ]}
          />
        </div>
      )}
      {data.canEdit && (
        <div hidden={tab !== 'settings'}>
          <form method="post">
            <Panel
              title="活动设置"
              footer={
                <div className="flex justify-end">
                  <Button type="submit" variant="primary" disabled={busy}>
                    保存活动设置
                  </Button>
                </div>
              }
            >
              <input type="hidden" name="operation" value="save" />
              <input type="hidden" name="revision" value={data.request?.revision || ''} />
              <input type="hidden" name="description" value={data.request?.description || ''} />
              <div className="flex flex-col gap-5">
                <FormRow columns={2}>
                  <FormField label="活动名称" htmlFor="sign-title">
                    <Input id="sign-title" name="title" defaultValue={data.request?.title} required />
                  </FormField>
                  <FormField label="截止时间" htmlFor="sign-due">
                    <Input id="sign-due" type="datetime-local" name="dueAt" defaultValue={due} required />
                  </FormField>
                </FormRow>
                <FormField label="学校" htmlFor="sign-school" hint={data.request?.publishedAt ? '发布后学校不可更改。' : undefined}>
                  <SimpleSelect
                    id="sign-school"
                    name="schoolId"
                    value={school}
                    onValueChange={setSchool}
                    disabled={!!data.request?.publishedAt}
                    options={data.schools.map((item) => ({ value: item.id, label: item.name }))}
                    required
                  />
                </FormField>
                <FormField label="签署用户组" hint="包括尚未绑定账号的花名册学生。">
                  <div role="group" aria-label="签署用户组" className="grid max-h-64 gap-4 overflow-y-auto py-2 sm:grid-cols-2 lg:grid-cols-3">
                    {data.groups
                      .filter((group) => group.schoolId === school)
                      .map((group) => (
                        <Checkbox
                          key={group.id}
                          name="groupIds"
                          value={group.id}
                          defaultChecked={data.request?.groupIds.includes(group.id)}
                          label={group.name}
                        />
                      ))}
                  </div>
                </FormField>
                <FormField
                  label="教师协作者 UID"
                  htmlFor="sign-collaborators"
                  optional
                  hint="以逗号分隔。协作者只能查看进度、提醒和下载，不能修改文档或代签。"
                >
                  <Input id="sign-collaborators" name="collaboratorUids" defaultValue={data.request?.collaboratorUids.join(', ')} />
                </FormField>
              </div>
            </Panel>
          </form>
        </div>
      )}
      {data.request && (
        <div hidden={tab !== 'document'}>
          <Panel
            title="知情书与签署位置"
            description={data.document?.name}
            actions={
              data.document && (
                <Badge tone={data.document.confirmed && !fieldsDirty ? 'success' : 'warning'}>
                  {data.document.confirmed && !fieldsDirty ? '排版已确认' : '待标定并确认'}
                </Badge>
              )
            }
          >
            <div className="space-y-5">
              {data.canEdit && draft && (
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void action('source', new FormData(event.currentTarget));
                  }}
                >
                  <input type="hidden" name="operation" value="source" />
                  <input type="hidden" name="revision" value={data.request.revision} />
                  <FormField label="知情书文件" htmlFor="sign-source" hint="最大 32 MB、50 页。支持 PDF、DOCX；DOCX 转换后请核对排版。">
                    <input
                      ref={sourceFile}
                      id="sign-source"
                      type="file"
                      name="file"
                      accept=".pdf,.docx"
                      required
                      className="sr-only"
                      onChange={(event) => setSourceName(event.target.files?.[0]?.name || '')}
                    />
                    <Toolbar>
                      <Button type="button" variant="secondary" onClick={() => sourceFile.current?.click()}>
                        <Upload />
                        选择文档
                      </Button>
                      <span className="min-w-0 break-all text-sm text-fg-muted">{sourceName || '尚未选择文件'}</span>
                      <Button type="submit" variant="secondary" disabled={busy || !sourceName}>
                        上传并转换文档
                      </Button>
                    </Toolbar>
                  </FormField>
                </form>
              )}
              {data.sourceUrl && (
                <>
                  {data.canEdit && draft && (
                    <div className="space-y-3 border-y border-line-subtle py-4">
                      <Toolbar>
                        <Button variant="secondary" onClick={() => setMarking(!marking)} disabled={!!preview} aria-pressed={marking}>
                          标定位置
                        </Button>
                        <SimpleSelect
                          ariaLabel="标定字段"
                          className="w-40"
                          value={kind}
                          onValueChange={(value) => {
                            if (SIGNING_FIELD_KINDS.includes(value as SigningFieldKind)) setKind(value as SigningFieldKind);
                          }}
                          options={SIGNING_FIELD_KINDS.map((item) => ({ value: item, label: SIGNING_FIELD_LABELS[item] }))}
                          disabled={!!preview}
                        />
                        <span className="text-sm text-fg-muted">
                          {marking ? '在文档上拖出矩形，可在多页重复放置。' : '开启标定后，依次放置学号、姓名、时间和签名。'}
                        </span>
                      </Toolbar>
                      <div className="flex flex-wrap gap-2">
                        {fields.map((field, index) => (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            key={index}
                            onClick={() => setFields(fields.filter((_, i) => i !== index))}
                            aria-label={`删除第 ${field.page} 页${SIGNING_FIELD_LABELS[field.kind]}位置`}
                          >
                            第 {field.page} 页 · {SIGNING_FIELD_LABELS[field.kind]}
                            <X />
                          </Button>
                        ))}
                      </div>
                      <Toolbar>
                        <Button
                          variant="secondary"
                          disabled={busy || SIGNING_FIELD_KINDS.some((item) => !fields.some((field) => field.kind === item))}
                          onClick={() => void showPreview()}
                        >
                          查看填入示例后的 PDF
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy || SIGNING_FIELD_KINDS.some((item) => !fields.some((field) => field.kind === item))}
                          onClick={() => void action('fields', { fields })}
                        >
                          确认排版并保存位置
                        </Button>
                      </Toolbar>
                    </div>
                  )}
                  {preview && (
                    <Button variant="secondary" onClick={() => setPreview('')}>
                      返回原文标定
                    </Button>
                  )}
                  {tab === 'document' && (
                    <SigningPdfViewer
                      url={preview || domainPath(data.sourceUrl)}
                      fields={preview ? [] : fields}
                      onMark={
                        data.canEdit && draft && marking && !preview
                          ? (field) => {
                              if (fields.length >= 32) setError('最多标定 32 个位置');
                              else setFields([...fields, field]);
                            }
                          : undefined
                      }
                      kind={kind}
                      browserCompat={bs.browserCompat}
                    />
                  )}
                </>
              )}
              {data.canEdit && (
                <Toolbar>
                  {draft ? (
                    <Button variant="primary" disabled={busy || !data.document?.confirmed || fieldsDirty} onClick={() => void action('publish')}>
                      发布签署
                    </Button>
                  ) : (
                    <>
                      {data.request.status === 'published' && (
                        <Button variant="secondary" disabled={busy} onClick={() => void action('close')}>
                          关闭签署
                        </Button>
                      )}
                      {data.request.status === 'closed' && (
                        <Button variant="secondary" disabled={busy} onClick={() => void action('open')}>
                          重新开放
                        </Button>
                      )}
                      <Button variant="secondary" disabled={busy} onClick={() => void action('copy')}>
                        复制为新活动
                      </Button>
                    </>
                  )}
                </Toolbar>
              )}
            </div>
          </Panel>
        </div>
      )}
      {data.request && tab === 'progress' && (
        <div className="space-y-5">
          <section aria-label="签署统计">
            <Panel>
              <div className="grid grid-cols-2 gap-6 lg:grid-cols-4">
                <Stat label="应签人数" value={summary.total} unit="人" hint="当前用户组的完整名单" />
                <Stat label="已签署" value={summary.signed} unit="人" hint="已成功归档，含可重签学生" />
                <Stat label="未签署" value={summary.unsigned} unit="人" hint="包含尚未完成归档的学生" />
                <Stat label="其中未绑定账号" value={summary.unboundUnsigned} unit="人" hint="未签署学生中尚未绑定的部分" />
              </div>
            </Panel>
          </section>
          {data.signUrl && (
            <Panel title="学生签署链接">
              <FormField label="将此链接发给学生" htmlFor="sign-link" hint="未登录或尚未绑定的学生会先完成引导，再自动返回签署。">
                <div className="flex flex-wrap gap-2">
                  <Input
                    id="sign-link"
                    readOnly
                    value={new URL(domainPath(data.signUrl), window.location.origin).href}
                    onFocus={(event) => event.target.select()}
                    className="min-w-0 flex-1"
                  />
                  <Button asChild variant="secondary">
                    <a href={domainPath(data.signUrl)}>
                      <ExternalLink />
                      打开签署页面
                    </a>
                  </Button>
                </div>
              </FormField>
            </Panel>
          )}
          <Panel title="签署名单" description="统计按完整应签名单计算，不随筛选变化；已离组的签署保留在全量下载中。" flush>
            <div className="space-y-4 border-b border-line-subtle p-4">
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <FormField label="搜索学生" htmlFor="signing-student-search">
                  <SearchInput
                    id="signing-student-search"
                    placeholder="姓名或学号"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </FormField>
                <FormField label="用户组" htmlFor="signing-group-filter">
                  <SimpleSelect
                    id="signing-group-filter"
                    value={groupFilter}
                    onValueChange={setGroupFilter}
                    options={[{ value: 'all', label: '全部用户组' }, ...signingGroups.map((group) => ({ value: group.id, label: group.name }))]}
                  />
                </FormField>
                <FormField label="签署状态" htmlFor="signing-status-filter">
                  <SimpleSelect
                    id="signing-status-filter"
                    value={statusFilter}
                    onValueChange={(value) => setStatusFilter(value as SigningStatusFilter)}
                    options={[
                      { value: 'all', label: '全部签署状态' },
                      { value: 'signed', label: '已签署' },
                      { value: 'unsigned', label: '未签署' },
                      { value: 'pending', label: '待完成归档' },
                      { value: 'resign', label: '允许重签' },
                    ]}
                  />
                </FormField>
                <FormField label="账号绑定" htmlFor="signing-binding-filter">
                  <SimpleSelect
                    id="signing-binding-filter"
                    value={bindingFilter}
                    onValueChange={(value) => setBindingFilter(value as SigningBindingFilter)}
                    options={[
                      { value: 'all', label: '全部绑定状态' },
                      { value: 'bound', label: '已绑定账号' },
                      { value: 'unbound', label: '未绑定账号' },
                    ]}
                  />
                </FormField>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <p role="status" className="text-sm text-fg-muted">
                  显示 {filteredRows.length} / {summary.total} 人
                </p>
                {hasFilters && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setSearch('');
                      setStatusFilter('all');
                      setBindingFilter('all');
                      setGroupFilter('all');
                    }}
                  >
                    清除筛选
                  </Button>
                )}
              </div>
              <Toolbar>
                <Button variant="secondary" disabled={busy || !filteredRows.length} onClick={() => void pack(false, true)}>
                  <FileDown />
                  下载筛选结果 ZIP
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => void pack(false)}>
                  下载全部当前签署 ZIP
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => void pack(true)}>
                  下载全部历史版本 ZIP
                </Button>
                {['published', 'closed'].includes(data.request.status) && (
                  <Button variant="secondary" disabled={busy} onClick={() => void action('nudge')}>
                    <Bell />
                    提醒全部待签或重签学生
                  </Button>
                )}
              </Toolbar>
              <p className="text-xs text-fg-subtle">筛选结果包含当前显示名单及这些学生的最新签署 PDF；未签署的学生只导出名单。</p>
            </div>
            <DataTable
              rows={pagedRows}
              rowKey={signingProgressRowKey}
              mobile="stack"
              empty={
                <EmptyState
                  title={hasFilters ? '没有符合筛选条件的学生' : '当前用户组暂无应签学生'}
                  description={hasFilters ? '请调整条件或清除筛选。' : '请检查活动选择的用户组。'}
                />
              }
              columns={[
                {
                  key: 'student',
                  header: '学生',
                  stackRole: 'title',
                  cell: (row) => (
                    <div>
                      <span>{row.realName}</span>
                      <span className="ml-2 font-mono text-xs text-fg-subtle">{row.studentId}</span>
                    </div>
                  ),
                },
                {
                  key: 'status',
                  header: '状态',
                  stackRole: 'meta',
                  cell: (row) => (
                    <Badge tone={row.status === 'signed' ? 'success' : row.status === 'unbound' ? 'warning' : 'neutral'}>
                      {row.status === 'signed'
                        ? row.resignAllowed
                          ? '已签署（可重签）'
                          : '已签署'
                        : row.status === 'pending'
                          ? '待完成归档'
                          : row.status === 'unbound'
                            ? '未绑定账号'
                            : '未签署'}
                    </Badge>
                  ),
                },
                {
                  key: 'binding',
                  header: '账号绑定',
                  cell: (row) => <span className="text-sm text-fg-muted">{row.uid === null ? '未绑定账号' : '已绑定账号'}</span>,
                },
                { key: 'time', header: '签署时间', cell: (row) => <DateTime value={row.signedAt} mode="datetime" /> },
                {
                  key: 'actions',
                  header: '操作',
                  cell: (row) => (
                    <TableActions>
                      {row.currentFileId && <TableAction href={domainPath(`${data.fileBaseUrl}${row.currentFileId}`)}>下载 PDF</TableAction>}
                      {data.canEdit && (row.currentFileId || row.status === 'pending') && (
                        <TableAction
                          disabled={busy}
                          onClick={() => {
                            void confirmDialog(`允许 ${row.realName} 重新签署？旧版本会保留。`, {
                              title: '允许重新签署',
                              confirmLabel: '允许重签',
                            }).then((confirmed) => {
                              if (confirmed) void action('reopen', { studentRecordId: row.studentRecordId });
                            });
                          }}
                        >
                          允许重签
                        </TableAction>
                      )}
                    </TableActions>
                  ),
                },
              ]}
            />
            {progressPageCount > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle px-4 py-3 text-sm text-fg-muted">
                <span>
                  第 {safeProgressPage} / {progressPageCount} 页 · 当前显示 {pagedRows.length} / 共 {filteredRows.length} 人
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={safeProgressPage <= 1}
                    onClick={() => setProgressPage((page) => Math.max(1, page - 1))}
                  >
                    上一页
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={safeProgressPage >= progressPageCount}
                    onClick={() => setProgressPage((page) => Math.min(progressPageCount, page + 1))}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            )}
          </Panel>
        </div>
      )}
    </ModuleWorkspace>
  );
}
