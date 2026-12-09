// 渲染宿主的对抗测试：上下文丢失自愈、单 rAF 不变量、caps 协商、时钟围栏与 Machi Tracer Bullet 基准。

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
    MACHI_UNIFORMS,
    RenderHostError,
    compileUniformLayout,
    createCanvas2dFallbackBackend,
    createEffectRegistry,
    createFrameClock,
    createUnifiedRenderHost,
    createWebGl2Backend,
    createWebGpuBackend,
    machiEffect,
    probeRenderCaps,
    validateCapsDescriptor,
    type CapsDescriptor,
    type EffectDescriptor,
    type RenderBackendId,
    type RenderCanvasLike,
} from '../../../../src/core/render-host/index.ts';

type Any = any;

function createMockGl(): Any {
    let seq = 0;
    const calls: Record<string, unknown[][]> = {};
    const record = (name: string) => (...args: unknown[]): void => {
        (calls[name] ??= []).push(args);
    };
    return {
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        UNIFORM_BUFFER: 5,
        DYNAMIC_DRAW: 6,
        TRIANGLES: 4,
        ACTIVE_UNIFORM_BLOCKS: 7,
        INVALID_INDEX: 0xffffffff,
        createShader: () => ({ id: ++seq, deleteCalls: 0 }),
        shaderSource() {},
        compileShader() {},
        getShaderParameter: () => true,
        deleteShader: (shader: Any) => {
            shader.deleteCalls += 1;
        },
        createProgram: () => ({ id: ++seq, deleteCalls: 0 }),
        attachShader() {},
        linkProgram() {},
        getProgramParameter: (_program: Any, parameter: number) => (parameter === 7 ? 1 : true),
        getUniformBlockIndex: () => 0,
        uniformBlockBinding: record('uniformBlockBinding'),
        useProgram() {},
        deleteProgram: (program: Any) => {
            program.deleteCalls += 1;
        },
        createBuffer: () => ({ id: ++seq, deleteCalls: 0 }),
        bindBuffer() {},
        bufferData() {},
        bufferSubData: record('bufferSubData'),
        bindBufferBase: record('bindBufferBase'),
        deleteBuffer: (buffer: Any) => {
            buffer.deleteCalls += 1;
        },
        createVertexArray: () => ({ id: ++seq, deleteCalls: 0 }),
        bindVertexArray() {},
        deleteVertexArray(vao: Any) {
            vao.deleteCalls += 1;
        },
        viewport() {},
        drawArrays() {},
        getParameter: (parameter: number) => (parameter === 0x0d33 ? 8192 : 0),
        calls,
    };
}

function createMock2d(): Any {
    const calls = { arc: 0, stroke: 0, fill: 0, clear: 0 };
    return {
        calls,
        globalCompositeOperation: 'source-over',
        save() {},
        restore() {},
        clearRect() {
            calls.clear += 1;
        },
        beginPath() {},
        arc() {
            calls.arc += 1;
        },
        stroke() {
            calls.stroke += 1;
        },
        fill() {
            calls.fill += 1;
        },
        createRadialGradient: () => ({ addColorStop() {} }),
    };
}

type MockCanvas = RenderCanvasLike & { dispatch(type: string, event?: unknown): void; listenerCount(type?: string): number };

function createMockCanvas(kind: 'webgpu' | 'webgl2' | 'canvas2d' | 'none'): MockCanvas {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const gl = kind === 'webgl2' ? createMockGl() : null;
    const ctx2d = kind === 'canvas2d' ? createMock2d() : null;
    return {
        width: 640,
        height: 360,
        getContext(name: string) {
            if (name === 'webgl2') return gl;
            if (name === '2d') return ctx2d;
            return null;
        },
        addEventListener(type, listener) {
            let bucket = listeners.get(type);
            if (!bucket) listeners.set(type, (bucket = new Set()));
            bucket.add(listener);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
        },
        dispatch(type, event = { preventDefault() {} }) {
            for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
        },
        listenerCount(type) {
            if (type !== undefined) return listeners.get(type)?.size ?? 0;
            let total = 0;
            for (const bucket of listeners.values()) total += bucket.size;
            return total;
        },
    };
}

function createMockDevice(): Any {
    let settle: (value?: unknown) => void = () => undefined;
    const lost = new Promise((resolve) => {
        settle = resolve;
    });
    return {
        createBuffer: () => ({ destroy() {} }),
        createRenderPipeline: () => ({}),
        lost,
        flushLost: () => settle(),
    };
}

function createFakeRaf(): { raf: (callback: (nowMs: number) => void) => number; caf: (handle: number) => void; tick(nowMs: number): void; readonly activeCount: number } {
    let next = 1;
    const active = new Map<number, (nowMs: number) => void>();
    return {
        raf(callback) {
            const id = next += 1;
            active.set(id, callback);
            return id;
        },
        caf(handle) {
            active.delete(handle);
        },
        tick(nowMs) {
            const entries = [...active.values()];
            active.clear();
            for (const callback of entries) callback(nowMs);
        },
        get activeCount() {
            return active.size;
        },
    };
}

function makeEffect(id: string, requiredBackend: RenderBackendId, extra: Partial<EffectDescriptor> = {}): EffectDescriptor {
    return {
        id,
        version: 1,
        requiredBackend,
        wgslSource: 'wgsl-entry',
        glslVertSource: '#version 300 es\nvoid main() { gl_Position = vec4(0.0); }',
        glslFragSource: '#version 300 es\nprecision highp float;\nout vec4 c;\nvoid main() { c = vec4(1.0); }',
        uniforms: [{ name: 'rms', type: 'f32', default: 0, min: 0, max: 1 }],
        renderCanvas2d: () => undefined,
        ...extra,
    };
}

function registryWithMachi(): ReturnType<typeof createEffectRegistry> {
    const registry = createEffectRegistry();
    registry.register(machiEffect);
    registry.register(makeEffect('pulse', 'canvas2d'));
    return registry;
}

function expectHostError(fn: () => void, code: string, field?: string): RenderHostError {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(RenderHostError);
        const hostError = error as RenderHostError;
        expect(hostError.code).toBe(code);
        if (field !== undefined) expect(hostError.field).toBe(field);
        expect(hostError.expected.length).toBeGreaterThan(0);
        expect(hostError.fixExample.length).toBeGreaterThan(0);
        return hostError;
    }
    throw new Error(`预期抛出 RenderHostError(${code})，但调用正常返回`);
}

describe('caps/1.0 能力协商', () => {
    it('校验 Fail-Closed：缺字段、非法后端、非法纹理尺寸与原型污染键', () => {
        const valid: CapsDescriptor = {
            format: 'caps/1.0',
            selectedBackend: 'webgl2',
            maxTextureSize: 8192,
            supportsCompute: false,
            supportsInstancing: true,
            maxDpr: 2,
            fallbackReason: 'webgpu-unavailable',
        };
        expect(Object.isFrozen(validateCapsDescriptor(valid))).toBe(true);
        const missing = { ...valid } as Any;
        delete missing.supportsCompute;
        expectHostError(() => validateCapsDescriptor(missing), 'caps.supportsCompute', 'descriptor.supportsCompute');
        expectHostError(() => validateCapsDescriptor({ ...valid, selectedBackend: 'software' } as Any), 'caps.backend', 'descriptor.selectedBackend');
        expectHostError(() => validateCapsDescriptor({ ...valid, maxTextureSize: 0 }), 'caps.maxTextureSize', 'descriptor.maxTextureSize');
        const polluted = JSON.parse('{"__proto__":{"polluted":true}}') as Any;
        expectHostError(() => validateCapsDescriptor({ ...valid, ...polluted }), 'caps.prototypePollution', 'descriptor.__proto__');
        expect(({} as Any).polluted).toBeUndefined();
    });

    it('按 webgpu -> webgl2 -> canvas2d 顺序确定性探测', () => {
        const webgpu = probeRenderCaps({ gpu: {}, devicePixelRatio: 3 });
        expect(webgpu.selectedBackend).toBe('webgpu');
        expect(webgpu.maxTextureSize).toBe(16384);
        expect(webgpu.supportsCompute).toBe(true);
        expect(webgpu.fallbackReason).toBeNull();
        expect(webgpu.maxDpr).toBe(3);
        const webgl2 = probeRenderCaps({ createCanvas: () => createMockCanvas('webgl2') });
        expect(webgl2.selectedBackend).toBe('webgl2');
        expect(webgl2.maxTextureSize).toBe(8192);
        expect(webgl2.supportsCompute).toBe(false);
        expect(webgl2.fallbackReason).toBe('webgpu-unavailable');
        const canvas2d = probeRenderCaps({ createCanvas: () => createMockCanvas('canvas2d') });
        expect(canvas2d.selectedBackend).toBe('canvas2d');
        expect(canvas2d.supportsInstancing).toBe(false);
        expect(canvas2d.fallbackReason).toBe('gpu-unavailable');
        expect(Object.isFrozen(canvas2d)).toBe(true);
    });

    it('三种环境自动选后端，高要求效果在低能力后端拒载', () => {
        const registry = registryWithMachi();
        registry.register(makeEffect('needs-gpu', 'webgpu', { requiredCaps: { supportsCompute: true } }));

        const webgpuCanvas = createMockCanvas('none');
        const webgpuHost = createUnifiedRenderHost({
            canvas: webgpuCanvas,
            registry,
            env: { gpu: {}, webgpuDevice: createMockDevice() },
            clockOptions: { raf: createFakeRaf().raf, caf: () => undefined },
        });
        expect(webgpuHost.backendId).toBe('webgpu');
        webgpuHost.mountEffect('machi');
        webgpuHost.render(1 / 60);
        webgpuHost.dispose();

        const webgl2Canvas = createMockCanvas('webgl2');
        const webgl2Host = createUnifiedRenderHost({ canvas: webgl2Canvas, registry, env: { createCanvas: () => webgl2Canvas } });
        expect(webgl2Host.backendId).toBe('webgl2');
        webgl2Host.mountEffect('machi');
        webgl2Host.dispose();

        const canvas2dCanvas = createMockCanvas('canvas2d');
        const canvas2dHost = createUnifiedRenderHost({ canvas: canvas2dCanvas, registry, env: { createCanvas: () => canvas2dCanvas } });
        expect(canvas2dHost.backendId).toBe('canvas2d');
        canvas2dHost.mountEffect('machi');
        expectHostError(() => canvas2dHost.switchEffect('needs-gpu'), 'effect.incompatible', 'effect.requiredBackend');
        expect(canvas2dHost.mountedEffectId).toBe('machi');
        canvas2dHost.dispose();

        const webgl2Reject = createUnifiedRenderHost({ canvas: webgl2Canvas, registry, env: { createCanvas: () => webgl2Canvas } });
        expectHostError(() => webgl2Reject.mountEffect('needs-gpu'), 'effect.incompatible', 'effect.requiredBackend');
        webgl2Reject.dispose();
    });
});

describe('UniformSlab 与效果登记表', () => {
    it('std140 偏移、16 字节总长、默认值与零分配写入', () => {
        const slab = compileUniformLayout([
            { name: 'rms', type: 'f32', default: 0.1, min: 0, max: 1 },
            { name: 'tint', type: 'vec3', default: [1, 0.5, 0.25], min: 0, max: 1 },
            { name: 'gain', type: 'f32', default: 1, min: 0, max: 4 },
        ]);
        expect(slab.params.map((param) => [param.name, param.offset])).toEqual([['rms', 0], ['tint', 4], ['gain', 8]]);
        expect(slab.floatLength % 4).toBe(0);
        expect(slab.byteLength).toBe(slab.floatLength * 4);
        const view = slab.view();
        expect(view).toBe(slab.view());
        expect(view[0]).toBeCloseTo(0.1);
        expect([view[4], view[5], view[6]]).toEqual([1, 0.5, 0.25]);
        slab.set('rms', 5);
        expect(view[0]).toBe(1);
        slab.applyBatch({ rms: 0.4, tint: [0.2, 0.3, 0.4], gain: 3 });
        expect([view[0], view[8]]).toEqual([expect.closeTo(0.4), 3]);
        slab.resetDefaults();
        expect(view[0]).toBeCloseTo(0.1);
        expectHostError(() => slab.set('missing', 1), 'uniform.unknown', 'uniform.missing');
        expectHostError(() => slab.set('rms', Number.NaN), 'uniform.nonFinite', 'uniform.rms');
        expectHostError(() => slab.set('tint', [1] as Any), 'uniform.type', 'uniform.tint');
    });

    it('登记表防重复、字段校验与 caps 门禁', () => {
        const registry = createEffectRegistry();
        registry.register(machiEffect);
        expect(registry.list()).toEqual(['machi']);
        expectHostError(() => registry.register(machiEffect), 'effect.duplicate', 'effect.id');
        expectHostError(() => registry.register(makeEffect('Bad Id', 'canvas2d')), 'effect.id', 'effect.id');
        expectHostError(() => registry.register(makeEffect('no-draw', 'canvas2d', { renderCanvas2d: undefined })), 'effect.source');
        const caps = probeRenderCaps({ createCanvas: () => createMockCanvas('canvas2d') });
        expect(registry.resolve('machi', caps).id).toBe('machi');
        expectHostError(() => registry.resolve('ghost', caps), 'effect.unknown', 'effect.id');
    });

    it('Machi 参数表是 8 个核心声画参数', () => {
        expect(MACHI_UNIFORMS.map((uniform) => uniform.name)).toEqual([
            'rms', 'spectralFlux', 'beatPhase', 'visualGain', 'lyricBreath', 'hueShift', 'ringCount', 'glowIntensity',
        ]);
    });
});

describe('FrameClock 单一 rAF 与单调围栏', () => {
    it('重复 start 幂等，活跃句柄恒为 1，stop/dispose 清零', () => {
        const fake = createFakeRaf();
        const clock = createFrameClock({ raf: fake.raf, caf: fake.caf });
        for (let i = 0; i < 5; i += 1) clock.start(() => undefined);
        expect(fake.activeCount).toBe(1);
        expect(clock.active).toBe(true);
        fake.tick(0);
        expect(fake.activeCount).toBe(1);
        fake.tick(17);
        expect(clock.getTelemetry().frames).toBe(1);
        clock.stop();
        expect(fake.activeCount).toBe(0);
        expect(clock.active).toBe(false);
        clock.start();
        expect(fake.activeCount).toBe(1);
        clock.dispose();
        expect(fake.activeCount).toBe(0);
    });

    it('时钟回拨与 1 小时休眠跳变都钳位 dt，分位遥测有限', () => {
        const clock = createFrameClock({ targetFps: 60 });
        clock.stepFrame(1000);
        clock.stepFrame(1016);
        clock.stepFrame(1000);
        clock.stepFrame(1000 + 3_600_000);
        const telemetry = clock.getTelemetry();
        expect(telemetry.frames).toBe(4);
        expect(telemetry.lastDtMs).toBe(100);
        expect(telemetry.p50Ms).toBeGreaterThanOrEqual(0);
        expect(telemetry.p95Ms).toBeLessThanOrEqual(100);
        expect(telemetry.p99Ms).toBeLessThanOrEqual(100);
        expect(Number.isFinite(telemetry.p50Ms) && Number.isFinite(telemetry.p95Ms) && Number.isFinite(telemetry.p99Ms)).toBe(true);
        expectHostError(() => clock.setTargetFps(0), 'clock.targetFps', 'targetFps');
        expectHostError(() => clock.setTargetFps(241), 'clock.targetFps', 'targetFps');
        expectHostError(() => clock.setTargetFps(Number.NaN), 'clock.targetFps', 'targetFps');
        clock.dispose();
    });

    it('Tab 隐藏停帧，恢复时重置基线不产生巨型 dt', () => {
        const fake = createFakeRaf();
        const clock = createFrameClock({ raf: fake.raf, caf: fake.caf });
        const dts: number[] = [];
        clock.start((dt) => dts.push(dt));
        fake.tick(1000);
        fake.tick(1017);
        expect(dts).toEqual([expect.closeTo(0.017, 5)]);
        clock.setVisible(false);
        expect(fake.activeCount).toBe(0);
        clock.setVisible(true);
        expect(fake.activeCount).toBe(1);
        fake.tick(3_600_000);
        fake.tick(3_600_017);
        expect(dts[dts.length - 1]).toBeCloseTo(0.017, 5);
        expect(Math.max(...dts)).toBeLessThanOrEqual(0.1);
        clock.dispose();
    });
});

describe('统一渲染宿主：Context Lost / Restore 与 Fail-Fast', () => {
    it('10 连击 contextlost/restored，含帧中途丢失、丢失期间切效果与恢复首帧', () => {
        const canvas = createMockCanvas('webgl2');
        const registry = registryWithMachi();
        const fake = createFakeRaf();
        const host = createUnifiedRenderHost({ canvas, registry, env: { createCanvas: () => canvas }, clockOptions: { raf: fake.raf, caf: fake.caf } });
        host.mountEffect('machi');
        for (let i = 0; i < 10; i += 1) {
            host.render(1 / 60);
            canvas.dispatch('webglcontextlost');
            host.render(1 / 60);
            expect(host.getResourceStats().live).toBe(0);
            const next = i % 2 === 0 ? 'pulse' : 'machi';
            host.switchEffect(next);
            host.simulateContextRestored();
            host.render(1 / 60);
            expect(host.mountedEffectId).toBe(next);
        }
        expect(host.mountedEffectId).toBe('machi');
        host.dispose();
        const stats = host.getResourceStats();
        expect(stats.created).toBe(stats.released);
        expect(stats.live).toBe(0);
        expect(stats.listenersAdded).toBe(stats.listenersRemoved);
        expect(stats.created).toBeGreaterThan(0);
    });

    it('丢失后立即 dispose 不抛未捕获异常，资源账本归零', () => {
        const canvas = createMockCanvas('webgl2');
        const host = createUnifiedRenderHost({ canvas, registry: registryWithMachi(), env: { createCanvas: () => canvas } });
        host.mountEffect('machi');
        host.simulateContextLost();
        expect(() => host.dispose()).not.toThrow();
        expect(() => host.simulateContextRestored()).toThrow(RenderHostError);
        expectHostError(() => host.simulateContextRestored(), 'host.disposed');
        const stats = host.getResourceStats();
        expect(stats.created).toBe(stats.released);
        expect(stats.listenersAdded).toBe(stats.listenersRemoved);
    });

    it('非法尺寸、未知参数、NaN 与 dispose 后调用全部结构化 Fail-Fast', () => {
        const canvas = createMockCanvas('webgl2');
        const host = createUnifiedRenderHost({ canvas, registry: registryWithMachi(), env: { createCanvas: () => canvas } });
        host.mountEffect('machi');
        expectHostError(() => host.resize(0, 100), 'host.resize', 'width');
        expectHostError(() => host.resize(Number.NaN, 100), 'host.resize', 'width');
        expectHostError(() => host.resize(100, Number.POSITIVE_INFINITY), 'host.resize', 'height');
        expectHostError(() => host.resize(100, 100, 0), 'host.resize', 'dpr');
        expectHostError(() => host.setParam('unknownKey', 1), 'uniform.unknown', 'uniform.unknownKey');
        expectHostError(() => host.setParam('visualGain', Number.NaN), 'uniform.nonFinite', 'uniform.visualGain');
        host.dispose();
        expectHostError(() => host.render(1 / 60), 'host.disposed');
        expectHostError(() => host.setParam('rms', 0.5), 'host.disposed');
        expect(() => host.dispose()).not.toThrow();
    });

    it('WebGPU 与 Canvas2D 后端同样能在丢失/恢复后回到可渲染状态', () => {
        const device = createMockDevice();
        const webgpuHost = createUnifiedRenderHost({
            canvas: createMockCanvas('none'),
            registry: registryWithMachi(),
            env: { gpu: {}, webgpuDevice: device },
        });
        webgpuHost.mountEffect('machi');
        webgpuHost.simulateContextLost();
        webgpuHost.simulateContextRestored();
        webgpuHost.render(1 / 60);
        webgpuHost.dispose();
        expect(webgpuHost.getResourceStats().live).toBe(0);

        const canvas2dCanvas = createMockCanvas('canvas2d');
        const canvas2dHost = createUnifiedRenderHost({ canvas: canvas2dCanvas, registry: registryWithMachi(), env: { createCanvas: () => canvas2dCanvas } });
        canvas2dHost.mountEffect('machi');
        canvas2dHost.simulateContextLost();
        expect(() => canvas2dHost.render(1 / 60)).not.toThrow();
        canvas2dHost.simulateContextRestored();
        canvas2dHost.render(1 / 60);
        canvas2dHost.dispose();
    });
});

describe('浏览器默认 rAF 回退与挂载原子回滚', () => {
    it('不注入 clockOptions.raf 时回退到 globalThis.requestAnimationFrame 并启动', () => {
        const fake = createFakeRaf();
        const originalRaf = globalThis.requestAnimationFrame;
        const originalCaf = globalThis.cancelAnimationFrame;
        globalThis.requestAnimationFrame = fake.raf as unknown as typeof globalThis.requestAnimationFrame;
        globalThis.cancelAnimationFrame = fake.caf as unknown as typeof globalThis.cancelAnimationFrame;
        try {
            const canvas = createMockCanvas('canvas2d');
            const registry = registryWithMachi();
            const host = createUnifiedRenderHost({ canvas, registry, env: { createCanvas: () => canvas } });
            expect(host.mountedEffectId).toBeNull();
            host.mountEffect('machi');
            expect(host.mountedEffectId).toBe('machi');
            expect(host.getTelemetry().active).toBe(true);
            expect(fake.activeCount).toBe(1);
            host.dispose();
            expect(fake.activeCount).toBe(0);
        } finally {
            if (originalRaf === undefined) delete (globalThis as Any).requestAnimationFrame;
            else globalThis.requestAnimationFrame = originalRaf;
            if (originalCaf === undefined) delete (globalThis as Any).cancelAnimationFrame;
            else globalThis.cancelAnimationFrame = originalCaf;
        }
    });

    it('mountEffect 中途失败原子回滚：无半挂载状态、无泄漏监听器', () => {
        const canvas = createMockCanvas('webgl2');
        const registry = registryWithMachi();
        const host = createUnifiedRenderHost({
            canvas,
            registry,
            env: { createCanvas: () => canvas },
            clockOptions: { raf: () => { throw new Error('raf exploded'); }, caf: () => undefined },
        });
        expect(() => host.mountEffect('machi')).toThrow('raf exploded');
        expect(host.mountedEffectId).toBeNull();
        expect(canvas.listenerCount()).toBe(0);
        expect(host.getResourceStats().live).toBe(0);
        expect(() => host.dispose()).not.toThrow();
    });
});

describe('Tracer Bullet 与量级守卫', () => {
    it('Machi 10,000 帧无头压测并打印真实耗时', () => {
        const canvas = createMockCanvas('canvas2d');
        const registry = createEffectRegistry();
        registry.register(machiEffect);
        const host = createUnifiedRenderHost({ canvas, registry, env: { createCanvas: () => canvas } });
        host.mountEffect('machi');
        const clock = createFrameClock({ targetFps: 240 });
        const startedAt = performance.now();
        for (let frame = 0; frame < 10_000; frame += 1) {
            clock.stepFrame((frame * 1000) / 60);
            host.setParam('rms', (frame % 100) / 100);
            host.setParam('beatPhase', ((frame % 60) / 60));
            host.render(1 / 60);
        }
        const elapsedMs = performance.now() - startedAt;
        const telemetry = clock.getTelemetry();
        console.log(`[render-host] machi 10,000 frames: ${elapsedMs.toFixed(1)}ms total, p99=${telemetry.p99Ms.toFixed(3)}ms`);
        expect(telemetry.frames).toBe(10_000);
        expect(Number.isFinite(telemetry.p99Ms)).toBe(true);
        clock.dispose();
        host.dispose();
        expect(host.getResourceStats().live).toBe(0);
    });

    it('生产文件零三方依赖且总量 <= 950 LOC', () => {
        const dir = new URL('../../../../src/core/render-host/', import.meta.url);
        const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));
        expect(files.sort()).toEqual(['backend.ts', 'caps.ts', 'frameLoop.ts', 'index.ts', 'machiEffect.ts', 'registry.ts']);
        let loc = 0;
        for (const file of files) {
            const source = readFileSync(new URL(file, dir), 'utf8');
            loc += source.split('\n').length - 1;
            expect(source).not.toMatch(/from\s+['"](?:three|pixi\.js|twgl\.js|react|zustand)(?:['"/])/);
            expect(source).not.toMatch(/require\(\s*['"](?:three|pixi\.js|twgl\.js|react|zustand)/);
        }
        console.log(`[render-host] production LOC: ${loc}`);
        expect(loc).toBeLessThanOrEqual(950);
        expect(fileURLToPath(dir)).toContain('src/core/render-host');
    });
});

describe('后端适配器独立契约', () => {
    it('WebGL2 释放计数与监听器计数守恒，Canvas2D 兜底可 resize', () => {
        const canvas = createMockCanvas('webgl2');
        const slab = compileUniformLayout(machiEffect.uniforms);
        const backend = createWebGl2Backend();
        backend.init(canvas, machiEffect, slab);
        backend.resize(800, 450, 2);
        backend.render(slab, 0, 1 / 60);
        backend.handleContextLost();
        backend.handleContextRestored();
        backend.dispose();
        const stats = backend.getResourceStats();
        expect(stats.created).toBe(stats.released);
        expect(stats.listenersAdded).toBe(stats.listenersRemoved);

        const canvas2dCanvas = createMockCanvas('canvas2d');
        const fallback = createCanvas2dFallbackBackend();
        fallback.init(canvas2dCanvas, machiEffect, slab);
        fallback.resize(320, 180, 1);
        expect(() => fallback.render(slab, 0, 1 / 60)).not.toThrow();
        fallback.dispose();
    });

    it('WebGPU 设备丢失 promise 触发状态机恢复', async () => {
        const device = createMockDevice();
        const slab = compileUniformLayout(machiEffect.uniforms);
        const backend = createWebGpuBackend({ device });
        backend.init(createMockCanvas('none'), machiEffect, slab);
        device.flushLost();
        await Promise.resolve();
        backend.handleContextRestored();
        backend.render(slab, 0, 1 / 60);
        backend.dispose();
        const stats = backend.getResourceStats();
        expect(stats.created).toBe(stats.released);
    });

    it('WebGL2 真实绑定 Uniform Block 并用 bufferSubData 原地更新', () => {
        const gl = createMockGl();
        const canvas: MockCanvas = {
            width: 640,
            height: 360,
            getContext: (name: string) => (name === 'webgl2' ? gl : null),
            addEventListener() {},
            removeEventListener() {},
            dispatch() {},
            listenerCount: () => 0,
        };
        const slab = compileUniformLayout(machiEffect.uniforms);
        const backend = createWebGl2Backend();
        backend.init(canvas, machiEffect, slab);
        backend.resize(800, 450, 2);
        backend.render(slab, 0, 1 / 60);
        backend.dispose();

        expect(gl.calls.uniformBlockBinding).toEqual([[expect.anything(), 0, 0]]);
        expect(gl.calls.bindBufferBase).toHaveLength(2);
        expect(gl.calls.bindBufferBase[0]).toEqual([gl.UNIFORM_BUFFER, 0, expect.anything()]);
        expect(gl.calls.bindBufferBase[1]).toEqual([gl.UNIFORM_BUFFER, 0, expect.anything()]);
        expect(gl.calls.bufferSubData).toHaveLength(1);
        expect(gl.calls.bufferSubData[0][0]).toBe(gl.UNIFORM_BUFFER);
        expect(gl.calls.bufferSubData[0][1]).toBe(0);
        expect(gl.calls.bufferSubData[0][2]).toBeInstanceOf(Float32Array);
    });
});
