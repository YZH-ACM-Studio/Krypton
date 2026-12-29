import { isRecord } from '@hydrooj/common';
import { domainPath } from '@/lib/domain-path';
import { fetchHydroResponse, readHydroResponseError } from '@/lib/error-presenter';

export interface VirtualAttributionDisplay {
  id: string;
  name: string;
  active: boolean;
}

export interface VirtualAttributionCatalogItem extends VirtualAttributionDisplay {
  revision: number;
  createdAt?: string;
  updatedAt?: string;
  disabledAt?: string;
}

export function readVirtualAttributionDisplay(value: unknown): VirtualAttributionDisplay {
  if (!isRecord(value)) throw new Error('展示署名格式无效');
  const { id, name, active } = value;
  if (typeof id !== 'string' || id.length === 0) throw new Error('展示署名标识格式无效');
  if (typeof name !== 'string' || name.length === 0) throw new Error('展示署名名称格式无效');
  if (typeof active !== 'boolean') throw new Error('展示署名状态格式无效');
  return { id, name, active };
}

export function readOptionalVirtualAttributionDisplay(value: unknown): VirtualAttributionDisplay | null {
  if (value === undefined || value === null) return null;
  return readVirtualAttributionDisplay(value);
}

export function readVirtualAttributionDisplayList(value: unknown): VirtualAttributionDisplay[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('展示署名列表格式无效');
  return value.map(readVirtualAttributionDisplay);
}

export function readVirtualAttributionCatalogItem(value: unknown): VirtualAttributionCatalogItem {
  const base = readVirtualAttributionDisplay(value);
  const record = value as Record<string, unknown>;
  const revision = record.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) {
    throw new Error('展示署名版本格式无效');
  }
  return {
    ...base,
    revision,
    ...(typeof record.createdAt === 'string' ? { createdAt: record.createdAt } : {}),
    ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {}),
    ...(typeof record.disabledAt === 'string' ? { disabledAt: record.disabledAt } : {}),
  };
}

export function readVirtualAttributionCatalogList(value: unknown): VirtualAttributionCatalogItem[] {
  if (!Array.isArray(value)) throw new Error('展示署名目录格式无效');
  return value.map(readVirtualAttributionCatalogItem);
}

export function attributionOptionLabel(item: VirtualAttributionDisplay): string {
  return item.active ? item.name : `${item.name}（已停用）`;
}

export async function fetchVirtualAttributionsApi(activeOnly = false, signal?: AbortSignal): Promise<{
  items: VirtualAttributionCatalogItem[];
  canManage: boolean;
}> {
  const path = activeOnly ? '/api/virtual-attributions?activeOnly=true' : '/api/virtual-attributions';
  const response = await fetchHydroResponse(domainPath(path), {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  }, '展示署名目录加载失败');
  if (!response.ok) {
    throw new Error(await readHydroResponseError(response, `展示署名目录加载失败（HTTP ${response.status}）`));
  }
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('服务器返回的展示署名目录格式无效');
  return {
    items: readVirtualAttributionCatalogList(body.items),
    canManage: body.canManage === true,
  };
}

async function mutateVirtualAttributionApi(
  payload: Record<string, unknown>,
  fallback: string,
): Promise<{ item: VirtualAttributionCatalogItem; items: VirtualAttributionCatalogItem[] }> {
  const response = await fetchHydroResponse(
    domainPath('/api/virtual-attributions'),
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    fallback,
  );
  if (!response.ok) {
    throw new Error(await readHydroResponseError(response, `${fallback}（HTTP ${response.status}）`));
  }
  const body: unknown = await response.json();
  if (!isRecord(body)) throw new Error('服务器返回的展示署名响应格式无效');
  return {
    item: readVirtualAttributionCatalogItem(body.item),
    items: readVirtualAttributionCatalogList(body.items),
  };
}

export function createVirtualAttributionApi(name: string) {
  return mutateVirtualAttributionApi({ operation: 'create', name }, '新增展示署名失败');
}

export function renameVirtualAttributionApi(id: string, name: string, expectedRevision: number) {
  return mutateVirtualAttributionApi(
    { operation: 'rename', id, name, expectedRevision },
    '重命名展示署名失败',
  );
}

export function disableVirtualAttributionApi(id: string, expectedRevision: number) {
  return mutateVirtualAttributionApi(
    { operation: 'disable', id, expectedRevision },
    '停用展示署名失败',
  );
}
