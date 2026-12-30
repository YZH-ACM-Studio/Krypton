import { domainPath } from '@/lib/domain-path';
import { postForm, postJson } from '@/pages/teach/api';
import { sectionHref, type SetWorkspace } from './model';

export interface PostWorkspaceStartOptions {
  expectedControlVersion?: number;
}

export async function postWorkspaceStart(
  ws: SetWorkspace,
  action: 'start' | 'retake',
  options: PostWorkspaceStartOptions = {},
): Promise<void> {
  const url = ws.urls.start;
  if (!url) throw new TypeError('start url is missing');
  const fallback = action === 'retake' ? '再考一次失败。' : '开始作答失败。';
  if (ws.officialRound !== undefined) {
    const body: Record<string, unknown> = options.expectedControlVersion === undefined
      ? {}
      : { expectedControlVersion: options.expectedControlVersion };
    await postJson(url, body, fallback);
  } else {
    const body = new URLSearchParams();
    if (ws.kind === 'homework' && ws.mode !== 'client') body.set('operation', 'start');
    if (ws.kind === 'paper') body.set('startIntent', ws.locked?.reason === 'retry_retake' ? 'resume' : action);
    if (options.expectedControlVersion !== undefined) {
      body.set('expectedControlVersion', String(options.expectedControlVersion));
    }
    await postForm(url, body, fallback);
  }
  window.location.assign(domainPath(sectionHref(ws, 'problems')));
}
