import assert from 'assert';
import { writeFileSync } from 'fs';
import autocannon from 'autocannon';
import { after, before, describe, it } from 'node:test';
import * as supertest from 'supertest';

const Root = {
    username: 'root',
    password: '123456',
    creditionals: null,
};

describe('App', () => {
    let agent;
    before(
        async () => {
            const init = Date.now();
            await new Promise((resolve) => {
                process.send = ((send) => (data) => {
                    console.log('send', data);
                    if (data === 'ready') {
                        agent = supertest.agent(require('hydrooj').httpServer);
                        resolve(null);
                    }
                    return send?.(data) || false;
                })(process.send);
            });
            console.log('Application inited in %d ms', Date.now() - init);
        },
        { timeout: 30000 },
    );

    const routes = ['/', '/contest', '/homework', '/user/1', '/problem-sets', '/course'];
    for (const route of routes) {
        // eslint-disable-next-line ts/no-loop-func
        it(`GET ${route}`, () => agent.get(route).expect(200));
    }
    it('GET /p redirects users without problem-bank access', () => agent.get('/p').expect(302));

    it('API user', async () => {
        await agent.get('/api/user?args={"id":1}&projection=uname').expect({ uname: 'Hydro' });
        await agent.get('/api/user?args={"id":2}&projection=uname').expect(null);
    });

    it('Create User', async () => {
        const redirect = await agent
            .post('/register')
            .send({ mail: 'test@example.com' })
            .expect(302)
            .then((res) => res.headers.location);
        await agent.post(redirect).send({ uname: Root.username, password: Root.password, verifyPassword: Root.password }).expect(302);
    });

    it('Login', async () => {
        const cookie = await agent
            .post('/login')
            .send({ uname: Root.username, password: Root.password })
            .expect(302)
            .then((res) => res.headers['set-cookie']);
        Root.creditionals = cookie;
    });

    it('API registered user', async () => {
        await agent.get('/api/user?args={"id":2}&projection=uname').expect({ uname: 'root' });
    });

    // TODO add more tests

    const results: Record<string, autocannon.Result> = {};
    if (process.env.BENCHMARK) {
        for (const route of routes) {
            it(`Performance test ${route}`, { timeout: 60000 }, async () => {
                const result = await autocannon({ url: `http://localhost:8888${route}` });
                assert.strictEqual(result.errors, 0, `test ${route} returns errors`);
                assert.strictEqual(result.non2xx, 0, `test ${route} returns non-2xx responses`);
                results[route] = result;
            });
        }
    }

    after(async () => {
        if (process.env.BENCHMARK) {
            const metrics = Object.entries(results).map(([k, v]) => ({
                name: `Benchmark - ${k} - Req/sec`,
                unit: 'Req/sec',
                value: v.requests.average,
            }));
            writeFileSync('./benchmark.json', JSON.stringify(metrics, null, 2));
        }
        const hydro = require('hydrooj');
        const framework = require('@hydrooj/framework');
        if (framework.wsServer) {
            await new Promise<void>((resolve) => {
                framework.wsServer.close(() => resolve());
            });
        }
        if (hydro.httpServer?.listening) {
            await new Promise<void>((resolve) => {
                hydro.httpServer.close(() => resolve());
                hydro.httpServer.closeAllConnections?.();
            });
        }
        try {
            await hydro.db?.client?.close?.();
        } catch {}
        try {
            await (global as any).app?.stop?.();
        } catch {}
    });
});
