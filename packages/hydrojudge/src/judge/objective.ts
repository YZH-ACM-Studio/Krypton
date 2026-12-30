import assert from 'assert';
import { gradeObjectiveAnswer, STATUS } from '@hydrooj/common';
import { fs, yaml } from '@hydrooj/utils';
import { FormatError } from '../error';
import { Context } from './interface';

export async function judge({ next, end, config, code }: Context) {
    next({ status: STATUS.STATUS_JUDGING, progress: 0 });
    const answer = 'src' in code ? await fs.readFile(code.src, 'utf-8') : 'content' in code ? code.content.toString().replace(/\r\n/g, '\n') : '';
    let answers: Record<string, unknown> = {};
    try {
        answers = yaml.load(answer) as any;
        assert(answers !== null && typeof answers === 'object' && !Array.isArray(answers));
    } catch (e) {
        end({
            status: STATUS.STATUS_WRONG_ANSWER,
            score: 0,
            message: 'Unable to parse answer.',
            time: 0,
            memory: 0,
        });
        return null;
    }
    let totalScore = 0;
    let totalStatus = 0;
    const subtasks = {};
    if (!Object.keys(config.answers).length) throw new FormatError('Invalid standard answer.');
    for (const key in config.answers) {
        const ansInfo = config.answers[key] as [string | string[], number] | Record<string, number>;
        // eslint-disable-next-line ts/no-loop-func
        const report = (status: STATUS, score: number, message: string) => {
            const parts = key.split('-').map(Number);
            const numeric = parts.length === 2 && parts.every((part) => Number.isSafeInteger(part));
            const subtaskId = numeric ? parts[0] : 0;
            const caseId = numeric ? parts[1] : key;
            totalScore += score;
            totalStatus = Math.max(totalStatus, status);
            subtasks[subtaskId] ||= { score: 0, status };
            subtasks[subtaskId].score += score;
            subtasks[subtaskId].status = Math.max(subtasks[subtaskId].status, status);
            next({
                case: {
                    subtaskId,
                    id: caseId,
                    time: 0,
                    memory: 0,
                    status,
                    score,
                    message,
                },
            });
        };
        const raw = Object.hasOwn(answers, key) ? answers[key] : undefined;
        if (raw === undefined || raw === null || raw === '') {
            report(STATUS.STATUS_WRONG_ANSWER, 0, 'No answer');
            continue;
        }
        const isPrimitive = (value: unknown): value is string | number | boolean =>
            typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
        if (Array.isArray(raw)) {
            if (!(ansInfo instanceof Array) || !raw.every(isPrimitive)) {
                report(STATUS.STATUS_WRONG_ANSWER, 0, 'Incorrect');
                continue;
            }
            const grade = gradeObjectiveAnswer(ansInfo, raw.map(String));
            if (grade.outcome === 'correct') report(STATUS.STATUS_ACCEPTED, grade.score, 'Correct');
            else if (grade.outcome === 'partial') {
                report(STATUS.STATUS_WRONG_ANSWER, grade.score, 'Partially Correct');
            } else report(STATUS.STATUS_WRONG_ANSWER, 0, 'Incorrect');
            continue;
        }
        if (!isPrimitive(raw)) {
            report(STATUS.STATUS_WRONG_ANSWER, 0, 'Incorrect');
            continue;
        }
        if (ansInfo instanceof Array) {
            const grade = gradeObjectiveAnswer(ansInfo, raw);
            if (grade.outcome === 'correct') report(STATUS.STATUS_ACCEPTED, grade.score, 'Correct');
            else if (grade.outcome === 'partial') {
                report(STATUS.STATUS_WRONG_ANSWER, grade.score, 'Partially Correct');
            } else report(STATUS.STATUS_WRONG_ANSWER, 0, 'Incorrect');
        } else {
            const usrAns = String(raw).trim();
            if (!Object.hasOwn(ansInfo, usrAns) || !ansInfo[usrAns]) report(STATUS.STATUS_WRONG_ANSWER, 0, 'Incorrect');
            else report(STATUS.STATUS_ACCEPTED, +ansInfo[usrAns] || 0, 'Correct');
        }
    }
    end({
        status: totalStatus,
        score: totalScore,
        time: 0,
        memory: 0,
        subtasks,
    });
    return null;
}
