// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// test/unit/visualizer/metaphor/metaphorRuntime.test.ts
// 隐喻运行时的接线单测：不测视觉（那是 metaphorStage 的纯函数），只测把渲染器 / rAF / 尺寸观察 / contextLost / dispose
// 收敛进共享 createThreeRendererHost 之后，接线没断：contextLost 回调外面重建、resize 先 setSize 再同步墨场、
// dispose 幂等、wake 去重与停帧。three 与字形来源都替成假件（jsdom 没有 2D 画布）。

type FakeRenderer = {
    domElement: HTMLCanvasElement;
    autoClear: boolean;
    debug: { checkShaderErrors: boolean };
    extensions: { has: ReturnType<typeof vi.fn> };
    setPixelRatio: ReturnType<typeof vi.fn>;
    setSize: ReturnType<typeof vi.fn>;
    setRenderTarget: ReturnType<typeof vi.fn>;
    setClearColor: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    forceContextLoss: ReturnType<typeof vi.fn>;
};

type FakeTarget = {
    textures: object[];
    setSize: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
};

const madeRenderers: FakeRenderer[] = [];
const madeTargets: FakeTarget[] = [];

vi.mock('three', () => {
    const geometry = function () { return { setAttribute: vi.fn(), setIndex: vi.fn(), dispose: vi.fn(), instanceCount: 0 }; };
    const vector3 = function () { return { set: vi.fn(), fromArray: vi.fn(), copy: vi.fn(), applyMatrix4: vi.fn() }; };
    function makeRenderer(this: unknown): FakeRenderer {
        const renderer: FakeRenderer = {
            domElement: document.createElement('canvas'),
            autoClear: true,
            debug: { checkShaderErrors: true },
            extensions: { has: vi.fn(() => true) },
            setPixelRatio: vi.fn(),
            setSize: vi.fn(),
            setRenderTarget: vi.fn(),
            setClearColor: vi.fn(),
            clear: vi.fn(),
            render: vi.fn(),
            dispose: vi.fn(),
            forceContextLoss: vi.fn(),
        };
        madeRenderers.push(renderer);
        return renderer;
    }
    function makeTarget(this: unknown): FakeTarget {
        const target: FakeTarget = { textures: [{}, {}], setSize: vi.fn(), dispose: vi.fn() };
        madeTargets.push(target);
        return target;
    }
    return {
        WebGLRenderer: vi.fn(makeRenderer),
        WebGLRenderTarget: vi.fn(makeTarget),
        Scene: vi.fn(function () { return { add: vi.fn(), remove: vi.fn() }; }),
        PerspectiveCamera: vi.fn(function () { return { aspect: 1, fov: 32, position: { set: vi.fn() }, rotation: { set: vi.fn() }, updateProjectionMatrix: vi.fn() }; }),
        OrthographicCamera: vi.fn(function () { return {}; }),
        ShaderMaterial: vi.fn(function (this: object, config: object) { return { ...config, dispose: vi.fn() }; }),
        InstancedBufferGeometry: vi.fn(geometry),
        InstancedInterleavedBuffer: vi.fn(function () { return { setUsage: vi.fn(), addUpdateRange: vi.fn(), needsUpdate: false }; }),
        InterleavedBufferAttribute: vi.fn(function () { return {}; }),
        Float32BufferAttribute: vi.fn(function () { return {}; }),
        BufferGeometry: vi.fn(geometry),
        BufferAttribute: vi.fn(function () { return {}; }),
        Mesh: vi.fn(function (this: object, g: object, m: object) { return { geometry: g, material: m, frustumCulled: true, visible: true }; }),
        Vector2: vi.fn(function () { return { set: vi.fn() }; }),
        Vector3: vi.fn(vector3),
        DataTexture: vi.fn(function () { return { minFilter: null, magFilter: null, generateMipmaps: false, needsUpdate: false, dispose: vi.fn() }; }),
        CustomBlending: 1,
        AddEquation: 2,
        OneFactor: 3,
        DoubleSide: 4,
        NoBlending: 5,
        HalfFloatType: 6,
        UnsignedByteType: 7,
        RGBAFormat: 8,
        LinearFilter: 9,
        LinearMipmapLinearFilter: 10,
        DynamicDrawUsage: 11,
    };
});

vi.mock('@/components/visualizer/metaphor/metaphorGlyphs', () => ({
    METAPHOR_GLYPH_WORLD: 1,
    METAPHOR_NOTE_PREFIX: '\u0001',
    MetaphorGlyphSource: vi.fn(function (this: { measure: () => number; measureNote: () => number; fontReady: () => boolean; setFont: () => boolean; clear: () => void }) {
        this.measure = () => 1;
        this.measureNote = () => 1;
        this.fontReady = () => true;
        this.setFont = () => true;
        this.clear = () => {};
    }),
    buildMetaphorAtlas: vi.fn(() => ({ data: new Uint8Array(), width: 1, height: 1, rects: new Map() })),
}));

import type { Theme } from '@/types';
import { DEFAULT_METAPHOR_TUNING } from '@/components/visualizer/metaphor/types';
import { MetaphorRuntime, type MetaphorRuntimeOptions } from '@/components/visualizer/metaphor/createMetaphorRuntime';

class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    callback: (entries: { contentRect: { width: number; height: number } }[]) => void;
    disconnected = false;
    constructor(callback: FakeResizeObserver['callback']) {
        this.callback = callback;
        FakeResizeObserver.instances.push(this);
    }
    observe() {}
    disconnect() {
        this.disconnected = true;
    }
    fire(width: number, height: number) {
        this.callback([{ contentRect: { width, height } }]);
    }
}

const lastRenderer = (): FakeRenderer => madeRenderers[madeRenderers.length - 1];
const lastTarget = (): FakeTarget => madeTargets[madeTargets.length - 1];

const THEME = {
    fontStyle: 'sans',
    fontWeight: 300,
    animationIntensity: 'normal',
    wordColors: [],
    backgroundColor: '#09090b',
    primaryColor: '#f4f4f5',
    accentColor: '#e11d48',
    secondaryColor: '#71717a',
} as unknown as Theme;

const createRuntime = async (patch: Partial<MetaphorRuntimeOptions> = {}) => {
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: 320 });
    Object.defineProperty(host, 'clientHeight', { value: 200 });
    const runtime = await MetaphorRuntime.create({
        host,
        song: { seed: 'test', lines: [], title: '' },
        theme: THEME,
        tuning: DEFAULT_METAPHOR_TUNING,
        renderScale: 1,
        currentTime: { get: () => 0 } as unknown as MetaphorRuntimeOptions['currentTime'],
        audioPower: { get: () => 0 } as unknown as MetaphorRuntimeOptions['audioPower'],
        paused: false,
        staticMode: false,
        showText: true,
        seeThrough: false,
        onContextLost: vi.fn(),
        signal: new AbortController().signal,
        ...patch,
    });
    return runtime;
};

describe('MetaphorRuntime 宿主接线', () => {
    beforeEach(() => {
        madeRenderers.length = 0;
        madeTargets.length = 0;
        FakeResizeObserver.instances.length = 0;
        vi.stubGlobal('ResizeObserver', FakeResizeObserver);
        vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
        vi.stubGlobal('cancelAnimationFrame', vi.fn());
        Object.defineProperty(document, 'fonts', {
            configurable: true,
            value: {
                ready: Promise.resolve(),
                check: () => true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('contextLost：阻止默认并回调外面重建（宿主转达）', async () => {
        const onContextLost = vi.fn();
        await createRuntime({ onContextLost });
        const event = new Event('webglcontextlost', { cancelable: true });
        const prevented = vi.fn();
        Object.defineProperty(event, 'preventDefault', { value: prevented });
        lastRenderer().domElement.dispatchEvent(event);
        expect(prevented).toHaveBeenCalledTimes(1);
        expect(onContextLost).toHaveBeenCalledTimes(1);
    });

    it('dispose：交还上下文、摘画布、幂等', async () => {
        const runtime = await createRuntime();
        const renderer = lastRenderer();
        const removeSpy = vi.spyOn(renderer.domElement, 'remove');
        runtime.destroy();
        runtime.destroy();
        expect(renderer.dispose).toHaveBeenCalledTimes(1);
        expect(renderer.forceContextLoss).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(FakeResizeObserver.instances[0].disconnected).toBe(true);
    });

    it('resize：先 setSize 绘图缓冲，再按新尺寸同步墨场', async () => {
        await createRuntime();
        const renderer = lastRenderer();
        const target = lastTarget();
        // 构造器里的初始 resize：先 renderer.setSize，后 fieldTarget.setSize。
        const bufferOrder = renderer.setSize.mock.invocationCallOrder[0];
        const targetOrder = target.setSize.mock.invocationCallOrder[0];
        expect(bufferOrder).toBeLessThan(targetOrder);
        expect(renderer.setSize).toHaveBeenCalledWith(320, 200, false);
        expect(target.setSize).toHaveBeenCalledWith(320, 200);
        // 容器变大：宿主的 ResizeObserver 再推一遍，同样先 setSize 再同步墨场。
        FakeResizeObserver.instances[0].fire(400, 300);
        expect(renderer.setSize).toHaveBeenCalledWith(400, 300, false);
        expect(target.setSize).toHaveBeenCalledWith(400, 300);
    });

    it('暂停态首帧渲染后收到同尺寸 ResizeObserver 通知：不重复 setSize 清空画布', async () => {
        const runtime = await createRuntime({ paused: true });
        const renderer = lastRenderer();
        // create() 里 render() 画了首帧；构造器的初始 resize 已经 setSize 过一次。
        expect(renderer.render).toHaveBeenCalled();
        const setsAfterInit = renderer.setSize.mock.calls.length;
        expect(setsAfterInit).toBe(1);
        // 同尺寸的观察通知：宿主跳过 setSize，不重置绘图缓冲，否则暂停态的首帧会被清空且不再重绘。
        FakeResizeObserver.instances[0].fire(320, 200);
        expect(renderer.setSize.mock.calls.length).toBe(setsAfterInit);
        // 尺寸真的变了仍会 setSize（不因上面的去重把真正的 resize 也吞掉）。
        FakeResizeObserver.instances[0].fire(400, 300);
        expect(renderer.setSize).toHaveBeenCalledWith(400, 300, false);
        runtime.destroy();
    });

    it('循环：pending 去重、暂停停帧、destroy 后不再排', async () => {
        const raf = vi.mocked(globalThis.requestAnimationFrame);
        const caf = vi.mocked(globalThis.cancelAnimationFrame);
        const runtime = await createRuntime({ paused: true });
        // 构造器 resize 已经排了一帧；create 里的 requestFrame 去重，不排第二帧。
        expect(raf).toHaveBeenCalledTimes(1);
        runtime.requestFrame();
        expect(raf).toHaveBeenCalledTimes(1);
        // 执行这一帧：暂停 -> frame 返回 false，停住。
        const tick = raf.mock.calls[0][0] as (now: number) => void;
        tick(16);
        expect(raf).toHaveBeenCalledTimes(1);
        // 空闲后再 requestFrame 真正重启，排一帧。
        runtime.requestFrame();
        expect(raf).toHaveBeenCalledTimes(2);
        // destroy：取消排着的帧；之后 requestFrame 直接短路。
        runtime.destroy();
        expect(caf).toHaveBeenCalled();
        runtime.requestFrame();
        expect(raf).toHaveBeenCalledTimes(2);
    });
});
