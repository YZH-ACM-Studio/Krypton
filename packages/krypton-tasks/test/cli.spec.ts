import { expect } from 'chai';
import { describe, it } from 'node:test';

const Module = require('node:module');
const cliPath = require.resolve('../src/cli.ts');

describe('krypton-tasks CLI script tasks_recompute_all (F33)', () => {
    it('accepts (arg, report) matching hydrooj entry/cli.ts and emits report messages', async () => {
        const previousHydro = (global as any).Hydro;
        const originalLoad = Module._load;
        const prevCache = require.cache[cliPath];
        const checked: Array<[string, string]> = [];
        const reports: Array<{ message: string }> = [];

        (global as any).Hydro = { script: {} };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === cliPath) {
                if (request === './db') {
                    return {
                        assignmentsColl: {
                            find() {
                                return {
                                    async toArray() {
                                        return [
                                            { _id: 'a1', domainId: 'system' },
                                            { _id: 'a2', domainId: 'system' },
                                        ];
                                    },
                                };
                            },
                        },
                    };
                }
                if (request === './model') {
                    return {
                        taskModel: {
                            async checkTaskCompletion(domainId: string, aid: string) {
                                checked.push([domainId, aid]);
                                if (aid === 'a2') throw new Error('boom');
                            },
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        try {
            delete require.cache[cliPath];
            const { registerCommands } = require(cliPath);
            registerCommands({});
            const script = (global as any).Hydro.script.tasks_recompute_all;
            expect(script).to.be.an('object');
            const result = await script.run({}, (payload: { message: string }) => reports.push(payload));
            expect(result).to.deep.equal({ ok: 1, failed: 1 });
            expect(checked).to.deep.equal([
                ['system', 'a1'],
                ['system', 'a2'],
            ]);
            expect(reports.map((r) => r.message)).to.deep.equal([
                'failed assignment=a2: boom',
                'recomputed 1 ok, 1 failed',
            ]);
        } finally {
            Module._load = originalLoad;
            if (prevCache) require.cache[cliPath] = prevCache;
            else delete require.cache[cliPath];
            (global as any).Hydro = previousHydro;
        }
    });
});
