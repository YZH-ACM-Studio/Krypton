import { open as openFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import decodeHTML from 'decode-html';
import type { ObjectId } from 'mongodb';
import xml2js from 'xml2js';
import {
    localizeErrorParameter,
    localizedErrorText,
    _,
    BadRequestError,
    buildContent,
    Context,
    FileTooLargeError,
    fs,
    Handler,
    param,
    PERM,
    ProblemConfigFile,
    ProblemModel,
    ProblemType,
    randomstring,
    Schema,
    SolutionModel,
    Types,
    ValidationError,
    yaml,
    Zip,
} from 'hydrooj';

const knownRemoteMapping = {
    bas: 'ybtbas',
};

function fpsImportLimit(handler: Handler): number {
    const limit = handler.ctx.setting.get('fps-importer.limit');
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
        throw new ValidationError('limit', null, localizedErrorText`FPS 导入大小限制未配置`);
    }
    return limit;
}

export interface DecompressionBudget {
    readonly limit: number;
    consumed: number;
}

export function isZipHeader(header: Uint8Array, bytesRead = header.byteLength): boolean {
    if (bytesRead < 4) return false;
    if (header[0] !== 0x50 || header[1] !== 0x4b) return false;
    return (
        (header[2] === 0x03 && header[3] === 0x04)
        || (header[2] === 0x05 && header[3] === 0x06)
        || (header[2] === 0x07 && header[3] === 0x08)
    );
}

export class FileHandleZipReader extends Zip.Reader<unknown> {
    constructor(
        private readonly fh: FileHandle,
        size: number,
    ) {
        super(undefined);
        this.size = size;
    }

    async init(): Promise<void> {
        await super.init?.();
    }

    async readUint8Array(index: number, length: number): Promise<Uint8Array> {
        if (index < 0 || index >= this.size || length <= 0) return new Uint8Array(0);
        const toRead = Math.min(length, this.size - index);
        // Dedicated Uint8Array guarantees byteOffset === 0, required by @zip.js/zip.js DataView readers.
        const buf = new Uint8Array(toRead);
        let offset = 0;
        while (offset < toRead) {
            const { bytesRead } = await this.fh.read(buf, offset, toRead - offset, index + offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        return offset === toRead ? buf : buf.slice(0, offset);
    }
}

export class BudgetedTextWriter extends Zip.Writer<string> {
    private chunks: Buffer[] = [];
    private entryBytes = 0;
    exceeded = false;

    constructor(
        private readonly budget: DecompressionBudget,
        private readonly abortController?: AbortController,
    ) {
        super();
    }

    async writeUint8Array(array: Uint8Array): Promise<void> {
        const len = array.byteLength;
        if (this.budget.consumed + len > this.budget.limit) {
            this.exceeded = true;
            this.chunks.length = 0;
            this.entryBytes = 0;
            const err = new FileTooLargeError();
            this.abortController?.abort(err);
            throw err;
        }
        this.budget.consumed += len;
        this.entryBytes += len;
        this.chunks.push(Buffer.from(array));
    }

    async getData(): Promise<string> {
        const text = Buffer.concat(this.chunks, this.entryBytes).toString('utf-8');
        this.chunks.length = 0;
        this.entryBytes = 0;
        return text;
    }
}

async function parseZipEntryXml(entry: Zip.FileEntry, budget: DecompressionBudget): Promise<any | null> {
    const abortController = new AbortController();
    const writer = new BudgetedTextWriter(budget, abortController);
    let content: string;
    try {
        content = await entry.getData(writer, { signal: abortController.signal });
    } catch (err: any) {
        if (writer.exceeded) throw new FileTooLargeError();
        if (err instanceof ValidationError) throw err;
        const msg = err?.message || String(err);
        throw localizeErrorParameter(new ValidationError('zip', null, msg), 2, 'Unable to read the archive: {0}', msg);
    }
    try {
        return await xml2js.parseStringPromise(content);
    } catch {
        return null;
    }
}

export class FpsProblemImportHandler extends Handler {
    async get() {
        this.response.body = { knowledgeMaps: await ProblemModel.listKnowledgeMapsForProblemSelection() };
        this.response.template = 'problem_import_fps.html';
    }

    async run(domainId: string, result: any, knowledgeMapId: ObjectId) {
        if (!result?.fps) throw new BadRequestError(localizedErrorText`Selected file is not a valid FPS problemset.`);
        for (const p of result.fps.item) {
            const markdown = [p.description?.[0], p.input?.[0], p.output?.[0], p.hint?.[0]].some((i) => i?.includes('[md]'));
            let content = buildContent(
                {
                    description: p.description?.[0],
                    input: p.input?.[0],
                    output: p.output?.[0],
                    samples: p.sample_input?.map((input, i) => [input, p.sample_output[i]]),
                    hint: p.hint?.[0],
                    source: p.source?.join(' '),
                },
                'html',
                (s) => this.translate(s),
            )
                .replace(/<math xm<x>lns=/g, '<math xmlns=')
                .replace(/\[\/?md\]/g, '');
            const config: ProblemConfigFile = {
                time: p.time_limit[0]._ + p.time_limit[0].$.unit,
                memory: p.memory_limit[0]._ + p.memory_limit[0].$.unit,
            };
            if (p.remote_oj?.[0]) {
                config.type = ProblemType.Remote;
                config.subType = knownRemoteMapping[p.remote_oj[0]] || p.remote_oj[0];
                config.target = p.remote_id[0];
            }
            const title = decodeHTML(p.title.join(' '));
            const tags = _.filter(p.source, (i: string) => i.trim())
                .flatMap((i) => i.split(' '))
                .filter((i) => i);
            const pid = await ProblemModel.addTrustedProgrammingProblem(domainId, '', title, content, this.user._id, tags, {
                knowledgeMapId,
                knowledgeNodeIds: [],
            });
            const tasks: Promise<any>[] = [ProblemModel.addTestdata(domainId, pid, 'config.yaml', Buffer.from(yaml.dump(config)))];
            if (!markdown) tasks.push(ProblemModel.edit(domainId, pid, { html: true }));
            const addTestdata = (node: any, index: string, ext: string) => {
                if (!node || !['object', 'string'].includes(typeof node)) return; // Ignore file not exist
                const id = node.$?.name || `${index}`;
                // `filename` attribute introduced by winterant/OnlineJudge
                // PLEASE, respect the spec
                const filename = node.$?.filename || `${id}.${ext}`;
                const c = node._ || (typeof node === 'string' ? node : '');
                tasks.push(ProblemModel.addTestdata(domainId, pid, filename, Buffer.from(c)));
            };
            if (p.test_output) {
                for (let i = 0; i < p.test_input.length; i++) {
                    addTestdata(p.test_input[i], `${i + 1}`, 'in');
                    addTestdata(p.test_output[i], `${i + 1}`, 'out');
                }
            } else if (p.test_input) {
                // Some version of hustoj exports only test_input section
                for (let i = 0; i < p.test_input.length / 2; i++) {
                    addTestdata(p.test_input[2 * i], `${i + 1}`, 'in');
                    addTestdata(p.test_input[2 * i + 1], `${i + 1}`, 'out');
                }
            }
            if (p.img?.length) {
                for (const img of p.img) {
                    const src = String(img.src?.[0] ?? '');
                    const rawBase = path.basename(src.split(/[?#]/)[0]);
                    const rawExt = path.extname(rawBase).slice(1).replace(/[^a-zA-Z0-9]/g, '');
                    const filename = `${randomstring(8)}${rawExt ? `.${rawExt}` : ''}`;
                    tasks.push(ProblemModel.addAdditionalFile(domainId, pid, filename, Buffer.from(img.base64?.[0] || '', 'base64')));
                    if (src) content = content.replace(src, `file://${filename}`);
                }
                await Promise.all(tasks);
                await ProblemModel.edit(domainId, pid, { content });
            } else {
                await Promise.all(tasks);
            }
            if (p.solution) {
                let s = '';
                for (const sol of p.solution) {
                    s += `**${sol.$.language}** :  \n\`\`\`\n${sol._}\n\`\`\`\n`;
                }
                await SolutionModel.add(domainId, pid, this.user._id, s);
            }
        }
    }

    @param('knowledgeMapId', Types.String, true)
    async post({ domainId }, knowledgeMapId?: string) {
        const file = this.request.files.file;
        if (!file) throw new ValidationError('file');
        const limit = fpsImportLimit(this);
        if (file.size > limit) throw new FileTooLargeError();
        const knowledge = await ProblemModel.resolveProgrammingKnowledgeMap(knowledgeMapId);

        let fh: FileHandle | null = await openFile(file.filepath, 'r');
        try {
            const stat = await fh.stat();
            if (stat.size > limit) throw new FileTooLargeError();
            const header = Buffer.alloc(4);
            const { bytesRead } = await fh.read(header, 0, 4, 0);

            if (!isZipHeader(header, bytesRead)) {
                await fh.close();
                fh = null;
                const content = await fs.readFile(file.filepath, 'utf-8');
                let result: any;
                try {
                    result = await xml2js.parseStringPromise(content);
                } catch {
                    throw new ValidationError('file', null, localizedErrorText`No valid fps format file found`);
                }
                await this.run(domainId, result, knowledge.mapId);
                this.response.redirect = this.url('problem_main');
                return;
            }

            const zip = new Zip.ZipReader(new FileHandleZipReader(fh, stat.size), { useWebWorkers: false });
            let importedCount = 0;
            try {
                // Fast pre-check over central directory metadata before importing any entry.
                let declaredTotal = 0;
                const precheckIter = zip.getEntriesGenerator();
                while (true) {
                    let next: IteratorResult<Zip.Entry>;
                    try {
                        next = await precheckIter.next();
                    } catch (err: any) {
                        const msg = err?.message || String(err);
                        throw localizeErrorParameter(new ValidationError('zip', null, msg), 2, 'Unable to read the archive: {0}', msg);
                    }
                    if (next.done) break;
                    const entry = next.value;
                    if (entry.directory === true) continue;
                    if (typeof entry.uncompressedSize === 'number' && entry.uncompressedSize > 0) {
                        declaredTotal += entry.uncompressedSize;
                        if (declaredTotal > limit) throw new FileTooLargeError();
                    }
                }

                // Authoritative streaming decompression with actual cumulative byte budget.
                const budget: DecompressionBudget = { limit, consumed: 0 };
                const entriesIter = zip.getEntriesGenerator();
                while (true) {
                    let next: IteratorResult<Zip.Entry>;
                    try {
                        next = await entriesIter.next();
                    } catch (err: any) {
                        const msg = err?.message || String(err);
                        throw localizeErrorParameter(new ValidationError('zip', null, msg), 2, 'Unable to read the archive: {0}', msg);
                    }
                    if (next.done) break;
                    const entry = next.value;
                    if (entry.directory === true) continue;
                    const remaining = budget.limit - budget.consumed;
                    if (typeof entry.uncompressedSize === 'number' && entry.uncompressedSize > remaining) {
                        throw new FileTooLargeError();
                    }
                    const result = await parseZipEntryXml(entry, budget);
                    if (!result) continue;
                    await this.run(domainId, result, knowledge.mapId);
                    importedCount++;
                }
            } finally {
                await zip.close();
            }
            if (!importedCount) throw new ValidationError('file', null, localizedErrorText`No valid fps format file found`);
            this.response.redirect = this.url('problem_main');
        } finally {
            if (fh) await fh.close();
        }
    }
}

export const Config = Schema.object({
    limit: Schema.number()
        .role('limit')
        .default(64 * 1024 * 1024)
        .min(1)
        .description('Maximum file size for FPS problemset import'),
}).description('FPS Importer');

export async function apply(ctx: Context) {
    ctx.Route('problem_import_fps', '/problem/import/fps', FpsProblemImportHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.injectUI('ProblemAdd', 'problem_import_fps', { icon: 'copy', text: 'From FPS File' });
    ctx.i18n.load('zh', {
        'From FPS File': '从 FPS 文件导入',
        'problem.import.fps.hint1':
            '我们推荐的最大导入大小为 64MiB，若文件超出此大小，强烈建议您在本机使用 EasyFPSViewer 等工具将其拆分或是移除测试数据后单独上传。',
        'problem.import.fps.hint2': '由于 xml 格式无法随机读写，解析需要消耗大量内存，在内存过小的机器上导入大型题目包很可能导致崩溃或死机。',
        'problem.import.fps.hint3':
            '若您确有需要，此限制可在系统配置（/manage/config）的 FPS Importer 插件项中更改。我们建议您使用 Hydro 自带的 zip 格式存储或是交换题目。',
    });
    ctx.i18n.load('en', {
        'From FPS File': 'Import from FPS File',
        'problem.import.fps.hint1':
            'We recommend that the maximum import size is 64MiB. If the file exceeds this size, \
we strongly recommend that you use tools such as EasyFPSViewer to split it or remove the testdata and upload it separately on your local machine.',
        'problem.import.fps.hint2':
            'Since the xml format cannot be read randomly, parsing requires a large amount of memory. \
Importing a large problem set on a machine with insufficient memory may cause a crash or freeze.',
        'problem.import.fps.hint3':
            'If you really need it, this limit can be changed in the system configuration (/manage/config) under the FPS Importer plugin. \
We strongly recommend that you use the zip format to store or exchange problemsets.',
    });
}
