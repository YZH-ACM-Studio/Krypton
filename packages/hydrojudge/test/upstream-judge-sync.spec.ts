import { strictEqual, deepStrictEqual, ok, rejects } from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { STATUS } from '@hydrooj/common';
import { FormatError } from '../src/error';
import { SandboxStatus } from '../src/sandbox/interface';

const Module = require('node:module');

describe('Upstream Hydro 5.1.3 judge sync regressions', () => {
    const cacheBefore = new Set(Object.keys(require.cache));

    after(() => {
        for (const key of Object.keys(require.cache)) {
            if (!cacheBefore.has(key)) delete require.cache[key];
        }
    });

    function loadSandbox(options: {
        config?: Record<string, any>;
        version?: Record<string, any>;
        sandboxConfig?: Record<string, any>;
        osKernel?: string;
        onRun?: (req: any, trace?: string) => Promise<any[]>;
        onDelete?: (fileId: string) => Promise<void>;
    }) {
        const sandboxPath = require.resolve('../src/sandbox.ts');
        const originalLoad = Module._load;
        const cfg: Record<string, any> = {
            rate: 1,
            concurrency: 2,
            memoryMax: '512m',
            pipe_proxy: true,
            ...(options.config || {}),
        };
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === sandboxPath) {
                if (request === './config') {
                    return {
                        getConfig: (key: string) => (key in cfg ? cfg[key] : '16m'),
                    };
                }
                if (request === './sysinfo') {
                    return {
                        __esModule: true,
                        default: {
                            get: async () => ({
                                osinfo: { kernel: options.osKernel || '6.1.0-generic' },
                            }),
                        },
                    };
                }
                if (request === './sandbox/client') {
                    return {
                        __esModule: true,
                        default: {
                            version: async () => options.version || { buildVersion: 'v1.9.0' },
                            config: async () =>
                                options.sandboxConfig || {
                                    fixSymlinkEscape: true,
                                    runnerConfig: {
                                        cgroupType: 0,
                                        cgroupControllers: null,
                                        seccomp: true,
                                        memorySwapLimitEnabled: true,
                                    },
                                },
                            run: options.onRun || (async () => []),
                            deleteFile: options.onDelete || (async () => undefined),
                            getFile: async () => Buffer.alloc(0),
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            delete require.cache[sandboxPath];
            return require(sandboxPath) as typeof import('../src/sandbox');
        } finally {
            Module._load = originalLoad;
            delete require.cache[sandboxPath];
        }
    }

    it('treats empty named output file as accepted (#1186), honors pipe_proxy, and disposes adaptResult idempotently', async () => {
        const requests: any[] = [];
        const deleted: string[] = [];
        const sandboxEmpty = loadSandbox({
            config: { pipe_proxy: false },
            onRun: async (req) => {
                requests.push(req);
                return [
                    {
                        status: SandboxStatus.Accepted,
                        exitStatus: 0,
                        time: 10_000_000,
                        memory: 1024 * 1024,
                        files: { 'a.out': '' },
                        fileIds: { 'a.out': 'fid-out', stdout: 'fid-raw-stdout', stderr: 'fid-err' },
                        exitOrder: 2,
                    },
                ];
            },
            onDelete: async (id) => {
                deleted.push(id);
            },
        });

        const [resEmpty] = await sandboxEmpty.runPiped(
            [{ execute: '/w/main' }],
            [{ in: { index: 0, fd: 1 }, out: { index: 1, fd: 0 }, name: 'pipe' }],
            { filename: 'a', time: 1000, memory: 128 },
        );
        strictEqual(resEmpty.status, STATUS.STATUS_ACCEPTED);
        strictEqual(resEmpty.exitOrder, 2);
        strictEqual(resEmpty.stdout, '');
        strictEqual(requests[0].pipeMapping[0].proxy, false);

        await resEmpty[Symbol.asyncDispose]();
        await resEmpty[Symbol.asyncDispose]();
        deepStrictEqual(deleted.sort(), ['fid-err', 'fid-out', 'fid-raw-stdout']);

        const sandboxMissing = loadSandbox({
            config: { pipe_proxy: undefined },
            onRun: async (req) => {
                requests.push(req);
                return [
                    {
                        status: SandboxStatus.Accepted,
                        exitStatus: 0,
                        time: 10_000_000,
                        memory: 1024 * 1024,
                        files: {},
                        fileIds: {},
                    },
                ];
            },
        });
        const [resMissing] = await sandboxMissing.runPiped(
            [{ execute: '/w/main' }],
            [{ in: { index: 0, fd: 1 }, out: { index: 1, fd: 0 }, name: 'pipe' }],
            { filename: 'a', time: 1000, memory: 128 },
        );
        strictEqual(resMissing.status, STATUS.STATUS_RUNTIME_ERROR);
        strictEqual(resMissing.error, 'Output file not found');
        strictEqual(requests[1].pipeMapping[0].proxy, true);
    });

    it('warns in versionCheck when seccomp or memorySwapLimitEnabled are not enabled', async () => {
        const warns: string[] = [];
        const errors: string[] = [];
        const sbWarn = loadSandbox({
            sandboxConfig: {
                fixSymlinkEscape: true,
                runnerConfig: {
                    cgroupType: 0,
                    cgroupControllers: null,
                    seccomp: false,
                    memorySwapLimitEnabled: false,
                },
            },
        });
        const okWarn = await sbWarn.versionCheck(
            (msg) => warns.push(msg),
            (msg) => errors.push(msg),
        );
        strictEqual(okWarn, true);
        strictEqual(errors.length, 0);
        ok(warns.some((m) => m.includes('Seccomp is not enabled')));
        ok(warns.some((m) => m.includes('swap limits are unavailable')));

        const cleanWarns: string[] = [];
        const sbClean = loadSandbox({});
        const okClean = await sbClean.versionCheck((msg) => cleanWarns.push(msg));
        strictEqual(okClean, true);
        strictEqual(cleanWarns.length, 0);
    });

    it('validates communication, total_time_limit on default problems, interactive interactor, and multi_pass config', async () => {
        const prevHydro = (globalThis as any).Hydro;
        (globalThis as any).Hydro = {};
        const casesPath = require.resolve('../src/cases.ts');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === casesPath && request === './config') {
                return {
                    getConfig: (key: string) =>
                        ({
                            testcases_max: 100,
                            total_time_limit: 5,
                            processLimit: 4,
                            memoryMax: '512m',
                        })[key],
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let readCases: typeof import('../src/cases').default;
        try {
            delete require.cache[casesPath];
            readCases = require(casesPath).default;
        } finally {
            Module._load = originalLoad;
            delete require.cache[casesPath];
            (globalThis as any).Hydro = prevHydro;
        }

        const dir = await mkdtemp(join(tmpdir(), 'hydrojudge-cases-'));
        try {
            await writeFile(join(dir, '1.in'), '1\n');
            await writeFile(join(dir, '1.out'), '1\n');
            await writeFile(join(dir, 'checker.cpp'), 'int main() {}');
            await writeFile(join(dir, 'interactor.cpp'), 'int main() {}');
            await writeFile(join(dir, 'manager.cpp'), 'int main() {}');
            const args = { key: '', next() {}, isSelfSubmission: false, trusted: false, lang: 'cc' };

            const comm = await readCases(
                dir,
                { type: 'communication', manager: 'manager.cpp', cases: [{ input: '1.in', output: '1.out', time: 1000 }] } as any,
                args,
            );
            strictEqual(comm.num_processes, 2);

            await rejects(
                readCases(dir, { type: 'communication', num_processes: 0, cases: [{ input: '1.in', output: '1.out' }] } as any, args),
                FormatError,
            );
            await rejects(
                readCases(dir, { type: 'communication', num_processes: 1.5, cases: [{ input: '1.in', output: '1.out' }] } as any, args),
                FormatError,
            );
            await rejects(
                readCases(dir, { type: 'communication', num_processes: 5, cases: [{ input: '1.in', output: '1.out' }] } as any, args),
                FormatError,
            );

            const defaultOk = await readCases(dir, { cases: [{ input: '1.in', output: '1.out', time: 1000 }] } as any, args);
            strictEqual(defaultOk.count, 1);

            await rejects(readCases(dir, { cases: [{ input: '1.in', output: '1.out', time: 6000 }] } as any, args), FormatError);
            await rejects(readCases(dir, { type: 'interactive', cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);
            await rejects(readCases(dir, { multi_pass: 1, checker_type: 'testlib', checker: 'checker.cpp', cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);
            await rejects(readCases(dir, { multi_pass: 21, checker_type: 'testlib', checker: 'checker.cpp', cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);
            await rejects(readCases(dir, { multi_pass: 2.5, checker_type: 'testlib', checker: 'checker.cpp', cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);
            await rejects(readCases(dir, { type: 'communication', multi_pass: 2, cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);
            await rejects(readCases(dir, { type: 'default', multi_pass: 2, checker_type: 'default', cases: [{ input: '1.in', output: '1.out' }] } as any, args), FormatError);

            const mpDefault = await readCases(
                dir,
                { multi_pass: 3, checker_type: 'testlib', checker: 'checker.cpp', cases: [{ input: '1.in', output: '1.out', time: 1000 }] } as any,
                args,
            );
            strictEqual(mpDefault.multi_pass, 3);

            const mpInteractive = await readCases(
                dir,
                { type: 'interactive', multi_pass: 4, interactor: 'interactor.cpp', cases: [{ input: '1.in', output: '1.out', time: 1000 }] } as any,
                args,
            );
            strictEqual(mpInteractive.multi_pass, 4);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('honors interactor exitOrder WA override, multi-pass state handoff, and cleanup in judge/interactive', async () => {
        const interactivePath = require.resolve('../src/judge/interactive.ts');
        const originalLoad = Module._load;
        const pipedQueue: Array<{
            calls: number;
            handler: (execs: any[]) => [any, any];
        }> = [];
        const baseSubtask = { id: 1, type: 'sum', score: 100, cases: [] };
        const baseCase = { id: 1, input: '/tmp/in', output: '/tmp/out', time: 1000, memory: 128, score: 100 };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === interactivePath) {
                if (request === '../flow') {
                    return {
                        runFlow: async (ctx: any, task: any) => task.judgeCase(baseCase)(ctx, { subtask: baseSubtask, score: 0, status: 0 }),
                    };
                }
                if (request === '../sandbox') {
                    return {
                        runQueued: async (execs: any[], _pipes: any[], params: any) => {
                            deepStrictEqual(params, {});
                            const next = pipedQueue.shift();
                            ok(next, 'Unexpected runQueued invocation');
                            return next.handler(execs);
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let interactiveJudge: (ctx: any) => Promise<any>;
        try {
            delete require.cache[interactivePath];
            interactiveJudge = require(interactivePath).judge;
        } finally {
            Module._load = originalLoad;
            delete require.cache[interactivePath];
        }

        const makeCtx = (overrides: Record<string, any> = {}) => ({
            rid: 'rec-1',
            lang: 'cc',
            env: {},
            session: { getLang: () => ({ address_space_limit: false, process_limit: 1 }) },
            executeUser: { execute: '/w/user', copyIn: {} },
            executeInteractor: { execute: '/w/inter', copyIn: {} },
            config: { detail: 'full', multi_pass: 0, ...overrides },
        });

        // 1. User TLE overridden by interactor exiting first with WA (detail: full & detail: case)
        pipedQueue.push({
            calls: 1,
            handler: () => [
                { status: STATUS.STATUS_TIME_LIMIT_EXCEEDED, code: 0, signalled: false, time: 1500, memory: 1024, exitOrder: 2 },
                { status: STATUS.STATUS_ACCEPTED, code: 0, stderr: 'wrong answer bad token', fileIds: {}, exitOrder: 1 },
            ],
        });
        const waFromTle = await interactiveJudge(makeCtx());
        strictEqual(waFromTle.status, STATUS.STATUS_WRONG_ANSWER);
        ok(String(waFromTle.message).includes('Time limit exceeded, but interactor exited first with WA. '));
        ok(String(waFromTle.message).includes('bad token'));

        pipedQueue.push({
            calls: 1,
            handler: () => [
                { status: STATUS.STATUS_RUNTIME_ERROR, code: 1, signalled: false, time: 50, memory: 1024, exitOrder: 2 },
                { status: STATUS.STATUS_ACCEPTED, code: 0, stderr: 'wrong answer bad move', fileIds: {}, exitOrder: 1 },
            ],
        });
        const waFromReCompact = await interactiveJudge(makeCtx({ detail: 'case' }));
        strictEqual(waFromReCompact.status, STATUS.STATUS_WRONG_ANSWER);
        strictEqual(waFromReCompact.message, '');

        // 2. No override when interactor hit TLE or user exited first, and RE works even when detail !== 'full'
        pipedQueue.push({
            calls: 1,
            handler: () => [
                { status: STATUS.STATUS_RUNTIME_ERROR, code: 2, signalled: false, time: 50, memory: 1024, exitOrder: 2 },
                { status: STATUS.STATUS_TIME_LIMIT_EXCEEDED, code: 0, stderr: 'wrong answer late', fileIds: {}, exitOrder: 1 },
            ],
        });
        const reNoOverride = await interactiveJudge(makeCtx({ detail: 'case' }));
        strictEqual(reNoOverride.status, STATUS.STATUS_RUNTIME_ERROR);
        strictEqual(reNoOverride.message, '');

        pipedQueue.push({
            calls: 1,
            handler: () => [
                { status: STATUS.STATUS_TIME_LIMIT_EXCEEDED, code: 0, signalled: false, time: 1500, memory: 1024, exitOrder: 1 },
                { status: STATUS.STATUS_ACCEPTED, code: 0, stderr: 'wrong answer after user', fileIds: {}, exitOrder: 2 },
            ],
        });
        const tleUserFirst = await interactiveJudge(makeCtx());
        strictEqual(tleUserFirst.status, STATUS.STATUS_TIME_LIMIT_EXCEEDED);

        // 3. Multi-pass interactive loop carries nextpass.in + state.txt and disposes pass resources once
        const disposes: string[] = [];
        pipedQueue.push(
            {
                calls: 1,
                handler: (execs) => {
                    strictEqual(execs[1].env.HYDRO_MULTI_PASS, '1');
                    return [
                        {
                            status: STATUS.STATUS_ACCEPTED,
                            code: 0,
                            time: 10,
                            memory: 1024,
                            [Symbol.asyncDispose]: async () => {
                                disposes.push('u1');
                            },
                        },
                        {
                            status: STATUS.STATUS_ACCEPTED,
                            code: 0,
                            stderr: 'ok pass1',
                            fileIds: { 'nextpass.in': 'np-1', 'state.txt': 'st-1' },
                            [Symbol.asyncDispose]: async () => {
                                disposes.push('i1');
                            },
                        },
                    ];
                },
            },
            {
                calls: 2,
                handler: (execs) => {
                    deepStrictEqual(execs[0].copyIn['state.txt'], { fileId: 'st-1' });
                    deepStrictEqual(execs[1].copyIn.in, { fileId: 'np-1' });
                    strictEqual(execs[1].env.HYDRO_MULTI_PASS, '2');
                    return [
                        {
                            status: STATUS.STATUS_ACCEPTED,
                            code: 0,
                            time: 20,
                            memory: 1024,
                            [Symbol.asyncDispose]: async () => {
                                disposes.push('u2');
                            },
                        },
                        {
                            status: STATUS.STATUS_ACCEPTED,
                            code: 0,
                            stderr: 'ok pass2',
                            fileIds: {},
                            [Symbol.asyncDispose]: async () => {
                                disposes.push('i2');
                            },
                        },
                    ];
                },
            },
        );
        const multiPassOk = await interactiveJudge(makeCtx({ multi_pass: 2 }));
        strictEqual(multiPassOk.status, STATUS.STATUS_ACCEPTED);
        ok(String(multiPassOk.message).includes('[Pass 2]'));
        deepStrictEqual(disposes.sort(), ['i1', 'i2', 'u1', 'u2']);

        // 4. Exceeding maxPasses returns System Error and still disposes all passes
        const excessDisposes: string[] = [];
        pipedQueue.push(
            {
                calls: 1,
                handler: () => [
                    { status: STATUS.STATUS_ACCEPTED, code: 0, time: 10, memory: 1024, [Symbol.asyncDispose]: async () => { excessDisposes.push('u1'); } },
                    { status: STATUS.STATUS_ACCEPTED, code: 0, stderr: 'ok p1', fileIds: { 'nextpass.in': 'np1' }, [Symbol.asyncDispose]: async () => { excessDisposes.push('i1'); } },
                ],
            },
            {
                calls: 2,
                handler: () => [
                    { status: STATUS.STATUS_ACCEPTED, code: 0, time: 10, memory: 1024, [Symbol.asyncDispose]: async () => { excessDisposes.push('u2'); } },
                    { status: STATUS.STATUS_ACCEPTED, code: 0, stderr: 'ok p2', fileIds: { 'nextpass.in': 'np2' }, [Symbol.asyncDispose]: async () => { excessDisposes.push('i2'); } },
                ],
            },
        );
        const exceeded = await interactiveJudge(makeCtx({ multi_pass: 2 }));
        strictEqual(exceeded.status, STATUS.STATUS_SYSTEM_ERROR);
        deepStrictEqual(exceeded.message, { message: 'Exceeded maximum number of passes ({0}).', params: [2] });
        deepStrictEqual(excessDisposes.sort(), ['i1', 'i2', 'u1', 'u2']);
    });

    it('includes subtaskId on submit_answer case results (#1191)', async () => {
        const submitPath = require.resolve('../src/judge/submit_answer.ts');
        const originalLoad = Module._load;
        const baseSubtask = { id: 42, type: 'sum', score: 25, cases: [] };
        const baseCase = { id: 3, input: '/tmp/in', output: '/tmp/out', time: 1000, memory: 128, score: 25 };
        let capturedResult: any;

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === submitPath) {
                if (request === '../flow') {
                    return {
                        runFlow: async (ctx: any, task: any) => {
                            capturedResult = await task.judgeCase(baseCase)(ctx, { subtask: baseSubtask, score: 0, status: 0 });
                        },
                    };
                }
                if (request === '../checkers') {
                    return {
                        __esModule: true,
                        default: {
                            default: async () => ({ status: STATUS.STATUS_ACCEPTED, score: 25, message: '' }),
                        },
                    };
                }
                if (request === '../sandbox') {
                    return { runQueued: async () => ({}) };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        let submitJudge: (ctx: any) => Promise<any>;
        try {
            delete require.cache[submitPath];
            submitJudge = require(submitPath).judge;
        } finally {
            Module._load = originalLoad;
            delete require.cache[submitPath];
        }

        await submitJudge({
            code: { content: '42' },
            checker: { execute: '', copyIn: {} },
            env: {},
            config: { filename: 'answer#.txt', checker_type: 'default', detail: 'full' },
        });
        strictEqual(capturedResult.id, 3);
        strictEqual(capturedResult.subtaskId, 42);
        strictEqual(capturedResult.status, STATUS.STATUS_ACCEPTED);
        strictEqual(capturedResult.score, 25);
    });
});
