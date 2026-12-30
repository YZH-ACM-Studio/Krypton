import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { ObjectId } from 'mongodb';
import xml2js from 'xml2js';

const Module = require('node:module');
const framework = require('../../../framework/framework');
const Zip = require(require.resolve('@zip.js/zip.js', { paths: [join(__dirname, '../../hydrooj'), __dirname] }));

const fpsImporterPath = require.resolve('../index.ts');

let readFileCalls = 0;
let addedProblems: Array<{ domainId: string; title: string; content: string; tags: string[] }> = [];
let addedTestdata: Array<{ pid: number; filename: string; content: string }> = [];
let nextPid = 1001;
let traceEvents: string[] = [];

const fsMock = {
    async readFile(filepath: string, encoding?: BufferEncoding) {
        readFileCalls += 1;
        const { readFile } = require('node:fs/promises');
        return readFile(filepath, encoding);
    },
};

class HandlerStub {
    user = { _id: 2 };
    request: any = { files: {}, body: {}, query: {} };
    response: any = { body: undefined, redirect: undefined, template: undefined };
    ctx: any = {
        setting: {
            get: (key: string) => (key === 'fps-importer.limit' ? currentLimit : undefined),
        },
    };

    translate(s: string) {
        return s;
    }

    url(name: string) {
        return `/${name}`;
    }
}

let currentLimit = 64 * 1024 * 1024;
const knowledgeMapId = new ObjectId();

const hydroojStub = {
    ...framework,
    _: { filter: (arr: any[], fn: (x: any) => boolean) => (Array.isArray(arr) ? arr.filter(fn) : []) },
    buildContent: (obj: any) => String(obj.description || ''),
    Context: class {},
    fs: fsMock,
    Handler: HandlerStub,
    param: () => (_target: unknown, _key: unknown, descriptor?: PropertyDescriptor) => descriptor,
    PERM: { PERM_CREATE_PROBLEM: 1n },
    ProblemModel: {
        listKnowledgeMapsForProblemSelection: async () => [],
        resolveProgrammingKnowledgeMap: async () => ({ mapId: knowledgeMapId }),
        addTrustedProgrammingProblem: async (domainId: string, _pid: string, title: string, content: string, _uid: number, tags: string[]) => {
            const pid = nextPid++;
            addedProblems.push({ domainId, title, content, tags });
            traceEvents.push(`add:${title}`);
            return pid;
        },
        addTestdata: async (_domainId: string, pid: number, filename: string, buf: Buffer) => {
            addedTestdata.push({ pid, filename, content: buf.toString('utf8') });
        },
        addAdditionalFile: async () => undefined,
        edit: async () => undefined,
    },
    ProblemType: { Remote: 'remote' },
    randomstring: () => 'abcdefgh',
    Schema: {
        object: (x: any) => ({ description: () => x }),
        number: () => {
            const chain: any = {
                role: () => chain,
                default: () => chain,
                min: () => chain,
                description: () => chain,
            };
            return chain;
        },
    },
    SolutionModel: { add: async () => undefined },
    Types: { String: 'str' },
    yaml: { dump: (v: unknown) => JSON.stringify(v) },
    Zip,
};

let fpsImporter: typeof import('../index');
const originalLoad = Module._load;

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === 'hydrooj' && parent?.filename === fpsImporterPath) return hydroojStub;
    return originalLoad.call(this, request, parent, isMain);
};

try {
    delete require.cache[fpsImporterPath];
    fpsImporter = require(fpsImporterPath);
} finally {
    Module._load = originalLoad;
}

after(() => {
    delete require.cache[fpsImporterPath];
});

function makeFpsXml(title: string, paddingBytes = 0): string {
    const pad = paddingBytes > 0 ? 'A'.repeat(paddingBytes) : '';
    return `<?xml version="1.0" encoding="UTF-8"?>
<fps version="1.2">
  <item>
    <title>${title}</title>
    <time_limit unit="s">1</time_limit>
    <memory_limit unit="mb">128</memory_limit>
    <description>[md]Problem ${title} ${pad}[/md]</description>
    <input>in</input>
    <output>out</output>
    <sample_input>1 2</sample_input>
    <sample_output>3</sample_output>
    <test_input>1 2</test_input>
    <test_output>3</test_output>
    <source>b9</source>
  </item>
</fps>`;
}

async function buildZipBuffer(entries: Array<{ name: string; content?: string; directory?: boolean }>): Promise<Buffer> {
    const writer = new Zip.Uint8ArrayWriter();
    const zw = new Zip.ZipWriter(writer, { useWebWorkers: false });
    for (const item of entries) {
        if (item.directory) {
            await zw.add(item.name, undefined, { directory: true });
        } else {
            await zw.add(item.name, new Zip.TextReader(item.content || ''));
        }
    }
    await zw.close();
    const data = await writer.getData();
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Overwrites uncompressedSize in every Local File Header (PK\x03\x04) and Central
 * Directory Header (PK\x01\x02) of a single-entry or multi-entry ZIP to simulate a
 * malicious archive claiming tiny uncompressed sizes.
 */
function forgeZipUncompressedSizes(zipBuf: Buffer, fakeSize: number): Buffer {
    const forged = Buffer.from(zipBuf);
    for (let i = 0; i + 30 <= forged.length; i += 1) {
        if (forged[i] === 0x50 && forged[i + 1] === 0x4b && forged[i + 2] === 0x03 && forged[i + 3] === 0x04) {
            forged.writeUInt32LE(fakeSize, i + 22);
        } else if (forged[i] === 0x50 && forged[i + 1] === 0x4b && forged[i + 2] === 0x01 && forged[i + 3] === 0x02 && i + 46 <= forged.length) {
            forged.writeUInt32LE(fakeSize, i + 24);
        }
    }
    return forged;
}

function createHandler(): any {
    return new (fpsImporter.FpsProblemImportHandler as unknown as new () => any)();
}

describe('PERF-166: FPS importer magic check, cumulative decompression budget, and streaming import', () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'b9-fps-'));
        currentLimit = 64 * 1024 * 1024;
        readFileCalls = 0;
        addedProblems = [];
        addedTestdata = [];
        nextPid = 1001;
        traceEvents = [];
    });

    after(async () => {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
    });

    it('detects ZIP magic from first 4 bytes without reading the ZIP as UTF-8 or parsing raw binary as XML', async () => {
        assert.equal(fpsImporter.isZipHeader(Buffer.from([0x50, 0x4b, 0x03, 0x04])), true);
        assert.equal(fpsImporter.isZipHeader(Buffer.from([0x50, 0x4b, 0x05, 0x06])), true);
        assert.equal(fpsImporter.isZipHeader(Buffer.from('<?xm')), false);
        assert.equal(fpsImporter.isZipHeader(Buffer.from([0x50, 0x4b]), 2), false);

        const zipBuf = await buildZipBuffer([
            { name: 'dir/', directory: true },
            { name: 'README.txt', content: 'not xml content' },
            { name: 'p1.xml', content: makeFpsXml('P1') },
        ]);
        const zipPath = join(tempDir, 'single.zip');
        await writeFile(zipPath, zipBuf);

        const parseInputs: string[] = [];
        const origParse = xml2js.parseStringPromise;
        (xml2js as any).parseStringPromise = async (input: string) => {
            parseInputs.push(input.slice(0, 16));
            return origParse(input);
        };
        try {
            const handler = createHandler();
            handler.request.files.file = { filepath: zipPath, size: zipBuf.length };
            await handler.post({ domainId: 'system' });

            assert.equal(readFileCalls, 0, 'ZIP uploads must not call fs.readFile as UTF-8');
            assert.equal(parseInputs.some((head) => head.startsWith('PK')), false, 'raw ZIP bytes must never be passed to xml2js');
            assert.deepEqual(addedProblems.map((p) => p.title), ['P1']);
            assert.equal(handler.response.redirect, '/problem_main');
        } finally {
            (xml2js as any).parseStringPromise = origParse;
        }
    });

    it('imports plain FPS XML and rejects oversized or invalid non-ZIP files before/after parsing', async () => {
        const xmlPath = join(tempDir, 'plain.xml');
        const xml = makeFpsXml('PlainOne');
        await writeFile(xmlPath, xml, 'utf-8');

        const handler = createHandler();
        handler.request.files.file = { filepath: xmlPath, size: Buffer.byteLength(xml) };
        await handler.post({ domainId: 'system' });
        assert.deepEqual(addedProblems.map((p) => p.title), ['PlainOne']);
        assert.equal(readFileCalls, 1);

        // Oversized file is rejected before reading
        readFileCalls = 0;
        currentLimit = 64;
        const h2 = createHandler();
        h2.request.files.file = { filepath: xmlPath, size: Buffer.byteLength(xml) };
        await assert.rejects(h2.post({ domainId: 'system' }), (err: any) => err instanceof framework.FileTooLargeError);
        assert.equal(readFileCalls, 0);

        // Invalid non-ZIP text fails cleanly with ValidationError
        currentLimit = 64 * 1024;
        const badPath = join(tempDir, 'bad.txt');
        await writeFile(badPath, 'not xml at all', 'utf-8');
        const h3 = createHandler();
        h3.request.files.file = { filepath: badPath, size: 14 };
        await assert.rejects(h3.post({ domainId: 'system' }), (err: any) => err instanceof framework.ValidationError);
    });

    it('rejects multi-entry ZIP when cumulative decompressed bytes exceed fps-importer.limit even when each entry and the ZIP file are small', async () => {
        // 4 entries of ~20 KiB each (~80 KiB total uncompressed), compressed to < 2 KiB.
        const zipBuf = await buildZipBuffer([
            { name: 'a.xml', content: makeFpsXml('A', 20 * 1024) },
            { name: 'b.xml', content: makeFpsXml('B', 20 * 1024) },
            { name: 'c.xml', content: makeFpsXml('C', 20 * 1024) },
            { name: 'd.xml', content: makeFpsXml('D', 20 * 1024) },
        ]);
        const zipPath = join(tempDir, 'multi-over-budget.zip');
        await writeFile(zipPath, zipBuf);

        currentLimit = 50 * 1024; // compressed zipBuf << 50 KiB, each single entry ~20 KiB < 50 KiB, cumulative ~80 KiB > 50 KiB
        assert.ok(zipBuf.length < currentLimit, 'compressed archive must be smaller than limit');

        const handler = createHandler();
        handler.request.files.file = { filepath: zipPath, size: zipBuf.length };
        await assert.rejects(
            handler.post({ domainId: 'system' }),
            (err: any) => err instanceof framework.FileTooLargeError,
        );
        assert.equal(addedProblems.length, 0, 'pre-check must reject over-budget archive before importing partial entries');
    });

    it('enforces actual decompressed byte budget via BudgetedTextWriter even when ZIP headers forge a tiny uncompressedSize', async () => {
        // 1) Unit test BudgetedTextWriter directly against a fake-header streaming entry
        const budget = { limit: 24 * 1024, consumed: 0 };
        const ac = new AbortController();
        const writer = new fpsImporter.BudgetedTextWriter(budget, ac);
        await writer.init?.();
        await writer.writeUint8Array(new Uint8Array(16 * 1024));
        assert.equal(budget.consumed, 16 * 1024);
        assert.equal(writer.exceeded, false);
        await assert.rejects(
            writer.writeUint8Array(new Uint8Array(16 * 1024)),
            (err: any) => err instanceof framework.FileTooLargeError,
        );
        assert.equal(writer.exceeded, true);
        assert.equal(ac.signal.aborted, true);
        assert.ok(budget.consumed <= budget.limit, 'consumed must never exceed budget limit');

        // 2) End-to-end forged ZIP whose headers claim uncompressedSize = 20 KiB (under 24 KiB limit)
        // while real deflate payload is 160 KiB: BudgetedTextWriter must abort mid-stream with FileTooLargeError.
        const realZip = await buildZipBuffer([
            { name: 'bomb.xml', content: makeFpsXml('Bomb', 160 * 1024) },
        ]);
        const forgedZip = forgeZipUncompressedSizes(realZip, 20 * 1024);
        const forgedPath = join(tempDir, 'forged.zip');
        await writeFile(forgedPath, forgedZip);

        currentLimit = 24 * 1024;
        assert.ok(forgedZip.length < currentLimit, 'forged compressed archive must be under limit');

        const handler = createHandler();
        handler.request.files.file = { filepath: forgedPath, size: (await stat(forgedPath)).size };
        await assert.rejects(
            handler.post({ domainId: 'system' }),
            (err: any) => err instanceof framework.FileTooLargeError,
        );
        assert.equal(addedProblems.length, 0);

        // 3) Forged ZIP claiming tiny uncompressedSize = 16 where zip.js fails integrity check must fail closed with ValidationError('zip')
        const tinyForged = forgeZipUncompressedSizes(realZip, 16);
        const tinyPath = join(tempDir, 'forged-tiny.zip');
        await writeFile(tinyPath, tinyForged);
        const hTiny = createHandler();
        hTiny.request.files.file = { filepath: tinyPath, size: tinyForged.length };
        await assert.rejects(
            hTiny.post({ domainId: 'system' }),
            (err: any) => err instanceof framework.ValidationError && err.params[0] === 'zip',
        );
    });

    it('streams multi-entry FPS ZIPs one entry at a time (parse -> run interleaved) without buffering all ASTs in tasks[]', async () => {
        const zipBuf = await buildZipBuffer([
            { name: '01.xml', content: makeFpsXml('Prob1', 4096) },
            { name: '02.xml', content: makeFpsXml('Prob2', 4096) },
            { name: '03.xml', content: makeFpsXml('Prob3', 4096) },
            { name: 'notes.txt', content: 'skip me' },
            { name: '04.xml', content: makeFpsXml('Prob4', 4096) },
        ]);
        const zipPath = join(tempDir, 'streaming.zip');
        await writeFile(zipPath, zipBuf);

        const origParse = xml2js.parseStringPromise;
        (xml2js as any).parseStringPromise = async (input: string) => {
            const parsed = await origParse(input);
            const title = parsed?.fps?.item?.[0]?.title?.[0];
            if (title) traceEvents.push(`parse:${title}`);
            return parsed;
        };

        try {
            const handler = createHandler();
            handler.request.files.file = { filepath: zipPath, size: zipBuf.length };
            await handler.post({ domainId: 'system' });

            assert.deepEqual(traceEvents, [
                'parse:Prob1',
                'add:Prob1',
                'parse:Prob2',
                'add:Prob2',
                'parse:Prob3',
                'add:Prob3',
                'parse:Prob4',
                'add:Prob4',
            ]);
            assert.equal(addedProblems.length, 4);
            assert.equal(addedTestdata.length, 4 * 3);
            assert.equal(handler.response.redirect, '/problem_main');
        } finally {
            (xml2js as any).parseStringPromise = origParse;
        }
    });

    it('rejects empty ZIPs and corrupted PK\\x03\\x04 archives cleanly', async () => {
        const emptyZip = await buildZipBuffer([]);
        const emptyPath = join(tempDir, 'empty.zip');
        await writeFile(emptyPath, emptyZip);

        const h1 = createHandler();
        h1.request.files.file = { filepath: emptyPath, size: emptyZip.length };
        await assert.rejects(h1.post({ domainId: 'system' }), (err: any) => err instanceof framework.ValidationError);

        const corruptPath = join(tempDir, 'corrupt.zip');
        const corruptBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef]);
        await writeFile(corruptPath, corruptBytes);

        const h2 = createHandler();
        h2.request.files.file = { filepath: corruptPath, size: corruptBytes.length };
        await assert.rejects(h2.post({ domainId: 'system' }), (err: any) => err instanceof framework.ValidationError);
        assert.equal(readFileCalls, 0);
    });

    it('sanitizes image extensions with leading dot and awaits all file tasks before structure-guarded ProblemModel.edit({ content })', async () => {
        const xml = `<?xml version="1.0" encoding="UTF-8"?>
<fps version="1.2">
  <item>
    <title>WithImages</title>
    <time_limit unit="s">1</time_limit>
    <memory_limit unit="mb">128</memory_limit>
    <description>[md]![a](https://example.com/path/pic.png?w=10) ![b](https://example.com/noext)[/md]</description>
    <input>in</input>
    <output>out</output>
    <sample_input>1</sample_input>
    <sample_output>1</sample_output>
    <test_input>1</test_input>
    <test_output>1</test_output>
    <img><src>https://example.com/path/pic.png?w=10</src><base64>aGVsbG8=</base64></img>
    <img><src>https://example.com/noext</src><base64>d29ybGQ=</base64></img>
  </item>
</fps>`;
        const xmlPath = join(tempDir, 'with-img.xml');
        await writeFile(xmlPath, xml, 'utf-8');

        let structureRevision = 1;
        let pendingFileTasks = 0;
        const addedImages: string[] = [];
        const events: string[] = [];
        const origAddTestdata = hydroojStub.ProblemModel.addTestdata;
        const origAddAdditional = hydroojStub.ProblemModel.addAdditionalFile;
        const origEdit = hydroojStub.ProblemModel.edit;

        hydroojStub.ProblemModel.addTestdata = async (_d: string, _p: number, filename: string, buf: Buffer) => {
            pendingFileTasks += 1;
            await new Promise((r) => setTimeout(r, 15));
            structureRevision += 1;
            pendingFileTasks -= 1;
            events.push(`testdata:${filename}`);
            addedTestdata.push({ pid: _p, filename, content: buf.toString('utf8') });
        };
        hydroojStub.ProblemModel.addAdditionalFile = async (_d: string, _p: number, filename: string) => {
            pendingFileTasks += 1;
            await new Promise((r) => setTimeout(r, 15));
            structureRevision += 1;
            pendingFileTasks -= 1;
            events.push(`img:${filename}`);
            addedImages.push(filename);
        };
        hydroojStub.ProblemModel.edit = async (_d: string, _p: number, patch: Record<string, unknown>) => {
            if (Object.hasOwn(patch, 'content')) {
                const expected = structureRevision;
                await Promise.resolve();
                if (pendingFileTasks > 0 || structureRevision !== expected) {
                    throw new Error(`ProblemStructureConflictError: concurrent edit during pending tasks=${pendingFileTasks}`);
                }
                events.push(`edit:content:${String(patch.content)}`);
            }
            return undefined;
        };

        try {
            const handler = createHandler();
            handler.request.files.file = { filepath: xmlPath, size: Buffer.byteLength(xml) };
            await handler.post({ domainId: 'system' });

            assert.equal(addedImages.length, 2);
            assert.match(addedImages[0], /^[a-zA-Z0-9]{8}\.png$/);
            assert.match(addedImages[1], /^[a-zA-Z0-9]{8}$/);
            const editIdx = events.findIndex((e) => e.startsWith('edit:content:'));
            assert.ok(editIdx > 0, 'ProblemModel.edit({ content }) must be called');
            assert.ok(events.slice(0, editIdx).includes(`img:${addedImages[0]}`), 'image uploads must settle before edit({ content })');
            assert.ok(events.slice(0, editIdx).includes('testdata:config.yaml'), 'testdata uploads must settle before edit({ content })');
            assert.ok(events[editIdx].includes(`file://${addedImages[0]}`));
            assert.ok(events[editIdx].includes(`file://${addedImages[1]}`));
        } finally {
            hydroojStub.ProblemModel.addTestdata = origAddTestdata;
            hydroojStub.ProblemModel.addAdditionalFile = origAddAdditional;
            hydroojStub.ProblemModel.edit = origEdit;
        }
    });
});
