// @vitest-environment node
import type { TeachExportProblem, TeachExportStudent, TeachStudentExport } from '@hydrooj/common';
import { describe, expect, it, vi } from 'vitest';
import { buildZipBlob, type ZipDownloadTarget } from '@/lib/download-zip';
import { buildStudentPaperFiles } from '@/pages/teach/student-paper-files';
import { readZip } from '../lib/read-zip';

function program(): TeachExportProblem {
  return {
    pid: 56, title: '循环', kind: 'programming', score: 20, maxScore: 20, status: 'answered',
    paper: {
      statement: '请实现循环。', options: null, answer: null,
      submissions: [{ rid: 'a', lang: 'cpp', score: 8, code: 'if (i < 3 && ok)\n  ++i;', subtasks: [] }],
    },
  };
}

function student(uid: number, overrides: Partial<TeachExportStudent> = {}): TeachExportStudent {
  return {
    uid, uname: `user${uid}`, studentId: '001', realName: '同名', groupIds: [],
    roundNo: 2, state: 'closed', total: 90, maxScore: 100,
    problems: [
      program(),
      {
        pid: 31, title: '选择', kind: 'single', score: 70, maxScore: 80, status: 'answered',
        paper: { statement: '选择正确的数。', options: ['一', '二'], answer: 'B', submissions: [] },
      },
    ],
    ...overrides,
  };
}

function papers(...students: TeachExportStudent[]): TeachStudentExport {
  return {
    kind: 'papers', title: '期中测验', round: 'latest', exportedAt: '2026-12-27T17:02:03Z',
    groups: [{ id: 'a', name: '一班' }, { id: 'b', name: '实验组' }], students,
  };
}

async function unzipWord(file: ZipDownloadTarget) {
  if (!(file.content instanceof Blob)) throw new Error('missing Word blob');
  return readZip(new Uint8Array(await file.content.arrayBuffer()));
}

async function documentXml(file: ZipDownloadTarget) {
  const xml = (await unzipWord(file)).get('word/document.xml');
  if (!xml) throw new Error('missing Word document');
  return xml;
}

describe('student paper Word exports', () => {
  it('uses each batch time, flags unverifiable editions and never scores withdrawn answers', async () => {
    const row = student(15, { exportedAt: '2026-12-27T17:03:35Z' });
    const [locked, withdrawn] = row.problems;
    Object.assign(locked, { score: 30, maxScore: null });
    Object.assign(withdrawn, { label: '2-1', score: null, maxScore: null, withdrawn: true });
    const [file] = await buildStudentPaperFiles(papers(row));
    const xml = await documentXml(file);
    expect(xml).toContain('01:03:35');
    expect(xml).toContain('题面和选项取自当前题库');
    expect(xml).toContain('本题得分 30');
    expect(xml).not.toContain('本题得分 30/');
    expect(xml).toContain('2-1. 选择');
    expect(xml).toContain('已剔除，不计分');
    expect(xml).toContain('>B<');
    expect(xml).not.toContain('待出分');
    for (const item of row.problems) {
      if (!item.paper) throw new Error('missing paper');
      item.paper.statementSource = 'issued';
    }
    const [issued] = await buildStudentPaperFiles(papers(row));
    expect(await documentXml(issued)).not.toContain('题面和选项取自当前题库');
  });

  it('packs each student once per matching group, skips unstarted students and reuses identical bytes', async () => {
    const data = papers(
      student(11, { groupIds: ['a', 'b', 'a'] }),
      student(12),
      student(13, { state: 'unstarted', problems: [], roundNo: null, total: null, maxScore: null }),
    );
    const files = await buildStudentPaperFiles(data);
    expect(files).toHaveLength(3);
    expect(files[0].content).toBe(files[1].content);
    expect(files[0].content).not.toBe(files[2].content);
    const zip = readZip(new Uint8Array(await (await buildZipBlob(files)).arrayBuffer()));
    expect([...zip.keys()]).toEqual([
      '一班/001-同名-11.docx', '实验组/001-同名-11.docx', '未分组/001-同名-12.docx',
    ]);
    expect(zip.get(files[0].name)).toBe(zip.get(files[1].name));
    expect(await documentXml(files[2])).not.toContain('user11');
    const scoped = await buildStudentPaperFiles(data, ['b']);
    expect(scoped.map(({ name }) => name)).toEqual(['实验组/001-同名-11.docx', '未分组/001-同名-12.docx']);
    expect(await buildStudentPaperFiles(papers(data.students[2]))).toEqual([]);
  });

  it('preserves actual order, selected round scores and the separate last submission score', async () => {
    const row = student(11, { state: 'open' });
    row.problems[0].label = '1-1';
    row.problems[1].label = '2-1';
    const [file] = await buildStudentPaperFiles(papers(row));
    const xml = await documentXml(file);
    for (const text of [
      '期中测验', '姓名 同名', '学号 001', '账号 user11', '最后一次作答', '第 2 轮', '作答中',
      '导出时间', '01:02:03', '北京时间', '暂计成绩 90/100', '本题得分 20/20',
      '末次提交代码', '本次提交得分 8/20', 'if (i &lt; 3 &amp;&amp; ok)', '  ++i;',
      '请实现循环。', '选择正确的数。', 'A. 一', 'B. 二', '学生作答', '>B<',
    ]) expect(xml).toContain(text);
    expect(xml).not.toContain('78/100');
    expect(xml).toContain('1-1. 循环');
    expect(xml.indexOf('2-1. 选择')).toBeGreaterThan(xml.indexOf('1-1. 循环'));
    expect(xml.indexOf('本次提交得分')).toBeLessThan(xml.indexOf('if (i'));
  });

  it('renders all scoring submissions and their subtasks without interpreting students’ Markdown', async () => {
    const problem = program();
    if (!problem.paper) throw new Error('missing fixture data');
    problem.paper.submissions = [
      { rid: '1', lang: 'cpp', score: 12, code: 'first()', subtasks: ['1', '3'] },
      { rid: '2', lang: 'cpp', score: 8, code: 'second()', subtasks: ['2'] },
    ];
    const submission = '![文字](https://example.invalid/submitted.png)\n**保留原文**';
    const data = papers(student(15, { problems: [problem, {
      pid: 99, kind: 'subjective', title: '说明', score: null, maxScore: 80, status: 'grading',
      paper: { statement: '说明理由。', answer: submission, options: null, submissions: [] },
    }], total: 20 }));
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const [file] = await buildStudentPaperFiles({ ...data, round: 'scored' });
    const xml = await documentXml(file);
    expect(xml).toContain('计分轮');
    expect(xml).toContain('1. 循环');
    expect(xml).toContain('总分 20/100');
    expect(xml).toContain('计分子任务 1、3');
    expect(xml).toContain('计分子任务 2');
    expect(xml.match(/计分代码/g)).toHaveLength(2);
    expect(xml.match(/first\(\)/g)).toHaveLength(1);
    expect(xml.match(/second\(\)/g)).toHaveLength(1);
    expect(xml).toContain('待批改');
    expect(xml).toContain('**保留原文**');
    expect(xml).toContain('![文字]');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps pending submissions, unanswered problems and earned zero distinct', async () => {
    const problem = program();
    if (!problem.paper) throw new Error('missing fixture data');
    problem.status = 'judging';
    problem.paper.submissions[0].score = null;
    const [file] = await buildStudentPaperFiles(papers(student(14, { problems: [problem, {
      pid: 20, kind: 'blank', title: '空题', score: 0, maxScore: 40, status: 'unanswered',
      paper: { statement: '题目甲', answer: null, options: null, submissions: [] },
    }, {
      pid: 21, kind: 'blank', title: '错题', score: 0, maxScore: 40, status: 'answered',
      paper: { statement: '题目乙', answer: '0', options: null, submissions: [] },
    }] })));
    const xml = await documentXml(file);
    expect(xml).toContain('本次提交得分 待评测');
    expect(xml).toContain('本题得分 20/20\u3000待评测');
    expect(xml).toContain('本题得分 0/40\u3000未作答');
    expect(xml).toContain('本题得分 0/40\u3000已作答');
    expect(xml).toContain('>0<');
  });

  it('embeds shared images once per document after one class-wide fetch', async () => {
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const fetch = vi.fn(async () => new Response(image, { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
    const data = papers(student(1), student(2));
    for (const row of data.students) {
      const { paper } = row.problems[0];
      if (!paper) throw new Error('missing fixture data');
      paper.statement = '![示意图](/diagram.png)';
    }
    const files = await buildStudentPaperFiles(data);
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const file of files) {
      const parts = await unzipWord(file);
      expect(parts.has('word/media/image1.png')).toBe(true);
      expect(parts.get('word/document.xml')).toContain('<w:drawing>');
    }
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    await expect(buildStudentPaperFiles(data)).rejects.toThrow();
  });

  it('embeds an issued HTML choice and rejects a replacement before building student Word files', async () => {
    const data = papers(student(11), student(12));
    const url = `/teach/homework/123/paper/31/edition/${'d'.repeat(64)}/file/a.png`;
    for (const row of data.students) {
      const { paper } = row.problems[1];
      if (!paper) throw new Error('missing fixture data');
      paper.options = [`<img alt="图" src="${url}">`, '文字'];
      paper.statementSource = 'issued';
    }
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const fetch = vi.fn(async () => new Response(image, { headers: { 'Content-Type': 'image/png' } }));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
    const files = await buildStudentPaperFiles(data);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ credentials: 'same-origin' }));
    for (const file of files) {
      const xml = await documentXml(file);
      expect(xml).toContain('<w:drawing>');
      expect(xml).toContain('B. 文字');
      expect(xml).not.toContain(url);
    }
    vi.stubGlobal('fetch', async () => new Response(null, { status: 409 }));
    await expect(buildStudentPaperFiles(data)).rejects.toThrow('原卷图片已变更或缺少版本信息');
  });

  it('keeps reserved names, collisions and path separators inside separate safe folders', async () => {
    const names = ['A', 'a', 'A', '未分组', '..', 'con.txt', '/中文\\\\路径:', '🚀'.repeat(100)];
    const groups = names.map((name, id) => ({ id: String(id), name }));
    const groupIds = groups.map(({ id }) => id);
    const data = papers(student(1, { groupIds, studentId: '../', realName: '\\甲?' }),
      student(2, { groupIds, studentId: '../', realName: '\\甲?' }), student(3));
    const files = await buildStudentPaperFiles({ ...data, groups });
    expect(files).toHaveLength(2 * names.length + 1);
    const folders = files.map(({ name }) => name.split('/')[0]);
    expect(folders).toContain('未分组（2）');
    expect(folders).toContain('_con.txt');
    expect(new Set(folders.map((dir) => dir.toUpperCase())).size).toBe(names.length + 1);
    expect(new Set(files.map(({ name }) => name.toUpperCase())).size).toBe(files.length);
    for (const { name } of files) {
      expect(name).not.toMatch(/[\\:*?"<>|]/);
      expect(name.split('/')).toHaveLength(2);
      for (const part of name.split('/')) {
        expect(part).not.toMatch(/^[. ]|[. ]$/);
        expect(Buffer.byteLength(part)).toBeLessThan(256);
      }
    }
  });

  it('keeps the full roster when a 500-student export contains group copies', async () => {
    const rows = Array.from({ length: 500 }, (_, i) => student(i + 1, {
      groupIds: i % 2 === 0 ? ['a', 'b'] : ['a'],
    }));
    const files = await buildStudentPaperFiles(papers(...rows));
    expect(new Set(files.map((file) => file.content)).size).toBe(500);
    const entries = readZip(new Uint8Array(await (await buildZipBlob(files)).arrayBuffer()));
    expect(entries.size).toBe(750);
    expect(entries.has('实验组/001-同名-499.docx')).toBe(true);
    expect(entries.has('一班/001-同名-500.docx')).toBe(true);
  });

  it('rejects incomplete data before returning a partial archive', async () => {
    await expect(buildStudentPaperFiles({ ...papers(student(1)), kind: 'grades' })).rejects.toThrow('答卷详情');
    await expect(buildStudentPaperFiles(papers(student(1), student(1)))).rejects.toThrow('UID 1 重复');
    await expect(buildStudentPaperFiles(papers(student(1, { groupIds: ['unknown'] })))).rejects.toThrow('用户组信息不完整');
    const item = program();
    await expect(buildStudentPaperFiles(papers(student(1, {
      problems: [{ ...item, paper: undefined }],
    })))).rejects.toThrow('题目 56 缺少答卷详情');
    if (!item.paper) throw new Error('missing fixture data');
    item.paper.submissions.push(item.paper.submissions[0]);
    await expect(buildStudentPaperFiles(papers(student(1, { problems: [item] })))).rejects.toThrow('重复的提交记录');
    await expect(buildStudentPaperFiles(papers(student(1), student(2, { realName: '\u0000' })))).rejects.toThrow('UID 2');
  });
});
