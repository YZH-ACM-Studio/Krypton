import { expect } from 'chai';
import { after, beforeEach, describe, it } from 'node:test';
import {
    CODEFORCES_USER_INFO_TIMEOUT_MS, CodeforcesNetworkError, CodeforcesUserNotFoundError, fetchCodeforcesRating, fetchCodeforcesRatingHistory,
} from '../src/cf';
import {
    applyFetch, ExternalRatingRefreshRateLimitError, MANUAL_REFRESH_MIN_INTERVAL_MS,
    refreshBoth, refreshSite, shouldAllowManualRefresh, type FetchedHistory,
} from '../src/fetch';
import {
    fetchNowcoderRating, fetchNowcoderRatingHistory, NOWCODER_RATING_INDEX_TIMEOUT_MS, NowcoderNetworkError, NowcoderUserNotFoundError,
} from '../src/nowcoder';
import {
    emptyExternalRatingSiteSnapshot as emptySite, type ExternalRatingSiteSnapshot as SiteSnapshot, type UserExternalRatingState as RatingState,
} from '../src/types';

let history: FetchedHistory;

type FetchInit = RequestInit | undefined;
type FetchStub = (url: string, init: FetchInit) => Promise<Response>;

const originalFetch = globalThis.fetch;
globalThis.fetch = async (input: Parameters<typeof fetch>[0]) => {
    throw new Error(`unexpected live network call: ${String(input)}`);
};

const NOW = new Date('2026-09-13T08:00:00.000Z');
const PREV_FETCHED_AT = new Date('2026-01-01T00:00:00.000Z');

function state(overrides: Partial<RatingState> = {}): RatingState {
    return {
        codeforces: emptySite(),
        nowcoder: emptySite(),
        ...overrides,
    };
}

function cfSite(overrides: Partial<SiteSnapshot> = {}): SiteSnapshot {
    return {
        handle: 'tourist',
        rating: 3301,
        fetchedAt: PREV_FETCHED_AT,
        lastError: null,
        publicShow: false,
        ...overrides,
    };
}

function nowcoderSite(overrides: Partial<SiteSnapshot> = {}): SiteSnapshot {
    return {
        handle: 'jiangly',
        rating: 2800,
        fetchedAt: PREV_FETCHED_AT,
        lastError: null,
        publicShow: false,
        ...overrides,
    };
}

let stub: FetchStub | null = null;
const fetchCalls: string[] = [];

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

function textResponse(body: string, status: number, url?: string): Response {
    const response = new Response(body, { status, headers: { 'content-type': 'text/html' } });
    if (url) Object.defineProperty(response, 'url', { value: url });
    return response;
}

async function hangUntilAbort(_url: string, init: FetchInit): Promise<Response> {
    const signal = init?.signal;
    if (signal == null) {
        expect.fail('hangUntilAbort requires AbortSignal');
    }
    await new Promise<never>((_resolve, reject) => {
        const fail = () => {
            const error = new Error('The operation was aborted.');
            error.name = 'AbortError';
            reject(error);
        };
        if (signal.aborted) {
            fail();
            return;
        }
        signal.addEventListener('abort', fail, { once: true });
    });
    throw new Error('unreachable: hangUntilAbort resolved');
}

function isCfUserInfoUrl(url: string): boolean {
    return url.includes('codeforces.com/api/user.info');
}

function isCfUserRatingUrl(url: string): boolean {
    return url.includes('codeforces.com/api/user.rating');
}

function isNowcoderRatingIndexUrl(url: string): boolean {
    return url.includes('acm/contest/rating-index') && url.includes('searchUserName=');
}

function isNowcoderRatingHistoryUrl(url: string): boolean {
    return /rating[-_]?history/i.test(url);
}

function emptyCfHistory(): unknown {
    return { status: 'OK', result: [] };
}

function stubCfOk(user: Record<string, unknown>, historyBody: unknown = emptyCfHistory()): void {
    stub = async (url) => {
        if (isCfUserInfoUrl(url)) return jsonResponse({ status: 'OK', result: [user] });
        if (isCfUserRatingUrl(url)) return jsonResponse(historyBody);
        throw new Error(`unexpected live network call: ${url}`);
    };
}

function stubCfNotFound(): void {
    stub = async (url) => {
        if (isCfUserInfoUrl(url)) {
            return jsonResponse({
                status: 'FAILED',
                comment: 'handles: User with handle nobody not found',
            });
        }
        throw new Error(`unexpected live network call: ${url}`);
    };
}

function stubCfEmptyResult(): void {
    stub = async (url) => {
        if (isCfUserInfoUrl(url)) return jsonResponse({ status: 'OK', result: [] });
        throw new Error(`unexpected live network call: ${url}`);
    };
}

function stubCfOkHistoryFail(user: Record<string, unknown>): void {
    stub = async (url) => {
        if (isCfUserInfoUrl(url)) return jsonResponse({ status: 'OK', result: [user] });
        if (isCfUserRatingUrl(url)) throw new TypeError('history fetch failed');
        throw new Error(`unexpected live network call: ${url}`);
    };
}

function stubTimeout(): void {
    stub = hangUntilAbort;
}

function stubNowcoderNotFound(): void {
    stub = async (url) => {
        if (!isNowcoderRatingIndexUrl(url)) {
            throw new Error(`unexpected nowcoder url: ${url}`);
        }
        return textResponse('not found', 404, url);
    };
}

function expectNowcoderRatingIndexCall(url: string): void {
    expect(url).to.include('acm/contest/rating-index');
    expect(url).to.include('searchUserName=');
}

function expectNoHistory(): void {
    expect(history).to.deep.equal({});
}

beforeEach(() => {
    stub = null;
    fetchCalls.length = 0;
    history = {};
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        fetchCalls.push(url);
        if (!stub) throw new Error(`unexpected live network call: ${url}`);
        return stub(url, init);
    }) as typeof fetch;
});

after(() => {
    globalThis.fetch = originalFetch;
});

async function expectNamed(run: () => Promise<unknown>, name: string): Promise<Error> {
    try {
        await run();
    } catch (error) {
        expect((error as Error).name).to.equal(name);
        return error as Error;
    }
    expect.fail(`expected ${name}`);
}

describe('krypton-external-rating applyFetch G8', { concurrency: false }, () => {
    it('keeps the old rating and fetchedAt when the same handle fails, and sets lastError', async () => {
        stubCfNotFound();
        const previous = state({
            codeforces: cfSite({ publicShow: true }),
            nowcoder: nowcoderSite(),
        });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW, history);

        expect(next.codeforces.handle).to.equal('tourist');
        expect(next.codeforces.rating).to.equal(3301);
        expect(next.codeforces.fetchedAt).to.equal(PREV_FETCHED_AT);
        expect(next.codeforces.lastError).to.equal('not_found');
        expect(next.codeforces.publicShow).to.equal(true);
        expect(next.nowcoder).to.deep.equal(previous.nowcoder);
        expect(fetchCalls).to.have.lengthOf(1);
        expect(fetchCalls[0]).to.include('codeforces.com/api/user.info');
        expect(fetchCalls[0]).to.include('handles=tourist');
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(false);
        expectNoHistory();
    });

    it('clears the old rating on handle change; a failed fetch leaves rating null', async () => {
        stubCfNotFound();
        const previous = state({
            codeforces: cfSite({ publicShow: true }),
            nowcoder: nowcoderSite(),
        });

        const next = await applyFetch(previous, 'codeforces', 'Petr', NOW, history);

        expect(next.codeforces.handle).to.equal('Petr');
        expect(next.codeforces.rating).to.equal(null);
        expect(next.codeforces.fetchedAt).to.equal(null);
        expect(next.codeforces.lastError).to.equal('not_found');
        expect(next.codeforces.publicShow).to.equal(true);
        expect(next.nowcoder).to.deep.equal(previous.nowcoder);
        expect(next.codeforces.rating).to.not.equal(3301);
        expect(fetchCalls).to.have.lengthOf(1);
        expect(fetchCalls[0]).to.include('handles=Petr');
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(false);
        expectNoHistory();
    });

    it('clears the site snapshot when the handle is emptied, without fetching', async () => {
        const previous = state({
            codeforces: cfSite({ publicShow: true, lastError: 'timeout' }),
            nowcoder: nowcoderSite(),
        });

        const next = await applyFetch(previous, 'codeforces', '', NOW, history);
        const whitespace = await applyFetch(previous, 'codeforces', '   ', NOW, history);

        expect(next.codeforces).to.deep.equal(emptySite());
        expect(whitespace.codeforces).to.deep.equal(emptySite());
        expect(next.nowcoder).to.deep.equal(previous.nowcoder);
        expect(fetchCalls).to.deep.equal([]);
        expectNoHistory();
    });

    it('treats unrated Codeforces (rating undefined) as success with null rating, not an error', async () => {
        stubCfOk({ handle: 'newbie' });
        const previous = state({
            codeforces: cfSite({ handle: 'newbie', rating: 800, lastError: 'network_error' }),
        });

        const next = await applyFetch(previous, 'codeforces', 'newbie', NOW);
        const fetched = await fetchCodeforcesRating('newbie');

        expect(fetched.rating).to.equal(null);
        expect(next.codeforces.handle).to.equal('newbie');
        expect(next.codeforces.rating).to.equal(null);
        expect(next.codeforces.fetchedAt).to.equal(NOW);
        expect(next.codeforces.lastError).to.equal(null);
        expect(next.codeforces.publicShow).to.equal(false);
    });

    it('keeps a Nowcoder rating on same-handle failure and clears it on handle change', async () => {
        stubNowcoderNotFound();
        const previous = state({
            codeforces: cfSite(),
            nowcoder: nowcoderSite({ publicShow: true }),
        });

        const same = await applyFetch(previous, 'nowcoder', 'jiangly', NOW, history);
        expect(same.nowcoder.rating).to.equal(2800);
        expect(same.nowcoder.fetchedAt).to.equal(PREV_FETCHED_AT);
        expect(same.nowcoder.lastError).to.equal('not_found');
        expect(same.nowcoder.publicShow).to.equal(true);
        expect(same.codeforces).to.deep.equal(previous.codeforces);
        expect(fetchCalls).to.have.lengthOf(1);
        expectNowcoderRatingIndexCall(fetchCalls[0]);
        expect(fetchCalls.some((url) => isNowcoderRatingHistoryUrl(url))).to.equal(false);
        expectNoHistory();

        const changed = await applyFetch(previous, 'nowcoder', 'jianglyly', NOW, history);
        expect(changed.nowcoder.handle).to.equal('jianglyly');
        expect(changed.nowcoder.rating).to.equal(null);
        expect(changed.nowcoder.fetchedAt).to.equal(null);
        expect(changed.nowcoder.lastError).to.equal('not_found');
        expect(changed.nowcoder.publicShow).to.equal(true);
        expect(fetchCalls).to.have.lengthOf(2);
        expectNowcoderRatingIndexCall(fetchCalls[1]);
        expect(fetchCalls.some((url) => isNowcoderRatingHistoryUrl(url))).to.equal(false);
        expectNoHistory();
    });
});

describe('krypton-external-rating history collection after fetch', { concurrency: false }, () => {
    it('skips history when only the snapshot was requested', async () => {
        stubCfOk({ handle: 'tourist', rating: 3302 });
        const previous = state({ codeforces: cfSite() });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW);

        expect(next.codeforces.rating).to.equal(3302);
        expect(next.codeforces.lastError).to.equal(null);
        expect(fetchCalls).to.have.lengthOf(1);
        expect(fetchCalls[0]).to.include('codeforces.com/api/user.info');
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(false);
        expectNoHistory();
    });

    it('collects CF contest history after a successful current-rating fetch', async () => {
        stubCfOk({ handle: 'tourist', rating: 3302 });
        const previous = state({ codeforces: cfSite() });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW, history);

        expect(next.codeforces.rating).to.equal(3302);
        expect(next.codeforces.lastError).to.equal(null);
        expect(next.codeforces.fetchedAt).to.equal(NOW);
        expect(fetchCalls).to.have.lengthOf(2);
        expect(fetchCalls.some((url) => isCfUserInfoUrl(url))).to.equal(true);
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(true);
        expect(history).to.deep.equal({});
    });

    it('skips history when snapshot success throws after a rating fetch', async () => {
        stubCfOk({ handle: 'tourist', rating: 100000 });
        const previous = state({ codeforces: cfSite() });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW, history);

        expect(next.codeforces.handle).to.equal('tourist');
        expect(next.codeforces.rating).to.equal(3301);
        expect(next.codeforces.fetchedAt).to.equal(PREV_FETCHED_AT);
        expect(next.codeforces.lastError).to.equal('network_error');
        expect(fetchCalls).to.have.lengthOf(1);
        expect(fetchCalls[0]).to.include('codeforces.com/api/user.info');
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(false);
        expectNoHistory();
    });

    it('keeps the snapshot and lastError when history fetch fails after a successful rating', async () => {
        stubCfOkHistoryFail({ handle: 'tourist', rating: 3302 });
        const previous = state({ codeforces: cfSite() });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW, history);

        expect(next.codeforces.handle).to.equal('tourist');
        expect(next.codeforces.rating).to.equal(3302);
        expect(next.codeforces.fetchedAt).to.equal(NOW);
        expect(next.codeforces.lastError).to.equal(null);
        expect(fetchCalls.some((url) => isCfUserInfoUrl(url))).to.equal(true);
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(true);
        expectNoHistory();
    });

    it('skips empty history for unrated CF when contest history is empty', async () => {
        stubCfOk({ handle: 'newbie' }, emptyCfHistory());
        const previous = state({
            codeforces: cfSite({ handle: 'newbie', rating: 800, lastError: 'network_error' }),
        });

        const next = await applyFetch(previous, 'codeforces', 'newbie', NOW, history);

        expect(next.codeforces.rating).to.equal(null);
        expect(next.codeforces.lastError).to.equal(null);
        expect(next.codeforces.fetchedAt).to.equal(NOW);
        expect(fetchCalls.some((url) => isCfUserRatingUrl(url))).to.equal(true);
        expectNoHistory();
    });

    it('returns mapped CF contest points after a successful rating+history fetch', async () => {
        stubCfOk({ handle: 'tourist', rating: 3301 }, {
            status: 'OK',
            result: [{
                contestId: 566,
                contestName: 'VK Cup 2015',
                handle: 'tourist',
                rank: 1,
                ratingUpdateTimeSeconds: 1435680000,
                oldRating: 3200,
                newRating: 3301,
            }],
        });
        const previous = state({ codeforces: cfSite() });

        const next = await applyFetch(previous, 'codeforces', 'tourist', NOW, history);

        expect(next.codeforces.rating).to.equal(3301);
        expect(next.codeforces.lastError).to.equal(null);
        expect(history.codeforces).to.deep.equal([{
            handle: 'tourist',
            contestId: '566',
            contestName: 'VK Cup 2015',
            ratedAt: new Date(1435680000 * 1000),
            rating: 3301,
            oldRating: 3200,
            rank: 1,
        }]);
    });
});

describe('krypton-external-rating fetch named errors', { concurrency: false }, () => {
    it('throws CodeforcesUserNotFoundError / NowcoderUserNotFoundError when the user is missing', async () => {
        stubCfEmptyResult();
        const cfError = await expectNamed(() => fetchCodeforcesRating('nobody'), 'CodeforcesUserNotFoundError');
        expect(cfError).to.be.instanceOf(CodeforcesUserNotFoundError);

        stubNowcoderNotFound();
        const ncError = await expectNamed(() => fetchNowcoderRating('nobody'), 'NowcoderUserNotFoundError');
        expect(ncError).to.be.instanceOf(NowcoderUserNotFoundError);
        expectNowcoderRatingIndexCall(fetchCalls[fetchCalls.length - 1]);
    });

    it('throws CodeforcesNetworkError / NowcoderNetworkError on timeout', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        stubTimeout();
        const cfPending = expectNamed(() => fetchCodeforcesRating('tourist'), 'CodeforcesNetworkError');
        t.mock.timers.tick(CODEFORCES_USER_INFO_TIMEOUT_MS);
        const cfError = await cfPending;
        expect(cfError).to.be.instanceOf(CodeforcesNetworkError);
        expect(cfError.message).to.match(/timed out/i);

        stubTimeout();
        const ncPending = expectNamed(() => fetchNowcoderRating('jiangly'), 'NowcoderNetworkError');
        t.mock.timers.tick(NOWCODER_RATING_INDEX_TIMEOUT_MS);
        const ncError = await ncPending;
        expect(ncError).to.be.instanceOf(NowcoderNetworkError);
        expect(ncError.message).to.match(/timed out/i);
        expectNowcoderRatingIndexCall(fetchCalls[fetchCalls.length - 1]);
    });

    it('records timeout and not_found as lastError codes through applyFetch', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        stubTimeout();
        const timedOutPending = applyFetch(state({ codeforces: cfSite() }), 'codeforces', 'tourist', NOW);
        t.mock.timers.tick(CODEFORCES_USER_INFO_TIMEOUT_MS);
        const timedOut = await timedOutPending;
        expect(timedOut.codeforces.rating).to.equal(3301);
        expect(timedOut.codeforces.fetchedAt).to.equal(PREV_FETCHED_AT);
        expect(timedOut.codeforces.lastError).to.equal('timeout');

        stubCfNotFound();
        const missing = await applyFetch(state({ codeforces: cfSite() }), 'codeforces', 'tourist', NOW);
        expect(missing.codeforces.rating).to.equal(3301);
        expect(missing.codeforces.lastError).to.equal('not_found');
    });

    it('enforces timeout across body reads when upstream stalls after HTTP 200 headers (#39:T08-3-06)', { timeout: 1000 }, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const stalledResponse = (url: string) => {
            const response = new Response(new ReadableStream({ start() {} }), { status: 200 });
            Object.defineProperty(response, 'url', { value: url });
            return response;
        };

        stub = async (url) => stalledResponse(url);
        const cfInfoPending = expectNamed(() => fetchCodeforcesRating('tourist'), 'CodeforcesNetworkError');
        await Promise.resolve();
        await Promise.resolve();
        t.mock.timers.tick(CODEFORCES_USER_INFO_TIMEOUT_MS);
        const cfInfoErr = await cfInfoPending;
        expect(cfInfoErr).to.be.instanceOf(CodeforcesNetworkError);
        expect(cfInfoErr.message).to.match(/timed out/i);

        stub = async (url) => stalledResponse(url);
        const cfHistPending = expectNamed(() => fetchCodeforcesRatingHistory('tourist'), 'CodeforcesNetworkError');
        await Promise.resolve();
        await Promise.resolve();
        t.mock.timers.tick(CODEFORCES_USER_INFO_TIMEOUT_MS);
        const cfHistErr = await cfHistPending;
        expect(cfHistErr).to.be.instanceOf(CodeforcesNetworkError);
        expect(cfHistErr.message).to.match(/timed out/i);

        stub = async (url) => stalledResponse(url);
        const ncRatingPending = expectNamed(() => fetchNowcoderRating('jiangly'), 'NowcoderNetworkError');
        await Promise.resolve();
        await Promise.resolve();
        t.mock.timers.tick(NOWCODER_RATING_INDEX_TIMEOUT_MS);
        const ncRatingErr = await ncRatingPending;
        expect(ncRatingErr).to.be.instanceOf(NowcoderNetworkError);
        expect(ncRatingErr.message).to.match(/timed out/i);

        stub = async (url) => stalledResponse(url);
        const ncHistPending = expectNamed(() => fetchNowcoderRatingHistory('12345'), 'NowcoderNetworkError');
        await Promise.resolve();
        await Promise.resolve();
        t.mock.timers.tick(NOWCODER_RATING_INDEX_TIMEOUT_MS);
        const ncHistErr = await ncHistPending;
        expect(ncHistErr).to.be.instanceOf(NowcoderNetworkError);
        expect(ncHistErr.message).to.match(/timed out/i);
    });
});

describe('krypton-external-rating manual refresh rate limit', { concurrency: false }, () => {
    it('rejects a rapid refresh without hitting the network', async () => {
        const previous = state({ codeforces: cfSite() });
        const lastAttemptAt = new Date(NOW.getTime() - 1_000);

        expect(shouldAllowManualRefresh(lastAttemptAt, NOW)).to.equal(false);

        const siteError = await expectNamed(
            () => refreshSite(previous, 'codeforces', NOW, lastAttemptAt),
            'ExternalRatingRefreshRateLimitError',
        );
        expect(siteError).to.be.instanceOf(ExternalRatingRefreshRateLimitError);

        const bothError = await expectNamed(
            () => refreshBoth(previous, NOW, lastAttemptAt),
            'ExternalRatingRefreshRateLimitError',
        );
        expect(bothError).to.be.instanceOf(ExternalRatingRefreshRateLimitError);
        expect(fetchCalls).to.deep.equal([]);
    });

    it('allows a refresh after the cooldown and on a first attempt', async () => {
        stubCfOk({ handle: 'tourist', rating: 3302 });
        const previous = state({ codeforces: cfSite() });
        const cooled = new Date(NOW.getTime() - MANUAL_REFRESH_MIN_INTERVAL_MS);

        expect(shouldAllowManualRefresh(null, NOW)).to.equal(true);
        expect(shouldAllowManualRefresh(cooled, NOW)).to.equal(true);

        const next = await refreshSite(previous, 'codeforces', NOW, cooled);
        expect(next.codeforces.rating).to.equal(3302);
        expect(next.codeforces.lastError).to.equal(null);
        expect(next.codeforces.fetchedAt).to.equal(NOW);
        expect(fetchCalls).to.have.lengthOf(1);
    });
});
