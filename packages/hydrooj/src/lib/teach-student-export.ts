import {
    groupByPta, hasTeachPaperScores, isPlainObject, letterLabel, ptaLabel, storedSetConfigOrNull,
    type TeachExportProblem, type TeachStudentExport, type TeachStudentExportRequest, type TeachStudentExportRoster, type TeachType,
} from '@hydrooj/common';
import type { ObjectId } from 'mongodb';
import { localizedErrorText, ValidationError } from '../error';
import type { Tdoc } from '../interface';
import { withLegacyGradeRead } from '../model/contest';
import { getParticipationMode } from '../model/contest-participation';
import { participantKey, type RoundDoc } from '../model/set-round';
import db from '../service/db';
import { assertTeachPaperCapability, type TeachActor } from './teach-access';
import { loadTeachGradeParticipants, loadTeachParticipants, type TeachParticipant, type TeachParticipantsPayload } from './teach-participants';
import { exportIdentity } from './teach-student-export-content';
import { legacyStudentExports, previewLegacyStudents } from './teach-student-export-legacy';
import { configuredStudentExports } from './teach-student-export-rounds';

type ExportRequest = TeachStudentExportRequest | { kind: 'preview'; round: 'scored'; uids?: never };

export function parseStudentExportRequest(body: unknown): ExportRequest {
    if (!isPlainObject(body) || Object.keys(body).some((key) => !['kind', 'round', 'uids'].includes(key))) {
        throw new ValidationError('body', null, localizedErrorText`导出参数无效。`);
    }
    const { kind, round = 'scored', uids } = body;
    if (kind === 'preview' && round === 'scored' && uids === undefined) return { kind, round };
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

async function previewConfiguredStudents(tdoc: Tdoc, participants: TeachParticipant[]): Promise<TeachStudentExportRoster['students']> {
    if (!participants.length) return [];
    const rows = await db.collection<RoundDoc>('contest.rounds').find({
        domainId: tdoc.domainId, tid: tdoc.docId, participantKey: { $in: participants.map(({ uid }) => participantKey(uid)) },
    }, { projection: { participantKey: 1, state: 1 } }).sort({ roundNo: 1 }).toArray();
    const states = new Map<string, RoundDoc['state']>();
    for (const row of rows) {
        if (row.state !== 'open' && row.state !== 'closed') throw new TypeError('teach_export_round_state');
        states.set(row.participantKey, row.state);
    }
    return participants.map((student) => ({
        ...exportIdentity(student), state: states.get(participantKey(student.uid)) ?? 'unstarted',
    }));
}

export async function buildStudentExport(
    domainId: string, actor: TeachActor, type: TeachType, id: ObjectId, request: ExportRequest,
): Promise<TeachStudentExport | (TeachStudentExportRoster & { kind: 'preview' })> {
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
    const individualScore = hasTeachPaperScores(tdoc.rule, config?.settings.codePolicy);
    if (getParticipationMode(tdoc) !== 'individual' || !individualScore) {
        throw new ValidationError('type', null, localizedErrorText`本项导出仅适用于按个人卷面分计分的题目集。`);
    }
    const roster = access.canViewRoster
        ? await loadTeachParticipants(domainId, actor, type, id, 'identity')
        : await loadTeachGradeParticipants(domainId, actor, type, id, 'accounts', undefined, 'identity');
    const { participants, groups } = scopeExportRoster(tdoc, roster, request.uids);
    const now = new Date();
    if (request.kind === 'preview') {
        const students = config
            ? await previewConfiguredStudents(tdoc, participants)
            : await previewLegacyStudents(tdoc, participants, now);
        return { kind: request.kind, title: tdoc.title, groups, students };
    }
    const students = config
        ? await configuredStudentExports(tdoc, config, participants, request, now)
        : await withLegacyGradeRead(tdoc, () => legacyStudentExports(tdoc, participants, request, now));
    // Match the numbering actually shown in the student's workspace.
    for (const student of students) student.problems = numberProblems(student.problems, !config && type === 'oi');
    return { kind: request.kind, round: request.round, title: tdoc.title, exportedAt: new Date().toISOString(), groups, students };
}
