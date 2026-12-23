export function examModeTidFromPath(pathname: string): string | null {
  const match = /^(?:\/d\/[^/]+)?\/exam-mode\/([a-fA-F0-9]{24})(?:\/|$)/.exec(pathname);
  return match?.[1] ?? null;
}
