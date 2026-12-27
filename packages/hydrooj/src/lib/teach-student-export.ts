import {
    groupByPta, isPlainObject, letterLabel, ptaLabel, storedSetConfigOrNull, TEACH_SCORED_CONTEST_RULES,
    type TeachExportProblem, type TeachStudentExport, type TeachStudentExportRequest, type TeachType,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { getParticipationMode } from '../model/contest-participation';
import { assertTeachPaperCapability, type TeachActor } from './teach-access';
import { loadTeachGradeParticipants, loadTeachParticipants, type TeachParticipantsPayload } from './teach-participants';
import { legacyStudentExports } from './teach-student-export-legacy';
import { configuredStudentExports } from './teach-student-export-rounds';

export function parseStudentExportRequest(body: unknown): TeachStudentExportRequest {
    if (!isPlainObject(body) || Object.keys(body).some((key) => !['kind', 'round', 'uids'].includes(key))) {
        throw new ValidationError('body', null, localizedErrorText`导出参数无效。`);
    }
    const { kind, round = 'scored', uids } = body;
    if (kind !== 'grades' && kind !== 'papers') throw new ValidationError('kind', null, localizedErrorText`导出类型无效。`);
    if (round !== 'scored' && (kind !== 'papers' || round !== 'latest')) {
        throw new ValidationError('round', null, localizedErrorText`成绩单仅支持计分轮，学生答卷还可选最后一次作答。`);
    }
    if (uids === undefined) return { kind, round };
    if (!Array.isArray(uids) || uids.length > 2000 || uids.some((uid) => !Number.isSafeInteger(uid) || uid <= 1)) {
        throw new ValidationError('uids', null, localizedErrorText`请检查本次导出的学生范围。`);
    }
    return { kind, round, uids: [...new Set<number>(uids)] };
}

export function scopeExportRoster(tdoc: Tdoc, roster: TeachParticipantsPayload, uids?: number[]): TeachParticipantsPayload {
    const selected = uids && new Set(uids);
    const audience = tdoc.participantScopeMode === 'groups'
        ? new Set((tdoc.participantGroupIds ?? []).map((id) => id.toHexString())) : null;
    const groupIds = new Set<string>();
    const participants = roster.participants.filter((person) => !selected || selected.has(person.uid)).map((person) => {
        const matched = person.groupIds.filter((id) => !audience || audience.has(id));
        for (const id of matched) groupIds.add(id);
        return { ...person, groupIds: matched };
    });
    if (selected && participants.length !== selected.size) {
        throw new ValidationError('uids', null, localizedErrorText`学生名单已变化，请刷新后重新选择。`);
    }
    return { participants, groups: roster.groups.filter(({ id }) => groupIds.has(id)) };
}

function numberProblems(problems: TeachExportProblem[], useLetters: boolean): TeachExportProblem[] {
    if (useLetters) return problems.map((problem, i) => ({ ...problem, label: letterLabel(i) }));
    return groupByPta(problems).flatMap(({ items, kind }) => items.map((problem, i) => ({ ...problem, label: ptaLabel(kind, i) })));
}

export async function buildStudentExport(
    domainId: string, actor: TeachActor, type: TeachType, id: ObjectId, request: TeachStudentExportRequest,
): Promise<TeachStudentExport> {
    const papers = request.kind === 'papers';
    const { doc, access } = await assertTeachPaperCapability(
        domainId, actor, type, id, papers ? 'export_student_papers' : 'view_grades',
        papers ? '你没有导出本场学生答卷的权限。' : '你没有查看本场成绩的权限。',
    );
    if (type === 'practice' || !('rule' in doc)) {
        throw new ValidationError('type', null, localizedErrorText`练习请使用进度导出。`);
    }
    const tdoc = doc as Tdoc;
    const config = storedSetConfigOrNull(tdoc);
    const individualScore = config ? config.settings.codePolicy !== 'acm'
        : TEACH_SCORED_CONTEST_RULES.includes(tdoc.rule) || tdoc.rule === 'homework' || tdoc.rule === 'ledo';
    if (getParticipationMode(tdoc) !== 'individual' || !individualScore) {
        throw new ValidationError('type', null, localizedErrorText`本项导出仅适用于按个人卷面分计分的题目集。`);
    }
    const roster = access.canViewRoster
        ? await loadTeachParticipants(domainId, actor, type, id)
        : await loadTeachGradeParticipants(domainId, actor, type, id);
    const { participants, groups } = scopeExportRoster(tdoc, roster, request.uids);
    const now = new Date();
    const students = config
        ? await configuredStudentExports(tdoc, config, participants, request, now)
        : await legacyStudentExports(tdoc, participants, request, now);
    // Match the numbering actually shown in the student's workspace.
    for (const student of students) student.problems = numberProblems(student.problems, !config && type === 'oi');
    return { kind: request.kind, round: request.round, title: tdoc.title, exportedAt: new Date().toISOString(), groups, students };
}
