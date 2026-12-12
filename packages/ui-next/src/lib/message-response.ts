import { isRecord } from '@hydrooj/common';
import { readHydroResponseError } from './error-presenter';

/** Hydro returns a URL alone for login redirects, and adds a URL to successful back() responses. */
export async function readMessageResponse(response: Response, failure: string) {
  if (!response.ok) throw new Error(await readHydroResponseError(response, failure));
  if (response.redirected || response.headers.get('content-type')?.includes('text/html')) {
    throw new Error(`${failure}，请检查登录状态。`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new Error(`${failure}，服务器返回的数据格式错误。`, { cause });
  }
  if (!isRecord(payload)) throw new Error(`${failure}，服务器返回的数据格式错误。`);
  if (typeof payload.url === 'string' && Object.keys(payload).length === 1) {
    throw new Error(`${failure}，请检查登录状态。`);
  }
  return payload;
}
