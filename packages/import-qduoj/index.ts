import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import {
    buildContent,
    Context,
    extractZip,
    FileTooLargeError,
    fs,
    Handler,
    localizeError,
    localizeErrorParameter,
    param,
    PERM,
    ProblemConfigFile,
    ProblemModel,
    randomstring,
    Schema,
    Types,
    ValidationError,
    yaml,
    Zip,
} from 'hydrooj';

const tmpdir = path.join(os.tmpdir(), 'hydro', 'import-qduoj');
fs.ensureDirSync(tmpdir);

const StringValue = Schema.object({
    format: Schema.union(['html', 'markdown']).default('html'),
    value: Schema.string(),
});
const ProblemSchema = Schema.object({
    tags: Schema.array(Schema.string()),
    title: Schema.string().required(),
    description: StringValue,
    input_description: StringValue,
    output_description: StringValue,
    samples: Schema.array(
        Schema.object({
            input: Schema.string(),
            output: Schema.string(),
        }),
    ),
    hint: StringValue,
    source: Schema.union([StringValue, Schema.string()]),
    display_id: Schema.transform(Schema.union([Schema.number(), Schema.string()]), (value) =>
        typeof value === 'number' ? `P${value.toString()}` : value,
    ),
    time_limit: Schema.union([Schema.number(), Schema.string()]).required(),
    memory_limit: Schema.union([Schema.number(), Schema.string()]).required(),
    spj: Schema.union([
        Schema.never(),
        Schema.object({
            language: Schema.string().required(),
            code: Schema.string().required(),
        }),
    ]),
    test_case_score: Schema.array(
        Schema.object({
            input_name: Schema.string().required(),
            output_name: Schema.string().required(),
            score: Schema.number().required(),
        }),
    ),
});

async function resolveSafeTestcasePath(baseDir: string, rawName: unknown, field: string): Promise<string> {
    if (
        typeof rawName !== 'string' ||
        !rawName ||
        rawName === '.' ||
        rawName === '..' ||
        rawName.includes('/') ||
        rawName.includes('\\') ||
        rawName.includes('\0') ||
        path.isAbsolute(rawName) ||
        /^[A-Za-z]:/.test(rawName) ||
        path.basename(rawName) !== rawName
    ) {
        throw new ValidationError(field);
    }
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, rawName);
    if (!resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
        throw new ValidationError(field);
    }
    try {
        const [baseStat, targetStat] = await Promise.all([fs.promises.lstat(resolvedBase), fs.promises.lstat(resolvedTarget)]);
        if (baseStat.isSymbolicLink() || !baseStat.isDirectory() || targetStat.isSymbolicLink() || !targetStat.isFile()) {
            throw new ValidationError(field);
        }
    } catch (error) {
        if (error instanceof ValidationError) throw error;
        throw new ValidationError(field);
    }
    return resolvedTarget;
}

class ImportQduojHandler extends Handler {
    async fromFile(domainId: string, zipfile: string, knowledgeMapId?: string) {
        const knowledge = await ProblemModel.resolveProgrammingKnowledgeMap(knowledgeMapId);
        const readStream = fs.createReadStream(zipfile);
        const zip = new Zip.ZipReader(Readable.toWeb(readStream));
        const tmp = path.resolve(tmpdir, randomstring(32));
        let cnt = 0;
        try {
            await extractZip(zip, tmp, {
                strip: true,
                parseError: (e) => localizeErrorParameter(new ValidationError('zip', null, e.message), 2, 'Unable to read the archive: {0}', e.message),
            });
            const folders = await fs.readdir(tmp, { withFileTypes: true });
            for (const { name: folder } of folders.filter((i) => i.isDirectory())) {
                if (!fs.existsSync(path.join(tmp, folder, 'problem.json'))) continue;
                const buf = await fs.readFile(path.join(tmp, folder, 'problem.json'));
                const pdoc = ProblemSchema(JSON.parse(buf.toString()));
                const content = buildContent(
                    {
                        description: pdoc.description?.value,
                        input: pdoc.input_description?.value,
                        output: pdoc.output_description?.value,
                        samples: pdoc.samples.map((sample) => [sample.input, sample.output]),
                        hint: pdoc.hint?.value,
                        source: typeof pdoc.source === 'string' ? pdoc.source : pdoc.source?.value || '',
                    },
                    'html',
                );
                if (+pdoc.display_id) pdoc.display_id = `P${pdoc.display_id}`;
                const isValidPid = async (id: string) => {
                    if (!/^[A-Za-z][0-9A-Za-z]*$/.test(id)) return false;
                    if (await ProblemModel.get(domainId, id)) return false;
                    return true;
                };
                if (!(await isValidPid(pdoc.display_id))) pdoc.display_id = null;
                const testcaseBaseDir = path.join(tmp, folder, 'testcase');
                const resolvedCases: Array<{
                    input_name: string;
                    output_name: string;
                    score: number;
                    inputPath: string;
                    outputPath: string | null;
                }> = [];
                for (const tc of pdoc.test_case_score) {
                    const inputPath = await resolveSafeTestcasePath(testcaseBaseDir, tc.input_name, 'input_name');
                    const outputPath =
                        tc.output_name === '-' ? null : await resolveSafeTestcasePath(testcaseBaseDir, tc.output_name, 'output_name');
                    resolvedCases.push({
                        input_name: tc.input_name,
                        output_name: tc.output_name,
                        score: tc.score,
                        inputPath,
                        outputPath,
                    });
                }
                const pid = await ProblemModel.addTrustedProgrammingProblem(
                    domainId,
                    pdoc.display_id || '',
                    pdoc.title,
                    content,
                    this.user._id,
                    pdoc.tags || [],
                    {
                        knowledgeMapId: knowledge.mapId,
                        knowledgeNodeIds: [],
                    },
                );
                const config: ProblemConfigFile = {
                    time: `${pdoc.time_limit}ms`,
                    memory: `${pdoc.memory_limit}m`,
                    subtasks: [],
                };
                const tasks = [];
                for (const tc of resolvedCases) {
                    tasks.push(ProblemModel.addTestdata(domainId, pid, tc.input_name, tc.inputPath));
                    if (tc.outputPath !== null) {
                        tasks.push(ProblemModel.addTestdata(domainId, pid, tc.output_name, tc.outputPath));
                    }
                    config.subtasks.push({
                        score: tc.score,
                        cases: [
                            {
                                input: tc.input_name,
                                output: tc.output_name === '-' ? '/dev/null' : tc.output_name,
                            },
                        ],
                    });
                }
                if (pdoc.spj?.language === 'C++') {
                    tasks.push(ProblemModel.addTestdata(domainId, pid, 'checker.cc', Buffer.from(pdoc.spj.code)));
                    config.checker = 'checker.cc';
                    config.checker_type = 'qduoj';
                }
                tasks.push(
                    ProblemModel.addTestdata(domainId, pid, 'config.yaml', Buffer.from(yaml.dump(config))),
                    ProblemModel.edit(domainId, pid, { html: true }),
                );
                await Promise.all(tasks);
                cnt++;
            }
        } finally {
            await zip.close().catch(() => {});
            if (!readStream.destroyed) readStream.destroy();
            await fs.remove(tmp);
        }
        if (!cnt) throw localizeError(new ValidationError('zip', 'No problemset imported'), 'No problem set was imported.');
    }

    async get() {
        this.response.body = { type: 'QDUOJ', knowledgeMaps: await ProblemModel.listKnowledgeMapsForProblemSelection() };
        this.response.template = 'problem_import.html';
    }

    @param('knowledgeMapId', Types.String, true)
    async post({ domainId }, knowledgeMapId?: string) {
        const file = this.request.files.file;
        if (!file) throw new ValidationError('file');
        if (file.size > 256 * 1024 * 1024) throw new FileTooLargeError('256m');
        await this.fromFile(domainId, file.filepath, knowledgeMapId);
        this.response.redirect = this.url('problem_main');
    }
}

export const name = 'import-qduoj';
export async function apply(ctx: Context) {
    ctx.Route('problem_import_qduoj', '/problem/import/qduoj', ImportQduojHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.injectUI('ProblemAdd', 'problem_import_qduoj', { icon: 'copy', text: 'From QDUOJ Export' });
    ctx.i18n.load('zh', {
        'From QDUOJ Export': '从 QDUOJ 导入',
    });
}
