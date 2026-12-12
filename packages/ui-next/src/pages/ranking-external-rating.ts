import { isRecord } from '@hydrooj/common';

/**
 * Ranking inject always writes `externalRatingByUid`, even when this page's
 * rows have no public CF / Nowcoder scores. Column visibility follows that
 * inject, not current-page occupancy, so paging cannot drop the columns.
 */
export function rankingShowsExternalRatingColumns(data: unknown): boolean {
  if (!isRecord(data)) return false;
  return isRecord(data.externalRatingByUid);
}
