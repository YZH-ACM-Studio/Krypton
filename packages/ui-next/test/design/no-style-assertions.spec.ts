// @vitest-environment node
import { expect, it } from 'vitest';
import { readSource } from './helpers.ts';
import { findStyleAssertions } from './style-assertion-scan.ts';

const behaviorTests = [
  'test/admin-nav.spec.ts',
  'test/admin-pages.spec.tsx',
  'test/admin-stats-echarts.spec.ts',
  'test/collect-home-block.spec.ts',
  'test/collect-pages.spec.ts',
  'test/competitive-companion.spec.ts',
  'test/contest-exam-seat-entry.spec.tsx',
  'test/contest-team-workspace.spec.ts',
  'test/course-workspace.spec.ts',
  'test/domain-permission-workspace.spec.ts',
  'test/drawer-scroll-consumers.spec.ts',
  'test/exam-seat-plan.page.spec.tsx',
  'test/home-training-progress.spec.ts',
  'test/krypton-ide-submit.spec.tsx',
  'test/management-entry-dialog-announcement.spec.ts',
  'test/management-workspace.contract.test.mjs',
  'test/mindmap-workspace.spec.ts',
  'test/practice-roster-card-source.spec.ts',
  'test/problem-set-roster-layout.spec.ts',
  'test/problem-set-roster.spec.ts',
  'test/programming-editor-workspace.spec.ts',
  'test/sidebar-tooltip.spec.ts',
  'test/structured-code-ui.spec.ts',
  'test/table-both-axis-scroll.spec.tsx',
  'test/task-management-workspace.spec.ts',
  'test/user-account-messages.spec.tsx',
  'test/user-account-settings.spec.ts',
  'test/user-profile-external-rating.spec.ts',
  'test/viewport-layout.spec.ts',
  'test/virtual-contest-ui.spec.ts',
];

it.each(behaviorTests)('%s leaves layout checks to the design suite', (file) => {
  const hits = findStyleAssertions(readSource(file));
  expect(hits).toEqual([]);
});
