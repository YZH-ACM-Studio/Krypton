import { useState } from 'react';
import { Trash2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { confirmFormSubmit } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Panel } from '@/components/ui/panel';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useBootstrap } from '@/lib/bootstrap';
import { UserAccountShell } from './user-account-shell';

interface UserFileDoc {
  _id?: string;
  name?: string;
  filename?: string;
  size?: number;
}

interface UserFilesPageData {
  files?: UserFileDoc[];
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FilesPanel() {
  const bs = useBootstrap();
  const data = bs.page.data as UserFilesPageData;
  const files: UserFileDoc[] = data.files || [];
  const [uploadName, setUploadName] = useState('');
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());

  const toggleFile = (name: string) => {
    setSelectedFiles((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };
  const selectedList = Array.from(selectedFiles);

  return (
    <div className="flex flex-col gap-4">
      <Panel title="上传文件">
        <form method="post" encType="multipart/form-data" className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
          <input type="hidden" name="operation" value="upload_file" />
          <FormField label="选择文件" htmlFor="user-file">
            <input
              id="user-file"
              type="file"
              name="file"
              className="block w-full text-sm file:mr-3 file:rounded-md file:border-0 file:bg-brand file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-on-brand"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                if (file) setUploadName(file.name);
              }}
            />
          </FormField>
          <FormField label="保存为" htmlFor="user-filename">
            <Input
              id="user-filename"
              name="filename"
              value={uploadName}
              onChange={(event) => setUploadName(event.target.value)}
              placeholder="文件名"
              required
            />
          </FormField>
          <Button type="submit" variant="primary" size="sm">
            <Upload />
            上传
          </Button>
        </form>
      </Panel>

      {selectedList.length > 0 && (
        <div className="flex flex-col gap-3 rounded-lg border border-brand-line bg-brand-soft p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-fg">
            已选择 <span className="tabular">{selectedList.length}</span> 个文件
          </p>
          <form
            method="post"
            onSubmit={(event) => {
              void confirmFormSubmit(event, '确认删除选中的文件吗？', { destructive: true });
            }}
          >
            <input type="hidden" name="operation" value="delete_files" />
            {selectedList.map((name) => (
              <input key={name} type="hidden" name="files" value={name} />
            ))}
            <Button type="submit" size="sm" variant="danger-soft">
              删除选中
            </Button>
          </form>
        </div>
      )}

      <Panel flush>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="w-10 pl-4" />
              <TableHead>文件名</TableHead>
              <TableHead className="w-24 text-right">大小</TableHead>
              <TableHead className="w-24 pr-4 text-center">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {files.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="py-8 text-center text-sm text-fg-muted">
                  暂无文件
                </TableCell>
              </TableRow>
            ) : (
              files.map((f) => {
                const name = String(f.name || f.filename);
                return (
                  <TableRow key={String(f.name || f._id)}>
                    <TableCell className="pl-4">
                      <Checkbox checked={selectedFiles.has(name)} onChange={() => toggleFile(name)} />
                    </TableCell>
                    <TableCell className="text-sm font-medium">{f.name || f.filename}</TableCell>
                    <TableCell className="text-right text-xs text-fg-subtle tabular">
                      {f.size != null ? formatFileSize(f.size) : '—'}
                    </TableCell>
                    <TableCell className="pr-4 text-center">
                      <div className="flex flex-wrap justify-center gap-1">
                        <Button asChild variant="ghost" size="sm">
                          <a href={`/file/${bs.user.id}/${f.name || f.filename}`}>下载</a>
                        </Button>
                        <form
                          method="post"
                          className="inline"
                          onSubmit={(event) => {
                            void confirmFormSubmit(event, `确认删除 ${f.name || f.filename}？`, { destructive: true });
                          }}
                        >
                          <input type="hidden" name="operation" value="delete_files" />
                          <input type="hidden" name="files" value={f.name || f.filename} />
                          <Button type="submit" variant="danger-soft" size="sm" aria-label="删除" title="删除">
                            <Trash2 />
                          </Button>
                        </form>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </Panel>
    </div>
  );
}

export function UserFilesPage() {
  return (
    <UserAccountShell>
      <FilesPanel />
    </UserAccountShell>
  );
}
