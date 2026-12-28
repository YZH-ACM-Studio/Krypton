import { readHydroResponseError } from './error-presenter';

/** An exam tab keeps the clock it opened with, including when it links to the other submission page. */
export function standaloneExamAttempt(tid: string | null, value: unknown) {
  if (value !== undefined && (!tid || typeof value !== 'string' || !/^\d+\.\d+$/.test(value))) {
    throw new Error('考试轮次无效，请重新打开题目集。');
  }
  return {
    draftSuffix: value === undefined ? '' : `:exam:${tid}:${value}`,
    url: (path: string) => value === undefined ? path : `${path}${path.includes('?') ? '&' : '?'}examAttempt=${value}`,
  };
}

function unconfirmedSubmission(reason: string) {
  return `${reason} 提交结果未确认，请先核对提交记录。`;
}

export const UNCONFIRMED_SUBMISSION = unconfirmedSubmission('请求失败。');

export function sameOriginSubmissionUrl(raw: string): string {
  const target = new URL(raw, window.location.href);
  if (target.origin !== window.location.origin || target.pathname.startsWith('//')) throw new Error('提交响应包含非本站地址');
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Hydro sends the destination in JSON, including a URL alone when results are hidden. */
export async function readProblemSubmission(response: Response) {
  if (response.status >= 400) {
    const reason = await readHydroResponseError(response, '提交失败');
    throw new Error(response.status >= 500 ? unconfirmedSubmission(reason) : reason);
  }
  try {
    if (!response.ok || response.redirected) throw new Error('提交响应发生了非预期重定向');
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('提交响应不是有效对象');
    let rid = '';
    if ('rid' in body) {
      if (typeof body.rid !== 'string' || !body.rid.trim()) throw new Error('提交响应包含无效记录编号');
      rid = body.rid.trim();
    }
    let url = '';
    if ('url' in body) {
      if (typeof body.url !== 'string' || !body.url.trim()) throw new Error('提交响应包含无效跳转地址');
      url = sameOriginSubmissionUrl(body.url.trim());
    }
    if (!rid && !url) throw new Error('提交响应缺少记录编号或跳转地址');
    return { rid, url };
  } catch (cause) {
    const reason = cause instanceof Error && !(cause instanceof SyntaxError) ? cause.message : '提交响应无法解析';
    throw new Error(unconfirmedSubmission(reason), { cause });
  }
}
