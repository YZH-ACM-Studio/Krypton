export function examModeTidFromPath(pathname: string): string | null {
  const match = /^(?:\/d\/[^/]+)?\/exam-mode\/([a-fA-F0-9]{24})(?:\/|$)/.exec(pathname);
  return match?.[1] ?? null;
}

export function isExamModeSelectorPath(pathname: string): boolean {
  return /^(?:\/d\/[^/]+)?\/exam-mode\/?$/.test(pathname);
}

export function paperTidFromPath(pathname: string): string | null {
  const match = /^(?:\/d\/[^/]+)?\/paper\/([a-fA-F0-9]{24})(?:\/|$)/.exec(pathname);
  return match?.[1] ?? null;
}
