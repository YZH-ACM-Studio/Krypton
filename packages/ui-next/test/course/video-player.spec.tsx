import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BootstrapProvider, type KryptonBootstrap } from '../../src/lib/bootstrap';
import { CourseDetailPage } from '../../src/pages/course/detail';
import { CourseVideoPlayer, type CourseVideoProgress } from '../../src/pages/course/video-player';
import type { CourseStudentVideo } from '../../src/pages/course/types';

const video: CourseStudentVideo = {
  id: 'cv_sample',
  title: '课程视频',
  durationMs: 100_000,
  contentRevision: 2,
  playUrl: '/play',
  lastPosition: 0,
  coverageRatio: 0,
  completed: false,
  completedAt: null,
};

function mount(overrides: Partial<CourseStudentVideo> = {}) {
  const requests: URLSearchParams[] = [];
  const respond = vi.fn(async (position: number) => Response.json({
    lastPosition: position,
    coverageRatio: position / 100,
    completed: false,
  }));
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (!(init.body instanceof URLSearchParams)) throw new TypeError('Expected video progress');
    requests.push(init.body);
    return respond(Number(init.body.get('position')));
  });
  function Player() {
    const [progress, setProgress] = useState<CourseVideoProgress>({ ...video, ...overrides });
    return <CourseVideoPlayer courseId="course" video={{ ...video, ...overrides, ...progress }} onProgress={setProgress} />;
  }
  const view = render(<Player />);
  const player = view.container.querySelector('video')!;
  const tick = async (position: number) => {
    player.currentTime = position;
    fireEvent.timeUpdate(player);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  };
  return { ...view, player, tick, requests, respond, ranges: () => requests.map((body) => body.get('covered')) };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountReader(chapterDurationMs = video.durationMs) {
  const unit = { pids: [], completedPids: [], content: '', progress: 0, doneCount: 0 };
  const section = { ...unit, _id: 2, title: '练习小节', videos: [{ ...video, id: 'cv_section', durationMs: 18_000 }], totalCount: 1 };
  const chapterVideo = { ...video, durationMs: chapterDurationMs };
  const chapters = [
    { ...unit, _id: 1, title: '第一章', videos: [chapterVideo], sections: [section], totalCount: 2, loosePids: [], tids: [] },
    { ...unit, _id: 2, title: '第二章', videos: [], sections: [], totalCount: 0, loosePids: [], tids: [] },
  ];
  const bootstrap: KryptonBootstrap = {
    appName: 'Krypton', siteName: 'Krypton', locale: 'zh_CN', theme: 'light', generatedAt: '2026-12-06T00:00:00Z',
    user: { id: 7, name: 'student', signedIn: true } as KryptonBootstrap['user'],
    domain: { id: 'classA', name: '班级', bulletin: '', avatar: '' }, urls: {} as KryptonBootstrap['urls'], udict: {},
    page: { templateName: 'course_detail.html', data: {
      tdoc: { docId: 'course', title: '数学', courseExam: { contestId: 'exam', gate: 'all' } },
      courseExamContest: { docId: 'exam', title: '结业', formalRoundEntry: { canEnter: true, windowClosed: false, closesAt: null, nextStartUntil: null } },
      chapters, canManage: false, view: 'overview', files: [],
    } },
  };
  window.history.replaceState(null, '', '/d/classA/course/course');
  const send = vi.fn<() => Promise<Response>>();
  vi.stubGlobal('fetch', send);
  const view = render(<BootstrapProvider bootstrap={bootstrap}><CourseDetailPage /></BootstrapProvider>);
  const outline = within(screen.getByRole('navigation', { name: '章节目录' }));
  const player = () => view.container.querySelector('video')!;
  const end = async (position: number) => {
    player().currentTime = position;
    await act(async () => { fireEvent.ended(player()); });
  };
  return { send, outline, player, end };
}

describe('course reader progress', () => {
  it('updates both chapter counters and exam eligibility only after the last confirmed video', async () => {
    const { send, outline, end, player } = mountReader(12_000);
    const ack = Promise.withResolvers<Response>();
    send.mockResolvedValueOnce(Response.json({ lastPosition: 12, completed: true, coverageRatio: 1 }))
      .mockReturnValueOnce(ack.promise)
      .mockResolvedValueOnce(Response.json({ lastPosition: 18, completed: true, coverageRatio: 1 }));
    expect(screen.getByText('还需看完 2 个视频')).toBeInTheDocument();
    await end(12);
    expect(screen.getByText('还需看完 1 个视频')).toBeInTheDocument();
    expect(outline.getByRole('button', { name: /第一章/ })).toHaveTextContent('1/2');
    expect(send).toHaveBeenCalledWith('/d/classA/course/course/video/cv_sample/progress', expect.anything());
    fireEvent.click(outline.getByRole('button', { name: /练习小节/ }));
    await end(16);
    expect(screen.queryByRole('link', { name: '进入考试' })).not.toBeInTheDocument();
    await act(async () => ack.resolve(Response.json({ lastPosition: 16, completed: true, coverageRatio: 16 / 18 })));
    expect(screen.getByRole('link', { name: '进入考试' })).toHaveAttribute('href', '/d/classA/exam-mode/exam');
    expect(outline.getByRole('button', { name: /练习小节/ })).toHaveTextContent('1/1');
    await end(18);
    expect(outline.getByRole('button', { name: /第一章/ })).toHaveTextContent('2/2');
    fireEvent.click(outline.getByRole('button', { name: /第一章/ }));
    expect(player().currentTime).toBe(12);
  });

  it('keeps the exam unlocked when an earlier player reports partial coverage after completion', async () => {
    const { send, outline, end } = mountReader(12_000);
    const earlier = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(earlier.promise)
      .mockResolvedValueOnce(Response.json({ lastPosition: 18, completed: true, coverageRatio: 1 }))
      .mockResolvedValueOnce(Response.json({ lastPosition: 12, completed: true, coverageRatio: 1 }));
    await end(5);
    fireEvent.click(outline.getByRole('button', { name: /练习小节/ }));
    await end(18);
    fireEvent.click(outline.getByRole('button', { name: /第一章/ }));
    await end(12);
    expect(screen.getByRole('link', { name: '进入考试' })).toBeInTheDocument();
    await act(async () => earlier.resolve(Response.json({ lastPosition: 5, completed: false, coverageRatio: 5 / 12 })));
    expect(screen.getByRole('link', { name: '进入考试' })).toBeInTheDocument();
    expect(outline.getByRole('button', { name: /第一章/ })).toHaveTextContent('2/2');
  });

  it('retains a pending acknowledgment across chapters without accepting failed saves or seeking a playing video', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { send, outline, end, player } = mountReader();
    const ack = Promise.withResolvers<Response>();
    send.mockRejectedValueOnce(new Error('offline')).mockReturnValueOnce(ack.promise)
      .mockResolvedValueOnce(Response.json({ lastPosition: 16, completed: false, coverageRatio: 0.16 }));
    await end(5);
    expect(screen.getByText('还需看完 2 个视频')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('观看进度保存失败');
    await end(10);
    fireEvent.click(outline.getByRole('button', { name: /第二章/ }));
    await act(async () => ack.resolve(Response.json({ lastPosition: 10, completed: false, coverageRatio: 0.1 })));
    fireEvent.click(outline.getByRole('button', { name: /第一章/ }));
    expect(player().currentTime).toBe(10);
    player().currentTime = 16;
    await act(async () => {
      fireEvent.ended(player());
      player().currentTime = 18;
    });
    expect(player().currentTime).toBe(18);
    expect(screen.getByText(/已覆盖 16%/)).toBeInTheDocument();
  });
});

describe('course video progress', () => {
  it('retries from the previous acknowledgment after transport failure or a missing response body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tick, respond, ranges } = mount();
    respond.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(new Response(''));
    await tick(5);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await tick(10);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    await tick(15);
    await tick(20);
    expect(ranges()).toEqual(['[0,5]', '[0,10]', '[0,15]', '[15,20]']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('serializes slow requests and drains the final partial interval after a pending request', async () => {
    const { player, tick, respond, ranges } = mount({ durationMs: 12_000 });
    const ack = Promise.withResolvers<Response>();
    respond.mockReturnValueOnce(ack.promise).mockResolvedValueOnce(Response.json({ lastPosition: 12, coverageRatio: 1, completed: true }));
    await tick(5);
    await tick(10);
    player.currentTime = 12;
    fireEvent.ended(player);
    expect(ranges()).toEqual(['[0,5]']);
    await act(async () => ack.resolve(Response.json({ lastPosition: 5, coverageRatio: 5 / 12, completed: false })));
    expect(ranges()).toEqual(['[0,5]', '[5,12]']);
    expect(screen.getByText(/已看完/)).toBeInTheDocument();
  });

  it('records a four-second clip before the first timer fires', async () => {
    const { player, ranges } = mount({ durationMs: 4000 });
    player.currentTime = 4;
    await act(async () => { fireEvent.ended(player); });
    expect(ranges()).toEqual(['[0,4]']);
  });

  it('splits a backlog into contiguous capped intervals including their individual positions', async () => {
    const { player, ranges, requests } = mount();
    player.currentTime = 45;
    await act(async () => { fireEvent.ended(player); });
    expect(ranges()).toEqual(['[0,20]', '[20,40]', '[40,45]']);
    expect(requests.map((body) => body.get('position'))).toEqual(['20', '40', '45']);
  });

  it('rewinds to the server position on rejected coverage, even if HTTP succeeded', async () => {
    const { tick, player, respond, ranges } = mount({ lastPosition: 8 });
    respond.mockResolvedValueOnce(Response.json({ lastPosition: 3, coverageRatio: 0.03, completed: false }));
    await tick(13);
    expect(player.pause).toHaveBeenCalled();
    expect(player.currentTime).toBe(3);
    expect(screen.getByRole('alert')).toHaveTextContent('3');
    await tick(8);
    expect(ranges()).toEqual(['[8,13]', '[3,8]']);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retains the last confirmed point on an incomplete 200 response', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { tick, respond, ranges } = mount({ lastPosition: 5 });
    respond.mockResolvedValueOnce(Response.json({ coverageRatio: 1, completed: true }));
    await tick(10);
    expect(screen.getByRole('alert')).toHaveTextContent('进度');
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ videoId: video.id, covered: [5, 10] }));
    expect(screen.queryByText(/已看完/)).not.toBeInTheDocument();
    await tick(15);
    expect(ranges()).toEqual(['[5,10]', '[5,15]']);
  });

  it('allows replay without moving the confirmed endpoint forward on a blocked seek', async () => {
    const { tick, player, requests, ranges, respond } = mount({ lastPosition: 10 });
    respond.mockResolvedValueOnce(Response.json({ lastPosition: 10, coverageRatio: 0.1, completed: false }));
    player.currentTime = 2;
    fireEvent.seeking(player);
    await tick(7);
    expect(ranges()).toEqual(['[2,7]']);
    player.currentTime = 80;
    await act(async () => { fireEvent.seeking(player); });
    expect(player.currentTime).toBe(10);
    expect(requests[1].get('seekForwardAttempts')).toBe('1');
    expect(requests[1].get('covered')).toBeNull();
    expect(requests[1].get('position')).toBe('10');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('pauses on hide and sends no hidden playback', async () => {
    const { player, tick, requests } = mount();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await tick(5);
    fireEvent.ended(player);
    expect(player.pause).toHaveBeenCalled();
    expect(requests).toHaveLength(0);
  });

  it.each([0, 20])('rejects media-key playback while hidden and restores the last visible frame (resume=%i)', async (lastPosition) => {
    const { player, tick, ranges } = mount({ lastPosition });
    if (lastPosition) {
      player.currentTime = 0;
      fireEvent.seeking(player);
    }
    await tick(5);
    player.currentTime = 6;
    fireEvent.timeUpdate(player);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    expect(player.pause).toHaveBeenCalledTimes(1);
    fireEvent.play(player);
    expect(player.pause).toHaveBeenCalledTimes(2);
    await tick(23);
    fireEvent.ended(player);
    visibility.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    expect(player.currentTime).toBe(6);
    await tick(11);
    expect(ranges()).toEqual(['[0,5]', '[5,11]']);
  });

  it('finishes the last visible interval after the pending response arrived in a hidden tab', async () => {
    const { player, tick, respond, ranges } = mount({ durationMs: 8200 });
    const ack = Promise.withResolvers<Response>();
    respond.mockReturnValueOnce(ack.promise);
    await tick(5);
    player.currentTime = 8.2;
    fireEvent.ended(player);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => ack.resolve(Response.json({ lastPosition: 5, coverageRatio: 5 / 8.2, completed: false })));
    expect(ranges()).toEqual(['[0,5]']);
    visibility.mockReturnValue('visible');
    await act(async () => { fireEvent(document, new Event('visibilitychange')); });
    expect(ranges()).toEqual(['[0,5]', '[5,8.2]']);
  });
});
