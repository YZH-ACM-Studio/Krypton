/**
 * Problem Tagger — service-token-gated batch tag/title editor (OJ side).
 *
 * Powers the Rust + Iced desktop cleanup tool (ecosystems/KryptonTagger) and
 * the TypeScript DeepSeek auto-tagger (ecosystems/KryptonAutoTaggerAgent).
 * Auth is a per-worker service token on channel `tagger` (NOT a Hydro login).
 * See docs/PLAN-2026-06-08-problem-tagger.md.
 *
 * Blast radius is bounded BY CONSTRUCTION: title-only writes use the normal
 * authorized edit entrypoint (`{ title }`, so a confirmed managed title is
 * classified as formal-title), while knowledge-tag writes use the canonical
 * map/node preview + fingerprint CAS entrypoint. content / hidden / pid /
 * difficulty / testdata are physically unreachable through these routes.
 * Confirmed managed formal titles additionally require
 * canEditManagedFormalTitle (PRIV_EDIT_SYSTEM / problem-bank admin). Namespace
 * managers cannot correct a published title in place through this route.
 *
 * Endpoints (all require X-Service-Token, channel `tagger`, fixed domain):
 *   GET  /api/tagger/problems  → canonical problem summaries (excludes hidden)
 *   GET  /api/tagger/vocab     → { domainId, categories: {cat:[sub...]}, tagCounts: {tag:n} }
 *   GET  /api/tagger/mindmap?mapId=... → one public map's live hierarchy
 *   GET  /api/tagger/problem-context?docId=N → one in-scope problem statement
 *   POST /api/tagger/apply     → title-only edits or explicit canonical map/node edits
 *   POST /api/tagger/retag     → dry-run inventory only; flat tag rewrites are rejected
 */
import { PRIV } from '@hydrooj/common';
import yaml from 'js-yaml';
import { Context, Handler, OplogModel, param, PERM, PermissionError, Types } from 'hydrooj';
import { ObjectId } from 'mongodb';
import { requireAuthToken } from '../lib/auth-token';
import { resolveProblemKnowledgeNodeIds } from '../lib/problem-tag-canonical';
import { Logger } from '../logger';
import { ProblemTagConflictError } from '../error';
import * as document from '../model/document';
import { withProgrammingTagNormalizationBatch } from '../model/managed-problem-authoring';
import problem, { type ProblemDoc } from '../model/problem';
import system from '../model/system';

const CHANNEL = 'tagger';
const MAX_APPLY_ITEMS = 1000;
const TAGGER_DEFAULT_PAGE_LIMIT = 500;
const TAGGER_MAX_PAGE_LIMIT = 1000;
const TAGGER_MAX_UNPAGINATED_LIMIT = 10000;
const AUDIT_YAML_YIELD_BATCH = 50;
const PROBLEMS_YIELD_BATCH = 200;
const APPLY_PROJECTION = [
    'domainId',
    'docId',
    'pid',
    'owner',
    'tag',
    'title',
    'problemKind',
    'authoringMode',
    'managedAuthoring',
    'structureRevision',
    'knowledgeMapId',
    'knowledgeNodeIds',
] as const;
const logger = new Logger('tagger');
interface MindmapNodeDocument {
    _id: unknown;
    mapId: unknown;
    parentId: unknown | null;
    topic: unknown;
    tags: unknown;
    courseVisibility?: unknown;
    ownerUids?: unknown;
}

interface SerializedMindmapNode {
    id: string;
    mapId: string;
    parentId: string | null;
    topic: string;
    tags: string[];
}

interface TaggerMindmapActor {
    _id: number;
    hasPriv: (...privs: number[]) => boolean;
}

interface HydroMindmapSnapshotService {
    getPublicSnapshot?: (
        id?: ObjectId | string | null,
        options?: { actor?: TaggerMindmapActor | null; includeHiddenCourses?: boolean; includePrivateCourses?: boolean },
    ) => Promise<{
        config: { _id: unknown; title: unknown; visibility: unknown };
        nodes: MindmapNodeDocument[];
    } | null>;
}

function getMindmapSnapshotService() {
    const hydro = globalThis as typeof globalThis & {
        Hydro?: { model?: { mindmap?: HydroMindmapSnapshotService } };
    };
    const getPublicSnapshot = hydro.Hydro?.model?.mindmap?.getPublicSnapshot;
    if (typeof getPublicSnapshot !== 'function') {
        throw new TypeError('krypton-mindmap getPublicSnapshot is not registered');
    }
    return getPublicSnapshot;
}

function taggerActorFromUser(user: any): TaggerMindmapActor {
    return {
        _id: Number(user?._id) || 0,
        hasPriv: (...privs: number[]) => (typeof user?.hasPriv === 'function' ? user.hasPriv(...privs) : false),
    };
}

function createHiddenPrivateNodeReader(actor: TaggerMindmapActor) {
    const cache = new Map<string, Promise<Set<string>>>();
    return (mapId: string): Promise<Set<string>> => {
        if (actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM)) return Promise.resolve(new Set<string>());
        let pending = cache.get(mapId);
        if (!pending) {
            pending = (async () => {
                const snapshot = await getMindmapSnapshotService()(mapId, {
                    includeHiddenCourses: true,
                    includePrivateCourses: true,
                });
                const hidden = new Set<string>();
                if (!snapshot || !Array.isArray(snapshot.nodes)) return hidden;
                const childrenByParent = new Map<string, string[]>();
                const unauthorizedPrivateRoots: string[] = [];
                for (const node of snapshot.nodes) {
                    const id = node._id != null ? String(node._id) : '';
                    if (!id) continue;
                    const parentId = node.parentId != null ? String(node.parentId) : null;
                    if (parentId) {
                        const list = childrenByParent.get(parentId);
                        if (list) list.push(id);
                        else childrenByParent.set(parentId, [id]);
                    }
                    if (node.courseVisibility === 'private') {
                        const owners = Array.isArray(node.ownerUids) ? node.ownerUids : [];
                        if (actor._id <= 0 || !owners.includes(actor._id)) {
                            unauthorizedPrivateRoots.push(id);
                        }
                    }
                }
                const queue = [...unauthorizedPrivateRoots];
                while (queue.length) {
                    const current = queue.pop()!;
                    if (hidden.has(current)) continue;
                    hidden.add(current);
                    const children = childrenByParent.get(current);
                    if (children) {
                        for (const child of children) {
                            if (!hidden.has(child)) queue.push(child);
                        }
                    }
                }
                return hidden;
            })();
            cache.set(mapId, pending);
        }
        return pending;
    };
}

function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function resolveTaggerPagination(cursor?: number, limit?: number, page?: number):
    | { ok: false; error: string }
    | { ok: true; paginated: boolean; cursor?: number; page?: number; skip: number; limit: number } {
    if (cursor !== undefined && page !== undefined) {
        return { ok: false, error: 'cursor_and_page_mutually_exclusive' };
    }
    if (cursor !== undefined || page !== undefined || limit !== undefined) {
        const pageLimit = Math.max(1, Math.min(limit ?? TAGGER_DEFAULT_PAGE_LIMIT, TAGGER_MAX_PAGE_LIMIT));
        const skip = page !== undefined ? (page - 1) * pageLimit : 0;
        return { ok: true, paginated: true, cursor, page, skip, limit: pageLimit };
    }
    return { ok: true, paginated: false, cursor: undefined, page: undefined, skip: 0, limit: TAGGER_MAX_UNPAGINATED_LIMIT };
}

async function readBoundedCursor<T>(cursor: { toArray?: () => Promise<T[]>; [Symbol.asyncIterator]?: () => AsyncIterator<T> }, maxRows: number): Promise<T[]> {
    if (typeof cursor[Symbol.asyncIterator] === 'function') {
        const out: T[] = [];
        for await (const row of cursor as AsyncIterable<T>) {
            out.push(row);
            if (out.length >= maxRows) break;
        }
        return out;
    }
    if (typeof cursor.toArray === 'function') {
        const rows = await cursor.toArray();
        return rows.length > maxRows ? rows.slice(0, maxRows) : rows;
    }
    throw new TypeError('database cursor must be iterable or support toArray()');
}

function serializeMindmapNode(node: MindmapNodeDocument, expectedMapId: string): SerializedMindmapNode {
    if (node._id === null || node._id === undefined) throw new TypeError('mindmap node id must be present');
    const id = String(node._id);
    if (!id.trim()) throw new TypeError('mindmap node id must be non-empty');
    if (node.mapId === null || node.mapId === undefined || String(node.mapId) !== expectedMapId) {
        throw new TypeError(`mindmap node ${id} must belong to requested map ${expectedMapId}`);
    }
    if (typeof node.topic !== 'string' || !node.topic.trim() || node.topic !== node.topic.trim()) {
        throw new TypeError(`mindmap node ${id} topic must be a trimmed non-empty string`);
    }
    if (!Array.isArray(node.tags) || node.tags.some((tag) => typeof tag !== 'string' || !tag.trim() || tag !== tag.trim())) {
        throw new TypeError(`mindmap node ${id} tags must be an array of trimmed non-empty strings`);
    }
    if (new Set(node.tags).size !== node.tags.length) throw new TypeError(`mindmap node ${id} tags must be unique`);
    if (node.parentId === undefined) throw new TypeError(`mindmap node ${id} parentId must be present`);
    let parentId: string | null = null;
    if (node.parentId !== null) {
        parentId = String(node.parentId);
        if (!parentId.trim()) throw new TypeError(`mindmap node ${id} parentId must be null or non-empty`);
    }
    return { id, mapId: expectedMapId, parentId, topic: node.topic, tags: node.tags as string[] };
}

async function loadMindmap(mapIdInput: unknown, actor: TaggerMindmapActor) {
    const mapId = canonicalObjectId(mapIdInput, 'mapId');
    const snapshot = await getMindmapSnapshotService()(mapId, { actor });
    if (!snapshot) return null;
    const mapDoc = snapshot.config;
    if (!mapDoc || typeof mapDoc !== 'object') {
        throw new TypeError(`knowledge map ${mapId} config must be present`);
    }
    if (String(mapDoc._id) !== mapId) {
        throw new TypeError(`knowledge map ${mapId} mismatch`);
    }
    if (typeof mapDoc.title !== 'string' || !mapDoc.title.trim() || mapDoc.title !== mapDoc.title.trim()) {
        throw new TypeError(`knowledge map ${mapId} title must be a trimmed non-empty string`);
    }
    if (mapDoc.visibility !== 'public') throw new TypeError(`knowledge map ${mapId} visibility must be public`);
    if (!Array.isArray(snapshot.nodes)) throw new TypeError(`knowledge map ${mapId} nodes must be an array`);
    return {
        map: { id: mapId, title: mapDoc.title, visibility: 'public' as const },
        nodes: snapshot.nodes.map((node) => serializeMindmapNode(node, mapId)),
    };
}

/** Domain the tool operates on. Client-supplied domains are ignored on purpose. */
function taggerDomain(): string {
    const d = system.get(`serviceToken.${CHANNEL}.domain`);
    return typeof d === 'string' && d ? d : 'system';
}

function denyProblemAcl(user: any) {
    Object.assign(user, {
        _permitPids: new Set<number>(),
        _authoredPids: new Set<number>(),
        _maintainedPids: new Set<number>(),
        _dataContributionPids: new Set<number>(),
        _tagContributionPids: new Set<number>(),
        _problemCapabilitiesByPid: new Map(),
        _aclFencedPids: new Set<number>(),
        _ownsLegacyProblems: false,
        _managedContainerPids: new Set<number>(),
        _problemAclDomainId: undefined,
        _problemAclLoaded: false,
        _pidNamespaceAuthorIds: new Set<string>(),
        _pidNamespaceManagerIds: new Set<string>(),
        _pidNamespaceEditAllIds: new Set<string>(),
        _pidNamespaceAclDomainId: undefined,
        _pidNamespaceAclLoaded: false,
    });
}

async function loadTaggerProblemAcl(user: any, domainId: string): Promise<void> {
    denyProblemAcl(user);
    try {
        await problem.refreshProblemAcl(user, domainId);
        problem.assertProblemAclDomain(user, domainId);
    } catch (error) {
        denyProblemAcl(user);
        logger.error('Tagger ACL preload failed domain=%s uid=%d error=%s', domainId, Number(user?._id) || 0, error);
        throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
    }
}

/** trim / drop-empty / dedup / fold fullwidth comma. Accepts string[] or "a,b，c". */
function normalizeTags(input: any): string[] {
    let arr: any[];
    if (Array.isArray(input)) arr = input;
    else if (typeof input === 'string') arr = input.replace(/，/g, ',').split(',');
    else return [];
    const out: string[] = [];
    for (const raw of arr) {
        const t = String(raw ?? '')
            .replace(/，/g, ',')
            .trim();
        if (t && !out.includes(t)) out.push(t);
    }
    return out;
}

function validateExpectedTags(input: unknown): string[] {
    if (!Array.isArray(input)) throw new TypeError('expectedTag must be a string array');
    if (input.some((tag) => typeof tag !== 'string' || !tag || tag !== tag.trim())) {
        throw new TypeError('expectedTag entries must be trimmed non-empty strings');
    }
    if (new Set(input).size !== input.length) throw new TypeError('expectedTag entries must be unique');
    return [...input];
}

function canonicalObjectId(input: unknown, field: string): string {
    if (typeof input !== 'string' || !ObjectId.isValid(input)) throw new TypeError(`${field} must be a valid ObjectId`);
    const normalized = new ObjectId(input).toHexString();
    if (input.toLowerCase() !== normalized) throw new TypeError(`${field} must be a canonical ObjectId`);
    return normalized;
}

function canonicalNodeIds(input: unknown, field: string, required: boolean): string[] {
    if (!Array.isArray(input)) throw new TypeError(`${field} must be an array`);
    const ids = input.map((value, index) => canonicalObjectId(value, `${field}[${index}]`));
    if (required && ids.length === 0) throw new TypeError(`${field} must not be empty`);
    if (new Set(ids).size !== ids.length) throw new TypeError(`${field} must not contain duplicates`);
    return ids;
}

function objectIdString(value: unknown, field: string): string {
    if (value === null || value === undefined) throw new TypeError(`${field} must be present`);
    return canonicalObjectId(String(value), field);
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isConfirmedManagedProblem(pdoc: { authoringMode?: unknown; managedAuthoring?: { metadataStatus?: unknown } }): boolean {
    return pdoc.authoringMode === 'managed' && pdoc.managedAuthoring?.metadataStatus === 'confirmed';
}

/** Title apply uses the same actor split as problem edit, not a second title field. */
function canApplyTaggerTitle(user: unknown, pdoc: Parameters<typeof problem.canMaintainProblem>[1]): boolean {
    if (isConfirmedManagedProblem(pdoc)) {
        return problem.canEditManagedFormalTitle(user as any, pdoc);
    }
    if (problem.canMaintainProblem(user as any, pdoc)) return true;
    return typeof problem.canEditProblemMetadata === 'function' ? problem.canEditProblemMetadata(user as any, pdoc) : false;
}

function canonicalProblemFields(pdoc: any) {
    return {
        knowledgeMapId: objectIdString(pdoc.knowledgeMapId, `problem ${pdoc.docId} knowledgeMapId`),
        knowledgeNodeIds: canonicalNodeIds(
            resolveProblemKnowledgeNodeIds(pdoc, `problem ${pdoc.docId}`),
            `problem ${pdoc.docId} knowledgeNodeIds`,
            false,
        ),
    };
}

/** problem.categories is stored as a YAML string OR a plain object; handle both. */
function readCategories(): Record<string, string[]> {
    let raw: any = system.get('problem.categories');
    if (typeof raw === 'string') {
        try {
            raw = yaml.load(raw);
        } catch {
            raw = null;
        }
    }
    const out: Record<string, string[]> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [cat, subs] of Object.entries(raw)) {
            const name = String(cat).trim();
            if (!name) continue;
            out[name] = Array.isArray(subs) ? subs.map((s) => String(s).trim()).filter(Boolean) : [];
        }
    }
    return out;
}

/**
 * Parse a problem `config` (YAML string or object) into audit-relevant facts.
 *
 * No config at all = default judging, treated as OK. Present-but-unparseable
 * is the actionable signal (`ok=false`).
 */
function auditConfig(raw: any): { ok: boolean; time: string | null; memory: string | null; scoreSum: number | null } {
    if (raw === undefined || raw === null || raw === '') {
        return { ok: true, time: null, memory: null, scoreSum: null };
    }
    let cfg: any = raw;
    if (typeof raw === 'string') {
        try {
            cfg = yaml.load(raw);
        } catch {
            return { ok: false, time: null, memory: null, scoreSum: null };
        }
    }
    if (!cfg || typeof cfg !== 'object') return { ok: false, time: null, memory: null, scoreSum: null };
    const time = cfg.time != null ? String(cfg.time) : null;
    const memory = cfg.memory != null ? String(cfg.memory) : null;
    // Only report a subtask total when EVERY subtask carries a numeric score —
    // configs that score on cases (subtask.score absent) would otherwise sum to a
    // misleading 0 and false-flag "总分≠100".
    let scoreSum: number | null = null;
    if (Array.isArray(cfg.subtasks) && cfg.subtasks.length) {
        let sum = 0;
        let allScored = true;
        for (const st of cfg.subtasks) {
            const s = Number(st?.score);
            if (Number.isFinite(s)) sum += s;
            else {
                allScored = false;
                break;
            }
        }
        scoreSum = allScored ? sum : null;
    }
    return { ok: true, time, memory, scoreSum };
}

// ─── base: service-token gate + worker-label resolution ──────────────────────

class TaggerApiHandler extends Handler {
    noCheckPermView = true;
    workerLabel = 'unknown';

    async prepare() {
        // Validates the token + binds `this.user` to the token's Hydro user
        // (capped by scopeMask), so the per-method `checkPerm` calls below run
        // against that user. Throws AuthTokenRejectedError (403 + JSON) on failure.
        const { doc } = await requireAuthToken(this, CHANNEL);
        const domainId = taggerDomain();
        if (doc.domainId !== domainId) {
            denyProblemAcl(this.user);
            logger.error('Tagger token domain mismatch configured=%s token=%s uid=%d', domainId, doc.domainId, Number(this.user?._id) || 0);
            throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        }
        await loadTaggerProblemAcl(this.user, domainId);
        // oplog reads "张三 renamed X→Y" via the bound user's uname.
        this.workerLabel = this.user.uname || `uid:${this.user._id}`;
    }

    async problemBankScope() {
        const domainId = taggerDomain();
        const aclUser = this.user as any;
        await problem.refreshProblemAcl(aclUser, domainId);
        if (aclUser._problemAclDomainId !== domainId || !problem.canBrowseProblemBank(aclUser)) {
            throw new PermissionError(PERM.PERM_CREATE_PROBLEM);
        }
        return problem.buildProblemBankScope(aclUser);
    }
}

// ─── GET /api/tagger/problems ────────────────────────────────────────────────

class TaggerProblemsHandler extends TaggerApiHandler {
    @param('cursor', Types.UnsignedInt, true)
    @param('limit', Types.PositiveInt, true)
    @param('page', Types.PositiveInt, true)
    async get(_args?: any, cursor?: number, limit?: number, page?: number) {
        const scope = await this.problemBankScope();
        const paging = resolveTaggerPagination(cursor, limit, page);
        if ('error' in paging) {
            this.response.status = 400;
            this.response.body = { error: paging.error };
            return;
        }
        const domainId = taggerDomain();
        const query =
            paging.cursor !== undefined
                ? { $and: [scope, { hidden: { $ne: true }, docId: { $gt: paging.cursor } }] }
                : { $and: [scope, { hidden: { $ne: true } }] };
        let dbCursor: any = problem.getMulti(domainId, query, [
            'docId',
            'pid',
            'title',
            'tag',
            'authoringMode',
            'managedAuthoring',
            'knowledgeMapId',
            'knowledgeNodeIds',
        ]);
        if (typeof dbCursor.sort === 'function') dbCursor = dbCursor.sort({ docId: 1 });
        if (paging.skip > 0 && typeof dbCursor.skip === 'function') dbCursor = dbCursor.skip(paging.skip);
        if (typeof dbCursor.limit === 'function') dbCursor = dbCursor.limit(paging.limit + 1);
        const rawDocs = await readBoundedCursor<any>(dbCursor, paging.limit + 1);
        const hasMore = rawDocs.length > paging.limit;
        const pageDocs = hasMore ? rawDocs.slice(0, paging.limit) : rawDocs;
        const problems: any[] = [];
        const hiddenPrivateForMap = createHiddenPrivateNodeReader(taggerActorFromUser(this.user));
        for (let i = 0; i < pageDocs.length; i += 1) {
            const p = pageDocs[i];
            const canonical = canonicalProblemFields(p);
            const hiddenPrivate = canonical.knowledgeNodeIds.length
                ? await hiddenPrivateForMap(canonical.knowledgeMapId)
                : new Set<string>();
            problems.push({
                docId: p.docId,
                pid: p.pid || '',
                title: p.title || '',
                tag: Array.isArray(p.tag) ? p.tag : [],
                knowledgeMapId: canonical.knowledgeMapId,
                knowledgeNodeIds: hiddenPrivate.size
                    ? canonical.knowledgeNodeIds.filter((id) => !hiddenPrivate.has(id))
                    : canonical.knowledgeNodeIds,
            });
            if ((i + 1) % PROBLEMS_YIELD_BATCH === 0) await yieldToEventLoop();
        }
        this.response.body = {
            domainId,
            problems,
            hasMore,
            nextCursor: hasMore && problems.length ? problems[problems.length - 1].docId : null,
            ...(paging.paginated ? { limit: paging.limit, ...(paging.page !== undefined ? { page: paging.page } : {}) } : {}),
        };
    }
}

// ─── GET /api/tagger/vocab ───────────────────────────────────────────────────

class TaggerVocabHandler extends TaggerApiHandler {
    async get() {
        const scope = await this.problemBankScope();
        const domainId = taggerDomain();
        const agg = await document.coll
            .aggregate([
                {
                    $match: {
                        domainId,
                        docType: document.TYPE_PROBLEM,
                        $and: [scope, { hidden: { $ne: true } }],
                    },
                },
                { $unwind: '$tag' },
                { $group: { _id: '$tag', count: { $sum: 1 } } },
            ])
            .toArray();
        const tagCounts: Record<string, number> = {};
        for (const row of agg) {
            const t = String((row as any)._id ?? '').trim();
            if (t) tagCounts[t] = (row as any).count;
        }
        this.response.body = { domainId, categories: readCategories(), tagCounts };
    }
}

// ─── GET /api/tagger/audit ───────────────────────────────────────────────────
// Read-only structural metadata for the desktop "题库体检" tab. Includes hidden
// problems (the "假上线" check needs the hidden flag); returns NO content — only
// non-sensitive counts/flags. The client runs the rule engine locally.

class TaggerAuditHandler extends TaggerApiHandler {
    @param('cursor', Types.UnsignedInt, true)
    @param('limit', Types.PositiveInt, true)
    @param('page', Types.PositiveInt, true)
    async get(_args?: any, cursor?: number, limit?: number, page?: number) {
        // Returns HIDDEN problems too (the 假上线 check needs the flag). The
        // canonical author scope restricts those rows to owned/maintained docs;
        // a global hidden-view permission must not widen the problem bank.
        const scope = await this.problemBankScope();
        const paging = resolveTaggerPagination(cursor, limit, page);
        if ('error' in paging) {
            this.response.status = 400;
            this.response.body = { error: paging.error };
            return;
        }
        const domainId = taggerDomain();
        const match: Record<string, unknown> = {
            domainId,
            docType: document.TYPE_PROBLEM,
            $and: paging.cursor !== undefined ? [scope, { docId: { $gt: paging.cursor } }] : [scope],
        };
        const pipeline: Record<string, unknown>[] = [
            { $match: match },
            { $sort: { docId: 1 } },
            ...(paging.skip > 0 ? [{ $skip: paging.skip }] : []),
            { $limit: paging.limit + 1 },
            {
                $project: {
                    _id: 0,
                    docId: 1,
                    pid: 1,
                    title: 1,
                    tag: 1,
                    hidden: 1,
                    difficulty: 1,
                    nSubmit: 1,
                    nAccept: 1,
                    config: 1,
                    dataCount: { $cond: [{ $isArray: '$data' }, { $size: '$data' }, 0] },
                    authoringMode: 1,
                    managedAuthoring: 1,
                    knowledgeMapId: 1,
                    knowledgeNodeIds: 1,
                },
            },
        ];
        const rawDocs = await readBoundedCursor<any>(document.coll.aggregate(pipeline), paging.limit + 1);
        const hasMore = rawDocs.length > paging.limit;
        const pageDocs = hasMore ? rawDocs.slice(0, paging.limit) : rawDocs;
        const problems: any[] = [];
        const hiddenPrivateForMap = createHiddenPrivateNodeReader(taggerActorFromUser(this.user));
        for (let i = 0; i < pageDocs.length; i += 1) {
            const p = pageDocs[i];
            const c = auditConfig(p.config);
            const canonical = canonicalProblemFields(p);
            const hiddenPrivate = canonical.knowledgeNodeIds.length
                ? await hiddenPrivateForMap(canonical.knowledgeMapId)
                : new Set<string>();
            problems.push({
                docId: p.docId,
                pid: p.pid || '',
                title: p.title || '',
                hidden: p.hidden === true,
                tag: Array.isArray(p.tag) ? p.tag : [],
                difficulty: Number(p.difficulty) || 0,
                nSubmit: Number(p.nSubmit) || 0,
                nAccept: Number(p.nAccept) || 0,
                dataCount: typeof p.dataCount === 'number' ? p.dataCount : Array.isArray(p.data) ? p.data.length : 0,
                configOk: c.ok,
                scoreSum: c.scoreSum,
                knowledgeMapId: canonical.knowledgeMapId,
                knowledgeNodeIds: hiddenPrivate.size
                    ? canonical.knowledgeNodeIds.filter((id) => !hiddenPrivate.has(id))
                    : canonical.knowledgeNodeIds,
            });
            if ((i + 1) % AUDIT_YAML_YIELD_BATCH === 0) await yieldToEventLoop();
        }
        this.response.body = {
            domainId,
            problems,
            hasMore,
            nextCursor: hasMore && problems.length ? problems[problems.length - 1].docId : null,
            ...(paging.paginated ? { limit: paging.limit, ...(paging.page !== undefined ? { page: paging.page } : {}) } : {}),
        };
    }
}

// ─── GET /api/tagger/mindmap ────────────────────────────────────────────────

class TaggerMindmapHandler extends TaggerApiHandler {
    @param('mapId', Types.String)
    async get(_args: any, mapId: string) {
        await this.problemBankScope();
        const domainId = taggerDomain();
        let canonicalMapId: string;
        try {
            canonicalMapId = canonicalObjectId(mapId, 'mapId');
        } catch {
            this.response.status = 400;
            this.response.body = { error: 'bad_mapId' };
            return;
        }
        const actor: TaggerMindmapActor = {
            _id: Number(this.user?._id) || 0,
            hasPriv: (...privs: number[]) => (typeof this.user?.hasPriv === 'function' ? this.user.hasPriv(...privs) : false),
        };
        const loaded = await loadMindmap(canonicalMapId, actor);
        if (!loaded) {
            this.response.status = 404;
            this.response.body = { error: 'mindmap_not_found' };
            return;
        }
        this.response.body = {
            domainId,
            knowledgeMap: loaded.map,
            nodes: loaded.nodes,
        };
    }
}

// ─── GET /api/tagger/problem-context?docId=N ────────────────────────────────

class TaggerProblemContextHandler extends TaggerApiHandler {
    @param('docId', Types.UnsignedInt)
    async get(_args: any, docId: number) {
        const scope = await this.problemBankScope();
        const domainId = taggerDomain();
        const docs = await problem
            .getMulti(domainId, { $and: [scope, { docId, tag: { $in: ['L2', 'PAT甲级'] } }] }, [
                'docId',
                'pid',
                'title',
                'tag',
                'content',
                'authoringMode',
                'managedAuthoring',
                'knowledgeMapId',
                'knowledgeNodeIds',
            ])
            .toArray();
        const pdoc = docs[0];
        if (!pdoc) {
            this.response.status = 404;
            this.response.body = { error: 'problem_not_found' };
            return;
        }
        const canonical = canonicalProblemFields(pdoc);
        const hiddenPrivateForMap = createHiddenPrivateNodeReader(taggerActorFromUser(this.user));
        const hiddenPrivate = canonical.knowledgeNodeIds.length
            ? await hiddenPrivateForMap(canonical.knowledgeMapId)
            : new Set<string>();
        this.response.body = {
            domainId,
            problem: {
                docId: pdoc.docId,
                pid: pdoc.pid || '',
                title: pdoc.title || '',
                tag: Array.isArray(pdoc.tag) ? pdoc.tag : [],
                content: pdoc.content,
                knowledgeMapId: canonical.knowledgeMapId,
                knowledgeNodeIds: hiddenPrivate.size
                    ? canonical.knowledgeNodeIds.filter((id) => !hiddenPrivate.has(id))
                    : canonical.knowledgeNodeIds,
            },
        };
    }
}

// ─── POST /api/tagger/apply (single edit + bulk-on-selection) ─────────────────

class TaggerApplyHandler extends TaggerApiHandler {
    @param('items', Types.Any)
    async post(_args: any, items: any) {
        if (!Array.isArray(items)) {
            this.response.status = 400;
            this.response.body = { error: 'items_must_be_array' };
            return;
        }
        if (items.length > MAX_APPLY_ITEMS) {
            this.response.status = 400;
            this.response.body = { error: 'too_many_items', max: MAX_APPLY_ITEMS };
            return;
        }
        const expectedTags: Array<string[] | undefined> = [];
        const canonicalEdits: Array<
            | {
                  knowledgeMapId: string;
                  knowledgeNodeIds: string[];
                  expectedKnowledgeMapId: string;
                  expectedKnowledgeNodeIds: string[];
              }
            | undefined
        > = [];
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
                this.response.status = 400;
                this.response.body = { error: 'bad_item', index };
                return;
            }
            if (item.mindmapOnly !== undefined) {
                this.response.status = 400;
                this.response.body = { error: 'mindmapOnly_removed', index };
                return;
            }
            const value = item.expectedTag;
            if (value === undefined || value === null) {
                expectedTags.push(undefined);
            } else {
                try {
                    expectedTags.push(validateExpectedTags(value));
                } catch {
                    this.response.status = 400;
                    this.response.body = { error: 'bad_expectedTag', index };
                    return;
                }
            }
            const canonicalFields = ['knowledgeMapId', 'knowledgeNodeIds', 'expectedKnowledgeMapId', 'expectedKnowledgeNodeIds'];
            const canonicalCount = canonicalFields.filter((field) => Object.hasOwn(item, field)).length;
            if (canonicalCount === 0) {
                canonicalEdits.push(undefined);
                continue;
            }
            if (
                canonicalCount !== canonicalFields.length ||
                expectedTags[index] === undefined ||
                Object.hasOwn(item, 'tag') ||
                Object.hasOwn(item, 'title')
            ) {
                this.response.status = 400;
                this.response.body = { error: 'bad_canonical_edit', index };
                return;
            }
            try {
                canonicalEdits.push({
                    knowledgeMapId: canonicalObjectId(item.knowledgeMapId, 'knowledgeMapId'),
                    knowledgeNodeIds: canonicalNodeIds(item.knowledgeNodeIds, 'knowledgeNodeIds', true),
                    expectedKnowledgeMapId: canonicalObjectId(item.expectedKnowledgeMapId, 'expectedKnowledgeMapId'),
                    expectedKnowledgeNodeIds: canonicalNodeIds(item.expectedKnowledgeNodeIds, 'expectedKnowledgeNodeIds', false),
                });
            } catch {
                this.response.status = 400;
                this.response.body = { error: 'bad_canonical_edit', index };
                return;
            }
        }
        const domainId = taggerDomain();
        const results: any[] = [];
        const changes: any[] = [];
        const uniqueDocIds: number[] = [];
        const remainingCountByDocId = new Map<number, number>();
        let hasCanonicalEdits = false;
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            const docId = Number(item?.docId);
            if (!Number.isSafeInteger(docId)) continue;
            const hasTag = item.tag !== undefined && item.tag !== null;
            const hasTitle = typeof item.title === 'string';
            const canonicalEdit = canonicalEdits[index];
            if (!hasTag && !hasTitle && !canonicalEdit) continue;
            if (canonicalEdit) hasCanonicalEdits = true;
            const previous = remainingCountByDocId.get(docId) ?? 0;
            if (previous === 0) uniqueDocIds.push(docId);
            remainingCountByDocId.set(docId, previous + 1);
        }
        const docsById = new Map<number, any>();
        if (uniqueDocIds.length === 1) {
            const doc = await problem.get(domainId, uniqueDocIds[0], [...APPLY_PROJECTION]);
            if (doc) docsById.set(doc.docId, doc);
        } else if (uniqueDocIds.length > 1) {
            const docs = await problem.getMulti(domainId, { docId: { $in: uniqueDocIds } }, [...APPLY_PROJECTION]).toArray();
            for (const doc of docs) docsById.set(doc.docId, doc);
        }
        const staleDocIds = new Set<number>();
        const hiddenPrivateForMap = createHiddenPrivateNodeReader(taggerActorFromUser(this.user));
        const processItems = async () => {
            for (let index = 0; index < items.length; index++) {
                const item = items[index];
                const docId = Number(item?.docId);
                if (!Number.isSafeInteger(docId)) {
                    results.push({ docId: item?.docId, ok: false, error: 'bad_docId' });
                    continue;
                }
                const hasTag = item.tag !== undefined && item.tag !== null;
                const hasTitle = typeof item.title === 'string';
                const expectedTag = expectedTags[index];
                const canonicalEdit = canonicalEdits[index];
                if (!hasTag && !hasTitle && !canonicalEdit) {
                    results.push({ docId, ok: false, error: 'nothing_to_change' });
                    continue;
                }
                remainingCountByDocId.set(docId, (remainingCountByDocId.get(docId) ?? 1) - 1);
                try {
                    let old: any;
                    if (staleDocIds.delete(docId)) {
                        old = await problem.get(domainId, docId, [...APPLY_PROJECTION]);
                        if (old) docsById.set(docId, old);
                        else docsById.delete(docId);
                    } else {
                        old = docsById.get(docId) ?? null;
                    }
                    const canEdit =
                        old &&
                        (canonicalEdit
                            ? problem.canEditProblemTags(this.user as any, old)
                            : hasTitle
                              ? canApplyTaggerTitle(this.user, old)
                              : problem.canMaintainProblem(this.user as any, old));
                    if (!old || !canEdit) {
                        results.push({ docId, ok: false, error: 'not_found' });
                        continue;
                    }
                    const currentTags = validateExpectedTags(old.tag || []);
                    if (expectedTag && !sameStrings(currentTags, expectedTag)) {
                        results.push({ docId, ok: false, error: 'tag_conflict' });
                        continue;
                    }
                    if (canonicalEdit) {
                        const currentCanonical = canonicalProblemFields(old);
                        const hiddenPrivate = currentCanonical.knowledgeNodeIds.length
                            ? await hiddenPrivateForMap(currentCanonical.knowledgeMapId)
                            : new Set<string>();
                        const visibleCurrentNodeIds = hiddenPrivate.size
                            ? currentCanonical.knowledgeNodeIds.filter((id) => !hiddenPrivate.has(id))
                            : currentCanonical.knowledgeNodeIds;
                        if (
                            currentCanonical.knowledgeMapId !== canonicalEdit.expectedKnowledgeMapId ||
                            !sameStrings(visibleCurrentNodeIds, canonicalEdit.expectedKnowledgeNodeIds)
                        ) {
                            results.push({ docId, ok: false, error: 'canonical_conflict' });
                            continue;
                        }
                        const preview = await problem.previewProgrammingTagNormalization({
                            domainId,
                            docId,
                            problemKind: old.problemKind,
                            structureRevision: old.structureRevision,
                            currentTags,
                            currentKnowledgeMapId: old.knowledgeMapId,
                            currentKnowledgeNodeIds: currentCanonical.knowledgeNodeIds,
                            targetKnowledgeMapId: canonicalEdit.knowledgeMapId,
                            selectedNodeIds: canonicalEdit.knowledgeNodeIds,
                            actor: this.user as any,
                        });
                        const applied = await problem.applyProgrammingTagNormalization({
                            domainId,
                            pid: docId,
                            user: this.user as any,
                            targetKnowledgeMapId: canonicalEdit.knowledgeMapId,
                            selectedNodeIds: canonicalEdit.knowledgeNodeIds,
                            previewFingerprint: preview.fingerprint,
                        });
                        if ((remainingCountByDocId.get(docId) ?? 0) > 0) staleDocIds.add(docId);
                        changes.push({
                            docId,
                            pid: old.pid,
                            before: { tag: currentTags, ...currentCanonical },
                            after: {
                                tag: applied.preview.nextTags,
                                knowledgeMapId: String(applied.preview.knowledgeMapId),
                                knowledgeNodeIds: applied.preview.selectedNodeIds.map(String),
                            },
                        });
                    } else {
                        if (hasTag && !sameStrings(normalizeTags(item.tag), currentTags)) {
                            results.push({ docId, ok: false, error: 'canonical_nodes_required' });
                            continue;
                        }
                        if (!hasTitle) {
                            results.push({ docId, ok: false, error: 'nothing_to_change' });
                            continue;
                        }
                        const title = String(item.title).trim();
                        if (!title) {
                            results.push({ docId, ok: false, error: 'empty_title' });
                            continue;
                        }
                        const draftManaged = old.authoringMode === 'managed' && old.managedAuthoring?.metadataStatus === 'draft';
                        const titlePatch: Partial<ProblemDoc> = draftManaged
                            ? {
                                  title: `待审核 · ${title}`,
                                  managedAuthoring: {
                                      ...old.managedAuthoring,
                                      workingTitle: title,
                                      metadataStatus: 'draft',
                                  },
                              }
                            : { title };
                        await problem.editAuthorized(domainId, docId, titlePatch, this.user as any);
                        if ((remainingCountByDocId.get(docId) ?? 0) > 0) staleDocIds.add(docId);
                        changes.push({
                            docId,
                            pid: old.pid,
                            before: { tag: currentTags, title: old.title || '' },
                            after: { tag: currentTags, title: titlePatch.title },
                        });
                    }
                    results.push({ docId, ok: true });
                } catch (e: any) {
                    if (e instanceof ProblemTagConflictError) {
                        results.push({ docId, ok: false, error: canonicalEdit ? 'canonical_conflict' : 'tag_conflict' });
                        continue;
                    }
                    results.push({ docId, ok: false, error: e?.message || 'edit_failed' });
                }
            }
        };
        if (hasCanonicalEdits) await withProgrammingTagNormalizationBatch(domainId, processItems);
        else await processItems();
        if (changes.length) {
            await OplogModel.log(this as any, 'tagger.apply', {
                worker: this.workerLabel,
                domainId,
                count: changes.length,
                changes,
            });
        }
        this.response.body = { results };
    }
}

// ─── POST /api/tagger/retag (inventory only) ─────────────────────────────────

class TaggerRetagHandler extends TaggerApiHandler {
    @param('from', Types.Any)
    @param('to', Types.Any, true)
    @param('dryRun', Types.Any, true)
    async post(_args: any, from: any, to: any, dryRun: any) {
        const scope = await this.problemBankScope();
        const fromTags = normalizeTags(from);
        if (!fromTags.length) {
            this.response.status = 400;
            this.response.body = { error: 'from_required' };
            return;
        }
        const toTag = to === null || to === undefined || to === '' ? null : String(to).replace(/，/g, ',').trim();
        if (toTag !== null && (!toTag || toTag.includes(','))) {
            this.response.status = 400;
            this.response.body = { error: 'bad_to' };
            return;
        }
        const isDryRun = dryRun === true || dryRun === 'true' || dryRun === 1;
        if (!isDryRun) {
            this.response.status = 409;
            this.response.body = {
                error: 'canonical_node_selection_required',
                message: 'Flat tag rewrites are disabled; select a knowledge map and canonical nodes per problem.',
            };
            return;
        }
        const domainId = taggerDomain();

        const pdocs = await problem
            .getMulti(domainId, { $and: [scope, { tag: { $in: fromTags }, hidden: { $ne: true } }] }, ['domainId', 'docId', 'pid', 'owner', 'tag'])
            .toArray();
        const affectedDocIds = pdocs.map((p) => p.docId);

        this.response.body = { dryRun: true, from: fromTags, to: toTag, count: affectedDocIds.length, affectedDocIds };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('tagger_problems', '/api/tagger/problems', TaggerProblemsHandler);
    ctx.Route('tagger_vocab', '/api/tagger/vocab', TaggerVocabHandler);
    ctx.Route('tagger_audit', '/api/tagger/audit', TaggerAuditHandler);
    ctx.Route('tagger_mindmap', '/api/tagger/mindmap', TaggerMindmapHandler);
    ctx.Route('tagger_problem_context', '/api/tagger/problem-context', TaggerProblemContextHandler);
    ctx.Route('tagger_apply', '/api/tagger/apply', TaggerApplyHandler);
    ctx.Route('tagger_retag', '/api/tagger/retag', TaggerRetagHandler);
}
