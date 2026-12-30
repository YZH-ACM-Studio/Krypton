import assert from 'assert';
import { writeFileSync } from 'fs';
import { ObjectId } from 'mongodb';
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
    const originalSend = process.send;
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

    const routes = ['/', '/user/1', '/problem-sets', '/course'];
    ['/contest', '/homework'].forEach((legacy) => {
        it(`GET ${legacy} redirects to problem sets`, () => agent.get(legacy).expect(302).expect('Location', '/problem-sets'));
    });
    routes.forEach((route) => {
        it(`GET ${route}`, () => agent.get(route).expect(200));
    });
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

    it('denies API access to a registered user until student identity is bound', async () => {
        await agent.get('/api/user?args={"id":2}&projection=uname').set('Accept', 'application/json').expect(403);
    });

    it('API registered user', async () => {
        const now = new Date();
        await require('hydrooj').db.collection('userbind.students').insertOne({
            domainId: 'system',
            schoolId: new ObjectId(),
            studentId: '240000002',
            realName: 'Test User',
            boundUserId: 2,
            boundAt: now,
            groupIds: [],
            enrollmentYear: 2024,
            createdAt: now,
            updatedAt: now,
        });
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
        if (originalSend) process.send = originalSend;
        else delete process.send;
        const root = global.app.root;
        try {
            await root.parallel('app/exit');
        } finally {
            await root.fiber.dispose();
        }
    });
});
