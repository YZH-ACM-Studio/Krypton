import { Client } from '@elastic/elasticsearch';
import {
    Context,
    iterateAllProblem,
    iterateAllProblemInDomain,
    ProblemModel,
    ProblemSearch,
    Schema,
    Service,
    SystemModel,
} from 'hydrooj';
import { processDocument } from './document';

export default class ElasticSearchService extends Service {
    static Config = Schema.object({
        url: Schema.string().role('url').default('http://127.0.0.1:9200'),
        indexSize: Schema.number().role('indexSize').default(10000).min(0).step(1),
    });

    client: Client;

    constructor(
        ctx: Context,
        private config: ReturnType<typeof ElasticSearchService.Config>,
    ) {
        super(ctx, 'elastic-search');
        this.client = new Client({ node: config.url });
    }

    async problemSearch(domainId: string, q: string, opts: Parameters<ProblemSearch>[2] = {}): ReturnType<ProblemSearch> {
        const size = opts?.limit || SystemModel.get('pagination.problem');
        const from = Math.max(0, Math.min(this.config.indexSize - size, opts?.skip || 0));
        const res = await this.client.search({
            index: 'problem',
            size,
            from,
            query: {
                simple_query_string: {
                    query: q.replace(/([a-z0-9]{2,})/gi, (i) => `${i}~5`),
                    fields: ['tag^5', 'pid^4', 'title^3', 'content'],
                },
            },
            post_filter: {
                bool: {
                    minimum_should_match: 1,
                    should: [{ term: { domainId } }],
                },
            },
        });
        let hits = res.hits.hits.map((i) => i._id);
        if (!opts?.skip) {
            let pdoc = await ProblemModel.get(domainId, +q || q, ProblemModel.PROJECTION_LIST);
            if (pdoc) {
                hits = hits.filter((i) => i !== `${pdoc.domainId}/${pdoc.docId}`);
                hits.unshift(`${pdoc.domainId}/${pdoc.docId}`);
            } else if (/^P\d+$/.test(q)) {
                pdoc = await ProblemModel.get(domainId, +q.substring(1), ProblemModel.PROJECTION_LIST);
                if (pdoc) hits.unshift(`${pdoc.domainId}/${pdoc.docId}`);
            }
            if (hits.length > size) hits.pop();
        }
        return {
            countRelation: typeof res.hits.total === 'number' ? 'eq' : res.hits.total.relation,
            total: typeof res.hits.total === 'number' ? res.hits.total : res.hits.total.value,
            hits: Array.from(new Set(hits)),
        };
    }

    async ensureProblemIndex() {
        try {
            const exists = await this.client.indices.exists({ index: 'problem' });
            if (exists) return;
            await this.client.indices.create({
                index: 'problem',
                mappings: {
                    properties: {
                        domainId: { type: 'keyword' },
                    },
                },
            });
        } catch (e: any) {
            const errorType = e?.meta?.body?.error?.type;
            const message = String(e?.message || '');
            if (errorType === 'resource_already_exists_exception' || message.includes('resource_already_exists_exception')) return;
            throw e;
        }
    }

    async run({ domainId }, report) {
        try {
            if (domainId) await this.client.deleteByQuery({ index: 'problem', query: { term: { domainId } } });
            else await this.client.deleteByQuery({ index: 'problem', query: { match_all: {} } });
        } catch (e) {
            if (!e.message.includes('index_not_found_exception')) throw e;
        }
        await this.ensureProblemIndex();
        let i = 0;
        const cb = async (pdoc) => {
            i++;
            if (!(i % 1000)) report({ message: `${i} problems indexed` });
            await this.client.index({
                index: 'problem',
                id: `${pdoc.domainId}/${pdoc.docId}`,
                document: processDocument(pdoc),
            });
        };
        if (domainId) await iterateAllProblemInDomain(domainId, ProblemModel.PROJECTION_PUBLIC, cb);
        else await iterateAllProblem(ProblemModel.PROJECTION_PUBLIC, cb);
        await this.client.indices.refresh({ index: 'problem' });
        return true;
    }

    async [Service.init]() {
        await this.client.nodes.stats();
        await this.ensureProblemIndex();
        this.ctx.on('problem/add', async (doc, docId) => {
            await this.client.index({
                index: 'problem',
                id: `${doc.domainId}/${docId}`,
                document: processDocument(doc),
            });
        });
        this.ctx.on('problem/edit', async (pdoc) => {
            await this.client.index({
                index: 'problem',
                id: `${pdoc.domainId}/${pdoc.docId}`,
                document: processDocument(pdoc),
            });
        });
        this.ctx.on('problem/delete', async (domainId, docId) => {
            try {
                await this.client.delete({
                    index: 'problem',
                    id: `${domainId}/${docId}`,
                });
            } catch (e: any) {
                const statusCode = e?.meta?.statusCode ?? e?.statusCode;
                const errorType = e?.meta?.body?.error?.type;
                if (statusCode === 404 || errorType === 'index_not_found_exception' || e?.meta?.body?.result === 'not_found') {
                    return;
                }
                throw e;
            }
        });
        this.ctx.addScript(
            'ensureElasticSearch',
            'Elastic problem search re-index',
            Schema.object({
                domainId: Schema.string(),
            }),
            this.run.bind(this),
        );
        this.ctx.provideModule('problemSearch', 'elastic', this.problemSearch.bind(this));
    }
}
