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
if (bootstrap.page.templateName === 'set_workspace.html' || bootstrap.page.templateName === 'exam_paper.html') {
  window.dispatchEvent(new Event('krypton:entry'));
}
preloadTemplate(bootstrap.page.templateName);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <BootstrapProvider bootstrap={bootstrap}>
        <MaintenanceBanner />
        <AppShell />
      </BootstrapProvider>
    </MotionConfig>
  </StrictMode>,
);
