import { expect } from 'chai';
import { after, describe, it } from 'node:test';
import { ValidationError, ForbiddenError, UserFacingError, localizeError, localizedErrorText } from '@hydrooj/framework';

const Module = require('node:module');

describe('login-with-google OAuth callback security', () => {
    const pluginPath = require.resolve('../index.ts');
    const cacheBefore = new Set(Object.keys(require.cache));

    after(() => {
        for (const key of Object.keys(require.cache)) {
            if (!cacheBefore.has(key)) delete require.cache[key];
        }
    });

    function loadService(options: {
        consumeResult: (state: string) => unknown;
        tokenResponse?: { body: Record<string, unknown> };
    }) {
        const originalLoad = Module._load;
        const postCalls: Array<{ url: string; payload: Record<string, unknown>; timeoutOpts?: unknown }> = [];
        const delCalls: Array<{ state: string; type: number }> = [];
        const consumeCalls: Array<{ state: string; type: number; scope: Record<string, unknown> }> = [];
        let getCalls = 0;

        class StubService {
            ctx: unknown;
            name: string;
            constructor(ctx: unknown, name: string) {
                this.ctx = ctx;
                this.name = name;
            }
        }

        const makeChain = (url: string) => {
            const entry: { url: string; payload: Record<string, unknown>; timeoutOpts?: unknown } = { url, payload: {} };
            const chain = {
                timeout(opts: unknown) {
                    entry.timeoutOpts = opts;
                    return chain;
                },
                send(payload: Record<string, unknown>) {
                    entry.payload = payload;
                    postCalls.push(entry);
                    return Promise.resolve(options.tokenResponse ?? { body: {} });
                },
            };
            return chain;
        };

        const schemaNode = () => ({
            description: () => schemaNode(),
            required: () => schemaNode(),
            role: () => schemaNode(),
            default: () => schemaNode(),
        });

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === pluginPath && request === 'hydrooj') {
                return {
                    localizeError,
                    localizedErrorText,
                    Context: class {},
                    ForbiddenError,
                    Handler: class {},
                    Schema: {
                        object: () => schemaNode(),
                        string: () => schemaNode(),
                        boolean: () => schemaNode(),
                    },
                    Service: StubService,
                    superagent: {
                        post: (url: string) => makeChain(url),
                    },
                    SystemModel: {
                        get: () => 'https://oj.example.com/',
                    },
                    TokenModel: {
                        TYPE_OAUTH: 4,
                        async get() {
                            getCalls += 1;
                            return null;
                        },
                        async consume(state: string, tokenType: number, scope: Record<string, unknown>) {
                            consumeCalls.push({ state, type: tokenType, scope });
                            return options.consumeResult(state);
                        },
                        async del(state: string, tokenType: number) {
                            delCalls.push({ state, type: tokenType });
                            return true;
                        },
                    },
                    UserFacingError,
                    ValidationError,
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        const providers: Record<string, any> = {};
        try {
            delete require.cache[pluginPath];
            const GoogleOAuthService = require(pluginPath).default;
            const service = new GoogleOAuthService(
                {
                    oauth: {
                        provide: (name: string, def: any) => {
                            providers[name] = def;
                        },
                    },
                    i18n: { load: () => undefined },
                },
                { id: 'gid', secret: 'gsecret', canRegister: true },
            );
            expect(service).to.be.an('object');
        } finally {
            Module._load = originalLoad;
        }
        return {
            provider: providers.google,
            postCalls,
            delCalls,
            consumeCalls,
            getGetCalls: () => getCalls,
        };
    }

    it('rejects unknown/expired OAuth state with ValidationError before outbound token exchange', async () => {
        const harness = loadService({ consumeResult: () => null });
        const h: any = { response: {} };
        let err: unknown = null;
        try {
            await harness.provider.callback.call(h, { state: 'forged-state', code: 'evil-code' });
        } catch (error) {
            err = error;
        }
        expect(err).to.be.instanceOf(ValidationError);
        expect((err as InstanceType<typeof ValidationError>).params).to.deep.equal(['token']);
        expect(harness.consumeCalls).to.have.lengthOf(1);
        expect(harness.postCalls).to.have.lengthOf(0);
        expect(harness.getGetCalls()).to.equal(0);
    });

    it('consumes state atomically once, sets HTTP timeout, validates id_token, and skips s.redirect assignment', async () => {
        const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
        const payload = Buffer.from(
            JSON.stringify({
                sub: 'g-123',
                email: 'alice@example.com',
                given_name: 'Alice',
                family_name: 'Lin',
                name: 'Alice Lin',
                locale: 'zh-CN',
            }),
        ).toString('base64url');
        const idToken = `${header}.${payload}.sig`;
        const usedStates = new Set<string>(['valid-state']);

        const harness = loadService({
            consumeResult: (state) => {
                if (!usedStates.has(state)) return null;
                usedStates.delete(state);
                return { _id: state, redirect: 'https://evil.example/bounce' };
            },
            tokenResponse: { body: { id_token: idToken } },
        });
        const h: any = { response: {} };
        const profile = await harness.provider.callback.call(h, { state: 'valid-state', code: 'auth-code' });

        expect(profile).to.deep.equal({
            _id: 'g-123',
            email: 'alice@example.com',
            uname: ['Alice Lin', 'Alice Lin'],
            viewLang: 'zh_CN',
        });
        expect(harness.postCalls).to.have.lengthOf(1);
        expect(harness.postCalls[0].timeoutOpts).to.deep.equal({ response: 10000, deadline: 15000 });
        expect(harness.delCalls).to.have.lengthOf(0);
        expect(h.response.redirect).to.equal(undefined);

        let replayErr: unknown = null;
        try {
            await harness.provider.callback.call({ response: {} }, { state: 'valid-state', code: 'auth-code' });
        } catch (error) {
            replayErr = error;
        }
        expect(replayErr).to.be.instanceOf(ValidationError);
        expect(harness.postCalls).to.have.lengthOf(1);
    });

    it('rejects token responses missing id_token cleanly', async () => {
        const harness = loadService({
            consumeResult: () => ({ _id: 's1' }),
            tokenResponse: { body: {} },
        });
        let err: unknown = null;
        try {
            await harness.provider.callback.call({ response: {} }, { state: 's1', code: 'c1' });
        } catch (error) {
            err = error;
        }
        expect(err).to.be.instanceOf(ForbiddenError);
    });
});
