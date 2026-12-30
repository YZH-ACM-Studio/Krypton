import assert from 'assert';
import { pick } from 'lodash';
import { ObjectId } from 'mongodb';
import { assertSetCreateAllowed } from '@hydrooj/common';
import { sortFiles } from '@hydrooj/utils/lib/utils';
import {
    localizeErrorParameter,
    localizedErrorText,
    FileLimitExceededError,
    FileUploadError,
    NotFoundError,
    PermissionError,
    ValidationError,
} from '../error';
import { Tdoc, TrainingDoc } from '../interface';
import { canonicalProblemSetAudience, problemSetAudienceOf } from '../lib/problem-set-audience';
import { problemSetIntroPids, serializeProblemSetIntro } from '../lib/problem-set-stage';
import { rejectSetConfigError } from '../lib/set-config-error';
import { gradeRosterRequested } from '../lib/teach-route';
import { isProblemSetKind } from '../lib/training-kind';
import { logger } from '../logger';
import { PERM, PRIV } from '../model/builtin';
import { contextualCompletionService } from '../model/contextual-completion';
import * as oplog from '../model/oplog';
import { practiceIntegrityService } from '../model/practice-integrity';
import problem from '../model/problem';
import { assertProblemBankSelection } from '../model/problem-access';
import storage from '../model/storage';
import system from '../model/system';
import { canManageProblemSet, problemSetAccessService } from '../model/problem-set-access';
import {
    canDeleteTeachContainer,
    isActiveTeachCollaboratorForPracticeDoc,
    resolveTeachCapabilities,
} from '../lib/teach-permissions';
import * as training from '../model/training';
import user from '../model/user';
import { Handler, param, post, Types } from '../service/server';
import { studentDirectory, type StudentDirectoryGroup } from '../service/student-directory';
import {
    assertGroupsAttachable,
    describeGroupRefs,
    listAttachableGroups,
    parseGroupIdList,
    type GroupRefView,
} from '../lib/user-group-attach';
import { getVisibleReferencedProblems, normalizeProblemDocIds } from './problem-reference';
import { loadCompletedPidsByUid } from '../lib/practice-roster-load';
import { assemblePracticeRosterMembers, PRACTICE_ROSTER_ENROLL_LIMIT, serializePracticeRosterProblems } from '../lib/practice-roster';

type AssertPracticeProblemKinds = (
    domainId: string,
    type: 'practice',
    nextPids: readonly number[],
    previousPids?: readonly number[],
) => Promise<void>;

// A static import loads document → bus, which reads the global app.
// Route tests import this handler with no app, so bind the guard here.
function bindPracticeProblemKinds(): AssertPracticeProblemKinds {
    try {
        const guard = require('../lib/container-problem-kinds') as { assertContainerProblemKinds: AssertPracticeProblemKinds };
        return guard.assertContainerProblemKinds;
    } catch (error) {
        if (!(error instanceof ReferenceError)) throw error;
        const failure = error;
        return async () => {
            throw failure;
        };
    }
}

const assertPracticeProblemKinds = bindPracticeProblemKinds();

async function _parseDagJson(domainId: string, _dag: string): Promise<Tdoc['dag']> {
    const parsed = [];
    try {
        const dag = JSON.parse(_dag);
        assert(dag instanceof Array, 'dag must be an array');
        const ids = new Set(dag.map((s) => s._id));
        assert(dag.length, 'must have at least one node');
        assert(dag.length === ids.size, '_id must be unique');
        for (const node of dag) {
            assert(node._id && Number.isFinite(+node._id), 'each node should have a _id');
            assert(typeof node.title === 'string', 'each node shoule have a title');
            assert(node.requireNids instanceof Array);
            assert(node.pids instanceof Array);
            if (Object.hasOwn(node, 'sections')) {
                throw new Error('题集阶段不支持小节');
            }
            for (const nid of node.requireNids) {
                assert(ids.has(nid) && nid !== node._id, `required nid ${nid} not found`);
            }
            const newNode = {
                _id: +node._id,
                title: node.title,
                requireNids: Array.from(new Set(node.requireNids.map((nid: unknown) => +nid))),
                pids: normalizeProblemDocIds(node.pids),
            };
            parsed.push(newNode);
        }
        const byId = new Map<number, (typeof parsed)[number]>();
        for (const node of parsed) {
            assert(!byId.has(node._id), '_id must be unique');
            byId.set(node._id, node);
        }
        // Full directed-graph cycle check (3-color DFS) rejects arbitrary 2+ node prerequisite cycles.
        const state = new Map<number, 1 | 2>();
        const visit = (id: number) => {
            const current = state.get(id);
            if (current === 2) return;
            if (current === 1) throw new ValidationError('dag', null, localizedErrorText`练习阶段数据无效。`);
            state.set(id, 1);
            const node = byId.get(id);
            if (!node) throw new ValidationError('dag', null, localizedErrorText`练习阶段数据无效。`);
            for (const required of node.requireNids) visit(required);
            state.set(id, 2);
        };
        for (const node of parsed) visit(node._id);
    } catch (e) {
        if (e instanceof ValidationError) throw e;
        throw localizeErrorParameter(new ValidationError('dag', null, e.message), 2, 'The training structure is invalid: {0}', e.message);
    }
    return parsed;
}

/**
 * Krypton §10：course（kind='course'）与 training 共用 docType 40，但走
 * 各自的 /course 路由。训练系列 handler 必须拒绝 course 文档，否则
 * course 的班级可见性 / PERM_EDIT_COURSE 会被训练路由绕过（对抗性审查
 * #1/#2）。
 */
const OPTIONAL_BOOLEAN = [
    (v: unknown) => (v === undefined || v === null || v === '' ? undefined : !!(v && !['false', 'off', 'no', '0'].includes(String(v)))),
    null,
    'convert',
] as unknown as typeof Types.Boolean;

function assertProblemSet(tdoc: { kind?: string }): void {
    if (!isProblemSetKind(tdoc?.kind)) throw new NotFoundError(localizedErrorText`training`);
}

function trainingGroupsUnrestricted(actor: { hasPriv(...priv: number[]): boolean; hasPerm(...perm: bigint[]): boolean }): boolean {
    return actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPerm(PERM.PERM_EDIT_TRAINING);
}

function mergeTrainingGroupViews(
    attachable: readonly GroupRefView[],
    described: readonly GroupRefView[],
): GroupRefView[] {
    const merged: GroupRefView[] = [];
    const seen = new Set<string>();
    for (const view of attachable) {
        if (seen.has(view._id)) continue;
        seen.add(view._id);
        merged.push(view);
    }
    for (const view of described) {
        if (seen.has(view._id)) continue;
        seen.add(view._id);
        merged.push(view);
    }
    return merged;
}

const CALENDAR_MAX_SPAN_MS = 42 * 24 * 60 * 60 * 1000;

function rejectCalendar(domainId: string, uid: number, field: 'view' | 'from' | 'to', reason: string): never {
    logger.info('student calendar rejected domain=%s uid=%d field=%s reason=%s', domainId, uid, field, reason);
    throw new ValidationError(field);
}

function parseCalendarBound(value: string | undefined, field: 'from' | 'to', domainId: string, uid: number): Date {
    if (typeof value !== 'string' || value.trim() === '') rejectCalendar(domainId, uid, field, 'missing');
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) rejectCalendar(domainId, uid, field, 'invalid');
    return new Date(ms);
}

function parseCalendarRange(domainId: string, uid: number, fromRaw?: string, toRaw?: string): { from: Date; to: Date } {
    const from = parseCalendarBound(fromRaw, 'from', domainId, uid);
    const to = parseCalendarBound(toRaw, 'to', domainId, uid);
    const span = to.getTime() - from.getTime();
    if (!(span > 0)) rejectCalendar(domainId, uid, 'to', 'order');
    if (span > CALENDAR_MAX_SPAN_MS) rejectCalendar(domainId, uid, 'to', 'span');
    return { from, to };
}

class TrainingMainHandler extends Handler {
    @param('tab', Types.String, true)
    @param('page', Types.PositiveInt, true)
    @param('q', Types.String, true)
    @param('type', Types.String, true)
    @param('view', Types.String, true)
    @param('from', Types.String, true)
    @param('to', Types.String, true)
    async get(_domainId: string, tab?: string, page = 1, q = '', type?: string, view?: string, from?: string, to?: string) {
        const domainId = String(this.domain?._id);
        // Route tests import this handler with no app, so the list loader stays lazy.
        const { loadStudentCalendar, loadStudentSets } = require('../lib/student-sets-load') as typeof import('../lib/student-sets-load');
        const hrefs = {
            contest: (tid: string) => this.url('contest_detail', { tid }),
            homework: (tid: string) => this.url('homework_detail', { tid }),
            practice: (tid: string) => this.url('training_detail', { tid }),
            team: (batchId: string) => this.url('team_batch_detail', { batchId }),
        };
        if (view) {
            if (view !== 'calendar' && view !== 'home') rejectCalendar(domainId, this.user._id, 'view', 'view');
            if (!this.request.json) {
                this.response.redirect = this.url('training_main');
                return;
            }
            this.response.body = view === 'home'
                ? await loadStudentSets(domainId, this.user, { view }, hrefs, new Date())
                : await loadStudentCalendar(domainId, this.user, parseCalendarRange(domainId, this.user._id, from, to), hrefs, new Date());
            return;
        }
        const pageSize = Number(this.ctx.setting.get('pagination.training')) || 20;
        this.response.body = await loadStudentSets(
            domainId,
            this.user,
            { tab, page, q, type, practicePageSize: pageSize },
            hrefs,
            new Date(),
            (tdoc, doneByScope) => training.buildScopedTrainingProgress(tdoc, doneByScope),
        );
        this.response.template = 'student_sets.html';
    }
}

class TrainingDetailHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('uid', Types.PositiveInt, true)
    async get(_domainId: string, tid: ObjectId, uid = this.user._id) {
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        const tdoc = await training.get(domainId, tid);
        assertProblemSet(tdoc);
        const access = await problemSetAccessService.assertAccessible(domainId, this.user, tdoc);
        await this.ctx.parallel('training/get', tdoc, this);
        let enrollUsers: number[] = [];
        let shouldCompare = false;
        const pids = problemSetIntroPids(tdoc);
        if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE) && this.ctx.setting.get('training.enrolled-users')) {
            enrollUsers = (
                await training
                    .getMultiStatus(domainId, { docId: tid, uid: { $gt: 1 }, enroll: 1 })
                    .project({ uid: 1 })
                    .limit(500)
                    .toArray()
            ).map((x) => +x.uid);
            shouldCompare = uid !== this.user._id;
        } else uid = this.user._id;
        const [udoc, udict, pdict] = await Promise.all([
            user.getById(domainId, tdoc.owner),
            user.getListForRender(domainId, enrollUsers, this.user.hasPerm(PERM.PERM_VIEW_USER_PRIVATE_INFO)),
            getVisibleReferencedProblems(domainId, pids, this.user),
        ]);
        const missing = pids.filter((pid) => !pdict[pid]?.docId);
        const exist = pids.filter((pid) => pdict[pid]?.docId);
        const [psdict, selfPsdict, publishedIntegrity] = await Promise.all([
            problem.getListStatus(domainId, uid, exist),
            shouldCompare ? problem.getListStatus(domainId, this.user._id, exist) : {},
            practiceIntegrityService.getLatestPublished(domainId, 'problemSet', tdoc.docId),
        ]);
        const [contextualDoneByScope, selfContextualDoneByScope] = publishedIntegrity
            ? await Promise.all([
                  contextualCompletionService.getCompletedByScope(domainId, uid, 'problemSet', tdoc.docId),
                  shouldCompare
                      ? contextualCompletionService.getCompletedByScope(domainId, this.user._id, 'problemSet', tdoc.docId)
                      : Promise.resolve(null),
              ])
            : [null, null];
        const intro = serializeProblemSetIntro(tdoc, access, {
            psdict,
            publishedIntegrity,
            contextualDoneByScope,
            selfContextualDoneByScope,
        });
        const tsdoc = {
            ...(await training.getStatus(domainId, tdoc.docId, uid)),
            doneNids: intro.doneNids,
            donePids: intro.donePids,
            done: intro.done,
        };
        const groups = this.user.hasPerm(PERM.PERM_EDIT_DOMAIN) ? await user.listGroup(domainId) : [];
        const practiceAccess = await resolveTeachCapabilities(domainId, this.user, 'practice', tdoc);
        this.response.body = {
            tdoc,
            tsdoc,
            pids: intro.pids,
            pdict,
            psdict,
            ndict: intro.ndict,
            nsdict: intro.nsdict,
            udoc,
            udict,
            selfPsdict,
            groups,
            missing,
            completedProblemCount: intro.completedProblemCount,
            totalProblemCount: intro.totalProblemCount,
            integrityControlled: !!publishedIntegrity,
            access,
            canManage: practiceAccess.canEditContent,
            canDelete: practiceAccess.canDelete,
            canViewRoster: practiceAccess.canViewRoster || this.user.hasPerm(PERM.PERM_USERBIND_MANAGE_STUDENTS),
        };
        this.response.body.tdoc.description = this.response.body.tdoc.description
            .replace(/\(file:\/\//g, `(./${tdoc.docId}/file/`)
            .replace(/="file:\/\//g, `="./${tdoc.docId}/file/`);

        this.response.pjax = 'partials/training_detail.html';
        this.response.template = 'problem_set_detail.html';
    }

    @param('tid', Types.ObjectId)
    async postEnroll(domainId: string, tid: ObjectId) {
        this.checkPriv(PRIV.PRIV_USER_PROFILE);
        const tdoc = await training.get(domainId, tid);
        assertProblemSet(tdoc);
        if (await isActiveTeachCollaboratorForPracticeDoc(domainId, this.user._id, tdoc)) {
            throw new ValidationError('enroll', null, localizedErrorText`你是这个练习的协作者，不能以正式学生身份加入该练习。`);
        }
        await problemSetAccessService.assertAccessible(domainId, this.user, tdoc);
        await training.ensureEnrolled(domainId, tdoc.docId, this.user._id);
        this.back();
    }

    @param('tid', Types.ObjectId)
    async postDelete(domainId: string, tid: ObjectId) {
        const tdoc = await training.get(domainId, tid);
        assertProblemSet(tdoc);
        if (!canDeleteTeachContainer(this.user, 'practice', tdoc)) {
            await problemSetAccessService.assertAccessible(domainId, this.user, tdoc);
            throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        }
        await Promise.all([
            training.del(domainId, tid),
            storage.del(tdoc.files?.map((i) => `training/${domainId}/${tid}/${i.name}`) || [], this.user._id),
        ]);
        this.response.redirect = this.url('training_main');
    }
}

class TrainingEditHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId, true)
    async prepare(_domainId: string, tid: ObjectId) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (tid) {
            this.tdoc = await training.get(authoritativeDomainId, tid);
            assertProblemSet(this.tdoc);
            const access = await resolveTeachCapabilities(authoritativeDomainId, this.user, 'practice', this.tdoc);
            if (!access.canEditContent) {
                await problemSetAccessService.assertAccessible(authoritativeDomainId, this.user, this.tdoc);
                throw new PermissionError(PERM.PERM_EDIT_TRAINING);
            }
        } else if (!this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) {
            this.checkPerm(PERM.PERM_CREATE_TRAINING);
        }
    }

    async get() {
        const authoritativeDomainId = String(this.domain?._id);
        const audience = this.tdoc ? problemSetAudienceOf(this.tdoc) : { public: true, groupIds: [] as string[] };
        const unrestricted = trainingGroupsUnrestricted(this.user);
        const savedGroupIds = audience.groupIds.map((id) => new ObjectId(id));
        const [attachable, described] = await Promise.all([
            listAttachableGroups(authoritativeDomainId, this.user, { unrestricted }),
            describeGroupRefs(authoritativeDomainId, this.user, savedGroupIds, { unrestricted }),
        ]);
        const groups = mergeTrainingGroupViews(attachable, described);
        this.response.template = 'problem_set_edit.html';
        this.response.body = {
            page_name: this.tdoc ? 'problem_set_edit' : 'problem_set_create',
            groups,
            audience,
        };
        if (this.tdoc) {
            this.response.body.tdoc = this.tdoc;
            this.response.body.dag = JSON.stringify(this.tdoc.dag, null, 2);
        }
    }

    @param('tid', Types.ObjectId, true)
    @param('title', Types.Title)
    @param('content', Types.Content, true)
    @param('dag', Types.Content)
    @param('pin', Types.UnsignedInt)
    @param('description', Types.Content, true)
    @param('audiencePublic', OPTIONAL_BOOLEAN)
    @param('audienceGroupIds', Types.CommaSeperatedArray, true)
    async post(
        _domainId: string,
        tid: ObjectId,
        title: string,
        content = '',
        _dag: string,
        pin = 0,
        description = '',
        audiencePublic?: boolean,
        audienceGroupIds?: string[],
    ) {
        const authoritativeDomainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, authoritativeDomainId);
        if (!!this.tdoc?.pin !== !!pin) this.checkPerm(PERM.PERM_PIN_TRAINING);
        const dag = await _parseDagJson(authoritativeDomainId, _dag);
        const pids = training.getPids(dag);
        const existingPids = training.getPids(this.tdoc?.dag || []);
        await assertProblemBankSelection(authoritativeDomainId, pids, this.user, existingPids);
        await assertPracticeProblemKinds(authoritativeDomainId, 'practice', pids, existingPids);
        const created = !tid;
        let problemSetAudience: TrainingDoc['problemSetAudience'];
        if (audiencePublic !== undefined) {
            const parsedGroupIds = audiencePublic ? [] : parseGroupIdList('audienceGroupIds', audienceGroupIds);
            try {
                problemSetAudience = canonicalProblemSetAudience({
                    public: !!audiencePublic,
                    groupIds: parsedGroupIds,
                });
            } catch (error) {
                if (error instanceof TypeError) {
                    throw new ValidationError('audienceGroupIds', null, localizedErrorText`可见班级配置无效。`);
                }
                throw error;
            }
            if (!problemSetAudience.public && problemSetAudience.groupIds.length > 0) {
                const previousGroupIds = this.tdoc ? problemSetAudienceOf(this.tdoc).groupIds.map((id) => new ObjectId(id)) : [];
                await assertGroupsAttachable(authoritativeDomainId, this.user, {
                    field: 'audienceGroupIds',
                    previous: previousGroupIds,
                    next: problemSetAudience.groupIds,
                    unrestricted: trainingGroupsUnrestricted(this.user),
                });
            }
        }
        if (created) {
            try {
                assertSetCreateAllowed(
                    {
                        privEditSystem: this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM),
                        createHomework: this.user.hasPerm(PERM.PERM_CREATE_HOMEWORK),
                        createExam: this.user.hasPerm(PERM.PERM_CREATE_CONTEST),
                        createPractice: this.user.hasPerm(PERM.PERM_CREATE_TRAINING),
                    },
                    'practice',
                );
            } catch (error) {
                rejectSetConfigError('rule', error);
            }
            tid = problemSetAudience !== undefined
                ? await training.add(authoritativeDomainId, title, content, this.user._id, dag, description, pin, { problemSetAudience })
                : await training.add(authoritativeDomainId, title, content, this.user._id, dag, description, pin);
        } else {
            await training.edit(authoritativeDomainId, tid, {
                title,
                content,
                dag,
                description,
                pin,
                ...(problemSetAudience !== undefined ? { problemSetAudience } : {}),
            });
        }
        logger.info(
            'Problem set saved domain=%s uid=%d tid=%s stages=%d problems=%d created=%s result=success',
            authoritativeDomainId,
            this.user._id,
            String(tid),
            dag.length,
            pids.length,
            created,
        );
        this.response.body = { tid };
        this.response.redirect = this.url('training_detail', { tid });
    }
}

export class TrainingFilesHandler extends Handler {
    tdoc: TrainingDoc;

    @param('tid', Types.ObjectId)
    async prepare(_domainId: string, tid: ObjectId) {
        const domainId = String(this.domain?._id);
        this.tdoc = await training.get(domainId, tid);
        assertProblemSet(this.tdoc);
        const access = await resolveTeachCapabilities(domainId, this.user, 'practice', this.tdoc);
        if (!access.canEditContent && !access.canOperateRuntime) {
            await problemSetAccessService.assertAccessible(domainId, this.user, this.tdoc);
            throw new PermissionError(PERM.PERM_EDIT_TRAINING);
        }
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        const domainId = String(this.domain?._id);
        const tsdoc = await training.getStatus(domainId, this.tdoc.docId, this.user._id);
        const publishedIntegrity = await practiceIntegrityService.getLatestPublished(domainId, 'problemSet', this.tdoc.docId);
        const contextualProgress = publishedIntegrity
            ? training.buildScopedTrainingProgress(
                  this.tdoc,
                  await contextualCompletionService.getCompletedByScope(domainId, this.user._id, 'problemSet', this.tdoc.docId),
              )
            : null;
        this.response.body = {
            tdoc: this.tdoc,
            tsdoc: contextualProgress ? { ...tsdoc, contextualProgress } : tsdoc,
            udoc: await user.getById(domainId, this.tdoc.owner),
            files: sortFiles(this.tdoc.files || []),
            urlForFile: (filename: string) => this.url('training_file_download', { tid, filename }),
        };
        this.response.pjax = 'partials/files.html';
        this.response.template = 'problem_set_files.html';
    }

    @param('tid', Types.ObjectId)
    @post('filename', Types.Filename, true)
    async postUploadFile(_domainId: string, tid: ObjectId, filename?: string) {
        const domainId = String(this.domain?._id);
        const files = this.tdoc.files || [];
        const file = this.request.files?.file;
        if (!file) throw new ValidationError('file');
        let targetName = filename;
        if (!targetName) {
            const raw = typeof file.originalFilename === 'string' ? file.originalFilename : '';
            if (!raw || !Types.Filename[1](raw)) throw new ValidationError('filename');
            targetName = Types.Filename[0](raw);
        }
        const previous = files.find((i) => i.name === targetName);
        if (!previous && files.length >= system.get('limit.contest_files')) {
            throw new FileLimitExceededError('count');
        }
        const size = Math.sum(files.map((i) => i.size || 0)) - (previous?.size || 0) + file.size;
        if (size >= system.get('limit.contest_files_size')) {
            throw new FileLimitExceededError('size');
        }
        const target = `training/${domainId}/${tid}/${targetName}`;
        await storage.put(target, file.filepath, this.user._id);
        const meta = await storage.getMeta(target);
        if (!meta) throw new FileUploadError();
        const payload = { _id: targetName, name: targetName, ...pick(meta, ['size', 'lastModified', 'etag']) };
        await training.edit(domainId, tid, {
            files: files.filter((i) => i.name !== targetName).concat(payload),
        });
        this.back();
    }

    @param('tid', Types.ObjectId)
    @post('files', Types.ArrayOf(Types.Filename))
    async postDeleteFiles(_domainId: string, tid: ObjectId, files: string[]) {
        const domainId = String(this.domain?._id);
        const current = this.tdoc.files || [];
        for (const filename of files) {
            if (!current.some((i) => i.name === filename)) throw new NotFoundError(localizedErrorText`file`);
        }
        await training.edit(domainId, tid, { files: current.filter((i) => !files.includes(i.name)) });
        await storage.del(
            files.map((t) => `training/${domainId}/${tid}/${t}`),
            this.user._id,
        );
        this.back();
    }
}
export class TrainingFileDownloadHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('filename', Types.Filename)
    @param('noDisposition', Types.Boolean)
    async get(_domainId: string, tid: ObjectId, filename: string, noDisposition = false) {
        const domainId = String(this.domain?._id);
        const tdoc = await training.get(domainId, tid);
        assertProblemSet(tdoc);
        await problemSetAccessService.assertAccessible(domainId, this.user, tdoc);
        if (!(tdoc.files || []).some((file) => file.name === filename)) throw new NotFoundError(localizedErrorText`file`);
        this.response.addHeader('Cache-Control', 'public');
        const target = `training/${domainId}/${tid}/${filename}`;
        const file = await storage.getMeta(target);
        await oplog.log(this, 'download.file.training', {
            target,
            size: file?.size || 0,
        });
        this.response.redirect = await storage.signDownloadLink(target, noDisposition ? undefined : filename, false, 'user');
    }
}

export class TrainingRosterHandler extends Handler {
    tdoc: TrainingDoc;
    private gradeView?: 'accounts' | 'roster';

    @param('tid', Types.ObjectId)
    @param('grades', Types.String, true)
    async prepare(_domainId: string, tid: ObjectId, grades?: string) {
        const domainId = String(this.domain?._id);
        problem.assertProblemAclDomain(this.user, domainId);
        this.tdoc = await training.get(domainId, tid);
        assertProblemSet(this.tdoc);
        const access = await resolveTeachCapabilities(domainId, this.user, 'practice', this.tdoc);
        if (grades !== undefined) {
            this.gradeView = gradeRosterRequested(grades, access) ? 'roster' : 'accounts';
            return;
        }
        if (access.canViewRoster) return;
        if (!canManageProblemSet(this.user, this.tdoc)) {
            await problemSetAccessService.assertAccessible(domainId, this.user, this.tdoc);
        }
        if (!this.user.hasPerm(PERM.PERM_USERBIND_MANAGE_STUDENTS)) {
            throw new PermissionError(PERM.PERM_USERBIND_MANAGE_STUDENTS);
        }
    }

    @param('tid', Types.ObjectId)
    async get(_domainId: string, tid: ObjectId) {
        const domainId = String(this.domain?._id);
        const tdoc = this.tdoc;
        const pids = problemSetIntroPids(tdoc);
        const audience = problemSetAudienceOf(tdoc);
        const ub = this.gradeView === 'accounts' ? null : studentDirectory();
        const [enrollDocs, pdict, publishedIntegrity] = await Promise.all([
            training
                .getMultiStatus(domainId, { docId: tid, uid: { $gt: 1 }, enroll: 1 })
                .project({ uid: 1 })
                .limit(PRACTICE_ROSTER_ENROLL_LIMIT)
                .toArray(),
            getVisibleReferencedProblems(domainId, pids, this.user, ['docId', 'pid', 'title']),
            practiceIntegrityService.getLatestPublished(domainId, 'problemSet', tdoc.docId),
        ]);
        const memberUids = enrollDocs.map((row) => +row.uid);
        const exist = pids.filter((pid) => pdict[pid]?.docId);
        const scopePids = new Map<number, ReadonlySet<number>>(tdoc.dag.map((node) => [node._id, new Set(node.pids)]));
        const [memberUdict, students, ubGroups, completedPidsByUid] = await Promise.all([
            user.getListForRender(domainId, memberUids, false),
            ub && memberUids.length ? ub.findStudentsByUserIds(domainId, memberUids) : {},
            ub ? ub.listUserGroups(domainId) : new Array<StudentDirectoryGroup>(),
            loadCompletedPidsByUid({
                domainId,
                memberUids,
                pids: exist,
                publishedIntegrity: !!publishedIntegrity,
                containerKind: 'problemSet',
                containerId: tdoc.docId,
                scopePids,
            }),
        ]);
        const groupNameById = new Map(ubGroups.map((group) => [String(group._id), group.name] as const));
        const groupCatalogById = new Map(
            ubGroups.map((group) => [
                String(group._id),
                {
                    id: String(group._id),
                    name: group.name,
                    schoolId: String(group.schoolId),
                    archivedAt: group.archivedAt,
                },
            ] as const),
        );
        this.response.body = {
            members: assemblePracticeRosterMembers({
                memberUids,
                udict: memberUdict,
                students,
                groupNameById,
                completedPidsByUid,
                total: exist.length,
                audienceGroupIds: audience.groupIds.length ? audience.groupIds : undefined,
                groupCatalogById,
            }),
            membersTruncated: enrollDocs.length >= PRACTICE_ROSTER_ENROLL_LIMIT,
            rosterProblems: serializePracticeRosterProblems(exist, pdict),
            canViewRoster: !!ub,
        };
        if (this.gradeView) {
            this.response.template = null;
            logger.info('practice grades domain=%s container=%s actor=%d count=%d scope=%s',
                domainId, tid.toHexString(), this.user._id, memberUids.length, this.gradeView);
            return;
        }
        this.response.body.tdoc = tdoc;
        if (audience.groupIds.length) this.response.body.rosterGroupIds = audience.groupIds;
        this.response.template = 'problem_set_roster.html';
    }
}

function requestQuery(handler: Handler): Record<string, string> {
    const raw = handler.request.query;
    if (!raw || typeof raw !== 'object') return {};
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (value === undefined || value === null) continue;
        query[key] = Array.isArray(value) ? String(value[0]) : String(value);
    }
    return query;
}

function canonicalTrainingRouteName(path: string, tid?: ObjectId, filename?: string) {
    if (filename) return 'training_file_download';
    if (/\/edit\/?$/.test(path)) return 'training_edit';
    if (/\/file\/?$/.test(path)) return 'training_files';
    if (/\/create\/?$/.test(path)) return 'training_create';
    if (/\/roster\/?$/.test(path)) return 'training_roster';
    if (tid) return 'training_detail';
    return 'training_main';
}

function httpMethodName(method: unknown): string {
    return String(method || '').toUpperCase();
}

class TrainingCompatRedirectHandler extends Handler {
    async prepare() {
        // Hydro stores request.method in lowercase (`get` / `head` / `post`).
        const method = httpMethodName(this.request.method);
        if (method !== 'GET' && method !== 'HEAD') {
            throw new ValidationError('path', null, localizedErrorText`请从题集页面提交这次操作。`);
        }
    }

    @param('tid', Types.ObjectId, true)
    @param('filename', Types.Filename, true)
    async get(_domainId: string, tid?: ObjectId, filename?: string) {
        const name = canonicalTrainingRouteName(String(this.request.path || ''), tid, filename);
        const query = requestQuery(this);
        const args: Record<string, unknown> = Object.keys(query).length ? { query } : {};
        if (tid) args.tid = tid;
        if (filename) args.filename = filename;
        this.response.redirect = this.url(name, args);
        this.response.status = 301;
    }
}

export async function apply(ctx) {
    ctx.Route('training_main', '/problem-sets', TrainingMainHandler);
    ctx.Route('training_create', '/problem-sets/create', TrainingEditHandler);
    ctx.Route('training_detail', '/problem-sets/:tid', TrainingDetailHandler);
    ctx.Route('training_edit', '/problem-sets/:tid/edit', TrainingEditHandler);
    ctx.Route('training_files', '/problem-sets/:tid/file', TrainingFilesHandler);
    ctx.Route('training_file_download', '/problem-sets/:tid/file/:filename', TrainingFileDownloadHandler);
    ctx.Route('training_roster', '/problem-sets/:tid/roster', TrainingRosterHandler);
    ctx.Route('training_compat_main', '/training', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_create', '/training/create', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_detail', '/training/:tid', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_edit', '/training/:tid/edit', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_files', '/training/:tid/file', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_file_download', '/training/:tid/file/:filename', TrainingCompatRedirectHandler);
    ctx.Route('training_compat_roster', '/training/:tid/roster', TrainingCompatRedirectHandler);
}
