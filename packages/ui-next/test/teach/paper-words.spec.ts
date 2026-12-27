// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { buildPaperWords } from '@/pages/teach/paper-export-actions';
import type { TeachPaperExport } from '@/pages/teach/paper-export-model';
import { readZip } from '../lib/read-zip';

afterEach(() => {
  vi.unstubAllGlobals();
});

it.each(['fixed', 'sample', 'pool'] as const)('uses one authorized %s paper and one image for both Word documents', async (mode) => {
  const paper: TeachPaperExport = {
    type: 'exam', title: '期末试卷', answers: true, grouped: true,
    ...(mode === 'sample' ? { sampleId: 'a'.repeat(64) } : {}),
    sections: [
      {
        kind: 'single', heading: '一、选择题', drawNote: mode === 'pool' ? '候选 1 道，每人抽 1 道' : null,
        items: [{
          label: '2-1', pid: 2, title: '选择', score: 10, kind: 'single',
          statement: '选择正确选项。', options: ['选项甲', '选项乙'], answer: 'B',
        }],
      },
      {
        kind: 'programming', heading: '二、编程题', drawNote: null,
        items: [{
          label: '7-1', pid: 8, title: '编程', score: 20, kind: 'programming',
          statement: '![示例](/diagram.png)', options: null, answer: null,
          reference: { status: 'available', snippets: ['private_reference_code'] },
        }],
      },
    ],
  };
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const fetch = vi.fn(async (path: string) => {
    if (path === '/diagram.png') return new Response(image, { headers: { 'Content-Type': 'image/png' } });
    const url = new URL(path, 'https://krypton.test');
    expect(url.searchParams.get('answers')).toBe('1');
    expect(url.searchParams.get('referenceCode')).toBe('1');
    expect(url.searchParams.get('scope')).toBe(mode === 'pool' ? 'pool' : null);
    return Response.json(paper);
  });
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
  const files = await buildPaperWords('exam', mode, 'both', { scope: mode === 'pool' ? 'pool' : 'sample', referenceCode: true });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(files).toHaveLength(2);
  expect(files[0].filename).toMatch(/-空白卷\.docx$/);
  expect(files[1].filename).toMatch(/-答案卷\.docx$/);
  const [blank, answers] = await Promise.all(files.map(async ({ blob }) => {
    const parts = readZip(new Uint8Array(await blob.arrayBuffer()));
    expect(parts.has('word/media/image1.png')).toBe(true);
    const xml = parts.get('word/document.xml');
    if (!xml) throw new Error('missing Word document');
    expect(xml).toContain('2-1（10 分）');
    expect(xml).toContain('7-1（20 分）');
    expect(xml).toContain('选择正确选项。');
    expect(xml).toContain('B. 选项乙');
    expect(xml.indexOf('2-1（10 分）')).toBeLessThan(xml.indexOf('7-1（20 分）'));
    return xml;
  }));
  expect(blank).not.toMatch(/答案：|参考代码|private_reference_code/);
  expect(answers).toContain('答案：B');
  expect(answers).toContain('private_reference_code');
});
