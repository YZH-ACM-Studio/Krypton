/**
 * Runs before styles and module scripts so an unfinished import can still be
 * distinguished from a slow workspace render. Only client landing pages opt in.
 */
export function examLoadProbe(marker: { trace: string; page: number } | undefined, release = 'local'): string {
  if (!marker || !/^[0-9a-f]{16}$/.test(marker.trace) || !Number.isSafeInteger(marker.page)
    || !/^(?:local|[0-9a-f]{40})$/.test(release)) return '';
  return String.raw`<script data-exam-load>(function () {
    var route = /^(\/d\/[^/]+)?\/(?:paper|exam-mode)\/([0-9a-f]{24})$/.exec(location.pathname);
    if (!route || location.search || !performance.getEntriesByType || !window.fetch) return;
    var target = (route[1] || '') + '/exam-mode/' + route[2];
    var probe = performance.now(), entry = null, workspace = null, assetErrors = 0, finished = false;
    var reported = {};
    function now(value) { return typeof value === 'number' ? Math.round(value) : null; }
    function onError(e) {
      if (e.target && (e.target.tagName === 'SCRIPT' || e.target.tagName === 'LINK')) assetErrors++;
      else if (e.target === window) report(entry === null ? 'entry_error' : 'runtime_error');
    }
    function onModuleError() { report('module_error'); }
    function onRenderError() { report('render_error'); }
    function onRejection() { report('rejection'); }
    function failed() { console.warn('[exam-load] timing report unavailable'); }
    function report(phase) {
      if (finished || reported[phase]) return;
      reported[phase] = true;
      if (phase === 'visible' || phase === 'left') {
        finished = true;
        clearTimeout(timer);
        window.removeEventListener('error', onError, true);
        window.removeEventListener('vite:preloadError', onModuleError);
        window.removeEventListener('krypton:render-error', onRenderError);
        window.removeEventListener('unhandledrejection', onRejection);
      }
      var nav = performance.getEntriesByType('navigation')[0] || {};
      var paint = performance.getEntriesByType('paint').find(function (p) { return p.name === 'first-contentful-paint'; });
      var assetMax = null, assetEnd = null;
      performance.getEntriesByType('resource').forEach(function (resource) {
        if (resource.initiatorType !== 'link' && resource.initiatorType !== 'script') return;
        assetMax = Math.max(assetMax, resource.duration);
        assetEnd = Math.max(assetEnd, resource.responseEnd);
      });
      var data = {
        trace: '${marker.trace}', page: ${marker.page}, release: '${release}', phase: phase,
        navigation: ['navigate', 'reload', 'back_forward'].includes(nav.type) ? nav.type : 'unknown',
        redirect: now(nav.redirectEnd), request: now(nav.requestStart), response: now(nav.responseStart),
        received: now(nav.responseEnd || null), probe: now(probe), entry: now(entry), load: now(nav.loadEventEnd || null),
        assetMax: now(assetMax), assetEnd: now(assetEnd), assetErrors: assetErrors,
        contentPaint: now(paint && paint.startTime), workspace: now(workspace), elapsed: now(performance.now())
      };
      fetch(target, {
        method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', referrerPolicy: 'origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(data), keepalive: true
      }).then(function (res) { if (!res.ok) failed(); }, failed);
    }
    var timer = setTimeout(function () { report('waiting'); }, 10000);
    window.addEventListener('error', onError, true);
    window.addEventListener('vite:preloadError', onModuleError);
    window.addEventListener('krypton:render-error', onRenderError);
    window.addEventListener('unhandledrejection', onRejection);
    window.addEventListener('pagehide', function () { report('left'); }, { once: true });
    window.addEventListener('krypton:entry', function () { entry = performance.now(); }, { once: true });
    window.addEventListener('krypton:workspace', function () {
      workspace = performance.now();
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { report('visible'); });
      });
    }, { once: true });
  })();</script>`;
}
