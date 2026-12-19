import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

function buildExamInfraHeaders(initHeaders: HeadersInit | undefined): Record<string, string> {
  const merged: Record<string, string> = {};
  if (initHeaders instanceof Headers) {
    initHeaders.forEach((value, key) => {
      merged[key] = value;
    });
  } else if (Array.isArray(initHeaders)) {
    for (const entry of initHeaders) {
      merged[entry[0]] = entry[1];
    }
  } else if (initHeaders) {
    for (const [key, value] of Object.entries(initHeaders)) {
      merged[key] = value;
    }
  }
  for (const key of Object.keys(merged)) {
    if (key.toLowerCase() === 'accept') {
      delete merged[key];
    }
  }
  merged.Accept = 'application/json';
  return merged;
}

function asExamInfraRecord(value: unknown, fallback: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${fallback}响应格式不正确`);
  }
  return value as Record<string, unknown>;
}

/**
 * Shared JSON object transport for exam infrastructure pages (`exam-classroom`, `exam-event`).
 * Enforces `credentials: 'include'`, `Accept: 'application/json'`, fallback propagation,
 * and diagnostic error wrapping when a 2xx endpoint returns non-JSON (e.g. login redirect HTML).
 */
export async function apiObject(
  path: string,
  init?: RequestInit,
  fallback = '操作失败',
): Promise<Record<string, unknown>> {
  const response = await fetchHydroResponse(
    domainPath(path),
    {
      ...init,
      credentials: 'include',
      headers: buildExamInfraHeaders(init?.headers),
    },
    fallback,
  );
  if (!response.ok) {
    throw new Error(await readHydroResponseError(response, fallback));
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error: unknown) {
    const contentType = response.headers?.get?.('content-type');
    const detail = error instanceof Error ? error.message : String(error);
    const context = contentType ? `${contentType}; ${detail}` : detail;
    throw new Error(`${fallback}：服务器返回了无法解析的响应（${context}）`);
  }
  return asExamInfraRecord(payload, fallback);
}

export async function postJson(
  path: string,
  body: Record<string, unknown>,
  fallback = '操作失败',
): Promise<Record<string, unknown>> {
  return apiObject(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    fallback,
  );
}
