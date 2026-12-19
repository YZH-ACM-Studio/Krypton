// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  parseMemoryMB as hydroParseMemoryMB,
  parseTimeMS as hydroParseTimeMS,
} from '@hydrooj/utils/lib/common';
import { BootstrapProvider, type KryptonBootstrap } from '../src/lib/bootstrap';
import {
  formatHumanMemory,
  formatHumanTime,
  formatLimitRange,
  formatMemory,
  formatTime,
  parseMemoryMB,
  parseTimeMS,
  splitMemory,
  splitTime,
} from '../src/lib/judge-limits';
import { ProblemDetailPage } from '../src/pages/problem-detail';

const srcRoot = resolve(import.meta.dirname, '../src');

function readUiSource(relPath: string): string {
  return readFileSync(resolve(srcRoot, relPath), 'utf8');
}

describe('judge-limits parity with @hydrooj/utils/lib/common', () => {
  it('stays zero-yaml and keeps problem-detail and competitive-companion free of yaml/judge-config imports', () => {
    const limitsSrc = readUiSource('lib/judge-limits.ts');
    const companionSrc = readUiSource('lib/competitive-companion.ts');
    const detailSrc = readUiSource('pages/problem-detail.tsx');

    expect(limitsSrc).not.toMatch(/from\s+['"]yaml['"]/);
    expect(companionSrc).not.toMatch(/from\s+['"]\.\/judge-config['"]/);
    expect(companionSrc).not.toMatch(/from\s+['"]yaml['"]/);
    expect(detailSrc).not.toMatch(/from\s+['"]@\/lib\/judge-config['"]/);
    expect(detailSrc).not.toMatch(/from\s+['"]yaml['"]/);
    expect(detailSrc).not.toMatch(/function parseConfigTimeMS\b|function parseConfigMemoryMB\b/);
  });

  it('matches @hydrooj/utils/lib/common parseTimeMS for valid inputs and rejects invalid/negative strings', () => {
    const validCases: Array<[string | number, number]> = [
      ['1.5', 1500],
      ['1500', 1500],
      ['1s', 1000],
      ['1.5s', 1500],
      ['1500ms', 1500],
      ['0.5s', 500],
      ['500us', 0],
      ['1500us', 1],
      ['2000us', 2],
      ['0', 0],
      [0, 0],
      [1000, 1000],
      [10.5, 10.5],
      [' 1S ', 1000],
    ];
    for (const [input, expected] of validCases) {
      expect(parseTimeMS(input), String(input)).toBe(expected);
      const commonInput = typeof input === 'string' ? input.trim() : input;
      expect(hydroParseTimeMS(commonInput, true), `common:${String(input)}`).toBe(expected);
    }

    const rejectedCases: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      '2sec',
      '2seconds',
      '2 seconds',
      '3 sec',
      '-1s',
      '-100',
      '-0',
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'fast',
      '1h',
      {},
    ];
    for (const input of rejectedCases) {
      expect(parseTimeMS(input), String(input)).toBeNull();
    }
  });

  it('matches @hydrooj/utils/lib/common parseMemoryMB for valid inputs and rejects invalid/negative strings', () => {
    const validCases: Array<[string | number, number]> = [
      ['512k', 1],
      ['512kb', 1],
      ['1024k', 1],
      ['2048k', 2],
      ['256m', 256],
      ['256mb', 256],
      ['1g', 1024],
      ['2gb', 2048],
      ['0.5g', 512],
      ['128', 128],
      ['0', 0],
      [0, 0],
      [256, 256],
      [' 256M ', 256],
    ];
    for (const [input, expected] of validCases) {
      expect(parseMemoryMB(input), String(input)).toBe(expected);
      const commonInput = typeof input === 'string' ? input.trim() : input;
      expect(hydroParseMemoryMB(commonInput, true), `common:${String(input)}`).toBe(expected);
    }

    const rejectedCases: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      '-1g',
      '-256m',
      '-128',
      '-0',
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1048576b',
      '1.5',
      '256t',
      'lots',
      {},
    ];
    for (const input of rejectedCases) {
      expect(parseMemoryMB(input), String(input)).toBeNull();
    }
  });

  it('formats human limits, config strings, ranges, and picker splits consistently', () => {
    expect(formatHumanTime(1000)).toBe('1 s');
    expect(formatHumanTime(1500)).toBe('1500 ms');
    expect(formatHumanTime(0)).toBe('0 ms');
    expect(formatHumanTime(null)).toBe('—');
    expect(formatHumanTime(-1)).toBe('—');

    expect(formatHumanMemory(256)).toBe('256 MB');
    expect(formatHumanMemory(1024)).toBe('1 GB');
    expect(formatHumanMemory(0.5)).toBe('512 KB');
    expect(formatHumanMemory(null)).toBe('—');
    expect(formatHumanMemory(-1)).toBe('—');

    expect(formatLimitRange(1000, 2000, 'ms')).toBe('1000\u20132000 ms');
    expect(formatLimitRange(1000, 1000, 'ms')).toBe('1000 ms');
    expect(formatLimitRange(128, 256, 'MB')).toBe('128\u2013256 MB');

    expect(formatTime(1500)).toBe('1500ms');
    expect(formatTime(2000)).toBe('2s');
    expect(formatMemory(512)).toBe('512m');
    expect(formatMemory(1024)).toBe('1g');

    expect(splitTime('1.5')).toEqual({ value: '1.5', unit: 's' });
    expect(splitTime('1500')).toEqual({ value: '1500', unit: 'ms' });
    expect(splitTime('2000us')).toEqual({ value: '2', unit: 'ms' });
    expect(splitTime('-1s')).toEqual({ value: '', unit: 's' });
    expect(splitMemory('512k')).toEqual({ value: '512', unit: 'k' });
    expect(splitMemory('100b')).toEqual({ value: '', unit: 'm' });
  });

  it('renders unified human limits across header, LimitsSection cards, and per-language table in ProblemDetailPage', () => {
    const bootstrap: KryptonBootstrap = {
      appName: 'Krypton',
      siteName: 'Krypton OJ',
      locale: 'zh-CN',
      theme: 'light',
      generatedAt: '2026-12-19T00:00:00.000Z',
      user: {
        id: 7,
        name: 'student',
        mail: '',
        signedIn: true,
        theme: 'light',
        viewLang: 'zh-CN',
        unreadMessages: 0,
        rp: 0,
        bio: '',
        priv: 0,
        role: 'default',
        tfa: false,
        authn: false,
        pinnedDomains: [],
        canBrowseProblemBank: true,
      },
      domain: { id: 'system', name: '主域', bulletin: '', avatar: '' },
      urls: {
        home: '/',
        problems: '/p',
        contests: '/contest',
        homework: '/homework',
        training: '/problem-sets',
        ranking: '/ranking',
        discussions: '/discuss',
        domains: '/domains',
        messages: '/messages',
        login: '/login',
        register: '/register',
        logout: '/logout',
        settings: '/settings',
        security: '/security',
        files: '/files',
        records: '/records',
        domainDashboard: '/domain',
        domainPermission: '/domain/permission',
        manage: '/manage',
        status: '/status',
        problemDetail: '/p/__PID__',
        contestDetail: '/contest/__TID__',
        homeworkDetail: '/homework/__TID__',
        trainingDetail: '/problem-sets/__TID__',
        discussionDetail: '/discuss/__DID__',
        discussionNode: '/discuss/node/__NID__',
        userDetail: '/user/__UID__',
        recordDetail: '/record/__RID__',
      },
      udict: {},
      page: {
        templateName: 'problem_detail.html',
        data: {
          pdoc: {
            docId: 1001,
            pid: 'P1001',
            title: '限制一致性测试',
            content: '题目正文',
            config: {
              type: 'default',
              time: '1.5',
              memory: '512k',
              time_limit_rate: { 'py.py3': 2 },
              memory_limit_rate: { 'py.py3': 2 },
            },
          },
        },
      },
    };

    render(
      <BootstrapProvider bootstrap={bootstrap}>
        <ProblemDetailPage />
      </BootstrapProvider>,
    );

    // Header reflects common.ts semantics: "1.5" -> 1500 ms, "512k" -> 1 MB
    expect(screen.getByText('时间 1500 ms')).toBeInTheDocument();
    expect(screen.getByText('内存 1 MB')).toBeInTheDocument();

    // LimitsSection summary and per-language table share identical human formatting
    const limitsHeading = screen.getByRole('heading', { name: '限制' });
    const limitsContainer = limitsHeading.parentElement;
    if (!(limitsContainer instanceof HTMLElement)) throw new TypeError('missing limits container');
    expect(within(limitsContainer).getByText('1500 ms')).toBeInTheDocument();
    expect(within(limitsContainer).getByText('1 MB')).toBeInTheDocument();
    expect(within(limitsContainer).getByText('3 s')).toBeInTheDocument();
    expect(within(limitsContainer).getByText('2 MB')).toBeInTheDocument();
  });
});
