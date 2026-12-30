import { KeyRound, Pencil, Trash2, Unlink } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { TableAction, TableActions } from '@/components/ui/table-actions';
import { domainPath } from '@/lib/domain-path';

export interface RosterStudentRow {
  _id: string;
  studentId: string;
  realName: string;
  boundUserId?: number | null;
  enrollmentYear?: number | null;
}

export function currentUserbindReturnTo(fallback: string): string {
  const resolvedFallback = domainPath(fallback);
  if (typeof window === 'undefined') return resolvedFallback;
  const path = `${window.location.pathname}${window.location.search}`;
  return /^(?:\/d\/[^/]+)?\/admin\/userbind(?:\/|\?|$)/.test(path) ? path : resolvedFallback;
}

export function StudentRosterActions({
  student,
  returnTo,
  showInviteToken = true,
}: {
  student: RosterStudentRow;
  returnTo: string;
  showInviteToken?: boolean;
}) {
  const [editOpen, setEditOpen] = useState(false);
  const [editMounted, setEditMounted] = useState(false);
  const bound = !!(student.boundUserId && student.boundUserId > 0);
  const studentsAction = domainPath('/admin/userbind/students');

  return (
    <>
      <TableActions className="flex-wrap">
        <TableAction
          onClick={() => {
            setEditMounted(true);
            setEditOpen(true);
          }}
          icon={Pencil}
        >
          编辑
        </TableAction>
        {bound ? (
          <TableAction
            formAction={studentsAction}
            variant="destructive"
            icon={Unlink}
            confirm={`确认解绑学号「${student.studentId}」当前绑定的账号 UID ${student.boundUserId}？解绑后该账号将不再关联此学生记录。`}
            hidden={{
              operation: 'unbind',
              studentRecordId: student._id,
              expectedBoundUserId: student.boundUserId!,
              returnTo,
            }}
          >
            解绑
          </TableAction>
        ) : (
          <>
            {showInviteToken ? (
              <TableAction
                formAction={studentsAction}
                icon={KeyRound}
                hidden={{ operation: 'generateStudentToken', studentRecordId: student._id }}
              >
                单人令牌
              </TableAction>
            ) : null}
            <TableAction
              formAction={studentsAction}
              variant="destructive"
              icon={Trash2}
              confirm={`确认删除未绑定的学生记录「${student.studentId}」？此操作无法恢复。`}
              hidden={{ operation: 'deleteStudent', studentRecordId: student._id, returnTo }}
            >
              删除
            </TableAction>
          </>
        )}
      </TableActions>
      {editMounted ? (
        <EditStudentDialog open={editOpen} onClose={() => setEditOpen(false)} student={student} returnTo={returnTo} />
      ) : null}
    </>
  );
}

function EditStudentDialog({
  open,
  onClose,
  student,
  returnTo,
}: {
  open: boolean;
  onClose: () => void;
  student: RosterStudentRow;
  returnTo: string;
}) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="md" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>编辑学生记录</DialogTitle>
        </DialogHeader>
        <form
          method="post"
          action={domainPath('/admin/userbind/students')}
          className="flex min-w-0 flex-col"
          onSubmit={(event) => {
            const form = event.currentTarget;
            const yearInput = form.elements.namedItem('enrollmentYear');
            const year = yearInput instanceof HTMLInputElement ? yearInput.value.trim() : '';
            if (!year) {
              const existing = form.querySelector('input[name=clearEnrollmentYear]');
              if (!existing) {
                const hidden = document.createElement('input');
                hidden.type = 'hidden';
                hidden.name = 'clearEnrollmentYear';
                hidden.value = 'on';
                form.appendChild(hidden);
              }
            }
          }}
        >
          <DialogBody className="min-w-0 space-y-5">
            <input type="hidden" name="operation" value="updateStudent" />
            <input type="hidden" name="studentRecordId" value={student._id} />
            <input type="hidden" name="returnTo" value={returnTo} />
            <p className="min-w-0 text-sm break-all text-fg-muted">
              学号 <span className="font-mono text-fg">{student.studentId}</span> 不可在此修改。
            </p>
            <FormField label="姓名" required htmlFor={`edit-realName-${student._id}`}>
              <Input id={`edit-realName-${student._id}`} name="realName" defaultValue={student.realName} required maxLength={32} />
            </FormField>
            <FormField label="入学年" htmlFor={`edit-year-${student._id}`} hint="留空表示清除入学年">
              <Input
                id={`edit-year-${student._id}`}
                name="enrollmentYear"
                defaultValue={student.enrollmentYear == null ? '' : String(student.enrollmentYear)}
                inputMode="numeric"
                placeholder="如 2024"
              />
            </FormField>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary">保存</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function RenameEntityDialog({
  open,
  onClose,
  title,
  action,
  hidden,
  currentName,
  fieldLabel,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  action: string;
  hidden: Record<string, string>;
  currentName: string;
  fieldLabel: string;
}) {
  const [name, setName] = useState(currentName);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }
  if (!mounted) return null;
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
        else setName(currentName);
      }}
    >
      <DialogContent size="md" onClose={onClose}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <form method="post" action={domainPath(action)} className="flex flex-col">
          <DialogBody className="space-y-5">
            <input type="hidden" name="operation" value="rename" />
            {Object.entries(hidden).map(([key, value]) => (
              <input key={key} type="hidden" name={key} value={value} />
            ))}
            <FormField label={fieldLabel} required htmlFor="rename-entity-name">
              <Input id="rename-entity-name" name="name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
            </FormField>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={!name.trim()}>
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
