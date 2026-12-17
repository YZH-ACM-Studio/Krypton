import { after, describe, it } from 'node:test';
import { expect } from 'chai';
import { STATUS } from '@hydrooj/common';
import { CompileError } from '../src/error';
import { SandboxStatus } from '../src/sandbox/interface';

const sandboxPath = require.resolve('../src/sandbox.ts');
const compilePath = require.resolve('../src/compile.ts');
const clientPath = require.resolve('../src/sandbox/client.ts');
const configPath = require.resolve('../src/config.ts');

const savedCache = new Map<string, NodeModule | undefined>([
    [sandboxPath, require.cache[sandboxPath]],
    [compilePath, require.cache[compilePath]],
    [clientPath, require.cache[clientPath]],
    [configPath, require.cache[configPath]],
]);

after(() => {
    for (const [key, mod] of savedCache) {
        if (mod) require.cache[key] = mod;
        else delete require.cache[key];
    }
});

describe('MEM-021 compile.ts releases cached go-judge fileIds on every error path', () => {
    function loadCompileWithRunQueued(runQueued: (...args: any[]) => Promise<any>) {
        require.cache[sandboxPath] = {
            id: sandboxPath,
            filename: sandboxPath,
            loaded: true,
            exports: { runQueued },
        } as NodeModule;
        delete require.cache[compilePath];
        return (require(compilePath) as typeof import('../src/compile')).default;
    }

    const lang: any = {
        key: 'cc.cc17',
        compile: '/usr/bin/g++ foo.cc -o foo',
        execute: './foo',
        code_file: 'foo.cc',
        target: 'foo',
    };

    it('invokes asyncDispose cleanup when compile fails with non-AC status', async () => {
        let cleaned = 0;
        const compile = loadCompileWithRunQueued(async () => ({
            status: STATUS.STATUS_RUNTIME_ERROR,
            stdout: '',
            stderr: 'syntax error',
            fileIds: { foo: 'stale-file-id' },
            [Symbol.asyncDispose]: async () => {
                cleaned++;
            },
        }));

        let caught: unknown;
        try {
            await compile(lang, { content: 'int main( {' });
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(CompileError);
        expect(cleaned).to.equal(1);
    });

    it('invokes asyncDispose cleanup when target executable is missing from fileIds', async () => {
        let cleaned = 0;
        const compile = loadCompileWithRunQueued(async () => ({
            status: STATUS.STATUS_ACCEPTED,
            stdout: '',
            stderr: '',
            fileIds: { other: 'extra-id' },
            [Symbol.asyncDispose]: async () => {
                cleaned++;
            },
        }));

        let caught: unknown;
        try {
            await compile(lang, { content: 'int main() {}' });
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(CompileError);
        expect(cleaned).to.equal(1);
    });

    it('invokes asyncDispose cleanup when next callback throws and does not mask error if cleanup rejects', async () => {
        let cleaned = 0;
        const compile = loadCompileWithRunQueued(async () => ({
            status: STATUS.STATUS_ACCEPTED,
            stdout: 'ok',
            stderr: '',
            fileIds: { foo: 'exec-id' },
            [Symbol.asyncDispose]: async () => {
                cleaned++;
                throw new Error('cleanup network error');
            },
        }));

        let caught: unknown;
        try {
            await compile(lang, { content: 'int main() {}' }, {}, () => {
                throw new Error('reporter exploded');
            });
        } catch (err) {
            caught = err;
        }
        expect(caught).to.be.instanceOf(Error);
        expect((caught as Error).message).to.equal('reporter exploded');
        expect(cleaned).to.equal(1);
    });

    it('does not prematurely clean on successful compile until caller disposes', async () => {
        let cleaned = 0;
        const compile = loadCompileWithRunQueued(async () => ({
            status: STATUS.STATUS_ACCEPTED,
            stdout: '',
            stderr: '',
            fileIds: { foo: 'exec-id-ok' },
            [Symbol.asyncDispose]: async () => {
                cleaned++;
            },
        }));

        const executable = await compile(lang, { content: 'int main() { return 0; }' });
        expect(cleaned).to.equal(0);
        expect(executable.copyIn.foo).to.deep.equal({ fileId: 'exec-id-ok' });
        await executable[Symbol.asyncDispose]();
        expect(cleaned).to.equal(1);
    });
});

describe('MEM-022 sandbox.ts deletes all original go-judge fileIds without leaking stdout or double-deleting', () => {
    it('deletes original stdout, stderr, and filename.out each exactly once when params.filename is set', async () => {
        const deleted: string[] = [];
        require.cache[configPath] = {
            id: configPath,
            filename: configPath,
            loaded: true,
            exports: {
                getConfig: (key: string) => {
                    const map: Record<string, any> = {
                        concurrency: 2,
                        parallelism: 2,
                        stdio_size: '16m',
                        rate: 1,
                        memoryMax: '256m',
                        env: '',
                        strict_memory: false,
                        processLimit: 32,
                    };
                    return map[key];
                },
            },
        } as NodeModule;
        require.cache[clientPath] = {
            id: clientPath,
            filename: clientPath,
            loaded: true,
            exports: {
                __esModule: true,
                default: {
                    async version() {
                        return { copyOutOptional: true };
                    },
                    async run() {
                        return [
                            {
                                status: SandboxStatus.Accepted,
                                exitStatus: 0,
                                time: 1_000_000,
                                memory: 1024,
                                files: { stdout: 'ignored', stderr: '', 'problem.out': '42\n' },
                                fileIds: { stdout: 'idStdout', stderr: 'idStderr', 'problem.out': 'idOut' },
                            },
                        ];
                    },
                    async deleteFile(fileId: string) {
                        deleted.push(fileId);
                    },
                },
            },
        } as NodeModule;
        delete require.cache[sandboxPath];
        const { runQueued } = require(sandboxPath) as typeof import('../src/sandbox');

        const result = await runQueued('./solution', {
            filename: 'problem',
            cacheStdoutAndStderr: true,
            time: 1000,
            memory: 128,
        });
        expect(result.fileIds?.stdout).to.equal('idOut');
        expect(result.fileIds?.['problem.out']).to.equal('idOut');
        expect(result.fileIds?.stderr).to.equal('idStderr');

        await result[Symbol.asyncDispose]();
        expect(deleted.sort()).to.deep.equal(['idOut', 'idStderr', 'idStdout']);

        // Second dispose is idempotent
        await result[Symbol.asyncDispose]();
        expect(deleted).to.have.length(3);
    });

    it('deduplicates and deletes every original fileId across piped processes', async () => {
        const deleted: string[] = [];
        require.cache[configPath] = {
            id: configPath,
            filename: configPath,
            loaded: true,
            exports: {
                getConfig: (key: string) => {
                    const map: Record<string, any> = {
                        concurrency: 2,
                        parallelism: 2,
                        stdio_size: '16m',
                        rate: 1,
                        memoryMax: '256m',
                        env: '',
                        strict_memory: false,
                        processLimit: 32,
                    };
                    return map[key];
                },
            },
        } as NodeModule;
        require.cache[clientPath] = {
            id: clientPath,
            filename: clientPath,
            loaded: true,
            exports: {
                __esModule: true,
                default: {
                    async version() {
                        return { copyOutOptional: true };
                    },
                    async run() {
                        return [
                            {
                                status: SandboxStatus.Accepted,
                                exitStatus: 0,
                                time: 1_000_000,
                                memory: 1024,
                                files: {},
                                fileIds: { stdout: 'p1Stdout', stderr: 'p1Stderr', 'task.out': 'p1Out' },
                            },
                            {
                                status: SandboxStatus.Accepted,
                                exitStatus: 0,
                                time: 1_000_000,
                                memory: 1024,
                                files: {},
                                fileIds: { stdout: 'p2Stdout', stderr: 'p2Stderr' },
                            },
                        ];
                    },
                    async deleteFile(fileId: string) {
                        deleted.push(fileId);
                    },
                },
            },
        } as NodeModule;
        delete require.cache[sandboxPath];
        const { runQueued } = require(sandboxPath) as typeof import('../src/sandbox');

        const results = await runQueued(
            [
                { execute: './a', filename: 'task', cacheStdoutAndStderr: true },
                { execute: './b', cacheStdoutAndStderr: true },
            ],
            [],
            { time: 1000, memory: 128 },
        );
        expect(results[0].fileIds?.stdout).to.equal('p1Out');
        await results[Symbol.asyncDispose]();
        expect(deleted.sort()).to.deep.equal(['p1Out', 'p1Stderr', 'p1Stdout', 'p2Stderr', 'p2Stdout']);
    });
});
