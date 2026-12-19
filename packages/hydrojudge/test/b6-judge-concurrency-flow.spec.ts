import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { trace } from '@opentelemetry/api';
import { JudgeResultBody, STATUS, SubtaskConfig } from '@hydrooj/common';
import type { Context } from '../src/judge/interface';
import { SandboxStatus } from '../src/sandbox/interface';

const Module = require('node:module');

describe('PERF-167 & ARCH-071 hydrojudge concurrency, per-process limits, and flow draining', () => {
    it('routes judge/communication through runQueued with empty shared params and disposes results (PERF-167)', async () => {
        const commPath = require.resolve('../src/judge/communication.ts');
        const originalLoad = Module._load;
        let runQueuedCalls = 0;
        let runPipedCalls = 0;
        let disposed = 0;
        let capturedArgs: any[] = [];
        const baseSubtask = { id: 1, type: 'sum', score: 100, cases: [] };
        const baseCase = { id: 7, input: '/tmp/in', output: '/tmp/out', time: 1000, memory: 128, score: 100 };

        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (parent?.filename === commPath) {
                if (request === '../flow') {
                    return {
                        runFlow: async (ctx: any, task: any) => task.judgeCase(baseCase)(ctx, { subtask: baseSubtask, score: 0, status: 0 }),
                    };
                }
                if (request === '../sandbox') {
                    return {
                        runPiped: async () => {
                            runPipedCalls += 1;
                            throw new Error('runPiped should not be called directly');
                        },
                        runQueued: async (...args: any[]) => {
                            runQueuedCalls += 1;
                            capturedArgs = args;
                            const res: any = [
                                { status: STATUS.STATUS_ACCEPTED, code: 0, stdout: '1', stderr: 'ok', time: 20, memory: 1024 },
                                { status: STATUS.STATUS_ACCEPTED, code: 0, signalled: false, time: 150, memory: 2048 },
                                { status: STATUS.STATUS_ACCEPTED, code: 0, signalled: false, time: 200, memory: 4096 },
                            ];
                            res[Symbol.asyncDispose] = async () => {
                                disposed += 1;
                            };
                            return res;
                        },
                    };
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };

        let commJudge: (ctx: any) => Promise<any>;
        try {
            delete require.cache[commPath];
            commJudge = require(commPath).judge;
        } finally {
            Module._load = originalLoad;
            delete require.cache[commPath];
        }

        const result = await commJudge({
            rid: 'rec-comm-1',
            lang: 'cc',
            env: { FOO: 'bar' },
            session: { getLang: () => ({ address_space_limit: true, process_limit: 2 }) },
            executeManager: { execute: '/w/manager', copyIn: {} },
            executeUser: { execute: '/w/user', copyIn: {} },
            config: { detail: 'full', num_processes: 2 },
        });

        assert.equal(runPipedCalls, 0);
        assert.equal(runQueuedCalls, 1);
        assert.deepEqual(capturedArgs[2], {});
        assert.equal(capturedArgs[3], 'judgeCase[7]<rec-comm-1>');
        assert.equal(disposed, 1);
        assert.equal(result.status, STATUS.STATUS_ACCEPTED);
        assert.equal(result.score, 100);
        assert.equal(result.time, 350);
        assert.equal(result.memory, 4096);
    });

    it('enforces sandbox queue concurrency on multi-process runQueued calls and per-process limits in adaptResult (PERF-167)', async () => {
        const sandboxPath = require.resolve('../src/sandbox.ts');
        const configPath = require.resolve('../src/config.ts');
        const clientPath = require.resolve('../src/sandbox/client.ts');
        const prevSandbox = require.cache[sandboxPath];
        const prevConfig = require.cache[configPath];
        const prevClient = require.cache[clientPath];

        let active = 0;
        let maxActive = 0;

        try {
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
                            memoryMax: '512m',
                            env: '',
                            strict_memory: false,
                            processLimit: 32,
                            pipe_proxy: true,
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
                        async run(body: any) {
                            active += 1;
                            maxActive = Math.max(maxActive, active);
                            await new Promise((resolve) => setTimeout(resolve, 25));
                            active -= 1;
                            if (body.cmd.length === 2 && body.cmd[0].args[0] === './tle-check') {
                                return [
                                    { status: SandboxStatus.Accepted, exitStatus: 0, time: 1_500_000_000, memory: 32 * 1024 * 1024, files: {} },
                                    { status: SandboxStatus.Accepted, exitStatus: 0, time: 1_500_000_000, memory: 128 * 1024 * 1024, files: {} },
                                ];
                            }
                            return [
                                { status: SandboxStatus.Accepted, exitStatus: 0, time: 100_000_000, memory: 96 * 1024 * 1024, files: {} },
                                { status: SandboxStatus.Accepted, exitStatus: 0, time: 100_000_000, memory: 128 * 1024 * 1024, files: {} },
                            ];
                        },
                        async deleteFile() {
                            return undefined;
                        },
                    },
                },
            } as NodeModule;

            delete require.cache[sandboxPath];
            const { runQueued } = require(sandboxPath) as typeof import('../src/sandbox');

            const runs = await Promise.all([
                runQueued(
                    [
                        { execute: './tle-check', time: 1000, memory: 64 },
                        { execute: './interactor', time: 2000, memory: 256 },
                    ],
                    [],
                    {},
                    'run-1',
                ),
                runQueued(
                    [
                        { execute: './mle-check', time: 1000, memory: 64 },
                        { execute: './interactor', time: 2000, memory: 256 },
                    ],
                    [],
                    {},
                    'run-2',
                ),
                runQueued(
                    [
                        { execute: './tle-check', time: 1000, memory: 64 },
                        { execute: './interactor', time: 2000, memory: 256 },
                    ],
                    [],
                    {},
                    'run-3',
                ),
                runQueued(
                    [
                        { execute: './mle-check', time: 1000, memory: 64 },
                        { execute: './interactor', time: 2000, memory: 256 },
                    ],
                    [],
                    {},
                    'run-4',
                ),
            ]);

            assert.equal(maxActive, 2, 'multi-process runQueued must respect concurrency=2');
            // Run 1: proc0 time 1500ms > 1000ms => TLE; proc1 time 1500ms <= 2000ms => AC
            assert.equal(runs[0][0].status, STATUS.STATUS_TIME_LIMIT_EXCEEDED);
            assert.equal(runs[0][1].status, STATUS.STATUS_ACCEPTED);
            // Run 2: proc0 memory 96MB > 64MB => MLE; proc1 memory 128MB <= 256MB => AC
            assert.equal(runs[1][0].status, STATUS.STATUS_MEMORY_LIMIT_EXCEEDED);
            assert.equal(runs[1][1].status, STATUS.STATUS_ACCEPTED);
        } finally {
            if (prevSandbox) require.cache[sandboxPath] = prevSandbox;
            else delete require.cache[sandboxPath];
            if (prevConfig) require.cache[configPath] = prevConfig;
            else delete require.cache[configPath];
            if (prevClient) require.cache[clientPath] = prevClient;
            else delete require.cache[clientPath];
        }
    });

    it('drains in-flight queue tasks before rethrowing first error and suppresses post-error ctx.next frames (ARCH-071)', async () => {
        const configPath = require.resolve('../src/config.ts');
        const flowPath = require.resolve('../src/flow.ts');
        const casesPath = require.resolve('../src/cases.ts');
        const prevConfig = require.cache[configPath];
        const prevFlow = require.cache[flowPath];

        try {
            require.cache[configPath] = {
                id: configPath,
                filename: configPath,
                loaded: true,
                exports: { getConfig: (key: string) => (key === 'singleTaskParallelism' ? 2 : 0) },
            } as NodeModule;
            delete require.cache[flowPath];
            const { default: readCases } = require(casesPath) as typeof import('../src/cases');
            const { runFlow } = require(flowPath) as typeof import('../src/flow');

            const testcase = { input: '/dev/null', output: '/dev/null' };
            const subtasks: SubtaskConfig[] = [
                { id: 1, score: 40, cases: [testcase, testcase] },
                { id: 2, score: 30, cases: [testcase, testcase] },
                { id: 3, score: 30, if: [1], cases: [testcase] },
            ];
            const config = await readCases(__dirname, { subtasks }, {
                trusted: true,
                next() {},
                isSelfSubmission: false,
                key: '',
                lang: 'cpp',
            });

            const events: string[] = [];
            const startedCases: number[] = [];
            const nextAfterError: Partial<JudgeResultBody>[] = [];
            let ended = false;
            let errorThrown = false;
            let releaseInFlight!: () => void;
            let inFlightStarted!: () => void;
            const inFlightReady = new Promise<void>((resolve) => {
                inFlightStarted = resolve;
            });
            const inFlightGate = new Promise<void>((resolve) => {
                releaseInFlight = resolve;
            });

            const firstErr = new Error('sandbox-boom-first');
            const ctx: Partial<Context> = {
                config,
                meta: { problemOwner: 1 },
                next(body: Partial<JudgeResultBody>) {
                    if (errorThrown) nextAfterError.push(body);
                },
                end() {
                    ended = true;
                },
                startChildSpan(name: string) {
                    const span = trace.getTracer('test').startSpan(name);
                    return Object.assign(span, { [Symbol.dispose]: () => span.end() });
                },
            };

            let flowSettled = false;
            const flowPromise = runFlow(ctx as Context, {
                compile: async () => undefined,
                judgeCase: ({ id }) => async () => {
                    startedCases.push(id);
                    if (id === 1) {
                        await inFlightReady;
                        errorThrown = true;
                        events.push('case1-throw');
                        throw firstErr;
                    }
                    if (id === 2) {
                        events.push('case2-start');
                        inFlightStarted();
                        await inFlightGate;
                        events.push('case2-finish');
                        return { id, subtaskId: 1, status: STATUS.STATUS_ACCEPTED, score: 40, time: 10, memory: 1024, message: '' };
                    }
                    events.push(`case${id}-unexpected`);
                    return { id, subtaskId: 2, status: STATUS.STATUS_ACCEPTED, score: 30, time: 10, memory: 1024, message: '' };
                },
            })
                .then(() => {
                    flowSettled = true;
                    return null;
                })
                .catch((err) => {
                    flowSettled = true;
                    events.push('cleanup-after-runFlow');
                    return err;
                });

            await inFlightReady;
            // Give case 1 time to reject; runFlow MUST stay pending while case 2 is still in-flight!
            await new Promise((resolve) => setTimeout(resolve, 25));
            assert.equal(flowSettled, false, 'runFlow must NOT reject while in-flight task is still running');
            assert.equal(ctx.errored, true);

            releaseInFlight();
            const caught = await flowPromise;
            assert.equal(caught, firstErr);
            assert.equal(ended, false);
            assert.equal(ctx.queue.size, 0);
            assert.equal(ctx.queue.pending, 0);
            assert.deepEqual(nextAfterError, [], 'no ctx.next frames may be emitted after ctx.errored is set');
            assert.deepEqual(startedCases.sort((a, b) => a - b), [1, 2], 'queued cases 3/4/5 must not run after error');
            assert.ok(
                events.indexOf('case2-finish') < events.indexOf('cleanup-after-runFlow'),
                'in-flight task must finish before caller cleanup runs',
            );
        } finally {
            if (prevConfig) require.cache[configPath] = prevConfig;
            else delete require.cache[configPath];
            if (prevFlow) require.cache[flowPath] = prevFlow;
            else delete require.cache[flowPath];
        }
    });
});
