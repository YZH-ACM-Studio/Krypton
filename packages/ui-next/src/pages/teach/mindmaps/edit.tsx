import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Breadcrumb } from '@/components/ui/breadcrumb';
import { Page, PageHeader } from '@/components/ui/page';
import { toast } from '@/components/ui/toast';
import { useBootstrap } from '@/lib/bootstrap';
import { domainPath } from '@/lib/domain-path';
import { cloneTeacherMindmapApi } from '@/pages/mindmap/api';
import { readTeacherMindmapEditorSnapshot } from '@/pages/mindmap/types';
import { TeacherMindmapEditor } from './editor';

export function TeachMindmapEditPage() {
  const bootstrap = useBootstrap();
  const initial = useMemo(() => readTeacherMindmapEditorSnapshot(bootstrap.page.data), [bootstrap.page.data]);
  const [snapshot, setSnapshot] = useState(initial);

  return (
    <Page width="full" className="flex h-(--workspace-h) min-h-0 flex-col [&>div]:flex [&>div]:min-h-0 [&>div]:flex-1 [&>div]:flex-col">
      <PageHeader
        breadcrumb={(
          <Breadcrumb
            items={[
              { label: '我的导图', href: domainPath('/teach/mindmaps') },
              { label: snapshot.map.title },
            ]}
          />
        )}
        title={snapshot.map.title}
        description={snapshot.map.description}
        meta={
          snapshot.boundCourses.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-fg-subtle">绑定课程：</span>
              {snapshot.boundCourses.map((course) => (
                <a
                  key={course.tid}
                  href={domainPath(`/course/${encodeURIComponent(course.tid)}/edit?tab=mindmap`)}
                >
                  <Badge variant="outline" size="sm">
                    {course.title}
                  </Badge>
                </a>
              ))}
            </div>
          ) : undefined
        }
      />
      <TeacherMindmapEditor
        initialSnapshot={snapshot}
        onSnapshotChange={setSnapshot}
        onCloneToOwn={async (sourceMapId) => {
          const cloned = await cloneTeacherMindmapApi({ sourceMapId });
          toast.success('已复制到我的导图');
          window.location.assign(domainPath(`/teach/mindmaps/${encodeURIComponent(cloned.map._id)}/edit`));
        }}
        className="flex-1"
      />
    </Page>
  );
}
