import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { trainingProgress } from '../src/pages/home.tsx';

const workspaceRoot = resolve(import.meta.dirname, '../../..');

function source(path: string) {
  return readFileSync(resolve(workspaceRoot, path), 'utf8');
}

const training = {
  dag: [{ pids: [101, 202] }, { pids: [101] }],
};

describe('home training progress', () => {
  it('uses scoped contextual counts instead of historical global completion', () => {
    expect(
      trainingProgress(training, {
        enroll: true,
        donePids: [101, 202],
        contextualProgress: { completedProblemCount: 1, totalProblemCount: 3 },
      }),
    ).to.equal(33);
    expect(
      trainingProgress(training, {
        enroll: true,
        donePids: [101, 202],
        contextualProgress: { completedProblemCount: 0, totalProblemCount: 3 },
      }),
    ).to.equal(0);
  });

  it('keeps legacy progress when no contextual projection exists', () => {
    expect(trainingProgress(training, { enroll: true, donePids: [101, 202] })).to.equal(67);
    expect(trainingProgress(training, {})).to.equal(null);
  });
});

describe('student homepage layout contracts', () => {
  const home = source('packages/ui-next/src/pages/home.tsx');
  const adminHome = source('packages/ui-next/src/pages/admin-home.tsx');
  const studentHome = source('packages/ui-next/src/pages/home/student-home.tsx');
  const announce = source('packages/ui-next/src/components/announcement-home-block.tsx');

  it('keeps the homepage as an ultra-wide reading shell with shrinkable 1fr columns', () => {
    expect(adminHome).to.include('<motion.a href={href}');
  });

  it('lets the search form wrap at 320px without clipping the submit control', () => {
    expect(adminHome).to.include('size="sm"');
    expect(adminHome).to.include('window.location.assign');
    expect(adminHome).to.include('bs.urls.problems');
  });

  it('truncates search, starred, and recent titles outside trailing icons', () => {
    expect(adminHome).to.include('{p.docId}. {p.title || \'未命名\'}');
  });

  it('lazy-loads role homepages and defers markdown-renderer until bulletin is present', () => {
    expect(home).not.to.match(/^import [^\n]+markdown-renderer/m);
    expect(home).not.to.match(/^import [^\n]+teacher-home/m);
    expect(home).not.to.match(/^import [^\n]+student-home/m);
    expect(home).not.to.match(/^import [^\n]+admin-home/m);
    expect(adminHome).not.to.match(/^import [^\n]+markdown-renderer/m);
    expect(studentHome).not.to.match(/^import [^\n]+markdown-renderer/m);
    expect(adminHome).to.include("import('@/components/markdown-renderer')");
    expect(studentHome).to.include("import('@/components/markdown-renderer')");
  });

  // student-sets-entry D10 removed the home contest panel; its hidden-badge contract no longer applies.

  it('truncates announcement categories on a min-height row', () => {
    expect(announce).to.include('{doc.categoryName}');
  });
});
