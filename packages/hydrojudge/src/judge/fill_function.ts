/**
 * Structured-code judge adapter — students fill editable regions of a teacher-provided
 * template. The submitted `code` is JSON: `{ regionId -> content }`. We splice
 * the content into `config.template.source` and delegate to the `default` flow.
 *
 * See PRD §1.7 for the visual editor + splicing algorithm.
 */
import {
    addJudgeScores,
    STATUS,
    SubtaskResult,
    SubtaskType,
    gradeProgramFillTextSubmission,
    parseStructuredRegionSubmission,
    spliceStructuredCodeTemplate,
    validateStructuredCodeJudgeConfig,
} from '@hydrooj/common';
import { judge as defaultJudge } from './default';
import { Context } from './interface';
import { judge as runJudge } from './run';

const PRETEST_CONTEST_ID = '000000000000000000000000';

function sumSubtaskMaxScore(subtasks?: readonly { score?: number }[]): number | undefined {
    if (!Array.isArray(subtasks) || !subtasks.length) return undefined;
    let total = 0;
    for (const subtask of subtasks) {
        if (typeof subtask?.score !== 'number' || !Number.isFinite(subtask.score) || subtask.score < 0) return undefined;
        total = addJudgeScores(total, subtask.score);
    }
    return total;
}

export const judge = async (ctx: Context) => {
    const template = (ctx.config as any).template;
    const kind = (ctx.config as any).type === 'function' ? 'function' : 'program_fill';
    try {
        validateStructuredCodeJudgeConfig(ctx.config, kind);
    } catch (error: any) {
        ctx.next({
            status: STATUS.STATUS_JUDGING,
            progress: 0,
        });
        ctx.end({
            status: STATUS.STATUS_FORMAT_ERROR,
            score: 0,
            message: error.message,
            time: 0,
            memory: 0,
        });
        return;
    }
    const textMode = kind === 'program_fill' && (ctx.config as any).mode === 'text';
    const compileJudgeMaxScore = textMode ? 100 : sumSubtaskMaxScore(ctx.config.subtasks);
    const judgeMaxField =
        compileJudgeMaxScore !== undefined && compileJudgeMaxScore > 0 ? { judgeMaxScore: compileJudgeMaxScore } : {};
    const pretest = ctx.request.contest?.toString() === PRETEST_CONTEST_ID;
    if (pretest && textMode) {
        ctx.end({
            status: STATUS.STATUS_FORMAT_ERROR,
            score: 0,
            ...judgeMaxField,
            message: 'program_fill: text mode does not execute pretests',
            time: 0,
            memory: 0,
        });
        return;
    }
    const expectedLang = textMode ? '_' : template.lang;
    if (ctx.lang !== expectedLang) {
        ctx.end({
            status: STATUS.STATUS_FORMAT_ERROR,
            score: 0,
            ...judgeMaxField,
            message: `${kind}: language mismatch (${ctx.lang} != ${expectedLang})`,
            time: 0,
            memory: 0,
        });
        return;
    }

    // The submitted code is JSON: { regionId -> content }
    const rawCode =
        'src' in (ctx.code as any)
            ? null // File-mode submissions are unsupported; structured-code answers are always JSON text.
            : (ctx.code as any).content || '';
    let regionContents: Record<string, string>;
    try {
        regionContents = parseStructuredRegionSubmission(kind, template, rawCode ?? '');
    } catch (e: any) {
        ctx.end({
            status: STATUS.STATUS_FORMAT_ERROR,
            score: 0,
            ...judgeMaxField,
            message: `${kind}: failed to parse submission: ${e.message}`,
            time: 0,
            memory: 0,
        });
        return;
    }

    if (textMode) {
        const grade = gradeProgramFillTextSubmission(ctx.config, rawCode ?? '');
        ctx.next({ status: STATUS.STATUS_JUDGING, progress: 0 });
        const regionMaxScore = 100 / grade.regions.length;
        const subtasks: Record<number, SubtaskResult> = {};
        for (const [index, region] of grade.regions.entries()) {
            const status = region.correct ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER;
            subtasks[index + 1] = { type: SubtaskType.sum, score: region.score, maxScore: regionMaxScore, status };
            ctx.next({
                case: {
                    subtaskId: index + 1,
                    id: 1,
                    time: 0,
                    memory: 0,
                    status,
                    score: region.score,
                    message: region.correct ? 'Correct' : 'Incorrect',
                },
            });
        }
        ctx.end({
            status: grade.correctCount === grade.regions.length ? STATUS.STATUS_ACCEPTED : STATUS.STATUS_WRONG_ANSWER,
            score: grade.score,
            judgeMaxScore: 100,
            time: 0,
            memory: 0,
            subtasks,
        });
        return;
    }

    let splicedSource: string;
    try {
        splicedSource = spliceStructuredCodeTemplate(template, regionContents, kind);
    } catch (e: any) {
        ctx.end({
            status: STATUS.STATUS_FORMAT_ERROR,
            score: 0,
            ...judgeMaxField,
            message: `${kind}: ${e.message}`,
            time: 0,
            memory: 0,
        });
        return;
    }

    // Mutate ctx.code and ctx.lang to point at the spliced full program,
    // then hand off to the default judger. The default judger compiles &
    // runs ctx.code through normal testcases.
    (ctx as any).code = { content: splicedSource };
    (ctx as any).lang = template.lang || ctx.lang;
    if (pretest) await runJudge(ctx);
    else await defaultJudge(ctx);
};
