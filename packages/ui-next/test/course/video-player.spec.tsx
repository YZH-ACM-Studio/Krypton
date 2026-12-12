import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CourseVideoPlayer } from '../../src/pages/course/video-player';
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
  const view = render(<CourseVideoPlayer courseId="course" video={{ ...video, ...overrides }} />);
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
