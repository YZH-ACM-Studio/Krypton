/** Keep local routes in the page's explicit path domain. Host domains need no prefix. */
export function domainPath(path: string): string {
  if (typeof window === 'undefined' || !path.startsWith('/') || path.startsWith('//') || path.startsWith('/d/')) return path;
  const prefix = /^\/d\/[^/]+(?=\/)/.exec(window.location.pathname);
  return prefix ? prefix[0] + path : path;
}
