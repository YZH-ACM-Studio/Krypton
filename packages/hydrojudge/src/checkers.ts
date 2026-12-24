import { DetailType, STATUS } from '@hydrooj/common';
import { FormatError, SystemError } from './error';
import { CopyInFile, runQueued } from './sandbox';
import { parse } from './testlib';

export interface CheckConfig {
    execute: string;
    input: CopyInFile;
    output: CopyInFile;
    user_stdout: CopyInFile;
    user_stderr: CopyInFile;
    code: CopyInFile;
    copyIn: Record<string, CopyInFile>;
    score: number;
    detail: DetailType;
    env?: Record<string, string>;
}

export interface PassInfo {
    input: CopyInFile;
    state?: Record<string, CopyInFile>;
    dispose: () => PromiseLike<any>;
}

type Checker = (config: CheckConfig) => Promise<{
    status: number;
    score: number;
    message: string | { message: string; params?: any[] };
    nextPass?: PassInfo;
}>;

function parseDiffMsg(msg: string) {
    if (!msg.trim()) return '';
    const trimmed = msg.replace(/\r?\n$/, '');
    try {
        if (!trimmed.startsWith('L=')) throw new Error();
        const [meta, u, t] = trimmed.split('\n');
        const lline = meta.split('L=')[1];
        if (lline?.trim() === 'EOF') {
            const next = u.split('EOF on ')[1].split(' ')[0];
            if (next === 'usrout.processed') return { message: 'Standard answer longer than user output.', params: [] };
            if (next === 'answer.processed') return { message: 'User output longer than standard answer.', params: [] };
            return `Unable to parse: ${u}`;
        }
        const lineNum = +lline;
        // Split by token
        const usr = u.trim().split(' ');
        const std = t.trim().split(' ');
        if (std.every((x) => !Number.isNaN(+x))) {
            // Number mode, report length not match
            if (usr.length > std.length) return { message: 'User output longer than standard answer.', params: [] };
            if (usr.length < std.length) return { message: 'Standard answer longer than user output.', params: [] };
        }
        for (let i = 0; i < usr.length; i++) {
            if (usr[i] === std[i]) continue;
            const usrString = usr[i].length > 20 ? `${usr[i].substring(0, 16)}...` : usr[i];
            const stdString = std[i].length > 20 ? `${std[i].substring(0, 16)}...` : std[i];
            return { message: 'On line {0}: Read {1}, expect {2}.', params: [lineNum, usrString, stdString] };
        }
        throw new Error();
    } catch (e) {
        return msg.substring(0, msg.length - 1 <= 30 ? msg.length - 1 : 30);
    }
}

const compareSh = `#!/bin/bash
set -e
exec awk -v mode="$1" '
function emit_diff(lno, ul, al,    lu, la, minl, off, blk, pos, s, e1, e2, su, sa) {
    print "L=" lno
    lu = length(ul)
    la = length(al)
    if (lu <= 1024 && la <= 1024) {
        print ul
        print al
        return
    }
    minl = (lu < la ? lu : la)
    off = 1
    blk = 4096
    while (off + blk - 1 <= minl && substr(ul, off, blk) == substr(al, off, blk)) {
        off += blk
    }
    pos = off
    while (pos <= minl && substr(ul, pos, 1) == substr(al, pos, 1)) {
        pos++
    }
    s = pos
    while (s > 1 && pos - s < 8 && substr(ul, s - 1, 1) != " " && substr(al, s - 1, 1) != " ") {
        s--
    }
    if (pos <= minl) {
        su = substr(ul, s, 64)
        sa = substr(al, s, 64)
        e1 = index(substr(su, pos - s + 1), " ")
        e2 = index(substr(sa, pos - s + 1), " ")
        if (e1 > 0) su = substr(su, 1, pos - s + e1 - 1)
        if (e2 > 0) sa = substr(sa, 1, pos - s + e2 - 1)
        if (su == sa) {
            su = substr(ul, s, 64)
            sa = substr(al, s, 64)
        }
    } else {
        su = substr(ul, s, 128)
        sa = substr(al, s, 128)
    }
    print su
    print sa
}

function read_bz(file, out,    r, line, blanks) {
    blanks = 0
    while ((r = (getline line < file)) > 0) {
        sub(/[ \\t\\r]+$/, "", line)
        if (line == "") {
            blanks++
        } else {
            out["eof"] = 0
            out["blanks"] = blanks
            out["text"] = line
            return 1
        }
    }
    if (r < 0) return -1
    out["eof"] = 1
    out["blanks"] = 0
    out["text"] = ""
    return 0
}

BEGIN {
    ufile = "usrout"
    afile = "answer"
    line_no = 0
    if (mode == "BZ") {
        while (1) {
            ur = read_bz(ufile, u)
            ar = read_bz(afile, a)
            if (ur < 0 || ar < 0) exit 2
            if (u["eof"] && a["eof"]) exit 0
            if (u["eof"]) {
                print "L=EOF"
                print "cmp: EOF on usrout.processed"
                exit 0
            }
            if (a["eof"]) {
                print "L=EOF"
                print "cmp: EOF on answer.processed"
                exit 0
            }
            if (u["blanks"] != a["blanks"]) {
                if (u["blanks"] < a["blanks"]) {
                    emit_diff(line_no + u["blanks"] + 1, u["text"], "")
                } else {
                    emit_diff(line_no + a["blanks"] + 1, "", a["text"])
                }
                exit 0
            }
            line_no += u["blanks"] + 1
            if (u["text"] != a["text"]) {
                emit_diff(line_no, u["text"], a["text"])
                exit 0
            }
        }
    } else {
        while (1) {
            ur = (getline ul < ufile)
            ar = (getline al < afile)
            if (ur < 0 || ar < 0) exit 2
            if (ur == 0 && ar == 0) exit 0
            if (ur == 0) {
                print "L=EOF"
                print "cmp: EOF on usrout.processed"
                exit 0
            }
            if (ar == 0) {
                print "L=EOF"
                print "cmp: EOF on answer.processed"
                exit 0
            }
            line_no++
            sub(/\\r+$/, "", ul)
            sub(/\\r+$/, "", al)
            if (ul != al) {
                emit_diff(line_no, ul, al)
                exit 0
            }
        }
    }
}
'
`;

const getDefaultChecker = (strict: boolean) => async (config: CheckConfig) => {
    const { code, stdout } = await runQueued(`/bin/bash compare.sh${strict ? '' : ' BZ'}`, {
        copyIn: {
            usrout: config.user_stdout,
            answer: config.output,
            ...config.copyIn,
            'compare.sh': { content: compareSh },
        },
        processLimit: 32,
    });
    let status: number;
    let message: any = '';
    if (code) {
        status = STATUS.STATUS_SYSTEM_ERROR;
        message = `Checker returned with status ${code}`;
    } else if (stdout) {
        status = STATUS.STATUS_WRONG_ANSWER;
        if (config.detail === 'full') message = parseDiffMsg(stdout);
    } else status = STATUS.STATUS_ACCEPTED;
    if (typeof message === 'string' && message.length > 1024000) message = '';
    return {
        score: status === STATUS.STATUS_ACCEPTED ? config.score : 0,
        status,
        message,
    };
};

const checkers: Record<string, Checker> = new Proxy(
    {
        default: getDefaultChecker(false),
        strict: getDefaultChecker(true),

        /*
         * argv[1]：输入
         * argv[2]：标准输出
         * argv[3]：选手输出
         * exit code：返回判断结果
         */
        async hustoj(config) {
            const { code, stdout } = await runQueued(`${config.execute} input answer usrout`, {
                copyIn: {
                    usrout: config.user_stdout,
                    answer: config.output,
                    input: config.input,
                    ...config.copyIn,
                },
            });
            const status = code ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_ACCEPTED;
            return {
                status,
                score: status === STATUS.STATUS_ACCEPTED ? config.score : 0,
                message: config.detail === 'full' ? stdout : '',
            };
        },

        /*
         * argv[1]：输入文件
         * argv[2]：选手输出文件
         * argv[3]：标准输出文件
         * argv[4]：单个测试点分值
         * argv[5]：输出最终得分的文件
         * argv[6]：输出错误报告的文件
         */
        async lemon(config) {
            const { files, code } = await runQueued(`${config.execute} input usrout answer ${config.score} score message`, {
                copyIn: {
                    usrout: config.user_stdout,
                    answer: config.output,
                    input: config.input,
                    ...config.copyIn,
                },
                copyOut: ['score?', 'message?'],
                env: config.env,
            });
            if (code) {
                return {
                    score: 0,
                    message: `Checker returned with status ${code}`,
                    status: STATUS.STATUS_SYSTEM_ERROR,
                };
            }
            const score = Math.floor(+files.score) || 0;
            return {
                score,
                message: config.detail === 'full' ? files.message : '',
                status: score === config.score ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
            };
        },

        /*
         * argv[1]：输入
         * argv[2]：选手输出
         * exit code：返回判断结果
         */
        async qduoj(config) {
            const { status, stdout } = await runQueued(`${config.execute} input usrout`, {
                copyIn: {
                    usrout: config.user_stdout,
                    input: config.input,
                    ...config.copyIn,
                },
            });
            const st = status === STATUS.STATUS_ACCEPTED ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER;
            return {
                status: st,
                score: status === STATUS.STATUS_ACCEPTED ? config.score : 0,
                message: config.detail === 'full' ? stdout : '',
            };
        },

        /*
         * input：输入
         * user_out：选手输出
         * answer：标准输出
         * code：选手代码
         * stdout：输出最终得分
         * stderr：输出错误报告
         */
        async syzoj(config) {
            let { status, stdout, stderr } = await runQueued(config.execute, {
                copyIn: {
                    input: config.input,
                    user_out: config.user_stdout,
                    answer: config.output,
                    code: config.code,
                    ...config.copyIn,
                },
            });
            if (status !== STATUS.STATUS_ACCEPTED) throw new SystemError('Checker returned {0}.', [status]);
            const score = +stdout;
            status = score === 100 ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER;
            return { status, score: Math.floor((score * config.score) / 100), message: config.detail === 'full' ? stderr : '' };
        },

        async testlib(config) {
            const {
                stderr, status, code, fileIds, [Symbol.asyncDispose]: dispose,
            } = await runQueued(`${config.execute} /w/in /w/user_out /w/answer`, {
                copyIn: {
                    in: config.input,
                    user_out: config.user_stdout,
                    answer: config.output,
                    user_code: config.code,
                    ...config.copyIn,
                },
                env: config.env,
                copyOutCached: ['nextpass.in?', 'state.txt?'],
            });
            let handedOff = false;
            try {
                if ([STATUS.STATUS_SYSTEM_ERROR, STATUS.STATUS_TIME_LIMIT_EXCEEDED, STATUS.STATUS_MEMORY_LIMIT_EXCEEDED].includes(status)) {
                    const message = {
                        [STATUS.STATUS_SYSTEM_ERROR]: stderr,
                        [STATUS.STATUS_TIME_LIMIT_EXCEEDED]: 'Checker Time Limit Exceeded',
                        [STATUS.STATUS_MEMORY_LIMIT_EXCEEDED]: 'Checker Memory Limit Exceeded',
                    }[status];
                    return {
                        status: STATUS.STATUS_SYSTEM_ERROR,
                        score: 0,
                        message,
                    };
                }
                if (status === STATUS.STATUS_RUNTIME_ERROR && !stderr?.trim()) {
                    return {
                        status: STATUS.STATUS_SYSTEM_ERROR,
                        score: 0,
                        message: `Checker exited with code ${code}`,
                    };
                }
                const result = parse(stderr, config.score, config.detail);
                if (result.status === STATUS.STATUS_ACCEPTED && fileIds?.['nextpass.in']) {
                    handedOff = true;
                    return {
                        ...result,
                        nextPass: {
                            input: { fileId: fileIds['nextpass.in'] },
                            state: fileIds['state.txt'] ? { 'state.txt': { fileId: fileIds['state.txt'] } } : undefined,
                            dispose: () => dispose?.() ?? Promise.resolve(),
                        },
                    };
                }
                return result;
            } finally {
                if (!handedOff) await dispose?.();
            }
        },

        // https://www.kattis.com/problem-package-format/spec/2023-07-draft.html#output-validator
        async kattis(config) {
            const {
                files, fileIds, code, [Symbol.asyncDispose]: dispose,
            } = await runQueued(`${config.execute} input answer_file feedback_dir`, {
                copyIn: {
                    input: config.input,
                    answer_file: config.output,
                    'feedback_dir/placeholder': { content: '' },
                    ...config.copyIn,
                },
                stdin: config.user_stdout,
                env: config.env,
                copyOut: [
                    'feedback_dir/score.txt?',
                    'feedback_dir/judgemessage.txt?',
                    'feedback_dir/teammessage.txt?',
                    'feedback_dir/judgeerror.txt?',
                ],
                copyOutCached: [
                    'feedback_dir/nextpass.in?',
                    'feedback_dir/state.txt?',
                ],
            });
            let handedOff = false;
            try {
                const status = code === 42 ? STATUS.STATUS_ACCEPTED : code === 43 ? STATUS.STATUS_WRONG_ANSWER : STATUS.STATUS_SYSTEM_ERROR;

                const score = status === STATUS.STATUS_ACCEPTED ? config.score : +files['feedback_dir/score.txt'] || 0;

                const message =
                    status === STATUS.STATUS_SYSTEM_ERROR
                        ? files['feedback_dir/judgeerror.txt'] || `Checker exited with code ${code}`
                        : config.detail === 'full'
                          ? files['feedback_dir/teammessage.txt'] || files['feedback_dir/judgemessage.txt'] || ''
                          : '';

                if (status === STATUS.STATUS_ACCEPTED && fileIds?.['feedback_dir/nextpass.in']) {
                    handedOff = true;
                    return {
                        status,
                        score,
                        message,
                        nextPass: {
                            input: { fileId: fileIds['feedback_dir/nextpass.in'] },
                            state: fileIds['feedback_dir/state.txt']
                                ? { 'feedback_dir/state.txt': { fileId: fileIds['feedback_dir/state.txt'] } }
                                : undefined,
                            dispose: () => dispose?.() ?? Promise.resolve(),
                        },
                    };
                }

                return { status, score, message };
            } finally {
                if (!handedOff) await dispose?.();
            }
        },
    },
    {
        get(self, key) {
            if (!self[key]) throw new FormatError('Unknown checker type {0}', [key]);
            return self[key];
        },
    },
);

export default checkers;
