// 声明式效果登记表与零分配 UniformSlab：效果是纯数据，宿主不再为每个 visualizer 造渲染器类。
import { assertNoPollution, backendRank, fail, isPlainObject, isRenderBackendId, type CapsDescriptor, type RenderBackendId } from './caps.ts';
export type UniformType = 'f32' | 'vec2' | 'vec3' | 'vec4';
export interface UniformParamSpec {
    readonly name: string;
    readonly type: UniformType;
    readonly default: number | readonly number[];
    readonly min?: number;
    readonly max?: number;
}
export interface RequiredCaps {
    readonly supportsCompute?: boolean;
    readonly supportsInstancing?: boolean;
    readonly minMaxTextureSize?: number;
    readonly minMaxDpr?: number;
}
export interface EffectDescriptor {
    readonly id: string;
    readonly version: number;
    readonly requiredBackend: RenderBackendId;
    readonly requiredCaps?: RequiredCaps;
    readonly wgslSource: string;
    readonly glslVertSource: string;
    readonly glslFragSource: string;
    readonly uniforms: readonly UniformParamSpec[];
    readonly renderCanvas2d?: (ctx: unknown, slab: Float32Array, width: number, height: number, timeSec: number) => void;
}
export interface CompiledUniformParam {
    readonly name: string;
    readonly type: UniformType;
    readonly offset: number;
    readonly components: number;
    readonly min: number;
    readonly max: number;
}
const COMPONENTS: Record<UniformType, number> = { f32: 1, vec2: 2, vec3: 3, vec4: 4 };
const ALIGN_FLOATS: Record<UniformType, number> = { f32: 1, vec2: 2, vec3: 4, vec4: 4 };
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POLLUTION_KEYS = ['__proto__', 'prototype', 'constructor'];
function bounds(spec: UniformParamSpec, index: number): { min: number; max: number } {
    const min = spec.min ?? Number.NEGATIVE_INFINITY;
    const max = spec.max ?? Number.POSITIVE_INFINITY;
    if (Number.isNaN(min) || Number.isNaN(max)) fail('uniform.bounds', `uniforms[${index}]`, { min, max }, 'min/max 必须是数字', 'min: 0, max: 1');
    if (min > max) fail('uniform.bounds', `uniforms[${index}]`, { min, max }, 'min 不能大于 max', '把 min 调到小于等于 max');
    return { min, max };
}
function scalarOf(value: unknown, field: string): number {
    if (typeof value !== 'number') fail('uniform.type', field, value, '必须是数字', `${field.split('.').pop()}: 0.5`);
    if (!Number.isFinite(value)) fail('uniform.nonFinite', field, value, '必须是有限数字（NaN / Infinity 拒绝）', '对 NaN 先兜底成默认值再写入');
    return value;
}
class UniformSlabImpl {
    readonly params: readonly CompiledUniformParam[];
    readonly floatLength: number;
    readonly byteLength: number;
    private readonly data: Float32Array;
    private readonly defaults: Float32Array;
    private readonly viewCache: Float32Array;
    private readonly byName = new Map<string, CompiledUniformParam>();
    constructor(specs: readonly UniformParamSpec[]) {
        const params: CompiledUniformParam[] = [];
        const names = new Set<string>();
        let cursor = 0;
        specs.forEach((spec, index) => {
            if (!isPlainObject(spec)) fail('uniform.spec', `uniforms[${index}]`, spec, '必须是普通对象', 'uniforms: [{ name: "rms", type: "f32", default: 0 }]');
            if (typeof spec.name !== 'string' || !NAME_RE.test(spec.name)) fail('uniform.name', `uniforms[${index}].name`, spec.name, '必须是合法标识符', 'name: "visualGain"');
            if (names.has(spec.name)) fail('uniform.duplicate', `uniforms[${index}].name`, spec.name, '参数名必须唯一', '删掉重复的同名参数');
            if (!(spec.type in COMPONENTS)) fail('uniform.type', `uniforms[${index}].type`, spec.type, '必须是 f32 / vec2 / vec3 / vec4', 'type: "f32"');
            names.add(spec.name);
            const components = COMPONENTS[spec.type];
            const offset = Math.ceil(cursor / ALIGN_FLOATS[spec.type]) * ALIGN_FLOATS[spec.type];
            const { min, max } = bounds(spec, index);
            const defaults = components === 1 ? [spec.default as number] : (spec.default as readonly number[]);
            if (!Array.isArray(defaults) || defaults.length !== components) {
                fail('uniform.default', `uniforms[${index}].default`, spec.default, `${spec.type} 默认值必须是长度 ${components} 的数组`, `default: [${Array.from({ length: components }, () => 0).join(', ')}]`);
            }
            for (const item of defaults) {
                const value = scalarOf(item, `uniforms[${index}].default`);
                if (value < min || value > max) fail('uniform.default', `uniforms[${index}].default`, value, `每个分量必须在 [${min}, ${max}] 内`, '调整 min/max 或默认值');
            }
            params.push(Object.freeze({ name: spec.name, type: spec.type, offset, components, min, max }));
            cursor = offset + components;
        });
        this.floatLength = Math.ceil(cursor / 4) * 4;
        this.byteLength = this.floatLength * 4;
        this.params = Object.freeze(params);
        this.data = new Float32Array(this.floatLength);
        this.defaults = new Float32Array(this.floatLength);
        this.viewCache = this.data.subarray(0, this.floatLength);
        for (const param of this.params) this.byName.set(param.name, param);
        specs.forEach((spec) => {
            const param = this.byName.get(spec.name);
            if (!param) return;
            const values = param.components === 1 ? [spec.default as number] : (spec.default as readonly number[]);
            for (let i = 0; i < param.components; i += 1) this.data[param.offset + i] = values[i];
        });
        this.defaults.set(this.data);
    }
    set(name: string, value: number | readonly number[]): void {
        const param = this.byName.get(name);
        if (!param) fail('uniform.unknown', `uniform.${name}`, name, '已登记的参数名', `可用参数: ${this.params.map((p) => p.name).join(', ')}`);
        if (param.components === 1) {
            this.data[param.offset] = Math.min(Math.max(scalarOf(value, `uniform.${name}`), param.min), param.max);
            return;
        }
        if (!Array.isArray(value) || value.length !== param.components) {
            fail('uniform.type', `uniform.${name}`, value, `${param.type} 需要长度 ${param.components} 的数组`, `${name}: [${Array.from({ length: param.components }, () => 0).join(', ')}]`);
        }
        for (let i = 0; i < param.components; i += 1) {
            this.data[param.offset + i] = Math.min(Math.max(scalarOf(value[i], `uniform.${name}[${i}]`), param.min), param.max);
        }
    }
    applyBatch(record: Readonly<Record<string, number | readonly number[]>>): void {
        if (!isPlainObject(record)) fail('uniform.batch', 'batch', record, '必须是普通对象', 'applyBatch({ rms: 0.4, visualGain: 1.2 })');
        for (const key of Object.keys(record)) {
            if (POLLUTION_KEYS.includes(key)) fail('uniform.batch', `batch.${key}`, key, '批量更新不允许原型污染键', '删掉 __proto__ / constructor 键');
            this.set(key, record[key]);
        }
    }
    resetDefaults(): void {
        this.data.set(this.defaults);
    }
    view(): Float32Array {
        return this.viewCache;
    }
}
export type UniformSlab = UniformSlabImpl;
/** 按 std140 的 16 字节对齐静态编译 uniform 布局，并预分配单块 Float32Array。 */
export function compileUniformLayout(specs: readonly UniformParamSpec[]): UniformSlab {
    if (!Array.isArray(specs) || specs.length === 0) fail('uniform.empty', 'uniforms', specs, '至少一个 uniform 参数', 'uniforms: [{ name: "rms", type: "f32", default: 0 }]');
    assertNoPollution(specs, 'uniforms', 'uniform.prototypePollution', '删除参数表里的原型污染键');
    return new UniformSlabImpl(specs);
}
export interface EffectRegistry {
    register(desc: EffectDescriptor): void;
    has(id: string): boolean;
    get(id: string): EffectDescriptor;
    resolve(id: string, caps: CapsDescriptor): EffectDescriptor;
    list(): readonly string[];
}
const EFFECT_KEYS = ['id', 'version', 'requiredBackend', 'requiredCaps', 'wgslSource', 'glslVertSource', 'glslFragSource', 'uniforms', 'renderCanvas2d'];
const SOURCE_REQUIREMENTS: Record<RenderBackendId, (desc: EffectDescriptor) => boolean> = {
    webgpu: (desc) => typeof desc.wgslSource === 'string' && desc.wgslSource.length > 0,
    webgl2: (desc) => typeof desc.glslVertSource === 'string' && desc.glslVertSource.length > 0 && typeof desc.glslFragSource === 'string' && desc.glslFragSource.length > 0,
    canvas2d: (desc) => typeof desc.renderCanvas2d === 'function',
};
function validateEffect(desc: EffectDescriptor): EffectDescriptor {
    if (!isPlainObject(desc)) fail('effect.notObject', 'effect', desc, '必须是普通对象', 'register({ id: "machi", version: 1, ... })');
    assertNoPollution(desc, 'effect', 'registry.prototypePollution', '用 JSON 普通对象字面量重写描述符');
    for (const key of Object.keys(desc)) {
        if (!EFFECT_KEYS.includes(key)) fail('effect.unknownField', `effect.${key}`, key, `只允许 ${EFFECT_KEYS.join(', ')}`, '删掉多余字段');
    }
    if (typeof desc.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(desc.id)) fail('effect.id', 'effect.id', desc.id, '小写字母开头的 kebab-case id', 'id: "machi"');
    if (!Number.isInteger(desc.version) || desc.version < 1) fail('effect.version', 'effect.version', desc.version, '>= 1 的整数', 'version: 1');
    if (!isRenderBackendId(desc.requiredBackend)) fail('effect.backend', 'effect.requiredBackend', desc.requiredBackend, 'webgpu / webgl2 / canvas2d', 'requiredBackend: "canvas2d"');
    if (desc.requiredCaps !== undefined && !isPlainObject(desc.requiredCaps)) fail('effect.requiredCaps', 'effect.requiredCaps', desc.requiredCaps, '必须是普通对象', 'requiredCaps: { supportsCompute: true }');
    if (!SOURCE_REQUIREMENTS[desc.requiredBackend](desc)) fail('effect.source', `effect.${desc.requiredBackend}`, desc.requiredBackend, `requiredBackend 为 ${desc.requiredBackend} 时必须提供对应后端源码`, '补齐对应后端源码或提高 requiredBackend');
    compileUniformLayout(desc.uniforms);
    const uniforms = Object.freeze(desc.uniforms.map((spec) => Object.freeze({ ...spec, default: typeof spec.default === 'number' ? spec.default : Object.freeze(spec.default.slice()) })));
    return Object.freeze({ ...desc, uniforms });
}
export function createEffectRegistry(): EffectRegistry {
    const effects = new Map<string, EffectDescriptor>();
    const get = (id: string): EffectDescriptor => {
        const desc = effects.get(id);
        if (!desc) fail('effect.unknown', 'effect.id', id, '已登记的效果 id', `可用效果: ${[...effects.keys()].join(', ') || '（空）'}`);
        return desc;
    };
    return {
        register(desc) {
            const frozen = validateEffect(desc);
            if (effects.has(frozen.id)) fail('effect.duplicate', 'effect.id', frozen.id, '同一个效果只登记一次', `换一个 id，或先移除旧版本（当前 ${effects.get(frozen.id)?.version}）`);
            effects.set(frozen.id, frozen);
        },
        has(id) {
            return effects.has(id);
        },
        get,
        resolve(id, caps) {
            const desc = get(id);
            if (backendRank(caps.selectedBackend) < backendRank(desc.requiredBackend)) {
                fail('effect.incompatible', 'effect.requiredBackend', { effect: id, required: desc.requiredBackend, selected: caps.selectedBackend }, `需要 ${desc.requiredBackend} 或更高能力后端`, `降级使用 requiredBackend 不高于 "${caps.selectedBackend}" 的效果`);
            }
            if (!SOURCE_REQUIREMENTS[caps.selectedBackend](desc)) {
                fail('effect.source', `effect.${caps.selectedBackend}`, caps.selectedBackend, `${caps.selectedBackend} 后端需要该效果提供对应源码`, '补齐该后端源码，或让宿主降级到该效果支持的 canvas2d');
            }
            const need = desc.requiredCaps;
            if (need?.supportsCompute === true && !caps.supportsCompute) fail('effect.incompatible', 'effect.requiredCaps.supportsCompute', caps, '后端支持 compute', '关掉 compute 依赖或换支持 WebGPU 的环境');
            if (need?.supportsInstancing === true && !caps.supportsInstancing) fail('effect.incompatible', 'effect.requiredCaps.supportsInstancing', caps, '后端支持 instancing', '改用非实例化绘制');
            if (need?.minMaxTextureSize !== undefined && caps.maxTextureSize < need.minMaxTextureSize) fail('effect.incompatible', 'effect.requiredCaps.minMaxTextureSize', caps.maxTextureSize, `>= ${need.minMaxTextureSize}`, '降低效果纹理上限');
            if (need?.minMaxDpr !== undefined && caps.maxDpr < need.minMaxDpr) fail('effect.incompatible', 'effect.requiredCaps.minMaxDpr', caps.maxDpr, `>= ${need.minMaxDpr}`, '降低 DPR 要求');
            return desc;
        },
        list() {
            return Object.freeze([...effects.keys()]);
        },
    };
}
