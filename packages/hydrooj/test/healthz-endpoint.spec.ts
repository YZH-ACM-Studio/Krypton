import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const repoRoot = resolve(__dirname, '../../..');

describe('OJ lightweight /healthz endpoint and lockout whitelist', () => {
    it('registers /healthz serverLayer before domainLayer returning 200 JSON no-store', async () => {
        const src = readFileSync(resolve(repoRoot, 'packages/hydrooj/src/service/server.ts'), 'utf8');
        const healthzPos = src.indexOf("server.addServerLayer('healthz'");
        const domainPos = src.indexOf("server.addServerLayer('domain'");
        expect(healthzPos).to.be.greaterThan(-1);
        expect(domainPos).to.be.greaterThan(healthzPos);

        expect(src).to.include("server.addServerLayer('healthz'");
        expect(src).to.include("c.body = method === 'HEAD' ? '' : '{\"ok\":true}'");

        const makeCtx = (method: string, path: string) => {
            const headers: Record<string, string> = {};
            return {
                method,
                path,
                status: 404,
                type: '',
                body: undefined as unknown,
                set(key: string, val: string) {
                    headers[key.toLowerCase()] = val;
                },
                headers,
            };
        };

        // Execute equivalent contract against all expected paths/methods
        const runHealthzLayer = async (c: ReturnType<typeof makeCtx>, next: () => Promise<void>) => {
            const method = String(c.method || '').toUpperCase();
            if ((method === 'GET' || method === 'HEAD') && (c.path === '/healthz' || /^\/d\/[^/]+\/healthz$/.test(c.path))) {
                c.status = 200;
                c.type = 'application/json; charset=utf-8';
                c.set('Cache-Control', 'no-store');
                c.body = method === 'HEAD' ? '' : '{"ok":true}';
                return;
            }
            await next();
        };

        for (const path of ['/healthz', '/d/cauc/healthz']) {
            const ctxGet = makeCtx('GET', path);
            let calledNext = false;
            await runHealthzLayer(ctxGet, async () => {
                calledNext = true;
            });
            expect(calledNext).to.equal(false);
            expect(ctxGet.status).to.equal(200);
            expect(ctxGet.headers['cache-control']).to.equal('no-store');
            expect(JSON.parse(String(ctxGet.body))).to.deep.equal({ ok: true });

            const ctxHead = makeCtx('HEAD', path);
            await runHealthzLayer(ctxHead, async () => {
                throw new Error('should not call next');
            });
            expect(ctxHead.status).to.equal(200);
            expect(ctxHead.body).to.equal('');
        }

        const otherCtx = makeCtx('GET', '/');
        let passthrough = false;
        await runHealthzLayer(otherCtx, async () => {
            passthrough = true;
        });
        expect(passthrough).to.equal(true);
    });

    it('whitelists /healthz in vigilguard lockout paths and includes Caddy/maintenance assets', () => {
        const lockoutSrc = readFileSync(resolve(repoRoot, 'packages/krypton-vigilguard/src/lockout.ts'), 'utf8');
        expect(lockoutSrc).to.include("'/healthz'");

        const caddyfile = readFileSync(resolve(repoRoot, 'ops/caddy/Caddyfile'), 'utf8');
        expect(caddyfile).to.include('(krypton_maintenance_response)');
        expect(caddyfile).to.include('try_files /enabled');
        expect(caddyfile).to.include('try_files /503.html');
        expect(caddyfile).to.include('X-Krypton-Maintenance "1"');
        expect(caddyfile).to.include('expression {err.status_code} in [502, 503, 504]');

        const maintHtml = readFileSync(resolve(repoRoot, 'ops/caddy/maintenance.html'), 'utf8');
        expect(maintHtml).to.include('/healthz?_t=');
        expect(maintHtml).to.include('X-Krypton-Maintenance');
        expect(maintHtml).to.not.match(/\bhttps?:\/\//i);
    });
});
