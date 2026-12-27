import { isRecord } from '@hydrooj/common';

export type RecordTestHints = Record<string, { hint?: string; videoUrl?: string }>;

// normalizeSubtasks keeps any finite case ID. Small fractions may include an exponent sign.
function isTestHintKey(key: string): boolean {
  const separator = key.indexOf('-', 1);
  if (separator < 1) return false;
  const task = Number(key.slice(0, separator));
  const point = Number(key.slice(separator + 1));
  return Number.isSafeInteger(task) && Number.isFinite(point) && key === `${task}-${point}`;
}

/** Keys are the judge's subtask and test point IDs, independent of row order. */
export function readRecordTestHints(value: unknown): RecordTestHints {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new TypeError('测试点提示格式无效');
  const result: RecordTestHints = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isTestHintKey(key) || !isRecord(entry)
      || (entry.hint !== undefined && typeof entry.hint !== 'string')
      || (entry.videoUrl !== undefined && typeof entry.videoUrl !== 'string')) {
      throw new TypeError('测试点提示格式无效');
    }
    result[key] = { hint: entry.hint, videoUrl: entry.videoUrl };
  }
  return result;
}

export function TestPointHints({ hints }: { hints?: RecordTestHints }) {
  if (!hints) return null;
  const items = Object.entries(hints).filter(([, entry]) => entry.hint);
  if (!items.length) return null;
  return (
    <section aria-label="测试点提示" className="max-h-40 shrink-0 overflow-auto border-t border-line bg-surface-sunken px-3 py-2 text-sm">
      <h3 className="mb-1 font-medium text-fg">测试点提示</h3>
      <ul className="divide-y divide-line-subtle">
        {items.map(([key, { hint }]) => (
          <li key={key} className="flex gap-3 py-1">
            <span className="shrink-0 tabular text-fg-muted">测试点 {key}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words text-fg">{hint}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
