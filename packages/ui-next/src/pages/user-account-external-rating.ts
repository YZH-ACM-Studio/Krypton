import { isRecord } from '@hydrooj/common';

/** Account settings inject `externalRatingBound`; only exact `true` is bound. */
export function isBoundStudentFromPayload(data: unknown): boolean {
  if (!isRecord(data)) return false;
  return data.externalRatingBound === true;
}
