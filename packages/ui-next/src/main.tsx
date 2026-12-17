import '@/lib/legacy-polyfills';
// Side-effect: register built-in admin nav sections.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import { BootstrapProvider, getBootstrapFromWindow } from '@/lib/bootstrap';
import { MaintenanceBanner } from '@/components/maintenance-banner';
import { preloadTemplate } from '@/pages/resolver';
import { AppShell } from '@/router';
// Side-effect: register built-in admin nav sections.
import '@/lib/admin-nav-builtins';
import './styles.css';

const bootstrap = getBootstrapFromWindow();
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
