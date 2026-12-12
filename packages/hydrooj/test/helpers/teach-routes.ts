import assert from 'node:assert/strict';
import { before } from 'node:test';

type HandlerClass<T> = new (...args: unknown[]) => T;
interface Route<T> {
    name: string;
    path: string;
    HandlerClass: HandlerClass<T>;
    extras: unknown[];
}

/** Register the real handler module after the suite has installed its model fixtures. */
export function teachRoutes<T>(module: {
    apply(ctx: { Route(name: string, path: string, handler: HandlerClass<T>, ...extras: unknown[]): void }): Promise<void>;
}) {
    const routes: Route<T>[] = [];
    before(() => module.apply({
        Route(name, path, ctor, ...extras) {
            assert.equal(typeof name, 'string');
            assert.equal(typeof path, 'string');
            assert.equal(typeof ctor, 'function');
            routes.push({ name, path, HandlerClass: ctor, extras });
        },
    }));
    function routeNamed(name: string) {
        const route = routes.find((item) => item.name === name);
        assert.ok(route, `Missing teacher route ${name}`);
        return route;
    }
    return { routes, routeNamed };
}
