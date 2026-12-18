import { useEffect, useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DateTime } from '@/components/ui/datetime';
import { Page, PageHeader } from '@/components/ui/page';
import { Panel } from '@/components/ui/panel';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { SignaturePad } from './signature-pad';
import { createSigningAttemptId } from './signing-attempt-id';
import { formatSigningTime, postSigning, signingErrorMessage, SigningPdfViewer } from './signing-viewer';

interface SignPageData {
  request: { id: string; title: string; dueAt: string; status: string };
  mode: 'ready' | 'preview' | 'closed' | 'outside' | 'signed';
  sourceUrl?: string;
  manageUrl?: string;
  signedAt?: string;
  pendingAttemptId?: string;
  generation?: number;
  reopened?: boolean;
  identity?: { studentId: string; realName: string };
}

export function CollectSigningPage() {
  const bs = useBootstrap();
  const data = bs.page.data as SignPageData;
  const canvas = useRef<HTMLCanvasElement>(null);
  const attempt = useRef<string | null>(data.pendingAttemptId || null);
  const signature = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [signed, setSigned] = useState(data.mode === 'signed');
  const [preview, setPreview] = useState('');
  const [ink, setInk] = useState(false);
  const [documentReady, setDocumentReady] = useState(false);
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview);
    },
    [preview],
  );
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      if (!data.pendingAttemptId && !attempt.current) {
        const element = canvas.current;
        const pixels = element?.getContext('2d')?.getImageData(0, 0, element.width, element.height).data;
        if (!element || !pixels) throw new Error('浏览器无法读取签名，请刷新后重试');
        let minX = element.width;
        let maxX = -1;
        let minY = element.height;
        let maxY = -1;
        let count = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i + 3] <= 64 || Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) >= 200) continue;
          const x = (i / 4) % element.width;
          const y = Math.floor(i / 4 / element.width);
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minY = Math.min(minY, y);
          maxY = Math.max(maxY, y);
          count++;
        }
        if (count < 40 || maxX - minX < 12 || maxY - minY < 6) throw new Error('请在签名框内写下完整姓名');
      }
      if (data.mode === 'preview') {
        const response = await postSigning(domainPath(`${data.manageUrl}/preview`), { signature: canvas.current?.toDataURL('image/png') });
        setPreview(URL.createObjectURL(await response.blob()));
      } else {
        attempt.current ||= createSigningAttemptId();
        if (!data.pendingAttemptId) signature.current ||= canvas.current?.toDataURL('image/png') || null;
        await postSigning(window.location.pathname, {
          attemptId: attempt.current,
          generation: data.generation,
          ...(data.pendingAttemptId ? {} : { signature: signature.current }),
        });
        setSigned(true);
      }
    } catch (err) {
      setError(signingErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Page width="wide">
      <PageHeader
        title={data.request.title}
        description="实验室安全 · 知情书签署"
        meta={
          <>
            截止时间：
            <DateTime value={data.request.dueAt} mode="datetime" />
          </>
        }
      />
      {signed ? (
        <Panel>
          <div className="space-y-3 py-8 text-center">
            <h2 className="text-xl font-semibold">签署成功，已归档</h2>
            <p>你的知情书已经提交，无需再次操作。</p>
            {data.signedAt && <p className="text-sm text-fg-muted">{formatSigningTime(data.signedAt)}</p>}
          </div>
        </Panel>
      ) : data.mode === 'closed' || data.mode === 'outside' ? (
        <Panel>
          <div className="py-8">
            <h2 className="text-lg font-semibold">{data.mode === 'closed' ? '签署已结束' : '当前身份不在本次签署名单中'}</h2>
            <p className="mt-2 text-fg-muted">如需签署，请联系管理员核对名单和开放时间。</p>
          </div>
        </Panel>
      ) : (
        <>
          {data.mode === 'preview' && (
            <Alert
              tone="info"
              title="管理员预览"
              action={
                <Button asChild variant="link" size="sm">
                  <a href={data.manageUrl ? domainPath(data.manageUrl) : undefined}>管理此活动</a>
                </Button>
              }
            >
              可以试写和查看效果，不会产生学生签署记录。
            </Alert>
          )}
          {data.reopened && <Alert tone="info">管理员已允许重新签署；本次成功后更新归档，原签署记录保留。</Alert>}
          <div className="space-y-6">
            <div className="min-w-0">
              {data.sourceUrl ? (
                <SigningPdfViewer url={preview || domainPath(data.sourceUrl)} onReady={setDocumentReady} browserCompat={bs.browserCompat} />
              ) : (
                <Alert tone="info">请先在管理页上传知情书。</Alert>
              )}
            </div>
            <Panel title="阅读知情书后签署">
              <div className="space-y-4">
                {data.identity && (
                  <p className="rounded-md bg-surface-sunken p-3">
                    {data.identity.realName} <span className="ml-2 text-fg-muted">{data.identity.studentId}</span>
                    <span className="mt-1 block text-xs text-fg-muted">身份来自已绑定花名册。如有错误，请联系管理员。</span>
                  </p>
                )}
                {data.pendingAttemptId ? (
                  <p>上次签署尚未完成归档。笔迹已保留，点击下方按钮继续即可。</p>
                ) : (
                  <SignaturePad canvasRef={canvas} disabled={busy || !documentReady || !!attempt.current} onChange={setInk} />
                )}
                {error && (
                  <p role="alert" className="text-sm text-danger-fg">
                    {error}
                  </p>
                )}
                <p className="text-sm text-fg-muted">提交签署即表示你已阅读知情书，并确认使用本人手写签名。</p>
                <Button
                  className="w-full"
                  variant="primary"
                  disabled={busy || !documentReady || !data.sourceUrl || (!ink && !data.pendingAttemptId)}
                  onClick={() => void submit()}
                >
                  {busy ? '正在生成并归档…' : data.mode === 'preview' ? '预览签署效果' : attempt.current ? '继续完成签署' : '提交签署'}
                </Button>
                <p className="text-center text-xs text-fg-muted">看到“签署成功，已归档”后即可关闭页面。</p>
              </div>
            </Panel>
          </div>
        </>
      )}
    </Page>
  );
}
