function draftKey(selfUid: number, uid: number): string {
  return `krypton:messages:draft:${selfUid}:${uid}`;
}

export function loadDraft(selfUid: number, uid: number): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(draftKey(selfUid, uid)) ?? '';
  } catch (cause) {
    console.error('[messages] Draft read failed', { selfUid, uid, cause });
    return '';
  }
}

export function saveDraft(selfUid: number, uid: number, text: string): void {
  try {
    window.sessionStorage.setItem(draftKey(selfUid, uid), text);
  } catch (cause) {
    console.error('[messages] Draft save failed', { selfUid, uid, cause });
  }
}

export function clearDraft(selfUid: number, uid: number): void {
  try {
    window.sessionStorage.removeItem(draftKey(selfUid, uid));
  } catch (cause) {
    console.error('[messages] Draft clear failed', { selfUid, uid, cause });
  }
}
