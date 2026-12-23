import { STATUS } from '@hydrooj/common';
import { fs, parseMemoryMB, parseTimeMS } from '@hydrooj/utils';
import checkers, { type PassInfo } from '../checkers';
import { runQueued } from '../sandbox';
import signals from '../signals';
import { Context } from './interface';

const HACK_SUCCESS_STATUSES = new Set<number>([
    STATUS.STATUS_WRONG_ANSWER,
    STATUS.STATUS_TIME_LIMIT_EXCEEDED,
    STATUS.STATUS_MEMORY_LIMIT_EXCEEDED,
    STATUS.STATUS_OUTPUT_LIMIT_EXCEEDED,
    STATUS.STATUS_RUNTIME_ERROR,
    STATUS.STATUS_FORMAT_ERROR,
]);

export async function judge(ctx: Context) {
    ctx.next({ status: STATUS.STATUS_COMPILING, progress: 0 });
    const [execute, checker, validator, input] = await Promise.all([
        ctx.compile(ctx.lang, ctx.code),
        ctx.compileLocalFile('checker', ctx.config.checker, ctx.config.checker_type),
        ctx.compileLocalFile('validator', ctx.config.validator),
        (async () => {
            const f = await ctx.session.fetchFile(null, { [ctx.files.hack]: '' }, ctx);
            ctx.pushClean(() => fs.unlink(f));
            return f;
        })(),
    ]);
    ctx.next({ status: STATUS.STATUS_JUDGING, progress: 0 });
    await using validateResult = await runQueued(
        validator.execute,
        {
            stdin: { src: input },
            copyIn: validator.copyIn,
            time: parseTimeMS(ctx.config.time || '1s'),
            memory: parseMemoryMB(ctx.config.memory || '256m'),
        },
        `hack.validator[${ctx.rid}]`,
    );
    if (validateResult.status !== STATUS.STATUS_ACCEPTED) {
        const message = `${validateResult.stdout || ''}\n${validateResult.stderr || ''}`.trim();
        return ctx.end({
            status: validateResult.status === STATUS.STATUS_SYSTEM_ERROR ? STATUS.STATUS_SYSTEM_ERROR : STATUS.STATUS_FORMAT_ERROR,
            message,
        });
    }
    const { address_space_limit, process_limit } = ctx.session.getLang(ctx.lang);
    await using res = await runQueued(
        execute.execute,
        {
            stdin: { src: input },
            copyIn: execute.copyIn,
            time: parseTimeMS(ctx.config.time || '1s'),
            memory: parseMemoryMB(ctx.config.memory || '256m'),
            filename: ctx.config.filename,
            cacheStdoutAndStderr: true,
            addressSpaceLimit: address_space_limit,
            processLimit: process_limit,
        },
        `hack[${ctx.rid}]`,
    );
    const { code, signalled, time, memory } = res;
    let { status } = res;
    let message: any = '';
    let nextPass: PassInfo | undefined;
    try {
        if (status === STATUS.STATUS_ACCEPTED) {
            if (time > ctx.config.time) {
                status = STATUS.STATUS_TIME_LIMIT_EXCEEDED;
            } else if (memory > ctx.config.memory * 1024) {
                status = STATUS.STATUS_MEMORY_LIMIT_EXCEEDED;
            } else {
                ({ status, message, nextPass } = await checkers[ctx.config.checker_type]({
                    execute: checker.execute,
                    copyIn: checker.copyIn || {},
                    input: { src: input },
                    output: { content: '' },
                    user_stdout: res.fileIds.stdout ? { fileId: res.fileIds.stdout } : { content: '' },
                    user_stderr: { fileId: res.fileIds.stderr },
                    code: ctx.code,
                    score: 100,
                    detail: ctx.config.detail ?? 'full',
                    env: { ...ctx.env, HYDRO_TESTCASE: '0' },
                }));
            }
        } else if (status === STATUS.STATUS_RUNTIME_ERROR && code) {
            if (code < 32 && signalled) message = signals[code];
            else message = { message: 'Your program returned {0}.', params: [code] };
        }
        if (message) ctx.next({ message });

        let finalStatus: number;
        if (status === STATUS.STATUS_ACCEPTED) {
            finalStatus = STATUS.STATUS_HACK_UNSUCCESSFUL;
        } else if (HACK_SUCCESS_STATUSES.has(status)) {
            finalStatus = STATUS.STATUS_HACK_SUCCESSFUL;
        } else {
            finalStatus = STATUS.STATUS_SYSTEM_ERROR;
        }

        return ctx.end({
            status: finalStatus,
            score: 0,
            time,
            memory,
        });
    } finally {
        await nextPass?.dispose?.();
    }
}
