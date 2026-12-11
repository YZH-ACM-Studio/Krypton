/**
 * Shared in-flight coalescer for `/api/collect/pending` so simultaneous shell/home
 * mounts share one HTTP request without keeping stale cache across settled mounts.
 */

let inflightJson: Promise<unknown> | null = null;

export function coalesceCollectPending(load: () => Promise<Response>): Promise<unknown> {
  if (inflightJson) return inflightJson;
  const request = load()
    .then((response) => response.json())
    .finally(() => {
      if (inflightJson === request) inflightJson = null;
    });
  inflightJson = request;
  return request;
}
