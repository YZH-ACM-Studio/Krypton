/**
 * HTTP handlers + route registration for krypton-tasks.
 *
 * Routes (templates are consumed by ui-next/src/pages/resolver.tsx):
 *   GET  /tasks                       tasks_center.html
 *   GET  /tasks/my                    tasks_my.html
 *   GET  /tasks/:tid                  tasks_detail.html
 *   POST /tasks/:tid/claim
 *   POST /tasks/assignments/:aid/cancel
 *   POST /tasks/assignments/:aid/recheck
 *
 *   GET  /admin/tasks                 admin_tasks.html
 *   POST /admin/tasks                 (create)
 *   GET  /admin/tasks/create          admin_tasks_edit.html  (empty form)
 *   GET  /admin/tasks/:tid/edit       admin_tasks_edit.html
 *   POST /admin/tasks/:tid/edit
 *   POST /admin/tasks/:tid/delete
 *   POST /admin/tasks/:tid/clone
 *   GET  /admin/tasks/:tid/assign     admin_tasks_assign.html
 *   POST /admin/tasks/:tid/assign     (single uid or group/school bulk)
 *   POST /admin/tasks/:tid/override   (toggle one point's completed flag)
 *   GET  /admin/tasks/:tid/stats      admin_tasks_stats.html (with CSV export ?format=csv)
 *
 *   GET  /admin/tasks/scores          admin_tasks_scores.html (tabbed)
 *   POST /admin/tasks/scores/pat      (add/update)
 *   POST /admin/tasks/scores/pat/import
 *   POST /admin/tasks/scores/pat/delete
 *   (… same for gplt, csp, cacc)
 *   GET  /admin/tasks/settings        admin_tasks_settings.html
 *   POST /admin/tasks/settings
 */
import {
    localizeError,
    localizedErrorText,
    Context,
    DocumentModel,
    ForbiddenError,
    Handler,
    NotFoundError,
    ObjectId,
    OplogModel,
    param,
    PRIV,
    ProblemModel,
    requireAuthToken,
    resolveStaffSchoolScope,
    TrainingModel,
    Types,
    UserModel,
    ValidationError,
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    parseGroupIdList,
} from 'hydrooj';
import type { Filter, LocalizedErrorText } from 'hydrooj';
import { userBindModel } from '@hydrooj/krypton-userbind';
import { canCreateTask, canManageAllTasks, canModifyTask } from './auth';
import {
    CACC_AWARD_LABELS,
    CACC_STAGE_LABELS,
    decideCaccImport,
    isCaccStage,
    isCaccYear,
    parseCaccAward,
    parseCaccStage,
    parseCaccYear,
} from './cacc';
import { assignmentsColl, caccScoreColl, cspScoreColl, gpltScoreColl, patScoreColl, tasksColl } from './db';
import {
    computeAssignGroupRequestFingerprint,
    taskModel,
    TaskAssignConflictError,
    TaskAssignGroupOpConflictError,
    TaskAssignmentTransitionError,
} from './model';
import { createTaskBatchCache, isLivePreset, listTagAcCountOptions, presetSummaries, validateTagAcCountGraph } from './presets';
import { buildTaskStatsCsv, defaultTaskGroupName } from './stats-export';
import type {
    AdmissionMode,
    GpltLevel,
    PatLevel,
    PatSeason,
    StoredTask,
    TaskAccess,
    TaskAssignCommitExpectation,
    TaskAssignCommitResult,
    TaskAssignCreatedGroupSummary,
    TaskAssignGroupErrorInfo,
    TaskAssignGroupOpDoc,
    TaskAssignGroupOpSummary,
    TaskAssignGroupOpView,
    TaskAssignGroupPartialResult,
    TaskAssignGroupEligibility,
    TaskAssignMode,
    TaskAssignPreviewParticipant,
    TaskAssignPreviewResult,
    TaskAssignSkippedItem,
    TaskAssignSkippedSummary,
    TaskAssignSkipReasonCode,
    TaskAssignStudentSearchItem,
    TaskAssignmentDoc,
    TaskDoc,
    TaskGraph,
    TaskGraphEdge,
    TaskGraphNode,
} from './types';
import { emptyTaskGraph } from './types';

// ─── Helpers ──────────────────────────────────────────────────────────────

const STATS_FILTER_STATUSES = new Set(['pending', 'qualified', 'admitted', 'completed']);

async function loadTaskDirectoryCatalog(domainId: string): Promise<{ schools: unknown[]; userGroups: unknown[] }> {
    const [schools, userGroups] = await Promise.all([
        userBindModel.listSchools(domainId),
        userBindModel.listUserGroups(domainId),
    ]);
    return { schools, userGroups };
}

function taskNotFound() {
    return localizeError(new NotFoundError('任务不存在'), '任务不存在');
}

function assignmentNotFound() {
    return localizeError(new NotFoundError('分配不存在'), '分配不存在');
}

function stayValidation(reason: LocalizedErrorText): never {
    throw new ValidationError('studentId', null, reason);
}

function scalarBatchFailureReason(value: unknown): string {
    if (typeof value !== 'string') throw new TypeError('Candidate-pool batch failure reason must be a string');
    // Residual `{n}` tokens in interpolated params fail-close as unresolved placeholders.
    return value.replace(/\{(\d+)\}/g, '[$1]');
}

function assertCanCreateTasks(user: { hasPerm(p: bigint): boolean; hasPriv(p: number): boolean }) {
    if (!canCreateTask(user)) throw new ForbiddenError();
}

function parsePosition(p: any): { x: number; y: number } {
    if (!p || typeof p !== 'object') return { x: 0, y: 0 };
    return {
        x: Number.isFinite(+p.x) ? +p.x : 0,
        y: Number.isFinite(+p.y) ? +p.y : 0,
    };
}

/**
 * Parse a task graph from JSON.
 *
 * Enforces invariants:
 *  - Exactly one `start` and one `end` node (auto-inserted if missing).
 *  - Task nodes must carry `presetId`.
 *  - Edges only between known node ids; self-loops dropped silently.
 *  - Cycles are NOT detected here (evaluator's visited-set is tolerant);
 *    a future pass could reject them as a separate validation step.
 */
function parseTaskGraphJson(json: string): TaskGraph {
    if (!json) return emptyTaskGraph();
    let parsed: any;
    try {
        parsed = JSON.parse(json);
    } catch {
        throw new ValidationError('graph', null, localizedErrorText`JSON 格式错误`);
    }
    if (!parsed || typeof parsed !== 'object') return emptyTaskGraph();

    const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
    const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
    const nodes: TaskGraphNode[] = [];
    let sawStart = false;
    let sawEnd = false;
    for (const n of rawNodes) {
        if (!n || typeof n !== 'object') continue;
        const type = n.type === 'start' || n.type === 'end' || n.type === 'task' ? n.type : null;
        if (!type) continue;
        if (type === 'start') {
            if (sawStart) continue;
            sawStart = true;
            nodes.push({
                id: String(n.id || 'start'),
                type: 'start',
                position: parsePosition(n.position),
            });
            continue;
        }
        if (type === 'end') {
            if (sawEnd) continue;
            sawEnd = true;
            nodes.push({
                id: String(n.id || 'end'),
                type: 'end',
                position: parsePosition(n.position),
            });
            continue;
        }
        // task
        if (!n.presetId) continue;
        nodes.push({
            id: String(n.id || `t_${Math.random().toString(36).slice(2, 9)}`),
            type: 'task',
            position: parsePosition(n.position),
            presetId: String(n.presetId),
            name: String(n.name || n.presetId),
            params: n.params && typeof n.params === 'object' ? n.params : {},
        });
    }
    if (!sawStart) nodes.unshift({ id: 'start', type: 'start', position: { x: 0, y: 0 } });
    if (!sawEnd) nodes.push({ id: 'end', type: 'end', position: { x: 0, y: 200 } });

    const validIds = new Set(nodes.map((n) => n.id));
    const edges: TaskGraphEdge[] = [];
    for (const e of rawEdges) {
        if (!e || typeof e !== 'object') continue;
        const from = String(e.from || e.source || '');
        const to = String(e.to || e.target || '');
        if (!validIds.has(from) || !validIds.has(to)) continue;
        if (from === to) continue;
        edges.push({
            id: String(e.id || `e_${Math.random().toString(36).slice(2, 9)}`),
            from,
            to,
        });
    }
    return normalizeGraphUserGroupParams({ nodes, edges });
}

function parseAdmissionMode(s: string | undefined): AdmissionMode {
    return s === 'quota' ? 'quota' : 'auto';
}

function readTaskAssignMode(task: Pick<StoredTask, 'assignMode'> | null | undefined): TaskAssignMode {
    if (task?.assignMode === undefined) return 'self_or_admin';
    if (task.assignMode === 'self_or_admin' || task.assignMode === 'admin_only') return task.assignMode;
    throw new ValidationError('assignMode', null, localizedErrorText`任务参与方式配置无效`);
}

function parseAssignModeInput(value: string | undefined): TaskAssignMode | undefined {
    if (value === undefined || value === '') return undefined;
    if (value === 'self_or_admin' || value === 'admin_only') return value;
    throw new ValidationError('assignMode', null, localizedErrorText`任务参与方式无效，请选择允许自行认领或仅管理员指定`);
}

function isTaskAssignConflictError(error: unknown): error is TaskAssignConflictError {
    return typeof TaskAssignConflictError === 'function' && error instanceof TaskAssignConflictError;
}

interface TaskGroupActor {
    _id: number;
    hasPriv(priv: number): boolean;
    parentSchoolId?: ObjectId[];
}

function rejectMissingGroupId(field: string): never {
    // 空值不会让 parseGroupIdList 抛错；用一个非法 token 走它的原句和日志。
    parseGroupIdList(field, ['*']);
    throw new ValidationError(field, null, localizedErrorText`用户组参数无效`);
}

function hexStringOf(value: unknown): string | null {
    if (!value || typeof value !== 'object') return null;
    const toHexString = (value as { toHexString?: unknown }).toHexString;
    if (typeof toHexString !== 'function') return null;
    const hex = toHexString.call(value);
    return typeof hex === 'string' ? hex : null;
}

/** 合法 hex 或 ObjectId。其它值是 ValidationError，不交给会变成 500 的 ObjectId 构造器。 */
function requireGroupId(field: string, value: unknown): ObjectId {
    if (value instanceof ObjectId) return value;
    const hex = hexStringOf(value);
    if (hex !== null) return requireGroupId(field, hex);
    if (typeof value !== 'string') return rejectMissingGroupId(field);
    const ids = parseGroupIdList(field, [value]);
    if (ids.length !== 1) return rejectMissingGroupId(field);
    return ids[0];
}

function readGroupId(field: string, value: unknown): ObjectId | null {
    try {
        return requireGroupId(field, value);
    } catch (error) {
        if (error instanceof ValidationError) return null;
        throw error;
    }
}

function dedupeGroupIds(ids: readonly ObjectId[]): ObjectId[] {
    const seen = new Set<string>();
    const out: ObjectId[] = [];
    for (const id of ids) {
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        out.push(id);
    }
    return out;
}

/**
 * 图节点里的用户组：preset 参数 type 为 user_group，以及 group_membership 在 scope 不是 school 时的 targetId。
 * strict 用于提交值和保存比较用的 previous，非法 id 拒绝。非 strict 只给编辑页目录收集能解析的库存 id。
 */
function graphUserGroupIds(graph: TaskGraph | null | undefined, strict: boolean): ObjectId[] {
    if (!graph || !Array.isArray(graph.nodes)) return [];
    const ids: ObjectId[] = [];
    const seen = new Set<string>();
    const presetMap = new Map(presetSummaries().map((preset) => [preset.id, preset]));
    for (const node of graph.nodes) {
        if (!node || node.type !== 'task' || !node.presetId) continue;
        const preset = presetMap.get(node.presetId);
        if (!preset) continue;
        const params = node.params || {};
        for (const spec of preset.params || []) {
            const value = params[spec.name] ?? spec.default;
            if (value == null || value === '') continue;
            if (node.presetId === 'group_membership' && spec.name === 'targetId') {
                if (params.scope === 'school') continue;
            } else if (spec.type !== 'user_group') continue;
            const id = strict ? requireGroupId('graph', value) : readGroupId('graph', value);
            if (!id) continue;
            const hex = id.toHexString();
            if (seen.has(hex)) continue;
            seen.add(hex);
            ids.push(id);
        }
    }
    return ids;
}

/**
 * 与 graphUserGroupIds(graph, true) 同一批参数。用户组 id 写成小写 hex，删除查询才能命中。
 * 学校 scope 的 targetId 不是用户组，原样保留。未知 preset 不猜测、不抛错。
 */
function normalizeGraphUserGroupParams(graph: TaskGraph): TaskGraph {
    if (!graph || !Array.isArray(graph.nodes)) return graph;
    const presetMap = new Map(presetSummaries().map((preset) => [preset.id, preset]));
    const nodes = graph.nodes.map((node) => {
        if (!node || node.type !== 'task' || !node.presetId) return node;
        const preset = presetMap.get(node.presetId);
        if (!preset) return node;
        const sourceParams = node.params && typeof node.params === 'object' ? node.params : {};
        const params: Record<string, any> = { ...sourceParams };
        let wrote = false;
        for (const spec of preset.params || []) {
            if (node.presetId === 'group_membership' && spec.name === 'targetId') {
                if (sourceParams.scope === 'school') continue;
            } else if (spec.type !== 'user_group') continue;
            const value = sourceParams[spec.name] ?? spec.default;
            if (value == null || value === '') continue;
            params[spec.name] = requireGroupId('graph', value).toHexString();
            wrote = true;
        }
        if (!wrote) return node;
        return { ...node, params };
    });
    return { nodes, edges: graph.edges };
}

/** 复制图的节点、边和 params，保留 ObjectId 引用，不走 JSON。 */
function copyTaskGraph(graph: TaskGraph): TaskGraph {
    const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
    const edges = Array.isArray(graph?.edges) ? graph.edges : [];
    return {
        nodes: nodes.map((node) => {
            if (!node || typeof node !== 'object') return node;
            const copy: TaskGraphNode = { ...node };
            if (node.position && typeof node.position === 'object') copy.position = { ...node.position };
            if (node.params && typeof node.params === 'object') copy.params = { ...node.params };
            return copy;
        }),
        edges: edges.map((edge) => (edge && typeof edge === 'object' ? { ...edge } : edge)),
    };
}

function savedTaskGroupIds(task: TaskDoc | null): ObjectId[] {
    if (!task) return [];
    const ids: ObjectId[] = [];
    if (task.access?.type === 'user_group') {
        const id = readGroupId('access', task.access.targetId);
        if (id) ids.push(id);
    }
    ids.push(...graphUserGroupIds(task.graph, false));
    return dedupeGroupIds(ids);
}

async function assertTaskGroupsForSave(
    domainId: string,
    actor: TaskGroupActor,
    existing: TaskDoc | null,
    access: TaskAccess,
    graph: TaskGraph,
): Promise<void> {
    if (access?.type === 'school') {
        const schools = (await userBindModel.listSchools(domainId)) as Array<{ _id: ObjectId }>;
        const targetHex = access.targetId.toHexString();
        if (!schools.some((school) => objectIdHex(school?._id).trim().toLowerCase() === targetHex)) {
            throw new ValidationError('access', null, localizedErrorText`所选学校不存在或不属于当前域`);
        }
    }
    const nextAccess = access?.type === 'user_group' ? [access.targetId] : [];
    const nextGraph = graphUserGroupIds(graph, true);
    if (!nextAccess.length && !nextGraph.length) return;
    const unrestricted = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (nextAccess.length) {
        const previousId = existing?.access?.type === 'user_group' ? requireGroupId('access', existing.access.targetId) : null;
        await assertGroupsAttachable(domainId, actor, {
            field: 'access',
            previous: previousId ? [previousId] : [],
            next: nextAccess,
            unrestricted,
        });
    }
    if (nextGraph.length) {
        await assertGroupsAttachable(domainId, actor, {
            field: 'graph',
            previous: existing ? graphUserGroupIds(existing.graph, true) : [],
            next: nextGraph,
            unrestricted,
        });
    }
}

async function taskEditorUserGroups(domainId: string, actor: TaskGroupActor, task: TaskDoc | null, directoryGroups: readonly any[]): Promise<any[]> {
    const unrestricted = actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    const [attachable, described] = await Promise.all([
        listAttachableGroups(domainId, actor, { unrestricted }),
        describeGroupRefs(domainId, actor, savedTaskGroupIds(task), { unrestricted }),
    ]);
    const wanted = new Set<string>();
    for (const view of attachable) wanted.add(view._id);
    for (const view of described) wanted.add(view._id);
    const selected: any[] = [];
    const seen = new Set<string>();
    for (const group of directoryGroups) {
        const hex = objectIdHex(group?._id).trim().toLowerCase();
        if (!hex || !wanted.has(hex) || seen.has(hex)) continue;
        seen.add(hex);
        selected.push(group);
    }
    for (const view of described) {
        if (view.state !== 'deleted' || seen.has(view._id)) continue;
        seen.add(view._id);
        // 已保存但目录里没有的组。没有学校文档，不能编造 schoolId。
        selected.push({ _id: new ObjectId(view._id), name: '已删除的组' });
    }
    return selected;
}

function requireSchoolId(field: string, value: unknown): ObjectId {
    if (value instanceof ObjectId) return value;
    const hex = hexStringOf(value);
    if (hex !== null) return requireSchoolId(field, hex);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^[0-9a-fA-F]{24}$/.test(trimmed)) return new ObjectId(trimmed);
    }
    throw new ValidationError(field, null, localizedErrorText`学校参数无效`);
}

function parseTaskAccessJson(json: string): TaskAccess {
    if (!json) return { type: 'public' };
    let parsed: any;
    try {
        parsed = JSON.parse(json);
    } catch {
        return { type: 'public' };
    }
    if (parsed?.type === 'user_group') {
        return { type: 'user_group', targetId: requireGroupId('access', parsed.targetId) };
    }
    if (parsed?.type === 'school') {
        return { type: 'school', targetId: requireSchoolId('access', parsed.targetId) };
    }
    if (parsed?.type === 'grade' && Array.isArray(parsed.years)) {
        const years = parsed.years.map((y: any) => +y).filter((y: number) => Number.isInteger(y) && y >= 1900 && y <= 2099);
        return { type: 'grade', years };
    }
    return { type: 'public' };
}

function parseTagsCsv(csv?: string): string[] {
    if (!csv) return [];
    return csv
        .split(/[,，;；\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 16);
}

function parseCstDateTime(input?: string, boundary: 'start' | 'end' = 'start'): Date | null {
    const value = (input || '').trim();
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        const time = boundary === 'end' ? '23:59:59.999' : '00:00:00.000';
        return new Date(`${value}T${time}+08:00`);
    }
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value)) {
        const withSeconds = value.length === 16 ? `${value}:00` : value;
        return new Date(`${withSeconds}+08:00`);
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function safeLocalRedirect(target: string | undefined, fallback: string): string {
    const value = (target || '').trim();
    if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback;
    return value;
}

function objectIdHex(value: any): string {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (typeof value.toHexString === 'function') return value.toHexString();
    return String(value);
}

function addObjectIdRef(set: Set<string>, value: any) {
    const id = objectIdHex(value).trim();
    if (id && ObjectId.isValid(id)) set.add(id);
}

function addProblemRef(set: Set<number>, value: any) {
    const pid = +value;
    if (Number.isInteger(pid) && pid > 0) set.add(pid);
}

function collectTaskParamRefs(graph: TaskGraph) {
    const refs = {
        contestIds: new Set<string>(),
        homeworkIds: new Set<string>(),
        trainingIds: new Set<string>(),
        problemIds: new Set<number>(),
        schoolIds: new Set<string>(),
        userGroupIds: new Set<string>(),
    };
    const presetMap = new Map(presetSummaries().map((p) => [p.id, p]));
    for (const node of graph.nodes || []) {
        if (node.type !== 'task' || !node.presetId) continue;
        const preset = presetMap.get(node.presetId);
        if (!preset) continue;
        const params = node.params || {};
        for (const spec of preset.params || []) {
            const value = params[spec.name] ?? spec.default;
            if (value == null || value === '') continue;
            if (node.presetId === 'group_membership' && spec.name === 'targetId') {
                if (params.scope === 'school') addObjectIdRef(refs.schoolIds, value);
                else addObjectIdRef(refs.userGroupIds, value);
                continue;
            }
            if (spec.type === 'contest') addObjectIdRef(refs.contestIds, value);
            else if (spec.type === 'homework') addObjectIdRef(refs.homeworkIds, value);
            else if (spec.type === 'training') addObjectIdRef(refs.trainingIds, value);
            else if (spec.type === 'problem') addProblemRef(refs.problemIds, value);
            else if (spec.type === 'school') addObjectIdRef(refs.schoolIds, value);
            else if (spec.type === 'user_group') addObjectIdRef(refs.userGroupIds, value);
        }
    }
    return refs;
}

async function resolveTaskParamRefs(domainId: string, graph: TaskGraph) {
    const refs = collectTaskParamRefs(graph);
    const toObjectIds = (set: Set<string>) => Array.from(set).map((id) => new ObjectId(id));
    const contestIds = toObjectIds(refs.contestIds);
    const homeworkIds = toObjectIds(refs.homeworkIds);
    const trainingIds = toObjectIds(refs.trainingIds);
    const problemIds = [...refs.problemIds];

    const [contestDocs, homeworkDocs, trainingDocs, problems, schools, userGroups] = await Promise.all([
        contestIds.length
            ? DocumentModel.coll
                  .find({ domainId, docType: DocumentModel.TYPE_CONTEST, docId: { $in: contestIds } })
                  .project({ docId: 1, title: 1, beginAt: 1, rule: 1 })
                  .toArray()
            : Promise.resolve([]),
        homeworkIds.length
            ? DocumentModel.coll
                  .find({ domainId, docType: DocumentModel.TYPE_CONTEST, rule: 'homework', docId: { $in: homeworkIds } })
                  .project({ docId: 1, title: 1, beginAt: 1, rule: 1 })
                  .toArray()
            : Promise.resolve([]),
        trainingIds.length
            ? DocumentModel.coll
                  .find({ domainId, docType: DocumentModel.TYPE_TRAINING, docId: { $in: trainingIds } })
                  .project({ docId: 1, title: 1 })
                  .toArray()
            : Promise.resolve([]),
        problemIds.length ? ProblemModel.getMulti(domainId, { docId: { $in: problemIds } }, ['docId', 'pid', 'title']).toArray() : [],
        refs.schoolIds.size || refs.userGroupIds.size ? userBindModel.listSchools(domainId) : Promise.resolve([]),
        refs.userGroupIds.size ? userBindModel.listUserGroups(domainId) : Promise.resolve([]),
    ]);

    const problemsById = new Map(problems.map(({ docId, pid, title }) => [docId, { docId, pid, title }] as const));
    const groupSchoolIds = new Set(userGroups.map((g: any) => objectIdHex(g.schoolId)));
    const docRef = (d: any) => ({
        _id: objectIdHex(d.docId),
        title: d.title || objectIdHex(d.docId),
        beginAt: d.beginAt || null,
        rule: d.rule || '',
    });
    return {
        contests: contestDocs.map(docRef),
        homeworks: homeworkDocs.map(docRef),
        trainings: trainingDocs.map((d: any) => ({ _id: objectIdHex(d.docId), title: d.title || objectIdHex(d.docId) })),
        problems: problemIds.map((id) => problemsById.get(id)).filter(Boolean),
        schools: schools
            .filter((s: any) => refs.schoolIds.has(objectIdHex(s._id)) || groupSchoolIds.has(objectIdHex(s._id)))
            .map((s: any) => ({ _id: objectIdHex(s._id), name: s.name })),
        userGroups: userGroups
            .filter((g: any) => refs.userGroupIds.has(objectIdHex(g._id)))
            .map((g: any) => ({ _id: objectIdHex(g._id), schoolId: objectIdHex(g.schoolId), name: g.name })),
    };
}

type TaskStudent = Awaited<ReturnType<typeof userBindModel.findStudentByUserId>>;
type AssignmentSummary = Pick<TaskAssignmentDoc, 'status' | 'assignedAt'>;
type TaskOrder = Pick<TaskDoc, '_id' | 'title' | 'claimStartAt' | 'claimEndAt' | 'isActive' | 'assignMode'>;

function taskAudience(student: TaskStudent): Filter<StoredTask> {
    const rules: Filter<StoredTask>[] = [{ 'access.type': 'public' }];
    if (student) {
        rules.push({ 'access.type': 'school', 'access.targetId': student.schoolId });
        if (student.groupIds.length) rules.push({ 'access.type': 'user_group', 'access.targetId': { $in: student.groupIds } });
        if (student.enrollmentYear != null) rules.push({ 'access.type': 'grade', 'access.years': student.enrollmentYear });
    }
    return { $or: rules };
}

async function matchesAudience(task: StoredTask, student: TaskStudent) {
    if (task.access.type === 'public') return true;
    return !!(await tasksColl.findOne({ domainId: task.domainId, _id: task._id, ...taskAudience(student) }, { projection: { _id: 1 } }));
}

function taskCenterRank(task: TaskOrder, assignment: AssignmentSummary | undefined, now: Date) {
    if (assignment) return assignment.status === 'completed' ? 4 : 1;
    if (!task.isActive) return 5;
    if (task.assignMode === 'admin_only') return 3;
    if (task.claimStartAt && task.claimStartAt > now) return 2;
    if (task.claimEndAt && task.claimEndAt < now) return 3;
    return 0;
}

const TASK_PAGE_SIZE = 24;

function taskSearch(q: string, tag: string, includeDescription: boolean): Filter<StoredTask> {
    const filter: Filter<StoredTask> = {};
    if (tag) filter.tags = tag;
    if (q) {
        const term = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        filter.$or = includeDescription ? [{ title: term }, { description: term }] : [{ title: term }];
    }
    return filter;
}

// Sort lightweight headers across the visible catalogue. Only load graphs and participant counts for the requested page.
async function taskCenterPage(domainId: string, uid: number, scope: Filter<StoredTask>, page: number, q: string, tag: string) {
    const filter = { $and: [scope, taskSearch(q, tag, true)] };
    const [headers, assignments, tags] = await Promise.all([
        tasksColl.find({ domainId, ...filter })
            .project<TaskOrder>({ title: 1, claimStartAt: 1, claimEndAt: 1, isActive: 1, assignMode: 1 }).sort({ _id: -1 }).toArray(),
        assignmentsColl.find({ domainId, userId: uid, status: { $ne: 'cancelled' } })
            .project<AssignmentSummary & { taskId: ObjectId }>({ _id: 0, taskId: 1, status: 1, assignedAt: 1 }).toArray(),
        tasksColl.distinct('tags', { domainId, ...scope }),
    ]);
    const byTask = new Map(assignments.map(({ taskId, ...summary }) => [taskId.toHexString(), summary]));
    const now = new Date();
    const rank = (row: TaskOrder) => taskCenterRank(row, byTask.get(row._id.toHexString()), now);
    const compareTitle = new Intl.Collator('zh-Hans-CN').compare;
    headers.sort((a, b) => rank(a) - rank(b) || compareTitle(a.title, b.title));
    const pageCount = Math.max(1, Math.ceil(headers.length / TASK_PAGE_SIZE));
    const current = Math.min(pageCount, page);
    const ids = headers.slice((current - 1) * TASK_PAGE_SIZE, current * TASK_PAGE_SIZE).map((row) => row._id);
    const { docs } = await taskModel.listTasks(domainId, { ...filter, _id: { $in: ids } }, 1, TASK_PAGE_SIZE);
    const order = new Map(ids.map((id, index) => [id.toHexString(), index]));
    const tasks = docs.sort((a, b) => order.get(a._id.toHexString())! - order.get(b._id.toHexString())!);
    const assignmentMap: Record<string, AssignmentSummary> = {};
    for (const task of tasks) {
        const key = task._id.toHexString();
        const assignment = byTask.get(key);
        if (assignment) assignmentMap[key] = assignment;
    }
    return { tasks, assignmentMap, tagOptions: tags.sort(), q, tag, page: current, pageCount, count: headers.length };
}

// ─── User-facing handlers ─────────────────────────────────────────────────

class TaskCenterHandler extends Handler {
    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    @param('tag', Types.String, true)
    @param('showInactive', Types.Boolean, true)
    async get({ domainId }: { domainId: string }, page = 1, q = '', tag = '', showInactive = false) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const canManage = canManageAllTasks(this.user);
        const scope = canManage ? {} : taskAudience(await userBindModel.findStudentByUserId(domainId, this.user._id));
        const includeInactive = canManage && showInactive;
        const visible = includeInactive ? scope : { ...scope, isActive: true };
        const result = await taskCenterPage(domainId, this.user._id, visible, page, q.trim(), tag);
        this.response.template = 'tasks_center.html';
        this.response.body = { ...result, canManage, showInactive: includeInactive };
    }
}

async function tasksForAssignments(domainId: string, assignments: TaskAssignmentDoc[]): Promise<Record<string, StoredTask>> {
    if (!assignments.length) return {};
    const ids = new Map(assignments.map(({ taskId }) => [taskId.toHexString(), taskId]));
    const tasks = await tasksColl.find({ domainId, _id: { $in: [...ids.values()] } }).toArray();
    return Object.fromEntries(tasks.map((task) => [task._id.toHexString(), task]));
}

function shouldCheckAssignmentProgress(assignment: TaskAssignmentDoc, task: StoredTask | undefined): boolean {
    if (assignment.status === 'completed') return !!assignment.pendingStayAward;
    if (assignment.status !== 'pending') return false;
    if (assignment.progressUpdatedAt === null) return true;
    return !!task?.isActive && task.graph.nodes.some((node) =>
        node.type === 'task' && node.presetId && isLivePreset(node.presetId) && !assignment.progress?.[node.id]?.overridden,
    );
}

async function loadAssignmentsWithProgress(domainId: string, load: () => Promise<TaskAssignmentDoc[]>, knownTask?: StoredTask) {
    const assignments = await load();
    const tasks = knownTask ? { [knownTask._id.toHexString()]: knownTask } : await tasksForAssignments(domainId, assignments);
    const unchecked = assignments.filter((a) => shouldCheckAssignmentProgress(a, tasks[a.taskId.toHexString()]));
    if (!unchecked.length) return { assignments, tasks };
    if (typeof taskModel.checkAssignmentsBatch === 'function') {
        const result = await taskModel.checkAssignmentsBatch(domainId, unchecked, {
            liveOnlyByAssignment: true,
            concurrency: 8,
            onError(assignment, error) {
                console.error('[krypton-tasks] Progress check failed', { domainId, assignmentId: assignment._id }, error);
            },
        });
        const mergedAssignments = assignments.map((a) => result.updatedById.get(a._id.toHexString()) ?? a);
        return { assignments: mergedAssignments, tasks: { ...tasks, ...result.tasks } };
    }
    for (const { _id, progressUpdatedAt } of unchecked) {
        try {
            await taskModel.checkTaskCompletion(domainId, _id, { liveOnly: progressUpdatedAt !== null });
        } catch (error) {
            console.error('[krypton-tasks] Progress check failed', { domainId, assignmentId: _id }, error);
            throw error;
        }
    }
    return { assignments: await load(), tasks };
}

class TaskMyHandler extends Handler {
    async get({ domainId }: { domainId: string }) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const result = await loadAssignmentsWithProgress(domainId, () => taskModel.getUserAssignments(domainId, this.user._id));
        this.response.template = 'tasks_my.html';
        this.response.body = { ...result, canManage: canManageAllTasks(this.user) };
    }
}

class TaskDetailHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get({ domainId }: { domainId: string }, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        // Recompute current user's progress if any.
        const myAssignment = await taskModel
            .getUserAssignments(domainId, this.user._id, {
                taskId: tid,
                status: { $ne: 'cancelled' },
            })
            .then((rs) => rs[0]);
        const myStudent = await userBindModel.findStudentByUserId(domainId, this.user._id);
        if (!myAssignment && !canModifyTask(this.user, task) && (!task.isActive || !(await matchesAudience(task, myStudent)))) {
            throw taskNotFound();
        }
        let assignment: TaskAssignmentDoc | null = myAssignment ?? null;
        let progress: any = assignment?.progress || {};
        if (assignment && shouldCheckAssignmentProgress(assignment, task)) {
            const batchCache = typeof createTaskBatchCache === 'function' ? createTaskBatchCache() : undefined;
            if (batchCache) {
                batchCache.studentsByUserId.set(`${domainId}:${this.user._id}`, Promise.resolve(myStudent ?? null));
            }
            const r = await taskModel.checkTaskCompletion(domainId, assignment._id, {
                liveOnly: assignment.progressUpdatedAt !== null,
                ...(batchCache ? { batchCache } : {}),
            });
            progress = r.progress;
            assignment = r.assignment ?? await taskModel.getAssignment(domainId, assignment._id);
        }
        const [creator, paramRefs] = await Promise.all([UserModel.getById(domainId, task.createdBy), resolveTaskParamRefs(domainId, task.graph)]);
        const selectedCanonicalTags = new Set(
            task.graph.nodes.flatMap((node) =>
                node.type === 'task' && node.presetId === 'tag_ac_count' && typeof node.params?.tag === 'string' ? [node.params.tag] : [],
            ),
        );
        const tagOptions = selectedCanonicalTags.size
            ? (await listTagAcCountOptions(domainId)).filter((option) => selectedCanonicalTags.has(option.value))
            : [];
        this.response.template = 'tasks_detail.html';
        this.response.body = {
            task,
            assignment,
            progress,
            creatorName: creator?.uname || '系统',
            assignmentCount: task.currentAssignments,
            presets: presetSummaries(tagOptions),
            canManage: canModifyTask(this.user as any, task),
            userEnrollmentYear: myStudent?.enrollmentYear ?? null,
            paramRefs,
        };
    }

    @param('tid', Types.ObjectId)
    async postClaim({ domainId }: { domainId: string }, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        await taskModel.assignTask(domainId, tid, this.user._id, 0, '', async (task) => {
            if (!task.isActive) throw new ValidationError('tid', null, localizedErrorText`任务已停用`);
            if (readTaskAssignMode(task) === 'admin_only') {
                throw new ValidationError('tid', null, localizedErrorText`该任务仅允许管理员指定参与，不支持自行认领`);
            }
            if (!canManageAllTasks(this.user) && task.access.type !== 'public') {
                const student = await userBindModel.findStudentByUserId(domainId, this.user._id);
                if (!(await matchesAudience(task, student))) throw new ValidationError('tid', null, localizedErrorText`无权认领此任务`);
            }
            const now = new Date();
            if (task.claimStartAt && task.claimStartAt > now) throw new ValidationError('tid', null, localizedErrorText`未到认领时间`);
            if (task.claimEndAt && task.claimEndAt < now) throw new ValidationError('tid', null, localizedErrorText`认领已截止`);
        });
        await OplogModel.log(this, 'tasks.claim', { taskId: tid });
        this.response.redirect = this.url('tasks_my');
    }
}

class TaskAssignmentActionHandler extends Handler {
    @param('aid', Types.ObjectId)
    async postCancel({ domainId }: { domainId: string }, aid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        await taskModel.cancelAssignment(domainId, aid, this.user._id);
        await OplogModel.log(this, 'tasks.cancel', { assignmentId: aid });
        this.response.redirect = this.url('tasks_my');
    }

    @param('aid', Types.ObjectId)
    async postRecheck({ domainId }: { domainId: string }, aid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const a = await taskModel.getAssignment(domainId, aid);
        if (!a) throw assignmentNotFound();
        const isManager = canManageAllTasks(this.user as any);
        if (a.userId !== this.user._id && !isManager) {
            throw new ValidationError('aid', null, localizedErrorText`无权重算他人进度`);
        }
        await taskModel.checkTaskCompletion(domainId, aid, { force: isManager });
        this.response.redirect = this.url('tasks_my');
    }
}

// ─── Admin: tasks ─────────────────────────────────────────────────────────

export class AdminTasksListHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    @param('tag', Types.String, true)
    async get({ domainId }: { domainId: string }, page = 1, q = '', tag = '') {
        const canManage = canManageAllTasks(this.user);
        const scope = canManage ? {} : { createdBy: this.user._id };
        const filter = { ...scope, ...taskSearch(q.trim(), tag, false) };
        const [{ docs, count }, tags] = await Promise.all([
            taskModel.listTasks(domainId, filter, page, TASK_PAGE_SIZE),
            tasksColl.distinct('tags', { domainId, ...scope }),
        ]);
        const pageCount = Math.max(1, Math.ceil(count / TASK_PAGE_SIZE));
        const current = Math.min(page, pageCount);
        const tasks = count && page > pageCount ? (await taskModel.listTasks(domainId, filter, current, TASK_PAGE_SIZE)).docs : docs;
        this.response.template = 'admin_tasks.html';
        this.response.body = { tasks, tagOptions: tags.sort(), canManage, q: q.trim(), tag, page: current, pageCount, count };
    }

    @param('tid', Types.ObjectId)
    async postClone({ domainId: _domainId }: { domainId: string }, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        ProblemModel.assertProblemAclDomain(this.user as any, authoritativeDomainId);
        const src = await taskModel.getTask(authoritativeDomainId, tid);
        if (!src) throw taskNotFound();
        if (!canModifyTask(this.user as any, src)) {
            throw taskNotFound();
        }
        await validateTagAcCountGraph(authoritativeDomainId, src.graph, this.user._id);
        const problemIds = Array.from(collectTaskParamRefs(src.graph).problemIds);
        await ProblemModel.assertProblemBankSelection(authoritativeDomainId, problemIds, this.user as any);
        // 复制得到的是新任务，源任务上的组都算新增，previous 必须是空。
        const accessGroupId = src.access?.type === 'user_group' ? requireGroupId('access', src.access.targetId) : null;
        const graphGroupIds = graphUserGroupIds(src.graph, true);
        if (accessGroupId || graphGroupIds.length) {
            const unrestricted = this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
            if (accessGroupId) {
                await assertGroupsAttachable(authoritativeDomainId, this.user, {
                    field: 'access',
                    previous: [],
                    next: [accessGroupId],
                    unrestricted,
                });
            }
            if (graphGroupIds.length) {
                await assertGroupsAttachable(authoritativeDomainId, this.user, {
                    field: 'graph',
                    previous: [],
                    next: graphGroupIds,
                    unrestricted,
                });
            }
        }
        const newId = await taskModel.cloneTask(
            authoritativeDomainId,
            tid,
            this.user._id,
            normalizeGraphUserGroupParams(copyTaskGraph(src.graph)),
        );
        await OplogModel.log(this, 'tasks.clone', { from: tid, to: newId });
        if (newId) this.response.redirect = this.url('admin_tasks_edit', { tid: newId });
        else this.response.redirect = this.url('admin_tasks');
    }

    @param('tid', Types.ObjectId)
    async postDelete({ domainId }: { domainId: string }, tid: ObjectId) {
        const t = await taskModel.getTask(domainId, tid);
        if (!t) throw taskNotFound();
        if (!canModifyTask(this.user as any, t)) {
            throw taskNotFound();
        }
        await taskModel.deleteTask(domainId, tid);
        await OplogModel.log(this, 'tasks.delete', { taskId: tid });
        this.response.redirect = this.url('admin_tasks');
    }
}

export class AdminTasksEditHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId, true)
    async get({ domainId: _domainId }: { domainId: string }, tid?: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        ProblemModel.assertProblemAclDomain(this.user as any, authoritativeDomainId);
        let task: TaskDoc | null = null;
        if (tid) {
            task = await taskModel.getTask(authoritativeDomainId, tid);
            if (!task) throw taskNotFound();
            if (!canModifyTask(this.user as any, task)) {
                throw taskNotFound();
            }
        }
        // Bootstrap small-cardinality picker sources so the right-side editor
        // can use dropdowns (no manual ObjectId entry). Problems are too many
        // to bootstrap — see admin_tasks_api_problems for autocomplete.
        const problemSetClause =
            typeof TrainingModel?.problemSetKindClause === 'function'
                ? TrainingModel.problemSetKindClause()
                : { $or: [{ kind: { $exists: false } }, { kind: null }, { kind: { $in: ['training', 'problem_set'] } }] };
        const [{ schools, userGroups: directoryGroups }, contestDocs, homeworkDocs, trainingDocs, tagOptions] = await Promise.all([
            loadTaskDirectoryCatalog(authoritativeDomainId),
            DocumentModel.coll
                .find({ domainId: authoritativeDomainId, docType: DocumentModel.TYPE_CONTEST })
                .project({ docId: 1, title: 1, beginAt: 1, rule: 1 })
                .sort({ beginAt: -1 })
                .limit(500)
                .toArray(),
            DocumentModel.coll
                .find({
                    domainId: authoritativeDomainId,
                    docType: DocumentModel.TYPE_CONTEST,
                    $or: [
                        { 'setConfig.purpose': 'homework' },
                        { setConfig: { $exists: false }, rule: 'homework' },
                    ],
                })
                .project({ docId: 1, title: 1, beginAt: 1 })
                .sort({ beginAt: -1 })
                .limit(500)
                .toArray(),
            DocumentModel.coll
                .find({ domainId: authoritativeDomainId, docType: DocumentModel.TYPE_TRAINING, ...problemSetClause })
                .project({ docId: 1, title: 1 })
                .limit(500)
                .toArray(),
            listTagAcCountOptions(authoritativeDomainId),
        ]);
        const toRef = (d: any) => ({ _id: d.docId, title: d.title, beginAt: d.beginAt, rule: d.rule });
        const userGroups = await taskEditorUserGroups(authoritativeDomainId, this.user, task, directoryGroups as any[]);
        this.response.template = 'admin_tasks_edit.html';
        this.response.body = {
            task,
            isEdit: !!task,
            presets: presetSummaries(tagOptions),
            schools,
            userGroups,
            contests: contestDocs.map(toRef),
            homeworks: homeworkDocs.map(toRef),
            trainings: trainingDocs.map(toRef),
        };
    }

    @param('tid', Types.ObjectId, true)
    @param('title', Types.Title)
    @param('description', Types.Content, true)
    @param('tags', Types.String, true)
    @param('graph', Types.String, true)
    @param('access', Types.String, true)
    @param('isActive', Types.Boolean, true)
    @param('startDate', Types.String, true)
    @param('endDate', Types.String, true)
    @param('claimStartAt', Types.String, true)
    @param('claimEndAt', Types.String, true)
    @param('maxAssignments', Types.Int, true)
    @param('countsAsStay', Types.Boolean, true)
    @param('admissionMode', Types.String, true)
    @param('quota', Types.Int, true)
    @param('assignMode', Types.String, true)
    async post(
        { domainId: _domainId }: { domainId: string },
        tid: ObjectId | undefined,
        title: string,
        description: string,
        tagsCsv: string,
        graphJson: string,
        accessJson: string,
        isActive: boolean,
        startDate: string,
        endDate: string,
        claimStartAt: string,
        claimEndAt: string,
        maxAssignments: number,
        countsAsStay: boolean,
        admissionMode: string,
        quota: number,
        assignMode?: string,
    ) {
        const authoritativeDomainId = String(this.domain?._id);
        ProblemModel.assertProblemAclDomain(this.user as any, authoritativeDomainId);
        const mode = parseAdmissionMode(admissionMode);
        const parsedAssignMode = parseAssignModeInput(assignMode);
        const data: Partial<TaskDoc> = {
            title,
            description: description || '',
            tags: parseTagsCsv(tagsCsv),
            graph: parseTaskGraphJson(graphJson),
            access: parseTaskAccessJson(accessJson),
            isActive: isActive ?? true,
            startDate: parseCstDateTime(startDate, 'start'),
            endDate: parseCstDateTime(endDate, 'end'),
            claimStartAt: parseCstDateTime(claimStartAt, 'start'),
            claimEndAt: parseCstDateTime(claimEndAt, 'end'),
            maxAssignments: maxAssignments && maxAssignments > 0 ? maxAssignments : null,
            countsAsStay: !!countsAsStay,
            admissionMode: mode,
            quota: mode === 'quota' && quota && quota > 0 ? quota : null,
            ...(parsedAssignMode !== undefined ? { assignMode: parsedAssignMode } : tid ? {} : { assignMode: 'self_or_admin' as const }),
        };
        const problemIds = Array.from(collectTaskParamRefs(data.graph as TaskGraph).problemIds);
        if (tid) {
            const existing = await taskModel.getTask(authoritativeDomainId, tid);
            if (!existing) throw taskNotFound();
            if (!canModifyTask(this.user as any, existing)) {
                throw taskNotFound();
            }
            await validateTagAcCountGraph(authoritativeDomainId, data.graph as TaskGraph, this.user._id);
            const existingProblemIds = Array.from(collectTaskParamRefs(existing.graph).problemIds);
            await ProblemModel.assertProblemBankSelection(authoritativeDomainId, problemIds, this.user as any, existingProblemIds);
            await assertTaskGroupsForSave(authoritativeDomainId, this.user, existing, data.access as TaskAccess, data.graph as TaskGraph);
            // Audit task-level edits so we can correlate "condition tightened
            // on date X" with "user Y suddenly downgraded" later.
            await taskModel.writeAudit({
                domainId: authoritativeDomainId,
                assignmentId: null,
                taskId: tid,
                eventType: 'condition_change',
                adminUid: this.user._id,
                before: {
                    graph: existing.graph,
                    admissionMode: existing.admissionMode,
                    quota: existing.quota,
                    assignMode: readTaskAssignMode(existing),
                },
                after: {
                    graph: data.graph,
                    admissionMode: data.admissionMode,
                    quota: data.quota,
                    assignMode: parsedAssignMode ?? readTaskAssignMode(existing),
                },
                reason: '',
            });
            await taskModel.updateTask(authoritativeDomainId, tid, data);
            await OplogModel.log(this, 'tasks.update', { taskId: tid });
            this.response.redirect = this.url('admin_tasks');
        } else {
            await validateTagAcCountGraph(authoritativeDomainId, data.graph as TaskGraph, this.user._id);
            await ProblemModel.assertProblemBankSelection(authoritativeDomainId, problemIds, this.user as any);
            await assertTaskGroupsForSave(authoritativeDomainId, this.user, null, data.access as TaskAccess, data.graph as TaskGraph);
            const newId = await taskModel.createTask(authoritativeDomainId, this.user._id, data);
            await OplogModel.log(this, 'tasks.create', { taskId: newId });
            this.response.redirect = this.url('admin_tasks');
        }
    }
}

async function runTaskBatch<T extends number | ObjectId>(
    handler: Handler,
    event: string,
    context: Record<string, unknown>,
    targets: T[],
    run: (target: T) => Promise<unknown>,
) {
    for (const [count, target] of targets.entries()) {
        try {
            await run(target);
        } catch (error) {
            const failure = { ...context, count, total: targets.length, failedTarget: target };
            console.error(`[krypton-tasks] ${event} failed`, failure, error);
            await OplogModel.log(handler, `${event}_failed`, failure);
            throw error;
        }
    }
    await OplogModel.log(handler, event, { ...context, count: targets.length });
}

const STUDENT_BATCH_PAGE_SIZE = 1000;
const ASSIGN_PREVIEW_PARTICIPANT_LIMIT = 200;
const ASSIGN_PREVIEW_SKIPPED_ITEM_LIMIT = 50;
const ASSIGN_LOOKUP_CHUNK_SIZE = 1000;

const ASSIGN_SKIP_REASON_LABELS: Record<TaskAssignSkipReasonCode, string> = {
    invalid_uid: 'UID 格式无效',
    user_not_found: 'OJ 账号不存在',
    user_inactive: '账号已停用或无访问权限',
    user_not_in_domain: '账号未加入当前域',
    out_of_scope: '不在你当前可管理的学校范围内',
    unbound_student: '学生尚未绑定 OJ 账号',
};

const ASSIGN_SKIP_REASON_ORDER: readonly TaskAssignSkipReasonCode[] = [
    'unbound_student',
    'out_of_scope',
    'user_not_found',
    'user_inactive',
    'user_not_in_domain',
    'invalid_uid',
];

async function listAllBoundStudentUids(
    domainId: string,
    scopeFilter: { groupId: ObjectId } | { schoolId: ObjectId },
): Promise<number[]> {
    const uids: number[] = [];
    const seen = new Set<number>();
    let skip = 0;
    for (;;) {
        const page = await userBindModel.listStudents(domainId, {
            ...scopeFilter,
            boundOnly: true,
            skip,
            limit: STUDENT_BATCH_PAGE_SIZE,
        });
        const docs = page.docs || [];
        const total = typeof page.total === 'number' ? page.total : null;
        if (!docs.length) {
            if (total !== null && skip < total) {
                throw new ValidationError('targetId', null, localizedErrorText`目标学生列表未完整返回，请重试批量分配`);
            }
            break;
        }
        for (const student of docs) {
            if (student.boundUserId && !seen.has(student.boundUserId)) {
                seen.add(student.boundUserId);
                uids.push(student.boundUserId);
            }
        }
        skip += docs.length;
        if (total !== null) {
            if (skip >= total) break;
        } else if (docs.length < STUDENT_BATCH_PAGE_SIZE) {
            break;
        }
    }
    return uids;
}

async function listAllStudentsInScope(
    domainId: string,
    scopeFilter: { groupId: ObjectId } | { schoolId: ObjectId },
): Promise<Array<{ _id?: ObjectId; schoolId?: ObjectId; studentId?: string; realName?: string; boundUserId?: number | null }>> {
    const rows: Array<{ _id?: ObjectId; schoolId?: ObjectId; studentId?: string; realName?: string; boundUserId?: number | null }> = [];
    let skip = 0;
    for (;;) {
        const page = await userBindModel.listStudents(domainId, {
            ...scopeFilter,
            skip,
            limit: STUDENT_BATCH_PAGE_SIZE,
        });
        const docs = page.docs || [];
        const total = typeof page.total === 'number' ? page.total : null;
        if (!docs.length) {
            if (total !== null && skip < total) {
                throw new ValidationError('selection', null, localizedErrorText`目标学生列表未完整返回，请重试预检或分配`);
            }
            break;
        }
        rows.push(...docs);
        skip += docs.length;
        if (total !== null) {
            if (skip >= total) break;
        } else if (docs.length < STUDENT_BATCH_PAGE_SIZE) {
            break;
        }
    }
    return rows;
}

interface ParsedTaskAssignSelection {
    rawUids: number[];
    invalidUids: string[];
    groupIds: ObjectId[];
    schoolIds: ObjectId[];
}

function parseSchoolIdList(field: string, raw: unknown): ObjectId[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) {
        throw new ValidationError(field, null, localizedErrorText`学校参数格式无效`);
    }
    const seen = new Set<string>();
    const out: ObjectId[] = [];
    for (const item of raw) {
        if (typeof item !== 'string') {
            throw new ValidationError(field, null, localizedErrorText`学校参数格式无效`);
        }
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (!ObjectId.isValid(trimmed) || new ObjectId(trimmed).toHexString() !== trimmed.toLowerCase()) {
            throw new ValidationError(field, null, localizedErrorText`学校参数格式无效`);
        }
        const id = new ObjectId(trimmed);
        const hex = id.toHexString();
        if (seen.has(hex)) continue;
        seen.add(hex);
        out.push(id);
    }
    return out;
}

function parseTaskAssignSelection(raw: unknown): ParsedTaskAssignSelection {
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return { rawUids: [], invalidUids: [], groupIds: [], schoolIds: [] };
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new ValidationError('selection', null, localizedErrorText`参与人选择参数不是有效的 JSON 格式`);
        }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new ValidationError('selection', null, localizedErrorText`参与人选择参数无效`);
    }
    const input = parsed as Record<string, unknown>;
    const rawUids: number[] = [];
    const invalidUids: string[] = [];

    const rawUidsField: unknown = input.uids;
    if (rawUidsField !== undefined) {
        const tokens: unknown[] = Array.isArray(rawUidsField)
            ? rawUidsField
            : typeof rawUidsField === 'string'
              ? rawUidsField.split(/[\s,，;；]+/).filter(Boolean)
              : (() => {
                    throw new ValidationError('selection', null, localizedErrorText`用户 UID 列表格式无效`);
                })();
        for (const token of tokens) {
            if (typeof token === 'number') {
                if (Number.isSafeInteger(token) && token > 0) rawUids.push(token);
                else invalidUids.push(String(token));
            } else if (typeof token === 'string') {
                const trimmed = token.trim();
                if (!trimmed) continue;
                if (/^[1-9]\d*$/.test(trimmed)) {
                    const num = Number(trimmed);
                    if (Number.isSafeInteger(num) && num > 0) {
                        rawUids.push(num);
                        continue;
                    }
                }
                invalidUids.push(trimmed);
            } else if (token !== null && token !== undefined) {
                invalidUids.push(String(token));
            }
        }
    }

    const groupIds = input.groupIds === undefined ? [] : parseGroupIdList('groupIds', input.groupIds as string[]);
    const schoolIds = parseSchoolIdList('schoolIds', input.schoolIds);
    return { rawUids, invalidUids, groupIds, schoolIds };
}

async function resolveAssignSchoolScope(
    domainId: string,
    actor: TaskGroupActor,
    schools: ReadonlyArray<{ _id: ObjectId; name: string; staffUids?: number[] }>,
): Promise<{ unrestricted: boolean; allowedSchoolIds: Set<string> | null }> {
    const unrestricted = typeof actor.hasPriv === 'function' && actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
    if (unrestricted) return { unrestricted: true, allowedSchoolIds: null };
    const scope = await resolveStaffSchoolScope(domainId, actor, { schools: schools as any });
    return { unrestricted: false, allowedSchoolIds: new Set(scope.map((id) => id.toHexString())) };
}

async function batchGetUsers(domainId: string, uids: readonly number[]): Promise<Record<number, any>> {
    const out: Record<number, any> = {};
    for (let offset = 0; offset < uids.length; offset += ASSIGN_LOOKUP_CHUNK_SIZE) {
        const slice = uids.slice(offset, offset + ASSIGN_LOOKUP_CHUNK_SIZE);
        const chunk = await UserModel.getList(domainId, slice);
        Object.assign(out, chunk);
    }
    return out;
}

async function batchGetStudentsByUids(domainId: string, uids: readonly number[]): Promise<Map<number, any>> {
    const out = new Map<number, any>();
    if (!uids.length || typeof userBindModel.findStudentsByUserIds !== 'function') return out;
    for (let offset = 0; offset < uids.length; offset += ASSIGN_LOOKUP_CHUNK_SIZE) {
        const slice = uids.slice(offset, offset + ASSIGN_LOOKUP_CHUNK_SIZE);
        const chunk = await userBindModel.findStudentsByUserIds(domainId, slice);
        for (const uid of slice) {
            const st = chunk[String(uid)];
            if (st) out.set(uid, st);
        }
    }
    return out;
}

function isVirtualUserDoc(udoc: any): boolean {
    return Boolean(udoc && typeof udoc === 'object' && (udoc.isVirtual === true || udoc._udoc?.isVirtual === true));
}

function classifyUserAvailability(udoc: any, uid: number): TaskAssignSkipReasonCode | null {
    if (!udoc || udoc._id !== uid) return 'user_not_found';
    if (isVirtualUserDoc(udoc)) return 'user_inactive';
    if (typeof udoc.priv === 'number' && (udoc.priv & PRIV.PRIV_USER_PROFILE) === 0) return 'user_inactive';
    if (udoc.role === 'guest') return 'user_not_in_domain';
    return null;
}

interface ExpandedTaskAssignTargets {
    selectedUids: number[];
    duplicateInputCount: number;
    sourceCountByUid: Map<number, number>;
    userByUid: Record<number, any>;
    studentByUid: Map<number, any>;
    schoolNameById: Map<string, string>;
    skippedTotal: number;
    skippedSummary: TaskAssignSkippedSummary[];
    skippedItems: TaskAssignSkippedItem[];
    skippedItemsTruncated: boolean;
    skippedSignature: string[];
    groupEligibility: TaskAssignGroupEligibility;
}

async function expandTaskAssignTargets(
    domainId: string,
    actor: TaskGroupActor,
    parsed: ParsedTaskAssignSelection,
): Promise<ExpandedTaskAssignTargets> {
    const schools = (await userBindModel.listSchools(domainId)) as Array<{ _id: ObjectId; name: string; staffUids?: number[] }>;
    const schoolById = new Map<string, { _id: ObjectId; name: string; staffUids?: number[] }>();
    const schoolNameById = new Map<string, string>();
    for (const s of schools) {
        const hex = objectIdHex(s._id);
        schoolById.set(hex, s);
        schoolNameById.set(hex, s.name);
    }

    const { unrestricted, allowedSchoolIds } = await resolveAssignSchoolScope(domainId, actor, schools);

    if (parsed.groupIds.length > 0) {
        await assertGroupsAttachable(domainId, actor, {
            field: 'groupIds',
            previous: [],
            next: parsed.groupIds,
            unrestricted,
        });
    }

    for (const schoolId of parsed.schoolIds) {
        const hex = schoolId.toHexString();
        const school = schoolById.get(hex);
        if (!school) {
            throw new ValidationError('schoolIds', null, localizedErrorText`所选学校不存在或不属于当前域`);
        }
        if (!unrestricted && (!allowedSchoolIds || !allowedSchoolIds.has(hex))) {
            throw new ValidationError(
                'schoolIds',
                null,
                localizedErrorText`你无权按学校「${school.name}」批量分配任务，只能选择所属学校`,
            );
        }
    }

    const sourceCountByUid = new Map<number, number>();
    const studentFromRosterByUid = new Map<number, any>();
    const unboundByKey = new Map<string, { studentId: string }>();
    let rawUidEntries = 0;

    const recordCandidateUid = (uid: number) => {
        rawUidEntries += 1;
        sourceCountByUid.set(uid, (sourceCountByUid.get(uid) || 0) + 1);
    };

    for (const uid of parsed.rawUids) {
        recordCandidateUid(uid);
    }

    for (const groupId of parsed.groupIds) {
        const rows = await listAllStudentsInScope(domainId, { groupId });
        const seenInGroup = new Set<number>();
        for (const student of rows) {
            if (typeof student.boundUserId === 'number' && Number.isSafeInteger(student.boundUserId) && student.boundUserId > 0) {
                if (!seenInGroup.has(student.boundUserId)) {
                    seenInGroup.add(student.boundUserId);
                    recordCandidateUid(student.boundUserId);
                }
                if (!studentFromRosterByUid.has(student.boundUserId)) {
                    studentFromRosterByUid.set(student.boundUserId, student);
                }
            } else {
                const key = student._id ? objectIdHex(student._id) : `${objectIdHex(student.schoolId)}:${student.studentId || ''}`;
                if (!unboundByKey.has(key)) {
                    unboundByKey.set(key, { studentId: String(student.studentId || '') });
                }
            }
        }
    }

    for (const schoolId of parsed.schoolIds) {
        const rows = await listAllStudentsInScope(domainId, { schoolId });
        const seenInSchool = new Set<number>();
        for (const student of rows) {
            if (typeof student.boundUserId === 'number' && Number.isSafeInteger(student.boundUserId) && student.boundUserId > 0) {
                if (!seenInSchool.has(student.boundUserId)) {
                    seenInSchool.add(student.boundUserId);
                    recordCandidateUid(student.boundUserId);
                }
                if (!studentFromRosterByUid.has(student.boundUserId)) {
                    studentFromRosterByUid.set(student.boundUserId, student);
                }
            } else {
                const key = student._id ? objectIdHex(student._id) : `${objectIdHex(student.schoolId)}:${student.studentId || ''}`;
                if (!unboundByKey.has(key)) {
                    unboundByKey.set(key, { studentId: String(student.studentId || '') });
                }
            }
        }
    }

    const candidateUids = Array.from(sourceCountByUid.keys()).sort((a, b) => a - b);
    const duplicateInputCount = Math.max(0, rawUidEntries - candidateUids.length);
    const missingStudentLookupUids = candidateUids.filter((uid) => !studentFromRosterByUid.has(uid));

    const [userByUid, lookedUpStudents] = await Promise.all([
        batchGetUsers(domainId, candidateUids),
        batchGetStudentsByUids(domainId, missingStudentLookupUids),
    ]);
    const studentByUid = new Map<number, any>(studentFromRosterByUid);
    for (const [uid, student] of lookedUpStudents.entries()) {
        studentByUid.set(uid, student);
    }

    const skippedCounts = new Map<TaskAssignSkipReasonCode, number>();
    const skippedItems: TaskAssignSkippedItem[] = [];
    let skippedItemsTruncated = false;

    const addSkipped = (code: TaskAssignSkipReasonCode, displayLabel: string, uid?: number) => {
        skippedCounts.set(code, (skippedCounts.get(code) || 0) + 1);
        if (skippedItems.length < ASSIGN_PREVIEW_SKIPPED_ITEM_LIMIT) {
            skippedItems.push({
                code,
                label: ASSIGN_SKIP_REASON_LABELS[code],
                ...(uid !== undefined ? { uid } : {}),
                displayLabel,
            });
        } else {
            skippedItemsTruncated = true;
        }
    };

    for (const rawInvalid of parsed.invalidUids) {
        addSkipped('invalid_uid', `输入项「${rawInvalid.slice(0, 32)}」`);
    }
    for (const unbound of unboundByKey.values()) {
        addSkipped('unbound_student', unbound.studentId ? `未绑定学生（学号 ${unbound.studentId}）` : '未绑定学生档案');
    }

    const selectedUids: number[] = [];
    for (const uid of candidateUids) {
        const udoc = userByUid[uid];
        const unavailableReason = classifyUserAvailability(udoc, uid);
        if (unavailableReason) {
            const label = udoc && udoc._id === uid && udoc.uname ? `${udoc.uname}（UID ${uid}）` : `UID ${uid}`;
            addSkipped(unavailableReason, label, uid);
            continue;
        }
        if (!unrestricted) {
            const student = studentByUid.get(uid);
            const studentSchoolHex = student?.schoolId ? objectIdHex(student.schoolId) : '';
            if (!student || !studentSchoolHex || !allowedSchoolIds || !allowedSchoolIds.has(studentSchoolHex)) {
                addSkipped('out_of_scope', `UID ${uid}`, uid);
                continue;
            }
        }
        selectedUids.push(uid);
    }

    const skippedSummary: TaskAssignSkippedSummary[] = [];
    let skippedTotal = 0;
    for (const code of ASSIGN_SKIP_REASON_ORDER) {
        const count = skippedCounts.get(code) || 0;
        if (count > 0) {
            skippedSummary.push({ code, label: ASSIGN_SKIP_REASON_LABELS[code], count });
            skippedTotal += count;
        }
    }
    const skippedSignature = skippedSummary.map((item) => `${item.code}:${item.count}`).sort();

    // Read-only group creation eligibility summary (consumed by TASK.2 without creating groups in TASK.1).
    let unboundInSelection = 0;
    const selectionSchools = new Set<string>();
    for (const uid of selectedUids) {
        const student = studentByUid.get(uid);
        const sid = student?.schoolId ? objectIdHex(student.schoolId) : '';
        if (!student || !sid) {
            unboundInSelection += 1;
        } else {
            selectionSchools.add(sid);
        }
    }
    const allBound = selectedUids.length > 0 && unboundInSelection === 0;
    const singleSchool = allBound && selectionSchools.size === 1;
    const singleSchoolId = singleSchool ? Array.from(selectionSchools)[0] : null;
    const groupEligibility: TaskAssignGroupEligibility = {
        canCreateGroupPrivilege: unrestricted,
        allBound,
        unboundCount: unboundInSelection,
        singleSchool,
        schoolId: singleSchoolId,
        schoolName: singleSchoolId ? schoolNameById.get(singleSchoolId) ?? null : null,
        schoolCount: selectionSchools.size,
        eligible: unrestricted && allBound && singleSchool,
    };

    return {
        selectedUids,
        duplicateInputCount,
        sourceCountByUid,
        userByUid,
        studentByUid,
        schoolNameById,
        skippedTotal,
        skippedSummary,
        skippedItems,
        skippedItemsTruncated,
        skippedSignature,
        groupEligibility,
    };
}

async function buildTaskAssignPreview(
    domainId: string,
    tid: ObjectId,
    actor: TaskGroupActor & { hasPerm(p: bigint): boolean },
    rawSelection: unknown,
): Promise<TaskAssignPreviewResult> {
    const task = await taskModel.getTask(domainId, tid);
    if (!task) throw taskNotFound();
    if (!canModifyTask(actor, task)) throw taskNotFound();

    const parsed = parseTaskAssignSelection(rawSelection);
    const expanded = await expandTaskAssignTargets(domainId, actor, parsed);
    const modelPreview = await taskModel.previewTaskAssignments(domainId, tid, expanded.selectedUids, expanded.skippedSignature);

    const taskIsActive = modelPreview.task.isActive !== false;
    const maxAssignments = modelPreview.maxAssignments;
    const currentAssignments = modelPreview.currentAssignments;
    const newClaimCount = modelPreview.newClaimCount;
    const remainingCapacity = maxAssignments !== null ? Math.max(0, maxAssignments - currentAssignments) : null;
    const projectedAssignments = currentAssignments + newClaimCount;
    const remainingAfterAssign = maxAssignments !== null ? maxAssignments - projectedAssignments : null;
    const exceedsMaxAssignments = maxAssignments !== null && newClaimCount > 0 && projectedAssignments > maxAssignments;
    const overCapacityBy = exceedsMaxAssignments ? projectedAssignments - maxAssignments! : 0;

    const blockingReasons: string[] = [];
    if (!taskIsActive) {
        blockingReasons.push('当前任务已停用，无法分配参与人，请先启用任务后再操作。');
    }
    if (modelPreview.selectedUids.length === 0) {
        blockingReasons.push('本次选择没有可分配的有效学生，请调整参与人名单后再试。');
    }
    if (exceedsMaxAssignments) {
        blockingReasons.push(
            `本次实际新增 ${newClaimCount} 人，分配后有效认领数将达到 ${projectedAssignments} 人，超过任务认领上限 ${maxAssignments} 人（当前剩余 ${remainingCapacity} 个名额）。系统不会自动截断名单，请调整参与人或提高认领上限后再确认。`,
        );
    }

    const previewSlice = modelPreview.selectedUids.slice(0, ASSIGN_PREVIEW_PARTICIPANT_LIMIT);
    const participants: TaskAssignPreviewParticipant[] = previewSlice.map((uid) => {
        const udoc = expanded.userByUid[uid];
        const student = expanded.studentByUid.get(uid);
        const sid = student?.schoolId ? objectIdHex(student.schoolId) : null;
        return {
            uid,
            uname: udoc?.uname || `uid:${uid}`,
            studentId: student?.studentId || '',
            realName: student?.realName || '',
            schoolId: sid,
            schoolName: sid ? expanded.schoolNameById.get(sid) ?? null : null,
            bound: !!student,
            action: modelPreview.actionByUid.get(uid) || 'new',
            currentStatus: modelPreview.statusByUid.get(uid) ?? null,
            sourceCount: expanded.sourceCountByUid.get(uid) || 1,
        };
    });

    return {
        taskId: tid.toHexString(),
        taskTitle: modelPreview.task.title,
        taskIsActive,
        assignMode: readTaskAssignMode(modelPreview.task),
        admissionMode: modelPreview.task.admissionMode,
        admissionQuota: modelPreview.task.admissionMode === 'quota' ? (modelPreview.task.quota ?? null) : null,
        selectedUids: modelPreview.selectedUids,
        selectedCount: modelPreview.selectedUids.length,
        duplicateInputCount: expanded.duplicateInputCount,
        alreadyAdminCount: modelPreview.alreadyAdminCount,
        upgradeFromSelfClaimCount: modelPreview.upgradeFromSelfClaimCount,
        alreadyParticipatingCount: modelPreview.alreadyAdminCount + modelPreview.upgradeFromSelfClaimCount,
        newClaimCount,
        completedInSelectionCount: modelPreview.completedInSelectionCount,
        currentAssignments,
        maxAssignments,
        remainingCapacity,
        projectedAssignments,
        remainingAfterAssign,
        exceedsMaxAssignments,
        overCapacityBy,
        participants,
        participantsTruncated: modelPreview.selectedUids.length > ASSIGN_PREVIEW_PARTICIPANT_LIMIT,
        skippedTotal: expanded.skippedTotal,
        skippedSummary: expanded.skippedSummary,
        skippedItems: expanded.skippedItems,
        skippedItemsTruncated: expanded.skippedItemsTruncated,
        canCommit: blockingReasons.length === 0,
        blockingReasons,
        previewFingerprint: modelPreview.previewFingerprint,
        expectedCurrentAssignments: currentAssignments,
        expectedMaxAssignments: maxAssignments,
        groupEligibility: expanded.groupEligibility,
    };
}

function parseExpectedMaxAssignments(raw: string | undefined): number | null | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'null') return null;
    if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed);
    return undefined;
}

const ASSIGN_GROUP_OPERATION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const ASSIGN_GROUP_NAME_MAX_LENGTH = 128;

function isTaskAssignGroupOpConflictError(error: unknown): error is TaskAssignGroupOpConflictError {
    return typeof TaskAssignGroupOpConflictError === 'function' && error instanceof TaskAssignGroupOpConflictError;
}

function parseAssignGroupOperationId(raw: string | undefined): string {
    const trimmed = (raw || '').trim();
    if (!trimmed || !ASSIGN_GROUP_OPERATION_ID_RE.test(trimmed)) {
        throw new ValidationError('operationId', null, localizedErrorText`缺少有效的建组操作标识，请刷新页面后重试。`);
    }
    return trimmed;
}

function parseAssignGroupName(raw: string | undefined): string {
    const trimmed = (raw || '').trim();
    if (!trimmed) {
        throw new ValidationError('groupName', null, localizedErrorText`请填写要创建的用户组名称。`);
    }
    if (trimmed.length > ASSIGN_GROUP_NAME_MAX_LENGTH) {
        throw new ValidationError(
            'groupName',
            null,
            localizedErrorText`用户组名称不能超过 ${ASSIGN_GROUP_NAME_MAX_LENGTH} 个字符。`,
        );
    }
    return trimmed;
}

function parseLockedSelectedUids(raw: unknown): number[] | null {
    if (raw === undefined || raw === null) return null;
    let parsed: unknown = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return null;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new ValidationError('selectedUids', null, localizedErrorText`原选中名单参数格式无效，请刷新页面后重试。`);
        }
    }
    if (!Array.isArray(parsed)) {
        throw new ValidationError('selectedUids', null, localizedErrorText`原选中名单参数格式无效，请刷新页面后重试。`);
    }
    const seen = new Set<number>();
    const out: number[] = [];
    for (const item of parsed) {
        const num = typeof item === 'number' ? item : typeof item === 'string' && /^[1-9]\d*$/.test(item.trim()) ? Number(item.trim()) : Number.NaN;
        if (!Number.isSafeInteger(num) || num <= 0) {
            throw new ValidationError('selectedUids', null, localizedErrorText`原选中名单包含无效的用户 UID。`);
        }
        if (!seen.has(num)) {
            seen.add(num);
            out.push(num);
        }
    }
    out.sort((a, b) => a - b);
    return out;
}

function sameSortedUidList(left: readonly number[], right: readonly number[]): boolean {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) return false;
    }
    return true;
}

function computeOpRequestFingerprint(domainId: string, tid: ObjectId, selectedUids: readonly number[], groupName: string): string {
    return computeAssignGroupRequestFingerprint({
        domainId,
        taskId: tid.toHexString(),
        selectedUids,
        groupName,
    });
}

function verifyAssignGroupOpMatch(
    existingOp: TaskAssignGroupOpDoc,
    tid: ObjectId,
    actorUid: number,
    opts: { groupName?: string; selectedUids?: number[] | null } = {},
): string[] {
    const reasons: string[] = [];
    if (existingOp.actorUid !== actorUid) {
        reasons.push('该操作标识由其他管理员发起，当前账号不能复用。');
    }
    if (!existingOp.taskId.equals(tid)) {
        reasons.push('该操作标识绑定于其他任务，不能复用于当前任务。');
    }
    if (opts.groupName !== undefined && existingOp.groupName !== opts.groupName) {
        reasons.push('该操作标识已绑定其他用户组名称，不能修改组名后复用。');
    }
    if (opts.selectedUids !== undefined && opts.selectedUids !== null && !sameSortedUidList(existingOp.selectedUids, opts.selectedUids)) {
        reasons.push('该操作标识已绑定原选中参与人名单，不能携带不同名单复用。');
    }
    const storedFp = computeOpRequestFingerprint(existingOp.domainId, existingOp.taskId, existingOp.selectedUids, existingOp.groupName);
    if (existingOp.requestFingerprint && existingOp.requestFingerprint !== storedFp) {
        reasons.push('该操作记录的请求指纹校验不一致，已拒绝复用。');
    }
    return reasons;
}

function extractErrorReasonText(error: unknown): string {
    if (error && typeof error === 'object') {
        const params = (error as { params?: unknown[] }).params;
        if (Array.isArray(params)) {
            const p2 = params[2];
            if (typeof p2 === 'string' && p2.trim()) return p2.trim();
            if (p2 && typeof p2 === 'object' && 'raw' in p2 && typeof (p2 as { raw?: unknown }).raw === 'string') {
                return String((p2 as { raw: string }).raw).trim();
            }
            const p0 = params[0];
            if (typeof p0 === 'string' && p0.trim()) return p0.trim();
        }
    }
    return error instanceof Error ? error.message.trim() : String(error || '').trim();
}

function classifyAssignGroupError(error: unknown, groupName: string): TaskAssignGroupErrorInfo {
    const errName = error && typeof error === 'object' ? (error as { name?: unknown }).name : '';
    const errParams = error && typeof error === 'object' ? (error as { params?: unknown[] }).params : undefined;
    const rawReason = extractErrorReasonText(error);

    if (errName === 'ValidationError' || error instanceof ValidationError) {
        if (rawReason.includes('Group name already exists') || rawReason.includes('已存在名为') || rawReason.includes('同名')) {
            return {
                code: 'group_name_conflict',
                message: `任务已成功分配，但该学校下已存在名为「${groupName}」的用户组，未能创建用户组。请处理同名冲突后再重试建组。`,
                retryable: true,
            };
        }
        return {
            code: 'group_validation_failed',
            message: rawReason
                ? `任务已成功分配，但创建用户组校验未通过：${rawReason}`
                : '任务已成功分配，但创建用户组校验未通过，请核对学生绑定与同校状态后重试。',
            retryable: true,
        };
    }

    if (Array.isArray(errParams) && errParams[0] === 'Task user group rollback failed') {
        return {
            code: 'group_rollback_failed',
            message: '任务已成功分配，但创建用户组写入失败且自动回滚未完全确认。原有分配与进度已保留，请点击「仅重试建组」核对原操作状态。',
            retryable: true,
        };
    }

    return {
        code: 'group_write_failed',
        message: '任务已成功分配，但创建用户组时写入失败并已回滚。原有分配与进度已保留，请点击「仅重试建组」仅针对原选中名单重试建组。',
        retryable: true,
    };
}

function projectAssignGroupOpView(handler: Handler, op: TaskAssignGroupOpDoc): TaskAssignGroupOpView {
    const createdGroupId = op.createdGroupId ? op.createdGroupId.toHexString() : null;
    return {
        operationId: op.operationId,
        stage: op.stage,
        groupName: op.groupName,
        selectedUids: op.selectedUids,
        selectedCount: op.selectedUids.length,
        assignedSummary: op.assignedSummary,
        createdGroupId,
        createdGroupMemberCount: op.createdGroupMemberCount,
        createdGroupUrl: op.createdGroupId ? handler.url('admin_userbind_group_detail', { groupId: op.createdGroupId }) : null,
        errorCode: op.errorCode,
        errorReason: op.errorReason,
        retryable: op.errorCode !== 'group_reconcile_conflict',
        updatedAt: (op.updatedAt instanceof Date ? op.updatedAt : new Date()).toISOString(),
    };
}

function fallbackAssignedSummary(op: TaskAssignGroupOpDoc): TaskAssignGroupOpSummary {
    return (
        op.assignedSummary ?? {
            total: op.selectedUids.length,
            created: 0,
            upgraded: 0,
            unchanged: op.selectedUids.length,
            currentAssignments: op.selectedUids.length,
            maxAssignments: null,
            remainingCapacity: null,
        }
    );
}

async function respondAssignGroupOperationConflict(
    handler: Handler,
    tid: ObjectId,
    operationId: string,
    reasons: string[],
    wantsJson: boolean,
): Promise<void> {
    await OplogModel.log(handler, 'tasks.assign_group_op_conflict', {
        taskId: tid.toHexString(),
        operationId,
        reasonCount: reasons.length,
    });
    const message = '该操作标识已绑定其他任务、名单或用户组名称，无法复用。请重新预检并重新发起分配。';
    if (wantsJson) {
        handler.response.status = 409;
        handler.response.type = 'application/json';
        handler.response.body = {
            success: false,
            conflict: {
                code: 'operation_conflict',
                message,
                reasons,
            },
        };
        return;
    }
    const reason = scalarBatchFailureReason(reasons[0] || message);
    throw new ValidationError('operationId', null, localizedErrorText`${reason}`);
}

async function completeGroupForAssignOp(
    handler: Handler,
    domainId: string,
    tid: ObjectId,
    op: TaskAssignGroupOpDoc,
    wantsJson: boolean,
): Promise<void> {
    const summary = fallbackAssignedSummary(op);

    const writeSuccessResponse = (createdGroup: TaskAssignCreatedGroupSummary, groupReused: boolean) => {
        if (wantsJson) {
            const payload: TaskAssignCommitResult = {
                success: true,
                taskId: tid.toHexString(),
                selectedUids: op.selectedUids,
                total: summary.total,
                created: summary.created,
                upgraded: summary.upgraded,
                unchanged: summary.unchanged,
                currentAssignments: summary.currentAssignments,
                maxAssignments: summary.maxAssignments,
                remainingCapacity: summary.remainingCapacity,
                operationId: op.operationId,
                stage: 'group_created',
                groupReused,
                createdGroup,
            };
            handler.response.status = 200;
            handler.response.type = 'application/json';
            handler.response.body = payload;
            return;
        }
        handler.response.redirect = createdGroup.url;
    };

    const writePartialFailureResponse = (groupError: TaskAssignGroupErrorInfo) => {
        if (wantsJson) {
            const payload: TaskAssignGroupPartialResult = {
                success: false,
                partialSuccess: true,
                stage: 'group_failed',
                taskId: tid.toHexString(),
                operationId: op.operationId,
                groupName: op.groupName,
                selectedUids: op.selectedUids,
                total: summary.total,
                created: summary.created,
                upgraded: summary.upgraded,
                unchanged: summary.unchanged,
                currentAssignments: summary.currentAssignments,
                maxAssignments: summary.maxAssignments,
                remainingCapacity: summary.remainingCapacity,
                createdGroup: null,
                groupError,
            };
            handler.response.status = 207;
            handler.response.type = 'application/json';
            handler.response.body = payload;
            return;
        }
        throw new ValidationError('groupName', null, localizedErrorText`${groupError.message}`);
    };

    if (op.stage === 'group_created' && op.createdGroupId) {
        const existingGroup =
            typeof userBindModel.getUserGroup === 'function' ? await userBindModel.getUserGroup(domainId, op.createdGroupId) : null;
        const createdGroup: TaskAssignCreatedGroupSummary = {
            _id: op.createdGroupId.toHexString(),
            name: existingGroup?.name || op.groupName,
            schoolId: (existingGroup?.schoolId || op.schoolId).toHexString(),
            memberCount: op.createdGroupMemberCount ?? op.selectedUids.length,
            url: handler.url('admin_userbind_group_detail', { groupId: op.createdGroupId }),
        };
        writeSuccessResponse(createdGroup, true);
        return;
    }

    const userByUid = await batchGetUsers(domainId, op.selectedUids);
    const targets = op.selectedUids.map((uid) => ({
        userId: uid,
        username: userByUid[uid]?.uname || `uid:${uid}`,
    }));

    try {
        const reconcile = await userBindModel.reconcilePlannedGroupFromBoundUsers(
            domainId,
            op.plannedGroupId,
            op.schoolId,
            op.groupName,
            op.actorUid,
            targets,
            { taskId: tid.toHexString(), operationId: op.operationId },
            async (repaired) => {
                await OplogModel.log(handler, 'tasks.assign_batch_create_group', {
                    taskId: tid.toHexString(),
                    operationId: op.operationId,
                    groupId: repaired.group._id.toHexString(),
                    schoolId: repaired.group.schoolId.toHexString(),
                    memberCount: repaired.memberCount,
                    repaired: true,
                });
            },
        );

        if (reconcile.status === 'confirmed_existing' || reconcile.status === 'repaired_existing') {
            await taskModel.markAssignGroupOpCreated(domainId, op.operationId, reconcile.group._id, reconcile.memberCount);
            await OplogModel.log(handler, 'tasks.assign_batch_create_group_reconciled', {
                taskId: tid.toHexString(),
                operationId: op.operationId,
                groupId: reconcile.group._id.toHexString(),
                schoolId: reconcile.group.schoolId.toHexString(),
                memberCount: reconcile.memberCount,
                repaired: reconcile.status === 'repaired_existing',
            });
            writeSuccessResponse(
                {
                    _id: reconcile.group._id.toHexString(),
                    name: reconcile.group.name,
                    schoolId: reconcile.group.schoolId.toHexString(),
                    memberCount: reconcile.memberCount,
                    url: handler.url('admin_userbind_group_detail', { groupId: reconcile.group._id }),
                },
                true,
            );
            return;
        }

        if (reconcile.status === 'conflict_modified') {
            const groupError: TaskAssignGroupErrorInfo = {
                code: 'group_reconcile_conflict',
                message: reconcile.reason,
                retryable: false,
                conflictGroupId: reconcile.group._id.toHexString(),
                conflictGroupUrl: handler.url('admin_userbind_group_detail', { groupId: reconcile.group._id }),
            };
            await taskModel.markAssignGroupOpFailed(domainId, op.operationId, groupError.code, groupError.message);
            await OplogModel.log(handler, 'tasks.assign_batch_group_failed', {
                taskId: tid.toHexString(),
                operationId: op.operationId,
                groupId: reconcile.group._id.toHexString(),
                errorCode: groupError.code,
                selectedCount: op.selectedUids.length,
            });
            writePartialFailureResponse(groupError);
            return;
        }

        const created = await userBindModel.createGroupFromBoundUsers(
            domainId,
            op.groupName,
            op.actorUid,
            targets,
            {
                taskId: tid.toHexString(),
                operationId: op.operationId,
                plannedGroupId: op.plannedGroupId,
            },
            async (createdResult) => {
                await OplogModel.log(handler, 'tasks.assign_batch_create_group', {
                    taskId: tid.toHexString(),
                    operationId: op.operationId,
                    groupId: createdResult.group._id.toHexString(),
                    schoolId: createdResult.group.schoolId.toHexString(),
                    memberCount: createdResult.memberCount,
                });
            },
        );
        await taskModel.markAssignGroupOpCreated(domainId, op.operationId, created.group._id, created.memberCount);
        writeSuccessResponse(
            {
                _id: created.group._id.toHexString(),
                name: created.group.name,
                schoolId: created.group.schoolId.toHexString(),
                memberCount: created.memberCount,
                url: handler.url('admin_userbind_group_detail', { groupId: created.group._id }),
            },
            false,
        );
    } catch (error) {
        const groupError = classifyAssignGroupError(error, op.groupName);
        await taskModel.markAssignGroupOpFailed(domainId, op.operationId, groupError.code, groupError.message);
        console.error(
            '[krypton-tasks] tasks.assign_batch_group_failed',
            {
                domainId,
                taskId: tid.toHexString(),
                operationId: op.operationId,
                errorCode: groupError.code,
                selectedCount: op.selectedUids.length,
            },
            error,
        );
        await OplogModel.log(handler, 'tasks.assign_batch_group_failed', {
            taskId: tid.toHexString(),
            operationId: op.operationId,
            errorCode: groupError.code,
            selectedCount: op.selectedUids.length,
        });
        writePartialFailureResponse(groupError);
    }
}

async function resumeAssignGroupOperation(
    handler: Handler,
    domainId: string,
    task: TaskDoc,
    existingOp: TaskAssignGroupOpDoc,
    note: string,
    wantsJson: boolean,
): Promise<void> {
    let op = existingOp;
    if (op.stage === 'pending') {
        let freshMaxAssignments: number | null = task.maxAssignments ?? null;
        const result = await taskModel.assignTasksBatch(
            domainId,
            task._id,
            op.selectedUids,
            handler.user._id,
            note || '',
            async (freshTask) => {
                if (!canModifyTask(handler.user as any, freshTask)) throw taskNotFound();
                freshMaxAssignments = freshTask.maxAssignments ?? null;
            },
            { requireActive: true },
        );
        const currentAssignments = result.currentAssignments ?? (await taskModel.getTask(domainId, task._id))?.currentAssignments ?? 0;
        const summary: TaskAssignGroupOpSummary = {
            total: result.total,
            created: result.created,
            upgraded: result.upgraded,
            unchanged: result.unchanged,
            currentAssignments,
            maxAssignments: freshMaxAssignments,
            remainingCapacity: freshMaxAssignments !== null ? Math.max(0, freshMaxAssignments - currentAssignments) : null,
        };
        await OplogModel.log(handler, 'tasks.assign_batch', {
            taskId: task._id,
            scope: 'selection',
            operationId: op.operationId,
            createGroup: true,
            resumed: true,
            selectedCount: result.total,
            created: result.created,
            upgraded: result.upgraded,
            unchanged: result.unchanged,
        });
        op = await taskModel.markAssignGroupOpAssigned(domainId, op.operationId, summary);
    }
    await completeGroupForAssignOp(handler, domainId, task._id, op, wantsJson);
}

export class AdminTasksAssignStudentSearchHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    @param('q', Types.String, true)
    @param('limit', Types.Int, true)
    async get({ domainId }: { domainId: string }, tid: ObjectId, q = '', limit = 20) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) throw taskNotFound();

        const cap = Math.min(50, Math.max(1, limit || 20));
        const trimmed = (q || '').trim();
        const schools = (await userBindModel.listSchools(domainId)) as Array<{ _id: ObjectId; name: string; staffUids?: number[] }>;
        const schoolNameById = new Map<string, string>(schools.map((s) => [objectIdHex(s._id), s.name]));
        const { unrestricted, allowedSchoolIds } = await resolveAssignSchoolScope(domainId, this.user, schools);

        if (!unrestricted && (!allowedSchoolIds || allowedSchoolIds.size === 0)) {
            this.response.type = 'application/json';
            this.response.body = { results: [], scopeRestricted: true, noSchoolScope: true };
            return;
        }

        const orderedUids: number[] = [];
        const seenUids = new Set<number>();
        const studentCache = new Map<number, any>();
        const addUid = (uid: unknown) => {
            if (typeof uid !== 'number' || !Number.isSafeInteger(uid) || uid <= 0 || seenUids.has(uid)) return;
            seenUids.add(uid);
            orderedUids.push(uid);
        };

        if (!trimmed) {
            if (unrestricted) {
                const page = await userBindModel.listStudents(domainId, { boundOnly: true, limit: cap });
                for (const st of page.docs || []) {
                    if (st.boundUserId) {
                        addUid(st.boundUserId);
                        studentCache.set(st.boundUserId, st);
                    }
                }
            } else {
                const pages = await Promise.all(
                    Array.from(allowedSchoolIds!).map((sid) =>
                        userBindModel.listStudents(domainId, { schoolId: new ObjectId(sid), boundOnly: true, limit: cap }),
                    ),
                );
                for (const page of pages) {
                    for (const st of page.docs || []) {
                        if (st.boundUserId) {
                            addUid(st.boundUserId);
                            studentCache.set(st.boundUserId, st);
                        }
                    }
                }
            }
        } else if (!unrestricted) {
            const numericUid = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
            const hasNumericUid = Number.isSafeInteger(numericUid) && numericUid > 0;
            const [directStudents, ...pages] = await Promise.all([
                hasNumericUid ? batchGetStudentsByUids(domainId, [numericUid]) : Promise.resolve(new Map<number, any>()),
                ...Array.from(allowedSchoolIds!).map((sid) =>
                    userBindModel.listStudents(domainId, { schoolId: new ObjectId(sid), boundOnly: true, query: trimmed, limit: cap }),
                ),
            ]);
            if (hasNumericUid) {
                const direct = directStudents.get(numericUid);
                const directSchoolHex = direct?.schoolId ? objectIdHex(direct.schoolId) : '';
                if (direct && directSchoolHex && allowedSchoolIds!.has(directSchoolHex)) {
                    addUid(numericUid);
                    studentCache.set(numericUid, direct);
                }
            }
            for (const page of pages) {
                for (const st of page.docs || []) {
                    if (st.boundUserId) {
                        addUid(st.boundUserId);
                        studentCache.set(st.boundUserId, st);
                    }
                }
            }
        } else {
            const numericUid = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
            const hasNumericUid = Number.isSafeInteger(numericUid) && numericUid > 0;
            const [exactUser, exactByUname, prefixMatches, studentPage] = await Promise.all([
                hasNumericUid && typeof UserModel.getById === 'function'
                    ? UserModel.getById(domainId, numericUid)
                    : Promise.resolve(null),
                typeof UserModel.getByUname === 'function'
                    ? UserModel.getByUname(domainId, trimmed)
                    : Promise.resolve(null),
                typeof UserModel.getPrefixList === 'function'
                    ? UserModel.getPrefixList(domainId, trimmed, cap)
                    : Promise.resolve([]),
                userBindModel.listStudents(domainId, { boundOnly: true, query: trimmed, limit: cap }),
            ]);
            if (hasNumericUid && exactUser && exactUser._id === numericUid && !isVirtualUserDoc(exactUser)) addUid(numericUid);
            if (exactByUname?._id && !isVirtualUserDoc(exactByUname)) addUid(exactByUname._id);
            for (const u of prefixMatches || []) {
                if (u?._id && !isVirtualUserDoc(u)) addUid(u._id);
            }
            for (const st of studentPage.docs || []) {
                if (st.boundUserId) {
                    addUid(st.boundUserId);
                    studentCache.set(st.boundUserId, st);
                }
            }
            if (orderedUids.length < cap && (UserModel as any).coll && typeof (UserModel as any).coll.find === 'function') {
                const escapedLower = trimmed.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const subMatches = await (UserModel as any).coll
                    .find({ unameLower: { $regex: escapedLower }, isVirtual: { $ne: true } }, { projection: { _id: 1, isVirtual: 1 } })
                    .limit(cap)
                    .toArray();
                for (const u of subMatches || []) {
                    if (u?._id && !isVirtualUserDoc(u)) addUid(u._id);
                }
            }
        }

        const missingStudentUids = orderedUids.filter((uid) => !studentCache.has(uid));
        const [userByUid, extraStudents] = await Promise.all([
            batchGetUsers(domainId, orderedUids),
            batchGetStudentsByUids(domainId, missingStudentUids),
        ]);
        for (const [uid, st] of extraStudents.entries()) studentCache.set(uid, st);

        const validUids: number[] = [];
        for (const uid of orderedUids) {
            if (validUids.length >= cap) break;
            const udoc = userByUid[uid];
            if (classifyUserAvailability(udoc, uid) !== null) continue;
            if (!unrestricted) {
                const st = studentCache.get(uid);
                const sid = st?.schoolId ? objectIdHex(st.schoolId) : '';
                if (!st || !sid || !allowedSchoolIds || !allowedSchoolIds.has(sid)) continue;
            }
            validUids.push(uid);
        }

        const existingAssignments = validUids.length
            ? await taskModel.getTaskAssignments(domainId, tid, { userId: { $in: validUids }, status: { $ne: 'cancelled' } })
            : [];
        const existingByUid = new Map(existingAssignments.map((a) => [a.userId, a]));

        const results: TaskAssignStudentSearchItem[] = validUids.map((uid) => {
            const udoc = userByUid[uid];
            const st = studentCache.get(uid);
            const sid = st?.schoolId ? objectIdHex(st.schoolId) : null;
            const existing = existingByUid.get(uid);
            return {
                uid,
                uname: udoc?.uname || `uid:${uid}`,
                studentId: st?.studentId || '',
                realName: st?.realName || '',
                schoolId: sid,
                schoolName: sid ? schoolNameById.get(sid) ?? null : null,
                bound: !!st,
                existingStatus: existing?.status ?? null,
                existingCanCancel: existing ? existing.canCancel : null,
            };
        });

        this.response.type = 'application/json';
        this.response.body = {
            results,
            scopeRestricted: !unrestricted,
            noSchoolScope: false,
        };
    }
}

export class AdminTasksAssignPreviewHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    @param('selection', Types.Any, true)
    async post({ domainId }: { domainId: string }, tid: ObjectId, selection?: unknown) {
        const preview = await buildTaskAssignPreview(domainId, tid, this.user as any, selection ?? {});
        this.response.type = 'application/json';
        this.response.body = preview;
    }
}

export class AdminTasksAssignHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    async get({ domainId }: { domainId: string }, tid: ObjectId) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        const assignments = await taskModel.getTaskAssignments(domainId, tid);
        const uids = Array.from(new Set(assignments.map((a) => a.userId)));
        const [udict, { schools, userGroups }, studentByUidMap] = await Promise.all([
            UserModel.getList(domainId, uids),
            loadTaskDirectoryCatalog(domainId),
            uids.length && typeof userBindModel.findStudentsByUserIds === 'function'
                ? userBindModel.findStudentsByUserIds(domainId, uids)
                : Promise.resolve({} as Record<string, any>),
        ]);
        const unrestricted = typeof this.user.hasPriv === 'function' && this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
        let assignableGroupIds: string[] | undefined;
        if (typeof listAttachableGroups === 'function') {
            const attachable = await listAttachableGroups(domainId, this.user, { unrestricted });
            assignableGroupIds = attachable.map((view) => view._id);
        }
        let assignableSchoolIds: string[] | undefined;
        if (unrestricted) {
            assignableSchoolIds = (schools as Array<{ _id: ObjectId }>).map((s) => objectIdHex(s._id));
        } else {
            const scope = await resolveStaffSchoolScope(domainId, this.user, { schools: schools as any });
            assignableSchoolIds = scope.map((id) => id.toHexString());
        }
        let recentAssignGroupOps: TaskAssignGroupOpView[] = [];
        if (unrestricted && typeof taskModel.listAssignGroupOpsForTask === 'function') {
            const ops = await taskModel.listAssignGroupOpsForTask(
                domainId,
                tid,
                { actorUid: this.user._id, stages: ['pending', 'assigned', 'group_failed'] },
                5,
            );
            recentAssignGroupOps = ops.map((op) => projectAssignGroupOpView(this, op));
        }
        this.response.template = 'admin_tasks_assign.html';
        this.response.body = {
            task,
            assignments,
            udict,
            studentByUid: studentByUidMap,
            schools,
            userGroups,
            assignableGroupIds,
            assignableSchoolIds,
            canAssignAnyUser: unrestricted,
            canCreateUserGroup: unrestricted,
            defaultGroupName: defaultTaskGroupName(task.title),
            recentAssignGroupOps,
        };
    }

    @param('tid', Types.ObjectId)
    @param('selection', Types.Any, true)
    async postPreview({ domainId }: { domainId: string }, tid: ObjectId, selection?: unknown) {
        const preview = await buildTaskAssignPreview(domainId, tid, this.user as any, selection ?? {});
        this.response.type = 'application/json';
        this.response.body = preview;
    }

    @param('tid', Types.ObjectId)
    @param('scope', Types.String)
    @param('targetId', Types.String, true)
    @param('uid', Types.Int, true)
    @param('note', Types.String, true)
    @param('selection', Types.Any, true)
    @param('previewFingerprint', Types.String, true)
    @param('expectedCurrentAssignments', Types.Int, true)
    @param('expectedMaxAssignments', Types.String, true)
    @param('expectedSelectedCount', Types.Int, true)
    @param('expectedNewClaimCount', Types.Int, true)
    @param('expectedUpgradeCount', Types.Int, true)
    @param('expectedAlreadyAdminCount', Types.Int, true)
    @param('createGroup', Types.Boolean, true)
    @param('groupName', Types.String, true)
    @param('operationId', Types.String, true)
    @param('selectedUids', Types.Any, true)
    async postBatch(
        { domainId }: { domainId: string },
        tid: ObjectId,
        scope: string,
        targetId: string,
        uid: number,
        note: string,
        selection?: unknown,
        previewFingerprint?: string,
        expectedCurrentAssignments?: number,
        expectedMaxAssignments?: string,
        expectedSelectedCount?: number,
        expectedNewClaimCount?: number,
        expectedUpgradeCount?: number,
        expectedAlreadyAdminCount?: number,
        createGroup?: boolean,
        groupName?: string,
        operationId?: string,
        selectedUids?: unknown,
    ) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        const wantsCreateGroup = createGroup === true;
        if (wantsCreateGroup && scope !== 'selection' && selection === undefined && previewFingerprint === undefined) {
            throw new ValidationError('createGroup', null, localizedErrorText`同时创建用户组仅支持在名单预检确认流程中使用，请先完成名单预检。`);
        }
        if (scope === 'selection' || selection !== undefined || previewFingerprint !== undefined) {
            const wantsJson = !!this.request?.headers?.accept?.includes('application/json');
            if (wantsCreateGroup) {
                if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
                    throw new ForbiddenError(localizedErrorText`只有系统管理员可以在分配任务时创建用户组`);
                }
                const normalizedOpId = parseAssignGroupOperationId(operationId);
                const normalizedGroupName = parseAssignGroupName(groupName);
                const parsedLockedUids = parseLockedSelectedUids(selectedUids);

                await taskModel.withAssignGroupOpLock(domainId, normalizedOpId, async () => {
                    const existingOp = await taskModel.getAssignGroupOp(domainId, normalizedOpId);
                    if (existingOp) {
                        let verifySelectedUids: number[] | undefined;
                        if (parsedLockedUids !== null) {
                            verifySelectedUids = parsedLockedUids;
                        } else if (selection !== undefined) {
                            const parsedSelection = parseTaskAssignSelection(selection);
                            if (
                                parsedSelection.groupIds.length === 0 &&
                                parsedSelection.schoolIds.length === 0 &&
                                parsedSelection.rawUids.length > 0
                            ) {
                                const expandedStatic = await expandTaskAssignTargets(domainId, this.user, parsedSelection);
                                verifySelectedUids = expandedStatic.selectedUids;
                            }
                        }
                        const mismatchReasons = verifyAssignGroupOpMatch(existingOp, tid, this.user._id, {
                            groupName: normalizedGroupName,
                            ...(verifySelectedUids !== undefined ? { selectedUids: verifySelectedUids } : {}),
                        });
                        if (mismatchReasons.length > 0) {
                            await respondAssignGroupOperationConflict(this, tid, normalizedOpId, mismatchReasons, wantsJson);
                            return;
                        }
                        await resumeAssignGroupOperation(this, domainId, task, existingOp, note || '', wantsJson);
                        return;
                    }

                    const parsedSelection = parseTaskAssignSelection(selection ?? {});
                    const expanded = await expandTaskAssignTargets(domainId, this.user, parsedSelection);

                    const fingerprint = (previewFingerprint || '').trim();
                    if (!fingerprint) {
                        throw new ValidationError('previewFingerprint', null, localizedErrorText`请先完成名单预检后再确认分配`);
                    }
                    if (expanded.selectedUids.length === 0) {
                        throw new ValidationError('selection', null, localizedErrorText`本次选择没有可分配并建组的有效学生，请调整参与人名单后再试。`);
                    }

                    // Double-eligibility preflight BEFORE any assignment write.
                    const preflightTargets = expanded.selectedUids.map((selectedUid) => ({
                        userId: selectedUid,
                        username: expanded.userByUid[selectedUid]?.uname || `uid:${selectedUid}`,
                    }));
                    const groupPreflight = await userBindModel.preflightGroupFromBoundUsers(domainId, normalizedGroupName, preflightTargets);

                    const expectation: TaskAssignCommitExpectation = {
                        previewFingerprint: fingerprint,
                        ...(typeof expectedCurrentAssignments === 'number' && Number.isFinite(expectedCurrentAssignments)
                            ? { expectedCurrentAssignments }
                            : {}),
                        ...(expectedMaxAssignments !== undefined ? { expectedMaxAssignments: parseExpectedMaxAssignments(expectedMaxAssignments) } : {}),
                        ...(typeof expectedSelectedCount === 'number' && Number.isFinite(expectedSelectedCount) ? { expectedSelectedCount } : {}),
                        ...(typeof expectedNewClaimCount === 'number' && Number.isFinite(expectedNewClaimCount) ? { expectedNewClaimCount } : {}),
                        ...(typeof expectedUpgradeCount === 'number' && Number.isFinite(expectedUpgradeCount) ? { expectedUpgradeCount } : {}),
                        ...(typeof expectedAlreadyAdminCount === 'number' && Number.isFinite(expectedAlreadyAdminCount)
                            ? { expectedAlreadyAdminCount }
                            : {}),
                        skippedSignature: expanded.skippedSignature,
                    };

                    const requestFingerprint = computeOpRequestFingerprint(domainId, tid, expanded.selectedUids, normalizedGroupName);
                    const plannedGroupId = new ObjectId();
                    let freshMaxAssignments: number | null = task.maxAssignments ?? null;
                    let result;
                    try {
                        result = await taskModel.assignTasksBatch(
                            domainId,
                            tid,
                            expanded.selectedUids,
                            this.user._id,
                            note || '',
                            async (freshTask) => {
                                if (!canModifyTask(this.user as any, freshTask)) throw taskNotFound();
                                freshMaxAssignments = freshTask.maxAssignments ?? null;
                            },
                            {
                                requireActive: true,
                                expectation,
                                skippedSignature: expanded.skippedSignature,
                                beforeWrite: async () => {
                                    if (parsedLockedUids !== null && !sameSortedUidList(parsedLockedUids, expanded.selectedUids)) {
                                        throw new ValidationError(
                                            'selectedUids',
                                            null,
                                            localizedErrorText`锁定参与人名单与当前预检名单不一致，请重新预检后再试。`,
                                        );
                                    }
                                    await taskModel.createPendingAssignGroupOp({
                                        domainId,
                                        operationId: normalizedOpId,
                                        requestFingerprint,
                                        taskId: tid,
                                        selectedUids: expanded.selectedUids,
                                        groupName: normalizedGroupName,
                                        schoolId: groupPreflight.schoolId,
                                        stage: 'pending',
                                        plannedGroupId,
                                        createdGroupId: null,
                                        createdGroupMemberCount: null,
                                        assignedSummary: null,
                                        errorReason: null,
                                        errorCode: null,
                                        actorUid: this.user._id,
                                    });
                                },
                            },
                        );
                    } catch (error) {
                        if (isTaskAssignGroupOpConflictError(error)) {
                            await respondAssignGroupOperationConflict(this, tid, normalizedOpId, error.reasons, wantsJson);
                            return;
                        }
                        if (isTaskAssignConflictError(error)) {
                            await OplogModel.log(this, 'tasks.assign_batch_conflict', {
                                taskId: tid,
                                scope: 'selection',
                                operationId: normalizedOpId,
                                createGroup: true,
                                conflictCode: error.code,
                                selectedCount: error.snapshot.selectedCount,
                                currentAssignments: error.snapshot.currentAssignments,
                                maxAssignments: error.snapshot.maxAssignments,
                            });
                            if (wantsJson) {
                                const freshPreview = await buildTaskAssignPreview(domainId, tid, this.user as any, selection ?? {});
                                this.response.status = 409;
                                this.response.type = 'application/json';
                                this.response.body = {
                                    success: false,
                                    conflict: {
                                        code: error.code,
                                        message: error.message,
                                        reasons: error.reasons,
                                        snapshot: error.snapshot,
                                    },
                                    preview: freshPreview,
                                };
                                return;
                            }
                            const reason = scalarBatchFailureReason(error.message);
                            throw new ValidationError('tid', null, localizedErrorText`${reason}`);
                        }
                        const failure = {
                            taskId: tid,
                            scope: 'selection',
                            operationId: normalizedOpId,
                            createGroup: true,
                            selectedCount: expanded.selectedUids.length,
                            groupCount: parsedSelection.groupIds.length,
                            schoolCount: parsedSelection.schoolIds.length,
                        };
                        console.error('[krypton-tasks] tasks.assign_batch failed', failure, error);
                        await OplogModel.log(this, 'tasks.assign_batch_failed', failure);
                        throw error;
                    }

                    const currentAssignments = result.currentAssignments ?? (await taskModel.getTask(domainId, tid))?.currentAssignments ?? 0;
                    const assignedSummary: TaskAssignGroupOpSummary = {
                        total: result.total,
                        created: result.created,
                        upgraded: result.upgraded,
                        unchanged: result.unchanged,
                        currentAssignments,
                        maxAssignments: freshMaxAssignments,
                        remainingCapacity: freshMaxAssignments !== null ? Math.max(0, freshMaxAssignments - currentAssignments) : null,
                    };
                    await OplogModel.log(this, 'tasks.assign_batch', {
                        taskId: tid,
                        scope: 'selection',
                        operationId: normalizedOpId,
                        createGroup: true,
                        selectedCount: result.total,
                        created: result.created,
                        upgraded: result.upgraded,
                        unchanged: result.unchanged,
                        skippedTotal: expanded.skippedTotal,
                        groupCount: parsedSelection.groupIds.length,
                        schoolCount: parsedSelection.schoolIds.length,
                    });
                    const assignedOp = await taskModel.markAssignGroupOpAssigned(domainId, normalizedOpId, assignedSummary);
                    await completeGroupForAssignOp(this, domainId, tid, assignedOp, wantsJson);
                });
                return;
            }

            const fingerprint = (previewFingerprint || '').trim();
            if (!fingerprint) {
                throw new ValidationError('previewFingerprint', null, localizedErrorText`请先完成名单预检后再确认分配`);
            }
            const parsedSelection = parseTaskAssignSelection(selection ?? {});
            const expanded = await expandTaskAssignTargets(domainId, this.user, parsedSelection);
            const expectation: TaskAssignCommitExpectation = {
                previewFingerprint: fingerprint,
                ...(typeof expectedCurrentAssignments === 'number' && Number.isFinite(expectedCurrentAssignments)
                    ? { expectedCurrentAssignments }
                    : {}),
                ...(expectedMaxAssignments !== undefined ? { expectedMaxAssignments: parseExpectedMaxAssignments(expectedMaxAssignments) } : {}),
                ...(typeof expectedSelectedCount === 'number' && Number.isFinite(expectedSelectedCount) ? { expectedSelectedCount } : {}),
                ...(typeof expectedNewClaimCount === 'number' && Number.isFinite(expectedNewClaimCount) ? { expectedNewClaimCount } : {}),
                ...(typeof expectedUpgradeCount === 'number' && Number.isFinite(expectedUpgradeCount) ? { expectedUpgradeCount } : {}),
                ...(typeof expectedAlreadyAdminCount === 'number' && Number.isFinite(expectedAlreadyAdminCount)
                    ? { expectedAlreadyAdminCount }
                    : {}),
                skippedSignature: expanded.skippedSignature,
            };
            try {
                const result = await taskModel.assignTasksBatch(
                    domainId,
                    tid,
                    expanded.selectedUids,
                    this.user._id,
                    note || '',
                    async (freshTask) => {
                        if (!canModifyTask(this.user as any, freshTask)) throw taskNotFound();
                    },
                    {
                        requireActive: true,
                        expectation,
                        skippedSignature: expanded.skippedSignature,
                    },
                );
                await OplogModel.log(this, 'tasks.assign_batch', {
                    taskId: tid,
                    scope: 'selection',
                    selectedCount: result.total,
                    created: result.created,
                    upgraded: result.upgraded,
                    unchanged: result.unchanged,
                    skippedTotal: expanded.skippedTotal,
                    groupCount: parsedSelection.groupIds.length,
                    schoolCount: parsedSelection.schoolIds.length,
                });
                const currentAssignments = result.currentAssignments ?? (await taskModel.getTask(domainId, tid))?.currentAssignments ?? 0;
                const maxAssignments = task.maxAssignments ?? null;
                if (wantsJson) {
                    const payload: TaskAssignCommitResult = {
                        success: true,
                        taskId: tid.toHexString(),
                        selectedUids: expanded.selectedUids,
                        total: result.total,
                        created: result.created,
                        upgraded: result.upgraded,
                        unchanged: result.unchanged,
                        currentAssignments,
                        maxAssignments,
                        remainingCapacity: maxAssignments !== null ? Math.max(0, maxAssignments - currentAssignments) : null,
                    };
                    this.response.type = 'application/json';
                    this.response.body = payload;
                    return;
                }
                this.response.redirect = this.url('admin_tasks_assign', { tid });
                return;
            } catch (error) {
                if (isTaskAssignConflictError(error)) {
                    await OplogModel.log(this, 'tasks.assign_batch_conflict', {
                        taskId: tid,
                        scope: 'selection',
                        conflictCode: error.code,
                        selectedCount: error.snapshot.selectedCount,
                        currentAssignments: error.snapshot.currentAssignments,
                        maxAssignments: error.snapshot.maxAssignments,
                    });
                    if (wantsJson) {
                        const freshPreview = await buildTaskAssignPreview(domainId, tid, this.user as any, selection ?? {});
                        this.response.status = 409;
                        this.response.type = 'application/json';
                        this.response.body = {
                            success: false,
                            conflict: {
                                code: error.code,
                                message: error.message,
                                reasons: error.reasons,
                                snapshot: error.snapshot,
                            },
                            preview: freshPreview,
                        };
                        return;
                    }
                    const reason = scalarBatchFailureReason(error.message);
                    throw new ValidationError('tid', null, localizedErrorText`${reason}`);
                }
                const failure = {
                    taskId: tid,
                    scope: 'selection',
                    selectedCount: expanded.selectedUids.length,
                    groupCount: parsedSelection.groupIds.length,
                    schoolCount: parsedSelection.schoolIds.length,
                };
                console.error('[krypton-tasks] tasks.assign_batch failed', failure, error);
                await OplogModel.log(this, 'tasks.assign_batch_failed', failure);
                throw error;
            }
        }

        let uids: number[] = [];
        if (scope === 'uid') {
            if (uid !== undefined && uid !== null && uid !== 0) {
                if (!Number.isSafeInteger(uid) || uid <= 0) {
                    throw new ValidationError('uid', null, localizedErrorText`用户 UID 参数无效`);
                }
                const [schools, userByUid] = await Promise.all([
                    userBindModel.listSchools(domainId) as Promise<Array<{ _id: ObjectId; name: string; staffUids?: number[] }>>,
                    batchGetUsers(domainId, [uid]),
                ]);
                const unavailableReason = classifyUserAvailability(userByUid[uid], uid);
                if (unavailableReason === 'user_not_found') {
                    throw new ValidationError('uid', null, localizedErrorText`目标 OJ 账号不存在`);
                }
                if (unavailableReason === 'user_inactive') {
                    throw new ValidationError('uid', null, localizedErrorText`目标账号已停用或无访问权限`);
                }
                if (unavailableReason === 'user_not_in_domain') {
                    throw new ValidationError('uid', null, localizedErrorText`目标账号未加入当前域`);
                }
                const { unrestricted, allowedSchoolIds } = await resolveAssignSchoolScope(domainId, this.user, schools);
                if (!unrestricted) {
                    const students = await batchGetStudentsByUids(domainId, [uid]);
                    const student = students.get(uid);
                    const studentSchoolHex = student?.schoolId ? objectIdHex(student.schoolId) : '';
                    if (!student || !studentSchoolHex || !allowedSchoolIds || !allowedSchoolIds.has(studentSchoolHex)) {
                        throw new ValidationError('uid', null, localizedErrorText`该用户不在你当前可管理的学校范围内，无法分配任务`);
                    }
                }
                uids = [uid];
            }
        } else if (scope === 'user_group' && targetId) {
            const groupId = requireGroupId('targetId', targetId);
            const unrestricted = typeof this.user.hasPriv === 'function' && this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM);
            await assertGroupsAttachable(domainId, this.user, {
                field: 'targetId',
                previous: [],
                next: [groupId],
                unrestricted,
            });
            const expandedUids = await listAllBoundStudentUids(domainId, { groupId });
            if (expandedUids.length) {
                const userByUid = await batchGetUsers(domainId, expandedUids);
                uids = expandedUids.filter((candidateUid) => classifyUserAvailability(userByUid[candidateUid], candidateUid) === null);
            }
        } else if (scope === 'school' && targetId) {
            if (!targetId.trim()) {
                throw new ValidationError('targetId', null, localizedErrorText`学校参数格式无效`);
            }
            const [schoolId] = parseSchoolIdList('targetId', [targetId]);
            const schools = (await userBindModel.listSchools(domainId)) as Array<{ _id: ObjectId; name: string; staffUids?: number[] }>;
            const schoolHex = schoolId.toHexString();
            const school = schools.find((item) => objectIdHex(item._id) === schoolHex);
            if (!school) {
                throw new ValidationError('targetId', null, localizedErrorText`所选学校不存在或不属于当前域`);
            }
            const { unrestricted, allowedSchoolIds } = await resolveAssignSchoolScope(domainId, this.user, schools);
            if (!unrestricted && (!allowedSchoolIds || !allowedSchoolIds.has(schoolHex))) {
                throw new ValidationError(
                    'targetId',
                    null,
                    localizedErrorText`你无权按学校「${school.name}」批量分配任务，只能选择所属学校`,
                );
            }
            const expandedUids = await listAllBoundStudentUids(domainId, { schoolId });
            if (expandedUids.length) {
                const userByUid = await batchGetUsers(domainId, expandedUids);
                uids = expandedUids.filter((candidateUid) => classifyUserAvailability(userByUid[candidateUid], candidateUid) === null);
            }
        }
        if (typeof taskModel.assignTasksBatch === 'function') {
            try {
                await taskModel.assignTasksBatch(domainId, tid, uids, this.user._id, note || '', async (freshTask) => {
                    if (!canModifyTask(this.user as any, freshTask)) throw taskNotFound();
                });
            } catch (error) {
                const failure = { taskId: tid, scope, count: 0, total: uids.length };
                console.error('[krypton-tasks] tasks.assign_batch failed', failure, error);
                await OplogModel.log(this, 'tasks.assign_batch_failed', failure);
                throw error;
            }
            await OplogModel.log(this, 'tasks.assign_batch', { taskId: tid, scope, count: uids.length });
        } else {
            await runTaskBatch(this, 'tasks.assign_batch', { taskId: tid, scope }, uids, (userId) =>
                taskModel.assignTask(domainId, tid, userId, this.user._id, note || ''),
            );
        }
        this.response.redirect = this.url('admin_tasks_assign', { tid });
    }

    @param('tid', Types.ObjectId)
    @param('operationId', Types.String)
    @param('groupName', Types.String, true)
    @param('selectedUids', Types.Any, true)
    async postRetryGroup(
        { domainId }: { domainId: string },
        tid: ObjectId,
        operationId: string,
        groupName?: string,
        selectedUids?: unknown,
    ) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            throw new ForbiddenError(localizedErrorText`只有系统管理员可以重试创建用户组`);
        }
        const normalizedOpId = parseAssignGroupOperationId(operationId);
        const normalizedGroupName = groupName !== undefined && groupName.trim() !== '' ? parseAssignGroupName(groupName) : undefined;
        const parsedLockedUids = parseLockedSelectedUids(selectedUids);
        const wantsJson = !!this.request?.headers?.accept?.includes('application/json');

        await taskModel.withAssignGroupOpLock(domainId, normalizedOpId, async () => {
            const existingOp = await taskModel.getAssignGroupOp(domainId, normalizedOpId);
            if (!existingOp) {
                throw localizeError(new NotFoundError('未找到对应的建组操作记录'), '未找到对应的建组操作记录');
            }
            const mismatchReasons = verifyAssignGroupOpMatch(existingOp, tid, this.user._id, {
                ...(normalizedGroupName !== undefined ? { groupName: normalizedGroupName } : {}),
                ...(parsedLockedUids !== null ? { selectedUids: parsedLockedUids } : {}),
            });
            if (mismatchReasons.length > 0) {
                await respondAssignGroupOperationConflict(this, tid, normalizedOpId, mismatchReasons, wantsJson);
                return;
            }
            await resumeAssignGroupOperation(this, domainId, task, existingOp, '', wantsJson);
        });
    }

    @param('tid', Types.ObjectId)
    @param('aid', Types.ObjectId)
    @param('pointId', Types.String)
    @param('completed', Types.Boolean)
    @param('reason', Types.String, true)
    async postOverride({ domainId }: { domainId: string }, tid: ObjectId, aid: ObjectId, pointId: string, completed: boolean, reason: string) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        await taskModel.overridePointCompletion(domainId, aid, pointId, this.user._id, reason || '', completed, tid);
        await OplogModel.log(this, 'tasks.override', { aid, pointId, completed });
        this.response.redirect = this.url('admin_tasks_assign', { tid });
    }
}

class AdminTasksOverrideHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    @param('aid', Types.ObjectId)
    @param('pointId', Types.String)
    @param('completed', Types.Boolean)
    @param('reason', Types.String, true)
    @param('redirect', Types.String, true)
    async post(
        { domainId }: { domainId: string },
        tid: ObjectId,
        aid: ObjectId,
        pointId: string,
        completed: boolean,
        reason: string,
        redirect: string,
    ) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        await taskModel.overridePointCompletion(domainId, aid, pointId, this.user._id, reason || '', completed, tid);
        await OplogModel.log(this, 'tasks.override', { aid, pointId, completed });
        this.response.redirect = safeLocalRedirect(redirect, this.url('admin_tasks_stats', { tid }));
    }
}

export class AdminTasksStatsHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    @param('format', Types.String, true)
    @param('status', Types.String, true)
    async get({ domainId }: { domainId: string }, tid: ObjectId, format = '', status = '') {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        const normalizedStatus = (status || '').trim();
        if (normalizedStatus && !STATS_FILTER_STATUSES.has(normalizedStatus)) {
            throw new ValidationError('status', null, localizedErrorText`状态筛选参数无效`);
        }
        const { assignments: fresh } = await loadAssignmentsWithProgress(
            domainId,
            () => taskModel.getTaskAssignments(domainId, tid, { status: { $ne: 'cancelled' } }),
            task,
        );
        const uids = fresh.map((a) => a.userId);
        const [udict, studentByUid] = await Promise.all([UserModel.getList(domainId, uids), userBindModel.findStudentsByUserIds(domainId, uids)]);
        const taskNodes = task.graph.nodes.filter((n) => n.type === 'task');
        if (format === 'csv') {
            const exportRows = normalizedStatus ? fresh.filter((a) => a.status === normalizedStatus) : fresh;
            const csv = buildTaskStatsCsv(
                exportRows.map((a) => {
                    const completedNodes = taskNodes.filter((n) => a.progress?.[n.id]?.completed).length;
                    const u = udict[a.userId];
                    const student = studentByUid[String(a.userId)];
                    return {
                        userId: a.userId,
                        username: u?.uname || '',
                        studentId: student?.studentId || '',
                        realName: student?.realName || '',
                        status: a.status,
                        completedNodes,
                        totalNodes: taskNodes.length,
                        completedAt: a.completedAt ? a.completedAt.toISOString() : '',
                        note: a.note || '',
                    };
                }),
            );
            this.response.type = 'text/csv; charset=utf-8';
            this.response.disposition = `attachment; filename="task-${tid}-stats.csv"`;
            this.response.body = csv;
            return;
        }
        const audit = await taskModel.listAuditForTask(domainId, tid, 50);
        this.response.template = 'admin_tasks_stats.html';
        this.response.body = {
            task,
            assignments: fresh,
            udict,
            studentByUid,
            audit,
            presets: presetSummaries(),
            canExportUserGroup: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
            exportUserGroupDefaultName: defaultTaskGroupName(task.title),
            exportUserGroupMemberCount: new Set(fresh.map((assignment) => assignment.userId)).size,
        };
    }

    @param('tid', Types.ObjectId)
    @param('name', Types.String)
    async postExportGroup({ domainId }: { domainId: string }, tid: ObjectId, name: string) {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        const assignments = await taskModel.getTaskAssignments(domainId, tid, { status: { $ne: 'cancelled' } });
        const userIds = Array.from(new Set(assignments.map((assignment) => assignment.userId)));
        const users = await UserModel.getList(domainId, userIds);
        const result = await userBindModel.createGroupFromBoundUsers(
            domainId,
            name,
            this.user._id,
            userIds.map((userId) => ({ userId, username: users[userId]?.uname || `uid:${userId}` })),
            { taskId: tid.toHexString() },
            async (created) => {
                await OplogModel.log(this, 'tasks.export_user_group', {
                    taskId: tid.toHexString(),
                    groupId: created.group._id.toHexString(),
                    schoolId: created.group.schoolId.toHexString(),
                    memberCount: created.memberCount,
                });
            },
        );
        this.response.redirect = this.url('admin_userbind_group_detail', { groupId: result.group._id });
    }

    // Explicit rechecks include previously checked assignments. Completed results stay frozen.
    @param('tid', Types.ObjectId)
    async postRecheckAll({ domainId }: { domainId: string }, tid: ObjectId) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) throw taskNotFound();
        const assignments = await taskModel.getTaskAssignments(domainId, tid, { status: { $ne: 'cancelled' } });
        if (typeof taskModel.checkAssignmentsBatch === 'function') {
            const targets = assignments.filter((a) => a.status !== 'completed' || !!a.pendingStayAward);
            let succeeded = 0;
            let failedTarget: ObjectId | null = null;
            try {
                await taskModel.checkAssignmentsBatch(domainId, targets, {
                    force: true,
                    concurrency: 8,
                    onSuccess() {
                        succeeded++;
                    },
                    onError(assignment) {
                        if (!failedTarget) failedTarget = assignment._id;
                    },
                });
            } catch (error) {
                const failure = { tid: tid.toHexString(), count: succeeded, total: targets.length, failedTarget };
                console.error('[krypton-tasks] tasks.recheckAll failed', failure, error);
                await OplogModel.log(this, 'tasks.recheckAll_failed', failure);
                throw error;
            }
            await OplogModel.log(this, 'tasks.recheckAll', { tid: tid.toHexString(), count: targets.length });
        } else {
            const ids = assignments.map((assignment) => assignment._id);
            await runTaskBatch(this, 'tasks.recheckAll', { tid: tid.toHexString() }, ids, (id) =>
                taskModel.checkTaskCompletion(domainId, id, { force: true }),
            );
        }
        this.response.redirect = this.url('admin_tasks_stats', { tid });
    }
}

// ─── Admin: candidate pool (quota mode) ──────────────────────────────────

/**
 * `/admin/tasks/:tid/candidates`
 *
 * GET: bootstraps the candidate-pool table (qualified + admitted + completed
 * assignments, joined with student/school/group info, plus per-node done
 * matrix). Returns assignments unfiltered by status — the UI picks which
 * sub-list to show via tabs.
 *
 * POST operations:
 *   - admit    : qualified → admitted          (bulk, no side effects)
 *   - unadmit  : admitted  → qualified         (bulk, no side effects)
 *   - confirm  : admitted  → completed         (bulk, triggers stay event)
 *
 * Each operation accepts a comma-separated `aids` form field. Expected stale
 * state conflicts are reported in aggregate; unexpected storage or side-effect
 * failures immediately fail the request instead of being disguised as row errors.
 */
class AdminTasksCandidatesHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
    }

    @param('tid', Types.ObjectId)
    async get({ domainId }: { domainId: string }, tid: ObjectId) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }

        const assignments = await taskModel.getTaskAssignments(domainId, tid, {
            status: { $in: ['qualified', 'admitted', 'completed'] },
        });
        const uids = assignments.map((a) => a.userId);
        const [udict, studentByUidMap, { schools, userGroups }] = await Promise.all([
            UserModel.getList(domainId, uids),
            userBindModel.findStudentsByUserIds(domainId, uids),
            loadTaskDirectoryCatalog(domainId),
        ]);
        const studentByUid: Record<number, any> = {};
        for (const uid of uids) {
            const st = studentByUidMap[String(uid)];
            if (st) studentByUid[uid] = st;
        }

        const counts = {
            qualified: assignments.filter((a) => a.status === 'qualified').length,
            admitted: assignments.filter((a) => a.status === 'admitted').length,
            completed: assignments.filter((a) => a.status === 'completed').length,
        };

        this.response.template = 'admin_tasks_candidates.html';
        this.response.body = {
            task,
            assignments,
            udict,
            studentByUid,
            schools,
            userGroups,
            counts,
            presets: presetSummaries(),
        };
    }

    private async applyOperation(domainId: string, tid: ObjectId, operation: 'admit' | 'unadmit' | 'confirm', aidsCsv: string, note: string) {
        const task = await taskModel.getTask(domainId, tid);
        if (!task) throw taskNotFound();
        if (!canModifyTask(this.user as any, task)) {
            throw taskNotFound();
        }
        const ids = new Set(aidsCsv.toLowerCase().split(/[\s,]+/).filter(Boolean));
        if (!ids.size) throw new ValidationError('aids', null, localizedErrorText`未选中任何分配`);
        const aids = Array.from(ids, (id) => {
            if (!ObjectId.isValid(id)) throw new ValidationError('aids', null, localizedErrorText`分配记录 ID 无效`);
            return new ObjectId(id);
        });

        let ok = 0;
        const errors: Array<{ aid: string; code: string; reason: string }> = [];
        for (const aid of aids) {
            try {
                if (operation === 'admit') {
                    await taskModel.admitAssignment(domainId, tid, aid, this.user._id, note || '');
                } else if (operation === 'unadmit') {
                    await taskModel.unadmitAssignment(domainId, tid, aid, this.user._id, note || '');
                } else if (operation === 'confirm') {
                    await taskModel.confirmAssignment(domainId, tid, aid, this.user._id, note || '');
                }
                ok++;
            } catch (error: unknown) {
                if (!(error instanceof TaskAssignmentTransitionError)) throw error;
                errors.push({ aid: aid.toHexString(), code: error.reason, reason: error.message });
            }
        }
        const failureReasons: Record<string, number> = {};
        for (const error of errors) failureReasons[error.code] = (failureReasons[error.code] || 0) + 1;
        await OplogModel.log(this, `tasks.${operation}_batch`, {
            tid,
            count: ok,
            errors: errors.length,
            ...(errors.length ? { failureReasons } : {}),
        });

        // For form-style POST, redirect back; for fetch with Accept: json,
        // return JSON.
        if (this.request.headers.accept?.includes('application/json')) {
            if (errors.length) this.response.status = 409;
            this.response.body = { success: errors.length === 0, ok, errors };
            return;
        }
        if (errors.length) {
            const reason = scalarBatchFailureReason(errors[0].reason);
            throw new ValidationError('aids', null, localizedErrorText`候选池批量操作完成 ${ok} 项，失败 ${errors.length} 项：${reason}`);
        }
        this.response.redirect = this.url('admin_tasks_candidates', { tid });
    }

    @param('tid', Types.ObjectId)
    @param('aids', Types.String)
    @param('note', Types.String, true)
    async postAdmit({ domainId }: { domainId: string }, tid: ObjectId, aidsCsv: string, note: string) {
        await this.applyOperation(domainId, tid, 'admit', aidsCsv, note);
    }

    @param('tid', Types.ObjectId)
    @param('aids', Types.String)
    @param('note', Types.String, true)
    async postUnadmit({ domainId }: { domainId: string }, tid: ObjectId, aidsCsv: string, note: string) {
        await this.applyOperation(domainId, tid, 'unadmit', aidsCsv, note);
    }

    @param('tid', Types.ObjectId)
    @param('aids', Types.String)
    @param('note', Types.String, true)
    async postConfirm({ domainId }: { domainId: string }, tid: ObjectId, aidsCsv: string, note: string) {
        await this.applyOperation(domainId, tid, 'confirm', aidsCsv, note);
    }
}

// ─── Admin: editor-helper API (problem autocomplete) ─────────────────────

/**
 * `/admin/tasks/api/problems/search?q=...&limit=30`
 *
 * Returns up to `limit` problems matching the query string (matches against
 * pid as exact, then title as substring; case-insensitive). Used by the
 * xyflow editor's right-panel problem picker; problems are too many
 * (~thousands) to bootstrap on the edit page, so we autocomplete instead.
 */
class AdminTasksProblemSearchHandler extends Handler {
    async prepare() {
        assertCanCreateTasks(this.user);
        if (!ProblemModel.canBrowseProblemBank(this.user as any)) throw new ForbiddenError();
    }

    @param('q', Types.String, true)
    @param('limit', Types.Int, true)
    async get({ domainId: _domainId }: { domainId: string }, q: string, limit: number) {
        const authoritativeDomainId = String(this.domain?._id);
        ProblemModel.assertProblemAclDomain(this.user as any, authoritativeDomainId);
        const cap = Math.min(50, Math.max(5, limit || 30));
        const businessQuery: any = {};
        const trimmed = (q || '').trim();
        if (trimmed) {
            // pid exact (numeric) → exact match wins; else case-insensitive title regex.
            const orList: any[] = [];
            const asNum = +trimmed;
            if (Number.isInteger(asNum)) orList.push({ docId: asNum });
            orList.push({
                title: { $regex: trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' },
            });
            orList.push({ pid: trimmed });
            businessQuery.$or = orList;
        }
        const query: any = {
            $and: [ProblemModel.buildProblemBankScope(this.user as any), businessQuery],
        };
        // ProblemModel.getMulti returns a cursor sorted by `sort` ASC; for
        // search results we'd prefer docId ASC. Project only the picker-needed
        // fields to keep the response light.
        const docs = await ProblemModel.getMulti(authoritativeDomainId, query, ['docId', 'pid', 'title'] as any)
            .sort({ docId: 1 })
            .limit(cap)
            .toArray();
        this.response.body = {
            results: docs.map((d: any) => ({
                docId: d.docId,
                pid: d.pid || String(d.docId),
                title: d.title,
            })),
        };
        this.response.type = 'application/json';
    }
}

// ─── Admin: scores ─────────────────────────────────────────────────────────

const PAT_LEVELS_OK: PatLevel[] = ['advanced', 'basic'];
const PAT_SEASONS_OK: PatSeason[] = ['spring', 'summer', 'autumn', 'winter'];
const GPLT_LEVELS_OK: GpltLevel[] = ['school', 'national'];

function clampScore(value: number, max: number): number {
    if (Number.isNaN(value)) throw new ValidationError('score', null, localizedErrorText`分数无效`);
    if (value < 0) throw new ValidationError('score', null, localizedErrorText`分数不能为负`);
    if (value > max) throw new ValidationError('score', null, localizedErrorText`分数不能超过 ${max}`);
    return value;
}

/**
 * Resolve a human-entered studentId to its userbind student doc. Scores are
 * keyed by `studentDocId` (= student._id) since 2026-06-07, so this is the
 * single resolution point for both single-entry and bulk import. Uses an EXACT
 * match (no fuzzy regex / limit). Returns null when the studentId resolves to
 * other than exactly one student — i.e. not found (0) OR ambiguous across
 * schools (>1) — so a score is never silently attributed to the wrong student.
 * Binding to an OJ account is NOT required — unbound students can hold scores.
 */
async function findStudentDoc(domainId: string, studentId: string) {
    const matches = await userBindModel.findStudentsByStudentId(domainId, studentId);
    return matches.length === 1 ? matches[0] : null;
}

type ScoreStudent = NonNullable<Awaited<ReturnType<typeof findStudentDoc>>>;
type NumericExam = { level: PatLevel; year: number; season: PatSeason } | { level: GpltLevel; year: number } | { round: number };

async function invalidateScoreProgress(domainId: string, student: ScoreStudent) {
    if (student.boundUserId == null) return;
    try {
        await taskModel.markUserAssignmentsStale(domainId, student.boundUserId);
    } catch (error) {
        console.error('[krypton-tasks] Score changed but progress invalidation failed', { domainId, uid: student.boundUserId, studentDocId: student._id }, error);
        throw error;
    }
}

// A bulk import can stop partway through. Invalidate each saved row before processing the next one.
async function saveNumericScore(domainId: string, student: ScoreStudent, actor: number, exam: NumericExam, score: number, rank?: number | null) {
    const identity = { domainId, studentDocId: student._id };
    const now = new Date();
    const $set = { score, updatedAt: now, updatedBy: actor };
    const $setOnInsert = { _id: new ObjectId(), createdAt: now, createdBy: actor };
    if ('season' in exam) {
        await patScoreColl.updateOne({ ...identity, ...exam }, { $set, $setOnInsert }, { upsert: true });
    } else if ('round' in exam) {
        await cspScoreColl.updateOne({ ...identity, ...exam }, { $set, $setOnInsert }, { upsert: true });
    } else {
        // Bulk imports supply no rank and preserve any rank entered by hand.
        const changes = rank === undefined ? { $set, $setOnInsert: { ...$setOnInsert, rank: null } } : { $set: { ...$set, rank }, $setOnInsert };
        await gpltScoreColl.updateOne({ ...identity, ...exam }, changes, { upsert: true });
    }
    await invalidateScoreProgress(domainId, student);
}

async function invalidateDeletedScore(domainId: string, removed: { studentDocId: ObjectId } | null) {
    if (!removed) return;
    const student = await userBindModel.getStudent(domainId, removed.studentDocId);
    if (student) await invalidateScoreProgress(domainId, student);
}

function parseScoreImport(text: string, columns: string[]): { rows: Record<string, string>[]; errors: string[] } {
    const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
    const rows: Record<string, string>[] = [];
    const errors: string[] = [];
    lines.forEach((line, idx) => {
        const primaryDelimiter = /[,\t]/.test(line) ? /[,\t]/ : /\s+/;
        const cells = line
            .split(primaryDelimiter)
            .map((c) => c.trim())
            .filter(Boolean);
        if (cells.length < columns.length) {
            errors.push(`第 ${idx + 1} 行: 字段数不足，需要 ${columns.length} 列`);
            return;
        }
        const row: Record<string, string> = {};
        columns.forEach((col, i) => {
            row[col] = cells[i] || '';
        });
        rows.push(row);
    });
    return { rows, errors };
}

export class AdminScoresHandler extends Handler {
    async prepare() {
        if (!canManageAllTasks(this.user as any)) this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    @param('tab', Types.String, true)
    @param('level', Types.String, true)
    @param('year', Types.Int, true)
    async get({ domainId }: { domainId: string }, tab = 'pat', level = '', year = 0) {
        const settings = await taskModel.getDomainSettings(domainId);
        let scores: any[] = [];
        let stayEvents: any[] = [];
        let schools: any[] = [];
        if (tab === 'pat') {
            const filter: any = { domainId };
            if (level && PAT_LEVELS_OK.includes(level as PatLevel)) filter.level = level;
            if (year) filter.year = year;
            scores = await patScoreColl.find(filter).sort({ year: -1, season: 1, studentDocId: 1 }).limit(500).toArray();
        } else if (tab === 'gplt') {
            const filter: any = { domainId };
            if (level && GPLT_LEVELS_OK.includes(level as GpltLevel)) filter.level = level;
            if (year) filter.year = year;
            scores = await gpltScoreColl.find(filter).sort({ year: -1, studentDocId: 1 }).limit(500).toArray();
        } else if (tab === 'csp') {
            const filter: any = { domainId };
            scores = await cspScoreColl.find(filter).sort({ round: -1, studentDocId: 1 }).limit(500).toArray();
        } else if (tab === 'cacc') {
            const filter: any = { domainId };
            if (isCaccStage(level)) filter.stage = level;
            if (year) filter.year = year;
            scores = await caccScoreColl.find(filter).sort({ year: -1, stage: 1, studentDocId: 1 }).limit(500).toArray();
        } else if (tab === 'stay') {
            stayEvents = await taskModel.listStayEvents(domainId, year ? { year } : {});
            schools = (await loadTaskDirectoryCatalog(domainId)).schools;
        }
        // Scores are keyed by studentDocId — join student records for display
        // (学号/姓名/学校) plus bound OJ users for uname. Stay events remain
        // userId-keyed (not re-keyed), so collect their uids separately.
        const studentDocIds = Array.from(new Set(scores.map((s) => String(s.studentDocId)))).map((s) => new ObjectId(s));
        const studentDict: Record<string, any> = {};
        const boundUids: number[] = [];
        const studentsById = await userBindModel.getStudentsByIds(domainId, studentDocIds);
        for (const sid of studentDocIds) {
            const st = studentsById[String(sid)];
            if (!st) continue;
            studentDict[String(sid)] = {
                studentId: st.studentId,
                realName: st.realName,
                schoolId: st.schoolId,
                boundUserId: st.boundUserId,
            };
            if (st.boundUserId) boundUids.push(st.boundUserId);
        }
        const uids = Array.from(new Set([...boundUids, ...stayEvents.map((e) => e.userId)]));
        const udict = await UserModel.getList(domainId, uids);
        this.response.template = 'admin_tasks_scores.html';
        this.response.body = { tab, scores, stayEvents, schools, udict, studentDict, settings, level, year };
    }

    // PAT single entry
    @param('studentId', Types.String)
    @param('level', Types.String)
    @param('year', Types.Int)
    @param('season', Types.String)
    @param('score', Types.Float)
    async postPat({ domainId }: { domainId: string }, studentId: string, level: string, year: number, season: string, score: number) {
        if (!PAT_LEVELS_OK.includes(level as PatLevel)) throw new ValidationError('level');
        if (!PAT_SEASONS_OK.includes(season as PatSeason)) throw new ValidationError('season');
        const student = await findStudentDoc(domainId, studentId);
        if (!student) throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案`);
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxPatScore);
        await saveNumericScore(domainId, student, this.user._id, { level: level as PatLevel, year, season: season as PatSeason }, safe);
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'pat' } });
    }

    @param('id', Types.ObjectId)
    async postPatDelete({ domainId }: { domainId: string }, id: ObjectId) {
        await invalidateDeletedScore(domainId, await patScoreColl.findOneAndDelete({ domainId, _id: id }));
        this.response.body = { success: true };
    }

    // PAT bulk import — format per line: 学号,级别(advanced|basic),年,季节,分
    @param('text', Types.Content)
    async postPatImport({ domainId }: { domainId: string }, text: string) {
        const settings = await taskModel.getDomainSettings(domainId);
        const { rows, errors } = parseScoreImport(text, ['studentId', 'level', 'year', 'season', 'score']);
        let imported = 0;
        const rowErrors: string[] = [...errors];
        for (const r of rows) {
            const student = await findStudentDoc(domainId, r.studentId);
            if (!student) {
                rowErrors.push(`学号 ${r.studentId}: 未找到学生档案`);
                continue;
            }
            if (!PAT_LEVELS_OK.includes(r.level as PatLevel)) {
                rowErrors.push(`学号 ${r.studentId}: 等级无效 (advanced/basic)`);
                continue;
            }
            const score = Number.parseFloat(r.score);
            if (Number.isNaN(score) || score < 0 || score > settings.maxPatScore) {
                rowErrors.push(`学号 ${r.studentId}: 分数无效 (0-${settings.maxPatScore})`);
                continue;
            }
            if (!PAT_SEASONS_OK.includes(r.season as PatSeason)) {
                rowErrors.push(`学号 ${r.studentId}: 季节无效 (spring/summer/autumn/winter)`);
                continue;
            }
            const year = Number.parseInt(r.year, 10);
            if (!year) {
                rowErrors.push(`学号 ${r.studentId}: 年份无效`);
                continue;
            }
            await saveNumericScore(domainId, student, this.user._id, { level: r.level as PatLevel, year, season: r.season as PatSeason }, score);
            imported++;
        }
        this.response.body = { success: true, imported, errors: rowErrors };
    }

    // GPLT single entry
    @param('studentId', Types.String)
    @param('level', Types.String)
    @param('year', Types.Int)
    @param('score', Types.Float)
    @param('rank', Types.Int, true)
    async postGplt({ domainId }: { domainId: string }, studentId: string, level: string, year: number, score: number, rank: number) {
        if (!GPLT_LEVELS_OK.includes(level as GpltLevel)) throw new ValidationError('level');
        const student = await findStudentDoc(domainId, studentId);
        if (!student) throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案`);
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxGpltScore);
        await saveNumericScore(domainId, student, this.user._id, { level: level as GpltLevel, year }, safe, rank || null);
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'gplt' } });
    }

    @param('id', Types.ObjectId)
    async postGpltDelete({ domainId }: { domainId: string }, id: ObjectId) {
        await invalidateDeletedScore(domainId, await gpltScoreColl.findOneAndDelete({ domainId, _id: id }));
        this.response.body = { success: true };
    }

    // GPLT bulk import — format per line: 学号,级别(school|national),年,分
    @param('text', Types.Content)
    async postGpltImport({ domainId }: { domainId: string }, text: string) {
        const settings = await taskModel.getDomainSettings(domainId);
        const { rows, errors } = parseScoreImport(text, ['studentId', 'level', 'year', 'score']);
        let imported = 0;
        const rowErrors: string[] = [...errors];
        for (const r of rows) {
            const student = await findStudentDoc(domainId, r.studentId);
            if (!student) {
                rowErrors.push(`学号 ${r.studentId}: 未找到学生档案`);
                continue;
            }
            if (!GPLT_LEVELS_OK.includes(r.level as GpltLevel)) {
                rowErrors.push(`学号 ${r.studentId}: 级别无效 (school/national)`);
                continue;
            }
            const year = Number.parseInt(r.year, 10);
            if (!year) {
                rowErrors.push(`学号 ${r.studentId}: 年份无效`);
                continue;
            }
            const score = Number.parseFloat(r.score);
            if (Number.isNaN(score) || score < 0 || score > settings.maxGpltScore) {
                rowErrors.push(`学号 ${r.studentId}: 分数无效 (0-${settings.maxGpltScore})`);
                continue;
            }
            await saveNumericScore(domainId, student, this.user._id, { level: r.level as GpltLevel, year }, score);
            imported++;
        }
        this.response.body = { success: true, imported, errors: rowErrors };
    }

    // CSP single entry
    @param('studentId', Types.String)
    @param('round', Types.Int)
    @param('score', Types.Float)
    async postCsp({ domainId }: { domainId: string }, studentId: string, round: number, score: number) {
        if (!round || round < 1) throw new ValidationError('round', null, localizedErrorText`认证次数无效`);
        const student = await findStudentDoc(domainId, studentId);
        if (!student) throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案`);
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxCspScore);
        await saveNumericScore(domainId, student, this.user._id, { round }, safe);
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'csp' } });
    }

    @param('id', Types.ObjectId)
    async postCspDelete({ domainId }: { domainId: string }, id: ObjectId) {
        await invalidateDeletedScore(domainId, await cspScoreColl.findOneAndDelete({ domainId, _id: id }));
        this.response.body = { success: true };
    }

    // CSP bulk import — format per line: 学号,轮次,分
    @param('text', Types.Content)
    async postCspImport({ domainId }: { domainId: string }, text: string) {
        const settings = await taskModel.getDomainSettings(domainId);
        const { rows, errors } = parseScoreImport(text, ['studentId', 'round', 'score']);
        let imported = 0;
        const rowErrors: string[] = [...errors];
        for (const r of rows) {
            const student = await findStudentDoc(domainId, r.studentId);
            if (!student) {
                rowErrors.push(`学号 ${r.studentId}: 未找到学生档案`);
                continue;
            }
            const round = Number.parseInt(r.round, 10);
            if (!round) {
                rowErrors.push(`学号 ${r.studentId}: 轮次无效`);
                continue;
            }
            const score = Number.parseFloat(r.score);
            if (Number.isNaN(score) || score < 0 || score > settings.maxCspScore) {
                rowErrors.push(`学号 ${r.studentId}: 分数无效 (0-${settings.maxCspScore})`);
                continue;
            }
            await saveNumericScore(domainId, student, this.user._id, { round }, score);
            imported++;
        }
        this.response.body = { success: true, imported, errors: rowErrors };
    }

    // CACC single entry — overwrites (may lower) the award for (student, year, stage).
    @param('studentId', Types.String)
    @param('year', Types.Int)
    @param('stage', Types.String)
    @param('award', Types.String)
    async postCacc({ domainId }: { domainId: string }, studentId: string, year: number, stage: string, award: string) {
        if (!isCaccYear(year)) throw new ValidationError('year', null, localizedErrorText`年份无效，请填写 2000 到 2099 之间的年份`);
        const safeStage = parseCaccStage(stage);
        if (!safeStage) throw new ValidationError('stage', null, localizedErrorText`CACC 级别无效，请选择区域赛或决赛`);
        const safeAward = parseCaccAward(award);
        if (!safeAward) throw new ValidationError('award', null, localizedErrorText`CACC 等级无效，请选择一等奖、二等奖、三等奖或参赛`);
        const student = await findStudentDoc(domainId, studentId);
        if (!student) throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案`);
        await caccScoreColl.updateOne(
            { domainId, studentDocId: student._id, year, stage: safeStage },
            {
                $set: { award: safeAward, updatedAt: new Date(), updatedBy: this.user._id },
                $setOnInsert: { _id: new ObjectId(), createdAt: new Date(), createdBy: this.user._id },
            },
            { upsert: true },
        );
        await invalidateScoreProgress(domainId, student);
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'cacc' } });
    }

    @param('id', Types.ObjectId)
    async postCaccDelete({ domainId }: { domainId: string }, id: ObjectId) {
        await invalidateDeletedScore(domainId, await caccScoreColl.findOneAndDelete({ domainId, _id: id }));
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'cacc' } });
    }

    // CACC bulk import — format per line: 学号,年份,级别,等级. Never lowers an existing award.
    @param('text', Types.Content)
    async postCaccImport({ domainId }: { domainId: string }, text: string) {
        const { rows, errors } = parseScoreImport(text, ['studentId', 'year', 'stage', 'award']);
        let imported = 0;
        const rowErrors: string[] = [...errors];
        for (const r of rows) {
            const year = parseCaccYear(r.year);
            if (year === null) {
                rowErrors.push(`学号 ${r.studentId}: 年份无效 (2000-2099)`);
                continue;
            }
            const stage = parseCaccStage(r.stage);
            if (!stage) {
                rowErrors.push(`学号 ${r.studentId}: 级别无效 (区域赛/决赛)`);
                continue;
            }
            const award = parseCaccAward(r.award);
            if (!award) {
                rowErrors.push(`学号 ${r.studentId}: 等级无效 (一等奖/二等奖/三等奖/参赛)`);
                continue;
            }
            const student = await findStudentDoc(domainId, r.studentId);
            if (!student) {
                rowErrors.push(`学号 ${r.studentId}: 未找到学生档案`);
                continue;
            }
            const key = { domainId, studentDocId: student._id, year, stage };
            const existing = await caccScoreColl.findOne(key);
            const decision = decideCaccImport(existing?.award ?? null, award);
            if (decision === 'skip') {
                rowErrors.push(
                    `学号 ${r.studentId}: ${year} 年${CACC_STAGE_LABELS[stage]}已有更高等级（${CACC_AWARD_LABELS[existing!.award]}），本行${CACC_AWARD_LABELS[award]}已跳过`,
                );
                continue;
            }
            if (decision === 'insert') {
                await caccScoreColl.insertOne({ _id: new ObjectId(), ...key, award, createdAt: new Date(), createdBy: this.user._id });
            } else if (decision === 'upgrade') {
                await caccScoreColl.updateOne({ _id: existing!._id }, { $set: { award, updatedAt: new Date(), updatedBy: this.user._id } });
            }
            if (decision !== 'unchanged') await invalidateScoreProgress(domainId, student);
            imported++;
        }
        this.response.body = { success: true, imported, errors: rowErrors };
    }

    // ─── 留校次数（stay events）─────────────────────────────────────────
    //
    // Each row = one stay event. Multiple entries per (user, year) are
    // intentionally allowed — admin backfilling 3 historical stays should
    // submit 3 entries. Auto-generated entries from task completions
    // (source = `task:<aid>`) are listed alongside manual ones; admin can
    // delete either via postStayDelete.

    @param('schoolId', Types.ObjectId)
    @param('studentId', Types.String)
    @param('realName', Types.String)
    @param('year', Types.Int)
    async postStay({ domainId }: { domainId: string }, schoolId: ObjectId, studentId: string, realName: string, year: number) {
        const r = await taskModel.addManualStayEvent(domainId, schoolId, studentId.trim(), realName.trim(), year, this.user._id);
        if (r.ok === false) {
            stayValidation(r.localizedReason);
        }
        this.response.redirect = this.url('admin_tasks_scores', { query: { tab: 'stay' } });
    }

    @param('text', Types.Content)
    @param('schoolId', Types.ObjectId)
    async postStayImport({ domainId }: { domainId: string }, text: string, schoolId: ObjectId) {
        const { rows, errors } = parseScoreImport(text, ['studentId', 'realName', 'year']);
        let imported = 0;
        const rowErrors: string[] = [...errors];
        for (const r of rows) {
            const year = Number.parseInt(r.year, 10);
            if (!year || year < 1900 || year > 2099) {
                rowErrors.push(`学号 ${r.studentId}: 年份无效`);
                continue;
            }
            const res = await taskModel.addManualStayEvent(domainId, schoolId, r.studentId, r.realName, year, this.user._id);
            if (!res.ok) rowErrors.push(`学号 ${r.studentId}: ${'reason' in res ? res.reason : '添加失败'}`);
            else imported++;
        }
        this.response.body = { success: true, imported, errors: rowErrors };
    }

    @param('id', Types.ObjectId)
    async postStayDelete({ domainId }: { domainId: string }, id: ObjectId) {
        await taskModel.deleteStayEvent(domainId, id);
        this.response.body = { success: true };
    }
}

class AdminSettingsHandler extends Handler {
    async prepare() {
        if (!canManageAllTasks(this.user as any)) this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
    }

    async get({ domainId }: { domainId: string }) {
        const settings = await taskModel.getDomainSettings(domainId);
        this.response.template = 'admin_tasks_settings.html';
        this.response.body = { settings };
    }

    @param('maxPatScore', Types.Float, true)
    @param('maxGpltScore', Types.Float, true)
    @param('maxCspScore', Types.Float, true)
    async post({ domainId }: { domainId: string }, maxPatScore: number, maxGpltScore: number, maxCspScore: number) {
        await taskModel.setDomainSettings(
            domainId,
            {
                maxPatScore: maxPatScore || undefined,
                maxGpltScore: maxGpltScore || undefined,
                maxCspScore: maxCspScore || undefined,
            },
            this.user._id,
        );
        this.response.redirect = this.url('admin_tasks_settings');
    }
}

// ─── Token-gated scores API (auth-token channel `scores`) ────────────────────
//
// Powers the desktop toolkit's score-entry tool. Auth = the `scores` channel on
// a user-bound access token (minted by an admin in /admin/authtoken); the data
// scope = the token's `scopeFilters.years` (attribute scope — a scoped token can
// read/write ONLY its allowed years). Full Hydro-admin is NOT required: an admin
// delegates narrow score-entry by issuing a token with channels:['scores'] +
// scopeFilters:{years:[…]}. Currently covers GPLT (天梯赛); PAT/CSP can be added
// as sibling routes the same way. This is the first plugin consumer of the
// auth-token system (validates the plugin-api export) + of scopeFilters.
// Shared base for the token-gated /api/scores/* endpoints: bound-user check +
// year-scope parsing + student-identity resolution. GPLT/PAT carry a year so
// they honor the token's year scope; CSP has no year (see CspScoresApiHandler).
abstract class ScoresApiBase extends Handler {
    noCheckPermView = true;
    scopeYears: number[] | null = null;
    authoritativeDomainId = '';

    async prepare() {
        const { doc, scopeFilters } = await requireAuthToken(this, 'scores');
        // Scores carry createdBy/updatedBy; a pure service token (no bound user)
        // must not author them.
        if (doc.uid == null) throw new ForbiddenError(localizedErrorText`录入分数需要绑定用户的令牌`);
        const currentDomainId = String(this.domain?._id || '');
        if (!currentDomainId || String(doc.domainId || '') !== currentDomainId) {
            throw new ForbiddenError(localizedErrorText`令牌所属域与当前请求域不一致`);
        }
        this.authoritativeDomainId = currentDomainId;
        const ys = scopeFilters.years;
        this.scopeYears = Array.isArray(ys) ? ys.filter((y): y is number => Number.isInteger(y)) : null; // null = unscoped (no year constraint)
    }

    protected resolveDomainId(fallbackDomainId?: string): string {
        const domainId = this.authoritativeDomainId || String(this.domain?._id || '');
        if (domainId) return domainId;
        if (fallbackDomainId) return fallbackDomainId;
        throw new ForbiddenError(localizedErrorText`请求域无效`);
    }

    /** Whether this token may read/write `year`. */
    protected yearAllowed(year: number): boolean {
        return this.scopeYears === null || this.scopeYears.includes(year);
    }

    /** Resolve studentDocId → {studentId, realName} for a result set. */
    protected async studentDict(domainId: string, docs: any[]) {
        const ids = Array.from(new Set(docs.map((s) => String(s.studentDocId)))).map((s) => new ObjectId(s));
        const dict: Record<string, { studentId: string; realName: string }> = {};
        const studentsById = await userBindModel.getStudentsByIds(domainId, ids);
        for (const sid of ids) {
            const st = studentsById[String(sid)];
            if (st) dict[String(sid)] = { studentId: st.studentId, realName: st.realName };
        }
        return dict;
    }
}

class ScoresApiHandler extends ScoresApiBase {
    @param('year', Types.Int, true)
    @param('level', Types.String, true)
    async get({ domainId: argDomainId }: { domainId: string }, year = 0, level = '') {
        const domainId = this.resolveDomainId(argDomainId);
        const filter: any = { domainId };
        if (level && GPLT_LEVELS_OK.includes(level as GpltLevel)) filter.level = level;
        if (year) {
            if (!this.yearAllowed(year)) {
                this.response.body = { domainId, scopeYears: this.scopeYears, scores: [] };
                return;
            }
            filter.year = year;
        } else if (this.scopeYears) {
            filter.year = { $in: this.scopeYears };
        }
        // `any[]` matches AdminScoresHandler — the `db.collection<T>` wrapper here
        // doesn't propagate T through `.find().toArray()` (pre-existing quirk).
        const docs: any[] = await gpltScoreColl.find(filter).sort({ year: -1, studentDocId: 1 }).limit(500).toArray();
        const dict = await this.studentDict(domainId, docs);
        this.response.body = {
            domainId,
            scopeYears: this.scopeYears,
            scores: docs.map((d) => ({
                id: d._id.toHexString(),
                studentId: dict[String(d.studentDocId)]?.studentId || '',
                realName: dict[String(d.studentDocId)]?.realName || '',
                level: d.level,
                year: d.year,
                score: d.score,
                rank: d.rank,
            })),
        };
    }

    @param('studentId', Types.String)
    @param('level', Types.String)
    @param('year', Types.Int)
    @param('score', Types.Float)
    @param('rank', Types.Int, true)
    async postUpsert({ domainId: argDomainId }: { domainId: string }, studentId: string, level: string, year: number, score: number, rank: number) {
        const domainId = this.resolveDomainId(argDomainId);
        if (!GPLT_LEVELS_OK.includes(level as GpltLevel)) throw new ValidationError('level');
        if (!this.yearAllowed(year)) throw new ForbiddenError(localizedErrorText`令牌无权录入 ${year} 年的分数`);
        const student = await findStudentDoc(domainId, studentId);
        if (!student) {
            throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案(或跨校重名)`);
        }
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxGpltScore);
        await saveNumericScore(domainId, student, this.user._id, { level: level as GpltLevel, year }, safe, rank || null);
        await OplogModel.log(this as any, 'scores.gplt.upsert', {
            worker: this.user.uname,
            studentId,
            level,
            year,
            score: safe,
            rank: rank || null,
        });
        this.response.body = { ok: true };
    }
}

// PAT (机试) — keyed by (level, year, season). Year-scoped like GPLT.
class PatScoresApiHandler extends ScoresApiBase {
    @param('year', Types.Int, true)
    @param('level', Types.String, true)
    @param('season', Types.String, true)
    async get({ domainId: argDomainId }: { domainId: string }, year = 0, level = '', season = '') {
        const domainId = this.resolveDomainId(argDomainId);
        const filter: any = { domainId };
        if (level && PAT_LEVELS_OK.includes(level as PatLevel)) filter.level = level;
        if (season && PAT_SEASONS_OK.includes(season as PatSeason)) filter.season = season;
        if (year) {
            if (!this.yearAllowed(year)) {
                this.response.body = { domainId, scopeYears: this.scopeYears, scores: [] };
                return;
            }
            filter.year = year;
        } else if (this.scopeYears) {
            filter.year = { $in: this.scopeYears };
        }
        const docs: any[] = await patScoreColl.find(filter).sort({ year: -1, season: 1, studentDocId: 1 }).limit(500).toArray();
        const dict = await this.studentDict(domainId, docs);
        this.response.body = {
            domainId,
            scopeYears: this.scopeYears,
            scores: docs.map((d) => ({
                id: d._id.toHexString(),
                studentId: dict[String(d.studentDocId)]?.studentId || '',
                realName: dict[String(d.studentDocId)]?.realName || '',
                level: d.level,
                year: d.year,
                season: d.season,
                score: d.score,
            })),
        };
    }

    @param('studentId', Types.String)
    @param('level', Types.String)
    @param('year', Types.Int)
    @param('season', Types.String)
    @param('score', Types.Float)
    async postUpsert({ domainId: argDomainId }: { domainId: string }, studentId: string, level: string, year: number, season: string, score: number) {
        const domainId = this.resolveDomainId(argDomainId);
        if (!PAT_LEVELS_OK.includes(level as PatLevel)) throw new ValidationError('level');
        if (!PAT_SEASONS_OK.includes(season as PatSeason)) throw new ValidationError('season');
        if (!this.yearAllowed(year)) throw new ForbiddenError(localizedErrorText`令牌无权录入 ${year} 年的分数`);
        const student = await findStudentDoc(domainId, studentId);
        if (!student) {
            throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案(或跨校重名)`);
        }
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxPatScore);
        await saveNumericScore(domainId, student, this.user._id, { level: level as PatLevel, year, season: season as PatSeason }, safe);
        await OplogModel.log(this as any, 'scores.pat.upsert', {
            worker: this.user.uname,
            studentId,
            level,
            year,
            season,
            score: safe,
        });
        this.response.body = { ok: true };
    }
}

// CSP (认证) — keyed by `round` only; the doc has NO year, so the token's
// year scope cannot constrain it. Any bound-user `scores` token may read/write
// CSP (the year-scope simply has nothing to filter). scopeYears is still echoed
// for client display.
class CspScoresApiHandler extends ScoresApiBase {
    @param('round', Types.Int, true)
    async get({ domainId: argDomainId }: { domainId: string }, round = 0) {
        const domainId = this.resolveDomainId(argDomainId);
        const filter: any = { domainId };
        if (round) filter.round = round;
        const docs: any[] = await cspScoreColl.find(filter).sort({ round: -1, studentDocId: 1 }).limit(500).toArray();
        const dict = await this.studentDict(domainId, docs);
        this.response.body = {
            domainId,
            scopeYears: this.scopeYears,
            scores: docs.map((d) => ({
                id: d._id.toHexString(),
                studentId: dict[String(d.studentDocId)]?.studentId || '',
                realName: dict[String(d.studentDocId)]?.realName || '',
                round: d.round,
                score: d.score,
            })),
        };
    }

    @param('studentId', Types.String)
    @param('round', Types.Int)
    @param('score', Types.Float)
    async postUpsert({ domainId: argDomainId }: { domainId: string }, studentId: string, round: number, score: number) {
        const domainId = this.resolveDomainId(argDomainId);
        if (!round || round < 1) throw new ValidationError('round', null, localizedErrorText`认证次数无效`);
        const student = await findStudentDoc(domainId, studentId);
        if (!student) {
            throw new ValidationError('studentId', null, localizedErrorText`学号 ${studentId}: 未找到学生档案(或跨校重名)`);
        }
        const settings = await taskModel.getDomainSettings(domainId);
        const safe = clampScore(score, settings.maxCspScore);
        await saveNumericScore(domainId, student, this.user._id, { round }, safe);
        await OplogModel.log(this as any, 'scores.csp.upsert', {
            worker: this.user.uname,
            studentId,
            round,
            score: safe,
        });
        this.response.body = { ok: true };
    }
}

// ─── Route registration ──────────────────────────────────────────────────

export function applyHandlers(ctx: Context) {
    // Token-gated (auth-token channel `scores`); no PRIV gate — prepare() enforces.
    ctx.Route('scores_api_gplt', '/api/scores/gplt', ScoresApiHandler);
    ctx.Route('scores_api_pat', '/api/scores/pat', PatScoresApiHandler);
    ctx.Route('scores_api_csp', '/api/scores/csp', CspScoresApiHandler);
    // User-facing
    ctx.Route('tasks_center', '/tasks', TaskCenterHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('tasks_my', '/tasks/my', TaskMyHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('tasks_detail', '/tasks/:tid', TaskDetailHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('tasks_assignment_actions', '/tasks/assignments/:aid', TaskAssignmentActionHandler, PRIV.PRIV_USER_PROFILE);

    // Admin
    ctx.Route('admin_tasks', '/admin/tasks', AdminTasksListHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_create', '/admin/tasks/create', AdminTasksEditHandler, PRIV.PRIV_USER_PROFILE);
    // Problem search endpoint MUST be registered before :tid/edit etc., since
    // Hydro's router won't try /admin/tasks/api/problems/search against the
    // ObjectId param regex — but defensive ordering avoids future confusion.
    ctx.Route('admin_tasks_api_problems', '/admin/tasks/api/problems/search', AdminTasksProblemSearchHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_edit', '/admin/tasks/:tid/edit', AdminTasksEditHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_assign_students', '/admin/tasks/:tid/assign/students', AdminTasksAssignStudentSearchHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_assign_preview', '/admin/tasks/:tid/assign-preview', AdminTasksAssignPreviewHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_assign', '/admin/tasks/:tid/assign', AdminTasksAssignHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_override', '/admin/tasks/:tid/override', AdminTasksOverrideHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_candidates', '/admin/tasks/:tid/candidates', AdminTasksCandidatesHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_stats', '/admin/tasks/:tid/stats', AdminTasksStatsHandler, PRIV.PRIV_USER_PROFILE);

    ctx.Route('admin_tasks_scores', '/admin/tasks/scores', AdminScoresHandler, PRIV.PRIV_USER_PROFILE);
    ctx.Route('admin_tasks_settings', '/admin/tasks/settings', AdminSettingsHandler, PRIV.PRIV_USER_PROFILE);
}
