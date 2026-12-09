// 统一渲染宿主：caps 协商后只留一个后端、一个 FrameClock，并负责上下文丢失后的自愈与资源账本。
import { fail, probeRenderCaps, type CapsDescriptor, type RenderBackendId, type RenderProbeEnv } from './caps.ts';
import { compileUniformLayout, type EffectDescriptor, type EffectRegistry, type UniformSlab } from './registry.ts';
import { createFrameClock, type FrameClockOptions, type FrameTelemetry } from './frameLoop.ts';
export interface RenderCanvasLike {
    width: number;
    height: number;
    getContext(kind: string, options?: unknown): unknown;
    addEventListener?(type: string, listener: (event: unknown) => void): void;
    removeEventListener?(type: string, listener: (event: unknown) => void): void;
}
export interface ResourceStats {
    readonly created: number;
    readonly released: number;
    readonly live: number;
    readonly listenersAdded: number;
    readonly listenersRemoved: number;
}
export interface RenderBackend {
    readonly backendId: RenderBackendId;
    init(canvas: RenderCanvasLike, effect: EffectDescriptor, slab: UniformSlab): void;
    resize(width: number, height: number, dpr: number): void;
    render(slab: UniformSlab, timeSec: number, dtSec: number): void;
    handleContextLost(): void;
    handleContextRestored(): void;
    dispose(): void;
    getResourceStats(): ResourceStats;
}
export interface GpuBufferLike { destroy(): void; readonly size?: number; }
export interface GpuRenderPassLike { setPipeline?(pipeline: object): void; setBindGroup?(index: number, group: object): void; draw?(vertexCount: number): void; end?(): void; }
export interface GpuCommandEncoderLike { beginRenderPass?(desc: unknown): GpuRenderPassLike | null; finish?(): object; }
export interface GpuCanvasContextLike { configure?(desc: { device: GpuDeviceLike; format: string }): void; getCurrentTexture?(): { createView(): object } | null; }
export interface GpuDeviceLike {
    createShaderModule?(desc: { code: string }): object | null;
    createBindGroupLayout?(desc: unknown): object | null;
    createPipelineLayout?(desc: unknown): object | null;
    createBindGroup?(desc: unknown): object | null;
    createBuffer?(desc: { size: number; usage: number }): GpuBufferLike | null;
    createRenderPipeline?(desc: unknown): object | null;
    createCommandEncoder?(): GpuCommandEncoderLike;
    queue?: { writeBuffer?(target: GpuBufferLike, offset: number, data: Float32Array): void; submit?(commands: readonly object[]): void };
    destroy?(): void;
    lost?: Promise<unknown>;
}
function createCounters() {
    const live = new Set<object>();
    let created = 0, released = 0, listenersAdded = 0, listenersRemoved = 0;
    return {
        track<T>(object: T | null | undefined): T | null {
            if (object && typeof object === 'object') { live.add(object); created += 1; }
            return object ?? null;
        },
        release(object: object | null | undefined, destroy?: (target: object) => void): void {
            if (!object || !live.delete(object)) return;
            try { destroy?.(object); } catch { /* 上下文已丢失时 delete 可能抛错，账本仍记成已释放。 */ }
            released += 1;
        },
        pending: (): object[] => [...live],
        listenerAdded: (): void => { listenersAdded += 1; },
        listenerRemoved: (): void => { listenersRemoved += 1; },
        stats: (): ResourceStats => ({ created, released, live: created - released, listenersAdded, listenersRemoved }),
    };
}
const disposedError: () => never = () => fail('backend.disposed', 'backend', 'disposed', 'dispose() 之后不能再使用后端', '新建一个后端或宿主');
const resizeError: () => never = () => fail('backend.notInitialized', 'backend', 'backendId', '必须先 init', 'host.mountEffect("machi")');
export interface WebGl2BackendOptions { readonly createContext?: (canvas: RenderCanvasLike) => unknown; }
export function createWebGl2Backend(options: WebGl2BackendOptions = {}): RenderBackend {
    const counters = createCounters();
    const handles: { program: WebGLProgram | null; ubo: WebGLBuffer | null; vao: WebGLVertexArrayObject | null } = { program: null, ubo: null, vao: null };
    const listeners: Array<[string, (event: unknown) => void]> = [];
    let gl: WebGL2RenderingContext | null = null, canvas: RenderCanvasLike | null = null, effect: EffectDescriptor | null = null;
    let slabBytes = 16, lost = false, disposed = false;
    const acquireContext = (): WebGL2RenderingContext | null => {
        if (!canvas) return null;
        return (options.createContext ? options.createContext(canvas) : canvas.getContext('webgl2')) as WebGL2RenderingContext | null;
    };
    const releaseAll = (): void => {
        counters.release(handles.program, (target) => gl?.deleteProgram(target));
        counters.release(handles.ubo, (target) => gl?.deleteBuffer(target));
        counters.release(handles.vao, (target) => gl?.deleteVertexArray(target));
        handles.program = handles.ubo = handles.vao = null;
        for (const object of counters.pending()) counters.release(object, (target) => gl?.deleteShader(target));
    };
    const listen = (): void => {
        const onLost = (event: unknown): void => {
            const prevent = (event as { preventDefault?: () => void } | null)?.preventDefault;
            if (typeof prevent === 'function') prevent.call(event);
            backend.handleContextLost();
        };
        for (const [type, handler] of [['webglcontextlost', onLost], ['webglcontextrestored', () => backend.handleContextRestored()]] as const) {
            canvas?.addEventListener?.(type, handler);
            listeners.push([type, handler]);
            counters.listenerAdded();
        }
    };
    const unlisten = (): void => {
        for (const [type, handler] of listeners.splice(0)) {
            canvas?.removeEventListener?.(type, handler);
            counters.listenerRemoved();
        }
    };
    const build = (): void => {
        if (!gl || !effect) return;
        const vs = counters.track(gl.createShader(gl.VERTEX_SHADER));
        const fs = counters.track(gl.createShader(gl.FRAGMENT_SHADER));
        if (!vs || !fs) return;
        gl.shaderSource(vs, effect.glslVertSource);
        gl.compileShader(vs);
        if (gl.getShaderParameter(vs, gl.COMPILE_STATUS) === false) fail('backend.shader', 'glslVertSource', effect.id, '顶点着色器必须编译通过', '修好 GLSL 300 es 顶点源码');
        gl.shaderSource(fs, effect.glslFragSource);
        gl.compileShader(fs);
        if (gl.getShaderParameter(fs, gl.COMPILE_STATUS) === false) fail('backend.shader', 'glslFragSource', effect.id, '片元着色器必须编译通过', '修好 GLSL 300 es 片元源码');
        const program = handles.program = counters.track(gl.createProgram());
        if (!program) return;
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (gl.getProgramParameter(program, gl.LINK_STATUS) === false) fail('backend.link', 'program', effect.id, '着色器程序必须链接成功', '检查 varying / uniform 声明');
        const blockCount: unknown = gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS);
        if (typeof blockCount === 'number' && blockCount > 0) gl.uniformBlockBinding(program, 0, 0);
        else { const blockIndex: unknown = gl.getUniformBlockIndex(program, 'MachiUniforms'); if (typeof blockIndex === 'number' && blockIndex !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, blockIndex, 0); }
        counters.release(vs, (target) => gl?.deleteShader(target));
        counters.release(fs, (target) => gl?.deleteShader(target));
        const ubo = handles.ubo = counters.track(gl.createBuffer());
        if (!ubo) return;
        gl.bindBuffer(gl.UNIFORM_BUFFER, ubo);
        gl.bufferData(gl.UNIFORM_BUFFER, Math.max(slabBytes, 16), gl.DYNAMIC_DRAW);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ubo);
        const vao = handles.vao = counters.track(gl.createVertexArray());
        if (!vao) return;
        gl.bindVertexArray(vao);
    };
    const backend: RenderBackend = {
        backendId: 'webgl2',
        init(nextCanvas, nextEffect, nextSlab) {
            if (disposed) disposedError();
            canvas = nextCanvas; effect = nextEffect; slabBytes = nextSlab.byteLength;
            gl = acquireContext();
            if (!gl) fail('backend.webgl2Unavailable', 'canvas', nextCanvas, 'canvas 必须能提供 webgl2 上下文', '换一个 canvas，或在 env.createContext 注入测试上下文');
            lost = false; listen(); build();
        },
        resize(width, height, dpr) {
            if (disposed) disposedError();
            if (!canvas || !gl) resizeError();
            canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
            gl.viewport(0, 0, canvas.width, canvas.height);
        },
        render(slab) {
            if (disposed) disposedError();
            if (lost || !gl || !handles.ubo || !handles.program) return;
            gl.useProgram(handles.program);
            gl.bindBuffer(gl.UNIFORM_BUFFER, handles.ubo);
            gl.bufferSubData(gl.UNIFORM_BUFFER, 0, slab.view());
            gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, handles.ubo);
            gl.bindVertexArray(handles.vao);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        },
        handleContextLost() { if (!disposed && !lost) { lost = true; releaseAll(); } },
        handleContextRestored() {
            if (disposed || !lost) return;
            lost = false;
            gl = acquireContext() ?? gl;
            build();
        },
        dispose() {
            if (disposed) return;
            disposed = true; unlisten(); releaseAll();
            gl = null; canvas = null; effect = null;
        },
        getResourceStats: () => counters.stats(),
    };
    return backend;
}
export interface WebGpuBackendOptions { readonly device?: GpuDeviceLike | null; readonly requestDevice?: () => GpuDeviceLike | null | undefined; }
const WEBGPU_SWAPCHAIN_FORMAT = 'bgra8unorm';
export function createWebGpuBackend(options: WebGpuBackendOptions = {}): RenderBackend {
    const counters = createCounters();
    let device: GpuDeviceLike | null = options.device ?? null, canvas: RenderCanvasLike | null = null, effect: EffectDescriptor | null = null, context: GpuCanvasContextLike | null = null;
    let buffer: GpuBufferLike | null = null, bindGroup: object | null = null, bindGroupLayout: object | null = null;
    let pipelineLayout: object | null = null, shaderModule: object | null = null, pipeline: object | null = null;
    let unpinLoss: (() => void) | null = null, slabBytes = 16, lost = false, disposed = false;
    const releaseAll = (): void => {
        counters.release(buffer, (target) => (target as GpuBufferLike).destroy());
        for (const object of [bindGroup, bindGroupLayout, pipelineLayout, shaderModule, pipeline]) counters.release(object);
        buffer = bindGroup = bindGroupLayout = pipelineLayout = shaderModule = pipeline = null;
    };
    const build = (): void => {
        if (!device || !effect) return;
        shaderModule = counters.track(device.createShaderModule?.({ code: effect.wgslSource }) ?? null);
        if (!shaderModule) fail('backend.webgpuShader', 'wgslSource', effect.id, '必须能创建 WGSL 着色器模块', '检查 device.createShaderModule 与 WGSL 源码');
        bindGroupLayout = counters.track(device.createBindGroupLayout?.({ entries: [{ binding: 0, visibility: 0x2, buffer: { type: 'uniform' } }] }) ?? null);
        if (!bindGroupLayout) fail('backend.webgpuLayout', 'device', device, '必须能创建 uniform bind group layout', '检查 device.createBindGroupLayout');
        pipelineLayout = counters.track(device.createPipelineLayout?.({ bindGroupLayouts: [bindGroupLayout] }) ?? null);
        if (!pipelineLayout) fail('backend.webgpuLayout', 'device', device, '必须能创建管线布局', '检查 device.createPipelineLayout');
        buffer = counters.track(device.createBuffer?.({ size: Math.max(slabBytes, 16), usage: 0x40 | 0x08 }) ?? null);
        if (!buffer) fail('backend.webgpuBuffer', 'device', device, '必须能创建 uniform buffer', '检查 device.createBuffer');
        bindGroup = counters.track(device.createBindGroup?.({ layout: bindGroupLayout, entries: [{ binding: 0, resource: { buffer } }] }) ?? null);
        if (!bindGroup) fail('backend.webgpuBindGroup', 'device', device, '必须能创建 bind group', '检查 device.createBindGroup');
        pipeline = counters.track(device.createRenderPipeline?.({ layout: pipelineLayout, vertex: { module: shaderModule, entryPoint: 'vs_main' }, fragment: { module: shaderModule, entryPoint: 'fs_main', targets: [{ format: WEBGPU_SWAPCHAIN_FORMAT }] }, primitive: { topology: 'triangle-list' } }) ?? null);
        if (!pipeline) fail('backend.webgpuPipeline', 'device', device, '必须能创建渲染管线', '检查 device.createRenderPipeline 与 WGSL 入口');
    };
    const watchLoss = (): void => {
        const promise = device?.lost;
        if (!promise || typeof promise.then !== 'function') return;
        let alive = true;
        unpinLoss = () => { alive = false; counters.listenerRemoved(); }; counters.listenerAdded();
        promise.then(() => { if (alive) backend.handleContextLost(); }, () => undefined);
    };
    const backend: RenderBackend = {
        backendId: 'webgpu',
        init(nextCanvas, nextEffect, nextSlab) {
            if (disposed) disposedError();
            if (!device) fail('backend.webgpuUnavailable', 'device', device, '必须提供 GPUDevice', '在 env.webgpuDevice 注入设备，或降级到 WebGL2');
            canvas = nextCanvas; effect = nextEffect; slabBytes = nextSlab.byteLength;
            lost = false;
            context = canvas.getContext('webgpu') as GpuCanvasContextLike | null;
            if (!context) fail('backend.webgpuUnavailable', 'canvas', canvas, 'canvas 必须能提供 webgpu 上下文', '换一个 canvas，或降级到 WebGL2');
            context.configure?.({ device, format: WEBGPU_SWAPCHAIN_FORMAT });
            watchLoss(); build();
        },
        resize(width, height, dpr) {
            if (disposed) disposedError();
            if (!canvas) resizeError();
            canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
        },
        render(slab) {
            if (disposed) disposedError();
            if (lost || !device || !buffer || !pipeline || !bindGroup) return;
            device.queue?.writeBuffer?.(buffer, 0, slab.view());
            const encoder = device.createCommandEncoder?.();
            if (!encoder?.beginRenderPass || !encoder.finish) return;
            const view = context?.getCurrentTexture?.()?.createView() ?? null;
            if (view === null) return;
            const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }] });
            if (!pass) return;
            pass.setPipeline?.(pipeline);
            pass.setBindGroup?.(0, bindGroup);
            pass.draw?.(3);
            pass.end?.();
            const command = encoder.finish();
            device.queue?.submit?.([command]);
        },
        handleContextLost() { if (!disposed && !lost) { lost = true; releaseAll(); } },
        handleContextRestored() {
            if (disposed || !lost) return;
            const nextDevice = options.requestDevice?.();
            if (!nextDevice) fail('backend.webgpuLost', 'device', device, 'GPUDevice 已永久失活且无法重建', '提供 options.requestDevice 重新申请设备，或降级到 WebGL2');
            lost = false; unpinLoss?.(); device = nextDevice; context = (canvas?.getContext('webgpu') as GpuCanvasContextLike | null) ?? context;
            context?.configure?.({ device, format: WEBGPU_SWAPCHAIN_FORMAT }); watchLoss(); build();
        },
        dispose() {
            if (disposed) return;
            disposed = true; unpinLoss?.(); releaseAll();
            device = null; canvas = null; effect = null; context = null;
        },
        getResourceStats: () => counters.stats(),
    };
    return backend;
}
export interface Canvas2dBackendOptions { readonly createContext?: (canvas: RenderCanvasLike) => unknown; }
export function createCanvas2dFallbackBackend(options: Canvas2dBackendOptions = {}): RenderBackend {
    let ctx: CanvasRenderingContext2D | null = null, canvas: RenderCanvasLike | null = null, effect: EffectDescriptor | null = null;
    let width = 1, height = 1, lost = false, disposed = false;
    return {
        backendId: 'canvas2d',
        init(nextCanvas, nextEffect) {
            if (disposed) disposedError();
            canvas = nextCanvas; effect = nextEffect;
            ctx = (options.createContext ? options.createContext(nextCanvas) : nextCanvas.getContext('2d')) as CanvasRenderingContext2D | null;
            if (!ctx) fail('backend.canvas2dUnavailable', 'canvas', nextCanvas, 'canvas 必须能提供 2d 上下文', '换一个 canvas，或在 env.createContext 注入测试上下文');
            lost = false; width = nextCanvas.width || 1; height = nextCanvas.height || 1;
        },
        resize(nextWidth, nextHeight, dpr) {
            if (disposed) disposedError();
            if (!canvas) resizeError();
            width = Math.round(nextWidth * dpr); height = Math.round(nextHeight * dpr);
            canvas.width = width; canvas.height = height;
        },
        render(slab, timeSec) {
            if (disposed) disposedError();
            if (!lost && effect?.renderCanvas2d && ctx) effect.renderCanvas2d(ctx, slab.view(), width, height, timeSec);
        },
        handleContextLost() { if (!disposed) lost = true; },
        handleContextRestored() { if (!disposed) lost = false; },
        dispose() { if (!disposed) { disposed = true; ctx = null; canvas = null; effect = null; } },
        getResourceStats: () => ({ created: 0, released: 0, live: 0, listenersAdded: 0, listenersRemoved: 0 }),
    };
}
export interface RenderHostEnv extends RenderProbeEnv {
    readonly webgpuDevice?: GpuDeviceLike | null;
    readonly requestDevice?: () => GpuDeviceLike | null | undefined;
    readonly createContext?: (canvas: RenderCanvasLike, kind: 'webgl2' | '2d') => unknown;
}
export interface UnifiedRenderHostOptions {
    readonly canvas: RenderCanvasLike;
    readonly registry: EffectRegistry;
    readonly env?: RenderHostEnv;
    readonly clockOptions?: FrameClockOptions;
}
export interface UnifiedRenderHost {
    readonly caps: Readonly<CapsDescriptor>;
    readonly backendId: RenderBackendId;
    readonly mountedEffectId: string | null;
    mountEffect(id: string): void;
    switchEffect(id: string): void;
    setParam(name: string, value: number | readonly number[]): void;
    resize(width: number, height: number, dpr?: number): void;
    render(dtSec?: number): void;
    simulateContextLost(): void;
    simulateContextRestored(): void;
    getTelemetry(): FrameTelemetry;
    getResourceStats(): ResourceStats;
    dispose(): void;
}
function createBackend(backendId: RenderBackendId, env: RenderHostEnv): RenderBackend {
    if (backendId === 'webgpu') return createWebGpuBackend({ device: env.webgpuDevice ?? null, requestDevice: env.requestDevice });
    if (backendId === 'webgl2') return createWebGl2Backend({ createContext: env.createContext ? (canvas) => env.createContext?.(canvas, 'webgl2') : undefined });
    return createCanvas2dFallbackBackend({ createContext: env.createContext ? (canvas) => env.createContext?.(canvas, '2d') : undefined });
}
const BACKEND_FALLBACK_ORDER: Record<RenderBackendId, readonly RenderBackendId[]> = {
    webgpu: ['webgpu', 'webgl2', 'canvas2d'],
    webgl2: ['webgl2', 'canvas2d'],
    canvas2d: ['canvas2d'],
};
export function createUnifiedRenderHost(options: UnifiedRenderHostOptions): UnifiedRenderHost {
    const canvasCandidate: unknown = options.canvas;
    if (!canvasCandidate || typeof (canvasCandidate as { getContext?: unknown }).getContext !== 'function') fail('host.canvas', 'canvas', canvasCandidate, '必须提供 getContext(kind)', 'createUnifiedRenderHost({ canvas: document.createElement("canvas"), registry })');
    const canvas = canvasCandidate as RenderCanvasLike;
    const env: RenderHostEnv = options.env ?? {};
    const caps = probeRenderCaps(env);
    const clock = createFrameClock(options.clockOptions);
    const totals = { created: 0, released: 0, listenersAdded: 0, listenersRemoved: 0 };
    let backend: RenderBackend | null = null;
    let slab: UniformSlab | null = null, effect: EffectDescriptor | null = null;
    let activeBackendId: RenderBackendId = caps.selectedBackend;
    let disposed = false, timeSec = 0;
    const capsFor = (backendId: RenderBackendId): CapsDescriptor => ({
        format: caps.format, selectedBackend: backendId, maxTextureSize: caps.maxTextureSize,
        supportsCompute: backendId === 'webgpu' && caps.supportsCompute, supportsInstancing: backendId !== 'canvas2d' && caps.supportsInstancing,
        maxDpr: caps.maxDpr, fallbackReason: caps.fallbackReason,
    });
    const stats = (): ResourceStats => {
        const current = backend?.getResourceStats() ?? { created: 0, released: 0, live: 0, listenersAdded: 0, listenersRemoved: 0 };
        return {
            created: totals.created + current.created, released: totals.released + current.released,
            live: totals.created + current.created - totals.released - current.released,
            listenersAdded: totals.listenersAdded + current.listenersAdded, listenersRemoved: totals.listenersRemoved + current.listenersRemoved,
        };
    };
    const retire = (): void => {
        if (!backend) return;
        backend.dispose();
        const current = backend.getResourceStats();
        totals.created += current.created; totals.released += current.released;
        totals.listenersAdded += current.listenersAdded; totals.listenersRemoved += current.listenersRemoved;
        backend = null;
    };
    const alive = (): void => {
        if (disposed) fail('host.disposed', 'host', 'disposed', 'dispose() 之后不能再调用宿主方法', '重新 createUnifiedRenderHost({ canvas, registry })');
    };
    const mounted = (): EffectDescriptor => {
        if (!effect || !slab) fail('host.noEffect', 'host.mountedEffectId', null, '必须先 mountEffect(id)', 'host.mountEffect("machi")');
        return effect;
    };
    const activate = (id: string): void => {
        let chosen: { effect: EffectDescriptor; slab: UniformSlab; backend: RenderBackend; backendId: RenderBackendId } | null = null;
        let primaryError: unknown = null;
        for (const candidate of BACKEND_FALLBACK_ORDER[caps.selectedBackend]) {
            const candidateBackend = createBackend(candidate, env);
            try {
                const next = options.registry.resolve(id, capsFor(candidate)), nextSlab = compileUniformLayout(next.uniforms);
                candidateBackend.init(canvas, next, nextSlab);
                candidateBackend.resize(canvas.width || 1, canvas.height || 1, 1);
                chosen = { effect: next, slab: nextSlab, backend: candidateBackend, backendId: candidate };
                break;
            } catch (error) {
                candidateBackend.dispose();
                // 次级候选的「不可用」不能覆盖主候选的根因（如坏 GLSL），只保留第一个实质错误。
                if (primaryError === null || (((primaryError as { code?: string } | null)?.code ?? '').endsWith('Unavailable') && !((error as { code?: string } | null)?.code ?? '').endsWith('Unavailable'))) primaryError = error;
            }
        }
        if (!chosen) throw primaryError;
        retire();
        backend = chosen.backend;
        effect = chosen.effect; slab = chosen.slab;
        activeBackendId = chosen.backendId;
        try {
            const hasRaf = options.clockOptions?.raf !== undefined || typeof globalThis.requestAnimationFrame === 'function';
            if (hasRaf && !clock.active) {
                clock.start((dtSec) => {
                    if (disposed || !backend || !slab) return;
                    timeSec += dtSec;
                    backend.render(slab, timeSec, dtSec);
                });
            }
        } catch (error) {
            clock.stop(); chosen.backend.dispose();
            effect = null; slab = null; backend = null; activeBackendId = caps.selectedBackend;
            throw error;
        }
    };
    return {
        caps,
        get backendId() { return activeBackendId; },
        get mountedEffectId() { return effect?.id ?? null; },
        mountEffect(id) {
            alive();
            if (effect) fail('host.mounted', 'host.mountedEffectId', effect.id, '已挂载效果时不能重复 mount', `改用 host.switchEffect("${id}")`);
            activate(id);
        },
        switchEffect(id) { alive(); mounted(); activate(id); },
        setParam(name, value) { alive(); mounted(); slab?.set(name, value); },
        resize(width, height, dpr = 1) {
            alive();
            if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) fail('host.resize', 'width', width, '有限正数', 'host.resize(1280, 720, 2)');
            if (typeof height !== 'number' || !Number.isFinite(height) || height <= 0) fail('host.resize', 'height', height, '有限正数', 'host.resize(1280, 720, 2)');
            if (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr <= 0) fail('host.resize', 'dpr', dpr, '有限正数', 'host.resize(1280, 720, 2)');
            if (!backend) fail('host.backend', 'backend', backend, '宿主必须持有渲染后端', '重新创建宿主');
            backend.resize(width, height, dpr);
        },
        render(dtSec = 1 / 60) {
            alive(); mounted();
            if (typeof dtSec !== 'number' || !Number.isFinite(dtSec)) fail('host.render', 'dtSec', dtSec, '有限秒数', 'host.render(1 / 60)');
            const dt = Math.min(Math.max(dtSec, 0), 0.1);
            timeSec += dt;
            backend?.render(slab as UniformSlab, timeSec, dt);
        },
        simulateContextLost() { alive(); mounted(); backend?.handleContextLost(); },
        simulateContextRestored() { alive(); mounted(); backend?.handleContextRestored(); },
        getTelemetry: () => clock.getTelemetry(),
        getResourceStats: stats,
        dispose() {
            if (disposed) return;
            disposed = true; clock.dispose(); retire();
            slab = null; effect = null;
        },
    };
}
