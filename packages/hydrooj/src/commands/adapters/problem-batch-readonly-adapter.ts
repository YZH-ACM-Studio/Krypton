import { normalizeSourceTemplateDefinition } from '../../model/managed-problem-source';
import { builtinPidNamespaceDefinition } from '../../lib/problem-pid-namespace-registry';
import type { Db } from 'mongodb';
import { MongoClient, ObjectId } from 'mongodb';
import mongoUri from 'mongodb-uri';
import {
    ProblemBatchImportError,
    type ProblemBatchExecutionReport,
    type ProblemBatchImportAdapter,
    type ProblemBatchImportPlan,
    type ProblemBatchProgressEvent,
    type ProblemBatchProductionFacts,
    type ProblemBatchVerifyResult,
    type ValidatedProblemBatch,
} from '../../lib/problem-batch-import';
import {
    buildProblemBatchProductionFacts,
    type ProblemBatchFactProblem,
    type ProblemBatchFactsRepository,
} from '../../lib/problem-batch-production-facts';
import { withProblemSetKind } from '../../lib/training-kind';
import { load } from '../../options';

const TYPE_PROBLEM = 10;
const TYPE_TRAINING = 40;
const PRIV_EDIT_SYSTEM = 1;

interface HydroMongoOptions {
    protocol?: string;
    username?: string;
    password?: string;
    host?: string;
    port?: string;
    name?: string;
    url?: string;
    uri?: string;
    prefix?: string;
    collectionMap?: Record<string, string>;
}

interface MindmapNodeRecord {
    _id: ObjectId;
    mapId: ObjectId;
    parentId: ObjectId | null;
    topic: string;
    tags: string[];
    courseVisibility?: 'public' | 'hidden' | 'private';
}

interface AnyMongoDocument {
    _id: number | ObjectId | string;
    [key: string]: any;
}

function fail(message: string, code = 'BATCH_IMPORT_PRODUCTION_DRIFT', details?: unknown): never {
    throw new ProblemBatchImportError(message, code, details);
}

function collectionName(options: HydroMongoOptions, logicalName: string): string {
    const prefixed = options.prefix ? `${options.prefix}.${logicalName}` : logicalName;
    return options.collectionMap?.[prefixed] || prefixed;
}

function mongoUrl(options: HydroMongoOptions): string {
    if (options.url || options.uri) return options.url || options.uri!;
    if (!options.host || !options.port || !options.name) {
        fail('MongoDB configuration is unavailable for read-only preflight', 'BATCH_IMPORT_READONLY_UNAVAILABLE');
    }
    let url = `${options.protocol || 'mongodb'}://`;
    if (options.username) url += `${options.username}:${encodeURIComponent(options.password || '')}@`;
    return `${url}${options.host}:${options.port}/${options.name}`;
}

function mindmapPath(node: MindmapNodeRecord, byId: Map<string, MindmapNodeRecord>): MindmapNodeRecord[] {
    const path: MindmapNodeRecord[] = [];
    const visited = new Set<string>();
    let current: MindmapNodeRecord | undefined = node;
    while (current) {
        const id = current._id.toHexString();
        if (visited.has(id)) fail('mindmap contains a cycle', 'BATCH_IMPORT_MINDMAP_CONFLICT', { id });
        visited.add(id);
        path.push(current);
        if (!current.parentId) break;
        current = byId.get(current.parentId.toHexString());
        if (!current) fail('mindmap ancestor is missing', 'BATCH_IMPORT_MINDMAP_CONFLICT', { id });
    }
    return path.reverse();
}

export class MongoProblemBatchFactsRepository implements ProblemBatchFactsRepository {
    constructor(
        private readonly db: Db,
        private readonly options: HydroMongoOptions = {},
    ) {}

    private collection(logicalName: string) {
        return this.db.collection<AnyMongoDocument>(collectionName(this.options, logicalName));
    }

    async getSourceTemplates(domainId: string) {
        const catalog = await this.collection('problem.source_templates').findOne({ _id: domainId });
        if (!catalog || !Array.isArray(catalog.templates)) throw new Error(`Source template catalog is missing: ${domainId}`);
        return catalog.templates.map(({ id, revision: _revision, ...definition }) => normalizeSourceTemplateDefinition(id, definition));
    }

    async getNamespacePrefix(domainId: string, namespaceId: string) {
        if (builtinPidNamespaceDefinition(namespaceId)) return undefined;
        const namespace = await this.collection('problem.pid_namespaces').findOne({ domainId, namespaceId, kind: 'custom' });
        if (!namespace || typeof namespace.prefix !== 'string') throw new Error(`Custom namespace is missing: ${domainId}/${namespaceId}`);
        return namespace.prefix;
    }

    async getUser(_domainId: string, uid: number) {
        const user = await this.collection('user').findOne({ _id: uid }, { projection: { _id: 1, uname: 1, priv: 1 } });
        if (!user) return null;
        return {
            uid: Number(user._id),
            username: typeof user.uname === 'string' ? user.uname : '',
            isProblemBankAdmin: Number.isSafeInteger(user.priv) && (user.priv & PRIV_EDIT_SYSTEM) === PRIV_EDIT_SYSTEM,
        };
    }

    async getCounter(domainId: string, namespace: string) {
        if (namespace.startsWith('custom:')) {
            const custom = await this.collection('problem.pid_namespaces').findOne({ domainId, namespaceId: namespace, kind: 'custom' });
            return custom?.counter ?? null;
        }
        const counter = await this.collection('problem.pid_counters').findOne({ domainId, namespace }, { projection: { value: 1 } });
        if (!counter) return null;
        return typeof counter.value === 'number' ? counter.value : Number.NaN;
    }

    async getTraining(domainId: string, trainingId: string) {
        const training = await this.collection('document').findOne(
            withProblemSetKind({ domainId, docType: TYPE_TRAINING, docId: new ObjectId(trainingId) }),
            { projection: { docId: 1, title: 1, dag: 1 } },
        );
        if (!training) return null;
        return {
            id: String(training.docId),
            title: typeof training.title === 'string' ? training.title : '',
            dag: training.dag as unknown[],
        };
    }

    async hasTrainingAnchor(domainId: string, pids: number[], tag: string) {
        if (!pids.length) return false;
        return !!(await this.collection('document').findOne(
            { domainId, docType: TYPE_PROBLEM, docId: { $in: pids }, tag },
            { projection: { docId: 1 } },
        ));
    }

    async getMindmapFacts(nodeIds: string[]) {
        if (!nodeIds.length) return [];
        const nodes = (await this.collection('mindmap.nodes')
            .find({}, { projection: { _id: 1, mapId: 1, parentId: 1, topic: 1, tags: 1, courseVisibility: 1 } })
            .toArray()) as unknown as MindmapNodeRecord[];
        const maps = await this.collection('mindmap.maps')
            .find({ visibility: 'public' }, { projection: { _id: 1, title: 1, rootNodeId: 1 } })
            .toArray();
        const mapsById = new Map(maps.map((map) => [String(map._id), map]));
        const byId = new Map(nodes.map((node) => [node._id.toHexString(), node]));
        return nodeIds.map((id) => {
            const node = byId.get(id);
            const ownTags = Array.isArray(node?.tags) ? node.tags.map((tag) => (typeof tag === 'string' ? tag.trim() : '')).filter(Boolean) : [];
            if (!node || !ownTags.length) {
                fail(`mindmap node is missing or not selectable: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            }
            if (!(node.mapId instanceof ObjectId)) fail(`mindmap node has no canonical map: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            const map = mapsById.get(node.mapId.toHexString());
            if (!map || typeof map.title !== 'string' || !map.title.trim()) {
                fail(`mindmap node belongs to a missing or hidden map: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            }
            const path = mindmapPath(node, byId);
            if (!(map.rootNodeId instanceof ObjectId) || !path[0]?._id.equals(map.rootNodeId) || path[0].parentId !== null) {
                fail(`mindmap path does not end at its canonical root: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            }
            if (path.some((part) => !(part.mapId instanceof ObjectId) || !part.mapId.equals(node.mapId))) {
                fail(`mindmap path crosses maps: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            }
            const usesCourseNodes = nodes.some(
                (candidate) => candidate.mapId instanceof ObjectId && candidate.mapId.equals(node.mapId) &&
                    candidate.parentId instanceof ObjectId && candidate.parentId.equals(map.rootNodeId) &&
                    (candidate.courseVisibility === 'public' || candidate.courseVisibility === 'hidden' || candidate.courseVisibility === 'private'),
            );
            // Match listManagedMindmapOptions: merged labels start at the course,
            // while inherited tags still include every node on the canonical path.
            if (usesCourseNodes && (path.length < 2 || !['public', 'hidden', 'private'].includes(path[1].courseVisibility || ''))) {
                fail(`mindmap path has no valid course node: ${id}`, 'BATCH_IMPORT_MINDMAP_CONFLICT');
            }
            const labelPath = usesCourseNodes ? path.slice(1) : path;
            const tags: string[] = [];
            for (const part of path) {
                for (const rawTag of Array.isArray(part.tags) ? part.tags : []) {
                    const tag = typeof rawTag === 'string' ? rawTag.trim() : '';
                    if (tag && !tags.includes(tag)) tags.push(tag);
                }
            }
            return {
                id,
                mapId: node.mapId.toHexString(),
                mapTitle: map.title.trim(),
                topic: labelPath.map((part) => part.topic).join(' / '),
                tags,
            };
        });
    }

    async getBatchProblems(domainId: string, batchId: string) {
        return (await this.collection('document')
            .find(
                { domainId, docType: TYPE_PROBLEM, 'batchImport.batchId': batchId },
                {
                    projection: {
                        docId: 1,
                        pid: 1,
                        title: 1,
                        hidden: 1,
                        authoringMode: 1,
                        problemKind: 1,
                        knowledgeMapId: 1,
                        knowledgeNodeIds: 1,
                        managedAuthoring: 1,
                        batchImport: 1,
                        hasBatchImportIdentity: 1,
                    },
                },
            )
            .toArray()) as unknown as ProblemBatchFactProblem[];
    }

    async getActiveProblemPermits(domainId: string, docId: number) {
        const permits = await this.collection('problem.permits')
            .find({ domainId, pid: docId, active: { $ne: false } }, { projection: { uid: 1, role: 1 } })
            .toArray();
        return permits.map((permit) => ({ uid: Number(permit.uid), role: String(permit.role) }));
    }

    async getDuplicateProblems(domainId: string, titles: string[], pids: string[]) {
        return (await this.collection('document')
            .find(
                {
                    domainId,
                    docType: TYPE_PROBLEM,
                    $or: [{ title: { $in: titles } }, { pid: { $in: pids } }],
                },
                { projection: { docId: 1, pid: 1, title: 1, batchImport: 1 } },
            )
            .toArray()) as unknown as ProblemBatchFactProblem[];
    }

    async getTrainingReplacementAudit(domainId: string, batchId: string, trainingId: string, chapterId: number) {
        const record = await this.collection('oplog').findOne(
            {
                type: 'training.chapter.batch-import',
                domainId,
                requestId: `problem-batch:${batchId}:training:${trainingId}:chapter:${chapterId}`,
            },
            {
                projection: {
                    operator: 1,
                    trainingId: 1,
                    chapterId: 1,
                    chapterTitle: 1,
                    batchId: 1,
                    action: 1,
                    replacePids: 1,
                    result: 1,
                },
            },
        );
        if (!record) return null;
        return {
            operator: Number(record.operator),
            trainingId: String(record.trainingId),
            chapterId: Number(record.chapterId),
            chapterTitle: String(record.chapterTitle),
            batchId: String(record.batchId),
            action: String(record.action),
            replacePids: Array.isArray(record.replacePids) ? record.replacePids.map(Number) : [],
            result: String(record.result),
        };
    }
}

export class ReadonlyProblemBatchImportAdapter implements ProblemBatchImportAdapter {
    constructor(
        private readonly repository: ProblemBatchFactsRepository,
        private readonly closeConnection: () => Promise<void> = async () => undefined,
    ) {}

    preflight(batch: ValidatedProblemBatch): Promise<ProblemBatchProductionFacts> {
        return buildProblemBatchProductionFacts(batch, this.repository);
    }

    apply(
        _batch: ValidatedProblemBatch,
        _plan: ProblemBatchImportPlan,
        _report: ProblemBatchExecutionReport,
        _progress: (event: ProblemBatchProgressEvent) => Promise<void>,
    ): Promise<ProblemBatchVerifyResult> {
        return Promise.reject(new ProblemBatchImportError('read-only adapter cannot apply a batch', 'BATCH_IMPORT_STAGE_INVALID'));
    }

    verify(_batch: ValidatedProblemBatch, _plan: ProblemBatchImportPlan): Promise<ProblemBatchVerifyResult> {
        return Promise.reject(new ProblemBatchImportError('read-only adapter cannot verify a batch', 'BATCH_IMPORT_STAGE_INVALID'));
    }

    close(): Promise<void> {
        return this.closeConnection();
    }
}

export async function createReadonlyProblemBatchImportAdapter(): Promise<ReadonlyProblemBatchImportAdapter> {
    const options = load() as HydroMongoOptions | null;
    if (!options) fail('Hydro configuration is unavailable for read-only preflight', 'BATCH_IMPORT_READONLY_UNAVAILABLE');
    const url = mongoUrl(options);
    const parsed = mongoUri.parse(url);
    const client = await MongoClient.connect(url, { readPreference: 'primary' });
    const repository = new MongoProblemBatchFactsRepository(client.db(parsed.database || options.name || 'hydro'), options);
    return new ReadonlyProblemBatchImportAdapter(repository, () => client.close());
}

export const problemBatchReadonlyInternals = { collectionName, mongoUrl };
