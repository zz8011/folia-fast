// caps/1.0 能力描述符：渲染宿主的环境契约，探测、校验与冻结都收口在这里。
export const CAPS_FORMAT = 'caps/1.0' as const;
export const RENDER_BACKENDS = ['webgpu', 'webgl2', 'canvas2d'] as const;
export type RenderBackendId = (typeof RENDER_BACKENDS)[number];
export interface CapsDescriptor {
    readonly format: typeof CAPS_FORMAT;
    readonly selectedBackend: RenderBackendId;
    readonly maxTextureSize: number;
    readonly supportsCompute: boolean;
    readonly supportsInstancing: boolean;
    readonly maxDpr: number;
    readonly fallbackReason: string | null;
}
export interface RenderHostErrorInit {
    code: string;
    field?: string;
    received?: unknown;
    expected: string;
    fixExample: string;
    message?: string;
}
export class RenderHostError extends Error {
    readonly code: string;
    readonly field: string;
    readonly received: unknown;
    readonly expected: string;
    readonly fixExample: string;
    constructor(init: RenderHostErrorInit) {
        const where = init.field ? ` (${init.field})` : '';
        super(init.message ?? `${init.code}${where}: ${init.expected}; fix: ${init.fixExample}`);
        this.name = 'RenderHostError';
        this.code = init.code;
        this.field = init.field ?? '';
        this.received = init.received;
        this.expected = init.expected;
        this.fixExample = init.fixExample;
    }
}
const CAPS_KEYS = ['format', 'selectedBackend', 'maxTextureSize', 'supportsCompute', 'supportsInstancing', 'maxDpr', 'fallbackReason'];
const POLLUTION_KEYS = ['__proto__', 'prototype', 'constructor'];
export function fail(code: string, field: string, received: unknown, expected: string, fixExample: string): never {
    throw new RenderHostError({ code, field, received, expected, fixExample });
}
export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
/** 递归拒绝 __proto__ / prototype / constructor 自键，避免公告对象污染原型。 */
export function assertNoPollution(value: unknown, field: string, code = 'entity.prototypePollution', fix = '删除 __proto__ / prototype / constructor 键后用普通对象重建'): void {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        value.forEach((item, index) => assertNoPollution(item, `${field}[${index}]`, code, fix));
        return;
    }
    for (const key of Object.keys(value)) {
        if (POLLUTION_KEYS.includes(key)) fail(code, `${field}.${key}`, key, '不允许原型污染键', fix);
        assertNoPollution((value as Record<string, unknown>)[key], `${field}.${key}`, code, fix);
    }
}
export function backendRank(backend: RenderBackendId): number {
    return RENDER_BACKENDS.length - RENDER_BACKENDS.indexOf(backend);
}
export function isRenderBackendId(value: unknown): value is RenderBackendId {
    return typeof value === 'string' && (RENDER_BACKENDS as readonly string[]).includes(value);
}
function required(condition: boolean, code: string, field: string, received: unknown, expected: string, fixExample: string): void {
    if (!condition) fail(code, field, received, expected, fixExample);
}
/** Fail-Closed 校验并冻结一个 caps/1.0 描述符。 */
export function validateCapsDescriptor(desc: CapsDescriptor): Readonly<CapsDescriptor> {
    required(isPlainObject(desc), 'caps.notObject', 'descriptor', desc, '必须是普通对象', 'validateCapsDescriptor({ format: "caps/1.0", selectedBackend: "canvas2d", ... })');
    assertNoPollution(desc, 'descriptor', 'caps.prototypePollution', '删除 __proto__ / prototype / constructor 字段后用普通对象重建描述符');
    for (const key of Object.keys(desc)) required(CAPS_KEYS.includes(key), 'caps.unknownField', `descriptor.${key}`, key, `只允许 ${CAPS_KEYS.join(', ')}`, '删掉多余字段，或把它加进 CapsDescriptor 契约');
    const d = desc;
    required((d.format as string) === CAPS_FORMAT, 'caps.format', 'descriptor.format', d.format, `必须是 "${CAPS_FORMAT}"`, 'format: "caps/1.0"');
    required(isRenderBackendId(d.selectedBackend), 'caps.backend', 'descriptor.selectedBackend', d.selectedBackend, `必须是 ${RENDER_BACKENDS.join(' / ')} 之一`, 'selectedBackend: "webgl2"');
    required(typeof d.maxTextureSize === 'number' && Number.isInteger(d.maxTextureSize) && d.maxTextureSize >= 16 && d.maxTextureSize <= 32768, 'caps.maxTextureSize', 'descriptor.maxTextureSize', d.maxTextureSize, '必须是 [16, 32768] 内的整数', 'maxTextureSize: 8192');
    required(typeof d.supportsCompute === 'boolean', 'caps.supportsCompute', 'descriptor.supportsCompute', d.supportsCompute, '必须是 boolean', 'supportsCompute: true');
    required(typeof d.supportsInstancing === 'boolean', 'caps.supportsInstancing', 'descriptor.supportsInstancing', d.supportsInstancing, '必须是 boolean', 'supportsInstancing: true');
    required(typeof d.maxDpr === 'number' && Number.isFinite(d.maxDpr) && d.maxDpr > 0 && d.maxDpr <= 16, 'caps.maxDpr', 'descriptor.maxDpr', d.maxDpr, '必须是 (0, 16] 内的有限数', 'maxDpr: 2');
    required(d.fallbackReason === null || typeof d.fallbackReason === 'string', 'caps.fallbackReason', 'descriptor.fallbackReason', d.fallbackReason, '必须是 string 或 null', 'fallbackReason: "webgpu-unavailable"');
    return Object.freeze({
        format: CAPS_FORMAT,
        selectedBackend: d.selectedBackend,
        maxTextureSize: d.maxTextureSize,
        supportsCompute: d.supportsCompute,
        supportsInstancing: d.supportsInstancing,
        maxDpr: d.maxDpr,
        fallbackReason: d.fallbackReason,
    });
}
export interface ProbeCanvasLike {
    getContext(kind: string, options?: unknown): unknown;
}
export interface RenderProbeEnv {
    readonly gpu?: unknown;
    readonly createCanvas?: () => ProbeCanvasLike | null | undefined;
    readonly devicePixelRatio?: number;
}
function resolveDpr(env: RenderProbeEnv | undefined): number {
    const dpr = env?.devicePixelRatio;
    if (typeof dpr !== 'number' || !Number.isFinite(dpr)) return 1;
    return Math.min(Math.max(dpr, 1), 4);
}
function glMaxTexture(gl: unknown): number {
    const ctx = gl as { getParameter?: (p: number) => unknown };
    try {
        const value = ctx.getParameter?.(0x0d33);
        if (typeof value === 'number' && Number.isInteger(value) && value >= 16 && value <= 32768) return value;
    } catch {
        // 探测上下文拒绝取值时按保守默认走。
    }
    return 8192;
}
/** 探测结束后主动释放临时 WebGL2 上下文，避免占用浏览器有限的上下文槽位。 */
function releaseGl(gl: unknown): void {
    try {
        const ext = (gl as { getExtension?: (name: string) => { loseContext?: () => void } | null }).getExtension?.('WEBGL_lose_context');
        ext?.loseContext?.();
    } catch {
        // 上下文已经失效时无需再释放。
    }
}
/** 确定性环境探测：webgpu -> webgl2 -> canvas2d，结果冻结。 */
export function probeRenderCaps(env?: RenderProbeEnv): Readonly<CapsDescriptor> {
    required(env === undefined || isPlainObject(env), 'caps.probeEnv', 'env', env, '必须是普通对象', 'probeRenderCaps({ gpu: navigator.gpu, createCanvas: () => document.createElement("canvas") })');
    if (env) assertNoPollution(env, 'env', 'caps.prototypePollution', '删除 env 上的原型污染键');
    const dpr = resolveDpr(env);
    if (env?.gpu) {
        return validateCapsDescriptor({ format: CAPS_FORMAT, selectedBackend: 'webgpu', maxTextureSize: 16384, supportsCompute: true, supportsInstancing: true, maxDpr: dpr, fallbackReason: null });
    }
    const createCanvas = env?.createCanvas ?? (() => (typeof document === 'undefined' ? null : document.createElement('canvas')));
    let canvas: ProbeCanvasLike | null | undefined = null;
    try {
        canvas = createCanvas();
    } catch {
        canvas = null;
    }
    const get = (kind: string): unknown => {
        try {
            return canvas?.getContext(kind) ?? null;
        } catch {
            return null;
        }
    };
    const gl = get('webgl2');
    if (gl) {
        const maxTextureSize = glMaxTexture(gl);
        if (env?.createCanvas === undefined) releaseGl(gl);
        return validateCapsDescriptor({ format: CAPS_FORMAT, selectedBackend: 'webgl2', maxTextureSize, supportsCompute: false, supportsInstancing: true, maxDpr: dpr, fallbackReason: 'webgpu-unavailable' });
    }
    const drawn = get('2d');
    return validateCapsDescriptor({ format: CAPS_FORMAT, selectedBackend: 'canvas2d', maxTextureSize: 4096, supportsCompute: false, supportsInstancing: false, maxDpr: dpr, fallbackReason: drawn ? 'gpu-unavailable' : 'canvas2d-unavailable' });
}
