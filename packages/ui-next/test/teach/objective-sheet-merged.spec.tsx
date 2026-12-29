import { type ComponentProps } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../src/components/ui/toast';
import {
  StructuredProblemMetadataPanel,
  type KnowledgeMapOption,
  type KnowledgeMindmapOption,
} from '../../src/components/structured-problem-metadata-panel';
import { ObjectiveSheet } from '../../src/pages/teach/compose/objective-sheet';

const KNOWLEDGE_HINT = '可选。私人隐藏题可暂不挂载公共知识点；公开到学校题库或全站题库时再补挂即可。';
const TRANSITIONAL_HINT = '过渡期只能选公开导图的知识点。';
const MAP_PICKER = '所属知识导图';
const KNOWLEDGE_PLACEHOLDER = '从公共知识导图选择，支持跨导图多选（私人隐藏题可留空）';
const HIDDEN_PATH = '程序设计基础(I) / 六、数组 / 一维数组';
const PUBLIC_PATH = '操作系统 / 进程';
const OTHER_PATH = '面向对象程序设计 / 类';

const GRAPH: KnowledgeMapOption = { id: 'map-graph', title: '知识图谱', visibility: 'public' };
const OTHER: KnowledgeMapOption = { id: 'map-other', title: '另一张图', visibility: 'teachers_only' };

const HIDDEN_NODE = { id: 'node-array', mapId: GRAPH.id, label: HIDDEN_PATH };
const PUBLIC_NODE = { id: 'node-process', mapId: GRAPH.id, label: PUBLIC_PATH };

type SheetProps = ComponentProps<typeof ObjectiveSheet>;

function mindmapOption(id: string, map: KnowledgeMapOption, label: string, tags: string[] = []): KnowledgeMindmapOption {
  return {
    id,
    mapId: map.id,
    mapTitle: map.title,
    label,
    tags,
  };
}

function sheetProps(overrides: Partial<SheetProps> = {}): SheetProps {
  return {
    open: true,
    type: 'exam',
    initialKind: 'single',
    defaultScore: () => 3,
    knowledgeOptions: [PUBLIC_NODE, HIDDEN_NODE],
    defaultNodeId: HIDDEN_NODE.id,
    onCreated: () => {},
    onOpenChange: () => {},
    ...overrides,
  };
}

function findLabel(name: string): HTMLLabelElement {
  const found = [...document.querySelectorAll('label')].find((label) => {
    return (label.textContent ?? '').replace(/\*/g, '').replace(/\s+/g, '') === name;
  });
  if (!(found instanceof HTMLLabelElement)) throw new TypeError(`missing label ${name}`);
  return found;
}

function knowledgeControl(): HTMLElement {
  const id = findLabel('知识点').getAttribute('for');
  if (!id) throw new TypeError('missing knowledge field');
  const control = document.getElementById(id);
  if (!(control instanceof HTMLElement)) throw new TypeError('missing knowledge control');
  return control;
}

function optionPattern(label: string): RegExp {
  return new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('multi-public-map knowledge pickers & private relaxation', () => {
  it('selects a knowledge point in ObjectiveSheet with optional private authoring hint', () => {
    render(<ObjectiveSheet {...sheetProps()} />);

    expect(knowledgeControl().textContent ?? '').toContain(HIDDEN_PATH);
    expect(document.body.textContent ?? '').toContain(`挂到知识点「${HIDDEN_PATH}」`);
    expect(screen.getByText(KNOWLEDGE_HINT)).toBeInTheDocument();
    expect(screen.queryByText(TRANSITIONAL_HINT)).toBeNull();
  });

  it('removes legacy single knowledgeMapId picker and allows selecting across multiple public maps simultaneously', async () => {
    const user = userEvent.setup();
    const hidden = mindmapOption(HIDDEN_NODE.id, GRAPH, HIDDEN_PATH, ['数组']);
    const published = mindmapOption(PUBLIC_NODE.id, GRAPH, PUBLIC_PATH, ['进程']);
    const otherMapNode = mindmapOption('node-class', OTHER, OTHER_PATH, ['面向对象']);
    render(
      <ToastProvider>
        <StructuredProblemMetadataPanel
          pdoc={{ title: '数组题', hidden: true }}
          isCreate
          locked={false}
          knowledgeMaps={[GRAPH, OTHER]}
          mindmapOptions={[published, hidden, otherMapNode]}
          canUseCustomPid={false}
          formDirty={false}
          onMetadataChange={() => {}}
        />
      </ToastProvider>,
    );

    expect(screen.queryByRole('combobox', { name: MAP_PICKER })).toBeNull();
    expect(document.querySelector('input[name="knowledgeMapId"]')).toBeNull();

    await user.click(screen.getByPlaceholderText(KNOWLEDGE_PLACEHOLDER));

    expect(screen.getByRole('button', { name: optionPattern(HIDDEN_PATH) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: optionPattern(PUBLIC_PATH) })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: optionPattern(OTHER_PATH) })).toBeInTheDocument();
  });

  it('warns when a published problem has 0 public nodes and opens PublicMindmapNodePickerDialog when enabling schoolBank', async () => {
    const user = userEvent.setup();
    const requests: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = typeof init?.body === 'string' && init.body.startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
        requests.push({ url, method, body });
        if (url.includes('/problem/school-bank/public-nodes')) {
          return new Response(
            JSON.stringify({
              nodes: [
                {
                  id: 'node-array',
                  mapId: 'map-graph',
                  mapTitle: '知识图谱',
                  publicVisibility: 'public',
                  title: '一维数组',
                  pathText: HIDDEN_PATH,
                  tags: ['数组'],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/problem/school-bank') && method === 'POST') {
          return new Response(
            JSON.stringify({ changed: [55], unchanged: [], knowledgeNodeIds: ['node-array'], tag: ['数组'] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: { message: 'unexpected' } }), { status: 404 });
      }),
    );

    render(
      <ToastProvider>
        <StructuredProblemMetadataPanel
          pdoc={{ docId: 55, pid: 'P55', title: '我的私有结构化题', hidden: true, knowledgeNodeIds: [] }}
          isCreate={false}
          locked={false}
          mindmapOptions={[mindmapOption('node-array', GRAPH, HIDDEN_PATH, ['数组'])]}
          canUseCustomPid={false}
          canToggleSchoolBank
          inSchoolBank={false}
          hasPublishedPublicNode={false}
          onMetadataChange={() => {}}
        />
      </ToastProvider>,
    );

    // Private hidden problem with 0 nodes shows no alert
    expect(screen.queryByText(/至少需保留 1 个已发布公共导图节点/)).toBeNull();

    // Flipping "隐藏题目" OFF triggers warning requiring >= 1 public node
    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));
    expect(screen.getByRole('alert')).toHaveTextContent('至少需保留 1 个已发布公共导图节点');
    // Flip back to hidden
    await user.click(screen.getByRole('switch', { name: '隐藏题目' }));

    // Flipping "公开到学校题库" ON with 0 public nodes opens PublicMindmapNodePickerDialog
    await user.click(screen.getByRole('switch', { name: '公开到学校题库' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(await within(dialog).findByRole('checkbox', { name: HIDDEN_PATH }));
    await user.click(within(dialog).getByRole('button', { name: '挂载并公开到学校题库' }));

    await waitFor(() => {
      const post = requests.find((req) => req.method === 'POST' && req.url.includes('/problem/school-bank'));
      expect(post?.body).toEqual({
        docId: 55,
        enabled: true,
        publicMindmapNodeIds: ['node-array'],
      });
    });
    expect(screen.getByRole('switch', { name: '公开到学校题库' })).toBeChecked();
  });
});
