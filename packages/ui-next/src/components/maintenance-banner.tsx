import { AlertTriangle, CheckCircle2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/cn';
import '@/lib/error-presenter';
import { dismissMaintenanceBanner, useMaintenanceState } from '@/lib/maintenance-state';

export function MaintenanceBanner() {
  const { active, recovered, dismissed, message } = useMaintenanceState();
  if ((!active && !recovered) || dismissed) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-krypton-maintenance-banner={recovered ? 'recovered' : 'active'}
      className="pointer-events-none fixed inset-x-0 top-0 z-50 flex justify-center px-3 pt-3 sm:px-6"
    >
      <div
        className={cn(
          'pointer-events-auto flex w-full max-w-2xl items-center gap-3 rounded-lg border px-4 py-2.5 shadow-pop',
          recovered
            ? 'border-success-line bg-success-soft text-success-fg'
            : 'border-warning-line bg-warning-soft text-warning-fg',
        )}
      >
        {recovered ? (
          <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
        ) : (
          <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 text-sm font-medium leading-5">
          {recovered
            ? 'OJ 已恢复正常，可以继续提交与保存。'
            : message || 'OJ 正在短时升级重启，请稍等几秒再提交或刷新，当前页面草稿不会丢失。'}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="关闭维护提示"
          onClick={dismissMaintenanceBanner}
          className="size-7 shrink-0 p-0"
        >
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
