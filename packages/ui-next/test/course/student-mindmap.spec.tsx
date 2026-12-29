import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CourseMindmapView } from '../../src/pages/course/mindmap.tsx';
import type { CourseMindmapData } from '../../src/pages/course/types.ts';

const COURSE_ID = '64b8000000000000000000c1';
const MAP_ID = '64b8000000000000000000a1';
const ROOT_ID = '64b8000000000000000000d1';
const ARRAY_ID = '64b8000000000000000000e1';
const LOOP_ID = '64b8000000000000000000e2';
const COURSE_TITLE = '程序设计基础(I)';
const ARRAY_TITLE = '一维数组';
const LOOP_TITLE = '循环';
const ABSENT_TITLE = '操作系统';

function unifiedPayload(kind: 'public' | 'teacher' = 'public'): CourseMindmapData {
  return {
    map: {
      id: MAP_ID,
      kind,
      title: COURSE_TITLE,
      rootNodeId: ROOT_ID,
      layoutDirection: 'RIGHT',
      ...(kind === 'public' ? { publicVisibility: 'public' as const } : {}),
    },
    courseNode: { id: ROOT_ID, title: COURSE_TITLE, kind },
    nodes: [
      { id: ARRAY_ID, parentId: null, title: ARRAY_TITLE, order: 0, description: '下标从 0 开始' },
      { id: LOOP_ID, parentId: null, title: LOOP_TITLE, order: 1 },
    ],
    problems: [
      {
        domainId: 'system',
        docId: 12,
        pid: 'P12',
        title: '数组求和题',
        nodeIds: [ARRAY_ID],
        chapters: [{ id: 1, title: '第一章' }],
      },
    ],
    usedNodeIds: [ARRAY_ID],
  };
}

function renderStudent(payload: CourseMindmapData | null): void {
  render(
    <CourseMindmapView
      tid={COURSE_ID}
      data={payload}
      canManage={false}
      integrityControlled={false}
    />,
  );
}

afterEach(() => {
  cleanup();
});

describe('course student mindmap (unified projection)', () => {
  it('renders nodes from a public bound mindmap payload', async () => {
    renderStudent(unifiedPayload('public'));
    expect(await screen.findByText(ARRAY_TITLE)).toBeInTheDocument();
    expect(screen.getByText(LOOP_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(ABSENT_TITLE)).toBeNull();
  });

  it('renders pruned authorized nodes from a teacher bound mindmap payload', async () => {
    const teacherPayload: CourseMindmapData = {
      ...unifiedPayload('teacher'),
      nodes: [{ id: ARRAY_ID, parentId: null, title: ARRAY_TITLE, order: 0 }],
    };
    renderStudent(teacherPayload);
    expect(await screen.findByText(ARRAY_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(LOOP_TITLE)).toBeNull();
  });

  it('renders empty state when the course mindmap is absent', () => {
    renderStudent(null);
    expect(screen.getByText('本课程尚未绑定知识导图')).toBeInTheDocument();
    expect(screen.queryByText(ARRAY_TITLE)).toBeNull();
  });
});
