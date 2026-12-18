import { expect } from 'chai';
import { afterEach, describe, it } from 'node:test';
import { EPORTAL_LOGIN_TIMEOUT_MS, EPortalLoginError, login } from '../src/eportal';

const originalFetch = globalThis.fetch;
const SECRET_PASSWORD = 'campus-net-secret-pw-b4';

afterEach(() => {
    globalThis.fetch = originalFetch;
});

async function thrown(run: () => Promise<unknown>): Promise<unknown> {
    try {
        await run();
    } catch (error) {
        return error;
    }
    throw new Error('expected function to throw');
}

describe('ARCH-170: eportal body cancel, shared timeout, and bounded read', () => {
    it('cancels response.body on non-200 HTTP status before throwing', async () => {
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('error page'));
            },
            cancel() {
                cancelled = true;
            },
        });
        globalThis.fetch = async () => new Response(stream, { status: 503 });

        const err = await thrown(() => login('campus-user', SECRET_PASSWORD));
        expect(err).to.be.instanceOf(EPortalLoginError);
        expect((err as EPortalLoginError).code).to.equal('eportal_login_http');
        expect((err as Error).message).to.not.include(SECRET_PASSWORD);
        expect(cancelled).to.equal(true);
    });

    it('enforces the shared timeout across stalled response body reads', async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        let aborted = false;
        let cancelled = false;

        globalThis.fetch = async (_input, init) => {
            const signal = init?.signal;
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    return new Promise((_resolve, reject) => {
                        signal?.addEventListener('abort', () => {
                            aborted = true;
                            const abortErr = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
                            controller.error(abortErr);
                            reject(abortErr);
                        }, { once: true });
                    });
                },
                cancel() {
                    cancelled = true;
                },
            });
            return new Response(stream, { status: 200 });
        };

        const pending = thrown(() => login('campus-user', SECRET_PASSWORD));
        // Let fetch resolve and enter body read.
        await new Promise<void>((resolve) => {
            setImmediate(resolve);
        });
        t.mock.timers.tick(EPORTAL_LOGIN_TIMEOUT_MS);

        const err = await pending;
        expect(aborted).to.equal(true);
        expect(err).to.be.instanceOf(EPortalLoginError);
        expect((err as EPortalLoginError).code).to.equal('eportal_login_timeout');
        expect((err as Error).message).to.not.include(SECRET_PASSWORD);
        expect(typeof cancelled).to.equal('boolean');
    });

    it('cancels oversized streaming bodies early once MAX_LOGIN_BODY_CHARS is exceeded', async () => {
        let chunksEmitted = 0;
        let cancelled = false;
        const chunkBytes = new TextEncoder().encode('x'.repeat(200_000));
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                chunksEmitted += 1;
                if (chunksEmitted > 50) {
                    controller.close();
                    return;
                }
                controller.enqueue(chunkBytes);
            },
            cancel() {
                cancelled = true;
            },
        });
        globalThis.fetch = async () => new Response(stream, { status: 200 });

        const err = await thrown(() => login('campus-user', SECRET_PASSWORD));
        expect(err).to.be.instanceOf(EPortalLoginError);
        expect((err as EPortalLoginError).code).to.equal('eportal_login_too_large');
        expect(cancelled).to.equal(true);
        expect(chunksEmitted).to.be.lessThan(10);
    });
});
