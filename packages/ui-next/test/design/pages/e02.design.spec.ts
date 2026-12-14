// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  expectExplicitButtonVariants,
  expectGateClean,
  findOpenTags,
  readSource,
} from '../helpers.ts';

const INDEX = 'src/pages/exam-mode/index.tsx';
const CONTEST = 'src/pages/exam-mode/contest.tsx';
const WORKSPACE = 'src/pages/exam-mode/workspace.tsx';
const NOTICE = 'src/pages/client-required-notice.tsx';

const LANE_FILES = [INDEX, CONTEST, WORKSPACE, NOTICE] as const;
const SHELL_FILES = [INDEX, CONTEST, WORKSPACE] as const;
const CARD_PARTS = ['Card', 'CardContent', 'CardHeader', 'CardTitle'] as const;

function functionBody(source: string, name: string): string {
  const match = new RegExp(`(?:export )?function ${name}\\b`).exec(source);
  if (match?.index === undefined) return '';
  const rest = source.slice(match.index);
  const next = rest.slice(match[0].length).search(/\n(?:export )?function /);
  return next < 0 ? rest : rest.slice(0, match[0].length + next);
}

function importsName(source: string, name: string, moduleId: string): boolean {
  const pattern = /import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(pattern)) {
    if (match[2] === moduleId && new RegExp(`\\b${name}\\b`).test(match[1] ?? '')) return true;
  }
  return false;
}

function expectUsesPanel(source: string, name: string): void {
  expect(importsName(source, 'Panel', '@/components/ui/panel'), name).toBe(true);
  const body = functionBody(source, name);
  if (body.length > 0) {
    expect(findOpenTags(body, 'Panel').length, name).toBeGreaterThan(0);
    for (const tag of CARD_PARTS) {
      expect(findOpenTags(body, tag).length, `${name} ${tag}`).toBe(0);
    }
    return;
  }
  expect(source, name).not.toMatch(new RegExp(`<${name}\\b`));
  expect(findOpenTags(source, 'Panel').length, name).toBeGreaterThan(0);
}

describe('e02 exam-mode pages and client-required notice', () => {
  it('门禁零违规', () => {
    expectGateClean([...LANE_FILES]);
  });

  it('按钮显式写 variant', () => {
    expectExplicitButtonVariants([...LANE_FILES]);
  });

  it('考试壳内页面的 h1 改为 h2 text-lg font-semibold', () => {
    for (const file of SHELL_FILES) {
      expect(readSource(file), file).not.toMatch(/<h1(?=[\s>/])/);
    }
    expect(readSource(INDEX)).toMatch(/<h2\s+className="text-lg font-semibold"\s*>\s*考试入口\s*<\/h2>/);
    expect(readSource(CONTEST)).toMatch(/<h2\s+className="text-lg font-semibold"\s*>\s*公告与答疑\s*<\/h2>/);
    expect(readSource(WORKSPACE)).toMatch(/<h2\s+className="text-lg font-semibold"\s*>\s*\{tdoc\.title\}\s*<\/h2>/);
  });

  it('考试卡片改为 Panel', () => {
    expectUsesPanel(readSource(INDEX), 'ExamCard');
  });

  it('答疑卡片改为 Panel', () => {
    expectUsesPanel(readSource(CONTEST), 'ClarificationCard');
  });

  it('客户端提示内容用 EmptyState，图标是 MonitorSmartphone', () => {
    const src = readSource(NOTICE);
    expect(importsName(src, 'EmptyState', '@/components/ui/empty-state')).toBe(true);
    expect(importsName(src, 'MonitorSmartphone', 'lucide-react')).toBe(true);
    const tags = findOpenTags(src, 'EmptyState');
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.some((tag) => /icon=\{\s*<MonitorSmartphone\b/.test(tag.text))).toBe(true);
    expect(src).toContain('该时间段禁止普通网页登录');
    expect(src).toContain('你目前处于一场客户端强制比赛的管控时段，普通浏览器访问已被暂时关闭。');
    expect(src).toContain('请通过指定的 Qt 客户端进入比赛。');
    expect(src).toContain('触发的比赛');
    expect(src).toContain('预计解除时间');
    expect(src).toContain('如何进入');
    expect(src).toContain('打开监考用的 Qt 客户端');
    expect(src).toContain('输入学号 / 姓名，等待审批');
    expect(src).toContain('审批通过后客户端会自动打开比赛工作台');
    expect(src).toContain('退出登录');
    expect(src).toContain('通过考场客户端登录或联系现场监考员');
    expect(src).not.toContain('href="/userbind"');
  });
});
