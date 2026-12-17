import type { ClientStructuredCodeSegment, StructuredCodeRange, StructuredCodeRegion, StructuredCodeTemplate } from './types';

export interface StructuredCodeErrorTextParts {
    readonly strings: readonly string[];
    readonly params: readonly unknown[];
}

interface StructuredCodeErrorText extends StructuredCodeErrorTextParts {
    readonly raw: string;
}

const structuredCodeErrorParts = new WeakMap<Error, StructuredCodeErrorTextParts>();

function localizedErrorText(strings: TemplateStringsArray, ...params: readonly unknown[]): StructuredCodeErrorText {
    const raw = strings.reduce((result, part, index) => result + (index ? String(params[index - 1]) : '') + part, '');
    return {
        strings: [...strings],
        params: [...params],
        raw,
    };
}

function structuredCodeError(message: StructuredCodeErrorText, options?: ErrorOptions): Error {
    const error = new Error(message.raw, options);
    structuredCodeErrorParts.set(error, { strings: message.strings, params: message.params });
    return error;
}

function structuredCodeTypeError(message: StructuredCodeErrorText): TypeError {
    const error = new TypeError(message.raw);
    structuredCodeErrorParts.set(error, { strings: message.strings, params: message.params });
    return error;
}

export function getStructuredCodeErrorTextParts(error: unknown): StructuredCodeErrorTextParts | undefined {
    return error instanceof Error ? structuredCodeErrorParts.get(error) : undefined;
}

const SHA256_INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const SHA256_ROUND = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
    return (value >>> bits) | (value << (32 - bits));
}

function encodeUtf8(value: string): Uint8Array {
    const bytes: number[] = [];
    for (let i = 0; i < value.length; i++) {
        let code = value.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
                i++;
            } else {
                code = 0xfffd;
            }
        } else if (code >= 0xd800 && code <= 0xdfff) {
            code = 0xfffd;
        }
        if (code < 0x80) {
            bytes.push(code);
        } else if (code < 0x800) {
            bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
        } else if (code < 0x10000) {
            bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
        } else {
            bytes.push(
                0xf0 | (code >> 18),
                0x80 | ((code >> 12) & 0x3f),
                0x80 | ((code >> 6) & 0x3f),
                0x80 | (code & 0x3f),
            );
        }
    }
    return Uint8Array.from(bytes);
}

/** SHA-256 of the template source. Used for draft staleness detection. */
export function templateSourceHash(source: string): string {
    const bytes = encodeUtf8(source);
    const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const bitLength = bytes.length * 8;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x1_0000_0000), false);
    view.setUint32(paddedLength - 4, bitLength >>> 0, false);

    const hash = [...SHA256_INITIAL];
    const words = new Uint32Array(64);
    for (let offset = 0; offset < paddedLength; offset += 64) {
        for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4, false);
        for (let index = 16; index < 64; index++) {
            const previous15 = words[index - 15];
            const previous2 = words[index - 2];
            const sigma0 = rotateRight(previous15, 7) ^ rotateRight(previous15, 18) ^ (previous15 >>> 3);
            const sigma1 = rotateRight(previous2, 17) ^ rotateRight(previous2, 19) ^ (previous2 >>> 10);
            words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
        }
        let [a, b, c, d, e, f, g, h] = hash;
        for (let index = 0; index < 64; index++) {
            const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
            const choice = (e & f) ^ (~e & g);
            const temporary1 = (h + sum1 + choice + SHA256_ROUND[index] + words[index]) >>> 0;
            const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
            const majority = (a & b) ^ (a & c) ^ (b & c);
            const temporary2 = (sum0 + majority) >>> 0;
            h = g;
            g = f;
            f = e;
            e = (d + temporary1) >>> 0;
            d = c;
            c = b;
            b = a;
            a = (temporary1 + temporary2) >>> 0;
        }
        hash[0] = (hash[0] + a) >>> 0;
        hash[1] = (hash[1] + b) >>> 0;
        hash[2] = (hash[2] + c) >>> 0;
        hash[3] = (hash[3] + d) >>> 0;
        hash[4] = (hash[4] + e) >>> 0;
        hash[5] = (hash[5] + f) >>> 0;
        hash[6] = (hash[6] + g) >>> 0;
        hash[7] = (hash[7] + h) >>> 0;
    }
    return hash.map((word) => word.toString(16).padStart(8, '0')).join('');
}

export const STRUCTURED_CODE_REGION_ID = /^r_[A-Za-z0-9_-]{12,32}$/;

export function compareStructuredCodeRegions(left: StructuredCodeRegion, right: StructuredCodeRegion): number {
    return left.startLine - right.startLine || left.endLine - right.endLine || left.id.localeCompare(right.id);
}

function assertSurfaceRange(range: StructuredCodeRange, lineCount: number, label: string): void {
    if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)) {
        throw new TypeError(`${label} must use integer whole-line bounds`);
    }
    if (range.startLine < 0 || range.endLine <= range.startLine || range.endLine > lineCount) {
        throw new RangeError(`${label} is out of bounds`);
    }
}

/**
 * The only serializer allowed to turn a private structured-code template into
 * a student-visible code surface. Private lines and source coordinates are
 * omitted rather than represented by placeholders or counts.
 */
export function buildClientStructuredCodeSurface(template: {
    source: string;
    publicRanges: StructuredCodeRange[];
    regions: StructuredCodeRegion[];
}): ClientStructuredCodeSegment[] {
    if (!template || typeof template.source !== 'string') throw new TypeError('structured code source must be text');
    if (template.source.includes('\r')) throw new Error('structured code source must use LF line endings');
    if (!Array.isArray(template.publicRanges)) throw new TypeError('structured code public ranges must be an array');
    if (!Array.isArray(template.regions)) throw new TypeError('structured code regions must be an array');
    const lines = template.source.split('\n');
    const entries = [
        ...template.publicRanges.map((range, index) => ({ type: 'code' as const, range, index })),
        ...template.regions.map((region, index) => ({ type: 'region' as const, range: region, region, index })),
    ].sort(
        (left, right) =>
            left.range.startLine - right.range.startLine || left.range.endLine - right.range.endLine || left.type.localeCompare(right.type),
    );
    let previousEnd = -1;
    const surface: ClientStructuredCodeSegment[] = [];
    for (const entry of entries) {
        assertSurfaceRange(entry.range, lines.length, `${entry.type} range ${entry.index + 1}`);
        if (entry.range.startLine < previousEnd) throw new Error('structured code visible ranges overlap');
        previousEnd = entry.range.endLine;
        if (entry.type === 'code') {
            surface.push({ type: 'code', code: lines.slice(entry.range.startLine, entry.range.endLine).join('\n') });
            continue;
        }
        if (typeof entry.region.id !== 'string' || !entry.region.id) throw new TypeError('structured code region id must be text');
        surface.push({
            type: 'region',
            id: entry.region.id,
            ...(entry.region.title ? { title: entry.region.title } : {}),
            ...(entry.region.description ? { description: entry.region.description } : {}),
            ...(entry.region.prompt ? { prompt: entry.region.prompt } : {}),
        });
    }
    return surface;
}

export function validateStructuredCodeTemplate(
    template: StructuredCodeTemplate,
    kind: 'program_fill' | 'function',
    options: { allowEmpty?: boolean } = {},
): void {
    if (!template || typeof template !== 'object') throw structuredCodeError(localizedErrorText`${kind}: missing private template`);
    const templateKeys = new Set(['lang', 'source', 'sourceHash', 'publicRanges', 'regions']);
    const extraTemplateKey = Object.keys(template).find((key) => !templateKeys.has(key));
    if (extraTemplateKey) throw structuredCodeError(localizedErrorText`${kind}: unexpected template field ${extraTemplateKey}`);
    if (typeof template.source !== 'string') throw structuredCodeError(localizedErrorText`${kind}: template source must be text`);
    if (template.source.includes('\r')) throw structuredCodeError(localizedErrorText`${kind}: template source must use LF line endings`);
    if (!options.allowEmpty && !template.source.length) throw structuredCodeError(localizedErrorText`${kind}: template source is required`);
    if (kind === 'function' && (!template.lang || typeof template.lang !== 'string')) {
        throw structuredCodeError(localizedErrorText`function: template language is required`);
    }
    if (template.lang !== undefined && (typeof template.lang !== 'string' || !template.lang)) {
        throw structuredCodeError(localizedErrorText`${kind}: template language must be non-empty text when provided`);
    }
    if (template.sourceHash !== templateSourceHash(template.source)) {
        throw structuredCodeError(localizedErrorText`${kind}: template source hash mismatch`);
    }
    if (!Array.isArray(template.publicRanges)) throw structuredCodeError(localizedErrorText`${kind}: template publicRanges must be an array`);
    if (!Array.isArray(template.regions)) throw structuredCodeError(localizedErrorText`${kind}: template regions must be an array`);
    if (!options.allowEmpty && !template.regions.length) throw structuredCodeError(localizedErrorText`${kind}: at least one region is required`);

    const lines = template.source.split('\n');
    const validateRange = (range: StructuredCodeRange, label: string) => {
        if (!range || typeof range !== 'object' || Array.isArray(range)) {
            throw structuredCodeError(localizedErrorText`${kind}: ${label} is invalid`);
        }
        if (!Number.isSafeInteger(range.startLine) || !Number.isSafeInteger(range.endLine)) {
            throw structuredCodeTypeError(localizedErrorText`${kind}: ${label} has invalid line bounds`);
        }
        if (range.startLine < 0 || range.endLine <= range.startLine || range.endLine > lines.length) {
            throw structuredCodeError(localizedErrorText`${kind}: ${label} is out of bounds`);
        }
    };
    for (const [index, range] of template.publicRanges.entries()) {
        const extraKey = Object.keys(range).find((key) => !['startLine', 'endLine'].includes(key));
        if (extraKey) {
            throw structuredCodeError(localizedErrorText`${kind}: public range ${index + 1} has unexpected field ${extraKey}`);
        }
        validateRange(range, `public range ${index + 1}`);
        if (index && template.publicRanges[index - 1].startLine > range.startLine) {
            throw structuredCodeError(localizedErrorText`${kind}: public ranges must be in source order`);
        }
    }
    const ids = new Set<string>();
    for (const [index, region] of template.regions.entries()) {
        if (!region || typeof region !== 'object') {
            throw structuredCodeError(localizedErrorText`${kind}: region ${index + 1} is invalid`);
        }
        const allowedRegionKeys =
            kind === 'function' ? ['id', 'startLine', 'endLine', 'title', 'description'] : ['id', 'startLine', 'endLine', 'prompt'];
        const extraKey = Object.keys(region).find((key) => !allowedRegionKeys.includes(key));
        if (extraKey) {
            throw structuredCodeError(localizedErrorText`${kind}: region ${index + 1} has unexpected field ${extraKey}`);
        }
        if (!STRUCTURED_CODE_REGION_ID.test(region.id)) {
            throw structuredCodeError(localizedErrorText`${kind}: region ${index + 1} has an invalid server id`);
        }
        if (ids.has(region.id)) throw structuredCodeError(localizedErrorText`${kind}: duplicate region id "${region.id}"`);
        ids.add(region.id);
        validateRange(region, `region ${region.id}`);
        if (kind === 'program_fill' && region.endLine !== region.startLine + 1) {
            throw structuredCodeError(localizedErrorText`program_fill: every editable region must be exactly one line`);
        }
        if (kind === 'function') {
            if (region.title !== undefined && typeof region.title !== 'string') {
                throw structuredCodeError(localizedErrorText`function: region ${region.id} title must be text`);
            }
            if (region.description !== undefined && typeof region.description !== 'string') {
                throw structuredCodeError(localizedErrorText`function: region ${region.id} description must be text`);
            }
        } else if (region.prompt !== undefined && typeof region.prompt !== 'string') {
            throw structuredCodeError(localizedErrorText`program_fill: region ${region.id} prompt must be text`);
        }
    }
    for (let index = 1; index < template.regions.length; index++) {
        if (compareStructuredCodeRegions(template.regions[index - 1], template.regions[index]) >= 0) {
            throw structuredCodeError(localizedErrorText`${kind}: regions must be in canonical source order`);
        }
    }
    const visibleRanges = [
        ...template.publicRanges.map((range, index) => ({ ...range, label: `public range ${index + 1}` })),
        ...template.regions.map((region) => ({ ...region, label: `region ${region.id}` })),
    ].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine || left.label.localeCompare(right.label));
    for (let index = 1; index < visibleRanges.length; index++) {
        if (visibleRanges[index - 1].endLine > visibleRanges[index].startLine) {
            throw structuredCodeError(localizedErrorText`${kind}: ${visibleRanges[index - 1].label} and ${visibleRanges[index].label} overlap`);
        }
    }
}

/** Replace whole-line regions from the end so earlier source coordinates stay stable. */
export function spliceStructuredCodeTemplate(
    template: StructuredCodeTemplate,
    regionContents: Record<string, string>,
    kind: 'program_fill' | 'function',
): string {
    validateStructuredCodeTemplate(template, kind);
    const expected = new Set(template.regions.map((region) => region.id));
    const unknown = Object.keys(regionContents).find((id) => !expected.has(id));
    if (unknown) throw structuredCodeError(localizedErrorText`${kind}: unknown region "${unknown}"`);
    const lines = template.source.split('\n');
    const sortedRegions = [...template.regions].sort((a, b) => b.startLine - a.startLine);

    for (const region of sortedRegions) {
        const content = regionContents[region.id];
        if (content === undefined) throw structuredCodeError(localizedErrorText`${kind}: missing region "${region.id}"`);
        const replacement = content.replace(/\r\n?/g, '\n').split('\n');
        lines.splice(region.startLine, region.endLine - region.startLine, ...replacement);
    }
    return lines.join('\n');
}

/** Validate the private configuration required before a structured-code record is created. */
export function validateStructuredCodeJudgeConfig(config: any, kindInput?: 'program_fill' | 'function'): void {
    const kind = kindInput || (config?.type === 'function' ? 'function' : 'program_fill');
    const expectedType = kind === 'function' ? 'function' : 'program_fill';
    if (config?.type !== expectedType) throw structuredCodeError(localizedErrorText`${kind}: invalid problem type`);
    if (kind === 'program_fill' && !['text', 'compile'].includes(config.mode)) {
        throw structuredCodeError(localizedErrorText`program_fill: mode must be text or compile`);
    }
    validateStructuredCodeTemplate(config.template as StructuredCodeTemplate, kind);
    if (kind === 'program_fill' && config.mode === 'text') {
        if (config.cases !== undefined) {
            throw structuredCodeError(localizedErrorText`program_fill: text mode cannot contain testdata cases`);
        }
        return;
    }
    if (!config.template.lang) throw structuredCodeError(localizedErrorText`${kind}: template language is required`);
    if (!Array.isArray(config.cases) || !config.cases.length) {
        throw structuredCodeError(localizedErrorText`${kind}: testdata cases are required`);
    }
}

/** Parse and validate a student region payload before inserting a Record. */
export function parseStructuredRegionSubmission(
    kind: 'program_fill' | 'function',
    template: { lang?: string; regions?: Array<{ id: string }> } | null | undefined,
    rawCode: string,
): Record<string, string> {
    const regionDescriptors = Array.isArray(template?.regions) ? template.regions : [];
    if (!template || !regionDescriptors.length) {
        throw structuredCodeError(localizedErrorText`${kind}: missing template region description`);
    }
    let regions: unknown;
    try {
        regions = JSON.parse(rawCode);
    } catch (error: any) {
        throw structuredCodeError(localizedErrorText`${kind}: region payload is not valid JSON`, { cause: error });
    }
    if (!regions || typeof regions !== 'object' || Array.isArray(regions)) {
        throw structuredCodeError(localizedErrorText`${kind}: region payload must be an object`);
    }
    const expected = regionDescriptors.map((region) => region.id).sort();
    if (expected.some((id) => typeof id !== 'string' || !STRUCTURED_CODE_REGION_ID.test(id))) {
        throw structuredCodeError(localizedErrorText`${kind}: invalid template region id`);
    }
    if (new Set(expected).size !== expected.length) {
        throw structuredCodeError(localizedErrorText`${kind}: duplicate template region id`);
    }
    const actual = Object.keys(regions).sort();
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
        throw structuredCodeError(localizedErrorText`${kind}: region payload keys do not match template`);
    }
    const result = regions as Record<string, unknown>;
    if (actual.some((id) => typeof result[id] !== 'string')) {
        throw structuredCodeError(localizedErrorText`${kind}: every region value must be a string`);
    }
    if (kind === 'program_fill' && actual.some((id) => /[\r\n]/.test(result[id] as string))) {
        throw structuredCodeError(localizedErrorText`program_fill: every submitted region must be one line`);
    }
    return result as Record<string, string>;
}

export interface ProgramFillTextGrade {
    correctCount: number;
    score: number;
    regions: Array<{ id: string; correct: boolean; score: number }>;
}

/** Grade canonical text program-fill answers without materializing a second answer source. */
export function gradeProgramFillTextSubmission(config: any, rawCode: string): ProgramFillTextGrade {
    validateStructuredCodeJudgeConfig(config, 'program_fill');
    if (config.mode !== 'text') throw structuredCodeError(localizedErrorText`program_fill: text grader requires text mode`);
    const template = config.template as StructuredCodeTemplate;
    const submitted = parseStructuredRegionSubmission('program_fill', template, rawCode);
    const lines = template.source.split('\n');
    const regions = template.regions.map((region) => {
        const expected = lines.slice(region.startLine, region.endLine).join('\n').replace(/\r\n?/g, '\n').trim();
        const actual = submitted[region.id].replace(/\r\n?/g, '\n').trim();
        return { id: region.id, correct: actual === expected, score: 0 };
    });
    const correctCount = regions.filter((region) => region.correct).length;
    const score = (100 * correctCount) / regions.length;
    for (const region of regions) region.score = region.correct ? 100 / regions.length : 0;
    return { correctCount, score, regions };
}
