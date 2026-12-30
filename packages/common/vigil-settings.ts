import { isPlainObject } from './object-guards';
import type { VigilCheck } from './vigil-runtime';

export const VIGIL_SCOPES = ['platform', 'room', 'machine', 'event', 'eventRoom', 'eventMachine'] as const;
export type VigilScope = typeof VIGIL_SCOPES[number];

export const VIGIL_LIMITS = {
    screenshotSec: [5, 600, '截图间隔（秒）'],
    jpegQuality: [30, 95, '截图质量'],
    uploadKiBps: [64, 8192, '补传上限（KiB/s）'],
    uploadTimeoutMs: [3000, 60000, '上传超时（毫秒）'],
    'screen.width': [160, 1920, '屏幕宽度'],
    'screen.height': [120, 1080, '屏幕高度'],
    'screen.fps': [1, 30, '屏幕帧率'],
    'screen.maxKbps': [128, 2500, '屏幕码率（kbps）'],
    'camera.width': [160, 1920, '摄像头宽度'],
    'camera.height': [120, 1080, '摄像头高度'],
    'camera.fps': [1, 30, '摄像头帧率'],
    'camera.maxKbps': [128, 2000, '摄像头码率（kbps）'],
} as const;

export type VigilField = keyof typeof VIGIL_LIMITS;
export const VIGIL_FIELDS = Object.keys(VIGIL_LIMITS) as VigilField[];
export type VigilValues = Partial<Record<VigilField, number>>;
export type VigilBounds = Partial<Record<VigilField, { min: number; max: number }>>;
export interface VigilProtection { enter: number; release: number; sampleSec: number; stableSec: number }
export interface VigilLayer {
    scope: VigilScope;
    key?: string;
    values: VigilValues;
    bounds?: VigilBounds;
    protection?: VigilProtection;
}

export const VIGIL_STANDARD = {
    screenshotSec: 60, jpegQuality: 75, uploadKiBps: 512, uploadTimeoutMs: 15000,
    'screen.width': 1920, 'screen.height': 0, 'screen.fps': 15, 'screen.maxKbps': 2500,
    'camera.width': 0, 'camera.height': 720, 'camera.fps': 15, 'camera.maxKbps': 1000,
} as const;

export const VIGIL_PRESETS = {
    标准: VIGIL_STANDARD,
    节省带宽: { ...VIGIL_STANDARD, screenshotSec: 90, jpegQuality: 60, uploadKiBps: 256, 'screen.maxKbps': 1500,
        'screen.fps': 10, 'camera.height': 480, 'camera.maxKbps': 640, 'camera.fps': 10 },
    低配机: { ...VIGIL_STANDARD, screenshotSec: 90, jpegQuality: 55, uploadKiBps: 256, 'screen.width': 1280,
        'screen.maxKbps': 1200, 'screen.fps': 8, 'camera.height': 480, 'camera.maxKbps': 512, 'camera.fps': 8 },
};

export function vigilDimension(key: VigilField): boolean {
    return key.endsWith('.width') || key.endsWith('.height');
}

function integer(value: unknown, lo: number, hi: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= lo && value <= hi;
}

function exact(raw: unknown, keys: readonly string[]): raw is Record<string, unknown> {
    return isPlainObject(raw) && Object.keys(raw).every((key) => keys.includes(key));
}

function valid(key: VigilField, value: unknown, lo: number, hi: number, minimum: number): value is number {
    if (vigilDimension(key) && value === 0) return !minimum;
    return integer(value, lo, hi) && (!vigilDimension(key) || value % 2 === 0);
}

export function validateVigilLayer(raw: unknown): VigilLayer {
    if (!exact(raw, ['scope', 'key', 'values', 'bounds', 'protection']) || !exact(raw.values, VIGIL_FIELDS)) {
        throw new TypeError('invalid_settings_layer');
    }
    const scope = VIGIL_SCOPES.find((s) => raw.scope === s);
    if (!scope || (scope === 'event' || scope === 'platform' ? 'key' in raw
        : typeof raw.key !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(raw.key))) throw new TypeError('invalid_settings_scope');
    if (scope !== 'platform' && ('bounds' in raw || 'protection' in raw)) throw new TypeError('invalid_settings_policy');
    const layer: VigilLayer = { scope, values: {}, ...(typeof raw.key === 'string' && { key: raw.key }) };
    if ('bounds' in raw && !exact(raw.bounds, VIGIL_FIELDS)) throw new TypeError('invalid_settings_bounds');
    for (const field of VIGIL_FIELDS) {
        const [min, max] = VIGIL_LIMITS[field];
        if (isPlainObject(raw.bounds) && field in raw.bounds) {
            const range = raw.bounds[field];
            if (!exact(range, ['min', 'max']) || !integer(range.min, vigilDimension(field) ? 0 : min, max)
                || !integer(range.max, Math.max(min, range.min), max)) throw new TypeError('invalid_settings_range');
            layer.bounds ??= {};
            layer.bounds[field] = { min: range.min, max: range.max };
        }
        if (field in raw.values) {
            const value = raw.values[field];
            if (!valid(field, value, min, max, 0)) throw new TypeError(`invalid_setting:${field}`);
            layer.values[field] = value;
        }
    }
    if ('protection' in raw) {
        const p = raw.protection;
        if (!exact(p, ['enter', 'release', 'sampleSec', 'stableSec']) || !integer(p.enter, 1, 100)
            || !integer(p.release, 0, p.enter - 1) || !integer(p.sampleSec, 1, 300)
            || !integer(p.stableSec, p.sampleSec, 3600)) throw new TypeError('invalid_protection');
        layer.protection = { enter: p.enter, release: p.release, sampleSec: p.sampleSec, stableSec: p.stableSec };
    }
    return layer;
}

export function vigilScopeMatches(layer: VigilLayer, target: { machineId: string; roomId: string }) {
    if (layer.scope === 'platform' || layer.scope === 'event') return true;
    return layer.key === (layer.scope === 'room' || layer.scope === 'eventRoom' ? target.roomId : target.machineId);
}

export interface VigilProjection {
    requested: VigilValues;
    source: Partial<Record<VigilField, string>>;
    denied: string[];
}

/** Offline preview. Device limits and live stream state are checked again by Vigil. */
export function resolveVigilLayers(
    layers: readonly VigilLayer[], target: { machineId: string; roomId: string }, legacyMs: number, record: boolean,
): VigilProjection {
    const requested: Record<VigilField, number> = { ...VIGIL_STANDARD };
    if (!record) {
        requested['camera.height'] = 1080;
        requested['camera.maxKbps'] = 2000;
    }
    const source: VigilProjection['source'] = {};
    const denied: string[] = [];
    const policy = layers.find((layer) => layer.scope === 'platform');
    for (const field of VIGIL_FIELDS) source[field] = 'package';
    for (const scope of VIGIL_SCOPES) {
        if (scope === 'event' && legacyMs !== 60000) {
            requested.screenshotSec = Math.floor(legacyMs / 1000);
            source.screenshotSec = 'legacyEvent';
        }
        const layer = layers.find((l) => l.scope === scope && vigilScopeMatches(l, target));
        if (!layer) continue;
        for (const field of VIGIL_FIELDS) {
            const value = layer.values[field];
            if (value !== undefined) {
                requested[field] = value;
                source[field] = scope;
            }
        }
    }
    if (source.screenshotSec === 'legacyEvent' && legacyMs % 1000) denied.push(`screenshotSec:legacy_milliseconds:${legacyMs}`);
    for (const key of VIGIL_FIELDS) {
        const [min, max] = VIGIL_LIMITS[key];
        const range = policy?.bounds?.[key];
        const lo = Math.max(min, range?.min ?? 0);
        const hi = Math.min(record && key === 'camera.maxKbps' ? 1000 : max, range?.max ?? max);
        if (lo > hi) denied.push(`${key}:empty_range`);
        else if (!valid(key, requested[key], lo, hi, range?.min ?? 0)) denied.push(`${key}:out_of_range:${lo}:${hi}`);
        else if (policy?.protection) {
            const protectedValue = key === 'screenshotSec' ? Math.min(600, 2 * requested[key])
                : key === 'uploadKiBps' ? Math.max(64, Math.floor(requested[key] / 2)) : requested[key];
            if (protectedValue !== requested[key] && (protectedValue < lo || protectedValue > hi)) {
                denied.push(`${key}:protection_out_of_range`);
            }
        }
    }
    for (const kind of ['screen', 'camera'] as const) {
        if (!requested[`${kind}.width`] && !requested[`${kind}.height`]) denied.push(`${kind}:invalid_size`);
    }
    return { requested, source, denied };
}

export interface VigilSeatView {
    machineId: string;
    roomId: string;
    label: string;
    occupied: boolean;
}
export interface VigilRuntimeView {
    version: string;
    rights: { prepare: boolean; adjust: boolean; infrastructure: boolean; system: boolean };
    policy: { revision: number; required: VigilCheck[] };
    seats: VigilSeatView[];
    layers: VigilLayer[];
    record: boolean;
    live: boolean;
    legacyMs: number;
    preflightId?: string;
    settingsId?: string;
}
export interface VigilSeatResult {
    machineId: string;
    state: string;
    reason?: string;
    items: Partial<Record<VigilCheck, { state: string; reason?: string; validUntil?: string }>>;
}
export interface VigilMachineResult extends VigilProjection {
    machineId: string;
    state: string;
    reason?: string;
    batch: number;
    restart: string[];
    actual: VigilValues;
    recovery?: Record<string, string>;
    bounds?: Partial<Record<VigilField, [number, number]>>;
    lastVerified?: string[];
    actualRevision?: number;
    desiredRevision?: number;
    protected?: string[];
    stages?: Record<string, string>;
    samples?: Record<string, { bytes: number; elapsedMs: number; usage: number }>;
}
export interface VigilOperation {
    operationId: string;
    state: string;
    revision: number;
    expiresAt?: string;
    previewUntil?: string;
    reason?: string;
    batch?: number;
    seats: VigilSeatResult[];
    machines: VigilMachineResult[];
    layer?: VigilLayer;
    deferred?: number;
    limited?: boolean;
    sourceOperationId?: string;
}

export function buildContestMediaSyncPayload(tdoc: {
    liveEnabled?: boolean; recordEnabled?: boolean; cameraEnabled?: boolean; screenshotJitterMs?: number;
    vigilProcessWhitelist?: string[]; reviewProcessStarts?: boolean;
}, globalList: unknown) {
    const names = (raw: unknown) => (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,;]+/))
        .map((item) => String(item).trim()).filter(Boolean);
    const processWhitelist = [...new Set([...names(globalList), ...names(tdoc.vigilProcessWhitelist)])];
    return {
        pauseOnDisconnect: false,
        liveEnabled: tdoc.liveEnabled !== false,
        recordEnabled: !!tdoc.recordEnabled,
        cameraEnabled: tdoc.cameraEnabled !== false,
        screenshotJitterMs: tdoc.screenshotJitterMs ?? 30000,
        reviewProcessStarts: tdoc.reviewProcessStarts === true,
        processWhitelist,
    };
}
