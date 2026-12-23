import { isRecord } from '@hydrooj/common';
import { fetchHydroResponse, readHydroResponseError } from './error-presenter';

const AUTH_REDIRECT_PATH = /^(?:\/d\/[^/]+)?\/(?:login|domain\/join)(?:\/|$)/;

function isAuthRedirectUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    return AUTH_REDIRECT_PATH.test(pathname);
  } catch {
    return false;
  }
}

/**
 * 上传一个文件到当前用户的 Hydro 文件存储（FilesHandler，POST /file）。
 *
 * 该端点必须带 `operation=upload_file` + `filename` 字段（否则 405 /
 * ValidationError），且响应是重定向而非 JSON —— 最终 URL 由客户端按
 * `/file/{uid}/{filename}` 约定自行拼出（与 ui-default 的 uploadFiles
 * 相同流程，见 packages/ui-default/components/upload.tsx:59-63）。
 *
 * 返回可直接用于 <img src> 的站内 URL；失败抛 Error（带可读 message）。
 */
export async function uploadUserFile(file: File, uid: number): Promise<string> {
  const ext = (file.name.match(/\.([a-zA-Z0-9]+)$/)?.[1] || 'png').toLowerCase();
  // 唯一文件名，避开 FileExistsError（同名文件端点直接拒绝）。
  const filename = `up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const form = new FormData();
  form.append('filename', filename);
  form.append('file', file);
  form.append('operation', 'upload_file');
  const res = await fetchHydroResponse('/file', {
    method: 'POST',
    body: form,
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(await readHydroResponseError(res, '上传失败'));
  if (res.redirected || (res.url && isAuthRedirectUrl(res.url))) {
    throw new Error('登录状态已失效，请重新登录后重试');
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    throw new Error('上传失败：登录状态已失效或服务器返回了无效页面');
  }
  const raw = await res.text();
  if (raw.trim() !== '') {
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new Error('上传失败：服务器返回了无法解析的响应');
    }
    if (!isRecord(body)) {
      throw new Error('上传失败：服务器响应格式无效');
    }
    if (typeof body.url === 'string' && isAuthRedirectUrl(body.url)) {
      throw new Error('登录状态已失效，请重新登录后重试');
    }
    if (body.ok === false || body.error) {
      throw new Error('上传失败');
    }
    if (body.ok !== true && (typeof body.url !== 'string' || body.url.trim() === '')) {
      throw new Error('上传失败：服务器未确认上传结果');
    }
  }
  // This helper is used for image previews. Without noDisposition the file
  // endpoint signs a download response, which is not a reliable <img> source.
  return `/file/${uid}/${filename}?noDisposition=1`;
}
