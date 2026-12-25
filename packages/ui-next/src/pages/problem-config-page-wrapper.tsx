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
  canViewData?: boolean;
  canEditContent?: boolean;
  canEditTags?: boolean;
  canEditData?: boolean;
  canEditMetadataTags?: boolean;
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

  const canEditData = capabilities.canEditData === true;
  const canViewData = canEditData || capabilities.canViewData === true;

  return (
    <ProblemEditorWorkspace
      page="config"
      problemUrl={problemUrl}
      title={pdoc.title || String(pid)}
      pid={String(pid)}
      editEnabled={capabilities.canEditContent === true || capabilities.canEditTags === true || capabilities.canEditMetadataTags === true}
      dataEnabled={canViewData}
      dataReadOnly={!canEditData && canViewData}
      additionalFilesEnabled={canViewData || capabilities.canEditContent === true}
      selfCheckEnabled={selfCheckEnabled}
      selfCheckSummary={selfCheckSummary}
      collaborationEnabled={
        capabilities.canManageCollaborators === true || capabilities.canManageContributions === true || capabilities.canPublish === true
      }
      canSubmit={capabilities.canSubmitProblem === true}
    >
      <ProblemConfigEditor
        problemUrl={problemUrl}
        pdoc={pdoc}
        files={testdata}
        initialYaml={config}
        dataWriteGuard={data.dataWriteGuard}
        readOnly={!canEditData}
        embedded
      />
    </ProblemEditorWorkspace>
  );
}
