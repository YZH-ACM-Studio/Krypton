/** Shared programming-problem workspace wrapper for judge configuration. */

import { ProblemEditorWorkspace } from '@/components/problem-editor-workspace';
import type { ProblemDataWriteGuardState } from '@/components/problem-data-write-guard';
import { useBootstrap } from '@/lib/bootstrap';
import { replaceRouteTokens } from '@/lib/format';
import { parseSelfCheckSummary } from '@/lib/problem-self-check';
import { ProblemConfigEditor } from './problem-config-editor';

interface ProblemConfigDocument {
  docId?: string | number;
  pid?: string | number;
  title?: string;
}

interface ProblemAuthoringCapabilities {
  canEditContent?: boolean;
  canEditTags?: boolean;
  canEditData?: boolean;
  canSubmitProblem?: boolean;
  canManageCollaborators?: boolean;
  canManageContributions?: boolean;
  canPublish?: boolean;
  canViewSelfCheck?: boolean;
  canEditReferenceSolution?: boolean;
  canRunSelfCheck?: boolean;
}

interface ProblemConfigPageData {
  pdoc?: ProblemConfigDocument;
  problemAuthoringCapabilities?: ProblemAuthoringCapabilities;
  testdata?: Array<{ name?: string; size?: number }>;
  config?: string;
  dataWriteGuard?: ProblemDataWriteGuardState;
  selfCheckEnabled?: boolean;
  selfCheckSummary?: unknown;
}

export function ProblemConfigPage() {
  const bs = useBootstrap();
  const data = bs.page.data as ProblemConfigPageData;
  const pdoc = data.pdoc || {};
  const capabilities = data.problemAuthoringCapabilities || {};
  const testdata = Array.isArray(data.testdata) ? data.testdata : [];
  const config: string = data.config || '';
  const pid = pdoc.pid || pdoc.docId || '';
  const problemUrl = replaceRouteTokens(bs.urls.problemDetail, { PID: String(pid) });
  const selfCheckEnabled =
    data.selfCheckEnabled !== false && (capabilities.canViewSelfCheck === true || data.selfCheckEnabled === true);
  const selfCheckSummary = selfCheckEnabled ? parseSelfCheckSummary(data.selfCheckSummary) : null;

  return (
    <ProblemEditorWorkspace
      page="config"
      problemUrl={problemUrl}
      title={pdoc.title || String(pid)}
      pid={String(pid)}
      editEnabled={capabilities.canEditContent === true || capabilities.canEditTags === true}
      dataEnabled={capabilities.canEditData === true}
      selfCheckEnabled={selfCheckEnabled}
      selfCheckSummary={selfCheckSummary}
      collaborationEnabled={
        capabilities.canManageCollaborators === true || capabilities.canManageContributions === true || capabilities.canPublish === true
      }
      canSubmit={capabilities.canSubmitProblem === true}
    >
      <ProblemConfigEditor problemUrl={problemUrl} pdoc={pdoc} files={testdata} initialYaml={config} dataWriteGuard={data.dataWriteGuard} embedded />
    </ProblemEditorWorkspace>
  );
}
