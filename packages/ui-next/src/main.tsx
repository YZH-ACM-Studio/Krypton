import '@/lib/legacy-polyfills';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { BootstrapProvider, getBootstrapFromWindow } from '@/lib/bootstrap';
import { MaintenanceBanner } from '@/components/maintenance-banner';
import { preloadTemplate } from '@/pages/resolver';
import { AppShell } from '@/router';
import './styles.css';

const bootstrap = getBootstrapFromWindow();
const workspace = bootstrap.page.templateName === 'set_workspace.html' || bootstrap.page.templateName === 'exam_paper.html';
if (workspace) {
  window.dispatchEvent(new Event('krypton:entry'));
}
preloadTemplate(bootstrap.page.templateName);

function onUncaughtError(error: unknown) {
  window.dispatchEvent(new Event('krypton:render-error'));
  // Keep the normal browser error path, including on older embedded browsers.
  if (typeof window.reportError === 'function') window.reportError(error);
  else window.setTimeout(() => { throw error; }, 0);
}

const probe = workspace && document.querySelector('script[data-exam-load]');
createRoot(document.getElementById('root')!, probe ? { onUncaughtError } : undefined).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <BootstrapProvider bootstrap={bootstrap}>
        <MaintenanceBanner />
        <AppShell />
      </BootstrapProvider>
    </MotionConfig>
  </StrictMode>,
);
