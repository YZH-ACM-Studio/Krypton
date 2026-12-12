import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';
import { ProblemConfigEditor } from '../src/pages/problem-config-editor';

vi.mock('../src/components/krypton-ide', () => ({
  KryptonIDE: ({ value, onValueChange }: { value: string; onValueChange: (text: string) => void }) => (
    <textarea aria-label="YAML" value={value} onChange={(e) => onValueChange(e.target.value)} />
  ),
}));
vi.mock('../src/components/uploader', () => ({ FileUploader: () => null }));

const files = ['CONFIG.YML', '1.in', '1.out', '2.in', '2.out', 'helper.h'].map((name) => ({ name }));
const cases = [{ input: '1.in', output: '1.out', score: 90, hint: '检查边界', hintPublic: false }, { input: '2.in', output: '2.out', score: 10 }];
const source = { time: '1s', judge_extra_files: ['helper.h'], subtasks: [{ type: 'sum', cases }] };

describe('评测配置编辑', () => {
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
    const form: FormData = fetch.mock.calls[1][1].body;
    expect(form.get('filename')).toBe('config.yaml');
    const file = form.get('file');
    if (!(file instanceof File)) throw new Error('缺少上传的配置文件');
    const reader = new FileReader();
    const submitted = new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
    });
    reader.readAsText(file);
    expect(await submitted).toBe(text);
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

  it('修改相邻用例的时限保留数值单位和原有可见性', () => {
    const first = { ...cases[0], time: 10.5, memory: 16.5, hintPublic: 'false', videoUrl: 'v', videoPublic: 'false' };
    const initial = { subtasks: [{ id: 1, type: 'sum', time: 12.5, cases: [first, cases[1]] }] };
    render(<ProblemConfigEditor problemUrl="/p/1" pdoc={{}} files={files} initialYaml={YAML.stringify(initial)} />);
    const advanced = screen.getAllByRole('button', { name: '高级' });
    fireEvent.click(advanced[0]);
    expect(screen.getByRole('switch', { name: /提示对学生可见/ })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: /视频对外公开/ })).not.toBeChecked();
    fireEvent.click(advanced[1]);
    fireEvent.change(screen.getAllByRole('spinbutton', { name: /时间覆写/ })[1], { target: { value: '3' } });
    fireEvent.click(screen.getByRole('tab', { name: '原始 YAML' }));
    const text = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'YAML' }).value;
    expect(YAML.parse(text)).toEqual({ subtasks: [{ ...initial.subtasks[0], cases: [first, { ...cases[1], time: '3s' }] }] });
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
});
