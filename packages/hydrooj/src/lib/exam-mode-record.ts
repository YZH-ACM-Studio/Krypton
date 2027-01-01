import { effectiveProblemKind, examShowsVerdict, homeworkKindRevealsVerdict } from '@hydrooj/common';
import { clientProblemConfig } from './problem-config';
import { storedSetConfigOrNull } from './set-publication';

type RecordLike = Record<string, any>;

const OBJECTIVE_PROBLEM_KINDS = new Set(['single', 'multi', 'true_false', 'blank', 'subjective']);

export function shouldUseLiveClientRecordCodeOnly({
    clientRequired,
    ongoing,
    contestOwner,
    canEditContest,
    systemAdmin,
    contextualRecordAccess = false,
}: {
    clientRequired: boolean;
    ongoing: boolean;
    contestOwner: boolean;
    canEditContest: boolean;
    systemAdmin: boolean;
    contextualRecordAccess?: boolean;
}) {
    return clientRequired && ongoing && !contestOwner && !canEditContest && !systemAdmin && !contextualRecordAccess;
}

function isObjectiveProblem(pdoc: RecordLike | null | undefined): boolean {
    if (!pdoc || typeof pdoc !== 'object') return false;
    if (typeof pdoc.problemKind === 'string' && OBJECTIVE_PROBLEM_KINDS.has(pdoc.problemKind)) return true;
    return Boolean(pdoc.config && typeof pdoc.config === 'object' && pdoc.config.type === 'objective');
}

function hasExplicitProblemKind(pdoc: RecordLike | null | undefined): boolean {
    if (!pdoc || typeof pdoc !== 'object') return false;
    if (typeof pdoc.problemKind === 'string' && pdoc.problemKind.length > 0) return true;
    return typeof pdoc.config?.type === 'string' && pdoc.config.type.length > 0;
}

function safeObjectiveConfig(config: unknown) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) return { type: 'objective', questions: [] };
    const source = config as RecordLike;
    if (source.answers && typeof source.answers === 'object') {
        return clientProblemConfig({ ...source, type: 'objective' });
    }
    const questions = Array.isArray(source.questions)
        ? source.questions.flatMap((item: unknown) => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
              const q = item as RecordLike;
              if (typeof q.key !== 'string' || !q.key) return [];
              const out: RecordLike = { key: q.key };
              if (typeof q.kind === 'string' && q.kind) out.kind = q.kind;
              if (typeof q.prompt === 'string' && q.prompt) out.prompt = q.prompt;
              if (Array.isArray(q.choices)) out.choices = q.choices.map((choice: unknown) => String(choice ?? ''));
              if (typeof q.score === 'number' && Number.isFinite(q.score)) out.score = q.score;
              if (q.presentation === 'truefalse') out.presentation = 'truefalse';
              return [out];
          })
        : [];
    const options: Record<string, string[]> = {};
    for (const q of questions) {
        if (Array.isArray(q.choices)) options[q.key] = q.choices;
    }
    if (!Object.keys(options).length && source.options && typeof source.options === 'object' && !Array.isArray(source.options)) {
        for (const [key, value] of Object.entries(source.options)) {
            if (Array.isArray(value)) options[key] = value.map((choice) => String(choice ?? ''));
        }
    }
    return {
        type: 'objective',
        questions,
        ...(Object.keys(options).length ? { options } : {}),
    };
}

function minimalProblem(pdoc: RecordLike | null | undefined) {
    if (!pdoc || typeof pdoc !== 'object') return null;
    if (isObjectiveProblem(pdoc)) {
        return {
            docId: pdoc.docId,
            title: pdoc.title,
            ...(typeof pdoc.problemKind === 'string' && pdoc.problemKind ? { problemKind: pdoc.problemKind } : {}),
            config: safeObjectiveConfig(pdoc.config),
        };
    }
    return {
        docId: pdoc.docId,
        title: pdoc.title,
    };
}

function minimalUser(udoc: RecordLike | null | undefined) {
    if (!udoc || typeof udoc !== 'object') return null;
    return {
        _id: udoc._id,
        uname: udoc.uname,
    };
}

function finiteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Exam Mode exposes the source the current route already authorized, plus the
 * overall verdict and explicitly authorized text hints. Per-case output, compiler text, and
 * judge text stay out of the bootstrap. An exam that hides right/wrong omits
 * the verdict on objective/unspecified problems while keeping live verdicts on
 * programming/function records (matching projectLiveExamRecord).
 */
export function buildExamModeRecordCodePayload(body: RecordLike, visibleHints?: Record<string, { hint?: string }>) {
    const rdoc = body?.rdoc;
    if (!rdoc || typeof rdoc !== 'object') throw new TypeError('Exam Mode record payload is missing rdoc');
    if (rdoc.code != null && typeof rdoc.code !== 'string') {
        throw new TypeError('Exam Mode record code must be a string');
    }

    const lang = typeof rdoc.lang === 'string' ? rdoc.lang : '';
    const selectedLang = lang ? body.langs?.[lang] : null;
    const langInfo =
        lang && selectedLang
            ? {
                  [lang]: {
                      ...(typeof selectedLang.display === 'string' ? { display: selectedLang.display } : {}),
                      ...(typeof selectedLang.name === 'string' ? { name: selectedLang.name } : {}),
                  },
              }
            : {};
    const hasInlineCode = typeof rdoc.code === 'string' && rdoc.code.length > 0;
    const hasUploadedCode = typeof rdoc.files?.code === 'string' && rdoc.files.code.length > 0;
    const downloadAvailable =
        typeof body.examRecordDownloadAvailable === 'boolean' ? body.examRecordDownloadAvailable : hasInlineCode || hasUploadedCode;
    const status = finiteNumber(rdoc.status);
    const configured = !!storedSetConfigOrNull(body.tdoc);
    let kindRevealsVerdict = false;
    if (!configured && hasExplicitProblemKind(body.pdoc)) {
        try {
            kindRevealsVerdict = homeworkKindRevealsVerdict(effectiveProblemKind(body.pdoc));
        } catch (error) {
            if (!(error instanceof TypeError)) throw error;
        }
    }
    const statusVisible = configured || kindRevealsVerdict
        ? status !== undefined
        : examShowsVerdict(body.tdoc || {}) && (body.tdoc?.rule !== 'oi' || status !== undefined);
    const score = finiteNumber(rdoc.score);
    const rawJudgeMaxScore = finiteNumber(rdoc.judgeMaxScore);
    const judgeMaxScore = rawJudgeMaxScore !== undefined && rawJudgeMaxScore > 0 ? rawJudgeMaxScore : undefined;
    const time = finiteNumber(rdoc.time);
    const memory = finiteNumber(rdoc.memory);
    const progress = finiteNumber(rdoc.progress);
    const testHints: Record<string, { hint: string }> = {};
    if (statusVisible && visibleHints) {
        for (const [key, item] of Object.entries(visibleHints)) {
            if (item.hint) testHints[key] = { hint: item.hint };
        }
    }

    return {
        tdoc: body.tdoc,
        ...(Object.keys(testHints).length ? { testHints } : {}),
        rdoc: {
            _id: rdoc._id,
            uid: rdoc.uid,
            pid: rdoc.pid,
            lang,
            code: rdoc.code || '',
            ...(configured || statusVisible
                ? {
                      ...(status !== undefined ? { status } : {}),
                      ...(score !== undefined ? { score } : {}),
                      ...(score !== undefined && judgeMaxScore !== undefined ? { judgeMaxScore } : {}),
                      ...(time !== undefined ? { time } : {}),
                      ...(memory !== undefined ? { memory } : {}),
                      ...(progress !== undefined ? { progress } : {}),
                  }
                : {}),
            ...(configured && typeof rdoc.judging === 'boolean' ? { judging: rdoc.judging } : {}),
        },
        pdoc: minimalProblem(body.pdoc),
        udoc: minimalUser(body.udoc),
        langs: langInfo,
        examRecordCodeOnly: true,
        examRecordDownloadAvailable: downloadAvailable,
        examRecordStatusVisible: statusVisible,
    };
}
