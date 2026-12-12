import { useState } from 'react';
import { isRecord } from '@hydrooj/common';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, presentHydroResponseError } from '@/lib/error-presenter';
import { createRequestId } from '@/lib/request-id';

type Scope = 'data' | 'tag';

interface ContributionBatch {
  requestId: string;
  uid: number;
  note: string;
  items: Array<{ pid: number; revision: number; scopes: Scope[] }>;
}

interface Selection {
  problems: Array<{ docId: number; structureRevision?: number }>;
  uid: number;
  note: string;
  data: boolean;
  tag: boolean;
}

function makeBatch({ problems, uid, note, data, tag }: Selection): ContributionBatch {
  const scopes: Scope[] = [];
  if (data) scopes.push('data');
  if (tag) scopes.push('tag');
  return {
    requestId: createRequestId(),
    uid,
    note,
    items: problems.map(({ docId, structureRevision }) => ({ pid: docId, revision: structureRevision ?? 0, scopes })),
  };
}

function assignmentForm({ requestId, uid, note, items }: ContributionBatch) {
  const form = new FormData();
  form.set('requestId', requestId);
  form.set('uid', String(uid));
  form.set('note', note);
  form.set('pids', items.map(({ pid }) => pid).join(','));
  form.set('expectedRevisions', JSON.stringify(Object.fromEntries(items.map(({ pid, revision }) => [pid, revision]))));
  const common = items[0].scopes.join(',');
  if (items.every(({ scopes }) => scopes.join(',') === common)) {
    form.set('scopes', common);
  } else {
    form.set('scopesByPid', JSON.stringify(Object.fromEntries(items.map(({ pid, scopes }) => [pid, scopes.join(',')]))));
  }
  return form;
}

function remainingItems(batch: ContributionBatch, result: unknown, success: boolean) {
  const invalid = () => new Error(`协作分配结果与请求不符，请核对任务。请求 ID：${batch.requestId}`);
  if (!isRecord(result) || result.requestId !== batch.requestId || result.success !== success ||
      !Array.isArray(result.succeededPids) || !Array.isArray(result.failed) || success !== (result.failed.length === 0)) throw invalid();

  const expected = new Map(batch.items.map((item) => [item.pid, item]));
  for (const pid of result.succeededPids) {
    if (typeof pid !== 'number' || !expected.delete(pid)) throw invalid();
  }
  const items: ContributionBatch['items'] = [];
  const labels: string[] = [];
  for (const failure of result.failed) {
    if (!isRecord(failure) || typeof failure.pid !== 'number' || typeof failure.publicPid !== 'string') throw invalid();
    const item = expected.get(failure.pid);
    const done = failure.completedScopes;
    // The server stops this problem at the first failed scope. Later scopes still need assignment.
    if (!item || !Array.isArray(done) || done.length >= item.scopes.length ||
        done.some((scope, index) => scope !== item.scopes[index]) || item.scopes[done.length] !== failure.scope) throw invalid();
    expected.delete(item.pid);
    const scopes = item.scopes.slice(done.length);
    items.push({ ...item, scopes });
    labels.push(`${failure.publicPid}（${scopes.map((scope) => scope === 'data' ? '数据' : '标签').join('、')}）`);
  }
  if (expected.size) throw invalid();
  return { items, labels };
}

export function useContributionBatch() {
  const [retry, setRetry] = useState<ContributionBatch | null>(null);

  async function assign(selection: Selection) {
    const batch = retry ?? makeBatch(selection);
    // A lost response may follow a committed assignment. Retain its per-scope mutation IDs.
    setRetry(batch);
    const response = await fetchHydroResponse(domainPath('/problem-contributions/bulk'), {
      method: 'POST',
      body: assignmentForm(batch),
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    let message = '';
    if (!response.ok) {
      const error = await presentHydroResponseError(response.clone(), '分配贡献任务失败');
      if (error.payload?.errorCode !== 'ProblemContributionBatchError') {
        if (!retry && error.payload && response.status < 500) setRetry(null);
        throw new Error(error.message);
      }
      message = error.message;
    }
    let result: unknown;
    try {
      result = await response.json();
    } catch (cause) {
      throw new Error(`协作分配结果无法读取，请核对任务。请求 ID：${batch.requestId}`, { cause });
    }
    const { items, labels } = remainingItems(batch, result, response.ok);
    if (!items.length) {
      setRetry(null);
      return null;
    }
    setRetry({ ...batch, items });
    return { items, message: `${message} 只重试未分配的任务：${labels.join('、')}。` };
  }

  return { assign, retry, clear: () => setRetry(null) };
}
