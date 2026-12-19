import { lazy, Suspense } from 'react';
import { useBootstrap } from '@/lib/bootstrap';
import { canSeeAdminAffordance, isTeacherRole } from '@/lib/perms';

const TeacherHomePage = lazy(() =>
  import('@/pages/home/teacher-home').then((m) => ({ default: m.TeacherHomePage })),
);
const AdminHomePage = lazy(() =>
  import('@/pages/admin-home').then((m) => ({ default: m.AdminHomePage })),
);
const StudentHomePage = lazy(() =>
  import('@/pages/home/student-home').then((m) => ({ default: m.StudentHomePage })),
);

interface HomeTrainingDocument {
  dag?: Array<{ pids?: unknown[] }>;
}

interface HomeTrainingStatus {
  enroll?: boolean;
  donePids?: unknown[];
  contextualProgress?: {
    completedProblemCount?: number;
    totalProblemCount?: number;
  };
}

export function trainingProgress(t: HomeTrainingDocument, st: HomeTrainingStatus) {
  if (!st?.enroll) return null;
  if (st.contextualProgress) {
    const done = Number.isSafeInteger(st.contextualProgress.completedProblemCount) ? st.contextualProgress.completedProblemCount! : 0;
    const total = Number.isSafeInteger(st.contextualProgress.totalProblemCount) ? st.contextualProgress.totalProblemCount! : 0;
    if (!total) return 0;
    return Math.round((done / total) * 100);
  }
  const total = Array.isArray(t.dag) ? t.dag.reduce((n, s) => n + (Array.isArray(s.pids) ? s.pids.length : 0), 0) : 0;
  const done = Array.isArray(st.donePids) ? st.donePids.length : 0;
  if (!total) return 0;
  return Math.round((done / total) * 100);
}

/** D6：老师优先于系统管理员；其余已登录用户和游客走学生首页。 */
export function KryptonHomePage() {
  const bs = useBootstrap();
  let page = <StudentHomePage />;
  if (isTeacherRole(bs.user)) {
    page = <TeacherHomePage />;
  } else if (canSeeAdminAffordance(bs.user, 'systemAdmin')) {
    page = <AdminHomePage />;
  }
  return (
    <Suspense fallback={<div className="min-h-screen bg-bg" aria-busy="true" />}>
      {page}
    </Suspense>
  );
}
