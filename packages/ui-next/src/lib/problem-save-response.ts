import type { ProblemKind } from '@hydrooj/common';
import { fetchHydroResponse, presentHydroResponseError } from './error-presenter';

type JsonRecord = Record<string, unknown>;

async function readExplicitJsonSuccess(response: Response): Promise<JsonRecord> {
  if (response.redirected) throw new Error('保存请求发生了非预期重定向，服务器未确认保存成功');
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) throw new Error('保存响应不是 JSON，服务器未确认保存成功');
  const body = await response.json();
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.ok !== true) {
    throw new Error('保存响应缺少明确的成功标记');
  }
  return body as JsonRecord;
}

/** Validate the server-side problem-save contract before any dirty state is cleared. */
export async function readProblemSaveSuccess(response: Response, expectedKind: ProblemKind): Promise<{ pid: string; destination: string }> {
  const body = await readExplicitJsonSuccess(response);
  const pid = body.pid === undefined || body.pid === null ? '' : String(body.pid);
  if (!pid) throw new Error('保存响应缺少真实题号');
  if (body.problemKind !== expectedKind) throw new Error('保存响应题型与当前编辑器不一致');
  if (typeof body.url !== 'string' || !body.url) throw new Error('保存响应缺少后续页面地址');

  const destination = new URL(body.url, window.location.href);
  if (destination.origin !== window.location.origin) throw new Error('保存响应跳转到了非本站地址');
  const segments = destination.pathname
    .split('/')
    .filter(Boolean)
    .map((segment) => decodeURIComponent(segment));
  const problemSegment = segments.lastIndexOf('p');
  const suffix = problemSegment >= 0 ? segments.slice(problemSegment + 2) : [];
  if (
    problemSegment < 0 ||
    segments[problemSegment + 1] !== pid ||
    suffix.length > 1 ||
    (suffix.length === 1 && suffix[0] !== 'edit' && suffix[0] !== 'files')
  ) {
    throw new Error('保存响应地址与已保存题目不一致');
  }
  return { pid, destination: destination.href };
}

export class ProblemEditConflict extends Error {}

export async function saveProblemForm(form: HTMLFormElement, fields: FormData, kind: ProblemKind) {
  const response = await fetchHydroResponse(form.action || window.location.pathname, {
    method: 'POST',
    body: new URLSearchParams(Array.from(fields, ([key, value]) => [key, String(value)])),
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    const { payload, message } = await presentHydroResponseError(response, '保存失败');
    if (payload?.name === 'ProblemStructureConflictError') {
      throw new ProblemEditConflict('题目已更新或已锁定，本页修改仍保留。', { cause: payload });
    }
    if (payload?.name === 'ProblemTagConflictError') {
      throw new ProblemEditConflict('知识标签已更新，本页修改仍保留。', { cause: payload });
    }
    throw new Error(message);
  }
  return readProblemSaveSuccess(response, kind);
}

// Each upload holds one data write claim and advances the revision exactly once.
// A gap includes a change this editor has never seen.
export function problemUploadRevision(previous: number | undefined, revision: unknown): number {
  if (previous === undefined || !Number.isSafeInteger(previous) || previous < 1 || !Number.isSafeInteger(revision)) {
    throw new Error('文件已上传，无法确认题目状态，请重新打开题目核对。');
  }
  if (revision !== previous + 1) throw new ProblemEditConflict('上传期间题目有其他改动，本页修改仍保留。');
  return revision;
}

export async function readStatementImageUpload(response: Response, filename: string) {
  const body = await readExplicitJsonSuccess(response);
  if (body.operation !== 'upload_file' || body.type !== 'additional_file' || body.filename !== filename) {
    throw new Error('上传结果与题面图片不匹配。');
  }
  return body.structureRevision;
}

/** Validate config.yaml upload instead of treating an arbitrary same-origin 2xx as success. */
export async function readProblemConfigUploadSuccess(response: Response, filename = 'config.yaml'): Promise<void> {
  const body = await readExplicitJsonSuccess(response);
  if (body.operation !== 'upload_file' || body.type !== 'testdata' || body.filename !== filename) {
    throw new Error('评测配置保存响应与请求不一致');
  }
}
