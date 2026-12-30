import { AlertTriangle, ArrowLeft, Home } from 'lucide-react';
import { useMemo } from 'react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Page } from '@/components/ui/page';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { examModeTidFromPath, isExamModeSelectorPath, paperTidFromPath } from '@/lib/exam-mode-path';
import { presentHydroErrorPayload } from '@/lib/error-presenter';

interface ErrorPageData {
  code?: string | number;
  error?: unknown;
  status?: string | number;
}

function errorActions(home: string, examClientSession = false) {
  const pathname = typeof window === 'undefined' ? '' : window.location.pathname;
  const examTid = examModeTidFromPath(pathname);
  if (examTid) {
    return (
      <Button variant="primary" asChild>
        <a href={domainPath(`/exam-mode/${examTid}`)}>
          <ArrowLeft />
          返回考试
        </a>
      </Button>
    );
  }
  const paperTid = examClientSession ? paperTidFromPath(pathname) : null;
  if (paperTid) {
    return (
      <>
        <Button variant="secondary" asChild>
          <a href={domainPath('/exam-mode')}>
            <ArrowLeft />
            考试入口
          </a>
        </Button>
        <Button variant="primary" asChild>
          <a href={domainPath(`/paper/${paperTid}`)}>
            <ArrowLeft />
            返回考试
          </a>
        </Button>
      </>
    );
  }
  if (isExamModeSelectorPath(pathname)) {
    return (
      <Button variant="primary" asChild>
        <a href={domainPath('/exam-mode')}>
          <ArrowLeft />
          返回考试入口
        </a>
      </Button>
    );
  }
  return (
    <>
      <Button variant="secondary" type="button" onClick={() => window.history.back()}>
        <ArrowLeft />
        返回
      </Button>
      <Button variant="primary" asChild>
        <a href={home}>
          <Home />
          首页
        </a>
      </Button>
    </>
  );
}

export function ErrorPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ErrorPageData;
  const message = useMemo(() => presentHydroErrorPayload(data.error, '页面加载失败'), [data.error]);
  const code = data.code || data.status || '';

  return (
    <Page width="form">
      <EmptyState
        icon={<AlertTriangle />}
        title={code ? <span className="tabular break-words">{code}</span> : <span className="break-words">{message}</span>}
        description={code ? <span className="break-words">{message}</span> : undefined}
        action={errorActions(bs.urls.home, bs.examClientSession === true)}
      />
    </Page>
  );
}

export function BsodPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ErrorPageData;
  const message = useMemo(() => presentHydroErrorPayload(data.error, '服务器内部错误'), [data.error]);

  return (
    <Page width="form">
      <EmptyState
        icon={<AlertTriangle />}
        title="服务器内部错误"
        description={<span className="break-words">{message}</span>}
        action={errorActions(bs.urls.home, bs.examClientSession === true)}
      />
    </Page>
  );
}
