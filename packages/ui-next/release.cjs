const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const prefix = '/next/releases/';
const assetDirectories = new Set(['assets', 'cmaps', 'standard_fonts', 'wasm']);
const answerTemplates = new Set([
    'set_workspace.html', 'contest_workspace.html', 'exam_paper.html', 'exam_contest.html',
    'problem_detail.html', 'problem_submit.html',
]);
const releaseHeader = 'X-Krypton-UI-Release';
const artifactHeader = 'X-Krypton-UI-Artifact';
const compressibleTextExtensions = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.txt', '.xml']);
const compressibleBinaryExtensions = new Set(['.wasm', '.bcmap', '.ttf', '.pfb']);
const precompressMinBytes = 1024;
const sidecarSuffixRe = /\.(br|gz)$/;
const maxMetadataCacheEntries = 64;
const maxServeStatCacheEntries = 2048;

const stateCache = new Map();
const bundleCache = new Map();

function setBounded(map, key, value, maxEntries) {
    if (!map.has(key) && map.size >= maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
}

function sameStat(a, b) {
    return a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtimeNs === b.mtimeNs
        && a.ctimeNs === b.ctimeNs;
}

function clearCaches() {
    stateCache.clear();
    bundleCache.clear();
}

function isCommit(value) {
    return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

function requireCommit(value) {
    if (!isCommit(value)) throw new Error('Expected a full Git commit SHA');
    return value;
}

function assetPath(file) {
    if (typeof file !== 'string') return false;
    const segments = file.split('/');
    return segments.length >= 2 && assetDirectories.has(segments[0])
        && segments.every((segment) => /^[a-zA-Z0-9_@+-][a-zA-Z0-9._@+-]*$/.test(segment));
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function releaseDirectory(root, commit) {
    return path.join(root, 'releases', requireCommit(commit));
}

function readState(root) {
    const file = path.resolve(root, 'active.json');
    try {
        const stat = fs.statSync(file, { bigint: true });
        const cached = stateCache.get(file);
        if (cached && sameStat(cached.stat, stat)) return cached.state;
        const state = readJson(file);
        if (state?.schema !== 1 || !isCommit(state.current) || !isCommit(state.backendCommit)
            || (state.previous !== null && !isCommit(state.previous))
            || !Number.isFinite(Date.parse(state.switchedAt))
            || (state.verifiedAt !== null && !Number.isFinite(Date.parse(state.verifiedAt)))) {
            throw new Error('Invalid UINext release state');
        }
        const frozen = Object.freeze(state);
        setBounded(stateCache, file, { stat, state: frozen }, maxMetadataCacheEntries);
        return frozen;
    } catch (error) {
        stateCache.delete(file);
        throw error;
    }
}

function readRelease(directory) {
    const meta = readJson(path.join(directory, 'release.json'));
    if (meta?.schema !== 1 || !isCommit(meta.commit) || !isCommit(meta.backendCommit)
        || typeof meta.artifactSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.artifactSha256)) {
        throw new Error('Invalid UINext artifact metadata');
    }
    return meta;
}

function manifestEntry(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('Invalid UINext manifest');
    }
    const entry = manifest['index.html'];
    if (!entry?.isEntry || !assetPath(entry.file) || !/\.m?js$/.test(entry.file)) {
        throw new Error('UINext manifest has no valid index entry');
    }
    return entry.file;
}

function readReleaseBundle(directory) {
    const resolved = path.resolve(directory);
    const cached = bundleCache.get(resolved);
    if (cached) return cached;
    const meta = Object.freeze(readRelease(resolved));
    const manifest = Object.freeze(readJson(path.join(resolved, 'manifest.json')));
    manifestEntry(manifest);
    const bundle = Object.freeze({ meta, manifest });
    setBounded(bundleCache, resolved, bundle, maxMetadataCacheEntries);
    return bundle;
}

function precompressArtifact(directory) {
    const stats = { compressedFiles: 0, brFiles: 0, gzFiles: 0, rawBytes: 0, brBytes: 0, gzBytes: 0 };
    function walk(relative) {
        const folder = path.join(directory, relative);
        if (!fs.existsSync(folder)) return;
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const rel = relative ? `${relative}/${entry.name}` : entry.name;
            const fullPath = path.join(directory, rel);
            if (entry.isDirectory()) {
                walk(rel);
                continue;
            }
            if (!entry.isFile() || sidecarSuffixRe.test(entry.name)) continue;
            const ext = path.extname(entry.name).toLowerCase();
            const isText = compressibleTextExtensions.has(ext);
            const isBinary = compressibleBinaryExtensions.has(ext);
            if (!isText && !isBinary) continue;
            const raw = fs.readFileSync(fullPath);
            if (raw.length < precompressMinBytes) continue;
            stats.compressedFiles++;
            stats.rawBytes += raw.length;
            const gz = zlib.gzipSync(raw, { level: 9 });
            if (gz.length < raw.length) {
                fs.writeFileSync(`${fullPath}.gz`, gz, { flag: 'wx' });
                stats.gzFiles++;
                stats.gzBytes += gz.length;
            }
            const br = zlib.brotliCompressSync(raw, {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
                    [zlib.constants.BROTLI_PARAM_MODE]: isText ? zlib.constants.BROTLI_MODE_TEXT : zlib.constants.BROTLI_MODE_GENERIC,
                    [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
                },
            });
            if (br.length < raw.length) {
                fs.writeFileSync(`${fullPath}.br`, br, { flag: 'wx' });
                stats.brFiles++;
                stats.brBytes += br.length;
            }
        }
    }
    for (const rootDir of assetDirectories) {
        walk(rootDir);
    }
    return stats;
}

// Only build output is public, including the un-hashed PDF support files.
function fileHashes(directory) {
    const files = new Map();
    function scan(relative) {
        const folder = path.join(directory, relative);
        for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
            const file = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory() && (assetDirectories.has(file) || assetPath(file))) {
                scan(file);
            } else if (entry.isFile() && (assetPath(file) || file === 'manifest.json' || file === 'index.html')) {
                const contents = fs.readFileSync(path.join(directory, file));
                files.set(file, crypto.createHash('sha256').update(contents).digest('hex'));
            } else if (file !== 'release.json' || !entry.isFile()) {
                throw new Error(`Unexpected entry in UINext artifact: ${file}`);
            }
        }
    }
    scan('');
    return files;
}

function verifyArtifact(directory, meta) {
    const files = fileHashes(directory);
    for (const file of files.keys()) {
        if (sidecarSuffixRe.test(file) && !files.has(file.replace(sidecarSuffixRe, ''))) {
            throw new Error(`Orphan compressed UINext asset: ${file}`);
        }
    }
    const manifest = readJson(path.join(directory, 'manifest.json'));
    const entry = manifestEntry(manifest);
    for (const chunk of Object.values(manifest)) {
        if (!assetPath(chunk?.file) || !files.has(chunk.file)) throw new Error('Missing UINext manifest asset');
        for (const field of ['css', 'assets']) {
            if (chunk[field] === undefined) continue;
            if (!Array.isArray(chunk[field]) || chunk[field].some((file) => !assetPath(file) || !files.has(file))) {
                throw new Error(`Invalid UINext manifest ${field}`);
            }
        }
        for (const field of ['imports', 'dynamicImports']) {
            if (chunk[field] === undefined) continue;
            if (!Array.isArray(chunk[field]) || chunk[field].some((key) => typeof key !== 'string' || !Object.hasOwn(manifest, key))) {
                throw new Error(`Invalid UINext manifest ${field}`);
            }
        }
    }
    for (const folder of ['cmaps', 'standard_fonts', 'wasm']) {
        if (![...files.keys()].some((file) => file.startsWith(`${folder}/`))) {
            throw new Error(`Missing PDF assets: ${folder}`);
        }
    }
    const index = fs.readFileSync(path.join(directory, 'index.html'), 'utf8');
    if (!index.includes(`src="${prefix}${meta.commit}/${entry}"`)) {
        throw new Error('UINext build has the wrong release base');
    }
    const artifactSha256 = crypto.createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex');
    if (meta.artifactSha256 !== undefined && meta.artifactSha256 !== artifactSha256) {
        throw new Error('UINext artifact checksum mismatch');
    }
    return { entry, artifactSha256 };
}

function answerScope(template, args, handler, backendCommit) {
    const session = handler?.session?._id;
    const uid = handler?.user?._id;
    const workspace = args.workspace;
    if (!answerTemplates.has(template) || typeof session !== 'string' || !(uid > 0)
        || args.previewMode || args.paperPreview || workspace?.mode === 'preview') return null;
    const tid = String(workspace?.tid ?? args.tdoc?.docId ?? args.examMode?.tid ?? '');
    if (!/^[0-9a-f]{24}$/.test(tid)) return null;
    const domain = args.tdoc?.domainId ?? handler.domain?._id ?? 'system';
    const hash = crypto.createHash('sha256').update(JSON.stringify([backendCommit, session, uid, domain, tid])).digest('hex');
    const now = Date.now();
    const endAt = Date.parse(workspace?.window?.endAt ?? args.tdoc?.endAt);
    const active = workspace ? workspace.phase === 'answering' : Date.parse(args.tdoc?.beginAt) <= now;
    const expires = active && endAt > now ? new Date(endAt) : null;
    return { name: `krypton-ui-${hash.slice(0, 24)}`, expires };
}

function selectRelease(root, template, args, handler) {
    const state = readState(root);
    const scope = answerScope(template, args, handler, state.backendCommit);
    const cookies = scope ? handler.context.cookies : null;
    const pin = scope && cookies.get(scope.name, { signed: true });
    // The HTTP probe can see a candidate as soon as the selector changes. New
    // answer pages stay on the last verified version until that probe passes.
    const defaultCommit = scope && !state.verifiedAt && state.previous ? state.previous : state.current;
    const commit = requireCommit(pin ?? defaultCommit);
    const directory = releaseDirectory(root, commit);
    const { meta, manifest } = readReleaseBundle(directory);
    if (meta.commit !== commit || meta.backendCommit !== state.backendCommit) {
        throw new Error(`Incompatible UINext release: ${commit}`);
    }
    if (!pin && scope?.expires) {
        cookies.set(scope.name, commit, { signed: true, httpOnly: true, sameSite: 'lax', path: '/', expires: scope.expires });
    }
    return { base: `${prefix}${commit}/`, commit, manifest, artifactSha256: meta.artifactSha256 };
}

function encodingQuality(header, target) {
    if (typeof header !== 'string' || !header.trim()) return 0;
    let exactQ = null;
    let wildcardQ = null;
    for (const part of header.split(',')) {
        const [rawName, ...params] = part.trim().split(';');
        const name = rawName.trim().toLowerCase();
        if (!name || (name !== target && name !== '*')) continue;
        let q = 1;
        for (const param of params) {
            const [k, v] = param.trim().split('=');
            if (k && k.trim().toLowerCase() === 'q' && v !== undefined) {
                const parsed = Number.parseFloat(v.trim());
                if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
            }
        }
        if (name === target) exactQ = exactQ === null ? q : Math.max(exactQ, q);
        else wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q);
    }
    if (exactQ !== null) return exactQ;
    return wildcardQ ?? 0;
}

async function statSidecar(sidecarPath) {
    try {
        const info = await fs.promises.lstat(sidecarPath);
        return info.isFile() ? { location: sidecarPath, size: info.size } : null;
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

function serveRelease(root) {
    const statCache = new Map();
    return async (context) => {
        if (context.method !== 'GET' && context.method !== 'HEAD') {
            context.set('Allow', 'GET, HEAD');
            context.status = 405;
            return;
        }
        const [commit, ...segments] = context.path.slice(prefix.length).split('/');
        const file = segments.join('/');
        if (!context.path.startsWith(prefix) || !isCommit(commit) || !assetPath(file)) {
            context.status = 404;
            return;
        }
        const cacheKey = `${commit}/${file}`;
        let entry = statCache.get(cacheKey);
        if (!entry) {
            const location = path.join(releaseDirectory(root, commit), file);
            let info;
            try {
                info = await fs.promises.lstat(location);
            } catch (error) {
                if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
                context.status = 404;
                return;
            }
            if (!info.isFile()) {
                context.status = 404;
                return;
            }
            const [br, gz] = sidecarSuffixRe.test(file)
                ? [null, null]
                : await Promise.all([statSidecar(`${location}.br`), statSidecar(`${location}.gz`)]);
            entry = { location, size: info.size, br, gz };
            setBounded(statCache, cacheKey, entry, maxServeStatCacheEntries);
        }

        const acceptEncoding = context.request?.headers?.['accept-encoding'] ?? context.get?.('Accept-Encoding') ?? '';
        const brQ = entry.br ? encodingQuality(acceptEncoding, 'br') : 0;
        const gzQ = entry.gz ? encodingQuality(acceptEncoding, 'gzip') : 0;
        let chosenEncoding = 'identity';
        let chosenLocation = entry.location;
        let chosenSize = entry.size;
        if (brQ > 0 && brQ >= gzQ) {
            chosenEncoding = 'br';
            chosenLocation = entry.br.location;
            chosenSize = entry.br.size;
        } else if (gzQ > 0) {
            chosenEncoding = 'gzip';
            chosenLocation = entry.gz.location;
            chosenSize = entry.gz.size;
        }

        context.status = 200;
        context.type = path.extname(file) || 'application/octet-stream';
        context.set('Cache-Control', 'public, max-age=31536000, immutable');
        context.set(releaseHeader, commit);
        context.set('Vary', 'Accept-Encoding');
        context.set('ETag', `"${commit.slice(0, 12)}-${chosenEncoding}-${chosenSize}"`);
        context.compress = false;
        if (context.fresh) {
            context.status = 304;
            return;
        }
        if (chosenEncoding !== 'identity') context.set('Content-Encoding', chosenEncoding);
        context.length = chosenSize;
        if (context.method === 'GET') context.body = fs.createReadStream(chosenLocation);
    };
}

module.exports = {
    artifactHeader, clearCaches, manifestEntry, precompressArtifact, prefix, readRelease, readState, releaseDirectory, releaseHeader,
    requireCommit, selectRelease, serveRelease, verifyArtifact,
};
