import { domainPath } from '@/lib/domain-path';
import type { ProblemKind, TeachTab } from '@hydrooj/common';
import { teachComposePath } from '@hydrooj/common';
import { FileDown, PenLine } from 'lucide-react';
import { useRef, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Menu } from '@/components/ui/menu';
import type { MenuItem } from '@/components/ui/menu';
import { Toolbar } from '@/components/ui/page';
import type { TeachWorkbenchPayload } from '../model';
import { paperFromPayload, paperSummary } from '../paper';
import {
  exportPaperWord,
  openPaperPrint,
  paperExportErrorMessage,
} from '../paper-export-actions';
import { PaperView } from '../paper-view';
import { PracticeProblemsView } from '../practice-problems-view';

interface TeachTabProps {
  payload: TeachWorkbenchPayload;
  onNavigateTab: (tab: TeachTab) => void;
}

export function ProblemsTab({ payload }: TeachTabProps) {
  if (payload.container.type === 'practice') {
    return <PracticeProblemsView payload={payload} />;
  }
  return <StandardProblemsTab payload={payload} />;
}

function StandardProblemsTab({ payload }: { payload: TeachWorkbenchPayload }) {
  const paper = paperFromPayload(payload.paper, payload.container);
  const [activeKind, setActiveKind] = useState<ProblemKind | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const exportingRef = useRef(false);
  const { type, id } = payload.container;

  const openPrint = (answers: boolean) => {
    openPaperPrint(type, id, answers);
  };

  const exportWord = (answers: boolean) => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    setExportError(null);
    void (async () => {
      try {
        await exportPaperWord(type, id, answers);
      } catch (error: unknown) {
        console.error('teach paper export failed', { type, id, error });
        setExportError(paperExportErrorMessage(error));
      } finally {
        exportingRef.current = false;
        setExporting(false);
      }
    })();
  };

  const menuItems: MenuItem[] = [
    { label: 'Word 空白卷', onSelect: () => { exportWord(false); } },
    { label: 'Word 答案卷', onSelect: () => { exportWord(true); } },
    { label: '打印空白卷', onSelect: () => { openPrint(false); } },
    { label: '打印答案卷', onSelect: () => { openPrint(true); } },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {exportError !== null ? <Alert tone="danger">{exportError}</Alert> : null}
      <Toolbar
        end={<span className="text-sm text-fg-muted tabular">{paperSummary(paper)}</span>}
      >
        <Button variant="primary" asChild>
          <a href={domainPath(teachComposePath(type, id))}>
            <PenLine />
            编辑题目
          </a>
        </Button>
        <Menu
          label="导出试卷"
          trigger={(props) => (
            <Button variant="secondary" type="button" loading={exporting} {...props}>
              <FileDown />
              导出试卷
            </Button>
          )}
          items={menuItems}
        />
      </Toolbar>
      <PaperView state={paper} activeKind={activeKind} onActiveKindChange={setActiveKind} />
    </div>
  );
}
