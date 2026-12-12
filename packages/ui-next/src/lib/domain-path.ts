/** Keep local routes in the page's explicit path domain. Host domains need no prefix. */
export function domainPath(path: string, pathname = typeof window === 'undefined' ? '' : window.location.pathname): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/d/')) return path;
  const prefix = /^\/d\/[^/]+(?=\/)/.exec(pathname);
  return prefix ? prefix[0] + path : path;
}
