import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import type { FileUploaderProps } from '../src/components/uploader';
import { ProblemConfigEditor } from '../src/pages/problem-config-editor';
import { readUploadedFile } from './read-uploaded-file';

vi.mock('../src/components/krypton-ide', () => ({
  KryptonIDE: ({ value, onValueChange }: { value: string; onValueChange: (text: string) => void }) => (
    <textarea aria-label="YAML" value={value} onChange={(e) => onValueChange(e.target.value)} />
  ),
}));
vi.mock('../src/components/uploader', () => ({
  FileUploader: ({ onUploaded, onBatchComplete }: FileUploaderProps) => (
    <div>
      <button
        type="button"
        onClick={() => {
          onUploaded?.('3.in', {
            ok: true,
            operation: 'upload_file',
            type: 'testdata',
            filename: '3.in',
            structureRevision: 2,
            testdata: [...files, { name: '3.in', size: 12 }, { name: '3.out', size: 8 }],
          });
          onBatchComplete?.();
        }}
      >
        模拟上传普通测试数据
      </button>
      <button
        type="button"
        onClick={() => {
          onUploaded?.('config.yaml', {
            ok: true,
            operation: 'upload_file',
            type: 'testdata',
            filename: 'config.yaml',
            structureRevision: 3,
            testdata: [...files, { name: 'config.yaml', size: 40 }],
          });
          onBatchComplete?.();
        }}
      >
        模拟上传覆写配置
      </button>
    </div>
  ),
}));

const files = ['CONFIG.YML', '1.in', '1.out', '2.in', '2.out', 'helper.h'].map((name) => ({ name }));
const cases = [{ input: '1.in', output: '1.out', score: 90, hint: '检查边界', hintPublic: false }, { input: '2.in', output: '2.out', score: 10 }];
const source = { time: '1s', judge_extra_files: ['helper.h'], subtasks: [{ type: 'sum', cases }] };
const serverYaml: { load(source: string): unknown } = createRequire(resolvePath(import.meta.dirname, '../../hydrooj/package.json'))('js-yaml');

function readUploadedConfig(form: FormData) {
  return readUploadedFile(form, 'config.yaml');
}

describe('评测配置编辑', () => {
  it.each([40, 100])('旧 max 组标为 %i 分时保留原配置，修正组分后允许保存', (score) => {
    const weighted = cases.map((item, index) => ({ ...item, score: index ? 80 : 40 }));
    const initial = { subtasks: [{ type: 'max', score, cases: weighted }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} />);
    expect(screen.getByText(/最高测试点分值为 80 分/)).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('默认 1'), { target: { value: '2' } });
    expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ ...initial, time: '2s' });
    fireEvent.click(screen.getByRole('tab', { name: '可视化' }));
    fireEvent.change(screen.getByRole('spinbutton', { name: '分数' }), { target: { value: '80' } });
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
    expect(screen.getByText('总分 80 分')).toBeInTheDocument();
  });

  it('平铺用例显示实际求和分值，转为分组时保留原有的分值与算法', () => {
    const weighted = cases.map((item) => ({ ...item, score: 10 }));
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify({ cases: weighted, score: 'max' })} />);
    expect(screen.queryByLabelText('扁平算分模式')).not.toBeInTheDocument();
    expect(screen.getByText(/按用例求和.*总分 20 分/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const output = YAML.parse(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value);
    expect(output.subtasks[0]).toMatchObject({ type: 'sum', score: 20, cases: weighted });
  });

  it('子任务分值与用例求和冲突时禁止保存，修正后按实际满分展示', () => {
    const initial = { subtasks: [{ type: 'sum', score: 75, cases }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} />);
    expect(screen.getByText(/测试点合计 100 分，与设定的 75 分不符/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(screen.getByRole('spinbutton', { name: '分数' }), { target: { value: '' } });
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
    expect(screen.getByText('总分 100 分')).toBeInTheDocument();
  });

  it('旧扩展名配置只改时限，立即切到 YAML 并保存时保留原配分及附件', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, active: [], canOverride: false }))
      .mockResolvedValueOnce(Response.json({ ok: true, operation: 'upload_file', type: 'testdata', filename: 'config.yaml' }));
    vi.stubGlobal('fetch', fetch);
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(source)} />);
    fireEvent.click(screen.getByRole('tab', { name: '用例' }));
    const pair = screen.getByRole('button', { name: '自动配对' });
    expect(pair).toBeDisabled();
    fireEvent.click(pair);
    fireEvent.change(screen.getByPlaceholderText('默认 1'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ ...source, time: '2s' });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(await readUploadedConfig(fetch.mock.calls[1][1].body)).toBe(text);
  });

  it('手写 YAML 上传时仅给服务端会误读的测试点提示加引号，成功后同步编辑器原文', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, active: [], canOverride: false }))
      .mockResolvedValueOnce(Response.json({ ok: true, operation: 'upload_file', type: 'testdata', filename: 'config.yaml' }));
    vi.stubGlobal('fetch', fetch);
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml="time: 1s" />);
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const raw = [
      '# 自定义格式',
      'extra: {hint: 1_000, size: 32}',
      'cases:',
      '  - input: 1.in',
      '    output: 1.out',
      '    hint:   2026-12-27   # 日期',
      '    hintTeacher: true',
      '  - {input: 2.in, output: 2.out, hint: 1_000}',
      "  - {input: 1.in, output: 1.out, hint: '1_000'}",
      '  - {input: 2.in, output: 2.out, hint: 检查边界}',
    ].join('\n');
    fireEvent.change(screen.getByRole('textbox', { name: 'YAML' }), { target: { value: raw } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const submitted = await readUploadedConfig(fetch.mock.calls[1][1].body);
    expect(serverYaml.load(submitted)).toMatchObject({
      extra: { hint: 1000, size: 32 },
      cases: [{ hint: '2026-12-27', hintTeacher: true }, { hint: '1_000' }, { hint: '1_000' }, { hint: '检查边界' }],
    });
    expect(submitted).toBe(raw.replace('2026-12-27', '"2026-12-27"').replace('1_000}', '"1_000"}'));
    expect(screen.getByRole('textbox', { name: 'YAML' })).toHaveValue(submitted);
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  });

  it('保存期间继续编辑子任务提示，上传回执保留当前草稿', async () => {
    const upload = Promise.withResolvers<Response>();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, active: [], canOverride: false }))
      .mockReturnValueOnce(upload.promise);
    vi.stubGlobal('fetch', fetch);
    const raw = 'subtasks:\n  - cases: [{input: 1.in, output: 1.out, hint: 1_000}]\n';
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={raw} />);
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const draft = raw.replace('1_000', '修改后的提示');
    fireEvent.change(screen.getByRole('textbox', { name: 'YAML' }), { target: { value: draft } });
    upload.resolve(Response.json({ ok: true, operation: 'upload_file', type: 'testdata', filename: 'config.yaml' }));
    await waitFor(() => expect(screen.queryByText('保存中')).not.toBeInTheDocument());
    expect(screen.getByRole('textbox', { name: 'YAML' })).toHaveValue(draft);
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
    expect(serverYaml.load(await readUploadedConfig(fetch.mock.calls[1][1].body))).toEqual(YAML.parse(raw));
  });

  it('自动配对只补充未用文件，新建分组时保留原分组和待分组的用例', () => {
    const extra = { input: '3.in', output: '3.out' };
    const moreFiles = [...files, { name: extra.input }, { name: extra.output }];
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={moreFiles} initialYaml={YAML.stringify(source)} />);
    fireEvent.click(screen.getByRole('tab', { name: '用例' }));
    fireEvent.click(screen.getByRole('button', { name: '自动配对' }));
    expect(screen.getByRole('button', { name: '自动配对' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toMatchObject({ ...source, cases: [extra], subtasks: [source.subtasks[0], { cases: [] }] });
  });

  it('平铺用例自动配对保留已有分值和提示', () => {
    const flat = { cases: [cases[0]] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(flat)} />);
    fireEvent.click(screen.getByRole('tab', { name: '用例' }));
    fireEvent.click(screen.getByRole('button', { name: '自动配对' }));
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ cases: [cases[0], { input: '2.in', output: '2.out' }] });
  });

  it('可视化重建用例会移除其他字段使用的锚点时，保留原文并提示修正引用', async () => {
    const raw = 'cases: [&row {input: 1.in, output: 1.out, hint: "2026-12-27"}]\nother: *row\n';
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={raw} />);
    fireEvent.click(screen.getByRole('tab', { name: '用例' }));
    fireEvent.click(screen.getByRole('button', { name: '自动配对' }));
    expect(await screen.findByRole('textbox', { name: 'YAML' })).toHaveValue(raw);
    expect(screen.getByText(/锚点.*row/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('修改相邻用例的时限保留数值单位和原有可见性', () => {
    const first = { ...cases[0], time: 10.5, memory: 16.5, hintPublic: false, videoUrl: 'v', videoPublic: 'false' };
    const initial = { subtasks: [{ id: 1, type: 'sum', time: 12.5, cases: [first, cases[1]] }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} />);
    const advanced = screen.getAllByRole('button', { name: '高级' });
    fireEvent.click(advanced[0]);
    expect(screen.getByRole('combobox', { name: /文字提示可见范围/ })).toHaveTextContent('私有');
    expect(screen.getByRole('switch', { name: /视频对外公开/ })).not.toBeChecked();
    fireEvent.click(advanced[1]);
    fireEvent.change(screen.getAllByRole('spinbutton', { name: /时间覆写/ })[1], { target: { value: '3' } });
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ subtasks: [{ ...initial.subtasks[0], cases: [first, { ...cases[1], time: '3s' }] }] });
  });

  it('允许组卷教师开放只改变文字提示，原视频权限和相邻测试点保持不变', async () => {
    const user = userEvent.setup();
    const first = { ...cases[0], videoUrl: 'https://example.org/lesson' };
    const initial = { subtasks: [{ id: 4, type: 'sum', cases: [first, cases[1]] }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} />);
    fireEvent.click(screen.getAllByRole('button', { name: '高级' })[0]);
    await user.click(screen.getByRole('combobox', { name: /文字提示可见范围/ }));
    await user.click(await screen.findByRole('option', { name: '允许组卷教师开放' }));
    expect(screen.getByRole('switch', { name: /视频对外公开/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ subtasks: [{ id: 4, type: 'sum', cases: [{ ...first, hintTeacher: true }, cases[1]] }] });
  });

  it('旧配置的提示字段类型错误时保留原文，修正后才允许保存', () => {
    const initialYaml = YAML.stringify({ cases: [{ ...cases[0], hintPublic: 'false' }, cases[1]] });
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={initialYaml} />);
    const yamlInput = screen.getByRole('textbox', { name: 'YAML' });
    expect(yamlInput).toHaveValue(initialYaml);
    expect(screen.getByText(/提示公开标记必须是布尔值/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(yamlInput, { target: { value: YAML.stringify({ cases: [{ ...cases[0], hint: 123 }, cases[1]] }) } });
    expect(screen.getByText(/提示必须是文本/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled();
    fireEvent.change(yamlInput, { target: { value: YAML.stringify({ cases }) } });
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
  });

  it('在 YAML 中拒绝冲突与非布尔类型的提示权限', () => {
    const invalid = (hintTeacher: unknown) => YAML.stringify({ cases: [{ ...cases[0], hintTeacher, hintPublic: true }] });
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={invalid(true)} />);
    expect(screen.getByText(/不能同时设为公开/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'YAML' }), { target: { value: invalid('false') } });
    expect(screen.getByText(/提示公开标记必须是布尔值/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled();
  });

  it('重复编号和无效 YAML 会阻止保存，修正后才允许继续', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const collision = { subtasks: [{ id: 2, cases: [cases[0]] }, { cases: [cases[1]] }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(collision)} />);
    expect(screen.getByText(/子任务编号 2 重复/)).toBeInTheDocument();
    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    const editor = screen.getByRole('textbox', { name: 'YAML' });
    fireEvent.change(editor, { target: { value: 'cases: [' } });
    expect(save).toBeDisabled();
    expect(screen.getByRole('tab', { name: '可视化' })).toBeDisabled();
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(editor, { target: { value: YAML.stringify(source) } });
    expect(save).toBeEnabled();
  });

  it('上传普通测试数据时原位更新文件池并保留未保存 YAML，仅覆写 config.yaml 时提示刷新', async () => {
    const fetch = vi.fn(() => Promise.resolve(Response.json({ ok: true, active: [], canOverride: false })));
    vi.stubGlobal('fetch', fetch);
    const reloadSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload: reloadSpy },
    });
    try {
      render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(source)} />);
      // Make an unsaved edit before uploading
      fireEvent.change(screen.getByPlaceholderText('默认 1'), { target: { value: '3' } });
      expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();

      fireEvent.click(screen.getByRole('button', { name: '上传' }));
      fireEvent.click(await screen.findByRole('button', { name: '模拟上传普通测试数据' }));
      fireEvent.click(screen.getAllByRole('button', { name: '关闭' })[0]);

      // New files appear immediately in pool without reloading, and unsaved edit stays intact
      expect(screen.getByText('3.in')).toBeInTheDocument();
      expect(screen.getByText('3.out')).toBeInTheDocument();
      expect(screen.getByPlaceholderText('默认 1')).toHaveValue(3);
      expect(screen.queryByRole('button', { name: '刷新加载最新配置' })).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(reloadSpy).not.toHaveBeenCalled();

      // Uploading config.yaml warns and provides an explicit refresh button instead of silently discarding edits
      fireEvent.click(screen.getByRole('button', { name: '上传' }));
      fireEvent.click(await screen.findByRole('button', { name: '模拟上传覆写配置' }));
      fireEvent.click(screen.getAllByRole('button', { name: '关闭' })[0]);
      const refreshBtn = screen.getByRole('button', { name: '刷新加载最新配置' });
      expect(refreshBtn).toBeInTheDocument();
      expect(reloadSpy).not.toHaveBeenCalled();
      fireEvent.click(refreshBtn);
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('隐藏不支持的 float/custom Checker，通信题仅要求 manager，切换 min 时清理冲突用例分值 (#28:T04-D01, #28:T04-D02)', async () => {
    const user = userEvent.setup();
    const initial = {
      type: 'default',
      subtasks: [{ id: 1, type: 'sum', score: 40, cases: [{ input: '1.in', output: '1.out', score: 20 }, { input: '2.in', output: '2.out', score: 20 }] }],
    };
    const editorFiles = [...files, { name: 'm.cc' }];
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={editorFiles} initialYaml={YAML.stringify(initial)} />);

    // Checker select excludes float/custom options
    await user.click(screen.getByRole('combobox', { name: 'Checker' }));
    expect(screen.queryByRole('option', { name: '浮点' })).toBeNull();
    expect(screen.queryByRole('option', { name: '自定义' })).toBeNull();
    await user.click(screen.getByRole('option', { name: '默认' }));

    // Switching subtask scoring mode from sum -> min strips mismatched case scores so Save stays valid
    await user.click(screen.getByRole('combobox', { name: '算分模式' }));
    await user.click(screen.getByRole('option', { name: 'min' }));
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();

    // Switching problem type to communication requires manager only
    await user.click(screen.getByRole('combobox', { name: '题目类型' }));
    await user.click(screen.getByRole('option', { name: '通信题' }));
    expect(screen.queryByText('User 文件')).toBeNull();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled();
    await user.click(screen.getByText('Manager 文件').closest('label')!.querySelector('[role="combobox"]')!);
    await user.click(screen.getByRole('option', { name: 'm.cc' }));
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
  });

  it('省略 type 与 subtask.score 的默认 min 子任务冲突时显示清除测试点分值并可一键恢复可保存 (W3-O-F1)', () => {
    const conflicting = {
      subtasks: [
        { id: 1, cases: [{ input: '1.in', output: '1.out', score: 20 }] },
        { id: 2, cases: [{ input: '2.in', output: '2.out' }] },
      ],
    };
    const { unmount } = render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(conflicting)} />);
    const clearBtn = screen.getByRole('button', { name: '清除测试点分值' });
    expect(clearBtn).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    fireEvent.click(clearBtn);
    expect(screen.queryByRole('button', { name: '清除测试点分值' })).toBeNull();
    expect(screen.getByRole('button', { name: '保存修改' })).toBeEnabled();
    unmount();

    const matchingAllocated = {
      subtasks: [
        { id: 1, cases: [{ input: '1.in', output: '1.out', score: 50 }] },
        { id: 2, cases: [{ input: '2.in', output: '2.out' }] },
      ],
    };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(matchingAllocated)} />);
    expect(screen.queryByRole('button', { name: '清除测试点分值' })).toBeNull();
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled();
  });

  it('readOnly 模式下禁用平铺用例操作与文件拖拽，文件按钮展示只读查看 (#47:T03-4-08)', () => {
    const initial = { cases: [{ input: '1.in', output: '1.out', hint: '看边界' }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} readOnly />);

    // FileRow drag handles disabled & action labeled 查看文件 instead of 编辑文件
    const fileDragBtns = screen.getAllByRole('button', { name: '拖动以分配' });
    expect(fileDragBtns.length).toBeGreaterThan(0);
    for (const btn of fileDragBtns) expect(btn).toBeDisabled();
    expect(screen.queryByRole('button', { name: '编辑文件' })).toBeNull();
    expect(screen.getAllByRole('button', { name: '查看文件' }).length).toBeGreaterThan(0);

    // Cases tab: CaseRow inputs, remove button, drag handle, and expanded hint scope/switch are disabled
    fireEvent.click(screen.getByRole('tab', { name: '用例' }));
    expect(screen.getByDisplayValue('1.in')).toBeDisabled();
    expect(screen.getByDisplayValue('1.out')).toBeDisabled();
    expect(screen.getByRole('button', { name: '移除用例' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '拖动用例' })).toBeDisabled();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('常驻展示测试点分值仅决定内部权重比例、卷面分在组卷页设置的引导文案', () => {
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(source)} />);
    expect(
      screen.getByText(/测试点\/子任务分值仅决定本题内部权重与得分比例（建议总分 100 分）；加入试卷后的实际卷面分在组卷页设置/),
    ).toBeInTheDocument();
  });
});
