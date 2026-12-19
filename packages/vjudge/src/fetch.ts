import { DOMWindow, JSDOM } from 'jsdom';
import proxy from 'superagent-proxy';
import { Logger } from '@hydrooj/utils';
import { superagent } from 'hydrooj';
import { RemoteAccount } from './interface';

proxy(superagent);

export interface FetchTimeoutOptions {
    response?: number;
    deadline?: number;
}

export const DEFAULT_FETCH_TIMEOUT: Required<FetchTimeoutOptions> = {
    response: 15000,
    deadline: 60000,
};

export const DEFAULT_POLL_MAX_ATTEMPTS = 120;
export const DEFAULT_POLL_DEADLINE_MS = 10 * 60 * 1000;
export const DEFAULT_JUDGE_WAIT_TIMEOUT_MS = 10 * 60 * 1000;

export interface PollLimits {
    maxAttempts: number;
    deadlineMs: number;
    pollIntervalMs: number;
}

interface FetchOptions {
    headers?: { [key: string]: string };
    timeout?: number | FetchTimeoutOptions;
    post?: Omit<FetchOptions, 'get' | 'post'>;
    get?: Omit<FetchOptions, 'get' | 'post'>;
}

function resolveTimeout(...candidates: Array<number | FetchTimeoutOptions | undefined>): number | Required<FetchTimeoutOptions> {
    for (const candidate of candidates) {
        if (candidate === undefined) continue;
        if (typeof candidate === 'number') {
            if (Number.isFinite(candidate) && candidate > 0) return candidate;
            continue;
        }
        if (candidate && typeof candidate === 'object') {
            const response =
                typeof candidate.response === 'number' && Number.isFinite(candidate.response) && candidate.response > 0
                    ? candidate.response
                    : DEFAULT_FETCH_TIMEOUT.response;
            const deadline =
                typeof candidate.deadline === 'number' && Number.isFinite(candidate.deadline) && candidate.deadline > 0
                    ? candidate.deadline
                    : DEFAULT_FETCH_TIMEOUT.deadline;
            return { response, deadline };
        }
    }
    return { ...DEFAULT_FETCH_TIMEOUT };
}

const defaultUA = `Hydro/${global.Hydro?.version?.hydrooj || 'unknown'} VJudge/${global.Hydro?.version?.vjudge || 'unknown'}`;

export class BasicFetcher {
    cookie: string[] = [];
    UA: string = defaultUA;

    constructor(
        public account: RemoteAccount,
        private defaultEndpoint: string,
        private formType: 'form' | 'json',
        public logger: Logger,
        public fetchOptions: FetchOptions = {},
    ) {
        if (account.cookie) this.cookie = account.cookie;
        if (account.UA) this.UA = account.UA;
    }

    get(url: string, timeout?: number | FetchTimeoutOptions) {
        this.logger.debug('get', url);
        url = new URL(url, this.endpoint).toString();
        const resolvedTimeout = resolveTimeout(
            timeout,
            this.fetchOptions.get?.timeout,
            this.fetchOptions.timeout,
            (this.account as { timeout?: number | FetchTimeoutOptions }).timeout,
        );
        let req = superagent.get(url).timeout(resolvedTimeout).set('Cookie', this.cookie).set('User-Agent', this.UA);
        if (this.fetchOptions.headers) req = req.set(this.fetchOptions.headers);
        if (this.fetchOptions.get?.headers) req = req.set(this.fetchOptions.get.headers);
        return this.account.proxy ? req.proxy(this.account.proxy) : req;
    }

    async html(url: string, timeout?: number | FetchTimeoutOptions) {
        const { text: html, headers } = await this.get(url, timeout);
        const $dom = new JSDOM(html);
        $dom.window.html = html;
        $dom.window.headers = headers;
        return $dom.window as DOMWindow & { html: string; headers: any };
    }

    post(url: string, type = this.formType, timeout?: number | FetchTimeoutOptions) {
        this.logger.debug('post', url, this.cookie);
        url = new URL(url, this.endpoint).toString();
        const resolvedTimeout = resolveTimeout(
            timeout,
            this.fetchOptions.post?.timeout,
            this.fetchOptions.timeout,
            (this.account as { timeout?: number | FetchTimeoutOptions }).timeout,
        );
        let req = superagent.post(url).timeout(resolvedTimeout).set('Cookie', this.cookie).set('User-Agent', this.UA).type(type);
        if (this.fetchOptions.headers) req = req.set(this.fetchOptions.headers);
        if (this.fetchOptions.post?.headers) req = req.set(this.fetchOptions.post.headers);
        return this.account.proxy ? req.proxy(this.account.proxy) : req;
    }

    protected getPollLimits(
        defaultIntervalMs = 3000,
        defaultMaxAttempts = DEFAULT_POLL_MAX_ATTEMPTS,
        defaultDeadlineMs = DEFAULT_POLL_DEADLINE_MS,
    ): PollLimits {
        const cfg = this.account as {
            pollIntervalMs?: number;
            maxPollAttempts?: number;
            pollDeadlineMs?: number;
        };
        const pollIntervalMs =
            typeof cfg.pollIntervalMs === 'number' && Number.isFinite(cfg.pollIntervalMs) && cfg.pollIntervalMs >= 0
                ? cfg.pollIntervalMs
                : defaultIntervalMs;
        const maxAttempts =
            typeof cfg.maxPollAttempts === 'number' && Number.isFinite(cfg.maxPollAttempts) && cfg.maxPollAttempts > 0
                ? Math.floor(cfg.maxPollAttempts)
                : defaultMaxAttempts;
        const deadlineMs =
            typeof cfg.pollDeadlineMs === 'number' && Number.isFinite(cfg.pollDeadlineMs) && cfg.pollDeadlineMs > 0
                ? cfg.pollDeadlineMs
                : defaultDeadlineMs;
        return { maxAttempts, deadlineMs, pollIntervalMs };
    }

    setCookie(cookie: string | string[], save = false) {
        if (typeof cookie === 'string') this.cookie = [cookie];
        else this.cookie = cookie;
        if (save && 'save' in this && typeof this.save === 'function') return this.save({ cookie: this.cookie });
        return null;
    }

    get endpoint() {
        return this.account.endpoint || this.defaultEndpoint;
    }

    set endpoint(endpoint: string) {
        this.defaultEndpoint = endpoint;
    }
}
